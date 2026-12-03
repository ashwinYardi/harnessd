import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerEvent } from "@harnessd/shared";
import {
  createEventBus,
  createEventHub,
  eventData,
  formatEventId,
  type SendServerEvent,
} from "./events.ts";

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
  id?: string;
}

function recorder() {
  const frames: Frame[] = [];
  const send: SendServerEvent = Object.assign(
    (event: ServerEvent, id?: string): boolean => {
      frames.push(id === undefined ? { event } : { event, id });
      return true;
    },
    {
      onDrain: () => () => {},
      close: () => {},
    },
  );
  const types = (): string[] => frames.map((f) => f.event.type);
  return { frames, send, types };
}

/** A sink that reports backpressure after `pauseAfter` frames, and resumes on request. */
function pausedSink(pauseAfter: number) {
  const frames: Frame[] = [];
  let drain: (() => void) | undefined;
  let closed = false;
  const send: SendServerEvent = Object.assign(
    (event: ServerEvent, id?: string): boolean => {
      frames.push(id === undefined ? { event } : { event, id });
      return frames.length !== pauseAfter;
    },
    {
      onDrain(listener: () => void): () => void {
        drain = listener;
        return () => {
          if (drain === listener) drain = undefined;
        };
      },
      close(): void {
        closed = true;
      },
    },
  );
  return {
    send,
    frames,
    get closed(): boolean {
      return closed;
    },
    resume(): void {
      const listener = drain;
      drain = undefined;
      listener?.();
    },
  };
}

test("a durable event gets the instance id and a seq that starts at one", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const r = recorder();
  bus.subscribe(undefined, r.send);
  bus.publish(log("one"));
  bus.publish(log("two"));
  assert.equal(bus.instanceId, "daemon");
  assert.deepEqual(
    r.frames.map((f) => [f.event.type, f.id]),
    [
      ["caught-up", undefined],
      ["log", "daemon:1"],
      ["log", "daemon:2"],
    ],
  );
});

test("an ephemeral state event carries no id and is sent once while unchanged", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const r = recorder();
  bus.subscribe(undefined, r.send);
  bus.publish(board("same"));
  bus.publish(board("same"));
  bus.publish(pause(true));
  bus.publish(pause(true));
  bus.publish(pause(false));
  assert.deepEqual(r.types(), ["caught-up", "board", "pause", "pause"]);
  assert.deepEqual(
    r.frames.map((f) => f.id),
    [undefined, undefined, undefined, undefined],
  );
});

test("a chat delta is live only: no id, never replayed, and not state for a new client", () => {
  const bus = createEventBus({ instanceId: "p" });
  const live = recorder();
  bus.subscribe(undefined, live.send);
  bus.publish({
    type: "coordinator.delta",
    data: { turnId: "turn-1", text: "hello" },
  });
  assert.deepEqual(live.types(), ["caught-up", "coordinator.delta"]);
  assert.equal(live.frames[1]?.id, undefined);

  const later = recorder();
  bus.subscribe(undefined, later.send);
  assert.deepEqual(later.types(), ["caught-up"]);
});

test("a new subscriber gets the current snapshots first, then caught-up, then live events", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.publish(pause(true));
  bus.publish(board("first"));
  const r = recorder();
  bus.subscribe(undefined, r.send);
  assert.deepEqual(r.types(), ["pause", "board", "caught-up"]);
  bus.publish(log("live"));
  assert.deepEqual(r.types(), ["pause", "board", "caught-up", "log"]);
  assert.equal(r.frames.at(-1)?.id, "daemon:1");
});

test("a durable event published before a subscriber is replayed after Last-Event-ID", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const before = recorder();
  bus.subscribe(undefined, before.send);
  bus.publish(log("one"));
  bus.publish(log("two"));
  bus.publish(log("three"));
  const after = recorder();
  bus.subscribe(formatEventId("daemon", 1), after.send);
  assert.deepEqual(
    after.frames.map((f) => [f.event.type, f.id]),
    [
      ["log", "daemon:2"],
      ["log", "daemon:3"],
      ["caught-up", undefined],
    ],
  );
  assert.deepEqual(
    after.frames
      .filter((f) => f.event.type === "log")
      .map((f) => (f.event.data as { text: string }).text),
    ["two", "three"],
  );
  bus.publish(log("live"));
  assert.deepEqual(
    after.frames.map((f) => f.id),
    ["daemon:2", "daemon:3", undefined, "daemon:4"],
  );
});

