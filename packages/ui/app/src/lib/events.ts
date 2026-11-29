// The one owner of the UI's event stream (D-024, MET-293). It opens GET /api/events over
// fetch with a streaming body, parses the SSE frames itself and hands each typed event of
// the shared ServerEvent union to its subscribers. A durable frame's `id:` is kept and sent
// back as Last-Event-ID, so a reconnect replays what it missed; when the daemon answers
// `snapshot-required` instead, the caller's refetch refills every read.
//
// Reconnects back off with full jitter: random(0, min(30 s, 1 s x 2^attempt)), reset by a
// good open. A watchdog aborts a stream that sends no frame or `: ping` for 45 s (three
// missed 15 s heartbeats) and lets the backoff take over. The status reports the transport
// (`connection`) and the data (`fresh`): fresh turns false at a drop or a snapshot-required
// and back to true when the refetch that fills the gap completes.
import type { ServerEventPayloads, ServerEventType } from "@harnessd/shared";

/** The transport's state: opening, open, or down and retrying. */
export type Connection = "connecting" | "live" | "reconnecting";

export interface EventsStatus {
  connection: Connection;
  /** False from a drop or a snapshot-required until the replay or refetch completes. */
  fresh: boolean;
}

/** The clock the backoff and the watchdog wait on. Real timers in the app. */
export interface Timers {
  set(handler: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface ConnectEventsOptions {
  /** Default "/api/events". */
  url?: string;
  fetch?: typeof fetch;
  timers?: Timers;
  /** Uniform sample in [0, 1) for the jittered backoff. Default Math.random. */
  random?: () => number;
  /** Reconnect when no frame or `: ping` arrives for this long. Default 45 s. */
  watchdogMs?: number;
  /**
   * Fills in what a drop or a snapshot-required lost: on a reconnect the reads the page
   * keeps itself, on a snapshot-required every read. Fresh waits for it to complete.
   */
  refetch?: (reason: "reconnect" | "snapshot-required") => Promise<unknown>;
}

export interface EventsClient {
  /** Hands each event of `type` to `handler`. Returns the function that unsubscribes. */
  subscribe<T extends ServerEventType>(
    type: T,
    handler: (data: ServerEventPayloads[T]) => void,
  ): () => void;
  /** Calls `listener` at once and on each status change. */
  onStatus(listener: (status: EventsStatus) => void): () => void;
  /** Stops the stream and every pending reconnect. A closed client is done for good. */
  close(): void;
}

/** Backoff waits 1 s x 2^attempt at most. */
const BACKOFF_BASE_MS = 1_000;
/** Backoff never waits longer than this. */
const BACKOFF_MAX_MS = 30_000;
/** The watchdog's silence bound: three of the daemon's 15 s heartbeats. */
const WATCHDOG_MS = 45_000;
/** One frame that never ends cannot be parsed: the stream is broken, so reconnect. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export function connectEvents(options: ConnectEventsOptions = {}): EventsClient {
  const url = options.url ?? "/api/events";
  const doFetch = options.fetch ?? fetch.bind(globalThis);
  const timers: Timers = options.timers ?? {
    set: (handler, ms) => setTimeout(handler, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const random = options.random ?? Math.random;
  const watchdogMs = options.watchdogMs ?? WATCHDOG_MS;
  const refetch = options.refetch;

  const handlers = new Map<ServerEventType, Set<(data: unknown) => void>>();
  const listeners = new Set<(status: EventsStatus) => void>();
  let status: EventsStatus = { connection: "connecting", fresh: true };
  let lastId: string | undefined;
  let attempt = 0;
  let opened = false;
  let closed = false;
  let backoff: unknown;
  let watchdog: unknown;
  let refetchRetry: unknown;
  let refetchAttempt = 0;
  let control: AbortController | undefined;

  const setStatus = (next: Partial<EventsStatus>): void => {
    status = { ...status, ...next };
    for (const listener of listeners) listener(status);
  };

  const armWatchdog = (): void => {
    timers.clear(watchdog);
    watchdog = timers.set(() => control?.abort(), watchdogMs);
  };

  // The reads a drop or a snapshot-required lost. A failed read is retried on the same
  // full-jitter backoff until it completes: the indicator must never promise a catch-up
  // that nothing is doing. A new refetch supersedes the retry waiting for an older one.
  const clearRefetchRetry = (): void => {
    timers.clear(refetchRetry);
    refetchRetry = undefined;
  };
  const runRefetch = (reason: "reconnect" | "snapshot-required"): void => {
    clearRefetchRetry();
    void Promise.resolve(refetch?.(reason)).then(
      () => {
        refetchAttempt = 0;
        if (!closed) setStatus({ fresh: true });
      },
      () => {
        if (closed) return;
        const delay = random() * Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** refetchAttempt);
        refetchAttempt += 1;
        refetchRetry = timers.set(() => {
          refetchRetry = undefined;
          runRefetch(reason);
        }, delay);
      },
    );
  };

  // The parser: frames are fields ended by a blank line, split by "\n\n".
  let buffer = "";
  const handleFrame = (raw: string): void => {
    // Any complete frame, `: ping` included, proves the transport lives.
    armWatchdog();
    let id: string | undefined;
    let event: string | undefined;
    let data: string | undefined;
    for (const line of raw.split("\n")) {
      if (line.startsWith(":") || line === "") continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "data") data = data === undefined ? value : `${data}\n${value}`;
    }
    if (data === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (id !== undefined) lastId = id;
    const type = (event ?? "message") as ServerEventType;
    for (const handler of handlers.get(type) ?? []) handler(parsed);
    if (type === "snapshot-required") {
      // The daemon refused the replay: the caller refills every read, and fresh returns
      // when that completes. A failed read is retried; it reports its own error.
      setStatus({ fresh: false });
      runRefetch("snapshot-required");
    }
  };

  const feed = (chunk: string): void => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      handleFrame(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
    }
    // A frame with no end in sight would grow without bound.
    if (buffer.length > MAX_FRAME_BYTES) control?.abort();
  };

  const schedule = (): void => {
    const delay = random() * Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    attempt += 1;
    backoff = timers.set(() => {
      backoff = undefined;
      void run();
    }, delay);
  };

  async function run(): Promise<void> {
    if (closed) return;
    control = new AbortController();
    try {
      const res = await doFetch(url, {
        headers: {
          accept: "text/event-stream",
          ...(lastId === undefined ? {} : { "last-event-id": lastId }),
        },
        signal: control.signal,
      });
      if (!res.ok || res.body === null) throw new Error(`the event stream answered ${res.status}`);
      attempt = 0;
      const firstOpen = !opened;
      opened = true;
      setStatus({ connection: "live" });
      armWatchdog();
      buffer = "";
      if (!firstOpen) {
        // What was missed while the stream was down is replayed here and read again now;
        // the reads run beside the replay, so neither holds the other back.
        setStatus({ fresh: false });
        runRefetch("reconnect");
        if (closed) return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        feed(decoder.decode(value, { stream: true }));
      }
      // The server closed the stream: a drop, the same as an error.
      throw new Error("the event stream closed");
    } catch {
      // The stream is over: its watchdog must not outlive it.
      timers.clear(watchdog);
      if (closed) return;
      setStatus({ connection: "reconnecting", fresh: false });
      schedule();
    }
  }

  void run();

  return {
    subscribe(type, handler) {
      let set = handlers.get(type);
      if (set === undefined) {
        set = new Set();
        handlers.set(type, set);
      }
      const on = handler as (data: unknown) => void;
      set.add(on);
      return () => {
        set.delete(on);
      };
    },
    onStatus(listener) {
      listeners.add(listener);
      listener(status);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closed = true;
      timers.clear(backoff);
      timers.clear(watchdog);
      clearRefetchRetry();
      control?.abort();
      handlers.clear();
      listeners.clear();
    },
  };
}

let shared: EventsClient | undefined;
let refetch: ConnectEventsOptions["refetch"] | undefined;

/**
 * The page's one client (D-024): every view subscribes to the same stream. It is made at the
 * first call, whichever view mounts first; the view that owns the reads (useHarnessd)
 * registers its `refetch` here before or after that, and the last one stands. Views that
 * only subscribe call it with no options.
 */
export function sharedEvents(options?: ConnectEventsOptions): EventsClient {
  if (options?.refetch !== undefined) refetch = options.refetch;
  shared ??= connectEvents({ ...options, refetch: (reason) => Promise.resolve(refetch?.(reason)) });
  return shared;
}
