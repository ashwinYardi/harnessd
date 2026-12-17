# The autonomy loop

`harnessd run` polls each Project’s task source, grills and plans each Ready issue, runs one builder on the issue itself, has the reviewer and QA check its PR and merges what passes the gate (SPEC "Autonomy loop" steps 1 to 7, D-010, D-012, D-013, D-014, D-110). Code: `packages/daemon/src/coordinator/loop.ts`.

Agents and the coordinator talk through typed messages: see docs/PROTOCOL.md (D-065). The loop writes its `triage` messages as Linear comments (D-068).

## Running it
```sh
harnessd run [dir] [--once] [--interval <seconds>] [--permission-mode <mode>]
```
- The key comes from the secret lookup: a value or reference saved in Settings, then `LINEAR_API_KEY` (D-030, docs/CONFIG.md "Secrets"). It is read on each Linear request, so a new key applies on the next tick. Without one, `--once` stops with an error, and a long run waits in setup (D-026).
- GitHub goes through the `gh` CLI (D-002), with whatever auth `gh` has: `GH_TOKEN`, `GITHUB_TOKEN` or `gh auth login`. harnessd never reads or stores a GitHub token. `HARNESSD_GH_BIN` points at another `gh` binary.
- `linear.team_id` (a team key such as `MET`, or its UUID) is required. `linear.project` (a name or UUID) is optional. Both live in `.harnessd/config.toml`.
- **Checks at start.** Before the loop starts, `harnessd run` runs the checks of `harnessd doctor` (docs/INSTALL.md). A `warn` is printed and the loop starts (D-023). A blocking check that failed by timeout runs the checks again, up to 3 runs in total with a 15 s limit; a check that passes on a retry starts the loop with no Start press (D-042). On any other `fail` or `missing`, or without a Linear key or `linear.team_id`, it prints each blocker with its fix. Then it serves the app in **setup** and waits: the loop starts when every required check passes and the owner presses Start in the app (`POST /api/start`, D-026). With `--once` it exits 1 instead.
- The loop ticks every 30 s while the Project is busy and every 120 s while it is idle; both are code constants, not config (D-094). `--interval <seconds>` pins the poll interval for that run instead of the default schedule. A board write through the app or ctl, `POST /api/start` and a resume schedule the next tick at once. `--once` runs one tick and waits for its runs to finish.
- Agents run with `--permission-mode auto` by default: nobody is there to approve prompts, and auto mode still screens risky actions. Each agent works in its own worktree (D-012), which keeps branches apart but is not a sandbox. `--permission-mode` overrides the default.
- The local API and the web UI (docs/API.md) start with the loop on `127.0.0.1:<daemon.port>` (default 4747). Open that url in a browser to see the board. Its url goes to `~/.harnessd/state/daemon.json`, which is removed on a clean stop. A port already in use stops the command with an error. Every Project loop in the daemon shares the port.
- Slack goes through `HARNESSD_SLACK_WEBHOOK_URL` (docs/INSTALL.md "Slack"). Without it, the start lines include one warning and nothing is posted. A due daily summary is checked at start and every minute.
- SIGINT or SIGTERM stops the polling. Runs already started are allowed to finish. Queued Slack posts get up to 5 s.

### Projects

On startup, `harnessd run` first migrates the cwd repo into a Project when applicable (D-091).
It then builds a loop for each Project in name order. If there are no Projects, it logs that
the legacy cwd loop will run on its own. A Project works in its first listed repo. Startup
names that repo once when the Project lists additional repos.

Each loop merges the global, Project and working repo layers in that order. The working repo
supplies worktrees, `[qa]`, `[merge]`, markdown tasks under `.harnessd/tasks` and the
coordinator chat cwd. The Project owns its team, Ready queue, task source, coordinator thread
and session, vault, and `state/loop.json`, metrics and summary files. Worktree sync uses
these same layers. The memory MCP `project` scope and grill notes and drafts use the Project vault.

A blocking harness check keeps all Projects in setup. A failed config or task-source check
affects its own Project. The `tasks.source.shared` check keeps later Projects in setup when
they select the same Linear team and project filter. Its detail names the first Project by name.
Markdown queues live in their working repos and do not collide.

The scheduler shares the global `limits.max_projects` (default 2) and `limits.max_runs`
(default 4) caps across the daemon. Each Project also has `max_parents` and `max_concurrent`
(both default 1). A harness hold applies in every Project. One pause flag and the pause API
stop runs across the daemon. Slack uses one webhook, prefixes notices with the Project name
when there are two or more Projects, and groups the daily summary by Project.


## One tick
1. **Re-queue.** Any run recorded in `loop.json` that this process does not own was left by a previous process. Its worktree is removed unless it holds unshipped work; then it is kept and the sub-issue resumes in it. Its sub-issue goes back to Ready, with no attempt counted. A run a pause had already marked keeps its worktree (see Pause).
2. **Pause check.** The pause flag is re-read. If it is set, anything still running is cancelled and the tick stops.
3. **Release holds.** A usage-limit hold whose time has passed ends (see Usage limits).
4. **Retry pending writes.** Finish a Ready move a network error blocked, post unfinished GitHub reviews, and finish the Linear writes for verdicts in `pendingQa` or `pendingReview`. Each retry skips completed writes.
5. **State repair.** A shipped part that Linear moved back to In Progress goes to In Review again, before dispatch (see Ship). A split record whose parent is Done or Canceled is dropped (see Split).
6. **Orphan sweep.** Every tick moves each part or QA sub-issue listed in a split record that Linear shows In Progress with no run in flight, no `pendingQa` record, no `shipped` record and no `pendingRequeue` entry back to Ready, with one line: `<key>: In Progress with no run, back to Ready` (MET-214, MET-267, D-039, D-057, D-058). A split parent is never moved, because it is In Progress by design. A read or move a network error blocked waits for the next tick.
7. **Merge.** Every QA approval recorded in `loop.json` goes one step through the merge gate (see Merge).
8. **Dispatch** eligible sub-issues of admitted parents, then **split** the Ready issues the queue admits, then **dispatch** again.
9. **Save** `loop.json`.

The Linear client drops its connection pool after a network-class request error. A tick with any Linear network-class error advances an in-memory streak, and a clean tick clears it. On the third consecutive failed tick the loop resets the pool again, logs `Linear unreachable for 3 ticks, connections reset`, and clears the streak (D-058).

## Task source (D-087)
Every task-tool call goes through one `TaskSource` interface (`packages/daemon/src/tasks/source.ts`). Linear is its first source. The loop, the board route, the issue write routes (D-073), `harnessd ctl` and the coordinator chat use only the interface. `ctl` and the chat call the daemon's issue routes, so they reach a source through the board writer.

A source gets its scope (for Linear, the team and project) when it is built. No method takes a team argument. Every source supports Backlog, Ready, In Progress, In Review, Done, Needs input and Canceled. `sortOrder` is the manual order, ascending, top first. A failure is a `TaskSourceError` with a `code`. The code `not_found` is a missing issue.

| Verb | Method |
| --- | --- |
| list board | `listBoard`, `listBoardChildren` |
| list Ready | `listReady`, `listReadyContaining` |
| read | `getIssue`, `readIssue` |
| create | `createIssue` |
| edit | `updateIssue`, `updateDescription` |
| move state only | `moveTo` |
| move state and order | `updateIssue` with state and `sortOrder` |
| comment | `comment` |
| sub-tasks | `createSubIssue`, `listChildren` |
| blocks | `createBlocksRelation` |
| health | `probe`, and the optional `resetConnections` |

Which step calls which method:
- **Split** reads Ready issues with `listReadyContaining` and `listReady`, reads parts with `listChildren`, and files them with `createSubIssue` and `createBlocksRelation`.
- **Dispatch, ship, review, QA and merge** read with `getIssue` and `listChildren`, and write with `moveTo` and `comment`. A description rewrite uses `updateDescription`.
- **The board** reads `listBoard` through the 15 s cache. The cache, the write-through upsert and the `board` event sit above the interface and serve any source (D-024). The cache polls only while at least one event-stream client is connected.
- **The issue routes** read with `readIssue` and `listBoardChildren`, and write with `createIssue`, `updateIssue` and `comment`. `not_found` answers 404. Any other source error answers 502: `linear_error` for Linear, `task_source_error` for markdown (D-088).
- **Triage** calls `probe` for the intake check (D-068). After 3 failed ticks the loop calls `resetConnections` when the source has it (D-058).

### The tick read and the limit gate (D-094)

Each Project tick starts with one paged board query, the tick read. Its rows carry id, state, parentId, sortOrder, labels and updatedAt, and every step of that tick reads them instead of calling `getIssue`, `listChildren`, `listReady` or `listReadyContaining`; children come from `parentId`. A fresh read happens only when a tracked issue is missing from the tick read (for example Canceled), or when a step needs a description newer than the cached copy. Split recovery also falls back to one direct `listChildren` when a recorded part or QA id is absent from the tick read, because the board omits Canceled and older completed children; canceled parts then count as gone and the parent is grilled again instead of looping on a stale read. Every write applies its returned fields to the tick read and the board source with the D-073 upsert, and an older `updatedAt` never replaces a newer copy. The tick read feeds the board source, so its 15 s poll reuses it within the TTL.

A few re-reads stay outside the tick read on purpose. The child read after the grill and plan is always direct: the grill and plan can change children mid-tick, and interrupted split repair on a source with no tick read reads directly too (D-096). A reused part from that read joins the tick read before its split adds a successor, so the successor's blocker is visible to dispatch. The Done-when normalization keeps one direct `getIssue` before the comment, after the comment and after the description write, because it guards against a stale Linear read. Each one is listed here.

One `LinearLimitGate` per API key is shared by every Linear client in the daemon (each Project loop, the board poll, the writer, the status checks and the intake probe). Every answer's `X-RateLimit-Requests-*`, `X-RateLimit-Complexity-*` and `X-Complexity` headers are read. A 429 or `RATELIMITED` answer, or a success with Remaining 0, closes the gate until the latest exhausted Reset plus up to 30 s of jitter; with no Reset it uses Retry-After, then a 15-minute backoff that doubles to at most an hour. While closed, every call fails at once with `Linear limited until <ISO>` and sends no request. The first call after the reset goes out normally, so the loop resumes with no restart.

While the gate is closed a tick does no Linear work: no grill, plan, dispatch, settle or repair. Runs in flight finish, and their writes wait in the existing pending records. The loop logs `Linear limited until HH:MM` once and `Linear limit over, resuming` once. The `linear.key`, `linear.team`, `linear.states` and `linear.adopted` checks make no call and report `warn` with `Linear limited until <ISO>`, never `fail` or `missing`. A board write answers 502 `linear_error` with the limit message and saves no idempotency answer. The limit state is memory only; `loop.json` and `holds.json` gain no key. Rate limiting is the D-068 `external` class and never permanent: it counts no attempt, QA failure, review round or harness switch, never pauses intake and sends no notice; the gate replaces the 15-minute external backoff for Linear.

The board writer also needs the name lookups of D-073 (`findProject`, `findMilestone`, `findState`, `labelIdsAfter`). The Linear source implements them. A source without them gets the identity lookups: a name stands for its own id.

`task_source` in `.harnessd/config.toml` selects the source (docs/CONFIG.md). A registry (`tasks/registry.ts`) maps each id to a factory. The Linear checks (`linear.key`, `linear.team`, `linear.states`, `linear.adopted`) run only for the `linear` source. A selected source with no factory gives the blocking check `tasks.source`, and the daemon stays in setup.

### Mapped states and adoption (D-096)
A Project connects one Linear workspace: the organization one key reaches. It uses one team. On connect, the coordinator reads the workspace through the read-only survey (docs/API.md) and proposes the structure in chat. The owner's confirmation is saved as the `[linear]` mapping and `adopted_at` (docs/CONFIG.md "Linear adoption").

**Connect, propose, confirm.** A Project key saved in the app, or `harnessd project connect-linear`, posts one notice to the coordinator thread and starts one survey turn, `A Linear workspace was connected. Run harnessd ctl linear survey and propose how this Project will use it.` A Project added from the app or API starts with `[linear] adopted = false`, so Start and dispatch wait for the confirmation. If a turn already runs only the notice is posted; `POST /api/projects/<name>/linear/propose` starts the turn later, and answers 409 `busy` while one runs (D-074). The adoption turn runs while the Project is in setup, because `linear.adopted` can itself keep it there; dispatch stays blocked until adoption passes. A resumed chat opened before the key was connected gets the full adoption instructions again on the proposal turn, not only the one-line survey request. The coordinator proposes the team, the Linear project and milestone (or none), the state mapping, the area labels and the title/body pattern, and posts a question card through `harnessd ctl question` for each unsure point: more than one team, no state that fits In Review or Needs input, or an unclear project or milestone. Every proposal ends with a final confirmation card, even one with no unsure point; a plain chat reply in setup is refused, so the card's answer is the confirmation. The owner answers the card, and that answer starts the next chat turn even in setup; after the owner says yes it calls `harnessd ctl linear adopt --json <file|->`; it never edits config.toml by hand. A Linear state is created only when the owner picks that option.

**After adoption**, the running loop's source takes the new team, project, states, milestone and area labels at the next tick boundary, after any in-flight tick settles, so a tick that read the old queue finishes before the switch. The adopt route reserves the new Ready queue without dropping the old claim, which keeps guarding the queue the live loop still polls, and commits the reservation at that switch; a failed adopt releases only its own reservation. A Markdown Project that adopts Linear gets a rebuilt Linear source for both the loop and the board writer. New issues created through the task source (`ctl create`, the board writer, review follow-ups and coordinator filing) default to the adopted team, project, milestone and area labels when the caller does not set them. The saved title pattern and body template are in the base prompt, so a fresh session files issues the confirmed way.

The Linear source resolves each harnessd state through `[linear.states]`, and keeps today's name when the map does not set it. That covers the Ready read, the Needs input scan, the board filter and tick read, moves, state lookups and new issues. Every issue the source reads carries harnessd's name in `state`, so the loop's `ready`, `done`, `in review` and `needs input` checks work, and the raw Linear name in `linearState` for the board card. The board columns keep harnessd's names and show the mapped Linear state on each card.

`linear.adopted` is a blocking check. A Project with a key and a `team_id`, and at least one new `[linear]` key but no `adopted_at`, is `missing` with the fix `Confirm the Linear proposal in the coordinator chat`, so it stays in setup and no grill or dispatch starts (D-026). A config with `team_id` but none of the new keys predates this change and counts as adopted, so an earlier Project does not stop. Adopting moves, edits and relabels no existing issue: the loop takes only the mapped Ready issues of the adopted team and project, in manual order. Linear stays the source of truth, and every write goes back through the Linear source.

### The markdown source (D-088)
With `task_source = "markdown"`, the work lives in the repo and needs no project tool. The source keeps one file per task in `<repo>/.harnessd/tasks/<key>.md`. Keys are `T-<n>`. The next key is the highest number in the folder plus 1. A key is never reused: cancel moves a task to Canceled and keeps the file. The `id` of a task is its key, and its `url` is the repo-relative path.

A task file has a frontmatter block, a body and an optional trailing comments section:

```
---
key: T-12
title: "Add the export button"
state: "Ready"
order: 12
priority: 2
size: M
area: "ui"
parent: T-3
blocks: ["T-13"]
labels: ["scope:full"]
created: 2026-12-01T10:00:00.000Z
updated: 2026-12-01T11:00:00.000Z
---

## Why

Why the work matters.

## Done when

- [ ] One checkable item per line.

## Links

- Spec, decision or issue links.

## Comments

### 2026-12-01T10:30:00.000Z · harnessd

The comment body, in markdown.
```

| Key | Type |
| --- | --- |
| `key` | `T-<n>`; must match the file name |
| `title` | string |
| `state` | Backlog, Ready, In Progress, In Review, Done, Needs input or Canceled |
| `order` | number, ascending, top first; it is the `sortOrder` |
| `priority` | 0 to 4 with Linear's meaning; 0 is none |
| `size` | S, M or L; the body line `**Size**: X` is the fallback |
| `area` | one area label |
| `parent` | a key, or absent |
| `blocks` | keys this task blocks |
| `labels` | optional; scope and model labels |
| `created`, `updated` | optional; ISO times that harnessd writes |

- **Reads.** Done when comes from the body through `parseDoneWhen`. `blockedBy` is not stored: it is every task whose `blocks` holds this key, minus Done and Canceled ones. `listChildren` is in creation order: `created`, then the key number. `listReady` sorts by `order`, then priority, then `created`.
- **Comments.** The last section is `## Comments`. Each comment is a `### <ISO time> · <author>` heading and a markdown body. The author is `harnessd` for the loop and the coordinator, and `owner` for the app and ctl. `comment` returns `<key>#<n>`. A description read or edit leaves this section out, so a Done when rewrite or an Owner answer never touches a comment.
- **Hand edits.** The owner may edit a file. A file that fails to parse is skipped, and one log line names it and the error, once per content. A hand edit shows on the board within the 15 s poll.
- **The `harnessd/tasks` branch.** Every change is one commit on `refs/heads/harnessd/tasks`, made with git plumbing: `git add -f` of the folder into a temp index, `write-tree`, `commit-tree` with the branch tip as parent, then `update-ref` with the old value. A commit snapshots the whole folder, so a hand edit lands in the next one. HEAD, the owner's index and the working branch never change. The branch is never pushed. A task change is never part of a part PR. The source adds `.harnessd/tasks/` to `.git/info/exclude`, so the folder stays out of `git status`, and it does not touch `.gitignore`.
- **Writes.** One in-process mutex serializes each write and its commit. A file is written to a temp file and renamed. A new file uses the exclusive `wx` flag, and a key collision takes the next number.
- **Errors.** A git commit failure is a source error with the code `git`. It is a code-class failure, not an external one, so it never pauses intake (D-068). The `probe` check `tasks.markdown` reads the folder and the ref and fails only on a filesystem or git error.
- **Self-update.** `.harnessd/tasks/` is on the kept-local-change list (D-042), so an edit to a tracked task file never blocks an update.

#### The fixture test
`coordinator/loop-markdown.test.ts` runs the whole loop on a repo with no Linear config: a temp git repo, a bare `origin`, the real markdown source, real worktrees and the real ship step. Fake adapters and a fake GitHub client stand in for the harness and the network. It drives these steps and asserts the task files, the comments and the `harnessd/tasks` commits:
1. A Ready task `T-1` is grilled and split into a part `T-2` and a QA task `T-3`, all files.
2. The part builds, and the daemon ships it: the PR is `T-2: <title>` on a `t-2-…` branch, and the task moves to In Review.
3. The reviewer approves, QA approves, and the merge gate squash-merges. The part, QA and parent files end Done.
4. No part branch, local or on `origin`, contains `.harnessd/tasks`, and `harnessd/tasks` is never pushed.
5. A grill escalation moves a task to Needs input. The Slack notice shows the key and `.harnessd/tasks/<key>.md`.

The board writer, ctl, the issue routes and the coordinator chat use the same source. Cancel is `move --state Canceled`. Chat names the active source in its base prompt.

### How to add a source
1. Implement `TaskSource` in `packages/daemon/src/tasks/`. Throw `TaskSourceError` with `not_found` for a missing issue.
2. Register a factory in `tasks/registry.ts`: its id, the ids of its own status checks, and `create(deps)`.
3. Add the id to `TASK_SOURCES` in `packages/shared/src/config.ts`.
4. Add its checks to the status engine, gated on the selected source.
5. Add tests on a fake source: the loop starts with no Linear key and no team, no `linear.*` check appears, and the issue routes map `not_found` to 404 and another error to 502.

## Workflow
The workflow is Project data in its own versioned store, `<project>/state/workflow.json` (or
`<repo>/.harnessd/state/workflow.json` in the legacy layout), read and written through
`GET/POST /api/workflow`, `GET /api/workflow/history` and `POST /api/workflow/undo` (D-101,
D-103). Version 1 is the built-in default and no file exists until the first edit; versions
are never deleted. The ctl commands are `workflow show`, `workflow set`, `workflow history`
and `workflow undo` (docs/CTL.md "Workflow versions").

