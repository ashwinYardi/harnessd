// Per-ticket loop metrics (MET-288): lead time, runs by role, review and QA rounds and the
// stops of each parent issue, and the totals next to the fast-loop targets. The loop calls
// `record` at a few points; GET /api/metrics and the daily summary read `snapshot`. State
// lives in `<repo>/.harnessd/state/metrics.json`, so the rows survive a daemon restart.
// Recording never throws into the loop: a failed write logs one line.
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentRole,
  METRICS_TARGETS,
  type MetricsRole,
  type MetricsTotals,
  type MetricsView,
  type MetricTotal,
  type TicketMetrics,
  type TicketMetricsRow,
  type TokenSum,
} from "@harnessd/shared";
import { writeJsonAtomic } from "../control/files.ts";
import type { Notice, Notifier } from "./notifier.ts";

/**
 * One thing the loop saw. `parentId` names the parent issue. `ref` is an issue id or key
 * the recorder resolves to its parent through `link`, `picked` and `done`; an unknown ref
 * is dropped.
 */
export type MetricsEvent =
  /** The loop picked the parent up from Ready: its grill starts. The first one counts. */
  | { type: "picked"; parentId: string; key: string }
  /** A sub-issue run starts: its id and key now resolve to the parent. */
  | { type: "link"; issueId: string; issueKey: string; parentId: string }
  /** An agent run finished. `tokens` is unset when the run reported no usage. */
  | { type: "run"; parentId: string; role: MetricsRole; tokens?: TokenSum }
  /** The reviewer judged one PR head. */
  | { type: "review"; parentId: string }
  /** A QA round judged `judged` parts. */
  | { type: "qa"; parentId: string; judged: number }
  /** A run stopped and its next run moves to another harness (D-048): `switchWhy`'s reason. */
  | { type: "switch"; ref: string; reason: string }
  /** A notice the loop sent: a merge, a Needs input or a PR that waits for a human. */
  | { type: "notice"; kind: Notice["kind"]; ref: string; part?: string }
  /** The loop saw the parent in Done. The first one counts. */
  | { type: "done"; parentId: string; key: string };

export interface MetricsState {
  version: 1;
  /** One row per parent issue id. */
  tickets: Record<string, TicketMetrics>;
  /** Issue id or key to parent id, for the events that name a part. Pruned at Done. */
  links: Record<string, string>;
}

export interface MetricsStore {
  load(): Promise<MetricsState>;
  save(state: MetricsState): Promise<void>;
}

export interface MetricsRecorder {
  /** Applies one event, then writes the file. Never throws and never waits. */
  record(event: MetricsEvent): void;
  /** The rows and totals after every event recorded so far. */
  snapshot(): Promise<MetricsView>;
}

export interface MetricsRecorderOptions {
  store: MetricsStore;
  now?: () => Date;
  log?: (line: string) => void;
}

const DAY_MS = 24 * 60 * 60_000;

/** The metrics role of a config role: backend and frontend agents are builders. */
export function metricsRoleOf(role: AgentRole | undefined): MetricsRole | undefined {
  if (role === "backend" || role === "frontend") return "builder";
  return role;
}

/** The stop class of a `switchWhy` reason (D-048). Stalls have their own count. */
function stopClass(reason: string): string {
  if (reason === "timed out") return "timed_out";
  if (reason === "hit its usage limit") return "limited";
  if (reason === "is not signed in") return "signed_out";
  if (reason.startsWith("failed")) return "failed";
  return "other";
}

function emptyTicket(parentId: string): TicketMetrics {
  return {
    parentId,
    runs: { coordinator: 0, builder: 0, reviewer: 0, qa: 0 },
    reviewRounds: 0,
    qaRounds: 0,
    prs: [],
    needsInput: 0,
    humanActions: 0,
    stalls: 0,
    stops: {},
  };
}

