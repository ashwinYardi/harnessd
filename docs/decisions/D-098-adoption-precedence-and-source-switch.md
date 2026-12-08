# D-098 A Project owns its adopted Linear mapping, and adoption switches at a tick boundary

Status: accepted 2026-12-07. Amends D-091 by name. Follows D-044, D-087, D-091, D-095 and D-096. No D-011 trigger: no protected path, secret or money is involved, and the D-091 Project layer already takes `[linear]` and `task_source`.

## The Project layer owns the adopted mapping

D-091 merges global, Project and repo layers, with the repo layer winning. That order stays for ordinary settings. Adoption has one exception: `[linear] adopted` and the mapped `[linear]` keys are read from the Project layer only, and a pending `adopted = false` in any layer wins. A repo layer must not mark a newly connected Project adopted before the owner confirms, and a repo `[linear]` override must not silently change the team, project, states or labels the owner confirmed.

The adopt route still merges the repo layer over the body so it validates the mapping the loop will actually use, then writes the canonical effective team, project, milestone, states and labels into the Project `[linear]` table. A repo `task_source` or `[linear]` change during the adoption wait is checked against the confirmed mapping and the reserved queue; a mismatch answers 409, releases the reservation and keeps the old source.

## The source switch writes the root task_source

Adoption writes the root `task_source = "linear"` in the Project `config.toml` as well as the `[linear]` tables. The reason is the same D-091 layering: without the root key, a Project config that explicitly said `task_source = "markdown"` would keep the Markdown source after a restart while the live source had switched to Linear. The root write is part of the Project's own task-source choice, not a change to another layer.

## The switch happens at a tick boundary

The queue reservation and the source swap happen at the next tick boundary, after the tick in flight settles. Agent runs dispatched by that tick keep the source that dispatched them for their completion writes, including a move back to Ready or to In Review. The adopt route answers only after the switch, so the next issue filing uses the new defaults. This keeps D-087's one-owner-per-queue rule without letting a sibling dispatch the same work.
