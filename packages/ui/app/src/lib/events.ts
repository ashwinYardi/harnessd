// The one owner of the UI's event stream (D-024, MET-293). It opens GET /api/events over
// fetch with a streaming body, parses the SSE frames itself and hands each typed event of
// the shared ServerEvent union to its subscribers. A durable frame's `id:` is kept and sent
// back as Last-Event-ID, so a reconnect replays what it missed; when the daemon answers
// `snapshot-required` instead, the caller's refetch refills every read.
//
// Reconnects back off with full jitter: random(0, min(30 s, 1 s x 2^attempt)), reset by a
// good open. A watchdog aborts a stream that sends no frame or `: ping` for 45 s (three
// missed 15 s heartbeats) and lets the backoff take over. The status reports the transport
// (`connection`) and the data (`fresh`): fresh turns false at a drop or a snapshot-required,
// and back to true only when the daemon's ordered `caught-up` marker arrives — the state
// and any replay are then fully sent, and the frame is ordered through the same queue and
// backpressure as they are — or when the snapshot refill the daemon asked for has
// completed and every loader succeeded. A replayed or live frame proves nothing on its
// own: the replay has no end marker, and the heartbeat is skipped while the response is
// backed up, so a frame may always have another missed one behind it. Each connection has a
// generation, so a refill that outlives it never marks a newer one fresh; and the snapshot
// requirement is the client's, not the connection's: a second disconnect cancels the
// retry, so the requirement is carried to the next connection and the refill runs again
// there, until a full refill of every read succeeds.
import type { ServerEventPayloads, ServerEventType } from "@harnessd/shared";
import { eventsUrl, selectedProject } from "./projects.ts";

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
  /**
   * Registers a read the snapshot-required refill runs and waits for, such as the harness
   * page's job reconciliation. A failed read is retried with the refill. Returns the
   * function that unregisters it.
   */
  addRefetch(read: () => Promise<unknown>): () => void;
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
  const extraReads = new Set<() => Promise<unknown>>();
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
  // Each connection gets a generation, so a refill that outlives it is dropped instead of
  // marking a newer connection fresh.
  let generation = 0;
  let refillId = 0;
  // The client's, not the connection's: a snapshot-required turns the full refill into the
  // only path back to fresh, and the gap it names is not closed by connecting again — a
  // second disconnect cancels the retry, so the requirement is carried to the next
  // connection, where the refill runs again. Only a full refill that succeeds clears it.
  let snapshotRequired = false;

  const setStatus = (next: Partial<EventsStatus>): void => {
    status = { ...status, ...next };
    for (const listener of listeners) listener(status);
  };

  const armWatchdog = (): void => {
    timers.clear(watchdog);
    watchdog = timers.set(disconnect, watchdogMs);
  };

  // The reads a drop or a snapshot-required lost. A failed read is retried on the same
  // full-jitter backoff until it completes: the indicator must never promise a catch-up
  // that nothing is doing. A new refetch supersedes the retry waiting for an older one.
  const clearRefetchRetry = (): void => {
    timers.clear(refetchRetry);
    refetchRetry = undefined;
  };
  // The refill: the owner's reads, plus the reads a mounted view registered for a
  // snapshot-required, all of which must succeed before the data is fresh.
  const refill = (reason: "reconnect" | "snapshot-required"): Promise<unknown> => {
    if (reason === "reconnect") return Promise.resolve(refetch?.("reconnect"));
    return Promise.all([refetch?.("snapshot-required"), ...[...extraReads].map((read) => read())]);
  };
  const runRefetch = (reason: "reconnect" | "snapshot-required"): void => {
    clearRefetchRetry();
    const atConnection = generation;
    const id = ++refillId;
    const current = () => !closed && atConnection === generation && id === refillId;
    void refill(reason).then(
      () => {
        if (!current()) return;
        refetchAttempt = 0;
        // Only a snapshot refill for the current connection makes the data fresh: the
        // reconnect log read never does, and a stale refill result is dropped. Its success
        // is also what clears the carried snapshot requirement.
        if (reason !== "snapshot-required") return;
        snapshotRequired = false;
        setStatus({ fresh: true });
      },
      () => {
        if (!current()) return;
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
    // A comment or a bare id line carries no state: it only keeps the watchdog fed.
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
      // when that refill completes. The requirement is the client's until then — a drop
      // does not lift it, so the refill runs again on the next connection. A failed read
      // is retried; it reports its own error.
      snapshotRequired = true;
      setStatus({ fresh: false });
      runRefetch("snapshot-required");
      return;
    }
    if (type === "caught-up") {
      // The daemon's ordered end-of-catch-up marker: the state and any replay are fully
      // sent. This, or the snapshot refill, is the only path back to fresh — a replayed
      // or live frame never proves it, and a carried snapshot-required holds fresh down
      // until the refill it asked for has completed.
      if (!closed && !status.fresh && !snapshotRequired) setStatus({ fresh: true });
      return;
    }
    // Any other data frame keeps the watchdog armed and nothing more.
  };

  const feed = (chunk: string): void => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      handleFrame(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
    }
    // A frame with no end in sight would grow without bound.
    if (buffer.length > MAX_FRAME_BYTES) disconnect();
  };

  const schedule = (): void => {
    const delay = random() * Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    attempt += 1;
    backoff = timers.set(() => {
      backoff = undefined;
      void run();
    }, delay);
  };

  function disconnect(): void {
    if (closed) return;
    generation += 1;
    timers.clear(watchdog);
    clearRefetchRetry();
    refetchAttempt = 0;
    control?.abort();
    setStatus({ connection: "reconnecting", fresh: false });
    if (!closed) schedule();
  }

  async function run(): Promise<void> {
    if (closed) return;
    const request = new AbortController();
    control = request;
    // The watchdog guards the whole connect, not just the body: a request that stalls
    // before the headers must abort and take the reconnect path like any other drop.
    armWatchdog();
    try {
      const res = await doFetch(url, {
        headers: {
          accept: "text/event-stream",
          ...(lastId === undefined ? {} : { "last-event-id": lastId }),
        },
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      if (!res.ok || res.body === null) throw new Error(`the event stream answered ${res.status}`);
      attempt = 0;
      const firstOpen = !opened;
      opened = true;
      setStatus({ connection: "live" });
      armWatchdog();
      buffer = "";
      if (!firstOpen) {
        // What was missed while the stream was down is replayed here and read again now;
        // the reads run beside the replay, so neither holds the other back. The read never
        // marks fresh: the replay's frames, a live frame or a keepalive does. A snapshot
        // requirement carried over a disconnect runs the full refill again — the retry it
        // had died with the last connection, and only its success makes the data fresh.
        setStatus({ fresh: false });
        runRefetch(snapshotRequired ? "snapshot-required" : "reconnect");
        if (closed) return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (request.signal.aborted) return;
        if (done) break;
        feed(decoder.decode(value, { stream: true }));
      }
      // The server closed the stream: a drop, the same as an error.
      throw new Error("the event stream closed");
    } catch {
      if (!request.signal.aborted) disconnect();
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
    addRefetch(read) {
      extraReads.add(read);
      return () => {
        extraReads.delete(read);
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
let sharedUrl: string | undefined;
let refetch: ConnectEventsOptions["refetch"] | undefined;

/**
 * The page's one client (D-024): every view subscribes to the same stream. It is made at the
 * first call, whichever view mounts first; the view that owns the reads (useHarnessd)
 * registers its `refetch` here before or after that, and the last one stands. Views that
 * only subscribe call it with no options.
 */
export function sharedEvents(options?: ConnectEventsOptions): EventsClient {
  if (options?.refetch !== undefined) refetch = options.refetch;
  // One stream per Project (D-024, MET-410): the selected Project's, or /api/events for the
  // legacy loop. A Project change closes the old stream before the new one opens, so no
  // event of the old Project reaches a view of the new one.
  const url = options?.url ?? eventsUrl(selectedProject());
  if (shared !== undefined && sharedUrl !== url) {
    shared.close();
    shared = undefined;
  }
  sharedUrl = url;
  shared ??= connectEvents({
    ...options,
    url,
    refetch: (reason) => Promise.resolve(refetch?.(reason)),
  });
  return shared;
}
