// Read models the daemon serves to the UI (MET-18). See docs/API.md "UI routes".
// The wire types live in api.ts (MET-301); this module keeps the board, agents, log and
// metrics views.

import type { HarnessLimit } from "./api.ts";
import type { AgentRole } from "./config.ts";
import type { HarnessId } from "./index.ts";
import type { DoneWhenItem, Priority, Size } from "./linear.ts";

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
  /** Workflow state name as harnessd names it. */
  state: string;
  /** The raw Linear workflow state name the board shows, when the source is Linear (D-096). */
  linearState?: string;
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
  /** Linear's manual list position; a lower value sits higher in the column (D-073). */
  sortOrder?: number;
  /**
   * Why the loop moved this issue to Needs input, and the owner's next step (MET-440). Set
   * only while the issue is in Needs input and the loop recorded the move. Not `blocked`,
   * which means a PR waits at the merge gate.
   */
  needsInput?: NeedsInputReason;
}

/** The loop's record of a move to Needs input: a one-line reason, a next step, an ISO time. */
export interface NeedsInputReason {
  reason: string;
  next: string;
  at: string;
}

/**
 * One issue as GET /api/issues/:key returns it (MET-307): the board card, the markdown
 * body, its Done-when checklist, its Linear children, and the PR the loop shipped.
 */
export interface IssueDetail {
  issue: BoardIssue;
  description: string;
  doneWhen: DoneWhenItem[];
  parts: BoardIssue[];
  /** The shipped PR url, or the parent's part PRs, when the loop shipped one. */
  pr?: string;
}

export interface BoardSnapshot {
  /** ISO time of the last good read of Linear; null before the first. */
  fetchedAt: string | null;
  issues: BoardIssue[];
  /** Why the last read failed. The issues are then the last good read. */
  error?: string;
}

/** One line of a unified diff, as `GET /api/issues/<key>/pr` serves it (MET-472). */
export interface DiffLine {
  /** `add` and `del` name the side the line belongs to; `ctx` is in both. */
  kind: "add" | "del" | "ctx";
  /** The old file's line number; null on an added line. */
  oldLine: number | null;
  /** The new file's line number; null on a deleted line. */
  newLine: number | null;
  text: string;
}

/** One `@@` hunk: the header and its lines, in file order. */
export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export type DiffFileStatus = "added" | "removed" | "modified" | "renamed";

/** One changed file of a PR, with its hunks and GitHub's counts (MET-472). */
export interface DiffFile {
  /** The new path; the old one for a deleted file. */
  path: string;
  /** The old path of a renamed file. */
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  /** True for a binary file: its hunks are empty and the view says "binary file". */
  binary: boolean;
  hunks: DiffHunk[];
}

/** Every gate state the merge gate can report (D-013, D-069, D-084). */
export type GateStateName =
  | "ready"
  | "waiting_ci"
  | "waiting_review"
  | "waiting_qa"
  | "ci_failed"
  | "protected"
  | "conflict"
  | "behind"
  | "merged"
  | "closed";

/** Why a part's PR may or may not merge, with one line the view shows (MET-472). */
export interface GateState {
  state: GateStateName;
  reason: string;
  /** The paths that matched `merge.protected_paths`, on `protected`. */
  protectedFiles?: string[];
}

/** One CI check on the PR head, as the view lists it. */
export interface PrCheck {
  name: string;
  state: "pass" | "pending" | "fail";
  /** GitHub's word for it: SUCCESS, IN_PROGRESS, FAILURE, … */
  detail: string;
  url?: string;
}

/** A review or QA verdict at the PR head, or why there is none to show (MET-472). */
export interface PrVerdict {
  /**
   * `posting`: the verdict is judged and its PR comment is still being retried (D-058).
   * `not_required`: the part's scope says no review or no QA (D-084).
   * `none`: required, but no verdict yet.
   */
  verdict: "approved" | "changes_requested" | "posting" | "not_required" | "none";
  /** The head the verdict judged; null when there is none or the post has no head. */
  head: string | null;
  /** True when `head` is the PR's current head: a stale verdict never looks current. */
  current: boolean;
}

/** `GET /api/issues/<key>/pr`: a part's PR, its diff and what the merge gate reads (MET-472). */
export interface PrDiffView {
  pr: {
    number: number;
    url: string;
    state: "OPEN" | "CLOSED" | "MERGED";
    head: string;
    base: string;
  } | null;
  files: DiffFile[];
  /** True when GitHub refused the diff as too large: the files keep their counts. */
  tooLarge: boolean;
  checks: PrCheck[];
  review: PrVerdict;
  qa: PrVerdict;
  gate: GateState;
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
  /** The model and effort the run passes to the CLI. Missing: the CLI default (MET-387). */
  model?: string;
  effort?: string;
  /** Why the run is on a harness other than the agent's, as the log says it (D-048). */
  switchReason?: string;
  /**
   * The run's parent against its token budget (D-040, D-043): `used` is the weighted sum
   * since the last budget escalation, `limit` the budget for the parent's size. Sent only
   * when a split record names the parent; an older daemon sends none.
   */
  budget?: { used: number; limit: number };
}

/** One step of an agent's harness order, as the daemon computes it (D-085, MET-384). */
export interface ChainStep {
  harness: HarnessId;
  /** The step's own model; "" for the harness default. */
  model: string;
  source: "main" | "fallback" | "role";
  /** Why the next run skips this step. Missing: usable. */
  skip?: "not_installed" | "not_signed_in" | "limited" | "no_adapter";
  /** On `limited`: when the hold ends (ISO). */
  until?: string;
}

export interface AgentView {
  character?: string;
  /** The harness order of the agent's next run. An older daemon sends none. */
  chain?: ChainStep[];
  /** Index in `chain` of the first usable step; missing when none is usable. */
  next?: number;
  failed?: { issueKey: string; at: string };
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
  /** The Linear requests of the latest ticks (MET-423, D-094). */
  linear?: LinearMetricsView;
}

/** One tick's Linear use (MET-423, D-094). */
export interface LinearTickMetric {
  project: string;
  requests: number;
  complexity: number;
  interval: "busy" | "idle";
  at: string;
}

/** The `linear` object of GET /api/metrics (MET-423, D-094). */
export interface LinearMetricsView {
  /** The Project's latest tick. */
  lastTick?: LinearTickMetric;
  /** Requests and complexity over the last hour. */
  hourly: { requests: number; complexity: number };
  /** The latest request window from Linear. */
  remaining?: number;
  limit?: number;
  resetAt?: string;
  /** Set while the shared gate is closed. */
  limitedUntil?: string;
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
