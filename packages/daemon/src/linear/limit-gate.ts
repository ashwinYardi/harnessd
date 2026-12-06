// One Linear limit gate per API key (MET-423, D-094). Linear limits the key, not the Project,
// so every LinearClient in the daemon shares a gate keyed by a hash of the key. The gate
// never holds or logs the key itself. State lives in memory only.
import { createHash } from "node:crypto";

/** The default Linear budget when a response carries no limit headers. */
export const DEFAULT_LINEAR_REQUEST_BUDGET = 5_000;

/** A 429 with no Reset header backs off this long, doubling to at most one hour. */
export const LIMIT_BACKOFF_MS = 15 * 60_000;
export const LIMIT_BACKOFF_MAX_MS = 60 * 60_000;

/** At most this much random jitter is added to a Reset time. */
export const LIMIT_JITTER_MS = 30_000;

/** What a gate remembers about the latest answer. All times are ISO UTC. */
export interface LinearLimitState {
  /** The gate stays closed until this time. Unset when it is open. */
  limitedUntil?: string;
  /** The request window's remaining count from the latest answer. */
  remaining?: number;
  /** The request window's limit from the latest answer. */
  limit?: number;
  /** The request window's reset time from the latest answer. */
  resetAt?: string;
}

/** One rate-limit window's numbers, reset as an epoch in ms. */
export interface LimitWindow {
  limit?: number;
  remaining?: number;
  resetAt?: number;
}

/** The headers one Linear answer carried. */
export interface LinearLimitHeaders {
  requests?: LimitWindow;
  complexity?: LimitWindow;
  /** The X-Complexity cost of the query that answered. */
  complexityUsed?: number;
}

export interface LinearLimitObservation {
  status: number;
  headers?: Headers | Readonly<Record<string, string | null | undefined>>;
  /** True on HTTP 429 or a RATELIMITED GraphQL answer. */
  rateLimited: boolean;
  /** Retry-After in ms, when the answer carried one. */
  retryAfterMs?: number;
  now?: number;
}

export interface LinearLimitGateOptions {
  now?: () => number;
  random?: () => number;
}

function header(
  headers: LinearLimitObservation["headers"] | undefined,
  name: string,
): string | undefined {
  if (headers === undefined) return undefined;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && value !== null && value !== undefined) return value;
  }
  return undefined;
}