test("Last-Event-ID at the oldest ring seq minus one replays the whole ring", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.subscribe(undefined, recorder().send);
  for (const text of ["one", "two", "three"]) bus.publish(log(text));
  const r = recorder();
  bus.subscribe(formatEventId("daemon", 0), r.send);
  assert.deepEqual(
    r.frames.map((f) => f.id),
    ["daemon:1", "daemon:2", "daemon:3", undefined],
  );
});

test("a gap too old for the ring asks for a snapshot and replays nothing", () => {
  const bus = createEventBus({ instanceId: "daemon", ringSize: 2 });
  bus.subscribe(undefined, recorder().send);
  for (const text of ["one", "two", "three", "four"]) bus.publish(log(text));
  const r = recorder();
  bus.subscribe(formatEventId("daemon", 1), r.send);
  assert.deepEqual(r.types(), ["snapshot-required", "caught-up"]);
  assert.deepEqual(r.frames[0]?.event.data, { reason: "too-old" });
  assert.equal(r.frames[0]?.id, undefined);
});

test("a Last-Event-ID that is not a usable cursor asks for a snapshot", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.subscribe(undefined, recorder().send);
  bus.publish(log("one"));
  for (const id of ["abc", "1.5", "1e3", "-1", "", "daemon", "daemon:1.5", ":1"]) {
    const r = recorder();
    bus.subscribe(id, r.send);
    assert.deepEqual(r.types(), ["snapshot-required", "caught-up"], id);
    assert.deepEqual(r.frames[0]?.event.data, { reason: "invalid-id" }, id);
  }
});

test("an id above the current seq is from another process and asks for a snapshot", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.subscribe(undefined, recorder().send);
  bus.publish(log("one"));
  const r = recorder();
  bus.subscribe(formatEventId("daemon", 500), r.send);
  assert.deepEqual(r.types(), ["snapshot-required", "caught-up"]);
  assert.deepEqual(r.frames[0]?.event.data, { reason: "from-another-process" });
});

test("a cursor from another daemon instance asks for a snapshot, even with overlapping seqs", () => {
  const first = createEventBus({ instanceId: "first" });
  const second = createEventBus({ instanceId: "second" });
  first.publish(log("a1"));
  first.publish(log("a2"));
  second.publish(log("b1"));
  second.publish(log("b2"));
  const r = recorder();
  second.subscribe(formatEventId("first", 1), r.send);
  assert.deepEqual(r.types(), ["snapshot-required", "caught-up"]);
  assert.deepEqual(r.frames[0]?.event.data, { reason: "from-another-process" });
});

test("a first connect sends snapshots only: no replay and no snapshot-required", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.publish(pause(false));
  bus.publish(board("first"));
  bus.publish(log("already sent"));
  const r = recorder();
  bus.subscribe(undefined, r.send);
  assert.deepEqual(r.types(), ["pause", "board", "caught-up"]);
});

test("snapshot-required comes after the snapshots, and caught-up comes once, after both", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.publish(pause(true));
  bus.publish(board("first"));
  bus.subscribe(undefined, recorder().send);
  for (const text of ["one", "two"]) bus.publish(log(text));
  const r = recorder();
  bus.subscribe("bad", r.send);
  assert.deepEqual(r.types(), ["pause", "board", "snapshot-required", "caught-up"]);
  bus.publish(log("live"));
  assert.deepEqual(r.types(), ["pause", "board", "snapshot-required", "caught-up", "log"]);
});

test("a reconnect sends snapshots, then the replay, then caught-up, then live, across a stall", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.publish(pause(true));
  bus.publish(log("one"));
  bus.publish(log("two"));
  bus.publish(log("three"));
  // The response backs up on the third frame: the last replayed one. The live event that
  // arrives now waits in the queue behind the rest of the pump.
  const sink = pausedSink(3);
  bus.subscribe(formatEventId("daemon", 1), sink.send);
  assert.deepEqual(
    sink.frames.map((f) => f.event.type),
    ["pause", "log", "log"],
    "the response stalled inside the replay",
  );
  bus.publish(log("live"));
  assert.equal(sink.frames.length, 3, "the live event waits behind the stalled pump");
  sink.resume();
  assert.deepEqual(
    sink.frames.map((f) => f.event.type),
    ["pause", "log", "log", "caught-up", "log"],
    "caught-up goes out once, ordered after the replay and before the live event",
  );
  const marker = sink.frames[3];
  assert.ok(marker !== undefined);
  assert.equal(marker.id, undefined, "caught-up is ephemeral and carries no id");
  assert.deepEqual(marker.event.data, {});
});

