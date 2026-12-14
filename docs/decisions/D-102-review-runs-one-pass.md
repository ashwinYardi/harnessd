# D-102 Review runs one pass: fix once, then QA

Status: accepted 2026-12-14 (MET-1051). Amends [D-061](D-061-re-review.md),
[D-062](D-062-blocking-review-goes-to-coordinator.md) and
[D-095](D-095-one-pass-review-and-follow-ups.md). Uses the scope labels of
[D-084](D-084-coordinator-picks-review-and-qa-scope.md).

## Decision

Owner decision, 2026-12-14: the reviewer reviews each part PR once.

- An approval sends the part to QA, as before.
- A `changes_requested` verdict goes to the coordinator decision (D-062). A
  `fix` decision sends the findings to the builder once.
- After the builder ships the fix, the part goes straight to QA. No re-review
  runs, ever. QA checks the fix.
- A new head after the one review gets no delta review. This covers a builder
  fix, a QA send-back and a merge-gate branch update.
- The loop files no follow-up issues. The one review comment on the PR lists
  every open finding.
- An `escalate` decision under a D-011 trigger still goes to the owner (D-062).
- A docs-only part skips the review. Docs-only means every changed file is
  markdown or under `docs/`, and none is a protected path. The parent label
  `review:yes` still forces one review (D-084).
- `limits.max_review_rounds` is deprecated and ignored. It still parses, so old
  configs load.

## Why

Review rounds did not converge. Each round found a rarer edge case, so parts
waited on review for hours. D-061 and D-095 bounded the rounds but kept them.
QA already runs the tests and checks each Done-when item on the fixed head. A
second review adds cost and little safety.

## Consequences

- The review condition for QA and the merge gate is `reviewPassed`. It is true
  on an approval, or on a head newer than a `changes_requested` verdict.
- The re-review prompt, the delta review, the round cap and the follow-up
  route are deleted. A state file with their old keys still loads and drops
  them.
- The review prompt tells the reviewer that this is the only review.
- A docs-only part reads the files its PR changed at the last ship. With no
  known files, the review runs (fail closed).
