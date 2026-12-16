// The hold on a harness that hit a usage limit (MET-70, docs/LOOP.md "Usage limits").
// Pure: the loop owns the state, the clock and the log.
import {
  type HarnessId,
  type HarnessLimit,
  kindOf,
  type ResolvedAgentConfig,
  type RoleKind,
  type RunResult,
} from "@harnessd/shared";
import type { LimitVerdict } from "../adapters/limit-read.ts";
import { resolveFallbacks } from "../config/merge.ts";
import type { HarnessHold } from "./state.ts";

/** The wait after the first limited run that gave no reset time. */
export const FIRST_BACKOFF_MS = 15 * 60_000;
/** The longest backoff wait. */
export const MAX_BACKOFF_MS = 2 * 60 * 60_000;

/** True while no run may start on the harness. */
export function isHeld(hold: HarnessHold | undefined, now: Date): boolean {
  return hold !== undefined && hold.endedAt === undefined && Date.parse(hold.until) > now.getTime();
}

/**
 * The hold after a limited run. A reset time in the future is the end. Without one, a
 * new hold waits the backoff: 15 minutes, doubled after each hold that ended, at most
 * 2 hours. More limited runs during an active hold do not double it.
 */
export function afterLimited(
  prev: HarnessHold | undefined,
  resetAt: string | undefined,
  now: Date,
): HarnessHold {
  const active = isHeld(prev, now);
  const since = active && prev ? prev.since : now.toISOString();
  const reset = resetAt === undefined ? Number.NaN : Date.parse(resetAt);
  if (reset > now.getTime()) {
    const hold: HarnessHold = { until: new Date(reset).toISOString(), since };
    if (prev?.backoffMs !== undefined) hold.backoffMs = prev.backoffMs;
    return hold;
  }
  if (active && prev) return prev;
  const backoffMs =
    prev?.backoffMs === undefined ? FIRST_BACKOFF_MS : Math.min(prev.backoffMs * 2, MAX_BACKOFF_MS);
  return { until: new Date(now.getTime() + backoffMs).toISOString(), since, backoffMs };
}

/** How a limit read changes the hold (D-078). */
export type ReadOutcome =
  /** The read leaves the hold as it is. */
  | { kind: "same" }
  /** Room: the hold ended now. `hold` is what stays in the hold store, if anything. */
  | { kind: "ended"; hold: HarnessHold | undefined; prev: HarnessHold }
  /** Reached: the hold ends at the reset time. */
  | { kind: "moved"; hold: HarnessHold };

/** The minimum time between two loop reads of one harness during a hold (D-078). */
export const LIMIT_READ_EVERY_MS = 5 * 60_000;

/**
 * The hold after a limit read (D-078). Only an active hold changes. Room ends it at once; a
 * hold with a backoff is kept, marked ended, as `releaseExpired` does. Reached sets its end
 * to the reset time, with no backoff doubling. Unknown (a failed read, or a reached window
 * with no reset time) and a reset time that has passed leave the D-034 hold as it is.
 */
export function afterRead(
  prev: HarnessHold | undefined,
  verdict: LimitVerdict,
  now: Date,
): ReadOutcome {
  if (prev === undefined || !isHeld(prev, now)) return { kind: "same" };
  if (verdict.kind === "room") return { kind: "ended", hold: keptAfterEnd(prev, now), prev };
  if (verdict.kind === "reached" && Date.parse(verdict.until) > now.getTime()) {
    if (Date.parse(verdict.until) === Date.parse(prev.until)) return { kind: "same" };
    const hold: HarnessHold = { until: verdict.until, since: prev.since };
    if (prev.backoffMs !== undefined) hold.backoffMs = prev.backoffMs;
    return { kind: "moved", hold };
  }
  return { kind: "same" };
}

/**
 * The hold after an ok run on the harness. An active hold stays as it is: the run started
 * before the limit, so it says nothing about the reset. After the hold, the backoff is
 * cleared. A hold that expired but was not released yet loses only its backoff, so its
 * release still reports the end.
 */
export function afterOk(prev: HarnessHold | undefined, now: Date): HarnessHold | undefined {
  if (prev === undefined || prev.endedAt !== undefined) return undefined;
  if (isHeld(prev, now)) return prev;
  return { until: prev.until, since: prev.since };
}

