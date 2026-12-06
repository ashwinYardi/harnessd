// Harness holds (MET-70): a harness that hit its usage limit gets no dispatch until its
// reset time. GET /api/loop and the event stream carry them as `limits`. The app shows each
// one as a quiet status, "Claude Code limited until 18:37", in the header and on agent rows.
// HarnessLimit is the shared wire type (MET-301).
import type {
  AgentView,
  HarnessId,
  HarnessLimit,
  LinearLimitView,
  LoopView,
} from "@harnessd/shared";

const NAMES: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  cursor: "Cursor",
  grok: "Grok",
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The words of a hold, kept apart so a narrow header can drop the name next to its logo. */
export interface LimitParts {
  /** "Claude Code limited " */
  name: string;
  /** "until 18:37", in local time. */
  until: string;
  /** " (backoff)" when the harness gave no reset time, else "". */
  backoff: string;
}

export function limitParts(limit: HarnessLimit): LimitParts {
  const d = new Date(limit.until);
  return {
    name: `${NAMES[limit.harness]} limited `,
    until: `until ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    backoff: limit.backoff ? " (backoff)" : "",
  };
}

/** "Claude Code limited until 18:37", plus " (backoff)" with no reset time. */
export function limitText(limit: HarnessLimit): string {
  const p = limitParts(limit);
  return p.name + p.until + p.backoff;
}

/**
 * The holds still in force, in the daemon's order. A hold leaves at its reset time on the
 * shared clock, so the text goes once, before the daemon drops the hold on its next tick.
 */
export function activeLimits(
  limits: readonly HarnessLimit[] | undefined,
  now: Date,
): HarnessLimit[] {
  return (limits ?? []).filter((l) => Date.parse(l.until) > now.getTime());
}

/**
 * The hold an agent row shows, from the holds in force. An agent that runs while its
 * harness is held runs on its fallback harness (MET-81), so that row shows nothing extra.
 */
export function agentLimit(
  agent: Pick<AgentView, "harness" | "runs">,
  holds: readonly HarnessLimit[],
): HarnessLimit | undefined {
  if (agent.runs.length > 0) return undefined;
  return holds.find((l) => l.harness === agent.harness);
}

type Stamped = { [K in keyof LoopView]?: { seq: number; value: LoopView[K] } };

/**
 * The loop state, plus each live field with the stream sequence it arrived at. A read
 * (GET /api/loop or POST /api/start) and the event stream can land in any order, so a field
 * pushed after a read left beats that read's older copy (MET-70: a hold from the agents
 * stream must not be lost to a slower first read).
 */
export interface LoopStore {
  loop: LoopView | undefined;
  live: Stamped;
}

export const emptyLoop: LoopStore = { loop: undefined, live: {} };

/**
 * Apply a live update, stamped with its stream sequence. An update with only `limits`
 * before the first read never stands in for the setup state that opens Settings (MET-28);
 * the read applies it when it lands.
 */
export function applyLiveLoop(store: LoopStore, next: Partial<LoopView>, seq: number): LoopStore {
  const live: Stamped = { ...store.live };
  for (const key of Object.keys(next) as (keyof LoopView)[]) {
    Object.assign(live, { [key]: { seq, value: next[key] } });
  }
  const { loop } = store;
  if (loop) return { loop: { ...loop, ...next }, live };
  if (next.state && next.blocking) {
    return { loop: { ...next, state: next.state, blocking: next.blocking }, live };
  }
  return { loop: undefined, live };
}

/** Apply a read that left at stream sequence `sentAt`. Live fields pushed after it win. */
export function applyLoopRead(store: LoopStore, read: LoopView, sentAt: number): LoopStore {
  const loop: LoopView = { ...read };
  for (const [key, field] of Object.entries(store.live)) {
    if (field && field.seq > sentAt) Object.assign(loop, { [key]: field.value });
  }
  return { loop, live: store.live };
}

/**
 * Apply a full loop snapshot from a `loop` event. Unlike a partial live update, it replaces
 * every field. A snapshot that omits `selfUpdate` means the daemon has none, so a pending
 * update does not stay on screen (MET-291, R3).
 */
export function applyLoopSnapshot(store: LoopStore, next: LoopView, seq: number): LoopStore {
  const live: Stamped = { ...store.live };
  for (const key of Object.keys(next) as (keyof LoopView)[]) {
    Object.assign(live, { [key]: { seq, value: next[key] } });
  }
  // The snapshot is full even when it leaves selfUpdate out: stamp that absence too.
  Object.assign(live, { selfUpdate: { seq, value: next.selfUpdate } });
  // So does the Linear limit: a snapshot with no `linear` means the gate opened (MET-424).
  Object.assign(live, { linear: { seq, value: next.linear } });
  return { loop: { ...next }, live };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * A limit's reset time in the browser's local time (MET-353): "14:05" today, else with a
 * short day, "Tue 14:05". A reset a week or more away also names the date.
 */
export function resetClock(iso: string, now: Date): string {
  const d = new Date(iso);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return clock;
  const days = (d.getTime() - now.getTime()) / 86_400_000;
  if (days >= 6) return `${DAYS[d.getDay()]} ${d.getDate()} ${clock}`;
  return `${DAYS[d.getDay()]} ${clock}`;
}

/**
 * "Linear limited until 13:30" while the Linear gate is closed (MET-424), in local time; a
 * reset on another day names its short day. Nothing when there is no end, or it has passed.
 */
export function linearLimitText(
  linear: LinearLimitView | undefined,
  now: Date,
): string | undefined {
  const until = linear?.limitedUntil;
  if (until === undefined) return undefined;
  const end = Date.parse(until);
  if (!(end > now.getTime())) return undefined;
  return `Linear limited until ${resetClock(until, now)}`;
}

/** "0 of 5,000 requests left", from the latest Linear answer, when both counts are present. */
export function linearUsageText(linear: LinearLimitView | undefined): string | undefined {
  if (linear?.remaining === undefined || linear.limit === undefined) return undefined;
  const n = (v: number) => v.toLocaleString("en-US");
  return `${n(linear.remaining)} of ${n(linear.limit)} requests left`;
}
