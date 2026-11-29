# D-065 A builder proves each Done-when item, and a PR with no proof goes back once before review

Status: accepted 2026-11-29. Fast loop step F2, part A. Amends D-039 (the ship step reads the report's Evidence section) and D-046 (a new send-back source, `evidence`). References D-014, D-049, D-060 and D-062.

A reviewer and QA run each cost a full agent run. When the builder's report gives no proof for a Done-when item, the reviewer or QA must find the proof itself, or sends the part back for it. That is one more round for a gap the daemon can see without an agent.

## The Evidence section

The part prompt tells the builder that its last message becomes the PR body. The message ends with an `## Evidence` section: one numbered entry per Done-when item of the part, in brief order, as `<n>. <item>: <proof>`. The proof is a command and its result, a screenshot path for a UI item, or a short note. The prompt lists the items with their numbers.

## The check

The ship step reads the report's first Evidence section: a `#`-level `Evidence` heading or a bold `**Evidence**` line, up to the next heading. Entry `n.` (or `n)`, with an optional bullet) proves item n when it has text after its number. Any other item is **missing**. A part with no Done-when items gets no check. The ship step still commits, pushes and opens the PR; it only reports the missing items.

On a send-back the open PR keeps its body (D-039). So the ship step posts the run's Evidence section as one PR comment. A failed comment never fails the ship.

## One fix before review

When the check finds a missing item and the part's current `qaFeedback` is not an evidence send-back:

- the loop sets `qaFeedback[part]` to `source: "evidence"`, the PR url and one `failing` line per missing item, `<n>. <item>`;
- it posts one comment on the part that lists the items, moves the part to Ready and logs `<key>: PR has no evidence for <n> Done-when item(s), back for one fix`;
- it records no `shipped` entry, so the state repair never moves the part to In Review, and no review or QA starts;
- the run counts no attempt, because it worked.

The next run is a send-back on the existing path (D-046): it resumes the builder's session when it can, else it starts cold. Its prompt lists the missing items and the whole numbered list to prove. Every resumed send-back prompt, from QA or the reviewer too, asks for the whole Evidence section again, because the check reads each run's own report.

When the run after that still misses an item, the loop does not send it back again. It logs `<key>: evidence still misses <n> Done-when item(s) after one fix, on to review` and the part goes to In Review. The reviewer then judges each unproven item (D-060).

`shipped[part].evidence` keeps the last Evidence section, so the reviewer and QA can read it. It is an additive optional key; an old `loop.json` loads unchanged.

## The verify-app skill

harnessd ships a `verify-app` skill template in its pack, under `templates/verify-app/`. It has five sections: Launch, Doctor, Drive, Evidence and Cleanup. `harnessd init` writes a first version to `<repo>/.harnessd/skills/verify-app/SKILL.md` when the workspace is a git repo and has no `verify-app` skill in `.harnessd/skills/` or `.claude/skills/`. The owner edits it for the app. It is not a pinned pack skill: init never updates it.

## Why

The owner wants one pass each from the reviewer and QA. A pass is cheap only when the PR already proves each item. The check is deterministic, so it needs no agent run and no coordinator decision. One fix bounds the cost: a builder that cannot prove an item after one try needs the reviewer's judgement, not a loop.

The trade-off: the check counts entries; it does not judge the proof. A weak proof still reaches review, and the reviewer blocks on an unproven item.