A **stage** is `{ id, kind, role?, when, pass, maxRounds?, onFail }`. The stage ids and kinds
are fixed in code because each kind needs loop logic: `grill`, `plan`, `build`, `review`,
`qa`, `babysit`, `merge_gate`. `grill`, `plan`, `babysit` and `merge_gate` have kind
`coordinator`, `build` is `builder`, `review` is `reviewer` and `qa` is `qa`. The `grill`
and `plan` stages keep kind `coordinator` in the schema, so stored versions stay valid
(D-109). `grill`, `plan`, `build`, `babysit` and `merge_gate` are **required**; `review`
and `qa` are optional. The order is fixed: an unknown id, duplicate, wrong kind, missing
required stage or another order is refused. `role` is optional and must name an effective
role of the stage's kind. For `grill` and `plan`, `role` may name a role of kind `architect`
or `coordinator` (D-109). With no stage role, grill and plan run on the first agent of kind
`architect` in name order, else on the coordinator agent. An absent role keeps the preset
(`coordinator` for babysit and merge gate, `reviewer` for review, `qa` for qa; a build stage
with no role keeps the plan's role, then the owning role, then a `role:` label). `when` is `always` or `scope`: only review and qa may
use `scope`, and they default to it (D-084); every other stage takes only `always`. `pass` is
fixed per id (`grill` `no_escalation`, `plan` `plan_check`, `build` `shipped`, `review`
`approve`, `qa` `all_items`, `babysit` `merge_ready`); `merge_gate` allows `auto` (default)
or `human`, which always waits for the owner.

`maxRounds` is optional and keeps today's value when absent. `build` sets the failed run
attempts before Needs input (default `MAX_RUN_ATTEMPTS` 2, range 1 to 5); `qa` sets the QA
failure rounds before Needs input (default `QA_MAX_ROUNDS` 4, range 1 to 5); `babysit` sets
the babysit fix cap per part (default `BABYSIT_MAX_FIXES` 3, range 1 to 5). `grill`, `plan`,
`review` and `merge_gate` accept only 1, 2, 1 and 1. A stage value wins for parents pinned to
that version. `limits.qa_max_failures` now caps only the merge gate and failed review runs
(D-108). `onFail` on `review` and `qa` is `coordinator` (the
default: the D-062 review decision and the D-068 triage) or `needs_input` (every failure goes
straight to the owner and skips the coordinator decision and triage); every other stage takes
only `needs_input`. No value skips triage and goes straight to the builder.

**Default workflow, version 1.** In fixed order: `grill` (`always`, `no_escalation`),
`plan` (`always`, `plan_check`), `build` (`always`, `shipped`), `review` (`scope`,
`approve`, `onFail: coordinator`), `qa` (`scope`, `all_items`, `onFail: coordinator`),
`babysit` (`always`, `merge_ready`) and `merge_gate` (`always`, `pass: auto`). Version 1
resolves to today's loop exactly.

**Pins (MET-1078).** The loop pins a parent to the store's current version when it takes the
parent from Ready, at the grill start, in `loop.json`'s optional
`workflowPins: { "<parentId>": { "version": n, "at": "…" } }` key. It keeps the pin through
every stage, a send-back, Needs input, a retry, a harness switch and a restart. The tick's
state repair clears it when the parent is Done, Canceled or Backlog. A parent with no pin
reads as version 1 and is not repinned, so an old in-flight parent finishes on today's loop.
Two parents may run on different versions; an edit never alters a parent in progress, and
the next parent from Ready pins the new version. A malformed pin entry is dropped when the
file loads.

**Resolved behaviour.** A workflow with no `review` stage treats every part as review `no`,
so build goes straight to QA, then babysit and the merge gate, and QA dispatch and the merge
gate need no reviewer approval (D-084, D-102). Two exceptions keep a review, each with one
log line: a part that lists a protected path keeps the protected-path review floor, and a
parent `review:yes` label forces one review on the preset reviewer role. A workflow with no
`qa` stage treats every part as QA `none`. `when: always` on review or qa ignores the D-084
plan choice and scope labels that would turn the stage off, except the protected-path floor.
`onFail: needs_input` sends every review or QA failure straight to Needs input, skipping the
D-062 coordinator decision and the D-068 triage; `merge_gate` `pass: human` always waits for
the owner. No version can turn off green CI, the protected-path wait for a human, the
protected-path review floor or the D-084 scope labels; a version only adds strictness on top
of them (D-013, D-084). Stage `role`, when set, picks the grill, plan, reviewer and QA agent;
a build stage role overrides the plan role.

**Undo and the weakening rule.** Each edit or undo appends an immutable version, so running
parents keep their pins. Undo appends version N+1 with the stages of the current version's
`basedOn` and walks the edit chain on repeated use; undo at version 1 answers 409
`nothing_to_undo`. An edit or undo **weakens** the workflow when it removes a `review` or
`qa` stage, changes their `when` from `always` to `scope`, or changes `merge_gate` `pass`
from `human` to `auto`. The daemon refuses a weakening edit or undo with 409 `weakens_gate`
naming the stages unless the body sets `ownerConfirmed: true` (`--owner-confirmed` in ctl),
and the saved version records `ownerConfirmed`. A role that the current version or any pinned
version names cannot be removed: role removal answers 409 `role_in_use`.

## One builder per issue (D-110)

After grill and plan, harnessd creates no sub-issue. One builder builds the issue itself, on one branch, with one PR. The loop writes the plan's first part into the issue body as a part brief. The brief comes first and starts with the part marker. The issue as filed follows under **Issue as filed**. A re-plan replaces only the brief. `loop.json` keeps one split record per issue, with `self: true` and `parts: [<issue id>]`. `partPlans` keeps the stored plan under the issue id (D-109). The builder gets `.harnessd/plan.md` as before.

The builder is picked by the plan's role and level, as a part is (D-101, D-108). After the plan the issue stays Ready. Dispatch moves it to In Progress, the ship step to In Review, and the merge gate to Done.

QA runs as a stage on the issue's own PR when the issue is In Review and its one review passed (D-102). There is no QA sub-issue. The verdict goes to the issue as a comment, and to `loop.json` under the issue id. QA never moves the issue itself. A send-back moves it to Ready, and an escalation to Needs input. The D-108 progress rule, the cap of 4 rounds, re-QA with saved cases (D-052, D-056) and the triage classes (D-068) do not change. A QA run that a restart or a pause interrupts runs again. The issue stays In Review.

A plan may still have up to 6 parts. Part 1 builds on the issue. harnessd files each other part as a new issue in Backlog, in the same project, related to the original, with its own Done when. A sibling is not a child and never runs as a part. The original's Done when narrows to the items of part 1. The plan check limits do not change, so an issue gets at most 5 siblings. A sibling runs its own grill and plan once the owner moves it to Ready.

An issue with a child that is not a harnessd part is an epic. The loop never grills or builds it, and logs one line.

`limits.max_parents` counts issues in flight: issues built on themselves, and split parents from before this record. The overlap gate checks each issue's planned files (D-096, D-108).

A split record without `self` finishes on the old path: its sub-issues, its QA sub-issue, per-part QA and the old merge. New work never splits. The loop option `legacySplit` keeps the old path for tests only. Remove the old split path, the QA sub-issue code, `legacySplit` and their tests once no split record without `self` is left in any Project.

Log lines:
- `<key>: no stored plan for the issue, planning again next tick`
- `<key>: could not file a sibling issue, retrying next tick: <error>`
- `<key>: filed sibling <sibling key> in Backlog`
- `<key>: planned as one part (<role>), built on the issue`, with `; siblings <keys>` when there are siblings
- `<key> is an epic: it has child issues that are not harnessd parts, so the loop does not grill or build it`
- `<key>: could not read it for QA: <error>`
- `<key>: QA limited, it runs again`
- `<key>: interrupted QA dropped, it runs again`
- `<key>: QA stopped, it runs again`

## Split
Since D-110, new work does not split: see "One builder per issue". This section describes the old path. Only split records made before D-110 use it.

Every Ready issue without a part marker that the queue admits is first grilled (docs/COORDINATOR.md). The Ready column is the queue: `limits.max_parents` (default 1, D-108) caps the slots for split parents. The loop takes the top Ready parent in Linear's manual order (`sortOrder`, then priority, then oldest). Grill and plan hold no slot. A split parent takes a slot only when it passes the overlap gate and is not in Needs input. It keeps the slot until it is Done, Canceled, in Needs input or blocked by an overlap. Then it gives the slot back and keeps its split record. `loop.json` keeps the holders in `parentSlots`. A free slot goes to the waiting parent with the oldest split record. A holder is never preempted. A new grill starts only when a slot is free, fewer than `max_parents` split parents wait, and the run admission allows it. A parent without a split record, such as a grill escalation or a second bad plan, holds no slot. The other parents stay untouched in Ready.

Each waiting parent logs one line per wait, `<key> waits, <parent> is in flight`; with more than one holder the keys join with `, ` and the line says `are in flight`. A full backlog logs `<key> waits, <a>, <b> wait for a parent slot`. A parent that takes a slot logs `<key> takes a parent slot`. A holder that gives its slot back logs `<key> gives back its parent slot: <reason>`, where the reason is `needs input`, `overlaps <with> on <file list>` or `<holders> hold the slots`. A file list is the first sorted file and ` and <n> more` when it has more than one. The overlap wait line is `<key> waits, overlaps <with> on <file list>`. A wait line logs again only when its text changes, or the parent stops waiting and then waits again. `max_parents` sits next to `limits.max_concurrent` and does not replace it: `max_concurrent` still caps agent runs at once (Dispatch).
- If the grill escalates, the issue goes to Needs input.
- If the grill errors, the issue is retried on the next tick.

**Normalizing the Done-when list (D-011, D-063).** A grill may propose `normalizedDoneWhen` as a reversible ticket clarification. The proposal must contain 1 to 18 non-blank, single-line items and differ from the parent's parsed checklist. The loop discards a malformed proposal, a proposal for a parent without parsed items, or a proposal that accompanies an escalation. It logs `<key>: normalized Done when ignored (<why>)` and follows the grill outcome. A valid escalation still takes the parent to Needs input. Otherwise the planner uses the filed list when the proposal was discarded.

Before writing, the loop fetches the current issue. If its checklist changed during the grill, the loop logs the change and defers until the next tick for a fresh grill. Otherwise it posts the old/new comment first. A failed comment therefore writes nothing to the description, and the next tick retries the save and the comment together. After the comment, the loop fetches the issue again; if its checklist changed while commenting, the loop logs the change and leaves the newer edit in place. Otherwise it applies `replaceDoneWhen` to the current description, preserving other edits, saves it, and re-fetches the parsed issue for planning. The comment starts `**Coordinator**: normalized Done when (reversible ticket clarification, D-011). Old:` and shows the old checklist, then `New:` and the new one.

A failed description update leaves the parent in Ready. A failed comment writes nothing to the description, so the next tick can save the list and comment again; no normalized list is left without its old/new comment. The loop logs the write failure, skips the plan, and counts no failure.

The coordinator's harness then returns a plan as strict JSON:

```json
{
  "parts": [{
    "role": "backend",
    "title": "…",
    "size": "S",
    "level": "junior" | "senior",
    "goal": "one sentence",
    "doneWhen": [1, 2],
    "files": ["repo/relative/path.ts"],
    "repo": "name from the Project repos list",
    "signatures": ["export function name(arg: Type): Result in path/file.ts"],
    "steps": ["one action"],
    "tests": ["path/file.test.ts: test name: inputs → expected value or error"],
    "verify": [{ "run": "command", "expect": "what its output must show" }],
    "qa": "none" | "verify" | "repo",
    "review": "yes" | "no",
    "scopeReason": "one line that explains the review and QA choices",
    "outOfScope": "what this part leaves to another part",
    "doNotTouch": ["a file, function or behaviour to leave unchanged"],
    "decisions": [{ "id": "D-NNN", "line": "why it applies" }],
    "calls": [1, "a grill question this part follows"]
  }],
  "reason": "why the issue stayed one part, or why it split"
}
```

`role` is one of the configured builder roles, and `size` is `S` or `M`. Only the parts the plan lists are created.

**Levels and part assignment (D-101, MET-1073).** Each part may carry an optional `level`: `junior` or `senior`. A missing level means `senior`; any other value is a `shape` error and takes the D-049 one-retry rule. The plan prompt says to use `junior` only for an S part with a narrow change and no protected path, and `senior` otherwise. The split writes `**Level**: junior` or `**Level**: senior` next to the `**Repo**`, `**QA**` and `**Review**` lines in the part body. A reader returns `senior` for a body with no Level line, so older parts stay senior. At split, a junior part that lists a file matching its repo's `merge.protected_paths` becomes senior with one log line, `<key>: protected path <file>, level senior`. The plan is never sent back for this. Agents carry the same `junior` or `senior` level in config, and `GET /api/team` returns it; a missing agent level is `senior` (docs/CONFIG.md "Agent levels").

**Split rule (D-071).** A ticket is one part by default: the ticket already is the breakdown the owner and the coordinator made while planning. The coordinator splits only for a reason it states in `reason`, for example work that will not fit one part of size M, or independent chunks. Each extra part adds about 10 to 15 minutes of fixed cost (cold builder start, PR, CI, review, QA, merge, restart), and parts run one after another. A part is at most size M (D-014). `MAX_PLAN_PARTS` (6) is the hard upper bound.

**Roles and areas (D-101, D-071).** Each builder role owns file areas through its `areas` globs. For one file, the owner is the builder role whose matching positive area glob is most specific: specificity is the length of the glob's literal prefix before its first wildcard, and a tie goes to role order, then name. A part takes the role that owns most of its files, with ties in role order; a part with any UI-area file takes a role whose areas match that file (D-071). With the five presets, a part with a UI file still takes `frontend` and every other part takes `backend`. The plan check rejects a part whose role is not its owning role (`area_role`), and the fix names the owning role. The plan prompt lists the builder roles with their areas so the coordinator can pick the owning role. A frontend part may also change daemon, shared and CLI files. A frontend part that changes a file under `packages/daemon/` has a Verify command that runs the daemon tests (`daemon_verify`). QA of a mixed part browses the demo app only, so the daemon side is proved by tests and CI. The QA area, the QA mode and the skill set (impeccable) follow the role. When the coordinator splits by area, the backend part (shared types, API, daemon) comes first and blocks the frontend part, which builds against the merged contract. Docs changes go in the part whose code they describe; a part whose files all lie in a `docs` builder role's area goes to that role, and `docs_only_part` still keeps a multi-part plan from having a docs-only part. Parts that list the same file are chained with `blocks`.

**The role label and agents (D-101, D-049).** A `role:<name>` label on the parent overrides the plan. The match ignores case and surrounding whitespace, as the D-084 scope labels do, and one label applies to every part of that parent at split. It wins over the plan role and over `area_role` with one log line, and it never changes the part's level or the protected-path floor. A label added after the split does not change parts in progress. An unknown role name, a role whose kind is not `builder`, or two `role:` labels that name different roles is an error before any plan run: the parent goes to Needs input with one comment and one D-095 chat notice. The comment names the label and lists the builder roles, and the next step is `Fix the role label on <key> and move it to Ready`. No attempt is counted and no plan is spent. The plan rule `no_agent` rejects a part whose role has no agent, or a senior part whose role has no senior agent; the rejection names the role and the level, takes the D-049 retry, and then moves the parent to Needs input.

**Repos (D-097).** The plan prompt lists each Project repo as `<name>: <path>` with its origin slug. A repo's name is its folder base name; when two repos share one, the later ones get `-2`, `-3` in `repos` order. Each part carries an optional `repo` with one of those names; a missing field means the working repo, which is `repos[0]`. A name outside the list is a `shape` error and takes the one-retry rule. One part is one repo and one PR: each Files entry is a path in that one repo. A ticket that needs two repos splits into one part per repo, with the producer repo first, and the split chains them with `blocks` in plan order (D-040, D-071).

**Brief shape (D-049, D-109).** Each part has `goal`, `doneWhen`, `files`, `signatures`, `steps`, `tests`, `verify`, `outOfScope` and `doNotTouch`. Every field is non-empty except `signatures` (a list, empty only when the part changes no exported signature) and `tests` (empty only for a docs-only part). The sub-issue body shows `**Repo**: <name> (<origin slug>)` as the first brief line before **Goal**, then **Goal**, **Done when**, **Files**, **Signatures**, **Steps**, **Tests first**, **Verify**, **Out of scope** and **Do not touch** after the marker; **Signatures**, **Tests first** and **Do not touch** appear only when their list is non-empty. **Decisions**, **Grill calls**, **Why**, **Spec links** and **Size** follow. The part's own Done when replaces the parent's full checklist. There is no free-text **Brief** section. A body with no Repo line, such as an older part, runs in the working repo.

**Plan check (D-049, D-071, D-101, D-109).** The plan check holds sanity rules only, never a size trigger. The loop rejects a plan where a part has an empty field, or where one parent Done-when item is in no part. The `empty_field` rule needs `signatures`, `tests` (empty only for a docs-only part) and a non-empty `doNotTouch` (D-109). A part whose `repo` names no Project repo is a `shape` error (D-097). It also rejects a part whose role is not its owning role (`area_role`), a part whose role has no agent or a senior part whose role has no senior agent (`no_agent`), a frontend part before a backend part, and a docs-only part in a multi-part plan. A part has no Done-when or file cap. A Verify command that names a test runner or binary the repo does not provide is rejected too: the loop checks the executable after `pnpm exec`, `pnpm --filter … exec`, `npx` or `npm run` against the repo's package.json scripts and installed bins, and the error names the command and the runner the repo's own `test` script uses. A part whose Goal or Steps point the builder to a tracker comment or another issue of the parent's team, instead of copying the text in, is rejected as well (MET-289). A rejected plan goes back to the coordinator once with every error. A second bad plan moves the parent to Needs input.

**Plan rule ids (MET-253).** Every plan-check error names the plan rule it broke: `empty_field`, `area_role`, `no_agent`, `daemon_verify`, `part_order`, `docs_only_part`, `done_when_range`, `uncovered_item`, `qa_mode`, `qa_project`, `review_mode`, `unknown_runner` or `brief_pointer`. A reply that is not a plan gets the id `shape`. A second bad plan's comment names each failing rule once, with its decision (D-049, D-053 for `qa_mode`, D-084 for `qa_project` and `review_mode`, D-101 for `area_role` and `no_agent`, or D-071 for `daemon_verify`), the coordinator's fixed fix (for example `uncovered_item`: "cover every parent Done-when item in a part", `docs_only_part`: "keep a docs-only ticket as one part", or `area_role`: "set each part's role to the role that owns most of its files"), and the underlying errors. When the grill proposed a normalized Done-when list, the comment shows it and says whether it was saved or ignored, and why. The Needs-input notice's detail is the first rule and its fix on one line. The loop makes no extra model run for the fix. The three new brief fields use the `empty_field` rule (D-109).

**Role-scoped reading (D-044).** Each part names the decision records it depends on in `decisions`, one line each. A malformed entry makes the plan invalid. A well-formed id with no record file is dropped with one log line. The brief names those IDs and does not tell the agent to read the whole spec or every record. The builder reads its brief and the named records only.

**Grill calls (D-044).** Each part names the grill calls that apply to it in `calls`: the call numbers, or their question texts. The split writes them after the brief in the sub-issue body.

**Review and QA scope (D-084, D-097).** The plan sets, per part, `review` (`yes` or `no`, default `yes`), `qa` (`none`, `verify`, `repo` or `project`, default `repo`; `tests` and `agent` are aliases of `verify` and `repo`) and a `scopeReason` line. `verify` runs the part's Verify commands with no QA agent (D-053); `repo` runs the QA agent, with the live app when `[qa]` sets `kind`; `project` runs the QA agent with the part's repo app and every other Project repo app that has a `[qa]` kind (see QA); `none` runs no QA. The plan check rejects `verify` for a frontend part and for a part with no Verify command, rejects `none` for a frontend part (`qa_mode`), and rejects `review: no` unless every file the part lists ends in `.md` or `.mdx` and none matches `merge.protected_paths` (`review_mode`). `project` is accepted only when the Project lists at least two repos and at least two have `[qa]` kind, and its `scopeReason` says why one repo's app is not enough; otherwise the `qa_project` rule rejects it with the fix `set qa to repo` (D-097). The part body carries `**QA**: <scope>` and `**Review**: <yes|no>` after Verify. The owner overrides per ticket with a label on the parent: `review:yes`, `review:no`, `qa:none`, `qa:verify`, `qa:repo` or `qa:project` (case and surrounding spaces ignored; one label applies to every part). A label wins over the plan and over `qa_mode`. Where `project` is not valid for the Project, a `qa:project` label falls back to `repo` with one log line. `review:no` never beats the protected-path floor. Two labels of one group that disagree cancel; the plan choice stands and the loop logs `<key>: conflicting qa labels, plan choice kept` once. Dispatch, QA and the merge gate read the labels again on every tick; a run in flight finishes. The chat sets a label with `harnessd ctl edit <key> --add-label <name>`.

harnessd adds a QA sub-issue, "QA: <parent title>", when at least one part has a QA scope other than `none`. Only those parts block it (a Linear relation of type `blocks`), and its body lists only them. When every part is `none`, no QA sub-issue is created and the split note says `QA: none for every part, no QA sub-issue`. A `qa:none` label added later moves a QA sub-issue that covers no part that still needs QA to Canceled, with one comment.

**Serial parts (D-040, D-049).** When the split has more than one part, part 1 blocks part 2, part 2 blocks part 3, and so on. A part starts only after the part before it is merged (Done), so no two PRs of one parent are open at the same time. Cross-repo parts keep this rule: the plan puts the producer repo first. An interrupted split adds the missing relations on the next tick.

Sub-issues are Linear children of the parent, in the same team and project.
- They start in Ready and carry the parent's area label.
- Their body has the part marker, the fixed brief, Size, the decision IDs the part depends on, the grill calls it follows, Why and Spec links.

**Split note (D-049, D-084, D-097).** The parent comment lists each part with its key, role, size, repo, goal, files and a `Scope:` line, `review: <yes|no>, QA: <none|verify|repo|project> — <scopeReason>`; a label override reads `QA: verify (label qa:verify; plan: repo)`. A `project` part shows the reason why one repo's app is not enough next to that part; a choice that falls back to `repo` drops that reason. The part line says `on <repo>`; a body with no Repo line shows the working repo's name. It lists the QA sub-issue with its blockers. It always ends with `Reason: <reason>`, for a split and for a one-part plan. While `qa.kind` is missing, the first split note also carries `QA runs no live app: .harnessd/config.toml has no [qa] kind (docs/CONFIG.md).` just before the reason, once per repo (MET-180).

When the split is done, the parent moves to In Progress.

**Idempotent.** The first line of each sub-issue body is a plain-text marker (Linear may drop HTML comments), such as `harnessd part: backend`, `backend-2` or `qa`.
- The split reuses a child only from the explicit reuse set the caller passes, and only when that child is not Canceled or Done. With a split record, the set is the record's part and QA ids; without one, it is this tick's plan: a live child whose marker matches a planned part and that was not in the child list before the grill. Every other child is left alone and is never reused.
- If a split was interrupted, the next tick finds the record, reuses its live children and finishes the split without grilling again.

**Split record (MET-154).** After `splitIssue` returns, and before the move to In Progress, the loop writes the parent id, its part ids, the QA id, the union of the plan's Files lists and the time to `splits` in `loop.json`. The `files` array is repo-relative and normalized with `repoPath`, and a re-split updates it (D-096). It saves at once, not at the end of the tick. Linear reads can lag a few seconds behind writes, so this record guards the next tick:
- `splitReady` reads the children once. If any recorded part id or the QA id is missing, the read is stale. It skips the parent with one line: `<key>: already split at <time>, Linear read is stale; skipped`.
- If the read holds every recorded id and no recorded work part is live, that is, every one is Canceled or Done, the loop drops the record and grills the parent again. The QA state is not part of this check. Before that grill it logs one line naming the marked children it leaves alone, in Linear child order, QA included: `<key>: old parts not reused: <key>, <key>`. It logs nothing when the parent has no marked children.
- Otherwise it goes on to the split, which reuses the record's live parts and QA, and does not grill again.

A re-split keeps the record's first `at` and only updates its parts, QA id and `files`; a new record, after no recorded work part was live, gets a new time (MET-210).

**Re-read before the create (MET-154).** After the grill and plan, the loop reads the children again and builds the reuse set from that read: a live child whose marker matches a planned part and that was not in the child list before the grill. It passes that set to `splitIssue`, not a list matched by marker alone. So a part that shows up in the fresh read is reused, never created twice; an older plan's child is left alone. A Canceled or Done child is never reused.

**Dropping the record (MET-154).** Two rules, and no time window:
- An early-tick sweep reads each recorded parent. It drops the record when the state is Done, Canceled or Cancelled, ignoring case. A read error logs one line and keeps the record.
- The owner canceled or finished every recorded work part and moved the parent back to Ready on purpose. The record is dropped and the parent is grilled again. The old marked children are left alone, and the one `<key>: old parts not reused: ...` line names them before the grill.

### Owner-gated part

A plan part can carry an optional `ownerGate` when its brief depends on a choice the grill could not settle (D-081). It contains a non-empty `question`, a D-011 `trigger`, and optional `options` and `recommendation`. Options must contain at least one non-empty choice. A supplied recommendation must be non-empty. A malformed gate is a plan shape error and follows the usual one-retry plan check. Split writes the gate under **Owner gate**, immediately before **Out of scope**. The part body carries the gate and the coordinator thread carries the question.

## Sizes and budgets
- S runs for `limits.budget_minutes.S` (30 min), M for `limits.budget_minutes.M` (2 h). An issue with no size counts as M.
- L is never run. If the plan, or the fallback, still contains an L part, the issue goes to Needs input with a comment and one notice. The same happens to an L sub-issue.

## Dispatch
- **Project and run slots (D-092).** The daemon has one scheduler for all Projects. `limits.max_projects` (default 2) caps the Projects building at once, and `limits.max_runs` (default 4) caps all agent runs. A start needs a free slot in `max_runs`, the Project's `max_concurrent` and the Project's `max_parents` together.
  - A Project is building while it has a split parent that holds a slot (D-108). Project slots go oldest first, by the earliest split record time of each Project's holders. A new grill starts building, so it needs a free Project slot.
  - A Project without a slot starts no new grill and dispatches no part, review or QA. It logs one wait line per change of the holder set: `<project> waits, <a>, <b> are building`, or `<a> is building` for one holder. A part whose parent has no split record runs outside the Project slots.
  - One loop function admits every start: the Project's `max_concurrent` against its active runs, its Project slot and a run slot. A grill counts against `max_concurrent` too, so it does not start next to a builder in a Project at its cap.
  - A QA round with a QA agent takes its own run slot at admission and keeps it through its checkout and agent run, until the round ends. With no free slot it waits for a later tick. A tests-only round takes no slot.
  - Grill, plan, builder part, reviewer, QA agent, review decision and triage runs count toward `max_runs`. The coordinator chat, a tests-only QA round, the QA app, limit reads and the Recheck probe do not. A plan after its grill, and a review decision or triage run after its run, start with no new check; they count, so they may pass the cap for a moment.
  - Projects share the run slots by round robin. They take turns in name order, starting after the Project that took the last slot. Each turn may start one run, and the round goes on while free slots and eligible work exist. A Project that took a slot less recently goes first. A Project drops its claim at the start of each tick, so a Project with no work left blocks no one.
  - With no scheduler, as in a test loop, only the Project's own limits apply.
- `limits.max_concurrent` runs at once (default 1, D-040). Parallel parts of one parent touched the same files, and each merge sent the next PR back for another build and QA round, so the default is serial. A user may still set up to 3 (D-014 cap).
- At most `limits.max_parents` split parents hold a slot, and only their parts and QA dispatch (see Split, D-108). The overlap gate applies at every `max_parents` value. A parent is checked against every holder and every parent with an earlier split record. A part of a parent without a slot logs once per change: `<part key> waits, <text>`. The text is `<parent> needs input`, `<parent> overlaps <with> on <file list>`, or `<holder keys> is in flight` / `are in flight`. A marked child whose parent has a split record that does not list its id belongs to an older plan: dispatch leaves it alone, with no move and no comment (MET-217). A part whose parent has no split record was not split by the loop and runs as before, unless the parent is still Ready: then an unfinished split left the part, and it never runs (MET-289). A per-part QA round reviews only the parts the record lists.
- **File overlap gate (D-096, D-108).** The file overlap gate applies at every `max_parents` value. A split parent takes a slot only when its planned files do not overlap the files an earlier in-flight parent still holds or any current holder. Two entries overlap when they name the same path, when one is a folder entry that holds the other, or when one is a glob that matches the other. An area means a folder or glob entry in a Files list, never the coarse backend, frontend, docs or other class. The earlier parent's files are the planned files of its parts that are not Done or merged, plus the changed files of its shipped parts that are not merged. A merged part is on main and no longer counts. A split record with no `files`, from before this record, counts as overlapping everything and fails closed.
  - A parent that overlaps keeps no slot. Its parts, reviews, QA and merge-gate merges wait. It logs one line per change of its blocker set and file list: `<key> waits, overlaps <earlier key> on <file list>`. Its parts log `<part key> waits, <parent> overlaps <earlier key> on <file list>`. It posts no comment, sends no notice and makes no Needs-input move.
  - At each ship step, the loop reads the files the PR really changes, the diff against the branch point minus sync output, and compares them with the other in-flight parent's counted files. On an overlap it writes `overlapHolds[<later parent id>] = { with: <earlier key>, files: [...], at }` and saves `loop.json`. The later parent, by split record time, is the one that waits; the earlier parent never pauses. The check also runs when the earlier parent's builder strays outside its own Files list.
  - While the hold stands, no new part run, review, QA or merge-gate merge starts for the later parent. A run already in flight finishes and ships, and then its PR waits. The hold ends and the entry is deleted when the earlier parent is Done or Canceled. The later parent then goes on, and the babysit step handles a branch that is behind or in conflict (D-069). Parents in different Projects never check each other (D-091, D-092).
- **Agent pick (D-101, D-108).** Dispatch tries agents on the part's role in name order, with the agent named after the role first. It reads the part's level from its `**Level**` line and defaults to senior. A junior part takes the first junior agent, or the first senior agent with one log line `<part key>: no junior <role> agent, running junior part on senior agent <name>`. A senior part takes the first senior agent only. An agent is a config, not a seat: one agent may run any number of runs at once, and busy state is not a criterion. If no agent matches, the part stays in Ready. The loop logs `<part key> waits, no <level> <role> agent` once per change. Waiting uses no attempt and adds no issue comment.
- **Reviewer and QA pick.** Each round picks the first agent of the matching kind in the same name order. The pick is independent of agent level and busy state (D-108). Grill and plan use the planning agent: the first architect, else the coordinator (D-109). A grill or plan stage `role` still wins.
- **Same-agent resume and senior retries.** `sessions[part]` records the agent that ran the part. A D-046 send-back keeps the part's level and uses the same agent when it can run the part, so it can resume the session. Older session entries without an agent use the role's first agent as the presumed owner. A send-back starts cold only when the session cannot resume: another agent, another harness, another worktree or no resume support (see QA, Send-back). When a junior part's run fails and counts an attempt (D-014), the next run requires a senior agent. The loop logs `<part key>: junior part failed, retry at senior`.
- A part is eligible when it is in Ready and nothing unfinished blocks it. With serial parts, part 2's blocker is part 1 until part 1 is Done (merged).
- A QA sub-issue is eligible when a part of its parent is In Review at a head QA has not approved (see QA).
- Each run:
  - runs in the repo its part names: its worktree, worktree sync, ship and PR all use that repo. A part with no Repo line runs in the working repo (D-097);
  - gets its own worktree and branch in that repo (D-012);
  - uses the adapter for its agent's harness;
  - gets a prompt made of the agent's layered instructions plus the sub-issue body;
  - runs within the budget for its size;
  - stops at its turn cap (D-045): a builder part has no cap unless `limits.max_turns` sets one for its size (D-070), QA 40 for S and 80 for M (D-047), or grill and plan 50.
- Before a part or QA run starts, and before a rework run, the loop checks the parent's weighted token sum against `limits.token_budget`. At or over it, nothing starts and the parent goes to Needs input (see Token budget).
- The prompt tells the agent to edit and test in the worktree only. It does not commit, push or open the PR: the daemon ships the work after the run (D-039). A part that QA sent back gets the failing items and works on its open PR; when the agent, harness and worktree allow it, the run resumes the part's own earlier session (see QA, D-046, Dispatch).
- A QA sub-issue runs the QA round below instead of a single agent run.
- When the sub-issue starts it moves to In Progress. When the run finishes:

| Result | What happens |
|---|---|
| ok | The daemon ships the run (see Ship). The sub-issue then moves to In Review. |
| `no changes: <reason>` with nothing to ship | The sub-issue moves to Needs input. One comment and one notice quote the masked reason, cut to 300 characters. This outcome uses zero attempts and the usual worktree keep guard runs. |
| error, timeout or turn cap, first time | A comment is posted and the sub-issue goes back to Ready for one retry. |
| error, timeout or turn cap, second time | A comment is posted, the sub-issue moves to Needs input and one notice is sent. |
| cancelled | The sub-issue goes back to Ready. No attempt is counted. |
| limited | The harness hit a usage or rate limit. The sub-issue goes back to Ready. No attempt is counted. |
| cancelled by a pause | The worktree is kept. See Pause. |

### Owner-gated part

Once a Ready part's blockers are Done and its parent is eligible, the loop records one `plan` question card in coordinator chat, comments on the part with the question, moves the part to Needs input, and sends one notice. A split parent in Needs input holds the part at its current state until the parent is eligible again. The loop uses the part ID and question to find the existing card. It checkpoints each completed write in the coordinator thread's metadata and scans gated parts in both Ready and Needs input so a reload can finish interrupted work.

The chat answer is written under `### Owner answers` in the part brief before the part goes back to Ready. The parent gets the answer comment and its own answer entry. To answer in Linear, add an entry of the form `- <question> → <answer>` under `### Owner answers` on the parent or part, with the answer starting on the same line as the arrow. The loop copies a matching parent entry into the part before returning it to Ready. Moving a part to Ready alone keeps the chat card open and the part parked. It logs `<key> waits for an owner answer` once per wait. A non-empty answer to the gate’s exact question makes the part eligible for dispatch.

**Ship.** After an `ok` part run, the daemon ships the work before it moves the sub-issue to In Review (D-039). Every git and `gh` call runs in the part's own repo (D-097): the worktree is under that repo, the push goes to its `origin`, and `gh pr create` and the PR lookups run there. The PR title stays `<part key>: <part title>`.
- It commits the worktree with the run's excludes file, so generated files stay out of the commit. The body is the agent's last message.
- It compares the branch with the remote default branch (`origin/main` or `origin/master`). With no new commit and no commit ahead of base, the ship step returns `no changes`.
- It pushes with `git push -u origin <branch>`. It never force-pushes.
- The daemon looks for an open PR with the run's head branch. The push updates that PR. If there is no match, the daemon looks for an open PR with the issue key in its title. If that PR has a different head branch, the run fails and reports both branches. The daemon opens a PR with `gh pr create` only if both lookups find no PR. It puts the part key in the title and uses the agent's last message in the body.
- **One key in the title.** The commit subject and the PR title are `<part key>: <part title>`. A leading copy of the parent key, or of any other key of the same team, is cut from the part title, so the title names one issue. Linear's GitHub automation moves every issue a PR title names, so two keys would move two issues. The part title `MET-123: cut token spend` on part `MET-124` gives `MET-124: cut token spend`. A key in the middle of a title stays. Only a PR the daemon opens gets this title: a PR that already exists is pushed to and keeps its title.
- **Evidence (D-066).** The part prompt tells the builder that its last message becomes the PR body and must end with an `## Evidence` section: one numbered entry per Done-when item of the part, in brief order, as `<n>. <item>: <proof>`. The proof is a command and its result, a screenshot path for a UI item, or a short note. The check is lenient: when it is not sure, it counts the item as present. It reads `## Evidence` at any level (also `## Evidence (…)` and `## Evidence:`) or a bold `**Evidence**` line, in any case, up to the next heading of the same or a higher level; a code fence or a deeper per-item sub-heading does not end it. Top-level numbered items, bullets, bold numbers, sub-headings and table rows are entries; nested sub-items are not. The k-th entry proves item k, an entry's own number proves that item, and an item the section names by its text counts. A part with no Done-when items gets no check. On a send-back the open PR keeps its body, so the ship step posts the Evidence section as one PR comment, only when the check passes and the section changed since the last ship. `shipped[part].evidence` keeps the last section for the reviewer and QA.
- **Self-review (D-095).** Every builder prompt, cold, resumed or an evidence send-back, has one step before the report. The builder checks its own diff against the D-067 block rules (correctness, security, scope, and any Done-when item it misses or cannot prove) and fixes what it finds. The report then ends with a `## Self-review` section next to `## Evidence` that lists each rule with what it checked or fixed. The ship step reads the first section with the D-066 Evidence heading rules: any heading level, the `(…)` and `:` forms, a bold line, any case, and code fences kept inside. A report with no section logs `<key>: report has no Self-review section`. It never sends the part back and never fails the ship.
- **One evidence fix before review (D-066).** When an item has no entry, the PR still opens, but the part does not go to In Review. The loop puts one `<n>. <item>` line per missing item in `qaFeedback.evidence`, with `source: "evidence"`. After a review or QA fix, the send-back lists only the missing items: the findings that run fixed shipped and are not repeated (D-069). It comments on the part, moves it to Ready with no attempt counted, keeps the `shipped` record, and logs `<key>: PR has no evidence for <n> Done-when item(s), back for one fix`. While the fix is due, the state check leaves a Ready part alone. A Linear move to In Review or In Progress drops the fix, and the loop never moves the part back (`<key>: moved to <State> before its evidence fix; on to review`, D-069). This is the chosen rule for any Linear move, by a human or by an automation: the loop cannot tell them apart, it never fights a human move, and the reviewer judges the evidence gap. A review that starts drops a stale evidence fix. The next run is a send-back (D-046): its prompt lists the missing items and the whole numbered list. Every resumed send-back prompt, from QA or the reviewer too, asks for the whole Evidence section again, because the check reads each run's own report. When that run still misses an item, the loop logs `<key>: evidence still misses <n> Done-when item(s) after one fix, on to review`, and the part goes to In Review; the reviewer judges the gap.
- **verify-app.** `harnessd init` writes a first `verify-app` skill (Launch, Doctor, Drive, Evidence, Cleanup) into a skills root the repo already has: `.harnessd/skills/` when the repo has `.harnessd/`, else `.claude/skills/` or `.agents/skills/`. It never creates `.harnessd/`; with no root it prints where the template goes. Edit it for the app and commit it, so every checkout has it; the builder uses it to collect the evidence.
- A failed commit or push fails the run as `push failed: <reason>`. A failed PR fails it as `pr failed: <reason>`, and a run with nothing to ship counts an attempt unless its trimmed final report starts with `no changes:` (case-insensitive) and gives a non-empty reason. Builders use that report only when the brief tells them to change nothing under a condition that holds (D-081). A run with work to ship follows the usual shipping path.

**State repair.** While the ship step runs, the part is In Progress. Linear's GitHub automation can move it again as the PR opens, for example to In Progress, a second after the daemon moved it to In Review. QA then has nothing to review, and the loop sits idle. So:
- After a successful ship, the daemon records the part under `shipped` in `loop.json` with its key, branch, PR URL, time and the absolute repo it ran in (`repo`, D-097), and then moves it to In Review.
- Early in every tick, before dispatch, the loop reads each shipped part once more. If it is In Progress, no run of it is in flight, and an open PR still has its branch, the loop moves it to In Review again and logs one line: `<key>: Linear moved it to In Progress after its PR opened; back to In Review`. QA can start on that same tick.
- The record is dropped when the part runs again, and when the part is in a state other than In Progress or In Review, such as Ready, Needs input or Done. An In Progress part whose PR is no longer open drops it too, without a move. So the loop never fights a human move. A part with a run in flight is never moved, even while its record is still there.
- A failed repair move is logged and the record stays; the next tick tries again. There is no comment, no attempt and no notice.

harnessd expects this from Linear's GitHub pull request automation: on PR open, no state move or a move to In Review; on PR merge, a move to Done is fine. harnessd does not change the setting. When the setting moves a shipped part to In Progress, the repair above puts it back (docs/INSTALL.md "Linear GitHub automation").

The worktree is removed after a run when it holds no unshipped work. A worktree with **uncommitted changes** or **commits not on the remote** is kept, with one Linear comment: "worktree kept at <path>: uncommitted changes" or "…: commits not on the remote". It is listed under `interrupted`, so the next run resumes it on the same branch. If the issue was renamed, the branch changed and the old worktree cannot be resumed; it is still kept and commented on. A pause keeps its worktree too (see Pause). A QA checkout is never kept; the loop removes it after the round. The keep guard reads the run's excludes file, so files the worktree sync wrote never count as unshipped work.

## What an agent run sees
A worktree is cut from `origin/main`, or from `origin/<branch>` when that branch already exists on the remote (a part QA sent back), so it holds only what the repo commits. harnessd fills in the rest before the agent starts.

- **Worktree sync.** Before each part run, resumed run and QA agent run, the loop writes the same native files as `harnessd sync` (docs/SYNC.md) into the worktree: skills, rules, AGENTS.md and CLAUDE.md, settings and MCP.
  - **Build plan (D-109).** Before a builder part run, sync writes the part's stored build plan to `.harnessd/plan.md` in the worktree and lists it in the run's excludes file, so it never goes into the PR. A repo that tracks that path keeps its own file. The builder prompt holds the build plan rules after the brief. The plan and the prompt win over AGENTS.md, CLAUDE.md and skills. The builder changes only the files in Files, adds test helpers, fixtures or docs only with a `Scope:` line, and keeps existing tests. The builder stops with `plan wrong: <reason>` or `blocked: <reason>` on its own line.
  - It reads the workspace layer from the main repo's `.harnessd/`, so changes there count even when they are not committed.
  - In a QA round, the sync runs after `qa.setup_command` and `qa.test_command`, just before the QA agent.
  - Coordinator grill and plan runs get no sync. The grill, plan and re-plan prompts put the spec, decision index, inlined records, glossary, issue and grill calls first. The rules follow, with the reply JSON shape last.
- **Sync failure.** A failed sync fails the run before the agent starts. The rule is the one for an error: a comment and one retry, then Needs input.
- **Tracked files stay as committed (MET-286, D-064).** A worktree sync never changes, deletes or flags a file the worktree tracks. So `git status` shows only the agent's own changes, and QA checks exactly the PR's code.
  - Sync skips every generated path that the worktree tracks, such as a committed `AGENTS.md`, `.claude/settings.json` or skill file. The run reads the committed copy.
  - Sync never sets `skip-worktree` or `assume-unchanged`. An older sync flagged the tracked files it generated or withheld. Sync clears a `skip-worktree` flag only on those paths: a tracked file it generates, or a file in the folder of a skill a role can withhold. It puts the committed copy back. A flag on any other path stays.
  - A role that must not see a skill or a setting gets that through an untracked file or the harness's own config flag, never by editing or deleting a tracked file (see "Role skill set").
  - **Run files.** The run's own harness config goes to the untracked `.harnessd-run/` folder, so a committed harness file cannot change it. Each adapter reads its file there first:
    - `claude-settings.json`: Claude Code `--settings`, with `skillOverrides`.
    - `mcp.json`: Claude Code `--mcp-config`, with `--strict-mcp-config`. It holds only `harnessd-memory`.
    - `codex.toml`: Codex `-c` overrides for the MCP servers and `skills.config`. Codex does not read the project's `.codex/config.toml` in an untrusted worktree.
    - `opencode.json`: OpenCode `OPENCODE_CONFIG_CONTENT`. OpenCode applies it after the project `opencode.json`. It holds the permission table, the withheld-skill denies, the builder limits and `harnessd-memory`. Each other `mcp` entry of the project file gets `enabled: false`.
- **Excluded files.** The generated files stay out of the agent's commits.
  - Each run gets an exclude file outside the worktree. The loop sets it as `core.excludesFile` through the `GIT_CONFIG_*` environment variables.
  - Sync writes only untracked files, so the exclude file covers all of them.
  - An issue that asks for these files adds them with `git add -f`.
- **Isolation flags.** Claude Code runs with `--setting-sources project --strict-mcp-config --mcp-config .mcp.json` (docs/decisions/D-031-agent-run-isolation.md). A worktree run passes `.harnessd-run/mcp.json` and `--settings .harnessd-run/claude-settings.json` instead (MET-286).
- **What the owner's config no longer gives.** The run does not load the user-level Claude Code config:
  - the user permissions allowlist, user `env` and `apiKeyHelper`;
  - user plugins, the user CLAUDE.md, skills and hooks;
  - user MCP servers.

  So a key goes in through `claude login` or an environment variable.
- **Codex runs.** An agent with `harness = "codex"` runs `codex exec --json` with `--ignore-user-config --ignore-rules`, with full access and no approval prompts, as Claude runs (docs/decisions/D-032-codex-adapter.md). It sees these files from the same sync:
  - `AGENTS.md`: the instructions and the merged rules;
  - `.agents/skills/`: the skill pack;
  - `.codex/config.toml`: the MCP servers, with `harnessd-memory`;
  - `.codex/hooks.json`: the skills' Codex hooks. `--dangerously-bypass-hook-trust` lets them run with no `/hooks` approval.
- **The Codex gap.** Codex has no flag that skips `$CODEX_HOME/AGENTS.md` or the user-level skills. `CODEX_HOME` stays, because `auth.json` lives there. So a Codex run can still see the owner's `$CODEX_HOME/AGENTS.md` and user skills. A follow-up issue tracks this.
- **OpenCode runs.** An agent with `harness = "opencode"` runs `opencode run --format json --standalone --auto`. The CLI approves pending permission requests and keeps the session running (docs/decisions/D-036-opencode-adapter.md). `OPENCODE_CONFIG_DIR` points to an empty temp folder, so the owner's OpenCode config and global `AGENTS.md` do not load. The run reads `AGENTS.md` and the project skill folders.
- **The OpenCode gap.** OpenCode 2.0.20 and 2.3.2 still load skills from `~/.claude/skills` and `~/.agents/skills`. It has no switch that skips them. Impeccable hooks do not run, because OpenCode uses JS plugins, not `hooks.json`. Sync adds the `harnessd-memory` server to `opencode.json`.
- **Memory.** The prompt has a Memory section. It names `search_notes`, `read_note` and `write_note`, and the two vaults: the Project vault `<project>/vault/` (`<repo>/.harnessd/vault/` with no Project) and `$HARNESSD_HOME/vault/` (docs/MEMORY.md). The worktree's `.mcp.json` runs `harnessd mcp memory --workspace <main repo>`, so notes outlive the worktree.
- **Hand-vendored skills.** A skill folder that sync did not generate stays as it is (D-020). Sync prints `kept <folder>` and does not write into it. A worktree run still withholds the skill its role leaves out, even when the repo commits that folder. It turns the skill off in the harness config and keeps the folder (see the role skill set below).
- **Role skill set (D-040, D-043, D-044, MET-222).** A worktree run gets the pack for its role. `frontend` keeps `impeccable` and `domain-modeling`, and drops `grilling`, `research`, `prototype`, `grill-with-docs` and `code-review`. `coordinator` keeps the grill, reading and domain-modeling skills, and drops `impeccable` and `code-review`. `backend` and `qa` drop those five and `impeccable`, because their work needs none of those bodies. `reviewer` keeps `code-review`, `codebase-design`, `tdd`, `diagnosing-bugs` and `domain-modeling`, and drops `impeccable`, `grilling`, `research`, `prototype` and `grill-with-docs`. The map is built in, not config: `enabled = false` still turns a skill off for everyone. A worktree cut from `main` already holds the skill folders the repo commits. Those folders stay (MET-286, D-064). Sync tells each harness not to load a withheld skill:
  - Claude Code: `.harnessd-run/claude-settings.json` sets `skillOverrides` to `"off"` for each withheld skill. The adapter passes it with `--settings`.
  - Codex: `.harnessd-run/codex.toml` has one `[[skills.config]]` entry with `enabled = false` per withheld skill. The adapter passes them as `-c skills.config=[...]`.
  - OpenCode: `.harnessd-run/opencode.json` sets `permission.skill` to `"deny"` for each withheld skill. The denies come last and win over the agent's `opencode_permission`. OpenCode hides a denied skill.
  - Hooks: Claude Code adds the hooks of every settings source, and it can only turn off all of them. So a committed hook of a withheld skill still starts. The run env sets the skill's own off switch: `IMPECCABLE_HOOK_DISABLED=1` when the role withholds impeccable. Every other hook stays.
  - A withheld skill folder that no file tracks came from an earlier run in the same worktree, so sync removes it.

  The D-028 hook stays for frontend runs.
- **MCP servers (D-040).** A worktree run gets only `harnessd-memory`. A `[mcp.<name>]` server in the config does not load into a worktree run, so its tool list is not sent.
- **Measured size.** The base prompt is measured, not guessed. The numbers below are from `packages/daemon/src/coordinator/prompt-size.test.ts`, this repo's committed skill pack and its sync output. A character is about a quarter of a token.

  | Item | Builder or QA run | Frontend run |
  |---|---|---|
  | Part prompt (fixture issue) | about 1.1k chars | unchanged: it is already only the agent, the task and the memory pointer |
  | QA prompt (one PR, diff cut at 24k chars) | about 3.6k chars | unchanged: the diff, CI, tests and checklist are the whole job |
  | `AGENTS.md` (this repo, rules included) | 4,775 chars | unchanged: agents must read the repo rules |
  | `SKILL.md` bodies, committed pack | 37,065 chars (8 of 14) | 49,727 chars (9 of 14; keeps `impeccable`) |
  | QA run `SKILL.md` bodies | 37,065 chars (8 of 14; no `code-review`) | — |
  | Reviewer run `SKILL.md` bodies | 43,756 chars (9 of 14; keeps `code-review`) | — |
  | `opencode.json` MCP and permission tables | 687 chars | unchanged |
  | `harnessd-memory` tool list | 1,878 chars | unchanged |
  | **Static total from the sync** | **about 44.2k chars, about 11.1k tokens** | **about 56.9k chars, about 14.2k tokens** |
  | Owner `~/.claude/skills` + `~/.agents/skills` (out of scope, MET-112) | 73,829 chars, measured 2026-11-22 | same |

  The coordinator's grill and plan runs get no worktree sync and read this repo's spec and decision records instead: about 44.8k chars each for this repo. Their prompts send a one-line index of every decision record and inline only the records the issue names and the records they amend or are amended by. The test `the real grill and plan prompts stay under 100k chars` in `prompt-size.test.ts` measures them from the real docs. The skill row counts the folders a worktree cut from `main` holds, read from `HEAD`, not only the files sync generates. The test is `the committed skill pack…` in `prompt-size.test.ts`.

  **Builder first turn, before and after role-scoped reading (D-044).** The first turn measures the part prompt plus what the run reads because of it. Before D-044 the rules told every builder to read the spec and every record, so the before row includes both. After D-044 the part body names the records and the grill calls it needs, so the after row includes only those.

  | Builder first turn | Chars | About tokens (4 chars each) |
  |---|---|---|
  | Before: part prompt with the read-spec brief + SPEC + all decision records + AGENTS.md + the full builder skill pack | 121,436 | 30,359 |
  | After: part prompt with decision lines and grill calls + the named records + AGENTS.md + the reduced skill pack | 49,051 | 12,263 |

  The test `role-scoped reading shrinks the builder's first turn` asserts that after is smaller and prints both numbers.

  **Per harness, first turn.** The same files reach every harness, but each reads its own layout. The static total is an upper bound: a harness that loads a skill body on demand sends less.

  | Harness | What the sync adds | First turn |
  |---|---|---|
  | Claude Code | `AGENTS.md`, `.claude/skills/`, `.mcp.json` with `harnessd-memory` | not measured on a real run; about 10.3k static tokens |
  | Codex | `AGENTS.md`, `.agents/skills/`, `.codex/config.toml`, `.codex/hooks.json` | not measured on a real run; about 10.3k static tokens |
  | OpenCode 2.3.2 | `AGENTS.md`, `.claude/skills/` and `.agents/skills/`, `opencode.json` | **9,328 tokens** (8,944 input + 384 cache read) on the first `step_finish` of a short real run in this worktree, deepseek-v4.1-flash |

  The same prompt in an empty folder, with no project files, took **7,437 tokens** (5,645 input + 1,792 cache read). That is OpenCode's system prompt and built-in tool schemas. The worktree files and the `harnessd-memory` tool list add about **1.9k tokens**. The static skill count is an upper bound because OpenCode exposes skills through its `skill` tool and loads a body only when it uses it.

  **What grows the turn.** The MET-128 build averaged about **190k tokens per turn**: 12,257,280 cached tokens over about 65 turns, plus the new input. The base prompt is about 9k to 12k of that. The rest is the conversation and the tool output it carries, which every later turn sends again.

  - OpenCode caps one tool result at `tool_output.max_lines` 2,000 and `max_bytes` 51,200 (about 50 KiB) by default. A builder worktree run sets `max_bytes` to 20,000 (about 20 KiB) and leaves `max_lines` at 2,000 (D-045).
  - Automatic compaction is on by default: near the context limit OpenCode replaces older conversation with a summary, keeps about `compaction.keep.tokens` 15,000 recent tokens, and shortens long tool output in that tail. A builder worktree run sets `keep.tokens` to 20,000 and `buffer` to `"50%"`, so compaction starts near 100k tokens of a 200k window (D-045). It can only reclaim conversation, not fixed instructions and tool schemas.
  - So a full test run or a large file read stays in context as one capped tool result, then in the summary and the recent tail after compaction. Focused tests and file ranges keep those results small.
  - Claude Code and Codex cap one tool result near 5k tokens: `BASH_MAX_OUTPUT_LENGTH=20000` and `-c tool_output_token_limit=5000` (D-045).

  **Owner-level gaps, measured and out of scope:** D-032 says Codex still reads `$CODEX_HOME/AGENTS.md` and user skills, because `CODEX_HOME` must hold `auth.json`. D-036 says OpenCode still loads `~/.claude/skills` and `~/.agents/skills`. On 2026-11-22 the SKILL.md bodies in those two folders total 73,829 chars; a run that used one of those skills would load that body too. The loop cannot remove them without breaking the owner's sign-in or setup (MET-112).

### Wrong plan (D-109)
**Marker.** A builder report with `plan wrong:` at the start of any line ships nothing. The loop masks the reason, cuts it to 2000 characters and discards the worktree with no keep. It counts no run attempt. On the next dispatch the architect re-plans that one part. A `blocked: <reason>` line on a builder report is a failed run: it ships nothing, counts an attempt and never re-plans. The loop logs `<key>: builder blocked: <reason>`. When both markers are present, `plan wrong:` wins.

- With no stored plan in `partPlans`, the part moves to Needs input. The loop logs `<key>: builder reports plan wrong (<reason>), no stored plan, Needs input`.
- After 2 re-plans, the part moves to Needs input. The loop logs `<key>: plan wrong after <n> re-plans, Needs input`.
- Before the cap, the loop sets `pending` on the part's record, deletes its attempts, session and scope note, clears its harness switch, comments `**harnessd**: the builder reports the plan is wrong: "<reason>". The architect re-plans this part (re-plan <n+1> of 2, D-109).`, moves the part back to Ready and logs `<key>: builder reports plan wrong (<reason>), re-plan <n+1> of 2`.

**Re-plan.** On the next dispatch, the planning agent runs one plan task with id `plan-<part key>` and title `Re-plan <part key>: <title>`. The prompt holds the parent issue, every part's current plan as JSON, the 0-based plan index, and the builder's reason. The reply has exactly one part. The plan check runs on the whole plan with the new part. A bad reply gets one retry with id `plan-<part key>-retry`, then the part moves to Needs input and the loop logs `<key>: re-plan rejected twice, Needs input`.

A good re-plan keeps the part's role and level. The loop updates the part body in Linear, updates `plan`, `doneWhen`, `version`, `at` and `replans`, clears `pending`, updates the split record's `files` and saves. It comments `**harnessd**: the architect re-planned this part (plan v<version>, re-plan <replans> of 2, D-109). The builder said: "<reason>"` and logs `<key>: re-planned by <agent name> (re-plan <replans> of 2)`. A limited or failed re-plan keeps `pending` and retries next tick: `<key>: re-plan limited, retrying next tick` or `<key>: re-plan failed, retrying next tick: <error>`. A pause logs `<key>: paused, re-plan not saved`. A failed parent read logs `<key>: could not read the parent for the re-plan: <message>`.

## Pause
The global kill switch (D-014). It stops every agent in every workspace within 10 s.

```sh
harnessd pause [--reason <text>]   # "Paused. 2 runs cancelled; worktrees kept."
harnessd resume                    # "Resumed."
```

- **The flag.** `~/.harnessd/state/paused.json` (`$HARNESSD_HOME/state/` when set) holds `{ "paused": true, "since": "…", "reason": "…" }`. It is written atomically. A missing file means running. An unreadable one counts as paused, and `harnessd resume` replaces it.
- **The commands.** Both write the flag first, then POST to the daemon that `daemon.json` names, so the effect is immediate. They exit 0 even when no daemon is running, since the flag still applies. The UI button (MET-18) uses the same API (docs/API.md).
- **What stops.** While paused, a tick dispatches nothing, and grills and splits are skipped. Every run in flight is cancelled through its adapter (SIGTERM to the process group, then SIGKILL after the grace period, 5 s by default). Grill and plan runs are cancelled too, and their issue is grilled again after resume.
- **No daemon reachable.** The loop re-reads the flag at the start of every tick and, while runs are in flight, every second. So a pause written with the daemon unreachable still stops runs within 10 s.
- **A cancelled run:**
  - keeps its worktree, for inspection;
  - is listed under `interrupted` in `loop.json`, with the worktree path;
  - goes back to Ready with the comment "Paused by harnessd pause; worktree kept at <path>". A sub-issue a human moved to Canceled or Done stays there, and the guard removes or keeps its worktree as after any run (MET-289);
  - counts no attempt.

  The run is marked in `loop.json` before it is killed. If the process stops before the cancel is recorded, the restart still keeps the worktree.
- **A cancelled QA round** stops its tests and its QA agent, keeps the PR checkout in use and is recorded the same way. It posts no review, counts no QA failure and sends no part back. When QA runs again, the kept checkout is removed and the PR head is checked out afresh, in the same round.
- **Resume.** The next dispatch of that sub-issue **reuses** the kept worktree: same branch and path, with the earlier work, committed or not. The prompt then says so, after any QA feedback. This is also how a worktree kept for unshipped work resumes. The kept worktree is removed only if the branch name changed in the meantime (the issue was renamed), and the guard still keeps it when it holds unshipped work. Once the resumed run finishes, its worktree is removed when it holds no unshipped work.
- **Restart.** Paused survives a restart. `harnessd run` while paused starts the API and the loop in the paused state and prints `harnessd run: paused since … Run "harnessd resume" to dispatch again.`

## Review
The reviewer judges each part PR's code before QA (D-060). It runs read-only in a scratch checkout of the PR head, holds one `max_concurrent` slot, and uses the part's size budget and reviewer turn cap. Code: `packages/daemon/src/coordinator/review.ts` (the review run) and `packages/daemon/src/coordinator/review-round.ts` (dispatch, settle and retry).

A review starts when a shipped part is In Review and `reviewerHeads` in `loop.json` has no verdict for the part. Each part gets one review pass (D-102): a part with any verdict, at any head, gets no second review. Only a parent with a slot gets a review (D-108). A parent in Needs input holds no slot and gets no new review. A part this daemon never shipped in its state, or one of a parent it never split, still gets its review when a QA round is waiting on it: the wait starts the review, holds the QA sub-issue Ready and logs the same wait line (MET-226).

**Dispatch order (MET-233).** The QA dispatch checks the reviewer before it skips a head QA already approved. A part that has not passed its one review goes to `pendingReview` and gets a backfilled review, even when `reviewedHeads` shows QA approved that head. A part passes its review when the reviewer approved, or when the reviewer requested changes at an earlier head and the builder has since pushed its fix (`reviewPassed`, D-102). The QA run is skipped only when the review passed and QA approved the current head; the part's merge entry stays pinned to the head QA reviewed.

The reviewer returns strict JSON:

```json
{
  "decision": "approve" | "changes_requested",
  "findings": [
    { "file": "string", "line": 1, "severity": "blocking" | "nit", "kind": "code" | "design", "why": "correctness" | "security" | "scope" | "done_when", "text": "string" }
  ]
}
```

**One pass (D-067, D-102).** The prompt holds the diff, the part brief, the PR head's `## CI` checks and the `## Builder evidence` from `shipped[part].evidence` (D-066). The reviewer blocks only on correctness, security, scope, or a Done-when item that the change misses or the Evidence does not prove; everything else is a nit. For a part with a plan (its body has **Do not touch**), a design point the plan sets is a nit; the reviewer blocks only on correctness, security, scope against the plan, or a Done-when gap. A review send-back tells the builder to report `plan wrong:` if a finding asks it to break the plan. A finding marked `nit` never blocks. The parser fails closed: a blocking finding with no allowed `why` stays blocking, and the loop logs `<part key>: blocking finding <file>:<line> has no allowed why, kept blocking` once. The prompt tells the reviewer that this is the only review of the part: the builder fixes the blocking findings once, then the part goes to QA with no re-review. So the reviewer reports every blocking finding it can see in this pass. The code never changes a severity and never turns `changes_requested` into an approval.

The daemon posts one GitHub `COMMENT` review at the head with every blocking finding and nit, each with its file and line. This comment is the only record of open findings: the loop files no follow-up issues (D-102). Nits stay on the PR: they never send a part back, never reach `qaFeedback` and never start the builder.

After the verdict:

| Result | What happens |
|---|---|
| approved | Nothing is sent back. `reviewerHeads` records the approved head, and QA may start on it. |
| blocking code finding | The coordinator decides before the first Linear write (D-062). A `fix` decision sets `qaFeedback[part.id]` to `source: "review"` with a numbered fix list, `R1 (file:line) text`, and each finding's hint. The part goes to Ready, and its next run is a send-back: it resumes the builder's own session when D-046 allows it, otherwise it starts cold. The prompt says to fix only these findings, run focused tests and the Verify commands, and not commit. This is the part's one send-back: once the fix ships at a new head, the part goes to QA with no re-review (D-102). |
| blocking design finding | A design finding takes the same coordinator route (D-062). A design finding alone is no D-011 trigger: the coordinator writes a fix hint and the builder fixes it. It escalates only when the fix needs a D-011 trigger, such as a public API, the data model, a protected path, a secret or an account change, money, an irreversible step, or a taste call with no precedent. In a mixed verdict every blocking finding is decided together. |
| failed review run at `limits.qa_max_failures` | A review run with no verdict is not a review pass: it counts in `reviewRunFailures` and escalates at `limits.qa_max_failures` (default 2, D-014) with one comment and one notice, and nothing is sent back. That cap now applies to the merge gate and failed review runs only; QA uses its stage `maxRounds` (D-108). `reviewFailures` counts `changes_requested` verdicts separately, so a failed run never counts as the review. Both are cleared at Done and on escalation. |
| not judged | A turn cap, a timeout, a stall or a reply that is not JSON after the backslash repair is not judged (D-052). The same head is re-queued with no review failure and no `reviewerHeads` entry, and one log line says `<part key>: review not judged (<reason>), re-queued`. A timeout or stall also moves the next run to the next harness (D-048). |
| not judged twice on one head | The part and the parent move to Needs input. One comment on the parent states both reasons and one notice goes out with the reason `review not judged twice`. No review failure is counted. The in-memory count clears on a judged verdict, a new head and an escalation. The loop writes the decision and its reasons to `pendingReviewSettle` in `loop.json` before the first write, so a restart finishes the escalation from the saved reasons and sends the notice once (MET-232, D-052, D-058). |

**The review decision (D-062).** A `changes_requested` verdict takes one read-only coordinator run in the owner's checkout. The prompt holds the part brief and Done-when items, each open blocking finding as `R<n>`, the one-pass rule (D-102), the D-011 trigger list and a strict JSON contract (docs/COORDINATOR.md "Review decision"). A fix reply gives one hint per finding; an escalate reply names a D-011 trigger, one question, the options and a recommendation. A reply that is not usable, a failed or limited run, or an escalate with no trigger is a fix send-back with no hints. The decision goes to `pendingReviewSettle` in `loop.json` before the first Linear write, so a restart replays it without a second coordinator run, keeps a saved fix on its send-back route, and sends the notice once (D-058, D-062). A retry waits for a free run slot. `limits.max_review_rounds` is deprecated and ignored: one pass needs no round cap (D-102).

**No re-review (D-102).** The loop runs no delta review and no re-review. A new head after the one review, from a builder fix, a QA send-back or a merge-gate branch update, goes to QA. QA, not a second review, checks the fix. A state file with the old `roundCap`, `followUp` or `followUps` keys still loads and drops them.

**Docs-only parts (D-102).** A part whose PR changed only markdown files or files under `docs/` skips the review, as a part with review `no` does (D-084). The loop reads the files from `shipped[part.id].files`, saved at the last ship. A protected path is never docs-only, and a part with no known files keeps its review (fail closed). The parent label `review:yes` still forces one review, and the loop logs `docs-only change, review skipped` when it skips.

## QA
Since D-110, new work does not split: see "One builder per issue". This section describes the old path. Only split records made before D-110 use it.

QA reviews one PR, when that part reaches In Review (D-040, D-049). It checks the part's own "Done when" and "Verify" sections against the running product before anything merges (D-013, D-051). A part body from before D-049 has no such sections; QA then falls back to the parent's checklist. QA does not read the whole repo. A part whose body has **Do not touch** gets one more item, `Plan`, before `Verify` (D-109). `Plan` passes only when the change edits only the Files (or a file with a `Scope:` line), adds each Signature as written, has each Tests-first test, and leaves each Do-not-touch entry unchanged. The QA prompt holds the part brief, so it holds the plan. It has no Memory section and no grill calls, and it lists Done-when items and Verify commands once. A tests-only round judges `Plan` like every other item.

A part with QA `none` gets no QA round (D-084): once it is In Review and its one review passed (or its review is `no`), the loop queues it for the merge gate directly. A part with review `no` needs no reviewer approval for QA to start. For a part with review `yes`, QA starts only after its one review passed: the reviewer approved, or the builder pushed its fix after a send-back (MET-226, D-060, D-102). While a part of the round waits for its review, the QA sub-issue stays Ready and the loop logs `<QA key> waits, <part key> review pending`, once per wait and again only when the pending set changes (D-050). A `QA: tests` part waits the same way (D-053). If the PR head moves while the round runs, the round posts no review and re-queues with no QA failure. QA then runs on the new head, with no re-review (MET-226, D-102).

Before QA, the loop reads the PR's `headRefOid` and compares it with the part's **reviewed head** in `loop.json`:
- the same sha as an approved part: QA does not run again;
- a new sha: QA runs once, after the part's one review passed, as a full round or a re-QA;
- an approved part whose PR head did not change stays approved and goes to the merge gate.

A round is a **re-QA** when the reviewed head has verdict `changes_requested`, a non-empty `cases` array and a sha that differs from the PR's head (D-055). The cases are written to `reviewedHeads[part].cases` when QA requests changes, next to the sha and verdict, so they survive the builder's ok run that deletes `qaFeedback`. An approval writes no cases. With no saved cases (a legacy entry, a missing-PR send-back or a merge-gate send-back) or the same head, the round is a full round 1. A `QA: tests` part reruns its Verify commands as today (step 4).

For each part:
1. **Find the PR.** It is the newest open PR with the part's key in its title (`gh pr list --json`). With no PR, the part is sent back.
2. **Check it out.** The PR's head commit is checked out in a worktree of its own, detached, and removed afterwards even when it has local changes. A QA checkout is never kept (D-041).
3. **Run the tests.** harnessd runs `qa.setup_command` and then `qa.test_command` (default `pnpm test`) in that worktree.
4. **QA from Verify commands (D-053, D-084).** A part whose effective QA scope is `verify` (body `**QA**: verify`, or the old `tests`, or a `qa:verify` label) and whose every Verify line has a backticked command before `→` starts no app, no browser and no QA agent. After step 3, harnessd runs each Verify command in order, taken from the backticked text before the arrow, through the same runner in the PR-head checkout; all the commands share the round's budget. A command passes on exit 0 only: a timeout or a spawn error is a failing command, and the first failure stops the run. An item passes only when at least one command ran and every command exited 0: then the daemon approves, with one passing item per part Done-when item plus the `Verify` item, each carrying the commands and their exit codes as evidence. When a command fails, every item fails with that command's line as evidence; when the repo tests fail and no command runs, every item fails with `not run: the repo tests failed`. A failing command requests changes with `Verify: \`<cmd>\` exited with code <n>`, gets daemon case `T1` with item `Verify` (D-054), and the last 3,000 characters of its output become `qaFeedback.testTail` for the send-back. The review body starts with `not run live: QA from Verify commands`, no usage or turns are recorded, and the round logs `<QA key>: QA from Verify commands on <part key>, <n> commands`. A Verify line with no backticked command logs one line and falls back to the QA agent at step 6.
5. **Start the app (D-051).** When `[qa]` sets `kind`, harnessd runs `qa.build` and `qa.seed`, picks a free port on 127.0.0.1, replaces `{port}` in `qa.url` and `qa.start`, runs `qa.start` through `sh -c` with `PORT` set and its own process group, and waits for `qa.health`. A `health` value that starts with `/` is a path: HTTP GET to the url origin plus the path passes on a 2xx or 3xx answer. Any other value is a command, and exit 0 passes. Each probe has a 5 s limit, and harnessd polls once a second for 2 minutes. `build`, `seed`, `start` and `health` get only `PATH`, `HOME`, `USER`, `SHELL`, `TMPDIR`, `LANG`, `TERM`, `PORT`, `HARNESSD_QA_AREA` and the names in `qa.env`, taken from the daemon's environment; an unset name is skipped with one log line. `setup_command` and `test_command` keep their environment. A cli runs `build`, `seed` and one `health` command; harnessd starts no server for it. A failing `qa.test_command` skips the app, so a PR that breaks the build is a test result, not a setup error. The app is stopped in every teardown of the round (approve, changes requested, error, limited, setup error, timeout and pause) with the tree kill (D-048).

   A **project** review (D-097) starts several apps in one round. The part's repo app runs in the PR-head checkout, exactly as `repo` does. Every other Project repo whose `.harnessd/config.toml` sets `[qa] kind` is checked out at the head of its default branch in a QA scratch checkout, and starts with its own `[qa]` build, seed, start and health steps. Earlier parts have merged before the round, so a sibling repo's default branch holds their change (D-040). Ports are picked before the first app starts, so every started app gets `HARNESSD_QA_URL_<NAME>` for every started app, its own included; `NAME` is the repo folder name in upper case with `-` as `_`. The QA prompt lists each app's url with its repo name. A build, seed, start or health failure in any app is a D-051 setup error whose log line names the repo, and the same 3-try fallback runs the review with no live apps. Teardown in every D-051 path stops every app's process tree and removes every scratch checkout (D-041), and all the apps share the QA sub-issue's size budget.

   A **web** review also gets a browser (MET-179). After health passes, harnessd finds an installed Google Chrome first and then a Playwright Chromium, and launches it headless with remote debugging on a free loopback port. It downloads nothing. A missing browser, a browser that exits before it answers and a debug port that stays quiet are `browser` setup errors (D-041), and the log line names the fix: install Google Chrome, or a Playwright Chromium with `pnpm exec playwright install chromium`. The browser is stopped with the tree kill at teardown, like the app. Only the QA run's environment gets `HARNESSD_QA_BROWSER` (the CDP endpoint), `HARNESSD_QA_RUN` (the run id) and a `PATH` with the `qa-browser` folder first; builder and coordinator runs get neither. `@harnessd/daemon` ships `qa-browser` as a bin, and it drives the page the last command left open:

   ```text
   qa-browser open <url> --width <n> --height <n>
   qa-browser click <selector>
   qa-browser type <selector> <text>
   qa-browser text <selector>
   qa-browser check <file.js>
   qa-browser screenshot <name>
   ```

   Every command prints one JSON object, `{ ok, command, result | error }`, and exits 0 when ok and 1 when not. `open` sets the viewport, and the commands that follow and their screenshots keep that size. `check` evaluates the file in the page and returns its value. Screenshots go to `<HARNESSD_HOME>/qa/<run id>/<name>.png`, and the JSON returns the path relative to `HARNESSD_HOME`.

   **`pnpm screenshots` (MET-303).** The repo's own screenshot command, for a UI PR: `pnpm screenshots` from the root builds the UI package and its workspace dependencies (turbo), starts the demo server (`packages/ui/scripts/demo.ts --port <free port>`) in its own process group, and waits up to 2 minutes for it to answer. It then shoots the five main views — coordinator, board, team, logs, settings — in light and dark, at 1280×800 and device scale 2 with reduced motion on, after the page settles, and writes `<view>-<light|dark>.png` to `assets/readme/` and `docs/screenshots/app/` (10 PNGs per folder; the README and docs/DESIGN.md show them). It finds the browser with the same lookup the QA browser uses — an installed Google Chrome first, then an installed Playwright Chromium — and downloads nothing; with no browser it exits 1 and names the fix. Every exit path stops the demo's process tree. The pure parts (the view list, the output paths, the missing-browser result) live in `packages/ui/app/src/lib/screenshots.ts` with their test.
6. **Ask the QA agent.** Its prompt holds the PR diff from `gh pr diff`, cut to a fixed limit, with the file list after the cut; the part's own "Done when" and "Verify" sections; the part brief, including the decision IDs it names; the CI result from `statusCheckRollup`; the harnessd test result; and, for a live app, its url and kind, or for a project round each repo's url with its name. The prompt lists Done-when items and Verify commands once and has no Memory section or grill calls. It reads the part diff, those decision IDs, the part's items and Verify commands, CI and the tests. It does not read `docs/SPEC.md` or every record. It judges each item only against the running product and the tests. The diff and CI show what changed and where to test, not whether an item passes, and QA does not review the code: the reviewer does that (D-060). Its last message must be strict JSON, one item per part "Done when" item plus one last item, `Verify`, and one case per failing item (D-054):

   ```json
   {
     "items": [{ "text": "…", "pass": true, "evidence": "…" }],
     "testsPassed": true,
     "cases": [{ "id": "C1", "item": "…", "repro": "…", "expected": "…", "actual": "…" }]
   }
   ```

   **Builder evidence (D-067).** The prompt also holds the `## Builder evidence` section from `shipped[part].evidence` (D-066). QA checks each Done-when item once, against that Evidence: it runs the Evidence command again in its clean checkout, or repeats the step against the running product, and quotes what it saw. When the Evidence does not reproduce, or an item has no matching Evidence, QA judges the item from its test or its own check; missing Evidence alone never fails an item, and a wrong behaviour fails it with one case. QA numbers the items from the part's own Done-when list, the list the builder numbered, so Evidence entry n is item n. On the parent-list fallback, it matches Evidence by item text, not by number. QA does not probe past the items. A re-QA checks only the saved cases (D-055).

   In the `Verify` item, QA runs each command of the part's Verify section and quotes its result as the evidence. A part body without the sections uses the parent's checklist, as before.

   **Cases (D-054).** `cases` is a top-level array of `{ id, item, repro, expected, actual }`, every field a non-empty string. `id` is `C1`, `C2`, … in reply order. `item` is the exact `text` of a verdict item whose `pass` is false, or `Verify`. `repro` is the exact command or numbered steps that reproduce the fault, `expected` is what should happen and `actual` is what happened. One case per failing item. When every item passes, QA sends `cases: []`. A missing or empty field, an unknown key, an id out of order or an `item` that names no failing verdict item and is not `Verify` is a schema error, and counts a QA failure.

   **Re-QA prompt and verdict (D-055).** A re-QA still runs steps 3 and, for a `QA: agent` part, step 5, so the app and browser follow the D-051 rules unchanged. The QA agent's prompt holds only the PR and its head, each saved case with its `repro`, `expected` and `actual`, the part's Verify commands, the test command with its result, and the running app when there is one. It holds no diff, file list, part brief, Done-when list, decisions or memory. It tells QA to run each repro and each Verify command, judge each saved case pass or fail, and write no new probes. Its last message is strict JSON with exactly one entry per saved case id and one `verify` result:

   ```json
   {
     "cases": [{ "id": "C1", "pass": true, "evidence": "…" }],
     "verify": { "pass": true, "evidence": "…" }
   }
   ```

   A missing, duplicate or unknown case id, an unknown key or empty evidence is a schema error and counts a QA failure. Invalid JSON after the backslash repair stays not judged, as in D-052. The round then follows step 7, with the saved cases and the `verify` result in place of the item list. The round logs `<QA key>: re-QA of <part key> at <head7>, <n> saved case(s)`.

   **Re-QA result (D-056).** A re-QA approves only when every saved case passes, the `verify` result passes and `qa.test_command` exited 0. Its review lists every saved case as `C<n> (<item>): pass: <evidence>` or `fail: <evidence>`, plus a `Verify` line, and an approval sends the part to `merges` with `reviewedHeads` approved and no cases. A failing re-QA sends back only the saved cases that still fail: each keeps its `id`, `item`, `repro` and `expected` and gets the new `actual` from its evidence. A failing test or `verify` keeps or adds daemon case `T1`, and the re-QA adds no other case. It counts one QA failure. The failing case count decides a stall, and the fourth failed round moves QA and the parent to Needs input (D-108).

   **Live run (MET-180, D-097).** For a running product the prompt names the kind and the url with its real port, or the command for a cli, and tells QA how to test each item: a web app with `qa-browser` at 390x844 and 1280x800, an api with curl (or another HTTP client), a cli by running its commands. A project round does this for every started app, each under its repo name, and every app's environment holds all the urls. Each item's evidence is the command it ran, the response it got or the screenshot path. QA judges each item only against the running product and the tests: the diff shows what changed and where to look, not whether an item passes, and QA does not review the code (D-060). With no live app — no `qa.kind`, or the third app setup error on one head — the prompt judges each item from the tests, and the posted review body starts with `not run live: no [qa] kind in .harnessd/config.toml` or `not run live: app <step> failed` (D-013). An item the live product cannot reach is judged from the tests, with evidence `not reachable live: <reason>; <test>`, and it fails only when no test proves it.

7. **Review.** harnessd approves only when every item passes and the tests pass, both when harnessd ran them and for the agent. Otherwise it requests changes and lists each failing item with its evidence. When the daemon itself fails `qa.test_command`, it builds case `T1` with item `Tests`; when a `QA: tests` part's Verify command fails, `T1` gets item `Verify`. Its repro is the command, expected is `exit 0`, and actual is the exit code or `timed out` plus the test tail. A missing PR keeps its failing line and gets no case. GitHub does not let you approve your own PR, so when every agent shares one `gh` login, the verdict is posted as a comment review.

Output that is not valid JSON after the backslash repair is **not judged** (D-052). A reply with the wrong number of items, an unknown key, missing evidence or a malformed case is a schema error and still a failed QA run: it counts a failure. A request-changes verdict from the agent with `cases: []` is not judged with reason `no_cases`, log line reason `verdict has no failing case` (D-052, D-054). No review is posted for either.

**Backslash repair (D-052).** A model reply sometimes holds a stray backslash inside a JSON string, for example before a backtick or a dollar sign. Only after the first `JSON.parse` fails, `parseQaVerdict` scans the text left to right inside strings and turns a backslash before a character JSON does not allow after it into an escaped backslash plus that character. A valid pair such as `\\` or `\"` is kept as it is, and `\u` with bad hex is not repaired. The repair runs on the extracted text and on each trailing-object candidate, so a verdict in prose is still found.

After the round:

| Result | What happens |
|---|---|
| pending settlement | A network error while posting the review or settling its Linear writes leaves the QA ticket In Progress and saves the verdict in `pendingQa`. Later ticks resume the unfinished writes without rerunning QA (D-058). The saved review keeps its `stale` flag, so a reload after a restart re-queues the round with no QA failure and no escalation (MET-232). **Head check (MET-233).** Before the first retry post or settle step, the retry re-reads each review's PR head with `github.findPrForIssue`; the open PR must be the saved number at the saved head. A head that moved, a saved PR that closed, or another PR on the issue marks that review stale (`decision` error, `stale` true, `done` true, its saved not-judged marker cleared, and its matching `reviewedHeads` entry cleared): its verdict is never posted, and the settle's no-verdict path re-queues QA with no QA failure (D-041). A network error on that read keeps the record for the next tick (D-058). Once a settle step is done, the record finishes as saved. |
| approved | The part's PR goes to `merges` in `loop.json` as one entry with one PR, pinned to the reviewed head, and the merge gate takes it. `reviewedHeads` records `approved` with no cases (D-055). QA stays Ready for the next part. |
| changes requested, first failure or a dropping count | The part goes back to Ready with a comment that links its review. The reviewed head records `changes_requested` with the cases; QA runs again only on a new head, as a re-QA of those cases (D-055). Its next run resumes the part's own session on the same harness and worktree when it can, with only the failures; otherwise it starts cold (D-046). The cases are saved in `qaFeedback` and the send-back prompt gives them as a numbered fix list (D-054). A failed re-QA saves only the cases that still fail, each with its new actual (D-056). The settle saves `qaFailingCases[parent.id] = <cases>` and logs `<QA key>: QA round <n> failed with <cases> failing (<prev or "none"> before), sent back` (D-108). |
| triaged, not code | Triage (D-068) classed the verdict `setup`, `flaky`, `harness` or `external`. QA goes back to Ready and runs again, with no QA failure and no `reviewedHeads` entry. A `setup` or `flaky` round counts as not judged, so a second one at the same head is the D-052 stop. |
| QA could not set up the review | QA goes back to Ready and runs again. No QA failure is counted and no comment is posted: the PR lookup, checkout, worktree sync, the budget before the agent, an app build, seed, start or health step, or the browser step failed (D-041, D-051). |
| QA not judged | QA goes back to Ready and runs again. No QA failure is counted, no review is posted, nothing goes to `reviewedHeads` and the same head runs again: the QA agent run ended on its turn cap, its time limit or a stall, its verdict was not valid JSON after the backslash repair, or it requested changes with `cases: []`. The log line is `<QA key>: QA not judged (<reason>), re-queued`, with `turn cap (<n> turns)`, `timed out`, `stalled`, `verdict not JSON: <error>` or `verdict has no failing case`. A round that mixes setup errors and not-judged reviews is re-queued the same way; any `request_changes` in it still counts one failure (D-052, D-054). |
| QA not judged twice in a row on one head | QA and the parent move to Needs input. One comment on the parent states the reason and one notice says `QA not judged twice`. `qaFailures` and the part's session do not change, and the part's saved cases are deleted from `reviewedHeads` and `qaFeedback`, so the next QA after a human move is a full round. The in-memory count clears. A judged verdict or a new head clears the count; a setup error leaves it as it is (D-052, D-056). |
| app setup failed three times on one head | The review runs with no live app, counts no QA failure and keeps `app <step> failed` as the reason; its body starts with `not run live: app <step> failed` (D-051, MET-180). A new head resets the count. |
| count did not drop | QA and the parent move to Needs input. One comment on the parent says `QA made no progress for <parent>: <cases> failing cases after <prev> the round before, so this needs a human (D-108)` and one notice has reason `QA stalled at <cases> failing cases`. Nothing is sent back again. The parts' saved cases are deleted from `reviewedHeads` and `qaFeedback`, and the `qaFailingCases` entry is deleted, so a later QA after a human move is a full round (D-108, D-056). |
| fourth failed round (`maxRounds` default 4) | QA and the parent move to Needs input. One comment goes on the parent, it says `QA failed <n> for <parent>, so this needs a human (D-108)`, and one notice is sent. Nothing is sent back again. The parts' saved cases are deleted from `reviewedHeads` and `qaFeedback`, and the `qaFailingCases` entry is deleted, so a later QA after a human move is a full round (D-108, D-056). |

A network-class write error during settlement contributes no QA failure or not-judged count and does not trigger a Needs input escalation. After the writes recover, the original verdict follows the usual rules. A request-changes verdict counts once and keeps its original cases. The setup-phase re-queue rule still applies (D-041).

**Send-back (D-046).** A part goes back to Ready when QA requests changes, and for a failed check or a conflict at the merge gate. Its next run is a send-back, because `qaFeedback` holds its failures. The loop writes the run's session to `sessions` in `loop.json` when a part run ends with one. On the send-back it resumes that session when all of these hold: a session is stored; the stored harness is the harness this run starts on; the new worktree path and branch are the stored ones; and the adapter can resume. Then it logs `<key>: resuming <harness> session` and the prompt holds only the PR and review urls, the failures and the tail of the failing tests. It says: fix only these items, run focused tests, and do not commit, push or open a PR (D-039). The brief, the decisions, the grill calls, the memory and the AGENTS text are left out: the session already holds them. A cold send-back keeps the full part prompt, review included.

**Cases in the send-back (D-054).** When QA saved cases, both the cold and the resumed prompt replace the bullet list with a numbered fix list: `1. C1 (<item>)`, then `repro:`, `expected:` and `actual:` lines. They say: fix only these cases, add one test per case, then run the part's Verify commands. The resumed prompt also lists the part's Verify commands from the part body, because it carries no brief. With no cases, the prompt keeps the `failing` list above.

When a resume is not possible, the run starts cold and logs `<key>: cold run (<reason>)`. The reason is `no session`, `session on <harness>, run on <harness>` after a fallback (D-035), `other worktree` when a title change moved the branch, or `<harness> cannot resume`. When the tests failed before the review, `qaFeedback.testTail` holds the last 3,000 characters of their output, and the resume prompt shows them. A passing test run stores no tail.

Some resumed runs end `error` with zero turns, or with no turn count, and with no ship: the harness no longer has the session. The loop then drops the session, logs `<key>: resume failed (<error>), cold next`, counts no attempt and moves the part back to Ready. The next dispatch starts cold. A resumed run that took turns and then failed follows the normal error rule (D-014). A resumed run gets the same budget, turn cap and token accounting as any part run (D-043, D-045).

The QA sub-issue moves to Done after the last part of the parent merges. The final check on main and the follow-up issue stay in MET-86.

A QA agent run that ends `limited` stops the round. No review is posted, no QA failure is counted and QA goes back to Ready.

A QA agent run that ends at its turn cap (S 40, M 80) is not judged: it re-queues with no QA failure and the same head runs again (D-052). A timeout, a stall and a verdict that is not JSON after the repair follow the same rule. The second not-judged run in a row on that head goes to the human.

The whole round runs within the QA sub-issue's size budget. Failures are counted per parent, up to the QA stage's `maxRounds` (default 4, D-108). `limits.qa_max_failures` now caps only the merge gate and failed review runs. A failed round where the failing case count did not drop since the previous failed round escalates as a stall (D-108).

## Triage (D-068)
The coordinator classifies each failure and acts on its class (fast loop F3, MET-287). Code: `packages/daemon/src/coordinator/triage.ts`.

**A failed QA verdict.** A `changes_requested` verdict with cases takes one read-only coordinator run before the round is saved, as a blocking review does (D-062). The prompt holds each failing case (`repro`, `expected`, `actual`), the PR's CI at the head QA judged, and, only when CI passed at that head, each case's commands run again on a fresh checkout of the same PR head after `qa.setup_command`. A case's commands are the daemon case T1's command, or each backticked command in an agent case's `repro`. They come from an agent, so they run only in that fresh checkout, with a minimal env (`PATH`, `LANG`, `CI=1`, and `HOME` set to a new empty temp folder that is removed afterwards; no token, never the daemon's HOME), within 10 minutes; the checkout is removed afterwards. CI read for another head than the one QA judged is `unknown`, so nothing reruns. The reply gives each case one class with its evidence:

