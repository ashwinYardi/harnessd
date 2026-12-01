# D-074 Coordinator chat: one ctl-only session per repo

Status: draft. Issue: MET-309, part of MET-49. Amends D-059. The Tool and Permission limits are replaced by D-076.

## Decision

**Session model.** The coordinator chat is one long-lived harness session per repo. It
uses the coordinator agent's harness, model and effort from the merged config. Each
`POST /api/coordinator/messages` resumes that session with `resumeSessionId`; later
messages send only the owner's text. The first prompt of a session carries the repo docs
index, the installed skill text (grill-with-docs with grilling and domain-modeling,
to-tickets and to-spec), the ctl usage from `docs/CTL.md` and the owner permission rule
(D-022 pattern).

The session runs in the owner's checkout of the repo, the same cwd as grill and plan runs,
with no worktree sync. The cwd never changes across resumes, because Claude Code keys its
sessions by cwd. A harness switch starts a new session from a summary, because sessions do
not move across harnesses (D-046). `fallback_harness` applies only under D-035, and only
when the fallback passes the permission rule below.

One turn runs at a time per repo thread. A second POST while a turn runs answers 409
`busy`; there is no hidden queue. `POST /api/coordinator/stop` kills the turn's process
tree with `killProcessTree` (D-048) and keeps the session id. Before the turn-started
signal it answers 409 `not_started`; after the turn ends it answers 409 `not_running`.

**History.** The thread is append-only JSONL at
`<HARNESSD_HOME>/coordinator/<repo id>/thread.jsonl`, where the repo id is the repo name
plus a short hash of its path. Each line is `{ seq, v, type, id, at, turnId, ... }`. Items
are user and assistant messages, tool calls, turn records and compaction records. A
`thread.json` sidecar written with `writeJsonAtomic` holds the thread id, version, harness,
session id, cwd, next seq and context size. A torn last line is dropped; a malformed line
is skipped with one log line. At daemon start a thread whose last turn has no end record
gets `interrupted` settles for its running calls and a failed turn record, "daemon
restarted", before it accepts messages. When a turn ends, is stopped or fails, every call
still running settles as `interrupted` before the turn's end record.

**Tool.** The chat has one way to act: `harnessd ctl` (D-073, MET-257). It reads the board
and issues, files, edits, moves, reorders and comments on issues, and pauses or resumes
the loop. It never edits repo files, writes to git or changes the board or the loop any
other way. The session env prepends a per-repo `harnessd` shim that runs the running
daemon's own node and CLI `bin.js`, so `harnessd ctl` reaches this daemon through
`daemon.json` even when the daemon was launched through an install wrapper. `HARNESSD_HOME`
is passed through and no secret is added. If the shim cannot be resolved or written, the
message route answers 503 `ctl_unavailable` with the shim path and cause; it never falls
back to the inherited PATH and starts no turn.

**Permission.** Owner decision (2026-11-28): for this basic version, the coordinator chat
has full permission over harnessd and the task source. It acts, then shows what it did.
Changes to D-011 protected paths in a repo still go through the merge gate.

The permission is enforced by the harness, not by asking it nicely. A Claude Code chat
task gets the D-059 read-only flags (`--tools Read,Grep,Glob,Bash`, `Edit`, `Write`,
`NotebookEdit` and `mcp__harnessd-memory__write_note` disallowed), plus
`--allowedTools 'Bash(harnessd ctl:*)'`. It gets no `--permission-mode auto` and no
`--dangerously-skip-permissions`, and the D-031 isolation flags stay.

**Enforced harness list.** Claude Code is the only harness the chat runs on today. Codex
is refused with 409 `harness_unsupported`, because its read-only sandbox blocks network
and cannot reach the loopback API. OpenCode is refused until a Bash pattern allow is
proven. No harness is ever given wider rights to make the chat work. No usable harness
answers 409 `no_harness` with the reasons and never hangs.

**Compaction.** After each turn the context size is the last usage event's input plus
cache read plus cache write. At or over `CONTEXT_BUDGET = 150000` (a code constant, no
config key) the chat runs one summary turn on the same session. The summary covers the open
decisions, the issues touched and the owner's preferences. Then the session id is dropped,
a `compaction` record is written with `{ summary, replaces: [first id, last id] }`, and the
next message starts cold with the base prompt plus the summary. A failed summary turn uses
the last 20 messages as the summary, so compaction never stalls the chat.

**Events and routes.** `POST /api/coordinator/messages` answers 202 `{ messageId, turnId,
seq }` once the user message is durable and the turn is queued. `GET
/api/coordinator/messages?after=<seq>` returns `{ threadId, version, items[] }` in seq
order. Reply text streams on `/api/events` as an ephemeral `coordinator.delta`; the
stored `coordinator.message`, `coordinator.tool`, `coordinator.turn` and
`coordinator.compaction` events are durable and replay after a reconnect. A gap answers
`snapshot-required`, and the client then calls GET messages.

**Accounting.** The chat is outside loop accounting: it never counts for `max_concurrent`
or `max_parents`, and its tokens go into no parent's budget. Each turn logs one line:
`coordinator chat: <harness> used <input> input, <cached> cached, <output> output tokens`.
A self-update waits for a running chat turn at the D-033 safe point as it waits for runs.

## Why

The coordinator is not an agent the owner can talk to today: it is loop code plus one grill
call per issue, so the owner files and sorts issues elsewhere. The chat makes harnessd the
place where the owner and the coordinator continue development, move tickets and make
decisions. Giving it the board and the loop through ctl is enough for that, without giving
it the repo.

## What this does not change

D-059 still holds for every loop run: grill, plan, the review decision and triage stay
read-only and never edit code, commit or push. The chat is a separate coordinator-role
session with its own limit. D-013 still holds: a change the chat causes under a D-011
protected path goes through the merge gate. The chat UI, the "needs input in the chat"
flow, the typed agent protocol (D-065), a persisted idempotency map and chat support on
Codex or OpenCode are out of scope.
