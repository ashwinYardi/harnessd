import assert from "node:assert/strict";
import { test } from "node:test";
import { createScheduler, type ProjectSlots, turnOrder } from "./scheduler.ts";

function scheduler(maxProjects: number, maxRuns: number) {
  let limits = { maxProjects, maxRuns };
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const s = createScheduler({
    limits: () => limits,
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
  });
  return {
    s,
    setLimits(next: { maxProjects: number; maxRuns: number }) {
      limits = next;
    },
  };
}

/** One fake Project tick: start runs until the scheduler refuses or the work runs out. */
function tick(p: ProjectSlots, work: number, started: string[]): number {
  p.beginTick();
  let n = 0;
  while (n < work) {
    const lease = p.acquire();
    if (lease === undefined) break;
    started.push(p.name);
    leases.push(lease);
    n++;
  }
  return n;
}
const leases: Array<{ release(): void }> = [];

test("turnOrder starts after the Project that took the last slot, in name order", () => {
  assert.deepEqual(turnOrder(["c", "a", "b"], undefined), ["a", "b", "c"]);
  assert.deepEqual(turnOrder(["c", "a", "b"], "a"), ["b", "c", "a"]);
  assert.deepEqual(turnOrder(["c", "a", "b"], "c"), ["a", "b", "c"]);
  // A last taker that left the list still sets where the turn starts.
  assert.deepEqual(turnOrder(["a", "c"], "b"), ["c", "a"]);
});

test("max_runs caps every agent run in the daemon", () => {
  const { s } = scheduler(5, 4);
  const a = s.project("a");
  const b = s.project("b");
  const one = a.acquire();
  const two = a.acquire();
  const three = b.acquire();
  const four = b.acquire();
  assert.ok(one && two && three && four);
  assert.equal(s.running(), 4);
  assert.equal(a.acquire(), undefined);
  assert.equal(b.acquire(), undefined);
  one.release();
  one.release(); // a second release counts once
  assert.equal(s.running(), 3);
  // b took the last slot, so the freed slot is a's turn, not b's.
  assert.equal(b.acquire(), undefined);
  assert.ok(a.acquire());
  assert.equal(s.running(), 4);
});

test("a forced run counts toward max_runs even over the cap", () => {
  const { s } = scheduler(2, 1);
  const a = s.project("a");
  const lease = a.acquire();
  assert.ok(lease);
  const forced = a.force();
  assert.equal(s.running(), 2);
  forced.release();
  lease.release();
  assert.equal(s.running(), 0);
});

test("round robin: no Project takes every slot while another has work", () => {
  const { s } = scheduler(3, 4);
  const [a, b, c] = ["a", "b", "c"].map((n) => s.project(n)) as [
    ProjectSlots,
    ProjectSlots,
    ProjectSlots,
  ];
  const started: string[] = [];
  // a ticks first with no rival demand, so it fills the free slots.
  assert.equal(tick(a, 9, started), 4);
  assert.equal(tick(b, 9, started), 0);
  assert.equal(tick(c, 9, started), 0);
  // Two of a's runs end. b and c wait, so a gets neither freed slot.
  leases.shift()?.release();
  leases.shift()?.release();
  assert.equal(tick(a, 9, started), 0);
  assert.equal(tick(b, 9, started), 1);
  assert.equal(tick(c, 9, started), 1);
  // Three more slots free: the turns go c's last, so a, then b, then c.
  for (let i = 0; i < 3; i++) leases.shift()?.release();
  assert.equal(tick(c, 9, started), 1);
  assert.equal(tick(b, 9, started), 1);
  assert.equal(tick(a, 9, started), 1);
  assert.deepEqual(started.slice(4), ["b", "c", "c", "b", "a"]);
  while (leases.length > 0) leases.shift()?.release();
  assert.equal(s.running(), 0);
});

test("a Project with no work left stops holding a turn on its next tick", () => {
  const { s } = scheduler(3, 1);
  const a = s.project("a");
  const b = s.project("b");
  const started: string[] = [];
  assert.equal(tick(a, 1, started), 1);
  assert.equal(tick(b, 1, started), 0); // b waits
  leases.shift()?.release();
  // b's work went away: its next tick asks for nothing and drops its turn.
  assert.equal(tick(b, 0, started), 0);
  assert.equal(tick(a, 1, started), 1);
  while (leases.length > 0) leases.shift()?.release();
});

test("max_projects: the oldest building Projects hold the slots", () => {
  const { s } = scheduler(2, 4);
  const a = s.project("a");
  const b = s.project("b");
  const c = s.project("c");
  c.setBuilding("2026-11-01T00:00:00Z");
  a.setBuilding("2026-11-03T00:00:00Z");
  b.setBuilding("2026-11-02T00:00:00Z");
  assert.deepEqual(s.holders(), ["c", "b"]);
  assert.deepEqual(c.gate(false), { ok: true });
  assert.deepEqual(b.gate(false), { ok: true });
  assert.deepEqual(a.gate(false), { ok: false, line: "a waits, c, b are building" });
  // One wait line per change of the holder set.
  assert.deepEqual(a.gate(false), { ok: false, line: undefined });
  c.setBuilding(undefined);
  assert.deepEqual(s.holders(), ["b", "a"]);
  assert.deepEqual(a.gate(false), { ok: true });
});

