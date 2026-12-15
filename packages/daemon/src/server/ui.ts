// The UI's read routes and live event stream (MET-18, D-024). See docs/API.md.
import {
  type AgentRole,
  type AgentsSnapshot,
  type AgentView,
  type BoardIssue,
  type BoardSnapshot,
  type ChainStep,
  type HarnessId,
  kindOf,
  type MergedConfig,
  ROLE_KIND_ORDER,
  type RoleKind,
  type RunView,
  type ServerEvent,
  type StudioSnapshot,
  type TokenSum,
  weightedTokens,
} from "@harnessd/shared";
import { resolveAgentConfig } from "../config/merge.ts";
import {
  configOnHarness,
  type HarnessAvailability,
  type HarnessSkipReason,
  harnessSkip,
  harnessSteps,
} from "../coordinator/limits.ts";
import { type LoopSnapshot, subtractSums, tokenBudgetFor } from "../coordinator/loop.ts";
import { type EventBus, eventData, type SendServerEvent } from "./events.ts";
import type { LogBuffer } from "./logs.ts";
import { EventStream, type Route } from "./router.ts";

/** How long a read of Linear serves the board (D-024). */
export const BOARD_TTL_MS = 15_000;

/**
 * Marks the issues the loop is running, the parts whose PR waits for a human, and why an
 * issue is in Needs input.
 */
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
    // Only while the issue is in Needs input, so a stale record never shows (MET-440).
    const why = loop.needsInput?.[issue.id];
    if (why !== undefined && issue.state.toLowerCase() === "needs input") {
      out.needsInput = { ...why };
    }
    return out;
  });
}

/**
 * The run's parent against its token budget (D-040, D-043): the same weighted sum since the
 * last escalation that the loop compares, and the budget for the parent's size (unknown is M).
 * Undefined when no split record names the parent.
 */
function runBudget(
  config: MergedConfig,
  loop: LoopSnapshot,
  run: LoopSnapshot["runs"][number],
): RunView["budget"] {
  if (run.parent === undefined) return undefined;
  const total: TokenSum = loop.usage[run.parent.id] ?? { input: 0, cached: 0, output: 0 };
  const base = loop.usageBaseline?.[run.parent.id];
  const since = base === undefined ? total : subtractSums(total, base);
  return {
    used: weightedTokens(since, config.limits.cached_token_weight),
    limit: tokenBudgetFor(run.parent.size, config.limits),
  };
}

/** What the chain needs beyond the config: the latest harness checks and the loop's adapters. */
export interface ChainContext {
  /** The latest status checks. None: every harness counts as installed and signed in (D-048). */
  checks?: readonly { id: string; state: string }[] | undefined;
  /** The harnesses the running loop has an adapter for. Undefined (setup): all of them. */
  adapters?: ReadonlySet<HarnessId> | undefined;
}

const SKIP: Record<HarnessSkipReason, NonNullable<ChainStep["skip"]>> = {
  "has no adapter": "no_adapter",
  "is not installed": "not_installed",
  "is not signed in": "not_signed_in",
  "is limited": "limited",
};

/**
 * The harness order of one agent's next run, with each step's skip reason, and the index of
 * the first usable step (D-085). It uses `harnessSteps` and `harnessSkip`, the code
 * `harnessForRun` uses. A per-issue harness switch is not read.
 */
export function chainView(
  config: MergedConfig,
  name: string,
  loop: LoopSnapshot,
  context: ChainContext = {},
): { chain: ChainStep[]; next?: number } {
  const agent = resolveAgentConfig(config, name);
  const checkOk = (harness: HarnessId, suffix: "cli" | "auth") => {
    const check = context.checks?.find((c) => c.id === `harness.${harness}.${suffix}`);
    return check === undefined || (check.state !== "fail" && check.state !== "missing");
  };
  const holds = new Map(loop.limits.map((limit) => [limit.harness, limit.until]));
  const availability: HarnessAvailability = {
    held: (h) => holds.has(h),
    hasAdapter: (h) => context.adapters === undefined || context.adapters.has(h),
    installed: (h) => checkOk(h, "cli"),
    signedIn: (h) => checkOk(h, "auth"),
  };
  const chain = harnessSteps(agent).map((step): ChainStep => {
    const out: ChainStep = {
      harness: step.harness,
      model: configOnHarness(agent, step.harness).model ?? "",
      source: step.source,
    };
    const why = harnessSkip(step.harness, availability);
    if (why !== undefined) {
      out.skip = SKIP[why];
      const until = holds.get(step.harness);
      if (why === "is limited" && until !== undefined) out.until = until;
    }
    return out;
  });
  const next = chain.findIndex((step) => step.skip === undefined);
  return next === -1 ? { chain } : { chain, next };
}

