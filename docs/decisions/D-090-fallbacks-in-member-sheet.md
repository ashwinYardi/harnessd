# D-090 The member sheet owns the fallback chain; the Team card stays minimal

Status: accepted 2026-12-02. Issue: MET-396, part of MET-347. Amends the Surfaces part of D-085 for the UI only. Follows D-072 and D-075.

Owner decision, 2026-12-02: the Team cards must stay clean and minimal. The fallback models and their order go into the member sheet.

## Rule

* The member sheet shows the agent's full run chain: the main harness and model, then each fallback step in order. It marks the next usable step and the reason a step is skipped, with the hold end when one applies.
* The member sheet edits the chain: add a step, remove a step, pick each step's harness and model, and reorder the steps with the keyboard. It saves through POST /api/team with `fallbacks` and the revision, as D-085 says.
* The Team card shows only the agent's identity, role, main harness and model, and its live state. When a run uses a fallback, the card shows one short mark that names the harness in use. The card has no chain list and no fallback editor.

## Unchanged

The config keys, the run order, the API fields and the `agents` event of D-085 do not change. This is a UI move only.

## No escalation

The change moves controls between two views of the same route. It changes no config, API or loop state. D-085 and D-075 are the precedent, so there is no D-011 escalation.
