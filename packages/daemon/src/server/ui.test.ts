import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentsSnapshot, BoardIssue, BoardSnapshot, LoopView } from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import type { LoopSnapshot } from "../coordinator/loop.ts";
import { startDaemon } from "./daemon.ts";
import { createEventBus } from "./events.ts";
import { createLogBuffer } from "./logs.ts";
import { staticRoutes } from "./static.ts";
import { agentsView, buildBoard, createBoardSource, createUiApi, streamOf } from "./ui.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const issue = (key: string, state: string, extra: Partial<BoardIssue> = {}): BoardIssue => ({
  id: `id-${key}`,
  key,
  title: `Title ${key}`,
  state,
  priority: 3,
  labels: [],
  url: `https://linear.test/${key}`,
  blockedBy: [],
  updatedAt: "2026-11-20T09:00:00.000Z",
  ...extra,
});

const idle: LoopSnapshot = { lastPollAt: null, runs: [], blocked: [], limits: [], usage: {} };

const running: LoopSnapshot = {
  lastPollAt: "2026-11-20T10:00:00.000Z",
  runs: [
    {
      issueId: "id-MET-41",
      issueKey: "MET-41",
      title: "Board API",
      agent: "backend",
      role: "backend",
      startedAt: "2026-11-20T09:50:00.000Z",
      budgetMs: 1_800_000,
      tokens: 1500,
      harness: "claude-code",
      lastAction: "Edit src/app.ts",
      stopping: false,
    },
  ],
  blocked: [
    {
      issueKey: "MET-43",
      parentKey: "MET-40",
      prUrl: "https://github.test/pull/7",
      reason: "touches protected paths",
    },
  ],
  limits: [],
  usage: { "id-MET-41": { input: 100, cached: 20, output: 5 } },
};

const runningView: LoopView = { state: "running", blocking: [], limits: [] };

test("buildBoard marks running and blocked issues from the loop", () => {
  const board = buildBoard(
    [issue("MET-41", "In Progress"), issue("MET-43", "In Review"), issue("MET-44", "Ready")],
    running,
  );
  assert.equal(board[0]?.agent, "backend");
  assert.deepEqual(board[0]?.tokens, { input: 100, cached: 20, output: 5 });
  assert.equal(board[1]?.blocked, "touches protected paths");
  assert.equal(board[1]?.tokens, undefined);
  assert.equal(board[2]?.agent, undefined);
  assert.equal(board[2]?.blocked, undefined);
});

test("buildBoard shows the Needs input record only while the issue is in Needs input (MET-440)", () => {
  const why = {
    reason: "Plan rejected twice: not JSON",
    next: "Edit the ticket's Done when or brief, then move it to Ready.",
    at: "2026-12-06T10:00:00.000Z",
  };
  const loop: LoopSnapshot = {
    ...idle,
    needsInput: { "id-MET-41": why, "id-MET-42": why },
  };
  const board = buildBoard(
    [issue("MET-41", "Needs input"), issue("MET-42", "Ready"), issue("MET-43", "Needs input")],
    loop,
  );
  assert.deepEqual(board[0]?.needsInput, why);
  assert.equal(board[0]?.blocked, undefined, "not the merge gate's blocked field");
  assert.equal(board[1]?.needsInput, undefined, "a stale record never shows");
  assert.equal(board[2]?.needsInput, undefined, "no record, no field");
});

test("agentsView lists every agent in role order with its runs", () => {
  const view = agentsView(mergeLayers([]), running);
  assert.deepEqual(
    view.agents.map((a) => [a.name, a.role, a.harness, a.runs.map((r) => r.issueKey)]),
    [
      ["coordinator", "coordinator", "claude-code", []],
      ["backend", "backend", "claude-code", ["MET-41"]],
      ["frontend", "frontend", "claude-code", []],
      ["qa", "qa", "claude-code", []],
      ["reviewer", "reviewer", "codex", []],
    ],
  );
  assert.deepEqual(view.agents[1]?.runs[0], {
    issueKey: "MET-41",
    title: "Board API",
    startedAt: "2026-11-20T09:50:00.000Z",
    budgetMs: 1_800_000,
    tokens: 1500,
    harness: "claude-code",
    lastAction: "Edit src/app.ts",
    stopping: false,
  });
  assert.equal(view.lastPollAt, "2026-11-20T10:00:00.000Z");
  assert.equal(view.maxConcurrent, 1);
});

