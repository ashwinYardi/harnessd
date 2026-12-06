# D-094 Linear limit gate, shared tick read and idle interval

Status: accepted 2026-12-06. Issue: MET-423, part of MET-413. Amends D-024 (the board
poll runs only with a stream client), D-068 (the gate replaces the external backoff for
Linear rate limits) and D-073 (writes feed the tick read).

Linear limits each API key per hour by request count and by query complexity. The daemon
polled once per Project every 30 s and its board poll read Linear every 15 s, so one key
with a few Projects spent the hourly budget while no work was running. A 429 sent the
loop into the D-068 15-minute external backoff, which did not end at Linear's reset time.

## The limit gate

- One `LinearLimitGate` per API key, kept by a SHA-256 hash of the key in memory. Every
  `LinearClient` built with that key shares it: each Project loop, the board source poll,
  the board writer, the status checks and the intake probe. A Project with its own key
  gets its own gate. The gate never holds or logs the key.
- `X-RateLimit-Requests-Limit/-Remaining/-Reset`, `X-RateLimit-Complexity-Limit/-Remaining/-Reset`
  and `X-Complexity` are read on every answer, not only on a 429. A Reset below `1e12` is
  seconds; otherwise it is epoch ms. With no headers the budget is 5,000 requests per hour.
- A 429 or `RATELIMITED` answer closes the gate until the latest Reset among the exhausted
  windows, plus 0 to 30 s of random jitter. With no Reset it uses Retry-After, then a
  15-minute backoff that doubles to at most 1 hour. A successful answer with Remaining 0
  closes it the same way. A clean answer with budget left resets the doubling.
- While the gate is closed every call throws `LinearError rate_limited` with
  `Linear limited until <ISO>` and sends no request. The first call after the reset goes
  out normally, so the loop resumes without a restart. The in-request retry stays only
  when the wait is 60 s or less.
- The state is in memory only. `loop.json` and `holds.json` gain no key. After a restart a
  call either succeeds or gets one 429, which closes the gate again, at a cost of one
  request.
- `rate_limited` stays the D-068 `external` class and is never permanent: it counts no
  attempt, no QA failure, no review round and no harness switch, never pauses intake and
  sends no notice. The gate replaces the 15-minute external backoff for Linear limits.

## What the limit changes

- A tick while the gate is closed does no Linear work: no grill, plan, dispatch, settle or
  repair write. Runs in flight finish; their writes wait in the existing `pendingQa`,
  `pendingReview`, `pendingReviewSettle` and `pendingRequeue` records and replay after the
  reset. The loop logs `Linear limited until HH:MM` once and `Linear limit over, resuming`
  once.
- The `linear.key`, `linear.team` and `linear.states` checks make no call and report `warn`
  with `Linear limited until <ISO>`, never `fail` or `missing` (D-023).
- A board write through the app or ctl makes no call and answers 502 `linear_error` with
  the limit message. It saves no idempotency answer; the route shape is unchanged.

## The tick read

- Each Project tick starts with one paged board query. Its rows carry id, state, parentId,
  sortOrder, labels and updatedAt, and every step of that tick reads it instead of calling
  `getIssue`, `listChildren`, `listReady` or `listReadyContaining`. Children come from
  `parentId`.
- A fresh read happens only when a tracked issue is missing from the tick read (for
  example Canceled), or when a step needs a newer description than the cached copy.
- Every write applies its returned fields to the tick read and the board source with the
  D-073 write-through upsert; an older `updatedAt` never replaces a newer copy. Existing
  re-reads that guard against a stale Linear read keep one direct `getIssue`; docs/LOOP.md
  lists them.
- The tick read feeds the board source, so its 15 s poll reuses it within the TTL. The
  board source still polls only while an event-stream client is connected (D-024).

## Intervals and metrics

- The tick interval is 30 s while the Project is busy and 120 s while it is idle, as code
  constants, not config. A Project is idle when no run is in flight, no QA app runs, no
  `pendingQa`, `pendingReview`, `pendingReviewSettle` or `pendingRequeue` record waits,
  and the last tick dispatched nothing. A parent in Needs input counts as idle.
- A board write through the app or ctl, `POST /api/start` and a resume schedule the next
  tick at once.
- The client counts every request and its X-Complexity, tagged with the Project tick or
  `other`. Each tick ends with one in-memory record (Project, requests, complexity,
  interval kind); the last 60 records are kept and `metrics.json` gains nothing.
- `GET /api/metrics` gains an optional `linear` object: the last tick, the hourly sums, the
  latest Remaining and Reset and `limitedUntil`. `LoopView` gains an optional `linear`
  object `{ limitedUntil?, remaining?, limit?, resetAt? }`, so `ctl status` shows the end
  at `loop.linear.limitedUntil`. A gate start or end publishes the loop change.

Why: Linear's own reset is the only correct end time, and an idle loop must not spend the
key's budget. One query per tick and a 2-minute idle poll cut the idle reads by an order of
magnitude while keeping the board current for anyone watching.

Consequences: docs/LOOP.md describes the tick read, intervals and gate; docs/API.md adds
`LoopView.linear`, the metrics `linear` object and the 502 limit answer; docs/CTL.md shows
`loop.linear`. The sidebar and Settings display of the limit, any persisted limit state and
a config key for the intervals are out of scope.