test("a long replay waits for drain and keeps live events after it", () => {
  const bus = createEventBus({ instanceId: "daemon", ringSize: 2_000 });
  for (let i = 0; i < 300; i++) bus.publish(log(`replay-${i}`));
  const sink = pausedSink(10);
  bus.subscribe(formatEventId("daemon", 0), sink.send);
  assert.equal(sink.frames.length, 10, "the replay stopped at the first backpressure");
  assert.equal(bus.subscriberCount, 1);

  bus.publish(log("live"));
  assert.equal(sink.frames.length, 10, "a live event waits behind the replay");

  sink.resume();
  assert.equal(sink.frames.length, 302, "every replay frame, then caught-up, then the live one");
  assert.deepEqual(
    sink.frames.map((f) => f.id),
    [
      ...Array.from({ length: 300 }, (_, i) => formatEventId("daemon", i + 1)),
      undefined,
      formatEventId("daemon", 301),
    ],
  );
  const last = sink.frames.at(-1);
  assert.ok(last !== undefined);
  assert.equal((last.event.data as { text: string }).text, "live");
  assert.equal(sink.closed, false);
});

test("a subscriber past the queue bound is dropped and its response closed", () => {
  const bus = createEventBus({ instanceId: "daemon", ringSize: 10, queueSize: 2 });
  bus.publish(log("one"));
  bus.publish(log("two"));
  const sink = pausedSink(1);
  bus.subscribe(formatEventId("daemon", 0), sink.send);
  assert.equal(bus.subscriberCount, 1);

  bus.publish(log("live-1"));
  bus.publish(log("live-2"));
  assert.equal(sink.closed, false);
  bus.publish(log("live-3"));
  assert.equal(sink.closed, true);
  assert.equal(bus.subscriberCount, 0);
});

test("an unsubscribed or closed bus sends nothing", () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const r = recorder();
  const stop = bus.subscribe(undefined, r.send);
  bus.publish(log("one"));
  stop();
  bus.publish(log("two"));
  bus.close();
  bus.publish(log("three"));
  assert.equal(bus.subscriberCount, 0);
  assert.deepEqual(
    r.frames
      .filter((f) => f.event.type === "log")
      .map((f) => (f.event.data as { text: string }).text),
    ["one"],
  );
});

// MET-407: one bus, one stream per Project plus the old /api/events stream.

test("a Project stream gets its own events and the global ones, each with the project field", () => {
  const hub = createEventHub({ projects: ["a", "b"], instanceId: "hub" });
  const a = recorder();
  const b = recorder();
  const all = recorder();
  hub.project("a")?.subscribe(undefined, a.send);
  hub.project("b")?.subscribe(undefined, b.send);
  hub.root.subscribe(undefined, all.send);
  hub.project("a")?.publish(log("from a"));
  hub.project("b")?.publish(log("from b"));
  hub.root.publish(pause(true));

  const live = (r: ReturnType<typeof recorder>) =>
    r.frames.filter((f) => f.event.type !== "caught-up");
  assert.deepEqual(
    live(a).map((f) => [f.event.type, f.event.project]),
    [
      ["log", "a"],
      ["pause", undefined],
    ],
  );
  assert.deepEqual(
    live(b).map((f) => [f.event.type, f.event.project]),
    [
      ["log", "b"],
      ["pause", undefined],
    ],
  );
  // Two or more Projects: /api/events sends every event with its project field.
  assert.deepEqual(
    live(all).map((f) => [f.event.type, f.event.project]),
    [
      ["log", "a"],
      ["log", "b"],
      ["pause", undefined],
    ],
  );
  // Each stream keeps its own seq: a's log is its first durable event, and so is b's.
  assert.equal(live(a)[0]?.id?.endsWith(":1"), true);
  assert.equal(live(b)[0]?.id?.endsWith(":1"), true);
  assert.equal(live(all)[1]?.id?.endsWith(":2"), true);
  hub.close();
});