/** The display order of role kinds: coordinator, builders, QA, reviewer, advisor (D-010, D-101). */
const KIND_ORDER = ROLE_KIND_ORDER;
const withKind = (kind: RoleKind | undefined) => (kind === undefined ? {} : { kind });

/** Every configured agent, in kind order (coordinator, builders, QA, reviewer), with its runs. */
export function agentsView(
  config: MergedConfig,
  loop: LoopSnapshot,
  context: ChainContext = {},
): AgentsSnapshot {
  const order = (role: string) => {
    const kind = kindOf(role, config.roles);
    if (kind === undefined) return KIND_ORDER.length;
    const at = KIND_ORDER.indexOf(kind);
    return at === -1 ? KIND_ORDER.length : at;
  };
  const agents = Object.entries(config.agents)
    .map(
      ([name, agent]): AgentView => ({
        name,
        role: agent.role as AgentRole,
        ...withKind(kindOf(agent.role, config.roles)),
        harness: agent.harness,
        ...(agent.character === undefined ? {} : { character: agent.character }),
        ...chainView(config, name, loop, context),
        ...(loop.failed?.[name] === undefined ? {} : { failed: loop.failed[name] }),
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
            if (r.model !== undefined) run.model = r.model;
            if (r.effort !== undefined) run.effort = r.effort;
            if (r.switchReason !== undefined) run.switchReason = r.switchReason;
            if (r.lastAction !== undefined) run.lastAction = r.lastAction;
            const budget = runBudget(config, loop, r);
            if (budget !== undefined) run.budget = budget;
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
   * Replaces the cache from a tick read (MET-423, D-094), so the board poll reuses it
   * within its TTL instead of reading Linear again.
   */
  feed?(issues: readonly BoardIssue[], fetchedAt?: string): void;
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
  /** One read of the task source, e.g. `() => source.listBoard()`. */
  read: () => Promise<BoardIssue[]>;
  loop: () => LoopSnapshot;
  ttlMs?: number;
  /** How long a write stays pending when a poll never reaches it. Default two TTLs. */
  pendingTtlMs?: number;
  now?: () => Date;
}

/**
 * The board through a cache: Linear is read at most once per `ttlMs`, and concurrent
 * reads share one call. A failed read keeps the last good issues and reports the error.
 */
export function createBoardSource(options: BoardSourceOptions): BoardReader {
  const ttl = options.ttlMs ?? BOARD_TTL_MS;
  const pendingTtlMs = options.pendingTtlMs ?? ttl * 2;
  const now = options.now ?? (() => new Date());
  let issues: BoardIssue[] = [];
  let fetchedAt: string | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let error: string | undefined;
  let reading: Promise<void> | undefined;
  /** Copies a write returned, with its write time and place in the operation order. */
  const pending = new Map<string, { issue: BoardIssue; recordedAt: number; sequence: number }>();
  /** Orders polls and writes even when both happen in the same millisecond. */
  let sequence = 0;

  function prunePending(at: number): void {
    for (const [id, entry] of pending) {
      if (at - entry.recordedAt > pendingTtlMs) pending.delete(id);
    }
  }

  /**
   * A read plus the pending writes it cannot have seen. A poll that started before a write
   * keeps that card even when it omitted it; a poll that started after and omits it is a
   * real removal. A pending copy newer than the polled one overlays it (MET-307 R2, R3).
   */
  function merge(read: BoardIssue[], at: number, pollSequence: number): BoardIssue[] {
    prunePending(at);
    const seen = new Set<string>();
    const out = read.map((item) => {
      seen.add(item.id);
      const entry = pending.get(item.id);
      if (entry === undefined) return item;
      const polledIsNewer = Date.parse(item.updatedAt) >= Date.parse(entry.issue.updatedAt);
      const chosen = polledIsNewer ? item : entry.issue;
      // A poll that started after the write is the truth now, whichever copy it carried.
      if (entry.sequence <= pollSequence || polledIsNewer) pending.delete(item.id);
      return chosen;
    });
    for (const [id, entry] of pending) {
      if (seen.has(id)) continue;
      if (entry.sequence > pollSequence) out.push(entry.issue);
      else pending.delete(id);
    }
    return out;
  }

  async function refresh(): Promise<void> {
    const pollSequence = ++sequence;
    const at = now();
    try {
      issues = merge(await options.read(), at.getTime(), pollSequence);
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
    feed(items, fetched) {
      const readAtMs = fetched === undefined ? now().getTime() : Date.parse(fetched);
      const pollSequence = ++sequence;
      issues = merge([...items], readAtMs, pollSequence);
      fetchedAt = new Date(readAtMs).toISOString();
      readAt = readAtMs;
      error = undefined;
    },
    upsert(issue: BoardIssue) {
      // The sequence decides which side of a poll this write is on; the time bounds retention.
      pending.set(issue.id, { issue, recordedAt: now().getTime(), sequence: ++sequence });
      const at = issues.findIndex((item) => item.id === issue.id);
      if (at === -1) issues.push(issue);
      else issues[at] = issue;
    },
    cached() {
      return readAt === Number.NEGATIVE_INFINITY && pending.size === 0 ? undefined : snapshot();
    },
  };
}

export interface UiApiOptions {
  /** The one publisher behind GET /api/events (MET-264). */
  bus: EventBus;
  board: BoardReader;
  agents: () => AgentsSnapshot;
  studio?: (board: BoardSnapshot) => Promise<StudioSnapshot>;
  logs: LogBuffer;
  /** Default BOARD_TTL_MS. Linear has no change signal, so the board keeps a poll (D-024). */
  boardPollMs?: number;
  /**
   * The board poll's timer and clock (D-094). Default the process timer. A test passes a fake
   * clock, so it can advance two idle hours without waiting.
   */
  clock?: {
    now(): Date;
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
  /**
   * Publishes each log line on `bus`. Default true. With Projects the app publishes the log
   * once, as a global event, and each Project's UI API leaves it out (MET-407).
   */
  publishLogs?: boolean;
}

export interface UiApi {
  routes: Route[];
  /** Reads the board through the TTL cache once, as the event route does before it opens. */
  refresh(): Promise<void>;
  /** Counts one open stream, which keeps the board poll running; returns its release. */
  watch(): () => void;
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
  const clock = options.clock;
  let clients = 0;
  let timer: unknown;
  let polling: Promise<void> | undefined;

  // The log buffer is the source; each line is durable on the bus and replays on reconnect.
  const offLog =
    options.publishLogs === false
      ? () => undefined
      : options.logs.subscribe((line) => bus.publish({ type: "log", data: line }));

  async function readBoard(): Promise<BoardSnapshot> {
    const board = await options.board.read();
    bus.publish({ type: "board", data: board });
    await options.studio?.(board);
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
    if (clock !== undefined) {
      timer = clock.setInterval(() => void pollBoard(), boardPollMs);
      return;
    }
    const handle = setInterval(() => void pollBoard(), boardPollMs);
    handle.unref();
    timer = handle;
  }

  function stop(): void {
    if (timer !== undefined) {
      if (clock !== undefined) clock.clearInterval(timer);
      else clearInterval(timer as ReturnType<typeof setInterval>);
    }
    timer = undefined;
  }

  function watch(): () => void {
    clients += 1;
    if (clients === 1) start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clients = Math.max(0, clients - 1);
      if (clients === 0) stop();
    };
  }

  const events = (): EventStream => streamOf(bus, [watch]);

  return {
    routes: [
      { method: "GET", path: "/api/board", handler: readBoard },
      { method: "GET", path: "/api/agents", handler: () => options.agents() },
      {
        method: "GET",
        path: "/api/studio",
        handler: async () => {
          const board = await options.board.read();
          return (
            (await options.studio?.(board)) ?? {
              lanes: [],
              merges: [],
              at: new Date().toISOString(),
            }
          );
        },
      },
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
    refresh: pollBoard,
    watch,
    close() {
      stop();
      offLog();
    },
  };
}

/**
 * An SSE stream of `bus`. Each `watchers` entry is called when the stream opens and its
 * release when it ends, so the boards it shows keep their poll. A Project event's frame
 * carries its `project` field (MET-407).
 */
export function streamOf(
  bus: EventBus,
  watchers: ReadonlyArray<() => () => void>,
  /**
   * Called once when the stream opens, with `attach`: each watcher passed to it later is
   * held by this stream too, and released when it ends (MET-409 review R2). Returns the
   * call that stops further attaches.
   */
  live?: (attach: (watch: () => () => void) => void) => () => void,
): EventStream {
  return new EventStream((send, lastEventId) => {
    const forward: SendServerEvent = Object.assign(
      (event: ServerEvent, id?: string) => send(event.type, eventData(event), id),
      {
        onDrain: (listener: () => void) => send.onDrain(listener),
        close: () => send.close(),
      },
    );
    const unsubscribe = bus.subscribe(lastEventId, forward);
    const releases = watchers.map((watch) => watch());
    let ended = false;
    const offLive = live?.((watch) => {
      if (!ended) releases.push(watch());
    });
    return () => {
      ended = true;
      offLive?.();
      unsubscribe();
      for (const release of releases) release();
    };
  });
}
