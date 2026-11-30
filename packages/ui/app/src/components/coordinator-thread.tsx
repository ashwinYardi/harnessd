// The coordinator chat (MET-313): the thread and the composer, shared by the Coordinator
// view and the Board's detail-pane panel. The state is lib/coordinator.ts's reducer: the
// one GET /api/coordinator/messages read on mount and at every snapshot-required, and the
// coordinator.* events of the page's one event stream (D-024) merged into it. A send
// shows at once as pending under its idempotencyKey, confirmed by the durable echo or
// failed after 10 s with a Retry link; Stop asks the daemon to end the running turn.
import type {
  CoordinatorAnswerItem,
  CoordinatorItem,
  CoordinatorMessageAccepted,
  CoordinatorMessagesView,
  CoordinatorStateView,
  TeamAgent,
} from "@harnessd/shared";

import { BotIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, request } from "../api.ts";
import { cn } from "../lib/cn.ts";
import {
  addPending,
  addPendingAnswer,
  applyDelta,
  expirePending,
  expirePendingAnswer,
  failPending,
  failPendingAnswer,
  markAccepted,
  mergeAnswerItem,
  mergeItems,
  newThreadState,
  PENDING_TIMEOUT_MS,
  pendingErrorText,
  QUESTION_FOCUS_EVENT,
  retryPending,
  retryPendingAnswer,
  runningTurn,
  type ThreadState,
  takeQuestionFocus,
  threadView,
  unconfirmedAccepted,
} from "../lib/coordinator.ts";
import { sharedEvents } from "../lib/events.ts";
import { newIdempotencyKey, type WriteFailure, writeFailure } from "../lib/issue-writes.ts";
import { renderMarkdown } from "../lib/markdown.tsx";
import { readHarnesses, readHarnessModels, readTeam, saveTeam } from "../setupApi.ts";
import { AgentAvatar } from "./agent-avatar.tsx";
import {
  type ComposerPickers,
  CoordinatorComposer,
  coordinatorHarnessOptions,
} from "./coordinator-composer.tsx";
import { CoordinatorQuestionCard } from "./coordinator-question-card.tsx";
import { CoordinatorToolCard, HIT_COARSE } from "./coordinator-tool-card.tsx";
import { Button } from "./ui/button.tsx";
import { Skeleton } from "./ui/skeleton.tsx";

/** One harness's model list: the route's answer, or why it could not be read. */
type ModelList =
  | { state: "loading" }
  | { state: "ready"; models: string[] }
  | { state: "failed"; reason: string };

/** The window signal a thread's MET-<n> link sends; the shell opens the issue's detail. */
export const OPEN_ISSUE_EVENT = "harnessd:open-issue";

