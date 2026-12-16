import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type MetricsView, resolveRoles, type TicketMetrics } from "@harnessd/shared";
import { BODY, cleanupRoots, fakeAdapter, nextRun, plan, setup } from "./loop-fakes.test-util.ts";
import {
  createFileMetricsStore,
  createLinearTickMetrics,
  createMetricsRecorder,
  formatTotalsLine,
  METRICS_KEEP_DAYS,
  METRICS_MAX_HELD,
  METRICS_MAX_TICKETS,
  type MetricsState,
  type MetricsStore,
  metricsRoleOf,
  metricsStatePath,
  totals,
  withMetrics,
} from "./metrics.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
  await cleanupRoots();
});

const T0 = Date.parse("2026-11-20T10:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

function memory(initial?: MetricsState): MetricsStore & { saved: MetricsState[] } {
  let state: MetricsState = initial ?? { version: 1, tickets: {}, links: {} };
  const saved: MetricsState[] = [];
  return {
    saved,
    async load() {
      return structuredClone(state);
    },
    async save(next) {
      state = structuredClone(next);
      saved.push(state);
    },
  };
}

/** A recorder whose clock the test moves. */
function recorder(store: MetricsStore = memory()) {
  let now = at(0);
  const logs: string[] = [];
  const metrics = createMetricsRecorder({ store, now: () => now, log: (l) => logs.push(l) });
  return {
    metrics,
    logs,
    store,
    move(minutes: number) {
      now = at(minutes);
    },
  };
}

function ticket(over: Partial<TicketMetrics> & { parentId: string }): TicketMetrics {
  return {
    runs: { coordinator: 0, builder: 0, reviewer: 0, qa: 0 },
    reviewRounds: 0,
    qaRounds: 0,
    prs: [],
    needsInput: 0,
    humanActions: 0,
    stalls: 0,
    stops: {},
    ...over,
  };
}

/** A ticket picked at `T0 + pick` minutes and done `lead` minutes later. */
function doneTicket(id: string, pick: number, lead: number, over: Partial<TicketMetrics> = {}) {
  return ticket({
    parentId: id,
    key: id,
    pickedAt: at(pick).toISOString(),
    doneAt: at(pick + lead).toISOString(),
    ...over,
  });
}

// --- totals ----------------------------------------------------------------

test("totals of no tickets are null and unmet, never NaN", () => {
  const t = totals([], at(0));
  assert.equal(t.tickets, 0);
  for (const key of [
    "leadMinutesMedian",
    "leadMinutesP90",
    "zeroTouchRate",
    "runsPerPr",
    "reviewRoundsPerPr",
    "qaRoundsPerPr",
  ] as const) {
    assert.equal(t[key].value, null, key);
    assert.equal(t[key].met, null, key);
  }
  assert.deepEqual(t.ticketsPerDay, { value: 0, target: 15, goal: "at_least", met: false });
  assert.deepEqual(t.leadMinutesMedian, { value: null, target: 30, goal: "at_most", met: null });
});

test("the median of an even count averages the middle two; p90 is the nearest rank", () => {
  const leads = [10, 20, 30, 40];
  const t = totals(
    leads.map((lead, i) => doneTicket(`P${i}`, i, lead)),
    at(1_000),
  );
  assert.equal(t.leadMinutesMedian.value, 25);
  assert.equal(t.leadMinutesMedian.met, true);
  // Nearest rank: ceil(0.9 × 4) = 4th value.
  assert.equal(t.leadMinutesP90.value, 40);
  assert.equal(t.leadMinutesP90.met, true);

  const ten = totals(
    Array.from({ length: 10 }, (_, i) => doneTicket(`Q${i}`, 0, (i + 1) * 10)),
    at(1_000),
  );
  assert.equal(ten.leadMinutesMedian.value, 55);
  assert.equal(ten.leadMinutesMedian.met, false);
  // ceil(0.9 × 10) = 9th value: 90 minutes, on the target.
  assert.equal(ten.leadMinutesP90.value, 90);
  assert.equal(ten.leadMinutesP90.met, true);
  assert.equal(totals([doneTicket("one", 0, 7)], at(100)).leadMinutesMedian.value, 7);
});

test("zero-touch counts done tickets with no Needs input and no human action", () => {
  const t = totals(
    [
      doneTicket("a", 0, 10),
      doneTicket("b", 0, 10, { needsInput: 1 }),
      doneTicket("c", 0, 10, { humanActions: 2 }),
      doneTicket("d", 0, 10, { stalls: 3, stops: { timed_out: 1 } }),
      // Not done: left out of the rate.
      ticket({ parentId: "e", pickedAt: at(0).toISOString() }),
    ],
    at(100),
  );
  assert.equal(t.tickets, 4);
  assert.equal(t.zeroTouchRate.value, 0.5);
  assert.equal(t.zeroTouchRate.met, false);
  assert.equal(totals([doneTicket("a", 0, 10)], at(100)).zeroTouchRate.met, true);
});

test("per-PR totals divide builder, reviewer and QA counts by merged PRs", () => {
  const t = totals(
    [
      doneTicket("a", 0, 10, {
        runs: { coordinator: 2, builder: 2, reviewer: 2, qa: 1 },
        reviewRounds: 2,
        qaRounds: 2,
        prs: ["A-1", "A-2"],
      }),
      doneTicket("b", 0, 10, {
        runs: { coordinator: 5, builder: 1, reviewer: 1, qa: 1 },
        reviewRounds: 1,
        qaRounds: 1,
        prs: ["B-1"],
      }),
      // No merged PR: it adds nothing to the per-PR totals.
      doneTicket("c", 0, 10, { runs: { coordinator: 1, builder: 9, reviewer: 0, qa: 0 } }),
    ],
    at(100),
  );
  // (2+2+1 + 1+1+1) runs / 3 PRs; coordinator runs are not counted.
  assert.equal(t.runsPerPr.value, 8 / 3);
  assert.equal(t.runsPerPr.met, true);
  assert.equal(t.reviewRoundsPerPr.value, 1);
  assert.equal(t.qaRoundsPerPr.value, 1);
  assert.equal(t.qaRoundsPerPr.met, true);
});

test("tickets per day counts Done in the last 7 days, picked up or not", () => {
  const now = at(8 * 24 * 60);
  const t = totals(
    [
      doneTicket("old", 0, 10),
      doneTicket("new1", 7 * 24 * 60, 10),
      doneTicket("new2", 7 * 24 * 60, 20),
      ticket({ parentId: "nopick", doneAt: at(8 * 24 * 60 - 5).toISOString() }),
    ],
    now,
  );
  assert.equal(t.ticketsPerDay.value, 3 / 7);
  assert.equal(t.ticketsPerDay.met, false);
  // The ticket with no pick-up time is not in the lead-time set.
  assert.equal(t.tickets, 3);
});

test("the summary line shows each total and its target", () => {
  const line = formatTotalsLine(
    totals(
      [
        doneTicket("a", 0, 24, {
          runs: { coordinator: 2, builder: 1, reviewer: 1, qa: 1 },
          prs: ["A-1"],
          reviewRounds: 1,
          qaRounds: 1,
        }),
      ],
      at(100),
    ),
  );
  assert.equal(
    line,
    "Loop metrics (1 ticket): lead median 24m (target ≤30m), p90 24m (≤90m), zero-touch 100% (≥90%), runs/PR 3.0 (≤3), review rounds/PR 1.0 (≤2), QA rounds/PR 1.0 (≤1), tickets/day 0.1 (≥15)",
  );
  assert.match(
    formatTotalsLine(totals([], at(0))),
    /^Loop metrics \(0 tickets\): lead median n\/a/,
  );
});

// --- recording ---------------------------------------------------------------

test("each event adds to its parent's row", async () => {
  const r = recorder();
  const { metrics } = r;
  metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  metrics.record({
    type: "run",
    parentId: "p1",
    role: "coordinator",
    tokens: { input: 10, cached: 5, output: 1 },
  });
  metrics.record({ type: "run", parentId: "p1", role: "coordinator" });
  metrics.record({ type: "link", issueId: "part1", issueKey: "MET-2", parentId: "p1" });
  metrics.record({
    type: "run",
    parentId: "p1",
    role: "builder",
    tokens: { input: 1, cached: 0, output: 2 },
  });
  metrics.record({ type: "switch", ref: "part1", reason: "stalled" });
  metrics.record({ type: "switch", ref: "part1", reason: "timed out" });
  metrics.record({ type: "switch", ref: "p1", reason: "failed (exit 1)" });
  metrics.record({ type: "review", parentId: "p1" });
  metrics.record({ type: "review", parentId: "p1" });
  metrics.record({ type: "run", parentId: "p1", role: "reviewer" });
  metrics.record({ type: "qa", parentId: "p1", judged: 1 });
  metrics.record({ type: "run", parentId: "p1", role: "qa" });
  // A part escalated by its own key, and the parent by its key.
  metrics.record({ type: "notice", kind: "needs_input", ref: "MET-2" });
  metrics.record({ type: "notice", kind: "needs_human", ref: "MET-1", part: "MET-2" });
  metrics.record({ type: "notice", kind: "merged", ref: "MET-1", part: "MET-2" });
  metrics.record({ type: "notice", kind: "merged", ref: "MET-1", part: "MET-2" });
  r.move(42);
  metrics.record({ type: "done", parentId: "p1", key: "MET-1" });
  r.move(60);
  metrics.record({ type: "done", parentId: "p1", key: "MET-1" });

  const view = await metrics.snapshot();
  assert.equal(view.at, at(60).toISOString());
  assert.deepEqual(view.tickets, [
    {
      parentId: "p1",
      key: "MET-1",
      pickedAt: at(0).toISOString(),
      doneAt: at(42).toISOString(),
      runs: { coordinator: 2, builder: 1, reviewer: 1, qa: 1 },
      reviewRounds: 2,
      qaRounds: 1,
      prs: ["MET-2"],
      needsInput: 1,
      humanActions: 1,
      stalls: 1,
      stops: { timed_out: 1, failed: 1 },
      tokens: { input: 11, cached: 5, output: 3 },
      updatedAt: at(60).toISOString(),
      leadMinutes: 42,
      zeroTouch: false,
    },
  ]);
  assert.equal(view.totals.tickets, 1);
  assert.equal(view.totals.leadMinutesMedian.value, 42);
});

test("an event for an issue the recorder does not know is dropped", async () => {
  const { metrics } = recorder();
  metrics.record({ type: "switch", ref: "stranger", reason: "stalled" });
  metrics.record({ type: "notice", kind: "needs_input", ref: "MET-404" });
  assert.deepEqual((await metrics.snapshot()).tickets, []);
});

test("rows survive a restart: a new recorder loads the file", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-metrics-"));
  roots.push(root);
  const first = recorder(createFileMetricsStore(root));
  first.metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  first.metrics.record({ type: "link", issueId: "part1", issueKey: "MET-2", parentId: "p1" });
  first.metrics.record({ type: "run", parentId: "p1", role: "builder" });
  await first.metrics.snapshot();
  const file = JSON.parse(await readFile(metricsStatePath(root), "utf8")) as MetricsState;
  assert.equal(file.version, 1);
  assert.equal(file.tickets.p1?.runs.builder, 1);

  // The new process knows the part's key from the file.
  const second = recorder(createFileMetricsStore(root));
  second.move(30);
  second.metrics.record({ type: "notice", kind: "needs_input", ref: "MET-2" });
  second.metrics.record({ type: "done", parentId: "p1", key: "MET-1" });
  const [row] = (await second.metrics.snapshot()).tickets;
  assert.equal(row?.runs.builder, 1);
  assert.equal(row?.needsInput, 1);
  assert.equal(row?.leadMinutes, 30);
});

