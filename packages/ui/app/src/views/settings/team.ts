// Pure helpers for the Team view (MET-227), kept out of Team.tsx so node:test can run
// them without a DOM.
import {
  AGENT_ROLES,
  type ChainStep,
  type HarnessCard,
  type HarnessId,
  harnessName,
  SETUP_HARNESSES,
} from "@harnessd/shared";

/** The role select's options, in role order: coordinator, builders, QA, reviewer (D-010). */
export const ROLE_OPTIONS = AGENT_ROLES;

function roleRank(role: string): number {
  const i = (ROLE_OPTIONS as readonly string[]).indexOf(role);
  return i === -1 ? ROLE_OPTIONS.length : i;
}

/**
 * Rows in role order, so the reviewer lists after QA whatever order the config layers
 * merged in (MET-227). Stable: rows with the same role keep the order they arrived in.
 */
export function byRoleOrder<T extends { role: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => roleRank(a.role) - roleRank(b.role));
}

/** One fallback step as GET /api/team and POST /api/team carry it; model "" is the default. */
export interface FallbackStep {
  harness: HarnessId;
  model: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A hold's end in the owner's local 24-hour time; a hold ending on another day adds the short date. */
export function untilClock(iso: string, now: Date): string {
  const d = new Date(iso);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return clock;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${clock}`;
}

/** The step's skip reason as the card shows it; undefined for a usable step. */
export function stepReason(step: ChainStep, now: Date): string | undefined {
  switch (step.skip) {
    case "limited":
      return step.until === undefined
        ? "Limit reached"
        : `Limit reached until ${untilClock(step.until, now)}`;
    case "not_signed_in":
      return "Not signed in";
    case "not_installed":
      return "Not installed";
    case "no_adapter":
      return "No adapter";
    default:
      return undefined;
  }
}

/** The same reason inside a sentence: "limit reached until 12:58", "not signed in". */
function clause(step: ChainStep, now: Date): string {
  const reason = stepReason(step, now) ?? "";
  return reason.charAt(0).toLowerCase() + reason.slice(1);
}

/**
 * The why line under the chain. The daemon names the next step (`next`); this only words
 * the skipped steps before it. `limited` marks a line with no usable step.
 */
export function whyLine(
  chain: readonly ChainStep[],
  next: number | undefined,
  now: Date,
): { text: string; limited: boolean } {
  const skipped = (steps: readonly ChainStep[]) =>
    steps
      .filter((s) => s.skip !== undefined)
      .map((s) => `${harnessName(s.harness)} ${clause(s, now)}`)
      .join("; ");
  if (next === undefined || chain[next] === undefined) {
    return { text: `No harness can run: ${skipped(chain)}`, limited: true };
  }
  const name = harnessName(chain[next].harness);
  const earlier = skipped(chain.slice(0, next));
  return { text: earlier === "" ? `${name} runs next` : `${name}: ${earlier}`, limited: false };
}

/** The fallbacks the card shows now (every step after main), as an editable list. */
export function shownFallbacks(chain: readonly ChainStep[]): FallbackStep[] {
  return chain.slice(1).map((s) => ({ harness: s.harness, model: s.model }));
}

/** Moves the step at `from` by `delta` places; the same list comes back at an edge. */
export function moveStep<T>(list: readonly T[], from: number, delta: number): T[] {
  const to = from + delta;
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) return [...list];
  const out = [...list];
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item as T);
  return out;
}

/** Moves the step at `from` to the place `to` (a drop). */
export function moveStepTo<T>(list: readonly T[], from: number, to: number): T[] {
  return moveStep(list, from, to - from);
}

/**
 * The harnesses the add menu offers: setup harnesses whose `harness.<id>.cli` check is not
 * `fail` or `missing`, not the main one and not already a step. No check result counts as
 * installed (D-048).
 */
export function addableHarnesses(
  cards: ReadonlyMap<string, HarnessCard>,
  main: HarnessId,
  steps: readonly FallbackStep[],
): HarnessId[] {
  return SETUP_HARNESSES.filter((id) => {
    if (id === main || steps.some((s) => s.harness === id)) return false;
    const state = cards.get(id)?.checks.find((c) => c.id === `harness.${id}.cli`)?.state;
    return state !== "fail" && state !== "missing";
  });
}