function number(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * A Reset is a UTC epoch in ms (D-094). A value below 1e12 counts as seconds, the form the
 * older Linear API used.
 */
export function parseResetEpoch(value: string | undefined): number | undefined {
  const n = number(value);
  if (n === undefined) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : n;
}

/** Reads the X-RateLimit-* and X-Complexity headers of one answer. */
export function readLimitHeaders(headers: LinearLimitObservation["headers"]): LinearLimitHeaders {
  const requestsLimit = number(header(headers, "x-ratelimit-requests-limit"));
  const requestsRemaining = number(header(headers, "x-ratelimit-requests-remaining"));
  const requestsReset = parseResetEpoch(header(headers, "x-ratelimit-requests-reset"));
  const complexityLimit = number(header(headers, "x-ratelimit-complexity-limit"));
  const complexityRemaining = number(header(headers, "x-ratelimit-complexity-remaining"));
  const complexityReset = parseResetEpoch(header(headers, "x-ratelimit-complexity-reset"));
  const complexityUsed = number(header(headers, "x-complexity"));
  const out: LinearLimitHeaders = {};
  if (
    requestsLimit !== undefined ||
    requestsRemaining !== undefined ||
    requestsReset !== undefined
  ) {
    out.requests = {
      ...(requestsLimit === undefined ? {} : { limit: requestsLimit }),
      ...(requestsRemaining === undefined ? {} : { remaining: requestsRemaining }),
      ...(requestsReset === undefined ? {} : { resetAt: requestsReset }),
    };
  }
  if (
    complexityLimit !== undefined ||
    complexityRemaining !== undefined ||
    complexityReset !== undefined
  ) {
    out.complexity = {
      ...(complexityLimit === undefined ? {} : { limit: complexityLimit }),
      ...(complexityRemaining === undefined ? {} : { remaining: complexityRemaining }),
      ...(complexityReset === undefined ? {} : { resetAt: complexityReset }),
    };
  }
  if (complexityUsed !== undefined) out.complexityUsed = complexityUsed;
  return out;
}

/** The hash a gate is keyed by. The key itself is never kept. */
export function linearKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * One key's limit gate. `observe` reads every answer; on a rate-limit answer, or a success
 * whose request or complexity window has nothing left, it closes until the latest exhausted
 * window's Reset plus jitter. `limitedUntil` is the one read every call makes first.
 */
export class LinearLimitGate {
  #now: () => number;
  #random: () => number;
  #limitedUntil: number | undefined;
  #remaining?: number;
  #limit?: number;
  #resetAt?: number;
  /** How many rate-limit answers closed the gate in a row; the no-Reset backoff doubles. */
  #hits = 0;

  constructor(options: LinearLimitGateOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#random = options.random ?? Math.random;
  }

  /** The ISO end of the closure, or undefined when the gate is open. */
  limitedUntil(now = this.#now()): string | undefined {
    if (this.#limitedUntil === undefined) return undefined;
    if (this.#limitedUntil > now) return new Date(this.#limitedUntil).toISOString();
    this.#limitedUntil = undefined;
    return undefined;
  }

  /**
   * The gate's remaining wait in ms, or undefined when it is open. Uses the gate's own clock,
   * so an injected fake clock and the in-request retry agree.
   */
  waitMs(now = this.#now()): number | undefined {
    const until = this.limitedUntil(now);
    if (until === undefined) return undefined;
    return Math.max(0, (this.#limitedUntil ?? now) - now);
  }

  /** The latest numbers from Linear, for LoopView and the status checks. */
  state(now = this.#now()): LinearLimitState {
    const limitedUntil = this.limitedUntil(now);
    return {
      ...(limitedUntil === undefined ? {} : { limitedUntil }),
      ...(this.#remaining === undefined ? {} : { remaining: this.#remaining }),
      ...(this.#limit === undefined ? {} : { limit: this.#limit }),
      ...(this.#resetAt === undefined ? {} : { resetAt: new Date(this.#resetAt).toISOString() }),
    };
  }

  /** The hourly request budget: the latest header, else Linear's 5,000 (D-094). */
  budget(): number {
    return this.#limit ?? DEFAULT_LINEAR_REQUEST_BUDGET;
  }

  /** Reads one answer's headers and closes or opens the gate. */
  observe(input: LinearLimitObservation): void {
    const now = input.now ?? this.#now();
    const headers = readLimitHeaders(input.headers);
    this.#remember(headers);

    const exhausted: LimitWindow[] = [];
    if (headers.requests?.remaining === 0) exhausted.push(headers.requests);
    if (headers.complexity?.remaining === 0) exhausted.push(headers.complexity);

    if (input.rateLimited) {
      this.#hits += 1;
      this.#close(now, exhausted, headers, input.retryAfterMs);
      return;
    }
    if (exhausted.length > 0) {
      this.#close(now, exhausted, headers);
      return;
    }
    // A clean answer with budget left resets the doubling.
    this.#hits = 0;
  }

  #remember(headers: LinearLimitHeaders): void {
    const window = headers.requests ?? headers.complexity;
    if (window?.remaining !== undefined) this.#remaining = window.remaining;
    if (window?.limit !== undefined) this.#limit = window.limit;
    if (window?.resetAt !== undefined) this.#resetAt = window.resetAt;
  }

  #close(
    now: number,
    exhausted: readonly LimitWindow[],
    headers: LinearLimitHeaders,
    retryAfterMs?: number,
  ): void {
    let until = this.#latestReset(exhausted);
    if (until === undefined) {
      until = this.#latestReset([headers.requests, headers.complexity].filter(defined));
    }
    const hasReset = until !== undefined;
    if (until === undefined) {
      // No Reset header: Retry-After, then the 15-minute backoff that doubles to at most an hour.
      const backoff = Math.min(
        LIMIT_BACKOFF_MAX_MS,
        LIMIT_BACKOFF_MS * 2 ** Math.max(0, this.#hits - 1),
      );
      until = now + (retryAfterMs !== undefined ? retryAfterMs : backoff);
    }
    // The jitter belongs to a Reset time; a Retry-After is honoured as given. A late answer
    // with an earlier reset never shortens a closure that is already in force.
    const jitter = hasReset ? Math.floor(this.#random() * LIMIT_JITTER_MS) : 0;
    const next = Math.max(now + 1, until + jitter);
    this.#limitedUntil = Math.max(this.#limitedUntil ?? 0, next);
  }

  #latestReset(windows: readonly (LimitWindow | undefined)[]): number | undefined {
    let latest: number | undefined;
    for (const window of windows) {
      if (window?.resetAt === undefined) continue;
      if (latest === undefined || window.resetAt > latest) latest = window.resetAt;
    }
    return latest;
  }
}

function defined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/** Every daemon-wide gate, keyed by the key's hash. */
const shared = new Map<string, LinearLimitGate>();

/** The gate every LinearClient with this key shares (D-092, D-094). */
export function sharedLinearLimitGate(key: string): LinearLimitGate {
  const hash = linearKeyHash(key);
  let gate = shared.get(hash);
  if (gate === undefined) {
    gate = new LinearLimitGate();
    shared.set(hash, gate);
  }
  return gate;
}

/** The gate's state for one key, without making a call. */
export function sharedLinearLimitState(key: string): LinearLimitState {
  return sharedLinearLimitGate(key).state();
}

/** Drops every shared gate; a test uses it so one case cannot leak into the next. */
export function resetSharedLinearLimitGates(): void {
  shared.clear();
}

/** Creates an isolated gate; a test injects it, and a Project with its own key gets its own. */
export function createLinearLimitGate(options?: LinearLimitGateOptions): LinearLimitGate {
  return new LinearLimitGate(options);
}
