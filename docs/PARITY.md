# Harness parity

This file records harness parity (MET-335). Each tool, command and mode of a harness must
work through harnessd as it works when you use the harness directly. If it does not, this
file records it as a gap or as n/a, with the reason.

There is one table per harness: Claude Code, Codex, OpenCode, Antigravity and Grok.

## How to read the tables

- **Loop runs** is the builder run of the loop. Builder runs have the full toolset of their
  harness (D-031, D-032, D-036).
- **Chat** is the coordinator chat. It has the full toolset of its harness (D-076, D-077).
- **Status** is one of these values:
  - `works`: the item works through harnessd. The proof shows it.
  - `gap`: the item does not work yet. The follow-up issue builds it.
  - `n/a headless`: the item is for the interactive terminal only. The row names the
    harnessd equivalent.
- **Proof** is a test, a command or a recorded chat turn. A test is given as its file and its
  name. The test files are under `packages/`.

Every row has a status. A `gap` row has a follow-up issue. An `n/a` row has its reason or its
harnessd equivalent.

## Limits that are not gaps

- **Loop coordinator, reviewer and QA runs** keep their read-only limits. These limits are
  `n/a: read-only by D-059`. They are not gaps. Proofs:
  - `daemon/src/adapters/claude-code.test.ts`: "a readOnly task gets read-only tools and no
    skip-permissions or auto mode (MET-219)".
  - `daemon/src/adapters/codex.test.ts`: "a chat is never read-only, but a readOnly loop
    coordinator run still is (D-077, D-059)".
  - `daemon/src/adapters/opencode.test.ts`: "a readOnly loop coordinator run still gets the
    inline deny (D-059)".
- **Owner-level config is not loaded, by design (D-031, D-076).** No run loads these items:
  - `~/.claude` settings, `~/.claude.json` and the owner's CLAUDE.md.
  - User MCP servers.
  - User skills, hooks and plugins.
  - The owner's Codex config (`--ignore-user-config`) and OpenCode config (a new, empty
    config folder for each run).

  Parity comes from the repo's project files instead: the settings, the skills and
  `.mcp.json`. `harnessd sync` writes them from the harnessd config. A change to this rule
  needs a new decision record.

## Claude Code

The adapter reads the model list from `claude --help` (model kind `claude-help`). Claude Code
2.1.329 has no model listing command. The route reads the model aliases (for example `fable`,
`opus` and `sonnet`) and the effort levels that the `--model` and `--effort` help text names.

