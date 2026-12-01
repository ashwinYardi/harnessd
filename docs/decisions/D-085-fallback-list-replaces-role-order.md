# D-085 An agent's fallback list replaces the role order

Status: accepted 2026-12-01. Issue: MET-384, part of MET-122. Amends D-048 (order and Model) and D-035 (one fallback). Follows D-034, D-026, D-074, D-037 and D-077. Follows D-011.

Owner decision, 2026-12-01: the fixed role order is a stopgap. The owner wants to see and set each agent's fallbacks from the Team view.

## The list

`[agents.<name>]` takes `fallbacks`: an ordered array of inline tables `{ harness = "<HarnessId>", model = "<string>" }`. `harness` is required. `model` is optional; with none, the step runs the `[harnesses.<id>] model` default (D-077), then the CLI's own pick. A step takes the `[harnesses.<id>] effort` default and has no `effort` key.

## Order (amends D-048)

- With an explicit `fallbacks` list, the run order is the main harness with its own model and effort, then each step. The role order is not appended. `fallbacks = []` is the main harness only. This is different from unset.
- `fallback_harness` and `fallback_model` are a one-item list, `[{ harness, model }]`. The role order follows it, as D-048 says. An agent with neither form keeps main, then the role order.
- Each step's `model` applies on that step's harness. The rule that only `fallback_harness` takes a model becomes: each step takes its own.
- `harnessForRun` still drops a harness with no adapter, not installed, not signed in, or held (D-048, D-034). The D-048 switch rule is unchanged.

## One fallback becomes a list (amends D-035)

A step equal to the agent's main harness is dropped at resolve time with no error, as D-035 drops a fallback equal to main. The coordinator chat tries each step in order while its main harness is held, and never uses the role order (D-074).

## Errors and layers

- One `[agents.<name>]` table that sets `fallbacks` with `fallback_harness` or `fallback_model` is a config error.
- A harness twice in one list is a config error. `pickHarness` and `harnessSwitch.from` key on the harness id.
- An unknown key in a step, a missing or unknown harness, and a non-string model are config errors.
- Across layers the highest layer that sets either form wins as a whole, like `skills`. Lists are never joined. A workspace `fallbacks` overrides a global `fallback_harness`.

## Surfaces

GET and POST /api/team carry `fallbacks` and `fallbacksSource`, and the revision covers them. The `agents` event carries `chain` and `next`, computed by the daemon from the same code as the run order (D-026 for the write, D-037 for the OpenCode sign-in set, which reads each opencode step's model). See docs/API.md.

## No escalation

The change is additive: an optional config key, optional API fields and an optional POST key. The legacy keys keep their behaviour. `loop.json` does not change. D-050, D-077 (b), D-081 and D-084 are the precedent, so there is no D-011 escalation. A save never changes a run in flight; the new order applies from the next dispatch, switch or chat turn.