test("agentsView carries the harness holds in force (MET-82)", () => {
  assert.deepEqual(agentsView(mergeLayers([]), idle).limits, []);
  const limits = [
    { harness: "claude-code" as const, until: "2026-11-20T12:00:00.000Z", backoff: false },
  ];
  assert.deepEqual(agentsView(mergeLayers([]), { ...idle, limits }).limits, limits);
});

test("the board source caches Linear, keeps the last good read, and serves it without a read", async () => {
  let reads = 0;
  let fail = false;
  let now = 0;
  const board = createBoardSource({
    read: async () => {
      reads++;
      if (fail) throw new Error("Linear is down");
      return [issue("MET-41", "In Progress")];
    },
    loop: () => running,
    ttlMs: 15_000,
    now: () => new Date(Date.UTC(2026, 10, 20, 10) + now),
  });
  assert.equal(board.cached?.(), undefined, "nothing cached before the first read");
  const first = await board.read();
  assert.equal(first.fetchedAt, "2026-11-20T10:00:00.000Z");
  assert.equal(first.issues[0]?.agent, "backend");
  assert.deepEqual(board.cached?.(), first, "the cached board carries the loop's marks");
  await Promise.all([board.read(), board.read()]);
  assert.equal(reads, 1, "fresh reads come from the cache");

  now = 16_000;
  fail = true;
  const stale = await board.read();
  assert.equal(reads, 2);
  assert.equal(stale.error, "Linear is down");
  assert.equal(stale.fetchedAt, "2026-11-20T10:00:00.000Z", "the last good read stays");
  assert.equal(stale.issues.length, 1);
  assert.deepEqual(board.cached?.(), stale, "the cached board reports the error too");
});

test("a tick read feeds the board source so its poll does not read Linear again", async () => {
  let reads = 0;
  let now = 0;
  const board = createBoardSource({
    read: async () => {
      reads++;
      return [issue("MET-41", "In Progress")];
    },
    loop: () => idle,
    ttlMs: 15_000,
    now: () => new Date(Date.UTC(2026, 10, 20, 10) + now),
  });
  board.feed?.([issue("MET-41", "In Review")], "2026-11-20T10:00:00.000Z");
  const fed = await board.read();
  assert.equal(reads, 0, "the tick read is still fresh, so no Linear call");
  assert.equal(fed.issues[0]?.state, "In Review");
  now = 16_000;
  await board.read();
  assert.equal(reads, 1, "after the TTL the board reads Linear again");
});

test("a write upserts into the cache and survives a poll that is still older (MET-307)", async () => {
  let now = 0;
  const reads: BoardIssue[][] = [
    [issue("MET-41", "In Progress")],
    [issue("MET-41", "In Progress", { title: "Old title" })],
    [issue("MET-41", "Ready", { title: "New title", updatedAt: "2026-11-20T10:02:00.000Z" })],
  ];
  const board = createBoardSource({
    read: async () => reads.shift() ?? [],
    loop: () => idle,
    ttlMs: 15_000,
    now: () => new Date(Date.UTC(2026, 10, 20, 10) + now),
  });
  await board.read();

  const written = issue("MET-41", "Ready", {
    title: "New title",
    updatedAt: "2026-11-20T10:01:00.000Z",
    sortOrder: 1,
  });
  board.upsert(written);
  assert.deepEqual(board.cached?.()?.issues, [written], "the write shows at once");

  now = 16_000;
  const stale = await board.read();
  assert.deepEqual(stale.issues, [written], "the older poll does not undo the write");

  now = 32_000;
  const fresh = await board.read();
  assert.equal(fresh.issues[0]?.title, "New title", "Linear caught up");
  assert.equal(fresh.issues[0]?.state, "Ready");
});

test("an upsert before the first read serves that issue as the cached board (MET-307)", () => {
  const board = createBoardSource({ read: async () => [], loop: () => idle });
  assert.equal(board.cached?.(), undefined);
  const written = issue("MET-42", "Backlog");
  board.upsert(written);
  assert.deepEqual(board.cached?.(), { fetchedAt: null, issues: [written] });
});