| Capability | Loop runs | Chat | Status | Proof | Follow-up |
|---|---|---|---|---|---|
| Shell (Bash) | yes | yes | works | `daemon/src/adapters/claude-code.test.ts`: "a chat task gets the full Claude Code toolset and the run's permission mode (D-076)" | |
| Edit and write files | yes | yes | works | Same test as Shell. | |
| Web search (WebSearch) | yes | yes | works | Recorded chat turn `daemon/test/fixtures/claude/chat-websearch-agent.jsonl`, replayed by `daemon/src/coordinator/chat.test.ts`: "a Claude Code chat turn that runs WebSearch and a subagent stores both calls (D-076)" | |
| Web fetch (WebFetch) | yes | yes | works | The same recorded turn lists WebFetch in its tools. The chat argv has no tool limit: "a chat task gets the full Claude Code toolset and the run's permission mode (D-076)" | |
| Subagents (Agent tool) | yes | yes | works | The recorded turn above runs the Agent tool. | |
| Parallel threads | n/a | yes | works | `daemon/src/coordinator/chat.test.ts`: "two threads run turns at once and neither refuses the other (D-107)". Each thread keeps its own live process (D-107). | |
| Steering a running turn | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "a live session starts once, keeps the process, and continues the same session"; `daemon/src/coordinator/chat.test.ts`: "a message during a live turn is steered to the running process (D-107)". A message on stdin reaches the live session; a message it cannot take is queued. | |
| Background subagents report after the turn | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "a background task reports into the thread after the turn ends, in its own turn"; `daemon/src/coordinator/chat.test.ts`: "a background task reports into the thread after the turn, as a background turn (D-107)". | |
| Live subagent rows (elapsed and quiet time) | n/a | yes | works | The `coordinator.progress` event is emitted while a subagent is open: `daemon/src/coordinator/chat-session.test.ts`: "a quiet subagent is progress, not a stall" and `daemon/src/coordinator/chat.test.ts`: "a quiet subagent's progress reaches the stream and does not end the turn (D-107)". The chat view's row is the frontend part (MET-1043). | |
| Skills | yes | yes | works | `daemon/src/sync/generate.test.ts`: "a skill goes to Claude Code and Codex with its frontmatter and every file". `daemon/src/coordinator/worktree-sync.test.ts`: "an agent's skills key narrows the role skill set and never widens it (MET-343)" | |
| MCP servers | yes | yes | works | `daemon/src/adapters/claude-code.test.ts`: "a worktree's run files go in with --settings and --mcp-config (MET-286)". The chat gets every server in the repo's `.mcp.json`. | |
| Images: read an image file in the repo | yes | yes | works | The Read tool reads image files. Same toolset test as Shell. | |
| Images: paste or upload in the chat | n/a | no | gap | The chat route takes text only. Follow-up: MET-351 |
| Permission mode | yes | yes | works | `daemon/src/adapters/claude-code.test.ts`: "a chat task gets the full Claude Code toolset and the run's permission mode (D-076)" | |
| `/model` | | | n/a headless | harnessd equivalent: the model menu in the Team view and in the chat composer. | |
| `/effort` | | | n/a headless | harnessd equivalent: the effort menu in the Team view and in the chat composer. | |
| `/resume`, `/continue` | | | n/a headless | harnessd equivalent: each chat turn resumes the chat session. See "Session resume". | |
| `/compact` | | | n/a headless | harnessd equivalent: Claude Code compacts by itself. The chat shows the summary as a compaction divider. | |
| `/mcp` | | | n/a headless | harnessd equivalent: `harnessd sync` writes `.mcp.json` from the harnessd config. | |
| `/agents` | | | n/a headless | harnessd equivalent: the Team view, and `harnessd ctl team` in the chat. | |
| `/login`, `/doctor`, `/config` | | | n/a headless | harnessd equivalent: the harness card in Settings (sign-in and checks), and `harnessd doctor`. | |
| Model selection | yes | yes | works | `daemon/src/setup/routes.test.ts`: "GET /api/harnesses/claude-code/models lists the aliases and effort levels its help names (MET-343)". `daemon/src/adapters/claude-code.test.ts`: "parseClaudeHelp reads the model aliases and effort levels the CLI names (MET-343)". `ui/app/src/views/Team.dom.test.tsx`: "Claude Code and Codex menus list the live models and an effort menu lists the levels" | |
| Effort selection | yes | yes | works | `daemon/src/adapters/claude-code.test.ts`: "claudeArgs passes --effort after --model, and omits it when unset (MET-343)". `ui/app/src/views/Team.dom.test.tsx`: "an effort pick saves that member's effort through the team route and keeps the others". `ui/app/src/components/coordinator-thread.dom.test.tsx`: "the composer's model menu lists Claude Code's live models and the effort menu its levels" | |
| Session resume | yes | yes | works | `daemon/src/adapters/claude-code.test.ts`: "a later chat turn resumes with no tool limit and keeps the isolation flags (D-076)". `daemon/src/coordinator/chat.test.ts`: "the first turn is cold, later turns resume the same session with only the user text" | |

## Codex

The adapter reads the model list from one `codex app-server` call (model kind
`codex-app-server`). The call sends one `model/list` request on stdin, and the process stops
after the answer (D-032, D-002). When a model names its own effort levels, those levels win.

A live thread runs one `codex app-server` per thread (D-107): `thread/start`, or `thread/resume`
when the sidecar holds a session id, then `turn/start`. A message during a turn is `turn/steer`;
stop is `turn/interrupt`. A turn ends on `turn/completed`, never on process exit.

The app-server keeps the D-077 full-access and no-approval settings as `-c` overrides
(`sandbox_mode="danger-full-access"`, `approval_policy="never"`, `tool_output_token_limit=5000`).
Codex 0.177.4 rejects `--ignore-user-config` and `--ignore-rules` on `app-server`, so the session
uses a private `CODEX_HOME` with only the auth file linked in and marks the project untrusted;
the owner's config and rules never load.

