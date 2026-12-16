# D-109 The architect plans each part as an exact build plan

Status: accepted 2026-12-16. Issue: MET-73. Amends D-049 (the brief and the plan check), D-101 (the kind list) and D-103 (the grill and plan stage roles). Follows D-108.

## Decision

### The architect kind

- `architect` is a new kind. An architect run grills and plans. It reads and does not edit, like a coordinator run.
- Grill and plan use the first agent of kind `architect`, in the D-101 name order. With no such agent they use the coordinator agent, as before. A grill or plan stage `role` still wins.
- The grill and plan stages keep kind `coordinator` in the workflow schema, so stored versions stay valid. Their `role` may name a role of kind `architect` or `coordinator`.
- The coordinator keeps the review decision, triage, babysit, the merge gate and the chat. It only coordinates.
- The architect is not a preset role. A new Project gets `[roles.architect]` with kind `architect` and the coordinator's skills, and `[agents.architect]` on `claude-code` with model `opus` and effort `high`. An existing config gets no architect, so it keeps today's behaviour.
- The architect uses the coordinator harness order and turn cap. Metrics count its runs as coordinator runs.

### The build plan

- Each part has a build plan. It names the files to change, the signatures to add or change, the logic steps, the tests to write first, the commands that verify the part, and what not to touch.
- The plan JSON gets three lists: `signatures`, `tests` and `doNotTouch`. The plan check (`empty_field`) needs `signatures` (it may be empty), `tests` (empty only for a docs-only part) and a non-empty `doNotTouch`.
- The part body adds **Signatures** after **Files**, **Tests first** after **Steps**, and **Do not touch** after **Out of scope**. They join the D-049 brief sections.
- `loop.json` keeps each part's plan in `partPlans`, by part id: the plan, the covered Done-when text, the grill calls, the plan version and the re-plan count. The split writes it. It goes when the parent's split record goes.
- Linear gets each plan version once: the part body at the split, and the new body after a re-plan.
- Before a builder run, harnessd writes the stored plan to `.harnessd/plan.md` in the part worktree. The run's excludes file lists it, so it never goes into the PR. A repo that tracks that path keeps its own file.

### Builder rules

The builder prompt holds these rules after the brief:

- Follow the plan exactly. Change only the files in Files. Add each entry of Signatures as written.
- Write each test in Tests first before its code.
- Do not redesign. Do not add a file, a feature or a refactor that the plan does not name.
- Do not change anything in Do not touch.
- When the plan is wrong or unclear, stop and do not guess. Start the final report with `plan wrong: <reason>`.

### A wrong plan goes back to the architect

- A builder report that starts with `plan wrong:` ships nothing. harnessd discards the worktree, comments on the part and moves it to Ready. It counts no run attempt.
- On the next dispatch, the architect re-plans that one part. The prompt holds the parent issue, every part's stored plan and the builder's reason. The reply has one part. The plan check runs on the whole plan with the new part. A bad reply gets one retry, then the part moves to Needs input.
- A good re-plan keeps the part's role and level, updates the part body and the stored plan, and posts one comment. The next dispatch builds from the new plan.
- A part gets at most 2 re-plans. The next `plan wrong:` report moves the part to Needs input.
- A part with no stored plan, such as a part split before this change, moves to Needs input on `plan wrong:`.

### QA checks the plan

- QA of a part whose body has **Do not touch** gets one more item, `Plan`, before `Verify`. `Plan` passes only when the change keeps to the plan: it edits only the Files (or a file with a `Scope:` line), adds each Signature, has each Tests-first test, and leaves each Do-not-touch entry unchanged.
- The QA prompt holds the part body, so it holds the plan.

### Prompt rules

- The grill, plan and re-plan prompts send a one-line index of every decision record. They inline only the records the issue names and the records those amend or are amended by. The prompt says: "Read any other record by its path before you rely on it."
- Prompt data comes first: spec, decision index, inlined records, glossary, issue and grill calls. The rules follow. The reply JSON shape is the last block.
- The builder prompt says that the plan and the prompt win over AGENTS.md, CLAUDE.md and skills. The builder changes only the files in Files. It may add a test helper, a fixture or docs with a `Scope:` line.
- The builder must not delete, skip or weaken an existing test. It changes an existing test only when the plan names it. It does not hard-code values to pass a test.
- The builder stops with `plan wrong: <reason>` when the plan is wrong or unclear. It stops with `blocked: <reason>` when the environment fails. Each marker starts its own line. `plan wrong:` wins when both are present.
- The reviewer of a part with a plan treats design points the plan sets as nits. A finding that asks the builder to break the plan becomes `plan wrong:` on a review send-back.
- The plan asks each `tests` entry to name its inputs and the expected value or error.
- The QA prompt has no Memory section and no grill calls. It lists Done-when items and Verify commands once.

## Why

A strong model plans and a cheap model builds. A cheap builder makes poor design choices, so the plan must leave none. A builder that finds a wrong plan must not guess: the planner fixes the plan. QA must check that the build kept to the plan, not only the Done-when items.

## Amends

D-049: the brief has three more sections, and the plan check three more fields. D-101: the kinds are `builder`, `reviewer`, `qa`, `advisor`, `architect` and `coordinator`. D-103: a grill or plan stage role may be kind `architect`.

## Later phases

QA as a workflow stage, one builder per issue, sibling issues in place of parts, builder presets and spend per role (MET-52) are not built here.
