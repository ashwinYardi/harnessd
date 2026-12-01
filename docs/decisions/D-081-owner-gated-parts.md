# D-081 Owner-gated parts and builder no-change reports

Status: accepted 2026-12-01. Issue: MET-373, part of MET-369. Amends D-011 and D-066 and refines D-039 and D-068.

On 2026-12-01, MET-367 ran before the owner picked a mark from MET-366's merged direction sheet. The builder obeyed “if no pick, change nothing” twice. The loop counted both reports as failures and moved the part to Needs input with “failed twice (error: no changes)”, which the owner read as a broken frontend run.

## Planned owner gates

D-011 allows a planned owner gate to ask when the gate is reached. The plan uses the optional `ownerGate` field when the part depends on a choice the grill could not settle. The gate carries a question and a D-011 trigger, with optional choices and a recommendation. A malformed gate follows the D-049 plan-shape retry, then Needs input. Split stores the gate in an **Owner gate** section before **Out of scope**.

When all predecessors are Done and the parent is eligible, the loop records the `plan` question in the thread, posts it on the part, moves only the part to Needs input and sends one notice. D-057 holds a split parent's parts while the parent is in Needs input. The thread stores the question by part ID and question text, and its metadata checkpoints completed writes for recovery. A manual Ready move preserves the open card, and the loop logs one wait line per wait (D-050, D-069). The gate ends when the part's **Owner answers** section contains a non-empty answer to the exact question. The loop writes the answer there before returning the part to Ready.

Adding the optional plan key, body section, and question source follows the additive internal type pattern in D-044 and D-053 and requires no D-011 escalation. Public routes retain their shape and `loop.json` keeps the same keys.

## Builder no-change outcome

D-066 permits a final report starting with `no changes: <reason>` without an Evidence section when the brief directs the builder to change nothing under a stated condition and that condition holds. The loop accepts the outcome when shipping returns `no changes` and the trimmed report starts with that prefix, case-insensitively, with a non-empty reason.

This outcome uses zero attempts and bypasses D-068 failure triage. The part goes to Needs input with a comment and notice quoting the masked reason, capped at 300 characters. It runs the regular D-039 worktree keep guard. It creates no chat question card. If an owner makes the part Ready again, each accepted report is a new stop. A no-change ship result without a matching report remains a code failure, and work that ships proceeds through the usual evidence, review and QA flow.
