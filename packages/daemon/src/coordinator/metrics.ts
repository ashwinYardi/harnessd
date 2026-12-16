// Per-ticket loop metrics (MET-288): lead time, runs by role, review and QA rounds and the
// stops of each parent issue, and the totals next to the fast-loop targets. The loop calls
// `record` at a few points; GET /api/metrics and the daily summary read `snapshot`. State
// lives in `<repo>/.harnessd/state/metrics.json`, so the rows survive a daemon restart.
// Recording never throws into the loop: a failed write logs one line. A file that does
// not load is never written over: events wait in memory and the load is retried.
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  kindOf,
  type LinearMetricsView,
  type LinearTickMetric,
  METRICS_TARGETS,
  type MetricsRole,
  type MetricsTotals,
  type MetricsView,
  type MetricTotal,
  type RoleMap,
  type RoleName,
  type StudioMerge,
  type StudioStop,
  type TicketMetrics,
  type TicketMetricsRow,
  type TokenSum,
} from "@harnessd/shared";
import { writeJsonAtomic } from "../control/files.ts";
import type { Notice, Notifier } from "./notifier.ts";
import { loopStateDir } from "./state.ts";
import { STUDIO_MERGE_KEEP_MS } from "./studio.ts";

/**
 * One thing the loop saw. `parentId` names the parent issue. `ref` is an issue id or key
 * the recorder resolves to its parent through `link`, `picked` and `done`; an unknown ref
 * is dropped.
 */
export type MetricsEvent =
  | { type: "studio-stop"; parentId: string; stop: StudioStop; at: string }
  | {
      type: "studio-ship";
      parentId: string;
      partId: string;
      author: string;
      title: string;
      role: RoleName;
    }
  | { type: "studio-merge"; merge: StoredStudioMerge }

  /** The loop picked the parent up from Ready: its grill starts. The first one counts. */
  | { type: "picked"; parentId: string; key: string }
  /** A sub-issue run starts: its id and key now resolve to the parent. */
  | { type: "link"; issueId: string; issueKey: string; parentId: string }
  /**
   * An agent run finished. `tokens` is unset when the run reported no usage. Without a
   * `parentId`, the run's issue key or id in `ref` resolves through the saved links.
   */
  | ({ type: "run"; role: MetricsRole; tokens?: TokenSum; agent?: string } & (
      | { parentId: string; ref?: undefined }
      | { parentId?: undefined; ref: string }
    ))
  /** The reviewer judged one PR head. */
  | { type: "review"; parentId: string }
  /** A QA round judged `judged` parts. */
  | { type: "qa"; parentId: string; judged: number }
  /** A run stopped and its next run moves to another harness (D-048): `switchWhy`'s reason. */
  | { type: "switch"; ref: string; reason: string }
  /** A notice the loop sent: a merge, a Needs input or a PR that waits for a human. */
  | { type: "notice"; kind: Notice["kind"]; ref: string; part?: string }
  /** The loop saw the parent in Done. The first one counts. */
  | { type: "done"; parentId: string; key: string }
  /** The loop saw the parent canceled: its links drop, and its row keeps the time. */
  | { type: "canceled"; parentId: string };

interface StudioTicket {
  stops?: Partial<Record<StudioStop, string>>;
  lastAgent?: string;
  ships?: Record<string, { author: string; title: string; role?: string }>;
}

interface StoredStudioMerge extends StudioMerge {
  parentId: string;
  partId?: string;
}

export interface StudioMetrics {
  tickets: Record<
    string,
    StudioTicket & Pick<TicketMetrics, "key" | "pickedAt" | "doneAt" | "canceledAt">
  >;
  merges?: StoredStudioMerge[];
}

interface StoredTicket extends TicketMetrics {
  studio?: StudioTicket;
}

export interface MetricsState {
  version: 1;
  /** One row per parent issue id. */
  tickets: Record<string, StoredTicket>;
  studioMerges?: StoredStudioMerge[];
  /** Issue id or key to parent id, for the events that name a part. Pruned at Done and cancel. */
  links: Record<string, string>;
}

export interface MetricsStore {
  load(): Promise<MetricsState>;
  save(state: MetricsState): Promise<void>;
}

export interface MetricsRecorder {
  /** Applies one event, then writes the file. Never throws and never waits. */
  record(event: MetricsEvent): void;
  /**
   * The rows and totals after every event recorded so far, the newest `limit` rows only
   * when it is set. The totals always use every kept row. A write that hangs past the
   * timeout gives the view in memory instead.
   */
  snapshot(options?: { limit?: number }): Promise<MetricsView>;
  studio?(): Promise<StudioMetrics>;
}