test("a create in the same millisecond as a poll start keeps the new card (MET-307 R2)", async () => {
  let now = 0;
  let release: (issues: BoardIssue[]) => void = () => {};
  const firstRead = new Promise<BoardIssue[]>((resolve) => {
    release = resolve;
  });
  let next: () => Promise<BoardIssue[]> = () => firstRead;
  const board = createBoardSource({
    read: () => next(),
    loop: () => idle,
    ttlMs: 15_000,
    now: () => new Date(Date.UTC(2026, 10, 20, 10) + now),
  });
  const first = board.read();
  // The write and the poll's start share the same millisecond.
  const created = issue("MET-42", "Backlog", { updatedAt: "2026-11-20T10:00:01.000Z" });
  board.upsert(created);
  release([issue("MET-41", "Ready")]);

  const snapshot = await first;
  assert.deepEqual(
    snapshot.issues.map((item) => item.key),
    ["MET-41", "MET-42"],
    "the poll that started before the create keeps it",
  );

  now = 20_000;
  next = async () => [];
  const removed = await board.read();
  assert.deepEqual(removed.issues, [], "a poll that started after the create removes it");
});

test("a pending write expires after a bounded age (MET-307 R2)", async () => {
  let now = 0;
  const old = issue("MET-42", "Backlog", { updatedAt: "2026-11-20T09:00:00.000Z" });
  const board = createBoardSource({
    read: async () => [old],
    loop: () => idle,
    ttlMs: 1_000,
    pendingTtlMs: 5_000,
    now: () => new Date(Date.UTC(2026, 10, 20, 10) + now),
  });
  await board.read();
  now = 1_000;
  board.upsert(issue("MET-42", "Ready", { updatedAt: "2026-11-20T10:00:00.000Z" }));
  assert.equal(board.cached?.()?.issues[0]?.state, "Ready");

  now = 7_000;
  const snapshot = await board.read();
  assert.equal(snapshot.issues[0]?.state, "Backlog", "the expired write no longer wins");
});

async function api(
  options: {
    loop?: () => LoopSnapshot;
    board?: () => Promise<BoardSnapshot>;
    boardPollMs?: number;
  } = {},
) {
  const logs = createLogBuffer({ now: () => new Date("2026-11-20T10:00:00.000Z") });
  const bus = createEventBus({ instanceId: "test" });
  const loop = options.loop ?? (() => running);
  const boardSource = {
    read: options.board ?? (async (): Promise<BoardSnapshot> => ({ fetchedAt: null, issues: [] })),
    upsert: (): void => {},
  };
  const ui = createUiApi({
    bus,
    board: boardSource,
    agents: (): AgentsSnapshot => agentsView(mergeLayers([]), loop()),
    logs,
    ...(options.boardPollMs === undefined ? {} : { boardPollMs: options.boardPollMs }),
  });
  const daemon = await startDaemon({ routes: ui.routes });
  return { daemon, logs, bus, ui };
}

test("GET /api/board, /api/agents and /api/logs return the read models", async () => {
  const { daemon, logs, ui } = await api();
  try {
    logs.push("MET-41: backend started on Codex, gpt-6.2-sol, high (S, 30 min)");
    assert.deepEqual(await (await fetch(`${daemon.url}/api/board`)).json(), {
      fetchedAt: null,
      issues: [],
    });
    const agents = (await (await fetch(`${daemon.url}/api/agents`)).json()) as AgentsSnapshot;
    assert.equal(agents.agents[1]?.runs[0]?.issueKey, "MET-41");
    const res = await fetch(`${daemon.url}/api/logs`);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(
      ((await res.json()) as { lines: { text: string }[] }).lines.map((l) => l.text),
      ["MET-41: backend started on Codex, gpt-6.2-sol, high (S, 30 min)"],
    );
  } finally {
    ui.close();
    await daemon.close();
  }
});

/** Reads server-sent events until `until` holds. */
async function readEvents(
  res: Response,
  until: (events: Array<{ event: string; data: unknown; id?: string }>) => boolean,
) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: Array<{ event: string; data: unknown; id?: string }> = [];
  let buffer = "";
  while (!until(events)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      const id = /^id: (.*)$/m.exec(frame)?.[1];
      if (event && data) {
        events.push({ event, data: JSON.parse(data), ...(id === undefined ? {} : { id }) });
      }
      end = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel();
  return events;
}