/**
 * Ends a hold whose time has come. `ended` is true once, on the call that ends it.
 * A hold with a backoff is kept, marked ended, so the next limit doubles the wait.
 */
export function releaseExpired(
  hold: HarnessHold | undefined,
  now: Date,
): { hold: HarnessHold | undefined; ended: boolean } {
  if (hold === undefined || hold.endedAt !== undefined || isHeld(hold, now)) {
    return { hold, ended: false };
  }
  return { hold: keptAfterEnd(hold, now), ended: true };
}

/**
 * What stays in the hold store once a hold ends, however it ends: its time came, a read showed
 * room, a probe passed or the owner ended it (MET-399). A hold with a backoff is kept,
 * marked ended, so the next limit doubles the wait (D-034). Any other hold goes.
 */
export function keptAfterEnd(hold: HarnessHold, now: Date): HarnessHold | undefined {
  if (hold.backoffMs === undefined) return undefined;
  return { ...hold, endedAt: now.toISOString() };
}

/**
 * The fixed harness order of each kind (D-048, D-101). The agent's configured harness comes
 * first, then its fallbacks, then this order, unless the agent sets a `fallbacks` list (D-085),
 * which replaces it. An advisor uses the coordinator order.
 */
export const HARNESS_ORDER: Record<RoleKind, readonly HarnessId[]> = {
  coordinator: ["claude-code", "codex"],
  architect: ["claude-code", "codex"],
  builder: ["opencode", "codex", "claude-code"],
  qa: ["codex", "claude-code"],
  reviewer: ["codex", "claude-code"],
  advisor: ["claude-code", "codex"],
};

/** Why a harness cannot take this run (D-048). */
export type HarnessSkipReason =
  | "has no adapter"
  | "is not installed"
  | "is not signed in"
  | "is limited";

/** What the loop knows about each harness at dispatch time (D-048). */
export interface HarnessAvailability {
  /** A usage-limit hold is in force (D-034). */
  held(harness: HarnessId): boolean;
  /** The loop has an adapter for the harness. */
  hasAdapter(harness: HarnessId): boolean;
  /** The status engine's `harness.<id>.cli` check did not fail or go missing. */
  installed(harness: HarnessId): boolean;
  /** The status engine's `harness.<id>.auth` check did not fail or go missing. */
  signedIn(harness: HarnessId): boolean;
}

/** One step of the order a run may use, and where it comes from (D-085). */
export interface HarnessStep {
  harness: HarnessId;
  /** The step's own model; empty or missing: the harness default applies. */
  model?: string;
  source: "main" | "fallback" | "role";
}

/**
 * The steps one run may use, in order, before any is dropped (D-048, D-085). The main
 * harness comes first. An explicit `fallbacks` list follows, with no role order: `[]` is
 * main only. The legacy pair and an agent with neither form get the role order after.
 */
export function harnessSteps(agent: ResolvedAgentConfig): HarnessStep[] {
  const { steps, source } = resolveFallbacks(agent);
  const out: HarnessStep[] = [{ harness: agent.harness, source: "main" }];
  const seen = new Set<HarnessId>([agent.harness]);
  for (const step of steps) {
    if (seen.has(step.harness)) continue;
    seen.add(step.harness);
    const entry: HarnessStep = { harness: step.harness, source: "fallback" };
    if (step.model !== undefined) entry.model = step.model;
    out.push(entry);
  }
  if (source !== "list") {
    const kind = agent.kind ?? kindOf(agent.role) ?? "builder";
    for (const harness of HARNESS_ORDER[kind]) {
      if (seen.has(harness)) continue;
      seen.add(harness);
      out.push({ harness, source: "role" });
    }
  }
  return out;
}

/** The harness ids one run may use, in order, before any is dropped (D-048). */
export function harnessCandidates(agent: ResolvedAgentConfig): HarnessId[] {
  return harnessSteps(agent).map((step) => step.harness);
}

/** Why this harness cannot take the run now, or undefined when it can. */
export function harnessSkip(
  harness: HarnessId,
  availability: HarnessAvailability,
): HarnessSkipReason | undefined {
  if (!availability.hasAdapter(harness)) return "has no adapter";
  if (!availability.installed(harness)) return "is not installed";
  if (!availability.signedIn(harness)) return "is not signed in";
  if (availability.held(harness)) return "is limited";
  return undefined;
}

