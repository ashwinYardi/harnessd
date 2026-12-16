# D-108 An agent is a config, and a parent holds a slot only while it can run

Status: accepted 2026-12-16. Issue: MET-1083. Amends D-014, D-050, D-056, D-057, D-096 and the MET-1075 agent pick (D-101).

## Decision

- An agent is a config: harness, model and skills. It is not a seat. One agent may run any number of runs at once. Dispatch picks by role, level and name order, never by busy state. The run caps are `limits.max_concurrent`, the file overlap gate and harness usage holds.
- Grill and plan hold no parent slot. A new grill starts only when a slot is free and fewer than `max_parents` split parents wait. `max_concurrent` and the run slots also bound it.
- A split parent takes a slot only when it passes the overlap gate and is not in Needs input. It keeps the slot until it is Done, Canceled, in Needs input or blocked by an overlap. Then it gives the slot back and keeps its split record. `loop.json` keeps the holders in `parentSlots`.
- A free slot goes to the waiting parent with the oldest split record. A holder is never preempted.
- The overlap gate applies at every `max_parents` value. A parent is checked against every holder and every parent with an earlier split record.
- Logs and Studio name the wait: the other parent and one overlapping file, a Needs-input parent, or the slot holders.
- QA: after a failed round, the parts go back when the failing count dropped since the previous failed round. A count that did not drop, or a fourth failed round, moves QA and the parent to Needs input. `loop.json` keeps the last count in `qaFailingCases`. A file without it sends back. `qa.maxRounds` still sets the cap. `limits.qa_max_failures` now caps only the merge gate and failed review runs. D-052 and the triage classes do not change.

## Why

On 2026-12-15 MET-1050 held a slot while it waited on an overlap with MET-352, and Ready parents could not start. Busy agents made runs wait when the run caps had room. A fixed two-round QA cap stopped work that was still converging.

## Amends

D-050 and D-057: a parent in Needs input holds no slot. D-096: a blocked parent gives back its slot, and the gate applies at every limit. D-014 and D-056: the stall rule and the cap of 4 replace "two QA fails escalate". MET-1075: no busy-agent wait.

## Later phases

This prepares one builder per issue, QA as a workflow stage, and an architect kind. None is built here.
