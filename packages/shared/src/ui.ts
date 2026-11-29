// Read models the daemon serves to the UI (MET-18). See docs/API.md "UI routes".
import type { AgentRole } from "./config.ts";
import type { HarnessId } from "./index.ts";
import type { HarnessLimit } from "./limits.ts";
import type { Priority, Size } from "./linear.ts";

/** Tokens one parent used: input, cached (read plus write) and output (D-040). */
export interface TokenSum {
  input: number;
  cached: number;
  output: number;
}

/** One issue on the board. Linear is the source; the loop adds what it knows. */
export interface BoardIssue {
  id: string;
  /** Human key, e.g. "MET-41". */
  key: string;
  title: string;
  /** Workflow state name as named in Linear. */
  state: string;
  priority: Priority;
  labels: string[];
  size?: Size;
  url: string;
  /** Key of the parent, when this is a sub-issue. */
  parentKey?: string;
  /** Keys of unfinished issues that block this one. */
  blockedBy: string[];
  /** ISO time of the last change in Linear. */
  updatedAt: string;
  /** Set when a human must act before the loop can go on: the reason. */
  blocked?: string;
  /** The agent running this issue in this daemon, if any. */
  agent?: string;
  /** Tokens the issue spent across its runs, when it has any (D-040). */
  tokens?: TokenSum;
}

export interface BoardSnapshot {
  /** ISO time of the last good read of Linear; null before the first. */
  fetchedAt: string | null;
  issues: BoardIssue[];
  /** Why the last read failed. The issues are then the last good read. */
  error?: string;
}

/** One sub-issue run in flight, as the agent list shows it. */
export interface RunView {
  issueKey: string;
  title: string;
  startedAt: string;
  /** Wall-clock budget of the run (D-014). */
  budgetMs: number;
  /** Tokens used so far: input plus output. */
  tokens: number;
  /** The latest tool call or message of the agent. */
  lastAction?: string;
  /** True while a pause stops the run. */
  stopping: boolean;
  /** The harness this run uses (D-048). An older daemon sends none. */
  harness?: HarnessId;
  /** Why the run is on a harness other than the agent's, as the log says it (D-048). */
  switchReason?: string;
}

export interface AgentView {
  name: string;
  role: AgentRole;
  harness: HarnessId;
  runs: RunView[];
}

export interface AgentsSnapshot {
  agents: AgentView[];
  /** ISO time of the loop's last poll of Linear; null before the first. */
  lastPollAt: string | null;
  maxConcurrent: number;
  /** Harness holds in force now (MET-82). An older daemon sends none. */
  limits?: HarnessLimit[];
}

export type LogLevel = "info" | "warn";

export interface LogLine {
  /** Increases by one per line. A restarted daemon starts above the last one (its start time in ms). */
  seq: number;
  at: string;
  /** "loop", or the agent name for agent actions. */
  source: string;
  /** The issue key the line is about, when it names one. */
  issueKey?: string;
  level: LogLevel;
  text: string;
}

export interface LogSnapshot {
  lines: LogLine[];
}

/** Where a self-update stands (MET-63, docs/LOOP.md "Self-update"). */
export type SelfUpdateState = "pending" | "applying" | "done" | "blocked" | "failed";

/** The last self-update, as loop.json keeps it and GET /api/loop returns it. */
export interface SelfUpdateView {
  /** The commit the old build came from. */
  from: string;
  /** The default branch head it updates to. */
  to: string;
  /** ISO time of the last change of state. */
  at: string;
  state: SelfUpdateState;
  /** Why it is blocked or failed. */
  error?: string;
}

/** GET /api/loop and POST /api/start (D-026, MET-82). */
export interface LoopView {
  state: "setup" | "running";
  /** Check ids that block the start; empty once the loop runs. */
  blocking: string[];
  /** Harness holds in force, when the loop runs. An expired hold is left out. */
  limits?: HarnessLimit[];
  /** The last self-update, once there was one (GET /api/loop only, MET-63). */
  selfUpdate?: SelfUpdateView;
}

/** The global kill switch (D-014, MET-15), as GET /api/pause returns it and the stream sends it. */
export interface PauseState {
  paused: boolean;
  /** ISO time the pause started. Set when paused. */
  since?: string;
  reason?: string;
}

/** A harness action the Settings page can run (MET-28). */
export type HarnessAction = "install" | "update" | "signin";

