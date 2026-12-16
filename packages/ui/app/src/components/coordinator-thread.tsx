// The coordinator chat (MET-313): the thread and the composer, shared by the Coordinator
// view and the Board's detail-pane panel. The state is lib/coordinator.ts's reducer: the
// one GET /api/coordinator/messages read on mount and at every snapshot-required, and the
// coordinator.* events of the page's one event stream (D-024) merged into it. The first
// read is the window after the last compaction; Show earlier reads one older segment at a
// time (MET-1025). A send
// shows at once as pending under its idempotencyKey, confirmed by the durable echo or
// failed after 10 s with a Retry link; Stop asks the daemon to end the running turn.
import type {
  AgentsSnapshot,
  AgentView,
  CoordinatorAnswerItem,
  CoordinatorItem,
  CoordinatorMessageAccepted,
  CoordinatorMessagesView,
  CoordinatorStateView,
  HarnessCapabilities,
  StudioMerge,
  StudioSnapshot,
  TeamAgent,
} from "@harnessd/shared";

import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ClockIcon,
  CornerDownRightIcon,
  GitMergeIcon,
  ListTreeIcon,
  RotateCwIcon,
  SquareIcon,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError, readAgents, readStudio, request } from "../api.ts";
import {
  arrivalKey,
  type ChatRow,
  chatRows,
  type GroupItem,
  type PlanPart,
  reuseEntries,
  reuseRows,
  shownMerges,
  tailRows,
} from "../lib/chatCards.ts";
import { cn } from "../lib/cn.ts";
import { expandAllCommand, type ViewCommand } from "../lib/commands.ts";
import {
  addPending,
  addPendingAnswer,
  applyDelta,
  applyUsage,
  type ChatEntry,
  coordinatorAlsoText,
  coordinatorStateText,
  durableView,
  eventThreadId,
  expirePending,
  expirePendingAnswer,
  failPending,
  failPendingAnswer,
  inThread,
  LAST_SEEN_EVENT,
  liveView,
  markAccepted,
  markChatSeen,
  mergeAnswerItem,
  mergeItems,
  newThreadState,
  PENDING_TIMEOUT_MS,
  pendingErrorText,
  QUESTION_FOCUS_EVENT,
  readLastSeen,
  readSeenAbove,
  retryPending,
  retryPendingAnswer,
  runningTurn,
  type ThreadState,
  takeQuestionFocus,
  unconfirmedAccepted,
  unreadCount,
  withThreadBody,
  withThreadQuery,
} from "../lib/coordinator.ts";
import { sharedEvents } from "../lib/events.ts";
import { newIdempotencyKey, type WriteFailure, writeFailure } from "../lib/issue-writes.ts";
import { Markdown } from "../lib/markdown.tsx";
import { projectPath, selectedProject } from "../lib/projects.ts";
import { isCoordinator } from "../lib/roles.ts";
import { isExpandAllShortcut, isStopShortcut } from "../lib/shortcut.ts";
import { coordinatorCardState, localClock, mergesToday } from "../lib/studio.ts";
import { readHarnesses, readHarnessModels, readTeam, saveTeam } from "../setupApi.ts";
import { ReadFault, StateNote } from "../views/common.tsx";
import { AgentAvatar, type AgentAvatarState, AgentStateLamp, RoleChip } from "./agent-avatar.tsx";
import {
  ExpandAllContext,
  SubagentProgressContext,
  ThinkingFold,
} from "./coordinator-activity.tsx";
import {
  type ComposerPickers,
  CoordinatorComposer,
  coordinatorHarnessOptions,
} from "./coordinator-composer.tsx";
import { CoordinatorNoticeCard } from "./coordinator-notice-card.tsx";
import { CoordinatorQuestionCard } from "./coordinator-question-card.tsx";
import {
  CtlResultCard,
  Expand,
  HIT_COARSE,
  StatusMark,
  ToolCallDetails,
} from "./coordinator-tool-card.tsx";
import {
  effortLevels,
  listFor,
  listsModels,
  type ModelList,
  modelListFrom,
} from "./model-menus.tsx";
import { KeyHint } from "./studio/panel.tsx";
import { Button } from "./ui/button.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import { Spinner } from "./ui/spinner.tsx";

/** The window signal a thread's MET-<n> link sends; the shell opens the issue's detail. */
export const OPEN_ISSUE_EVENT = "harnessd:open-issue";

export const signalOpenIssue = (key: string): void => {
  window.dispatchEvent(new CustomEvent(OPEN_ISSUE_EVENT, { detail: { key } }));
};

// An All projects row (MET-411) opens in its own Project: the row holds the key, and the
// shell opens the issue's detail once that Project's board has read.
let pendingIssue: string | undefined;

export const holdOpenIssue = (key: string): void => {
  pendingIssue = key;
};

export const takeOpenIssue = (): string | undefined => {
  const key = pendingIssue;
  pendingIssue = undefined;
  return key;
};

// Studio's Show all (MET-1058) opens the Board with a rail open: the link holds the rail,
// and the Board opens it once on mount. A normal load reads nothing, so rails stay closed.
export type BoardRail = "backlog" | "done";
let pendingRail: BoardRail | undefined;

export const holdOpenRail = (rail: BoardRail): void => {
  pendingRail = rail;
};

