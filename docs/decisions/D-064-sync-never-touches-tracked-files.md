# D-064 Sync never touches a tracked file in a worktree

Status: accepted 2026-11-29. Issue: MET-286. Amends D-040 (the role skill set in a worktree) and docs/LOOP.md "What an agent run sees".

On 2026-11-29 QA failed MET-281 (PR #137) four rounds in a row on its own setup. In the QA worktree, the role sync deleted the tracked `.claude/skills/code-review` and rewrote the tracked `.claude/settings.json`. It hid both with `git update-index --skip-worktree`. Three CLI tests failed with ENOENT, and `pnpm lint` failed on the settings file. CI on the same head was green. `git checkout HEAD -- .claude` did not restore the files, because git skips skip-worktree entries.

## The rule

- A worktree sync never deletes, rewrites or flags a file that the worktree tracks. It never sets `skip-worktree` or `assume-unchanged`.
- Sync skips each generated path that the worktree tracks. The run reads the committed copy.
- Sync clears a `skip-worktree` flag only on the paths an older sync flagged: a tracked file it generates, or a file in the folder of a skill a role can withhold. It puts the index copy back. Git never staged those edits, so nothing the agent could commit is lost. A flag on any other path stays.
- Sync writes only untracked files. The per-run exclude file keeps them out of the agent's commits.
- The run's own harness config goes to the untracked `.harnessd-run/` folder: `claude-settings.json`, `mcp.json`, `codex.toml` and `opencode.json`. Each adapter reads its file there first. So a committed `.mcp.json`, `.codex/config.toml` or `opencode.json` cannot remove the memory-only MCP list, the builder limits, the agent's `opencode_permission` or the skill denies.

## Withheld skills

A role that must not see a skill gets that through an untracked file or the harness's own config flag. The committed folder stays.

- Claude Code: `skillOverrides` set to `"off"` in `.harnessd-run/claude-settings.json`. The adapter passes it with `--settings`.
- Codex: one `[[skills.config]]` entry with `enabled = false` per skill in `.harnessd-run/codex.toml`. The adapter passes them as `-c skills.config=[...]`.
- OpenCode: `"deny"` under `permission.skill` in `.harnessd-run/opencode.json`, passed as `OPENCODE_CONFIG_CONTENT`. The denies come last and win over the agent's `opencode_permission`. OpenCode hides a denied skill.
- Hooks: Claude Code adds the hooks of every settings source and can only turn off all of them (`disableAllHooks`). So the run env sets the withheld skill's own off switch, `IMPECCABLE_HOOK_DISABLED=1` for impeccable. Every other hook stays.
- Sync removes a withheld skill folder only when no file in it is tracked. An earlier run in the same worktree generated such a folder.

Why: QA must check exactly the PR's code. A file on disk that differs from the PR, hidden from `git status`, makes checks fail for reasons that are not in the PR. It also makes builders work around the harness in the product code, as #137 did. The trade-off: a run reads a committed generated file as it is, so a tracked `AGENTS.md` or `.claude/settings.json` does not get the run's own variant. The harness flags give the same role scope without that edit.