| Capability | Loop runs | Chat | Status | Proof | Follow-up |
|---|---|---|---|---|---|
| Shell | yes | yes | works | `daemon/src/adapters/codex.test.ts`: "a chat task gets the full-access argv with no approvals (D-077)" | |
| Edit files (apply patch) | yes | yes | works | Same test as Shell. `daemon/src/adapters/codex.test.ts`: "tool calls, file edits and usage totals map to tool and usage events" | |
| Web search | yes | yes | works | The `tools.jsonl` fixture holds a `web_search` item. `daemon/src/adapters/codex.test.ts`: "tool calls, file edits and usage totals map to tool and usage events" | |
| Web fetch | yes | yes | works | Codex has no separate fetch tool. It fetches through the shell, with full network access (D-077). Proof: same test as Shell. | |
| Subagents | yes | yes | works | Command: `codex features list` on 0.177.4 shows `multi_agent` on by default. The run loads no owner config, so the default applies. | |
| Parallel threads | n/a | yes | works | `daemon/src/coordinator/chat.test.ts`: "two threads run turns at once and neither refuses the other (D-107)". Each thread keeps its own app-server (D-107). | |
| Steering a running turn | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "a Codex live session steers a message and ends the turn on turn/completed (MET-1054)"; `daemon/src/coordinator/chat.test.ts`: "a message during a Codex live turn answers delivery steered (MET-1054)". `turn/steer` carries the message; a refused steer answers false and the message is queued for the next turn (`chat.test.ts`: "a Codex message the app-server refuses to steer is queued and runs as the next turn (MET-1054 R1)"). | |
| Interrupt a turn | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "a Codex interrupt ends the turn with turn/interrupt and keeps the process (MET-1054)". The app-server stays alive. | |
| Harness compaction | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "a Codex compaction event is a compaction record and the session stays live (MET-1054)". `thread/compacted` and the `contextCompaction` item become one compaction item. | |
| Live subagent rows | n/a | yes | works | The app-server's `collabAgentToolCall` item is a `kind: subagent` row: `daemon/src/coordinator/chat-session.test.ts`: "a Codex live session steers a message and ends the turn on turn/completed (MET-1054)". | |
| Background subagents report after the turn | n/a | no | gap | Codex 0.177.4 (`codex --version`) has `multi_agent` on, but its app-server schema has no background subagent item or post-turn notification: `codex app-server generate-json-schema --experimental` lists `CollabAgentToolCallThreadItem` only inside a turn, and `turn/completed` ends it. The only post-turn route is the experimental `thread/backgroundTerminals/*` terminal, not a subagent. | MET-1043 |
| Skills | yes | yes | works | `daemon/src/sync/generate.test.ts`: "a skill goes to Claude Code and Codex with its frontmatter and every file". `daemon/src/adapters/codex.test.ts`: "codexArgs passes the synced skills.config entries that turn skills off (MET-286)" | |
| MCP servers | yes | yes | works | `daemon/src/adapters/codex.test.ts`: "codexArgs passes the synced .codex/config.toml MCP servers as -c overrides" | |
| Images: read an image file in the repo | yes | yes | works | Command: `codex features list` on 0.171.0 shows `view_image` on. | |
| Images: paste or upload in the chat | n/a | no | gap | The chat route takes text only. | MET-351 |
| Sandbox and approval mode | yes | yes | works | `daemon/src/adapters/codex.test.ts`: "a chat task gets the full-access argv with no approvals (D-077)" | |
| `/model` | | | n/a headless | harnessd equivalent: the model and effort menus in the Team view and in the chat composer. | |
| `/approvals` | | | n/a headless | harnessd equivalent: none needed. Every run sets `approval_policy="never"`, because nobody is there to answer (D-032). | |
| `/resume`, `/new` | | | n/a headless | harnessd equivalent: each chat turn resumes the chat session. See "Session resume". | |
| `/review` | | | n/a headless | harnessd equivalent: the loop's reviewer run on each PR. | |
| `/init` | | | n/a headless | harnessd equivalent: `harnessd sync` writes AGENTS.md. | |
| `/status`, `/login` | | | n/a headless | harnessd equivalent: the harness card in Settings, and `harnessd ctl status`. | |
| Model selection | yes | yes | works | `daemon/src/setup/routes.test.ts`: "GET /api/harnesses/codex/models answers model/list's ids and each model's effort (MET-343)". `daemon/src/adapters/codex.test.ts`: "codexModelList starts the app server once, sends model/list on stdin and lets it exit (MET-343)". `ui/app/src/views/Team.dom.test.tsx`: "Claude Code and Codex menus list the live models and an effort menu lists the levels" | |
| Effort selection | yes | yes | works | `daemon/src/adapters/codex.test.ts`: "codexArgs passes the effort as -c model_reasoning_effort, with the other -c options before -- (MET-343)". `ui/app/src/views/Team.dom.test.tsx`: "a model's own effort levels win over the harness list" | |
| Session resume | yes | yes | works | `daemon/src/adapters/codex.test.ts`: "a later chat turn resumes with sandbox_mode full access through -c (D-077, D-046)" and "a resumed run uses exec resume and keeps every isolation flag". `daemon/src/coordinator/chat-session.test.ts`: "a Codex process that exits between turns resumes with thread/resume (MET-1054)". | |