export const takeOpenRail = (): BoardRail | undefined => {
  const rail = pendingRail;
  pendingRail = undefined;
  return rail;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type ChatStatus = { kind: "loading" } | { kind: "error"; error: string } | { kind: "ready" };

/**
 * The older history behind Show earlier (MET-1025): whether the daemon has more, the seq
 * the next GET ?before= reads up to, and the read's own state.
 */
export interface EarlierHistory {
  earlier: boolean;
  before?: number;
  status: "idle" | "loading" | "error";
  error?: string;
  /** Show earlier reached the thread's first item: its start marker takes the focus. */
  start?: boolean;
}

const NO_EARLIER: EarlierHistory = { earlier: false, status: "idle" };

/** At most one reconcile read per second while a send waits for its echo (MET-1025). */
export const RECONCILE_MS = 1000;

/** Where the window read starts: its compaction record, after any open question kept above. */
function windowStart(view: CoordinatorMessagesView): number | undefined {
  if (view.earlier !== true) return undefined;
  return (view.items ?? []).find((item) => item.type === "compaction")?.seq;
}

/**
 * The chat's state owner: one read, the one stream's events, send, retry and stop. Both
 * surfaces (the view, the panel) run their own instance; only one is mounted at a time,
 * because the pane holds one detail and the view change that opens the chat closes it.
 */
export function useCoordinatorThread(
  /** The thread on screen; undefined is Main, whose calls carry no thread id (MET-1029). */
  threadId?: string,
  /** Main's own id from the thread list: an event stamped with it is Main's too. */
  mainId?: string,
  /** The line a 409 busy shows, from the id of the thread whose turn runs (MET-1029). */
  describeBusy?: (runningThreadId: string | undefined) => string,
  /** A send or a retry the route took (the 202): the draft store clears it (MET-1055). */
  onAccepted?: (text: string) => void,
) {
  const mainRef = useRef(mainId);
  mainRef.current = mainId;
  const busyRef = useRef(describeBusy);
  busyRef.current = describeBusy;
  const acceptedRef = useRef(onAccepted);
  acceptedRef.current = onAccepted;
  const [state, setState] = useState<ThreadState>(newThreadState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [status, setStatus] = useState<ChatStatus>({ kind: "loading" });
  /** When the harness last sent anything, per quiet subagent call (MET-1055). */
  const [progress, setProgress] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [sendError, setSendError] = useState<WriteFailure | undefined>(undefined);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** The render keys of entries that arrived live: a stream item or a new send. A history
   *  read, a snapshot refill and a streaming delta never add one, so they show at once. */
  const live = useRef(new Set<string>());

  const [history, setHistory] = useState<EarlierHistory>(NO_EARLIER);
  const historyRef = useRef(history);
  historyRef.current = history;

  /** One thread read: `window` reads the items after the last compaction (MET-1025), a
   *  number reads every item after that seq, 0 included (review R6). `background` leaves
   *  the loaded thread and its status alone when it fails (review R1): the stream and the
   *  next send retry it; `refill` rethrows so a failed snapshot read reaches the stream's
   *  retry path (MET-293). */
  const readFrom = useCallback(
    async (
      from: number | "window",
      mode: "load" | "refill" | "background" = "load",
    ): Promise<void> => {
      try {
        const view = await request<CoordinatorMessagesView>(
          projectPath(
            withThreadQuery(
              from === "window"
                ? "/api/coordinator/messages?window=latest"
                : `/api/coordinator/messages?after=${from}`,
              threadId,
            ),
          ),
        );
        // An older daemon that answers without a list is an empty thread; one that ignores
        // the window sends the whole thread and no `earlier`, so Show earlier stays hidden.
        setState((s) => mergeItems(s, view.items ?? []));
        if (from === "window") {
          const before = windowStart(view);
          setHistory(before === undefined ? NO_EARLIER : { earlier: true, before, status: "idle" });
        }
        if (mode !== "background") setStatus({ kind: "ready" });
      } catch (e) {
        if (mode === "background") return;
        setStatus({ kind: "error", error: message(e) });
        if (mode === "refill") throw e;
      }
    },
    [threadId],
  );

  const read = useCallback(
    (mode: "load" | "refill" = "load"): Promise<void> => {
      const last = stateRef.current.lastSeq;
      return readFrom(last > 0 ? last : "window", mode);
    },
    [readFrom],
  );

  const stopTimer = useCallback((key: string) => {
    const timer = timers.current.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(key);
    }
  }, []);
  /** One 10 s timer per send: message keys and question ids share the same map. */
  const armTimer = useCallback(
    (key: string, expire: (s: ThreadState, key: string) => ThreadState) => {
      stopTimer(key);
      timers.current.set(
        key,
        setTimeout(() => {
          timers.current.delete(key);
          setState((s) => expire(s, key));
        }, PENDING_TIMEOUT_MS),
      );
    },
    [stopTimer],
  );
  /** A message's timer expires the pending bubble; a question's expires its answer. */
  const armSendTimer = useCallback((key: string) => armTimer(key, expirePending), [armTimer]);
  const armAnswerTimer = useCallback(
    (questionId: string) => armTimer(questionId, expirePendingAnswer),
    [armTimer],
  );

  const postMessage = useCallback(
    (key: string, text: string) => {
      postMessageRequest(text, key, threadId).then(
        // A functional update: a stream delta queued before this handler runs stays in
        // state, because history can never restore a live buffer (review R2).
        (accepted) => {
          setState((s) => markAccepted(s, key, accepted));
          acceptedRef.current?.(text);
        },
        (error: unknown) => {
          let failure = writeFailure(error);
          // One turn runs per Project (MET-340): a busy answer names the thread it runs in.
          const describe = busyRef.current;
          if (failure.code === "busy" && describe !== undefined) {
            failure = {
              ...failure,
              code: "thread_busy",
              message: describe(failure.fields?.threadId),
            };
          }
          setState((s) => failPending(s, key, { code: failure.code, message: failure.message }));
          setSendError(failure);
        },
      );
    },
    [threadId],
  );

  /** POST /api/coordinator/questions/:id/answer: the 200 carries the answer item. */
  const postAnswer = useCallback(
    (questionId: string, key: string, input: { option?: string; answer?: string }) => {
      answerRequest(questionId, key, input).then(
        (item) => setState((s) => mergeAnswerItem(s, item as CoordinatorAnswerItem)),
        (error: unknown) => {
          const failure = writeFailure(error);
          setState((s) =>
            failPendingAnswer(s, questionId, { code: failure.code, message: failure.message }),
          );
        },
      );
    },
    [],
  );

  const answer = useCallback(
    (questionId: string, input: { option?: string; answer?: string }) => {
      const key = newIdempotencyKey();
      setState((s) =>
        addPendingAnswer(s, {
          questionId,
          ...(input.option === undefined ? {} : { option: input.option }),
          ...(input.answer === undefined ? {} : { answer: input.answer }),
          key,
          at: Date.now(),
        }),
      );
      armAnswerTimer(questionId);
      postAnswer(questionId, key, input);
    },
    [armAnswerTimer, postAnswer],
  );

  const retryAnswer = useCallback(
    (questionId: string) => {
      const pending = stateRef.current.pendingAnswers.find((p) => p.questionId === questionId);
      if (pending === undefined) return;
      setState((s) => retryPendingAnswer(s, questionId, Date.now()));
      armAnswerTimer(questionId);
      postAnswer(
        questionId,
        pending.key,
        pending.option === undefined
          ? { answer: pending.answer ?? "" }
          : { option: pending.option },
      );
    },
    [armAnswerTimer, postAnswer],
  );

  const send = useCallback(
    (text: string) => {
      const key = newIdempotencyKey();
      setSendError(undefined);
      live.current.add(key);
      setState((s) => addPending(s, { text, key, at: Date.now() }));
      armSendTimer(key);
      postMessage(key, text);
    },
    [armSendTimer, postMessage],
  );

  const retry = useCallback(
    (key: string) => {
      const pending = stateRef.current.pending.find((p) => p.key === key);
      if (pending === undefined) return;
      setSendError(undefined);
      setState((s) => retryPending(s, key, Date.now()));
      armSendTimer(key);
      postMessage(key, pending.text);
    },
    [armSendTimer, postMessage],
  );

  const stop = useCallback(() => {
    const turnId = runningTurn(stateRef.current);
    if (turnId === undefined) return;
    // A 409 not_started or not_running resolves quietly by the next turn event.
    request(projectPath("/api/coordinator/stop"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(withThreadBody({ turnId }, threadId)),
    }).catch(() => {});
  }, [threadId]);

  /** Show earlier (MET-1025): one GET ?before= for the segment above the oldest loaded
   *  item. The items merge in seq order above the current ones. A failed read keeps the
   *  thread and offers a retry. */
  const loadEarlier = useCallback(async (): Promise<void> => {
    const now = historyRef.current;
    if (!now.earlier || now.before === undefined || now.status === "loading") return;
    const loading: EarlierHistory = { earlier: true, before: now.before, status: "loading" };
    historyRef.current = loading;
    setHistory(loading);
    try {
      const view = await request<CoordinatorMessagesView>(
        projectPath(withThreadQuery(`/api/coordinator/messages?before=${now.before}`, threadId)),
      );
      const items = view.items ?? [];
      // An older segment never confirms a waiting send by its text (review R2).
      setState((s) => mergeItems(s, items, { history: true }));
      const first = items[0]?.seq;
      setHistory(
        view.earlier === true && first !== undefined
          ? { earlier: true, before: first, status: "idle" }
          : { earlier: false, status: "idle", start: true },
      );
    } catch (e) {
      setHistory({ earlier: true, before: now.before, status: "error", error: message(e) });
    }
  }, [threadId]);

  // Reconciliation for every accepted send still waiting for its echo (review R1): one
  // background read from the oldest bound seq covers the later ones too. A failed read is
  // quiet. The effect keys on the oldest unconfirmed seq, the last durable seq and the
  // pending list (an accepted send, a durable stream event, a 10 s expiry), never on a
  // streamed delta, and reads at most once per RECONCILE_MS. A change inside the window
  // re-arms the trailing read, so the last needed read still runs (MET-1025).
  const oldestUnconfirmed = unconfirmedAccepted(state)[0]?.seq;
  const lastReconcile = useRef(Number.NEGATIVE_INFINITY);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new durable seq or pending list is the trigger
  useEffect(() => {
    if (oldestUnconfirmed === undefined) return;
    const reconcile = () => {
      lastReconcile.current = Date.now();
      void readFrom(Math.max(0, oldestUnconfirmed - 1), "background");
    };
    const wait = lastReconcile.current + RECONCILE_MS - Date.now();
    if (wait <= 0) {
      reconcile();
      return;
    }
    const timer = setTimeout(reconcile, wait);
    return () => clearTimeout(timer);
  }, [oldestUnconfirmed, state.lastSeq, state.pending, readFrom]);

  useEffect(() => {
    let alive = true;
    void read();
    const events = sharedEvents();
    // Only this thread's events (MET-1029): a missing threadId is Main.
    const mine = (event: unknown) => inThread(event, threadId, mainRef.current);
    const merge = (item: CoordinatorItem) => {
      if (!alive || !mine(item)) return;
      const key = liveKey(item);
      if (key !== undefined) live.current.add(key);
      setState((s) => mergeItems(s, [item]));
    };
    const off = [
      events.subscribe("coordinator.message", merge),
      events.subscribe("coordinator.tool", merge),
      events.subscribe("coordinator.reasoning", merge),
      events.subscribe("coordinator.turn", merge),
      events.subscribe("coordinator.compaction", merge),
      // The thread owns the question cards too (MET-315): a question the loop raised,
      // an answer another tab sent and a Linear-side resolution all merge live, so an
      // already-open chat never misses one behind its history cursor.
      events.subscribe("coordinator.question", merge),
      events.subscribe("coordinator.answer", merge),
      events.subscribe("coordinator.answer_progress", merge),
      // A stop the loop posted (D-095, MET-438): durable, so a reconnect replays it.
      events.subscribe("coordinator.notice", merge),
      events.subscribe("coordinator.delta", (delta) => {
        if (alive && mine(delta)) setState((s) => applyDelta(s, delta));
      }),
      // The turn's running token totals (D-083): ephemeral, the latest one is the state.
      events.subscribe("coordinator.usage", (usage) => {
        if (alive && mine(usage)) setState((s) => applyUsage(s, usage));
      }),
      // A quiet subagent's progress (D-107): ephemeral, the latest one per call wins.
      events.subscribe("coordinator.progress", (progress) => {
        if (!alive || !mine(progress)) return;
        const heard = Date.now() - progress.idleMs;
        setProgress((map) => new Map(map).set(progress.callId, heard));
      }),
    ];
    // The reconnect owner's refill: the thread read runs at every snapshot-required,
    // beside the page's own reads, and never opens a second stream (D-024). A failed
    // read rejects, so the refill goes to its retry path (MET-293).
    const offRefetch = events.addRefetch(() => read("refill"));
    return () => {
      alive = false;
      for (const unsubscribe of off) unsubscribe();
      offRefetch();
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
    };
  }, [read, threadId]);

  const running = runningTurn(state) !== undefined;
  return {
    state,
    status,
    running,
    progress,
    history,
    loadEarlier,
    send,
    retry,
    stop,
    sendError,
    reload: read,
    answer,
    retryAnswer,
    live: live.current as ReadonlySet<string>,
  };
}

/**
 * Marks the chat seen up to `lastSeq` while the chat is on screen and the page is visible
 * (MET-438): the sidebar's unread badge then clears. A hidden tab marks nothing; the mark
 * lands when the owner comes back to the tab. Only what the chat loaded counts as seen
 * (MET-1025 review R4): a notice behind the history window stays unread until Show
 * earlier brings it in.
 */
function useMarkSeen(
  items: readonly CoordinatorItem[],
  lastSeq: number,
  history: EarlierHistory,
  ready: boolean,
): void {
  const from = history.earlier ? (history.before ?? 0) : 0;
  const marks = useMemo(
    () =>
      items.filter((item) => item.type === "notice" || item.type === "question").map((i) => i.seq),
    [items],
  );
  useEffect(() => {
    if (!ready) return;
    const mark = () => {
      if (document.visibilityState === "visible") {
        markChatSeen(selectedProject(), { from, to: lastSeq, marks });
      }
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [from, lastSeq, marks, ready]);
}

/**
 * The sidebar's unread count (MET-438): the notice and question items above the last seq
 * the owner saw in this Project's chat. One filtered read (GET ?after=<lastSeen>&types=
 * notice,question, MET-1025), never the full thread, then the stream keeps it. Every
 * refill reads the same filter from the last seen seq again (review R5), so an item a
 * failed read missed comes back however many live items came after it; a failed refill
 * rejects, so the stream's retry path runs. The last seen seq lives in localStorage per
 * Project (D-091), so no daemon state is added.
 */
export function useCoordinatorUnread(): number {
  const [items, setItems] = useState<readonly CoordinatorItem[]>([]);
  const [seen, setSeen] = useState(() => ({
    lastSeen: readLastSeen(selectedProject()),
    above: readSeenAbove(selectedProject()),
  }));
  useEffect(() => {
    let alive = true;
    const take = (more: readonly CoordinatorItem[]) => {
      if (!alive) return;
      setItems((now) => {
        const known = new Set(now.map((item) => item.id));
        const fresh = more.filter(
          (item) => (item.type === "notice" || item.type === "question") && !known.has(item.id),
        );
        return fresh.length === 0 ? now : [...now, ...fresh];
      });
    };
    const read = () =>
      request<CoordinatorMessagesView>(
        projectPath(
          `/api/coordinator/messages?after=${readLastSeen(selectedProject())}&types=notice,question`,
        ),
      ).then((view) => take(view.items ?? []));
    // The first read fails quietly: the stream's next snapshot refill reads again.
    read().catch(() => undefined);
    const events = sharedEvents();
    const one = (item: CoordinatorItem) => take([item]);
    // The badge counts Main only (MET-340): a topic thread's notices never raise it.
    const mainOnly = (item: CoordinatorItem) => {
      if (eventThreadId(item) === undefined) one(item);
    };
    const off = [
      events.subscribe("coordinator.question", mainOnly),
      events.subscribe("coordinator.notice", mainOnly),
    ];
    const offRefetch = events.addRefetch(read);
    const onSeen = () =>
      setSeen({
        lastSeen: readLastSeen(selectedProject()),
        above: readSeenAbove(selectedProject()),
      });
    window.addEventListener(LAST_SEEN_EVENT, onSeen);
    // Another tab that saw the chat clears this tab's badge too.
    window.addEventListener("storage", onSeen);
    return () => {
      alive = false;
      for (const unsubscribe of off) unsubscribe();
      offRefetch();
      window.removeEventListener(LAST_SEEN_EVENT, onSeen);
      window.removeEventListener("storage", onSeen);
    };
  }, []);
  return unreadCount(items, seen.lastSeen, seen.above);
}

/** The render key a live item enters under (lib/coordinator.ts threadView's keys). */
function liveKey(item: CoordinatorItem): string | undefined {
  switch (item.type) {
    case "assistant":
      return `turn-${item.turnId}`;
    case "tool":
      return `${item.turnId}:${item.callId}`;
    case "reasoning":
    case "user":
    case "compaction":
    case "question":
    case "notice":
      return item.id;
    default:
      return undefined;
  }
}

/**
 * Today's merges from the Studio read model (GET /api/studio and the studio event), for the
 * thread's merge cards. A failed read shows no merge card; the thread itself never waits.
 */
function useMergedToday(): readonly StudioMerge[] {
  const [merges, setMerges] = useState<readonly StudioMerge[]>([]);
  useEffect(() => {
    let alive = true;
    const take = (snapshot: StudioSnapshot | undefined) => {
      if (alive && Array.isArray(snapshot?.merges)) setMerges(snapshot.merges);
    };
    readStudio().then(take, () => undefined);
    const off = sharedEvents().subscribe("studio", take);
    return () => {
      alive = false;
      off();
    };
  }, []);
  // One list per read and per day, so the memoized thread keeps its props (MET-1025).
  const day = new Date().toDateString();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the day is the trigger
  return useMemo(() => mergesToday(merges, new Date()), [merges, day]);
}

/** The coordinator's saved identity from the roster, including live team edits. */
function useCoordinatorAgent(name: string | undefined): AgentView | undefined {
  const [agents, setAgents] = useState<readonly AgentView[]>([]);
  useEffect(() => {
    let alive = true;
    let revision = 0;
    const take = (snapshot: AgentsSnapshot) => {
      if (alive && Array.isArray(snapshot.agents)) setAgents(snapshot.agents);
    };
    const events = sharedEvents();
    const off = events.subscribe("agents", (snapshot) => {
      revision++;
      take(snapshot);
    });
    const read = async () => {
      const before = revision;
      const snapshot = await readAgents();
      if (before === revision) take(snapshot);
    };
    const offRefetch = events.addRefetch(read);
    void read().catch(() => undefined);
    return () => {
      alive = false;
      off();
      offRefetch();
    };
  }, []);
  return (
    agents.find((agent) => agent.name === name) ?? agents.find((agent) => isCoordinator(agent))
  );
}

/** POST /api/coordinator/messages: the 202 names the message, the turn and its first seq. */
const postMessageRequest = (text: string, idempotencyKey: string, threadId?: string) =>
  request<CoordinatorMessageAccepted>(projectPath("/api/coordinator/messages"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(withThreadBody({ text, idempotencyKey }, threadId)),
  });

/** POST /api/coordinator/questions/:id/answer: 200 with the durable answer item (MET-315). */
const answerRequest = (
  questionId: string,
  idempotencyKey: string,
  input: { option?: string; answer?: string },
) =>
  request<CoordinatorAnswerItem>(projectPath(`/api/coordinator/questions/${questionId}/answer`), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...input, idempotencyKey }),
  });

