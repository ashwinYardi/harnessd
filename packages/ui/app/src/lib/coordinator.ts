// The coordinator chat's state (MET-313): a pure reducer over the shared item types
// (D-074). The thread is the durable items, merged by seq with duplicates dropped; the
// streamed reply is a live buffer that never lands in the thread; tool calls group by
// callId with the latest status winning; the owner's own sends are pending until their
// durable echo confirms them. Question cards and their answers (MET-315) and the live
// state hook live here too; the reducer itself stays pure. No network and no React in
// the reducer, so both the view and the detail-pane panel run the same state and its
// tests cover both.
import type {
  CoordinatorAnswerItem,
  CoordinatorAnswerProgressItem,
  CoordinatorDelta,
  CoordinatorItem,
  CoordinatorMessageAccepted,
  CoordinatorMessageDelivery,
  CoordinatorNoticeItem,
  CoordinatorQuestionItem,
  CoordinatorStateLine,
  CoordinatorStateView,
  CoordinatorThread,
  CoordinatorThreadCreateRequest,
  CoordinatorThreadRenameRequest,
  CoordinatorThreadsView,
  CoordinatorToolItem,
  CoordinatorTurnItem,
  CoordinatorUsage,
  CoordinatorWorkingKind,
  TodoItem,
  ToolCallStatus,
  ToolKind,
} from "@harnessd/shared";
import { request } from "../api.ts";
import { projectPath } from "./projects.ts";

/** How long a sent message may wait for its echo before the bubble fails (a UI constant). */
export const PENDING_TIMEOUT_MS = 10_000;

/** Why a pending message failed: the route's code when there is one, its message always. */
export interface PendingError {
  code?: string;
  message: string;
}

/** The owner's own send, until the thread's user item confirms it. */
export interface PendingMessage {
  /** The client's idempotencyKey: a retry sends the same text with the same key. */
  key: string;
  text: string;
  /** Clock time of the latest send, for the 10 s wait. */
  sentAt: number;
  state: "pending" | "failed";
  /** The turn the 202 named, when it answered. */
  turnId?: string;
  /** The accepted message's id and seq, when the 202 answered (review R1). */
  messageId?: string;
  seq?: number;
  error?: PendingError;
}

/** The owner's answer to one question card, until the route's 200 confirms it (MET-315). */
export interface PendingAnswer {
  /** The question item's id. */
  questionId: string;
  /** The picked option, when the owner answered with a button. */
  option?: string;
  /** The free text, when the owner typed it. */
  answer?: string;
  /** The client's idempotencyKey: a retry sends the same answer with the same key. */
  key: string;
  sentAt: number;
  state: "pending" | "failed";
  error?: PendingError;
}

/** The chat's whole state: durable items, live buffers, turn records and pending sends. */
export interface ThreadState {
  /** Durable items in seq order, one copy each. */
  items: readonly CoordinatorItem[];
  /** The highest applied seq, for GET /api/coordinator/messages?after=<seq>. */
  lastSeq: number;
  /** Each turn's streamed text so far. Ephemeral: never stored, never replayed. */
  buffers: ReadonlyMap<string, string>;
  /** Each turn's latest record. */
  turns: ReadonlyMap<string, CoordinatorTurnItem>;
  /** Turns that already have their durable assistant message. */
  assistantTurns: ReadonlySet<string>;
  pending: readonly PendingMessage[];
  /**
   * The pending key each confirmed echo keeps: a user item that confirms a send renders
   * under the send's idempotencyKey, so the bubble the owner watched send is the same
   * element and its entrance does not replay (motion review, MET-313).
   */
  echoKeys: ReadonlyMap<string, string>;
  /** Each question's answer item, by question id (MET-315). */
  answers: ReadonlyMap<string, CoordinatorAnswerItem>;
  /** The owner's answers still waiting for the route's 200, oldest first. */
  pendingAnswers: readonly PendingAnswer[];
  /**
   * Each turn's reasoning blocks still streaming, oldest first (D-083). Ephemeral: the
   * finished block arrives as a durable reasoning item and retires the oldest one.
   */
  reasoningBlocks: ReadonlyMap<string, readonly StreamingReasoning[]>;
  /** Each turn's latest token totals, input and output only (D-083). Never stored. */
  usage: ReadonlyMap<string, TurnUsage>;
}

/** One reasoning block that is still streaming. */
export interface StreamingReasoning {
  id: string;
  text: string;
}

/** A running turn's token totals, cached tokens left out. */
export interface TurnUsage {
  input: number;
  output: number;
}

export function newThreadState(): ThreadState {
  return {
    items: [],
    lastSeq: 0,
    buffers: new Map(),
    turns: new Map(),
    assistantTurns: new Set(),
    pending: [],
    echoKeys: new Map(),
    answers: new Map(),
    pendingAnswers: [],
    reasoningBlocks: new Map(),
    usage: new Map(),
  };
}

const TERMINAL_TURN: ReadonlySet<CoordinatorTurnItem["state"]> = new Set([
  "ended",
  "stopped",
  "failed",
]);

export const turnEnded = (turn: CoordinatorTurnItem | undefined): boolean =>
  turn !== undefined && TERMINAL_TURN.has(turn.state);