export interface MetricsRecorderOptions {
  store: MetricsStore;
  now?: () => Date;
  log?: (line: string) => void;
  /** How long a snapshot waits for pending writes. Default METRICS_SNAPSHOT_TIMEOUT_MS. */
  snapshotTimeoutMs?: number;
}

const DAY_MS = 24 * 60 * 60_000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rows untouched for longer than this drop from the file. */
export const METRICS_KEEP_DAYS = 90;
/** At most this many rows stay in the file: the most recently touched ones. */
export const METRICS_MAX_TICKETS = 500;
/** At most this many events wait in memory while the file cannot load (MET-289). */
export const METRICS_MAX_HELD = 1_000;
export const METRICS_SNAPSHOT_TIMEOUT_MS = 2_000;

/** The metrics role of a config role: every builder kind role counts as builder (D-101). */
export function metricsRoleOf(
  role: RoleName | undefined,
  roles?: RoleMap,
): MetricsRole | undefined {
  const kind = kindOf(role, roles);
  if (kind === "builder") return "builder";
  if (kind === "architect") return "coordinator";
  if (kind === "qa" || kind === "reviewer" || kind === "coordinator") return kind;
  return undefined;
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
  const row = (parentId: string): StoredTicket => {
    state.tickets[parentId] ??= emptyTicket(parentId);
    const t = state.tickets[parentId];
    t.updatedAt = at;
    return t;
  };
  const resolve = (ref: string): StoredTicket | undefined => {
    const t = state.tickets[state.links[ref] ?? ref];
    if (t !== undefined) t.updatedAt = at;
    return t;
  };
  const unlink = (parentId: string): void => {
    for (const [ref, parent] of Object.entries(state.links)) {
      if (parent === parentId) delete state.links[ref];
    }
  };
  switch (event.type) {
    case "studio-stop": {
      const t = row(event.parentId);
      t.studio ??= {};
      t.studio.stops ??= {};
      t.studio.stops[event.stop] ??= event.at;
      return;
    }
    case "studio-ship": {
      const t = row(event.parentId);
      t.studio ??= {};
      t.studio.ships ??= {};
      t.studio.ships[event.partId] = { author: event.author, title: event.title, role: event.role };
      return;
    }
    case "studio-merge":
      state.studioMerges ??= [];
      if (!state.studioMerges.some((merge) => merge.pr === event.merge.pr)) {
        state.studioMerges.push(event.merge);
      }
      return;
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
      const t = event.parentId !== undefined ? row(event.parentId) : resolve(event.ref);
      if (t === undefined) return;
      t.runs[event.role] += 1;
      if (event.agent !== undefined) {
        t.studio ??= {};
        t.studio.lastAgent = event.agent;
      }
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
      unlink(event.parentId);
      return;
    }
    case "canceled": {
      const t = state.tickets[event.parentId];
      if (t !== undefined) {
        t.canceledAt ??= at;
        t.updatedAt = at;
      }
      unlink(event.parentId);
      return;
    }
  }
}

/**
 * Keeps the file bounded: drops the rows untouched for METRICS_KEEP_DAYS, then all but the
 * METRICS_MAX_TICKETS most recently touched, and the links of every dropped row.
 */