/**
 * The coordinator's live state (MET-315): the first load reads GET /api/coordinator/state
 * and the stream's `coordinator.state` events keep it current. Only a stream event or that
 * first read changes the shown state, never a UI timer. The sidebar and the Team card read
 * it here; the chat thread owns no copy. An older daemon answers without a state: the line
 * keeps reading as Idle until the first event lands.
 */
function isCoordinatorStateView(value: unknown): value is CoordinatorStateView {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { state?: unknown }).state === "string"
  );
}

export function useCoordinatorState(
  threadId?: string,
  mainId?: string,
): CoordinatorStateView | undefined {
  const [state, setState] = useState<CoordinatorStateView | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void request<CoordinatorStateView>(
      projectPath(withThreadQuery("/api/coordinator/state", threadId)),
    ).then(
      (view) => {
        if (alive && isCoordinatorStateView(view)) setState(view);
      },
      () => undefined,
    );
    const events = sharedEvents();
    const off = events.subscribe("coordinator.state", (view) => {
      // Main's events carry no thread id; a topic thread's carry its own (MET-340).
      if (alive && inThread(view, threadId, mainId) && isCoordinatorStateView(view)) {
        setState(view);
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [threadId, mainId]);
  return state;
}

/**
 * The coordinator's harness, model and effort menus: the Team view's pickers and write path
 * for [agents.coordinator]. The roster is read again before every save and posted whole
 * with only the coordinator changed; a 409 stale answer retries once. Model and effort
 * options come from the harness CLI through its own route (MET-344), never from a name.
 */
/** The coordinator's pending pick, until the route's answer replaces it. */
interface Draft {
  harness: TeamAgent["harness"];
  model: string;
  /** The effort level, or "" for the harness default. */
  effort: string;
}

export function useCoordinatorPickers() {
  const [rows, setRows] = useState<TeamAgent[] | undefined>(undefined);
  const [teamError, setTeamError] = useState<string | undefined>(undefined);
  /** What each harness's card says: it may run read-only, and how it lists models. */
  const [cards, setCards] = useState<
    ReadonlyMap<string, { readOnly?: boolean; capabilities: HarnessCapabilities | undefined }>
  >(new Map());
  const [models, setModels] = useState<Record<string, ModelList>>({});
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<WriteFailure | undefined>(undefined);
  const asked = useRef(new Set<string>());

  const loadTeam = useCallback(async () => {
    try {
      // The read names the Project it runs for (review R1): the one selected at this call.
      const read = await readTeam(selectedProject());
      setRows(read.agents ?? []);
      setTeamError(undefined);
    } catch (e) {
      setTeamError(message(e));
    }
  }, []);
  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  useEffect(() => {
    let live = true;
    void readHarnesses().then(
      ({ harnesses }) => {
        if (!live) return;
        setCards(
          new Map(
            harnesses.map((card) => [
              card.id,
              {
                readOnly: card.capabilities?.readOnly === true,
                capabilities: card.capabilities,
              },
            ]),
          ),
        );
      },
      // A failed read keeps the menus off; the harness cards' own retry path is the stream.
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  const row = rows?.find((agent) => isCoordinator(agent));
  const value: Draft = draft ?? {
    harness: row?.harness ?? "claude-code",
    model: row?.model ?? "",
    effort: row?.effort ?? "",
  };

  // The model list of the picked harness, read once from its own route (MET-305).
  const askModels = useCallback((id: string) => {
    if (asked.current.has(id)) return;
    asked.current.add(id);
    setModels((m) => ({ ...m, [id]: { state: "loading" } }));
    readHarnessModels(id).then(
      (res) => setModels((m) => ({ ...m, [id]: modelListFrom(res) })),
      (e: unknown) => {
        // A failed read may be asked again, so a short daemon error does not stick.
        asked.current.delete(id);
        setModels((m) => ({ ...m, [id]: { state: "failed", reason: message(e), effort: [] } }));
      },
    );
  }, []);
  useEffect(() => {
    if (listsModels(cards.get(value.harness)?.capabilities)) askModels(value.harness);
  }, [cards, value.harness, askModels]);

  const save = useCallback(
    // `sendEffort` is true only for an effort pick: a row that leaves effort out keeps the
    // saved level, and a harness change that leaves it out drops it (docs/API.md, "Team").
    async (next: Draft, sendEffort = false) => {
      if (saving) return;
      setSaving(true);
      setError(undefined);
      setDraft(next);
      // The edit began in this Project (review R1): the read, the write and the retry all
      // stay here, even if a Project switch lands while the read is in flight.
      const at = selectedProject();
      try {
        for (let attempt = 0; ; attempt++) {
          let fresh: TeamAgent[];
          let revision: string | undefined;
          try {
            const read = await readTeam(at);
            fresh = read.agents ?? [];
            revision = read.revision;
          } catch (e) {
            throw new Error(`Could not read the team before saving. ${message(e)}`);
          }
          // The coordinator by kind (D-101), so a renamed coordinator role still saves.
          const coordinator = fresh.find((agent) => isCoordinator(agent));
          if (coordinator === undefined) {
            throw new Error(
              "The coordinator is no longer in the team. Reload the Team view first.",
            );
          }
          setRows(fresh);
          const sent = fresh.map((agent) =>
            agent === coordinator
              ? {
                  name: agent.name,
                  role: agent.role,
                  harness: next.harness,
                  model: next.model,
                  ...(sendEffort ? { effort: next.effort } : {}),
                }
              : { name: agent.name, role: agent.role, harness: agent.harness, model: agent.model },
          );
          try {
            const saved = await saveTeam(sent, revision, undefined, at);
            setRows(saved.agents ?? fresh);
            return;
          } catch (e) {
            // One retry on a stale answer; a second one is the error the composer shows.
            if (!(e instanceof ApiError && e.status === 409 && attempt === 0)) throw e;
          }
        }
      } catch (e) {
        setError(writeFailure(e));
      } finally {
        setDraft(undefined);
        setSaving(false);
      }
    },
    [saving],
  );

  const list = listFor(cards.get(value.harness)?.capabilities, models[value.harness]);
  const pickers: ComposerPickers = {
    value,
    // A coordinator runs read-only (D-059): only the harnesses whose card says so.
    harnesses: coordinatorHarnessOptions(cards),
    ready: !saving && row !== undefined && teamError === undefined,
    list,
    effort: effortLevels(list, value.model, cards.get(value.harness)?.capabilities),
    onHarness: (harness) => void save({ harness, model: "", effort: "" }),
    onModel: (model) => void save({ ...value, model }),
    onEffort: (effort) => void save({ ...value, effort }, true),
  };
  return { row, pickers, error, teamError, reloadTeam: loadTeam };
}

/** Where the chat sits: the Coordinator view's column, or a narrower pane (the Board's). */
export type ThreadVariant = "view" | "panel";

const ThreadSkeleton = () => (
  <div
    aria-hidden="true"
    className="grid min-h-0 flex-1 content-start gap-5 pt-6"
    data-slot="coordinator-skeleton"
  >
    <Skeleton className="h-11 w-2/5 justify-self-end" shape="card" />
    <div className="grid grid-cols-[28px_minmax(0,1fr)] gap-3">
      <Skeleton className="size-7 rounded-full" />
      <div className="grid gap-3">
        <Skeleton className="h-8 w-3/4" shape="card" />
        <Skeleton className="h-28" shape="card" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  </div>
);

/** The coordinator's lamp state and line: a running turn reads as working at once. */
function headState(running: boolean, view: CoordinatorStateView | undefined) {
  const state = coordinatorCardState(view);
  if (running && state !== "working") return { state: "working" as const, text: "Working" };
  return { state, text: coordinatorStateText(view) };
}

/** Where the density choice lives (MET-1068): summary folds each turn, full opens them. */
export const DENSITY_KEY = "harnessd.coordinator.density";

/** The stored density: full opens every fold, as Ctrl+O does; anything else is summary. */
function readDensityFull(): boolean {
  try {
    return localStorage.getItem(DENSITY_KEY) === "full";
  } catch {
    return false;
  }
}

/**
 * The density switch (MET-1068): Summary folds a finished turn's activity into its one
 * summary row, Full opens every fold. It is the same state as Ctrl+O, and it persists.
 */
function DensitySwitch({ full, onChange }: { full: boolean; onChange: (full: boolean) => void }) {
  return (
    <fieldset
      className="m-0 flex shrink-0 border-0 p-0 max-md:hidden"
      data-slot="coordinator-density"
    >
      <legend className="sr-only">Activity density (Ctrl O)</legend>
      <div className="inline-flex rounded-md bg-muted p-0.5 text-xs">
        {(
          [
            ["summary", "Summary"],
            ["full", "Full"],
          ] as const
        ).map(([id, label]) => {
          const on = (id === "full") === full;
          return (
            <label
              className={cn(
                "flex h-7 cursor-pointer items-center rounded-sm px-2.5 transition-[color,background-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none pointer-coarse:min-h-11",
                on
                  ? "bg-background font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              key={id}
              title={id === "full" ? "Open every step (Ctrl O)" : "Fold each turn (Ctrl O)"}
            >
              <input
                checked={on}
                className="sr-only"
                data-density={id}
                name="coordinator-density"
                onChange={() => onChange(id === "full")}
                type="radio"
                value={id}
              />
              {label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * The .coord-head of the prototype: the coordinator as a teammate, its state, and Stop.
 * Under 768 px it is one line (MET-1068): a 28 px avatar, the thread trigger, the state
 * word and Stop; the name and the role chip step out, since the avatar carries them.
 */
function ThreadHeader({
  agent,
  running,
  row,
  view,
  variant,
  onStop,
  threadMenu,
  density,
}: {
  /** The thread list's trigger (MET-1029), when the list is a sheet or folded. */
  threadMenu?: ReactNode;
  running: boolean;
  row: TeamAgent | undefined;
  agent: AgentView | undefined;
  view: CoordinatorStateView | undefined;
  variant: ThreadVariant;
  onStop: () => void;
  density?: { full: boolean; onChange: (full: boolean) => void } | undefined;
}) {
  const { state, text } = headState(running, view);
  const also = coordinatorAlsoText(view);
  const wide = variant === "view";
  const avatar = (size: 56 | 28, className?: string) => (
    <AgentAvatar
      agentRole="coordinator"
      character={agent?.character ?? row?.character}
      {...(className === undefined ? {} : { className })}
      name={agent?.name ?? row?.name ?? "coordinator"}
      ringEnter={false}
      size={size}
      state={state}
      stateMotion
    />
  );
  return (
    <header
      className={cn(
        "flex shrink-0 items-center border-b",
        wide ? "gap-4 pb-4 max-md:gap-2 max-md:pb-3" : "gap-3 px-3 py-3",
        threadMenu !== undefined && wide && "md:flex-wrap md:gap-y-3",
      )}
      data-slot="coordinator-head"
    >
      {wide ? (
        <>
          {avatar(56, "max-md:hidden")}
          {avatar(28, "md:hidden")}
        </>
      ) : (
        avatar(28)
      )}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-1",
          threadMenu !== undefined && "flex-1",
          wide && "max-md:hidden",
        )}
      >
        <span
          className={cn("truncate", wide ? "team-name" : "font-semibold text-sm")}
          data-coordinator-name=""
        >
          {row?.name ?? "coordinator"}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <RoleChip agentRole="coordinator" />
          <span aria-live="polite" className="min-w-0 whitespace-nowrap">
            <AgentStateLamp state={state} text={text} />
          </span>
          {also !== undefined && (
            <span className="text-muted-foreground text-xs max-md:hidden">
              <span aria-hidden="true">· </span>
              {also}
            </span>
          )}
        </span>
      </div>
      {threadMenu !== undefined && (
        <div
          className={cn(
            "flex min-w-0",
            wide ? "max-md:flex-1 md:order-last md:w-full" : "order-last w-full",
          )}
        >
          {threadMenu}
        </div>
      )}
      {wide && (
        // The phone's one line keeps the state word: a lamp shape and a word, never colour alone.
        <span
          aria-live="polite"
          className="min-w-0 max-w-[40%] shrink truncate md:hidden"
          data-slot="coordinator-head-state"
        >
          <AgentStateLamp className="max-w-full truncate" state={state} text={text} />
        </span>
      )}
      {density !== undefined && (
        <div className={cn(threadMenu === undefined && "ml-auto", "max-md:hidden")}>
          <DensitySwitch full={density.full} onChange={density.onChange} />
        </div>
      )}
      {running && (
        <Button
          aria-keyshortcuts="Meta+. Control+."
          aria-label="Stop the coordinator's turn"
          className={cn(threadMenu === undefined && density === undefined && "ml-auto")}
          onClick={onStop}
          size="sm"
          variant="outline"
        >
          <SquareIcon aria-hidden="true" />
          <span className="max-md:sr-only">Stop</span>
          <KeyHint keys={["⌘."]} />
        </Button>
      )}
    </header>
  );
}

/** An owner message: a right-aligned bubble on the raised surface, with no character. */
function OwnerBubble({
  children,
  enter,
  failed,
  rowKey,
}: {
  children: ReactNode;
  enter: boolean;
  failed?: boolean;
  /** The row's key, for Show earlier's scroll anchor. */
  rowKey: string;
}) {
  return (
    <div
      className={cn(
        "max-w-[72%] justify-self-end rounded-xl rounded-br-sm border bg-muted px-4 py-3",
        failed && "border-destructive/40 bg-error-surface",
        enter && ENTER,
      )}
      data-enter={enter ? "" : undefined}
      data-anchor-key={rowKey}
      data-owner="true"
      data-row-key={rowKey}
    >
      {children}
    </div>
  );
}

/**
 * How a message sent during a turn reached it (D-107, MET-1055): an icon and words, never
 * colour alone. Queued stays until the turn it waits for starts; steered stays as a record.
 */
function DeliveryMark({ delivery }: { delivery: "queued" | "steered" }) {
  const queued = delivery === "queued";
  const Icon = queued ? ClockIcon : CornerDownRightIcon;
  return (
    <p
      className="mt-1.5 flex items-start justify-end gap-1.5 text-muted-foreground text-xs"
      data-delivery={delivery}
      data-slot="coordinator-delivery"
    >
      <Icon aria-hidden="true" className="mt-[calc((1lh-0.75rem)/2)] size-3 shrink-0" />
      {queued ? "Queued, sends when this turn ends" : "Steered into the running turn"}
    </p>
  );
}

/** The new-message motion (motion.md): fade in and rise 6 px over 260 ms, --ease-out. */
const ENTER = "animate-chat-entry motion-reduce:animate-none";

function PendingBubble({
  message,
  enter,
  onRetry,
}: {
  message: ThreadState["pending"][number];
  enter: boolean;
  /** Undefined while the thread is archived: Retry is off and posts nothing (R9). */
  onRetry: ((key: string) => void) | undefined;
}) {
  if (message.state === "pending") {
    return (
      <OwnerBubble enter={enter} rowKey={message.key}>
        <p className="whitespace-pre-wrap text-muted-foreground text-sm">{message.text}</p>
      </OwnerBubble>
    );
  }
  return (
    <OwnerBubble enter={enter} failed rowKey={message.key}>
      <p className="whitespace-pre-wrap text-sm">{message.text}</p>
      <p className="mt-1 flex items-center gap-2 text-xs">
        <span className="text-destructive-foreground" role="alert">
          {pendingErrorText(message.error)}
        </span>
        <button
          className={cn(
            "rounded-sm font-medium underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
            HIT_COARSE,
          )}
          data-slot="coordinator-retry"
          disabled={onRetry === undefined}
          onClick={() => onRetry?.(message.key)}
          type="button"
        >
          Retry
        </button>
      </p>
    </OwnerBubble>
  );
}

/** The compaction divider: a hairline across the column, the summary behind one toggle. */
function CompactionDivider({ summary, rowKey }: { summary: string; rowKey: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className="grid gap-2"
      data-anchor-key={rowKey}
      data-row-key={rowKey}
      data-slot="coordinator-compaction"
    >
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
        <button
          aria-expanded={open}
          className={cn(
            "flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-muted-foreground text-xs outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:border-input hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            HIT_COARSE,
          )}
          onClick={() => setOpen((o) => !o)}
          type="button"
        >
          Earlier messages summarized
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              "size-3 transition-transform duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </button>
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
      </div>
      <Expand open={open}>
        <div className="chat-prose rounded-lg border bg-muted px-4 py-3 text-sm">
          <Markdown text={summary} />
        </div>
      </Expand>
    </div>
  );
}

/** The act-card shell (prototype .act-card): surface, hairline, 14 px radius, second shadow. */
const ACT_CARD = "min-w-0 overflow-hidden rounded-xl border bg-card shadow-[var(--shadow-2)]";

/** One created issue in the plan card: its key, its title, and the call behind it. */
function PlanRow({ part, onOpenIssue }: { part: PlanPart; onOpenIssue: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const { call } = part;
  return (
    <li
      className="border-t"
      data-issue-key={part.key}
      data-slot="coordinator-plan-row"
      data-status={call.live ? "running" : call.status}
    >
      <div className="flex min-w-0 items-center gap-3 px-2 py-1">
        {part.key === undefined ? (
          <span className="grid w-14 shrink-0 place-items-start">
            <StatusMark live={call.live} status={call.status} />
          </span>
        ) : (
          <button
            className={cn(
              "w-14 shrink-0 rounded-sm text-left font-mono text-muted-foreground text-xs underline decoration-transparent underline-offset-2 outline-none transition-colors duration-(--dur-hover) hover:text-foreground hover:decoration-border focus-visible:ring-2 focus-visible:ring-ring",
              HIT_COARSE,
            )}
            onClick={() => onOpenIssue(part.key as string)}
            type="button"
          >
            {part.key}
          </button>
        )}
        <button
          aria-expanded={open}
          className={cn(
            "flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-sm outline-none transition-colors duration-(--dur-hover) hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
            HIT_COARSE,
          )}
          onClick={() => setOpen((o) => !o)}
          type="button"
        >
          <span className="line-clamp-2 min-w-0 flex-1 py-1">{part.title}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-placeholder transition-transform duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </button>
      </div>
      <Expand open={open}>
        <ToolCallDetails entry={call} onOpenIssue={onOpenIssue} />
      </Expand>
    </li>
  );
}

/** The plan card: one turn's created issues, from its `harnessd ctl issue create` calls. */
function PlanCard({
  item,
  onOpenIssue,
}: {
  item: Extract<GroupItem, { kind: "plan" }>;
  onOpenIssue: (key: string) => void;
}) {
  const made = item.parts.filter((p) => p.key !== undefined).length;
  const total = item.parts.length;
  return (
    <article aria-label="Plan" className={ACT_CARD} data-slot="coordinator-plan">
      <div className="flex items-center gap-3 px-4 pt-4 pb-3">
        <ListTreeIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <h3 className="act-title">Plan</h3>
        <span className="ml-auto text-muted-foreground text-xs tabular-nums">
          {made === total
            ? `${total} ${total === 1 ? "issue" : "issues"} created`
            : `${made} of ${total} created`}
        </span>
      </div>
      <ul className="px-2">
        {item.parts.map((part) => (
          <PlanRow key={part.call.key} onOpenIssue={onOpenIssue} part={part} />
        ))}
      </ul>
      <div className="border-t bg-muted px-4 py-3 text-muted-foreground text-xs">
        {item.state === undefined
          ? "Created in Linear by harnessd ctl."
          : `Created in ${item.state} by harnessd ctl.`}
      </div>
    </article>
  );
}

/** The merge card (prototype .merge-card): a PR the Studio read lists as merged today. */
function MergeCard({
  merge,
  onOpenIssue,
}: {
  merge: StudioMerge;
  onOpenIssue: (key: string) => void;
}) {
  return (
    <div
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl border bg-card px-4 py-3"
      data-pr={merge.pr}
      data-slot="coordinator-merge"
    >
      <span
        aria-hidden="true"
        className="grid size-9 place-items-center rounded-full bg-success text-(--gel-ink)"
      >
        <GitMergeIcon className="size-4.5 stroke-[2.25]" />
      </span>
      <div className="min-w-0">
        <p className="whitespace-nowrap font-semibold text-sm">PR #{merge.pr} merged</p>
        <p className="line-clamp-2 text-muted-foreground text-xs">
          <span className="font-mono">{merge.key}</span> · {merge.title} ·{" "}
          <time className="tabular-nums" dateTime={merge.mergedAt}>
            {localClock(merge.mergedAt)}
          </time>
        </p>
      </div>
      <Button
        aria-label={`Open ${merge.key}`}
        data-slot="coordinator-merge-open"
        onClick={() => onOpenIssue(merge.key)}
        size="sm"
        variant="ghost"
      >
        Open
      </Button>
    </div>
  );
}

/** One coordinator entry inside its group. */
function GroupEntry({
  entry,
  onOpenIssue,
  onAnswer,
  onRetryAnswer,
}: {
  entry: ChatEntry;
  onOpenIssue: (key: string) => void;
  onAnswer: (questionId: string, input: { option?: string; answer?: string }) => void;
  onRetryAnswer: (questionId: string) => void;
}) {
  switch (entry.kind) {
    case "message":
    case "streaming":
      return (
        <div
          className="chat-prose min-w-0 [&_:is(p,ul,ol)]:text-wrap"
          data-slot={entry.kind === "streaming" ? "coordinator-streaming" : undefined}
        >
          <Markdown streaming={entry.kind === "streaming"} text={entry.text} />
        </div>
      );
    case "question":
      return (
        <CoordinatorQuestionCard
          answer={entry.answer}
          onAnswer={onAnswer}
          onOpenIssue={onOpenIssue}
          onRetry={onRetryAnswer}
          pending={entry.pending}
          progress={entry.progress}
          question={entry.question}
        />
      );
    case "notice":
      return <CoordinatorNoticeCard notice={entry.notice} onOpenIssue={onOpenIssue} />;
    default:
      return null;
  }
}

/**
 * Which rendered keys play the entrance. A key decides once, on its first render: it enters
 * only if it arrived live. A key already on screen never starts the motion later, so a
 * streamed reply that turns durable, or a pending bubble the echo confirms, stays still.
 * The function is stable, so a memoized row can take it as a prop.
 */
type Enters = (key: string, arrival?: string) => boolean;

function useEntrances(live: ReadonlySet<string>): Enters {
  const decided = useRef(new Map<string, boolean>());
  return useCallback(
    (key: string, arrival: string = key): boolean => {
      const known = decided.current.get(key);
      if (known !== undefined) return known;
      const enter = live.has(arrival);
      decided.current.set(key, enter);
      return enter;
    },
    [live],
  );
}

/**
 * The thread's rows, rebuilt only from what changed (MET-1025). The stored entries are a
 * memo of the items, turn records, echo keys and answers; a streamed delta changes none of
 * them, so it rebuilds only the live tail. Rows and group items that did not change keep
 * their previous objects, so their memoized components skip rendering.
 */
function useThreadRows(state: ThreadState, merges: readonly StudioMerge[]): ChatRow[] {
  const { items, turns, echoKeys, answers, pendingAnswers } = state;
  const { reasoningBlocks, buffers, assistantTurns, pending, usage } = state;
  const lastDurable = useRef<ChatEntry[]>([]);
  const lastTail = useRef<ChatEntry[]>([]);
  const lastDurableRows = useRef<ChatRow[]>([]);
  const lastTailRows = useRef<ChatRow[]>([]);
  const durable = useMemo(() => {
    const next = reuseEntries(
      lastDurable.current,
      durableView({ items, turns, echoKeys, answers, pendingAnswers }),
    );
    lastDurable.current = next;
    return next;
  }, [items, turns, echoKeys, answers, pendingAnswers]);
  // The durable rows never see the live tail (review R1): a streamed delta leaves this
  // memo, and the walk over the whole thread, alone.
  const durableRows = useMemo(() => {
    const next = reuseRows(lastDurableRows.current, chatRows(durable, merges, items));
    lastDurableRows.current = next;
    return next;
  }, [durable, merges, items]);
  const shown = useMemo(() => shownMerges(durableRows), [durableRows]);
  const tail = useMemo(() => {
    const next = reuseEntries(
      lastTail.current,
      liveView({ turns, reasoningBlocks, buffers, assistantTurns, pending }),
    );
    lastTail.current = next;
    return next;
  }, [turns, reasoningBlocks, buffers, assistantTurns, pending]);
  return useMemo(() => {
    const { keep, rows } = tailRows(durableRows, shown, tail, merges, items, usage);
    if (rows.length === 0) {
      lastTailRows.current = [];
      return durableRows;
    }
    const next = reuseRows(lastTailRows.current, rows);
    lastTailRows.current = next;
    return [...durableRows.slice(0, keep), ...next];
  }, [durableRows, shown, tail, merges, items, usage]);
}

interface RowHandlers {
  onOpenIssue: (key: string) => void;
  /** Undefined while the thread is archived (MET-1029 R9). */
  onRetry: ((key: string) => void) | undefined;
  onAnswer: (questionId: string, input: { option?: string; answer?: string }) => void;
  onRetryAnswer: (questionId: string) => void;
}

/** One coordinator group item. Memoized: an item whose object did not change skips. */
const GroupItemView = memo(function GroupItemView({
  item,
  enter,
  onOpenIssue,
  onAnswer,
  onRetryAnswer,
}: Omit<RowHandlers, "onRetry"> & { item: GroupItem; enter: boolean }) {
  return (
    <div
      className={cn("min-w-0", enter && ENTER)}
      data-anchor-key={item.key}
      data-enter={enter ? "" : undefined}
    >
      {item.kind === "plan" ? (
        <PlanCard item={item} onOpenIssue={onOpenIssue} />
      ) : item.kind === "merge" ? (
        <MergeCard merge={item.merge} onOpenIssue={onOpenIssue} />
      ) : item.kind === "thinking" ? (
        <ThinkingFold item={item} onOpenIssue={onOpenIssue} />
      ) : item.kind === "result" ? (
        <CtlResultCard item={item} onOpenIssue={onOpenIssue} />
      ) : (
        <GroupEntry
          entry={item.entry}
          onAnswer={onAnswer}
          onOpenIssue={onOpenIssue}
          onRetryAnswer={onRetryAnswer}
        />
      )}
    </div>
  );
});

/**
 * One row of the thread: an owner bubble, a compaction divider, or a coordinator group.
 * Memoized on the row object (MET-1025): an idle thread, or a token streaming into the last
 * group, renders no other row.
 */
const ThreadRow = memo(function ThreadRow({
  row,
  enters,
  avatar,
  agent,
  onOpenIssue,
  onRetry,
  onAnswer,
  onRetryAnswer,
}: RowHandlers & {
  row: ChatRow;
  enters: Enters;
  /**
   * The gutter avatar's state: the live state on the last turn, idle on the rest. False when
   * the group continues the turn above it (MET-1068): one avatar per turn.
   */
  avatar: AgentAvatarState | false;
  agent: AgentView | undefined;
}) {
  if (row.kind === "divider") {
    const entry = row.entry as Extract<ChatEntry, { kind: "compaction" }>;
    return <CompactionDivider rowKey={row.key} summary={entry.summary} />;
  }
  if (row.kind === "owner") {
    const enter = enters(row.key);
    return row.entry.kind === "pending" ? (
      <PendingBubble enter={enter} message={row.entry.message} onRetry={onRetry} />
    ) : (
      <OwnerBubble enter={enter} rowKey={row.key}>
        <p className="whitespace-pre-wrap text-sm">
          {row.entry.kind === "message" ? row.entry.text : ""}
        </p>
        {row.entry.kind === "message" && row.entry.delivery !== undefined && (
          <DeliveryMark delivery={row.entry.delivery} />
        )}
      </OwnerBubble>
    );
  }
  const first = row.items[0];
  // A new group enters whole, its character with it; inside it nothing moves twice.
  const groupEnters = first !== undefined && enters(row.key, arrivalKey(first));
  if (groupEnters) for (const item of row.items) enters(item.key, "");
  return (
    <div
      className={cn("grid grid-cols-[28px_minmax(0,1fr)] gap-3", groupEnters && ENTER)}
      data-enter={groupEnters ? "" : undefined}
      data-row-key={row.key}
      data-slot="coordinator-group"
    >
      <span className="sticky top-6 self-start" data-slot="coordinator-gutter">
        {avatar !== false && (
          <AgentAvatar
            agentRole="coordinator"
            mark={false}
            character={agent?.character}
            name={agent?.name ?? "coordinator"}
            ringEnter={false}
            size={28}
            state={avatar}
          />
        )}
      </span>
      <div className="grid min-w-0 gap-3">
        {row.items.map((item) => (
          <GroupItemView
            enter={enters(item.key, arrivalKey(item))}
            item={item}
            key={item.key}
            onAnswer={onAnswer}
            onOpenIssue={onOpenIssue}
            onRetryAnswer={onRetryAnswer}
          />
        ))}
      </div>
    </div>
  );
});

/**
 * The row index whose avatar stands for each group's turn (MET-1068): a group after an owner
 * message the running turn took in (steered) continues that turn, so it points at the group
 * above it. Any other group starts its own turn and points at itself.
 */
export function turnHeads(rows: readonly ChatRow[]): number[] {
  const heads: number[] = [];
  let head = -1;
  let steered = false;
  rows.forEach((row, index) => {
    if (row.kind === "group") {
      head = steered && head >= 0 ? head : index;
      steered = false;
    } else if (row.kind === "owner") {
      steered = row.entry.kind === "message" && row.entry.delivery === "steered";
    } else {
      head = -1;
      steered = false;
    }
    heads[index] = row.kind === "group" ? head : index;
  });
  return heads;
}

/**
 * The thread's first item is loaded (MET-1025 review R9): a quiet line where the Show
 * earlier button was. It takes the focus the button had, so it shows a focus ring.
 */
function StartMarker({ ref }: { ref: Ref<HTMLParagraphElement> }) {
  return (
    <p
      className="flex items-center gap-3 rounded-md px-1 py-1.5 text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-slot="coordinator-start"
      ref={ref}
      tabIndex={-1}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      Start of the conversation
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </p>
  );
}

/**
 * Show earlier (MET-1025, D-016): a hairline across the column with one pill, the same
 * shape as the compaction divider. One button through every state, so the focus stays on
 * it: Show earlier messages, then Loading while the read runs, then Retry with the reason
 * beside it when the read fails.
 */
function ShowEarlier({ history, onLoad }: { history: EarlierHistory; onLoad: () => void }) {
  const loading = history.status === "loading";
  const failed = history.status === "error";
  const reason = useId();
  return (
    <div className="grid justify-items-center gap-2" data-slot="coordinator-earlier">
      <div className="flex w-full items-center gap-3">
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
        <button
          aria-describedby={failed ? reason : undefined}
          aria-disabled={loading || undefined}
          className={cn(
            "flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-muted-foreground text-xs outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:border-input hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-progress aria-disabled:hover:border-border aria-disabled:hover:text-muted-foreground",
            HIT_COARSE,
          )}
          data-slot="coordinator-earlier-button"
          data-state={history.status}
          onClick={() => {
            if (!loading) onLoad();
          }}
          type="button"
        >
          {loading ? (
            <Spinner aria-hidden="true" className="size-3" />
          ) : failed ? (
            <RotateCwIcon aria-hidden="true" className="size-3" />
          ) : (
            <ArrowUpIcon aria-hidden="true" className="size-3" />
          )}
          {loading ? "Loading earlier messages" : failed ? "Retry" : "Show earlier messages"}
        </button>
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
      </div>
      {failed && (
        <p className="flex items-start gap-2 text-xs" id={reason} role="alert">
          <span
            aria-hidden="true"
            className="mt-[calc((1lh-0.5rem)/2)] inline-block size-2 shrink-0 rounded-full bg-error"
          />
          <span>Could not load earlier messages. {history.error}</span>
        </p>
      )}
    </div>
  );
}

/** Where the first row in view sat before Show earlier ran: its key and its top offset. */
interface ScrollAnchor {
  key: string;
  offset: number;
}

/** The first row whose bottom is below the scroller's top edge: the row the owner sees. */
/**
 * The first item in view, by its own stable key (review R3): an owner message, a
 * compaction divider or one item of a group. A group's key comes from the row above it,
 * so a prepend can rename or refill a group; an item's key never changes.
 */
function visibleRow(scroller: HTMLElement): ScrollAnchor | undefined {
  const top = scroller.getBoundingClientRect().top;
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-anchor-key]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom > top) return { key: row.dataset.anchorKey ?? "", offset: box.top - top };
  }
  return undefined;
}

/** The scrollable thread: every entry in order, newest at the bottom, kept there. */
const ThreadList = memo(function ThreadList({
  agent,
  state,
  live,
  merges,
  liveState,
  variant,
  history,
  onShowEarlier,
  onOpenIssue,
  onRetry,
  onAnswer,
  onRetryAnswer,
  archivedEmpty = false,
  character,
}: RowHandlers & {
  /** The header's character (MET-1068), so the empty state shows the same face. */
  character?: AgentView["character"] | undefined;
  /** The thread is archived: its empty state says so, since nothing can be sent. */
  archivedEmpty?: boolean;
  state: ThreadState;
  live: ReadonlySet<string>;
  merges: readonly StudioMerge[];
  liveState: AgentAvatarState;
  agent: AgentView | undefined;
  variant: ThreadVariant;
  history: EarlierHistory;
  onShowEarlier: () => void;
}) {
  const rows = useThreadRows(state, merges);
  const enters = useEntrances(live);
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const anchor = useRef<ScrollAnchor | undefined>(undefined);
  const onScroll = () => {
    const el = scroller.current;
    if (el === null) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  };
  const pinToBottom = useCallback(() => {
    const el = scroller.current;
    if (el === null || !pinned.current) return;
    el.scrollTop = el.scrollHeight;
  }, []);
  useLayoutEffect(pinToBottom);
  // Show earlier keeps the row in view still (MET-1025): the thread sets overflow-anchor
  // none for its own pinning, so the older rows above would push it down. After each
  // render while the read runs, the row goes back to its offset; the anchor clears once
  // the read settles.
  useLayoutEffect(() => {
    const el = scroller.current;
    const held = anchor.current;
    if (el === null || held === undefined) return;
    // A failed read adds no rows: only the alert line grows above them. Keep the scroll as
    // it is, so the Retry button and its reason stay in view.
    if (history.status === "error") {
      anchor.current = undefined;
      return;
    }
    const row = el.querySelector<HTMLElement>(`[data-anchor-key="${CSS.escape(held.key)}"]`);
    if (row !== null) {
      const offset = row.getBoundingClientRect().top - el.getBoundingClientRect().top;
      el.scrollTop += offset - held.offset;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
    }
    if (history.status !== "loading") anchor.current = undefined;
  });
  const showEarlier = useCallback(() => {
    const el = scroller.current;
    anchor.current = el === null ? undefined : visibleRow(el);
    onShowEarlier();
  }, [onShowEarlier]);
  // The button leaves when no older history is left: the focus goes to the start marker
  // that takes its place, a visible target (review R9), not to the page body.
  const startMarker = useRef<HTMLParagraphElement>(null);
  const hadEarlier = useRef(history.earlier);
  useLayoutEffect(() => {
    const lost = hadEarlier.current && !history.earlier && document.activeElement === document.body;
    hadEarlier.current = history.earlier;
    if (lost) startMarker.current?.focus({ preventScroll: true });
  }, [history.earlier]);
  const hasRows = rows.length > 0;
  useLayoutEffect(() => {
    if (!hasRows || content.current === null) return;
    const observer = new ResizeObserver(pinToBottom);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [hasRows, pinToBottom]);
  if (rows.length === 0) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 text-center"
        data-slot="coordinator-empty"
      >
        <AgentAvatar
          agentRole="coordinator"
          character={character ?? agent?.character}
          name={agent?.name ?? "coordinator"}
          ringEnter={false}
          size={56}
          state="idle"
        />
        <StateNote
          className="max-w-xs text-left"
          word={archivedEmpty ? "No messages" : "Ready for a message"}
        >
          {archivedEmpty
            ? "This thread was archived before anyone wrote in it."
            : "Ask the coordinator to grill an issue, move a card or check the loop. Enter sends."}
        </StateNote>
      </div>
    );
  }
  const heads = turnHeads(rows);
  const lastGroup = rows.findLastIndex((row) => row.kind === "group");
  // The live state rides on the avatar of the last group's turn, which may sit higher up.
  const liveHead = heads[lastGroup] ?? lastGroup;
  return (
    <div
      className={cn(
        "coord-thread min-h-0 flex-1 outline-none [overflow-anchor:none]",
        variant === "panel" && "px-3",
      )}
      data-slot="coordinator-thread-list"
      onScroll={onScroll}
      ref={scroller}
      role="log"
      aria-label="Conversation"
      tabIndex={-1}
    >
      <div className="grid min-w-0 gap-5" ref={content}>
        {history.earlier && <ShowEarlier history={history} onLoad={showEarlier} />}
        {!history.earlier && history.start === true && <StartMarker ref={startMarker} />}
        {rows.map((row, index) => (
          <ThreadRow
            agent={agent}
            avatar={heads[index] !== index ? false : index === liveHead ? liveState : "idle"}
            enters={enters}
            key={row.key}
            onAnswer={onAnswer}
            onOpenIssue={onOpenIssue}
            onRetry={onRetry}
            onRetryAnswer={onRetryAnswer}
            row={row}
          />
        ))}
      </div>
    </div>
  );
});

/**
 * The whole chat: header, thread and composer. The Coordinator view centres it in an
 * 820 px column (`variant="view"`); the Board's pane fills its narrower width with the
 * 28 px header avatar. The thread scrolls and the composer stays.
 */
export const CoordinatorThread = memo(function CoordinatorThread({
  onOpenIssue = signalOpenIssue,
  variant = "panel",
  setViewCommands,
  threadId,
  mainId,
  describeBusy,
  archived,
  threadMenu,
  draft,
}: {
  onOpenIssue?: (key: string) => void;
  variant?: ThreadVariant;
  /** The shell's palette hook: the Coordinator view passes it for the expand-all command. */
  setViewCommands?: ((commands: readonly ViewCommand[]) => void) | undefined;
  /** The named thread on screen (MET-1029); undefined is Main. */
  threadId?: string | undefined;
  /** Main's own id from the thread list. */
  mainId?: string | undefined;
  /** The line a 409 busy shows, from the id of the thread whose turn runs. */
  describeBusy?: ((runningThreadId: string | undefined) => string) | undefined;
  /** Set when the thread is archived: it stays readable, its composer is off (MET-1029). */
  archived?: { name: string; onUnarchive: () => void; busy: boolean } | undefined;
  /** The folded thread list for the header, under 1024 px. */
  threadMenu?: ReactNode;
  /**
   * This thread's unsent text, kept by the view across thread switches and reloads
   * (MET-1029 R4, MET-1055). `onSent` runs on the 202, so a failed send keeps the draft.
   */
  draft?:
    | { initial: string; onChange: (text: string) => void; onSent?: (text: string) => void }
    | undefined;
}) {
  const chat = useCoordinatorThread(threadId, mainId, describeBusy, draft?.onSent);
  // The unread badge counts Main only (MET-340): a topic thread's seqs never mark it seen.
  useMarkSeen(
    chat.state.items,
    chat.state.lastSeq,
    chat.history,
    chat.status.kind === "ready" && threadId === undefined,
  );
  const pickers = useCoordinatorPickers();
  const agent = useCoordinatorAgent(pickers.row?.name);
  const coordinator = useCoordinatorState(threadId, mainId);
  const merges = useMergedToday();
  // A 'waiting on you' link asks for one question card: keep the ask until the card is
  // rendered, then scroll to it and put the focus in it (MET-315).
  const [focusQuestion, setFocusQuestion] = useState<string | undefined>(undefined);
  // The question cards live in Main (MET-340): only Main takes the ask. A topic thread
  // leaves it pending, so Main takes it when the link's navigation mounts it (R5).
  useEffect(() => {
    if (threadId !== undefined) return;
    const want = takeQuestionFocus();
    if (want !== undefined) setFocusQuestion(want);
    const onFocus = () => {
      const next = takeQuestionFocus();
      if (next !== undefined) setFocusQuestion(next);
    };
    window.addEventListener(QUESTION_FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(QUESTION_FOCUS_EVENT, onFocus);
  }, [threadId]);
  useEffect(() => {
    if (focusQuestion === undefined || chat.status.kind !== "ready") return;
    const card = document.querySelector<HTMLElement>(`[data-question-card="${focusQuestion}"]`);
    if (card === null) return;
    // Reduced motion stops the scroll too (DESIGN.md): ask the media query, since an
    // explicit behavior here would override the CSS scroll-behavior rule (motion review).
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    card.focus({ preventScroll: true });
    setFocusQuestion(undefined);
    // The status flip is what renders the card: the read fills the thread before it
    // reports ready, so the effect runs again exactly once the card can exist.
  }, [focusQuestion, chat.status.kind]);
  // Stop's keys (MET-380): Esc, also from the composer, and Cmd or Ctrl and the period as
  // the alias, only while a turn runs. The listener runs in the capture phase, so the
  // detail pane's own Esc sees the key handled. An open dialog, menu or list owns Esc.
  const { running, stop } = chat;
  useEffect(() => {
    if (!running) return;
    const onKey = (event: KeyboardEvent) => {
      // The rename field owns Esc: it cancels the rename and never stops the turn (R6).
      if ((event.target as Element | null)?.closest?.("[data-thread-rename]")) return;
      const overlayOpen =
        document.querySelector("[role=dialog], [role=menu], [role=listbox]") !== null;
      if (!isStopShortcut(event, { running, overlayOpen })) return;
      event.preventDefault();
      stop();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [running, stop]);
  // Ctrl+O folds or opens every step of the thread, composer included (MET-380).
  // The density switch is the same state, kept in localStorage (MET-1068).
  const [expand, setExpand] = useState(() => ({ all: readDensityFull(), version: 0 }));
  const setFull = useCallback((full: boolean) => {
    try {
      localStorage.setItem(DENSITY_KEY, full ? "full" : "summary");
    } catch {
      // A full or blocked storage keeps the choice for this visit only.
    }
    setExpand((value) => ({ all: full, version: value.version + 1 }));
  }, []);
  const expandAll = useRef(expand.all);
  expandAll.current = expand.all;
  const toggleAll = useCallback(() => setFull(!expandAll.current), [setFull]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isExpandAllShortcut(event)) return;
      event.preventDefault();
      toggleAll();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleAll]);
  // The palette lists the same toggle with its key, while the chat is the active view.
  useEffect(() => {
    setViewCommands?.([expandAllCommand(expand.all, toggleAll)]);
  }, [setViewCommands, expand.all, toggleAll]);
  const wide = variant === "view";
  return (
    <ExpandAllContext.Provider value={expand}>
      <SubagentProgressContext.Provider value={chat.progress}>
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            wide && "mx-auto w-full max-w-[820px] px-6 pt-4 pb-6 max-md:px-4 max-md:pb-4",
          )}
          data-slot="coordinator-thread"
          data-variant={variant}
        >
          <ThreadHeader
            agent={agent}
            onStop={chat.stop}
            row={pickers.row}
            running={chat.running}
            threadMenu={threadMenu}
            variant={variant}
            view={coordinator}
            density={wide ? { full: expand.all, onChange: setFull } : undefined}
          />
          {chat.status.kind === "loading" && <ThreadSkeleton />}
          {chat.status.kind === "error" && (
            <div
              className="flex min-h-0 flex-1 flex-col justify-center"
              data-slot="coordinator-fault"
            >
              <ReadFault
                className="mx-auto w-full max-w-md"
                onRetry={() => void chat.reload()}
                text={`Could not load the coordinator chat: ${chat.status.error}`}
                word="Not read"
              />
            </div>
          )}
          {chat.status.kind === "ready" && (
            <ThreadList
              agent={agent}
              character={agent?.character ?? pickers.row?.character}
              history={chat.history}
              live={chat.live}
              liveState={headState(chat.running, coordinator).state}
              merges={merges}
              onAnswer={chat.answer}
              onOpenIssue={onOpenIssue}
              // An archived thread sends nothing: its failed sends keep a Retry that is off.
              onRetry={archived === undefined ? chat.retry : undefined}
              onRetryAnswer={chat.retryAnswer}
              archivedEmpty={archived !== undefined}
              onShowEarlier={chat.loadEarlier}
              state={chat.state}
              variant={variant}
            />
          )}
          <div className={cn("mt-4 grid gap-2", !wide && "mx-3 mb-3")}>
            {archived !== undefined && (
              <div
                className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted px-3 py-2 text-sm"
                data-slot="thread-archived"
              >
                <ArchiveIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{archived.name}</span> is archived. Read it here, or
                  unarchive it to send again.
                </span>
                <Button
                  aria-keyshortcuts="Shift+A"
                  disabled={archived.busy}
                  onClick={archived.onUnarchive}
                  size="sm"
                  variant="outline"
                >
                  <ArchiveRestoreIcon aria-hidden="true" />
                  Unarchive
                  <KeyHint keys={["⇧A"]} />
                </Button>
              </div>
            )}
            <CoordinatorComposer
              disabled={archived !== undefined}
              error={chat.sendError ?? pickers.error}
              initialDraft={draft?.initial}
              onDraftChange={draft?.onChange}
              onSend={chat.send}
              pickers={pickers.pickers}
              running={chat.running}
            />
          </div>
        </div>
      </SubagentProgressContext.Provider>
    </ExpandAllContext.Provider>
  );
});
