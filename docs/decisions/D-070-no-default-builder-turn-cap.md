# D-070 Builder runs have no default turn cap

Status: accepted 2026-11-29 by the owner. Amends D-045.

D-045 gave builder part runs `limits.max_turns` defaults of S 80 and M 160. On 2026-11-29 two builders hit the cap while still working. The retry lost their context. The wall-clock budget and the stall check stop a runaway run while it runs. The token budget (D-043) gates the next start only. D-045 sized the cap to sit under the token budget, so a capped run could not outspend it.

## Decision

- Builder part runs (backend and frontend) have **no turn cap by default**. `limits.max_turns` has no default value. A size with no configured value has no cap. An unknown size counts as M.
- `limits.max_turns` stays a valid optional key. Its validation does not change: a positive integer per size, and S and M are the only size keys.
- `maxTurns(role, size, limits)` in `coordinator/dispatch.ts` is still the one place that answers. For a builder with no configured value it returns no cap, and the loop sets no `maxTurns` on the task.
- With no cap, each adapter acts as it does for any task with no `maxTurns`: Claude Code gets no `--max-turns` flag, and Codex and OpenCode kill no run on a turn count.

## What stays

- QA 40 (S) and 80 (M) (D-047), reviewer 15 (S) and 30 (M), and coordinator grill and plan 50.
- The weighted token budget, the wall-clock budget and the stall check.

## Mid-run stops for an uncapped builder

- The wall-clock budget (S 30 minutes, M 120 minutes) is the only mid-run limit on length of work.
- The token budget gates the next start. `overTokenBudget` runs before a start, not during a run.
- The stall check stops a silent run.
- Open follow-up: a mid-run token stop. Until it exists, one uncapped builder can spend past the token budget before its time budget ends.
- The tool-output caps and OpenCode compaction from D-045.
- The turn-cap handling in D-045 for a run that does have a cap.
