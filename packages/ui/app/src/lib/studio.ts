// The Studio home view's data (MET-326, D-075): the read model of GET /api/studio and the
// `studio` event, the Need you rows from the board, the clean-day sentence, the running
// order's stop times and holds, and the diff that starts each motion. Every helper is
// pure: real loop and board data set a stop and a motion, never a timer.
import type {
  AgentRole,
  AgentView,
  BoardIssue,
  CoordinatorItem,
  CoordinatorQuestionItem,
  CoordinatorStateView,
  LogLine,
  ProjectSummary,
  StudioLane,
  StudioMerge,
  StudioSnapshot,
  StudioStop,
} from "@harnessd/shared";
import type { AgentCardState } from "./agentState.ts";

/** The running order's five stops, in track order. */
export const STUDIO_STOPS: ReadonlyArray<{ id: StudioStop; label: string }> = [
  { id: "plan", label: "Plan" },
  { id: "build", label: "Build" },
  { id: "review", label: "Review" },
  { id: "qa", label: "QA" },
  { id: "merged", label: "Merged" },
];

/** The stop's place on the track, 0 (Plan) to 4 (Merged). */
export function laneStopIndex(stop: StudioStop): number {
  return Math.max(
    0,
    STUDIO_STOPS.findIndex((s) => s.id === stop),
  );
}

// --- the read model -----------------------------------------------------------

/**
 * The Studio read: the last good snapshot stays on a failed read or a dropped stream.
 * `animate` is true only for a live snapshot that follows a shown one while the stream is
 * caught up, so the first render and a reconnect snapshot play no motion.
 */
export interface StudioState {
  status: "loading" | "ready" | "error";
  snapshot: StudioSnapshot | undefined;
  /** Why the last read failed. The snapshot is then the last good one. */
  error: string | undefined;
  /** When the last good snapshot arrived, ISO. */
  lastGoodAt: string | undefined;
  animate: boolean;
}

export const emptyStudio: StudioState = {
  status: "loading",
  snapshot: undefined,
  error: undefined,
  lastGoodAt: undefined,
  animate: false,
};

/** A snapshot with its lists, so an answer that lacks one reads as empty. */
const whole = (snapshot: Partial<StudioSnapshot>, at: string): StudioSnapshot => ({
  lanes: Array.isArray(snapshot.lanes) ? snapshot.lanes : [],
  merges: Array.isArray(snapshot.merges) ? snapshot.merges : [],
  at: snapshot.at ?? at,
});

/** A GET /api/studio answer: shown at once, with no motion. */
export function studioRead(_state: StudioState, snapshot: StudioSnapshot, at: string): StudioState {
  return {
    status: "ready",
    snapshot: whole(snapshot, at),
    error: undefined,
    lastGoodAt: at,
    animate: false,
  };
}

/** A `studio` event. `settled` is false for the first snapshot of a connection. */
export function studioLive(
  state: StudioState,
  snapshot: StudioSnapshot,
  at: string,
  settled: boolean,
): StudioState {
  return {
    status: "ready",
    snapshot: whole(snapshot, at),
    error: undefined,
    lastGoodAt: at,
    animate: settled && state.snapshot !== undefined,
  };
}

/** A failed read keeps the last good snapshot and names the failure. */
export function studioFailed(state: StudioState, error: string): StudioState {
  return {
    ...state,
    status: state.snapshot === undefined ? "error" : "ready",
    error,
    animate: false,
  };
}

// --- Need you -----------------------------------------------------------------

/** An open question card in the coordinator thread (MET-315). */
export type OpenQuestion = CoordinatorQuestionItem;

/** The question cards with no answer yet, in thread order. */
export function openQuestions(items: readonly CoordinatorItem[]): OpenQuestion[] {
  const answered = new Set(
    items.flatMap((item) => (item.type === "answer" ? [item.questionId] : [])),
  );
  return items.filter(
    (item): item is CoordinatorQuestionItem => item.type === "question" && !answered.has(item.id),
  );
}