test("a corrupt file is moved aside and the recorder starts empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-metrics-"));
  roots.push(root);
  const file = metricsStatePath(root);
  const store = createFileMetricsStore(root);
  await store.save({ version: 1, tickets: {}, links: {} });
  await writeFile(file, "{not json");
  const { metrics } = recorder(store);
  metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  assert.equal((await metrics.snapshot()).tickets.length, 1);
  const names = await readdir(join(root, ".harnessd", "state"));
  assert.ok(
    names.some((n) => n.startsWith("metrics.json.corrupt-")),
    names.join(", "),
  );
});

test("a failed write logs one line and never throws into the caller", async () => {
  const store: MetricsStore = {
    load: async () => ({ version: 1, tickets: {}, links: {} }),
    save: async () => {
      throw new Error("disk full");
    },
  };
  const r = recorder(store);
  assert.doesNotThrow(() => r.metrics.record({ type: "picked", parentId: "p1", key: "MET-1" }));
  const view = await r.metrics.snapshot();
  assert.equal(view.tickets.length, 1, "the row stays in memory");
  assert.deepEqual(r.logs, ["metrics: could not save: disk full"]);
});

test("withMetrics records each notice and still hands it on", async () => {
  const { metrics } = recorder();
  metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  const seen: string[] = [];
  const notifier = withMetrics({ notify: async (n) => void seen.push(n.kind) }, metrics);
  await notifier.notify({ kind: "needs_input", issue: { key: "MET-1" }, prs: [] });
  await notifier.notify({ kind: "merged", issue: { key: "MET-1" }, part: "MET-2", prs: [] });
  assert.deepEqual(seen, ["needs_input", "merged"]);
  const [row] = (await metrics.snapshot()).tickets;
  assert.equal(row?.needsInput, 1);
  assert.deepEqual(row?.prs, ["MET-2"]);
});

