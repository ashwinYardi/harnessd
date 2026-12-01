# D-086 The Team save may write the global config layer

Status: accepted 2026-12-01. Issue: MET-387, part of MET-349. Amends D-026. Follows D-085, D-010 and D-011.

Owner decision, 2026-12-01: the owner wants one Team change to apply to every repo.

## Change

D-026 says the Team page writes only the `[agents.<name>]` tables of the workspace `.harnessd/config.toml`. POST /api/team now takes an optional `layer`: `repo` (the default) or `global`. With `global`, the same text editor writes the `[agents.<name>]` tables of `<globalDir>/config.toml`. Every comment and every other table stays. The result is checked with the config validator for that file before the write, then sync runs.

## Why the global file is not a protected path

The secret store is the `secrets/` folder. The writer touches only `[agents.*]` tables and keeps `[secrets.*]` and every other table as the owner wrote it. It takes the same file lock as the harness path save, so neither loses the other's write.

## Rules

- The `revision` covers the merged team, so a stale save from either layer is a 409 `stale_team`.
- A save removes only tables of the chosen layer. A row left out of a global save is removed only when the global file holds that table.
- A global save that sets a key the repo layer still sets writes to global anyway. The answer lists the shadowed fields. The merge order is unchanged: global, then workspace, then agent.
- The Team view shows the pick as "This repo" (default) or "All repos". It does not remember the pick across page loads.
