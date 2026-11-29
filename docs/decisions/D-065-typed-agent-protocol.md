# D-065 Agents talk only through the coordinator with typed messages

Status: proposed 2026-11-29. Issue: MET-207. The owner approves it before any implementation part starts (D-011). Extends D-022 (the reply contract) and D-062 (a blocking review goes to the coordinator). Amends D-049 where it names how a builder, reviewer or QA agent reports.

Today each agent reports in its own prose. The coordinator parses that prose, and a failure often shows up only as a stalled loop. Agents ask questions in free text with no rule for who answers. The chat and the Team view have no common record to read.

## The rule

- The protocol in `docs/PROTOCOL.md` is the only way an agent and the coordinator talk. The types live in `packages/shared/src/protocol.ts`.
- Every message is one envelope with a typed body: `task`, `report`, `ask`, `answer`, `review`, `verdict`, `fix`, `triage`, `notice` or `escalate`.
- Agents never message each other. One side of every message is the coordinator.
- Only the coordinator talks to the owner. `escalate` needs a D-011 trigger. Every other stop is a `notice`.
- A failing check is a case with the same five fields everywhere: `id`, `item`, `repro`, `expected`, `actual` (MET-202).
- Every message goes into the issue's message log.
- `triage` is a coordinator-internal record of a failure class. It supports the fast loop's failure triage.

## Tickets this changes

| Ticket | Change |
|---|---|
| MET-49 | The in-app chat reads the issue's message log. |
| MET-50 | The Team view reads the message log for each agent's state. |
| MET-51 | Agent runs send and receive typed messages. |
| MET-110 | The loop's stops become `notice` or `escalate`. |
| MET-165 | A question to the coordinator becomes an `ask`, and the reply an `answer`. |
| MET-202 | The case shape in `review`, `verdict` and `fix` is the MET-202 shape. |

## Not a D-011 trigger

This decision is a spec and types only. It changes no loop behaviour. The loop moves to the protocol in later parts, and the owner approves this spec before the first part starts. That approval is the D-011 gate: the spec fixes the data model for the message log.
