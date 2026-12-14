# D-101 Coordinator threads run in parallel on live harness sessions

Status: accepted (MET-1053, part of MET-1043). Amends
[D-074](D-074-coordinator-chat.md) (one turn at a time, 409 `busy`, one CLI
process per turn, the 150k summary compaction), [D-099](D-099-coordinator-threads.md)
(one turn per Project across threads), [D-032](D-032-codex-adapter.md) and
[D-036](D-036-opencode-adapter.md) (app-server and serve were rejected, now
allowed for the chat only) and [D-048](D-048-harness-switch-order.md) (the stall
watchdog in the chat only). Extends [D-033](D-033-self-update.md). D-059, D-076
and D-077 stay. See the [parallel thread research](../research/parallel-threads.md).

## Decision

**Session model.** Each coordinator thread runs its own long-lived harness
process, started on the thread's first turn and kept between turns (pattern C in
the research). Two threads run turns at the same time. A message sent while a
thread runs a turn is steered or queued, never refused. A background subagent
outlives its turn and reports into the thread.

Claude Code is the live harness in this part:

```
claude -p --input-format stream-json --output-format stream-json --verbose
  --include-partial-messages <D-031 isolation flags> [--resume <id>]
  [--model <m>] [--effort <e>] [--permission-mode <mode>]
```

One user message per JSON line goes to stdin. The D-031 isolation flags, the
D-076 and D-077 full toolset and the chat's approval mode stay. The owner's
`~/.claude` settings, user MCP servers, skills, hooks and plugins never load.
No `--tools`, `--disallowedTools` or `--allowedTools` limit is added, because a
chat is not read-only. The process starts with `--resume <id>` when the thread's
sidecar holds a session id; the thread's cwd never changes, because Claude Code
keys sessions by cwd (D-046).

Codex and OpenCode keep today's per-turn transport on the chat (`codex exec
--json`, `opencode run --format json`) in this part. Their live transports
(`codex app-server` with `thread/start` or `thread/resume`, `turn/start`,
`turn/steer`, `turn/interrupt`; `opencode serve` with the prompt and interrupt
routes) are the next part. Both are CLI subcommands, so D-002 holds: no SDK and
no ACP.

**Turn end.** A turn ends on the harness's own turn-complete event: the Claude
Code `result`, the Codex `turn/completed`, the OpenCode `session.idle` event.
Never on process exit. The thread does not end its turn while any foreground
subagent call of that turn is still open, even after the harness's result
arrived; the turn ends once those calls settle. A call the harness started with
`run_in_background` may outlive the turn. A process that exits on its own between
turns is a lost session: the next turn starts it again with `--resume` (or
`thread/resume`, or the OpenCode session id in the next part).

**Reap.** The daemon kills the process tree only:
- on stop of a turn that has no open background task;
- on archive of the thread;
- after the idle timeout;
- on daemon exit;
- on a harness switch.

The idle timeout is the code constant `CHAT_SESSION_IDLE_MS = 30 * 60_000` after
the last turn or background event, and only while no background task is open.
After it the process stops and the session id stays, so the next message resumes
cold. There is no separate cap on live sessions; the idle reap bounds them. Chat
turns stay outside `max_runs` and `max_concurrent` (D-074).

**Admission.** Each thread admits its own turn. A post to another thread never
answers 409 `busy`; the only `busy` left on the chat is archiving a thread while
it runs. The base prompt tells each thread that other threads may edit the same
checkout, and that it must not run a git write (commit, push, checkout, switch,
stash) while another thread runs a turn.

**A message during a turn.** It is accepted, never refused.
- For Claude Code, the daemon writes it as a user message on the live process's
  stdin and reports `delivery: "steered"`.
- When there is no live process to take it (Codex and OpenCode today, or a lost
  Claude Code session), the daemon keeps it in the thread and sends it when the
  turn ends, reporting `delivery: "queued"`.
- `POST /api/coordinator/messages` keeps its 202 and adds `delivery`. The user
  item gains the optional `delivery` field; an old thread item without one still
  loads and reads as a turn-starting message.

**Background events.** Events the harness emits after the turn ended — a task
result, or a notification that starts a new agent turn — are recorded in that
thread as a harness-started turn: a turn record with `origin: "background"`, its
tool and subagent rows, and the reply. They use the normal durable
`coordinator.*` events with `threadId`. An open background task blocks the idle
reap. The `origin` field is additive; an old turn item without one is an owner
turn.

**Stall.** In a live chat session the `STALL_MS = 10 * 60_000` watchdog does not
stop a turn while a subagent or background tool call is open. Instead it emits
an ephemeral `coordinator.progress` event with the call id, tool, elapsed time
and quiet time, so the subagent row can show elapsed time and a "no output for
<n> min" line. The watchdog still stops a quiet turn with no open subagent. Loop
runs keep D-048 unchanged.

**Compaction.** A live session uses Claude Code auto-compaction. The harness's
compaction event is recorded as one `compaction` item for the thread. The D-074
summary turn stays only for the per-turn transport and a cold restart after a
harness switch, because dropping a live session would kill its background tasks.

**Stop.** Stop targets the requested thread's running turn and uses the harness
interrupt (the Claude Code control request or SIGINT, `turn/interrupt`,
OpenCode's abort). It keeps the process and session alive. If no interrupt
works and the turn has no open background task, the daemon kills the tree,
keeps the session id, and settles open calls as `interrupted` (D-074).

**Self-update and restart.** The D-033 safe point waits for running turns and
open background tasks, bounded by 2 hours (`CHAT_UPDATE_WAIT_MS`). After that it
stops open background tasks, records them as interrupted, and lets the update
run. An idle live session does not block the update. At daemon start, each thread
with an unfinished turn gets the D-074 interrupted settle and a failed turn
record, "daemon restarted"; its next message resumes with the stored session id.

**What stays.** D-074's history format, routes, idempotency and interrupted
settle; D-099's thread storage, Main rules and archive rules; D-095 notices and
D-081 question cards append to Main, also while Main runs a turn; D-076 and D-077
full-toolset parity; D-031 isolation; D-002 CLIs only. D-059 still holds for
every loop run.

## Why

The owner asked for coordinator threads that behave like two Claude Code
sessions in one repo: they run at the same time, a message during a turn is a
steer, and a background subagent keeps working and reports back. A process per
turn cannot do any of those, and it killed long subagents when the CLI exited.
Claude Code's own stream-json input, task notifications and SIGINT give the
behavior directly, which is the parity rule of D-076 and D-077.

The trade-off: two threads can edit the same checkout. The owner accepted that
per-project concurrency in the grill; the prompt rule keeps git writes out of
each other's way, and board writes stay safe through the API and its idempotency
keys.

## Consequences

- Codes, OpenCode and any non-Claude chat keep per-turn processes and queue a
  message during a turn until the next part builds their live sessions.
- A live session can outlive the turn that started it; the idle reap, archive,
  daemon exit and a harness switch are the only quiet stops.
- Logs name the idle reap and the 2-hour background stop, so a stopped task is
  visible.
- The UI marks a steered or queued message and shows live subagent progress in
  the frontend part; the wire fields and the `coordinator.progress` event are
  additive, so an old client ignores them.
