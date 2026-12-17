// Tests drive the client with a fake fetch stream, a fake timer source and a fake random
// source. Every wait resolves on an event or a status change, never on a sleep.
import assert from "node:assert/strict";
import { test as runTest, type TestContext } from "node:test";
import type { BoardSnapshot, Job, JobView, LogLine, ServerEventType } from "@harnessd/shared";
import {
  gatedView,
  type Load,
  makeRefetch,
  readAgents,
  readBoard,
  readLogs,
  readPause,
  refillLoader,
} from "../api.ts";
import { registerHarnessRefill } from "../setupApi.ts";
import { connectEvents, type EventsStatus, sharedEvents } from "./events.ts";
import { selectProject } from "./projects.ts";

const test = (name: string, fn: (t: TestContext) => Promise<void>) =>
  runTest(name, { timeout: 2_000 }, fn);

const ENC = new TextEncoder();

/**
 * One response body the test feeds frames into, as the daemon's SSE response does. An abort
 * errors the stream, which is what a real fetch does to a read when the request is aborted.
 */
class FakeBody {
  closed = false;
  private started: ReadableStreamDefaultController<Uint8Array> | undefined;
  readonly stream: ReadableStream<Uint8Array>;

  constructor() {
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.started = controller;
      },
      cancel: () => {
        this.closed = true;
      },
    });
  }

  /** The controller, once the stream has started, which construction does at once. */
  private sink(): ReadableStreamDefaultController<Uint8Array> {
    assert.ok(this.started, "the fake stream has started");
    return this.started;
  }

  /** Sends one piece of the wire, which may hold any number of frames or part of one. */
  push(text: string): void {
    this.sink().enqueue(ENC.encode(text));
  }

  /** Ends the stream the way a server close or a dropped client does. */
  end(): void {
    this.closed = true;
    this.sink().close();
  }

  /** Errors the stream the way an aborted request does. */
  abort(): void {
    this.closed = true;
    this.sink().error(new Error("aborted"));
  }
}

interface FakeRequest {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
}

/** One queued answer to a connect: a stream to open, a status to answer with, or a failure. */
interface FakeAnswer {
  body?: FakeBody | undefined;
  error?: Error | undefined;
  status?: number | undefined;
}

/**
 * A fetch that answers each connect with the next queued body, error or status. A connect
 * with nothing queued stays pending, as a request to a server does until it answers.
 */
function fakeFetch() {
  const requests: FakeRequest[] = [];
  const queue: FakeAnswer[] = [];
  const waiting: Array<{
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
    signal: AbortSignal | undefined;
  }> = [];
  const answer = (): void => {
    while (queue.length > 0 && waiting.length > 0) {
      const next = queue.shift();
      const waiter = waiting.shift();
      if (next === undefined || waiter === undefined) continue;
      if (next.error !== undefined) {
        waiter.reject(next.error);
        continue;
      }
      const body = next.body ?? new FakeBody();
      // An aborted request ends the read, as it does against a real response.
      waiter.signal?.addEventListener("abort", () => body.abort());
      waiter.resolve({
        ok: (next.status ?? 200) === 200,
        status: next.status ?? 200,
        body: body.stream,
      } as Response);
    }
  };
  const connect: (url: string | URL, init?: RequestInit) => Promise<Response> = (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    requests.push({ url: String(url), headers, signal: init?.signal ?? undefined });
    let waiter: (typeof waiting)[number] | undefined;
    const promise = new Promise<Response>((resolve, reject) => {
      waiter = { resolve, reject, signal: init?.signal ?? undefined };
      // A real fetch rejects when the request is aborted, even before the headers arrive,
      // and the dead request no longer holds a place in the answer queue.
      init?.signal?.addEventListener("abort", () => {
        const at = waiting.indexOf(waiter as (typeof waiting)[number]);
        if (at !== -1) waiting.splice(at, 1);
        reject(new Error("aborted"));
      });
      waiting.push(waiter as (typeof waiting)[number]);
      answer();
    });
    return promise;
  };
  return {
    fetch: connect as typeof fetch,
    requests,
    /** The next connect opens this stream. */
    respond: (status?: number) => {
      const entry: FakeAnswer = { body: new FakeBody(), status };
      queue.push(entry);
      answer();
      return entry.body as FakeBody;
    },
    /** The next connect fails to start. */
    fail: (error: Error) => {
      queue.push({ error });
      answer();
    },
  };
}

/** Fakes setTimeout: tests fire the timers the client arms and read back the delays. */
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; at: number }>();
  let now = 0;
  let nextId = 1;
  const settled = () => new Promise<void>((r) => setImmediate(r));
  return {
    set(fn: () => void, ms: number): unknown {
      const id = nextId++;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clear(handle: unknown): void {
      pending.delete(handle as number);
    },
    /** Fires every timer due within ms, in time order, and lets each one run. */
    async advance(ms: number): Promise<void> {
      // Let reads and callbacks already queued land first, as a real clock would.
      await settled();
      const until = now + ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, t]) => t.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settled();
      }
      now = until;
    },
    /** The delays of the timers waiting now, soonest first. */
    delays(): number[] {
      return [...pending.values()].map((t) => t.at - now).sort((a, b) => a - b);
    },
  };
}