function emptyState(): MetricsState {
  return { version: 1, tickets: {}, links: {} };
}

/** Applies one event to the state. Pure apart from the state it changes. */
export function applyEvent(state: MetricsState, event: MetricsEvent, at: string): void {
  const row = (parentId: string): TicketMetrics => {
    state.tickets[parentId] ??= emptyTicket(parentId);
    return state.tickets[parentId];
  };
  const resolve = (ref: string): TicketMetrics | undefined => {
    const id = state.links[ref] ?? ref;
    return state.tickets[id];
  };
  switch (event.type) {
    case "picked": {
      const t = row(event.parentId);
      t.key = event.key;
      t.pickedAt ??= at;
      state.links[event.key] = event.parentId;
      return;
    }
    case "link":
      state.links[event.issueId] = event.parentId;
      state.links[event.issueKey] = event.parentId;
      return;
    case "run": {
      const t = row(event.parentId);
      t.runs[event.role] += 1;
      if (event.tokens !== undefined) {
        const sum = t.tokens ?? { input: 0, cached: 0, output: 0 };
        t.tokens = {
          input: sum.input + event.tokens.input,
          cached: sum.cached + event.tokens.cached,
          output: sum.output + event.tokens.output,
        };
      }
      return;
    }
    case "review":
      row(event.parentId).reviewRounds += 1;
      return;
    case "qa":
      row(event.parentId).qaRounds += event.judged;
      return;
    case "switch": {
      const t = resolve(event.ref);
      if (t === undefined) return;
      if (event.reason === "stalled") t.stalls += 1;
      else {
        const cls = stopClass(event.reason);
        t.stops[cls] = (t.stops[cls] ?? 0) + 1;
      }
      return;
    }
    case "notice": {
      const t = resolve(event.ref) ?? (event.part === undefined ? undefined : resolve(event.part));
      if (t === undefined) return;
      if (event.kind === "needs_input") t.needsInput += 1;
      else if (event.kind === "needs_human") t.humanActions += 1;
      else if (event.part !== undefined && !t.prs.includes(event.part)) t.prs.push(event.part);
      return;
    }
    case "done": {
      const t = row(event.parentId);
      t.key ??= event.key;
      t.doneAt ??= at;
      // The parent is finished: its parts no longer need to resolve.
      for (const [ref, parent] of Object.entries(state.links)) {
        if (parent === event.parentId) delete state.links[ref];
      }
      return;
    }
  }
}

function leadMinutes(t: TicketMetrics): number | null {
  if (t.pickedAt === undefined || t.doneAt === undefined) return null;
  return (Date.parse(t.doneAt) - Date.parse(t.pickedAt)) / 60_000;
}

function isZeroTouch(t: TicketMetrics): boolean {
  return t.needsInput === 0 && t.humanActions === 0;
}

function median(sorted: readonly number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** The nearest-rank percentile: the value at rank ceil(p × n). */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(1, Math.ceil(p * sorted.length)) - 1] ?? null;
}

function total(key: keyof typeof METRICS_TARGETS, value: number | null): MetricTotal {
  const { target, goal } = METRICS_TARGETS[key];
  const met = value === null ? null : goal === "at_most" ? value <= target : value >= target;
  return { value, target, goal, met };
}

/**
 * The totals of a set of rows at `now`. Lead time, zero-touch and the per-PR totals use the
 * tickets with both a pick-up and a Done time; the per-PR totals divide by their merged PRs.
 * Tickets per day counts every ticket that reached Done in the 7 days before `now`.
 */