test("GET /api/events sends the state first, then agent, loop, pause and log changes", async () => {
  const { daemon, logs, bus, ui } = await api({ loop: () => idle });
  try {
    bus.publish({ type: "pause", data: { paused: false } });
    bus.publish({ type: "agents", data: agentsView(mergeLayers([]), idle) });
    bus.publish({ type: "board", data: { fetchedAt: null, issues: [] } });
    bus.publish({ type: "loop", data: { state: "setup", blocking: [] } });

    const res = await fetch(`${daemon.url}/api/events`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    assert.equal(res.headers.get("cache-control"), "no-store");
    let published = false;
    const seen = readEvents(res, (events) => {
      if (!published && events.length >= 4) {
        published = true;
        bus.publish({ type: "agents", data: agentsView(mergeLayers([]), running) });
        bus.publish({ type: "loop", data: runningView });
        bus.publish({ type: "pause", data: { paused: true, since: "2026-11-20T10:00:00.000Z" } });
        logs.push("MET-41: paused, re-queued");
      }
      return events.some((e) => e.event === "log");
    });
    const events = await seen;
    assert.deepEqual(
      events.slice(0, 4).map((e) => e.event),
      ["pause", "agents", "board", "loop"],
      "the state first, in one order",
    );
    const loops = events.filter((e) => e.event === "loop").map((e) => e.data as LoopView);
    assert.deepEqual(loops.at(-1), runningView, "the dead loop listener's shape");
    const agents = events.filter((e) => e.event === "agents").at(-1)?.data as AgentsSnapshot;
    assert.equal(agents.agents[1]?.runs[0]?.issueKey, "MET-41");
    const pauses = events.filter((e) => e.event === "pause").map((e) => e.data);
    assert.deepEqual(pauses.at(-1), { paused: true, since: "2026-11-20T10:00:00.000Z" });
    assert.deepEqual(events.at(-1)?.event, "log");
    assert.equal(
      (events.at(-1)?.data as { text?: string } | undefined)?.text,
      "MET-41: paused, re-queued",
    );
  } finally {
    ui.close();
    await daemon.close();
  }
});

test("an unchanged snapshot is not sent twice, and a log line carries its SSE id", async () => {
  const board: BoardSnapshot = {
    fetchedAt: "2026-11-20T10:00:00.000Z",
    issues: [issue("MET-41", "In Progress")],
  };
  const { daemon, logs, bus, ui } = await api({ board: async () => board });
  try {
    bus.publish({ type: "board", data: board });
    bus.publish({ type: "board", data: board });
    const res = await fetch(`${daemon.url}/api/events`);
    let repeated = false;
    const seen = readEvents(res, (events) => {
      if (!repeated && events.some((e) => e.event === "board")) {
        repeated = true;
        bus.publish({ type: "board", data: board });
        bus.publish({ type: "board", data: board });
        logs.push("MET-41: sentinel");
      }
      return events.some((e) => e.event === "log");
    });
    const events = await seen;
    assert.equal(
      events.filter((e) => e.event === "board").length,
      1,
      "the same board went out once",
    );
    const log = events.find((e) => e.event === "log");
    assert.match(log?.id ?? "", /^test:\d+$/, "a durable log event has an id");
  } finally {
    ui.close();
    await daemon.close();
  }
});

test("GET /api/events refreshes the board before the replayed frames", async () => {
  const fresh: BoardSnapshot = {
    fetchedAt: "2026-11-20T10:00:00.000Z",
    issues: [issue("MET-41", "In Progress")],
  };
  const { daemon, logs, ui } = await api({ board: async () => fresh });
  try {
    logs.push("first");
    logs.push("missed");
    const res = await fetch(`${daemon.url}/api/events`, {
      headers: { "Last-Event-ID": "test:1" },
      signal: AbortSignal.timeout(5_000),
    });
    const events = await readEvents(res, (events) => events.some((e) => e.id === "test:2"));
    const boardAt = events.findIndex((e) => e.event === "board");
    const replayAt = events.findIndex((e) => e.id === "test:2");
    assert.notEqual(boardAt, -1, "the current board is in the snapshot");
    assert.ok(boardAt < replayAt, "the current board precedes the replayed frames");
    assert.deepEqual(events[boardAt]?.data, fresh, "not the startup empty board");
  } finally {
    ui.close();
    await daemon.close();
  }
});

test("closing the daemon ends open event streams", async () => {
  const { daemon, bus, ui } = await api();
  bus.publish({ type: "pause", data: { paused: false } });
  const res = await fetch(`${daemon.url}/api/events`);
  assert.equal(res.status, 200);
  ui.close();
  await daemon.close();
  const rest = await res.text();
  assert.match(rest, /event: pause/);
});

test("staticRoutes serves the built UI with types, caching and a strict CSP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ui-"));
  roots.push(dir);
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "index.html"), "<!doctype html><title>harnessd</title>");
  await writeFile(join(dir, "assets", "index-abc123.js"), "console.log(1)");
  await writeFile(join(dir, "assets", "index-abc123.css"), "body{}");
  const daemon = await startDaemon({ routes: await staticRoutes(dir) });
  try {
    const page = await fetch(`${daemon.url}/`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(page.headers.get("cache-control"), "no-cache");
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await page.text(), "<!doctype html><title>harnessd</title>");

    const js = await fetch(`${daemon.url}/assets/index-abc123.js`);
    assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(js.headers.get("cache-control"), "public, max-age=31536000, immutable");
    const css = await fetch(`${daemon.url}/assets/index-abc123.css`);
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");

    assert.equal((await fetch(`${daemon.url}/index.html`)).status, 200);
    assert.equal((await fetch(`${daemon.url}/assets/../index.html`)).status, 200);
    assert.equal((await fetch(`${daemon.url}/assets/missing.js`)).status, 404);
    assert.equal((await fetch(`${daemon.url}/%2e%2e/package.json`)).status, 404);
  } finally {
    await daemon.close();
  }
});

