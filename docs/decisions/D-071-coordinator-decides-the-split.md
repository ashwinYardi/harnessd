# D-071 The coordinator decides the split, and one part is the default

Status: accepted 2026-11-29 by the owner. Amends D-049 (the size rule, the area split and the size caps of the plan check), D-063 (the docs-only trigger of `normalizedDoneWhen` and the source of its 18-item cap) and D-040 (one part by default, now with a stated reason for every split). D-014 is unchanged: size M and its 2-hour budget stay the upper size of one part, and L is still refused. Changes SPEC "Autonomy loop" step 4.

## The rule

- **One part by default.** The tickets already are the breakdown that the owner and the coordinator made while planning. The plan step does not force a second split by fixed rules.
- **The coordinator splits only for a reason it states.** For example, the work will not fit one part of size M, or it has independent chunks. The plan's `reason` (MET-160) carries it, for a one-part plan and for a split.
- **The cost of a split.** Each extra part adds about 10 to 15 minutes of fixed cost: a cold builder start, a PR, CI, review, QA, the merge and a restart. Parts run one after another (D-040), so the cost adds up.
- **A part may touch backend and UI.** The coordinator picks the role, backend or frontend, by where most of the work is. When it does split by area, the backend part still comes first.
- **Size M is the upper size of one part.** The prompt still allows only S or M, and an L part still goes to Needs input (D-014).

## The plan check

These rules go, because they forced a split by size, not by correctness:

- `max_done_when`: a part covered at most 3 parent Done-when items (`MAX_PART_DONE_WHEN`).
- `max_files`: a part changed at most 8 files (`MAX_PART_FILES`).
- `wrong_area`: a backend part listed no UI file, and a frontend part listed no daemon, shared or CLI file. It forced every backend-plus-UI ticket into two parts.

The prompt drops the "Size rule" line (one area, about 3 Done-when items, about 5 files), the "Area split" line, the per-area file lines and the "at most 3 Done-when items and 8 files" brief line.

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

Why: the fixed rules split tickets that the owner had already sized. A 6-item ticket with a small API change and its UI became two or more parts, and each part paid the fixed cost again. The coordinator has the ticket, the code and the decisions, so it can judge the split better than a count. The trade-off: one part may now hold UI work on the backend agent, or backend work on the frontend agent. The role follows the larger share of the work, and the UI design checks still run in CI on `packages/ui/app/src`.