export function totals(tickets: readonly TicketMetrics[], now: Date): MetricsTotals {
  const finished = tickets.filter((t) => leadMinutes(t) !== null);
  const leads = finished.map((t) => leadMinutes(t) as number).sort((a, b) => a - b);
  const prs = finished.reduce((n, t) => n + t.prs.length, 0);
  const perPr = (count: (t: TicketMetrics) => number): number | null =>
    prs === 0
      ? null
      : finished.filter((t) => t.prs.length > 0).reduce((n, t) => n + count(t), 0) / prs;
  const since = now.getTime() - 7 * DAY_MS;
  const recent = tickets.filter((t) => {
    if (t.doneAt === undefined) return false;
    const done = Date.parse(t.doneAt);
    return done > since && done <= now.getTime();
  }).length;
  return {
    tickets: finished.length,
    leadMinutesMedian: total("leadMinutesMedian", median(leads)),
    leadMinutesP90: total("leadMinutesP90", percentile(leads, 0.9)),
    zeroTouchRate: total(
      "zeroTouchRate",
      finished.length === 0 ? null : finished.filter(isZeroTouch).length / finished.length,
    ),
    runsPerPr: total(
      "runsPerPr",
      perPr((t) => t.runs.builder + t.runs.reviewer + t.runs.qa),
    ),
    reviewRoundsPerPr: total(
      "reviewRoundsPerPr",
      perPr((t) => t.reviewRounds),
    ),
    qaRoundsPerPr: total(
      "qaRoundsPerPr",
      perPr((t) => t.qaRounds),
    ),
    ticketsPerDay: total("ticketsPerDay", recent / 7),
  };
}

function row(t: TicketMetrics): TicketMetricsRow {
  return { ...structuredClone(t), leadMinutes: leadMinutes(t), zeroTouch: isZeroTouch(t) };
}

/** Newest first: by Done time, else by pick-up time. */
function newestFirst(a: TicketMetrics, b: TicketMetrics): number {
  const time = (t: TicketMetrics) => t.doneAt ?? t.pickedAt ?? "";
  return time(b).localeCompare(time(a));
}

/** The view of GET /api/metrics. */
export function metricsView(state: MetricsState, now: Date): MetricsView {
  const tickets = Object.values(state.tickets);
  return {
    at: now.toISOString(),
    tickets: [...tickets].sort(newestFirst).map(row),
    totals: totals(tickets, now),
  };
}

function minutes(value: number | null): string {
  return value === null ? "n/a" : `${Math.round(value)}m`;
}