export function pruneState(state: MetricsState, now: Date): void {
  if (state.studioMerges !== undefined) {
    state.studioMerges = state.studioMerges.filter(
      (merge) => Date.parse(merge.mergedAt) >= now.getTime() - STUDIO_MERGE_KEEP_MS,
    );
  }
  const touched = (t: TicketMetrics): string =>
    t.updatedAt ?? t.doneAt ?? t.canceledAt ?? t.pickedAt ?? now.toISOString();
  const cutoff = now.getTime() - METRICS_KEEP_DAYS * DAY_MS;
  const rows = Object.values(state.tickets).sort((a, b) => touched(b).localeCompare(touched(a)));
  const dropped = new Set<string>();
  rows.forEach((t, i) => {
    if (i >= METRICS_MAX_TICKETS || Date.parse(touched(t)) < cutoff) dropped.add(t.parentId);
  });
  if (dropped.size === 0) return;
  for (const id of dropped) delete state.tickets[id];
  for (const [ref, parent] of Object.entries(state.links)) {
    if (dropped.has(parent)) delete state.links[ref];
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

function row(t: StoredTicket): TicketMetricsRow {
  const { studio: _studio, ...ticket } = t;
  return { ...structuredClone(ticket), leadMinutes: leadMinutes(t), zeroTouch: isZeroTouch(t) };
}

/** Newest first: by Done time, else by pick-up time. */
function newestFirst(a: TicketMetrics, b: TicketMetrics): number {
  const time = (t: TicketMetrics) => t.doneAt ?? t.pickedAt ?? "";
  return time(b).localeCompare(time(a));
}

/** The view of GET /api/metrics. */
export function metricsView(
  state: MetricsState,
  now: Date,
  limit?: number,
  loaded = true,
): MetricsView {
  const tickets = Object.values(state.tickets);
  const sorted = [...tickets].sort(newestFirst);
  return {
    at: now.toISOString(),
    loaded,
    tickets: (limit === undefined ? sorted : sorted.slice(0, limit)).map(row),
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
  const timeoutMs = options.snapshotTimeoutMs ?? METRICS_SNAPSHOT_TIMEOUT_MS;
  /** Set once the file loaded. Nothing is saved before, so a file that failed to load stays. */
  let state: MetricsState | undefined;
  /** The one load in progress: every path awaits it, so two loads never race. */
  let loading: Promise<MetricsState | undefined> | undefined;
  /** Events recorded while the file could not load. They apply once it loads. */
  const held: Array<{ event: MetricsEvent; at: string }> = [];
  /** Set once the held queue dropped an event, so the drop logs one line. */
  let dropLogged = false;
  /** Every step runs in turn, so events apply in the order they were recorded. */
  let chain: Promise<unknown> = Promise.resolve();

  function load(): Promise<MetricsState | undefined> {
    if (state !== undefined) return Promise.resolve(state);
    loading ??= store.load().then(
      (loaded) => {
        for (const h of held) applyEvent(loaded, h.event, h.at);
        held.length = 0;
        state = loaded;
        return loaded;
      },
      (error: unknown) => {
        // Retried on the next event or snapshot. The file on disk is never replaced meanwhile.
        loading = undefined;
        log(`metrics: could not load the file, keeping events in memory: ${message(error)}`);
        return undefined;
      },
    );
    return loading;
  }

  /** The state as it is in memory now: the loaded one, or the held events on an empty one. */
  function inMemory(): MetricsState {
    if (state !== undefined) return state;
    const s = emptyState();
    for (const h of held) applyEvent(s, h.event, h.at);
    return s;
  }

  async function settle(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), timeoutMs);
      timer.unref?.();
    });
    const settled = await Promise.race([chain.then(() => load()), late]);
    clearTimeout(timer);
    if (settled === "late") log("metrics: a write is slow, serving the view in memory");
  }

  return {
    record(event) {
      // The time is read now, not when the step runs.
      const at = now().toISOString();
      chain = chain
        .then(async () => {
          const s = await load();
          if (s === undefined) {
            held.push({ event, at });
            // A file that never loads must not grow the queue without a limit (MET-289).
            if (held.length > METRICS_MAX_HELD) {
              held.splice(0, held.length - METRICS_MAX_HELD);
              if (!dropLogged) {
                dropLogged = true;
                log(`metrics: over ${METRICS_MAX_HELD} held events, dropping the oldest`);
              }
            }
            return;
          }
          applyEvent(s, event, at);
          pruneState(s, new Date(at));
          try {
            await store.save(s);
          } catch (error) {
            log(`metrics: could not save: ${message(error)}`);
          }
        })
        .catch((error: unknown) => {
          log(`metrics: could not record ${event.type}: ${message(error)}`);
        });
    },
    async snapshot(opts = {}) {
      await settle();
      return metricsView(inMemory(), now(), opts.limit, state !== undefined);
    },
    async studio() {
      await settle();
      const { tickets, studioMerges } = inMemory();
      return structuredClone({
        tickets: Object.fromEntries(
          Object.entries(tickets).map(([id, ticket]) => [
            id,
            {
              ...ticket.studio,
              ...(ticket.key === undefined ? {} : { key: ticket.key }),
              ...(ticket.pickedAt === undefined ? {} : { pickedAt: ticket.pickedAt }),
              ...(ticket.doneAt === undefined ? {} : { doneAt: ticket.doneAt }),
              ...(ticket.canceledAt === undefined ? {} : { canceledAt: ticket.canceledAt }),
            },
          ]),
        ),
        ...(studioMerges === undefined ? {} : { merges: studioMerges }),
      });
    },
  };
}

/** The last tick records kept in memory (MET-423, D-094). */
export const LINEAR_TICK_KEEP = 60;

/** The Linear limit numbers a metrics view carries, without importing the gate. */
export interface LinearLimitNumbers {
  limitedUntil?: string;
  remaining?: number;
  limit?: number;
  resetAt?: string;
}

/** Records one Project tick's Linear use, in memory only (MET-423, D-094). */
export interface LinearTickRecorder {
  record(metric: LinearTickMetric): void;
  /** The latest tick and the last hour's sums for one Project. */
  view(project: string, state?: LinearLimitNumbers, now?: Date): LinearMetricsView;
}

