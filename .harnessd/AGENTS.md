# Agent instructions for this repo

- **Reading by role.** The coordinator (grill, plan) reads `docs/SPEC.md` and every decision record in `docs/decisions/`. A builder or QA run reads only its brief and the decision records the brief names by ID. It reads another record only when the brief or the code points to it.
- If a change contradicts a decision, add a new decision record (D-044). Don't silently diverge.
- **Coordinator runs are read-only.** The coordinator plans and decides; it never edits code, commits or pushes, and sends a failed QA or review back to the part's builder (D-046, D-059).
- Work only on Linear issues in **Ready** (team Meta Harness, project harnessd). One issue = one branch = one small PR. Put `MET-<n>` in the PR title.
- Harness integration goes through CLIs only (D-002). Never add a vendor SDK.
- UI: keyboard-first and fast to scan, with craft and character: teammates with identity, purposeful motion, depth and delight (D-072). The Studio prototype in docs/design/studio/ is the visual bar for every screen (D-075). No emoji, filler copy, gradient text or glass.
- Every PR has tests or a clear reason why not. CI must be green.
- **Builder runs.** harnessd commits, pushes and opens the PR after your run. Do not run `git commit`, `git push` or `gh pr create`.
- Don't touch protected paths without human review: auth, payments, secrets, release config, merge-gate config.
- Reports: one line of result, at most 3 bullets.

## QA
- QA checks the result, not only the diff. Run the tests, then check each "Done when" item and each item of the build plan.
- **Check UI and API changes in the app the daemon started.** harnessd starts the app from the repo's `[qa]` table: the demo server for a frontend part, a sandbox daemon for a backend part. For a web review it gives you `qa-browser` and `HARNESSD_QA_BROWSER`; use the url the QA prompt names, and check the changed screens at 1280x800 and 390x844.
- Never try a browser launch more than once. If it fails, stop and report it.
- **Never restart the main harnessd service during QA.** It runs the loop, and QA runs inside that loop. After the merge, the main service updates itself (MET-63). Until then, a human pulls, builds and restarts it.
- Put screenshots and the checked items in the PR comment. harnessd starts the app for the round and stops its process tree at teardown, so there is no side daemon to stop or temp folder to delete.

## What goes in this public repo
This repo is public. Every file in it must be one of these:
- Original code, docs or assets made for harnessd.
- Code or assets from a source made for reuse (for example shadcn/ui, an MIT library, or Simple Icons). Note the source and license in the file and in a notices file.

Never commit these:
- Code, assets, copy or screenshots copied from another product.
- Secrets: keys, tokens, webhook URLs or passwords.
- Personal data, such as names, emails or account ids, outside the git author fields.
- Local paths from your machine, or links to agent sessions.

## Skills (vendored in .claude/skills, see VENDORED.md)
- **Coordinator: before you grill an issue,** read and follow `.claude/skills/grill-with-docs/SKILL.md` and the two skills it names. Run it on autopilot: answer each question yourself from the spec, decisions, code and vault. Ask the human only for a D-011 trigger. Write new terms to `GLOSSARY.md` and new precedent as a decision record.
- **Builder: write code test-first** with `.claude/skills/tdd/`. Use `diagnosing-bugs` for a bug, and `codebase-design` before a new module.
- **Reviewer: before you approve a PR,** run `.claude/skills/code-review/` on the diff.
- **Frontend: for any UI work,** use `.claude/skills/impeccable/` for real, never in a degraded mode without saying so in the PR. Read PRODUCT.md and DESIGN.md first, and read `impeccable/reference/craft-floor.md` before every UI edit.
  - Plan with `/impeccable shape`. Before the PR, run `/impeccable critique` and `/impeccable audit`, then `/impeccable polish`.
  - The design hook in `.claude/settings.json` scans each UI file you edit, and runs a deep pass when you stop. Fix its findings; do not silence them.
  - Ask the `impeccable-finish-reviewer` agent to review the finished UI, and `impeccable-motion-reviewer` for motion. Apply their material fixes.
  - CI runs `impeccable detect` on `packages/ui/app/src`. A finding fails CI. Run it locally with `pnpm design:detect`, and use that command as a Verify command.
  - Follow the UX rules in PRODUCT.md.

## Agent skills

### Issue tracker

Linear, team MET, project harnessd. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the root, decisions in `docs/decisions/`. See `docs/agents/domain.md`.
