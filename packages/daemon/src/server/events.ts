// The one publisher behind GET /api/events (D-024, MET-264). See docs/API.md.
//
// It owns the seq, the replay ring, the snapshot dedup and each subscriber's outbox: the
// router only frames what it sends. A durable event gets a seq, which goes out as the SSE
// `id:`, and is replayed to a client that reconnects with `Last-Event-ID`. An ephemeral
// event is state: the newest one replaces the old, so it has no seq and is never replayed.
// A fresh client gets the state first, then the events it missed, then live events.
//
// A reconnect with up to a thousand events replays only as fast as the response takes
// them: a write that reports backpressure stops the replay until the response drains, and
// live events wait behind it in the subscriber's queue. A client that lets that queue grow
// past QUEUE_SIZE is dropped, and its response is destroyed, so it can reconnect.
import { randomUUID } from "node:crypto";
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

/** Live frames a backed-up subscriber may hold before the bus drops it. Overridable in tests. */
export const QUEUE_SIZE = 256;

export interface EventBusOptions {
  /** Durable events kept for replay. Default RING_SIZE. */
  ringSize?: number;
  /** Live frames a backed-up subscriber may hold before it is dropped. Default QUEUE_SIZE. */
  queueSize?: number;
  /** Distinguishes this daemon process from the next. Default: a random UUID. */
  instanceId?: string;
}

/**
 * The SSE `id:` for a durable event: the daemon instance, then its seq. The instance part
 * lets a cursor from one daemon process be told apart from the next, whose seq restarts.
 */
export function formatEventId(instanceId: string, seq: number): string {
  return `${instanceId}:${seq}`;
}

/**
 * Where the bus writes one subscriber's frames: the SSE response and its drain signal.
 * `write` returns false when the response is backed up; the frame is still queued in it.
 */
export interface SendServerEvent {
  (event: ServerEvent, id?: string): boolean;
  /** Calls `listener` on the next drain. The returned function cancels it. */
  onDrain(listener: () => void): () => void;
  /** Disconnects a client the bus drops. */
  close(): void;
}

export interface EventBus {
  /** This process's id, the first part of every SSE id. */
  readonly instanceId: string;
  /** Live frames a backed-up subscriber may hold before it is dropped. */
  readonly queueSize: number;
  /** Open subscribers, for tests and diagnostics. */
  readonly subscriberCount: number;
  publish(event: ServerEvent): void;
  /**
   * Sends the current state, then what `lastEventId` missed (or snapshot-required), then
   * live events. Returns the function that stops the subscription.
   *
   * `connectState` adds frames a caller keeps for a first connect (the setup jobs). They
   * join the same ordered queue as the bus snapshots: they go after those frames and wait
   * for drain like any other, so a stalled snapshot holds them and a stalled one counts as
   * backpressure. Only a first connect passes it; a reconnect replays instead.
   */
  subscribe(
    lastEventId: string | undefined,
    send: SendServerEvent,
    connectState?: Iterable<ServerEvent>,
  ): () => void;
  /** Stops every subscription. Later publishes and subscribes do nothing. */
  close(): void;
}

interface RingEntry {
  seq: number;
  event: ServerEvent;
}

interface Frame {
  event: ServerEvent;
  id?: string;
}

interface Subscriber {
  send: SendServerEvent;
  /** The snapshots and any snapshot-required, which go before the replay. */
  initial: Frame[];
  /** Missing durable events, when this is a reconnect. */
  replay?: { entries: RingEntry[]; index: number } | undefined;
  /** Live events that arrived during the replay or while the response was backed up. */
  live: Frame[];
  blocked: boolean;
  /** True once the state and any replay are fully sent and `caught-up` went out. */
  caughtUp: boolean;
  offDrain?: (() => void) | undefined;
}

type ParsedEventId =
  | { kind: "current"; seq: number }
  | { kind: "invalid" }
  | { kind: "other-instance" };

/** Reads `<instanceId>:<seq>`. A missing colon, a bad seq or another instance is unusable. */
function parseEventId(instanceId: string, raw: string): ParsedEventId {
  const match = /^([^:]+):(\d+)$/.exec(raw);
  if (match === null) return { kind: "invalid" };
  if ((match[1] ?? "") !== instanceId) return { kind: "other-instance" };
  const seq = Number(match[2] ?? "");
  return Number.isSafeInteger(seq) ? { kind: "current", seq } : { kind: "invalid" };
}

function snapshotRequired(reason: SnapshotRequiredReason): ServerEvent {
  return { type: "snapshot-required", data: { reason } };
}

