# D-069 A babysit step takes approved PRs to merge-ready

Status: accepted 2026-11-29. Fast loop step F3, part B. Amends D-013 and D-014 (the merge gate reads review threads, updates a branch that is behind, reruns a known-flaky check once, and a gate send-back is a babysit fix that counts no gate failure) and D-066 (the evidence fix never moves a part back, and it repeats no shipped case). Uses the triage classes of D-068. D-011, D-040 and D-060 do not change.

An approved PR could wait at the gate for reasons a builder run does not need to fix. A branch only behind its base waited for a human. A test that failed once and passed on a rerun sent the parts back to the builder. Open review threads did not reach the builder at all.

## The order

For each approved PR, after the head, protected-path and file-count checks, the gate runs one babysit step (`packages/daemon/src/coordinator/babysit.ts`). The first matching rule decides:

1. **Conflict.** `mergeable` is `CONFLICTING`: the builder gets a fix to merge or rebase the base and push.
2. **Behind.** `mergeStateStatus` is `BEHIND` and the client can update branches: the gate runs `gh pr update-branch <n>` and logs `<key>: PR #<n> is behind its base, branch updated`. Nothing is sent back. The new head then gets the normal delta review and QA, because the approved sha no longer matches. When GitHub refuses the update, the gate records the head in `triage.branchUpdates[pr url]`, logs `<key>: PR #<n> branch update refused, sent to the builder`, and sends a babysit fix: the builder merges the base itself. The fix counts toward the babysit cap, and that head never tries the update again.
3. **Open review threads.** Each thread that is neither resolved nor outdated, and that this PR did not send before, becomes one fix line, `Review thread on <path>:<line>: <first comment>`. `triage.threads[pr url]` keeps the sent ids, so a thread goes to the builder once.
4. **CI.** A failing check goes through triage. When every failing check is known-flaky, has an Actions run that was never rerun, and was not rerun at this head, the gate runs `gh run rerun <id> --failed`, records `triage.ciReruns[pr url] = { head, checks, runIds }` and logs `<key>: PR #<n> flaky CI (<checks>), one rerun`. The attempt is recorded even when GitHub refuses it: a refused rerun logs `<key>: PR #<n> CI rerun refused, sent to the builder` and falls through to a fix, so it never retries every tick. Each run id gets one rerun at most. Any other CI failure, and a flaky check that fails again at the same head, is `code`: the builder gets a fix.
5. Otherwise the gate's own rules decide: wait for pending checks, or merge.

**Known-flaky.** The gh status rollup keeps every run of a check. A check name whose latest run passed after an earlier run failed was rerun green. The gate records it in `triage.flakyChecks` with the time it saw it. A later failure of that check gets one rerun per head and per run, not a builder run.

A babysit fix counts no D-014 gate failure. A hard bound holds instead: a part gets at most 3 babysit fixes, across heads (`triage.babysitFixes[part id]`). When a part that had 3 still cannot merge, the gate drops the approval, moves QA and the parent to Needs input with one comment and one notice (`babysit fixed <part> 3 times`), logs `<parent>: babysit fixed <part> 3 times, Needs input`, and resets the count, so a human move starts again. A merge also resets it. An honest stop beats an endless loop. The step never passes a PR: a rerun only gives CI a second run, and the merge still needs CI green and both approvals at the head.

## F2 fixes

- **No auto-move-back.** While an evidence fix is due, a Linear move of the part to In Review or In Progress drops the fix. The loop logs `<key>: moved to <State> before its evidence fix; on to review` and never moves the part back. This is the chosen rule for any Linear move, by a human or by an automation, because the loop cannot tell them apart. The reviewer judges the evidence gap.
- **Evidence only.** An evidence send-back after a review or QA fix lists only the missing evidence items. The findings that run already fixed shipped, so they are not repeated.
- **Commit verify-app.** `harnessd init` says to edit the verify-app skill and then commit it, so every checkout has it.

## Records

`loop.json` `triage` gains the optional keys `flakyChecks`, `ciReruns`, `threads`, `branchUpdates` and `babysitFixes`. The gate no longer adds to `gateFailures`. An old file loads unchanged. The gh status call reads `mergeStateStatus` too.

## Why

The owner's rule: the loop never fights a human's Linear move, and every stop that needs no human is not an escalation. A branch update and a flaky rerun are deterministic and cost no builder run. The trade-off: one GraphQL call per approved PR per tick, and one rerun per flaky head and run.

Known limits: a part that needs a fourth babysit fix goes to Needs input, even when each fix was small; a rerun GitHub refuses is not tried again; the evidence fix is dropped whenever any Linear automation moves the part.
