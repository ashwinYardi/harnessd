# Architecture

This page gives the structure of harnessd. It shows the packages, the request flow and the
event flow. It also lists the ideas that harnessd takes from other agent products. The code is
the source of truth.

## Package map

| Package | Owns |
|---|---|
| `packages/shared` | The types and rules that more than one package uses. It holds the config model and its validator, the UI view types, the adapter contract, the secret ids and the version. It does no I/O. |
| `packages/daemon` | The coordinator loop, the status engine, the harness adapters, the worktrees, the Linear and GitHub clients, the secret store, the setup routes and the local HTTP server. `createApp` builds the daemon app here. |
| `packages/cli` | The `harnessd` command: `init`, `doctor`, `sync`, `run`, `pause`, `resume` and `mcp memory`. It reads the arguments and the machine, then starts the daemon. It holds no HTTP route. |
| `packages/ui` | The React app and its Vite build. A browser loads it from the daemon, reads the API and sends the POST requests. It also holds the demo server that the screenshots use. |

The daemon does not import the CLI or the UI app. The CLI imports the daemon and the UI
package. The UI app imports the shared types. Its demo server can use the daemon.

## Request flow

The CLI starts one process. That process serves the app and runs the loop. The server listens
on `127.0.0.1` only. It has no auth, so the router refuses a Host that is not a loopback name.

```text
CLI: harnessd run                         Browser: the UI
  parse the args                            GET /api/board, /api/agents,
  read the port                                 /api/logs, /api/events, /api/status
  createApp                                 GET /api/loop
  detect the install clone                  POST /api/start, /api/harnesses/…,
  prepare (read the config, build the loop)     /api/team, /api/secrets/…,
  run the start checks                          /api/setup/opencode/…
  begin (read the pages, apply the checks)
  startDaemon
        |                                          |
        +------------------+-----------------------+
                           |
                           v
              loopback router (server/router.ts)
              Host check, JSON content type, 64 KiB cap, route match
                           |
      +--------------------+---------------------+---------------------+
      |                    |                     |                     |
      v                    v                     v                     v
  UI read routes       loop routes         setup and secret      static page
  board, agents,       /api/loop           routes                routes
  logs, events         /api/start          /api/harnesses/…      / and the
                                           /api/team             built files
                                           /api/secrets/…
      |                    |                     |
      +--------------------+---------------------+
                           |
                           v
                    the parts of createApp
      loop  |  Linear client  |  adapters  |  board source  |  visibility  |  pause
                           |
        +------------------+------------------+------------------+
        |                  |                  |                  |
        v                  v                  v                  v
  Linear GraphQL API    gh CLI         harness CLIs        git worktrees
  (fetch, no SDK)      (GitHub)       claude, codex,       (one per run)
                                      opencode
```

`startDaemon` adds the pause routes and `/health`. The loop routes and the setup routes call
the same checks as `harnessd doctor`. The static routes come from `packages/ui/dist/app` at
start, and each file is one exact GET route (D-024).

`createApp` builds every part: the Linear client, the harness adapters, the board source, the
coordinator loop with its visibility, the UI API and the routes. It returns accessors. In
setup the loop does not exist, so the accessors for the loop, the Linear client, the adapters
and the board answer `undefined`. After the self-update work, the CLI calls `prepare`.
`prepare` reads the config once and builds the loop from that read. The CLI then runs the start
checks and calls `begin`. `begin` reads the built UI and starts the loop when nothing blocks
it, before the server starts. `POST /api/start` runs the checks again and then builds the loop
(D-026).

## Event flow

Today the loop writes to one log buffer. The UI reads the buffer and one server-sent event
stream. There is no event bus and no replay.

```text
harness CLI (claude, codex, opencode)
        |
        | stdout: JSON lines, text, tool calls
        v
adapter (packages/daemon/src/adapters)
        |
        | AdapterEvent
        v
coordinator loop
        |
        | tool call line, and each loop line
        v
log buffer (packages/daemon/src/server/logs.ts)
        |
        | subscribe: new line at once
        v
GET /api/events (text/event-stream)  --->  the UI
```

