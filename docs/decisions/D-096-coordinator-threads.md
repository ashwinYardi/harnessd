# D-096 Named coordinator threads

Status: accepted (MET-340, MET-1028). Amends [D-074](D-074-coordinator-chat.md)
and [D-095](D-095-notices-in-coordinator-chat.md). See the
[thread research](../research/coordinator-threads.md).

## Decision

Each coordinator thread has its own harness session, transcript, id, name and
compaction. All threads use the coordinator agent's configured harness, model
and effort, including the existing fallback rules. They run in the owner's
checkout with the full toolset from D-076 and D-077.

**Storage.** The coordinator directory is the Project's `coordinator/` under
D-091, or `<home>/coordinator/<repo id>/` in the legacy layout. The existing
`thread.jsonl` and `thread.json` stay in place as Main. Each named thread uses
the same store in `threads/<threadId>/`. An atomic `threads.json` lists ids,
names, creation times, last activity times and nullable archive times. With no
index, the list contains only Main. The loader logs one line for each malformed
entry it skips.

**Main.** The fixed name is `Main`, and Main is first in the list. D-095 notices
and D-081 owner-gate question cards go to Main, where the existing sidecar
continues to hold their deduplication data. The unread badge counts Main only.
Renaming or archiving Main returns 409 `main_thread`.

**Names and archive.** A name is 1 to 80 characters after trimming. Names can
repeat. Omitting a name on creation assigns `Thread <n>`. Renaming also works
while a thread is archived. Archive sets the timestamp and clears the session
id while retaining readable history. Posting to an archived thread returns 409
`archived`. Unarchive clears the timestamp. Its next turn starts cold with a
fresh brief. Thread deletion is outside this decision.

**Brief and compaction.** On the first turn of a new or reopened named thread,
the daemon appends a brief to the D-074 base prompt. The brief uses up to 6,000
characters and requires no model call. It includes unanswered question cards,
parents in flight and in Needs input with their board reasons, the ids and
titles of the ten newest decision records, and notes from the Project vault's
`preferences/` folder. The preferences section says “None” when it has no
notes. The base prompt directs the coordinator to save lasting owner
preferences with the memory write tool. Briefs draw from these Project sources
only. The D-074 summary turn still compacts each thread independently at
150,000 context tokens and carries its summary into that thread's next session.

**Admission and stop.** A Project admits one turn at a time across all threads
because they share one writable checkout. When a turn is running, competing
posts and an archive of the running thread get 409 `busy` with the running
thread id. Existing same-thread idempotency semantics apply. Stop targets the
running turn in the requested thread. The daemon still waits for active turns
and compaction at the self-update safe point.

**API and events.** The default and Project namespaces both support listing,
creating, renaming, archiving and unarchiving threads. Messages, stop and state
accept an optional `threadId` and default to Main. Unknown ids return 404.
All `coordinator.*` payloads accept an optional `threadId` and omission means
Main. The ephemeral `coordinator.threads` event publishes the full list after
a lifecycle change or new activity. Durable event replay and
`snapshot-required` retain their existing behavior. See the
[API contract](../API.md#coordinator-chat-routes-d-074-d-096).

## Why

A conversation's topic determines which transcript and session context it
needs. Open questions, board state, decisions and preferences belong to the
Project. Reading those sources at the start of a topic gives it current
context while keeping its prompt bounded. Keeping Main in place preserves
history and supports existing clients. A per-thread harness selector and
native harness compaction are outside this decision.
