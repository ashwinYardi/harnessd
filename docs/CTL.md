# `harnessd ctl`

`harnessd ctl` reads and changes the board through the running daemon's loopback API
(MET-307, D-073). It is a thin client: every command calls one or two routes from
[docs/API.md](API.md) and prints the route's answer. The `team` commands change the team
over the same route as the Team view (MET-343). The `role` commands change the role
records (D-101). It is also the coordinator chat's one
tool (MET-309, D-074).

Inside the chat, `harnessd` on `PATH` is a shim that runs the running daemon's own node and
CLI `bin.js`. That keeps `harnessd ctl` on the same daemon and install even when the daemon
was started through a wrapper such as `~/.local/bin/harnessd`. Each Project's chat has its
own shim at `<project>/coordinator/bin/harnessd`. It exports `HARNESSD_PROJECT=<name>`, so
every ctl command in that chat acts on its Project. The legacy single-repo loop keeps its
per-repo shim, with no Project.

```sh
harnessd ctl board
```

Every command prints **one compact JSON object on stdout**.

- **Exit 0** — the route answered 2xx; stdout is the route body.
- **Exit 1** — the daemon is not running, did not answer, or the route failed; stdout is
  `{ "error", "message", "status"?, "fields"? }`.
- **Exit 2** — a usage error; stdout is `{ "error": "usage", "message" }`.