## OpenCode

OpenCode lists models with `opencode models` (model kind `cli`). OpenCode has no separate
effort list. The `#variant` suffix of the model picks the effort (D-036), so the menus show no
effort menu for OpenCode.

A live thread runs one `opencode serve --port 0` per thread (D-107) with a fresh
`OPENCODE_CONFIG_DIR`, the D-036 isolation env and the D-038 allow table. It creates one
session, sends turns through `POST /api/session/:id/prompt`, stops with
`POST /api/session/:id/interrupt`, and follows the `/api/event` stream. A turn ends on
`session.idle`, never on process exit.

OpenCode 2.5.1 rejects `serve --standalone` (`ERROR Unrecognized flag: --standalone in command
opencode serve`); a `serve` process is already the private server, so the live session runs
`serve --port 0` on loopback.

| Capability | Loop runs | Chat | Status | Proof | Follow-up |
|---|---|---|---|---|---|
| Shell (bash) | yes | yes | works | `daemon/src/adapters/opencode.test.ts`: "a chat turn runs with the full toolset and a fresh config dir (D-077)" | |
| Edit files | yes | yes | works | Same test as Shell. `daemon/src/adapters/opencode.test.ts`: "a chat keeps the allow table with git push denied and gets no inline deny (D-077, D-038)" | |
| Web search (websearch) | yes | yes | works | `daemon/src/sync/generate.test.ts`: "OpenCode sync generates fixed builder permissions and a Web Search provider". The chat gets no inline deny: same test as Shell. | |
| Web fetch (webfetch) | yes | yes | works | The chat gets no inline deny, so webfetch is on. Same test as Shell. Only a read-only loop run denies it: "a readOnly task denies edit, bash and the other write tools inline (MET-219)" | |
| Subagents (task) | yes | yes | works | The chat gets no inline deny, so task is on. Same proof as Web fetch. | |
| Parallel threads | n/a | yes | works | `daemon/src/coordinator/chat.test.ts`: "two threads run turns at once and neither refuses the other (D-107)". Each thread keeps its own serve process (D-107). | |
| Queue a message during a turn | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "an OpenCode live session ends a turn on session.idle and queues a message during it (MET-1054)"; `daemon/src/coordinator/chat.test.ts`: "a message during an OpenCode live turn answers delivery queued (MET-1054)". The prompt route gets `delivery: "queue"`. | |
| Interrupt a turn | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "an OpenCode interrupt uses the interrupt route and keeps the server (MET-1054)". The server stays alive. | |
| Harness compaction | n/a | yes | works | `daemon/src/coordinator/chat-session.test.ts`: "an OpenCode compaction event is a compaction record and the server stays live (MET-1054)". `session.compaction.ended` becomes one compaction item. | |
| Live tool and subagent rows | n/a | yes | works | `session.tool.*` events map to tool rows: `daemon/src/coordinator/chat-session.test.ts`: "an OpenCode live session ends a turn on session.idle and queues a message during it (MET-1054)". | |
| Background tasks report after the turn | n/a | no | gap | OpenCode 2.5.1 (`opencode --version`) exposes `POST /api/session/:id/background` ("Move active foreground backgroundable tools for this session into background observation") and the experimental job routes, but the chat only sends prompts and reads `session.execution.*` / `session.idle`: it never moves a task to the background or lists jobs, so a task call ends with the turn. | MET-1043 |
| Skills | yes | yes | works | `daemon/src/coordinator/worktree-sync.test.ts`: "an OpenCode run in a repo with no harness files gets AGENTS.md, the skills and the memory server" | |
| MCP servers | yes | yes | works | `daemon/src/adapters/opencode.test.ts`: "the run's OpenCode file goes in inline, and readOnly denies still win (MET-286)" | |
| Images: read an image file in the repo | yes | yes | works | The read tool reads image files. Same test as Shell. | |
| Images: paste or upload in the chat | n/a | no | gap | The chat route takes text only. | MET-351 |
| Agent modes (build, plan) | | | n/a headless | harnessd equivalent: the role picks the permissions. A builder run gets the build permissions; a loop coordinator run is read-only (D-059). | |
| `/models` | | | n/a headless | harnessd equivalent: the model menu in the Team view and in the chat composer. | |
| `/sessions` | | | n/a headless | harnessd equivalent: each chat turn resumes the chat session. See "Session resume". | |
| `/connect` | | | n/a headless | harnessd equivalent: provider sign-in on the OpenCode card in Settings. | |
| Model selection | yes | yes | works | `daemon/src/setup/routes.test.ts`: "GET /api/harnesses/opencode/models shares the setup models read and its cache (MET-305)". `ui/app/src/views/Team.dom.test.tsx`: "the model menu lists the harness's own models, with Harness default first" | |
| Effort selection | yes | yes | works | The `#variant` suffix picks it (D-036). `daemon/src/adapters/opencode.test.ts`: "openCodeArgs keeps a #variant on the model, so the thinking level reaches OpenCode". `ui/app/src/views/Team.dom.test.tsx`: "Claude Code and Codex menus list the live models and an effort menu lists the levels" (OpenCode shows no effort menu) | |
| Session resume | yes | yes | works | `daemon/src/adapters/opencode.test.ts`: "a resumed run adds --session and keeps --standalone and --auto". The `--session` part of "a chat turn runs with the full toolset and a fresh config dir (D-077)". `daemon/src/coordinator/chat-session.test.ts`: "an OpenCode server that exits between turns resumes with the stored session (MET-1054)". | |