/** The open card that asks about this issue: its own key, or a part the escalation moved. */
export function questionFor(
  questions: readonly OpenQuestion[],
  issue: BoardIssue,
): OpenQuestion | undefined {
  return questions.find((q) => q.issueKey === issue.key || q.movedIssueIds.includes(issue.id));
}

export interface Teammate {
  character?: string;
  name: string;
  role: AgentRole;
}

export interface NeedYouRow {
  issue: BoardIssue;
  kind: "needs_input" | "blocked";
  /** The reason with its prefix, such as "Blocked: touches protected paths". */
  reason: string;
  teammate: Teammate;
  /** The open question card for this issue, when the thread has one. */
  questionId: string | undefined;
}

const isNeedsInput = (issue: BoardIssue): boolean => issue.state.toLowerCase() === "needs input";

/** A block the merge gate set: the reviewer holds it (D-013). */
const GATE_BLOCK = /protected|gate|code ?owners|review|human/i;

/** The first teammate with this role, or one named for the role. */
function byRole(agents: readonly AgentView[], role: AgentRole): Teammate {
  const found = agents.find((a) => a.role === role);
  return {
    name: found?.name ?? role,
    role,
    ...(found?.character === undefined ? {} : { character: found.character }),
  };
}

/** The teammate's role from the roster; a name the roster lacks reads as its fallback role. */
export function teammateOf(
  agents: readonly AgentView[],
  name: string,
  fallback: AgentRole = "backend",
): Teammate {
  const found = agents.find((a) => a.name === name);
  return {
    name,
    role: found?.role ?? fallback,
    ...(found?.character === undefined ? {} : { character: found.character }),
  };
}

/**
 * Every board issue in Needs input or Blocked (GLOSSARY 'Needs you'), parents and parts,
 * the oldest wait first. The coordinator holds a question or an escalation; the reviewer
 * holds a gate block or a protected path; any other block names the agent of the issue's
 * last run.
 */
export function needYouRows(
  issues: readonly BoardIssue[],
  agents: readonly AgentView[],
  questions: readonly OpenQuestion[],
): NeedYouRow[] {
  return issues
    .filter((issue) => isNeedsInput(issue) || issue.blocked !== undefined)
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
    .map((issue): NeedYouRow => {
      const question = questionFor(questions, issue);
      if (isNeedsInput(issue)) {
        const why = issue.blocked ?? question?.question;
        return {
          issue,
          kind: "needs_input",
          reason: why ? `Needs input: ${why}` : "Needs input",
          teammate: byRole(agents, "coordinator"),
          questionId: question?.id,
        };
      }
      const why = issue.blocked ?? "";
      const teammate =
        GATE_BLOCK.test(why) || issue.agent === undefined
          ? byRole(agents, "reviewer")
          : teammateOf(agents, issue.agent);
      return {
        issue,
        kind: "blocked",
        reason: `Blocked: ${why}`,
        teammate,
        questionId: question?.id,
      };
    });
}