test("staticRoutes of a missing folder serves nothing", async () => {
  assert.deepEqual(await staticRoutes(join(tmpdir(), "harnessd-no-such-ui")), []);
});

test("closing the last stream stops the board poll", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let boardReads = 0;
  const { daemon, ui } = await api({
    board: async () => {
      boardReads += 1;
      return { fetchedAt: null, issues: [] };
    },
    boardPollMs: 10,
  });
  try {
    const res = await fetch(`${daemon.url}/api/events`);
    await readEvents(res, (events) => events.some((event) => event.event === "board"));
    assert.equal(boardReads, 1);
  } finally {
    // Daemon shutdown waits for the response's cleanup.
    await daemon.close();
    ui.close();
  }
  t.mock.timers.tick(100);
  assert.equal(boardReads, 1);
});

test("GET /api/events replays durable frames after the current snapshots", async () => {
  const { daemon, logs, bus, ui } = await api();
  try {
    bus.publish({ type: "pause", data: { paused: true } });
    logs.push("first");
    logs.push("missed");
    const res = await fetch(`${daemon.url}/api/events`, {
      headers: { "Last-Event-ID": "test:1" },
      signal: AbortSignal.timeout(5_000),
    });
    const events = await readEvents(res, (events) => events.some((event) => event.id === "test:2"));
    assert.deepEqual(
      events.slice(0, 3).map(({ event, id }) => [event, id]),
      [
        ["pause", undefined],
        ["board", undefined],
        ["log", "test:2"],
      ],
      "the current snapshots, including the refreshed board, precede the replay",
    );
  } finally {
    ui.close();
    await daemon.close();
  }
});

const budgetRun = (parent?: { id: string; size?: "S" | "M" }): LoopSnapshot["runs"][number] => ({
  issueId: "id-MET-42",
  issueKey: "MET-42",
  title: "Agent list",
  agent: "backend",
  role: "backend",
  startedAt: "2026-11-20T09:50:00.000Z",
  budgetMs: 1_800_000,
  tokens: 1500,
  harness: "claude-code",
  stopping: false,
  ...(parent !== undefined ? { parent } : {}),
});

test("agentsView fills the run budget with the parent's weighted sum and its size limit (MET-330)", () => {
  const config = mergeLayers([]);
  const weight = config.limits.cached_token_weight;
  const view = agentsView(config, {
    ...idle,
    runs: [budgetRun({ id: "id-MET-40", size: "S" })],
    usage: { "id-MET-40": { input: 1000, cached: 10_000, output: 500 } },
    usageBaseline: { "id-MET-40": { input: 100, cached: 1000, output: 50 } },
  });
  const run = view.agents.find((a) => a.name === "backend")?.runs[0];
  assert.deepEqual(run?.budget, {
    used: 900 + 450 + Math.round(9000 * weight),
    limit: config.limits.token_budget.S,
  });
});

