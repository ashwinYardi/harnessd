import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerEvent } from "@harnessd/shared";
import { createEventBus } from "./events.ts";

const log = (text: string): ServerEvent => ({
  type: "log",
  data: { seq: 1, at: "2026-11-29T10:00:00.000Z", source: "loop", level: "info", text },
});

const board = (title: string): ServerEvent => ({
  type: "board",
  data: {
    fetchedAt: "2026-11-29T10:00:00.000Z",
    issues: [
      {
        id: "id-1",
        key: "MET-1",
        title,
        state: "Ready",
        priority: 3,
        labels: [],
        url: "https://linear.test/MET-1",
        blockedBy: [],
        updatedAt: "2026-11-29T09:00:00.000Z",
      },
    ],
  },
});

const pause = (paused: boolean): ServerEvent => ({
  type: "pause",
  data: paused ? { paused, since: "2026-11-29T10:00:00.000Z" } : { paused },
});

interface Frame {
  event: ServerEvent;
  seq?: number;
}

function recorder() {
  const frames: Frame[] = [];
  const send = (event: ServerEvent, seq?: number): void => {
    frames.push(seq === undefined ? { event } : { event, seq });
  };
  const types = (): string[] => frames.map((f) => f.event.type);
  return { frames, send, types };
}

test("a durable event gets the start time as its first seq and counts up", () => {
  const bus = createEventBus({ now: () => 1_000 });
  const r = recorder();
  bus.subscribe(undefined, r.send);
  bus.publish(log("one"));
  bus.publish(log("two"));
  assert.deepEqual(
    r.frames.map((f) => [f.event.type, f.seq]),
    [
      ["log", 1_000],
      ["log", 1_001],
    ],
  );
});

test("an ephemeral state event carries no seq and is sent once while unchanged", () => {
  const bus = createEventBus({ now: () => 1_000 });
  const r = recorder();
  bus.subscribe(undefined, r.send);
  bus.publish(board("same"));
  bus.publish(board("same"));
  bus.publish(pause(true));
  bus.publish(pause(true));
  bus.publish(pause(false));
  assert.deepEqual(r.types(), ["board", "pause", "pause"]);
  assert.deepEqual(
    r.frames.map((f) => f.seq),
    [undefined, undefined, undefined],
  );
});

test("a new subscriber gets the current snapshots first, then live events", () => {
  const bus = createEventBus({ now: () => 100 });
  bus.publish(pause(true));
  bus.publish(board("first"));
  const r = recorder();
  bus.subscribe(undefined, r.send);
  assert.deepEqual(r.types(), ["pause", "board"]);
  bus.publish(log("live"));
  assert.deepEqual(r.types(), ["pause", "board", "log"]);
  assert.equal(r.frames.at(-1)?.seq, 100);
});

test("a durable event published before a subscriber is replayed after Last-Event-ID", () => {
  const bus = createEventBus({ now: () => 100 });
  const before = recorder();
  bus.subscribe(undefined, before.send);
  bus.publish(log("one"));
  bus.publish(log("two"));
  bus.publish(log("three"));
  const after = recorder();
  bus.subscribe("101", after.send);
  assert.deepEqual(
    after.frames.map((f) => [(f.event.data as { text: string }).text, f.seq]),
    [["three", 102]],
  );
  bus.publish(log("live"));
  assert.deepEqual(
    after.frames.map((f) => [f.event.type, f.seq]),
    [
      ["log", 102],
      ["log", 103],
    ],
  );
});

test("Last-Event-ID at the oldest ring seq minus one replays the whole ring", () => {
  const bus = createEventBus({ now: () => 100 });
  bus.subscribe(undefined, recorder().send);
  for (const text of ["one", "two", "three"]) bus.publish(log(text));
  const r = recorder();
  bus.subscribe("99", r.send);
  assert.deepEqual(
    r.frames.map((f) => f.seq),
    [100, 101, 102],
  );
});

test("a gap too old for the ring asks for a snapshot and replays nothing", () => {
  const bus = createEventBus({ now: () => 100, ringSize: 2 });
  bus.subscribe(undefined, recorder().send);
  for (const text of ["one", "two", "three", "four"]) bus.publish(log(text));
  const r = recorder();
  bus.subscribe("100", r.send);
  assert.deepEqual(r.types(), ["snapshot-required"]);
  assert.deepEqual(r.frames[0]?.event.data, { reason: "too-old" });
  assert.equal(r.frames[0]?.seq, undefined);
});

test("a Last-Event-ID that is not an integer asks for a snapshot", () => {
  const bus = createEventBus({ now: () => 100 });
  bus.subscribe(undefined, recorder().send);
  bus.publish(log("one"));
  for (const id of ["abc", "1.5", "1e3", "-1", ""]) {
    const r = recorder();
    bus.subscribe(id, r.send);
    assert.deepEqual(r.types(), ["snapshot-required"], id);
    assert.deepEqual(r.frames[0]?.event.data, { reason: "invalid-id" }, id);
  }
});

test("an id above the current seq is from another daemon and asks for a snapshot", () => {
  const bus = createEventBus({ now: () => 100 });
  bus.subscribe(undefined, recorder().send);
  bus.publish(log("one"));
  const r = recorder();
  bus.subscribe("500", r.send);
  assert.deepEqual(r.types(), ["snapshot-required"]);
  assert.deepEqual(r.frames[0]?.event.data, { reason: "from-another-process" });
});

test("a first connect sends snapshots only: no replay and no snapshot-required", () => {
  const bus = createEventBus({ now: () => 100 });
  bus.publish(pause(false));
  bus.publish(board("first"));
  bus.publish(log("already sent"));
  const r = recorder();
  bus.subscribe(undefined, r.send);
  assert.deepEqual(r.types(), ["pause", "board"]);
});

test("snapshot-required comes after the snapshots and only once", () => {
  const bus = createEventBus({ now: () => 100 });
  bus.publish(pause(true));
  bus.publish(board("first"));
  bus.subscribe(undefined, recorder().send);
  for (const text of ["one", "two"]) bus.publish(log(text));
  const r = recorder();
  bus.subscribe("bad", r.send);
  assert.deepEqual(r.types(), ["pause", "board", "snapshot-required"]);
  bus.publish(log("live"));
  assert.deepEqual(r.types(), ["pause", "board", "snapshot-required", "log"]);
});

test("an unsubscribed or closed bus sends nothing", () => {
  const bus = createEventBus({ now: () => 100 });
  const r = recorder();
  const stop = bus.subscribe(undefined, r.send);
  bus.publish(log("one"));
  stop();
  bus.publish(log("two"));
  bus.close();
  bus.publish(log("three"));
  assert.deepEqual(
    r.frames.map((f) => (f.event.data as { text: string }).text),
    ["one"],
  );
});
