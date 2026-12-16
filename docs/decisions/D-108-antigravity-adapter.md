# D-108 Drive Antigravity through its headless CLI

Status: accepted. MET-1087, backend part of MET-72.

## Account usage

**Support Google account sign-in and Gemini API-key billing.** The [Antigravity Additional
Terms](https://antigravity.google/terms/) make the owner responsible for “authorizing an AI
Agent’s access and connection to data, applications, and systems.” Google’s [current
FAQ](https://antigravity.google/docs/faq/) says that headless `agy -p`, “including calling it
as a tool or subagent from another harness,” is “permitted under our Terms of Service.”
The [headless reference](https://antigravity.google/docs/cli/headless/) documents that
“Headless mode uses your cached credentials.” The [forum
thread](https://discuss.ai.google.dev/t/is-external-orchestration-of-antigravity-cli-headless-mode-supported-with-account-based-usage/183051)
describes the same account entitlements as interactive usage and records a later question
about conflicting earlier guidance. The current official FAQ resolves that conflict for the
supported CLI invocation.

harnessd invokes the unmodified CLI for complete agent tasks on the signed-in user's behalf.
The CLI owns the credentials, entitlement checks, and model calls. The terms restrict pooling
individual entitlements and using the harness as a model proxy. Gemini API billing is opt-in
through the daemon environment and the CLI's `modelProvider` setting. Settings uses the
CLI's login and presents its terminal command when authorization requires typed input.

## Transport and isolation

- Loop runs use one child per task through `startProcessRun`. The argv is
  `agy --print=<prompt> --output-format stream-json --dangerously-skip-permissions --print-timeout <seconds>`,
  with optional model, effort and `--conversation <id>`. The equals form binds a prompt
  beginning with a dash. CLI timeout is the task budget plus five minutes, defaulting to
  125 minutes when the task has no budget. The daemon budget and stall watchdog govern.
- The daemon owns a dedicated CLI home below the harnessd data directory, with dedicated
  XDG config, data and cache directories. Doctor, login, model listing, quota reads and both
  run transports use this scope. Users sign in to this scope through the CLI. Its auth and
  conversation files survive process exit. The daemon reads no credentials from disk.
  No per-run settings file is needed. A Gemini API key opts into the provider via inline
  settings. Changes made manually inside the dedicated home can influence subsequent runs.
- Native project rules, skills and MCP remain eligible for CLI discovery. The adapter has
  no native sync writer for Antigravity MCP. The dedicated home also changes home-relative
  paths for CLI-launched tools. Full-access tools run as the daemon user. The worktree is
  the starting directory.
- `--mode plan` changes instructions. In a local 1.5.6 probe it invoked shell and file-write
  tools. Coordinator and reviewer selection skip Antigravity, and the adapter rejects
  read-only requests before spawn. Model verification and explicit model probes need an
  enforceable read-only mode.
- Live chat uses `--input-format stream-json` with the same output, approval and isolation
  flags, consuming one user message per turn. A retained thread keeps its process. A new
  process resumes the stored conversation explicitly. Chat queues busy input and stops the
  process tree when interrupted. It has no steer, in-process cancel, or background-turn handling.

## Events and limits

`init`, `step_update` and `result` provide the session ID, model text, tools, step usage
and final result. Model steps count toward the turn cap. The CLI's step and result usage
report cache reads separately. Resumed runs and live chat use step usage to avoid counting
conversation totals again. Reasoning is shown when the CLI emits it. Cost is present only
when reported for the run. No CLI tool-output cap is documented, so harnessd clips its
emitted tool results.

A refusal produces an error tool event and a log line. Even on exit 0, the run fails with
`tool refused: <tool>`. A 429, quota or rate-limit failure returns `limited` with the reset
time when supplied and up to 300 characters of diagnostic. The existing hold and fallback
rules apply. Auth failures use the `auth` reason. Account-backed holds can be refreshed
with the token-free `agy usage --json` command. API-key runs use only run-time detection.

## Compatibility and evidence

CLI 1.5.32 was checked for version, model and quota commands, account status and headless
NDJSON. A 1.5.6 run also confirmed tool updates, cached token counts and the limits of plan
mode. The five checked-in JSONL files are synthetic replays using the documented envelope
and, for tool updates, the observed CLI fields. They contain no account or machine data.
The failure cases model the expected diagnostic forms. See the [CLI
reference](https://antigravity.google/docs/cli/reference/) and [quota
command](https://antigravity.google/docs/cli/commands/usage/).

Gemini CLI needs a separate adapter. Its `gemini -p -o stream-json` command uses its own
auth and settings, and its stream uses `type` records such as `tool_use` and `tool_result`
in place of Antigravity's `event` and `step_update` envelopes. See the [Gemini CLI
headless reference](https://geminicli.com/docs/cli/headless/).