test("a new grill takes a free Project slot and starts building", () => {
  const { s } = scheduler(1, 4);
  const a = s.project("a");
  const b = s.project("b");
  // Not building: a part or a review may not start, but a grill may claim the free slot.
  assert.deepEqual(a.gate(false), { ok: false, line: undefined });
  assert.deepEqual(a.gate(true), { ok: true });
  assert.deepEqual(s.holders(), ["a"]);
  assert.deepEqual(b.gate(true), { ok: false, line: "b waits, a is building" });
  // a's grill escalated: no parent in flight, so its slot is free again.
  a.setBuilding(undefined);
  assert.deepEqual(b.gate(true), { ok: true });
  assert.deepEqual(s.holders(), ["b"]);
});

test("lowering max_projects keeps the oldest holders", () => {
  const { s, setLimits } = scheduler(3, 4);
  const a = s.project("a");
  const b = s.project("b");
  a.setBuilding("2026-11-02T00:00:00Z");
  b.setBuilding("2026-11-01T00:00:00Z");
  setLimits({ maxProjects: 1, maxRuns: 4 });
  assert.deepEqual(s.holders(), ["b"]);
  assert.equal(a.gate(false).ok, false);
});

test("project() returns one handle per name", () => {
  const { s } = scheduler(2, 4);
  assert.equal(s.project("a"), s.project("a"));
});

test("admission: a denied Project waits on the live holders, past hidden log lines", () => {
  const { s } = scheduler(1, 4);
  const a = s.project("a");
  const b = s.project("b");
  a.setBuilding("2026-11-01T00:00:00Z");
  assert.deepEqual(s.admission("b"), { waiting: false });
  b.beginTick();
  assert.deepEqual(b.gate(true), { ok: false, line: "b waits, a is building" });
  assert.deepEqual(s.admission("b"), { waiting: true, holders: ["a"] });
  b.endTick();
  // Later gate calls the log dedup hides keep the wait, with 500 unrelated lines between.
  const log: string[] = [];
  for (let i = 0; i < 500; i++) log.push(`line ${i}`);
  b.beginTick();
  assert.deepEqual(b.gate(true), { ok: false, line: undefined });
  assert.deepEqual(s.admission("b"), { waiting: true, holders: ["a"] });
  b.endTick();
  assert.deepEqual(s.admission("b"), { waiting: true, holders: ["a"] });
  // The holders are the live set, not the set the wait line named.
  a.setBuilding(undefined);
  const c = s.project("c");
  c.setBuilding("2026-11-02T00:00:00Z");
  assert.deepEqual(s.admission("b"), { waiting: true, holders: ["c"] });
  assert.deepEqual(s.admission("a"), { waiting: false });
});

test("admission: a raised maxProjects ends the wait on the next read, with no gate call", () => {
  const { s, setLimits } = scheduler(1, 4);
  s.project("a").setBuilding("2026-11-01T00:00:00Z");
  const b = s.project("b");
  b.gate(true);
  assert.equal(s.admission("b").waiting, true);
  setLimits({ maxProjects: 2, maxRuns: 4 });
  assert.deepEqual(s.admission("b"), { waiting: false });
});

test("admission: an idle Project never waits", () => {
  const { s } = scheduler(1, 4);
  s.project("a").setBuilding("2026-11-01T00:00:00Z");
  const b = s.project("b");
  assert.deepEqual(b.gate(false), { ok: false, line: undefined });
  assert.deepEqual(s.admission("b"), { waiting: false });
});

test("admission: an ok gate or a tick with no denial clears the wait", () => {
  const { s } = scheduler(1, 4);
  const a = s.project("a");
  const b = s.project("b");
  a.setBuilding("2026-11-01T00:00:00Z");
  b.gate(true);
  a.setBuilding(undefined);
  s.project("c").setBuilding("2026-11-02T00:00:00Z");
  assert.equal(s.admission("b").waiting, true);
  // A mid-tick read keeps the wait: beginTick alone does not clear it.
  b.beginTick();
  assert.equal(s.admission("b").waiting, true);
  b.endTick();
  assert.deepEqual(s.admission("b"), { waiting: false });
  // A denial, then an ok gate, clears it at once.
  b.gate(true);
  assert.equal(s.admission("b").waiting, true);
  s.project("c").setBuilding(undefined);
  assert.deepEqual(b.gate(true), { ok: true });
  s.project("c").setBuilding("2026-11-03T00:00:00Z");
  assert.deepEqual(s.admission("b"), { waiting: false });
});

test("onChange fires on a building-set change, an admission change and a limits change", () => {
  let fired = 0;
  const limits = { maxProjects: 1, maxRuns: 4 };
  const s = createScheduler({ limits: () => limits, onChange: () => fired++ });
  const a = s.project("a");
  const b = s.project("b");
  a.setBuilding("2026-11-01T00:00:00Z");
  assert.equal(fired, 1);
  a.setBuilding("2026-11-01T00:00:00Z");
  assert.equal(fired, 1, "the same building set fires nothing");
  b.gate(true);
  assert.equal(fired, 2, "the wait starts");
  b.gate(true);
  assert.equal(fired, 2, "the same wait fires nothing");
  s.limitsChanged();
  assert.equal(fired, 3);
});