```json
{
  "cases": [{ "id": "C1", "class": "code" | "setup" | "flaky" | "harness" | "external" | "d011", "evidence": "…" }],
  "permanent": false,
  "escalation": null
}
```

An unusable reply, a failed run or no coordinator harness makes every case `code`. Then the code applies its rules, which win: a case is `setup` only when its commands pass on the fresh checkout of the same head, and then it is `setup` whatever the coordinator said; a `setup` claim whose commands fail there, or that has no rerun, is `code` (a pass on the base branch proves nothing, because the PR may cause the failure); a `setup` or `flaky` case that fails again at the same head on the same item is `code`, logged as `<key>: setup case <id> (<item>) failed again at <head7> after a fresh rerun, treated as code` or `<key>: flaky case <id> (<item>) failed again at <head7>, treated as code; nothing filed`. `triage.setup[part]` and `triage.flaky[part]` keep these records per case, whatever class decided the part; a `d011` class with no D-011 escalation is `code`. One class decides the part, in the order code, d011, setup, flaky, harness, external.

| Class | Action |
|---|---|
| code | The builder gets a `fix` with only the open code cases in `qaFeedback.cases`. `reviewedHeads.cases` keeps every case, so the re-QA checks them all. The QA failure counts as before. |
| setup | QA runs again on a fresh checkout, at most once per case and head. No QA failure counts and the round is not judged. |
| flaky | QA runs again once per case and head, not judged. |
| harness | The QA issue moves to the next harness (D-048). No QA failure counts. |
| external | The QA issue waits out `triage.backoff`: 15 minutes, doubled each time, at most 2 hours. A `permanent` error (a revoked token, a plan limit) also pauses intake with one `notice`, once per error signature such as `linear:401`: no new parent is split, and the loop logs `intake paused: <evidence> (<signature>)`. The pause has no end time. While it holds, the same signature does not pause or notify again. An ended pause's signatures stay in `triage.pausedSignatures` for 24 hours: the same signature within that time pauses again with one line, `intake paused again: <signature> within 24 h of the last pause, no new notice`, and no notice. Every 10 minutes the loop probes each failing service with one cheap read (Linear: `viewer`; GitHub: repo view). When every probe answers, the pause ends and the loop logs `intake resumed: <services> answered`; a failing probe sends nothing new. An ok part run also ends it (`intake resumed`). So the pause needs no human once the service recovers. At most 6 `external` verdicts per head: the sixth moves QA and the parent to Needs input with one notice, `QA external 6 times at <head7>`. No QA failure counts and no D-052 round. |
| d011 | The parent and QA move to Needs input with one comment (trigger, question, options, recommendation) and one notice. |

