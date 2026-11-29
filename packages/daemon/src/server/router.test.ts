import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import type { ServerEvent } from "@harnessd/shared";
import { startDaemon } from "./daemon.ts";
import { createEventBus, formatEventId, type SendServerEvent } from "./events.ts";
import {
  EventStream,
  HttpError,
  isLoopbackHost,
  matchRoute,
  type Route,
  type SendEvent,
} from "./router.ts";

const routes: Route[] = [
  { method: "GET", path: "/api/pause", handler: () => ({}) },
  { method: "POST", path: "/api/pause", handler: () => ({}) },
  { method: "POST", path: "/api/resume", handler: () => ({}) },
];

interface SseFrame {
  id?: string;
  event: string;
  data: string;
}

function parseFrame(raw: string): SseFrame | undefined {
  let id: string | undefined;
  let event: string | undefined;
  let data: string | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const field = line.slice(0, colon);
    const value = line.slice(colon + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data = value;
  }
  if (event === undefined || data === undefined) return undefined;
  return id === undefined ? { event, data } : { id, event, data };
}

/** Reads an SSE response and resolves on the next frame that matches, with no sleeps. */
function sse(res: Response) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;

  async function fill(): Promise<boolean> {
    const { value, done: ended } = await reader.read();
    if (ended) {
      done = true;
      return false;
    }
    buffer += decoder.decode(value, { stream: true });
    return true;
  }

  function take(match: (frame: SseFrame) => boolean): SseFrame | undefined {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end === -1) return undefined;
      const frame = parseFrame(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      if (frame !== undefined && match(frame)) return frame;
    }
  }

  return {
    async next(match: (frame: SseFrame) => boolean): Promise<SseFrame | undefined> {
      for (;;) {
        const hit = take(match);
        if (hit !== undefined) return hit;
        if (done || !(await fill())) return undefined;
      }
    },
  };
}

/** Lets the bus write through the router's send and share its drain signal. */
function busSink(send: SendEvent): SendServerEvent {
  return Object.assign(
    (event: ServerEvent, id?: string): boolean => send(event.type, event.data, id),
    { onDrain: send.onDrain, close: send.close },
  );
}

/**
 * Opens an SSE response with a raw client that reads the first frame, then pauses.
 * `first` resolves once the response is established; `closed` once it is gone.
 */
function pausedClient(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ first: Promise<void>; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers });
    let signalFirst!: () => void;
    const first = new Promise<void>((done) => {
      signalFirst = done;
    });
    req.on("error", reject);
    req.on("response", (res) => {
      res.once("data", () => {
        res.pause();
        signalFirst();
      });
      res.on("error", () => {});
      res.on("close", signalFirst);
      resolve({ first, closed: new Promise((done) => res.on("close", () => done())) });
    });
    req.end();
  });
}

/** A log line too large for the socket buffer, so its write reports backpressure. */
function bigLog(marker: string): ServerEvent {
  return {
    type: "log",
    data: {
      seq: 1,
      at: "2026-11-29T10:00:00.000Z",
      source: "loop",
      level: "info",
      text: `${marker}-${"x".repeat(4_000_000)}`,
    },
  };
}

test("matchRoute finds the route, 404s unknown paths and 405s other methods", () => {
  assert.equal(matchRoute(routes, "POST", "/api/resume"), routes[2]);
  const missing = matchRoute(routes, "GET", "/api/nope");
  assert.ok(missing instanceof HttpError);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, "not_found");
  const wrong = matchRoute(routes, "GET", "/api/resume");
  assert.ok(wrong instanceof HttpError);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.message, "/api/resume accepts POST");
});