// --- the loop ----------------------------------------------------------------

test("the loop records the pick-up, each run by role, a stall and the Done time", async () => {
  const r = recorder();
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API for avatars"]) } });
  const t = setup({ adapter, extra: { metrics: r.metrics } });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator"] });
  parent.description = BODY("S");

  await t.loop.tick();
  const [part] = t.linear.children(parent);
  assert.ok(part);
  // The part's run stalls: the next run moves to another harness (D-048).
  (await nextRun(t.adapter)).finish(
    "error",
    "no output",
    undefined,
    undefined,
    { input: 3, cacheRead: 1, cacheWrite: 1, output: 4 },
    2,
    undefined,
    "stalled",
  );
  await t.loop.idle();

  r.move(25);
  parent.state = "Done";
  await t.loop.tick();

  const [row] = (await r.metrics.snapshot()).tickets;
  // The re-queued part may start again on this tick; end it so the loop goes idle.
  for (const run of t.adapter.pending.slice(1)) run.finish("cancelled");
  await t.loop.idle();
  assert.equal(row?.key, parent.key);
  assert.equal(row?.pickedAt, at(0).toISOString());
  assert.equal(row?.doneAt, at(25).toISOString());
  assert.equal(row?.leadMinutes, 25);
  assert.deepEqual(row?.runs, { coordinator: 2, builder: 1, reviewer: 0, qa: 0 });
  assert.equal(row?.stalls, 1);
  assert.deepEqual(row?.tokens, { input: 3, cached: 2, output: 4 });
});

