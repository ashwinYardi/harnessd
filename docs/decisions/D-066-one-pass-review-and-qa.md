# D-066 The reviewer blocks only on real defects, and a delta review blocks only in the delta

Status: accepted 2026-11-29. Fast loop step F2, part B. Amends D-060 (the review prompt and verdict) and D-044 (the QA prompt reads the builder's Evidence). Builds on D-065. D-061 (the re-review), D-062 (the coordinator route) and D-054 to D-056 (QA cases and the re-QA) do not change.

The reviewer and QA stay (owner decision). Each takes one pass. A full review that blocks on style or structure costs one more builder run and one more review for no defect. A delta review that blocks on a file the delta did not touch reopens code that an earlier pass already accepted.

## The review prompt

The first review and the delta review get two more sections next to the part brief:

- `## CI`: the PR head's checks from `gh pr view`, one line each, or a line that says harnessd could not read them;
- `## Builder evidence`: the Evidence section the ship step kept in `shipped[part].evidence` (D-065), or `(the PR body has no Evidence section)`.

The re-review prompt gets the same two sections. Its rules stay as D-061 sets them.

The prompt says: block only on correctness, security, scope, or a Done-when item that the change misses or the Evidence does not prove. Everything else is a nit: style, naming, structure and the rubric's polish points. A nit never blocks, and harnessd posts every nit in the one review comment it already posts (D-060).

## The verdict

A finding gains one optional key, `why`: `correctness`, `security`, `scope` or `done_when`. The parser enforces the rules after the D-060 schema checks:

- a blocking finding with no `why`, or a `why` outside the four, is kept as a nit with one log line: `<key>: blocking finding <file>:<line> has no allowed why, kept as a nit`;
- on a delta review, a blocking finding in a file the delta does not change is kept as a nit with one log line: `<key>: blocking finding <file>:<line> is outside the delta, kept as a nit`. When git cannot list the delta's files, the findings stay as given;
- a `changes_requested` verdict with no blocking finding left becomes `approve`, with one log line.

So a nit never causes `changes_requested`. An approve with a blocking finding, and a `changes_requested` verdict that the reviewer sent with no blocking finding, stay schema errors (D-060). `reviewerHeads` and the pending records keep `why` with each finding. An old `loop.json` loads unchanged.

## QA

The QA prompt gets the same `## Builder evidence` section. It tells QA to check each Done-when item once, against the builder's Evidence for it: QA runs the Evidence command again in its clean PR-head checkout, or repeats the step against the running product, and quotes what it saw. An item whose Evidence does not reproduce, or that has no Evidence and no test that proves it, fails and gets one case (D-054). QA does not probe past the items. The verdict contract does not change.

A re-QA already checks only the saved cases, the Verify commands and the repo tests (D-055, D-056). This record does not change it.

## Why

On 2026-11-27 and 2026-11-28, review and QA rounds each found one more, rarer fault in the same area, and several findings were polish. The owner's direction: the builder attaches the proof, and the reviewer and QA each take one pass with narrow re-checks. A deterministic parser rule makes "block only on a real defect" testable, the same way D-061 enforces the delta-only rule for a re-review.

The trade-off: a real fault that the reviewer labels without an allowed `why` reaches QA as a nit. The prompt names the four reasons and the comment still lists the nit, so a human or QA can see it.