**Every retry class has a hard bound.** A `setup` or `flaky` verdict makes the round not judged (`notJudged: "triage"`). A `harness` verdict is bounded by the D-048 switch and an `external` verdict by its 6 tries per head, so neither adds a D-052 round. The count lives in `loop.json` as `qaNotJudged`, so a restart keeps it. A second not-judged round at the same head is the D-052 stop: QA and the parent move to Needs input with one notice, `QA not judged twice`, and no QA failure counts. A second `setup` or `flaky` verdict for the same case and head is `code` before that, so the builder gets the fix. Triage never records an approval or turns a fail into a pass.

**A failed part run.** The run's result decides, with no coordinator run. A stall, a timeout, a sign-in failure or another adapter error is `harness`: while `harnessSwitch[issue].tries`, the harness failures in a row, is below the number of usable harnesses, the run counts no attempt and goes to the next harness. That number counts a harness that failed sign-in on this issue, so a sign-in failure counts no attempt while another harness can still retry. Only when every usable harness has failed once in a row does a failure count an attempt (D-014). A Linear, GitHub or network error in the run or the ship step is `external`: no attempt, and the part waits out its backoff; an HTTP 401 or 403, bad credentials or a plan limit also pauses intake, once per error signature, until a call succeeds. Anything else is `code` and keeps the D-014 rule. An ok run clears the streak and the backoff. The coordinator's own triage run switches harness on its own key, `<part id>:coordinator`, never on the builder part's.