test("with one Project, /api/events keeps its old frames: no project field", () => {
  const hub = createEventHub({ projects: ["solo"], instanceId: "hub" });
  const all = recorder();
  const solo = recorder();
  hub.root.subscribe(undefined, all.send);
  hub.project("solo")?.subscribe(undefined, solo.send);
  hub.project("solo")?.publish(log("hello"));
  assert.equal(all.frames.find((f) => f.event.type === "log")?.event.project, undefined);
  assert.equal(solo.frames.find((f) => f.event.type === "log")?.event.project, "solo");
  hub.close();
});

test("a Project added live gets its own stream, and the root tags events once there are two (MET-409)", () => {
  const hub = createEventHub({ projects: ["solo"], instanceId: "hub" });
  const all = recorder();
  hub.root.subscribe(undefined, all.send);
  const added = hub.addProject("next");
  assert.equal(hub.project("next"), added);
  assert.equal(hub.addProject("next"), added, "adding twice returns the same stream");
  const next = recorder();
  const solo = recorder();
  added.subscribe(undefined, next.send);
  hub.project("solo")?.subscribe(undefined, solo.send);
  added.publish(log("from next"));
  hub.root.publish(log("global"));
  const logs = (r: ReturnType<typeof recorder>) =>
    r.frames.filter((f) => f.event.type === "log").map((f) => [f.event.data, f.event.project]);
  assert.deepEqual(logs(all).at(-2)?.[1], "next");
  assert.deepEqual(
    logs(next).map(([, p]) => p),
    ["next", undefined],
  );
  // The other Project's stream never gets the new Project's events.
  assert.equal(logs(solo).length, 1);
  assert.notEqual(added.instanceId, hub.project("solo")?.instanceId);
  hub.close();
});

test("each Project keeps its own state snapshots on the shared stream", () => {
  const hub = createEventHub({ projects: ["a", "b"], instanceId: "hub" });
  hub.project("a")?.publish(board("board of a"));
  hub.project("b")?.publish(board("board of b"));
  const all = recorder();
  hub.root.subscribe(undefined, all.send);
  const boards = all.frames.filter((f) => f.event.type === "board");
  assert.deepEqual(
    boards.map((f) => f.event.project),
    ["a", "b"],
  );
  const a = recorder();
  hub.project("a")?.subscribe(undefined, a.send);
  assert.deepEqual(
    a.frames.filter((f) => f.event.type === "board").map((f) => f.event.project),
    ["a"],
  );
  hub.close();
});

test("a Project stream replays its own events and asks a cursor from another stream for a snapshot", () => {
  const hub = createEventHub({ projects: ["a", "b"], instanceId: "hub" });
  const first = recorder();
  hub.project("a")?.subscribe(undefined, first.send);
  hub.project("a")?.publish(log("one"));
  hub.project("b")?.publish(log("b only"));
  hub.project("a")?.publish(log("two"));
  const cursor = first.frames.find((f) => f.event.type === "log")?.id as string;

  const again = recorder();
  hub.project("a")?.subscribe(cursor, again.send);
  assert.deepEqual(
    again.frames
      .filter((f) => f.event.type === "log")
      .map((f) => (f.event.data as { text: string }).text),
    ["two"],
  );

  // A cursor from the shared stream means nothing to a Project stream.
  const all = recorder();
  hub.root.subscribe(undefined, all.send);
  hub.root.publish(log("global"));
  const allCursor = all.frames.find((f) => f.event.type === "log")?.id as string;
  const wrong = recorder();
  hub.project("a")?.subscribe(allCursor, wrong.send);
  assert.deepEqual(wrong.frames.find((f) => f.event.type === "snapshot-required")?.event.data, {
    reason: "from-another-process",
  });
  hub.close();
});

test("a first connect on any stream gets the connect state, such as the setup jobs", () => {
  const job = log("job card");
  const hub = createEventHub({ projects: ["a"], instanceId: "hub", connectState: () => [job] });
  const a = recorder();
  hub.project("a")?.subscribe(undefined, a.send);
  assert.ok(a.frames.some((f) => f.event === job));
  const all = recorder();
  hub.root.subscribe(undefined, all.send);
  assert.ok(all.frames.some((f) => f.event === job));
  hub.close();
});

test("eventData puts the project field into the payload the SSE frame carries", () => {
  assert.deepEqual(eventData({ ...pause(false), project: "a" }), { paused: false, project: "a" });
  assert.deepEqual(eventData(pause(false)), { paused: false });
});