/**
 * Merges durable items (a GET answer, a replayed event, a live event) into the state: seq
 * order, one copy each, the highest applied seq kept. A user item confirms the pending
 * send it echoes — by the 202's message id first, then the 202's turn id, then the text —
 * and an assistant item retires its turn's buffer. Turn records keep the highest seq, so
 * an older record from an in-flight read never backs out a newer one from the stream.
 */
export function mergeItems(
  state: ThreadState,
  items: readonly CoordinatorItem[],
  options: { history?: boolean } = {},
): ThreadState {
  // One copy per id, not a seq gate: a live event can land before the GET answer that
  // fills the seqs below it, so anything unknown merges whatever its seq is.
  const known = new Set(state.items.map((item) => item.id));
  const fresh = items.filter((item) => !known.has(item.id)).sort((a, b) => a.seq - b.seq);
  if (fresh.length === 0) return state;
  // The thread stays in seq order even when a merge lands below items it already has.
  const nextItems = [...state.items, ...fresh].sort((a, b) => a.seq - b.seq);
  const turns = new Map(state.turns);
  const assistantTurns = new Set(state.assistantTurns);
  const buffers = new Map(state.buffers);
  const echoKeys = new Map(state.echoKeys);
  const answers = new Map(state.answers);
  const reasoningBlocks = new Map(state.reasoningBlocks);
  const usage = new Map(state.usage);
  let pending = state.pending;
  let pendingAnswers = state.pendingAnswers;
  for (const item of fresh) {
    switch (item.type) {
      case "turn": {
        // The record with the highest seq is the truth (review R2): an older 'started'
        // from an in-flight GET must never replace a newer terminal record the stream
        // already delivered, or Stop, the live ring and the tool spinners go stale.
        const kept = turns.get(item.turnId);
        if (kept === undefined || item.seq > kept.seq) turns.set(item.turnId, item);
        // A turn that ends with no assistant item drops its buffer: nothing was said.
        if (TERMINAL_TURN.has(item.state) && !assistantTurns.has(item.turnId)) {
          buffers.delete(item.turnId);
        }
        // A turn that ended streams no more reasoning, and its totals are no longer live.
        if (TERMINAL_TURN.has(item.state)) {
          reasoningBlocks.delete(item.turnId);
          usage.delete(item.turnId);
        }
        break;
      }
      case "reasoning": {
        // The finished block retires the oldest block still streaming for its turn.
        const streaming = reasoningBlocks.get(item.turnId);
        if (streaming !== undefined) {
          if (streaming.length <= 1) reasoningBlocks.delete(item.turnId);
          else reasoningBlocks.set(item.turnId, streaming.slice(1));
        }
        break;
      }
      case "assistant": {
        assistantTurns.add(item.turnId);
        // The durable reply replaces the live buffer as the record.
        buffers.delete(item.turnId);
        break;
      }
      case "user": {
        // The echo confirms the send it belongs to (review R1): by the 202's message id
        // first, then the 202's turn id — the 202 sets both, and the turn's user item
        // carries the same turn id — then the text for a send whose 202 never answered.
        // A failed send matches too: its message may be durable though the answer was
        // lost, and the retry's cached 202 confirms it (markAccepted).
        const matched = pending.find((p) => {
          // A steered message shares its turn id with the turn's other messages (D-107),
          // so a send the 202 named is matched by its message id alone.
          if (p.messageId !== undefined) return p.messageId === item.id;
          if (p.turnId !== undefined) return p.turnId === item.turnId;
          // An older segment from Show earlier never confirms by text (review R2): the
          // owner may have sent the same words before, and a send still waiting for its
          // 202 must keep its bubble for a failure and its Retry.
          return options.history !== true && p.state === "pending" && p.text === item.text;
        });
        if (matched !== undefined) {
          // The echo keeps the send's key, so the bubble is one element end to end.
          echoKeys.set(item.id, matched.key);
          pending = pending.filter((p) => p !== matched);
        }
        break;
      }
      default:
        break;
    }
  }
  // The answer items retire their question's pending send and the card collapses; the
  // question items themselves carry no other state change.
  for (const item of fresh) {
    if (item.type === "answer") {
      answers.set(item.questionId, item);
      pendingAnswers = pendingAnswers.filter((entry) => entry.questionId !== item.questionId);
    }
  }
  return {
    ...state,
    items: nextItems,
    lastSeq: Math.max(state.lastSeq, fresh[fresh.length - 1]?.seq ?? state.lastSeq),
    turns,
    assistantTurns,
    buffers,
    echoKeys,
    answers,
    pending,
    pendingAnswers,
    reasoningBlocks,
    usage,
  };
}

/**
 * Adds one streamed piece to its turn's live buffer. A delta never lands in the thread:
 * the durable assistant message at the turn's end is the record. A delta for a turn that
 * already has its reply, or whose record has ended, is dropped.
 */
export function applyDelta(state: ThreadState, delta: CoordinatorDelta): ThreadState {
  if (delta.kind === "reasoning") return applyReasoningDelta(state, delta);
  if (state.assistantTurns.has(delta.turnId)) return state;
  if (turnEnded(state.turns.get(delta.turnId))) return state;
  const previous = state.buffers.get(delta.turnId) ?? "";
  const buffers = new Map(state.buffers);
  buffers.set(delta.turnId, previous + delta.text);
  return { ...state, buffers };
}