**One comment per decision.** Each decision posts one comment on the part, the `triage` message as text:

```text
**harnessd triage**: MET-287 round 1 is `setup`.

- Evidence: T1: CI passed at the head and `pnpm test` passed on a fresh checkout of the head
- Action: Rerun QA on a fresh worktree; no QA failure counted, the round is not judged
```

## Babysit (D-069)

Code: `packages/daemon/src/coordinator/babysit.ts`. The merge gate runs one babysit step for each approved PR, after the head and protected-path checks. The first matching rule decides:

1. **Conflict.** A `CONFLICTING` PR goes to the builder: merge or rebase the base, then push.
2. **Behind.** A `BEHIND` PR gets `gh pr update-branch <n>` and the log line `<key>: PR #<n> is behind its base, branch updated`. The new head gets QA, as any new head does, and no re-review (D-102). When GitHub refuses the update, the gate records the head in `triage.branchUpdates[pr url]`, logs `<key>: PR #<n> branch update refused, sent to the builder`, and sends a babysit fix: the builder merges the base itself. The fix counts toward the babysit cap, and that head never tries the update again.
3. **Review threads.** Each open thread (not resolved, not outdated) becomes one fix line, `Review thread on <path>:<line>: <first comment>`. `triage.threads[pr url]` keeps the sent ids, so each thread goes to the builder once.
4. **CI.** When every failing check is known-flaky, has an Actions run that was never rerun, and was not rerun at this head, the gate runs `gh run rerun <id> --failed`, records `triage.ciReruns[pr url] = { head, checks, runIds }` and logs `<key>: PR #<n> flaky CI (<checks>), one rerun`. The attempt is recorded even when GitHub refuses it: a refused rerun logs `<key>: PR #<n> CI rerun refused, sent to the builder` and falls through to a fix, so it never retries every tick. Each run id gets one rerun at most. Any other CI failure, and a flaky check that fails again at the same head, is `code`: the builder gets a fix.
5. Otherwise the gate's own rules decide: wait, or merge.

