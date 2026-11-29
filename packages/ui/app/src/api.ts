// The daemon's API (docs/API.md): reads on load, then live changes from /api/events.
import type {
  AgentsSnapshot,
  BoardSnapshot,
  LogLine,
  LogSnapshot,
  ServerEventPayloads,
  ServerEventType,
} from "@harnessd/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type EventsStatus, sharedEvents } from "./lib/events.ts";
import { appendLines } from "./lib/log.ts";
import type { PauseState } from "./lib/pause.ts";
import type { LoopState } from "./lib/route.ts";

export type { PauseState };

export type Load<T> =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; data: T };

/** The stream's transport state, from lib/events.ts. */
export type { Connection } from "./lib/events.ts";

/** An API error, with the field errors a form shows inline. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly fields: Record<string, string>;

  constructor(status: number, message: string, code?: string, fields: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers: { accept: "application/json", ...init?.headers } });
  } catch {
    throw new Error("The daemon is not reachable. Check that harnessd run is running.");
  }
  const body = (await res.json().catch(() => undefined)) as
    | { message?: string; error?: string; fields?: Record<string, string> }
    | undefined;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body?.message ?? `HTTP ${res.status}`,
      body?.error,
      body?.fields,
    );
  }
  return body as T;
}

export const post = <T>(path: string, body: unknown) =>
  request<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The reads the stream's refill runs (MET-293). Each rejects on a non-2xx answer or a
    network error, so a failed refill reaches the stream's retry path. */
export const readBoard = (): Promise<BoardSnapshot> => request<BoardSnapshot>("/api/board");
export const readAgents = (): Promise<AgentsSnapshot> => request<AgentsSnapshot>("/api/agents");
export const readLogs = (): Promise<LogSnapshot> => request<LogSnapshot>("/api/logs");
export const readPause = (): Promise<PauseState> => request<PauseState>("/api/pause");

/** One read of the stream's refill: the view's state follows the answer, and a failed read
    rejects after the state is set, so the refill goes to the retry path (MET-293). */
export const refillLoader = <T>(
  read: Promise<T>,
  apply: (data: T) => void,
  fail: (error: unknown) => void,
): Promise<void> =>
  read.then(apply, (e: unknown) => {
    fail(e);
    throw e;
  });

/** A read the refill runs once and waits for. */
export type Loader = () => Promise<void>;

/** The refill the stream's owner passes to the client (MET-293): on a reconnect, the log
    read, which the replay may not fill (repeats are dropped by seq); on a snapshot-required,
    every view at once, plus the loop state, which no snapshot event carries in full. */
export const makeRefetch =
  (views: {
    board: Loader;
    agents: Loader;
    logs: Loader;
    pause: Loader;
    loop?: () => Promise<unknown>;
  }) =>
  (reason: "reconnect" | "snapshot-required"): Promise<unknown> =>
    reason === "reconnect"
      ? views.logs()
      : Promise.all([
          views.board(),
          views.agents(),
          views.logs(),
          views.pause(),
          views.loop?.() ?? Promise.resolve(),
        ]);

/**
 * `onLoop` gets each partial live change to the loop state, such as the `limits` an `agents`
 * event carries (MET-70). `onLoopSnapshot` gets each full `loop` event, which replaces the
 * state so an omitted selfUpdate clears (MET-291). `onLoopRefresh` reads the loop state once,
 * for the snapshot-required refill (MET-293).
 */