/** Records every status and waits for the next one that matches, in order. */
function recorder() {
  const seen: EventsStatus[] = [];
  let cursor = 0;
  const waiters: Array<{
    want: (status: EventsStatus) => boolean;
    resolve: (status: EventsStatus) => void;
  }> = [];
  const listener = (status: EventsStatus): void => {
    seen.push(status);
    for (const waiter of [...waiters]) {
      if (waiter.want(status)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(status);
      }
    }
  };
  return {
    seen,
    listener,
    /** The next status matching `want` after the ones already waited for. */
    next(want: (status: EventsStatus) => boolean): Promise<EventsStatus> {
      const index = seen.findIndex((s, i) => i >= cursor && want(s));
      if (index !== -1) {
        cursor = index + 1;
        return Promise.resolve(seen[index] as EventsStatus);
      }
      return new Promise<EventsStatus>((resolve) => {
        waiters.push({
          want: (s) => {
            if (!want(s)) return false;
            cursor = seen.indexOf(s) + 1;
            return true;
          },
          resolve,
        });
      });
    },
  };
}

const log = (seq: number, text: string): LogLine => ({
  seq,
  at: new Date(2026, 10, 29).toISOString(),
  source: "loop",
  level: "info",
  text,
});

/** One SSE frame as the daemon writes it. */
const frame = (event: ServerEventType, data: unknown, id?: string): string =>
  `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** A board answer whose `fetchedAt` names the write, so a test can tell them apart. */
const jsonBoard = (fetchedAt: string): Response =>
  ({ ok: true, status: 200, json: async () => ({ fetchedAt, issues: [] }) }) as Response;

/**
 * Stands in for one piece of the hook's state (api.ts's Load): the answer the view would
 * show, and what a subscriber of the same gate would see last.
 */
const viewState = <T>() => {
  const state: { current: Load<T> } = { current: { status: "loading" } };
  return {
    set: (next: Load<T>): void => {
      state.current = next;
    },
    shown: (): T | undefined => (state.current.status === "ready" ? state.current.data : undefined),
  };
};

const job = (id: string, state: JobView["state"]): JobView => ({
  id,
  harness: "codex",
  action: "install",
  command: "npm i -g codex",
  state,
  lines: [],
  startedAt: new Date(2026, 10, 29).toISOString(),
});

/**
 * Serves the daemon's read routes with JSON while a test runs, so the production reads in
 * api.ts run for real; a status other than 200 tests a failed read. Returns the restore.
 */
function jsonFetch(routes: Record<string, { status?: number; body: unknown }>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const route = routes[String(input)] ?? { status: 404, body: {} };
    return {
      ok: (route.status ?? 200) === 200,
      status: route.status ?? 200,
      json: async () => route.body,
    } as Response;
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/**
 * The loaders as useHarnessd builds them (api.ts): each read's answer lands in the view and
 * a failed read rejects. The view state is an array here, so a test can watch it land.
 */
function testLoaders(state: unknown[] = []): Parameters<typeof makeRefetch>[0] {
  return {
    board: () =>
      refillLoader(
        readBoard(),
        (data) => state.push(data),
        () => {},
      ),
    agents: () =>
      refillLoader(
        readAgents(),
        (data) => state.push(data),
        () => {},
      ),
    logs: () =>
      refillLoader(
        readLogs(),
        (data) => state.push(data),
        () => {},
      ),
    pause: () =>
      refillLoader(
        readPause(),
        (data) => state.push(data),
        () => {},
      ),
  };
}

/** Waits for the next event of a type a subscriber sees, and subscribes at once. */
function nextEvent(
  client: ReturnType<typeof connectEvents>,
  type: ServerEventType,
): Promise<{ data: unknown }> {
  return new Promise((resolve) => {
    client.subscribe(type, (data) => resolve({ data }));
  });
}

test("the client opens the stream and dispatches each typed event to its subscriber", async () => {
  const server = fakeFetch();
  const body = server.respond();
  const client = connectEvents({ fetch: server.fetch });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const seen = nextEvent(client, "job");
  body.push(
    ": open\n\n" +
      'event: pause\ndata: {"paused":false}\n\n' +
      frame("job", job("j1", "running")) +
      frame("log", log(1, "first")),
  );
  assert.deepEqual((await seen).data, job("j1", "running"));
  assert.deepEqual(statuses.seen, [
    { connection: "connecting", fresh: true },
    { connection: "live", fresh: true },
  ]);
  client.close();
});

test("a frame split across chunks still dispatches once the bytes are all in", async () => {
  const server = fakeFetch();
  const body = server.respond();
  const client = connectEvents({ fetch: server.fetch });
  const seen = nextEvent(client, "log");
  const data = JSON.stringify(log(1, "first"));
  body.push(`event: log\ndata: ${data.slice(0, 8)}`);
  body.push(`${data.slice(8)}\n\n`);
  assert.deepEqual((await seen).data, log(1, "first"));
  client.close();
});

test("a reconnect sends the last durable id as Last-Event-ID, and the replay arrives", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const replayed = nextEvent(client, "job");
  const first = server.respond();
  first.push(
    frame("log", log(1, "first"), "demo:1") +
      // An ephemeral frame carries no id and must not move the client's cursor.
      'event: pause\ndata: {"paused":true}\n\n' +
      frame("log", log(2, "second"), "demo:2"),
  );
  await statuses.next((s) => s.connection === "live");
  first.end();
  await statuses.next((s) => s.connection === "reconnecting");
  const second = server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  assert.equal(server.requests.length, 2, "the client connected twice");
  assert.equal(
    "last-event-id" in (server.requests[0]?.headers ?? {}),
    false,
    "a first connect sends none",
  );
  assert.equal(server.requests[1]?.headers["last-event-id"], "demo:2");
  second.push(frame("job", job("j1", "ok"), "demo:3"));
  assert.deepEqual((await replayed).data, job("j1", "ok"));
  client.close();
});

test("snapshot-required asks the caller to refetch, and fresh returns when the refill completes", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const reasons: string[] = [];
  const resolvers: Array<() => void> = [];
  const client = connectEvents({
    fetch: server.fetch,
    timers,
    refetch: (reason) => {
      reasons.push(reason);
      return new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    },
  });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const body = server.respond();
  const required = nextEvent(client, "snapshot-required");
  await statuses.next((s) => s.connection === "live");
  body.push(frame("snapshot-required", { reason: "too-old" }));
  assert.deepEqual((await required).data, { reason: "too-old" });
  await statuses.next((s) => !s.fresh);
  assert.deepEqual(reasons, ["snapshot-required"], "the refetch starts at once");
  resolvers.shift()?.();
  await statuses.next((s) => s.fresh);

  // A reconnect reads again, but only the stream's own proof marks it fresh: the log read
  // completing does not, because the replay may carry nothing to prove.
  body.end();
  const dropped = await statuses.next((s) => s.connection === "reconnecting");
  assert.equal(dropped.fresh, false, "a drop makes the data not fresh at once");
  const second = server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  assert.deepEqual(reasons, ["snapshot-required", "reconnect"]);
  assert.equal(statuses.seen.at(-1)?.fresh, false, "still not fresh while the refetch runs");
  resolvers.shift()?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(statuses.seen.at(-1)?.fresh, false, "the reconnect read never marks the UI fresh");
  // The daemon's caught-up marker is the ordered proof that the catch-up is over.
  second.push(frame("caught-up", {}));
  await statuses.next((s) => s.fresh);
  client.close();
});

test("a refetch that fails leaves the data not fresh until the next one completes", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  let rejectNext = false;
  const reasons: string[] = [];
  const client = connectEvents({
    fetch: server.fetch,
    timers,
    refetch: (reason): Promise<unknown> => {
      reasons.push(reason);
      if (rejectNext) {
        rejectNext = false;
        return Promise.reject(new Error("the read failed"));
      }
      return Promise.resolve();
    },
  });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const body = server.respond();
  await statuses.next((s) => s.connection === "live");
  rejectNext = true;
  body.push(frame("snapshot-required", { reason: "too-old" }));
  await statuses.next((s) => !s.fresh);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(statuses.seen.at(-1)?.fresh, false, "a failed refetch does not make it fresh");
  client.close();
});

test("a dropped client reconnects with full-jitter backoff inside the bounds, and a good open resets it", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers, random: () => 1 });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const first = server.respond();
  await statuses.next((s) => s.connection === "live");
  first.end();
  await statuses.next((s) => s.connection === "reconnecting");
  // random() = 1 takes each delay to its bound: 1 s x 2^attempt, capped at 30 s.
  assert.deepEqual(timers.delays(), [1_000], "the first wait is attempt 0");
  const bounds = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (const [attempt, bound] of bounds.entries()) {
    server.fail(new Error("the daemon is down"));
    await timers.advance(timers.delays()[0] ?? 0);
    assert.deepEqual(timers.delays(), [bound], `backoff attempt ${attempt + 1}`);
  }
  server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  // A good open resets the attempt count, so the next drop starts at 1 s again.
  const second = server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  second.end();
  await statuses.next((s) => s.connection === "reconnecting");
  assert.deepEqual(timers.delays(), [1_000]);
  client.close();
});

test("random 0 takes the backoff to its lower bound", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers, random: () => 0 });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const body = server.respond();
  await statuses.next((s) => s.connection === "live");
  body.end();
  await statuses.next((s) => s.connection === "reconnecting");
  assert.deepEqual(timers.delays(), [0]);
  client.close();
});

test("the watchdog reconnects after 45 s of silence, and a ': ping' feeds it", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const body = server.respond();
  await statuses.next((s) => s.connection === "live");
  assert.deepEqual(timers.delays(), [45_000], "the watchdog is armed for 45 s at open");
  await timers.advance(44_999);
  body.push(": ping\n\n");
  await timers.advance(44_999);
  assert.equal(statuses.seen.at(-1)?.connection, "live", "a ping keeps the stream alive");
  // Now the stream goes silent for the full 45 s: the watchdog reconnects it.
  server.respond();
  await timers.advance(45_000);
  await statuses.next((s) => s.connection === "reconnecting");
  assert.equal(server.requests.length, 2, "the watchdog opened a new request");
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  client.close();
});

test("a 503 leaves the client reconnecting, and close stops it for good", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  server.respond(503);
  await statuses.next((s) => s.connection === "reconnecting");
  client.close();
  const requests = server.requests.length;
  await timers.advance(60_000);
  assert.equal(server.requests.length, requests, "a closed client never connects again");
});

test("an unsubscribed handler stops seeing events", async () => {
  const server = fakeFetch();
  const body = server.respond();
  const client = connectEvents({ fetch: server.fetch });
  const seen: LogLine[] = [];
  const off = client.subscribe("log", (line) => seen.push(line));
  body.push(frame("log", log(1, "first")));
  await new Promise<void>((resolve) => {
    const check = () => {
      if (seen.length > 0) resolve();
      else setImmediate(check);
    };
    check();
  });
  off();
  body.push(frame("log", log(2, "second")));
  assert.deepEqual(seen, [log(1, "first")]);
  client.close();
});

test("a failed refetch is retried on the backoff until it completes, and fresh waits for it", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const calls: string[] = [];
  let fail = true;
  const client = connectEvents({
    fetch: server.fetch,
    timers,
    random: () => 1,
    refetch: (reason) => {
      calls.push(reason);
      return fail ? Promise.reject(new Error("the read failed")) : Promise.resolve();
    },
  });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const body = server.respond();
  await statuses.next((s) => s.connection === "live");
  body.push(frame("snapshot-required", { reason: "too-old" }));
  await statuses.next((s) => !s.fresh);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["snapshot-required"]);
  assert.equal(statuses.seen.at(-1)?.fresh, false, "the failed read does not make it fresh");
  assert.deepEqual(
    timers.delays(),
    [1_000, 45_000],
    "the retry waits on the backoff next to the watchdog",
  );
  fail = false;
  await timers.advance(1_000);
  await statuses.next((s) => s.fresh);
  assert.deepEqual(
    calls,
    ["snapshot-required", "snapshot-required"],
    "the retry runs the same reads",
  );
  client.close();
});

test("a refetch that keeps failing backs off to the cap, and close stops the retry", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  let calls = 0;
  const client = connectEvents({
    fetch: server.fetch,
    timers,
    random: () => 1,
    refetch: () => {
      calls += 1;
      return Promise.reject(new Error("the read failed"));
    },
  });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const body = server.respond();
  await statuses.next((s) => s.connection === "live");
  body.push(frame("snapshot-required", { reason: "too-old" }));
  await statuses.next((s) => !s.fresh);
  await new Promise((r) => setImmediate(r));
  // random() = 1 takes each retry to its bound: 1 s x 2^attempt, capped at 30 s. The 45 s
  // watchdog keeps the stream company, so the retry is the sooner of the two.
  assert.deepEqual(timers.delays(), [1_000, 45_000]);
  await timers.advance(1_000);
  await timers.advance(2_000);
  assert.deepEqual(timers.delays(), [4_000, 42_000], "the retry backs off attempt by attempt");
  assert.equal(calls, 3);
  client.close();
  await timers.advance(60_000);
  assert.equal(calls, 3, "a closed client never retries again");
});

test("the shared client takes a refetch registered after it was made", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const reasons: string[] = [];
  const body = server.respond();
  // The first caller subscribes only, as a view that owns no reads does (Harnesses).
  const client = sharedEvents({ fetch: server.fetch, timers });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  // useHarnessd registers the reads after the client exists: a child effect runs first.
  sharedEvents({
    refetch: (reason) => {
      reasons.push(reason);
      return Promise.resolve();
    },
  });
  await statuses.next((s) => s.connection === "live");
  body.push(frame("snapshot-required", { reason: "too-old" }));
  await statuses.next((s) => s.fresh);
  assert.deepEqual(reasons, ["snapshot-required"], "the late refetch is the one that runs");
  client.close();
});

test("a Project change closes the old stream and opens the selected Project's (MET-410)", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const first = server.respond();
  selectProject("api");
  const client = sharedEvents({ fetch: server.fetch, timers });
  const seen: string[] = [];
  client.subscribe("pause", () => seen.push("old"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(server.requests.at(-1)?.url, "/api/projects/api/events");
  assert.equal(sharedEvents(), client, "the same Project keeps the one stream");

  server.respond();
  selectProject("web");
  const next = sharedEvents({ fetch: server.fetch, timers });
  assert.notEqual(next, client, "a new Project gets a new stream");
  assert.equal(first.closed, true, "the old Project's stream is closed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(server.requests.at(-1)?.url, "/api/projects/web/events");
  // No event of the old stream reaches a handler: its subscribers are gone with it.
  assert.deepEqual(seen, []);

  // The legacy loop keeps the old stream.
  server.respond();
  selectProject(undefined);
  const legacy = sharedEvents({ fetch: server.fetch, timers });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(server.requests.at(-1)?.url, "/api/events");
  legacy.close();
});

test("through the production reads: a reconnect with zero replay frames stays not fresh until the stream proves it", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const restore = jsonFetch({
    "/api/board": { body: { fetchedAt: null, issues: [] } },
    "/api/agents": { body: {} },
    "/api/logs": { body: { lines: [] } },
    "/api/pause": { body: {} },
  });
  try {
    const client = connectEvents({
      fetch: server.fetch,
      timers,
      refetch: makeRefetch(testLoaders()),
    });
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const first = server.respond();
    await statuses.next((s) => s.connection === "live");
    const durable = nextEvent(client, "job");
    first.push(frame("job", job("j1", "running"), "epoch:1"));
    await durable;
    first.end();
    await statuses.next((s) => s.connection === "reconnecting");
    const second = server.respond();
    await timers.advance(timers.delays()[0] ?? 0);
    await statuses.next((s) => s.connection === "live");
    assert.equal(server.requests[1]?.headers["last-event-id"], "epoch:1");
    // The daemon had nothing to replay: only the connect's snapshot frames go out, and the
    // log read resolves. None of that is proof the connection is current.
    const leadingSnapshot = nextEvent(client, "pause");
    second.push('event: pause\ndata: {"paused":false}\n\n');
    await leadingSnapshot;
    await timers.advance(0);
    assert.equal(statuses.seen.at(-1)?.fresh, false, "no replay frame and no read marks it fresh");
    // The daemon's caught-up marker is the ordered proof that nothing is owed any more.
    second.push(frame("caught-up", {}));
    await statuses.next((s) => s.fresh);
    client.close();
  } finally {
    restore();
  }
});

test("through the production reads: an older refill that settles after a newer reconnect never marks it fresh", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const logWaiters: Array<(res: Response) => void> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === "/api/logs") {
      return new Promise<Response>((resolve) => logWaiters.push(resolve));
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }) as typeof fetch;
  try {
    const client = connectEvents({
      fetch: server.fetch,
      timers,
      refetch: makeRefetch(testLoaders()),
    });
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const first = server.respond();
    await statuses.next((s) => s.connection === "live");
    first.end();
    await statuses.next((s) => s.connection === "reconnecting");
    const second = server.respond();
    await timers.advance(timers.delays()[0] ?? 0);
    await statuses.next((s) => s.connection === "live");
    // The reconnect's read is the log read, which the test holds back.
    assert.equal(logWaiters.length, 1, "the reconnect read is pending");
    second.end();
    await statuses.next((s) => s.connection === "reconnecting");
    const third = server.respond();
    await timers.advance(timers.delays()[0] ?? 0);
    await statuses.next((s) => s.connection === "live");
    assert.equal(logWaiters.length, 2, "the newer connection reads again");
    // The older connection's read settles now: it belongs to a generation that is gone.
    logWaiters.shift()?.({ ok: true, status: 200, json: async () => ({ lines: [] }) } as Response);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(statuses.seen.at(-1)?.fresh, false, "a refill of an older connection is dropped");
    third.push(frame("caught-up", {}));
    await statuses.next((s) => s.fresh);
    client.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("live replay frames keep the data not fresh until the daemon's caught-up marker arrives", async (t) => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers });
  t.after(() => client.close());
  const statuses = recorder();
  client.onStatus(statuses.listener);
  // The subscriber resolves each wait itself: a frame that never arrives rejects on the
  // test's signal, so a delivery regression fails the suite without hanging it.
  const seen: JobView[] = [];
  const waiters: Array<{
    want: (job: JobView) => boolean;
    resolve: (job: JobView) => void;
  }> = [];
  client.subscribe("job", (data) => {
    seen.push(data);
    for (const waiter of [...waiters]) {
      if (!waiter.want(data)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(data);
    }
  });
  const nextJob = (want: (job: JobView) => boolean): Promise<JobView> => {
    const found = new Promise<JobView>((resolve) => waiters.push({ want, resolve }));
    const stalled = new Promise<never>((_, reject) => {
      t.signal.addEventListener("abort", () => reject(new Error("no matching job frame arrived")), {
        once: true,
      });
    });
    return Promise.race([found, stalled]);
  };
  const first = server.respond();
  await statuses.next((s) => s.connection === "live");
  first.push(frame("job", job("j1", "running"), "demo:1"));
  await nextJob((j) => j.id === "j1");
  first.end();
  await statuses.next((s) => s.connection === "reconnecting");
  const second = server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  assert.equal(server.requests[1]?.headers["last-event-id"], "demo:1");
  // The daemon replays two missed frames. The test delivers demo:2 and holds demo:3 in a
  // separate chunk, as a response under backpressure does.
  second.push(frame("job", job("j2", "running"), "demo:2"));
  await nextJob((j) => j.id === "j2");
  assert.deepEqual(
    statuses.seen.at(-1),
    { connection: "live", fresh: false },
    "a replayed frame proves nothing: the next one may still be missed",
  );
  // The last replayed frame arrives; still no proof that the replay is over.
  second.push(frame("job", job("j3", "running"), "demo:3"));
  await nextJob((j) => j.id === "j3");
  assert.equal(statuses.seen.at(-1)?.fresh, false, "the replay has no end marker");
  // The daemon's ordered marker says the state and the replay are fully sent: the first
  // proof a live frame cannot give, and the one the fresh state waits for.
  second.push(frame("caught-up", {}));
  await statuses.next((s) => s.fresh);
});

test("a snapshot-required survives a disconnect: the refill runs again, and only its success makes it fresh", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  // The board read is the one the test holds back, so the refill stays pending on it.
  const boardReads: Array<(res: Response) => void> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === "/api/board") {
      return new Promise<Response>((resolve) => boardReads.push(resolve));
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }) as typeof fetch;
  try {
    const client = connectEvents({
      fetch: server.fetch,
      timers,
      refetch: makeRefetch(testLoaders()),
    });
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const first = server.respond();
    await statuses.next((s) => s.connection === "live");
    first.push(frame("snapshot-required", { reason: "too-old" }));
    await statuses.next((s) => !s.fresh);
    await new Promise((r) => setImmediate(r));
    assert.equal(boardReads.length, 1, "the refill's board read is pending");
    // A durable frame advances the cursor while the refill is still pending.
    const during = nextEvent(client, "log");
    first.push(frame("log", log(9, "during the gap"), "demo:9"));
    await during;
    // The connection drops with the refill pending: the requirement is the client's now.
    first.end();
    await statuses.next((s) => s.connection === "reconnecting");
    const second = server.respond();
    await timers.advance(timers.delays()[0] ?? 0);
    await statuses.next((s) => s.connection === "live");
    assert.equal(
      server.requests[1]?.headers["last-event-id"],
      "demo:9",
      "the newer cursor is sent",
    );
    assert.equal(boardReads.length, 2, "the refill runs again on the new connection");
    // The daemon accepts the cursor: a live frame and the caught-up marker go out. While
    // the refill it asked for is still owed, neither makes the data fresh.
    second.push(frame("log", log(10, "after the reconnect"), "demo:10"));
    second.push(frame("caught-up", {}));
    await new Promise((r) => setImmediate(r));
    assert.equal(
      statuses.seen.at(-1)?.fresh,
      false,
      "a live frame or caught-up does not mark it fresh while the refill is owed",
    );
    // The full refill resolves: now, and only now, the data is fresh.
    for (const answer of boardReads.splice(0)) {
      answer({ ok: true, status: 200, json: async () => ({}) } as Response);
    }
    await statuses.next((s) => s.fresh);
    client.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("a board response of an older connection lands after recovery and a newer stream board, and the view keeps the stream's", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  // The board resource wired as useHarnessd wires it (api.ts): one gate, the refill's read
  // through it, and the stream event through the same gate. The holder stands in for the
  // hook's state, so the assertion reads the data the view would show.
  const board = viewState<BoardSnapshot>();
  const boardView = gatedView<BoardSnapshot>(
    (data) => board.set({ status: "ready", data }),
    () => board.set({ status: "error", error: "the board read failed" }),
  );
  const boardReads: Array<(res: Response) => void> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === "/api/board") {
      return new Promise<Response>((resolve) => boardReads.push(resolve));
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }) as typeof fetch;
  try {
    const client = connectEvents({
      fetch: server.fetch,
      timers,
      refetch: makeRefetch({
        board: () => boardView.load(readBoard()),
        agents: () => Promise.resolve(),
        logs: () => Promise.resolve(),
        pause: () => Promise.resolve(),
      }),
    });
    client.subscribe("board", boardView.stream);
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const first = server.respond();
    await statuses.next((s) => s.connection === "live");
    first.push(frame("snapshot-required", { reason: "too-old" }));
    await statuses.next((s) => !s.fresh);
    await new Promise((r) => setImmediate(r));
    assert.equal(boardReads.length, 1, "the old connection's board read is pending");
    first.end();
    await statuses.next((s) => s.connection === "reconnecting");
    const second = server.respond();
    await timers.advance(timers.delays()[0] ?? 0);
    await statuses.next((s) => s.connection === "live");
    assert.equal(boardReads.length, 2, "the carried refill reads the board again");
    // The recovery refill completes: the view shows its board, and the data is fresh.
    boardReads[1]?.(jsonBoard("second-refill"));
    await statuses.next((s) => s.fresh);
    assert.equal(board.shown()?.fetchedAt, "second-refill", "the recovery refill is shown");
    // A newer stream board lands while the connection is live.
    const streamed = nextEvent(client, "board");
    second.push(frame("board", { fetchedAt: "stream", issues: [] }));
    await streamed;
    assert.equal(board.shown()?.fetchedAt, "stream", "the stream board is shown");
    // The old connection's delayed response lands last: the gate drops it, so the view
    // keeps the stream's board and stays fresh.
    boardReads[0]?.(jsonBoard("first-connection"));
    await new Promise((r) => setImmediate(r));
    assert.equal(board.shown()?.fetchedAt, "stream", "the stale board is dropped");
    assert.equal(statuses.seen.at(-1)?.fresh, true, "the stale read changes no state");
    client.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("through the production reads: a loader that answers 500 keeps the UI not fresh and schedules the retry", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const routes: Record<string, { status?: number; body: unknown }> = {
    "/api/board": { status: 500, body: { message: "the board read failed" } },
    "/api/agents": { body: {} },
    "/api/logs": { body: { lines: [] } },
    "/api/pause": { body: {} },
  };
  const restore = jsonFetch(routes);
  try {
    const client = connectEvents({
      fetch: server.fetch,
      timers,
      random: () => 1,
      refetch: makeRefetch(testLoaders()),
    });
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const body = server.respond();
    await statuses.next((s) => s.connection === "live");
    body.push(frame("snapshot-required", { reason: "too-old" }));
    await statuses.next((s) => !s.fresh);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(statuses.seen.at(-1)?.fresh, false, "a failed read never marks the UI fresh");
    assert.deepEqual(timers.delays(), [1_000, 45_000], "the failed refill is on the retry path");
    routes["/api/board"] = { body: { fetchedAt: null, issues: [] } };
    await timers.advance(1_000);
    await statuses.next((s) => s.fresh);
    client.close();
  } finally {
    restore();
  }
});

test("the watchdog aborts a connection that never returns headers, and the backoff retries it", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  let stalled: AbortSignal | null | undefined;
  const fetch: typeof globalThis.fetch = (url, init) => {
    if (stalled === undefined) {
      stalled = init?.signal ?? null;
      return new Promise(() => {});
    }
    return server.fetch(url, init);
  };
  const client = connectEvents({ fetch, timers, random: () => 1 });
  assert.deepEqual(timers.delays(), [45_000], "the watchdog guards the connect too");
  await timers.advance(45_000);
  assert.equal(stalled?.aborted, true, "the stalled request is aborted");
  assert.deepEqual(timers.delays(), [1_000], "the abort lands on the jittered reconnect");
  server.respond();
  await timers.advance(1_000);
  const statuses = recorder();
  client.onStatus(statuses.listener);
  await statuses.next((s) => s.connection === "live");
  client.close();
});

test("a read the page registered joins the snapshot-required refill, and fresh waits for it", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const body = server.respond();
  const client = connectEvents({
    fetch: server.fetch,
    timers,
    refetch: () => Promise.resolve(),
  });
  let releaseJobs: (() => void) | undefined;
  client.addRefetch(
    () =>
      new Promise<unknown>((resolve) => {
        releaseJobs = () => resolve({});
      }),
  );
  const statuses = recorder();
  client.onStatus(statuses.listener);
  await statuses.next((s) => s.connection === "live");
  body.push(frame("snapshot-required", { reason: "too-old" }));
  await statuses.next((s) => !s.fresh);
  await new Promise((r) => setImmediate(r));
  assert.equal(statuses.seen.at(-1)?.fresh, false, "the registered read holds the refill open");
  releaseJobs?.();
  await statuses.next((s) => s.fresh);
  client.close();
});

test("a registered read that fails is retried with the refill", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const body = server.respond();
  const client = connectEvents({
    fetch: server.fetch,
    timers,
    random: () => 1,
    refetch: () => Promise.resolve(),
  });
  let calls = 0;
  client.addRefetch(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error("the read failed")) : Promise.resolve();
  });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  await statuses.next((s) => s.connection === "live");
  body.push(frame("snapshot-required", { reason: "too-old" }));
  await statuses.next((s) => !s.fresh);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(timers.delays(), [1_000, 45_000], "the registered read is on the retry path");
  await timers.advance(1_000);
  await statuses.next((s) => s.fresh);
  assert.equal(calls, 2, "the retry re-runs the registered read");
  client.close();
});

test("through the setup read: a finished daemon job wins over a local running copy during the refill", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const daemonJob = { ...job("g1", "ok"), harness: "grok", action: "update" } as Job;
  const harnessReads: Array<(res: Response) => void> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === "/api/harnesses") {
      return new Promise<Response>((resolve) => harnessReads.push(resolve));
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }) as typeof fetch;
  try {
    const client = connectEvents({ fetch: server.fetch, timers, refetch: () => Promise.resolve() });
    let jobs: Record<string, Job> = {
      grok: { ...job("g1", "running"), harness: "grok", action: "update" } as Job,
    };
    registerHarnessRefill(
      client,
      () => jobs,
      (_harnesses, reconcileJobs) => {
        jobs = reconcileJobs(jobs);
      },
    );
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const body = server.respond();
    await statuses.next((s) => s.connection === "live");
    body.push(frame("snapshot-required", { reason: "too-old" }));
    await statuses.next((s) => !s.fresh);
    for (let i = 0; i < 10 && harnessReads.length === 0; i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(harnessReads.length, 1, "the refill's harness read is pending");
    // The local job moves to a new object after the refill captured `before`, while the
    // harness read is still open: only then is job !== before[key] true for this entry.
    jobs = {
      grok: { ...job("g1", "running"), harness: "grok", action: "update" } as Job,
    };
    harnessReads.shift()?.({
      ok: true,
      status: 200,
      json: async () => ({
        harnesses: [
          {
            id: "grok",
            name: "Grok",
            required: false,
            bin: null,
            checks: [],
            commands: { install: "", update: "grok update", signin: "grok login" },
            job: daemonJob,
          },
        ],
      }),
    } as Response);
    await statuses.next((s) => s.fresh);
    assert.equal(
      jobs.grok?.state,
      "ok",
      "the finished daemon job wins over the local running copy",
    );
    client.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("through the setup read: a job that finished during a gap shows done after the snapshot-required refill", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const restore = jsonFetch({
    "/api/harnesses": {
      body: {
        harnesses: [
          {
            id: "codex",
            name: "Codex",
            required: false,
            bin: null,
            checks: [],
            commands: { install: "npm i -g codex", update: "npm i -g codex@latest", signin: "" },
            job: job("j1", "ok"),
          },
        ],
      },
    },
  });
  try {
    const client = connectEvents({ fetch: server.fetch, timers, refetch: () => Promise.resolve() });
    let jobs: Record<string, Job> = { codex: job("j1", "running") as Job };
    registerHarnessRefill(
      client,
      () => jobs,
      (_harnesses, reconcileJobs) => {
        jobs = reconcileJobs(jobs);
      },
    );
    const statuses = recorder();
    client.onStatus(statuses.listener);
    const body = server.respond();
    await statuses.next((s) => s.connection === "live");
    assert.equal(jobs.codex?.state, "running");
    body.push(frame("snapshot-required", { reason: "too-old" }));
    await statuses.next((s) => s.fresh);
    assert.equal(jobs.codex?.state, "ok", "the response's final state replaces running");
    client.close();
  } finally {
    restore();
  }
});

test("a durable coordinator.notice moves the cursor and replays after a reconnect (MET-438)", async () => {
  const server = fakeFetch();
  const timers = fakeTimers();
  const client = connectEvents({ fetch: server.fetch, timers });
  const statuses = recorder();
  client.onStatus(statuses.listener);
  const notice = (seq: number) => ({
    seq,
    v: 1,
    id: `n-${seq}`,
    at: "2026-12-06T10:00:00.000Z",
    type: "notice",
    issueKey: "MET-16",
    issueId: "issue-16",
    kind: "needs_input",
    reason: "QA failed 2 times",
    prLinks: [],
    nextStep: "Move it to Ready to retry",
  });
  const live = nextEvent(client, "coordinator.notice");
  const first = server.respond();
  first.push(frame("coordinator.notice", notice(1), "demo:7"));
  assert.deepEqual((await live).data, notice(1));
  first.end();
  await statuses.next((s) => s.connection === "reconnecting");
  const replayed = nextEvent(client, "coordinator.notice");
  const second = server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  assert.equal(server.requests[1]?.headers["last-event-id"], "demo:7");
  second.push(frame("coordinator.notice", notice(2), "demo:8"));
  assert.deepEqual((await replayed).data, notice(2));
  client.close();
});