A check is **known-flaky** when the status rollup shows an earlier run that failed and a latest run that passed. The gate records it in `triage.flakyChecks`. A babysit fix counts no gate failure; a part gets at most 3, across heads, then Needs input (see Merge). Babysit never passes a PR: the merge still needs CI green and both approvals at the head.

## Token budget and usage
Each run ends with one log line: `<key>: <agent> used <input> input, <cached> cached, <output> output tokens in <n> turns`, where cached is cache read plus cache write. `n` is the harness's own count: OpenCode's `step_start` steps, Codex's completed tool items (a command run, a file change, an MCP tool call or a web search), or Claude Code's `num_turns`. A run with no count keeps the line without `in <n> turns`. The loop adds the run's raw tokens to the parent's **usage sum** in `loop.json` under `usage`, so the sum survives a restart. The board shows the sum as one compact count with a tooltip that splits input, cached and output.

Some runs report no usage. A Codex run that is killed or stopped before its first completed turn sends no `turn.completed`, so its token zeros mean unknown, not zero. Its line is `<key>: <agent> usage unknown in <n> turns`, or `<key>: <agent> usage unknown` when the harness reported no turn count. That run adds nothing to the parent's usage sum or weighted budget: a killed Codex run reports no usage and adds 0 to the budget. When every reply of a QA round, grill or plan has unknown usage, that round's sum is unknown too; when only some replies are unknown, the loop adds the known ones and logs the normal line. A run that reports real usage counts in full, with the D-043 weighting.

The **token budget** is weighted (D-043): `limits.token_budget`, keyed by size like `budget_minutes`: S 3M, M 6M. An unknown size counts as M. The weighted sum is `input + output + round(cached × limits.cached_token_weight)`, with `limits.cached_token_weight` from 0 to 1 and default 0.1; at 1 it is the old raw count. `cached` is cache read plus cache write. It sums every run of the parent over its grill, plan, part and QA runs. Before the loop starts a new part run, QA run or rework round, it compares the weighted sum with the budget:
- below the budget: the run starts;
- at or over it: nothing starts. The parent moves to Needs input, with one comment that states the weighted total, the budget, and the raw input, cached and output parts with the weight, and one notice (the D-011 escalation shape). A run in flight finishes normally.

The raw sum at escalation is recorded as `usageBaseline` in `loop.json`, as the parent's cumulative sum (not the delta), so the next count subtracts it. When a human moves the parent back to Ready, the budget counts from that point, also after a second escalation. `usage` and `usageBaseline` stay raw, so an old `loop.json` loads and the board count is unchanged.

### Turn cap
Every run except a builder part run has a turn cap (D-045). A builder part run has no cap by default (D-070); it uses `limits.max_turns` for its size only when the config sets it (an unknown size counts as M), and then `--max-turns` and the adapter kill below apply. For an uncapped builder, the time budget is the only mid-run stop; the stall check stops a silent run, and the token budget gates the next start only (D-070). QA uses 40 for an S parent and 80 for an M parent (D-047), and grill and plan use 50. If you set a cap, size it from the MET-131 measurements: 80 turns is about 1.8M weighted tokens, under the S budget of 3M, and 160 turns is about 3.6M, under the M budget of 6M.

- **Claude Code** gets `--max-turns <n>`. A result with subtype `error_max_turns` ends the run `error` with `turn cap (<n> turns)` and no failure reason.
- **Codex and OpenCode** count turns in the adapter: OpenCode at `step_start`, Codex at each completed tool item. At the cap the adapter kills the process group the way a cancel does and reports `error` with `turn cap (<n> turns)`, not `cancelled`.

A turn-capped run follows the normal error rule: it counts one attempt, it is not shipped, and the keep guard keeps unshipped work for the next attempt. A turn-capped QA run is not judged and counts no QA failure (D-052). A turn-capped grill or plan run is an error run; the plan retries once, and a second bad plan moves the parent to Needs input (D-049). The wall-clock budget and the token budget stay; the first limit that a run hits stops it, and a time-budget stop stays `timeout`.

## Usage limits
A run that ends `limited` hit the harness's usage or rate limit. It is no task failure (MET-70). Claude Code says it in the result text or the last stderr line. Codex says it as a spent usage limit or quota; that run ends `limited` with reason `usage_limit` and no reset time, so the hold uses the backoff. OpenCode says it as a `provider.quota` or `provider.rate-limit` error; the reset time comes from the error's retry time when it gives one.

- **Part run.** The worktree is removed when it holds no unshipped work, or kept with its keep comment when it holds some (see Dispatch). The sub-issue goes back to Ready. No attempt is counted and no other comment is posted.
- **QA run.** See QA: no review and no QA failure.
- **Grill or plan run.** Nothing is written, nothing escalates and the issue stays in Ready. A limited plan is not replaced by the fallback plan.