/** A streamed piece of one reasoning block (D-083): it lands in that block's live buffer. */
function applyReasoningDelta(state: ThreadState, delta: CoordinatorDelta): ThreadState {
  if (turnEnded(state.turns.get(delta.turnId))) return state;
  const id = delta.id ?? "0";
  const blocks = state.reasoningBlocks.get(delta.turnId) ?? [];
  const at = blocks.findIndex((block) => block.id === id);
  const next =
    at === -1
      ? [...blocks, { id, text: delta.text }]
      : blocks.map((block, i) => (i === at ? { ...block, text: block.text + delta.text } : block));
  return { ...state, reasoningBlocks: new Map(state.reasoningBlocks).set(delta.turnId, next) };
}

/** The running turn's token totals (D-083): the latest event wins. A turn that ended drops it. */
export function applyUsage(state: ThreadState, usage: CoordinatorUsage): ThreadState {
  if (turnEnded(state.turns.get(usage.turnId))) return state;
  return {
    ...state,
    usage: new Map(state.usage).set(usage.turnId, { input: usage.input, output: usage.output }),
  };
}

export function addPending(
  state: ThreadState,
  input: { text: string; key: string; at: number },
): ThreadState {
  return {
    ...state,
    pending: [
      ...state.pending,
      { key: input.key, text: input.text, sentAt: input.at, state: "pending" },
    ],
  };
}

/** The 202 answered: the send has its message, turn and first seq, still waiting for the
 *  durable echo — unless that echo is already in the thread (a retry's cached 202 after a
 *  GET loaded the message, review R1): then the send is done and leaves the list. */
export function markAccepted(
  state: ThreadState,
  key: string,
  accepted: CoordinatorMessageAccepted,
): ThreadState {
  // A retry binds its failed entry too: the cached 202 is the same send's answer.
  const pending = state.pending.map((p) =>
    p.key === key
      ? { ...p, turnId: accepted.turnId, messageId: accepted.messageId, seq: accepted.seq }
      : p,
  );
  const echoed = pending.find((p) => p.key === key && p.messageId !== undefined);
  if (echoed !== undefined && state.items.some((item) => item.id === echoed.messageId)) {
    // The message is durable and no echo event is coming: the send is confirmed.
    return {
      ...state,
      echoKeys: new Map(state.echoKeys).set(accepted.messageId, key),
      pending: pending.filter((p) => p !== echoed),
    };
  }
  return { ...state, pending };
}

export function failPending(state: ThreadState, key: string, error: PendingError): ThreadState {
  return {
    ...state,
    pending: state.pending.map((p) =>
      p.key === key && p.state === "pending" ? { ...p, state: "failed", error } : p,
    ),
  };
}

/** No echo arrived within PENDING_TIMEOUT_MS: the bubble fails with no route code. */
export function expirePending(state: ThreadState, key: string): ThreadState {
  return failPending(state, key, {
    message: "The coordinator did not take the message. Check the connection and retry.",
  });
}

/** Retry: the same text goes out again with the same idempotencyKey, from the clock now. */
export function retryPending(state: ThreadState, key: string, at: number): ThreadState {
  return {
    ...state,
    pending: state.pending.map((p) => {
      if (p.key !== key || p.state !== "failed") return p;
      const { error: _drop, ...rest } = p;
      return { ...rest, state: "pending" as const, sentAt: at };
    }),
  };
}

// --- question answers (MET-315) -------------------------------------------

/** The card shows the answer at once: pending first, error with a retry on a failure.
 *  One pending answer per card: a new submit or retry replaces the older entry, so the
 *  card renders the newest in-flight answer and a retry resends it, not a stale one. */
export function addPendingAnswer(
  state: ThreadState,
  input: { questionId: string; option?: string; answer?: string; key: string; at: number },
): ThreadState {
  return {
    ...state,
    pendingAnswers: [
      ...state.pendingAnswers.filter((entry) => entry.questionId !== input.questionId),
      {
        questionId: input.questionId,
        ...(input.option === undefined ? {} : { option: input.option }),
        ...(input.answer === undefined ? {} : { answer: input.answer }),
        key: input.key,
        sentAt: input.at,
        state: "pending",
      },
    ],
  };
}

/** The route's 200 carried the answer item: merge it and retire the pending send. */
export function mergeAnswerItem(state: ThreadState, item: CoordinatorAnswerItem): ThreadState {
  if (state.answers.has(item.questionId)) return state;
  return mergeItems(state, [item]);
}

export function failPendingAnswer(
  state: ThreadState,
  questionId: string,
  error: PendingError,
): ThreadState {
  return {
    ...state,
    pendingAnswers: state.pendingAnswers.map((entry) =>
      entry.questionId === questionId && entry.state === "pending"
        ? { ...entry, state: "failed", error }
        : entry,
    ),
  };
}

/** No answer arrived within PENDING_TIMEOUT_MS: the card fails with no route code. */
export function expirePendingAnswer(state: ThreadState, questionId: string): ThreadState {
  return failPendingAnswer(state, questionId, {
    message: "The answer did not send. Check the connection and retry.",
  });
}

/** Retry: the same answer goes out again with the same idempotencyKey. */
export function retryPendingAnswer(
  state: ThreadState,
  questionId: string,
  at: number,
): ThreadState {
  return {
    ...state,
    pendingAnswers: state.pendingAnswers.map((entry) => {
      if (entry.questionId !== questionId || entry.state !== "failed") return entry;
      const { error: _drop, ...rest } = entry;
      return { ...rest, state: "pending" as const, sentAt: at };
    }),
  };
}