## Grok Build

Install Grok Build from **Settings → Harnesses → Grok** (the official `@xai-official/grok`
npm package) or with the official installer, then sign in with `grok login`. The device-code
prompt gives a URL and code in Settings. To use API-key billing, set `XAI_API_KEY` in the
daemon environment. Select Grok for a builder, QA teammate, or a coordinator chat, or put it
in a teammate's explicit fallback chain. The version check warns below 1.0.112.

Loop runs use `grok -p --output-format streaming-json` with `--permission-mode dontAsk` and
explicit allow rules (or read-only allow and deny rules for coordinator and reviewer runs).
Each run gets a private `GROK_HOME` with only the owner's auth files linked in, the
autoupdater and Claude/Cursor compatibility scanners off, and a daemon-owned `sessions`
link so `--resume` works across runs. Chat uses the per-turn transport, not an ACP session.

| Capability | Loop runs | Chat | Status | Proof or gap |
|---|---|---|---|---|
| Headless transport and tools | One process per task | One process per turn, resumed with `--resume` | works | `daemon/src/adapters/grok.test.ts`: "a success run streams reasoning, text and usage, and keeps session id, turns and cost"; "tool calls map to tool events with classifyShell and classifyTool kinds and labels"; `daemon/src/coordinator/loop.test.ts`: "a grok part run ships its worktree changes and logs its usage line" |
| Read-only enforcement | Coordinator runs get read-only allows and write/shell/web denies; reviewers may also start sub-agents (D-059) | Full toolset (D-077) | works | `daemon/src/adapters/grok.test.ts`: "a readOnly task gets dontAsk with read-only allows and write/shell denies, never full access"; "a read-only reviewer may start sub-agents, while a coordinator may not (D-059)"; "a chat task keeps the full toolset even when readOnly is set (D-077)" |
| Explicit conversation resume | `--resume <id>` with the daemon sessions link | Same flag on later turns | works | `daemon/src/adapters/grok.test.ts`: "a resumed run adds --resume and keeps every isolation flag" |
| Steering and interrupt | n/a | Queue messages during each turn, stop kills the child | gap | No live ACP session (`grok agent stdio`); the per-turn transport queues busy input and stops the process tree. |
| Usage limits and holds | NDJSON `error` and stderr; holds and fallbacks | Same event mapping | works | `daemon/src/adapters/grok.test.ts`: "a quota error ends the run limited, with the reset time and raw limit text"; `daemon/src/coordinator/loop.test.ts`: "a grok usage limit holds the harness and dispatches the part on its fallback" |
| Live limit read | n/a | n/a | gap | Grok Build 1.0.112 has no token-free quota command; `grok usage --json` needs the background service. There is no `harness.grok.limit` check. Follow-up: MET-1092. |
| Turn cap | Daemon counts completed tool calls; `end.num_turns` is reported | Same | works | `daemon/src/adapters/grok.test.ts`: "a run over the turn cap is killed and reports turn cap" |
| Tool-output cap | Harnessd clips result text | Same | gap | No documented CLI tool-output cap; results use `cutToolResult`. Follow-up: MET-1094. |
| Sign-in and status | `grok login` device code; Doctor runs `grok models` without spending tokens | Same | works | `daemon/src/status/status.test.ts`: "Doctor checks grok installation, version and sign-in without spending tokens"; `daemon/src/setup/routes.test.ts`: "Grok Settings installs from the official npm package, updates with grok update and signs in headless" |
| Model selection | `--model <id>`, live list from `grok models` | Same | works | `daemon/src/setup/routes.test.ts`: "GET /api/harnesses/grok/models lists the CLI's own models and its effort levels"; `daemon/src/adapters/grok.test.ts`: "grokArgs passes --model from the task, then the options, and omits it when unset" |
| Effort selection | `--reasoning-effort <level>` | Same | works | `daemon/src/adapters/grok.test.ts`: "grokArgs passes --reasoning-effort for an effort level" |
| Configuration isolation | Fresh temp `GROK_HOME` with owner auth linked; autoupdater off | Per-turn run gets the same | works | `daemon/src/adapters/grok.test.ts`: "a run gets a fresh temp GROK_HOME with auth linked in, and deletes it after"; "grokIsolationEnv sets a private GROK_HOME, autoupdater off and vendor compat off" |
| Owner Claude permission rules | Owner `~/.claude/settings.json` rules still load | Same | gap | Grok 1.0.112 loads that file even with the compatibility scanners off and has no switch for it; system `/etc/grok` policy also loads. Follow-up: MET-1091. |
| Project rules | `AGENTS.md` and native Grok project files under `--trust` | Same | works | `daemon/src/adapters/grok.test.ts`: "grokArgs runs -p with streaming JSON, dontAsk and explicit allow rules, ending with --" |
| Project skills | `.agents/skills` survives with compat off | Same | works | Skill sync writes `.agents/skills` (`daemon/src/sync/generate.ts`); Claude-compat `.claude/skills` scanning is off by isolation (gap for skills that exist only there). |
| Project MCP and hooks | n/a | n/a | gap | Claude-compat scanning is off and sync has no `.grok/config.toml` writer, so synced `.mcp.json` servers and Claude hooks do not load. Follow-up: MET-1093. |
| Live ACP chat | n/a | no | gap | The chat uses the per-turn CLI transport; no `grok agent stdio` session is started. Follow-up: MET-1090. |
| Images: paste or upload in the chat | n/a | no | gap | The chat route takes text only. | MET-351 |
| `/model`, `/effort`, `/resume` | | | n/a headless | harnessd equivalent: the Team view and composer menus, and the thread session resume. | |
| `/login`, `/doctor`, `/config` | | | n/a headless | harnessd equivalent: the Grok card in Settings, and `harnessd doctor`. | |

