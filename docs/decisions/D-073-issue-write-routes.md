# D-073 Issue write routes and the write-through board cache

Status: draft. Issue: MET-307, part of MET-257. Amends D-024.

- The local API has issue write routes: `POST /api/issues` creates an issue,
  `POST /api/issues/:key/move` sets a state and optional manual position, and
  `POST /api/issues/:key/comment` posts a markdown comment. `GET /api/issues/:key`
  reads one issue as `IssueDetail`. The routes are additive; the loopback Host
  check, the JSON content type and the 64 KiB body limit stay.
- A write goes through one serialized `BoardWriter`, built in `createApp` next to
  the board source. It calls the existing Linear GraphQL client (D-002), maps a
  Linear `not_found` to 404 and any other `LinearError` to 502 `linear_error`, and
  never retries a write silently. A move whose key is in `loop.running()` answers
  409 `busy`. In setup the four issue routes answer 409 `setup_incomplete`; pause
  and resume keep working (D-026).
- Each write is idempotent by a body `idempotencyKey` (8 to 128 characters). The
  writer keeps the body hash and the answer in memory for 24 hours, at most 1,000
  entries. The same key with the same body returns the saved answer and makes no
  Linear call; a different body answers 409 `idempotency_conflict`. A failed write
  is not saved. The map does not survive a daemon restart and loop.json gains no
  key.
- The board source takes a write-through update: `upsert(issue)` replaces or adds
  the mutation's own returned fields without a full list read. A later poll keeps
  the written copy while Linear returns an older `updatedAt`, so a stale read never
  undoes a write. A card absent from a poll that started before the write is kept;
  a poll that starts after the write and omits it removes it, and unmatched pending
  copies expire after three board polls. A comment never rolls back a newer cached
  state or manual order. The 15 s poll stays for changes made outside harnessd, and
  the SSE transport stays as D-024 defines it. A write publishes one ephemeral
  `board` event with the full `BoardSnapshot`.
- A move resolves every mutation input first and checks `loop.running()` for the
  key synchronously, immediately before the Linear mutation; a run that starts
  during those reads still answers 409 `busy`.
- Linear's manual order is its `sortOrder`, ascending, top first (D-006, D-050).
  A move without `after` sets only the state. `after: null` puts the issue at the
  top of the target column (lowest sortOrder minus 1). `after: "<key>"` puts it
  between that issue and the next one (the midpoint), or one after it when it is
  last. The state and sortOrder go in one update. An `after` issue outside the
  target state, or the moved issue itself, is 400 `invalid_body`.
- `harnessd ctl` is a thin CLI over these routes on `createDaemonClient`. It prints
  one compact JSON object: the route body on success, `{ error, message }` on a
  failure, and `{ error: "usage" }` with exit 2 for a usage error. It never writes
  the pause flag file; `harnessd pause` stays the daemon-free kill switch (D-014).

Why: the board app and the coordinator need to change the task source without a
person opening Linear. One set of write routes serves both, and the board shows its
own writes at once without turning the 15 s poll into a write path.

Consequences: docs/API.md gains the issue routes and the 502 row; docs/CTL.md
describes the CLI. Moving the pause, setup and secret parsers onto the shared body
parser, persisting idempotency keys in loop.json, and the UI that calls these routes
are out of scope.
