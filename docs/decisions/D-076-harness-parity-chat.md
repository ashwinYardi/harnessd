# D-076 The coordinator chat has its harness's full toolset

Status: accepted 2026-12-01 by the owner. Issue: MET-335. Amends D-074 (Tool, Permission) and D-059 for the chat only.

## Context

The owner, 2026-12-01: harnessd's number one goal is that using a harness through harnessd matches using it directly, with every tool, feature and capability.

D-074 launched the chat on Claude Code with `--tools Read,Grep,Glob,Bash`, the edit tools disallowed and `--allowedTools 'Bash(harnessd ctl:*)'`. In use, the chat refused web research, file writes, subagents and skills, and answered "I cannot do it" to most owner requests. When `ctl create` broke (MET-334), the chat had no way to file even the fix.

## Decision

**Toolset.** A chat task is not read-only. On Claude Code it gets no `--tools`, `--disallowedTools` or `--allowedTools` limit. It has the same tools as a builder: edit and write, any shell command and git, web search and fetch, subagents, skills and MCP tools from the repo's settings.

**Approval.** The chat uses the daemon's `--permission-mode` (and `--dangerously-skip-permissions` when set), the same as a builder run. A headless session cannot prompt, so without an approval mode its edit and shell tools would be denied.

**Repo edits.** Owner decision: the chat edits repo files and runs git directly, like a Claude Code session. It works in the owner's checkout (D-074). The prompt asks it to prefer filing an issue for code the team should build, review and QA, never to push to main, and never to merge a PR the owner has not asked it to merge. D-011 protected paths still need human review.

**What stays.**
- The D-031 isolation flags. The chat reads the repo's project settings, skills and `.mcp.json`, not the owner's `~/.claude`. Whether the chat should load the owner's own settings is part of MET-335.
- One session per repo, history, compaction and the routes from D-074.
- `harnessd ctl` as the way to change the board and the loop.

**Harness list.** Claude Code is still the only chat harness. Codex and OpenCode answer 409 `harness_unsupported` until MET-335 builds their chat with their full toolset. The old reason, that they cannot be limited to `harnessd ctl`, no longer applies.

## Consequences

- The chat can do what the owner asks: research, docs, small fixes, filing and managing issues.
- A chat edit skips review and QA. That is the owner's choice for parity. Code that ships through the loop still goes through the D-013 merge gate.
- Loop grill, plan, review and QA runs keep their D-059 read-only limits. This record changes the chat only.