/** The turn that is running right now, for the composer's Stop and the header's ring. */
export function runningTurn(state: ThreadState): string | undefined {
  for (const [turnId, turn] of state.turns) {
    if (turn.state === "started") return turnId;
  }
  return undefined;
}

/**
 * Every accepted send still waiting for its durable echo, oldest first (review R1): a
 * timed-out entry keeps its binding and reconciles from history too, so a stuck older
 * entry never blocks a later one. One history read from the oldest seq returns every
 * later accepted message as well.
 */
export function unconfirmedAccepted(state: ThreadState): readonly PendingMessage[] {
  return state.pending
    .filter((p) => p.messageId !== undefined && p.seq !== undefined)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** One thing the thread renders, in thread order. `key` is stable for React. */
export type ChatEntry =
  | {
      kind: "message";
      key: string;
      role: "user" | "assistant";
      text: string;
      at: string;
      /** D-107, MET-1055: an owner message sent during a turn, still queued or steered. */
      delivery?: CoordinatorMessageDelivery;
    }
  | {
      kind: "tool";
      key: string;
      callId: string;
      tool: string;
      args: unknown;
      status: ToolCallStatus;
      result?: string;
      turnId: string;
      /** True only while the call runs in a turn with no end record. */
      live: boolean;
      /** D-083: what the call did. A missing kind is `other`, and the old summary shows. */
      toolKind: ToolKind;
      /** D-083: a verb and a target. Missing on old history. */
      label?: string;
      todos?: TodoItem[];
      /** The call id of the subagent this call runs under. */
      parentId?: string;
      /** The thread order of the call's first item, for step order. */
      seq: number;
      /** When the call's first item was written, and its settle item when it settled. */
      startedAt: string;
      endedAt?: string;
    }
  | {
      /** One reasoning block, finished (durable) or still streaming (D-083). */
      kind: "reasoning";
      key: string;
      turnId: string;
      seq: number;
      text: string;
      headline?: string;
      streaming: boolean;
    }
  | { kind: "compaction"; key: string; summary: string }
  | { kind: "streaming"; key: string; turnId: string; text: string }
  | { kind: "pending"; key: string; message: PendingMessage }
  | {
      kind: "question";
      key: string;
      question: CoordinatorQuestionItem;
      /** The durable answer, when one arrived. */
      answer?: CoordinatorAnswerItem;
      progress?: CoordinatorAnswerProgressItem;
      /** The owner's answer still waiting for the route's 200, or its failure. */
      pending?: PendingAnswer;
    }
  | {
      /** One stop the loop posted to the chat (D-095, MET-438). */
      kind: "notice";
      key: string;
      notice: CoordinatorNoticeItem;
    };

/** The running call whose turn has an end record reads as interrupted, never spinning. */
const shownStatus = (item: CoordinatorToolItem, ended: boolean): ToolCallStatus =>
  item.status === "running" && ended ? "interrupted" : item.status;

/**
 * The render list: durable items in seq order, tools collapsed to one card per callId with
 * the latest status, then the live streaming buffer, then the pending sends. The compaction
 * divider sits at its seq position; the replaced items stay visible above it.
 */
export function threadView(state: ThreadState): ChatEntry[] {
  return [...durableView(state), ...liveView(state)];
}

/**
 * The mark each owner message shows (D-107, MET-1055), by item id. A message that started
 * its own turn shows none, though the daemon stamps it `steered`: only a message whose turn
 * already had an item before it was steered into a running turn. A queued message shows its
 * mark until its turn has a later turn record: the queued turn started, or (OpenCode, which
 * queues inside the running turn) that turn ended. An old item has no delivery and no mark.
 */
export function deliveryMarks(
  items: readonly CoordinatorItem[],
): Map<string, CoordinatorMessageDelivery> {
  const first = new Map<string, number>();
  const lastTurn = new Map<string, number>();
  for (const item of items) {
    if (item.type !== "user" && item.type !== "turn") continue;
    const seen = first.get(item.turnId);
    if (seen === undefined || item.seq < seen) first.set(item.turnId, item.seq);
    if (item.type === "turn" && item.seq > (lastTurn.get(item.turnId) ?? 0)) {
      lastTurn.set(item.turnId, item.seq);
    }
  }
  const marks = new Map<string, CoordinatorMessageDelivery>();
  for (const item of items) {
    if (item.type !== "user" || item.delivery === undefined) continue;
    if (item.delivery === "steered") {
      if ((first.get(item.turnId) ?? item.seq) < item.seq) marks.set(item.id, "steered");
    } else if ((lastTurn.get(item.turnId) ?? 0) < item.seq) {
      marks.set(item.id, "queued");
    }
  }
  return marks;
}

/**
 * The stored part of the render list (MET-1025): it reads only the items, the turn records,
 * the echo keys and the answers, so a streamed delta, which changes none of them, leaves
 * a memo of it intact.
 */
export function durableView(
  state: Pick<ThreadState, "items" | "turns" | "echoKeys" | "answers" | "pendingAnswers">,
): ChatEntry[] {
  const out: ChatEntry[] = [];
  const toolAt = new Map<string, number>();
  const answerProgress = new Map<string, CoordinatorAnswerProgressItem>();
  for (const item of state.items) {
    if (item.type === "answer_progress") answerProgress.set(item.questionId, item);
  }
  const marks = deliveryMarks(state.items);
  for (const item of state.items) {
    switch (item.type) {
      case "user": {
        const mark = marks.get(item.id);
        out.push({
          kind: "message",
          // A confirmed echo keeps its send's key; a fresh read takes the item's own.
          key: state.echoKeys.get(item.id) ?? item.id,
          role: "user",
          text: item.text,
          at: item.at,
          ...(mark === undefined ? {} : { delivery: mark }),
        });
        break;
      }
      case "assistant":
        out.push({
          kind: "message",
          // Keyed by turn: the streamed buffer hands this element its text in place, so
          // the reply the owner watched stream never re-animates (motion review).
          key: `turn-${item.turnId}`,
          role: "assistant",
          text: item.text,
          at: item.at,
        });
        break;
      case "compaction":
        out.push({ kind: "compaction", key: item.id, summary: item.summary });
        break;
      case "tool": {
        // One card per call, scoped to its turn: a harness may reuse a call id across
        // turns (QA C1), and two calls with the same id in different turns are two calls.
        const groupKey = `${item.turnId}:${item.callId}`;
        const ended = turnEnded(state.turns.get(item.turnId));
        const existing = toolAt.get(groupKey);
        const first = existing === undefined ? undefined : out[existing];
        const firstTool = first?.kind === "tool" ? first : undefined;
        const entry: ChatEntry = {
          kind: "tool",
          key: groupKey,
          callId: item.callId,
          tool: item.tool,
          args: item.args,
          status: shownStatus(item, ended),
          ...(item.result === undefined ? {} : { result: item.result }),
          turnId: item.turnId,
          live: item.status === "running" && !ended,
          toolKind: item.kind ?? "other",
          ...(item.label === undefined ? {} : { label: item.label }),
          ...(item.todos === undefined ? {} : { todos: item.todos }),
          ...(item.parentId === undefined ? {} : { parentId: item.parentId }),
          seq: firstTool?.seq ?? item.seq,
          startedAt: firstTool?.startedAt ?? item.at,
          ...(item.status === "running" ? {} : { endedAt: item.at }),
        };
        if (existing === undefined) {
          toolAt.set(groupKey, out.length);
          out.push(entry);
        } else {
          // A later item for the same call replaces the card's content in place.
          out[existing] = entry;
        }
        break;
      }
      case "reasoning":
        out.push({
          kind: "reasoning",
          key: item.id,
          turnId: item.turnId,
          seq: item.seq,
          text: item.text,
          ...(item.headline === undefined ? {} : { headline: item.headline }),
          streaming: false,
        });
        break;
      case "turn":
        break;
      case "question": {
        const pending = state.pendingAnswers.find(
          (entry) => entry.questionId === item.id && state.answers.get(item.id) === undefined,
        );
        const progress = answerProgress.get(item.id);
        out.push({
          kind: "question",
          key: item.id,
          question: item,
          ...(state.answers.get(item.id) === undefined
            ? {}
            : { answer: state.answers.get(item.id) as CoordinatorAnswerItem }),
          ...(pending === undefined ? {} : { pending }),
          ...(progress === undefined ? {} : { progress }),
        });
        break;
      }
      case "notice":
        out.push({ kind: "notice", key: item.id, notice: item });
        break;
      case "answer_progress":
      case "answer":
        // The answer renders inside its question's card.
        break;
    }
  }
  return out;
}

/** The live tail of the render list: streaming reasoning, the streamed reply, pending sends. */
export function liveView(
  state: Pick<ThreadState, "turns" | "reasoningBlocks" | "buffers" | "assistantTurns" | "pending">,
): ChatEntry[] {
  const out: ChatEntry[] = [];
  // Reasoning still streaming sits after the turn's finished steps, before its reply.
  for (const [turnId, blocks] of state.reasoningBlocks) {
    if (turnEnded(state.turns.get(turnId))) continue;
    for (const block of blocks) {
      out.push({
        kind: "reasoning",
        key: `reasoning-live-${turnId}-${block.id}`,
        turnId,
        seq: Number.MAX_SAFE_INTEGER,
        text: block.text,
        streaming: true,
      });
    }
  }
  for (const [turnId, text] of state.buffers) {
    if (!state.assistantTurns.has(turnId) && !turnEnded(state.turns.get(turnId))) {
      // Same key as the durable reply it becomes: one element, one entrance.
      out.push({ kind: "streaming", key: `turn-${turnId}`, turnId, text });
    }
  }
  for (const message of state.pending) {
    // The send's own key: the confirmed echo keeps it, so the bubble is one element.
    out.push({ kind: "pending", key: message.key, message });
  }
  return out;
}

/** The error text a failed bubble shows: the code's own line when known, the route's otherwise. */
export function pendingErrorText(error: PendingError | undefined): string {
  if (error === undefined) return "The message did not send.";
  switch (error.code) {
    case "busy":
      return "A turn is already running. Retry when it ends.";
    case "no_harness":
      return "No harness can run the coordinator chat. Check the coordinator's harness on the Team view.";
    case "harness_unsupported":
      return "The coordinator chat cannot run on this harness. Pick Claude Code on the Team view.";
    case "ctl_unavailable":
      return "The coordinator chat's harnessd ctl command is unavailable.";
    case "setup_incomplete":
      return "Finish setup in Settings, then send again.";
    case "idempotency_conflict":
      return "This message is already in the thread.";
    default:
      return error.message;
  }
}

/** The error text a failed question answer shows (MET-315). */
export function answerErrorText(error: PendingError | undefined): string {
  if (error === undefined) return "The answer did not send.";
  switch (error.code) {
    case "already_answered":
      return "That question already has an answer. Reload the chat.";
    case "resolved":
      return "The issue is no longer in Needs input. Reload the chat.";
    case "setup_incomplete":
      return "Finish setup in Settings, then answer again.";
    case "linear_error":
      return "Linear refused the writes. Check the connection and retry.";
    case "idempotency_conflict":
      return "This answer is already in the thread.";
    case "invalid_body":
      return error.message;
    default:
      return error.message;
  }
}

// --- the coordinator's live state (MET-315) --------------------------------

/** The one line a state reads as: the sidebar's and Team card's label. */
export function coordinatorStateText(view: CoordinatorStateView | undefined): string {
  if (view === undefined || view.state === undefined) return "Idle";
  switch (view.state) {
    case "idle":
      return "Idle";
    case "polling":
      return "Polling Linear";
    case "chatting":
      return "Chatting";
    case "working":
      return view.kind === undefined
        ? "Working"
        : `${kindText(view.kind)}${view.issueKey === undefined ? "" : ` ${view.issueKey}`}`;
    case "waiting":
      return `Waiting on you (${view.openCount})`;
  }
}

function kindText(kind: CoordinatorWorkingKind): string {
  switch (kind) {
    case "grilling":
      return "Grilling";
    case "planning":
      return "Planning";
    case "deciding a review":
      return "Deciding a review";
    case "triaging":
      return "Triaging";
  }
}

/** The second line under `waiting on you`, when another state also holds (MET-315). */
export function coordinatorAlsoText(view: CoordinatorStateView | undefined): string | undefined {
  if (view === undefined || view.state !== "waiting" || view.also === undefined) return undefined;
  const line: CoordinatorStateLine = view.also;
  return coordinatorStateText({ ...line, openCount: 0 });
}

// --- the open-question link (MET-315) --------------------------------------

/** The window signal a 'waiting on you' link sends; the chat scrolls to the card. */
export const QUESTION_FOCUS_EVENT = "harnessd:focus-question";

let pendingQuestionFocus: string | undefined;

/** Asks the Coordinator chat to scroll to and focus one open question card. */
export function requestQuestionFocus(questionId: string): void {
  pendingQuestionFocus = questionId;
  window.dispatchEvent(new CustomEvent(QUESTION_FOCUS_EVENT));
}

/** The focus the last link asked for, once. The chat reads it on mount and on the signal. */
export function takeQuestionFocus(): string | undefined {
  const id = pendingQuestionFocus;
  pendingQuestionFocus = undefined;
  return id;
}

// --- notices and the unread badge (MET-438, D-095, D-091) ------------------

/**
 * True when the notice waits on the owner: a needs_input or needs_human stop the coordinator
 * did not settle itself. Only these take the Needs-you treatment and cue red (D-075).
 */
export function noticeNeedsYou(notice: CoordinatorNoticeItem): boolean {
  return (
    (notice.kind === "needs_input" || notice.kind === "needs_human") &&
    notice.resolved === undefined
  );
}

/**
 * The notice and question items above the last seq the owner saw: the sidebar's badge.
 * `seenAbove` holds the seqs above `lastSeen` the owner saw while older ones stayed hidden
 * behind the history window (MET-1025 review R4).
 */
export function unreadCount(
  items: readonly CoordinatorItem[],
  lastSeen: number,
  seenAbove: ReadonlySet<number> = new Set(),
): number {
  let count = 0;
  for (const item of items) {
    if (
      (item.type === "notice" || item.type === "question") &&
      item.seq > lastSeen &&
      !seenAbove.has(item.seq)
    ) {
      count += 1;
    }
  }
  return count;
}

/** The window signal a new last seen seq sends, so the sidebar badge recounts at once. */
export const LAST_SEEN_EVENT = "harnessd:coordinator-seen";

/** The localStorage key of one Project's last seen seq. Each Project has its own thread. */
export function lastSeenStorageKey(project: string | undefined): string {
  return `harnessd.coordinator.lastSeen.${project ?? ""}`;
}

type SeenStorage = Pick<Storage, "getItem" | "setItem">;

const browserStorage = (): SeenStorage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // A blocked storage (private mode, a sandbox) reads as nothing seen.
    return undefined;
  }
};