Every issue write command takes an optional `--idempotency-key <key>`. Without one, ctl
sends a new random UUID. Repeating a call with the same key is safe while the daemon keeps
the key: the same body returns the saved answer, and a different body answers 409
`idempotency_conflict`. See [docs/API.md](API.md#issue-routes-met-257) for the body rules.
`pause` and `resume` also accept the flag for a uniform command line, but their routes have
no idempotency key and ctl does not send it.

When no daemon is running, every command prints:

```json
{"error":"daemon_not_running","message":"No harnessd daemon is running. Start it with harnessd run."}
```

and exits 1. `ctl pause` and `ctl resume` only call the API; they do not write the pause
flag file. `harnessd pause` stays the kill switch that works with no daemon (D-014).

## Choosing the Project (MET-407)

```sh
harnessd ctl --project alpha board
HARNESSD_PROJECT=alpha harnessd ctl board
```

One daemon runs many Projects. ctl picks the Project in this order:

1. `--project <name>`, at any place on the command line. It wins over the variable.
2. `HARNESSD_PROJECT`. An empty value counts as unset.
3. For `linear survey`, the Project whose `repos` lists the cwd repo (D-091).
4. Neither: ctl uses the old routes. They answer for the only Project, or for the legacy
   loop. With two or more Projects they answer 409 `project_required`, and ctl prints it
   and exits 1.

With a Project, ctl adds the `/api/projects/<name>` prefix to the Project routes: `board`,
`show`, `move`, `create`, `edit`, `comment`, `cancel`, `team`, `role`, `workflow`,
`linear survey` and the loop half of `status`. `pause`, `resume` and `hold end` stay
global: the pause is one daemon-wide switch (D-014), and a hold belongs to the harness
account (D-034). `status` reads the Project's loop and the global pause flag.

A name must match `^[a-z0-9][a-z0-9._-]{0,63}$` (D-091). A name that fails it, from the flag
or the variable, is a usage error: exit 2 and `{ "error": "usage", "message" }`. ctl sends
nothing. A valid name that no running Project has answers 404 `unknown_project` (exit 1).

## `board`

Arguments: none. Calls `GET /api/board`.

```sh
harnessd ctl board
{"fetchedAt":"2026-11-30T10:00:00.000Z","issues":[{"id":"…","key":"MET-307","title":"Issue write routes","state":"Ready",…}]}
```

An issue in Needs input carries `needsInput: { reason, next, at }` when the loop moved it
there (MET-440). `reason` is the one-line why, `next` is the owner's next step, and `at` is
the ISO time of the move. Read it to answer why an issue waits, with no Linear call. The
field is absent in any other state, and after a human move to Needs input.

Exit 0 on a board; exit 1 if the daemon is not running or the route fails.

## `show <key>`

Arguments: one Linear key. Calls `GET /api/issues/<key>` and returns `IssueDetail`: the
board card, the markdown description, the Done-when checklist, the Linear children, the
shipped PR, and the state.

```sh
harnessd ctl show MET-307
{"issue":{"key":"MET-307","state":"In Progress",…},"description":"…","doneWhen":[{"text":"…","checked":false}],"parts":[…],"pr":"https://github.com/…/pull/161"}
```

`issue.needsInput` is `{ reason, next, at }` on a Needs input issue the loop moved, the
same record `board` returns (MET-440).

Exit 0 on an issue; exit 1 when the issue is not found or the daemon is not running.

## `move <key> <state> [--after <key> | --top] [--idempotency-key <key>]`

Arguments: the issue key and the target workflow state. `--after <key>` places the issue
after that issue in the target column. `--top` places it at the top (`after: null`).
Without either, only the state changes. Calls `POST /api/issues/<key>/move`.

```sh
harnessd ctl move MET-307 Ready --after MET-305 --idempotency-key move-met-307
{"id":"…","key":"MET-307","state":"Ready","sortOrder":7,…}
```

Exit 0 on the updated issue; exit 1 when the issue is running (409 `busy`), is outside
the configured team or project (404), or the write fails. Exit 2 when `--after` and
`--top` are both given or an argument is missing.

## `create --title <text> [--description <text> | --description-file <path>] [--milestone <name>] [--priority 0-4] [--state <name>] [--idempotency-key <key>]`

Arguments: `--title` is required and 1 to 255 characters. Give the body as text or as a
file, not both. The milestone is a project milestone name. Priority is 0 to 4. The state
defaults to `Backlog`. Calls `POST /api/issues`.

```sh
harnessd ctl create --title "Record the pick" --description-file brief.md --state Backlog --idempotency-key create-met-308
{"id":"…","key":"MET-308","title":"Record the pick","state":"Backlog",…}
```

Exit 0 on the new issue; exit 1 on a Linear failure, an unknown state or milestone, or no
daemon. Exit 2 on a missing title, both description forms, or a priority outside 0 to 4.

## `edit <key> [--title <text>] [--description <text> | --description-file <path>] [--priority 0-4] [--add-label <name>] [--remove-label <name>] [--idempotency-key <key>]`

Arguments: an issue key and at least one of `--title`, `--description`, `--description-file`,
`--priority`, `--add-label` or `--remove-label`. Give the body as text or as a file, not
both. Both label flags take one label name of the issue's team. They are additive and
idempotent: adding a label the issue has, or removing one it lacks, succeeds and changes
nothing. An unknown label to add is an error. To override a ticket's review or QA scope, add
`review:yes`, `review:no`, `qa:none`, `qa:verify` or `qa:repo` to the parent (D-084). Calls
`POST /api/issues/<key>/edit`.

```sh
harnessd ctl edit MET-309 --title "Coordinator chat, first cut" --priority 2 --idempotency-key edit-met-309
{"id":"…","key":"MET-309","title":"Coordinator chat, first cut","priority":2,…}
```

Exit 0 on the updated issue; exit 1 when the issue is not found or is outside the
configured team or project (404), or the write fails. Exit 2 on no changed field, both
description forms, or a priority outside 0 to 4.

## `comment <key> (<text> | --file <path>) [--idempotency-key <key>]`

Arguments: the issue key and one markdown text argument, or `--file <path>`. Calls
`POST /api/issues/<key>/comment`.

```sh
harnessd ctl comment MET-307 "Please re-run QA at the new head." --idempotency-key comment-met-307
{"id":"…","key":"MET-307","state":"In Progress",…}
```

Exit 0 on the updated issue; exit 1 when the issue is not found or the daemon is not
running. Exit 2 when both text and `--file` are given, or the comment is empty.

## `cancel <key> [--idempotency-key <key>]`

Arguments: the issue key and an optional idempotency key. Calls
`POST /api/issues/<key>/move` with the state `Canceled`. A cancel is a move (D-073), so it
has no route of its own.

```sh
harnessd ctl cancel MET-312 --idempotency-key cancel-met-312
{"id":"…","key":"MET-312","state":"Canceled",…}
```

Exit 0 on the updated issue. Exit 1 when the issue is running (409 `busy`), is outside the
configured team or project (404), the team has no `Canceled` state, or the write fails.

On markdown tasks (D-088) cancel is the same call, `move --state Canceled`: the task file
stays with `state: "Canceled"` and leaves the board. Every other ctl command works the same
over either source. `ctl comment` lands in the task file under `## Comments`, with the author
`owner`. A key looks like `T-12`, and `ctl` needs no new route.
Exit 2 when the key is missing.

## `team`

Arguments: none. Calls `GET /api/team`. Each agent shows its role, harness, model, level,
effort, skills and instructions. An empty model or effort is the harness default; a
missing level in config shows as `senior`.

```sh
harnessd ctl team
{"agents":[{"name":"coordinator","role":"coordinator","kind":"coordinator","harness":"claude-code","model":"","level":"senior","effort":"","instructions":"","removable":false},…],"revision":"3f1c…"}
```

Exit 0 on the team; exit 1 if the daemon is not running or the config is not valid.

## `team set <name> [--role <role>] [--harness <id>] [--model <id>] [--level junior|senior] [--effort <level>] [--skills a,b] [--instructions-file <path>]`

Adds an agent, or changes one. Change the team only with this command, not by editing
`config.toml` by hand.

- `--role` is required for a new agent. A changed agent keeps its role when you leave it out.
- `--harness` defaults to the agent's harness, or `claude-code` for a new agent.
- `--model` and `--effort` take the values that `GET /api/harnesses/<id>/models` lists. An
  empty value (`--effort ""`) is the harness default.
- `--level` sets the agent's level: `junior` or `senior` (D-101). Any other value is a
  usage error (exit 2). Leaving it out keeps the agent's level; a new agent with no
  `--level` stays `senior`.
- `--skills` is a comma list of installed skill names. It narrows the role skill set for
  this agent and never widens it. An empty value removes the list.
- `--instructions-file` reads the agent's own instructions from a file. An empty file
  removes them.

A flag you leave out keeps the agent's value. ctl reads `GET /api/team`, changes the one
agent, and sends the whole team to `POST /api/team` with the revision it read (D-026). The
route validates the team, edits only the `[agents.<name>]` tables of
`.harnessd/config.toml`, and runs sync.

```sh
harnessd ctl team set writer --role frontend --effort high --skills tdd,codebase-design --instructions-file writer.md
{"agents":[…,{"name":"writer","role":"frontend","harness":"claude-code","model":"","effort":"high","skills":["tdd","codebase-design"],"instructions":"Write docs in STE.","removable":true}],"revision":"9a2e…","synced":["AGENTS.md"]}
```

Exit 0 on the saved team. Exit 1 when the team is not valid (400 with `fields`, such as an
effort that the harness does not take or a skill that is not installed), the team changed
since ctl read it (409 `stale_team`), the instructions file cannot be read, or the daemon is
not running. Exit 2 when the name is missing, a new agent has no `--role`, or `--level` is
not `junior` or `senior`.

## `team remove <name>`

Removes the agent's table from `.harnessd/config.toml`. ctl reads the team and sends it to
`POST /api/team` without the agent.

- ctl refuses to remove the one coordinator, and sends nothing (`refused`).
- A default agent (D-010) or an agent from the global config always comes back after the
  merge. Then the answer lists the name in `stillInTeam`, and the agent has its default
  keys again.
- An agent that the workspace config does not hold cannot be removed (400).

```sh
harnessd ctl team remove backend
{"agents":[…,{"name":"backend","role":"backend","harness":"claude-code",…}],"revision":"77b0…","synced":["AGENTS.md"],"stillInTeam":["backend"]}
```

Exit 0 on the saved team. Exit 1 when the agent is not in the team (`not_found`), it is the
one coordinator (`refused`), the route refuses the team, or the daemon is not running.
Exit 2 when the name is missing.

## `role list`

Arguments: none. Calls `GET /api/roles`. Lists every effective role in role order: the five
presets (`coordinator`, `backend`, `frontend`, `qa`, `reviewer`) and then each configured
role by name. Each entry has `name`, `kind`, `skills`, `instructions`, `areas`, `preset`
and `source` (`preset`, `global`, `project` or `repo`).

```sh
harnessd ctl role list
{"roles":[{"name":"coordinator","kind":"coordinator","skills":[…],"instructions":"","areas":[],"preset":true,"source":"preset"},…,{"name":"docs","kind":"builder","skills":["tdd"],"instructions":"Write in STE.","areas":["docs/**"],"preset":false,"source":"project"}],"revision":"c51a…"}
```

Exit 0 on the roles; exit 1 if the daemon is not running or the config is not valid.

## `role set <name> --kind <k> [--skill <s>]... [--area <glob>]... [--instructions <text>]`

Adds a role or changes one. `--kind` is `builder`, `reviewer`, `qa`, `advisor`, `architect`
or `coordinator`. It is required for a new role; a changed role keeps its kind when omitted.

- `--skill` sets one allowed pack skill. Repeat it for more than one. For an existing role
  it replaces the allowed set; a new role with no `--skill` gets the `backend` preset set.
- `--area` sets one repo-relative glob. Repeat it for more than one. A leading `!` is an
  exclusion. For an existing role it replaces the areas; omitted keeps the existing areas
  (and the preset's areas for a preset override).
- `--instructions` sets the role's instructions, inserted between the repo `AGENTS.md` and
  the agent's own instructions. Empty text removes the key.

A flag you leave out keeps the role's value. ctl reads `GET /api/roles`, changes the one
role, and posts the whole list with the revision it read to `POST /api/roles`. The route
writes only `[roles.<name>]` tables of the chosen layer (the Project config.toml when a
Project lists the repo, else `.harnessd/config.toml`) and keeps comments and other tables.

```sh
harnessd ctl role set docs --kind builder --skill tdd --skill domain-modeling --area "docs/**" --instructions "Write in STE."
{"roles":[…,{"name":"docs","kind":"builder","skills":["tdd","domain-modeling"],"instructions":"Write in STE.","areas":["docs/**"],"preset":false,"source":"project"}],"revision":"d72f…"}
```

Exit 0 on the saved roles. Exit 1 when the role is invalid (400 `invalid_body`), the roles
changed since ctl read them (409 `stale_roles`), or the daemon is not running. Exit 2 when
the name is missing, a new role has no `--kind`, or a flag that is not repeatable is given
twice.

## `role remove <name>`

Removes a role. ctl reads `GET /api/roles` and posts the list without `name` to
`POST /api/roles`.

- A custom role that an agent still uses cannot be removed: 409 `role_in_use`.
- Removing a preset name removes only its override table in the chosen layer; the preset
  stays with its built-in values.
- A role set outside the chosen layer cannot be removed there (400 `invalid_body`).
- An unknown role prints `not_found` and sends no POST.

```sh
harnessd ctl role remove docs
{"roles":[…],"revision":"e18b…"}
```

Exit 0 on the saved roles. Exit 1 when the role is unknown (`not_found`), in use
(`role_in_use`), the route refuses it, or the daemon is not running. Exit 2 when the name
is missing.

## `workflow show`

Arguments: none. Calls `GET /api/workflow` and prints the current workflow version and its
stages, one compact JSON object (D-101, D-103, MET-1077). A fresh Project has version 1,
the built-in default workflow, and no file until the first edit.

```sh
harnessd ctl workflow show
{"version":1,"at":"1970-01-01T00:00:00.000Z","by":"harnessd","basedOn":0,"stages":[{"id":"grill","kind":"coordinator","when":"always","pass":"no_escalation","onFail":"needs_input"},…]}
```

Exit 0 on the current version; exit 1 if the daemon is not running or the route fails.

## `workflow set <file|-> [--owner-confirmed]`

Arguments: a file with a JSON stages list, or `-` to read it from stdin. ctl reads
`GET /api/workflow` for the current `revision`, then posts `{ stages, revision,
ownerConfirmed? }` to `POST /api/workflow` and prints the new version and the changed stage
ids (`changedStages` and `changed`).

A stage is `{ "id", "kind", "role"?, "when", "pass", "maxRounds"?, "onFail" }`. The fixed
ids and order are `grill`, `plan`, `build`, `review`, `qa`, `babysit`, `merge_gate`;
`review` and `qa` are optional, the others are required. The `grill` and `plan` stages keep
kind `coordinator`, and their `role` may name a role of kind `architect` or `coordinator`
(D-109); every other stage's `role` must match its kind. `when` is `always` or `scope`
(only review and qa take `scope`); `maxRounds` is optional; `pass` and `onFail` take the
fixed values for each stage. Section "Workflow versions" below lists the weakening rule.

```sh
harnessd ctl workflow set stages.json
{"version":2,"at":"2026-12-15T10:00:00.000Z","by":"coordinator","basedOn":1,"stages":[…],"changedStages":["build"],"changed":["build"]}
```

Exit 0 on the new version. Exit 1 when a stage is invalid (400 `invalid_workflow` with its
`field` and `message`), the revision is stale (409 `stale_workflow`), the edit weakens the
gate without `--owner-confirmed` (409 `weakens_gate`, naming the stages), or the daemon is
not running. Exit 2 when the file argument is missing, a flag is unknown, or the file is
not valid JSON.

## `workflow history`

Arguments: none. Calls `GET /api/workflow/history` and lists every version with its time
(`at`), author (`by`), `basedOn`, `stages` and the stage ids it changed (`changedStages`).
A repeated undo walks back through `basedOn`.

```sh
harnessd ctl workflow history
{"current":2,"versions":[{"version":1,…,"changedStages":[]},{"version":2,…, "basedOn":1,"changedStages":["build"]}]}
```

Exit 0 on the history; exit 1 if the daemon is not running or the route fails.

## `workflow undo [--owner-confirmed]`

Arguments: none, plus optional `--owner-confirmed`. ctl reads the current version from
`GET /api/workflow` and posts `{ revision, ownerConfirmed? }` to `POST /api/workflow/undo`.
The route appends version N+1 with the stages of the current version's `basedOn` and sets
the new `basedOn` to that version's `basedOn`, so running parents keep their pins. ctl
prints the new version and the changed stage ids.

```sh
harnessd ctl workflow undo
{"version":3,"at":"2026-12-15T10:02:00.000Z","by":"coordinator","basedOn":0,"stages":[…],"changedStages":["build"],"changed":["build"]}
```

Exit 0 on the new version. Exit 1 when there is nothing to undo (409 `nothing_to_undo`),
the revision is stale (409 `stale_workflow`), the undo weakens the gate without
`--owner-confirmed` (409 `weakens_gate`), or the daemon is not running. Exit 2 when a flag
or argument is invalid.

## Workflow versions

Every edit and undo appends an immutable version to
`<project>/state/workflow.json` (`.harnessd/state/workflow.json` with no Project). Version 1
is the built-in default; the first edit writes version 1 and the new version 2 together.
Versions are never deleted, because a parent pins the version it started on.

A **weakening edit** removes a review or qa stage, changes a review or qa `when` from
`always` to `scope`, or changes the merge gate `pass` from `human` to `auto`. The daemon
refuses it with 409 `weakens_gate` unless the call sets `ownerConfirmed: true` (ctl
`--owner-confirmed`), and the saved version records `ownerConfirmed`. The coordinator asks
the owner before a weakening edit and passes `--owner-confirmed` only after the owner
agrees. A role that the current workflow version names cannot be removed: `role remove`
answers 409 `role_in_use`.

## `pause [--reason <text>] [--idempotency-key <key>]`

Arguments: an optional reason and an optional idempotency key. Calls `POST /api/pause`.
This is the API pause, not the flag file: `harnessd pause` remains the kill switch that
works with no daemon (D-014).

```sh
harnessd ctl pause --reason "deploy freeze"
{"paused":true,"since":"2026-11-30T10:00:00.000Z","reason":"deploy freeze","cancelled":1}
```

Exit 0 on the new pause state; exit 1 if the daemon is not running or the route fails.

## `resume [--idempotency-key <key>]`

Arguments: an optional idempotency key. Calls `POST /api/resume`.

```sh
harnessd ctl resume
{"paused":false}
```

Exit 0 on the new pause state; exit 1 if the daemon is not running or the route fails.

## `status`

Arguments: none. Calls `GET /api/loop` and `GET /api/pause` and prints both. It does not
call `GET /api/status`, which runs the checks and is slow.

```sh
harnessd ctl status
{"loop":{"state":"running","blocking":[],"repo":"harnessd","limits":[],"linear":{"limitedUntil":"2026-12-06T13:30:00.000Z","remaining":0,"limit":5000}},"pause":{"paused":false}}
```

The optional `loop.linear` object is the shared Linear gate (D-094):
`{ "limitedUntil"?, "remaining"?, "limit"?, "resetAt"? }`. While it is present and
`limitedUntil` is in the future, every Linear call fails at once and the loop does no
Linear work. The end is `loop.linear.limitedUntil`.

Exit 0 on both answers; exit 1 if the daemon is not running or either route fails.

## `linear survey`

Arguments: none. Calls `GET /api/projects/<name>/linear/survey` (MET-459, D-096) and prints
the body. It names the Project with `--project`, `HARNESSD_PROJECT`, or the Project whose
`repos` lists the cwd repo. Without one it prints
`{"error":"project_required","message":"…"}` and exits 1. The route is read-only: the survey
writes nothing and holds no copy.

```sh
harnessd ctl linear survey
{"teams":[{"id":"…","key":"OPS","name":"Operations","states":[…],"labels":[…],"projects":[…],"openByState":{"Todo":3},"openByLabel":{"area:api":2},"sampleIssues":[…]}]}
```

`openByState` and `openByLabel` count the team's open issues. Each team carries up to 50
`sampleIssues`, with the markdown `headings` of the body. The survey reads the teams, then
each team's lists and open issues, in small paged queries that stay under Linear's
10,000 query complexity limit (MET-1034). Exit 0 on a survey; exit 1 when no
Project is selected, no Linear key resolves (409 `linear_key_missing`), or the Linear read
fails (502 `linear_error`). Exit 2 on an unknown subcommand or an extra argument.

## `linear adopt`

Arguments: `--json <file|->`, the mapping the owner confirmed in chat (MET-460, D-096). It
posts the JSON unchanged to `POST /api/projects/<name>/linear/adopt` and prints the route's
body as compact JSON. `-` reads stdin, so the coordinator can pipe the proposal it built:

```sh
cat > /tmp/linear-adopt.json <<'JSON'
{"team_id":"OPS","project":"Atlas","milestone":"Beta",
 "states":{"backlog":"Backlog","ready":"Todo","in_progress":"Doing","in_review":"In Review","done":"Done","needs_input":"Needs input","canceled":"Canceled"},
 "area_labels":["area:api"],"createStates":["needs_input"],
 "title_pattern":"[Area] Title","body_template":"## Goal\n\n## Done when"}
JSON
harnessd ctl linear adopt --json /tmp/linear-adopt.json
{"team_id":"OPS","project":"Atlas",…,"adopted":true,"createdStates":{"needs_input":"Needs input"}}
```

It names the Project like `linear survey`. A name the fresh survey lacks is 400
`invalid_body` with the unknown names in `fields`, and nothing is written. Exit 0 on a save;
exit 1 when no Project is selected, the JSON is invalid, no key resolves, a name is unknown or
the Linear call fails. Exit 2 when `--json` is missing or the subcommand is unknown.

## `question`

Arguments: `--text <text>`, optional `--options "Confirm,Change,Not now"` and
`--recommendation <text>` (MET-460, D-011). It posts one structured question card to the
Project's coordinator chat and prints the stored `question` item. The proposal turn uses it
for each unsure point, so the owner answers with buttons instead of free text.

```sh
harnessd ctl question --text "Needs input has no workspace state. Map it or create it?" \
  --options "Map to an existing state,Let harnessd create it,Not now" \
  --recommendation "Let harnessd create it"
{"id":"…","type":"question","question":"…","options":["Map to an existing state","Let harnessd create it","Not now"],…}
```

## `hold end <harness>`

Arguments: one harness id: `opencode`, `codex` or `claude-code`, as in the agent config.
Calls `POST /api/harnesses/<harness>/hold/end` with `{}` and prints the answer (MET-399).
The owner end uses the same release path as an expired hold (docs/LOOP.md, Usage limits).

```sh
harnessd ctl hold end opencode
{"harness":"opencode","ended":true,"hold":null,"endedAt":"2026-12-02T10:00:00.000Z"}
harnessd ctl hold end opencode
{"harness":"opencode","ended":false,"reason":"no_hold"}
```

Exit 0 when the hold ended, and exit 0 for `no_hold`: a no-op is not an error. Right after
the call, `ctl status` lists no limit for that harness. Exit 1 when the daemon is not running
or the route fails, for example 404 `not_found` for an unknown id or 409 `setup_incomplete`
in setup. Exit 2 with `{"error":"usage",…}` for a missing or extra argument.