test("isLoopbackHost accepts only this machine", () => {
  for (const host of ["127.0.0.1:4747", "localhost", "LOCALHOST:1", "[::1]:4747"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [undefined, "", "evil.test", "127.0.0.1.evil.test:4747", "10.0.0.1"]) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
});

test("matchPath reads :name segments; an exact path wins over a pattern", async () => {
  const { matchPath } = await import("./router.ts");
  const p = "/api/setup/opencode/providers/:provider/signin";
  assert.deepEqual(matchPath(p, "/api/setup/opencode/providers/deepseek/signin"), {
    provider: "deepseek",
  });
  assert.equal(matchPath(p, "/api/setup/opencode/providers//signin"), undefined);
  assert.equal(matchPath(p, "/api/setup/opencode/providers/a/b/signin"), undefined);
  assert.equal(matchPath(p, "/api/setup/opencode/providers/a/signout"), undefined);
  const exact: Route = { method: "GET", path: "/api/x/list", handler: () => 1 };
  const pattern: Route = { method: "POST", path: "/api/x/:id", handler: () => 2 };
  assert.equal(matchRoute([pattern, exact], "GET", "/api/x/list"), exact);
  assert.equal(matchRoute([pattern, exact], "POST", "/api/x/a1"), pattern);
  const wrong = matchRoute([pattern], "GET", "/api/x/a1");
  assert.ok(wrong instanceof HttpError && wrong.status === 405);
});

test("an SSE frame with an id writes an id line, and the stream gets Last-Event-ID", async () => {
  const seen: Array<string | undefined> = [];
  const daemon = await startDaemon({
    routes: [
      {
        method: "GET",
        path: "/api/events",
        handler: () =>
          new EventStream((send, lastEventId) => {
            seen.push(lastEventId);
            send("pause", { paused: false });
            send(
              "log",
              {
                seq: 1,
                at: "2026-11-29T10:00:00.000Z",
                source: "loop",
                level: "info",
                text: "hi",
              },
              "daemon:42",
            );
            return () => {};
          }),
      },
    ],
  });
  try {
    const res = await fetch(`${daemon.url}/api/events`, {
      headers: { "last-event-id": "daemon:41" },
    });
    const frames = sse(res);
    const pause = await frames.next((frame) => frame.event === "pause");
    const log = await frames.next((frame) => frame.event === "log");
    assert.equal(pause?.id, undefined, "an ephemeral frame has no id");
    assert.equal(log?.id, "daemon:42", "a durable frame carries its instance and seq");
    assert.equal(JSON.parse(log?.data ?? "").text, "hi");
    assert.deepEqual(seen, ["daemon:41"]);

    const plain = await fetch(`${daemon.url}/api/events`);
    await sse(plain).next((frame) => frame.event === "pause");
    assert.deepEqual(seen, ["daemon:41", undefined], "a first connect sends no Last-Event-ID");
  } finally {
    await daemon.close();
  }
});

test("a reconnect replays the durable events it missed over the stream", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  bus.publish({
    type: "log",
    data: { seq: 1, at: "2026-11-29T10:00:00.000Z", source: "loop", level: "info", text: "one" },
  });
  bus.publish({
    type: "log",
    data: { seq: 2, at: "2026-11-29T10:00:01.000Z", source: "loop", level: "info", text: "two" },
  });
  const daemon = await startDaemon({
    routes: [
      {
        method: "GET",
        path: "/api/events",
        handler: () =>
          new EventStream((send, lastEventId) => {
            return bus.subscribe(lastEventId, busSink(send));
          }, bus.queueSize),
      },
    ],
  });
  try {
    const res = await fetch(`${daemon.url}/api/events`, {
      headers: { "last-event-id": formatEventId("daemon", 1) },
    });
    const frame = await sse(res).next((f) => f.event === "log");
    assert.equal(frame?.id, "daemon:2");
    assert.equal(JSON.parse(frame?.data ?? "").text, "two");
  } finally {
    bus.close();
    await daemon.close();
  }
});

test("a paused reader past the queue bound is disconnected and unsubscribed", async () => {
  const bus = createEventBus({ instanceId: "daemon", queueSize: 3 });
  bus.publish({ type: "pause", data: { paused: false } });
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const daemon = await startDaemon({
    routes: [
      {
        method: "GET",
        path: "/api/events",
        handler: () =>
          new EventStream((send, lastEventId) => {
            const stop = bus.subscribe(lastEventId, busSink(send));
            opened();
            return stop;
          }, bus.queueSize),
      },
    ],
  });
  try {
    const client = await pausedClient(`${daemon.url}/api/events`);
    await ready;
    await client.first;
    assert.equal(bus.subscriberCount, 1, "the stream subscribed");
    for (let i = 0; i < 10; i++) bus.publish(bigLog(`live-${i}`));
    await client.closed;
    assert.equal(bus.subscriberCount, 0, "the dropped client is unsubscribed");
  } finally {
    bus.close();
    await daemon.close();
  }
});

test("a response past the router queue bound is destroyed", async () => {
  let flood!: () => void;
  let stopped = false;
  const daemon = await startDaemon({
    routes: [
      {
        method: "GET",
        path: "/api/events",
        handler: () =>
          new EventStream((send) => {
            send("log", { seq: 0, text: "start" });
            flood = () => {
              for (let i = 0; i < 10; i++) send("log", bigLog(`frame-${i}`).data, `x:${i}`);
            };
            return () => {
              stopped = true;
            };
          }, 1),
      },
    ],
  });
  try {
    const client = await pausedClient(`${daemon.url}/api/events`);
    await client.first;
    flood();
    await client.closed;
    assert.equal(stopped, true, "the stream stopped with the response");
  } finally {
    await daemon.close();
  }
});