The limit also starts a **hold** on that harness, kept in the daemon's one hold store, `<globalDir>/state/holds.json` (D-092). Projects share the harness accounts, so a limited run in any Project holds that harness for every Project. Several limited runs during one active hold count as one, across Projects. Each Project loop, the limit reader and the hold end and Recheck routes use this one store. Before any loop dispatches, the first start moves the holds of every Project's `loop.json` `limits` key into `holds.json`, not only the Project the daemon runs: per harness it keeps the latest end and the largest backoff step, and a hold the store already has stays in force. The loop awaits this import before its first tick does any work. While it fails, each tick logs `could not import the loop.json holds, dispatching nothing: <reason>` once per reason, retries it and dispatches nothing. The hold end and Recheck routes wait for the same import. While it fails, hold end answers 503 `holds_not_imported` and Recheck's probe fails with the reason; neither adopts, clears or ends a hold. A failed read of `holds.json` is not cached, so the next try reads the file again. A failed save changes no `loop.json`. After that the key stays empty and is ignored; an old file still loads. When a hold ends, every Project loop clears its own usage-limit switches from that harness (D-048):

| The harness says | The hold ends |
|---|---|
| a reset time | at the reset time |
| no reset time | after a backoff: 15 minutes, doubled after each hold that ended, at most 2 hours |

While a hold lasts, no part, QA, grill or plan run starts on that harness. The run moves to the next usable harness in the fixed role order (D-048, replaces the D-035 fallback rule). A harness is usable when it has an adapter, no hold, and no `harness.<id>.cli` or `harness.<id>.auth` check in state fail or missing. A harness with no check result yet counts as usable. When none is usable, the issue waits in Ready and the loop logs `<key>: no harness left (<harness> <why>, ...)` once per set of reasons. Agents on other harnesses dispatch as usual. Runs in flight are not cancelled. More limited runs during a hold do not double it. An ok run that ends after the hold clears the backoff. An ok run that ends during the hold leaves the hold as it is.

**Live limit read (D-078).** Codex and Claude Code have a limit read with no model turn: `codex app-server` with `account/rateLimits/read`, and `claude -p /usage`. OpenCode has none and keeps the run-based detection. The read drives the hold:

| The read says | The hold |
|---|---|
| every window below 100 percent (room) | ends at once |
| a window at 100 percent, with a reset time | ends at the latest reset time of the reached windows; no backoff doubling |
| it failed, timed out, or a reached window gave no reset time | stays as the table above set it, including the backoff |

The loop reads a held harness at most once every 5 minutes (in memory; a restart reads at once), and once right after any run ends `limited`, with no throttle. A harness with no hold gets no loop read. A read from Settings or the status check also feeds the hold. A limited run also logs the harness's own limit text, cut to 300 characters.

**Owner end, probe and the release path (MET-399).** Every way a hold ends goes through one release path in the loop: the hold's time came, a read showed room, a probe passed, or the owner ended it. The release sends the hold's end to the daily summary, writes one log line, saves `loop.json` and publishes the change. A hold with a backoff stays in `limits`, marked ended, so the next limit doubles the backoff and an ok run after it clears it (D-034). The release also deletes each `harnessSwitch` entry whose `from` is that harness and whose reason is `hit its usage limit`, so the next dispatch starts on the agent's main harness again (D-048). Switches for any other reason (timeout, stall, sign-in, error) stay.

