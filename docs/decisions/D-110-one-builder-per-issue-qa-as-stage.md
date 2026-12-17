# D-110 One builder per issue, QA as a stage, sibling issues, and epics only group

Status: accepted 2026-12-16. Issue: MET-1092. Amends D-040, D-049, D-050, D-057, D-071, D-084, D-096, D-108 and D-109. Follows D-108 and D-109.

## Decision

### One issue, one outcome, one branch, one PR

- After grill and plan, harnessd creates no sub-issue. One builder builds the issue itself, on one branch, with one PR.
- harnessd writes the plan's first part into the issue body as a part brief. The brief comes first and starts with the part marker. The issue as filed follows under **Issue as filed**. A re-plan replaces only the brief.
- `loop.json` keeps one split record per issue, with `self: true` and `parts: [<issue id>]`. `partPlans` keeps the stored plan under the issue id (D-109). The builder gets `.harnessd/plan.md` as before.
- The builder is picked by the plan's role and level, as a part is (D-101, D-108).
- After the plan the issue stays Ready. Dispatch moves it to In Progress, the ship step to In Review, and the merge gate to Done.

### QA as a stage

- QA runs on the issue's own PR when the issue is In Review and its one review passed (D-102). There is no QA sub-issue.
- The verdict goes to the issue as a comment, and to `loop.json` under the issue id. QA never moves the issue itself. A send-back moves it to Ready, and an escalation to Needs input.
- The D-108 progress rule, the cap of 4 rounds, re-QA with saved cases (D-052, D-056) and the triage classes (D-068) do not change.
- A QA run that a restart or a pause interrupts runs again. The issue stays In Review.

### Sibling issues in place of parts

- A plan may still have up to 6 parts. Part 1 builds on the issue. harnessd files each other part as a new issue in Backlog, in the same project, related to the original, with its own Done when. A sibling is not a child and never runs as a part.
- The original's Done when narrows to the items of part 1. The plan check limits do not change, so an issue gets at most 5 siblings.
- A sibling runs its own grill and plan once the owner moves it to Ready.

### Epics only group

- An issue with a child that is not a harnessd part is an epic. The loop never grills or builds it, and logs one line.

### Slots

- `limits.max_parents` counts issues in flight: issues built on themselves, and split parents from before this record. The overlap gate checks each issue's planned files (D-096, D-108).

### Migration

- A split record without `self` finishes on the old path: its sub-issues, its QA sub-issue, per-part QA and the old merge.
- New work never splits. The loop option `legacySplit` keeps the old path for tests only.
- Remove the old split path, the QA sub-issue code, `legacySplit` and their tests once no split record without `self` is left in any Project.

## Why

A ticket that was one outcome became three or four board tickets: parts and a QA sub-issue that were only stages. Each part added a PR, a review, a QA round and a merge. One issue, one branch and one PR keep the board honest and cut the fixed cost per ticket. Stages are data in `loop.json`, not tickets.

## Amends

D-040, D-071: one part per issue, and an extra outcome becomes a sibling issue, not a serial part. D-049, D-109: the brief is written into the issue body. D-050, D-057, D-096, D-108: a slot holder is an issue in flight. D-084: QA none skips the QA stage, and no QA sub-issue exists to cancel.
