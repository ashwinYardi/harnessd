# D-094 Reviewer turn cap S 30 and M 60, and one doubled-cap retry for a turn-capped review

Status: accepted 2026-12-06. Issue: MET-429, part of MET-426. Amends D-045 (role turn caps)
and the reviewer caps in D-060 (15 and 30), and refines D-052 for turn-capped reviews only.
References D-043, D-048, D-062 and D-092.

## The new caps

The reviewer cap is **S 30 and M 60** by the part's size, up from S 15 and M 30. A missing or
unknown size counts as M, so it gets 60. The cap stays in code: `REVIEWER_MAX_TURNS` in
`coordinator/dispatch.ts`, answered by `maxTurns("reviewer", size, limits)`. No config key is
added, and the QA (S 40, M 80) and coordinator (50) caps do not move.

## Why the old caps were too low

On 2026-12-06 the Codex reviewer hit the S cap of 15 twice on PR #212 (MET-421), a 3-file PR.
The part went to Needs input and the coordinator reviewed it by hand. The same day an M review
used 17 of 30 turns, so a cap of 30 leaves little room for one more file or one more round of
reading. The run was not stuck: the cap was smaller than a real review of this repo.

## One doubled-cap retry

A review that ends not judged with reason `turn_cap` at the base cap does **not** join the D-052
not-judged count, and it counts neither `reviewRunFailures` nor `reviewFailures`. Instead it
re-queues the same part and PR head, and the loop logs exactly:

`<key>: review hit its turn cap (<n> turns), retrying once at <2n>`

The retry is a re-queue, not a second run inside the same review round. The next review dispatch
of that part and head passes double the base cap: **S 60, M 120**. A re-queue keeps run-slot
admission (D-092), the part's size time budget, usage accounting (D-043) and the D-048 harness
rules. A run inside the same round would hold the slot and could pass the round's time budget.

When the doubled-cap run is also turn-capped, the review escalates through the existing
not-judged escalation to Needs input. The reasons list both caps, for example
`turn cap (30 turns); turn cap (60 turns)`, and no review failure is counted. The one parent
comment, the two moves and the one notice are the D-052 ones.

When the doubled-cap run ends not judged for another reason (timeout, stall or `not_json`), it
is the **first** entry in the D-052 not-judged count, because the base-cap run never joined it.
Starting the retry also clears any earlier not-judged count for that head, so a timeout before
the turn cap does not carry into the doubled run. A later not-judged run on that head then
escalates as D-052 says. The retry happens at most once
per part and head. After it, a turn-capped run on that head still uses the doubled cap and counts
as a normal not-judged run. A judged verdict, a new head or an escalation clears the marker, so a
new head goes back to the base cap.

## The in-memory marker

The doubled-cap marker lives in memory next to `reviewNotJudgedRuns`, keyed by part id and PR
head. It is not in `loop.json`, and no public API changes. A restart loses it, which costs at most
one extra base-cap review.

It clears at the same points as the not-judged count: a judged verdict (approve or
changes_requested), a new PR head, an escalation, a part that reaches Done (including a part
reviewed through the QA backfill with no shipped or split record), and the test reset helper.
The D-052 rule for timeout, stall and `not_json` at the base cap is unchanged: two not-judged
runs in a row on one head go to Needs input.

## What does not change

- **Harness (D-048).** A turn cap does not switch harness, so the doubled retry runs on the same
  harness unless a hold or an availability check removes it as usual.
- **Counts (D-062).** A capped run counts no review run failure and no review round; the round
  cap is untouched.
- **Slots, time and usage (D-092, D-043).** The retry still needs the Project slot and a run slot,
  still uses the part's size time budget, and its tokens go into the parent's weighted budget as
  usual.
- **Budgets.** The token and time budgets do not change.

## Budget check

At about 9.4k weighted tokens a turn, 60 turns is about 0.56M and 120 turns about 1.1M. Both fit
the S 3M and M 6M token budgets next to a build and QA. The size time budget (S 30 minutes,
M 2 hours) still applies to each run; a doubled run that runs out of time ends as a timeout,
which D-052 treats as not judged.

## Tests and docs

- `coordinator/dispatch.test.ts`: reviewer S 30, M 60, and a missing or unknown size gives 60.
- `coordinator/review-round.test.ts`: a base-cap `turn_cap` re-queues with no count and no
  failure; the next dispatch on the same head passes 2x the cap; a second capped run escalates
  with both reasons and no review failure; a new head resets to the base cap; a doubled-cap
  timeout is the first D-052 entry; a timeout plus a timeout still escalates; a backfill part
  at Done clears the marker, with and without a split record.
- `coordinator/review.test.ts`: a timeout before the base-cap turn cap does not carry into the
  doubled run, which re-queues as the first entry of a fresh D-052 count.
- `docs/CONFIG.md` "Turn caps and tool output" gives the new role caps, the one doubled retry and
  a turn-capped QA run as not judged.
