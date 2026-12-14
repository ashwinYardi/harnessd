// The one event union the daemon pushes to the UI (D-024, MET-264). See docs/API.md.
//
// A durable event changes a log of what happened: it gets a bus seq, is kept for replay
// and is written as the SSE `id:`. An ephemeral event is state: a newer one replaces it,
// so it has no seq and is never replayed. A client gets the latest state first.

import type {
  CoordinatorAssistantItem,
  CoordinatorCompactionItem,
  CoordinatorReasoningItem,
  CoordinatorThreadsView,
  CoordinatorToolItem,
  CoordinatorTurnItem,
  CoordinatorUserItem,
  JobView,
  LoopView,
  PauseState,
  ProjectsView,
  RecheckEvent,
  StudioSnapshot,
} from "./api.ts";
import type {
  CoordinatorAnswerItem,
  CoordinatorAnswerProgressItem,
  CoordinatorNoticeItem,
  CoordinatorQuestionItem,
  CoordinatorStateView,
} from "./coordinator.ts";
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
  /** D-083: `reasoning` marks streamed reasoning text. Unset is reply text. */
  kind?: "reasoning";
  /** D-083: the reasoning block this delta belongs to. */
  id?: string;
}

/**
 * The running turn's token totals (D-083). Cached tokens are left out. Ephemeral: the latest
 * one is state, and it is never stored.
 */
export interface CoordinatorUsage {
  turnId: string;
  input: number;
  output: number;
}

/**
 * Live progress of a quiet subagent call (D-101). A live session emits it instead of ending
 * the turn while a subagent is still open, so the row can show its elapsed time. Ephemeral.
 */
export interface CoordinatorProgress {
  turnId: string;
  /** The subagent call's id, as the tool item stores it. */
  callId: string;
  tool: string;
  /** How long the call has run. */
  elapsedMs: number;
  /** How long the harness has sent nothing. */
  idleMs: number;
}

/** The payload each event type carries. Both the daemon and the UI type the stream from it. */
interface ServerEventData {
  pause: PauseState;
  board: BoardSnapshot;
  agents: AgentsSnapshot;
  studio: StudioSnapshot;
  loop: LoopView;
  log: LogLine;
  job: JobView;
  "snapshot-required": SnapshotRequired;
  "caught-up": CaughtUp;
  /** A user or final assistant message; the item carries its own turnId. */
  "coordinator.message": CoordinatorUserItem | CoordinatorAssistantItem;
  /** A tool call's start or settle. */
  "coordinator.tool": CoordinatorToolItem;
  /** One finished reasoning block (D-083). */
  "coordinator.reasoning": CoordinatorReasoningItem;
  /** A turn's started, ended, stopped or failed record. */
  "coordinator.turn": CoordinatorTurnItem;
  /** A summary that replaced earlier messages. */
  "coordinator.compaction": CoordinatorCompactionItem;
  /** Ephemeral streamed reply text. Never stored, never replayed. */
  "coordinator.delta": CoordinatorDelta;
  /** The running turn's input and output token totals (D-083). Never stored. */
  "coordinator.usage": CoordinatorUsage;
  /** A quiet subagent call's elapsed time (D-101). Never stored. */
  "coordinator.progress": CoordinatorProgress;
  /** A D-011 escalation the loop turned into a question card (MET-315). */
  "coordinator.question": CoordinatorQuestionItem;
  /** The owner's answer, from the chat or from Linear (MET-315). */
  "coordinator.answer": CoordinatorAnswerItem;
  "coordinator.answer_progress": CoordinatorAnswerProgressItem;
  /** One stop posted to the coordinator chat (D-095). Replays like a question. */
  "coordinator.notice": CoordinatorNoticeItem;
  /** The coordinator's live state, on each change (MET-315). */
  "coordinator.state": CoordinatorStateView;
  "coordinator.threads": CoordinatorThreadsView;
  /** One fact of a running harness Recheck, as it finishes (MET-399). Never stored. */
  recheck: RecheckEvent;
  /**
   * The Project list, as GET /api/projects answers it, after a Project is added while the
   * daemon runs (MET-409). Global: sent on the unscoped stream and every Project stream.
   */
  projects: ProjectsView;
}

export type ServerEventType = keyof ServerEventData;

export type ServerEventPayloads = {
  [T in ServerEventType]: ServerEventData[T] &
    (T extends `coordinator.${string}` ? { threadId?: string } : unknown);
};

/** One event of a given type, with its payload. */
export type ServerEventOf<T extends ServerEventType> = {
  type: T;
  data: ServerEventPayloads[T];
  /**
   * The Project the event belongs to (MET-407). Unset for a global event (pause, holds,
   * jobs, status) and on the old /api/events stream while there is one Project or none.
   */
  project?: string;
};

/** Everything the one GET /api/events stream can carry. */
export type ServerEvent = {
  [T in ServerEventType]: ServerEventOf<T>;
}[ServerEventType];

export type Durability = "durable" | "ephemeral";

/**
 * Which event types are durable, keyed by type. `log`, `job`, the stored coordinator chat
 * items and the question/answer items replay; the four state snapshots, streamed chat text
 * and the coordinator's live state do not, and neither do the control frames the bus sends
 * itself.
 */
export const SERVER_EVENT_DURABILITY = {
  pause: "ephemeral",
  board: "ephemeral",
  agents: "ephemeral",
  studio: "ephemeral",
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
  "coordinator.usage": "ephemeral",
  "coordinator.progress": "ephemeral",
  "coordinator.reasoning": "durable",
  "coordinator.question": "durable",
  "coordinator.answer": "durable",
  "coordinator.answer_progress": "durable",
  "coordinator.notice": "durable",
  "coordinator.state": "ephemeral",
  "coordinator.threads": "ephemeral",
  recheck: "ephemeral",
  projects: "ephemeral",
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
 * the agents, the board and the loop state, then the coordinator's live state. The bus
 * keeps each one's newest payload and sends it again on every connect, so a reconnect
 * shows the current state before the replay. Snapshot-required is ephemeral but not state.
 */
export const SNAPSHOT_EVENT_TYPES = [
  "pause",
  "agents",
  "board",
  "loop",
  "studio",
  "coordinator.state",
] as const;

export type SnapshotEventType = (typeof SNAPSHOT_EVENT_TYPES)[number];

export function isSnapshotEvent(type: ServerEventType): type is SnapshotEventType {
  return (SNAPSHOT_EVENT_TYPES as readonly ServerEventType[]).includes(type);
}