export function useHarnessd(
  onLoop?: (next: Partial<LoopState>) => void,
  onLoopSnapshot?: (next: LoopState) => void,
  onLoopRefresh?: (strict: boolean) => Promise<void> | void,
) {
  // Refs, so new callbacks do not reopen the event stream.
  const loopRef = useRef(onLoop);
  const snapshotRef = useRef(onLoopSnapshot);
  const loopRefreshRef = useRef(onLoopRefresh);
  useEffect(() => {
    loopRef.current = onLoop;
    snapshotRef.current = onLoopSnapshot;
    loopRefreshRef.current = onLoopRefresh;
  });
  const [board, setBoard] = useState<Load<BoardSnapshot>>({ status: "loading" });
  const [agents, setAgents] = useState<Load<AgentsSnapshot>>({ status: "loading" });
  const [logs, setLogs] = useState<Load<LogLine[]>>({ status: "loading" });
  const [pause, setPause] = useState<Load<PauseState>>({ status: "loading" });
  const [status, setStatus] = useState<EventsStatus>({ connection: "connecting", fresh: true });

  // Each read runs the production loader: the view's state follows the answer, and a failed
  // read rejects, so the stream's refill goes to its retry path (MET-293).
  const loadBoard = useCallback((): Promise<void> => {
    setBoard((b) => (b.status === "ready" ? b : { status: "loading" }));
    return refillLoader(
      readBoard(),
      (data) => setBoard({ status: "ready", data }),
      (e) => setBoard({ status: "error", error: message(e) }),
    );
  }, []);
  const loadAgents = useCallback((): Promise<void> => {
    setAgents((a) => (a.status === "ready" ? a : { status: "loading" }));
    return refillLoader(
      readAgents(),
      (data) => setAgents({ status: "ready", data }),
      (e) => setAgents({ status: "error", error: message(e) }),
    );
  }, []);
  const loadLogs = useCallback((): Promise<void> => {
    setLogs((l) => (l.status === "ready" ? l : { status: "loading" }));
    return refillLoader(
      readLogs(),
      (data) =>
        setLogs((l) => ({
          status: "ready",
          data: appendLines(l.status === "ready" ? l.data : [], data.lines),
        })),
      (e) => setLogs((l) => (l.status === "ready" ? l : { status: "error", error: message(e) })),
    );
  }, []);
  const loadPause = useCallback((): Promise<void> => {
    return refillLoader(
      readPause(),
      (data) => setPause({ status: "ready", data }),
      (e) => setPause((p) => (p.status === "ready" ? p : { status: "error", error: message(e) })),
    );
  }, []);

  const refetch = useMemo(
    () =>
      makeRefetch({
        board: loadBoard,
        agents: loadAgents,
        logs: loadLogs,
        pause: loadPause,
        loop: () => loopRefreshRef.current?.(true) ?? Promise.resolve(),
      }),
    [loadBoard, loadAgents, loadLogs, loadPause],
  );

  useEffect(() => {
    loadBoard().catch(() => {});
    loadAgents().catch(() => {});
    loadLogs().catch(() => {});
    loadPause().catch(() => {});
    const events = sharedEvents({ refetch });
    const on = <T extends ServerEventType>(
      name: T,
      apply: (data: ServerEventPayloads[T]) => void,
    ) => events.subscribe(name, apply);
    const off = [
      on("pause", (data) => setPause({ status: "ready", data })),
      on("agents", ({ limits, ...data }) => {
        setAgents({ status: "ready", data });
        if (limits) loopRef.current?.({ limits });
      }),
      on("loop", (data) => snapshotRef.current?.(data)),
      on("board", (data) => setBoard({ status: "ready", data })),
      on("log", (line) =>
        setLogs((l) => ({
          status: "ready",
          data: appendLines(l.status === "ready" ? l.data : [], [line]),
        })),
      ),
    ];
    const offStatus = events.onStatus(setStatus);
    return () => {
      for (const unsubscribe of off) unsubscribe();
      offStatus();
    };
  }, [loadBoard, loadAgents, loadLogs, loadPause, refetch]);

  return {
    board,
    agents,
    logs,
    pause,
    connection: status.connection,
    fresh: status.fresh,
    setPause,
    // The palette's and the views' manual reads swallow the rejection: the state above
    // already shows it, and a failed read is the stream client's to retry (MET-293).
    retry: {
      board: () => loadBoard().catch(() => {}),
      agents: () => loadAgents().catch(() => {}),
      logs: () => loadLogs().catch(() => {}),
    },
  };
}

export interface PauseResult extends PauseState {
  cancelled: number;
}

export const pauseAll = () => post<PauseResult>("/api/pause", {});
export const resumeAll = () => post<PauseState>("/api/resume", {});

import type { Check } from "./lib/checks.ts";

export type { Check };

export const readStatus = () => request<{ checks: Check[] }>("/api/status");

export { request };
