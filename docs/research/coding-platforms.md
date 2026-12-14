# Coding platforms: feature research

Researched on 2026-12-08 from each product's current official docs or site. Every row paraphrases the source. "Not found" means the page named in the row, or the doc index, did not describe the feature. It does not prove the product lacks it. Re-check before you rely on a row.

Products: OpenHands, T3 Code, Conductor, Codex (the app), Claude Code (the desktop app and CLI).

## Gap table

Legend: Yes = documented. Partly = documented with limits. Not found = not in the sources read.

| Feature | OpenHands | T3 Code | Conductor | Codex app | Claude Code |
|---|---|---|---|---|---|
| Diff view | Partly: git changes and diff API calls [1] | Partly: review the diff before commit [8] | Yes: diff viewer [10] | Yes: review pane with staged, unstaged, commit and base-branch views [14] | Yes: file-by-file diff view [4] |
| Live transcript | Not found | Not found | Not found | Not found | Partly: transcript view modes Normal, Thinking, Verbose [4] |
| Diff comments | Not found | Not found | Yes: comments in the diff viewer attach to the next prompt [11] | Yes: comment on a diff line, then send a follow-up [14] | Yes: line comments, submitted together [4] |
| Merge in app | Not found as an app step. PR automations exist [2] | Partly: commit, push and open a PR in one step. Merge not mentioned [8] | Yes: create the PR, merge and archive [10] | Not found. Review of existing PRs only [14] | Yes: Merge when ready turns on GitHub auto-merge, with CI status and Auto-fix [4] |
| File tree | Partly: file browsing in Agent Canvas [3] | Not found | Not found | Not found | Partly: a Files pane to view and edit files [4] |
| Preview | Partly: browser use and desktop or VS Code URLs for the sandbox [1] | Not found | Not found | Partly: a Browser page [15] | Yes: Browser pane runs your dev server [4] |
| Steering a running agent | Yes: send a message while the agent runs [5] | Not found | Partly: messages sent during a turn steer the running turn [11] | Not found | Yes: send a correction without stopping [4] |
| Cost | Yes: per-call cost and token metrics, plus org budgets [6] | Not found | Not found | Partly: plan and credit pages only [16] | Yes: `/usage` shows an estimated cost [7] |
| Sandboxes | Yes: Docker, Apptainer, API and cloud sandboxes [1] | Not found | Not found: workspaces isolate state, not permissions [10] | Yes: a sandbox limits files and network [17] | Partly: a sandboxed Bash tool exists. Not a Desktop feature [4] |
| Checkpoints | Partly: fork a conversation [1] | Not found | Not found | Not found | Yes: `/rewind` restores code, conversation or both [9] |

## harnessd today, for comparison

| Feature | harnessd |
|---|---|
| Diff view | No. Parked as MET-348. The PR on GitHub holds the diff. |
| Live transcript | Partly. The Logs view follows loop tool calls. The coordinator chat streams its own thread. |
| Diff comments | No. A reviewer agent posts GitHub review comments. |
| Merge in app | No button. The merge gate merges a PR by rule. |
| File tree | No. |
| Preview | Partly. QA starts the product and checks it, with no human view. |
| Steering a running agent | No. Pause stops runs. A Needs input question asks you. |
| Cost | Partly. The Team view shows a weighted token budget meter per run. No money figure. |
| Sandboxes | No. Each part runs in its own git worktree. |
| Checkpoints | No. Each part has its own branch and PR. |

## Sources

1. OpenHands docs index: https://docs.openhands.dev/llms.txt (git changes, git diff, sandbox, browser use and desktop pages listed there).
2. OpenHands issue to PR automation: https://docs.openhands.dev/openhands/usage/agent-canvas/prebuilt/issue-to-pr.md
3. OpenHands Agent Canvas overview: https://docs.openhands.dev/openhands/usage/agent-canvas/overview.md
4. Claude Code desktop: https://code.claude.com/docs/en/desktop
5. OpenHands, send a message while running: https://docs.openhands.dev/sdk/guides/convo-send-message-while-running.md
6. OpenHands metrics: https://docs.openhands.dev/sdk/guides/metrics.md
7. Claude Code costs: https://code.claude.com/docs/en/costs
8. T3 Code README: https://github.com/pingdotgg/t3code
9. Claude Code checkpointing: https://code.claude.com/docs/en/checkpointing
10. Conductor docs, "Your first workspace": https://www.conductor.build/llms-full.txt
11. Conductor docs, "Workflow" and API pages: https://www.conductor.build/llms-full.txt
12. Conductor site: https://www.conductor.build/docs
13. Codex docs index: https://learn.chatgpt.com/docs/llms.txt
14. Codex code review: https://learn.chatgpt.com/docs/code-review.md
15. Codex browser: https://learn.chatgpt.com/docs/browser.md
16. Codex pricing: https://learn.chatgpt.com/docs/pricing.md
17. Codex sandbox: https://learn.chatgpt.com/docs/sandboxing.md

## Caveats

- Conductor's llms-full.txt is about 355,000 characters. We read the first 200,000. Items marked "Not found" for Conductor may sit in the rest.
- The Claude Code desktop page is about 276,000 characters. We read the first 100,000.
- The T3 Code README was read through a summary. A third-party guide (https://flaviocopes.com/t3-code) also lists terminals, a file browser and checkpointing. We did not verify those from first-party docs, so the table says "Not found".
- The T3 Code project says it is early. Expect fast change.