See [D-108](decisions/D-108-grok-build-adapter.md) for the tested CLI behavior, isolation
details and outstanding gaps.

## Gaps for every harness

| Capability | Status | Reason | Follow-up |
|---|---|---|---|
| A chat with any teammate | gap | Only the coordinator has a chat. The full-toolset rule (D-076) applies to a teammate chat when it is built. | MET-350 |
| Image paste or upload in the chat | gap | The chat route takes text only. The chat can read an image file in the repo. | MET-351 |

## The chat manages the team and the board

The chat uses `harnessd ctl` for team and issue changes (D-074). Proofs, in
`cli/src/ctl.test.ts`:

- "ctl team set changes one member over POST /api/team and keeps the others as read (MET-343)"
- "ctl team remove posts the team without the member, and refuses the one coordinator (MET-343)"
- "ctl cancel moves the issue to Canceled with an idempotency key (MET-343, D-073)"
- "the chat's flow: ctl create files an issue, then ctl team set adds a member with
  instructions and skills (MET-343)"

The chat's harnessd command is a shim that runs first on PATH. Proof:
`daemon/src/coordinator/chat.test.ts`: "a ${harness} chat runs in the owner's checkout with the
ctl shim first on PATH (D-077)".

## Antigravity

Install `agy` and sign in from **Settings → Harnesses → Antigravity**. Settings runs
`agy login`, which opens the CLI's own browser flow; when the CLI needs a typed code, the
card shows the terminal command `agy login --no-browser` to copy. Sign-in and runs share
the CLI home under the harnessd data directory. Google account sign-in uses the owner's
plan through the CLI. To use Gemini API billing, set `GEMINI_API_KEY` in the daemon
environment. Select Antigravity for a builder, QA teammate, or a coordinator chat, or put it
in a teammate's explicit fallback chain. The version check warns below 1.5.32.

