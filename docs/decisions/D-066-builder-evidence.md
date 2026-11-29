# D-066 A builder proves each Done-when item, and a PR with no proof goes back once before review

Status: accepted 2026-11-29. Fast loop step F2, part A. Amends D-039 (the ship step reads the report's Evidence section) and D-046 (a new send-back source, `evidence`). References D-014, D-049, D-060 and D-062.

A reviewer and QA run each cost a full agent run. When the builder's report gives no proof for a Done-when item, the reviewer or QA must find the proof itself, or sends the part back for it. That is one more round for a gap the daemon can see without an agent.

## The Evidence section

The part prompt tells the builder that its last message becomes the PR body. The message ends with an `## Evidence` section: one numbered entry per Done-when item of the part, in brief order, as `<n>. <item>: <proof>`. The proof is a command and its result, a screenshot path for a UI item, or a short note. The prompt lists the items with their numbers.

## The check

The check is lenient. A false miss costs a builder run, and it can turn a QA pass into a fail. When the check is not sure, it counts the item as present and the reviewer judges.

- **The section.** The ship step reads the report's first Evidence section. The heading is `## Evidence` at any level, `## Evidence (…)` or `## Evidence:`, or a bold `**Evidence**`, `**Evidence:**` or `**Evidence**:` line, in any case. The section ends at the next heading of the same or a higher level. A bold line ends at a level 1 or 2 heading. Lines in a code fence never end it, so `# tests 4` in a test log stays inside. A deeper sub-heading per item, such as `### 1. Works`, stays inside.
- **The entries.** An entry is a top-level numbered item (`1.` or `1)`), a bullet, a bold number (`**1.**`), a sub-heading or a table row under a header row. A nested sub-item is not an entry. A section with text and no entry counts each paragraph as one entry.
- **The match.** The k-th entry proves item k, so lazy numbering (`1.` on every line) works. An entry's own number proves that item too. An item whose text the section names counts as proved. Any other item is **missing**.

A part with no Done-when items gets no check. The ship step still commits, pushes and opens the PR; it only reports the missing items.

On a send-back the open PR keeps its body (D-039). So the ship step posts the run's Evidence section as one PR comment, but only when the check passes and the section differs from the last shipped one. A failed comment never fails the ship.

## One fix before review

When the check finds a missing item and the part's current `qaFeedback` has no evidence items yet:

- the loop puts one `<n>. <item>` line per missing item in `qaFeedback[part].evidence`. With no pending send-back it sets `source: "evidence"`, the PR url and the same lines as `failing`. A pending review or QA send-back keeps its findings, cases and hints, and gains the evidence items; it is never replaced;
- it posts one comment on the part that lists the items, moves the part to Ready and logs `<key>: PR has no evidence for <n> Done-when item(s), back for one fix`;
- it keeps the `shipped` record, so a later review can still find the PR. While the evidence items are set, the state check leaves a Ready part alone. When Linear moves the part to In Review or In Progress, the state check moves it back to Ready once, sets `reasserted` and logs `<key>: Linear moved it to <state> before its evidence fix; back to Ready`. A second move is a choice: the loop drops the fix, logs `<key>: moved to <state> again before its evidence fix; on to review`, and the part goes on as a shipped part;
- a review that starts deletes a `qaFeedback` entry that still holds evidence items, because the builder's run is over;
- the run counts no attempt, because it worked.

The next run is a send-back on the existing path (D-046): it resumes the builder's session when it can, else it starts cold. Its prompt lists the missing items and the whole numbered list to prove, after any review or QA items. Every resumed send-back prompt, from QA or the reviewer too, asks for the whole Evidence section again, because the check reads each run's own report.

When the run after that still misses an item, the loop does not send it back again. It logs `<key>: evidence still misses <n> Done-when item(s) after one fix, on to review` and the part goes to In Review. The reviewer then judges each unproven item (D-060).

`shipped[part].evidence` keeps the last Evidence section, so the reviewer and QA can read it. `qaFeedback.evidence` and `qaFeedback.reasserted` are additive optional keys; an old `loop.json` loads unchanged.

## The verify-app skill

harnessd ships a `verify-app` skill template in its pack, under `templates/verify-app/`. It has five sections: Launch, Doctor, Drive, Evidence and Cleanup. `harnessd init` never creates `<repo>/.harnessd/`, because that folder opts a repo in. It writes a first version only into a skills root the repo already has:

- `.harnessd/skills/verify-app/SKILL.md` when the repo has `.harnessd/`;
- else `.claude/skills/verify-app/` or `.agents/skills/verify-app/`, when that root exists;
- else it writes nothing and prints where the template goes.

A repo with a `verify-app` skill in any of the three roots keeps it, and a folder with no git is skipped. The owner edits the file for the app. It is not a pinned pack skill: init never updates it.

## Why

The owner wants one pass each from the reviewer and QA. A pass is cheap only when the PR already proves each item. The check is deterministic, so it needs no agent run and no coordinator decision. One fix bounds the cost: a builder that cannot prove an item after one try needs the reviewer's judgement, not a loop.

The trade-off: the check counts entries; it does not judge the proof, and its lenient match can count a weak entry. A weak proof still reaches review, and the reviewer blocks on an unproven item.
