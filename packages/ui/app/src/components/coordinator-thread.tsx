// The coordinator chat (MET-313): the thread and the composer, shared by the Coordinator
// view and the Board's detail-pane panel. The state is lib/coordinator.ts's reducer: the
// one GET /api/coordinator/messages read on mount and at every snapshot-required, and the
// coordinator.* events of the page's one event stream (D-024) merged into it. A send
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
  ChevronDownIcon,
  GitMergeIcon,
  ListTreeIcon,
  RotateCwIcon,
  SquareIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, readAgents, readStudio, request } from "../api.ts";
import { arrivalKey, chatRows, type GroupItem, type PlanPart } from "../lib/chatCards.ts";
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
  expirePending,
  expirePendingAnswer,
  failPending,
  failPendingAnswer,
  LAST_SEEN_EVENT,
  markAccepted,
  markChatSeen,
  mergeAnswerItem,
  mergeItems,
  newThreadState,
  PENDING_TIMEOUT_MS,
  pendingErrorText,
  QUESTION_FOCUS_EVENT,
  readLastSeen,
  retryPending,
  retryPendingAnswer,
  runningTurn,
  type ThreadState,
  takeQuestionFocus,
  threadView,
  unconfirmedAccepted,
  unreadCount,
} from "../lib/coordinator.ts";
import { sharedEvents } from "../lib/events.ts";
import { newIdempotencyKey, type WriteFailure, writeFailure } from "../lib/issue-writes.ts";
import { renderMarkdown } from "../lib/markdown.tsx";
import { projectPath, selectedProject } from "../lib/projects.ts";
import { isExpandAllShortcut, isStopShortcut } from "../lib/shortcut.ts";
import { coordinatorCardState, localClock, mergesToday } from "../lib/studio.ts";
import { readHarnesses, readHarnessModels, readTeam, saveTeam } from "../setupApi.ts";
import { AgentAvatar, type AgentAvatarState, AgentStateLamp, RoleChip } from "./agent-avatar.tsx";
import { ExpandAllContext, ThinkingFold } from "./coordinator-activity.tsx";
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

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type ChatStatus = { kind: "loading" } | { kind: "error"; error: string } | { kind: "ready" };

/**
 * The chat's state owner: one read, the one stream's events, send, retry and stop. Both
 * surfaces (the view, the panel) run their own instance; only one is mounted at a time,
 * because the pane holds one detail and the view change that opens the chat closes it.
 */