- **Owner end.** `POST /api/harnesses/<id>/hold/end` and `harnessd ctl hold end <harness>` end a hold in force at once. A harness with no hold is a no-op: nothing is written, logged or sent.
- **Probe.** A Recheck (`POST /api/harnesses/<id>/recheck`) on a held harness with no live limit read (OpenCode today) runs one probe instead of a read. It is one `opencode run` on the harness default model (`[harnesses.opencode] model`, else the first opencode agent's model, else the CLI default), with the prompt `Reply with the single word ok.`. It uses the D-036 argv and isolation, the D-059 read-only inline deny config, a fresh empty temp folder that is removed after the run, a 60 s limit, no resume and no sync. An unheld harness is never probed, and two presses share one probe in flight. An ok run ends the hold through the release path. A limited run keeps the hold and moves its end to the run's reset time; with no reset time the end stays, with no extra doubling. A sign-in error, a timeout or any other error leaves the hold as it is. The probe counts no attempt, no switch and no parent usage.

The log gets one line when a hold starts and one when it ends, in the daemon's local time:

```
Claude Code limited until 18:37
Claude Code limited until 17:52 (backoff)
Claude Code available again
Codex limit has room again, hold ended
OpenCode hold ended by the owner
OpenCode probe: used 812 input, 0 cached, 2 output tokens
OpenCode probe passed, hold ended
MET-61: Codex limit message: You've hit your usage limit.
MET-61: Claude Code is limited, running on Codex
```

GET /api/loop and the `agents` event list the holds in force under `limits` (docs/API.md). The app reads them for "Claude Code limited until HH:MM".

The daily summary records each hold's start and end. It adds one line per harness with the limited time since the last summary, such as `Claude Code limited 2h 10m`. A hold still open counts up to the summary time and carries over to the next. A hold that expired while the daemon was off counts only up to its recorded expiry. An end entry also carries the hold's own start. So a hold with no recorded start counts from its start, not from the last summary. A day with no hold has no such line. No Slack notice goes out per hold.

## Run start line (MET-387)
Every run start writes one log line with the harness, model and effort the task passes to the CLI, after the harness switch and the per-issue label (docs/CONFIG.md "Per-issue model label"). A builder run logs `<key>: <agent> started on <Harness>, <model>, <effort> (<size>, <min> min)`, for example `MET-12: backend started on Codex, gpt-6.2-sol, high (M, 120 min)`. A QA round logs `<key>: <agent> started QA of <parts> on <Harness>, <model>, <effort>`, and a review logs `<key>: <agent> started review on <Harness>, <model>, <effort>`. A run that passes no model, or no effort, shows `default` for it; a configured `[harnesses.<id>]` default is passed, so it shows its real value. For OpenCode the `#variant` stays in the model text and effort shows `default`. The D-048 switch line and the D-046 resume or cold line stay separate lines. The agents event gives each run optional `model` and `effort`, absent when the run passes none; `loop.json` does not change.

## Harness switch (D-048)
A run that fails on its harness moves to the next harness in a fixed role order. The work stays in the same worktree. The order is in code (`HARNESS_ORDER` in `coordinator/limits.ts`): coordinator claude-code, codex; backend and frontend opencode, codex, claude-code; qa codex, claude-code. The run's list is the configured harness, then the agent's fallbacks, then the role order, without duplicates and without unusable harnesses. An explicit `fallbacks` list (D-085) replaces the role order: the run list is the configured harness and each step in order, and `fallbacks = []` is the configured harness only. With only `fallback_harness`, the fallback is a one-item list and the role order follows it, as before. A step's `model` applies only on that step's harness; a step with no model uses the `[harnesses.<id>] model` default, then the CLI's own pick. A saved list applies from the next dispatch, switch or chat turn; a run in flight is not changed.

| Run ends | Switch? | Attempt |
|---|---|---|
| `timeout`, a stall (`stalled`), reason `auth`, any other adapter error | yes | none while another usable harness can retry it; counted once each usable harness failed in a row (D-068) |
| `limited` | yes: the harness is held (D-034) | none |
| turn cap (D-045), ship failure (`no changes`, `push failed`, `pr failed`), invalid QA verdict, invalid grill or plan reply | no: same harness | as before |

A switch is recorded in `harnessSwitch` in `loop.json`, with `tries`, the harness failures in a row (D-068). The next dispatch picks the first usable harness after `from`, or the first usable one when none follows. An ok run, Needs input and Done delete the record. A grill or plan timeout, stall or harness error records the switch on the parent, and the next tick uses the next coordinator harness. MAX_RUN_ATTEMPTS stays 2.

**Stall watchdog.** A run with no event for 10 minutes is stopped like a timeout and ends `error` with `stalled (no output for 10 min)` and reason `stalled`. Every stop (cap, stall, timeout, pause, cancel, daemon exit, the QA test command) signals the run's group and each descendant's group, then SIGKILLs after the grace time.

**Log lines.** `<key>: <from> <why>, retrying on <to>`, with `<why>` one of `timed out`, `stalled`, `hit its usage limit`, `is not signed in`, `failed (<error>)`. The line is logged when the next run starts. A hold with no earlier failure logs `<key>: <harness> is limited, running on <to>`. The run row in the app shows the run's harness and the reason.

## Merge
The merge gate (D-013). Code: `packages/daemon/src/coordinator/merge.ts`. A PR merges only when **all** of these hold:
- QA approved it, at the head it still has (only when its QA scope is `verify` or `repo`; D-084);
- the reviewer approved it, at the same head (MET-226, D-060), when its review is `yes` (D-084);
- CI is green;
- it touches no protected path.

**Per repo (D-097).** Each recorded PR is read and merged in the repo it shipped from: `gh pr view`, the changed files, `gh pr update-branch`, `gh run rerun` and `gh pr merge` run there, and `merge.protected_paths` comes from that repo's `[merge]` table, which stays in the repo layer (D-091). A protected PR in any repo waits for the human. Each repo merges its own PR; there is no cross-repo atomic merge.

**Approval.** GitHub's review state cannot be the record: on a PR opened by the same `gh` login, the verdict is only a comment review. So harnessd records the approval itself. Each approved part adds one entry to `merges` in `loop.json`, with the part's PR number, the head sha QA checked out and reviewed, and the absolute repo the PR lives in as `repo` (D-040, D-097). The gate reads that repo, so a shipped record that state repair later drops cannot redirect it to the working repo. The reviewer's verdict in `reviewerHeads` must name that same sha and be `approved`; otherwise nothing merges.

**Each tick**, every PR in `merges` is read again with one call, `gh pr view <n> --json number,url,state,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,files,changedFiles`. Then, in this order:

| Finding | What happens |
|---|---|
| merged on GitHub | A human merged it: the part moves to Done, and if other parts remain open and the parent is in Needs input, the parent moves back to In Progress so the next part starts with no human move. |
| closed, not merged | The parent moves to Needs input, with a comment and one notice. The approval stays as a hold until a human moves the parent or the closed part out of In Review. |
| head is not the approved sha | Nothing merges unchecked. QA moves back to Ready and runs on the new head, with no re-review (D-102). No QA failure is counted. |
| a changed file matches `merge.protected_paths` | Needs a human (below). |
| GitHub listed fewer files than `changedFiles` | Needs a human: the paths could not all be checked. |
| the PR conflicts with its base | Sent back (below). Babysit step 1. |
| the branch is only behind its base | `gh pr update-branch <n>`; nothing is sent back. A refused update is a babysit fix, once per head. Babysit step 2. |
| an open review thread not sent before | Sent back with one line per thread. Babysit step 3. |
| every failing check is known-flaky, not rerun at this head or run | `gh run rerun <id> --failed`, once per head and run; a refused rerun is a fix. Babysit step 4. |
| any other check failed | Sent back (below). Babysit step 4. |
| a check is pending, there are no checks yet, or mergeability is still UNKNOWN | Nothing happens. The next tick looks again. |
| the reviewer has not approved the PR head | Nothing happens. The next tick looks again, after the review at that head. |
| every check passed and both approvals name the PR head | `gh pr merge <n> --squash --match-head-commit <approved sha>`. The part moves to Done, with a comment and a notice to the notifier (D-015). |

- **CI green** means at least one check, and every check passed: a check run that completed with SUCCESS, NEUTRAL or SKIPPED, or a commit status of SUCCESS. When a check was re-run, only its latest run counts. Any other conclusion fails. A PR with no checks waits, because D-013 needs CI green.
- **Needs a human.** The PR gets the `merge.label` label (default `needs-human`; the label is created when the repo lacks it). The parent moves to Needs input with one comment, and one notice is sent. The notice is recorded under `humanPings` in `loop.json`, keyed by the PR URL, before it is sent. So a PR gets one notice, across ticks, restarts and new QA rounds. harnessd never merges that PR. It keeps reading it, and once a human merges it, the part moves to Done. A merge GitHub refuses (branch protection, a draft) goes the same way, with gh's error in the comment. A closed PR's approval stays as a hold: a sibling human merge leaves the parent in Needs input until a human moves the closed part out of In Review or moves the parent on.
- **Part Done.** A part whose PR merged but whose Done move failed stays in `merges`. The next tick retries only that move before the parent resumes, so the part comment and the notice go out once.
- **Sent back.** A conflict, an open review thread or a failed check is a babysit fix (D-069). It counts no D-014 gate failure; the per-part cap below bounds it.
  - Each fix sends the failing part back to Ready. Its next prompt lists the fix lines, like QA feedback, and it pushes to its open PR. QA moves to Ready and runs again once the parts are back in review. The send-back writes no cases, so its next QA is a full round (D-056).
  - A babysit fix counts no D-014 gate failure. A hard bound holds instead: a part gets at most 3 babysit fixes, across heads (`triage.babysitFixes[part id]`). When a part that had 3 still cannot merge, the gate drops the approval, moves QA and the parent to Needs input with one comment and one notice (`babysit fixed <part> 3 times`), logs `<parent>: babysit fixed <part> 3 times, Needs input`, and resets the count, so a human move starts again. A merge also resets it. An honest stop beats an endless loop.
  - `gateFailures` stays in `loop.json` for old files; the gate no longer adds to it.
- **Done.** Once every PR of an approval is merged and the parent move has finished, its entry leaves `merges`. When every part of the parent is Done, the QA sub-issue moves to Done and the parent moves to Done too (D-040). A canceled part does not block this: it never gets a PR, so it does not count as an open part.
- **Pause.** No merge happens while paused. The flag is checked at the start of the tick, before each PR is read, and again right before each `gh pr merge`. A pause that lands mid-tick stops the gate before the next merge. The approval stays in `loop.json` for after resume. A flag that cannot be read counts as paused here.
- **Protected paths** are globs in `merge.protected_paths` (docs/CONFIG.md). They are matched against each changed file's repo path, ignoring case. `**` spans directories, `*` and `?` stay within one directory, and `{a,b}` matches either. A glob without a `/` matches the file name at any depth. GitHub's file list gives a renamed file's new path only. When `gh pr view --json files` lists fewer files than `changedFiles`, harnessd reads every page with `gh api --paginate repos/{owner}/{repo}/pulls/<n>/files?per_page=100`; GitHub's REST list stops at 3000 files, so a paged list still shorter than `changedFiles` waits for a human.
- `merge.method` (default `squash`) picks `--squash`, `--merge` or `--rebase`.

**Merged before QA.** A split parent whose parts a human merged before QA ran would otherwise keep its QA round and its `max_parents` slot: QA dispatch reviews only parts In Review, and `finish()` only runs for a `merges` entry. On each tick, before dispatch and before `repairSplits`, the loop reads each split record with its parent, parts and QA sub-issue. It closes the pair only when the parent is In Progress or In Review; every recorded part is Done or Canceled, with at least one Done and none In Review; no `merges`, `pendingQa`, `pendingReview` or `pendingReviewSettle` record is pending; and the QA sub-issue is Backlog, Ready or In Progress with no run in flight. A parent or QA sub-issue in Needs input is left alone, and a QA sub-issue already Done or Canceled skips the QA step while the parent step still runs. The loop comments `**harnessd merge**: all parts merged before QA; no QA round.` on the QA sub-issue, moves it to Done, comments `**harnessd merge**: every part merged before QA. <parent key> is Done.` on the parent, and moves the parent to Done, logging `<parent key>: every part merged before QA, <qa key> closed, Done`. A failed write waits for the next tick. No QA run starts and no notice is sent. Everything comes from the split record and Linear, so a restart or a crash between writes is covered, and `repairSplits` drops the record and records the done metric on the same tick.

## Self-update
When harnessd merges into its own repo, it rebuilds and restarts itself (MET-63). Code: `packages/daemon/src/selfupdate/` (the updater) and `packages/daemon/src/coordinator/loop.ts` (when it runs). `[daemon] self_update = false` turns it off (docs/CONFIG.md). The rules are in D-033 and D-042. `harnessd run` builds the updater when the start detection finds the install clone. Only the Project whose working repo is the install clone owns the updater and supplies the merge trigger. It asks GitHub for the default branch, falls back to `origin/HEAD`, then to `main` when the remote sets no HEAD.

```
merge (harnessd or a human) ─┐
daemon start and loop ticks ──┴─► check ─► pending ─► safe point ─► apply ─┬─► ok: restart, new process logs from -> to
                                             │      (all loops and chat idle)       └─► blocked / failed: old build kept,
                                  no dispatch, grill, split or merge                paused, Needs input, one notice
```

- **Check.** The loop asks the updater for a target after each tick where the merge gate saw a PR merged, by harnessd or by a human. Only a merge in the install clone's repo sets that trigger: the loop compares the merged repo with the install clone, not with the working repo (D-097). A pause in the same pass keeps the check for the first tick after resume. The merged part's parent is the **trigger issue**. The loop also checks at daemon start and on active ticks before it dispatches more work, so it finds merges outside the merge queue. A check that finds a new target outside the merge queue has no trigger issue. The updater finds no target when the repo is not the install clone, or the install already runs the default branch head. A `pending` record with no target left is dropped.
- **Kept local changes.** A check does not block on the files harnessd writes itself: every path `harnessd sync` owns (`AGENTS.md`, `CLAUDE.md`, `.claude/settings.json`, `.claude/agents/`, the generated `.claude/skills/` and `.agents/` folders, `.mcp.json`, `.codex/`, `opencode.json`), the workspace vault `.harnessd/vault/`, and `.harnessd/config.toml`. Any other local change blocks the update. The check logs one line, `self-update: not updating: <reason>`, such as `self-update: not updating: Local changes in the install clone: src/x.ts`. It logs the same reason only once, and again when the reason changes or a target appears. A blocked check before a target exists does not pause the loop, send a notice or ask for input.
- **Pending.** A target is recorded as `selfUpdate` in `loop.json` with the state `pending`. While it is pending, every Project loop holds dispatch and skips grills, splits and merges. Runs in flight, grill and plan runs included, finish normally.
- **Safe point.** The first tick with no run in flight in any Project and no active coordinator chat turn. A run that has run longer than its size budget (D-014: S 30 min, M 2 h) while the update waits is stopped like a paused run: its worktree is kept, it is listed under `interrupted` with the reason `self-update`, it goes back to Ready, and it counts no attempt. If the move to Ready fails, the run stays in `inFlight` and the next tick tries the move again. The run starts again in the same worktree after the restart.
- **Apply.** The state becomes `applying` and is saved. The updater stashes the kept tracked changes under `harnessd self-update <from7>`, fast-forwards the install clone, and pops the stash. The kept untracked paths stay in place; a fast-forward that would add one of them is refused. It runs `pnpm install --frozen-lockfile` and `pnpm build` with the service's Node, then `harnessd sync` with the new build, and restarts through launchd. If the pop conflicts, it resets to `from` and pops the stash there; the update ends `blocked` and names the conflicting paths. A stash is never dropped before a clean pop. Until the restart, the old process dispatches nothing. The new process reads the `applying` record. If its build commit matches the target, it logs `self-update: <from7> -> <to7>` and sets the state to `done`. Otherwise, it changes the state to `pending` and checks for a target on the next unpaused tick.
- **A race with the default branch.** When the default branch moves after the update check, the apply stops before it changes anything (the error `The origin commit changed after the update check.`). The loop then checks again once and applies the new target. If the branch still moves, the loop keeps the old build, drops the pending record, does not pause, sends no notice, and logs `self-update: <from7> -> <to7>: ... again; update dropped, runs stopped for it run again; the old build keeps running, no pause, the next check tries again`. "again" appears only when a second apply ran; if the second check failed or found no target, the line says `no second apply ran` and why. The dropped update keeps its trigger issue, so a later notice still reaches it, and runs the safe point stopped for the update run again. The next safe point, or the next merge, checks again. A real failure (a failed build, a local change that blocks) still pauses as below.
- **Blocked or failed.** A local change that harnessd did not write blocks the update; harnessd never discards it. A failed pull, install, build or sync keeps the old build; harnessd never restarts into a broken build. Either way:
  - paused.json gets the reason `self-update blocked: <reason>` or `self-update failed: <step>: <last error lines>`;
  - one notice goes to the notifier;
  - the trigger issue, if any, gets a comment with the error and moves to Needs input. A start-time failure makes no Linear call.

  The target commit is recorded under `selfUpdateNotices` before the notice, as `humanPings` is for a PR. So a repeat failure for the same target pauses again but sends no second notice or comment.
- **Resume.** After `harnessd resume`, the next tick checks again. If the pause flag write fails, the loop logs the error and stays paused in memory until the daemon receives the resume request.
- **The app.** GET /api/loop returns the record as `selfUpdate` (docs/API.md).

## Notices
Every `needs_input`, `needs_human` and `notice` event posts exactly one item to the raising Project's coordinator chat (D-095). The chat is the primary sink and always on; Slack is an extra sink only when a webhook is set (D-015, D-021). A merged notice posts nothing, because merges already show in Merged and on the merge card.

- **The item.** `packages/shared/src/coordinator.ts` declares `CoordinatorNoticeItem`: `type: "notice"`, `issueKey`, `issueId`, optional `partKey`, `kind` (`needs_input`, `needs_human` or `notice`), `reason`, `prLinks`, optional `headSha`, `nextStep`, optional `resolved: { action }` and optional `source` (`loop` or `idle`). It is additive: an old `thread.jsonl` with no notice items still loads.
- **One message per stop.** The dedup key is Project + issue id + kind + reason + the PR head sha, or the first PR url when no head is named, or a 10-minute time bucket when there is no PR. A later head of the same PR is a new stop and posts its own notice. The seen keys live in `thread.json` metadata, so a replayed settle (`pendingReviewSettle`, `pendingQa`) never posts twice. An escalation that already records a D-011 question card (grill, review decision, triage `d011`, plan owner gate) adds no item: the card counts as the message.
- **The next step** is a fixed line per reason in `packages/daemon/src/coordinator/notifier.ts`: `Answer the question card`, `Merge PR #<n> by hand (protected path)`, `Raise limits.token_budget or move the parent to Ready`, `Move it to Ready to retry`, and so on. An unmapped reason gets `Read the comment on <key> and move it to Ready when fixed`.
- **Resolvers run before the owner message.** They are deterministic coordinator steps like the run-failure triage (D-068), with no model run, and read-only per D-059: they only re-queue, move issues and comment through the task source. With a resolver the coordinator acts and posts `resolved.action`; with none it posts the owner message.
  - A review not judged twice where any reason is a turn cap is re-queued once per part and PR head on the next reviewer harness in the D-048 order, at the doubled cap. The bound is `triage.autoResolved[partId] = { head, kind }`; a later not-judged run on the same head goes to Needs input as D-052 says.
  - A parent whose parts all merged before QA is closed with its QA sub-issue and moved to Done, also when the parent sits in Needs input. A single human-merged part with siblings left moves the parent back to In Progress.
  - A QA sub-issue whose covered parts are all Done or merged, or whose parts all have QA none (D-084), is closed with one comment and one resolved message.
- **The idle watchdog** (`packages/daemon/src/coordinator/idle-watchdog.ts`). A parent in flight with no run for it or its parts, no pending QA, review or re-queue record, and no Linear state change on it or its children for 30 minutes gets one chat message. It is excluded while the loop is paused, in setup or waiting on a self-update, and when the parent sits in Needs input. A harness hold or Linear limit wait still counts as idle and the message names it. The reason is the latest log line keyed to the parent or a part, or `no run and no state change for 30 min; no log line names a reason`. `IDLE_PARENT_MS` is a code constant, not a config key. An in-memory marker posts once; a new run or state change resets it.

## State file
`<project>/state/loop.json` is written atomically (temp file, fsync, rename). `<project>` is the Project folder that lists the repo (docs/CONFIG.md "Project folder", D-091). With no Project the state stays in `<repo>/.harnessd/state/`, and that folder has its own `.gitignore`. The pause flag `paused.json` stays global, in `$HARNESSD_HOME/state/`.

```json
{ "version": 1, "lastPollAt": "…", "inFlight": [{ "issueId": "…", "issueKey": "MET-41", "role": "backend", "agent": "backend", "worktree": "…", "branch": "…", "startedAt": "…", "pid": 123, "pausedAt": "…", "stopReason": "self-update", "excludesFile": "…" }], "interrupted": [{ "issueId": "…", "issueKey": "MET-42", "role": "frontend", "agent": "frontend", "worktree": "…", "branch": "…", "interruptedAt": "…", "reason": "paused", "excludesFile": "…" }], "attempts": { "<issueId>": 1 }, "qaFailures": { "<parentId>": 1 }, "qaFeedback": { "<partId>": { "prUrl": "…", "reviewUrl": "…", "failing": ["…"], "testTail": "…", "cases": [{ "id": "C1", "item": "…", "repro": "…", "expected": "…", "actual": "…" }] } }, "merges": [{ "qaId": "…", "qaKey": "MET-43", "parentId": "…", "parentKey": "MET-40", "parentUrl": "…", "approvedAt": "…", "prs": [{ "partId": "…", "partKey": "MET-41", "number": 7, "url": "…", "sha": "…", "repo": "…", "mergedAt": "…", "needsHuman": "…", "labeled": true, "closedAt": "…" }] }], "gateFailures": { "<parentId>": 1 }, "humanPings": { "<prUrl>": "…" }, "selfUpdateNotices": { "<sha>": "…" }, "selfUpdate": { "from": "<sha>", "to": "<sha>", "at": "…", "state": "pending", "error": "…", "trigger": { "id": "…", "key": "MET-40", "url": "…" } }, "limits": { "claude-code": { "until": "…", "since": "…", "backoffMs": 900000, "endedAt": "…" } }, "shipped": { "<partId>": { "key": "MET-41", "branch": "…", "prUrl": "…", "at": "…", "repo": "…" } }, "splits": { "<parentId>": { "key": "MET-40", "parts": ["<partId>"], "qa": "<qaId>", "at": "…" } }, "partPlans": { "<partId>": { "parentId": "…", "parentKey": "MET-40", "key": "MET-41", "index": 0, "plan": { "role": "backend", "title": "API", "size": "S", "goal": "…", "doneWhen": [1], "files": ["…"], "signatures": [], "steps": ["…"], "tests": ["…"], "verify": [{ "run": "…", "expect": "…" }], "outOfScope": "…", "doNotTouch": ["…"] }, "doneWhen": ["…"], "calls": [], "version": 1, "at": "…", "replans": 0, "pending": { "reason": "…", "at": "…" } } }, "parentSlots": { "<parentId>": { "key": "MET-40", "at": "…" } }, "qaFailingCases": { "<parentId>": 2 }, "reviewedHeads": { "<partId>": { "sha": "…", "verdict": "changes_requested", "cases": [{ "id": "C1", "item": "…", "repro": "…", "expected": "…", "actual": "…" }] } }, "usage": { "<parentId>": { "input": 0, "cached": 0, "output": 0 } }, "usageBaseline": { "<parentId>": { "input": 0, "cached": 0, "output": 0, "at": "…" } }, "sessions": { "<partId>": { "harness": "claude-code", "sessionId": "…", "worktree": "/wt/MET-41", "branch": "met-41-api", "at": "…", "repo": "…" } }, "qaLiveWarned": "…" }
```

`pausedAt` is set only on an in-flight run that a pause is cancelling. `stopReason: "self-update"` is set with it when a waiting self-update stops the run. `interrupted[].reason` is `paused`, `self-update`, `uncommitted changes` or `commits not on the remote`; a file from before these reasons loads as `paused`. `excludesFile` is the run's exclude file, so synced files do not count as uncommitted changes; it is optional. `selfUpdate.state` is `pending`, `applying`, `done`, `blocked` or `failed`. `endedAt` is set only on an ended hold kept for its backoff.

`limits` is legacy (D-092). The daemon keeps holds in `<globalDir>/state/holds.json`, as `{ "version": 1, "holds": { "<harness>": { "until": "…", "since": "…", "backoffMs": 900000, "endedAt": "…" } } }`. The first start moves a `limits` key into that file and leaves the key empty. A loop with no hold store, such as a test loop, still keeps its holds there. `harnessSwitch` stays here, per issue.

`splits[].self`, `splits[].siblings` and `splits[].pendingSiblings` (D-110). `self: true` marks an issue built on itself: `parts` is `[<issue id>]`, and `qa` is absent. `siblings` lists the keys of the sibling issues filed from the plan, in plan order. `pendingSiblings` lists the siblings still to file, each with its title and description. A self record whose `parts` is not exactly its own id is dropped. A malformed `siblings` or `pendingSiblings` is dropped, and the other fields stay. An old record loads without these keys.

`pendingQa` is optional and keyed by QA sub-issue id. Each entry holds the parent id, the reviews with their original cases and PR heads, the payloads and status of unfinished review posts, and the completed settlement steps. Older files load without the key. The loader drops malformed records (D-058).

`triage.autoResolved` is optional and keyed by part id: `{ "head": "…", "kind": "review_turn_cap" }` keeps resolver 1 from re-queueing the same part and head twice (D-095). A new head, a judged verdict, Done or an owner move back to Ready clears it. An old file loads without it, and a malformed entry is dropped.

`pendingRequeue` is optional and keyed by issue id. Each entry holds the issue key and the time a run's Ready move was blocked. The loop writes it and saves before the move, and clears it once the move succeeds; the retry runs before dispatch on each tick. An issue still In Progress moves back to Ready, while one in any other state, or in flight again, drops its entry without a move, so no human move is fought. A network error on the read or the move keeps the entry for the next tick; an empty record drops the key. Older files load without the key (MET-267, D-058).

`pendingReviewSettle` is optional and keyed by part id. Each entry holds the settle inputs and the completed steps, so a network error can finish the writes on a later tick. An entry may also carry `escalation: { reasons }`, the not-judged escalation the loop already decided, `decision`, the coordinator's fix or escalate decision on a `changes_requested` verdict, or `roundCap: true`, the round cap decided before the first write. They are written before the first Linear write, so a restart replays them instead of counting the run again, asking the coordinator twice or reading a started cap escalation as a legacy one; a malformed key drops the record. Older files load without the keys (MET-232, MET-243, MET-244, D-052, D-058, D-062).

`needsInput` is optional and keyed by issue id: `{ reason, next, at }` (MET-440). Every move to Needs input goes through one recorder, which writes the entry only after the move succeeds; a failed move writes none, and a new move replaces the entry. `reason` is the text the loop logs and sends as the notice reason, on one line, with env secrets masked and cut to 300 characters. `next` is a fixed next step set in code next to each path, with no model call. When a path moves a parent and a part or QA sub-issue, each gets an entry. The parent's reason names the child, and a moved QA sub-issue's key comes first (`QA MET-12 needs input: …`), so the cut never drops it. A child of a split parent waits while the parent is in Needs input, so the review and QA next steps name both issues and both states, for example `Move MET-12 to In Review and MET-10 to In Progress to retry.` An entry clears when this tick's board shows the issue in any other state: the tick read for Linear, or the board read the tick already makes for a source with no tick read, such as the markdown source. Neither adds a request, and a board read older than the entry never clears it. The board and `GET /api/issues/<key>` show the entry only while the issue is in Needs input. The Linear comment and the Slack notice keep their own text. A malformed entry is dropped, and older files load without the key.

Linear stays the source of truth. The file only records in-flight runs, paused runs, failure counts, the QA feedback a sent-back part gets in its prompt, the last session of each part run, the QA approvals waiting to merge, the needs-human notices already sent, the usage-limit holds and the parents the loop split. `sessions` is optional: a part run's last session, keyed by part id, with the harness, the worktree and branch it ran in, and the time. `qaFeedback.testTail` is optional: the last 3,000 characters of the tests when they failed. `qaFeedback.cases` is optional too: each failing case with its repro, for the numbered send-back list, and a malformed case drops the array, not the entry (D-054). `reviewedHeads`, `usage` and `usageBaseline` are additive and optional: a file from before D-040 still loads. A reviewed head's `cases` is optional too: the failing cases QA recorded at that head, kept for the re-QA after a send-back, and a malformed case drops the array, not the entry (D-054). `shipped` is optional too: a file from before MET-128 loads with no shipped parts. `shipped[part].repo` and `sessions[part].repo` are optional absolute repo paths (D-097): a missing key means the working repo, and a malformed value drops only that key. `splits` is optional: a file from before MET-154 loads with no split records. `parentSlots` is optional (MET-1083): keyed by parent issue id, `{ "key", "at" }` is a split parent that holds a parent slot, with the time it took the slot. An old file loads with no holders, and the first tick fills slots by split time. A malformed entry is dropped. `qaFailingCases` is optional (MET-1083): keyed by parent issue id, the failing case count of its last failed QA round. A missing entry means no previous count, and a malformed entry is dropped. `partPlans` is optional (D-109): each part's build plan, keyed by part id, with the parent id and key, the part key, its 0-based plan index, the plan, the covered Done-when text, the resolved grill calls, the plan version, the time and the re-plan count and pending report. An old file loads without it. A malformed entry is dropped; a bad call or `pending` drops only that field. The loop deletes a record when its parent's split record goes. `workflowPins` is optional (MET-1078): keyed by parent issue id, each entry is `{ "version": n, "at": "…" }`; an old file loads without it, a malformed entry is dropped, and the tick's state repair clears the pin at Done, Canceled or Backlog. `harnessSwitch` is optional: keyed by issue id, `{ from, reason, at }`; a file from before D-048 loads, and a malformed entry is dropped. `qaLiveWarned` is optional: the time the first split note warned that the repo runs no live app (MET-180). A file from before it loads with no key, and the warning comes again only after the key is removed. An approval that cannot be read back whole is dropped rather than merged on a guess. If the file is unreadable, it is moved aside to `loop.json.corrupt-<ts>` and the loop starts empty.

## Metrics (MET-288)
The loop keeps one metrics row per parent issue in `<project>/state/metrics.json` (`<repo>/.harnessd/state/` with no Project), beside `loop.json` and `summary.json`. It is written atomically after each event, so the rows survive a restart. Code: `packages/daemon/src/coordinator/metrics.ts`.

| Field | Recorded when |
|---|---|
| `pickedAt` | the first grill of the parent starts: the pick-up from Ready |
| `doneAt` | the split record check first sees the parent in Done, so within one tick of the move |
| `canceledAt` | the split record check first sees the parent canceled. Its links drop |
| `updatedAt` | any event for the row |
| `runs` | each agent run ends, by role. A run whose parent is not in memory, after a restart, resolves through the saved links: `coordinator` (grill, plan, review decision), `builder` (backend, frontend), `reviewer`, `qa`. Cancelled and limited runs count too |
| `tokens` | each run that reported usage adds its raw tokens (D-040) |
| `reviewRounds` | the reviewer judges one PR head |
| `qaRounds` | a QA round judges a part, one per judged part |
| `prs` | a part's PR merges (the `merged` notice) |
| `needsInput` | a `needs_input` notice names the parent or one of its parts |
| `humanActions` | a `needs_human` notice: a PR waits for a human at the merge gate |
| `stalls`, `stops` | a run ends so that its next run moves to another harness (D-048). A stall counts in `stalls`; the other classes are `timed_out`, `limited`, `signed_out` and `failed` |

An event for an issue the recorder cannot tie to a parent is dropped. Recording never throws into the loop. A failed write logs one line, `metrics: could not save: …`, and the row stays in memory.

- **Load.** The file loads once, and every event and read waits for that one load. A missing file starts empty. A file that is not JSON is moved aside to `metrics.json.corrupt-<ts>`, and then the recorder starts empty. When the read or the move fails (for example EMFILE, EIO or EACCES), nothing is written over the file. The events wait in memory, one line is logged, and the next event or read tries the load again. Once it loads, the waiting events apply to it.
- **Bounds.** A row with no event for 90 days drops, and so do all but the 500 most recently touched rows. The links of a dropped, done or canceled parent drop with it. So the file stays small, though each event still writes it whole.
- **Held events.** At most 1000 events wait in memory while the file cannot load. Past that the oldest drop, and one line is logged: `metrics: over 1000 held events, dropping the oldest` (MET-289).
- **Reads.** A read waits at most 2 s for pending writes. After that it serves the view in memory and logs one line, so a hung disk cannot block GET /api/metrics or the daily summary.
- **Limit: a crash can count twice.** The recorder writes its own file, apart from `loop.json`. A review verdict or a QA round is recorded before `loop.json` is saved. If the daemon stops between the two writes, the restart can judge the same head again, and the round counts twice. The metrics are a baseline, so the loop accepts this rare overcount.

GET /api/metrics returns the rows and the totals next to their targets (docs/API.md). The daily summary adds one line with the same totals. The view carries `loaded`: false while the file has never loaded, so its totals are not real. The daily summary then leaves the line out and logs `summary: the metrics file has not loaded; line left out` (MET-289).

## Studio stops (MET-325)
The loop derives each parent's Studio stop from its own state and the board, never from a timer. Code: `packages/daemon/src/coordinator/studio.ts`. The current part is the first part that has not merged (D-040).

| Stop | When |
|---|---|
| `plan` | the parent is in flight and grilling or planning, with no split record yet |
| `build` | the current part is Ready or In Progress, or a builder run is in flight |
| `review` | the current part is shipped and In Review, with no reviewer approval at its head |
| `qa` | the reviewer approved the head, and QA has not approved it or is running |
| `merged` | every part merged and the parent is Done; the lane leaves at the next board read without it |

- **Stop times.** The loop records the first time a parent enters each stop in the parent's metrics row, as `studio.stops` (stop name to ISO time). The key is `studio.stops`, because `stops` already holds the run-stop counts. Each stop is recorded once. An old row with no map loads unchanged. A malformed map is dropped, not the row.
- **Merges.** Each part PR the loop merges is recorded in `studioMerges` in the metrics file: PR number, part key, title, merge time, author and roles. The file keeps 48 hours of merges, so a restart keeps them.

## Every repeated failure becomes a check
A failure the loop log shows more than once becomes a check or a test, not a prose rule in a prompt. A check fails the same way every time, and a test keeps the fix from coming back. Each check names the MET issue that added it.

| Check | What it stops | Where |
|---|---|---|
| `unknown_runner` plan rule (MET-270) | A Verify command names a test runner the repo does not have | plan check |
| `brief_pointer` plan rule (MET-289) | A part's Goal or Steps tell the builder to read a tracker comment or another issue. The rule needs a pointer verb (see, per, read, according to, as described/stated/noted in) and then a tracker reference: "the comment above/below", "MET-123's comment" or "the owner's comment" at the end of its clause, "the comment on MET-123", or the issue "MET-123". The rule stays narrow: a missed pointer is cheap, but a false positive sends a good parent to Needs input. A task about a comment ("add a Linear comment", "update the comment above loadState") passes. The builder reads only its brief, so the text must be copied in. Only the parent's own team key counts as an issue, so D-049, ISO-8601 or UTF-8 is no pointer, and a code comment is no pointer. The parent's Done when is the human's text and is not checked. A link in Spec links stays allowed | plan check |
| Scope check (MET-289) | A builder edits files outside the part's Files list to hide a problem. At ship time the daemon diffs from the branch point. Each edited file outside the list that no `Scope: <file>: <why>` line of the report names goes into the commit body and the new PR body, or a PR comment on a send-back. A send-back posts the comment only when the flagged set changed since the last note; `loop.json` keeps that set under `scopeNotes`. A round that flags no files clears it, and it drops with the part's session. The review prompt, and a re-review prompt, list every such file in the whole PR diff, and the reviewer judges it. The flag never fails the run | ship step, review prompt |
| Orphan part test (MET-289, MET-275) | A part an unfinished split created, and the next split did not reuse, runs. A part of a Ready parent with no split record never dispatches. The parent is read once per tick; a read error logs once and lets the part run | dispatch |
| Canceled pause test (MET-289, MET-275) | A pause moves a Canceled or Done part back to Ready. The pause, and the restart re-queue of a paused run, read the part first and leave it alone. A QA or review checkout is then removed with force | pause re-queue |
| Held metrics cap (MET-289) | The held metrics queue grows without a limit when the file never loads | metrics |
| Unloaded metrics view (MET-289) | The daily summary posts "0 tickets ... n/a" from a view that never loaded | metrics, summary |

