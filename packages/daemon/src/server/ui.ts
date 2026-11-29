// The UI's read routes and live event stream (MET-18, D-024). See docs/API.md.
import {
  AGENT_ROLES,
  type AgentsSnapshot,
  type AgentView,
  type BoardIssue,
  type BoardSnapshot,
  type MergedConfig,
  type RunView,
  type ServerEvent,
} from "@harnessd/shared";
import type { LoopSnapshot } from "../coordinator/loop.ts";
import type { EventBus, SendServerEvent } from "./events.ts";
import type { LogBuffer } from "./logs.ts";
import { EventStream, type Route } from "./router.ts";

/** How long a read of Linear serves the board (D-024). */
export const BOARD_TTL_MS = 15_000;

/** Marks the issues the loop is running, and the parts whose PR waits for a human. */
export function buildBoard(issues: readonly BoardIssue[], loop: LoopSnapshot): BoardIssue[] {
  const agents = new Map(loop.runs.map((r) => [r.issueKey, r.agent]));
  const blocked = new Map(loop.blocked.map((b) => [b.issueKey, b.reason]));
  return issues.map((issue) => {
    const out: BoardIssue = { ...issue };
    const agent = agents.get(issue.key);
    if (agent !== undefined) out.agent = agent;
    const reason = blocked.get(issue.key);
    if (reason !== undefined) out.blocked = reason;
    const tokens = loop.usage[issue.id];
    if (tokens !== undefined) out.tokens = tokens;
    return out;
  });
}

/** Every configured agent, in role order (coordinator, builders, QA, reviewer), with its runs. */
export function agentsView(config: MergedConfig, loop: LoopSnapshot): AgentsSnapshot {
  const order = (role: string) => (AGENT_ROLES as readonly string[]).indexOf(role);
  const agents = Object.entries(config.agents)
    .map(
      ([name, agent]): AgentView => ({
        name,
        role: agent.role,
        harness: agent.harness,
        runs: loop.runs
          .filter((r) => r.agent === name)
          .map((r) => {
            const run: RunView = {
              issueKey: r.issueKey,
              title: r.title,
              startedAt: r.startedAt,
              budgetMs: r.budgetMs,
              tokens: r.tokens,
              stopping: r.stopping,
              harness: r.harness,
            };
            if (r.switchReason !== undefined) run.switchReason = r.switchReason;
            if (r.lastAction !== undefined) run.lastAction = r.lastAction;
            return run;
          }),
      }),
    )
    .sort((a, b) => order(a.role) - order(b.role) || a.name.localeCompare(b.name));
  return {
    agents,
    lastPollAt: loop.lastPollAt,
    maxConcurrent: config.limits.max_concurrent,
    limits: loop.limits,
  };
}

export interface BoardReader {
  read(): Promise<BoardSnapshot>;
  /**
   * Replaces or adds one issue from a write, without a Linear list read (MET-307). The next
   * poll keeps this copy while Linear still returns an older `updatedAt`.
   */
  upsert(issue: BoardIssue): void;
  /**
   * The last cached board with the loop's marks applied right now, without a Linear read.
   * Undefined before the first read or write. The loop's own marks republish through this.
   */
  cached?(): BoardSnapshot | undefined;
}

export interface BoardSourceOptions {
  /** One read of Linear, e.g. `() => linear.listBoard(team)`. */
  read: () => Promise<BoardIssue[]>;
  loop: () => LoopSnapshot;
  ttlMs?: number;
  now?: () => Date;
}

/**
 * The board through a cache: Linear is read at most once per `ttlMs`, and concurrent
 * reads share one call. A failed read keeps the last good issues and reports the error.
 */