export const signalOpenIssue = (key: string): void => {
  window.dispatchEvent(new CustomEvent(OPEN_ISSUE_EVENT, { detail: { key } }));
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

  /** One thread read, from `after` (0 reads the whole thread). `background` leaves the
   *  loaded thread and its status alone when it fails (review R1): the stream and the
   *  next send retry it; `refill` rethrows so a failed snapshot read reaches the stream's
   *  retry path (MET-293). */
  const readFrom = useCallback(
    async (after: number, mode: "load" | "refill" | "background" = "load"): Promise<void> => {
      try {
        const view = await request<CoordinatorMessagesView>(
          after > 0 ? `/api/coordinator/messages?after=${after}` : "/api/coordinator/messages",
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
    request("/api/coordinator/stop", {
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
      if (alive) setState((s) => mergeItems(s, [item]));
    };
    const off = [
      events.subscribe("coordinator.message", merge),
      events.subscribe("coordinator.tool", merge),
      events.subscribe("coordinator.turn", merge),
      events.subscribe("coordinator.compaction", merge),
      // The thread owns the question cards too (MET-315): a question the loop raised,
      // an answer another tab sent and a Linear-side resolution all merge live, so an
      // already-open chat never misses one behind its history cursor.
      events.subscribe("coordinator.question", merge),
      events.subscribe("coordinator.answer", merge),
      events.subscribe("coordinator.answer_progress", merge),
      events.subscribe("coordinator.delta", (delta) => {
        if (alive) setState((s) => applyDelta(s, delta));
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
  };
}

/** POST /api/coordinator/messages: the 202 names the message, the turn and its first seq. */
const postMessageRequest = (text: string, idempotencyKey: string) =>
  request<CoordinatorMessageAccepted>("/api/coordinator/messages", {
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
  request<CoordinatorAnswerItem>(`/api/coordinator/questions/${questionId}/answer`, {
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
    void request<CoordinatorStateView>("/api/coordinator/state").then(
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
 * The coordinator's harness and model menus: the Team view's pickers and write path for
 * [agents.coordinator]. The roster is read again before every save and posted whole with
 * only the coordinator changed; a 409 stale answer retries once. Model options come from
 * the harness capabilities' own route, never from a harness name.
 */
export function useCoordinatorPickers() {
  const [rows, setRows] = useState<TeamAgent[] | undefined>(undefined);
  const [teamError, setTeamError] = useState<string | undefined>(undefined);
  /** What each harness's card says: it may run read-only, and it lists models by CLI. */
  const [cards, setCards] = useState<ReadonlyMap<string, { readOnly?: boolean; models: boolean }>>(
    new Map(),
  );
  const [models, setModels] = useState<Record<string, ModelList>>({});
  const [draft, setDraft] = useState<{ harness: TeamAgent["harness"]; model: string } | undefined>(
    undefined,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<WriteFailure | undefined>(undefined);
  const asked = useRef(new Set<string>());

  const loadTeam = useCallback(async () => {
    try {
      const read = await readTeam();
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
                models: card.capabilities?.models.kind === "cli",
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
  const value = draft ?? { harness: row?.harness ?? "claude-code", model: row?.model ?? "" };

  // The model list of the picked harness, read once from its own route (MET-305).
  const askModels = useCallback((id: string) => {
    if (asked.current.has(id)) return;
    asked.current.add(id);
    setModels((m) => ({ ...m, [id]: { state: "loading" } }));
    readHarnessModels(id).then(
      (res) => setModels((m) => ({ ...m, [id]: { state: "ready", models: res.models } })),
      (e: unknown) => setModels((m) => ({ ...m, [id]: { state: "failed", reason: message(e) } })),
    );
  }, []);
  useEffect(() => {
    if (cards.get(value.harness)?.models === true) askModels(value.harness);
  }, [cards, value.harness, askModels]);

  const save = useCallback(
    async (next: { harness: TeamAgent["harness"]; model: string }) => {
      if (saving) return;
      setSaving(true);
      setError(undefined);
      setDraft(next);
      try {
        for (let attempt = 0; ; attempt++) {
          let fresh: TeamAgent[];
          let revision: string | undefined;
          try {
            const read = await readTeam();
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
              ? { name: agent.name, role: agent.role, harness: next.harness, model: next.model }
              : { name: agent.name, role: agent.role, harness: agent.harness, model: agent.model },
          );
          try {
            const saved = await saveTeam(sent, revision);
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

  const pickers: ComposerPickers = {
    value,
    // A coordinator runs read-only (D-059): only the harnesses whose card says so.
    harnesses: coordinatorHarnessOptions(cards),
    ready: !saving && row !== undefined && teamError === undefined,
    models:
      models[value.harness]?.state === "ready"
        ? (models[value.harness] as { models: string[] }).models
        : [],
    modelsReady: models[value.harness]?.state === "ready",
    onHarness: (harness) => void save({ harness, model: "" }),
    onModel: (model) => void save({ ...value, model }),
  };
  return { row, pickers, error, teamError, reloadTeam: loadTeam };
}

const ThreadSkeleton = () => (
  <div
    aria-hidden="true"
    className="flex flex-1 flex-col gap-3 p-3"
    data-slot="coordinator-skeleton"
  >
    <Skeleton className="h-12 w-3/4 self-end" shape="card" />
    <Skeleton className="h-16 w-5/6" shape="card" />
    <Skeleton className="h-8 w-2/3 self-end" shape="card" />
  </div>
);

/** The thread header: the coordinator as a teammate — avatar, name, role. */
function ThreadHeader({ running, row }: { running: boolean; row: TeamAgent | undefined }) {
  return (
    <header className="flex h-13 shrink-0 items-center gap-2.5 border-b px-3">
      <AgentAvatar
        agentRole="coordinator"
        name="coordinator"
        size={28}
        state={running ? "working" : "idle"}
      />
      <div className="flex min-w-0 flex-col">
        <span className="flex items-center gap-1 truncate font-medium text-sm">
          <BotIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          {row?.name ?? "coordinator"}
        </span>
        <span className="truncate text-muted-foreground text-xs" data-coordinator-role="">
          {row?.role ?? "coordinator"}
        </span>
      </div>
      {running && (
        <span className="ml-auto shrink-0 text-muted-foreground text-xs" aria-live="polite">
          Working…
        </span>
      )}
    </header>
  );
}

/** One owner or coordinator message. The owner's text is its own; replies are markdown. */
function Bubble({
  children,
  failed,
  owner,
}: {
  children: ReactNode;
  failed?: boolean;
  owner: boolean;
}) {
  return (
    <div
      className={cn(
        "animate-chat-entry max-w-[88%] rounded-xl px-2.5 py-1.5",
        owner ? "self-end bg-accent" : "border bg-card",
        failed && "border-destructive/40 bg-error-surface",
      )}
      data-owner={owner || undefined}
    >
      {children}
    </div>
  );
}

function PendingBubble({
  message,
  onRetry,
}: {
  message: ThreadState["pending"][number];
  onRetry: (key: string) => void;
}) {
  if (message.state === "pending") {
    return (
      <Bubble owner>
        <p className="whitespace-pre-wrap text-sm opacity-80">{message.text}</p>
      </Bubble>
    );
  }
  return (
    <Bubble failed owner>
      <p className="whitespace-pre-wrap text-sm">{message.text}</p>
      <p className="mt-1 flex items-center gap-2 text-xs">
        <span className="text-destructive-foreground" role="alert">
          {pendingErrorText(message.error)}
        </span>
        <button
          className={cn(
            "rounded-sm font-medium underline decoration-border underline-offset-2 outline-none transition-colors duration-100 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
            HIT_COARSE,
          )}
          data-slot="coordinator-retry"
          onClick={() => onRetry(message.key)}
          type="button"
        >
          Retry
        </button>
      </p>
    </Bubble>
  );
}

/** The compaction divider: quiet, expandable, with the replaced items still above it. */
function CompactionDivider({ summary }: { summary: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-center gap-1 py-1" data-slot="coordinator-compaction">
      <button
        aria-expanded={open}
        className={cn(
          "flex items-center gap-1.5 rounded-full border border-dashed px-2.5 py-0.5 text-muted-foreground text-xs outline-none transition-colors duration-100 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          HIT_COARSE,
        )}
        onClick={() => setOpen((o) => !o)}
        type="button"
      >
        Earlier messages summarized
      </button>
      {/* The same 0fr→1fr ease the tool card expands with: one motion for one kind.
          Collapsed: the summary's links stay out of the tab order too (review R3). */}
      <div
        className={cn(
          "grid w-full transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="min-h-0 overflow-hidden" inert={!open}>
          <div className="rounded-lg border bg-muted/40 px-2.5 py-2 text-xs">
            {renderMarkdown(summary)}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The scrollable thread: every entry in order, newest at the bottom, kept there. */
function ThreadList({
  state,
  onOpenIssue,
  onRetry,
  onAnswer,
  onRetryAnswer,
}: {
  state: ThreadState;
  onOpenIssue: (key: string) => void;
  onRetry: (key: string) => void;
  onAnswer: (questionId: string, input: { option?: string; answer?: string }) => void;
  onRetryAnswer: (questionId: string) => void;
}) {
  const entries = threadView(state);
  const scroller = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const onScroll = () => {
    const el = scroller.current;
    if (el === null) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el === null || !pinned.current) return;
    el.scrollTop = el.scrollHeight;
  });
  if (entries.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4">
        <p
          className="max-w-xs text-center text-muted-foreground text-sm"
          data-slot="coordinator-empty"
        >
          No messages yet. Ask the coordinator to grill an issue, move a card or check the loop.
        </p>
      </div>
    );
  }
  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
      data-slot="coordinator-thread-list"
      onScroll={onScroll}
    >
      {entries.map((entry) => {
        switch (entry.kind) {
          case "message":
            return entry.role === "user" ? (
              <Bubble key={entry.key} owner>
                <p className="whitespace-pre-wrap text-sm">{entry.text}</p>
              </Bubble>
            ) : (
              <div className="animate-chat-entry" key={entry.key}>
                {renderMarkdown(entry.text)}
              </div>
            );
          case "tool":
            return <CoordinatorToolCard entry={entry} key={entry.key} onOpenIssue={onOpenIssue} />;
          case "compaction":
            return <CompactionDivider key={entry.key} summary={entry.summary} />;
          case "streaming":
            return (
              <div className="animate-chat-entry text-muted-foreground" key={entry.key}>
                {renderMarkdown(entry.text)}
              </div>
            );
          case "pending":
            return <PendingBubble key={entry.key} message={entry.message} onRetry={onRetry} />;
          case "question":
            return (
              <CoordinatorQuestionCard
                answer={entry.answer}
                key={entry.key}
                onAnswer={onAnswer}
                onOpenIssue={onOpenIssue}
                onRetry={onRetryAnswer}
                pending={entry.pending}
                progress={entry.progress}
                question={entry.question}
              />
            );
          default:
            return null;
        }
      })}
    </div>
  );
}

/**
 * The whole chat: header, thread and composer. It fills its container (the view's main
 * pane, or the detail pane with `fill`), so the thread scrolls and the composer stays.
 */
export function CoordinatorThread({
  onOpenIssue = signalOpenIssue,
}: {
  onOpenIssue?: (key: string) => void;
}) {
  const chat = useCoordinatorThread();
  const pickers = useCoordinatorPickers();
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
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-slot="coordinator-thread">
      <ThreadHeader row={pickers.row} running={chat.running} />
      {chat.status.kind === "loading" && <ThreadSkeleton />}
      {chat.status.kind === "error" && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4">
          <p className="max-w-xs text-center text-muted-foreground text-sm" role="alert">
            Could not load the coordinator chat. {chat.status.error}
          </p>
          <Button className="mt-3" onClick={() => void chat.reload()} size="sm" variant="outline">
            Retry
          </Button>
        </div>
      )}
      {chat.status.kind === "ready" && (
        <ThreadList
          onAnswer={chat.answer}
          onOpenIssue={onOpenIssue}
          onRetry={chat.retry}
          onRetryAnswer={chat.retryAnswer}
          state={chat.state}
        />
      )}
      <CoordinatorComposer
        error={chat.sendError ?? pickers.error}
        onSend={chat.send}
        onStop={chat.stop}
        pickers={pickers.pickers}
        running={chat.running}
      />
    </div>
  );
}