/** The last seq the owner saw in this Project's chat; 0 when none is stored. */
export function readLastSeen(
  project: string | undefined,
  storage: SeenStorage | undefined = browserStorage(),
): number {
  try {
    const raw = storage?.getItem(lastSeenStorageKey(project));
    const seq = raw == null ? 0 : Number(raw);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
  } catch {
    return 0;
  }
}

/**
 * Moves the Project's last seen seq forward to `seq`. An older seq never moves it back.
 * Returns true when the stored value changed.
 */
export function writeLastSeen(
  project: string | undefined,
  seq: number,
  storage: SeenStorage | undefined = browserStorage(),
): boolean {
  if (!Number.isSafeInteger(seq) || seq <= readLastSeen(project, storage)) return false;
  try {
    storage?.setItem(lastSeenStorageKey(project), String(seq));
    return storage !== undefined;
  } catch {
    return false;
  }
}

/** The localStorage key of the seqs seen above the last seen seq (MET-1025 review R4). */
export function seenAboveStorageKey(project: string | undefined): string {
  return `harnessd.coordinator.seenAbove.${project ?? ""}`;
}

/** The notice and question seqs above the last seen seq that the owner saw. */
export function readSeenAbove(
  project: string | undefined,
  storage: SeenStorage | undefined = browserStorage(),
): Set<number> {
  try {
    const raw = storage?.getItem(seenAboveStorageKey(project));
    const list: unknown = raw == null ? [] : JSON.parse(raw);
    const seen = readLastSeen(project, storage);
    return new Set(
      Array.isArray(list)
        ? list.filter((seq): seq is number => Number.isSafeInteger(seq) && seq > seen)
        : [],
    );
  } catch {
    return new Set();
  }
}

