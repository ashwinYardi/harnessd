# Local HTTP API

`harnessd run` serves a small JSON API and the web UI next to the loop (code: `packages/daemon/src/server/`). The CLI and the UI use it (D-024).

- **Address.** It listens on `127.0.0.1` only, at `daemon.port` (default 4747, docs/CONFIG.md). The bound url is written to `~/.harnessd/state/daemon.json` (`{ "url", "pid", "startedAt" }`) and removed on a clean stop.
- **No auth.** Safety rests on three checks:
  - requests must carry a loopback `Host` (`127.0.0.1`, `localhost` or `[::1]`), or they get 403;
  - POSTs must send `content-type: application/json`, or they get 415, so a web page cannot trigger them cross-origin;
  - bodies are capped at 64 KiB (413).
- **Responses.** Every API response is JSON, except the event stream and the UI's files. Errors are `{ "error": "<code>", "message": "…" }`:

| Status | Code |
|---|---|
| 400 | `invalid_query` (a query value the route rejects), `invalid_path` (a Docs file path the checks reject), `invalid_json`, `invalid_body` (a form error adds `"fields": { "<row>.<field>": "…" }`), `invalid_workflow` (the workflow validator refuses a stage; the body adds `"field"`, such as `stages[2].role`, and its `fields` map), `invalid_config` (a config.toml on disk that the validator rejects; a write that would make one is `invalid_body`), `unsupported` |
| 403 | `forbidden_host` |
| 404 | `not_found`, `thread_not_found`, `unknown_root` (a Docs root id the Project does not list), `unknown_project` (a name under `/api/projects/<name>/` that fails the D-091 pattern or that no running Project has) |
| 409 | `project_required` (an old Project route with two or more Projects; the body adds `"projects": string[]`), `project_changed` (a Project's team route after its working repo moved to another Project), `linear_key_missing` (the survey route when no Linear key resolves for the Project), `stale_workflow` (a workflow edit or undo carries an old `revision`; the body adds `"current"`), `weakens_gate` (a workflow edit or undo removes review or QA, narrows them to scope, or makes the merge gate automatic without owner confirmation; the body adds `"stages"`), `nothing_to_undo` (undo at workflow version 1 or at the start of its edit chain), `busy`, `main_thread`, `archived`, `idempotency_conflict`, `setup_incomplete`, `no_harness`, `harness_unsupported`, `not_started`, `not_running` |
| 405 | `method_not_allowed`, with an `Allow` header |
| 413 | `payload_too_large`, `too_large` (a Docs file over 1 MiB) |
| 415 | `unsupported_media_type` |
| 500 | `internal_error` |
| 502 | `linear_error` (a Linear failure other than `not_found`; the message comes from Linear) |
| 502 | `task_source_error` (a markdown source failure other than `not_found`; the message names the file or git step) |
| 503 | `ctl_unavailable` (the coordinator chat's own `harnessd` shim could not be written) |

## Projects (MET-407)
One daemon runs one loop per Project (D-091). Each Project route is served under `/api/projects/<name>/`, and also in its old unscoped form. The global routes have one form only.

```mermaid
flowchart LR
  R["request"] --> S{"/api/projects/&lt;name&gt;/…?"}
  S -- yes --> N{"name valid and running?"}
  N -- yes --> P["that Project answers"]
  N -- no --> E404["404 unknown_project"]
  S -- "no, a Project route" --> C{"how many Projects?"}
  C -- "0 (legacy loop)" --> L["the legacy loop answers"]
  C -- "1" --> O["the only Project answers"]
  C -- "2 or more" --> E409["409 project_required, nothing changes"]
```

- **List.** `GET /api/projects` answers `{ "projects": [{ "name", "repos": string[], "workingRepo", "state": "running" | "setup" }] }`, in name order. `workingRepo` is the first of `repos`: the repo the loop works in. With the legacy single-repo loop the list is empty.
- **Names.** A name must match `^[a-z0-9][a-z0-9._-]{0,63}$` (D-091). A name that fails it, or that no running Project has, is 404 `unknown_project`. The legacy loop is not a Project, so it has no scoped routes.
- **Old routes.** With exactly one Project, each old Project route answers for that Project, as before. With no Project, it answers for the legacy loop. With two or more, it answers 409 `{ "error": "project_required", "message", "projects": string[] }` and changes nothing. `POST /api/start` follows the same rule. `GET /api/events` is the one exception (see Events).
- **Start.** `POST /api/projects/<name>/start` starts that Project only. The CLI's startup still starts every Project whose checks pass.
- **Add (MET-409).** `POST /api/projects` adds a Project while the daemon runs, with the same add as `harnessd project add` (docs/CONFIG.md). See "Add a Project" below.
- **Holds stay global.** A hold belongs to the harness account (D-034), so hold end and Recheck have no Project prefix. A hold that one Project starts or ends goes out on every Project stream, running or in setup: each `loop` and `agents` view reads the one hold store. A Project in setup shows `limits` on its `loop` view while a hold is in force.
- **Team saves keep their Project.** `POST /api/projects/<name>/team` and `/limits/token-budget` write to that Project's layer. When the working repo no longer belongs to that Project, they answer 409 `project_changed` and write nothing. Every config save of the daemon goes through one write queue, so two saves to one `config.toml` never lose an edit.

### Add a Project (MET-409)
`POST /api/projects` is a global route. Its body is `AddProjectRequest` (`packages/shared/src/api.ts`):

```json
{ "name": "app", "repos": ["/abs/path/to/repo"], "taskSource": "linear", "linear": { "teamId": "MET", "project": "harnessd" } }
```

- `name` follows the D-091 pattern. `repos` lists at least one absolute path; each is stored as its git work tree root. `taskSource` is `"linear"` or `"markdown"` (local tasks in `<repo>/.harnessd/tasks/`, D-088). `linear.teamId` is required with `"linear"`; `linear.project` is optional. `linear` with `"markdown"`, or any other key, is refused.
- The new `config.toml` gets `repos`, `task_source`, `[linear]` for Linear (including `adopted = false`, so Start waits for the owner's confirmation), and the roster copy (docs/CONFIG.md).
- **201** answers the new Project in the `GET /api/projects` row shape, with `"state": "setup"`.
- **Live, in setup.** The daemon builds the Project's loop in place. It joins the loop group, the D-092 slots and round robin, and the shared hold store. Its `/api/projects/<name>/…` routes and its own event stream answer at once. The unscoped stream gets a `projects` event with `{ "projects": [...] }`, the same body as `GET /api/projects`. The Project does not start. `POST /api/projects/<name>/start` runs its checks first, including the shared-source check, and answers 409 `setup_incomplete` on a blocker (D-026). The daemon never restarts.

| Status | Code | When |
|---|---|---|
| 400 | `invalid_body` | a bad name, an empty `repos`, a relative path, a missing `linear.teamId` with `"linear"`, or an unknown key |
| 400 | `not_a_repo` | a path that is not in a git work tree |
| 409 | `project_exists` | the name is taken |
| 409 | `repo_in_project` | another Project lists the repo |
| 409 | `add_locked` | another add held `projects/.add.lock` for 10 seconds |
| 409 | `legacy_loop` | the daemon runs the single-repo loop; a legacy loop never runs next to a Project (MET-406) |

A refused add writes nothing. The live build runs inside the add, under `projects/.add.lock`. When it fails, the daemon closes what it opened, removes the folder under the same lock, and answers 500; a retry with the same name works. No other add can make that rollback wait. An open `GET /api/events` stream also keeps the new Project's board poll until it closes.

The global `POST /api/secrets/linear.api_key` and its `/remove` check the global key chain only (saved value or reference, then `LINEAR_API_KEY`). A Project's own key never answers for them.

| Project route (old form) | Scoped form |
|---|---|
| GET `/api/board` | GET `/api/projects/<name>/board` |
| GET `/api/agents` | GET `/api/projects/<name>/agents` |
| GET `/api/studio` | GET `/api/projects/<name>/studio` |
| GET `/api/events` | GET `/api/projects/<name>/events` |
| POST `/api/issues` | POST `/api/projects/<name>/issues` |
| POST `/api/issues/<key>/edit` | POST `/api/projects/<name>/issues/<key>/edit` |
| POST `/api/issues/<key>/move` | POST `/api/projects/<name>/issues/<key>/move` |
| POST `/api/issues/<key>/comment` | POST `/api/projects/<name>/issues/<key>/comment` |
| GET `/api/issues/<key>` | GET `/api/projects/<name>/issues/<key>` |
| GET, POST `/api/coordinator/threads` | GET, POST `/api/projects/<name>/coordinator/threads` |
| POST `/api/coordinator/threads/:id/rename` | POST `/api/projects/<name>/coordinator/threads/:id/rename` |
| POST `/api/coordinator/threads/:id/archive` | POST `/api/projects/<name>/coordinator/threads/:id/archive` |
| POST `/api/coordinator/threads/:id/unarchive` | POST `/api/projects/<name>/coordinator/threads/:id/unarchive` |
| POST `/api/coordinator/messages` | POST `/api/projects/<name>/coordinator/messages` |
| GET `/api/coordinator/messages` | GET `/api/projects/<name>/coordinator/messages` |
| POST `/api/coordinator/stop` | POST `/api/projects/<name>/coordinator/stop` |
| POST `/api/coordinator/questions/:id/answer` | POST `/api/projects/<name>/coordinator/questions/:id/answer` |
| GET `/api/coordinator/state` | GET `/api/projects/<name>/coordinator/state` |
| GET `/api/loop` | GET `/api/projects/<name>/loop` |
| POST `/api/start` | POST `/api/projects/<name>/start` |
| GET `/api/metrics` | GET `/api/projects/<name>/metrics` |
| GET `/api/team` | GET `/api/projects/<name>/team` |
| POST `/api/team` | POST `/api/projects/<name>/team` |
| POST `/api/limits/token-budget` | POST `/api/projects/<name>/limits/token-budget` |
| GET `/api/workflow` | GET `/api/projects/<name>/workflow` |
| POST `/api/workflow` | POST `/api/projects/<name>/workflow` |
| GET `/api/workflow/history` | GET `/api/projects/<name>/workflow/history` |
| POST `/api/workflow/undo` | POST `/api/projects/<name>/workflow/undo` |

Two reads are scoped only, so the daemon's own answers keep their unscoped form and the old-route rule never turns them into a 409:

- **`GET /api/projects/<name>/status`** answers `{ "checks": Check[] }`, the full check set run with the Project's working repo and name: its config layer, its Linear key chain, and its repo's GitHub push, CI and git checks (MET-410). Unknown name: 404 `unknown_project`. One run runs at a time per Project, like the unscoped status shares one.
- **`GET /api/projects/<name>/task-source`** answers `{ "source": TaskSourceId, "configured": TaskSourceId \| null }` — the source the Project's config selects, and the Project file's own `task_source` (null when it sets none). Read-only: the add flow or the Project's config.toml sets it. Unknown name: 404 `unknown_project`.
- **`GET /api/projects/<name>/config/sources`** (MET-1037, D-091, D-093, D-098) answers `{ "sources": Record<string, ConfigValueSource> }`. `ConfigValueSource` is `"default" | "global" | "project" | "repo" | "agent"`; each key is a dotted config path such as `task_source`, `linear.team_id`, `linear.states.ready`, `limits.token_budget.M`, `harnesses.codex.model` and `agents.<name>.model`. It walks the same layers the config loader merges (global, Project, repo, then agent) and reports the layer that sets the merged value; a known key no layer sets is `"default"`, and `"agent"` means `agents/<name>.md`. The adopted Linear mapping (`linear.adopted` and the mapped `[linear]` keys) is `"project"` whenever a Project is set (D-098). Read-only. Unknown name: 404 `unknown_project`.
- **`GET /api/config/sources`** (MET-1037) is the global twin of the Project sources route and answers the same shape for Global scope: only the global layer (`config.toml` and global `agents/*.md`) and defaults, so it never reports `project` or `repo`. It is a global route, answers with any number of Projects present and never answers 409 `project_required`. With no Project (the legacy loop), the daemon's config layers are global, repo and agent, and `project` never appears.
- **`GET /api/projects/<name>/linear/survey`** (MET-459, D-096) answers a `LinearSurvey`: the teams the Project's Linear key reaches, and for each team its workflow states (`id`, `name`, `type`, `position`), labels, Linear projects with their milestones, the open-issue count per state and per label, and up to 50 sample open issues (`key`, `title`, `state`, `labels`, `project`, `milestone`, and the markdown `headings` of the body). Read-only: it writes nothing and keeps no copy. The key chain is the Project's own key first, then the global key. Unknown name: 404 `unknown_project`; no key resolves: 409 `linear_key_missing`; a Linear failure or a closed limit gate: 502 `linear_error`. Every call waits on the shared Linear limit gate (D-094).
- **`GET /api/projects/<name>/linear/adoption`** (MET-460, D-096) answers the saved `[linear]` mapping (`team_id`, `project`, `milestone`, `states`, `area_labels`, `title_pattern`, `body_template`, `adopted_at`), `adopted` from the same `linear.adopted` check, and `reason` when that check is not ok. When `linear.adopted` waits on `linear.key`, `reason` is the `linear.key` check detail (MET-1085, D-023); when no Linear key resolves, the answer also adds `keyMissing: true`. Otherwise `keyMissing` is absent. Read-only. Unknown name: 404 `unknown_project`.
- **`POST /api/projects/<name>/linear/propose`** (MET-460, D-074, D-096) starts one coordinator chat turn with `A Linear workspace was connected. Run harnessd ctl linear survey and propose how this Project will use it.` It runs while the Project is in setup, because adoption can itself keep it there. It answers 202 with `{ "messageId", "turnId", "seq" }`; a turn already running is 409 `busy`.
- **`POST /api/coordinator/questions`** (MET-460, D-011) posts one structured question card from the proposal turn: `{ "question", "options"?, "recommendation"? }`. It answers 201 with the stored `question` item, and its options are the buttons the owner can answer.
- **`POST /api/projects/<name>/linear/adopt`** (MET-460, D-026, D-096, D-098) takes `{ "team_id", "project"?, "milestone"?, "states"?, "area_labels"?, "createStates"?, "title_pattern"?, "body_template"? }` and runs a fresh survey. `project` and `milestone` may be omitted, null or empty for none. The route merges the repo layer's `[linear]` over the body and validates that effective team, project, milestone, state and label set against the workspace. A repo key that changes the confirmed mapping (after canonical names) is 409 `linear_mapping_conflict` naming the file, key and value, before any reservation, remote state or write (D-096). An unknown name in the body is 400 `invalid_body` with every unknown name in `fields`; a state named in `createStates` may be missing and is created in the effective team first. Two harnessd states may not map to one Linear state. Nothing is written on a mismatch. The route saves the canonical effective values (team key, project name, milestone name), writes explicit `""`/`[]` for none, and writes the Project `config.toml` `[linear]` table plus the root `task_source = "linear"` with the config text editor. The `[linear] adopted` marker and mapped keys are a Project-layer choice (D-098); a pending `adopted = false` in any layer wins. It validates the whole edited config before creating remote states, re-reads and applies the edit under the config lock after the remote calls, reserves the canonical effective queue without dropping the Project's old claim, and commits that reservation at the source switch. The switch happens at the next tick boundary, after an in-flight tick settles but without waiting for the agent runs that tick dispatched, so a tick that read the old queue finishes before the source changes and new issue filing uses the new defaults (MET-460 R2, R4). It writes `adopted = true` and `adopted_at` to now, refreshes the running loop, and answers only after the live source uses the new mapping. The answer is the active `LinearAdoption` with `createdStates` when it created any. Unknown name: 404 `unknown_project`; no key resolves: 409 `linear_key_missing`; a Linear failure: 502 `linear_error`; a config the editor cannot rewrite: 400 `invalid_config`; a sibling Project already owns the queue: 409 `tasks.source.shared`; the repo layer's `.harnessd/config.toml` sets another `task_source`, which would win after a restart: 409 `task_source_conflict` with the file and value, before any write.

Global routes, one form only: `/health`, `/api/pause`, `/api/resume`, `/api/status`, `/api/logs`, `/api/projects`, `/api/task-source`, `/api/config/sources`, every `/api/harnesses…` route (list, models, limits, install, update, sign-in, path, hold end, recheck), every `/api/setup/…` route, every `/api/secrets…` route, `/api/system/folder-dialog`, and the UI's files. Each body and answer below is the same in both forms.

### Folder dialog (MET-1038, D-100)
Add Project's **Choose folder** button uses two global routes. The daemon opens the OS folder dialog, because a browser page never gets an absolute path.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/system/folder-dialog` | | `FolderDialogSupport`: `{ "supported": boolean }` |
| POST | `/api/system/folder-dialog` | `{}` | `FolderDialogResult`: `{ "path": "/abs/path" }`, or `{ "path": null }` on Cancel |

- `supported` is true only on macOS with `/usr/bin/osascript` (D-007). Linux and Windows answer false.
- POST runs `/usr/bin/osascript -e 'POSIX path of (choose folder with prompt "Choose a repo folder")'`: a fixed argv, no shell, stdin closed (D-026). It drives no other app (D-100).
- The path has its trailing newline and its trailing `/` removed; the root `/` stays. The answer holds only the path: no listing and no other data.
- One dialog runs at a time. A dialog still open after 10 minutes is stopped with its process tree (D-048) and answers `{ "path": null }`, as a Cancel does.
- The loopback Host check (403 `forbidden_host`) and the JSON content type (415) apply as on every route (D-024). A refused request starts no process.

| Status | Code | When |
|---|---|---|
| 400 | `invalid_body` | the body has any key |
| 409 | `unsupported` | this machine has no folder dialog |
| 409 | `busy` | a folder dialog is already open |
| 502 | `folder_dialog_failed` | osascript exited non-zero without error -128 (for example, no GUI session), or gave no absolute path. `message` holds one masked stderr line. |

## Routes
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/health` | | `{ "ok": true, "version": "0.0.0" }` |
| GET | `/api/pause` | | `PauseState` |
| POST | `/api/pause` | optional `{ "reason": "…" }` | `PauseState` plus `"cancelled": <number>` |
| POST | `/api/resume` | optional `{}` | `PauseState` |
| GET | `/api/status` | | `{ "checks": Check[] }` |

`PauseState` is `{ "paused": false }` or `{ "paused": true, "since": "<ISO time>", "reason"?: "…" }`.

- **POST /api/pause** sets the flag and cancels every run in flight (docs/LOOP.md, Pause). It answers once they have exited, normally within the 5 s kill grace. `cancelled` counts the sub-issue runs this call stopped. Pausing again keeps `since`. A new `reason` replaces the old one. Reasons are trimmed to 500 characters, and any other key is a 400.
- **POST /api/resume** clears the flag and ticks the loop at once.
- **GET /api/status** runs the checks of `harnessd doctor` (docs/INSTALL.md) and returns them. A `Check` is `{ "id", "state", "detail", "fix" }`. `state` is `ok`, `warn`, `fail` or `missing`. It answers within about 5 s. Calls that arrive while a run is in progress share its result. No secret value is in the response.

```sh
curl -s -X POST -H 'content-type: application/json' -d '{"reason":"deploy"}' http://127.0.0.1:4747/api/pause
# {"paused":true,"since":"2026-11-19T10:00:00.000Z","reason":"deploy","cancelled":2}
```

## UI routes (MET-18)
The UI's read models are typed in `packages/shared/src/ui.ts`.

| Method | Path | Response |
|---|---|---|
| GET | `/api/board` | `BoardSnapshot`: `{ "fetchedAt", "issues": BoardIssue[], "error"? }` |
| GET | `/api/agents` | `AgentsSnapshot`: `{ "agents": AgentView[], "lastPollAt", "maxConcurrent", "limits" }` |
| GET | `/api/studio` | `StudioSnapshot`: `{ "lanes": StudioLane[], "merges": StudioMerge[], "at" }` (MET-325) |
| GET | `/api/logs` | `{ "lines": LogLine[] }`, the newest 500 lines |
| GET | `/api/events` | `text/event-stream` (below) |
| GET | `/`, `/index.html`, `/assets/…` | The built UI |

- **Board.** Every issue of the team and project that is not canceled. Done shows the last 7 days. Linear is read at most once per 15 s; concurrent reads share one call. A failed read keeps the last good issues and sets `error`; before the first good read, `fetchedAt` is null. The loop adds `agent` to an issue it runs, `blocked` (the reason) to a part whose PR waits for a human at the merge gate, and `tokens` (`{ input, cached, output }`) to a parent that has used any tokens (D-040). An issue in Needs input gets `needsInput` (`{ reason, next, at }`) when the loop moved it there (MET-440): `reason` is the one-line why (masked, at most 300 characters), `next` is the fixed next step for the owner, and `at` is the ISO time of the move. It is absent in any other state, and when a human made the move. It is not `blocked`, which is only the merge gate's wait.
- **Agents.** Every configured agent, coordinator first. Each run has its `startedAt`, its size budget `budgetMs`, the `tokens` used so far (input plus output) and its `lastAction` (the latest tool call or message). `stopping` is true while a pause stops it. `budget` (optional, MET-330) is the run's parent against its token budget: `used` is the parent's weighted sum since its last budget escalation (input + output + round(cached × `cached_token_weight`), D-043) and `limit` is `token_budget` for the parent's size, M when unknown (D-040). It is sent only when a split record names the parent; an older daemon sends none, and the Team card then shows the raw token count without a meter. `limits` lists the harness holds in force, the same as on `/api/loop`. A hold that starts or ends publishes the event when it changes.
- **Studio** (MET-325, D-075). The In flight running order and Merged today. The types are in `packages/shared/src/api.ts`. In setup the route returns an empty snapshot.
  - `StudioLane` is one parent in flight, oldest admission first: `{ key, title, stop, agent?, needsInput, blocked, hold?, wait?, stops, admittedAt }`. `stop` is `plan`, `build`, `review`, `qa` or `merged` (docs/LOOP.md "Studio stops"). `agent` is the teammate on the stop; it is absent when no run is in flight. A Needs-input or blocked parent names its last teammate, or the coordinator. `hold` is `{ kind: "harness" | "backoff", until? }`: a harness hold takes `until` from the loop limits (D-034), a triage backoff from `triage.backoff` (D-068). A hold with no reset time has no `until`. `wait` (optional, MET-1083) is set only when the lane has no agent, no hold, is not Needs input and is not blocked: `{ kind: "overlap", with, file }` or `{ kind: "slot", holders }`. `stops` maps each stop to its first entry time; a stop with no recorded entry has no key.
  - `StudioMerge` is one part PR the loop merged in the last 48 hours, newest first: `{ pr, key, title, mergedAt, author, roles }`. `author` is the builder agent whose run shipped the PR. The UI filters to the local day.
  - `slotWait` (optional, MET-446) is `{ holders: string[] }`. It is set only while the Project waits for a Project slot (D-092). The daemon reads it from the scheduler's live admission view, not from the log. `holders` are the building Projects that hold the slots now. It is unset in setup, with no running loop, and once a slot is free: a raised `max_projects` clears it on the next snapshot. An old client ignores it.
  - The `studio` event carries the same snapshot. It is ephemeral and is sent only when the lanes, the merges or `slotWait` change: after a tick, a board read, a loop change, a change of the building Projects or a limits refresh.
- **Logs.** Each loop log line and each agent tool call, with a `seq` that grows by one. The first `seq` is the daemon start time in ms, so a restarted daemon never reuses one. `level` is `warn` for failures, timeouts and escalations. Each line is a durable `log` event, so it has an SSE `id:` and replays after a reconnect.
- **Events.** One stream per page at `/api/events`. A **durable** event (`log`, `job`, and the coordinator chat's stored `coordinator.message`, `coordinator.tool`, `coordinator.reasoning`, `coordinator.turn`, `coordinator.compaction`, `coordinator.question`, `coordinator.answer` and `coordinator.notice`) gets a bus sequence number in its `id:` line; the daemon keeps the last 1,000 and replays the ones a client missed. An **ephemeral** event (`pause`, `agents`, `board`, `loop`, `studio`, `coordinator.state`, the chat's streamed `coordinator.delta`, `coordinator.usage` and `coordinator.progress`, and `recheck`) is state: it has no `id:`, is never replayed, and each new one replaces the old. A chat delta is live only: the durable assistant message at the turn's end is the record. A delta with `kind: "reasoning"` (D-083) streams reasoning text; its `id` names the block. The finished block is the durable `coordinator.reasoning` item (`type: "reasoning"`, `text`, optional `headline`), one per block, and a reconnect replays only those. `coordinator.usage` (`turnId`, `input`, `output`) carries the running turn's token totals, cached tokens left out; it is never stored. `coordinator.progress` (D-107) is a quiet subagent call's live progress: `{ "turnId", "callId", "tool", "elapsedMs", "idleMs" }`, never stored. A stored tool item may carry `kind`, `label`, `todos` and `parentId` (D-083); an old item has none and reads as kind `other`. A user item may carry `delivery` (`steered` or `queued`) and a turn item may carry `origin: "background"` (D-107); an old item has neither. `coordinator.question` and `coordinator.answer` are the thread's question and answer items (MET-315); `coordinator.state` is the coordinator's live state, and a new client gets its latest value first on connect. `recheck` (MET-399) is one fact of a running harness Recheck, `{ "harness", "fact", "state", "detail", "changed" }`, sent as the fact finishes; it is live only, never stored or replayed, and the Recheck route's answer is the record.

  On every connect, with or without `Last-Event-ID`, the stream first sends the current snapshots in this order: `pause`, `agents`, `board`, `loop`, `studio`, `coordinator.state`. The board is refreshed through its 15 s cache before the snapshots go out, so a reconnect gets the current board before the replay; a failed read keeps the last good one. A first connect (no `Last-Event-ID`) then sends every current setup job as `job` state, without an `id:`. Otherwise it replays the durable events after `Last-Event-ID`. Once the state and any replay are fully sent, the stream sends one ephemeral `caught-up` frame, ordered before any live event, so a client can tell the catch-up from what follows it: the 15 s heartbeat comment is skipped while the response is backed up, so it proves nothing (MET-293). When the id is unusable, comes from another daemon process, is in the future, or is older than the 1,000-event ring, the stream sends `snapshot-required` with `reason` `invalid-id`, `from-another-process` or `too-old` in place of replay. Clients can use that signal to refetch the read routes. The job frames join the same ordered queue as the snapshots, so a stalled write holds them and waits for drain like any other frame.

  **Project streams (MET-407).** There is one event bus. Each Project event (`agents`, `board`, `loop`, `studio`, every `coordinator.*` event) carries a `project` field in its `data`, set to the Project name. A global event (`pause`, `log`, `job`, `recheck`, `projects`) has none. A `projects` event goes out after a live add (MET-409). `GET /api/projects/<name>/events` sends that Project's events and the global ones. `GET /api/events` keeps its behaviour with one Project or none: no event has a `project` field. With two or more Projects it sends every event, and each Project event keeps its `project` field; each Project has its own snapshots. Each stream has its own seq, replay ring and `snapshot-required`, so a `Last-Event-ID` from another stream gets `snapshot-required` with `from-another-process`. The log is global: unit log lines name their Project with a `<name>: ` prefix when there are two or more.

  ```text
  event: board
  data: {"fetchedAt":"…","issues":[…],"project":"alpha"}
  ```

  A client that stops reading keeps at most 256 live frames. Past that the daemon drops the response, and its reconnect replays or asks for a snapshot. The board alone keeps a poll at 15 s (`BOARD_TTL_MS`), because Linear gives no change signal (D-024); every other event is published when it changes. A comment line goes out every 15 s, so idle connections stay open.

  `loop` carries a `LoopView`: `{ "state": "setup" | "running", "blocking": string[], "repo"?: string, "limits"?: HarnessLimit[], "linear"?: LinearLimitView, "selfUpdate"?: SelfUpdateView }`. `repo` is the repo name the sidebar shows — the name part of the GitHub repo, without its owner (MET-303). `linear` is the latest Linear limit: `{ "limitedUntil"?, "remaining"?, "limit"?, "resetAt"? }` in ISO UTC, filled from the shared gate (D-094). It is published when the loop leaves setup, when a run starts, ends or reports a `lastAction`, when a hold starts or ends, when the Linear limit starts or ends, and when a self-update changes. The bus sends each state snapshot only when its payload changes. The `agents` snapshot also carries `limits`. `job` carries one `JobView` (the setup routes, MET-266): each change is durable, so it has an `id:` and replays after a reconnect. A first connect sends the current jobs after the snapshots, as state without an `id:`.

  ```text
  id: 8f9b0c1d:42
  event: log
  data: {"seq":42,"at":"…","source":"backend","issueKey":"MET-41","level":"info","text":"Edit src/app.ts"}

  event: loop
  data: {"state":"running","blocking":[],"limits":[]}

  event: snapshot-required
  data: {"reason":"too-old"}

  event: caught-up
  data: {}

  id: 8f9b0c1d:43
  event: coordinator.turn
  data: {"seq":2,"v":1,"id":"…","at":"…","turnId":"…","type":"turn","state":"started"}

  event: coordinator.delta
  data: {"turnId":"…","text":"Three issues are ready"}

  event: coordinator.delta
  data: {"turnId":"…","text":"Reading the board","kind":"reasoning","id":"…"}

  event: coordinator.usage
  data: {"turnId":"…","input":1200,"output":40}

  id: 8f9b0c1d:44
  event: coordinator.tool
  data: {"seq":3,"v":1,"id":"…","at":"…","turnId":"…","type":"tool","callId":"call-1","tool":"Bash","args":{"command":"harnessd ctl board"},"status":"done","result":"{…}"}
  ```
- **The UI's files** are read once at start from `packages/ui/dist/app`, the Vite build. Each file is its own exact route, so no other path is served. The HTML carries a strict `content-security-policy` (only its own scripts, styles and connections; no framing). One inline style is allowed by its hash: the fixed scrollbar rule that Base UI renders (D-025). Hashed assets are cached for a year. If the UI is not built, `harnessd run` says so and serves the API alone.

## Issue routes (MET-257)
The board's write path (code: `packages/daemon/src/server/board-writer.ts`, D-073). Every route is loopback only; a POST needs `content-type: application/json`, and the 64 KiB body limit applies. While the daemon is in setup, the issue write and detail routes answer 409 `setup_incomplete`; pause and resume keep working.

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/issues` | `{ "title", "description"?, "milestone"?, "priority"?, "state"?, "idempotencyKey" }` | `BoardIssue` |
| POST | `/api/issues/<key>/edit` | `{ "title"?, "description"?, "priority"?, "addLabel"?, "removeLabel"?, "idempotencyKey" }` | `BoardIssue` |
| POST | `/api/issues/<key>/move` | `{ "state", "after"?, "idempotencyKey" }` | `BoardIssue` |
| POST | `/api/issues/<key>/comment` | `{ "body", "idempotencyKey" }` | `BoardIssue` |
| GET | `/api/issues/<key>` | | `IssueDetail` |

- **The key.** `<key>` must match `^[A-Z][A-Z0-9]*-\d+$`, or the route answers 400 `invalid_body` with a `key` field. An issue outside the configured `linear.team_id` and `linear.project` answers 404 `not_found`, so ctl cannot write to another team or project.
- **Create.** `title` is required and 1 to 255 characters. `description` is optional markdown. `milestone` is a project milestone name, matched case-insensitively; its project comes from `linear.project`. `priority` is an integer 0 to 4, where 0 is none and 1 is urgent. `state` is a workflow state name and defaults to `Backlog`, so a new issue does not enter the loop's Ready queue unless the caller asks. An unknown state or milestone name is 400 `invalid_body` with a `fields` entry.
- **Edit (MET-309).** At least one of `title` (1 to 255 characters), `description` (markdown) and `priority` (0 to 4), `addLabel` and `removeLabel` (a label name of the issue's team, 1 to 255 characters) is required; the others stay as they are. A label write is additive and idempotent: adding a label the issue has, or removing one it lacks, succeeds and changes nothing (D-084). The write goes through the same serialized writer, key check, 404/409/502 rules, idempotency and write-through upsert, and it answers 409 `busy` while the issue is running. `harnessd ctl edit` calls it.
- **Move.** `state` is required. With no `after`, only the state changes. With `after: null`, the issue goes to the top of the target column: its `sortOrder` becomes the lowest one there minus 1. With `after: "<key>"`, its `sortOrder` becomes the midpoint between that issue and the next one in the column, or that issue plus 1 when it is last. The state and `sortOrder` go in one update. An `after` issue outside the target state, an `after` issue that is the moved issue itself, or a key the board has not read yet is 400 `invalid_body` with an `after` field. Linear's manual order is `sortOrder`, ascending, top first (D-006, D-050).
- **Busy.** A move answers 409 `busy` when the issue key is in `loop.running()`, the set the board's `agent` mark comes from. The check runs inside the serialized write, right before the Linear call. Create and comment never answer busy.
- **Comment.** `body` is non-empty markdown. The route posts it on the issue and returns the issue's `BoardIssue`; it posts no extra Linear comment and sends no Slack notice.
- **Idempotency.** All three writes require `idempotencyKey`, 8 to 128 characters. The writer keeps the body hash and the answer in memory for 24 hours, at most 1,000 entries. A repeat with the same key and the same body returns the saved answer and makes no Linear call. A repeat with a different body answers 409 `idempotency_conflict`. A failed write is not saved, so a retry with the same key tries again. The map does not survive a daemon restart, and `loop.json` gains no key for it.
- **Errors.** A Linear `not_found` answers 404 `not_found`. Any other Linear failure (network, GraphQL, auth, rate limit) answers 502 `linear_error` with the Linear message. With the markdown source, `not_found` is 404 and any other source failure answers 502 `task_source_error` (D-088). No secret value appears in a message. A write is never retried silently. While the shared Linear gate is closed (D-094) the write makes no Linear call and answers 502 `linear_error` with `Linear limited until <ISO>`; it saves no idempotency answer, so a later retry with the same key runs the write again.
- **The board event.** Each successful write publishes one ephemeral `board` event on `/api/events` with the full `BoardSnapshot`, after upserting the changed issue into the board cache. The next 15 s poll reads Linear as before; when the poll returns an older copy (by Linear's `updatedAt`) than the written issue, the source keeps the written copy for that round. A write whose card is absent from a poll that started before it was recorded stays; a poll that starts after the write and omits the card removes it. Unmatched pending copies expire after two board polls. A comment never moves the cached card backwards: its state and `sortOrder` stay when the cached copy is as new as the comment's Linear read. The write logs one line, such as `board: moved MET-12 to Ready after MET-9`.

`IssueDetail` is `{ "issue": BoardIssue, "description": string, "doneWhen": [{ "text", "checked" }], "parts": BoardIssue[], "pr"?: string }`. `issue` carries the same loop fields as the board (`agent`, `blocked`, `tokens`, `needsInput`), so `ctl show` matches `ctl board` (MET-440). `doneWhen` comes from the existing `parseDoneWhen`. `parts` are the issue's Linear children. `pr` is the PR url in the loop's `shipped` record for the issue, or the part PRs (joined with `, `) when it is a parent.

```sh
curl -s -X POST -H 'content-type: application/json' \
  -d '{"title":"New issue","state":"Backlog","idempotencyKey":"6f1c2d3e-4a5b"}' \
  http://127.0.0.1:4747/api/issues
# {"id":"…","key":"MET-308","title":"New issue","state":"Backlog",…}
```

## Coordinator chat routes (D-074, D-099, D-107)

Coordinator chat uses one live harness session per thread in the owner's checkout (D-107).
Two threads run turns at the same time. The wire types live in `packages/shared/src/api.ts`.
The same routes are available under `/api/projects/<name>/coordinator`. POSTs use JSON and
the ordinary body size limit.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/coordinator/threads` | | `{ "threads": CoordinatorThread[] }` |
| POST | `/api/coordinator/threads` | `{ "name"? }` | 201 `CoordinatorThread` |
| POST | `/api/coordinator/threads/:id/rename` | `{ "name" }` | 200 `CoordinatorThread` |
| POST | `/api/coordinator/threads/:id/archive` | | 200 `CoordinatorThread` |
| POST | `/api/coordinator/threads/:id/unarchive` | | 200 `CoordinatorThread` |
| POST | `/api/coordinator/messages` | `{ "text", "idempotencyKey", "threadId"? }` | 202 `{ "messageId", "turnId", "seq", "delivery"? }` |
| GET | `/api/coordinator/messages?after=<seq>&threadId=<id>` (or `?window=latest`, `?before=<seq>`, each with an optional `&types=<list>`) | | `{ "threadId", "version", "items": CoordinatorItem[], "earlier"? }` |
| POST | `/api/coordinator/stop` | `{ "turnId", "threadId"? }` | `{ "turnId", "stopped": true }` |
| POST | `/api/coordinator/questions/:id/answer` | `{ "answer"?, "option"?, "idempotencyKey" }` | 200 `CoordinatorAnswerItem` |
| GET | `/api/coordinator/state?threadId=<id>` | | `CoordinatorStateView` |

`CoordinatorThread` has `id`, `name`, `createdAt`, `lastActivityAt` and `archivedAt`.
Times are ISO strings and `archivedAt` is null for an active thread. Main is first and
includes the existing history, question cards and notices. Omit `threadId` on messages,
stop and state to use Main, or pass its id explicitly. An unknown id is 404
`thread_not_found`.

- **Create and rename.** Names are trimmed to 1 to 80 characters and can repeat. Omit the
  create name for `Thread <n>`. An invalid name is 400 `invalid_body`. Archived threads
  can be renamed. Renaming or archiving Main is 409 `main_thread`.
- **Archive and unarchive.** Archive records the time, clears the session id and preserves
  history. Posting to an archived thread is 409 `archived`. Unarchive clears the archive
  time and its next turn starts a fresh session with a new brief. Repeating the same archive
  or unarchive returns the current thread. Archiving a running thread is 409 `busy`.
- **Thread events.** All `coordinator.*` payloads can include `threadId`. Omission means
  Main. `coordinator.threads` carries `{ threads, threadId? }` after create, rename, archive,
  unarchive and new activity. It is ephemeral and carries the full list for its Project.
  Read the list route for initial state or after missing events. Durable replay and
  `snapshot-required` follow the existing stream rules.

- **POST messages.** `text` is 1 to 32 KiB after trimming; `idempotencyKey` is 8 to 128
  characters. The answer comes once the user message is durable and the turn is queued;
  the reply streams on `/api/events`, never in this response. A message sent while a turn
  runs is accepted, never refused (D-107). A live Claude Code session takes it on stdin and
  the answer carries `delivery: "steered"`; otherwise the daemon holds it in the thread and
  sends it when the turn ends, with `delivery: "queued"`. A fresh message starts a turn and
  is `steered`. The user item stores the same optional `delivery` field. Each thread admits
  its own turn, so two threads run turns at once and a post to another thread does not
  answer 409 `busy`; the only `busy` left is archiving a thread while it runs. In setup it
  answers 409 `setup_incomplete`. A pause does not block it. The same idempotency key with
  the same text in the same thread returns the saved answer; a different text is 409
  `idempotency_conflict`. The map is in memory and does not survive a restart. `no_harness`
  and `harness_unsupported` are 409 with the reason (below).
- **GET messages.** `after` is a seq; the route returns the stored items after it, in seq
  order, or the whole thread when `after` is omitted. Items are user and assistant
  messages, tool calls at their start and settle, turn records and compaction records. A
  torn last line is dropped on load and a malformed line is skipped, so a damaged file
  does not hide the rest. The history lives at
  `<project>/coordinator/thread.jsonl` for Main and
  `<project>/coordinator/threads/<threadId>/thread.jsonl` for each named thread. Without a
  Project the root is `<HARNESSD_HOME>/coordinator/<repo id>`. History survives a restart.
- **Windowed reads (MET-1025).** The no-parameter and `after` answers do not change, and
  they carry no `earlier` field. Use at most one of `after`, `window` and `before`; two of
  them are 400 `invalid_query`.
  - `window=latest` returns the items from the last compaction record on, that record
    first, so its summary is the first row. With no compaction it returns the whole
    thread. It also returns every question item from before the window that has no
    answer item yet, so an open question card stays visible. Any other `window` value is
    400 `invalid_query`.
  - `before=<seq>` returns the previous compaction segment: from the last compaction
    record before `<seq>` (inclusive, or the thread start when there is none) up to
    `<seq>` (exclusive). It returns at most the newest 500 items of that segment; the
    next `before` read with the first returned seq gives the rest.
  - `earlier` is set on a `window` or `before` answer. It is true when older items exist
    before the window or segment start.
  - `before=<seq>&types=<list>` does not stop at a compaction record. It returns the
    newest 500 items of those types below `<seq>`, and `earlier` is true only when an
    older item of those types remains. So a filtered page is empty only when no older
    match exists, and the first returned seq is always the next `before`.
  - `types=<list>` is a comma list of item types (`user`, `assistant`, `tool`,
    `reasoning`, `turn`, `compaction`, `question`, `answer`, `answer_progress`,
    `notice`). It combines with any read and returns only those types; the unread badge
    reads `?after=<lastSeen>&types=notice,question`. An empty list or an unknown type is
    400 `invalid_body`.
  - Tool results come back as stored, with no truncation.
- **POST stop.** Targets the selected thread's running turn. On a live session it interrupts
  the turn and keeps the process and session alive (D-107): the Claude Code control request
  or SIGINT, Codex `turn/interrupt`, the OpenCode interrupt route. If no interrupt works and
  the turn has no open background task, the turn's process tree is killed and the session id
  is kept (D-048). Before the
  turn-started signal it answers 409 `not_started`; after the turn ends, or for another
  turn id, 409 `not_running`. Running tool calls settle as `interrupted` before the turn's
  end record.
- **Harness.** The chat runs on Claude Code, Codex and OpenCode, each with its full
  toolset (D-076, D-077). 409 `harness_unsupported` no longer applies to Codex or
  OpenCode; only a harness with no chat mode gets it. If no adapter is available the
  answer is 409 `no_harness`, with the reasons in the message. Neither answer hangs.
- **The ctl command.** The session PATH starts with a per-repo `harnessd` shim that runs
  the running daemon's own node and CLI `bin.js`, so `harnessd ctl` is this daemon even
  when the install started it through a wrapper. If that shim cannot be resolved or
  written, `POST /api/coordinator/messages` answers 503 `ctl_unavailable` with the shim
  path and cause. It never falls back to the inherited PATH, so it cannot call another
  installation, and it writes no history line and starts no harness run.
- **Compaction.** A live session uses the harness's own compaction (Claude Code
  auto-compaction), and the harness compaction event is written as a `compaction` item
  without dropping the session (D-107). The per-turn transport keeps the D-074 rule: after
  a turn whose last usage event is at or over 150,000 context tokens (input plus cache read
  plus cache write), the chat runs a summary turn, writes a `compaction` item and drops the
  session id. The next message starts cold with the base prompt plus that thread's summary.
  The first turn of a new or reopened named thread gets a brief from the board, open
  question cards, recent decisions and Project preferences.
- **Live sessions (D-107).** Claude Code runs one long-lived stream-json process per thread,
  started on the thread's first turn and kept between turns. A turn ends on the harness's
  `result` event, never on process exit; a foreground subagent keeps its turn open. A
  message during a turn reaches the live process as a user message on stdin (`steered`), or
  waits in the thread (`queued`). A task result or notification after the turn is recorded
  as a harness-started turn with `origin: "background"`. The process is reaped after 30
  minutes idle or a background event, on archive, on a harness switch, on daemon exit and on
  a stop of a turn with no open background task; the session id is kept, so the next message
  resumes it. Chat turns stay outside `max_runs` and `max_concurrent`. Codex and OpenCode
  keep their per-turn transport in this part. A live session's idle reap is a code constant,
  not a config key.

```sh
curl -s -X POST -H 'content-type: application/json' \
  -d '{"text":"What is ready?","idempotencyKey":"6f1c2d3e-4a5b"}' \
  http://127.0.0.1:4747/api/coordinator/messages
# 202 {"messageId":"…","turnId":"…","seq":1,"delivery":"steered"}
```

### Notices (D-095)

Every `needs_input`, `needs_human` and `notice` stop appends one `notice` item to the Project's
Main coordinator thread and publishes a durable `coordinator.notice` event with Main's id, so
it replays after a reconnect. A merged notice posts nothing.

```json
{
  "seq": 12,
  "v": 1,
  "id": "…",
  "at": "2026-12-06T10:00:00.000Z",
  "type": "notice",
  "issueKey": "MET-9",
  "issueId": "…",
  "partKey": "MET-10",
  "kind": "needs_input",
  "reason": "QA failed twice",
  "prLinks": ["https://github.com/o/r/pull/7"],
  "headSha": "…",
  "nextStep": "Move it to Ready to retry",
  "resolved": { "action": "Closed MET-11 and moved MET-9 to Done" },
  "source": "loop"
}
```

`kind` is `needs_input`, `needs_human` or `notice`. `headSha` names the PR head the stop is about when it has one. `nextStep` is the fixed line for the reason.
`resolved` is set when a deterministic resolver settled the stop (a turn-capped review, a
merged-before-QA parent, an empty QA round); `source` is `idle` for the 30-minute idle watchdog.
The dedup key includes the head sha, so a later head of the same PR posts its own notice. It
lives in `thread.json` metadata, so a replayed settle posts once. An old `thread.jsonl` with no
notice items still loads.

### Question routes (MET-315, D-073)

A D-011 escalation that carries a question appends a `question` item to the thread and
publishes a durable `coordinator.question` event (docs/COORDINATOR.md "Questions in the
chat"). `:id` is the question item's id, a uuid. The answer makes the same three writes a
Linear reply makes — comment, description append, the moved issues back to Ready — then
appends the `answer` item and publishes `coordinator.answer`. The route starts no harness
run and no chat turn; it never answers 409 `busy`.

| Status | Code | When |
|---|---|---|
| 200 | — | the answer item, after all three writes succeeded |
| 400 | `invalid_body` | a bad body, an unknown option, or a new answer missing both `answer` and `option` |
| 404 | `not_found` | no question with that id in the thread |
| 409 | `already_answered` | the question already has an answer item |
| 409 | `resolved` | the parent issue is no longer in Needs input (answered in Linear first) |
| 409 | `setup_incomplete` | the loop has not started |
| 409 | `idempotency_conflict` | the same key with a different body |
| 502 | `linear_error` | a Linear write failed after the validation, or the Linear gate is closed (`Linear limited until <ISO>`) |

If a Ready move fails after the description edit, the thread stores an
`answer_progress` item linked to the question and publishes the durable
`coordinator.answer_progress` event. The item records the original answer, optional
choice, comment URL, write key and completed moves. The question stays open until
the remaining moves succeed. A retry can send just a fresh `idempotencyKey`. The
route resumes with the stored answer and write key and returns the final `answer`
item on success. Successful response caching remains in memory.

`GET /api/coordinator/state` serves the coordinator's live state, `CoordinatorStateView`:
`{ state, kind?, issueKey?, also?, openCount, firstQuestionId? }` with `state` one of
`idle`, `polling`, `working`, `chatting`, `waiting`. The winner order is waiting, working,
chatting, polling, idle; under `waiting`, the highest other state that also holds is in
`also`. The same shape goes out as the ephemeral `coordinator.state` event on each change,
and a new client gets the latest one first on connect. This describes Main. A named
thread's state is `chatting` or `idle`, with `openCount: 0`. Its state events carry its
`threadId`.

## Metrics route (MET-288)
The types are `MetricsView`, `TicketMetricsRow`, `MetricsTotals` and `MetricTotal` in `packages/shared/src/ui.ts`. The rows come from `<project>/state/metrics.json` (`<repo>/.harnessd/state/metrics.json` with no Project) (docs/LOOP.md "Metrics"), so the route answers in setup too.

| Method | Path | Response |
|---|---|---|
| GET | `/api/metrics` | `MetricsView`: `{ "at", "loaded", "tickets": TicketMetricsRow[], "totals": MetricsTotals, "linear"?: LinearMetricsView }`. `loaded` is false while the metrics file has never loaded (MET-289). Optional `?limit=<1-9999>` keeps the newest rows; the totals still use every kept row. Another value is 400 `invalid_query`. `linear` is in memory only (D-094): `{ "lastTick"?: { "project", "requests", "complexity", "interval": "busy" \| "idle", "at" }, "hourly": { "requests", "complexity" }, "remaining"?, "limit"?, "resetAt"?, "limitedUntil"? }`; the last tick is that Project's latest, and the hourly sums count its last 60 kept ticks from the last hour |

- **TicketMetricsRow** is one parent issue, newest first: `{ parentId, key?, pickedAt?, doneAt?, canceledAt?, updatedAt?, runs: { coordinator, builder, reviewer, qa }, reviewRounds, qaRounds, prs: string[], needsInput, humanActions, stalls, stops: { "<class>": n }, tokens?, leadMinutes, zeroTouch }`. `leadMinutes` is null until both times are set. `zeroTouch` is true when `needsInput` and `humanActions` are 0.
- **MetricsTotals** holds `tickets` (the rows with both times) and one `MetricTotal` per total: `{ value, target, goal, met }`. `goal` is `at_most` or `at_least`. With no ticket to count, `value` and `met` are null.

| Total | Target | How |
|---|---|---|
| `leadMinutesMedian` | at most 30 | median of `leadMinutes` |
| `leadMinutesP90` | at most 90 | nearest rank: the value at rank ceil(0.9 × n) |
| `zeroTouchRate` | at least 0.9 | the fraction of the rows with `zeroTouch` |
| `runsPerPr` | at most 3 | builder, reviewer and QA runs of the rows with a merged PR, divided by their merged PRs |
| `reviewRoundsPerPr` | at most 2 | `reviewRounds` the same way |
| `qaRoundsPerPr` | at most 1 | `qaRounds` the same way |
| `ticketsPerDay` | at least 15 | rows with `doneAt` in the 7 days before `at`, divided by 7; a row with no `pickedAt` counts too |

```json
{ "at": "…", "tickets": [{ "parentId": "…", "key": "MET-40", "pickedAt": "…", "doneAt": "…", "runs": { "coordinator": 2, "builder": 1, "reviewer": 1, "qa": 1 }, "reviewRounds": 1, "qaRounds": 1, "prs": ["MET-41"], "needsInput": 0, "humanActions": 0, "stalls": 0, "stops": {}, "leadMinutes": 24, "zeroTouch": true }], "totals": { "tickets": 1, "leadMinutesMedian": { "value": 24, "target": 30, "goal": "at_most", "met": true }, "…": "…" } }
```

## Docs routes (MET-1045, D-093)
Three read-only GETs for the Docs view. They are Project routes: each one is served under `/api/projects/<name>/` and in its unscoped form, by the rule in "Projects". They write nothing. The types are in `packages/shared/src/docs.ts`.

| Method | Path | Response |
|---|---|---|
| GET | `/api/docs` | `DocsTree`: `{ "roots": DocsRoot[], "gitError"?: string }` |
| GET | `/api/docs/file?root=<id>&path=<rel>` | `DocsFileBody`: `{ "root", "path", "title", "content", "local", "gitError"? }`. `content` is the full text, frontmatter included |
| GET | `/api/docs/search?q=<text>` | `{ "hits": DocsSearchHit[] }`, each `{ "root", "path", "title", "snippet", "match": "title" \| "text" }` |

- **Roots.** One root per repo of the Project, in `repos` order (the working repo first). Its `id` and `name` are the D-097 repo name. One more root has `id` and `name` `vault`: the Project vault, `<project>/vault`. With no Project the roots are the daemon's repo and `<repo>/.harnessd/vault`. A `DocsRoot` is `{ id, name, kind: "repo" | "vault", folders: DocsFolder[], files: DocsFile[], truncated }`. A `DocsFolder` is `{ name, path, folders, files }`, and a `DocsFile` is `{ path, title, local }`. Paths are root-relative and `/`-separated.
- **What is listed.** A repo lists every `.md` and `.mdx` file at its top and under `docs/` at any depth. The vault lists every `.md` note. Both skip dot entries, `node_modules`, the worktrees folder and a symlink whose real path leaves the root. A root lists at most 5,000 files; past that, `truncated` is true.
- **Title.** The first `# ` heading, else the frontmatter `title` or `name`, else the file name.
- **Local.** A repo file is `local` when `git status --porcelain --untracked-files=all -- <listed paths>` reports it untracked, added or modified. The run has a fixed argv, no shell and a 5 s limit, once per repo per request. When git fails, no file is local and `gitError` says why. The Project vault is not in git, so its notes are never local. The legacy `<repo>/.harnessd/vault` follows the repo's status.
- **File checks.** `root` must be a listed root id, else 404 `unknown_root`. `path` must be relative and `/`-separated, end in `.md` or `.mdx`, and have no empty, `.`, `..` or dot-leading segment, no backslash and no control character, else 400 `invalid_path`. The real path of the file must stay inside the real path of the root, and the file must be in the listed set, else 404 `not_found`. A file over 1 MiB is 413 `too_large`.
- **Search.** Case-insensitive substring over the title and the text (frontmatter cut). Title hits come first, then text hits; within each, the working repo, the other repos in order, then the vault. The snippet is about 120 characters around the first text match. At most 50 hits. Files over 1 MiB are skipped. An empty or blank `q`, or one over 200 characters, is 400 `invalid_query`.

## Settings routes (MET-28)
The Settings pages use these routes (code: `packages/daemon/src/setup/routes.ts`, D-026). Every POST is loopback only, needs `content-type: application/json` and passes the Host check above, like every other route.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/loop` | | `LoopView`: `{ "state": "setup" \| "running", "blocking": string[], "repo"?, "limits"?, "linear"? }`; in setup, each read runs the checks again, so `blocking` lists the ids that block now. An optional `repo` names the repo for the sidebar, without its owner (MET-303). An optional `linear` is `{ limitedUntil?, remaining?, limit?, resetAt? }`, the shared gate's latest numbers (D-094); `limitedUntil` is the end of the current limit. An optional `selfUpdate` is `{ from, to, at, state, error? }` for the last self-update (MET-63), with `state` `pending`, `done`, `failed` or `blocked`; the Settings banner shows its commits |
| POST | `/api/start` | `{}` | the same, once the loop runs; 409 `setup_incomplete` names the blockers. Start runs the checks again, and again once more when one blocks, and names the blockers of that last run. The setup retry (docs/INSTALL.md) calls the same Start and stops on a 409 whose blockers are not transient |
| POST | `/api/harnesses/<id>/hold/end` | `{}` | MET-399: the owner ends the harness's hold. `200 { "harness", "ended": true, "hold": null, "endedAt" }` when a hold is in force; the hold is gone from loop state before the answer, so `GET /api/loop` lists none right after. `200 { "harness", "ended": false, "reason": "no_hold" }` when none is: nothing is written, logged or sent. `id` is a harness with an adapter (`opencode`, `codex`, `claude-code`); any other is 404 `not_found`. In setup: 409 `setup_incomplete` names the blockers. A body with keys is 400 `invalid_body`. No idempotency key: a second call is a no-op |
| GET | `/api/task-source` | | `{ "source": "linear" \| "markdown", "configured": "linear" \| "markdown" \| null }` (MET-392, D-087): the source the merged config selects, and the explicit `task_source` of the workspace `.harnessd/config.toml` (`null` when it sets none) |
| POST | `/api/task-source` | `{ "source": "linear" \| "markdown" }` | the same shape as GET. Writes top-level `task_source` to the workspace `.harnessd/config.toml` as a text edit that keeps comments, validates the whole file first and writes it atomically; 400 `invalid_body` for another value. A switch applies when the loop is next built, at daemon start or Start. No task is copied between sources. Picking `markdown` needs no Linear key |
| GET | `/api/harnesses` | | `{ "harnesses": HarnessCard[] }` for `claude-code`, `codex` and `opencode` |
| GET | `/api/harnesses/<id>/models` | | `{ "models": string[], "effort": string[], "modelEffort"?: { [model]: string[] }, "reason"? }`: the model ids and effort levels the harness itself lists (MET-305, MET-343); 404 `not_found` when `id` is not a setup harness. See "Model lists" below |
| POST | `/api/harnesses/<id>/models/check` | `{ "model": string }` | MET-1040: `{ "result": "ok" }`, `{ "result": "unknown_model", "message" }` or `{ "result": "not_checked", "reason": "limited" \| "auth" \| "timeout" \| "not_installed" \| "no_reply" }`. Runs one short test run with the typed model id. Each Project serves its own at `/api/projects/<name>/harnesses/<id>/models/check`, which runs in that Project's repo with its config. See "Model check" below. 400 `invalid_body` for any other body or an id the team save refuses; 404 `not_found` when `id` is not a setup harness |
| GET | `/api/harnesses/<id>/limits` | | `{ "source": boolean, "read"?: { "windows": [{ "usedPercent", "windowMinutes", "resetsAt"?, "label"? }] } \| { "reason": string }, "hold"?: { "until": string } }`: the live limit read with no model turn and the hold in force after it (MET-353, D-078). `source: false` means runs detect the limit (OpenCode). A read in flight is shared. Never a 500; 404 `not_found` when `id` is not a setup harness |
| POST | `/api/harnesses/<id>/recheck` | `{}` | MET-399: `{ "facts": [{ "fact": "cli" \| "auth" \| "models" \| "effort" \| "limits", "state": "ok" \| "warn" \| "fail", "detail", "changed" }] }`, one per fact in that order. Runs fresh `harness.<id>.cli` and `harness.<id>.auth` checks, reads the model and effort lists with the 5-minute cache skipped, and reads the limit through the shared limit reader. A held harness with no limit read (OpenCode) gets one probe run instead (docs/LOOP.md, Usage limits); an unheld one never does. `changed` compares each fact with its value before the call. Each fact streams one ephemeral `recheck` event as it finishes. A fact that fails is its own `fail`, never a 500; 404 `not_found` when `id` is not a setup harness |
| POST | `/api/harnesses/<id>/install` | `{}` | `Job`; for `opencode`, nothing runs: a `failed` job whose `manual` holds the installer to copy |
| POST | `/api/harnesses/<id>/update` | `{}` | `Job`; for `opencode`, runs `opencode upgrade` |
| POST | `/api/harnesses/<id>/signin` | `{}` | `Job`; 400 `not_installed` when the CLI is not found. Not for `opencode`: sign in per provider |
| GET | `/api/setup/opencode/models` | | `{ "models": string[], "reason"? }`: the `<provider>/<model>` ids `opencode models` lists |
| GET | `/api/setup/opencode/providers` | | `{ "providers": [{ "id", "signedIn", "required", "command" }], "reason"? }` |
| POST | `/api/setup/opencode/providers/<provider>/signin` | `{}` | `Job` with `provider`; 404 `unknown_provider` when the daemon's own set lacks it |
| POST | `/api/harnesses/<id>/path` | `{ "path": "/abs/path" }` or `{ "path": null }` | `{ "bin" }` |
| GET | `/api/team` | | `{ "agents": [{ "name", "role", "kind"?, "harness", "model", "effort", "skills"?, "instructions", "layers"?, "removable" }], "revision", "limits": { "token_budget": { "S", "M" }, "cached_token_weight", "revision" }, "skills": [{ "name", "roles" }] }`. `kind` is the role's kind (`builder`, `reviewer`, `qa`, `advisor`, `architect` or `coordinator`, D-101, D-109). `skills` (MET-396) lists the installed, enabled skills and the roles whose runs keep each; the member sheet shows a skill as not available for a role that is not in `roles`. Each agent's `skillsByLayer` (MET-396) is `{ "global"?, "repo"? }`: the `skills` list each config layer sets, with a missing key for a layer that sets none. When the owner turns every skill on, the member sheet makes one save with the revision it read: it clears the picked layer's list, except that a This repo save writes the whole role set when the global list narrows it. An All repos save only clears the global list, and the sheet says when the repo list still wins. `layers` (MET-395) lists the instruction layers in merge order: `{ "source": "global_agents_md" \| "repo_agents_md" \| "own_global" \| "own_repo", "file", "text" }`. A missing or empty layer still appears, with its file and `""`. The own layers name `agents/<name>.md` when that file holds the block, else `config.toml`. `instructions` stays the joined own text. |
| GET | `/api/roles` | | `{ "roles": [{ "name", "kind", "skills", "instructions", "areas", "preset", "source" }], "revision" }` (D-101). `source` is `preset`, `global`, `project` or `repo`; presets come first, then configured roles by name. Each Project also serves its own at `/api/projects/<name>/roles` |
| POST | `/api/roles` | `{ "roles": [{ "name", "kind", "skills"?, "instructions"?, "areas"? }], "revision", "layer"?: "project" \| "repo" \| "global" }` | the updated GET body. `roles` is the full desired list of writable role fields; GET's `preset` and `source` are not accepted. 400 `invalid_body` for a bad name, kind, shape or layer; 409 `stale_roles` when `revision` is no longer current; 409 `role_in_use` when removing a custom role that an agent uses |
| POST | `/api/limits/token-budget` | `{ "S"?, "M"?, "layer"?: "project" \| "repo" \| "global", "revision" }` | the `limits` object after the save (D-089). Each value is a positive integer and at least one is sent, else 400 `invalid_body`; a `revision` that is no longer current is 409 `stale_limits`. Writes only `[limits] token_budget` of the chosen config.toml; the running loop takes the new budget for its next start check |
| POST | `/api/team` | `{ "agents": [{ "name", "role", "harness", "model"?, "effort"?, "skills"?, "instructions"? }], "revision"?, "layer"?: "project" \| "repo" \| "global" }` | the new team, plus `shadowed` (`{ agent: [field] }`, on a global save), plus `synced` (files `harnessd sync` wrote) or `syncError`, and `stillInTeam` when a removed table's agent is still in the merged team; 409 `stale_team` when a sent `revision` is no longer current |

- **Self-update.** While the loop runs, GET /api/loop can return a `selfUpdate` field. It holds `{ from, to, at, state, error? }` for the last self-update. See docs/LOOP.md, “Self-update”.
- **limits** is set while the loop runs. It lists each harness hold in force (docs/LOOP.md "Usage limits"): `[{ "harness": "claude-code", "until": "…", "backoff": false }]`. `until` is the ISO time the hold ends. `backoff` is true when the harness gave no reset time, so `until` is the backoff's end. A hold whose time has passed is left out, even before the loop releases it. No hold gives `[]`. The type is `LoopView` and `HarnessLimit` in `packages/shared`.
- **linear** is set when the shared gate has a number to show (D-094): `{ "limitedUntil"?, "remaining"?, "limit"?, "resetAt"? }`. While `limitedUntil` is in the future every Linear call fails at once and the loop does no Linear work; the end is `loop.linear.limitedUntil`. A gate start or end publishes a new `loop` event.

  ```json
  { "state": "running", "blocking": [], "limits": [{ "harness": "claude-code", "until": "2026-11-20T18:37:00.000Z", "backoff": false }] }
  ```
- **HarnessCard** is `{ id, name, required, bin, checks, commands, job, capabilities? }`. `checks` are the status engine's `harness.<id>.*` checks, run for this harness whether an agent uses it or not. `required` is true when an agent uses it. `commands` are the setup commands as text, for a person to run by hand. `capabilities` (MET-305) is what the harness's adapter declares: `{ resume, interrupt, readOnly, streamingDeltas, models: { kind: "none" } | { kind: "cli", argv } }`, copied from the adapter's own constant. A view turns its controls on from these flags only, never from a harness name; the coordinator's harness menu lists only the `readOnly` ones (D-059). Unset means unknown, so everything stays off.
- **Setup commands are fixed.** Each action route runs one argv known in code: `npm install -g <package>`, `npm install -g <package>@latest`, and the CLI's own login (`claude auth login` or `codex login`) as a child process of the daemon, at the path the status engine checks (D-031). For OpenCode: `opencode upgrade`, and `opencode auth login --standalone -- <provider>` for a provider from the daemon's own set (D-037). No other app is started. The body must be `{}`; any key is a 400. No shell runs. One command runs per harness at a time (409 `busy`). A command gets SIGTERM after 10 minutes, and SIGKILL 5 s later. Config writes run one at a time.
- **OpenCode** (D-037). `models` runs `opencode models --standalone` with no shell and a 30 s limit. It keeps each line that matches `OPENCODE_MODEL` (`packages/shared/src/team.ts`) and caches the list for 5 minutes. A missing CLI, a timeout, an error or an empty list gives `models: []` and a `reason`, never a 500. `providers` runs `opencode auth list --format json --standalone` and reads only provider ids. It adds the providers that opencode agents name in `model` or `fallback_model`. `required` marks those. Provider sign-in accepts a path value only when it matches `^[a-z0-9][a-z0-9._-]{0,63}$` and the provider list holds it. It runs `opencode auth login --standalone -- <provider>` with the list's value, stdin closed. A provider that waits for a typed key fails the job; `manual` then holds the command to run in a terminal. No key is passed on the command line.
- **Job** is `{ id, harness, action, command, state, exitCode?, lines, startedAt, url?, code?, provider?, manual? }`. `state` is `running`, `ok` or `failed`. `lines` holds the last 200 output lines, with env secret values masked; they are not written to the daemon log. For sign-in, `url` is the first `https://` URL in the output and `code` is the first device code. The app opens `url` only on a click. Each change goes out as a durable `job` event on `/api/events`, so it has an `id:` and a reconnect replays it. A first connect gets the current jobs after the snapshots, as state without an `id:`.
- **Binary path** must be absolute, an executable file, and end in the CLI's own name (`/claude`, `/codex`), because the status engine and the loop run it. It is written to `[harnesses.<id>] bin` in `~/.harnessd/config.toml`. `null` removes it. Other lines of the file stay.
- **Model lists (MET-343).** The route runs only the harness CLI, never a vendor HTTP API (D-002). The adapter's capabilities pick the source:
  - `claude-code` (`models.kind: "claude-help"`): Claude Code 2.1.346 has no model listing command. The route runs `claude --help` and reads the aliases that the `--model` text names, such as `fable`, `opus` and `sonnet`, and the levels that the `--effort` text names. MET-1040: the full ids in `CLAUDE_CODE_KNOWN_MODELS` (`packages/shared/src/index.ts`) come after the aliases, with no duplicates. That list is the documented fallback; see docs/CONFIG.md, "Where each model list comes from".
  - `codex` (`models.kind: "codex-app-server"`): the route starts `codex app-server` once and sends `initialize` and `model/list` with `includeHidden: true` on stdin. MET-1040: while an answer has a `nextCursor`, the route sends the next `model/list` (ids 1, 2, 3 and on) with that `cursor` on the same process, up to 20 pages, inside one 5 s budget for the whole read. Then stdin closes and the process exits. This is a CLI call, not the run transport (D-032). Visible models come first in answer order, then hidden ones. A failed page after page 1 keeps the pages already read and writes the reason to the daemon log. `modelEffort` holds each model's own levels; they win over `effort` for that model.
  - `opencode` (`models.kind: "cli"`): the same read and cache as `/api/setup/opencode/models`. `effort` is empty: the model's `#variant` picks it (D-036).
  - `models.kind: "none"` runs nothing and answers `{ "models": [], "effort": [] }`.

  `effort` is the adapter's effort list, or the live list when the CLI names one. A list stays cached for 5 minutes. A failed list answers `{ "models": [], "effort", "reason" }`, so a menu still takes free text. The reason never holds the CLI's error output.
- **Model check (MET-1040).** A menu checks a typed model id with `POST /api/harnesses/<id>/models/check` before it saves it. A pick from the live list runs no check. The route first runs `validateModelId` (`packages/shared/src/team.ts`), the rule the team save uses, so an id that starts with `-` never reaches argv. Then it runs one turn through the harness's own adapter: its fixed argv, no shell, the id as one item after `--model` (or `-m`), the D-031 isolation flags, the D-059 read-only tools, one turn (two for OpenCode, which counts a step when it starts), a 60 s limit and a prompt that asks for a one-word reply. A run that ends `ok` answers `ok`. A run the turn cap stopped answers `ok` only when the model's reply came first; with no reply it answers `not_checked` with `no_reply`. A usage limit, a sign-in error (for Claude Code: "Invalid API key", "Please run /login", "Not logged in" and the like), a timeout or a missing CLI answers `not_checked` with that reason: it says nothing about the id. The picker checks in the Project it saves to, and a check that answers after the harness, the member or the Project changed is dropped. "Saved, not checked" shows only after the save went through; a failed save keeps the field open with "Not saved.", and Enter tries the save again with no second check. Any other failure answers `unknown_model` with the harness's message, env secret values masked, cut to 300 characters. The check spends a few tokens, so it runs only on this route, never from doctor, start or `GET /api/status` (D-023).
- **Team.** The rows are checked by `validateTeam` (`packages/shared/src/team.ts`): names are lowercase letters, digits, `-` and `_`; a role is one of the merged roles (the five presets plus `[roles.*]`), a harness comes from the config schema, and the team has exactly one agent whose role kind is `coordinator`. An `effort` must be in the harness's effort list, and each `skills` name must be an installed skill (MET-343). `instructions` is plain text up to 20,000 characters; newlines and tabs are allowed. A row that leaves out `effort`, `skills` or `instructions` keeps the agent's value. An empty value (`""` or `[]`) removes the key. A harness change that leaves out `effort` drops it, because a level belongs to one harness. A row left out of the list removes the agent's table from the workspace config.toml. An agent that the workspace file does not hold (a pure default, or one from `~/.harnessd/config.toml`) cannot be removed. A removed default or global agent comes back after the merge (D-010), and the answer lists its name in `stillInTeam`. When the chosen layer's `agents/<name>.md` holds the member's instructions, a save rewrites only that file's body and keeps its frontmatter; no `instructions` key goes into config.toml (MET-395, D-089). A save writes only the edited layer's text. When `instructions` is the only change and the layer keeps them in config.toml, the save writes only the `instructions` key: the layer keeps its own `role`, `harness` and `model`, and a new table gets only `role` and `instructions`, so a save under All repos never copies a repo override into the global file (MET-396). Only changed agents are written, to `[agents.<name>]` tables of `<repo>/.harnessd/config.toml`. **Layer (MET-387, D-086).** `layer` is `"repo"` (the default when missing) or `"global"`; any other value is a 400 `invalid_body`. `repo` writes `<repo>/.harnessd/config.toml` as above. `global` writes the same `[agents.<name>]` tables in `<globalDir>/config.toml` with the same text editor, so every comment and every other table stays, `[secrets.*]` included. The result is checked with the config validator for that file before it is written, under the same file lock the secret store uses, and then sync runs. A save removes only tables of the chosen layer: a row left out of a global save is removed only when the global file holds that table, and otherwise it is the 400 above. A new agent added on the global layer gets its character in the same write. The `revision` covers the merged team, so a save from either layer makes the other's stale save a 409 `stale_team`. When a global save sets a key that the repo's own table still sets, the write still goes to global and the answer's `shadowed` lists those fields for each agent; the merge order stays global, then workspace, then agent. **Project layer (MET-403, D-091).** `layer` may also be `"project"`. When a Project lists the repo, `project` is the default for a missing `layer`, and it writes the `[agents.<name>]` tables and `agents/<name>.md` bodies of `<project>/config.toml` with the same editor, validator and file lock as a global save; `shadowed` lists the fields the repo table still sets. `"project"` with no Project is a 400 `invalid_body`. `repo` and `global` still work as before; a global save edits only the template for new Projects, since a Project with its own roster leaves the global agent tables out of its merge. The response shape does not change. `POST /api/limits/token-budget` takes `layer` the same way, and its `revision` also covers the Project file. A row whose model is empty writes `model = ""`, the harness default: the merge and the dispatch treat that key as no model, so a harness switch or a "Harness default" pick clears any model the built-in roster or `~/.harnessd/config.toml` set for the agent. The new file is checked with the config validator before it is written; an invalid team writes nothing. Then `harnessd sync` runs. GET /api/team answers with a `revision`, a hash of the rows; a POST that carries a `revision` is a 409 `stale_team` when the team has changed since, so a queued picker save cannot overwrite another surface's save — the Team view then reads the roster again and saves once more. The Team view and the chat composer send the whole list they just read, with only the one member's harness, model or effort changed (MET-305, MET-344). The member sheet picks effort; the Team card has no effort menu (D-090). Only an effort pick sends `effort`; the other rows leave it out, so each keeps its level. Picking a harness resets that member's model to the harness default and drops its effort. The model menu lists the route's live ids and also takes a typed id, so a failed list never blocks a pick. A row may carry `fallbacks` (D-085). A missing key keeps the agent's list. An array of `{ harness, model? }` writes `fallbacks = [...]` as inline tables in the workspace `[agents.<name>]` table and removes `fallback_harness` and `fallback_model` from it; `[]` writes `fallbacks = []` (the main harness only); `null` removes `fallbacks`, `fallback_harness` and `fallback_model`, so the role order applies. A repeated or unknown harness is a 400. Each GET /api/team agent has `fallbacks` (`{ harness, model }[]`, model `""` for the harness default: the explicit list, the legacy pair as one item, or `[]`) and `fallbacksSource` (`list`, `legacy` or `role`). The `revision` hashes them, so a fallback edit from another surface makes a stale save a 409 `stale_team`. The `agents` event gives each agent an optional `chain` (`{ harness, model, source: "main" | "fallback" | "role", skip?: "not_installed" | "not_signed_in" | "limited" | "no_adapter", until? }[]`) and `next`, the index of the first step with no `skip`; `until` is the end of a hold. They come from the same code as the run order (`harnessForRun`) and ignore a per-issue harness switch. `next` is missing when no step is usable. The event is published again when a hold starts or ends and when a harness check changes. An older daemon sends neither field. After a successful save, a running loop refreshes its agent table from the merged config and publishes an `agents` event, so the next dispatch uses the new harness and model; a run in flight keeps its own.
- **Roles (MET-1064, D-101).** `GET /api/roles` answers the merged role records in role order. `POST /api/roles` takes the full list of writable role fields (`name`, `kind`, `skills?`, `instructions?`, `areas?`), `revision` and optional `layer`; the list shape is validated first (role-name regex, valid kind, array of strings, no duplicate names) and a bad body or layer is 400 `invalid_body`. `layer` defaults to `project` when a Project lists the repo, else `repo`, and accepts `global`, `project` or `repo`; `"project"` with no Project is 400 `invalid_body`. The route compares the posted list with the merged roles and writes only changed role fields to `[roles.<name>]` tables of the chosen layer with the config text editor, keeping comments and every other table. Only the chosen layer's tables can be removed: omitting a preset removes only that layer's override and the preset stays; omitting a custom role removes its table, but 409 `role_in_use` when any merged agent uses it, and a custom role set outside the chosen layer is 400 `invalid_body`. Before writing, the whole target config is validated and the merged config is checked for valid agent roles and a valid Team. A posted `revision` that no longer matches is 409 `stale_roles`, so a queued save never overwrites another surface's change. The response is the updated GET body. A running loop refreshes its role map after the write. The ctl commands are `role list`, `role set` and `role remove` (docs/CTL.md).
- **Workflow (MET-1077, D-103).** The workflow is a versioned store at `<project>/state/workflow.json`, or `<repo>/.harnessd/state/workflow.json` in the legacy layout. Version 1 is the built-in default and no file exists until the first edit; the first edit writes version 1 and version 2 together. Versions are never deleted. A version is `{ "version", "at", "by", "basedOn", "ownerConfirmed"?, "stages" }`; a stage is `{ "id", "kind", "role"?, "when", "pass", "maxRounds"?, "onFail" }`. The `grill` and `plan` stages keep kind `coordinator`, and their `role` may name a role of kind `architect` or `coordinator` (D-109); every other stage's `role` must match its kind. `GET /api/workflow` answers the current version and its stages. `POST /api/workflow` takes `{ "stages", "revision", "ownerConfirmed"? }` and appends the next version when `revision` equals the current version. `GET /api/workflow/history` answers `{ "current", "versions" }`, every version with its time, author, `basedOn`, stages and the stage ids it changed (`changedStages` and `changed`). `POST /api/workflow/undo` takes `{ "revision", "ownerConfirmed"? }` and appends version N+1 with the stages of the current version's `basedOn`, setting the new `basedOn` to that version's `basedOn` so a repeated undo walks the chain. A bad stage is 400 `invalid_workflow` with `{ "field", "message" }` (for example field `stages[2].role`); an advisor kind answers `stages[n].kind` with `advisor has no stage logic yet`. A stale `revision` is 409 `stale_workflow`. A weakening edit or undo removes review or QA, changes their `when` from `always` to `scope`, or changes the merge gate from `human` to `auto`; it is 409 `weakens_gate` naming the stages unless `ownerConfirmed` is `true`, and the saved version records `ownerConfirmed`. Undo at version 1 is 409 `nothing_to_undo`. The four routes are served both unscoped and under `/api/projects/<name>/`. The ctl commands are `workflow show`, `workflow set`, `workflow history` and `workflow undo` (docs/CTL.md).
- **Secrets.** Harness keys go in through each CLI's own sign-in. The Linear key and the Slack webhook go in through the secret routes below. No route returns a secret.

## Secret routes (MET-33)
Settings, Connections saves the Linear key and the Slack webhook url with these routes (code: `packages/daemon/src/secrets/`, D-030). They are write-only.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/secrets` | | `{ "secrets": SecretState[] }` |
| POST | `/api/secrets/linear.api_key` | `{ "value": "…" }` | `{ "secret": SecretState, "checks": Check[] }` |
| POST | `/api/secrets/slack.webhook_url` | `{ "value": "…" }` | the same |
| POST | `/api/secrets/linear.api_key/remove` | `{}` | the same |
| POST | `/api/secrets/slack.webhook_url/remove` | `{}` | the same |

- **SecretState** is `{ "id", "set": boolean, "source": "saved" | "1Password" | "env" | null }`. It never holds the value or the reference.
- **value** is the secret, or a reference: `op://vault/item/field` or `env:NAME` (docs/CONFIG.md "Secrets"). A value goes to `~/.harnessd/secrets/<id>`; a reference goes to `~/.harnessd/config.toml`. Saving one removes the other.
- **checks** are that connection's checks, run again after the change: `linear.*` or `slack.*`. A value that a check echoes is masked.
- **Fixed ids.** Each id has its own route, so no text from a request names a file. Any other path is 404.
- **Errors.** A bad body or a value the store refuses is 400 `invalid_body`. A broken global config.toml is 400 `invalid_config`, and nothing is written. No error, response, log line or event repeats a value. The log gets one line per change, such as `settings: saved linear.api_key (saved)`.
- The routes pass the same checks as every other route: loopback Host (403), `content-type: application/json` (415), 64 KiB (413).

### A Project's own Linear key (MET-409)
A Project may keep its own Linear key. It has two fixed, write-only routes:

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/projects/<name>/secrets/linear.api_key` | `{ "value": "…" }` | `{ "secret": ProjectSecretState, "checks": Check[] }` |
| POST | `/api/projects/<name>/secrets/linear.api_key/remove` | `{}` | the same |
| GET | `/api/projects/<name>/linear/adoption` | | `LinearAdoption` |
| POST | `/api/projects/<name>/linear/propose` | `{}` | `{ "messageId", "turnId", "seq" }` (202) |
| POST | `/api/projects/<name>/linear/adopt` | `LinearAdoptRequest` | `LinearAdoption` |

- **ProjectSecretState** is `{ "project", "id", "set": boolean, "source": "saved (Project)" | "saved" | "1Password" | "env" | null, "stored": boolean }`. `stored` is true when the Project's own value is saved.
- The value goes to `~/.harnessd/secrets/project.<name>.linear.api_key`, in the same `0700` folder, mode `0600`, through a temp file and a rename. A reference (`op://`, `env:`) is refused with 400 `invalid_body`: references stay global only, and a Project layer may not set `[secrets.*]` (D-091).
- `<name>` must match the D-091 pattern and name a Project the daemon runs; else 404 `unknown_project`. No request text names a file.
- `checks` are the `linear.*` checks of that Project's working repo, run again, with values masked.
- **Lookup for a Project's loop and checks:** its own saved key, then the global `linear.api_key` (saved value or reference), then `LINEAR_API_KEY`. The loop reads the key on each Linear request, so a save needs no restart. The status engine names the Project's own key `saved (Project)`. When a Project uses Linear and no key resolves, `linear.key` keeps that Project in setup.
- **On a save** (MET-460, D-095, D-096) the daemon appends one `notice` item to the Project's coordinator thread, with reason `A Linear workspace was connected` and next step `Read the proposal and confirm it in this chat`, then starts one survey turn with `POST`-equivalent text. When a chat turn already runs it posts only the notice and starts no turn; the turn runs in setup as well, because adoption can itself keep the Project there. A notice or turn failure never fails the key save.

```sh
curl -s -X POST -H 'content-type: application/json' -d '{"value":"op://Private/Linear/credential"}' http://127.0.0.1:4747/api/secrets/linear.api_key
# {"secret":{"id":"linear.api_key","set":true,"source":"1Password"},"checks":[…]}
```

New routes are added as `Route` values (`{ method, path, handler }`) through `startDaemon({ routes })`. The handler returns the JSON body of a 200, a `RawBody` (a file), or an `EventStream`, or throws `HttpError(status, code)`.