export function useCoordinatorThread() {
  const [state, setState] = useState<ThreadState>(newThreadState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [status, setStatus] = useState<ChatStatus>({ kind: "loading" });
  const [sendError, setSendError] = useState<WriteFailure | undefined>(undefined);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** The render keys of entries that arrived live: a stream item or a new send. A history
   *  read, a snapshot refill and a streaming delta never add one, so they show at once. */
  const live = useRef(new Set<string>());

  /** One thread read, from `after` (0 reads the whole thread). `background` leaves the
   *  loaded thread and its status alone when it fails (review R1): the stream and the
   *  next send retry it; `refill` rethrows so a failed snapshot read reaches the stream's
   *  retry path (MET-293). */
  const readFrom = useCallback(
    async (after: number, mode: "load" | "refill" | "background" = "load"): Promise<void> => {
      try {
        const view = await request<CoordinatorMessagesView>(
          projectPath(
            after > 0 ? `/api/coordinator/messages?after=${after}` : "/api/coordinator/messages",
          ),
        );
        // An older daemon that answers without a list is an empty thread.
        setState((s) => mergeItems(s, view.items ?? []));
        if (mode !== "background") setStatus({ kind: "ready" });
      } catch (e) {
        if (mode === "background") return;
        setStatus({ kind: "error", error: message(e) });
        if (mode === "refill") throw e;
      }
    },
    [],
  );

  const read = useCallback(
    (mode: "load" | "refill" = "load"): Promise<void> => readFrom(stateRef.current.lastSeq, mode),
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

  const postMessage = useCallback((key: string, text: string) => {
    postMessageRequest(text, key).then(
      // A functional update: a stream delta queued before this handler runs stays in
      // state, because history can never restore a live buffer (review R2).
      (accepted) => setState((s) => markAccepted(s, key, accepted)),
      (error: unknown) => {
        const failure = writeFailure(error);
        setState((s) => failPending(s, key, { code: failure.code, message: failure.message }));
        setSendError(failure);
      },
    );
  }, []);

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
      body: JSON.stringify({ turnId }),
    }).catch(() => {});
  }, []);

  // Reconciliation for every accepted send still waiting for its echo (review R1): one
  // background read from the oldest bound seq covers the later ones too. A failed read
  // is quiet; the effect re-runs on each accepted send, each durable stream event
  // (lastSeq moves) and each 10 s expiry, so a stuck older entry never blocks a newer
  // one and a later read confirms every owner message from history.
  // Reconciliation for every accepted send still waiting for its echo (review R1): one
  // background read from the oldest bound seq covers the later ones too. A failed read
  // is quiet; the effect re-runs on each accepted send, each durable stream event and
  // each 10 s expiry — anything that changes the chat's state — so a stuck older entry
  // never blocks a newer one and a later read confirms every owner message from history.
  useEffect(() => {
    const oldest = unconfirmedAccepted(state)[0];
    if (oldest === undefined) return;
    void readFrom(Math.max(0, (oldest.seq ?? 1) - 1), "background");
  }, [state, readFrom]);

  useEffect(() => {
    let alive = true;
    void read();
    const events = sharedEvents();
    const merge = (item: CoordinatorItem) => {
      if (!alive) return;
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
        if (alive) setState((s) => applyDelta(s, delta));
      }),
      // The turn's running token totals (D-083): ephemeral, the latest one is the state.
      events.subscribe("coordinator.usage", (usage) => {
        if (alive) setState((s) => applyUsage(s, usage));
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
  }, [read]);

  const running = runningTurn(state) !== undefined;
  return {
    state,
    status,
    running,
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
 * lands when the owner comes back to the tab.
 */
function useMarkSeen(lastSeq: number, ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    const mark = () => {
      if (document.visibilityState === "visible") markChatSeen(selectedProject(), lastSeq);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [lastSeq, ready]);
}

/**
 * The sidebar's unread count (MET-438): the notice and question items above the last seq
 * the owner saw in this Project's chat. One thread read, then the stream keeps it; the last
 * seen seq lives in localStorage per Project (D-091), so no daemon state is added.
 */
export function useCoordinatorUnread(): number {
  const [items, setItems] = useState<readonly CoordinatorItem[]>([]);
  const [lastSeen, setLastSeen] = useState(() => readLastSeen(selectedProject()));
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
      request<CoordinatorMessagesView>(projectPath("/api/coordinator/messages")).then(
        (view) => take(view.items ?? []),
        () => undefined,
      );
    void read();
    const events = sharedEvents();
    const one = (item: CoordinatorItem) => take([item]);
    const off = [
      events.subscribe("coordinator.question", one),
      events.subscribe("coordinator.notice", one),
    ];
    const offRefetch = events.addRefetch(read);
    const onSeen = () => setLastSeen(readLastSeen(selectedProject()));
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
  return unreadCount(items, lastSeen);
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
  return mergesToday(merges, new Date());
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
    agents.find((agent) => agent.name === name) ??
    agents.find((agent) => agent.role === "coordinator")
  );
}

/** POST /api/coordinator/messages: the 202 names the message, the turn and its first seq. */
const postMessageRequest = (text: string, idempotencyKey: string) =>
  request<CoordinatorMessageAccepted>(projectPath("/api/coordinator/messages"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, idempotencyKey }),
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

export function useCoordinatorState(): CoordinatorStateView | undefined {
  const [state, setState] = useState<CoordinatorStateView | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void request<CoordinatorStateView>(projectPath("/api/coordinator/state")).then(
      (view) => {
        if (alive && isCoordinatorStateView(view)) setState(view);
      },
      () => undefined,
    );
    const events = sharedEvents();
    const off = events.subscribe("coordinator.state", (view) => {
      if (alive && isCoordinatorStateView(view)) setState(view);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);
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

  const row = rows?.find((agent) => agent.name === "coordinator");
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
          if (!fresh.some((agent) => agent.name === "coordinator")) {
            throw new Error(
              "The coordinator is no longer in the team. Reload the Team view first.",
            );
          }
          setRows(fresh);
          const sent = fresh.map((agent) =>
            agent.name === "coordinator"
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

/** The .coord-head of the prototype: the coordinator as a teammate, its state, and Stop. */
function ThreadHeader({
  agent,
  running,
  row,
  view,
  variant,
  onStop,
}: {
  running: boolean;
  row: TeamAgent | undefined;
  agent: AgentView | undefined;
  view: CoordinatorStateView | undefined;
  variant: ThreadVariant;
  onStop: () => void;
}) {
  const { state, text } = headState(running, view);
  const also = coordinatorAlsoText(view);
  const wide = variant === "view";
  return (
    <header
      className={cn("flex shrink-0 items-center border-b", wide ? "gap-4 pb-4" : "gap-3 px-3 py-3")}
      data-slot="coordinator-head"
    >
      <AgentAvatar
        agentRole="coordinator"
        character={agent?.character ?? row?.character}
        name={agent?.name ?? row?.name ?? "coordinator"}
        ringEnter={false}
        size={wide ? 56 : 28}
        state={state}
        stateMotion
      />
      <div className="flex min-w-0 flex-col gap-1">
        <span
          className={cn("truncate", wide ? "team-name" : "font-semibold text-sm")}
          data-coordinator-name=""
        >
          {row?.name ?? "coordinator"}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <RoleChip agentRole="coordinator" />
          <span aria-live="polite" className="min-w-0">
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
      {running && (
        <Button
          aria-keyshortcuts="Meta+. Control+."
          aria-label="Stop the coordinator's turn"
          className="ml-auto"
          onClick={onStop}
          size="sm"
          variant="outline"
        >
          <SquareIcon aria-hidden="true" />
          Stop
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
}: {
  children: ReactNode;
  enter: boolean;
  failed?: boolean;
}) {
  return (
    <div
      className={cn(
        "max-w-[72%] justify-self-end rounded-xl rounded-br-sm border bg-muted px-4 py-3",
        failed && "border-destructive/40 bg-error-surface",
        enter && ENTER,
      )}
      data-enter={enter ? "" : undefined}
      data-owner="true"
    >
      {children}
    </div>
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
  onRetry: (key: string) => void;
}) {
  if (message.state === "pending") {
    return (
      <OwnerBubble enter={enter}>
        <p className="whitespace-pre-wrap text-muted-foreground text-sm">{message.text}</p>
      </OwnerBubble>
    );
  }
  return (
    <OwnerBubble enter={enter} failed>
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
          onClick={() => onRetry(message.key)}
          type="button"
        >
          Retry
        </button>
      </p>
    </OwnerBubble>
  );
}

/** The compaction divider: a hairline across the column, the summary behind one toggle. */
function CompactionDivider({ summary }: { summary: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid gap-2" data-slot="coordinator-compaction">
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
          {renderMarkdown(summary)}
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
          {renderMarkdown(entry.text, entry.kind === "streaming" ? { streaming: true } : undefined)}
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
 */
function useEntrances(live: ReadonlySet<string>) {
  const decided = useRef(new Map<string, boolean>());
  return (key: string, arrival: string = key): boolean => {
    const known = decided.current.get(key);
    if (known !== undefined) return known;
    const enter = live.has(arrival);
    decided.current.set(key, enter);
    return enter;
  };
}

/** The scrollable thread: every entry in order, newest at the bottom, kept there. */
function ThreadList({
  agent,
  state,
  live,
  merges,
  liveState,
  variant,
  onOpenIssue,
  onRetry,
  onAnswer,
  onRetryAnswer,
}: {
  state: ThreadState;
  live: ReadonlySet<string>;
  merges: readonly StudioMerge[];
  liveState: AgentAvatarState;
  agent: AgentView | undefined;
  variant: ThreadVariant;
  onOpenIssue: (key: string) => void;
  onRetry: (key: string) => void;
  onAnswer: (questionId: string, input: { option?: string; answer?: string }) => void;
  onRetryAnswer: (questionId: string) => void;
}) {
  const rows = chatRows(threadView(state), merges, state.items, state.usage);
  const enters = useEntrances(live);
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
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
          character={agent?.character}
          name={agent?.name ?? "coordinator"}
          ringEnter={false}
          size={56}
          state="idle"
        />
        <p className="max-w-xs text-muted-foreground text-sm">
          No messages yet. Ask the coordinator to grill an issue, move a card or check the loop.
        </p>
      </div>
    );
  }
  const lastGroup = rows.findLastIndex((row) => row.kind === "group");
  return (
    <div
      className={cn(
        "coord-thread min-h-0 flex-1 [overflow-anchor:none]",
        variant === "panel" && "px-3",
      )}
      data-slot="coordinator-thread-list"
      onScroll={onScroll}
      ref={scroller}
      role="log"
      aria-label="Conversation"
    >
      <div className="grid min-w-0 gap-5" ref={content}>
        {rows.map((row, index) => {
          if (row.kind === "divider") {
            const entry = row.entry as Extract<ChatEntry, { kind: "compaction" }>;
            return <CompactionDivider key={row.key} summary={entry.summary} />;
          }
          if (row.kind === "owner") {
            const enter = enters(row.key);
            return row.entry.kind === "pending" ? (
              <PendingBubble
                enter={enter}
                key={row.key}
                message={row.entry.message}
                onRetry={onRetry}
              />
            ) : (
              <OwnerBubble enter={enter} key={row.key}>
                <p className="whitespace-pre-wrap text-sm">
                  {row.entry.kind === "message" ? row.entry.text : ""}
                </p>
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
              data-slot="coordinator-group"
              key={row.key}
            >
              <span className="sticky top-6 self-start" data-slot="coordinator-gutter">
                <AgentAvatar
                  agentRole="coordinator"
                  mark={false}
                  character={agent?.character}
                  name={agent?.name ?? "coordinator"}
                  ringEnter={false}
                  size={28}
                  state={index === lastGroup ? liveState : "idle"}
                />
              </span>
              <div className="grid min-w-0 gap-3">
                {row.items.map((item) => {
                  const enter = enters(item.key, arrivalKey(item));
                  return (
                    <div
                      className={cn("min-w-0", enter && ENTER)}
                      data-enter={enter ? "" : undefined}
                      key={item.key}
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
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The whole chat: header, thread and composer. The Coordinator view centres it in an
 * 820 px column (`variant="view"`); the Board's pane fills its narrower width with the
 * 28 px header avatar. The thread scrolls and the composer stays.
 */
export function CoordinatorThread({
  onOpenIssue = signalOpenIssue,
  variant = "panel",
  setViewCommands,
}: {
  onOpenIssue?: (key: string) => void;
  variant?: ThreadVariant;
  /** The shell's palette hook: the Coordinator view passes it for the expand-all command. */
  setViewCommands?: ((commands: readonly ViewCommand[]) => void) | undefined;
}) {
  const chat = useCoordinatorThread();
  useMarkSeen(chat.state.lastSeq, chat.status.kind === "ready");
  const pickers = useCoordinatorPickers();
  const agent = useCoordinatorAgent(pickers.row?.name);
  const coordinator = useCoordinatorState();
  const merges = useMergedToday();
  // A 'waiting on you' link asks for one question card: keep the ask until the card is
  // rendered, then scroll to it and put the focus in it (MET-315).
  const [focusQuestion, setFocusQuestion] = useState<string | undefined>(undefined);
  useEffect(() => {
    const want = takeQuestionFocus();
    if (want !== undefined) setFocusQuestion(want);
    const onFocus = () => {
      const next = takeQuestionFocus();
      if (next !== undefined) setFocusQuestion(next);
    };
    window.addEventListener(QUESTION_FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(QUESTION_FOCUS_EVENT, onFocus);
  }, []);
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
  const [expand, setExpand] = useState({ all: false, version: 0 });
  const toggleAll = useCallback(
    () => setExpand((value) => ({ all: !value.all, version: value.version + 1 })),
    [],
  );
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
          variant={variant}
          view={coordinator}
        />
        {chat.status.kind === "loading" && <ThreadSkeleton />}
        {chat.status.kind === "error" && (
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 text-center"
            role="alert"
          >
            <p className="flex max-w-sm items-start gap-2 text-left text-sm">
              <span
                aria-hidden="true"
                className="mt-[calc((1lh-0.625rem)/2)] inline-block size-2.5 shrink-0 rounded-full bg-error"
              />
              <span>Could not load the coordinator chat. {chat.status.error}</span>
            </p>
            <Button onClick={() => void chat.reload()} size="sm" variant="outline">
              <RotateCwIcon aria-hidden="true" />
              Retry
            </Button>
          </div>
        )}
        {chat.status.kind === "ready" && (
          <ThreadList
            agent={agent}
            live={chat.live}
            liveState={headState(chat.running, coordinator).state}
            merges={merges}
            onAnswer={chat.answer}
            onOpenIssue={onOpenIssue}
            onRetry={chat.retry}
            onRetryAnswer={chat.retryAnswer}
            state={chat.state}
            variant={variant}
          />
        )}
        <div className={cn("mt-4", !wide && "mx-3 mb-3")}>
          <CoordinatorComposer
            error={chat.sendError ?? pickers.error}
            onSend={chat.send}
            pickers={pickers.pickers}
            running={chat.running}
          />
        </div>
      </div>
    </ExpandAllContext.Provider>
  );
}