/** The agent config for one harness: the main model, the fallback model, the harness default, or the CLI default. */
export function configOnHarness(
  agent: ResolvedAgentConfig,
  harness: HarnessId,
): ResolvedAgentConfig {
  const { model, effort, fallback_harness: _h, fallback_model: _m, fallbacks: _f, ...rest } = agent;
  const out: ResolvedAgentConfig = { ...rest, harness };
  if (harness === agent.harness) {
    if (model !== undefined) out.model = model;
    if (effort !== undefined) out.effort = effort;
    return out;
  }
  // MET-343: another harness runs its own default model and effort, if the config sets one.
  const defaults = agent.harness_defaults?.[harness];
  // D-085: the step's own model first, an empty one meaning the harness default.
  const own = harnessSteps(agent).find((step) => step.harness === harness)?.model;
  const other = own !== undefined && own !== "" ? own : defaults?.model;
  if (other !== undefined) out.model = other;
  if (defaults?.effort !== undefined) out.effort = defaults.effort;
  return out;
}

/**
 * The agent configs a run may start on, in order (D-048). The configured harness comes
 * first, then its fallbacks and the role order (D-085). A harness is dropped when it has no
 * adapter, is not installed or signed in, or is held (D-034). The first item is the run's
 * first try. An empty list means no harness is left: the issue stays Ready.
 */
export function harnessForRun(
  agent: ResolvedAgentConfig,
  availability: HarnessAvailability,
): ResolvedAgentConfig[] {
  const kind = agent.kind ?? kindOf(agent.role);
  return harnessCandidates(agent)
    .filter(
      (harness) =>
        harness !== "antigravity" ||
        (kind !== "coordinator" && kind !== "reviewer" && kind !== "advisor"),
    )
    .filter((harness) => harnessSkip(harness, availability) === undefined)
    .map((harness) => configOnHarness(agent, harness));
}

/**
 * The first usable harness after `after` in `order`, wrapping around to the first one
 * (D-048). A harness that is not in `order` means the first one. Undefined when none is.
 */
export function pickHarness(
  order: readonly ResolvedAgentConfig[],
  after?: HarnessId,
): ResolvedAgentConfig | undefined {
  if (order.length === 0) return undefined;
  if (after === undefined) return order[0];
  const at = order.findIndex((agent) => agent.harness === after);
  return order[at === -1 ? 0 : (at + 1) % order.length];
}

/** The switch reason of a limited run. A released hold clears these switches (MET-399). */
export const USAGE_LIMIT_SWITCH = "hit its usage limit";

/**
 * Why a run moves to the next harness, as the log and the run view say it (D-048).
 * Undefined for an ok run, a cancel, a turn cap (D-045) and a task failure such as an
 * unusable reply: those retry on the same harness.
 */
export function switchWhy(result: RunResult): string | undefined {
  if (result.status === "timeout") return "timed out";
  if (result.status === "limited") return USAGE_LIMIT_SWITCH;
  if (result.reason === "auth") return "is not signed in";
  if (result.reason === "stalled") return "stalled";
  if (result.reason === "turn_cap") return undefined;
  if (result.status === "error") {
    return result.error === undefined ? "failed" : `failed (${oneLine(result.error)})`;
  }
  return undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The holds in force at `now`, by harness id: an expired or ended hold is left out. A
 * backoff hold ends exactly `backoffMs` after it started; a reset-time hold may keep an
 * old `backoffMs`, so the end decides which one it is.
 */
export function activeLimits(
  limits: Partial<Record<HarnessId, HarnessHold>>,
  now: Date,
): HarnessLimit[] {
  return (Object.entries(limits) as Array<[HarnessId, HarnessHold]>)
    .filter(([, hold]) => isHeld(hold, now))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([harness, hold]) => ({
      harness,
      until: hold.until,
      backoff:
        hold.backoffMs !== undefined &&
        Date.parse(hold.until) === Date.parse(hold.since) + hold.backoffMs,
    }));
}

/** A hold starts or ends. The daily summary counts limited time from these (MET-82). */
export interface HoldEvent {
  harness: HarnessId;
  kind: "start" | "end";
  /** ISO time: the hold's start, or the time it ended (its `until` once that has passed). */
  at: string;
  /** On an end: the hold's own start, so an end without its start still counts right. */
  since?: string;
}
