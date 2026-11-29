# D-068 The coordinator triages every failure and acts on its class

Status: accepted 2026-11-29. Fast loop step F3, part A. Issue: MET-287. Amends D-048 (a harness failure counts no attempt while another harness can retry it), D-014 (an outside error counts no attempt) and D-062 (a failed QA verdict also goes to a coordinator run). Uses the `triage`, `fix` and `notice` messages of D-065. D-011, D-041, D-052 and D-054 to D-056 do not change.

A failed QA round went straight back to the builder, whatever the cause. A broken QA checkout, a port in use, a flaky test or a stalled harness each cost one builder run and one QA failure, and two of them sent the parent to Needs input. On 2026-11-28, MET-283 went to Needs input after two stalls, although a third harness could still run it. The builder cannot fix a fault that is not in the code.

## The triage run

A `changes_requested` QA verdict with cases takes one read-only coordinator run before it is saved, as a blocking review does (D-062). The run gets:

- each failing case with its `repro`, `expected` and `actual`;
- the PR's CI at the head QA judged (`gh pr view`), with its overall state;
- the same commands on the same head: each case's commands (the daemon case T1's command, or each backticked command of an agent case's repro) run on a fresh checkout of the PR head QA judged, after `qa.setup_command`, within 10 minutes. They run only when CI passed at that head, and only in that checkout, with a minimal env (`PATH`, `LANG`, `CI=1`, and `HOME` set to a new empty temp folder that is removed afterwards; no token and never the daemon's HOME). The checkout is removed afterwards. CI read at another head than the judged one is `unknown`.

The reply is strict JSON: one entry per case id with a class (`code`, `setup`, `flaky`, `harness`, `external` or `d011`) and its evidence, an optional `permanent` flag for an outside error, and an `escalation` (a D-011 trigger, a question, options and a recommendation) for `d011`. An unusable reply, a failed run or no coordinator harness makes every case `code`, which is the send-back QA asked for.

## The rules

The code applies these after the reply, and they win:

- A case is `setup` only when CI passed at that head and its commands pass on the fresh checkout of the same head. Then it is `setup` whatever the coordinator said. A `setup` claim whose commands fail there, or that has no rerun (no command, or CI did not pass), is `code`. A pass on the base branch proves nothing: a command that passes on base and fails on the PR is a regression.
- A `setup` case that fails again at the same head is `code`: `<key>: setup case <id> (<item>) failed again at <head7> after a fresh rerun, treated as code`.
- A `flaky` case that fails again at the same head, on the same item, is `code`. The `flaky` and `setup` records are per case, whatever class decided the part. Nothing is filed; the loop logs `<key>: flaky case <id> (<item>) failed again at <head7>, treated as code; nothing filed`.
- A `d011` class with no valid escalation is `code`.

One class decides the part's action, in this order: `code`, `d011`, `setup`, `flaky`, `harness`, `external`.

| Class | Action |
|---|---|
| code | The builder gets a `fix` with only the open code cases (`qaFeedback.cases`). `reviewedHeads.cases` keeps every case, so the re-QA checks them all again. The QA failure counts as before. |
| setup | QA runs again on a fresh worktree (QA never keeps a checkout, D-041), at most once per case and head. No QA failure counts and the round is not judged. |
| flaky | QA runs again once per case and head, not judged. `loop.json` keeps `triage.flaky[part] = { head, items }`. |
| harness | QA runs again on the next harness (the D-048 switch on the QA issue). No QA failure counts. |
| external | The QA issue waits: `triage.backoff[issue]` starts at 15 minutes, doubles each time and stops at 2 hours. A `permanent` error also pauses intake (no new parent is split) with one `notice`, once per error signature such as `linear:401`. The pause has no end time; while it holds, the same signature never pauses or notifies again. When a pause ends, `triage.pausedSignatures` keeps its signatures for 24 hours: the same signature within that time pauses again with one line, `intake paused again: <signature> within 24 h of the last pause, no new notice`, and sends no notice. After 24 hours it is new again. Every 10 minutes the loop probes each failing service with one cheap read (Linear: `viewer`; GitHub: repo view). When every probe answers, the pause ends with one line, `intake resumed: <services> answered`; a failing probe sends nothing. An ok part run also ends it. So the pause needs no human once the service recovers. At most 6 `external` verdicts per head; the sixth moves QA and the parent to Needs input with one notice (`QA external 6 times at <head7>`). No QA failure counts and no D-052 round. |
| d011 | The parent and QA move to Needs input with one comment (trigger, question, options, recommendation) and one notice. |

**Every retry class has a hard bound.** A `setup` or `flaky` verdict makes the round not judged (`notJudged: "triage"`), so it counts in the D-052 not-judged count. A `harness` verdict is bounded by the D-048 switch, and an `external` verdict by its own 6 tries per head with the doubling backoff, so neither adds a D-052 round. That count now lives in `loop.json` (`qaNotJudged[part] = { head, count, reasons }`), so a restart keeps the bound. A second not-judged round at the same head moves QA and the parent to Needs input with one notice (`QA not judged twice`), and no QA failure counts. `triage.externalTries[part] = { head, count }` counts the external tries. A second `setup` or `flaky` verdict for the same case and head is `code` before that. A `code` or `d011` class clears the records. An honest stop beats an endless loop.

Triage never records an approval and never turns a fail into a pass. Every class but `code` runs QA again; only QA and the reviewer pass a PR.

## Run failures

A part run that fails is triaged from its result, with no coordinator run:

- **harness**: a stall, a timeout, a sign-in failure or another adapter error (the D-048 switch rule). While `harnessSwitch[issue].tries`, the harness failures in a row, is below the number of usable harnesses, the failure counts no attempt. That number counts a harness that failed sign-in on this issue, so a sign-in failure counts no attempt while another harness can still retry. The coordinator's triage run switches on its own key, `<part id>:coordinator`, never on the builder part's. When each usable harness has failed once in a row, the next failure counts an attempt as before, so a part that fails everywhere still reaches Needs input after `MAX_RUN_ATTEMPTS`. An ok run clears the streak.
- **external**: a Linear, GitHub or network error in the run or the ship step, for example `push failed: fetch failed`. It counts no attempt and the part waits out its backoff. An HTTP 401 or 403, bad credentials or a plan limit is permanent and pauses intake as above, once per error signature.
- **code**: anything else, such as a turn cap or `no changes`. The D-014 rule does not change.

## Records

Each decision is one Linear comment on the part: the `triage` message (D-065) as readable text, with the class, the evidence and the action. `loop.json` gains the optional key `triage` (`flaky`, `setup`, `backoff`, `intakePause` with `signatures` and `probedAt`, `pausedSignatures`, `externalTries`; `reruns` only loads from old files), `harnessSwitch` entries gain `tries`, a pending QA review keeps `fixCases`, and the top-level `qaNotJudged` keeps the D-052 count. An old file loads unchanged. Notices gain the kind `notice`, a stop that needs no human.

## Why

The owner's rule: only a D-011 trigger reaches the owner as `escalate`, and every other stop is a `notice` that needs no human. A builder run is the wrong fix for a fault outside the code. The fresh-rerun rule is deterministic, so it needs no trust in the model, and it never hides a regression. The trade-off: one more coordinator run and one fresh head checkout per failed QA verdict with green CI. The setup and flaky reruns are each bounded to one per case and head, every not-code class to one not-judged round per head (D-052), and the harness streak to the number of harnesses.

Known limits: the triage comment is best effort and is not replayed after a restart; the QA review posted on GitHub keeps its own verdict text; a part whose runs fail on every harness still reaches Needs input by D-014, since no other harness can retry it.
