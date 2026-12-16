// The live limit read of each harness (MET-353, D-078): a CLI call that runs no model turn.
// One reader serves the loop, the status check and Settings. It shares a read in flight, so
// one Recheck press starts one CLI process. Its reads feed the daemon's one hold store,
// `<globalDir>/state/holds.json`, which every Project loop shares (D-092).
import type { HarnessId, LimitRead, MergedConfig } from "@harnessd/shared";
import { type Exec, execFile } from "../status/detect.ts";
import { locateHarness, STATUS_TIMEOUT_MS } from "../status/status.ts";
import { agyEnv, agyHome, parseAntigravityQuota } from "./antigravity.ts";
import { claudeUsage } from "./claude-code.ts";
import { codexRateLimits } from "./codex.ts";

/** One harness's read. It never throws; a failure is `{ reason }`. */
export type LimitSource = (timeoutMs: number) => Promise<LimitRead>;

/** What a read says about the hold (D-078). */
export type LimitVerdict =
  /** Every window is below 100 percent: a hold ends at once. */
  | { kind: "room" }
  /** A window is at 100 percent or more: the hold ends at `until`. */
  | { kind: "reached"; until: string }
  /** The read failed, or a reached window gave no reset time: the D-034 backoff stays. */
  | { kind: "unknown"; reason: string };

/**
 * Sorts a read. Reached: any window at 100 percent or more; it ends at the latest reset time
 * among the reached windows. A reached window with no reset time is unknown, like a failure.
 * Room: every window is below 100 percent.
 */
export function classifyLimit(read: LimitRead): LimitVerdict {
  if ("reason" in read) return { kind: "unknown", reason: read.reason };
  if (read.windows.length === 0) return { kind: "unknown", reason: "the read named no window" };
  const reached = read.windows.filter((w) => w.usedPercent >= 100);
  if (reached.length === 0) return { kind: "room" };
  const resets = reached.map((w) =>
    w.resetsAt === undefined ? Number.NaN : Date.parse(w.resetsAt),
  );
  if (resets.some((r) => !Number.isFinite(r))) {
    return { kind: "unknown", reason: "the limit is reached and gave no reset time" };
  }
  return { kind: "reached", until: new Date(Math.max(...resets)).toISOString() };
}

/** Hears each finished read, wherever it started (D-078: every daemon read feeds the hold). */
export type LimitListener = (harness: HarnessId, read: LimitRead) => void;

export interface LimitReader {
  /** True when the harness's CLI has a limit read. */
  has(harness: HarnessId): boolean;
  /** Reads the harness's limits, or joins the read in flight. Never throws. */
  read(harness: HarnessId): Promise<LimitRead>;
  /**
   * A read no older than `maxAgeMs`, else a new one. GET /api/status polls with it, so a
   * poll does not start a CLI process each time.
   */
  recent(harness: HarnessId, maxAgeMs: number): Promise<LimitRead>;
  /**
   * The last finished read and when it finished, without starting one. A Recheck compares
   * against it, so a read another route made meanwhile is not skipped (MET-399).
   */
  last(harness: HarnessId): { at: number; read: LimitRead } | undefined;
  /** Hears every finished read. Returns the unsubscribe. */
  onRead(listener: LimitListener): () => void;
}

/**
 * The reader over `sources`. Each read gets `timeoutMs` (the status-engine limit, D-042); a
 * source that does not answer in time is a failed read.
 */
export function createLimitReader(options: {
  sources: Partial<Record<HarnessId, LimitSource>>;
  timeoutMs?: number;
  /** Default Date.now. */
  now?: () => number;
}): LimitReader {
  const timeoutMs = options.timeoutMs ?? STATUS_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const inFlight = new Map<HarnessId, Promise<LimitRead>>();
  const last = new Map<HarnessId, { at: number; read: LimitRead }>();
  const listeners = new Set<LimitListener>();

  async function once(harness: HarnessId, source: LimitSource): Promise<LimitRead> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<LimitRead>((done) => {
      timer = setTimeout(
        () => done({ reason: `the limit read timed out after ${timeoutMs / 1000} s` }),
        // The source kills its own process at the limit; this is the guard behind it.
        timeoutMs + 250,
      );
    });
    let read: LimitRead;
    try {
      read = await Promise.race([
        source(timeoutMs).catch((e: unknown) => ({
          reason: `the limit read failed: ${e instanceof Error ? e.message : String(e)}`,
        })),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
    last.set(harness, { at: now(), read });
    for (const listener of listeners) {
      try {
        listener(harness, read);
      } catch {
        // A listener's failure is its own; the read still answers.
      }
    }
    return read;
  }

  const reader: LimitReader = {
    has: (harness) => options.sources[harness] !== undefined,
    recent(harness, maxAgeMs) {
      const kept = last.get(harness);
      if (kept !== undefined && now() - kept.at < maxAgeMs) return Promise.resolve(kept.read);
      return reader.read(harness);
    },
    last: (harness) => last.get(harness),
    read(harness) {
      const source = options.sources[harness];
      if (source === undefined) {
        return Promise.resolve({ reason: "this harness has no limit read" });
      }
      const running = inFlight.get(harness);
      if (running !== undefined) return running;
      const next = once(harness, source).finally(() => inFlight.delete(harness));
      inFlight.set(harness, next);
      return next;
    },
    onRead(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return reader;
}

/** The real sources: Codex and Claude Code have a read; OpenCode has none (D-078). */
export function harnessLimitSources(options: {
  env: NodeJS.ProcessEnv;
  /** The workspace; the Codex read runs there, like the model list. */
  cwd: string;
  globalDir?: string;
  /** The merged config, for `[harnesses.<id>] bin`. Undefined when it does not load. */
  config: () => Promise<MergedConfig | undefined>;
  isExecutable?: (path: string) => Promise<boolean>;
  exec?: Exec;
  /** Default: the adapter's own reads. */
  codex?: typeof codexRateLimits;
  claude?: typeof claudeUsage;
}): Partial<Record<HarnessId, LimitSource>> {
  const exec = options.exec ?? execFile;
  const codex = options.codex ?? codexRateLimits;
  const claude = options.claude ?? claudeUsage;
  // D-031: the same binary lookup as the model list and the status checks.
  const find = async (harness: HarnessId) =>
    locateHarness(harness, {
      config: await options.config().catch(() => undefined),
      env: options.env,
      ...(options.isExecutable ? { isExecutable: options.isExecutable } : {}),
    });
  const antigravity: LimitSource = async (timeoutMs) => {
    const found = await find("antigravity");
    if ("absent" in found) return { reason: found.absent };
    const result = await exec(found.path, ["usage", "--json"], {
      cwd: options.cwd,
      env: { ...options.env, ...agyEnv(agyHome(options.globalDir)) },
      timeoutMs,
    });
    if (result.code !== 0) return { reason: `agy usage exited ${result.code}` };
    return parseAntigravityQuota(result.stdout);
  };
  return {
    ...(options.env.GEMINI_API_KEY ? {} : { antigravity }),
    codex: async (timeoutMs) => {
      const found = await find("codex");
      if ("absent" in found) return { reason: found.absent };
      return codex(found.path, { env: options.env, cwd: options.cwd, timeoutMs });
    },
    "claude-code": async (timeoutMs) => {
      const found = await find("claude-code");
      if ("absent" in found) return { reason: found.absent };
      // CLAUDE_USAGE_ARGV reads no settings source at all, so the cwd adds nothing (D-031).
      return claude(found.path, { env: options.env, cwd: options.cwd, timeoutMs, exec });
    },
  };
}
