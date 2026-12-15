# D-103 The workflow store and stage schema

Status: accepted 2026-12-15 (MET-1077, part of MET-1049). Implements the workflow side of
[D-101](D-101-project-roles-and-workflow.md) and follows
[D-091](D-091-project-config-layers.md), [D-073](D-073-issue-write-routes.md),
[D-084](D-084-coordinator-picks-review-and-qa-scope.md) and
[D-102](D-102-review-runs-one-pass.md).

## Decision

The workflow is Project data in its own versioned store, not in `config.toml`. Each edit
and each undo appends an immutable version.

### Store

- The store is `<project>/state/workflow.json`. In the legacy layout with no Project it is
  `<repo>/.harnessd/state/workflow.json`, the same state folder as `loop.json` (D-091).
- The file is `{ "current": <n>, "versions": [{ "version", "at", "by", "basedOn",
  "ownerConfirmed"?, "stages" }] }`, written with `writeJsonAtomic` under `withFileLock`.
- Version 1 is the built-in default workflow in code. When no file exists, reads report
  version 1 and write nothing. The first saved edit writes version 1 and the new version 2
  together.
- Versions are never deleted, because a parent can pin any version. `getVersion(n)` reads a
  pinned version. A later part pins versions in `loop.json` and runs the loop from the pin.
- `revision` in writes is the current version number. A stale one answers 409
  `stale_workflow`. An invalid edit answers 400 `invalid_workflow` with `{ "field",
  "message" }` using the config validator's path style, such as `stages[2].role`, and saves
  nothing.
- Undo appends version N+1 with the stages of the current version's `basedOn`, and sets the
  new `basedOn` to that version's `basedOn`, so a repeated undo walks back the edit chain.
  Undo at version 1 answers 409 `nothing_to_undo`. Running parents keep their pins.

### Stage schema

- A stage is `{ id, kind, role?, when, pass, maxRounds?, onFail }`.
- The step set, order, kinds and pass values are fixed in code: `grill`, `plan`, `build`,
  `review`, `qa`, `babysit`, `merge_gate`. `grill`, `plan`, `babysit` and `merge_gate` are
  kind `coordinator`; `build` is `builder`; `review` is `reviewer`; `qa` is `qa`.
- `grill`, `plan`, `build`, `babysit` and `merge_gate` are required. `review` and `qa` are
  optional. The order is fixed: an unknown id, a duplicate id, a kind that does not match
  its id, a missing required stage or another order is refused with its field.
- `advisor` has no stage logic yet. No stage id maps to it, so a validator refusal with kind
  `advisor` uses field `stages[n].kind` and the message `advisor has no stage logic yet`.
- `role` is absent to keep the preset (coordinator for `grill`, `plan`, `babysit` and
  `merge_gate`, reviewer for `review`, qa for `qa`; `build` keeps today's assignment), or
  names an effective role from `GET /api/roles` whose kind equals the stage kind.
- `when` is `always` or `scope`. Only `review` and `qa` may use `scope`, and they default
  to it (D-084). Every other stage takes only `always`.
- `pass` is fixed per id: `grill` `no_escalation`, `plan` `plan_check`, `build` `shipped`,
  `review` `approve`, `qa` `all_items`, `babysit` `merge_ready`. `merge_gate` allows `auto`
  (the default) or `human`.
- `maxRounds` is optional. `build`, `qa` and `babysit` take 1 to 5; `grill`, `plan`,
  `review` and `merge_gate` take only 1, 2, 1 and 1. Review stays at 1 because a review
  runs once (D-102).
- `onFail` is `coordinator` (the default) or `needs_input` for `review` and `qa`; every
  other stage takes only `needs_input`. No value skips triage and goes straight to the
  builder.
- A role that the current workflow version names cannot be removed: `ctl role remove`
  answers 409 `role_in_use`. A later part adds the pinned versions to that check.

### Weakening rule

An edit or undo weakens the workflow when it removes a `review` or `qa` stage, changes a
`review` or `qa` `when` from `always` to `scope`, or changes the `merge_gate` `pass` from
`human` to `auto`. The daemon refuses a weakening edit with 409 `weakens_gate`, naming the
stages, unless the body sets `ownerConfirmed: true` (`--owner-confirmed` in ctl). The saved
version records `ownerConfirmed`. The chat prompt tells the coordinator to ask the owner
before such an edit and to pass the flag only after the owner agrees.

### Routes

`GET /api/workflow`, `POST /api/workflow`, `GET /api/workflow/history` and
`POST /api/workflow/undo` are served unscoped and under `/api/projects/<name>/`. The ctl
commands are `workflow show`, `workflow set <file|->`, `workflow history` and
`workflow undo`, each printing one compact JSON object (D-073).

## Why

Pins must point at versions that never change, and `config.toml` layers have no history. A
fixed stage set keeps every stage tied to loop code (the D-101 kinds), and an undo that
appends a version never breaks a running parent. The trade-off: owners cannot add new stage
types or reorder stages without a harnessd issue, and the store sits outside the layered
config.

## Consequences

- `packages/shared/src/workflow.ts` owns the stage type, `DEFAULT_WORKFLOW`,
  `validateWorkflow` and `weakenedStages`.
- `packages/daemon/src/coordinator/workflow-store.ts` owns the file, versions, undo and the
  weakening refusal.
- `packages/daemon/src/setup/workflow-routes.ts` serves the four routes.
- The loop running from a pinned version, version pins in `loop.json`, the no-review run
  path, the pinned-version role check and the docs/LOOP.md "Workflow" section are the next
  part.
