# Parallel coordinator threads on live harness sessions

Researched on 2026-12-14 from each harness's current official docs and the
public docs of T3 Code and Conductor. Every row is a source reading, not a
test of the product. It builds on
[coordinator-threads.md](coordinator-threads.md), which covers session,
transcript and compaction per thread, and on
[coding-platforms.md](coding-platforms.md), which compares the desktop apps.
This note adds the question the earlier notes left open: how threads run at the
same time, how a message during a turn steers or queues, and how a background
subagent outlives its turn.

The design question is D-101: each coordinator thread should keep its own live
harness process, not start one CLI process per turn, so parallel turns, steer
and background reports are the harness's own behavior rather than a daemon
imitation.

## Claude Code

- **Live stream-json input.** `claude -p --input-format stream-json
  --output-format stream-json --verbose` reads user messages from stdin and
  writes newline-delimited events. `--include-partial-messages` adds token
  deltas. A turn ends with a `result` message. The docs say to find each result
  by `type`, "because a message such as a task notification can follow a result
  and start another turn." That is the background-turn case.
  [Run Claude Code programmatically](https://code.claude.com/docs/en/headless)
- **The process stays between turns.** With stdin open, the process keeps
  serving turns. A message written while a turn runs is another user message on
  the same session. SIGINT ends the current turn; SIGTERM exits (143) and leaves
  the turn unfinished. This is the interrupt with a kept process.
  [Run Claude Code programmatically](https://code.claude.com/docs/en/headless)
- **Background tasks and subagents.** Claude Code has background commands and
  background subagents. After a turn ends, a print-mode run can stay open for
  background work: background commands, subagents and workflows, Monitor
  watches and pending `/loop` wakeups. A task that finishes can start another
  turn, which prints another `result`. `--bare` disables background tasks, so a
  chat that needs them must not use it.
  [Run Claude Code programmatically](https://code.claude.com/docs/en/headless)
  [Tools reference: background commands](https://code.claude.com/docs/en/tools-reference)
- **Subagents.** A Task (Agent) tool call runs a subagent under the parent
  call's `parent_tool_use_id`. The subagent's own tool lines arrive on the same
  stream, so a row can nest them. A foreground subagent keeps the parent turn
  alive until the call returns.
  [Subagents](https://code.claude.com/docs/en/sub-agents)
  [CLI reference](https://code.claude.com/docs/en/cli-reference)
- **Compaction.** Claude Code compacts a long session itself and carries on with
  the same session id. A harnessd summary turn would replace that, and would
  drop the process that is keeping a background task alive.
  [How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works)
- **Isolation.** `--setting-sources project`, `--strict-mcp-config` and an
  explicit `--mcp-config` keep the owner's `~/.claude` out of the run (D-031).
  That rule is independent of the transport.

## Codex

- **App server, not `exec`.** `codex app-server` is a long-lived JSON-RPC
  process over stdio. It has `thread/start`, `thread/resume` and `thread/fork`;
  one connection can host many threads. `initialize` is sent once per
  connection, then `initialized`.
  [Codex App Server](https://developers.openai.com/codex/app-server)
- **Turns, steer and interrupt.** `turn/start` begins a turn. `turn/steer`
  appends user input to the active in-flight turn and does not emit a second
  `turn/started`; it fails when no turn is active. `turn/interrupt` cancels the
  turn, which then ends with `status: "interrupted"`. The server streams
  `item/started`, `item/completed`, agent-message deltas and `turn/completed`.
  [Codex App Server](https://developers.openai.com/codex/app-server)
- **Background terminals.** A thread can hold background terminals;
  `thread/backgroundTerminals/list`, `/terminate` and `/clean` inspect and stop
  them. They are experimental, but they show a thread outliving a turn.
  [Codex App Server](https://developers.openai.com/codex/app-server)
- **Resume.** `thread/resume` reopens a stored thread by id so later
  `turn/start` calls append to it. A model-provider mismatch is an error; the
  workaround is a fork. This is the cold-start path after a lost process.
  [Codex App Server](https://developers.openai.com/codex/app-server)
- **Today's harnessd chat.** D-032 and D-077 use one `codex exec --json` process
  per turn. That process cannot steer a running turn and cannot outlive it. The
  live model above is the next part.

## OpenCode

- **Server.** `opencode serve` runs a headless HTTP server with an OpenAPI
  document and an SSE event stream. Sessions are created with `POST /session`.
  `POST /session/:id/prompt_async` returns 204 once the message is queued;
  `POST /session/:id/message` waits for the reply in v1.
  [OpenCode server API](https://opencode.ai/docs/server)
  [OpenCode build API](https://opencode.ai/docs/build/api)
- **Steer and interrupt.** A `prompt_async` on a busy session returns 204 and
  the message is injected into the running turn as its next step; the turn
  still settles with one idle. `POST /session/:id/abort` stops what is running.
  The v2 API moved the paths under `/api` (`/api/session`, `/api/session/:id/
  prompt`, `/api/session/:id/interrupt`, `/api/event`); the shapes below are v1.
  [OpenCode server API](https://opencode.ai/docs/server)
  [OpenCode v1 vs v2 API](https://opencode.ai/docs/build/api)
- **Turn end.** The event stream carries `message.updated`,
  `message.part.updated`, `session.status` and `session.idle`. Idle settles the
  turn; it is the OpenCode equivalent of Claude Code's result and Codex's
  `turn/completed`.
  [OpenCode server API](https://opencode.ai/docs/server)
- **Today's harnessd chat.** D-036 and D-077 use one `opencode run --format
  json` process per turn, which exits at the turn's end. A live session needs
  `serve` and the event stream; that is outside this part.

## T3 Code

- **A thread holds its own provider session.** A project has app threads with
  their own titles and provider sessions. The app history and the provider
  context have separate lifecycles. Users switch threads in the sidebar and
  restore archived ones. Several threads can be open; each provider context
  belongs to one thread.
  [Working with threads](https://t3.codes/docs/thread-sidebar)
  [T3 Code releases](https://github.com/pingdotgg/t3code/releases)
  [Thread lineage and context transfer](https://github.com/pingdotgg/t3code/blob/main/docs/orchestration-v2/thread-lineage-and-context-transfer.md)
- **A thread can continue while another is idle.** T3 keeps the provider
  session per thread and sends a new turn into it. Compaction is offered in the
  composer on providers that support it; T3 has Claude idle compaction.
  [Messages and context](https://t3.codes/docs/composer)
  [Portable handoffs](https://t3.codes/docs/portable-handoffs)
- **Background work.** T3's thread view marks a thread with background
  activity. The provider session is not restarted just because a turn ended.
  [Working with threads](https://t3.codes/docs/thread-sidebar)

## Conductor

- **Parallel workspaces.** Conductor runs Claude Code, Codex, Cursor, OpenCode
  and other agents in parallel, each in its own workspace and git worktree.
  Parallelism is at the workspace level, so two agents never edit the same
  checkout. That is a different answer from D-101, which keeps one checkout and
  accepts concurrent edits across coordinator threads.
  [Conductor](https://www.conductor.build/)
  [Parallel agents](https://www.conductor.build/docs/concepts/parallel-agents)
  [Git worktrees](https://www.conductor.build/docs/concepts/git-worktrees)
- **Steering.** Messages sent while an agent works are steered into the running
  turn. Conductor's own API guidance says to poll the session, read new
  messages and "answer or course-correct it with another message — messages sent
  while it works are steered into the running turn." The API has
  `GET /v0/sessions/{id}/status` and `GET /v0/sessions/{id}/messages?after=`.
  [Conductor API guidance](https://www.conductor.build/llms-full.txt)
- **No daemon queue.** Conductor's sessions report "working" and "idle"; the
  client steers or waits. A queue exists in the API when a brief is posted
  before the session starts, not as a second class of chat message.

## What the patterns share

| Pattern | Where it appears | What it gives |
|---|---|---|
| One live process per thread | Claude Code stream-json input, Codex app-server, OpenCode serve, T3 provider session | Parallel turns, a message during a turn, background work |
| Turn end on the harness event | Claude Code `result`, Codex `turn/completed`, OpenCode `session.idle` | A turn is not the process lifetime |
| Steer a running turn | Claude Code stdin user message, Codex `turn/steer`, OpenCode `prompt_async`, Conductor message | The owner's correction reaches the turn |
| Queue until the turn ends | T3's per-thread turn order; the daemon's fallback when the process cannot take it | No message is refused |
| Background task reports later | Claude Code task notifications, Codex background terminals, T3 background activity | The thread learns the result after the turn |
| Harness compaction | Claude Code auto-compaction, Codex compaction, OpenCode `compaction.auto` | The session stays alive past the context budget |
| Interrupt, keep the session | Claude Code SIGINT, Codex `turn/interrupt`, OpenCode abort | Stop one turn without losing the thread's context |

## Recommendation

Adopt pattern C from the coordinator note: **one live harness process per
thread**, started on the thread's first turn and kept between turns.

- The turn ends on the harness's own turn-complete event: the Claude Code
  `result`, the Codex `turn/completed`, the OpenCode `session.idle`. Never on
  process exit.
- A message during a turn is handed to the live process (steer) or held in the
  thread (queue), never refused.
- A foreground subagent keeps its turn open; a background task outlives it and
  reports in a harness-started turn.
- Stop interrupts and keeps the process; a process that exits between turns is
  a lost session, restarted with the stored session id.
- Chat turns stay outside `max_runs` and `max_concurrent`.
- This part builds Claude Code only. Codex app-server and OpenCode serve keep
  today's per-turn transport until the next part (D-101, docs/PARITY.md).

See [D-101](../decisions/D-101-parallel-coordinator-threads.md).