function ratio(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

/** The one totals line of the daily summary. */
export function formatTotalsLine(t: MetricsTotals): string {
  const zero =
    t.zeroTouchRate.value === null ? "n/a" : `${Math.round(t.zeroTouchRate.value * 100)}%`;
  return [
    `Loop metrics (${t.tickets} ${t.tickets === 1 ? "ticket" : "tickets"}): lead median ${minutes(t.leadMinutesMedian.value)} (target ≤${t.leadMinutesMedian.target}m)`,
    `p90 ${minutes(t.leadMinutesP90.value)} (≤${t.leadMinutesP90.target}m)`,
    `zero-touch ${zero} (≥${Math.round(t.zeroTouchRate.target * 100)}%)`,
    `runs/PR ${ratio(t.runsPerPr.value)} (≤${t.runsPerPr.target})`,
    `review rounds/PR ${ratio(t.reviewRoundsPerPr.value)} (≤${t.reviewRoundsPerPr.target})`,
    `QA rounds/PR ${ratio(t.qaRoundsPerPr.value)} (≤${t.qaRoundsPerPr.target})`,
    `tickets/day ${ratio(t.ticketsPerDay.value)} (≥${t.ticketsPerDay.target})`,
  ].join(", ");
}

export function createMetricsRecorder(options: MetricsRecorderOptions): MetricsRecorder {
  const { store } = options;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  let state: MetricsState | undefined;
  /** Every step runs in turn, so events apply in the order they were recorded. */
  let chain: Promise<unknown> = Promise.resolve();

  async function current(): Promise<MetricsState> {
    if (state === undefined) {
      try {
        state = await store.load();
      } catch (error) {
        log(`metrics: could not load the state, starting empty: ${(error as Error).message}`);
        state = emptyState();
      }
    }
    return state;
  }

  return {
    record(event) {
      // The time is read now, not when the step runs.
      const at = now().toISOString();
      chain = chain
        .then(async () => {
          const s = await current();
          applyEvent(s, event, at);
          try {
            await store.save(s);
          } catch (error) {
            log(`metrics: could not save: ${(error as Error).message}`);
          }
        })
        .catch((error: unknown) => {
          log(`metrics: could not record ${event.type}: ${(error as Error).message}`);
        });
    },
    async snapshot() {
      await chain;
      return metricsView(await current(), now());
    },
  };
}

/** A notifier that records each notice, then hands it to `inner`. */
export function withMetrics(inner: Notifier, metrics: MetricsRecorder | undefined): Notifier {
  if (metrics === undefined) return inner;
  return {
    notify(notice) {
      metrics.record({
        type: "notice",
        kind: notice.kind,
        ref: notice.issue.key,
        ...(notice.part === undefined ? {} : { part: notice.part }),
      });
      return inner.notify(notice);
    },
  };
}

export function metricsStatePath(repoDir: string): string {
  return join(repoDir, ".harnessd", "state", "metrics.json");
}

const count = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
const iso = (v: unknown): string | undefined =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : undefined;

/** One row from the file, with every count defaulted. Undefined when it is not a row. */
function parseTicket(id: string, value: unknown): TicketMetrics | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Partial<Record<keyof TicketMetrics, unknown>>;
  const t = emptyTicket(id);
  if (typeof v.key === "string") t.key = v.key;
  const picked = iso(v.pickedAt);
  if (picked !== undefined) t.pickedAt = picked;
  const done = iso(v.doneAt);
  if (done !== undefined) t.doneAt = done;
  const runs = (typeof v.runs === "object" && v.runs !== null ? v.runs : {}) as Record<
    string,
    unknown
  >;
  for (const role of Object.keys(t.runs) as MetricsRole[]) t.runs[role] = count(runs[role]);
  t.reviewRounds = count(v.reviewRounds);
  t.qaRounds = count(v.qaRounds);
  t.prs = Array.isArray(v.prs) ? v.prs.filter((p): p is string => typeof p === "string") : [];
  t.needsInput = count(v.needsInput);
  t.humanActions = count(v.humanActions);
  t.stalls = count(v.stalls);
  if (typeof v.stops === "object" && v.stops !== null) {
    for (const [cls, n] of Object.entries(v.stops)) if (count(n) > 0) t.stops[cls] = count(n);
  }
  if (typeof v.tokens === "object" && v.tokens !== null) {
    const k = v.tokens as Partial<Record<keyof TokenSum, unknown>>;
    t.tokens = { input: count(k.input), cached: count(k.cached), output: count(k.output) };
  }
  return t;
}

/** `<repo>/.harnessd/state/metrics.json`. A missing file is empty; an unreadable one is moved aside. */
export function createFileMetricsStore(repoDir: string): MetricsStore {
  const file = metricsStatePath(repoDir);
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
        throw error;
      }
      try {
        const raw = JSON.parse(text) as Partial<MetricsState> | null;
        if (typeof raw !== "object" || raw === null) throw new Error("not an object");
        const out = emptyState();
        if (typeof raw.tickets === "object" && raw.tickets !== null) {
          for (const [id, value] of Object.entries(raw.tickets)) {
            const t = parseTicket(id, value);
            if (t !== undefined) out.tickets[id] = t;
          }
        }
        if (typeof raw.links === "object" && raw.links !== null) {
          for (const [ref, parent] of Object.entries(raw.links)) {
            if (typeof parent === "string") out.links[ref] = parent;
          }
        }
        return out;
      } catch {
        await rename(file, `${file}.corrupt-${Date.now()}`);
        return emptyState();
      }
    },
    save: (state) => writeJsonAtomic(file, state),
  };
}