/** One setup job, as the Settings routes return it and the event stream will send it (MET-266). */
export interface JobView {
  id: string;
  harness: HarnessId;
  action: HarnessAction;
  /** The command as a person would type it. */
  command: string;
  state: "running" | "ok" | "failed";
  exitCode?: number;
  lines: string[];
  startedAt: string;
  /** Sign-in only: the first https URL in the output, for the app to open on a click. */
  url?: string;
  /** Sign-in only: the first device code in the output, for the person to copy. */
  code?: string;
  /** OpenCode sign-in only: the provider, from the daemon's own allowed set. */
  provider?: string;
  /**
   * The one command to run in a terminal, when the daemon does not or could not run it:
   * the OpenCode installer, or a provider sign-in that waits for a typed key (D-037).
   */
  manual?: string;
}
/** The agent roles a ticket's runs are counted by (MET-288). Grill and plan runs are `coordinator`. */
export type MetricsRole = "coordinator" | "builder" | "reviewer" | "qa";

/** What the loop recorded for one parent issue (MET-288). Times are ISO strings. */
export interface TicketMetrics {
  parentId: string;
  /** The parent's key, once the loop has seen it. */
  key?: string;
  /** When the loop first picked the parent up from Ready (its first grill). */
  pickedAt?: string;
  /** When the loop first saw the parent in Done. */
  doneAt?: string;
  /** When the loop first saw the parent canceled. */
  canceledAt?: string;
  /** The last event for the row; the file keeps rows for 90 days after it. */
  updatedAt?: string;
  /** Finished agent runs, by role. */
  runs: Record<MetricsRole, number>;
  /** Reviewer verdicts, one per judged PR head. */
  reviewRounds: number;
  /** QA verdicts, one per judged part in each QA round. */
  qaRounds: number;
  /** Keys of the parts whose PR merged. */
  prs: string[];
  /** Moves to Needs input. */
  needsInput: number;
  /** PRs that waited for a human at the merge gate. */
  humanActions: number;
  /** Runs that stalled. */
  stalls: number;
  /** Other run stops that moved the next run to another harness, by class. */
  stops: Record<string, number>;
  /** Tokens of the runs that reported usage (D-040). */
  tokens?: TokenSum;
}

/** One ticket row of GET /api/metrics. */
export interface TicketMetricsRow extends TicketMetrics {
  /** Minutes from `pickedAt` to `doneAt`, or null while either is unset. */
  leadMinutes: number | null;
  /** True when no Needs input and no human action stopped it. */
  zeroTouch: boolean;
}

/** One total next to its target. `value` and `met` are null when no ticket counts yet. */
export interface MetricTotal {
  value: number | null;
  target: number;
  /** `at_most`: the value must not exceed the target. `at_least`: it must reach it. */
  goal: "at_most" | "at_least";
  met: boolean | null;
}

export interface MetricsTotals {
  /** Tickets with both a pick-up and a Done time: the set most totals use. */
  tickets: number;
  leadMinutesMedian: MetricTotal;
  leadMinutesP90: MetricTotal;
  /** A fraction from 0 to 1. */
  zeroTouchRate: MetricTotal;
  /** Builder, reviewer and QA runs per merged PR. */
  runsPerPr: MetricTotal;
  reviewRoundsPerPr: MetricTotal;
  qaRoundsPerPr: MetricTotal;
  /** Tickets that reached Done in the last 7 days, divided by 7. */
  ticketsPerDay: MetricTotal;
}

/** GET /api/metrics (MET-288). */
export interface MetricsView {
  at: string;
  /**
   * False when the metrics file never loaded: the view shows only events held in memory, so
   * the totals are not real (MET-289).
   */
  loaded: boolean;
  tickets: TicketMetricsRow[];
  totals: MetricsTotals;
}

/** The fast-loop targets each total is checked against (MET-288). */
export const METRICS_TARGETS: Record<
  Exclude<keyof MetricsTotals, "tickets">,
  Pick<MetricTotal, "target" | "goal">
> = {
  leadMinutesMedian: { target: 30, goal: "at_most" },
  leadMinutesP90: { target: 90, goal: "at_most" },
  zeroTouchRate: { target: 0.9, goal: "at_least" },
  runsPerPr: { target: 3, goal: "at_most" },
  reviewRoundsPerPr: { target: 2, goal: "at_most" },
  qaRoundsPerPr: { target: 1, goal: "at_most" },
  ticketsPerDay: { target: 15, goal: "at_least" },
};
