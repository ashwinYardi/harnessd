# D-108 Drive Grok Build through its headless CLI

Status: accepted. MET-1089.

## Transport and permissions

- Loop runs use one child per task through `startProcessRun`. The argv is
  `grok -p --output-format streaming-json --no-auto-update --trust
  --permission-mode dontAsk <allow/deny rules> [--model <m>] [--reasoning-effort <e>]
  [--resume <id>] -- <prompt>`. The prompt comes after `--`, so a leading dash is never read
  as a flag. The CLI's own `--no-auto-update` and `GROK_DISABLE_AUTOUPDATER=1` stop update
  checks.
- A full builder or chat run uses `--permission-mode dontAsk` with explicit `--allow`
  rules for `Bash`, `Edit`, `Read`, `Grep`, `MCPTool`, `WebFetch`, `WebSearch` and `Task`.
  A read-only loop coordinator run keeps the read and read-only MCP rules and adds `--deny`
  for `Bash`, `Edit`, `WebFetch`, `WebSearch`, `Task` and the memory write tool. A reviewer
  keeps `--allow Task` so the code-review skill can start sub-agents (D-059). Grok's
  documented order is deny > ask > allow, and deny wins over always-approve. No
  `--always-approve` or `--yolo` is passed.
- Chat keeps the full toolset (D-077) and uses the per-turn transport: one `grok -p` child
  per turn with `--resume` on later turns. There is no live ACP session (`grok agent stdio`)
  in the daemon. A message during a turn is queued until the turn ends.

## Isolation and sessions

- Each run gets a fresh private `GROK_HOME` under the system temp directory. Only the
  owner's auth files (`auth.json`, `auth-xai-subscription-token.json` and
  `mcp_credentials.json`, when present) are symlinked in. The temp home is deleted when the
  run settles. `XAI_API_KEY` from the daemon environment reaches the child; no `xai.api_key`
  secret id is added, and sign-in still belongs to the CLI.
- The Claude and Cursor compatibility scanners are off through the documented
  `GROK_CLAUDE_*_ENABLED=0` and `GROK_CURSOR_*_ENABLED=0` variables, so owner and project
  `.claude`/`.cursor` skills, hooks, rules, agents and MCP configs do not load. Project
  `AGENTS.md`, `.agents/skills` and native Grok project files still load under `--trust`.
  `--trust` writes its trusted-folder record into the temp home, never the owner's home.
- A daemon-owned `<globalDir>/grok-sessions` folder is linked into each temp home as
  `sessions`, so `--resume <id>` finds a previous turn's session across runs. `--resume` and
  every isolation flag stay on a resumed run.

## Events, turns and limits

- `streaming-json` events map to adapter events: `text` chunks stream `text_delta` and
  finish as one `text` block; `thought` chunks stream `reasoning_delta` and finish as a
  reasoning block with a headline; `tool_call` and `tool_call_update` become running and
  done/error tool events with Grok tool names mapped to the shared kinds and labels;
  `usage` lines emit per-response token totals; `end` carries the session id, `num_turns`,
  the authoritative aggregate usage and `total_cost_usd` when reported.
- `end.usage` is authoritative and is never added to the per-response `usage` lines. Input
  is uncached `input_tokens`, output is `output_tokens`, and the two cache fields map to
  cache read and cache write. A run with no usage line and no `end.usage` is marked
  `usageUnknown`. Cost is taken only from `end.total_cost_usd`.
- The turn cap counts completed tool calls while the run streams, so `startProcessRun`
  kills the tree at the cap; `end.num_turns` is the run's reported turn count when present.
- Quota, usage-limit, rate-limit and 429 failures become `limited` with reason
  `usage_limit`, the raw `limitMessage`, and `resetAt` when the message gives one. 401,
  invalid or missing key and not-signed-in failures use reason `auth`. Unknown event types
  (`plan`, `available_commands`, `max_turns_reached`, `auto_compact_*`), unknown lines and
  bad JSON go to the run log only.

## Settings, status and models

- Settings installs the official npm package `@xai-official/grok` and updates through the
  CLI's own `grok update`. The official installer command remains in the documentation.
  Sign-in runs `grok login`, whose default device-code prompt prints an https URL and a
  standalone code; the setup route parses both forms and also reads `user_code` from the
  URL.
- Doctor checks `grok --version` (minimum 1.0.112), `grok models` for sign-in without
  spending tokens, and the worktree write check. The signed-in detail never copies the
  owner's email or account. An `XAI_API_KEY` in the daemon environment counts as signed in
  with a masked detail.
- Models come from `grok models` (`Available models:` bullets, with `Default model:` as the
  fallback), and the effort list is the documented canonical `--reasoning-effort` tiers
  `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. `GROK_KNOWN_MODELS` is the
  documented fallback list in shared types.
- Grok is not added to the D-048 role order. It works as an explicit main harness or in
  `fallbacks`/`fallback_harness`, and is dropped when held, not installed or not signed in.

## Gaps and follow-ups

- No live ACP chat session (`grok agent stdio`), so chat has no in-process steering or
  interrupt and no background turn reports. Follow-up: live Grok chat session.
- The owner's `~/.claude/settings.json` permission rules still load into `grok -p` even
  with the compatibility scanners off; the CLI has no switch for that file. System
  `/etc/grok` managed policy and requirements also still load, by design of the CLI.
- No live `harness.grok.limit` read: Grok Build 1.0.112 has no token-free quota command
  (`grok usage --json` needs the background service). Limits are detected from run failures
  and holds/fallbacks apply as for the other run-detected harnesses.
- The sync writer has no Grok-native `.grok/config.toml` or hook output, and Claude-compat
  scanning is off, so the synced `.mcp.json` servers and Claude hooks do not load. Project
  skills and `AGENTS.md` still load. Follow-up: Grok sync writer.
- The daemon clips tool output to `cutToolResult`; no documented Grok CLI tool-output cap is
  used. Follow-up: pass the CLI's cap if it adds one.

## Compatibility and evidence

Installed official Grok CLI 1.0.112 (87734434fd21) was checked for its flags, model
listing, sign-in prompt and configuration isolation. No signed-in live run was possible in
this environment, so the checked-in `packages/daemon/src/adapters/fixtures/grok/*.jsonl`
fixtures are synthetic replays of the documented `streaming-json` shapes (`text`, `thought`,
`tool_call`, `tool_call_update`, `usage`, `end`, `error`). They contain no account or
machine data. The failure fixtures model the expected diagnostic forms. The adapter and
loop proofs are `packages/daemon/src/adapters/grok.test.ts`,
`packages/daemon/src/status/status.test.ts`, `packages/daemon/src/setup/routes.test.ts` and
`packages/daemon/src/coordinator/loop.test.ts`. See the installed Grok Build 1.0.112 user guide
(`~/.grok/docs/user-guide/14-headless-mode.md` and `22-permissions-and-safety.md`).
