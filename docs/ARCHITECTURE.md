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

The CLI starts one process. That process serves the app and runs one loop per Project. The server listens
on `127.0.0.1` only. It has no auth, so the router refuses a Host that is not a loopback name.

```text
CLI: harnessd run                         Browser: the UI
  parse the args                            GET /api/board, /api/agents,
  read the port                                 /api/logs, /api/events, /api/status
  createApp                                 GET /api/loop
  detect the install clone                  POST /api/start, /api/harnesses/…,
  prepare (read configs, build the loops)     /api/team, /api/secrets/…,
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

After the cwd migration, `createApp` prepares one loop per Project in name order. It uses
the first listed repo as the working repo and merges the global, Project and working repo
layers. The working repo supplies the GitHub client, worktrees, QA and merge settings, local
markdown tasks and coordinator chat cwd. If no Project exists, the daemon uses only the
legacy cwd loop.

| One per Project | One per daemon |
|---|---|
| Coordinator loop, team, chat, thread, vault | HTTP server, port, `daemon.json`, status engine, secret store |
| Task source, Ready queue, board cache | Scheduler, limit reader, harness holds, pause flag |
| Loop state, metrics, Slack summary state | Webhook, event bus, harness adapters, process registry, self-updater |

The CLI calls `prepare`, checks setup, then calls `begin` before it starts the server.
A daemon-wide harness or sign-in failure blocks every loop. Each Project's own config and
task-source failures leave that Project in setup. The `tasks.source.shared` check names
the first Project by name that uses a Linear team and project filter and blocks later
Projects with that scope. Markdown tasks use separate repo folders. Start rechecks setup.

All Project loops use the shared scheduler and hold store. The global limits cap active
Projects and agent runs, while each Project caps its own parents and concurrency.
The install-clone Project owns self-update and its merge trigger. Every loop holds dispatch
while an update waits for all in-flight runs and coordinator chat turns to finish.

## Event flow

The loops share one log buffer and one event bus. The UI reads the buffer and the server-sent
event stream.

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

The event bus carries typed events and supports replay on reconnect.

## Patterns from other agent products

The [MET-256 review](https://linear.app/meta-harness/issue/MET-256/the-app-has-a-dense-dark-first-control-plane-shell-and-one-command)
and a study on 2026-11-28 read the source of T3 Code (MIT), OpenCode (MIT), OpenHands Agent
Canvas (MIT) and Goose (Apache-2.0). harnessd takes these ideas only. No code, copy, screenshot
or brand asset is copied. Each line names the product that showed the idea.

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