| Capability | Loop runs | Chat | Status | Proof or gap |
|---|---|---|---|---|
| Headless transport and tools | One process per task | One stdin stream per live thread | works | `daemon/src/adapters/antigravity.test.ts`; full toolset with CLI approval bypass. |
| Configuration isolation | Dedicated CLI home | Same home and flags | works | The daemon supplies HOME and XDG directories, and the CLI manages its own sign-in and conversation state there. |
| Read-only enforcement | Skipped for coordinator decisions and reviews | Full toolset | gap | Plan mode supplies planning instructions and still exposes write and shell tools. Direct read-only requests fail before spawn. |
| Explicit conversation resume | `--conversation <id>` | Same flag after reap or restart | works | Resume argv test and stdin session test; cold starts omit the flag. |
| Steering and interrupt | n/a | Queue messages during each turn, kill process to stop | gap | The supported stdin protocol accepts user prompts and has no steer or interrupt message. |
| Usage limits | NDJSON and stderr; account quota read via `agy usage --json` | Same event mapping | works | Fake limit fixture and loop fallback test. API-key quota detection is run-based. |
| Turn and tool-output caps | Daemon turn cap and clipped tool events | Clipped tool events | gap | The documented CLI flags provide no model-side cap on tool output. |
| Project rules | Root and scoped `AGENTS.md`, `GEMINI.md`, `.agents/rules/` | yes | works | [Google's Antigravity CLI rules discovery](https://antigravity.google/docs/rules/). |
| Project skills | `.agents/skills/` | yes | works | [Google's skill discovery](https://antigravity.google/docs/skills/). Claude-specific `.claude/skills/` is a gap. |
| Project MCP | Native `.agents/mcp_config.json` | yes | gap | [Google's customization discovery](https://antigravity.google/docs/customization-discovery/). harnessd's generated `.mcp.json` and OpenCode/Codex MCP config need a separate sync writer. |

See [D-108](decisions/D-108-antigravity-adapter.md) for the terms, tested CLI behavior,
and the outstanding parity gaps.
