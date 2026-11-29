# D-068 The coordinator triages every failure and acts on its class

Status: accepted 2026-11-29. Fast loop step F3, part A. Issue: MET-287. Amends D-048 (a harness failure counts no attempt while another harness can retry it), D-014 (an outside error counts no attempt) and D-062 (a failed QA verdict also goes to a coordinator run). Uses the `triage`, `fix` and `notice` messages of D-065. D-011, D-041, D-052 and D-054 to D-056 do not change.

A failed QA round went straight back to the builder, whatever the cause. A broken QA checkout, a port in use, a flaky test or a stalled harness each cost one builder run and one QA failure, and two of them sent the parent to Needs input. On 2026-11-28, MET-283 went to Needs input after two stalls, although a third harness could still run it. The builder cannot fix a fault that is not in the code.

## The triage run

A `changes_requested` QA verdict with cases takes one read-only coordinator run before it is saved, as a blocking review does (D-062). The run gets:

- each failing case with its `repro`, `expected` and `actual`;
- the PR's CI at the head QA judged (`gh pr view`), with its overall state;
- the same commands on the base branch: each case's commands (the daemon case T1's command, or each backticked command of an agent case's repro) run on a fresh detached checkout of `origin/<base>`, after `qa.setup_command`, within 10 minutes. The checkout is removed afterwards.

The reply is strict JSON: one entry per case id with a class (`code`, `setup`, `flaky`, `harness`, `external` or `d011`) and its evidence, an optional `permanent` flag for an outside error, and an `escalation` (a D-011 trigger, a question, options and a recommendation) for `d011`. An unusable reply, a failed run or no coordinator harness makes every case `code`, which is the send-back QA asked for.

## The rules

The code applies these after the reply, and they win:

- A case that fails in QA but whose commands pass on CI at that head and on the base branch is `setup`, never `code`. A case with no command (a functional step) has no base result, so the rule does not apply to it.
- A `flaky` case that fails again at the same head, on the same item, is `code`. Nothing is filed; the loop logs `<key>: flaky case <id> (<item>) failed again at <head7>, treated as code; nothing filed`.
- A `d011` class with no valid escalation is `code`.

One class decides the part's action, in this order: `code`, `d011`, `setup`, `flaky`, `harness`, `external`.

| Class | Action |
|---|---|
| code | The builder gets a `fix` with only the open code cases (`qaFeedback.cases`). `reviewedHeads.cases` keeps every case, so the re-QA checks them all again. The QA failure counts as before. |
| setup | QA runs again on a fresh worktree (QA never keeps a checkout, D-041). No QA failure counts and the round is not judged: the review becomes a setup error, so the settle re-queues QA. |
| flaky | QA runs again once, not judged. `loop.json` keeps `triage.flaky[part] = { head, items }`. |
| harness | QA runs again on the next harness (the D-048 switch on the QA issue). No QA failure counts. |
| external | The QA issue waits: `triage.backoff[issue]` starts at 15 minutes, doubles each time and stops at 2 hours. A `permanent` error also pauses intake (no new parent is split) for one hour, once, with one `notice`. No QA failure counts. |
| d011 | The parent and QA move to Needs input with one comment (trigger, question, options, recommendation) and one notice. |

**At most once per head.** `triage.reruns[part] = { head, count }` counts the not-code reruns at one head. The first one runs at once. The second one at the same head puts the QA issue on the backoff above and sends one `notice` (`QA <class> twice at <head7>`); later ones keep the doubling backoff. A new head starts at once again. None of this moves an issue to Needs input or counts a QA failure, and the D-052 not-judged count does not change. A `code` or `d011` class clears the count.

Triage never records an approval and never turns a fail into a pass. Every class but `code` runs QA again; only QA and the reviewer pass a PR.

## Run failures

A part run that fails is triaged from its result, with no coordinator run:

- **harness**: a stall, a timeout, a sign-in failure or another adapter error (the D-048 switch rule). While `harnessSwitch[issue].tries`, the harness failures in a row, is below the number of usable harnesses, the failure counts no attempt. When each usable harness has failed once in a row, the next failure counts an attempt as before, so a part that fails everywhere still reaches Needs input after `MAX_RUN_ATTEMPTS`. An ok run clears the streak.
- **external**: a Linear, GitHub or network error in the run or the ship step, for example `push failed: fetch failed`. It counts no attempt and the part waits out its backoff. An HTTP 401 or 403, bad credentials or a plan limit is permanent and pauses intake as above.
- **code**: anything else, such as a turn cap or `no changes`. The D-014 rule does not change.

## Records

Each decision is one Linear comment on the part: the `triage` message (D-065) as readable text, with the class, the evidence and the action. `loop.json` gains the optional key `triage` (`flaky`, `reruns`, `backoff`, `intakePause`), `harnessSwitch` entries gain `tries`, and a pending QA review keeps `fixCases`. An old file loads unchanged. Notices gain the kind `notice`, a stop that needs no human.

## Why

The owner's rule: only a D-011 trigger reaches the owner as `escalate`, and every other stop is a `notice` that needs no human. A builder run is the wrong fix for a fault outside the code. The CI-and-base rule is deterministic, so it needs no trust in the model. The trade-off: one more coordinator run and one base checkout per failed QA verdict. The setup rerun and the flaky rerun are each bounded to one per head, and the harness streak is bounded by the number of harnesses.

Known limits: the triage comment is best effort and is not replayed after a restart; the QA review posted on GitHub keeps its own verdict text; a part whose runs fail on every harness still reaches Needs input by D-014, since no other harness can retry it.