/**
 * What the owner sees in the chat (MET-1025 review R4): every item from `from` to `to`,
 * and the marks below `from` (an open question kept above the window). `from` 0 is the
 * whole thread.
 */
export interface SeenSpan {
  from: number;
  to: number;
  /** The notice and question seqs of the loaded thread, the kept questions included. */
  marks: readonly number[];
}

/**
 * Marks the chat seen and tells the sidebar, when the mark moved. A span that reaches
 * down to the last seen seq moves it to `to`. A span that starts above it leaves the
 * items between them unread: they sit behind the history window, so the owner has not
 * seen them. Only the notice and question seqs the owner saw are kept beside it.
 */
export function markChatSeen(
  project: string | undefined,
  span: SeenSpan | number,
  storage: SeenStorage | undefined = browserStorage(),
): void {
  const { from, to, marks } =
    typeof span === "number" ? { from: 0, to: span, marks: [] as readonly number[] } : span;
  const seen = readLastSeen(project, storage);
  let moved = false;
  if (from <= seen + 1) {
    moved = writeLastSeen(project, to, storage);
    // The last seen seq passed the kept seqs: they read as seen through it now.
    const above = [...readSeenAbove(project, storage)].filter((seq) => seq > to);
    try {
      storage?.setItem(seenAboveStorageKey(project), JSON.stringify(above));
    } catch {
      // A blocked storage keeps nothing.
    }
  } else {
    const above = readSeenAbove(project, storage);
    const size = above.size;
    for (const seq of marks) if (seq > seen && seq <= to) above.add(seq);
    if (above.size !== size) {
      try {
        storage?.setItem(
          seenAboveStorageKey(project),
          JSON.stringify([...above].sort((a, b) => a - b)),
        );
        moved = storage !== undefined;
      } catch {
        moved = false;
      }
    }
  }
  if (moved && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(LAST_SEEN_EVENT, { detail: { project, seq: to } }));
  }
}

