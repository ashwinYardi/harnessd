// Tests drive the client with a fake fetch stream, a fake timer source and a fake random
// source. Every wait resolves on an event or a status change, never on a sleep.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobView, LogLine, ServerEventType } from "@harnessd/shared";
import { connectEvents, type EventsStatus, sharedEvents } from "./events.ts";

const ENC = new TextEncoder();

/** Fails the test when the awaited event never comes, so a broken wait cannot hang the suite. */
function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the wait did not resolve in 2 s")), 2_000);
    }),
  ]).finally(() => clearTimeout(timer));
}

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
    requests.push({ url: String(url), headers });
    return new Promise<Response>((resolve, reject) => {
      waiting.push({ resolve, reject, signal: init?.signal ?? undefined });
      answer();
    });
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
      return deadline(
        new Promise<EventsStatus>((resolve) => {
          waiters.push({
            want: (s) => {
              if (!want(s)) return false;
              cursor = seen.indexOf(s) + 1;
              return true;
            },
            resolve,
          });
        }),
      );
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

const job = (id: string, state: JobView["state"]): JobView => ({
  id,
  harness: "codex",
  action: "install",
  command: "npm i -g codex",
  state,
  lines: [],
  startedAt: new Date(2026, 10, 29).toISOString(),
});

/** Waits for the next event of a type a subscriber sees, and subscribes at once. */
function nextEvent(
  client: ReturnType<typeof connectEvents>,
  type: ServerEventType,
): Promise<{ data: unknown }> {
  return deadline(
    new Promise((resolve) => {
      client.subscribe(type, (data) => resolve({ data }));
    }),
  );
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

test("snapshot-required asks the caller to refetch, and fresh returns when it completes", async () => {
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

  // The same refetch follows a reconnect, where the replay may not fill every read.
  body.end();
  const dropped = await statuses.next((s) => s.connection === "reconnecting");
  assert.equal(dropped.fresh, false, "a drop makes the data not fresh at once");
  server.respond();
  await timers.advance(timers.delays()[0] ?? 0);
  await statuses.next((s) => s.connection === "live");
  assert.deepEqual(reasons, ["snapshot-required", "reconnect"]);
  assert.equal(statuses.seen.at(-1)?.fresh, false, "still not fresh while the refetch runs");
  resolvers.shift()?.();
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
  await deadline(new Promise((r) => setImmediate(r)));
  await deadline(new Promise((r) => setImmediate(r)));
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
  await deadline(
    new Promise<void>((resolve) => {
      const check = () => {
        if (seen.length > 0) resolve();
        else setImmediate(check);
      };
      check();
    }),
  );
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
  await deadline(new Promise((r) => setImmediate(r)));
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
  await deadline(new Promise((r) => setImmediate(r)));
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