export function createBoardSource(options: BoardSourceOptions): BoardReader {
  const ttl = options.ttlMs ?? BOARD_TTL_MS;
  const now = options.now ?? (() => new Date());
  let issues: BoardIssue[] = [];
  let fetchedAt: string | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let error: string | undefined;
  let reading: Promise<void> | undefined;
  /** Copies a write returned, kept until a Linear read catches up to them (MET-307). */
  const written = new Map<string, BoardIssue>();

  /** A read plus the written copies whose `updatedAt` it has not reached yet. */
  function merge(read: BoardIssue[]): BoardIssue[] {
    return read.map((item) => {
      const copy = written.get(item.id);
      if (copy === undefined) return item;
      if (Date.parse(copy.updatedAt) > Date.parse(item.updatedAt)) return copy;
      written.delete(item.id);
      return item;
    });
  }

  async function refresh(): Promise<void> {
    const at = now();
    try {
      issues = merge(await options.read());
      fetchedAt = at.toISOString();
      error = undefined;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    readAt = at.getTime();
  }

  function snapshot(): BoardSnapshot {
    const out: BoardSnapshot = { fetchedAt, issues: buildBoard(issues, options.loop()) };
    if (error !== undefined) out.error = error;
    return out;
  }

  return {
    async read() {
      if (now().getTime() - readAt >= ttl) {
        reading ??= refresh().finally(() => {
          reading = undefined;
        });
        await reading;
      }
      return snapshot();
    },
    upsert(issue: BoardIssue) {
      // The write's own updatedAt is newer than the Linear copy an in-flight poll may hold.
      written.set(issue.id, issue);
      const at = issues.findIndex((item) => item.id === issue.id);
      if (at === -1) issues.push(issue);
      else issues[at] = issue;
    },
    cached() {
      return readAt === Number.NEGATIVE_INFINITY && written.size === 0 ? undefined : snapshot();
    },
  };
}

export interface UiApiOptions {
  /** The one publisher behind GET /api/events (MET-264). */
  bus: EventBus;
  board: BoardReader;
  agents: () => AgentsSnapshot;
  logs: LogBuffer;
  /** Default BOARD_TTL_MS. Linear has no change signal, so the board keeps a poll (D-024). */
  boardPollMs?: number;
}

export interface UiApi {
  routes: Route[];
  /** Stops the board poll and the log subscription. Open streams end when the bus closes. */
  close(): void;
}

/**
 * GET /api/board, /api/agents, /api/logs and /api/events. The stream is the bus: the app
 * publishes pause, agents, loop and board on change, and log lines go out as they come.
 * The board alone keeps a poll while a stream is open, because Linear has no change signal.
 */
export function createUiApi(options: UiApiOptions): UiApi {
  const bus = options.bus;
  const boardPollMs = options.boardPollMs ?? BOARD_TTL_MS;
  let clients = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling: Promise<void> | undefined;

  // The log buffer is the source; each line is durable on the bus and replays on reconnect.
  const offLog = options.logs.subscribe((line) => bus.publish({ type: "log", data: line }));

  async function readBoard(): Promise<BoardSnapshot> {
    const board = await options.board.read();
    bus.publish({ type: "board", data: board });
    return board;
  }

  // One read at a time, so an old value never wins. A client that connects while a read
  // is running waits for that read, so its snapshot carries the current board.
  function pollBoard(): Promise<void> {
    const running = polling;
    if (running !== undefined) return running;
    const next = (async () => {
      try {
        await readBoard();
      } catch {
        // A failed read keeps the last board the cache holds; the next poll reports it.
      }
    })().finally(() => {
      if (polling === next) polling = undefined;
    });
    polling = next;
    return next;
  }

  function start(): void {
    if (timer !== undefined) return;
    // The event route refreshes the board before it opens the stream, so no read here.
    timer = setInterval(() => void pollBoard(), boardPollMs);
    timer.unref();
  }

  function stop(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  const events = (): EventStream =>
    new EventStream((send, lastEventId) => {
      const forward: SendServerEvent = Object.assign(
        (event: ServerEvent, id?: string) => send(event.type, event.data, id),
        {
          onDrain: (listener: () => void) => send.onDrain(listener),
          close: () => send.close(),
        },
      );
      const unsubscribe = bus.subscribe(lastEventId, forward);
      clients += 1;
      if (clients === 1) start();
      return () => {
        unsubscribe();
        clients = Math.max(0, clients - 1);
        if (clients === 0) stop();
      };
    });

  return {
    routes: [
      { method: "GET", path: "/api/board", handler: readBoard },
      { method: "GET", path: "/api/agents", handler: () => options.agents() },
      { method: "GET", path: "/api/logs", handler: () => ({ lines: options.logs.tail() }) },
      {
        method: "GET",
        path: "/api/events",
        // Refresh through the TTL cache first: the snapshots that precede the replay must
        // carry the current board, not the startup empty one or an expired cache (R2).
        handler: async (): Promise<EventStream> => {
          await pollBoard();
          return events();
        },
      },
    ],
    close() {
      stop();
      offLog();
    },
  };
}