export function createEventBus(options: EventBusOptions = {}): EventBus {
  const ringSize = options.ringSize ?? RING_SIZE;
  const queueSize = options.queueSize ?? QUEUE_SIZE;
  const instanceId = options.instanceId ?? randomUUID();

  const ring: RingEntry[] = [];
  const subscribers = new Set<Subscriber>();
  // The newest payload of each state channel, and its JSON for dedup.
  const snapshots = new Map<SnapshotEventType, ServerEvent>();
  const snapshotJson = new Map<SnapshotEventType, string>();
  let seq = 0;
  let closed = false;

  function write(sub: Subscriber, next: Frame): boolean {
    const ok = sub.send(next.event, next.id);
    if (!ok) {
      // The transport buffered the frame but is full. Resume from the next frame on drain.
      sub.blocked = true;
      sub.offDrain?.();
      sub.offDrain = sub.send.onDrain(() => {
        sub.blocked = false;
        sub.offDrain = undefined;
        pump(sub);
      });
    }
    return ok;
  }

  /** Sends what is ready in order: snapshots, then replay, then caught-up, then live. */
  function pump(sub: Subscriber): void {
    if (closed || sub.blocked) return;
    while (sub.initial.length > 0) {
      const next = sub.initial.shift();
      if (next !== undefined && !write(sub, next)) return;
    }
    if (sub.replay !== undefined) {
      const { entries } = sub.replay;
      while (sub.replay !== undefined && sub.replay.index < entries.length) {
        const entry = entries[sub.replay.index];
        sub.replay.index += 1;
        if (
          entry !== undefined &&
          !write(sub, { event: entry.event, id: formatEventId(instanceId, entry.seq) })
        ) {
          return;
        }
      }
      sub.replay = undefined;
    }
    if (!sub.caughtUp) {
      // The state and any replay are fully delivered: say so in order, ahead of every
      // live event. The client's fresh state waits for this frame, not for a heartbeat,
      // which the response's 15 s tick skips while the response is backed up. It goes
      // through write, so backpressure orders it like any other frame.
      sub.caughtUp = true;
      if (!write(sub, { event: { type: "caught-up", data: {} } })) return;
    }
    while (sub.live.length > 0) {
      const next = sub.live.shift();
      if (next !== undefined && !write(sub, next)) return;
    }
  }

  /** Removes a client that fell too far behind, and destroys its response. */
  function drop(sub: Subscriber): void {
    subscribers.delete(sub);
    sub.offDrain?.();
    sub.offDrain = undefined;
    sub.send.close();
  }

  function deliver(sub: Subscriber, next: Frame): void {
    // Replay and state always go before live events, even when the response is backed up.
    if (sub.replay !== undefined || sub.initial.length > 0 || sub.blocked || sub.live.length > 0) {
      if (sub.live.length >= queueSize) {
        drop(sub);
        return;
      }
      sub.live.push(next);
      return;
    }
    write(sub, next);
  }

  function publish(event: ServerEvent): void {
    if (closed) return;
    if (!isDurable(event.type)) {
      // The bus's own control frames — snapshot-required and caught-up — are not state;
      // publishing one would make it state, so only pump writes them. Any other ephemeral
      // event (the chat's streamed delta) goes to live subscribers only and is never kept.
      if (!isSnapshotEvent(event.type)) {
        if (event.type === "snapshot-required" || event.type === "caught-up") return;
        for (const sub of subscribers) deliver(sub, { event });
        return;
      }
      const json = JSON.stringify(event.data);
      if (snapshotJson.get(event.type) === json) return;
      snapshotJson.set(event.type, json);
      snapshots.set(event.type, event);
      for (const sub of subscribers) deliver(sub, { event });
      return;
    }
    const entry: RingEntry = { seq: ++seq, event };
    ring.push(entry);
    if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
    const next: Frame = { event, id: formatEventId(instanceId, entry.seq) };
    for (const sub of subscribers) deliver(sub, next);
  }

  function subscribe(
    lastEventId: string | undefined,
    send: SendServerEvent,
    connectState?: Iterable<ServerEvent>,
  ): () => void {
    if (closed) return () => {};
    const sub: Subscriber = { send, initial: [], live: [], blocked: false, caughtUp: false };
    // The state first, in one order, before any replay or live event can overtake it.
    for (const type of SNAPSHOT_EVENT_TYPES) {
      const snapshot = snapshots.get(type);
      if (snapshot !== undefined) sub.initial.push({ event: snapshot });
    }
    // State the caller keeps itself, such as the setup jobs on a first connect. It goes
    // through the same queue and pump, so it waits for drain like every other frame.
    if (connectState !== undefined) {
      for (const event of connectState) sub.initial.push({ event });
    }
    if (lastEventId !== undefined) {
      const parsed = parseEventId(instanceId, lastEventId);
      const oldest = ring[0]?.seq ?? seq + 1;
      if (parsed.kind === "invalid") {
        sub.initial.push({ event: snapshotRequired("invalid-id") });
      } else if (parsed.kind === "other-instance") {
        sub.initial.push({ event: snapshotRequired("from-another-process") });
      } else if (parsed.seq > seq) {
        sub.initial.push({ event: snapshotRequired("from-another-process") });
      } else if (parsed.seq < oldest - 1) {
        sub.initial.push({ event: snapshotRequired("too-old") });
      } else {
        const start = ring.findIndex((entry) => entry.seq > parsed.seq);
        if (start !== -1) sub.replay = { entries: ring.slice(start), index: 0 };
      }
    }
    subscribers.add(sub);
    pump(sub);
    return () => {
      subscribers.delete(sub);
      sub.offDrain?.();
      sub.offDrain = undefined;
    };
  }

  function close(): void {
    closed = true;
    for (const sub of subscribers) sub.offDrain?.();
    subscribers.clear();
    snapshots.clear();
    snapshotJson.clear();
    ring.length = 0;
  }

  return {
    instanceId,
    queueSize,
    get subscriberCount() {
      return subscribers.size;
    },
    publish,
    subscribe,
    close,
  };
}
