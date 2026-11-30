// The coordinator's live state (MET-315): one pure derivation over the source signals,
// and a small publisher that recomputes it and publishes the ephemeral `coordinator.state`
// event on each change. `waiting` wins over everything — Needs you is the loudest thing
// in the UI — then a coordinator-role loop run, a chat turn, a tick reading Linear, and
// idle. See docs/COORDINATOR.md "Live state".
import type {
  CoordinatorStateLine,
  CoordinatorStateView,
  CoordinatorWorkingKind,
} from "@harnessd/shared";
import type { EventBus } from "../server/events.ts";

/** The source signals, in the words the loop and the chat hold them. */
export interface CoordinatorStateSignals {
  /** The open questions, oldest first; the first one's id goes out as firstQuestionId. */
  openQuestions: readonly { id: string }[];
  /** A coordinator-role loop run in flight (grill, plan, review decision or triage). */
  coordinatorRun?: { kind: CoordinatorWorkingKind; issueKey?: string } | undefined;
  /** True while a coordinator chat turn runs (D-074). */
  chatRunning: boolean;
  /** True while a tick reads Linear with no coordinator run in flight. */
  polling: boolean;
}

/**
 * The winner order: waiting, working, chatting, polling, idle — idle also covers setup
 * and pause, which carry no signal of their own. Under `waiting`, the highest other state
 * that also holds goes into `also`, so the UI can show it as a second line.
 */
export function deriveCoordinatorState(signals: CoordinatorStateSignals): CoordinatorStateView {
  const runnerUp = (): CoordinatorStateLine | undefined => {
    if (signals.coordinatorRun !== undefined) {
      return {
        state: "working",
        kind: signals.coordinatorRun.kind,
        ...(signals.coordinatorRun.issueKey === undefined
          ? {}
          : { issueKey: signals.coordinatorRun.issueKey }),
      };
    }
    if (signals.chatRunning) return { state: "chatting" };
    if (signals.polling) return { state: "polling" };
    return undefined;
  };
  if (signals.openQuestions.length > 0) {
    const also = runnerUp();
    const first = signals.openQuestions[0];
    return {
      state: "waiting",
      ...(also === undefined ? {} : { also }),
      openCount: signals.openQuestions.length,
      ...(first === undefined ? {} : { firstQuestionId: first.id }),
    };
  }
  if (signals.coordinatorRun !== undefined) {
    return {
      state: "working",
      kind: signals.coordinatorRun.kind,
      ...(signals.coordinatorRun.issueKey === undefined
        ? {}
        : { issueKey: signals.coordinatorRun.issueKey }),
      openCount: 0,
    };
  }
  if (signals.chatRunning) return { state: "chatting", openCount: 0 };
  if (signals.polling) return { state: "polling", openCount: 0 };
  return { state: "idle", openCount: 0 };
}

/**
 * One coordinator run as its task id names it: the loop's grill and plan runs, a review
 * decision run and a triage run are the coordinator-role loop runs (MET-315). A reviewer
 * run or a chat turn is not one. The issue key is parsed from the id.
 */
export function coordinatorRunOf(
  taskId: string,
): { kind: CoordinatorWorkingKind; issueKey: string } | undefined {
  let match = /^grill-(.+?)-\d+$/.exec(taskId);
  if (match?.[1] !== undefined) return { kind: "grilling", issueKey: match[1] };
  match = /^plan-(.+?)(?:-retry)?$/.exec(taskId);
  if (match?.[1] !== undefined) return { kind: "planning", issueKey: match[1] };
  match = /^(.+?)-review-decision-r\d+$/.exec(taskId);
  if (match?.[1] !== undefined) return { kind: "deciding a review", issueKey: match[1] };
  match = /^triage-(.+?)-(?:run|[0-9a-f]{7})$/.exec(taskId);
  if (match?.[1] !== undefined) return { kind: "triaging", issueKey: match[1] };
  return undefined;
}

export interface CoordinatorStatePublisherOptions {
  bus: EventBus;
  /** The live sources, read on each refresh. */
  signals: () => CoordinatorStateSignals;
}

export interface CoordinatorStatePublisher {
  /** The current view, as GET /api/coordinator/state serves it. */
  view(): CoordinatorStateView;
  /** Recomputes from the sources and publishes the event when the view changed. */
  refresh(): void;
}

export function createCoordinatorStatePublisher(
  options: CoordinatorStatePublisherOptions,
): CoordinatorStatePublisher {
  let last = "";
  let current: CoordinatorStateView = { state: "idle", openCount: 0 };
  return {
    view() {
      return current;
    },
    refresh() {
      current = deriveCoordinatorState(options.signals());
      const json = JSON.stringify(current);
      if (json === last) return;
      last = json;
      options.bus.publish({ type: "coordinator.state", data: current });
    },
  };
}