/** How long the oldest row has waited, such as "21m"; undefined with no row. */
export function oldestWait(rows: readonly NeedYouRow[], now: Date): string | undefined {
  const first = rows[0];
  if (first === undefined) return undefined;
  return span(now.getTime() - Date.parse(first.issue.updatedAt));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The clean day's one sentence, true for every count (call 13). */
export function cleanDaySentence(mergedToday: number, inFlight: number): string {
  const merged =
    mergedToday === 0
      ? "Nothing merged yet today"
      : `The team merged ${plural(mergedToday, "pull request", "pull requests")} today`;
  const moving =
    inFlight === 0
      ? "nothing is in flight"
      : `${plural(inFlight, "issue is", "issues are")} moving without you`;
  return `${merged}, and ${moving}.`;
}

// --- In flight and Merged today ----------------------------------------------

/** "4m", "1h 48m"; under a minute reads "<1m". */
export function span(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * Each stop's done time: from its entry to the next stop's entry. A stop with no recorded
 * entry, or whose next stop has none, shows no time; the current stop shows none.
 */
export function segmentTimes(lane: StudioLane): Array<string | undefined> {
  const at = laneStopIndex(lane.stop);
  return STUDIO_STOPS.map((stop, i) => {
    const next = STUDIO_STOPS[i + 1];
    if (i >= at || next === undefined) return undefined;
    const from = lane.stops[stop.id];
    const to = lane.stops[next.id];
    if (from === undefined || to === undefined) return undefined;
    return span(Date.parse(to) - Date.parse(from));
  });
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "HH:MM" in the browser's local time. */
export function localClock(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A held lane's resume: "Held until 09:50", or "Held, backoff" with no reset time. */
export function holdText(hold: NonNullable<StudioLane["hold"]>): string {
  return hold.until === undefined ? "Held, backoff" : `Held until ${localClock(hold.until)}`;
}

/** Today's merges in the browser's local calendar day, newest first. */
export function mergesToday(merges: readonly StudioMerge[], now: Date): StudioMerge[] {
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const today = day(now);
  return merges
    .filter((m) => day(new Date(m.mergedAt)) === today)
    .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
}

/** What moves between two snapshots (call 17). With no previous snapshot nothing moves. */
export interface LaneMotion {
  grown: Set<string>;
  advanced: Set<string>;
  landed: Set<string>;
  /** Each landed lane as it stood before, so its exit plays where it stood. */
  from: Map<string, StudioLane>;
}

export function laneMotion(
  prev: readonly StudioLane[] | undefined,
  next: readonly StudioLane[],
): LaneMotion {
  const motion: LaneMotion = {
    grown: new Set(),
    advanced: new Set(),
    landed: new Set(),
    from: new Map(),
  };
  if (prev === undefined) return motion;
  const lanes = new Map(prev.map((l) => [l.key, l]));
  for (const lane of next) {
    const old = lanes.get(lane.key);
    const was = old === undefined ? undefined : laneStopIndex(old.stop);
    const now = laneStopIndex(lane.stop);
    if (was === undefined) {
      motion.grown.add(lane.key);
      continue;
    }
    if (now > was) motion.advanced.add(lane.key);
    if (lane.stop === "merged" && was < now && old) {
      motion.landed.add(lane.key);
      motion.from.set(lane.key, old);
    }
  }
  return motion;
}

/**
 * The marks to show on the next snapshot: the new diff, plus each earlier mark whose lane
 * still holds the same stop (review R1). A later snapshot that changes something else,
 * such as a run start, then does not cut a motion that is still playing. A lane that moved
 * or left drops its old marks in the same render, so a lane sent back moves at once.
 */
export function carryMotion(
  last: LaneMotion,
  prev: readonly StudioLane[] | undefined,
  next: readonly StudioLane[],
  fresh: LaneMotion,
): LaneMotion {
  const before = new Map((prev ?? []).map((l) => [l.key, l.stop]));
  const same = new Set(next.filter((l) => before.get(l.key) === l.stop).map((l) => l.key));
  const keep = (old: Set<string>, now: Set<string>) =>
    new Set([...now, ...[...old].filter((k) => same.has(k))]);
  const from = new Map(fresh.from);
  for (const [key, lane] of last.from) if (same.has(key) && !from.has(key)) from.set(key, lane);
  return {
    grown: keep(last.grown, fresh.grown),
    advanced: keep(last.advanced, fresh.advanced),
    landed: keep(last.landed, fresh.landed),
    from,
  };
}

/** The PR number of a new merge that tops Merged today, or undefined. */
export function newTopMerge(
  prev: readonly StudioMerge[] | undefined,
  next: readonly StudioMerge[],
): number | undefined {
  const top = next[0];
  if (prev === undefined || top === undefined) return undefined;
  return prev.some((m) => m.pr === top.pr) ? undefined : top.pr;
}

/** The Team header's count: "<n> of <m> working". */
export function teamWorking(states: readonly AgentCardState[]): number {
  return states.filter((s) => s === "working").length;
}

/** The coordinator's lamp state from its live state (MET-315): waiting is the cue state. */
export function coordinatorCardState(view: CoordinatorStateView | undefined): AgentCardState {
  switch (view?.state) {
    case "waiting":
      return "needs_you";
    case "working":
    case "chatting":
      return "working";
    default:
      return "idle";
  }
}

// --- All projects (MET-411, D-075) --------------------------------------------

/** A Need you row tagged with the Project it came from. */
export type TaggedNeedYouRow = NeedYouRow & { project: string };

/** Tags each row with its Project's name, so one list can name where it came from. */
export function tagNeedYouRows(project: string, rows: readonly NeedYouRow[]): TaggedNeedYouRow[] {
  return rows.map((row) => ({ ...row, project }));
}

/** The one Needs you list across Projects, oldest wait first (MET-411). */
export function mergeNeedYouRows(lists: readonly TaggedNeedYouRow[][]): TaggedNeedYouRow[] {
  return lists.flat().sort((a, b) => Date.parse(a.issue.updatedAt) - Date.parse(b.issue.updatedAt));
}

/** The D-092 wait line, in the scheduler's own wording. */
export function waitLine(project: string, builders: readonly string[]): string {
  const verb = builders.length === 1 ? "is" : "are";
  return `${project} waits, ${builders.join(", ")} ${verb} building`;
}

/** The scheduler's denial line, as the loop logs it (scheduler.ts, D-092). */
const WAIT_LINE = /^(\S+) waits, (.+) (?:is|are) building$/;

/** Reads one scheduler denial line: the waiting Project and the slot holders. */
export function parseWaitLine(text: string): { project: string; holders: string[] } | undefined {
  const match = WAIT_LINE.exec(text);
  if (match === null) return undefined;
  const [, project = "", holders = ""] = match;
  return { project, holders: holders.split(", ") };
}

/** A scheduler denial: when it was logged, and the slot holders it named. */
export interface SlotDenial {
  at: string;
  holders: readonly string[];
}

/**
 * Each Project's latest slot denial from the log, by seq. The scheduler logs one line per
 * change of the holder set. A Map, so a Project named like an Object member
 * (`constructor`) reads its own entry.
 */
export function slotDenials(lines: readonly LogLine[]): Map<string, SlotDenial> {
  const out = new Map<string, SlotDenial>();
  for (const line of [...lines].sort((a, b) => a.seq - b.seq)) {
    const wait = parseWaitLine(line.text);
    if (wait !== undefined) out.set(wait.project, { at: line.at, holders: wait.holders });
  }
  return out;
}

/**
 * A Project waits for a Project slot (D-092) only while the scheduler's latest denial still
 * describes the slots. The line names the holders from that denial, and it clears when:
 * - the Project builds (its own lane holds a slot);
 * - any named holder no longer builds (a slot came free, so the scheduler either admits
 *   the Project or logs a new line with the new holders);
 * - the Project was admitted, or merged, after the denial (it got its slot since).
 * With no denial in the log there is no wait line: the view never guesses one.
 */
export function slotWait(input: {
  name: string;
  state: ProjectSummary["state"];
  lanes: readonly StudioLane[] | undefined;
  merges: readonly StudioMerge[] | undefined;
  /** The scheduler's latest denial of this Project, if the log holds one. */
  denial: SlotDenial | undefined;
  /** The Projects with at least one parent in flight. */
  builders: readonly string[];
}): string | undefined {
  const { denial, lanes } = input;
  if (input.state !== "running" || denial === undefined) return undefined;
  if (lanes === undefined || buildingLanes(lanes)) return undefined;
  if (!denial.holders.every((holder) => input.builders.includes(holder))) return undefined;
  const denied = Date.parse(denial.at);
  const since = [
    ...lanes.map((lane) => lane.admittedAt),
    ...(input.merges ?? []).map((merge) => merge.mergedAt),
  ].some((at) => Date.parse(at) > denied);
  if (since) return undefined;
  return waitLine(input.name, denial.holders);
}

/** A Project is building while it has an admitted parent in flight (D-092). */
export function buildingLanes(lanes: readonly StudioLane[]): boolean {
  return lanes.some((lane) => lane.stop !== "merged");
}