// --- named threads (MET-1029, MET-340) ---------------------------------------
// The daemon keeps one Main thread and any number of named topic threads. Main is the
// first row of GET /api/coordinator/threads, owns the notices and question cards, and is
// never renamed or archived. A missing thread id anywhere means Main, so old clients and
// Main's own calls stay as they were.

/** The main thread's fixed name. It is the list's first row and never renamed. */
export const MAIN_THREAD_NAME = "Main";

/** The longest thread name, after trimming (code points, as the daemon counts). */
export const THREAD_NAME_MAX = 80;

/** A coordinator.* event's thread id. A missing one means Main (MET-340). */
export function eventThreadId(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const id = (event as { threadId?: unknown }).threadId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * True when an event belongs to the selected thread. `selected` undefined is Main; an
 * event with no thread id is Main; Main's own id from the thread list is Main as well.
 */
export function inThread(
  event: unknown,
  selected: string | undefined,
  mainId: string | undefined,
): boolean {
  const norm = (id: string | undefined) => (id === undefined || id === mainId ? undefined : id);
  return norm(eventThreadId(event)) === norm(selected);
}

/** A chat path with the thread id as a query param, for a GET. Main adds none. */
export function withThreadQuery(path: string, threadId: string | undefined): string {
  if (threadId === undefined) return path;
  const join = path.includes("?") ? "&" : "?";
  return `${path}${join}threadId=${encodeURIComponent(threadId)}`;
}

/** A chat POST body with the thread id as a key. Main adds none. */
export function withThreadBody<T extends object>(
  body: T,
  threadId: string | undefined,
): T & { threadId?: string } {
  return threadId === undefined ? body : { ...body, threadId };
}

/** The list as the view shows it: Main pinned, topic threads by last activity, then Archived. */
export interface ThreadGroups {
  main: CoordinatorThread | undefined;
  active: CoordinatorThread[];
  archived: CoordinatorThread[];
}

const activity = (thread: CoordinatorThread): number =>
  Date.parse(thread.lastActivityAt) || Date.parse(thread.createdAt) || 0;

/** Newest activity first; a tie keeps the newer thread first, then the name. */
const byActivity = (a: CoordinatorThread, b: CoordinatorThread): number =>
  activity(b) - activity(a) ||
  (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) ||
  a.name.localeCompare(b.name);

/** Archived is a time or null in the route's answer; a bare string is archived too. */
export const isArchived = (thread: CoordinatorThread | undefined): boolean =>
  thread !== undefined && thread.archivedAt !== null && thread.archivedAt !== "";

/**
 * Main pinned on top, topic threads by last activity, archived ones apart. `mainId` is the
 * list's first row from the route (or the event); without it, nothing is taken for Main.
 */
export function groupThreads(
  threads: readonly CoordinatorThread[],
  mainId: string | undefined,
): ThreadGroups {
  const main = threads.find((thread) => thread.id === mainId);
  const rest = threads.filter((thread) => thread.id !== mainId);
  return {
    main,
    active: rest.filter((thread) => !isArchived(thread)).sort(byActivity),
    archived: rest.filter(isArchived).sort(byActivity),
  };
}

/** The order the keys and the palette step through: Main, the active threads, then Archived. */
export function threadOrder(groups: ThreadGroups): CoordinatorThread[] {
  return [
    ...(groups.main === undefined ? [] : [groups.main]),
    ...groups.active,
    ...groups.archived,
  ];
}

/** Why a typed name cannot be saved, or undefined when it can (1 to 80 characters trimmed). */
export function threadNameError(raw: string): string | undefined {
  const name = raw.trim();
  if (name === "") return "A thread name needs at least one character.";
  if ([...name].length > THREAD_NAME_MAX) {
    return `A thread name has at most ${THREAD_NAME_MAX} characters.`;
  }
  return undefined;
}

/** The selected thread in the URL hash: `#/coordinator?thread=<id>`. Main has none. */
export function hashThread(hash: string): string | undefined {
  const query = hash.split("?")[1];
  if (query === undefined) return undefined;
  const id = new URLSearchParams(query).get("thread");
  return id === null || id === "" ? undefined : id;
}

/** The same hash with the thread set, or removed for Main. Other params stay. */
export function withHashThread(hash: string, threadId: string | undefined): string {
  const [path = "", query = ""] = hash.split("?");
  const params = new URLSearchParams(query);
  if (threadId === undefined) params.delete("thread");
  else params.set("thread", threadId);
  const next = params.toString();
  return next === "" ? path : `${path}?${next}`;
}

/**
 * The 409 busy line (MET-340): one turn runs per Project, across all threads, so the line
 * names the thread whose turn runs. `here` is true when that thread is the one on screen.
 */
export function busyThreadText(runningName: string | undefined, here: boolean): string {
  if (here) {
    return `A turn is already running in ${runningName ?? "this thread"}. Send again when it ends.`;
  }
  if (runningName === undefined) {
    return "A turn is running in another thread. Send again when it ends.";
  }
  return `A turn is running in ${runningName}. Send again when it ends, or stop it there.`;
}

/** The running thread's id a 409 busy names: the route puts it in `fields.threadId`. */
export function busyThreadId(fields: Record<string, string> | undefined): string | undefined {
  const id = fields?.threadId;
  return id !== undefined && id !== "" ? id : undefined;
}

/** The error a failed thread write shows: the route's code first, its message otherwise. */
export function threadWriteErrorText(
  code: string | undefined,
  message: string,
  runningName?: string,
): string {
  switch (code) {
    case "busy":
      return runningName === undefined
        ? "A turn is running in another thread. Stop it or wait, then try again."
        : `A turn is running in ${runningName}. Stop it or wait, then try again.`;
    case "main_thread":
      return "Main cannot be renamed or archived.";
    case "thread_not_found":
      return "That thread is gone. Reload the list.";
    case "archived":
      return "That thread is archived. Unarchive it to send.";
    case "invalid_body":
      return `The name was refused. ${message}`;
    default:
      return message;
  }
}

// The thread routes (D-074 with MET-340). projectPath gives each its Project route form,
// /api/projects/<name>/coordinator/..., when a Project is selected.

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** GET /api/coordinator/threads: every thread, Main first, archived ones flagged. */
export const readThreads = (): Promise<CoordinatorThreadsView> =>
  request<CoordinatorThreadsView>(projectPath("/api/coordinator/threads"));

/** POST /api/coordinator/threads: a new thread; no name gives "Thread <n>". */
export const createThread = (name?: string): Promise<CoordinatorThread> =>
  request<CoordinatorThread>(
    projectPath("/api/coordinator/threads"),
    jsonPost(
      (name === undefined ? {} : { name: name.trim() }) satisfies CoordinatorThreadCreateRequest,
    ),
  );

const threadPath = (id: string, action: "rename" | "archive" | "unarchive") =>
  projectPath(`/api/coordinator/threads/${encodeURIComponent(id)}/${action}`);

/** POST /api/coordinator/threads/:id/rename {name}. */
export const renameThread = (id: string, name: string): Promise<CoordinatorThread> =>
  request<CoordinatorThread>(
    threadPath(id, "rename"),
    jsonPost({ name: name.trim() } satisfies CoordinatorThreadRenameRequest),
  );

/** POST /api/coordinator/threads/:id/archive. */
export const archiveThread = (id: string): Promise<CoordinatorThread> =>
  request<CoordinatorThread>(threadPath(id, "archive"), jsonPost({}));

/** POST /api/coordinator/threads/:id/unarchive. */
export const unarchiveThread = (id: string): Promise<CoordinatorThread> =>
  request<CoordinatorThread>(threadPath(id, "unarchive"), jsonPost({}));
