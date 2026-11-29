// The one event union the daemon pushes to the UI (D-024, MET-264). See docs/API.md.
//
// A durable event changes a log of what happened: it gets a bus seq, is kept for replay
// and is written as the SSE `id:`. An ephemeral event is state: a newer one replaces it,
// so it has no seq and is never replayed. A client gets the latest state first.

import type {
  CoordinatorAssistantItem,
  CoordinatorCompactionItem,
  CoordinatorToolItem,
  CoordinatorTurnItem,
  CoordinatorUserItem,
  JobView,
  LoopView,
  PauseState,
} from "./api.ts";
import type { AgentsSnapshot, BoardSnapshot, LogLine } from "./ui.ts";

/** Why the daemon asks a client to refetch everything instead of replaying. */
export type SnapshotRequiredReason = "invalid-id" | "too-old" | "from-another-process";

/** Sent once on reconnect when the missing events are too old, or the id is not usable. */
export interface SnapshotRequired {
  reason: SnapshotRequiredReason;
}

/**
 * Sent once per connection after the state and any replay are fully delivered (MET-293
 * review): the ordered proof a client's fresh state waits for. The heartbeat cannot serve
 * that, because the daemon skips it while the response is backed up. Not state, never
 * replayed, and the bus refuses to publish it.
 */
export type CaughtUp = Record<string, never>;

/**
 * The coordinator chat (MET-309, D-074). Text is written as it streams, so a delta is
 * ephemeral: the durable assistant message at the turn's end is the record. Every tool
 * call, turn record and compaction is durable and replays after a reconnect.
 */
export interface CoordinatorDelta {
  turnId: string;
  text: string;
}

/** The payload each event type carries. Both the daemon and the UI type the stream from it. */
export interface ServerEventPayloads {
  pause: PauseState;
  board: BoardSnapshot;
  agents: AgentsSnapshot;
  loop: LoopView;
  log: LogLine;
  job: JobView;
  "snapshot-required": SnapshotRequired;
  "caught-up": CaughtUp;
  /** A user or final assistant message; the item carries its own turnId. */
  "coordinator.message": CoordinatorUserItem | CoordinatorAssistantItem;
  /** A tool call's start or settle. */
  "coordinator.tool": CoordinatorToolItem;
  /** A turn's started, ended, stopped or failed record. */
  "coordinator.turn": CoordinatorTurnItem;
  /** A summary that replaced earlier messages. */
  "coordinator.compaction": CoordinatorCompactionItem;
  /** Ephemeral streamed reply text. Never stored, never replayed. */
  "coordinator.delta": CoordinatorDelta;
}

export type ServerEventType = keyof ServerEventPayloads;

/** One event of a given type, with its payload. */
export type ServerEventOf<T extends ServerEventType> = {
  type: T;
  data: ServerEventPayloads[T];
};

/** Everything the one GET /api/events stream can carry. */
export type ServerEvent = {
  [T in ServerEventType]: ServerEventOf<T>;
}[ServerEventType];

export type Durability = "durable" | "ephemeral";

/**
 * Which event types are durable, keyed by type. `log`, `job` and the stored coordinator
 * chat items replay; the four state snapshots and streamed chat text do not, and neither
 * do the control frames the bus sends itself.
 */
export const SERVER_EVENT_DURABILITY = {
  pause: "ephemeral",
  board: "ephemeral",
  agents: "ephemeral",
  loop: "ephemeral",
  log: "durable",
  job: "durable",
  "snapshot-required": "ephemeral",
  "caught-up": "ephemeral",
  "coordinator.message": "durable",
  "coordinator.tool": "durable",
  "coordinator.turn": "durable",
  "coordinator.compaction": "durable",
  "coordinator.delta": "ephemeral",
} as const satisfies Record<ServerEventType, Durability>;

export type DurableEventType = {
  [T in ServerEventType]: (typeof SERVER_EVENT_DURABILITY)[T] extends "durable" ? T : never;
}[ServerEventType];

export type EphemeralEventType = Exclude<ServerEventType, DurableEventType>;

/** True when the bus numbers the event and keeps it for replay. */
export function isDurable(type: ServerEventType): boolean {
  return SERVER_EVENT_DURABILITY[type] === "durable";
}

/**
 * The state snapshots, in the order a new client gets them: the kill switch first, then
 * the agents, the board and the loop state. Snapshot-required is ephemeral but not state.
 */
export const SNAPSHOT_EVENT_TYPES = ["pause", "agents", "board", "loop"] as const;

export type SnapshotEventType = (typeof SNAPSHOT_EVENT_TYPES)[number];

export function isSnapshotEvent(type: ServerEventType): type is SnapshotEventType {
  return (SNAPSHOT_EVENT_TYPES as readonly ServerEventType[]).includes(type);
}
