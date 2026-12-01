# D-077 The coordinator chat runs on every harness with its full toolset

Status: accepted 2026-12-01. Issue: MET-335 (part 1: MET-342). Amends D-076, D-074 and D-059 for the chat only.

## Context

D-076 gave the chat the full toolset on Claude Code. Codex and OpenCode still answered 409 `harness_unsupported`. Harness parity (MET-335) needs the chat to match each harness used directly.

## Decision

**(a) Codex and OpenCode chat.** The chat runs on Claude Code, Codex and OpenCode. A chat task is never read-only on any harness. It has the full toolset and an approval mode, so a headless turn never stops on a prompt.

- Codex, new session (base: D-032):
  `codex exec --json --ignore-user-config --ignore-rules --dangerously-bypass-hook-trust --sandbox danger-full-access -c approval_policy="never" [--model <m>] -- <prompt>`.
- Codex, later turn (D-046):
  `codex exec resume <id> --json --ignore-user-config --ignore-rules --dangerously-bypass-hook-trust -c sandbox_mode="danger-full-access" -c approval_policy="never" -- <prompt>`.
- OpenCode, new session (base: D-036):
  `opencode run --format json --standalone --auto [-m <model>] -- <prompt>`. A later turn adds `--session <id>`.
- OpenCode keeps the D-038 allow table from the repo's synced config, with `git push` denied as for a builder. Each turn gets a new temp `OPENCODE_CONFIG_DIR`. It gets no D-059 inline deny in `OPENCODE_CONFIG_CONTENT`.
- Both keep the `tool_output_token_limit` cap (D-045) and the synced MCP servers.
- The chat runs in the owner's checkout with no worktree sync (D-074). The per-repo `harnessd` shim stays first on PATH. Codex has full access and network, so `harnessd ctl` reaches the loopback API.
- A harness with no chat mode still answers 409 `harness_unsupported`. No usable harness is still 409 `no_harness`.

**(b) Config keys.** `[agents.<name>]` gains optional `effort` (a string) and `skills` (a list of skill names that narrows the role's skill set). `[harnesses.<id>]` gains optional `model` and `effort` as the harness default.

**(c) Live models.** `GET /api/harnesses/:id/models` lists the models from each CLI:
- Codex: a one-shot `codex app-server` `model/list` call over stdin.
- Claude Code: the CLI's own model listing, or the model ids the installed CLI accepts.
- A one-shot query is still a CLI call (D-002). harnessd adds no SDK and calls no vendor HTTP API.

**(d) Effort.** Each adapter's capabilities give its effort list.
- Claude Code passes `--effort <level>`.
- Codex passes `-c model_reasoning_effort=<level>`.
- OpenCode keeps its `#variant` suffix on the model (D-036).

**(e) Loop runs.** D-059 still holds for every loop coordinator run: grill, plan, review decision and triage stay read-only on each harness. Builder runs already have the full toolset. Coordinator, reviewer and QA loop runs stay read-only by design.

**(f) Isolation.** The owner's `~/.claude` settings, user MCP servers and user skills stay unloaded (D-031). Each CLI still skips the owner's own config. Parity comes from the repo's project settings, skills and MCP file.

**(g) Gaps.** A chat with any teammate and image upload in the chat are not built. Each has a follow-up issue.

## Consequences

- The owner picks the coordinator's harness, and the chat works on it.
- A chat on Codex or OpenCode can edit files and run git in the owner's checkout, as on Claude Code (D-076). The chat prompt rules from D-076 apply.
- Parts (b), (c) and (d) ship in MET-335 part 2. Part (a) ships in part 1.

Code: `packages/daemon/src/coordinator/chat.ts`, `packages/daemon/src/adapters/codex.ts`, `packages/daemon/src/adapters/opencode.ts`.