/** Creates the in-memory tick recorder. It is not stored in metrics.json. */
export function createLinearTickMetrics(): LinearTickRecorder {
  const records: LinearTickMetric[] = [];
  return {
    record(metric) {
      records.push(structuredClone(metric));
      if (records.length > LINEAR_TICK_KEEP) records.splice(0, records.length - LINEAR_TICK_KEEP);
    },
    view(project, state = {}, now = new Date()) {
      const since = now.getTime() - 60 * 60_000;
      const mine = records.filter((record) => record.project === project);
      const last = mine.at(-1);
      const recent = mine.filter((record) => Date.parse(record.at) >= since);
      const out: LinearMetricsView = {
        hourly: {
          requests: recent.reduce((n, record) => n + record.requests, 0),
          complexity: recent.reduce((n, record) => n + record.complexity, 0),
        },
      };
      if (last !== undefined) out.lastTick = structuredClone(last);
      if (state.remaining !== undefined) out.remaining = state.remaining;
      if (state.limit !== undefined) out.limit = state.limit;
      if (state.resetAt !== undefined) out.resetAt = state.resetAt;
      if (state.limitedUntil !== undefined) out.limitedUntil = state.limitedUntil;
      return out;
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

/** `<project>/state/metrics.json`, or `<repo>/.harnessd/state/metrics.json` with no Project. */
export function metricsStatePath(repoDir: string, projectDir?: string): string {
  return join(loopStateDir(repoDir, projectDir), "metrics.json");
}

const count = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
const iso = (v: unknown): string | undefined =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : undefined;

/** One row from the file, with every count defaulted. Undefined when it is not a row. */
function parseTicket(id: string, value: unknown): StoredTicket | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Partial<Record<keyof StoredTicket, unknown>>;
  const t: StoredTicket = emptyTicket(id);
  if (typeof v.key === "string") t.key = v.key;
  const picked = iso(v.pickedAt);
  if (picked !== undefined) t.pickedAt = picked;
  const done = iso(v.doneAt);
  if (done !== undefined) t.doneAt = done;
  const canceled = iso(v.canceledAt);
  if (canceled !== undefined) t.canceledAt = canceled;
  const updated = iso(v.updatedAt);
  if (updated !== undefined) t.updatedAt = updated;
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
  const studio = parseStudioTicket(v.studio);
  if (studio !== undefined) t.studio = studio;
  return t;
}

function parseStudioTicket(value: unknown): StudioTicket | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { stops, lastAgent, ships } = value as Partial<Record<keyof StudioTicket, unknown>>;
  const out: StudioTicket = {};
  if (typeof lastAgent === "string") out.lastAgent = lastAgent;
  if (typeof stops === "object" && stops !== null && !Array.isArray(stops)) {
    const entries = Object.entries(stops);
    const names = new Set(["plan", "build", "review", "qa", "merged"]);
    if (entries.every(([name, time]) => names.has(name) && iso(time) !== undefined)) {
      out.stops = Object.fromEntries(entries);
    }
  }
  if (typeof ships === "object" && ships !== null && !Array.isArray(ships)) {
    out.ships = {};
    for (const [id, ship] of Object.entries(ships)) {
      if (typeof ship?.author === "string" && typeof ship?.title === "string") {
        out.ships[id] = {
          author: ship.author,
          title: ship.title,
          ...(typeof ship.role === "string" ? { role: ship.role } : {}),
        };
      }
    }
  }
  return out;
}

function isStudioMerge(value: unknown): value is StoredStudioMerge {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Partial<StoredStudioMerge>;
  return (
    Number.isInteger(m.pr) &&
    typeof m.parentId === "string" &&
    (m.partId === undefined || typeof m.partId === "string") &&
    typeof m.key === "string" &&
    typeof m.title === "string" &&
    typeof m.author === "string" &&
    iso(m.mergedAt) !== undefined &&
    Array.isArray(m.roles) &&
    m.roles.every((role) => typeof role === "string")
  );
}

/** `<repo>/.harnessd/state/metrics.json`. A missing file is empty; an unreadable one is moved aside. */
export function createFileMetricsStore(repoDir: string, projectDir?: string): MetricsStore {
  const file = metricsStatePath(repoDir, projectDir);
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
        if (Array.isArray(raw.studioMerges))
          out.studioMerges = raw.studioMerges.filter(isStudioMerge);
        return out;
      } catch {
        await rename(file, `${file}.corrupt-${Date.now()}`);
        return emptyState();
      }
    },
    save: (state) => writeJsonAtomic(file, state),
  };
}