test("agentsView counts an unknown parent size against the M budget (MET-330, D-040)", () => {
  const config = mergeLayers([]);
  const view = agentsView(config, {
    ...idle,
    runs: [budgetRun({ id: "id-MET-40" })],
    usage: {},
  });
  const run = view.agents.find((a) => a.name === "backend")?.runs[0];
  assert.deepEqual(run?.budget, { used: 0, limit: config.limits.token_budget.M });
});

test("agentsView omits the run budget without a split record (MET-330)", () => {
  const view = agentsView(mergeLayers([]), {
    ...idle,
    runs: [budgetRun()],
    usage: { "id-MET-42": { input: 1, cached: 1, output: 1 } },
  });
  const run = view.agents.find((a) => a.name === "backend")?.runs[0];
  assert.equal(run !== undefined && "budget" in run, false);
});

test("agentsView gives the chain, the next step and skip reasons with until (D-085)", () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/w",
      settings: {},
      agents: {
        backend: {
          label: "x",
          keyPrefix: "agents.backend",
          fallbacks: [{ harness: "codex", model: "gpt-6.2-sol" }, { harness: "opencode" }],
        },
      },
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const limits = [
    { harness: "claude-code" as const, until: "2026-11-20T12:00:00.000Z", backoff: false },
  ];
  const view = agentsView(
    config,
    { ...idle, limits },
    {
      checks: [{ id: "harness.codex.auth", state: "fail" }],
      adapters: new Set(["claude-code", "codex"] as const),
    },
  );
  const backend = view.agents.find((a) => a.name === "backend");
  assert.deepEqual(backend?.chain, [
    {
      harness: "claude-code",
      model: "",
      source: "main",
      skip: "limited",
      until: "2026-11-20T12:00:00.000Z",
    },
    { harness: "codex", model: "gpt-6.2-sol", source: "fallback", skip: "not_signed_in" },
    { harness: "opencode", model: "", source: "fallback", skip: "no_adapter" },
  ]);
  assert.equal(backend?.next, undefined, "no usable step: no next");

  const open = agentsView(config, idle).agents.find((a) => a.name === "backend");
  assert.equal(open?.next, 0);
  assert.deepEqual(
    open?.chain?.map((s) => s.skip),
    [undefined, undefined, undefined],
  );
  // No fallbacks list: the role order follows, marked as such.
  const qa = agentsView(config, idle).agents.find((a) => a.name === "qa");
  assert.deepEqual(
    qa?.chain?.map((s) => s.source),
    ["main", "role"],
  );
});

test("agentsView carries a run's model and effort, and leaves both out when the run passes none (MET-387)", () => {
  const config = mergeLayers([]);
  const withBoth = agentsView(config, {
    ...idle,
    runs: [{ ...budgetRun(), model: "gpt-6.2-sol", effort: "high" }],
  });
  const run = withBoth.agents.find((a) => a.name === "backend")?.runs[0];
  assert.equal(run?.model, "gpt-6.2-sol");
  assert.equal(run?.effort, "high");
  const bare = agentsView(config, { ...idle, runs: [budgetRun()] });
  const none = bare.agents.find((a) => a.name === "backend")?.runs[0];
  assert.equal("model" in (none ?? {}), false);
  assert.equal("effort" in (none ?? {}), false);
});

test("a watcher attached to an open stream is held until that stream closes (MET-409 review R2)", async () => {
  const bus = createEventBus({ instanceId: "live" });
  let held = 0;
  const watch = () => {
    held += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held -= 1;
    };
  };
  const attaches = new Set<(w: () => () => void) => void>();
  const daemon = await startDaemon({
    routes: [
      {
        method: "GET",
        path: "/api/events",
        handler: () =>
          streamOf(bus, [], (attach) => {
            attaches.add(attach);
            return () => attaches.delete(attach);
          }),
      },
    ],
  });
  try {
    const res = await fetch(`${daemon.url}/api/events`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    assert.equal(attaches.size, 1, "the open stream can take a later watcher");
    for (const attach of attaches) attach(watch);
    assert.equal(held, 1);
    await reader.cancel();
    for (let i = 0; i < 100 && (held > 0 || attaches.size > 0); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(held, 0, "closing the stream releases the watcher it gained later");
    assert.equal(attaches.size, 0, "a closed stream takes no more watchers");
  } finally {
    await daemon.close();
    bus.close();
  }
});
