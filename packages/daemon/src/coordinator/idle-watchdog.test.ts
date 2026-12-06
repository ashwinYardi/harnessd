import assert from "node:assert/strict";
import { test } from "node:test";
import { createIdleWatchdog, IDLE_PARENT_MS, type IdleParent } from "./idle-watchdog.ts";
import type { Notice } from "./notifier.ts";

function fixture() {
  let now = new Date("2026-12-06T10:00:00.000Z");
  const notices: Notice[] = [];
  const logs: string[] = [];
  let busy = false;
  let running = true;
  const reason = "MET-1: waiting on a harness hold";
  const watchdog = createIdleWatchdog({
    now: () => now,
    reasonFor: (parent) => (parent.key === "MET-1" ? reason : undefined),
    busy: () => busy,
    running: () => running,
    notify: async (notice) => {
      notices.push(notice);
    },
    log: (line) => logs.push(line),
  });
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const parent = (over: Partial<IdleParent> = {}): IdleParent => ({
    id: "p1",
    key: "MET-1",
    state: "in progress",
    childStates: ["in review"],
    childKeys: ["MET-2"],
    ...over,
  });
  return {
    watchdog,
    notices,
    logs,
    parent,
    advance,
    setBusy: (value: boolean) => {
      busy = value;
    },
    setRunning: (value: boolean) => {
      running = value;
    },
  };
}

test("a parent idle for 30 minutes with no run gets exactly one chat message", async () => {
  const fx = fixture();
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  assert.equal(fx.notices.length, 1);
  assert.equal(fx.notices[0]?.source, "idle");
  assert.equal(fx.notices[0]?.reason, "MET-1: waiting on a harness hold");
});

test("a second advance with no activity posts nothing", async () => {
  const fx = fixture();
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  assert.equal(fx.notices.length, 1);
});

test("a run start resets the timer and allows one new message", async () => {
  const fx = fixture();
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  assert.equal(fx.notices.length, 1);
  fx.watchdog.reset("p1");
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  assert.equal(fx.notices.length, 2);
});

test("a state change resets the timer before the message", async () => {
  const fx = fixture();
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS - 1_000);
  await fx.watchdog.check([fx.parent({ childStates: ["ready"] })]);
  fx.advance(1_000);
  await fx.watchdog.check([fx.parent({ childStates: ["ready"] })]);
  assert.equal(fx.notices.length, 0, "the change reset the 30 minutes");
});

test("a Needs-input parent gets none: its escalation already sent the message", async () => {
  const fx = fixture();
  await fx.watchdog.check([fx.parent({ state: "needs input" })]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent({ state: "needs input" })]);
  assert.equal(fx.notices.length, 0);
});

test("a harness hold or Linear limit still counts as idle and the message names it", async () => {
  const fx = fixture();
  fx.setBusy(false);
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  assert.match(fx.notices[0]?.reason ?? "", /harness hold/);
});

test("a paused loop posts nothing", async () => {
  const fx = fixture();
  fx.setRunning(false);
  await fx.watchdog.check([fx.parent()]);
  fx.advance(IDLE_PARENT_MS + 1);
  await fx.watchdog.check([fx.parent()]);
  assert.equal(fx.notices.length, 0);
});
