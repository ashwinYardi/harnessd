# D-078 A live limit read sets the hold's end

Status: accepted 2026-12-01. Issue: MET-353 (part of MET-346). Amends D-034.

## Context

D-034 holds a harness after a limited run. With no reset time, the hold waits a blind backoff: 15 minutes, doubled up to 2 hours. On 2026-12-01 the owner reset the Codex limits, and Codex showed 100% left. harnessd still held Codex for 2 hours, because each limited run gave no reset time. The log had no raw limit message to show the real cause.

## Decision

**(a) A limit read with no model turn.** Each harness that has one reads its limits from its installed CLI (D-002). No vendor HTTP API and no model turn.

- Codex: `codex app-server`, the one-shot call of D-077, with the request `account/rateLimits/read`. The answer's `rateLimits.primary` and `secondary` windows give the percent used, the window in minutes and the reset time (Unix seconds).
- Claude Code: `claude -p /usage --output-format json --no-session-persistence --setting-sources "" --strict-mcp-config --mcp-config '{"mcpServers":{}}'`. `/usage` is a local command: the answer reports `num_turns` 0 and cost 0. Each line such as `Current session: 25% used · resets Dec 1 at 3:59pm (Asia/Calcutta)` is one window. The labels "session" and "week" give 300 and 10080 minutes.
- OpenCode: no source. `opencode stats` counts local history, not plan windows, and OpenCode reaches pay-per-use providers. OpenCode keeps the run-based detection of D-034.

The read uses the same binary lookup and env as the model list (D-031). Each read gets the status-engine limit of 5 s (D-042). A timeout is a failed read.

**(b) The read drives the hold.** A read is reached when any window is at 100 percent or more; it is room when every window is below 100 percent.

- Room ends an active hold at once. The log says `<Harness> limit has room again, hold ended`, and loop.json is saved. A hold with a backoff is kept, marked ended, as an expired one is.
- Reached sets the hold's end to the latest reset time among the reached windows. It adds no backoff doubling.
- The D-034 backoff applies only when the read fails, or when a reached window gives no reset time.
- A read changes only an active hold. A reached read with no hold starts none: runs still detect the limit.

**(c) When the loop reads.** During an active hold, at most once every 5 minutes per harness. The last-read time is kept in memory, so after a restart the first tick reads at once. One read also runs right after a run ends `limited`; it is not throttled. No read runs for a harness with no hold. A second limited run within 5 minutes of a room read keeps its new hold until the next read.

**(d) One reader.** One limit reader per daemon serves the loop, the status check and Settings. It shares a read in flight. Every read in the daemon feeds the hold. `harnessd doctor` in its own process touches no hold.

**(e) The check.** `harness.<id>.limit` (D-023 shape) for each harness with a source that an agent uses. `ok` with room; `warn` when reached or when the read fails. Never `fail` or `missing`, so it blocks nothing. GET /api/status reuses a read up to 5 minutes old.

**(f) The raw message.** A limited run's own limit text (the error event or the stderr line) is logged as `<key>: <Harness> limit message: <text>`: one line, env secrets masked, cut to 300 characters. It is an in-memory RunResult field; loop.json gets no new key.

## Why

- The CLI knows the limit. Reading it beats guessing with a backoff.
- A read costs no tokens, and the 5-minute throttle bounds both the reads and the wasted runs.
