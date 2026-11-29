import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TicketMetrics } from "@harnessd/shared";
import { BODY, cleanupRoots, fakeAdapter, nextRun, plan, setup } from "./loop-fakes.test-util.ts";
import {
  createFileMetricsStore,
  createMetricsRecorder,
  formatTotalsLine,
  type MetricsState,
  type MetricsStore,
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
