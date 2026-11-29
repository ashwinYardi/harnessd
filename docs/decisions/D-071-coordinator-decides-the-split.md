# D-071 The coordinator decides the split, and one part is the default

Status: accepted 2026-11-29 by the owner. Amends D-049 (the size rule, the area split and the size caps of the plan check), D-063 (the docs-only trigger of `normalizedDoneWhen` and the source of its 18-item cap) and D-040 (one part by default, now with a stated reason for every split). D-014 is unchanged: size M and its 2-hour budget stay the upper size of one part, and L is still refused. Changes SPEC "Autonomy loop" step 4.

## The rule

- **One part by default.** The tickets already are the breakdown that the owner and the coordinator made while planning. The plan step does not force a second split by fixed rules.
- **The coordinator splits only for a reason it states.** For example, the work will not fit one part of size M, or it has independent chunks. The plan's `reason` (MET-160) carries it, for a one-part plan and for a split.
- **The cost of a split.** Each extra part adds about 10 to 15 minutes of fixed cost: a cold builder start, a PR, CI, review, QA, the merge and a restart. Parts run one after another (D-040), so the cost adds up.
- **A part may touch backend and UI.** A part that lists any UI file (`fileArea` is frontend: every path under `packages/ui/` except `.md` docs, with a leading `./` or `/` ignored) takes the frontend role. A frontend part may also change daemon, shared and CLI files. A part with no UI file takes the backend role. When the coordinator does split by area, the backend part still comes first.
- **Why the role matters.** The QA area (browser QA for a frontend part, in `qa.ts`), the QA mode (`qa_mode`: a frontend part needs agent QA) and the skill set (impeccable is withheld from non-UI runs, in `worktree-sync.ts`) all follow the part role. A UI file in a backend part would get no browser QA, could use `qa: "tests"` and would lose impeccable.
- **Size M is the upper size of one part.** The prompt still allows only S or M, and an L part still goes to Needs input (D-014).

## The plan check

These rules go, because they forced a split by size, not by correctness:

- `max_done_when`: a part covered at most 3 parent Done-when items (`MAX_PART_DONE_WHEN`).
- `max_files`: a part changed at most 8 files (`MAX_PART_FILES`).
- `wrong_area`: a backend part listed no UI file, and a frontend part listed no daemon, shared or CLI file. It forced every backend-plus-UI ticket into two parts.

The prompt drops the "Size rule" line (one area, about 3 Done-when items, about 5 files), the "Area split" line, the per-area file lines and the "at most 3 Done-when items and 8 files" brief line.

This rule is new. It guards correctness, not size:

- `ui_part_role`: a part that lists a UI file has the frontend role. Fix: "a part with UI files takes the frontend role; it may also change daemon files". It never forces a split: the same part passes as one part with the frontend role.
- `daemon_verify`: a frontend part that lists a file under `packages/daemon/` has a Verify command that runs the daemon tests. A command counts when it says `test` and names `@harnessd/daemon` or `packages/daemon`, or when it is a whole-repo test run (`pnpm test`, `pnpm -r test`, `pnpm turbo test`). A grep of a daemon file is no test. Fix: "a UI part that changes the daemon adds a Verify command that runs the daemon tests".

The limit: QA of a mixed part browses the demo app only, because the QA area follows the frontend role. The demo app does not run the daemon, so a broken daemon route does not show in QA. The daemon side of a mixed part is proved by its Verify tests and by CI.

These rules stay, because each one guards correctness or shape, not size:

- `shape`: the reply is strict JSON in the plan shape, with 1 to `MAX_PLAN_PARTS` (6) parts and a non-empty `reason`. Six is a hard upper bound: more parts means the ticket itself is wrong.
- `empty_field`: every brief field is filled. A builder reads only its brief.
- `done_when_range` and `uncovered_item`: every Done-when number points into the parent's list, and every parent item is in some part. The merge gate depends on this (D-013, D-049).
- `part_order`: no backend part comes after a frontend part. When the coordinator splits by area, the backend contract must land first.
- `docs_only_part`: a multi-part plan has no docs-only part. It never forces a split. It stops a needless one, because docs go in the part whose code they describe.
- `qa_mode`: a frontend part, or a part with no Verify command, needs agent QA (D-053).
- `unknown_runner`: a Verify command names only tools the repo provides (MET-270).
- `brief_pointer`: the brief copies required text in and does not point to a comment or another issue (MET-289).

A twice-rejected plan still goes to Needs input with each failing rule, its decision and its fix (MET-253). No fallback splits a plan.

## Normalized Done when (D-063)

The grill prompt no longer asks for a 3-item list on a docs-only ticket, because no per-part cap exists. `MAX_NORMALIZED_DONE_WHEN` stays 18, as a fixed sanity cap on a proposed list. It is no longer `MAX_PLAN_PARTS` x `MAX_PART_DONE_WHEN`.

Why: the fixed rules split tickets that the owner had already sized. A 6-item ticket with a small API change and its UI became two or more parts, and each part paid the fixed cost again. The coordinator has the ticket, the code and the decisions, so it can judge the split better than a count. The trade-off: one part with UI work now runs on the frontend agent, also for its backend share. `ui_part_role` keeps the browser QA, the agent QA mode and the impeccable skill on every part with UI files.
