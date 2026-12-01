# D-084 The coordinator picks review and QA scope per part

Status: accepted 2026-12-01. Issue: MET-382, part of MET-361. Amends D-053, D-060 and D-013. Follows D-011, D-049, D-071, D-073 and D-074.

Owner decision, 2026-12-01: running the full review and the live-app QA for every part does not scale to large Projects. The coordinator decides, per part, whether a reviewer runs and what QA covers. The owner can override that per ticket.

## The choice per part

The plan sets three fields per part:
- `review`: `yes` or `no`. A missing value means `yes`.
- `qa`: `none`, `verify` or `repo`. A missing value means `repo`. `tests` and `agent` stay accepted as aliases of `verify` and `repo`.
- `scopeReason`: one non-empty line that explains both choices. A blank one breaks the `empty_field` rule.

`verify` replaces `tests` of D-053: the daemon runs the part's Verify commands and no QA agent runs. `repo` replaces `agent`: the QA agent runs, with the live app only when the repo's `[qa]` table sets `kind`. `none` runs no QA round for the part.

The split writes `**QA**: none|verify|repo` and `**Review**: yes|no` after Verify and before Out of scope (D-049). The QA reader maps an old body: `tests` is `verify`, `agent` is `repo`, a missing QA line is `repo`, a missing Review line is `yes`. `loop.json` gets no new key.

Plan rules (D-053, D-071):
- `qa_mode`: `verify` is rejected for a frontend part and for a part with no Verify command. `none` is rejected for a frontend part, because a UI change needs QA of the running product (D-016). A backend part may use any of the three; a docs-only part may use `none`.
- `review_mode`: `review: no` is accepted only for a part with no code. A part has no code when every file it lists ends in `.md` or `.mdx` and none matches `merge.protected_paths`. The fix text is: review is yes for code and for a protected path (D-011).

## Owner override

The owner overrides per ticket with a label on the **parent** issue: `review:yes`, `review:no`, `qa:none`, `qa:verify` or `qa:repo`. The match ignores case and surrounding whitespace. One label applies to every part of that parent. The owner can also tell the coordinator in chat; the coordinator applies the same label with `harnessd ctl edit <key> --add-label <name>` (D-073, D-074) and records it nowhere else.

- A label wins over the plan and over `qa_mode`: a frontend part with `qa:verify` gets `verify`, with one log line.
- `review:no` beats the code floor. It never beats the protected-path floor: a part that lists a path matching `merge.protected_paths` keeps its review, with one log line, and still waits for the human at the merge gate (D-011, D-013).
- Two labels of one group that disagree, such as `qa:none` and `qa:repo`, cancel each other. The plan choice stands, and the loop logs `<key>: conflicting qa labels, plan choice kept` once.
- The split reads the labels for the split note and the QA sub-issue. Dispatch, QA and the merge gate read the parent's labels again on every tick, so a label added later applies to every review, QA or merge that has not started. A run in flight finishes. The split still copies only area labels to sub-issues.

## What the loop runs

- `review: no`: no reviewer run, no reviewer comment, no `reviewerHeads` entry. QA dispatch and the merge gate stop requiring the reviewer's approval at the head for that part (amends D-060). Everything else in D-060, D-061 and D-062 holds for parts with review `yes`.
- QA `none`: no QA round for the part. Once the part is In Review at a head its reviewer approved (or review is `no`), the loop queues it for the merge gate with a merge entry that has no QA sub-issue.
- QA sub-issue: the split creates it only when at least one part has a QA scope other than `none`. It is blocked only by those parts and lists only them. When every part is `none`, no QA sub-issue exists, and the split note says `QA: none for every part, no QA sub-issue`. When a `qa:none` label added after the split leaves the QA sub-issue covering no part that still needs QA, the loop moves it to Canceled with one comment. Moving it back to Ready reverses this.
- Merge gate (amends D-013): green CI and the protected-path rule always apply. Reviewer approval at the head applies when review is `yes`. QA approval applies when QA is `verify` or `repo`. A part with review `no` and QA `none` merges on green CI alone.

## Not an escalation

The plan field, the body lines and the edit flags are additive internal or local-API shapes, like D-053, D-073 and D-081. `merge.protected_paths`, the merge-gate config and CI config do not change, so no D-011 trigger applies.
