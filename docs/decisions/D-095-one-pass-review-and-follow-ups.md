# D-095 One-pass review, builder self-review and review follow-ups after round 2

Status: accepted 2026-12-06. Issue: MET-442, part of MET-415. Amends D-061, D-062 and D-067.
References D-011, D-044, D-046, D-053, D-058, D-066, D-084 and D-087.

## Why

Owner decision (2026-12-04). The loop logged 110 review send-backs against 190 approvals.
Findings came a few per round (3, 2, 1, 1, 1). Each round costs a builder run, CI and a
re-review. The goal is fewer send-backs: the reviewer reports every finding in one pass, the
builder checks its own diff first, and a late finding becomes a follow-up issue, not a round.

## One-pass review prompts (amends D-067)

The first full review and the delta review after an approval both carry this line:

> Report every blocking finding you can see in this pass, because a later round may not raise a
> new blocking finding on code this review saw.

The text is `ONE_PASS_REVIEW_RULE` in `coordinator/review.ts`.

## The re-review prompt line (amends D-061)

The re-review prompt carries this line (`RE_REVIEW_NO_NEW_FINDINGS_RULE`):

> You may block only on a saved finding that is still open, or on a defect the delta causes; you
> may not raise a new blocking finding on code the first review already saw.

The D-061 parser does not change. It still turns a new blocking finding into a nit when it names
no Done-when item or its file is not in the delta.

## Builder self-review (amends D-067)

Every builder prompt has one step before the report: the cold part prompt, the resumed prompt
(D-046) and the evidence send-back. The builder checks its own diff against the D-067 block
rules (correctness, security, scope, and any Done-when item it misses or cannot prove) and fixes
what it finds. The report ends with a `## Self-review` section next to `## Evidence`. The
section lists each rule with what the builder checked or fixed.

The ship step reads the first Self-review section with the D-066 Evidence heading rules: any
heading level, the `(…)` and `:` forms, a bold line, any case, and code fences kept inside. A
report with no section logs one line, `<key>: report has no Self-review section`. It never sends
the part back and never fails the ship, so it adds no send-back round. The report is the PR body,
so the reviewer reads the section there.

## Follow-ups after round 2 (amends D-062)

The round of a `changes_requested` verdict is `(reviewFailures[part] ?? 0) + 1`. From round 2
(the code constant `FOLLOW_UP_ROUND`, not a config key), the loop checks the follow-up route
before the D-062 coordinator decision and before `limits.max_review_rounds`.

The route applies only when every open blocking finding has `why` correctness, scope or
done_when. A finding with `why: security`, no `why` or an unknown `why` fails closed: the whole
verdict takes the D-062 path (a coordinator decision, then the round cap) and files nothing. The
finding's kind (code or design) does not change the choice.

On the route the loop:

1. Files one issue per open blocking finding through `TaskSource.createIssue` (D-087), in
   Backlog, in the source's team and project. Title: `<parent key> review follow-up:
   <file>:<line>`. Body: **Why** (reviewer text and `why`), **Done when** (the finding is fixed
   at file:line), **Spec links** (parent key and url, PR url), **Size**: S. It is not a
   sub-issue: a marked child of the parent would read as an old part and could hold the parent
   open. No TaskSource relation method is added.
2. Posts one PR comment. It lists each follow-up as `<issue key>: <file>:<line> (<why>)
   <reviewer text>` and says the part goes on to QA with these findings filed.
3. Records `reviewerHeads[part]` as approved at the head, with the nits and the follow-up issue
   keys, and moves the part on to QA as an approval does. `reviewFailures[part]` is kept, so a
   blocking delta review at round 3 or later also takes the route.
4. Logs `<key>: review round <n> left <k> finding(s), filed as follow-ups, on to QA`. It starts
   no coordinator run, moves nothing to Needs input and sends no notice.

`limits.max_review_rounds` (default 6) now caps the security path and the other verdicts that
take the D-062 path. The default does not change.

## Who passes a PR (amends D-067)

D-067 said only the reviewer passes a PR. Now the loop also moves a part past review, but only
through the round-2 rule above, and never for a security finding. The open findings stay
visible as Backlog issues and in the PR note.

## Replay and errors (D-058)

The loop saves `followUp: true` on `pendingReviewSettle` before the first write. Each created
issue key, the PR note and the moves are marked in `record.done`. A replay after a restart skips
the done steps, so no issue is filed twice. A transport error leaves the settle pending and
counts no review failure.

## State keys, and why this is not a D-011 trigger

Two optional keys are added to `loop.json`: `pendingReviewSettle[part].followUp` and
`reviewerHeads[part].followUps` (a list of issue keys). Old files load unchanged, and the loader
drops a malformed `followUps` list. This follows the additive precedent of D-044, D-053 and
D-084. The merge-gate config and the protected paths do not change, and the owner already
decided the behaviour, so this is not a D-011 trigger.
