# D-083 Reasoning events and tool kinds

Status: accepted 2026-12-01. Issue: MET-372, built in MET-379. Amends D-036.

The coordinator chat shows a live activity view: reasoning, labelled tool steps, a plan and subagents. The adapters must hand the daemon that data in one shape for every harness.

## Amends D-036

Reasoning lines are `reasoning` events, not log-only lines. OpenCode runs pass `--thinking` on every run, new or resumed, because OpenCode prints no `reasoning` parts without it. Every isolation flag stays (D-031). The flag adds stdout, not model tokens. Codex gets no new flag: `reasoning` items already map. Add `-c model_reasoning_summary="auto"` only if a recorded run shows no reasoning items on a reasoning model.

## Adapter events

- `{ type: "reasoning_delta"; id; text }` streams part of a block. Claude Code sends it from `thinking_delta` when partial messages stream; Codex from `item.updated` on a `reasoning` item, as the new tail only.
- `{ type: "reasoning"; id; text; headline? }` is one finished block, the same pattern as `text_delta` and `text`. An empty or redacted block emits nothing.
- The `headline` is the leading bold text (`**...**`), else the first sentence cut to 60 characters with an ellipsis (`headlineOf`).
- The `tool` event gets optional `kind`, `label` (at most 80 characters), `todos` and `parentId`. A missing kind reads as `other` with the old summary.

## Tool kinds and labels

`classifyTool` and `classifyShell` (`packages/daemon/src/adapters/tool-kind.ts`) set them. read `Read <basename>`; search `Searched "<pattern>"` or `Listed <dir>`; edit `Edited <basename>`; run `Ran <first command line>`; web `Searched web "<query>"` or `Fetched <host>`; mcp `Called <server>.<tool>`; todo `Updated plan`; subagent `Agent "<description>"`; ctl the command text; other the tool name and the old summary.

Shell rule: a `<shell> -c` wrapper is unwrapped. `cat`, `head`, `tail`, `nl`, `sed -n` and `wc` are read. `rg`, `grep`, `find`, `fd`, `ls` and `tree` are search. A command that starts with `harnessd ctl` is ctl. Any other command is run. A pipeline or compound command (`&&`, `||`, `;`, a newline) is read when every part is read, else run.

Todos come from Claude Code `TodoWrite` and OpenCode `todowrite` input, and from the Codex `todo_list` completed flag (not done is pending). A Codex `todo_list` still counts no turn (D-045). Subagent covers `Task` or `Agent`, `task`, and the Codex `collab_tool_call` item. `parentId` comes from Claude Code `parent_tool_use_id`.

## Thread and events

- `CoordinatorReasoningItem` (`type: "reasoning"`, `text`, `headline?`) joins the `CoordinatorItem` union, one per finished block. `v` stays 1. `CoordinatorToolItem` gets the optional `kind`, `label`, `todos` and `parentId`. An old `thread.jsonl` loads.
- `coordinator.delta` gets optional `kind: "reasoning"` and the block `id`. The finished block is the durable `coordinator.reasoning` event, so a reconnect replays only finished blocks.
- `coordinator.usage` (`turnId`, `input`, `output`) is ephemeral and never stored. It carries the running turn's totals from the adapter's `usage` events, cached tokens left out. The D-074 turn log line does not change.
- Loop runs (grill, plan, builder, review, QA) only log the new events.

## Token spend

Reasoning is display and log data only (D-040). It never enters `text`, `finalText`, a reply, a prompt, a resume prompt, a compaction summary, a Linear comment, a PR body or the Evidence section. The chat's fallback summary counts only user and assistant items. Usage accounting is unchanged, because output tokens already include reasoning tokens (D-043).