`GET /api/events` also sends the pause state, the agents and the board when they change. It
checks the pause state and the agents every second, and the board every 15 s. A new log line
goes out at once. A comment line goes out every 15 s, so an idle stream stays open (D-024).

The event bus is the next ticket (MET-264). It will add one typed stream with replay.

## Patterns from other agent products

A study on 2026-11-28 read the source of T3 Code (MIT), OpenCode (MIT), OpenHands Agent Canvas
(MIT) and Goose (Apache-2.0). harnessd takes these ideas only. No code, copy, screenshot or
brand asset is copied. Each line names the product that showed the idea.

1. A chat thread gives each event a sequence number and a schema version. The events go to one
   append-only JSONL file, not a database. (OpenHands Agent Canvas, MIT)
2. After an SSE reconnect, the client asks for the events after the last id it saw. If the
   server cannot replay them, it asks the client to fetch a new snapshot. (T3 Code, MIT)
3. An event is durable or ephemeral. A text delta is ephemeral. A final message and a tool call
   are durable. (OpenCode, MIT)
4. Each subscriber has a queue with a fixed limit. The daemon drops a client whose queue
   overflows, so one slow client cannot hold the others. (T3 Code, MIT)
5. A tool card is a durable item with a call id, the tool name, the arguments, the status and
   the result. Every exit path settles the cards that are still open. (OpenCode, MIT)
6. A Linear write is a command with an idempotency key and a receipt. The daemon saves the
   record first and does the I/O after the save. The UI shows the change before the answer and
   rolls back on an error. (OpenHands Agent Canvas, MIT)
7. An adapter declares its capabilities. The UI enables a control from these flags only, never
   from the harness name. (OpenCode, MIT)
8. A phase shows only from a real protocol signal, never from a timer. A cancel is possible
   only after the turn starts. (Goose, Apache-2.0)
9. The UI has one owner for reconnects. It uses jittered backoff and a keepalive watchdog.
   "Transport up" and "data fresh" are separate states. (T3 Code, MIT)
10. A test replays a recorded harness transcript through the real parser. The test waits for an
    event, not for a sleep. (OpenHands Agent Canvas, MIT)

harnessd does not copy these: a permission mode that the harness does not enforce, "Default"
as a model id, external I/O inside a command decision, a missing row in a partial snapshot
read as a deleted row, or a surface as large as T3 Code.

### The source list

The review of 2026-11-28 (MET-256) gave the list below. It is quoted here so that a reader can
check the lines above without Linear. The review studied the source of T3 Code (MIT), OpenCode
(MIT), OpenHands Agent Canvas (MIT) and Goose (Apache-2.0). It grouped the list by surface, not
by product. Each line above names the product whose source showed that pattern.

1. Chat events get a per-thread seq and a version, stored as append-only JSONL. No database
   (SPEC: no DB in v1). (chat)
2. On an SSE reconnect, replay from `Last-Event-ID`, or send `snapshot-required` and let the
   client refetch. (shell, chat)
3. Events are durable or ephemeral. Text deltas are ephemeral; final messages and tool calls are
   durable. (chat)
4. Each subscriber has a bounded queue, and a client that overflows is dropped. (shell)
5. A tool card is a durable item `{callId, tool, args, status, result}`, and every exit path
   settles open cards. (chat)
6. Each Linear write is a command with an idempotency key and a receipt. The I/O runs after the
   record is saved. The UI is optimistic and rolls back on error. (board)
7. Adapters declare their capabilities, and the UI enables controls from those flags only, never
   from harness names. (team view)
8. A phase shows only from a real protocol signal, never a timer. Cancel only after "turn
   started". (team view, chat)
9. One reconnect owner in the UI, with jittered backoff and a keepalive watchdog. "Transport up"
   and "data fresh" are separate states. (shell)
10. Tests replay recorded harness transcripts through the real parser and wait on events, never
    on sleeps. (all)
