// The daemon's API (docs/API.md): reads on load, then live changes from /api/events.
import type {
  AgentsSnapshot,
  BoardSnapshot,
  LogLine,
  LogSnapshot,
  ServerEventPayloads,
  ServerEventType,
} from "@harnessd/shared";
import { useCallback, useEffect, useRef, useState } from "react";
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

/**
 * `onLoop` gets each partial live change to the loop state, such as the `limits` an `agents`
 * event carries (MET-70). `onLoopSnapshot` gets each full `loop` event, which replaces the
 * state so an omitted selfUpdate clears (MET-291). `onLoopRefresh` reads the loop state once,
 * for the snapshot-required refill (MET-293).
 */
export function useHarnessd(
  onLoop?: (next: Partial<LoopState>) => void,
  onLoopSnapshot?: (next: LoopState) => void,
  onLoopRefresh?: () => Promise<void> | void,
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

  // Each read returns its promise, so the stream's refetch can wait for it (MET-293).
  const loadBoard = useCallback((): Promise<void> => {
    setBoard((b) => (b.status === "ready" ? b : { status: "loading" }));
    return request<BoardSnapshot>("/api/board").then(
      (data) => setBoard({ status: "ready", data }),
      (e) => setBoard({ status: "error", error: message(e) }),
    );
  }, []);
  const loadAgents = useCallback((): Promise<void> => {
    setAgents((a) => (a.status === "ready" ? a : { status: "loading" }));
    return request<AgentsSnapshot>("/api/agents").then(
      (data) => setAgents({ status: "ready", data }),
      (e) => setAgents({ status: "error", error: message(e) }),
    );
  }, []);
  const loadLogs = useCallback((): Promise<void> => {
    setLogs((l) => (l.status === "ready" ? l : { status: "loading" }));
    return request<LogSnapshot>("/api/logs").then(
      (data) =>
        setLogs((l) => ({
          status: "ready",
          data: appendLines(l.status === "ready" ? l.data : [], data.lines),
        })),
      (e) => setLogs((l) => (l.status === "ready" ? l : { status: "error", error: message(e) })),
    );
  }, []);
  const loadPause = useCallback((): Promise<void> => {
    return request<PauseState>("/api/pause").then(
      (data) => setPause({ status: "ready", data }),
      (e) => setPause((p) => (p.status === "ready" ? p : { status: "error", error: message(e) })),
    );
  }, []);

  // The reads the stream's owner asks for: on a reconnect, the log, which the replay may
  // not fill (repeats are dropped by seq); on a snapshot-required, every view at once, plus
  // the loop state, which no snapshot event carries in full.
  const refetch = useCallback(
    (reason: "reconnect" | "snapshot-required"): Promise<unknown> => {
      if (reason === "reconnect") return loadLogs();
      return Promise.all([
        loadBoard(),
        loadAgents(),
        loadLogs(),
        loadPause(),
        loopRefreshRef.current?.() ?? Promise.resolve(),
      ]);
    },
    [loadBoard, loadAgents, loadLogs, loadPause],
  );

  useEffect(() => {
    loadBoard();
    loadAgents();
    loadLogs();
    loadPause();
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
    retry: { board: loadBoard, agents: loadAgents, logs: loadLogs },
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