test("a part that fails twice counts one Needs input stop on its parent", async () => {
  const r = recorder();
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API for avatars"]) } });
  const t = setup({ adapter, extra: { metrics: r.metrics } });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator"] });
  parent.description = BODY("S");

  await t.loop.tick();
  (await nextRun(t.adapter, 1)).finish("error", "boom");
  await t.loop.idle();
  await t.loop.tick();
  (await nextRun(t.adapter, 2)).finish("error", "boom");
  await t.loop.idle();

  const [row] = (await r.metrics.snapshot()).tickets;
  assert.equal(row?.parentId, parent.id);
  assert.equal(row?.runs.builder, 2);
  assert.equal(row?.needsInput, 1);
  assert.equal(row?.stops.failed, 2);
  assert.equal(row?.zeroTouch, false);
});

// --- review fixes (PR #142) ---------------------------------------------------

/** A load the test resolves by hand, to order two loads. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("a snapshot and a record share one load, so no event is lost", async () => {
  const loads: Array<ReturnType<typeof deferred<MetricsState>>> = [];
  let saved = undefined as MetricsState | undefined;
  const store: MetricsStore = {
    load() {
      const d = deferred<MetricsState>();
      loads.push(d);
      return d.promise;
    },
    async save(next) {
      saved = structuredClone(next);
    },
  };
  const { metrics } = recorder(store);
  const first = metrics.snapshot();
  await new Promise((r) => setImmediate(r));
  metrics.record({ type: "picked", parentId: "P1", key: "MET-1" });
  await new Promise((r) => setImmediate(r));
  // Resolve every load the recorder started, the later one first.
  for (const d of [...loads].reverse()) d.resolve({ version: 1, tickets: {}, links: {} });
  await first;
  metrics.record({ type: "picked", parentId: "P2", key: "MET-2" });
  const view = await metrics.snapshot();
  assert.equal(loads.length, 1, "one load");
  assert.deepEqual(view.tickets.map((t) => t.parentId).sort(), ["P1", "P2"]);
  assert.deepEqual(Object.keys(saved?.tickets ?? {}).sort(), ["P1", "P2"]);
});

test("a file that fails to load is never written over; the load is retried", async () => {
  let fail = true;
  const saves: MetricsState[] = [];
  const store: MetricsStore = {
    async load() {
      if (fail) throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      return { version: 1, tickets: { old: ticket({ parentId: "old", key: "MET-9" }) }, links: {} };
    },
    async save(next) {
      saves.push(structuredClone(next));
    },
  };
  const r = recorder(store);
  r.metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  const during = await r.metrics.snapshot();
  assert.equal(saves.length, 0, "nothing is saved over the file");
  assert.deepEqual(
    during.tickets.map((t) => t.parentId),
    ["p1"],
    "the held event shows in memory",
  );
  assert.match(
    r.logs[0] ?? "",
    /^metrics: could not load the file, keeping events in memory: EMFILE/,
  );

  fail = false;
  r.metrics.record({ type: "run", parentId: "p1", role: "builder" });
  const after = await r.metrics.snapshot();
  assert.deepEqual(after.tickets.map((t) => t.parentId).sort(), ["old", "p1"]);
  assert.equal(after.tickets.find((t) => t.parentId === "p1")?.runs.builder, 1);
  assert.deepEqual(Object.keys(saves.at(-1)?.tickets ?? {}).sort(), ["old", "p1"]);
});

test("a corrupt file that cannot be moved aside is not written over", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-metrics-"));
  roots.push(root);
  const store = createFileMetricsStore(root);
  await store.save({ version: 1, tickets: {}, links: {} });
  const file = metricsStatePath(root);
  await writeFile(file, "{not json");
  // The rename target is a folder, so the move aside fails.
  const realNow = Date.now;
  Date.now = () => 42;
  await mkdir(`${file}.corrupt-42`);
  const r = recorder(store);
  try {
    r.metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
    await r.metrics.snapshot();
  } finally {
    Date.now = realNow;
  }
  assert.equal(await readFile(file, "utf8"), "{not json");
  assert.match(r.logs[0] ?? "", /could not load the file/);
});

test("a canceled parent drops its links and keeps its row with the time", async () => {
  const r = recorder();
  r.metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  r.metrics.record({ type: "link", issueId: "part1", issueKey: "MET-2", parentId: "p1" });
  r.move(5);
  r.metrics.record({ type: "canceled", parentId: "p1" });
  r.metrics.record({ type: "notice", kind: "needs_input", ref: "MET-2" });
  const [row] = (await r.metrics.snapshot()).tickets;
  assert.equal(row?.canceledAt, at(5).toISOString());
  assert.equal(row?.needsInput, 0, "the part no longer resolves");
  const saved = (r.store as ReturnType<typeof memory>).saved.at(-1);
  assert.deepEqual(saved?.links, {});
});

test("rows untouched for 90 days, and rows past the newest 500, drop with their links", async () => {
  const r = recorder();
  r.metrics.record({ type: "picked", parentId: "stale", key: "MET-0" });
  r.metrics.record({ type: "link", issueId: "stalepart", issueKey: "MET-00", parentId: "stale" });
  for (let i = 0; i < METRICS_MAX_TICKETS + 1; i++) {
    r.move(METRICS_KEEP_DAYS * 24 * 60 + 1 + i);
    r.metrics.record({ type: "picked", parentId: `p${i}`, key: `MET-${i + 1}` });
  }
  const view = await r.metrics.snapshot();
  assert.equal(view.tickets.length, METRICS_MAX_TICKETS);
  const ids = new Set(view.tickets.map((t) => t.parentId));
  assert.equal(ids.has("stale"), false, "older than 90 days");
  assert.equal(ids.has("p0"), false, "past the newest 500");
  assert.equal(ids.has(`p${METRICS_MAX_TICKETS}`), true);
  const saved = (r.store as ReturnType<typeof memory>).saved.at(-1);
  assert.equal(saved?.links.stalepart, undefined);
  assert.equal(saved?.links["MET-1"], undefined);
});

test("a snapshot limit keeps the newest rows; the totals still use every row", async () => {
  const r = recorder();
  for (let i = 0; i < 3; i++) {
    r.move(i);
    r.metrics.record({ type: "picked", parentId: `p${i}`, key: `MET-${i}` });
    r.metrics.record({ type: "done", parentId: `p${i}`, key: `MET-${i}` });
  }
  const view = await r.metrics.snapshot({ limit: 2 });
  assert.deepEqual(
    view.tickets.map((t) => t.parentId),
    ["p2", "p1"],
  );
  assert.equal(view.totals.tickets, 3);
});

test("a hung save does not block the snapshot: it serves the view in memory", async () => {
  const store: MetricsStore = {
    load: async () => ({ version: 1, tickets: {}, links: {} }),
    save: () => new Promise<void>(() => {}),
  };
  const logs: string[] = [];
  const metrics = createMetricsRecorder({
    store,
    now: () => at(0),
    log: (l) => logs.push(l),
    snapshotTimeoutMs: 20,
  });
  metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  const view: MetricsView = await metrics.snapshot();
  assert.deepEqual(
    view.tickets.map((t) => t.parentId),
    ["p1"],
  );
  assert.deepEqual(logs, ["metrics: a write is slow, serving the view in memory"]);
});

test("a run with no parent id resolves through the saved links after a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-metrics-"));
  roots.push(root);
  const first = recorder(createFileMetricsStore(root));
  first.metrics.record({ type: "picked", parentId: "p1", key: "MET-1" });
  first.metrics.record({ type: "link", issueId: "part1", issueKey: "MET-2", parentId: "p1" });
  await first.metrics.snapshot();

  const second = recorder(createFileMetricsStore(root));
  second.metrics.record({
    type: "run",
    ref: "MET-2",
    role: "builder",
    tokens: { input: 1, cached: 0, output: 1 },
  });
  second.metrics.record({ type: "run", ref: "MET-404", role: "builder" });
  const view = await second.metrics.snapshot();
  assert.equal(view.tickets.length, 1, "an unknown ref is dropped");
  assert.equal(view.tickets[0]?.runs.builder, 1);
  assert.deepEqual(view.tickets[0]?.tokens, { input: 1, cached: 0, output: 1 });
});

test("the loop records a canceled parent", async () => {
  const r = recorder();
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API for avatars"]) } });
  const t = setup({ adapter, extra: { metrics: r.metrics } });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator"] });
  parent.description = BODY("S");
  await t.loop.tick();
  r.move(9);
  parent.state = "Canceled";
  await t.loop.tick();
  const [row] = (await r.metrics.snapshot()).tickets;
  assert.equal(row?.canceledAt, at(9).toISOString());
  assert.equal(row?.doneAt, undefined);
  for (const run of t.adapter.pending) run.finish("cancelled");
  await t.loop.idle();
});

test("held events stop at the cap: the oldest drop and one line logs it (MET-289)", async () => {
  const store: MetricsStore = {
    async load() {
      throw new Error("EMFILE: too many open files");
    },
    async save() {
      throw new Error("never saved");
    },
  };
  const r = recorder(store);
  const extra = 5;
  for (let i = 0; i < METRICS_MAX_HELD + extra; i++) {
    r.metrics.record({ type: "picked", parentId: `p${i}`, key: `MET-${i}` });
  }
  const view = await r.metrics.snapshot();
  assert.equal(view.tickets.length, METRICS_MAX_HELD, "the queue holds at most the cap");
  const ids = new Set(view.tickets.map((t) => t.parentId));
  assert.ok(!ids.has("p0") && !ids.has(`p${extra - 1}`), "the oldest events dropped");
  assert.ok(ids.has(`p${extra}`) && ids.has(`p${METRICS_MAX_HELD + extra - 1}`));
  assert.equal(
    r.logs.filter((line) => line.startsWith("metrics: over")).length,
    1,
    "the drop logs once",
  );
  assert.ok(
    r.logs.includes(`metrics: over ${METRICS_MAX_HELD} held events, dropping the oldest`),
    r.logs.find((line) => line.startsWith("metrics: over")),
  );
});

test("a snapshot says whether the file loaded (MET-289)", async () => {
  let fail = true;
  const store: MetricsStore = {
    async load() {
      if (fail) throw new Error("EMFILE");
      return { version: 1, tickets: {}, links: {} };
    },
    async save() {},
  };
  const r = recorder(store);
  assert.equal((await r.metrics.snapshot()).loaded, false, "a view that never loaded");
  fail = false;
  assert.equal((await r.metrics.snapshot()).loaded, true);
});

test("Studio stop entry times are recorded once and survive reloading", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-studio-metrics-"));
  roots.push(root);
  const store = createFileMetricsStore(root);
  let now = at(0);
  const recorder = createMetricsRecorder({ store, now: () => now });
  recorder.record({
    type: "studio-stop",
    parentId: "parent",
    stop: "build",
    at: now.toISOString(),
  });
  now = at(5);
  recorder.record({
    type: "studio-stop",
    parentId: "parent",
    stop: "build",
    at: now.toISOString(),
  });
  recorder.record({
    type: "studio-stop",
    parentId: "parent",
    stop: "review",
    at: now.toISOString(),
  });
  await recorder.snapshot();
  assert.deepEqual((await store.load()).tickets.parent?.studio?.stops, {
    build: at(0).toISOString(),
    review: at(5).toISOString(),
  });
});

test("Linear tick records keep the last 60 in memory and sum the last hour", () => {
  const metrics = createLinearTickMetrics();
  for (let i = 0; i < 70; i += 1) {
    metrics.record({
      project: "alpha",
      requests: 1,
      complexity: 10,
      interval: "idle",
      at: new Date(T0 + i * 60_000).toISOString(),
    });
  }
  metrics.record({
    project: "beta",
    requests: 9,
    complexity: 90,
    interval: "busy",
    at: at(69).toISOString(),
  });
  const view = metrics.view(
    "alpha",
    {
      limitedUntil: at(80).toISOString(),
      remaining: 12,
      limit: 5000,
      resetAt: at(90).toISOString(),
    },
    at(69),
  );
  assert.equal(view.lastTick?.requests, 1);
  assert.equal(view.lastTick?.interval, "idle");
  // The 70th alpha record fell out of the 60-record window; the last hour sums what is left.
  assert.equal(view.hourly.requests, 59);
  assert.equal(view.hourly.complexity, 590);
  assert.equal(view.limitedUntil, at(80).toISOString());
  assert.equal(view.remaining, 12);
  assert.equal(view.limit, 5000);
  assert.equal(view.resetAt, at(90).toISOString());
});

test("a malformed Studio stops map is dropped and legacy run-stop counters still load", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-studio-metrics-"));
  roots.push(root);
  await mkdir(join(root, ".harnessd", "state"), { recursive: true });
  await writeFile(
    metricsStatePath(root),
    JSON.stringify({
      tickets: {
        old: { key: "MET-1", stops: { timeout: 3 } },
        malformed: { key: "MET-2", studio: { stops: { build: "yesterday" } } },
      },
    }),
  );
  const { tickets } = await createFileMetricsStore(root).load();
  assert.deepEqual(tickets.old?.stops, { timeout: 3 });
  assert.equal(tickets.old?.studio, undefined);
  assert.equal(tickets.malformed?.key, "MET-2");
  assert.equal(tickets.malformed?.studio?.stops, undefined);
});

test("metricsRoleOf maps an architect-kind role to coordinator (D-109)", () => {
  const roles = resolveRoles({ roles: { planner: { kind: "architect" } } });
  assert.equal(metricsRoleOf("planner", roles), "coordinator");
});
