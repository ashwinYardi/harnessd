// The one publisher behind GET /api/events (D-024, MET-264). See docs/API.md.
//
// It owns the seq, the replay ring and the snapshot dedup: the router only frames what it
// sends. A durable event gets a seq, which goes out as the SSE `id:`, and is replayed to a
// client that reconnects with `Last-Event-ID`. An ephemeral event is state: the newest one
// replaces the old, so it has no seq and is never replayed. A fresh client gets the state
// first, then the events it missed.
import {
  isDurable,
  isSnapshotEvent,
  type ServerEvent,
  SNAPSHOT_EVENT_TYPES,
  type SnapshotEventType,
  type SnapshotRequiredReason,
} from "@harnessd/shared";

/** Durable events kept for replay: twice the log buffer's 500-line capacity. */
export const RING_SIZE = 1_000;

/** Frames a backed-up response may hold before the stream ends it. Overridable in tests. */
export const QUEUE_SIZE = 256;

export interface EventBusOptions {
  /** Durable events kept for replay. Default RING_SIZE. */
  ringSize?: number;
  /**
   * Unsent frames an SSE response may hold before it is dropped. Default QUEUE_SIZE.
   * The bus only carries the bound: the stream measures it by `res.write` backpressure.
   */
  queueSize?: number;
  /** Default Date.now. The first durable seq is this value, as LogLine.seq is. */
  now?: () => number;
}

/** Sends one frame. `seq` is set on a durable event only. */
export type SendServerEvent = (event: ServerEvent, seq?: number) => void;

export interface EventBus {
  /** Unsent frames a subscriber may fall behind before its response is dropped. */
  readonly queueSize: number;
  publish(event: ServerEvent): void;
  /**
   * Sends the current state, then what `lastEventId` missed (or snapshot-required), then
   * live events. Returns the function that stops the subscription.
   */
  subscribe(lastEventId: string | undefined, send: SendServerEvent): () => void;
  /** Stops every subscription. Later publishes and subscribes do nothing. */
  close(): void;
}

interface RingEntry {
  seq: number;
  event: ServerEvent;
}

/** A Last-Event-ID header value that is a non-negative safe integer, else undefined. */
function parseLastEventId(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function createEventBus(options: EventBusOptions = {}): EventBus {
  const ringSize = options.ringSize ?? RING_SIZE;
  const queueSize = options.queueSize ?? QUEUE_SIZE;
  const now = options.now ?? Date.now;

  const ring: RingEntry[] = [];
  const subscribers = new Set<SendServerEvent>();
  // The newest payload of each state channel, and its JSON for dedup.
  const snapshots = new Map<SnapshotEventType, ServerEvent>();
  const snapshotJson = new Map<SnapshotEventType, string>();
  let seq = now() - 1;
  let closed = false;

  function sendSnapshotRequired(send: SendServerEvent, reason: SnapshotRequiredReason): void {
    send({ type: "snapshot-required", data: { reason } });
  }

  function publish(event: ServerEvent): void {
    if (closed) return;
    if (!isDurable(event.type)) {
      // snapshot-required is the bus's own control frame; publishing it would make it state.
      if (!isSnapshotEvent(event.type)) return;
      const json = JSON.stringify(event.data);
      if (snapshotJson.get(event.type) === json) return;
      snapshotJson.set(event.type, json);
      snapshots.set(event.type, event);
      for (const send of subscribers) send(event);
      return;
    }
    const entry: RingEntry = { seq: ++seq, event };
    ring.push(entry);
    if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
    for (const send of subscribers) send(event, entry.seq);
  }

  function subscribe(lastEventId: string | undefined, send: SendServerEvent): () => void {
    if (closed) return () => {};
    // The state first, in one order, before any replay or live event can overtake it.
    for (const type of SNAPSHOT_EVENT_TYPES) {
      const snapshot = snapshots.get(type);
      if (snapshot !== undefined) send(snapshot);
    }
    if (lastEventId !== undefined) {
      const last = parseLastEventId(lastEventId);
      const oldest = ring[0]?.seq ?? seq + 1;
      if (last === undefined) sendSnapshotRequired(send, "invalid-id");
      else if (last > seq) sendSnapshotRequired(send, "from-another-process");
      else if (last < oldest - 1) sendSnapshotRequired(send, "too-old");
      else for (const entry of ring) if (entry.seq > last) send(entry.event, entry.seq);
    }
    subscribers.add(send);
    return () => {
      subscribers.delete(send);
    };
  }

  function close(): void {
    closed = true;
    subscribers.clear();
    snapshots.clear();
    snapshotJson.clear();
    ring.length = 0;
  }

  return { queueSize, publish, subscribe, close };
}
