// The autonomy loop (SPEC "Autonomy loop" steps 1-7, D-010, D-012, D-013, D-014). See docs/LOOP.md.
//
// Each tick: re-queue runs a previous process left behind, check the pause flag, advance
// the merge gate, dispatch eligible sub-issues, grill and split Ready issues, then dispatch
// again. Linear is the source of truth; loop.json only remembers in-flight runs, paused
// runs, failure counts and QA approvals waiting to merge.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type AdapterEvent,
  type AdapterRun,
  type AgentLevel,
  type BoardIssue,
  type BoardSnapshot,
  type Call,
  type CoordinatorQuestionItem,
  DEFAULT_WORKFLOW,
  DEFAULT_WORKFLOW_VERSION,
  type EscalationTrigger,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type HarnessLimit,
  type HoldEndAnswer,
  harnessName,
  type Issue,
  kindOf,
  type LimitRead,
  type LinkedIssue,
  limitAvailableLine,
  limitHoldLine,
  limitRoomLine,
  type MergedConfig,
  type NeedsInputReason,
  type QaConfig,
  type ResolvedAgentConfig,
  type RunResult,
  type SelfUpdateView,
  type StudioSnapshot,
  type StudioStop,
  type Task,
  type TokenSum,
  type TokenUsage,
  type WorkflowStage,
  type WorkflowStateName,
  weightedTokens,
} from "@harnessd/shared";
import { classifyLimit, type LimitReader } from "../adapters/limit-read.ts";
import { resolveAgentConfig } from "../config/merge.ts";
import type { GitHub, PullRequest } from "../github/client.ts";
import type { LinearLimitState } from "../linear/limit-gate.ts";
import { replaceDoneWhen } from "../linear/parse.ts";
import { isNetworkError } from "../net-error.ts";
import { type ProjectRepo, samePath } from "../project/loops.ts";
import {
  lastLines,
  type SelfUpdateResult,
  type SelfUpdater,
  shortSha,
} from "../selfupdate/index.ts";
import { execFile } from "../status/detect.ts";
import { maskEnvSecrets } from "../status/status.ts";
import type { TaskSource } from "../tasks/source.ts";
import type { TaskWorktrees, WorktreeKeepReason } from "../worktrees/index.ts";
import { coordinatorRunOf } from "./coordinator-state.ts";
import { createFileDecisionSink, type DecisionSink, workspaceVaultDir } from "./decisions.ts";
import {
  agentCanRunPart,
  agentForKind,
  agentForRole,
  agentsForKind,
  agentsForRole,
  briefDoneWhen,
  budgetMs,
  buildPartPrompt,
  buildResumePrompt,
  maxTurns as maxTurnsFor,
  pickAgentForPart,
  planningAgentName,
} from "./dispatch.ts";
import { grillIssue } from "./grill.ts";
import type { HoldStore, Holds } from "./holds.ts";
import { createIdleWatchdog, type IdleParent } from "./idle-watchdog.ts";
import {
  activeLimits,
  afterLimited,
  afterOk,
  afterRead,
  type HarnessAvailability,
  type HarnessSkipReason,
  type HoldEvent,
  harnessCandidates,
  harnessForRun,
  harnessSkip,
  isHeld,
  keptAfterEnd,
  LIMIT_READ_EVERY_MS,
  pickHarness,
  releaseExpired,
  switchWhy,
  USAGE_LIMIT_SWITCH,
} from "./limits.ts";
import { advanceMerges, pendingMerge, pendingMergeWithoutQa } from "./merge.ts";
import {
  type LinearTickRecorder,
  type MetricsRecorder,
  metricsRoleOf,
  withMetrics,
} from "./metrics.ts";
import { modelOverrideFor, runClause, withModelOverride } from "./model-label.ts";
import {
  clearNeedsInput,
  type EscalationRecord,
  NEXT_STEP,
  needsInputRecorder,
  upperFirst,
} from "./needs-input.ts";
import {
  clearAutoResolved,
  mergedBeforeQaNotice,
  qaNothingToCheckNotice,
} from "./notice-resolvers.ts";
import { type Notifier, NullNotifier } from "./notifier.ts";
import { OWNER_GATE_HEADING, type OwnerGate, readOwnerGate } from "./owner-gate.ts";
import {
  type CountedFiles,
  fileList,
  type InFlightParent,
  type ParentWait,
  planParentSlots,
  sharedFiles,
} from "./parent-slots.ts";
import {
  blockedReason,
  formatPlanMarkdown,
  MAX_REPLANS,
  type PartPlanRecord,
  partPlansAtSplit,
  planWrongReason,
} from "./part-plan.ts";
import {
  type PartQa,
  PLAN_RULE_DECISIONS,
  PLAN_RULE_FIXES,
  type PlanCheckError,
  type PlanProject,
  type PlanRule,
  planIssue,
  repoPath,
  type SplitPlan,
} from "./plan.ts";
import { type AgentMemory, type GrillContext, loadGrillContext } from "./prompt.ts";
import {
  type CommandRunner,
  type PrReview,
  postQaReview,
  type QaRunResult,
  qaNeedsAgent,
  runQa,
  settleQa,
} from "./qa.ts";
import { buildProjectQaContext, type ProjectQaContext } from "./qa-app.ts";
import { type QuestionFeed, sweepResolvedOutside } from "./questions.ts";
import { clearReviewNotJudged, reviewTurnCapRetryParts } from "./review.ts";
import { createReviewRound, type LiveRun } from "./review-round.ts";
import type { ProjectSlots, RunLease } from "./scheduler.ts";
import { briefFiles } from "./scope.ts";
import {
  type EffectiveScope,
  effectiveScope,
  readRoleLabel,
  readScopeLabels,
  roleLabelErrorText,
  type ScopeWorkflow,
} from "./scope-labels.ts";
import { defaultBranch, type ShipResult, type ShipRun, shipPart } from "./ship.ts";
import {
  formatPartDescription,
  formatSelfDescription,
  formatSelfPlanComment,
  formatSiblingDescription,
  formatSplitComment,
  isCanceledState,
  isEpic,
  isLiveChild,
  isSelfDescription,
  isWorkPart,
  noLiveQaWarning,
  PART_MARKER_PREFIX,
  partDoneWhen,
  partIds,
  readPartLevel,
  readPartMarker,
  readPartMarkerRole,
  readPartRepo,
  resolvePartCalls,
  type SplitOptions,
  type SubIssueRole,
  selfPart,
  splitIssue,
} from "./split.ts";
import {
  type HarnessHold,
  type HarnessSwitch,
  type InFlightRun,
  type InterruptedReason,
  type InterruptedRun,
  type LoopState,
  type LoopStore,
  type PartSession,
  type PendingQa,
  type PendingQaReview,
  type QaFeedback,
  type ReviewedHead,
  reviewPassed,
  type SelfUpdateRecord,
  type SelfUpdateTrigger,
  type SplitRecord,
} from "./state.ts";
import { deriveStudio, type StudioRun } from "./studio.ts";
import { createTickRead, type TickIssue, type TickRead } from "./tick-read.ts";
import { classifyRunFailure, createLoopTriage, waiting as stillWaiting } from "./triage.ts";
import { type ResolvedWorkflow, resolveWorkflow } from "./workflow-run.ts";
import { createWorkflowStore, type WorkflowStore } from "./workflow-store.ts";
import { excludesFileFor, syncWorktree } from "./worktree-sync.ts";

/** The Linear calls the loop makes. A TaskSource satisfies it. */
export type LoopLinear = Pick<
  TaskSource,
  | "listReady"
  | "listReadyContaining"
  | "listChildren"
  | "createSubIssue"
  | "createIssue"
  | "createBlocksRelation"
  | "createRelatedRelation"
  | "moveTo"
  | "comment"
  | "getIssue"
  | "updateDescription"
  | "probe"
> & {
  /** Drops the pooled connections after 3 failed ticks (MET-213); a fake may omit it. */
  resetConnections?(): void;
  /** The one board query a tick shares (MET-423, D-094). A fake may omit it. */
  readTick?: (() => Promise<TickIssue[]>) | undefined;
  /** The latest Linear limit numbers (MET-423, D-094). */
  limitState?(): LinearLimitState | undefined;
  /** The gate's state for the current key, reading it so another client's limit is seen. */
  limitStateNow?(): Promise<LinearLimitState | undefined>;
  /** Starts and ends a tick's request count (MET-423, D-094). */
  beginTick?(): void;
  endTick?(): { requests: number; complexity: number };
  /**
   * Runs one tick in a scoped accounting context: calls inside count toward the tick, and
   * a board write or status query outside stays 'other' (D-094, review R1).
   */
  runTick?<T>(fn: () => Promise<T>): Promise<{ value: T; requests: number; complexity: number }>;
};

export interface LoopClock {
  now(): Date;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const systemClock: LoopClock = {
  now: () => new Date(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export const DEFAULT_LOOP_INTERVAL_MS = 30_000;
/** A Project with no work in flight polls this often (MET-423, D-094). */
export const DEFAULT_IDLE_LOOP_INTERVAL_MS = 120_000;

/** The Recheck probe's prompt and time limit (MET-399). */
export const PROBE_PROMPT = "Reply with the single word ok.";
export const PROBE_BUDGET_MS = 60_000;

/** What one Recheck probe did to the hold (MET-399). */
export type HoldProbe =
  /** No hold in force: no run started, or the hold ended while the probe ran. */
  | { kind: "not_held" }
  /** The run was ok: the hold ended through the shared release path. */
  | { kind: "ended"; endedAt: string }
  /** The run hit the limit: the hold stays, until its (maybe new) end. */
  | { kind: "held"; until: string }
  /** Sign-in, timeout or any other error: the hold is as it was. */
  | { kind: "failed"; reason: string };

/** The text of a hold action refused before the legacy hold import finished (D-092). */
export function importPendingReason(reason: string | undefined): string {
  return `the loop.json holds are not imported yet${reason === undefined ? "" : `: ${reason}`}`;
}

/**
 * A hold end before every Project's legacy holds reached the global store (D-092). Nothing
 * was adopted, cleared or ended; the route answers 503 and the owner may retry.
 */
export class HoldImportPendingError extends Error {
  constructor(reason: string | undefined) {
    super(importPendingReason(reason));
    this.name = "HoldImportPendingError";
  }
}

/** How often the pause flag is re-read while runs are in flight (MET-15: stop within 10 s). */
export const DEFAULT_PAUSE_WATCH_MS = 1_000;

/** Appended to the prompt when a run picks up the worktree a pause kept. */
export const RESUMED_RUN_NOTE =
  "## Resumed\nA previous run of this task was stopped by `harnessd pause`. Its work, committed or not, is still in this worktree. Check `git status` and `git log`, then continue from it.";

/** Failed runs of one sub-issue before it goes to Needs input (D-014: back to Ready once). */
export const MAX_RUN_ATTEMPTS = 2;

/** What the loop needs for self-update (MET-63, docs/LOOP.md "Self-update"). */
export interface LoopSelfUpdate {
  updater: SelfUpdater;
  /** Writes paused.json with the reason, so the pause survives a restart. */
  pause(reason: string): Promise<unknown>;
}

/** The part of a status check the harness order needs (D-048). */
export interface HarnessCheck {
  id: string;
  state: "ok" | "warn" | "fail" | "missing";
}

export interface CoordinatorLoopOptions {
  config: MergedConfig;
  linear: LoopLinear;
  /** One adapter per harness the agents use. */
  adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  worktrees: TaskWorktrees;
  /** QA reviews and the merge gate merges PRs through it (the `gh` CLI, D-002). */
  github: GitHub;
  store: LoopStore;
  /** The workflow store; default the Project/workflow.json beside loop.json (MET-1078). */
  workflow?: WorkflowStore;
  clock?: LoopClock;
  /** The repo: grill and plan runs read it, and its docs are the spec context. */
  repoDir: string;
  /**
   * The Project repos and their names (MET-454, D-097). The first entry is the working repo:
   * the plan, grill, chat, task files and self-update stay there. A part runs in the repo its
   * body names. Unset: only `repoDir`, named by its folder.
   */
  repos?: readonly ProjectRepo[];
  /** Worktree operations for one repo. Default: the bound `worktrees` client. */
  worktreesFor?: (repoDir: string) => TaskWorktrees;
  /** The GitHub client for one repo. Default: the bound `github` client. */
  githubFor?: (repoDir: string) => GitHub;
  /** The merged config for one repo. Default: the loop's `config`. */
  configFor?: (repoDir: string) => Promise<MergedConfig>;
  /** The Project folder when a Project lists the repo: its vault holds the notes (D-091). */
  projectDir?: string;
  /** Which Ready issues are ours. */
  notifier?: Notifier;
  /** Default: the Project vault, or the repo's `.harnessd/vault` with no Project. */
  decisions?: DecisionSink;
  /** Default: loadGrillContext(repoDir, { skillsDir }), read once per tick that has issues to split. */
  context?: () => Promise<GrillContext>;
  /** The installed skill pack (`~/.harnessd/skills`). The grill reads its method from it (D-022). */
  skillsDir?: string;
  /**
   * The global folder (`~/.harnessd` or `$HARNESSD_HOME`). When set, every part and QA
   * run first gets `harnessd sync` into its worktree, from this folder and the repo's
   * `.harnessd/`, and its prompt names the memory vaults (MET-55, docs/LOOP.md).
   */
  globalDir?: string;
  intervalMs?: number;
  /**
   * The pause flag (MET-15), read at the start of every tick and, while runs are in
   * flight, every `pauseWatchMs`. While it returns true the loop dispatches nothing and
   * cancels what is running.
   */
  paused?: () => boolean | Promise<boolean>;
  /** Default DEFAULT_PAUSE_WATCH_MS. Keep it at 2 s or less. */
  pauseWatchMs?: number;
  /** Runs `qa.setup_command` and `qa.test_command` in QA worktrees. Default `sh -c`. */
  runCommand?: CommandRunner;
  log?: (line: string) => void;
  /** Every event of every sub-issue run, for the UI's live log (MET-18). */
  onAgentEvent?: (run: { issueKey: string; agent: string }, event: AdapterEvent) => void;
  /** Each harness hold that starts or ends, for the daily summary (MET-82). */
  onHold?: (event: HoldEvent) => void;
  /**
   * The live limit reader (MET-353, D-078). Every read it makes, wherever it started, feeds
   * the holds. The loop reads a held harness at most once every 5 minutes, and once right
   * after a run ends limited. Unset: runs alone detect a limit (D-034).
   */
  limits?: LimitReader;
  /**
   * The daemon's one harness hold store (D-092). Every Project loop shares it, so a limited
   * run in any Project holds the harness for all. Unset: the holds stay in loop.json.
   */
  holds?: HoldStore;
  /**
   * The first-start import of every Project's legacy loop.json holds into `holds` (D-092).
   * The loop awaits it before its first tick does any work. While it fails, each tick logs one
   * line, retries it and dispatches nothing, so no harness starts work before the import ends.
   */
  importHolds?: () => Promise<void>;
  /**
   * This Project's view of the daemon-wide scheduler (D-092): Project slots under
   * `limits.max_projects` and run slots under `limits.max_runs`. Unset: only this loop's own
   * `max_parents` and `max_concurrent` limit it.
   */
  scheduler?: ProjectSlots;
  /** Its secret values are masked in a raw limit message. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /**
   * The loop's state changed: a run started, ended or reported a lastAction, a hold started
   * or ended, a self-update changed, or start() left setup. The app publishes agents, loop
   * and the loop's board marks from it (MET-291).
   */
  onChange?: () => void;
  /**
   * True while a coordinator chat turn runs. The D-033 safe point waits for it as it waits
   * for loop runs (MET-309).
   */
  chatRunning?: () => boolean;
  /**
   * True while another Project loop has a run in flight (MET-406, D-033). The safe point of
   * the loop that owns the self-update waits for it as it waits for its own runs.
   */
  busyElsewhere?: () => boolean;
  /**
   * True while another Project loop's self-update waits or restarts (MET-406, D-033). This
   * loop then dispatches, grills and merges nothing; its runs in flight keep going.
   */
  updateWaiting?: () => boolean;
  /** Recorded as the owner of runs. Default this process. */
  pid?: number;
  /** Not set when `[daemon] self_update = false`: then the loop never updates itself. */
  selfUpdate?: LoopSelfUpdate;
  /**
   * The status checks the loop holds from start or POST /api/start (D-048). A harness whose
   * `harness.<id>.cli` or `harness.<id>.auth` check is fail or missing is skipped. The loop
   * runs no new check per tick. Default: no checks, so no harness is skipped for that reason.
   */
  harnessChecks?: () => readonly HarnessCheck[] | undefined;
  /**
   * Commits, pushes and opens or updates the PR after an ok part run (MET-109).
   * Default `shipPart`; tests pass a fake or the real one over a temp repo.
   */
  ship?: ShipRun;
  /** Per-ticket metrics (MET-288). Each call returns at once and never throws. */
  metrics?: MetricsRecorder;
  /** The Project name for the per-tick Linear metrics (MET-423, D-094). */
  project?: string;
  /** The in-memory Linear tick records GET /api/metrics reads (MET-423, D-094). */
  linearMetrics?: LinearTickRecorder;
  /**
   * The board cache the tick read feeds (MET-423, D-094), so the board poll reuses it
   * within its TTL instead of reading Linear again.
   */
  board?: {
    feed?(issues: readonly BoardIssue[], fetchedAt?: string): void;
    upsert?(issue: BoardIssue): void;
  };
  studioBoard?: () => Promise<BoardSnapshot>;
  onStudio?: () => Promise<unknown>;
  /**
   * Test seam: a new grill splits into sub-issues as before D-110. Production never sets it.
   * It goes with the old split path (D-110).
   */
  legacySplit?: boolean;
  /**
   * The Needs input question feed (MET-315, D-074). When set, the three D-011 escalations
   * that carry a question also append a question item to the coordinator chat, and each
   * tick closes the open questions whose issue left Needs input without a chat answer.
   * Unset: the Linear path only, as before.
   */
  questions?: QuestionFeed;
}

/** The run fields the worktree guard needs, from an in-flight or interrupted run. */
type KeptRun = Pick<
  InFlightRun,
  "issueId" | "issueKey" | "role" | "agent" | "branch" | "excludesFile"
>;

/** What a QA run checks: the parent's checklist and the parts that block QA. */
interface QaContext {
  parent: Issue;
  parts: LinkedIssue[];
  approvedHeads: Record<string, string>;
  /** The effective QA scope per part id (D-084). */
  scopes: Record<string, PartQa>;
  /**
   * The run slot of a round that starts a QA agent (D-092). Taken at admission, it stays with
   * the round through its checkout and agent run, and goes back when the round ends. A
   * tests-only round has none.
   */
  slot?: { lease: RunLease; taken: boolean };
}

/** A sub-issue run as the UI shows it (MET-18). */
export interface RunActivity {
  issueId: string;
  issueKey: string;
  title: string;
  agent: string;
  role: InFlightRun["role"];
  startedAt: string;
  budgetMs: number;
  tokens: number;
  /** The harness this run uses (D-048). */
  harness: HarnessId;
  /** The model and effort the task passes; missing means the CLI default (MET-387). */
  model?: string;
  effort?: string;
  /** Why it is on another harness (D-048). */
  switchReason?: string;
  lastAction?: string;
  /** True while a pause stops the run. */
  stopping: boolean;
  /**
   * The parent whose token budget the run counts against (D-040), when a split record names
   * it. The size is the parent's as the loop last read it; unset counts as M.
   */
  parent?: { id: string; size?: Issue["size"] };
}

/** A part whose PR waits for a human at the merge gate. */
export interface BlockedPart {
  issueKey: string;
  parentKey: string;
  prUrl: string;
  reason: string;
}

/** What the loop knows now, for the UI. Linear stays the source of truth for issues. */
export interface LoopSnapshot {
  lastPollAt: string | null;
  runs: RunActivity[];
  failed?: Record<string, { issueKey: string; at: string }>;
  blocked: BlockedPart[];
  /** The last self-update, once there was one. */
  selfUpdate?: SelfUpdateView;
  /** Harness holds in force now (MET-82). An expired hold is left out before it is released. */
  limits: HarnessLimit[];
  /** Tokens used per parent issue id, for the board and the budget (D-040). */
  usage: Record<string, TokenSum>;
  /** Each parent's sum at its last budget escalation; the budget counts from it (D-043). */
  usageBaseline?: Record<string, TokenSum>;
  /** Why each issue went to Needs input, per issue id (MET-440). The board shows it in that state only. */
  needsInput?: Record<string, NeedsInputReason>;
}

export interface TickReport {
  paused: boolean;
  /** Sub-issues a previous process left in flight, now back in Ready. */
  requeued: string[];
  /** Ready issues split into sub-issues this tick (or whose split was completed). */
  split: string[];
  /** Issues moved to Needs input this tick by the grill or the split. */
  escalated: string[];
  /** Sub-issues started this tick. */
  dispatched: string[];
  /** Parts whose PR the merge gate merged this tick. */
  merged: string[];
}

export interface CoordinatorLoop {
  /** One poll and dispatch pass. Concurrent calls share the running pass. */
  tick(): Promise<TickReport>;
  /**
   * Resolves once the tick in flight at the call has settled. It does not wait for agent runs
   * the tick dispatched, so an adoption can switch the source at the tick boundary (MET-460).
   */
  tickSettled(): Promise<void>;
  /** Records expired holds without dispatching, even before the first tick. */
  releaseExpiredHolds(): Promise<void>;
  /**
   * The owner ends the harness's hold in force (MET-399), through the shared release path.
   * The hold is gone from the state before this resolves. No hold: a no-op answer.
   */
  endHold(harness: HarnessId): Promise<HoldEndAnswer>;
  /**
   * One probe run on a held harness with no limit read (MET-399). Ok ends the hold; limited
   * moves its end; anything else leaves it. An unheld harness gets no run. Shared in flight.
   */
  probeHold(harness: HarnessId): Promise<HoldProbe>;
  /** Ticks now and then every interval. */
  start(): void;
  /** Cancels the timer. Runs in flight keep going; a restart re-queues them. */
  stop(): void;
  /** Resolves once the current tick and every run started by this process have finished. */
  idle(): Promise<void>;
  /** Keys of the sub-issues running in this process. */
  running(): string[];
  /** The latest Linear limit numbers, when the source has a gate (MET-423, D-094). */
  limitState?(): LinearLimitState | undefined;
  /** True during dispatch preparation or while an agent or gate round is in flight. */
  busy(): boolean;
  /**
   * Replaces the agent table (harness and model per agent) from a fresh merged config
   * (MET-305). The next dispatch resolves it; a run in flight keeps its harness and model.
   */
  refreshAgents(agents: MergedConfig["agents"]): void;
  /** Replaces `config.roles` from a fresh merged config after a role save (D-101). */
  refreshRoles(roles: MergedConfig["roles"]): void;
  /**
   * Replaces `config.limits` from a fresh merged config (MET-395, D-089), so the next
   * pre-start budget check uses the new token budget. A run in flight is not stopped.
   */
  refreshLimits(limits: MergedConfig["limits"]): void;
  /** Replaces the `[linear]` mapping from a fresh merged config after an adoption (D-096). */
  refreshLinear(linear: MergedConfig["linear"]): void;
  /** Replaces the task source after an adoption changes the source type (MET-460, D-087). */
  refreshSource(source: LoopLinear): void;
  /**
   * Stops dispatching and cancels every run in flight, coordinator runs included. Their
   * worktrees are kept. Resolves with the cancelled sub-issue keys once they have exited.
   */
  pause(): Promise<string[]>;
  /** Allows dispatch again and, once started, ticks now. The `paused` hook still decides each tick. */
  resume(): void;
  /**
   * Schedules the next tick at once (D-094): a board write from the app or ctl must not
   * wait out the idle interval.
   */
  wake(): void;
  /** The runs in flight in this process and the PRs that wait for a human. */
  snapshot(): LoopSnapshot;
  studio(board: BoardSnapshot): Promise<StudioSnapshot>;
  /** The PR url of each shipped part, keyed by issue id (MET-307). */
  shippedPrs(): Record<string, string>;
  /**
   * The coordinator-role loop run in flight (grill, plan, review decision or triage),
   * with the issue it runs on, for the coordinator's live state (MET-315).
   */
  coordinatorRun():
    | { kind: "grilling" | "planning" | "deciding a review" | "triaging"; issueKey?: string }
    | undefined;
  /** True while this tick is reading Linear and no coordinator run is in flight (MET-315). */
  polling(): boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A failed probe's safe line (MET-399, R3). The provider's own text is never forwarded: it
 * can echo a credential, so every failure maps to one fixed fact.
 */
function probeFailure(result: RunResult): string {
  if (result.status === "timeout") return "timeout";
  if (result.reason === "usage_limit") return "limit still reported";
  if (result.reason === "auth") return "not signed in";
  return "harness error";
}

/** What the grill proposed for the Done-when list, for a plan rejection (MET-253). */
interface NormalizedProposal {
  status: "saved" | "ignored";
  items?: string[];
  why?: string;
}

/** One failing plan rule, its decision and the coordinator's fixed fix. */
function planRuleLine(rule: PlanRule): string {
  return `- \`${rule}\` (${PLAN_RULE_DECISIONS[rule]}): ${PLAN_RULE_FIXES[rule]}`;
}

/** Each failing rule once, in the order its first error appeared. */
function uniquePlanRules(checks: readonly PlanCheckError[]): PlanRule[] {
  const seen = new Set<PlanRule>();
  for (const check of checks) seen.add(check.rule);
  return [...seen];
}

/** The one-line notice detail: the first failing rule, its decision and fix (MET-253). */
function planRejectionDetail(checks: readonly PlanCheckError[], errors: readonly string[]): string {
  const first = checks[0];
  if (first !== undefined) {
    return `${first.rule} (${PLAN_RULE_DECISIONS[first.rule]}): ${PLAN_RULE_FIXES[first.rule]}`;
  }
  return oneLine(errors[0] ?? "the plan was rejected twice");
}

/**
 * The Needs-input comment of a twice-rejected plan: each failing rule once with its decision
 * and fix, the errors, and what happened to a normalized Done-when list (MET-253).
 */
function planRejectionComment(
  issue: Issue,
  errors: readonly string[],
  checks: readonly PlanCheckError[],
  normalized: NormalizedProposal | undefined,
): string {
  const lines = [
    `**Coordinator split**: needs input. The plan for ${issue.key} was rejected twice, ` +
      "so no sub-issues were created.",
  ];
  const rules = uniquePlanRules(checks);
  if (rules.length > 0) {
    lines.push("", "Each failing plan rule, its decision and the fix:", "");
    for (const rule of rules) lines.push(planRuleLine(rule));
  }
  lines.push("", "The errors:", "", ...errors.map((error) => `- ${oneLine(error)}`));
  if (normalized !== undefined) {
    lines.push("", "**Normalized Done when the grill proposed:**");
    for (const item of normalized.items ?? []) {
      lines.push(`- [ ] ${oneLine(item) || "(blank)"}`);
    }
    lines.push(
      normalized.status === "saved"
        ? "Saved as a reversible ticket clarification (D-011, D-063); the plan read this list."
        : `Ignored (${normalized.why ?? "not usable"}); the plan read the filed list.`,
    );
  }
  lines.push("", "Split it by hand, or move it back to Ready to plan again.");
  return `${lines.join("\n")}\n`;
}

/** The Needs-input comment for an invalid `role:<name>` label before any plan run (D-101). */
function roleLabelComment(
  issue: Issue,
  error: NonNullable<ReturnType<typeof readRoleLabel>["error"]>,
  builders: readonly string[],
): string {
  const next = NEXT_STEP.roleLabel(issue.key);
  return [
    `**Coordinator split**: needs input. ${roleLabelErrorText(error)}`,
    "",
    `Builder roles: ${builders.join(", ") || "(none)"}.`,
    "",
    next,
    "",
  ].join("\n");
}

/** Why a send-back cannot resume the part's session; undefined when it can (MET-156, MET-1075). */
function resumeColdReason(
  stored: PartSession | undefined,
  harness: HarnessId,
  worktree: { path: string; branch: string },
  adapter: HarnessAdapter,
  agent: string,
): string | undefined {
  if (stored === undefined) return "no session";
  if (stored.agent !== undefined && stored.agent !== agent) {
    return `session on agent ${stored.agent}`;
  }
  if (stored.harness !== harness) {
    return `session on ${harnessName(stored.harness)}, run on ${harnessName(harness)}`;
  }
  if (stored.worktree !== worktree.path || stored.branch !== worktree.branch)
    return "other worktree";
  if (adapter.canResume !== true) return `${harnessName(harness)} cannot resume`;
  return undefined;
}

/** Tokens of one run: cached is cache read plus cache write (D-040). */
export function tokenSumOf(tokens: TokenUsage): TokenSum {
  return {
    input: tokens.input,
    cached: tokens.cacheRead + tokens.cacheWrite,
    output: tokens.output,
  };
}

function addSums(a: TokenSum, b: TokenSum): TokenSum {
  return { input: a.input + b.input, cached: a.cached + b.cached, output: a.output + b.output };
}

export function subtractSums(a: TokenSum, b: TokenSum): TokenSum {
  return {
    input: Math.max(0, a.input - b.input),
    cached: Math.max(0, a.cached - b.cached),
    output: Math.max(0, a.output - b.output),
  };
}

/** Input plus cached plus output, unweighted. The budget weighs the cached part (D-043). */
export function sumTokens(sum: TokenSum): number {
  return sum.input + sum.cached + sum.output;
}

/** The token budget of a parent by its size; an unknown size counts as M (D-040). */
export function tokenBudgetFor(
  size: Issue["size"] | undefined,
  limits: { token_budget: Record<"S" | "M", number> },
): number {
  return size === "S" ? limits.token_budget.S : limits.token_budget.M;
}

/** A review as the pending record keeps it; the part and PR are ids (MET-213, D-058). */
function pendingQaReview(r: PrReview): PendingQaReview {
  const out: PendingQaReview = {
    partId: r.part.id,
    partKey: r.part.key,
    decision: r.decision,
    failing: r.failing,
    done: r.pendingPost === undefined,
  };
  if (r.cases !== undefined) out.cases = r.cases;
  if (r.fixCases !== undefined) out.fixCases = r.fixCases;
  if (r.pr !== undefined) {
    out.prNumber = r.pr.number;
    out.prUrl = r.pr.url;
    out.head = r.pr.headRefOid;
  }
  if (r.pendingPost !== undefined) {
    out.event = r.pendingPost.event;
    out.body = r.pendingPost.body;
  }
  if (r.setup !== undefined) out.setup = r.setup;
  if (r.stale !== undefined) out.stale = r.stale;
  if (r.notJudged !== undefined) out.notJudged = r.notJudged;
  if (r.error !== undefined) out.error = r.error;
  if (r.testTail !== undefined) out.testTail = r.testTail;
  if (r.reviewUrl !== undefined) out.reviewUrl = r.reviewUrl;
  if (r.postedAs !== undefined) out.postedAs = r.postedAs;
  return out;
}

/** The PR a pending review was judged at, or undefined when QA found none. */
function prFromPending(r: PendingQaReview): PullRequest | undefined {
  if (r.prNumber === undefined || r.head === undefined) return undefined;
  return {
    number: r.prNumber,
    title: `${r.partKey}: review`,
    url: r.prUrl ?? "",
    headRefName: "",
    headRefOid: r.head,
    baseRefName: "",
    isDraft: false,
  };
}

/** The review a pending record replays into `settleQa`, on the fetched part issue. */
function reviewFromPending(r: PendingQaReview, part: LinkedIssue): PrReview {
  const pr = prFromPending(r);
  return {
    part,
    ...(pr === undefined ? {} : { pr }),
    decision: r.decision,
    failing: r.failing,
    ...(r.cases === undefined ? {} : { cases: r.cases }),
    ...(r.fixCases === undefined ? {} : { fixCases: r.fixCases }),
    ...(r.setup === undefined ? {} : { setup: r.setup }),
    ...(r.stale === undefined ? {} : { stale: r.stale }),
    ...(r.notJudged === undefined ? {} : { notJudged: r.notJudged }),
    ...(r.error === undefined ? {} : { error: r.error }),
    ...(r.testTail === undefined ? {} : { testTail: r.testTail }),
    ...(r.reviewUrl === undefined ? {} : { reviewUrl: r.reviewUrl }),
    ...(r.postedAs === undefined ? {} : { postedAs: r.postedAs }),
  };
}

/** The round's outcome, from the decisions a pending record kept. */
function outcomeFor(reviews: readonly PrReview[]): QaRunResult["outcome"] {
  if (reviews.some((r) => r.decision === "request_changes")) return "changes_requested";
  if (reviews.some((r) => r.decision === "error")) return "error";
  return "approved";
}

/**
 * The most items a normalized Done-when list may hold (D-063). A sanity cap only: since
 * D-071 a part has no Done-when cap, so the plan check no longer sets this number.
 */
export const MAX_NORMALIZED_DONE_WHEN = 18;

export interface NormalizedDoneWhenDecision {
  /** The accepted list to save on the parent. */
  items?: string[];
  /** Why the loop ignores the proposed list and plans from the filed one. */
  ignored?: string;
  /** The rejected proposal, kept so the escalation comment can show it (MET-253). */
  proposed?: string[];
}

/**
 * Decides whether the grill's `normalizedDoneWhen` may replace the parent's list (D-063).
 * The parent must have parsed items, the grill must not have escalated, the list must hold
 * 1 to 18 non-blank items, and it must differ from the filed list.
 */
export function checkNormalizedDoneWhen(
  filed: readonly string[],
  proposed: readonly string[] | undefined,
  escalated: boolean,
): NormalizedDoneWhenDecision {
  if (proposed === undefined) return {};
  if (filed.length === 0) {
    return { ignored: "no parsed Done when items", proposed: [...proposed] };
  }
  if (escalated) return { ignored: "the grill escalated", proposed: [...proposed] };
  if (proposed.length === 0 || proposed.length > MAX_NORMALIZED_DONE_WHEN) {
    return {
      ignored: `expected 1 to ${MAX_NORMALIZED_DONE_WHEN} items, got ${proposed.length}`,
      proposed: [...proposed],
    };
  }
  if (proposed.some((item) => item.trim() === "")) {
    return { ignored: "a blank item", proposed: [...proposed] };
  }
  const items = proposed.map((item) => item.trim());
  if (items.length === filed.length && items.every((item, i) => item === filed[i])) {
    return { ignored: "it matches the filed list", proposed: [...proposed] };
  }
  return { items };
}

/** True when two parsed Done-when checklists differ, text or checked state (D-063). */
function doneWhenChanged(
  before: readonly { text: string; checked: boolean }[],
  after: readonly { text: string; checked: boolean }[],
): boolean {
  return (
    before.length !== after.length ||
    before.some((item, i) => item.text !== after[i]?.text || item.checked !== after[i]?.checked)
  );
}

/** The parent comment that keeps the old and new Done-when lists side by side (D-063). */
export function formatNormalizedDoneWhenComment(
  filed: readonly { text: string; checked: boolean }[],
  items: readonly string[],
): string {
  const oldList = filed.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`).join("\n");
  const newList = items.map((item) => `- [ ] ${item}`).join("\n");
  return (
    "**Coordinator**: normalized Done when (reversible ticket clarification, D-011). " +
    `Old:\n${oldList}\nNew:\n${newList}\n`
  );
}

/** The error-tracked Linear the loop calls, with the direct child read the tick read cannot serve. */
type TrackedLinear = LoopLinear & {
  /** A direct child read outside the tick read, still counted for transport errors (D-096). */
  listChildrenFresh(parentId: string): Promise<LinkedIssue[]>;
};

/**
 * Wraps the Linear calls so the loop can count a tick whose transport failed (MET-213, D-058)
 * and so reads share the tick's one board query (MET-423, D-094). The error still reaches the
 * caller; `safely` swallows it as before.
 */
function trackLinearErrors(
  target: LoopLinear,
  onError: () => void,
  onMove: (id: string, state: WorkflowStateName) => void,
  tickRead: () => TickRead | undefined,
): TrackedLinear {
  return new Proxy(target, {
    get(object, prop) {
      const value = Reflect.get(object, prop);
      // A mid-tick read the shared read cannot answer, such as the post-grill child read:
      // bypass the tick read but still count a transport failure (D-096, review R2).
      if (prop === "listChildrenFresh") {
        return async (parentId: string) => {
          try {
            return await object.listChildren(parentId);
          } catch (error) {
            if (isNetworkError(error)) onError();
            throw error;
          }
        };
      }
      const read = tickRead();
      if (read !== undefined) {
        // Every step of the tick reads the one board query. A tracked issue missing from it
        // (for example Canceled) falls back to one direct read.
        if (prop === "listReady") return () => read.ready();
        if (prop === "listReadyContaining") {
          return (text: string, needsInputText?: string) =>
            read.readyContaining(text, needsInputText);
        }
        if (prop === "listChildren") {
          return async (parentId: string) =>
            read.has(parentId) ? read.children(parentId) : object.listChildren(parentId);
        }
        if (prop === "getIssue") {
          return async (keyOrId: string) => read.get(keyOrId) ?? object.getIssue(keyOrId);
        }
      }
      if (prop === "moveTo") {
        return async (id: string, state: WorkflowStateName) => {
          try {
            await object.moveTo(id, state);
          } catch (error) {
            if (isNetworkError(error)) onError();
            throw error;
          }
          tickRead()?.applyState(id, state);
          onMove(id, state);
        };
      }
      if (prop === "updateDescription") {
        return async (id: string, description: string) => {
          const result = await object.updateDescription(id, description);
          tickRead()?.applyDescription(id, description);
          return result;
        };
      }
      if (prop === "createBlocksRelation") {
        return async (blockerId: string, blockedId: string) => {
          try {
            await object.createBlocksRelation(blockerId, blockedId);
          } catch (error) {
            if (isNetworkError(error)) onError();
            throw error;
          }
          tickRead()?.applyBlocksRelation(blockerId, blockedId);
        };
      }
      if (prop === "createSubIssue") {
        return async (id: string, input: Parameters<LoopLinear["createSubIssue"]>[1]) => {
          const child = await object.createSubIssue(id, input);
          tickRead()?.add(child);
          return child;
        };
      }
      if (typeof value !== "function" || prop === "resetConnections") return value;
      const call = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = call.apply(object, args);
        } catch (error) {
          if (isNetworkError(error)) onError();
          throw error;
        }
        if (result instanceof Promise) {
          return result.catch((error: unknown) => {
            if (isNetworkError(error)) onError();
            throw error;
          });
        }
        return result;
      };
    },
  }) as TrackedLinear;
}

/** The builder's Evidence section per shipped part, for the QA prompt (D-066, D-067). */
function shippedEvidence(s: LoopState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, part] of Object.entries(s.shipped ?? {})) {
    if (part.evidence !== undefined) out[id] = part.evidence;
  }
  return out;
}

export function createCoordinatorLoop(options: CoordinatorLoopOptions): CoordinatorLoop {
  const { worktrees, store, repoDir } = options;
  const workflowStore =
    options.workflow ??
    createWorkflowStore({
      repoDir,
      ...(options.projectDir === undefined ? {} : { projectDir: options.projectDir }),
    });
  /**
   * Run slots this Project reserved in the daemon-wide scheduler for a start it is about to
   * make (D-092). A start takes one; a tick ends by giving back the ones it did not use.
   */
  const reservedRuns: RunLease[] = [];
  /**
   * The adapters, each start counted toward `limits.max_runs` (D-092). Every agent run goes
   * through them: grill, plan, builder part, reviewer, QA agent, review decision and triage.
   * The Recheck probe uses `options.adapters`, so it takes no slot.
   */
  const adapters = countedAdapters(options.adapters);

  function countedAdapters(
    raw: Partial<Record<HarnessId, HarnessAdapter>>,
  ): Partial<Record<HarnessId, HarnessAdapter>> {
    const slots = options.scheduler;
    if (slots === undefined) return raw;
    const out: Partial<Record<HarnessId, HarnessAdapter>> = {};
    for (const [id, adapter] of Object.entries(raw) as Array<[HarnessId, HarnessAdapter]>) {
      // Object.create keeps every other field, own or inherited, of the real adapter.
      const counted = Object.create(adapter) as HarnessAdapter;
      out[id] = Object.assign(counted, {
        start(task: Task, cwd: string): AdapterRun {
          const run = adapter.start(task, cwd);
          // A start with no reservation, such as a plan after its grill or a review decision
          // after its reviewer, still counts; it may go over the cap for a moment.
          const lease = reservedRuns.shift() ?? slots.force();
          run.result.then(
            () => lease.release(),
            () => lease.release(),
          );
          return run;
        },
      });
    }
    return out;
  }

  /**
   * True when the daemon-wide scheduler lets this Project start one more agent run now
   * (D-092). It reserves the run slot; the next adapter start takes it.
   */
  function runSlotFree(): boolean {
    const slots = options.scheduler;
    if (slots === undefined || reservedRuns.length > 0) return true;
    const lease = slots.acquire();
    if (lease === undefined) return false;
    reservedRuns.push(lease);
    return true;
  }

  /** Gives back the run slots this tick reserved and did not start (D-092). */
  function releaseReservedRuns(): void {
    for (const lease of reservedRuns.splice(0)) lease.release();
  }

  /**
   * True when this Project holds a Project slot (D-092). `grill` starts building, so it may
   * take a free slot. A Project without one logs one wait line per change of the holder set.
   */
  function projectAllows(grill: boolean): boolean {
    const slots = options.scheduler;
    if (slots === undefined) return true;
    const gate = slots.gate(grill);
    if (!gate.ok && gate.line !== undefined) log(gate.line);
    return gate.ok;
  }

  /**
   * The one admission check of every start with a scheduler (D-092): the Project's
   * `max_concurrent`, its Project slot and a daemon run slot. `max_parents` is checked by the
   * grill and dispatch code before it. A part of a parent with no split record (`inSlots`
   * false) runs outside the Project slots. QA takes its own lease (`admitQa`), so here it
   * needs only the Project checks. With no scheduler every start is admitted, as before.
   */
  function admitRun(
    s: LoopState,
    kind: "grill" | "part" | "review" | "qa",
    inSlots = true,
  ): boolean {
    if (options.updateWaiting?.()) return false;
    if (options.scheduler === undefined) return true;
    if (s.inFlight.length >= config.limits.max_concurrent) return false;
    if (inSlots && !projectAllows(kind === "grill")) return false;
    if (kind === "qa") return true;
    return runSlotFree();
  }

  /**
   * A QA round's own run slot (D-092). A tests-only round needs none. A round that starts a QA
   * agent takes a lease now and keeps it until the round ends; with no free slot it waits for
   * a later tick (false).
   */
  function admitQa(qa: QaContext): boolean {
    const slots = options.scheduler;
    if (slots === undefined) return true;
    if (!qa.parts.some((part) => qaNeedsAgent(part, qa.scopes[part.id]))) return true;
    const lease = slots.acquire();
    if (lease === undefined) return false;
    qa.slot = { lease, taken: false };
    return true;
  }

  /** Tells the scheduler whether this Project is building, and since when (D-050, D-057). */
  async function reportBuilding(s: LoopState): Promise<void> {
    const slots = options.scheduler;
    if (slots === undefined) return;
    const { parents } = await admitParents(s);
    slots.setBuilding(parents[0]?.at);
  }
  const headsByKey = new Map<string, string>();
  const headsByBranch = new Map<string, string>();
  const studioMoves = new Map<string, { state: WorkflowStateName; at: number }>();
  const github: GitHub =
    options.studioBoard === undefined
      ? options.github
      : {
          ...options.github,
          async findPrForIssue(key) {
            const pr = await options.github.findPrForIssue(key);
            if (pr !== undefined) {
              headsByBranch.set(pr.headRefName, pr.headRefOid);
              headsByKey.set(key, pr.headRefOid);
            } else headsByKey.delete(key);
            return pr;
          },
          async findPrByHead(branch) {
            const pr = await options.github.findPrByHead(branch);
            if (pr !== undefined) headsByBranch.set(branch, pr.headRefOid);
            else headsByBranch.delete(branch);
            return pr;
          },
        };
  // `let`, so a team save can refresh the agent table below (MET-305): the closures read
  // this binding each dispatch, and a run in flight has already resolved its config.
  let config: MergedConfig = options.config;
  let linearClient: LoopLinear = options.linear;
  /** Linear runs can settle between ticks, so consume transport failures at the end of a tick. */
  let linearNetworkThisTick = false;
  /** Ticks in a row with a Linear network error; the pool resets at 3 (MET-213). */
  let linearFailedTicks = 0;
  /** The one board read of the current tick (MET-423, D-094). */
  let tickRead: TickRead | undefined;
  const track = (source: LoopLinear): TrackedLinear =>
    trackLinearErrors(
      source,
      () => {
        linearNetworkThisTick = true;
      },
      (id, next) => {
        // D-094: the write's own fields reach the tick read and the board source (D-073).
        const card = tickRead?.boardOf(id);
        if (card !== undefined) options.board?.upsert?.(card);
        if (options.studioBoard === undefined) return;
        studioMoves.set(id, { state: next, at: clock.now().getTime() });
        if (next === "In Review" && state?.shipped?.[id] !== undefined) {
          const parentId = Object.entries(state.splits ?? {}).find(([, split]) =>
            split.parts.includes(id),
          )?.[0];
          if (parentId !== undefined) recordStudioStop(parentId, "review");
        }
      },
      () => tickRead,
    );
  let trackedLinear = track(linearClient);
  // Every module below captures this one object. refreshSource swaps the target, so a
  // Markdown Project that adopts Linear starts using the new source without a restart.
  const linear = new Proxy({} as TrackedLinear, {
    get(_target, prop) {
      const value = Reflect.get(trackedLinear, prop);
      return typeof value === "function" ? value.bind(trackedLinear) : value;
    },
    set(_target, prop, value) {
      Reflect.set(trackedLinear, prop, value);
      return true;
    },
  });
  const clock = options.clock ?? systemClock;
  const { metrics } = options;
  // Every notice the loop or its modules send is also a metrics event (MET-288).
  const notifier = withMetrics(options.notifier ?? new NullNotifier(), metrics);
  // A bounded ring of recent log lines, so the idle watchdog can name the last reason (D-095).
  const recentLogs: Array<{ at: number; line: string }> = [];
  const logBase = options.log ?? (() => {});
  const log = (line: string): void => {
    logBase(line);
    recentLogs.push({ at: clock.now().getTime(), line });
    if (recentLogs.length > 200) recentLogs.shift();
  };
  // The Project repos a part may name (MET-454, D-097). The first is the working repo: the
  // grill, plan, chat and task files stay there, and a part with no Repo line runs there.
  const projectRepos: readonly ProjectRepo[] =
    options.repos === undefined || options.repos.length === 0
      ? [{ name: basename(repoDir), path: repoDir }]
      : options.repos;
  const repoByName = new Map(projectRepos.map((repo) => [repo.name, repo]));
  const workingRepo = projectRepos[0]?.path ?? repoDir;
  /** The absolute repo a part body names, else the working repo. */
  function repoOf(description: string): string {
    const name = readPartRepo(description);
    return (name === undefined ? undefined : repoByName.get(name)?.path) ?? workingRepo;
  }
  /** The worktree client of one repo. The working repo keeps the loop's own client. */
  function worktreesFor(repo: string): TaskWorktrees {
    return repo === workingRepo ? worktrees : (options.worktreesFor?.(repo) ?? worktrees);
  }
  /** The GitHub client of one repo. The working repo keeps the loop's own client. */
  function githubFor(repo: string): GitHub {
    return repo === workingRepo ? github : (options.githubFor?.(repo) ?? github);
  }
  const repoConfigs = new Map<string, Promise<MergedConfig>>();
  /** The merged config of one repo, read once per loop. The working repo uses `config`. */
  function configFor(repo: string): Promise<MergedConfig> {
    if (repo === workingRepo) return Promise.resolve(config);
    if (options.configFor === undefined) return Promise.resolve(config);
    const cached = repoConfigs.get(repo);
    if (cached !== undefined) return cached;
    const next = options.configFor(repo).catch((error: unknown) => {
      repoConfigs.delete(repo);
      throw error;
    });
    repoConfigs.set(repo, next);
    return next;
  }
  /** The `[qa]` table of every Project repo, for the plan rule and a project QA round. */
  async function projectQaConfigs(): Promise<Array<{ name: string; path: string; qa: QaConfig }>> {
    const out: Array<{ name: string; path: string; qa: QaConfig }> = [];
    for (const repo of projectRepos) {
      let qa: QaConfig = { setup_command: "", test_command: "pnpm test" };
      try {
        qa = (await configFor(repo.path)).qa;
      } catch (error) {
        log(`${repo.name}: could not read its [qa] config for QA: ${message(error)}`);
      }
      out.push({ name: repo.name, path: repo.path, qa });
    }
    return out;
  }
  let projectPlanCache: Promise<PlanProject> | undefined;
  /** The Project repos and their `[qa]` kind, for the plan rule and the scope fallback. */
  function planProject(): Promise<PlanProject> {
    projectPlanCache ??= projectQaConfigs().then((configs) => ({
      repos: configs.map((entry) => ({
        name: entry.name,
        qa: entry.qa.kind === undefined ? {} : { kind: entry.qa.kind },
      })),
    }));
    return projectPlanCache;
  }
  /** The default branch of a sibling repo, read from its Git origin only. */
  async function projectDefaultBranch(repo: string): Promise<string> {
    const fetched = await execFile("git", ["-C", repo, "fetch", "--quiet", "origin"], {
      timeoutMs: 30_000,
    });
    if (fetched.code !== 0) {
      throw new Error(`git fetch origin failed in ${repo}: ${fetched.stderr.trim()}`);
    }
    return defaultBranch(repo, process.env);
  }
  /** The head of a branch on a repo's origin, for a project QA scratch checkout. */
  async function remoteHead(repo: string, branch: string): Promise<string> {
    const result = await execFile(
      "git",
      ["-C", repo, "rev-parse", "--verify", `${"origin"}/${branch}`],
      { timeoutMs: 10_000 },
    );
    if (result.code !== 0) {
      throw new Error(`origin has no branch ${branch} in ${repo}: ${result.stderr.trim()}`);
    }
    const sha = result.stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new Error(`origin/${branch} is not a commit in ${repo}`);
    }
    return sha;
  }
  /** The Project context a `project` QA round uses (D-097). */
  async function qaProjectContext(roundKey: string): Promise<ProjectQaContext> {
    const configs = await projectQaConfigs();
    const byPath = new Map(configs.map((entry) => [entry.path, entry.qa]));
    return buildProjectQaContext({
      repos: configs,
      partRepo: workingRepo,
      deps: {
        qaFor: async (repo) => byPath.get(repo.path) ?? (await configFor(repo.path)).qa,
        defaultBranch: async (repo) => projectDefaultBranch(repo.path),
        head: async (repo, branch) => remoteHead(repo.path, branch),
        checkout: async (repo, branch, sha) => {
          const worktree = await worktreesFor(repo.path).checkout({
            issueKey: roundKey,
            title: `project qa ${roundKey}`,
            suffix: "project",
            branch,
            sha,
          });
          return worktree.path;
        },
        remove: async (path, repo) => {
          await worktreesFor(repo.path).remove(path, { force: true });
        },
      },
    });
  }
  const idle = createIdleWatchdog({
    now: () => clock.now(),
    running: () => !pausedNow && !restarting && s0?.selfUpdate?.state !== "pending",
    busy: (parent) => {
      const ids = new Set([parent.id, ...(parent.childIds ?? [])]);
      if (s0?.inFlight.some((run) => ids.has(run.issueId))) return true;
      const keys = Object.keys(s0?.pendingQa ?? {});
      if (keys.some((id) => ids.has(id))) return true;
      if (Object.keys(s0?.pendingReview ?? {}).some((id) => ids.has(id))) return true;
      if (Object.keys(s0?.pendingReviewSettle ?? {}).some((id) => ids.has(id))) return true;
      if (Object.keys(s0?.pendingRequeue ?? {}).some((id) => ids.has(id))) return true;
      return [...ids].some((id) => live.has(id));
    },
    reasonFor: (parent) => {
      const keys = [parent.key, ...(parent.childKeys ?? [])];
      const found = recentLogs.findLast((entry) => keys.some((key) => entry.line.includes(key)));
      return found?.line;
    },
    notify: (notice) => notifier.notify(notice),
    log,
  });
  // The state the current tick reads; the idle check uses the newest one.
  let s0: LoopState | undefined;
  // D-022, D-091: grill notes, terms and drafts go to the Project vault when a Project lists the repo.
  const vaultDir = workspaceVaultDir(repoDir, options.projectDir);
  const decisions = options.decisions ?? createFileDecisionSink(vaultDir);
  const loadContext =
    options.context ??
    (() => loadGrillContext(repoDir, { skillsDir: options.skillsDir, vaultDir }));
  const pid = options.pid ?? process.pid;
  /** An explicit interval keeps a fixed schedule (tests). Default: busy 30 s, idle 120 s. */
  const fixedIntervalMs = options.intervalMs;
  const idleIntervalMs = DEFAULT_IDLE_LOOP_INTERVAL_MS;
  /** The next time the timer may run a tick; between them it only wakes and returns. */
  let nextDue = 0;
  const watchMs = options.pauseWatchMs ?? DEFAULT_PAUSE_WATCH_MS;
  const { globalDir } = options;
  const ship = options.ship ?? shipPart;
  /** The run env that carries the run's excludes file, by sub-issue id (MET-109). */
  const runEnvs = new Map<string, Record<string, string>>();
  /** The sub-issue title, by id, for the commit and PR titles. */
  const runTitles = new Map<string, string>();
  /** The part's Files list per run, for the scope check at ship time (MET-289). */
  const runFiles = new Map<string, string[]>();
  /** The part body's level per run, for the junior-to-senior retry (MET-1075). */
  const runPartLevels = new Map<string, AgentLevel>();
  /** Each part run's Done-when items, for the ship step's evidence check (D-066). */
  const runDoneWhen = new Map<string, string[]>();
  /** Each part run's last shipped Evidence section, so the same one is not posted again. */
  const runLastEvidence = new Map<string, string>();
  /** The parent issue id per sub-issue id, for the token sum (D-040). */
  const runParents = new Map<string, string>();
  /** The absolute repo each part run works in (MET-454, D-097), for ship and sessions. */
  const runRepos = new Map<string, string>();
  /** The parent's size as the dispatch last read it, for the UI's budget meter (MET-330). */
  const parentSizes = new Map<string, Issue["size"]>();
  /** In-memory status belongs to the latest run started by each teammate. */
  const failed = new Map<string, { issueKey: string; at: string }>();
  const latestRun = new Map<string, symbol>();
  const partFailure = new WeakMap<InFlightRun, (status: RunResult["status"]) => void>();

  function trackFailure(agent: string, issueKey: string) {
    const token = Symbol();
    latestRun.set(agent, token);
    failed.delete(agent);
    return (status: RunResult["status"]) => {
      if (latestRun.get(agent) !== token) return;
      if (status === "error" || status === "timeout") {
        failed.set(agent, { issueKey, at: clock.now().toISOString() });
      }
    };
  }
  /** The harness a part run started on, so its session is stored with the right one (MET-156). */
  const runHarnesses = new Map<string, HarnessId>();
  /** The source a part run started on, so its settlement never moves work on a new source. */
  const runSources = new Map<string, LoopLinear>();
  const memory: AgentMemory | undefined =
    globalDir === undefined
      ? undefined
      : { workspaceVault: vaultDir, globalVault: join(globalDir, "vault") };

  function projectIdle(s: LoopState): boolean {
    if (live.size > 0 || coordinatorRuns.size > 0 || dispatching) return false;
    if (lastTickDispatched > 0) return false;
    const pending = (value: Record<string, unknown> | undefined): boolean =>
      value !== undefined && Object.keys(value).length > 0;
    if (pending(s.pendingQa)) return false;
    if (pending(s.pendingReview)) return false;
    if (pending(s.pendingReviewSettle)) return false;
    if (pending(s.pendingRequeue)) return false;
    return true;
  }

  /** Adds one run's tokens to its parent's sum and logs the one-line usage report (D-040). */
  function recordUsage(
    s: LoopState,
    parentId: string | undefined,
    key: string,
    agent: string,
    tokens: TokenUsage,
    turns?: number,
    usageUnknown?: boolean,
  ): void {
    const role = metricsRoleOf(config.agents[agent]?.role, config.roles);
    if (role !== undefined) {
      // runParents is in memory only: without it, the saved links resolve the run's key.
      metrics?.record({
        type: "run",
        ...(parentId !== undefined ? { parentId } : { ref: key }),
        role,
        agent,
        ...(usageUnknown === true ? {} : { tokens: tokenSumOf(tokens) }),
      });
    }
    if (usageUnknown === true) {
      // A killed Codex run sends no usage event: count nothing and say so (MET-188, D-043).
      const unknown = `${key}: ${agent} usage unknown`;
      log(turns === undefined ? unknown : `${unknown} in ${turns} turns`);
      return;
    }
    const sum = tokenSumOf(tokens);
    if (parentId !== undefined) {
      const previous = s.usage?.[parentId] ?? { input: 0, cached: 0, output: 0 };
      s.usage ??= {};
      s.usage[parentId] = addSums(previous, sum);
    }
    const line = `${key}: ${agent} used ${sum.input} input, ${sum.cached} cached, ${sum.output} output tokens`;
    log(turns === undefined ? line : `${line} in ${turns} turns`);
  }

  /** Tokens of a parent since its last budget escalation. */
  function usageSince(s: LoopState, parentId: string): TokenSum {
    const total = s.usage?.[parentId] ?? { input: 0, cached: 0, output: 0 };
    const base = s.usageBaseline?.[parentId];
    if (base === undefined) return total;
    return subtractSums(total, { input: base.input, cached: base.cached, output: base.output });
  }

  /** Syncs the harness files into a run's worktree; returns the run's env. Throws on failure. */
  async function prepareWorktree(
    worktree: string,
    runId: string,
    agent: ResolvedAgentConfig,
    repo: string = repoDir,
    planMarkdown?: string,
  ): Promise<Record<string, string> | undefined> {
    if (globalDir === undefined) return undefined;
    try {
      return (
        await syncWorktree({
          repoDir: repo,
          globalDir,
          worktree,
          runId,
          agent,
          ...(options.projectDir ? { projectDir: options.projectDir } : {}),
          ...(planMarkdown === undefined ? {} : { planMarkdown }),
        })
      ).env;
    } catch (error) {
      throw new Error(`harnessd sync into the worktree failed: ${message(error)}`);
    }
  }

  let state: LoopState | undefined;

  /** The pinned workflow of one parent: its pin, else version 1 (MET-1078). */
  async function workflowFor(parentId: string | undefined): Promise<ResolvedWorkflow> {
    const version =
      parentId !== undefined
        ? (state?.workflowPins?.[parentId]?.version ?? DEFAULT_WORKFLOW_VERSION)
        : DEFAULT_WORKFLOW_VERSION;
    if (version === DEFAULT_WORKFLOW_VERSION) {
      return resolveWorkflow(DEFAULT_WORKFLOW, { version });
    }
    let stages: readonly WorkflowStage[] | undefined;
    try {
      stages = (await workflowStore.getVersion(version))?.stages;
    } catch (error) {
      log(`${parentId ?? "parent"}: could not read workflow version ${version}: ${message(error)}`);
    }
    return resolveWorkflow(stages ?? DEFAULT_WORKFLOW, { version });
  }

  /** The scope policy of a resolved workflow, for effectiveScope (MET-1078). */
  function scopeWorkflowOf(wf: ResolvedWorkflow): ScopeWorkflow {
    return {
      hasReview: wf.hasReview,
      reviewWhen: wf.reviewWhen,
      hasQa: wf.hasQa,
      qaWhen: wf.qaWhen,
    };
  }

  /** The parent that holds a part, from the in-memory link or the split records. */
  function parentIdForPart(partId: string | undefined): string | undefined {
    if (partId === undefined) return undefined;
    const fromRun = runParents.get(partId);
    if (fromRun !== undefined) return fromRun;
    for (const [parentId, record] of Object.entries(state?.splits ?? {})) {
      if (record.parts.includes(partId)) return parentId;
    }
    return undefined;
  }

  /** The split record that owns a run issue: its own for an issue built on itself (D-110), else its Linear parent's. */
  function ownerIdOf(issue: { id: string; parentId?: string | undefined }): string | undefined {
    return state?.splits?.[issue.id]?.self === true ? issue.id : issue.parentId;
  }

  /** True for a QA run on an issue built on itself: QA as a stage (D-110). */
  function isStageQa(s: LoopState, entry: Pick<InFlightRun, "issueId" | "role">): boolean {
    return kindOf(entry.role, config.roles) === "qa" && s.splits?.[entry.issueId]?.self === true;
  }
  /** The global hold store's record once loaded (D-092). Unset: loop.json `limits` holds them. */
  let globalHolds: Holds | undefined;
  let ready: Promise<LoopState> | undefined;
  let ticking: Promise<TickReport> | undefined;
  let timer: unknown;
  let saving: Promise<void> = Promise.resolve();
  /** Runs started by this process, by sub-issue id. */
  const live = new Map<string, LiveRun>();
  /**
   * Issue ids whose Ready move a finishing run is still writing (MET-267). The tick retry must
   * not touch their intent: the finishing run owns it until its move settles.
   */
  const writingReady = new Set<string>();
  /**
   * Issue ids whose re-queue intent a failed save left in memory only (MET-267). The retry
   * saves it again before it may write Ready, so a write never runs ahead of persistence.
   */
  const unsavedReady = new Set<string>();
  /** Grill and plan runs in flight; a pause cancels them too. */
  const coordinatorRuns = new Set<AdapterRun>();
  let dispatching = false;
  const studioPlans = new Map<string, StudioRun>();
  const studioStops = new Map<string, StudioStop>();
  const studioRoles = new Map<string, SubIssueRole>();

  function recordStudioStop(parentId: string, stop: StudioStop): void {
    metrics?.record({ type: "studio-stop", parentId, stop, at: clock.now().toISOString() });
  }
  /**
   * The coordinator-role runs in flight, by run, with what they do (MET-315): the source
   * of the live state's `working` line. A reviewer run or a chat turn is not one.
   */
  const coordinatorWork = new Map<
    AdapterRun,
    { kind: "grilling" | "planning" | "deciding a review" | "triaging"; issueKey: string }
  >();
  /** The last known pause flag. */
  let pausedNow = false;
  /** A failed self-update pause write needs an explicit resume. */
  let pauseInMemory = false;
  let watch: unknown;
  let checking = false;
  /** A self-update check to run on the next unpaused tick. The first one is the start check. */
  let checkWanted: { trigger?: SelfUpdateTrigger } | undefined = {};
  /** True once a tick saw the pause flag; the first tick after it checks again. */
  let pausedSeen = false;
  /** True from the tick's first Linear read to its end, for the live state (MET-315). */
  let pollingNow = false;
  /** The interval kind of the running tick, for the per-tick Linear metric (D-094). */
  let intervalKind: "busy" | "idle" = "busy";
  /** True once the loop logged that the gate is closed; the next clean tick logs the end. */
  let limitedLogged = false;
  /** The previous tick's dispatch count, part of the idle test (D-094). */
  let lastTickDispatched = 0;
  /** applyUpdate built the new version and the restart is under way: dispatch nothing. */
  let restarting = false;

  /** Follows a run's events: its latest action and token use, and the UI's log. */
  function follow(l: LiveRun, run: AdapterRun): void {
    void (async () => {
      const seenToolIds = new Set<string>();
      for await (const event of run.events) {
        if (event.type === "tool") {
          if (event.id !== undefined) {
            if (seenToolIds.has(event.id)) continue;
            seenToolIds.add(event.id);
          }
          const action = oneLine(`${event.name} ${event.summary}`);
          if (l.lastAction !== action) {
            l.lastAction = action;
            options.onChange?.();
          }
        } else if (event.type === "text") {
          const action = oneLine(event.text).slice(0, 200);
          if (l.lastAction !== action) {
            l.lastAction = action;
            options.onChange?.();
          }
        } else if (event.type === "usage") {
          const tokens = event.tokens.input + event.tokens.output;
          if (l.tokens !== tokens) {
            l.tokens = tokens;
            options.onChange?.();
          }
        }
        options.onAgentEvent?.({ issueKey: l.key, agent: l.entry.agent }, event);
      }
    })().catch((error) => log(`${l.key}: could not read run events: ${message(error)}`));
  }

  function init(): Promise<LoopState> {
    if (ready !== undefined) return ready;
    const starting = (async () => {
      try {
        await worktrees.recover();
      } catch (error) {
        log(`worktree recovery failed: ${message(error)}`);
      }
      state = await store.load();
      if (options.holds !== undefined) {
        globalHolds = await options.holds.load();
        // D-092: the first start moves loop.json holds into holds.json; after that the key
        // stays empty and is ignored.
        if (Object.keys(state.limits).length > 0) {
          await options.holds.adopt(state.limits);
          state.limits = {};
          await save();
        }
      }
      const u = state.selfUpdate;
      if (u?.state === "applying") {
        if (options.selfUpdate?.updater.runningCommit === u.to) {
          u.state = "done";
          log(`self-update: ${shortSha(u.from)} -> ${shortSha(u.to)}`);
        } else {
          // The previous process may have stopped before it installed the target build.
          u.state = "pending";
        }
        u.at = clock.now().toISOString();
        await save();
        options.onChange?.();
      }
      return state;
    })();
    ready = starting;
    // A failed start, such as a holds.json read error, is not cached: the next call retries.
    starting.catch(() => {
      if (ready === starting) ready = undefined;
    });
    return starting;
  }

  /** Saves are chained so a slow write never lands after a newer one. */
  function save(): Promise<void> {
    return saveOrFail().catch((error) => log(`could not save loop state: ${message(error)}`));
  }

  /** True once the first-start hold import finished (D-092); no import given is done. */
  let importDone = options.importHolds === undefined;
  /** The import's last error, so a retry that fails the same way logs once. */
  let importError: string | undefined;

  /** Runs the first-start hold import until it succeeds (D-092). False: dispatch nothing. */
  async function holdsImported(): Promise<boolean> {
    if (importDone) return true;
    // A tick and a hold route may ask at once: they share one import run.
    importing ??= (async () => {
      try {
        await options.importHolds?.();
        importDone = true;
        importError = undefined;
        return true;
      } catch (error) {
        const text = message(error);
        if (importError !== text) {
          importError = text;
          log(`could not import the loop.json holds, dispatching nothing: ${text}`);
        }
        return false;
      } finally {
        importing = undefined;
      }
    })();
    return importing;
  }
  let importing: Promise<boolean> | undefined;

  /** The harness holds: the global store's record (D-092), else this loop's loop.json. */
  function holdMap(): Holds {
    return globalHolds ?? state?.limits ?? {};
  }

  /** Saves the holds where they live: holds.json with a global store, else loop.json. */
  function saveHolds(): Promise<void> {
    if (options.holds === undefined || globalHolds === undefined) return save();
    return options.holds
      .save()
      .catch((error) => log(`could not save holds.json: ${message(error)}`));
  }

  /** A save a caller must know succeeded, such as before a Linear write (MET-232). */
  function saveRequired(): Promise<void> {
    return saveOrFail();
  }

  function saveOrFail(): Promise<void> {
    const snapshot = structuredClone(state);
    if (snapshot === undefined) return saving;
    saving = saving.catch(() => undefined).then(() => store.save(snapshot));
    return saving;
  }

  async function safely(what: string, fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (error) {
      log(`could not ${what}: ${message(error)}`);
      return false;
    }
  }

  /**
   * Every move to Needs input goes through this recorder (MET-440): it moves the issue, then
   * writes its loop.json record. A failed move throws and records nothing.
   */
  const toNeedsInput = needsInputRecorder({
    moveTo: (id, to) => linear.moveTo(id, to),
    state: () => state,
    now: () => clock.now(),
    env: { ...process.env, ...options.env },
  });

  // --- usage limits (MET-70) ---------------------------------------------

  /** Records what a run's end says about its harness: a limit starts a hold, ok clears the backoff. */
  function noteRun(harness: HarnessId, result: RunResult, key?: string): void {
    const s = state;
    if (s === undefined) return;
    const prev = holdMap()[harness];
    if (result.status === "limited" && result.limitMessage !== undefined) {
      log(limitMessageLine(key ?? "run", harness, result.limitMessage, options.env ?? process.env));
    }
    if (result.status === "limited") {
      const now = clock.now();
      const next = afterLimited(prev, result.resetAt, now);
      holdMap()[harness] = next;
      if (!isHeld(prev, now)) {
        // A hold that expired but was not released yet ends here, at its own end.
        if (prev !== undefined && prev.endedAt === undefined) {
          options.onHold?.({ harness, kind: "end", at: prev.until, since: prev.since });
        }
        options.onHold?.({ harness, kind: "start", at: next.since });
      }
      // Once per hold; again only when a new reset time moves its end.
      if (!isHeld(prev, now) || prev?.until !== next.until) {
        const fromReset =
          result.resetAt !== undefined && Date.parse(result.resetAt) === Date.parse(next.until);
        log(limitHoldLine(harness, next.until, !fromReset));
      }
    } else if (result.status === "ok" && prev !== undefined) {
      const next = afterOk(prev, clock.now());
      if (next === undefined) delete holdMap()[harness];
      else holdMap()[harness] = next;
    }
    // A hold starts, moves or clears, so the agents and loop views change (D-034).
    if (result.status === "limited" || prev !== undefined) {
      if (globalHolds !== undefined) void saveHolds();
      options.onChange?.();
    }
    // D-078: one read right after a limited run, not throttled. Its answer moves or ends the hold.
    if (result.status === "limited") readLimit(harness);
  }

  // --- live limit reads (MET-353, D-078) ------------------------------------

  /** When the loop last started a read of each harness. In memory: a restart reads at once. */
  const lastLimitRead = new Map<HarnessId, number>();

  /** Starts a read; its answer comes back through `applyLimitRead`. */
  function readLimit(harness: HarnessId): Promise<unknown> | undefined {
    const reader = options.limits;
    if (reader === undefined || !reader.has(harness)) return undefined;
    lastLimitRead.set(harness, clock.now().getTime());
    return reader.read(harness);
  }

  /** Reads each held harness whose last read is 5 minutes old or more. No hold, no read. */
  async function readHeldLimits(): Promise<void> {
    const now = clock.now();
    const due = (Object.entries(holdMap()) as Array<[HarnessId, HarnessHold]>).filter(
      ([harness, hold]) => {
        if (!isHeld(hold, now)) return false;
        const last = lastLimitRead.get(harness);
        return last === undefined || now.getTime() - last >= LIMIT_READ_EVERY_MS;
      },
    );
    await Promise.all(due.map(([harness]) => readLimit(harness)));
  }

  /**
   * A finished read, from the loop, the status check or Settings (D-078). Room ends an active
   * hold at once; a reached limit sets its end to the reset time; anything else leaves it.
   */
  function applyLimitRead(harness: HarnessId, read: LimitRead): void {
    lastLimitRead.set(harness, Math.max(lastLimitRead.get(harness) ?? 0, clock.now().getTime()));
    const s = state;
    if (s === undefined) return;
    const now = clock.now();
    const prev = holdMap()[harness];
    const out = afterRead(prev, classifyLimit(read), now);
    if (out.kind === "same") return;
    if (out.kind === "ended") {
      void releaseHold(s, harness, out.prev, now.toISOString(), limitRoomLine(harness), now);
      return;
    }
    holdMap()[harness] = out.hold;
    log(limitHoldLine(harness, out.hold.until));
    void saveHolds();
    options.onChange?.();
  }

  /**
   * The one release path (MET-399, D-078): an expired hold, a read with room, a probe that
   * passed and the owner's end all come here. A hold with a backoff stays, marked ended
   * (D-034). Each usage-limit switch away from the harness goes, so the next dispatch starts
   * on the agent's main harness again (D-048); other switch reasons stay. `at` is when the
   * hold ended, for the daily summary (MET-82).
   */
  function releaseHold(
    s: LoopState,
    harness: HarnessId,
    prev: HarnessHold,
    at: string,
    line: string,
    now: Date = clock.now(),
    expected: HarnessHold = prev,
  ): Promise<void> {
    // A caller that captured the hold before an await must not release a newer one. The
    // owner may have ended it, or another limited run may have started a new hold (R1).
    if (holdMap()[harness] !== expected) return Promise.resolve();
    const kept = keptAfterEnd(prev, now);
    if (kept === undefined) delete holdMap()[harness];
    else holdMap()[harness] = kept;
    clearLimitSwitches(s, harness);
    // Every other Project's loop clears its own usage-limit switches too (D-092).
    options.holds?.released(harness);
    options.onHold?.({ harness, kind: "end", at, since: prev.since });
    log(line);
    const saved = globalHolds === undefined ? save() : Promise.all([save(), saveHolds()]);
    options.onChange?.();
    return saved.then(() => undefined);
  }

  /** Drops each usage-limit switch away from `harness`; other switch reasons stay (D-048). */
  function clearLimitSwitches(s: LoopState, harness: HarnessId): boolean {
    let cleared = false;
    for (const [issueId, record] of Object.entries(s.harnessSwitch ?? {})) {
      if (record.from === harness && record.reason === USAGE_LIMIT_SWITCH) {
        delete s.harnessSwitch?.[issueId];
        cleared = true;
      }
    }
    return cleared;
  }

  /** A hold another Project's loop released: clear this loop's switches from it (D-092). */
  function onReleased(harness: HarnessId): void {
    const s = state;
    if (s === undefined || !clearLimitSwitches(s, harness)) return;
    void save();
    options.onChange?.();
  }
  let stopReleases = options.holds?.onRelease(onReleased);

  /**
   * The owner ends a hold in force (MET-399). No hold: nothing is written, logged or sent.
   * Until every Project's legacy holds are in the global store it acts on nothing and throws
   * {@link HoldImportPendingError} (D-092).
   */
  async function endHold(harness: HarnessId): Promise<HoldEndAnswer> {
    if (!(await holdsImported())) throw new HoldImportPendingError(importError);
    const s = await init();
    const now = clock.now();
    const prev = holdMap()[harness];
    if (prev === undefined || !isHeld(prev, now)) {
      return { harness, ended: false, reason: "no_hold" };
    }
    const endedAt = now.toISOString();
    await releaseHold(
      s,
      harness,
      prev,
      endedAt,
      `${harnessName(harness)} hold ended by the owner`,
      now,
    );
    return { harness, ended: true, hold: null, endedAt };
  }

  // --- the Recheck probe (MET-399, D-078) ------------------------------------

  /** One probe in flight per harness: a second Recheck press joins it. */
  const probes = new Map<HarnessId, Promise<HoldProbe>>();

  /**
   * One tiny run on a held harness with no limit read (MET-399). It never runs on an unheld
   * harness. It counts no attempt, no switch and no parent usage.
   */
  function probeHold(harness: HarnessId): Promise<HoldProbe> {
    const running = probes.get(harness);
    if (running !== undefined) return running;
    const next = runProbe(harness).finally(() => probes.delete(harness));
    probes.set(harness, next);
    return next;
  }

  /** The harness default model: [harnesses.<id>] model, then the first agent's, then the CLI's. */
  function probeModel(harness: HarnessId): string | undefined {
    const own = config.harnesses[harness]?.model;
    if (own !== undefined && own !== "") return own;
    for (const agent of Object.values(config.agents)) {
      if (agent.harness === harness && agent.model !== undefined && agent.model !== "") {
        return agent.model;
      }
    }
    return undefined;
  }

  async function runProbe(harness: HarnessId): Promise<HoldProbe> {
    // D-092: a probe acts on the global store, so it waits for the legacy hold import too.
    if (!(await holdsImported())) {
      return { kind: "failed", reason: importPendingReason(importError) };
    }
    const s = await init();
    const captured = holdMap()[harness];
    if (captured === undefined || !isHeld(captured, clock.now())) return { kind: "not_held" };
    const adapter = options.adapters[harness];
    if (adapter === undefined) {
      return { kind: "failed", reason: `harnessd has no ${harnessName(harness)} adapter` };
    }
    const model = probeModel(harness);
    const task: Task = {
      id: `probe-${harness}`,
      title: `${harnessName(harness)} probe`,
      prompt: PROBE_PROMPT,
      budgetMs: PROBE_BUDGET_MS,
      // D-059: the read-only deny config. A fresh empty folder: no repo, no synced files.
      readOnly: true,
      ...(model === undefined ? {} : { model }),
    };
    const cwd = mkdtempSync(join(tmpdir(), "harnessd-probe-"));
    let result: RunResult;
    try {
      result = await adapter.start(task, cwd).result;
    } catch {
      // Never forward the provider's own text: it can echo a credential (R3).
      return { kind: "failed", reason: "harness error" };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    const sum = tokenSumOf(result.tokens);
    log(
      `${harnessName(harness)} probe: used ${sum.input} input, ${sum.cached} cached, ${sum.output} output tokens`,
    );
    const now = clock.now();
    const prev = holdMap()[harness];
    // The owner may have ended this hold and a new limit may have started another while the
    // probe ran. Drop the stale result; the newer hold stays (R1).
    if (prev === undefined || prev !== captured || !isHeld(prev, now)) {
      return { kind: "not_held" };
    }
    if (result.status === "ok") {
      const endedAt = now.toISOString();
      await releaseHold(
        s,
        harness,
        prev,
        endedAt,
        `${harnessName(harness)} probe passed, hold ended`,
        now,
        captured,
      );
      return { kind: "ended", endedAt };
    }
    if (result.status === "limited") {
      const reset = result.resetAt === undefined ? Number.NaN : Date.parse(result.resetAt);
      if (reset > now.getTime() && reset !== Date.parse(prev.until)) {
        const hold: HarnessHold = { ...prev, until: new Date(reset).toISOString() };
        holdMap()[harness] = hold;
        log(limitHoldLine(harness, hold.until));
        void saveHolds();
        options.onChange?.();
        return { kind: "held", until: hold.until };
      }
      // No new reset time: the end stays, with no extra doubling (D-034).
      log(limitHoldLine(harness, prev.until));
      return { kind: "held", until: prev.until };
    }
    return { kind: "failed", reason: probeFailure(result) };
  }
  let stopListening = options.limits?.onRead(applyLimitRead);

  /** True while a limit holds the harness: nothing starts on it. */
  function held(harness: HarnessId): boolean {
    return isHeld(holdMap()[harness], clock.now());
  }

  /** The hold can start while a task is being prepared. Check at the adapter boundary. */
  function deferWhileHeld(harness: HarnessId): AdapterRun | undefined {
    if (!held(harness)) return undefined;
    const result: RunResult = {
      status: "limited",
      exitCode: null,
      durationMs: 0,
      tokens: emptyTokenUsage(),
      error: "harness is on hold",
    };
    return {
      result: Promise.resolve(result),
      events: (async function* () {
        yield { type: "end" as const, result };
      })(),
      async cancel() {},
    };
  }

  /** The status-engine answer for one harness, from the checks the loop holds (D-048). */
  function harnessCheckOk(harness: HarnessId, suffix: "cli" | "auth"): boolean {
    const checks = options.harnessChecks?.() ?? [];
    const check = checks.find((c) => c.id === `harness.${harness}.${suffix}`);
    return check === undefined || (check.state !== "fail" && check.state !== "missing");
  }

  /** Harnesses that failed sign-in at run time, per issue id (D-048). In memory only. */
  const authFailed = new Map<string, Set<HarnessId>>();

  /** True when an earlier run of this issue ended with reason `auth` on the harness. */
  function failedAuth(issueId: string, harness: HarnessId): boolean {
    return authFailed.get(issueId)?.has(harness) === true;
  }

  /** What the loop knows about each harness now. It runs no check per tick. */
  function availability(issueId: string): HarnessAvailability {
    return {
      held,
      hasAdapter: (h) => adapters[h] !== undefined,
      installed: (h) => harnessCheckOk(h, "cli"),
      signedIn: (h) => harnessCheckOk(h, "auth") && !failedAuth(issueId, h),
    };
  }

  /** The harnesses a run of this issue may use now, in order (D-048). */
  function orderFor(issueId: string, main: ResolvedAgentConfig): ResolvedAgentConfig[] {
    return harnessForRun(main, availability(issueId));
  }

  /**
   * How many harnesses could run this issue, ignoring a sign-in failure on this issue itself
   * (D-068): the harness streak, not the sign-in record, bounds the free retries.
   */
  function harnessCount(issueId: string, main: ResolvedAgentConfig): number {
    return harnessForRun(main, {
      ...availability(issueId),
      signedIn: (h) => harnessCheckOk(h, "auth"),
    }).length;
  }

  /** The one log line a first run on another harness writes (D-048). */
  function switchLine(
    key: string,
    main: ResolvedAgentConfig,
    chosen: ResolvedAgentConfig,
    record: HarnessSwitch | undefined,
    why: string | undefined,
  ): string | undefined {
    if (chosen.harness === main.harness) return undefined;
    if (record !== undefined) {
      if (record.from === chosen.harness) return undefined;
      return `${key}: ${harnessName(record.from)} ${record.reason}, retrying on ${harnessName(chosen.harness)}`;
    }
    return `${key}: ${harnessName(main.harness)} ${why ?? "is not available"}, running on ${harnessName(chosen.harness)}`;
  }

  /**
   * Where this issue's next run goes (D-048). It picks the first usable harness after the
   * harness of the last failed run, wrapping around. Undefined means no harness is left.
   */
  function chooseForRun(
    s: LoopState,
    issueId: string,
    main: ResolvedAgentConfig,
  ): {
    agent: ResolvedAgentConfig | undefined;
    skipped: Array<{ harness: HarnessId; why: HarnessSkipReason }>;
    record: HarnessSwitch | undefined;
    why: string | undefined;
  } {
    const availabilityNow = availability(issueId);
    const skipped = harnessCandidates(main)
      .map((harness) => ({ harness, why: harnessSkip(harness, availabilityNow) }))
      .filter(
        (item): item is { harness: HarnessId; why: HarnessSkipReason } => item.why !== undefined,
      );
    const order = orderFor(issueId, main);
    const record = s.harnessSwitch?.[issueId];
    const agent = pickHarness(order, record?.from);
    return { agent, skipped, record, why: harnessSkip(main.harness, availabilityNow) };
  }

  /** Logs an ignored `model:` label once per issue and label set (MET-387). */
  const modelLabelLogged = new Map<string, string>();
  function logInvalidModelLabels(
    key: string,
    issueId: string,
    invalid: Array<{ label: string; reason: string }>,
  ): void {
    if (invalid.length === 0) {
      modelLabelLogged.delete(issueId);
      return;
    }
    const text = invalid.map((i) => `${i.label} (${i.reason})`).join("; ");
    if (modelLabelLogged.get(issueId) === text) return;
    modelLabelLogged.set(issueId, text);
    for (const i of invalid) log(`${key}: model label "${i.label}" ignored (${i.reason})`);
  }

  /** Logs the no-harness line once per set of reasons for an issue (D-048). */
  const noHarness = new Map<string, string>();
  function logNoHarness(
    key: string,
    issueId: string,
    skipped: Array<{ harness: HarnessId; why: HarnessSkipReason }>,
  ): void {
    const text =
      skipped.map((s) => `${harnessName(s.harness)} ${s.why}`).join(", ") || "no harness";
    if (noHarness.get(issueId) === text) return;
    noHarness.set(issueId, text);
    log(`${key}: no harness left (${text})`);
  }

  // --- review round (MET-224, D-060, D-062) ---------------------------------

  /** The loop-side review round, built once; `live` and `noHarness` are shared by reference. */
  const reviewRound = createReviewRound({
    config,
    scopeOf,
    workflowFor: (parentId) => workflowFor(parentId),
    linear,
    github,
    githubFor: (repo) => githubFor(repo),
    worktrees,
    worktreesFor: (repo) => worktreesFor(repo),
    repoFor: (part) => repoOf(part.description),
    adapters,
    clock,
    pid,
    repoDir,
    ...(globalDir === undefined ? {} : { globalDir }),
    ...(memory === undefined ? {} : { memory }),
    log,
    notifier,
    live,
    noHarness,
    isPaused: () => pausedNow,
    save,
    saveRequired,
    chooseForRun,
    logNoHarness,
    switchLine,
    recordUsage,
    recordSwitch,
    clearSwitch,
    overTokenBudget,
    admitParents,
    tracked,
    runSlot: () => state === undefined || admitRun(state, "review"),
    follow,
    syncWatch,
    deferWhileHeld,
    noteRun,
    trackFailure,
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    escalate,
    maxTurnsFor,
    removeWithGuard,
    pauseRuns,
    // The review escalate decision's question becomes a card (MET-315, D-062): the parent
    // and the part both moved to Needs input, and the parent holds the question.
    ...(options.questions === undefined
      ? {}
      : {
          onQuestion: async (input: {
            trigger: EscalationTrigger;
            question: string;
            options: string[];
            recommendation: string;
            parentKey: string;
            parentId: string;
            movedIssueIds: string[];
          }): Promise<void> => {
            await options.questions?.record({
              source: "review",
              trigger: input.trigger,
              question: input.question,
              options: input.options,
              recommendation: input.recommendation,
              issueKey: input.parentKey,
              issueId: input.parentId,
              movedIssueIds: input.movedIssueIds,
            });
          },
        }),
    ...(metrics === undefined ? {} : { metrics }),
  });

  // --- triage (D-068) -------------------------------------------------------

  const triage = createLoopTriage({
    config,
    github,
    worktrees,
    linear,
    notifier,
    adapters,
    clock,
    repoDir,
    ...(options.runCommand ? { runCommand: options.runCommand } : {}),
    log,
    safely,
    probe: async (service) =>
      service === "linear" ? await linear.probe() : await github.defaultBranch(),
    harnessCount,
    chooseForRun,
    recordUsage,
    recordSwitch,
    tracked,
    escalate,
    needsInput: toNeedsInput,
    outcomeFor,
  });

  /** Remembers why this issue's next run must use the next harness (D-048). */
  function recordSwitch(s: LoopState, issueId: string, from: HarnessId, reason: string): void {
    metrics?.record({ type: "switch", ref: runParents.get(issueId) ?? issueId, reason });
    s.harnessSwitch ??= {};
    // Harness failures in a row: a stall counts no attempt while another harness can retry (D-068).
    const tries = (s.harnessSwitch[issueId]?.tries ?? 0) + 1;
    s.harnessSwitch[issueId] = { from, reason, at: clock.now().toISOString(), tries };
    if (reason === "is not signed in") {
      const failed = authFailed.get(issueId) ?? new Set<HarnessId>();
      failed.add(from);
      authFailed.set(issueId, failed);
    }
  }

  /** Forgets the switch on an ok run, at Needs input and at Done (D-048). */
  function clearSwitch(issueId: string): void {
    if (state?.harnessSwitch !== undefined) delete state.harnessSwitch[issueId];
    authFailed.delete(issueId);
    noHarness.delete(issueId);
  }

  /** Ends the holds whose time has come, with one log line each. */
  async function releaseHolds(s: LoopState): Promise<void> {
    // releaseHold awaits its save. Never act on the snapshot a previous iteration read: the
    // owner or a limited run may have replaced that hold meanwhile (R1). Re-read each one.
    for (const harness of Object.keys(holdMap()) as HarnessId[]) {
      const now = clock.now();
      const hold = holdMap()[harness];
      if (hold === undefined) continue;
      const released = releaseExpired(hold, now);
      if (!released.ended) continue;
      const end = Math.min(Date.parse(hold.until), now.getTime());
      await releaseHold(
        s,
        harness,
        hold,
        new Date(end).toISOString(),
        limitAvailableLine(harness),
        now,
        hold,
      );
    }
  }

  // --- re-queue -----------------------------------------------------------

  /** Re-queues entries with no live run, including stopped runs whose Ready move failed. */
  async function requeue(s: LoopState, report: TickReport): Promise<void> {
    let changed = false;
    for (const entry of [...s.inFlight]) {
      if (live.has(entry.issueId)) continue;
      const stageQa = isStageQa(s, entry);
      if (
        entry.pausedAt !== undefined &&
        kindOf(entry.role, config.roles) !== "reviewer" &&
        !stageQa
      ) {
        if (s.pendingRequeue?.[entry.issueId] !== undefined) {
          // A pause stamped a finishing run whose Ready intent was already saved. Keep the
          // worktree, but leave the Ready move to the guarded retry, so a human move made
          // before the restart is never undone (MET-267).
          await keepInterrupted(s, entry);
          s.inFlight = s.inFlight.filter((e) => e !== entry);
          changed = true;
          continue;
        }
        if (await requeueStopped(s, entry)) report.requeued.push(entry.issueKey);
        continue;
      }
      if (entry.worktree !== "") {
        // A QA or review checkout is never kept: a crash re-queue removes it without the guard.
        await removeWithGuard(s, entry, entry.worktree, {
          force: ["qa", "reviewer"].includes(kindOf(entry.role, config.roles) ?? ""),
        });
      }
      if (kindOf(entry.role, config.roles) === "reviewer" || stageQa) {
        // The part stays In Review: the next tick starts the review or stage QA again (MET-224, D-110).
        s.inFlight = s.inFlight.filter((e) => e !== entry);
        changed = true;
        log(
          stageQa
            ? `${entry.issueKey}: interrupted QA dropped, it runs again`
            : `${entry.issueKey}: interrupted review dropped`,
        );
        continue;
      }
      if (s.pendingRequeue?.[entry.issueId] !== undefined) {
        // A crash between saving the Ready intent and finishing the move left both records.
        // Drop the run and let the guarded retry read Linear, so a human move made before the
        // restart is never undone (MET-267).
        s.inFlight = s.inFlight.filter((e) => e !== entry);
        changed = true;
        continue;
      }
      const moved = await safely(`re-queue ${entry.issueKey}`, () =>
        linear.moveTo(entry.issueId, "Ready"),
      );
      if (!moved) continue;
      s.inFlight = s.inFlight.filter((e) => e !== entry);
      report.requeued.push(entry.issueKey);
      changed = true;
      log(`${entry.issueKey}: interrupted run re-queued`);
    }
    if (changed || report.requeued.length > 0) await save();
  }

  // --- state repair -------------------------------------------------------

  /**
   * Retries the Ready moves a network error blocked (MET-267, D-058). It runs before dispatch
   * on each tick. A move a finishing run is still writing is left to that run. An issue in
   * flight again or in a state a human or automation set to anything but In Progress loses its
   * entry without a move, so a human move is never fought. An intent whose first save failed is
   * saved again before any write. A network error keeps the entry for the next tick; any other
   * read error drops it, as the sweep does.
   */
  async function retryPendingRequeue(s: LoopState): Promise<void> {
    const records = s.pendingRequeue;
    if (records === undefined) return;
    for (const [id, record] of Object.entries(records)) {
      // The finishing run still owns this intent; it clears it or leaves it for the next tick.
      if (writingReady.has(id)) continue;
      if (s.inFlight.some((entry) => entry.issueId === id) || live.has(id)) {
        delete records[id];
        unsavedReady.delete(id);
        await save();
        continue;
      }
      if (unsavedReady.has(id)) {
        try {
          await saveRequired();
        } catch (error) {
          log(`${record.key}: could not save its re-queue intent: ${message(error)}`);
          continue;
        }
        unsavedReady.delete(id);
      }
      let issue: Issue;
      try {
        issue = await linear.getIssue(id);
      } catch (error) {
        log(`${record.key}: could not read it for the re-queue retry: ${message(error)}`);
        if (isNetworkError(error)) continue;
        delete records[id];
        unsavedReady.delete(id);
        await save();
        continue;
      }
      if (issue.state.toLowerCase() !== "in progress") {
        delete records[id];
        unsavedReady.delete(id);
        await save();
        continue;
      }
      const moved = await safely(`re-queue ${record.key}`, () => linear.moveTo(id, "Ready"));
      if (!moved) continue;
      delete records[id];
      unsavedReady.delete(id);
      log(`${record.key}: re-queue retried, back to Ready`);
      await save();
    }
    // A finishing run may have cleared this captured map and a later one may have created a
    // replacement while we awaited a save; only drop the map we still own (MET-267).
    if (Object.keys(records).length === 0 && s.pendingRequeue === records) {
      delete s.pendingRequeue;
      await save();
    }
  }

  /**
   * The idle watchdog (D-095): a split parent with no run, no pending record and no state
   * change on it or its children for 30 minutes gets one chat message. A Needs-input parent
   * is excluded: its message already went out when it escalated.
   */
  async function checkIdleParents(s: LoopState): Promise<void> {
    if (pausedNow || restarting || s.selfUpdate?.state === "pending") return;
    const parents: IdleParent[] = [];
    for (const [id, record] of Object.entries(s.splits ?? {})) {
      let parent: Issue;
      try {
        parent = await linear.getIssue(id);
      } catch {
        continue;
      }
      const childIds = [...record.parts, ...(record.qa === undefined ? [] : [record.qa])];
      const children: Issue[] = [];
      let failed = false;
      for (const childId of childIds) {
        try {
          children.push(await linear.getIssue(childId));
        } catch {
          failed = true;
          break;
        }
      }
      if (failed) continue;
      parents.push({
        id,
        key: parent.key,
        url: parent.url,
        state: parent.state.toLowerCase(),
        childStates: children.map((child) => child.state.toLowerCase()),
        childIds: children.map((child) => child.id),
        childKeys: children.map((child) => child.key),
      });
    }
    await idle.check(parents);
  }

  /**
   * Closes the QA sub-issue and the parent of a split whose parts were all human-merged before
   * QA ran (MET-421). `finish()` in merge.ts only runs for a `merges` entry, and QA dispatch
   * keeps only parts In Review, so such a parent otherwise waits forever and holds its
   * max_parents slot (D-050). Everything comes from the split record and Linear on each tick,
   * so a restart or a crash between writes needs no extra state. repairSplits then drops the
   * record and records the D-040 done metric on the same tick.
   */
  async function closeMergedParents(s: LoopState): Promise<void> {
    for (const [id, record] of Object.entries(s.splits ?? {})) {
      const qaId = record.qa;
      if (qaId === undefined) continue;
      let parent: Issue;
      try {
        parent = await linear.getIssue(id);
      } catch (error) {
        log(`${record.key}: could not read it for the merged-before-QA check: ${message(error)}`);
        continue;
      }
      const parentState = parent.state.toLowerCase();
      if (
        parentState !== "in progress" &&
        parentState !== "in review" &&
        parentState !== "needs input"
      )
        continue;
      // Read every recorded part by id: listChildren stops at 100, and a historical child can
      // push a recorded part off that page (MET-421, R2).
      const found: Issue[] = [];
      let readFailed = false;
      for (const partId of record.parts) {
        try {
          found.push(await linear.getIssue(partId));
        } catch (error) {
          log(
            `${record.key}: could not read part ${partId} for the merged-before-QA check: ${message(error)}`,
          );
          readFailed = true;
          break;
        }
      }
      if (readFailed) continue;
      // At least one part merged; every part is Done, or Canceled because it never got a PR.
      if (!found.some((part) => part.state.toLowerCase() === "done")) continue;
      if (
        !found.every((part) => part.state.toLowerCase() === "done" || isCanceledState(part.state))
      )
        continue;
      // A gate entry, an unsettled QA verdict or a review round still owns this parent.
      if (s.merges.some((entry) => entry.parentId === id)) continue;
      if (
        record.parts.some(
          (partId) =>
            s.pendingReview?.[partId] !== undefined ||
            s.pendingReviewSettle?.[partId] !== undefined,
        )
      )
        continue;
      let qa: Issue;
      try {
        qa = await linear.getIssue(qaId);
      } catch (error) {
        log(
          `${record.key}: could not read ${qaId} for the merged-before-QA check: ${message(error)}`,
        );
        continue;
      }
      const qaState = qa.state.toLowerCase();
      // A parent or QA in Needs input waits for a human (D-057); never fight that move.
      if (qaState === "needs input") continue;
      const qaDone = qaState === "done" || isCanceledState(qa.state);
      if (!qaDone && qaState !== "backlog" && qaState !== "ready" && qaState !== "in progress")
        continue;
      if (s.pendingQa?.[qaId] !== undefined) continue;
      if (s.inFlight.some((run) => run.issueId === qaId) || live.has(qaId)) continue;
      // Writes in order, each left to the next tick when it fails.
      if (!qaDone) {
        if (
          !(await safely(`comment on ${qa.key}`, () =>
            linear.comment(qaId, "**harnessd merge**: all parts merged before QA; no QA round."),
          ))
        )
          continue;
        if (!(await safely(`move ${qa.key} to Done`, () => linear.moveTo(qaId, "Done")))) continue;
      }
      if (
        !(await safely(`comment on ${record.key}`, () =>
          linear.comment(
            id,
            `**harnessd merge**: every part merged before QA. ${record.key} is Done.`,
          ),
        ))
      )
        continue;
      if (!(await safely(`move ${record.key} to Done`, () => linear.moveTo(id, "Done")))) continue;
      log(`${record.key}: every part merged before QA, ${qa.key} closed, Done`);
      await safely("send the resolved notice", () =>
        notifier.notify(mergedBeforeQaNotice({ parent, qaKey: qa.key })),
      );
    }
  }

  /**
   * Drops a parent's workflow pin once it leaves the loop: Done, Canceled or Backlog
   * (D-101, MET-1078). A read error keeps the pin for the next tick.
   */
  async function repairWorkflowPins(s: LoopState): Promise<void> {
    if (s.workflowPins === undefined) return;
    let changed = false;
    for (const id of Object.keys(s.workflowPins)) {
      let current: string | undefined;
      const cached = tickRead?.has(id) === true ? tickRead.get(id) : undefined;
      if (cached !== undefined) {
        current = cached.state.toLowerCase();
      } else {
        try {
          current = (await linear.getIssue(id)).state.toLowerCase();
        } catch (error) {
          log(`${id}: could not read it for the workflow pin check: ${message(error)}`);
          continue;
        }
      }
      if (current === "done" || isCanceledState(current) || current === "backlog") {
        delete s.workflowPins[id];
        changed = true;
      }
    }
    if (Object.keys(s.workflowPins).length === 0) delete s.workflowPins;
    if (changed) await save();
  }

  /**
   * Drops a split record once Linear shows the parent Done or Canceled (MET-154). The record
   * only guards splitReady against a stale read, so it must not outlive the parent. A read
   * error keeps it, and a later tick sweeps it again. Returns the terminal states it confirmed,
   * so dispatch keeps an older Ready child out even when a later parent read fails (MET-421).
   */
  async function repairSplits(s: LoopState): Promise<Map<string, string>> {
    const terminal = new Map<string, string>();
    /** Drops every hold whose earlier parent left, or whose later parent has no record (D-096). */
    const pruneHolds = (): boolean => {
      if (s.overlapHolds === undefined) return false;
      const keys = new Set(Object.values(s.splits ?? {}).map((record) => record.key));
      let dropped = false;
      for (const [laterId, hold] of Object.entries(s.overlapHolds)) {
        if (!keys.has(hold.with) || s.splits?.[laterId] === undefined) {
          delete s.overlapHolds[laterId];
          dropped = true;
        }
      }
      if (Object.keys(s.overlapHolds).length === 0) delete s.overlapHolds;
      return dropped;
    };
    /** Deletes each part plan whose parent has no split record (D-109). */
    const prunePlans = (): boolean => {
      if (s.partPlans === undefined) return false;
      let dropped = false;
      for (const [id, record] of Object.entries(s.partPlans)) {
        // A self issue keeps its stored plan when its split record is gone, so a Ready tick can
        // rebuild the record from the plan (D-110).
        if (record.parentId === id) continue;
        const parts = s.splits?.[record.parentId]?.parts;
        if (parts === undefined || !parts.includes(id)) {
          delete s.partPlans[id];
          dropped = true;
        }
      }
      if (Object.keys(s.partPlans).length === 0) delete s.partPlans;
      return dropped;
    };
    if (s.splits === undefined) {
      const droppedHolds = pruneHolds();
      const droppedPlans = prunePlans();
      if (droppedHolds || droppedPlans) await save();
      return terminal;
    }
    let changed = false;
    for (const [id, record] of Object.entries(s.splits)) {
      let issue: Issue;
      try {
        issue = await linear.getIssue(id);
      } catch (error) {
        log(`${record.key}: could not read it for the split record check: ${message(error)}`);
        continue;
      }
      const state = issue.state.toLowerCase();
      if (state === "done" || isCanceledState(state)) {
        delete s.splits[id];
        terminal.set(id, state);
        // Done ends any harness switch for the parent (D-048).
        clearSwitch(id);
        metrics?.record(
          state === "done"
            ? { type: "done", parentId: id, key: record.key }
            : { type: "canceled", parentId: id },
        );
        changed = true;
      }
    }
    const droppedHolds = pruneHolds();
    const droppedPlans = prunePlans();
    if (changed || droppedHolds || droppedPlans) await save();
    return terminal;
  }

  /**
   * A part can be reviewed through the QA backfill with no shipped and no split record
   * (MET-226). When such a part reaches Done or Canceled, drop its capped retry, so a return
   * to In Review on the same head starts at the base cap (D-094). A shipped part is cleared by
   * repairShipped, which already reads it for its branch.
   */
  async function clearCappedRetriesAtDone(s: LoopState): Promise<void> {
    for (const id of reviewTurnCapRetryParts()) {
      if (s.shipped?.[id] !== undefined) continue;
      let issue: Issue;
      try {
        issue = await linear.getIssue(id);
      } catch (error) {
        log(`${id}: could not read it for the capped-retry check: ${message(error)}`);
        continue;
      }
      const state = issue.state.toLowerCase();
      if (state === "done" || isCanceledState(state)) {
        clearReviewNotJudged(id);
        clearAutoResolved(s, id);
      }
    }
  }

  /**
   * A Linear GitHub automation can move a part to In Progress when its PR opens, after the
   * ship step moved it to In Review (MET-128). QA then has nothing to review, so on each
   * tick the loop reads every shipped part again: one in In Progress, with an open PR and
   * no run in flight, goes back to In Review, with one line in the log. A part in another
   * state drops its record, and so does an In Progress part with no open PR. So a human
   * move to Ready or Needs input is never fought, and a part that runs again is not moved.
   */
  async function repairShipped(s: LoopState): Promise<void> {
    await clearCappedRetriesAtDone(s);
    if (s.shipped === undefined) return;
    let changed = false;
    for (const [id, record] of Object.entries(s.shipped)) {
      if (s.inFlight.some((e) => e.issueId === id)) continue;
      let issue: Issue;
      try {
        issue = await linear.getIssue(id);
      } catch (error) {
        log(`${record.key}: could not read it for the state check: ${message(error)}`);
        continue;
      }
      const current = issue.state.toLowerCase();
      const fix = s.qaFeedback[id];
      if (fix?.evidence !== undefined) {
        // An evidence fix is due (D-066): Ready is right. Any other move, by a human or by
        // Linear's GitHub automation, is never fought: the fix is dropped and the part goes on
        // to review, where the reviewer judges each unproven item (D-069).
        if (current === "ready") continue;
        if (current === "in review" || current === "in progress") {
          delete s.qaFeedback[id];
          changed = true;
          log(`${record.key}: moved to ${issue.state} before its evidence fix; on to review`);
        }
      }
      if (current === "in review") continue;
      if (current !== "in progress") {
        delete s.shipped[id];
        // A part at Done has no review failures or rounds left (MET-225, D-062).
        if (current === "done") {
          if (s.reviewFailures !== undefined) delete s.reviewFailures[id];
          if (s.reviewRunFailures !== undefined) delete s.reviewRunFailures[id];
        }
        // Done or Canceled ends any in-memory review state, capped retry included (D-094).
        if (current === "done" || isCanceledState(current)) clearReviewNotJudged(id);
        // A human move back to Ready or a terminal part drops the resolver bound (D-095).
        if (current === "ready" || current === "done" || isCanceledState(current)) {
          clearAutoResolved(s, id);
        }
        changed = true;
        continue;
      }
      let open: boolean;
      try {
        open = (await githubFor(record.repo ?? repoDir).findPrByHead(record.branch)) !== undefined;
      } catch (error) {
        log(`${record.key}: could not read its PR for the state check: ${message(error)}`);
        continue;
      }
      if (!open) {
        delete s.shipped[id];
        changed = true;
        continue;
      }
      const moved = await safely(`move ${record.key} to In Review`, () =>
        linear.moveTo(id, "In Review"),
      );
      if (moved) {
        log(`${record.key}: Linear moved it to In Progress after its PR opened; back to In Review`);
      }
    }
    if (changed) await save();
  }

  /**
   * Moves a part or QA sub-issue left In Progress with no run back to Ready on each tick
   * (MET-214, MET-267). Only tickets listed in a split record count: a split parent is In
   * Progress by design and keeps its split record. A ticket with a run in flight, a `shipped`
   * record, a `pendingQa` verdict or a `pendingRequeue` entry is not orphaned, because that
   * work finishes on a later tick (D-039, D-058). A read or move a network error blocked waits
   * for the next tick; any other read error drops the ticket.
   */
  async function sweepOrphans(s: LoopState): Promise<void> {
    // Every tick rebuilds the candidates from the split records, so a part that loses its run
    // after the first tick is swept too.
    const candidates = new Set<string>();
    for (const record of Object.values(s.splits ?? {})) {
      for (const id of [...record.parts, ...(record.qa === undefined ? [] : [record.qa])]) {
        candidates.add(id);
      }
    }
    for (const id of candidates) {
      if (s.inFlight.some((entry) => entry.issueId === id)) continue;
      if (s.shipped?.[id] !== undefined) continue;
      if (s.pendingQa?.[id] !== undefined) continue;
      if (s.pendingRequeue?.[id] !== undefined) continue;
      let issue: Issue;
      try {
        issue = await linear.getIssue(id);
      } catch (error) {
        log(`${id}: could not read it for the orphan sweep: ${message(error)}`);
        continue;
      }
      if (issue.state.toLowerCase() !== "in progress") continue;
      const moved = await safely(`move ${issue.key} to Ready`, () =>
        linear.moveTo(issue.id, "Ready"),
      );
      if (!moved) continue;
      log(`${issue.key}: In Progress with no run, back to Ready`);
    }
  }

  /**
   * Retries the QA verdicts a network error left unfinished (MET-213, D-058). Each review
   * not posted goes out, then the settle runs with the steps already done skipped. A
   * network error stops the round and keeps the record for the next tick; nothing is
   * counted, no Needs-input comment or notice goes out.
   */
  async function retryPendingQa(s: LoopState): Promise<void> {
    const records = s.pendingQa;
    if (records === undefined) return;
    for (const [qaId, record] of Object.entries(records)) {
      if (live.has(qaId)) continue;
      // Before the first post or settle step, re-read each review's PR head (MET-233, D-041).
      // A head that moved, or a PR that closed, makes the saved verdict stale: it is not
      // posted, and the settle re-queues the round with no QA failure. A read error keeps the
      // record for the next tick (D-058), as the Linear reads below do. Once a settle step is
      // done the record finishes as saved, so Linear is never left half-written.
      if (record.done.length === 0) {
        let pendingHead = false;
        let changed = false;
        for (const review of record.reviews) {
          if (review.stale === true || review.prNumber === undefined || review.head === undefined) {
            continue;
          }
          let current: PullRequest | undefined;
          try {
            current = await githubFor(
              s.shipped?.[review.partId]?.repo ?? s.sessions?.[review.partId]?.repo ?? repoDir,
            ).findPrForIssue(review.partKey);
          } catch (error) {
            log(
              `${record.qaKey ?? qaId}: could not re-read the PR head of ${review.partKey}: ${message(error)}`,
            );
            pendingHead = true;
            break;
          }
          if (
            current !== undefined &&
            current.number === review.prNumber &&
            current.headRefOid === review.head
          ) {
            continue;
          }
          // The verdict names one PR at one head. A saved PR that closed, even when a new PR
          // carries the same sha, must not receive it (MET-233).
          let what: string;
          let reason: string;
          if (current === undefined) {
            what = `PR #${review.prNumber} closed before the pending QA retry`;
            reason = what;
          } else if (current.number !== review.prNumber) {
            what = `PR #${review.prNumber} closed before the pending QA retry (PR #${current.number} is open now)`;
            reason = `PR #${review.prNumber} closed before the pending QA retry`;
          } else {
            const moved = `moved from ${review.head.slice(0, 7)} to ${current.headRefOid.slice(0, 7)}`;
            what = `head ${moved} before the pending QA retry`;
            reason = `the PR head ${moved} before the pending QA retry`;
          }
          log(`${record.qaKey ?? qaId}: ${review.partKey} ${what}, re-queued`);
          review.decision = "error";
          review.stale = true;
          review.done = true;
          review.error = reason;
          // A saved not-judged marker would drive the D-052 count on a stale verdict and
          // escalate the part before the re-queue (MET-233, D-052).
          delete review.notJudged;
          // The live round recorded its verdict in reviewedHeads before the pending post and
          // settle finished. A discarded verdict must not leave that head looking approved,
          // or dispatch would skip QA when the PR returns to it (MET-233).
          if (s.reviewedHeads?.[review.partId]?.sha === review.head) {
            delete s.reviewedHeads[review.partId];
          }
          changed = true;
        }
        if (changed) await save();
        if (pendingHead) continue;
      }
      let pending = false;
      for (const review of record.reviews) {
        if (review.done) continue;
        if (
          review.prNumber === undefined ||
          review.event === undefined ||
          review.body === undefined ||
          review.head === undefined
        ) {
          review.done = true;
          continue;
        }
        try {
          const posted = await postQaReview(
            githubFor(
              s.shipped?.[review.partId]?.repo ?? s.sessions?.[review.partId]?.repo ?? repoDir,
            ),
            record.qaKey ?? qaId,
            { number: review.prNumber, head: review.head },
            { event: review.event, body: review.body },
            log,
          );
          review.done = true;
          review.reviewUrl = posted.url;
          review.postedAs = posted.postedAs;
        } catch (error) {
          log(`could not post the review on PR #${review.prNumber}: ${message(error)}`);
          if (isNetworkError(error)) {
            pending = true;
            break;
          }
          // Preserve runQa's rule: an approval that could not be posted cannot merge.
          review.done = true;
          if (review.decision === "approve") {
            review.decision = "error";
            review.error = `could not post the approval: ${message(error)}`;
            if (s.reviewedHeads !== undefined) delete s.reviewedHeads[review.partId];
          }
        }
        await save();
      }
      if (pending) continue;

      let parent: Issue;
      let qa: LinkedIssue;
      const parts = new Map<string, LinkedIssue>();
      try {
        parent = await linear.getIssue(record.parentId);
        const qaIssue = await linear.getIssue(qaId);
        qa = { ...qaIssue, parentId: record.parentId, blockers: [] };
        for (const review of record.reviews) {
          if (parts.has(review.partId)) continue;
          const part = await linear.getIssue(review.partId);
          parts.set(review.partId, { ...part, parentId: record.parentId, blockers: [] });
        }
      } catch (error) {
        log(
          `${record.qaKey ?? qaId}: could not read it for the pending QA retry: ${message(error)}`,
        );
        continue;
      }

      const reviews = record.reviews.map((review) => {
        const part = parts.get(review.partId);
        if (part === undefined) throw new Error(`no part ${review.partId}`);
        return reviewFromPending(review, part);
      });
      const result: QaRunResult = { outcome: outcomeFor(reviews), reviews };
      const workflow = await workflowFor(record.parentId);
      const settled = await settleQa(s, { qa, parent }, result, {
        linear,
        notifier,
        maxFailures: workflow.qaMaxRounds,
        ...(workflow.qaOnFail === "needs_input" ? { onFail: "needs_input" as const } : {}),
        roles: config.roles,
        log,
        steps: {
          done: record.done,
          async mark(step: string) {
            record.done.push(step);
            await save();
          },
        },
      });
      if (settled === "pending") {
        await save();
        continue;
      }
      delete records[qaId];
      if (Object.keys(records).length === 0) delete s.pendingQa;
      // Each approved part is its own merge entry, pinned to the head QA reviewed (D-040).
      for (const r of reviews) {
        if (r.decision !== "approve" || r.pr === undefined) continue;
        s.merges = s.merges.filter((m) => !m.prs.some((p) => p.partId === r.part.id));
        s.merges.push(
          pendingMerge(qa, parent, [r], clock.now(), (part) => repoOf(part.description)),
        );
      }
      log(`${qa.key}: QA verdict posted after retry`);
      await save();
    }
  }

  // --- dispatch -----------------------------------------------------------

  /**
   * Drops the Needs input record of every issue this tick's board shows in another state
   * (MET-440). The tick read serves a Linear source; a source with no tick read, such as the
   * markdown source, uses the board read the tick already made. Neither adds a request. A
   * board read older than a record never clears it.
   */
  async function reconcileNeedsInput(s: LoopState): Promise<void> {
    if (s.needsInput === undefined) return;
    const cleared =
      tickRead !== undefined
        ? clearNeedsInput(s, tickRead.boards())
        : studioBoard?.fetchedAt != null
          ? clearNeedsInput(s, studioBoard.issues, studioBoard.fetchedAt)
          : false;
    if (cleared) await save();
  }

  /** Needs input: one comment, the state move and one ping (D-011, D-014). */
  async function escalate(
    target: { id: string; key: string; url?: string },
    reason: string,
    summary: string,
    comment: string,
    /** The next step and reason the Needs input record keeps (MET-440). */
    record: EscalationRecord,
    /**
     * The D-011 question the escalation asks, when it asks one (MET-315): a triage d011
     * passes it, and the question card is recorded after the escalation's writes, and
     * only when the move to Needs input landed (review R2). The other escalations —
     * stops that ask no question — leave it unset.
     */
    question?: {
      trigger: EscalationTrigger;
      options?: string[];
      recommendation?: string;
      movedIssueIds: string[];
    },
  ): Promise<void> {
    // Needs input ends the harness switch for this issue (D-048).
    clearSwitch(target.id);
    await safely(`comment on ${target.key}`, () => linear.comment(target.id, comment));
    const moved = await safely(`move ${target.key} to Needs input`, () =>
      toNeedsInput(target, {
        reason: record.reason ?? `${upperFirst(reason)}: ${summary}`,
        next: record.next,
      }),
    );
    const issue = target.url ? { key: target.key, url: target.url } : { key: target.key };
    // Record the question card before the notice, so the chat sink sees the card and adds no
    // second item (D-095). The card is still recorded only after the Needs-input move landed.
    if (question !== undefined && moved && options.questions !== undefined) {
      const feed = options.questions;
      await safely("record the question in the coordinator chat", () =>
        feed.record({
          source: "triage",
          trigger: question.trigger,
          question: summary,
          ...(question.options === undefined ? {} : { options: [...question.options] }),
          ...(question.recommendation === undefined
            ? {}
            : { recommendation: question.recommendation }),
          issueKey: target.key,
          issueId: target.id,
          movedIssueIds: [...question.movedIssueIds],
        }),
      );
    }
    await safely("send the notice", () =>
      notifier.notify({ kind: "needs_input", issue, prs: [], reason, detail: summary }),
    );
  }

  /**
   * True when the parent is at or over its weighted token budget: then nothing new starts,
   * the parent goes to Needs input once, and the count continues from here after a human
   * moves it back to Ready (D-040, D-043).
   */
  async function overTokenBudget(s: LoopState, parent: Issue): Promise<boolean> {
    // Already escalated: a human has not moved it back to Ready yet.
    if (parent.state.toLowerCase() === "needs input") return true;
    const budget = tokenBudgetFor(parent.size, config.limits);
    const weight = config.limits.cached_token_weight;
    const used = usageSince(s, parent.id);
    const total = weightedTokens(used, weight);
    if (total < budget) return false;
    try {
      if ((await linear.getIssue(parent.id)).state.toLowerCase() === "needs input") return true;
    } catch {
      // Cannot tell whether it was already escalated: start nothing, do not spam.
      log(`${parent.key}: token budget reached; could not read the parent, waiting`);
      return true;
    }
    await escalate(
      { id: parent.id, key: parent.key, ...(parent.url ? { url: parent.url } : {}) },
      "token budget",
      `${total} of ${budget} weighted tokens`,
      `**harnessd token budget**: ${parent.key} used ${total} of its ${budget} weighted tokens ` +
        `(${used.input} input + ${used.cached} cached × ${weight} → ${Math.round(used.cached * weight)} weighted + ${used.output} output), ` +
        "so the loop starts no new run. " +
        "Move it back to Ready to continue with a fresh count (D-040, D-043).",
      { next: NEXT_STEP.tokenBudget },
    );
    // usageSince subtracts this from the parent's cumulative sum, so store the sum, not the
    // delta since the last escalation. A second escalation must count from its own point too.
    s.usageBaseline ??= {};
    const cumulative = s.usage?.[parent.id] ?? { input: 0, cached: 0, output: 0 };
    s.usageBaseline[parent.id] = { ...cumulative, at: clock.now().toISOString() };
    await save();
    return true;
  }

  /** The `interrupted` record for a kept worktree. */
  function toInterrupted(
    entry: KeptRun,
    path: string,
    reason: InterruptedReason,
    at: string,
  ): InterruptedRun {
    return {
      issueId: entry.issueId,
      issueKey: entry.issueKey,
      role: entry.role,
      agent: entry.agent,
      worktree: path,
      branch: entry.branch,
      interruptedAt: at,
      reason,
      ...(entry.excludesFile ? { excludesFile: entry.excludesFile } : {}),
    };
  }

  /** Records a run a pause cancelled, worktree kept for inspection, and says so on the issue. */
  async function keepInterrupted(s: LoopState, entry: InFlightRun): Promise<void> {
    s.interrupted = s.interrupted.filter((e) => e.issueId !== entry.issueId);
    if (entry.worktree !== "") {
      s.interrupted.push(
        toInterrupted(
          entry,
          entry.worktree,
          entry.stopReason ?? "paused",
          entry.pausedAt ?? clock.now().toISOString(),
        ),
      );
    }
    const where =
      entry.worktree === "" ? "it had no worktree yet" : `worktree kept at ${entry.worktree}`;
    const why =
      entry.stopReason === "self-update"
        ? "Stopped over its budget while a self-update waited (D-014); it runs again after the restart"
        : "Paused by harnessd pause";
    await safely(`comment on ${entry.issueKey}`, () =>
      linear.comment(entry.issueId, `**harnessd**: ${why}; ${where}.`),
    );
    log(`${entry.issueKey}: ${entry.stopReason ?? "paused"}, re-queued, ${where}`);
  }

  /**
   * Keeps a worktree that holds unshipped work: it goes under `interrupted` so the next
   * dispatch resumes it on the same branch, and the issue gets one comment.
   */
  async function keepUnshipped(
    s: LoopState,
    entry: KeptRun,
    path: string,
    reason: WorktreeKeepReason,
    resumable = true,
  ): Promise<void> {
    const already = s.interrupted.some(
      (e) => e.issueId === entry.issueId && e.worktree === path && e.reason === reason,
    );
    if (resumable) {
      s.interrupted = s.interrupted.filter((e) => e.issueId !== entry.issueId);
      s.interrupted.push(toInterrupted(entry, path, reason, clock.now().toISOString()));
    }
    if (!already) {
      await safely(`comment on ${entry.issueKey}`, () =>
        linear.comment(entry.issueId, `**harnessd**: worktree kept at ${path}: ${reason}.`),
      );
      log(`${entry.issueKey}: worktree kept at ${path}: ${reason}`);
    }
  }

  /**
   * Removes a worktree through the guard. A kept worktree is recorded for the next run
   * (unless `resumable` is false) and commented on once.
   */
  async function removeWithGuard(
    s: LoopState,
    entry: KeptRun,
    path: string,
    options: { force?: boolean; resumable?: boolean } = {},
  ): Promise<void> {
    try {
      const remove = {
        ...(entry.excludesFile ? { excludesFile: entry.excludesFile } : {}),
        ...(options.force ? { force: true } : {}),
      };
      const result = await worktrees.remove(path, remove);
      if (!result.removed && result.kept !== undefined) {
        await keepUnshipped(s, entry, path, result.kept, options.resumable ?? true);
      }
    } catch (error) {
      log(`could not remove the worktree of ${entry.issueKey}: ${message(error)}`);
    }
  }

  /**
   * Moves an issue back to Ready with its intent saved first (MET-267, D-058). On success the
   * intent stays until the caller removes the run and this intent in one save, so a crash can
   * never persist one without the other. A failed move keeps the intent for the tick retry; a
   * failed save keeps it in memory for the retry, which saves again before it writes Ready.
   * The caller holds `writingReady` for the issue across the move and that save.
   */
  async function moveToReadyDurably(
    s: LoopState,
    id: string,
    key: string,
    what: string,
    source: LoopLinear = linear,
  ): Promise<boolean> {
    s.pendingRequeue ??= {};
    s.pendingRequeue[id] = { key, at: clock.now().toISOString() };
    try {
      await saveRequired();
      unsavedReady.delete(id);
    } catch (error) {
      // The intent is not durable: keep it in memory but block every Ready write until a
      // save succeeds, so the retry upholds save-before-write (MET-267).
      unsavedReady.add(id);
      log(`could not save the re-queue of ${key}: ${message(error)}`);
      return false;
    }
    return await safely(what, () => source.moveTo(id, "Ready"));
  }

  /** Clears an issue's re-queue intent; the caller saves it with the run's removal (MET-267). */
  function clearRequeue(s: LoopState, id: string): void {
    if (s.pendingRequeue === undefined) return;
    delete s.pendingRequeue[id];
    if (Object.keys(s.pendingRequeue).length === 0) delete s.pendingRequeue;
  }

  /** Keep the run in flight until Linear confirms that it is Ready. */
  async function requeueStopped(
    s: LoopState,
    entry: InFlightRun,
    source: LoopLinear = linear,
  ): Promise<boolean> {
    if (isStageQa(s, entry)) {
      if (entry.worktree !== "") {
        await removeWithGuard(s, entry, entry.worktree, { force: true });
      }
      s.inFlight = s.inFlight.filter((e) => e !== entry);
      await save();
      log(`${entry.issueKey}: QA stopped, it runs again`);
      return true;
    }
    // A human who canceled or finished the issue wins: the pause never moves it back to
    // Ready (MET-289, MET-275). A read error keeps the entry for the next tick.
    let state: string;
    try {
      state = (await source.getIssue(entry.issueId)).state.toLowerCase();
    } catch (error) {
      log(`${entry.issueKey}: could not read it for the re-queue: ${message(error)}`);
      return false;
    }
    if (state === "done" || isCanceledState(state)) {
      // The guard still keeps a part worktree with unshipped work. A QA or review checkout is
      // never kept, as in the crash re-queue.
      if (entry.worktree !== "") {
        await removeWithGuard(s, entry, entry.worktree, {
          force: ["qa", "reviewer"].includes(kindOf(entry.role, config.roles) ?? ""),
        });
      }
      s.inFlight = s.inFlight.filter((e) => e !== entry);
      await save();
      log(`${entry.issueKey}: ${state}, not re-queued`);
      return true;
    }
    const moved = await safely(`re-queue ${entry.issueKey}`, () =>
      source.moveTo(entry.issueId, "Ready"),
    );
    if (!moved) return false;
    await keepInterrupted(s, entry);
    s.inFlight = s.inFlight.filter((e) => e !== entry);
    await save();
    return true;
  }

  async function finish(
    s: LoopState,
    entry: InFlightRun,
    result: RunResult,
    deferred = false,
    resumed = false,
  ): Promise<void> {
    // The run stays in flight until its work is recorded. A tick reads these entries before
    // it re-queues a run or applies a self-update, so neither can restart the daemon under
    // the ship step (MET-113, MET-109). The entry is dropped once, at the end.
    const id = entry.issueId;
    const parentOfRun = runParents.get(id) ?? parentIdForPart(id);
    // Bind settlement to the source that dispatched the run (MET-460 R4): a run read from
    // Markdown must move its local issue on Markdown even after the Project adopts Linear.
    const source = runSources.get(id) ?? linear;
    let drop = true;
    /**
     * Moves the issue back to Ready, then removes the run and clears or keeps its intent in
     * one save. The issue stays marked as owned until that save, so the tick retry leaves
     * the intent alone (MET-267).
     */
    async function requeueEntry(): Promise<boolean> {
      writingReady.add(id);
      try {
        const moved = await moveToReadyDurably(
          s,
          id,
          entry.issueKey,
          `re-queue ${entry.issueKey}`,
          source,
        );
        s.inFlight = s.inFlight.filter((e) => e !== entry);
        if (moved) clearRequeue(s, id);
        drop = false;
        await save();
        return moved;
      } finally {
        writingReady.delete(id);
      }
    }
    try {
      // The switch reads the adapter result, not the shipped outcome (D-048): a ship failure
      // stays a task failure on the same harness, so an existing switch record stays.
      const startedOn = runHarnesses.get(entry.issueId);
      const switchReason = startedOn === undefined ? undefined : switchWhy(result);
      if (startedOn !== undefined && switchReason !== undefined) {
        recordSwitch(s, id, startedOn, switchReason);
      }
      recordUsage(
        s,
        runParents.get(entry.issueId),
        entry.issueKey,
        entry.agent,
        result.tokens,
        result.turns,
        result.usageUnknown === true,
      );
      // A part run that reported a session keeps it for a QA send-back (MET-156).
      const harness = runHarnesses.get(entry.issueId);
      if (harness !== undefined && result.sessionId !== undefined && entry.worktree !== "") {
        s.sessions ??= {};
        const repo = runRepos.get(entry.issueId);
        s.sessions[id] = {
          harness,
          sessionId: result.sessionId,
          worktree: entry.worktree,
          branch: entry.branch,
          at: clock.now().toISOString(),
          agent: entry.agent,
          ...(repo === undefined ? {} : { repo }),
        };
      }
      const stopped = entry.pausedAt !== undefined && result.status !== "ok";
      if (stopped) {
        // A failed move keeps the entry: the next tick's re-queue tries again.
        if (!(await requeueStopped(s, entry, source))) drop = false;
        return;
      }
      // The daemon ships an ok part run: commit, push and open or update the PR (MET-109).
      // It runs before the worktree is removed and before the move to In Review.
      let outcome: RunResult = result;
      /** Set when the PR body misses Done-when evidence and the builder gets one fix (D-066). */
      let evidenceBack: QaFeedback | undefined;
      let noChangesReason: string | undefined;
      const planWrongRaw =
        result.status === "ok" &&
        kindOf(entry.role, config.roles) === "builder" &&
        entry.worktree !== ""
          ? planWrongReason(result.finalText)
          : undefined;
      const planWrong =
        planWrongRaw === undefined
          ? undefined
          : maskEnvSecrets(planWrongRaw, {
              ...process.env,
              ...options.env,
              ...runEnvs.get(entry.issueId),
            })
              .replace(/\s+/g, " ")
              .slice(0, 2000);
      const blockedRaw =
        planWrong === undefined &&
        result.status === "ok" &&
        kindOf(entry.role, config.roles) === "builder" &&
        entry.worktree !== ""
          ? blockedReason(result.finalText)
          : undefined;
      const blocked =
        blockedRaw === undefined
          ? undefined
          : maskEnvSecrets(blockedRaw, {
              ...process.env,
              ...options.env,
              ...runEnvs.get(entry.issueId),
            })
              .replace(/\s+/g, " ")
              .slice(0, 2000);
      if (
        result.status === "ok" &&
        kindOf(entry.role, config.roles) !== "qa" &&
        entry.worktree !== "" &&
        planWrong === undefined &&
        blocked === undefined
      ) {
        const env = runEnvs.get(entry.issueId);
        const title = runTitles.get(entry.issueId) ?? entry.issueKey;
        const repo = runRepos.get(entry.issueId) ?? repoDir;
        let shipped: ShipResult;
        try {
          shipped = await ship({
            worktree: entry.worktree,
            branch: entry.branch,
            issueKey: entry.issueKey,
            title,
            ...(entry.issueUrl ? { issueUrl: entry.issueUrl } : {}),
            ...(result.finalText ? { finalText: result.finalText } : {}),
            ...(env ? { env } : {}),
            allowedFiles: runFiles.get(entry.issueId) ?? [],
            lastScopeNote: s.scopeNotes?.[entry.issueId] ?? [],
            doneWhen: runDoneWhen.get(entry.issueId) ?? [],
            ...(runLastEvidence.has(entry.issueId)
              ? { lastEvidence: runLastEvidence.get(entry.issueId) as string }
              : {}),
            github: githubFor(repo),
            log,
          });
        } catch (error) {
          shipped = { ok: false, error: `push failed: ${oneLine(message(error))}` };
        }
        if (shipped.ok) {
          const missing = shipped.evidence?.missing ?? [];
          const doneWhen = runDoneWhen.get(entry.issueId) ?? [];
          const current = s.qaFeedback[id];
          if (missing.length > 0 && current?.evidence === undefined) {
            // One fix before review (D-066). The run that just ended already shipped any QA or
            // review cases it was sent back with, so only the missing evidence is new work (D-069).
            const lines = missing.map((item) => `${doneWhen.indexOf(item) + 1}. ${item}`);
            evidenceBack = {
              source: "evidence",
              prUrl: shipped.prUrl,
              failing: lines,
              evidence: lines,
            };
          } else if (missing.length > 0) {
            log(
              `${entry.issueKey}: evidence still misses ${missing.length} Done-when item(s) after one fix, on to review`,
            );
          }
          // The part is recorded as shipped before the move, so a Linear automation that moves
          // it back to In Progress is repaired on the next tick, and a failed move too (MET-128).
          // An evidence send-back keeps the record too: the state check holds it at Ready.
          const parentId = runParents.get(entry.issueId);
          if (parentId !== undefined) {
            metrics?.record({
              type: "studio-ship",
              parentId,
              partId: id,
              author: entry.agent,
              title,
              role: entry.role,
            });
          }
          headsByBranch.delete(entry.branch);
          headsByKey.delete(entry.issueKey);
          s.shipped ??= {};
          s.shipped[entry.issueId] = {
            key: entry.issueKey,
            branch: entry.branch,
            prUrl: shipped.prUrl,
            at: clock.now().toISOString(),
            repo,
            ...(shipped.evidence?.section === undefined
              ? {}
              : { evidence: shipped.evidence.section }),
            ...(shipped.changedFiles === undefined
              ? {}
              : { files: shipped.changedFiles.map(repoPath) }),
          };
          // A ship can show a build-time overlap the plan did not: hold the later parent
          // until the earlier one is Done or Canceled (D-096).
          if (
            parentId !== undefined &&
            shipped.changedFiles !== undefined &&
            shipped.changedFiles.length > 0
          ) {
            await holdForBuildOverlap(s, parentId, shipped.changedFiles.map(repoPath));
          }
          log(`${entry.issueKey}: ${shipped.created ? "opened" : "updated"} PR ${shipped.prUrl}`);
          const scope = shipped.outOfScope;
          if (scope !== undefined && scope.unexplained.length > 0) {
            // The PR body or a PR comment now names this set (MET-289).
            s.scopeNotes ??= {};
            s.scopeNotes[entry.issueId] = [...scope.unexplained];
          } else if (s.scopeNotes !== undefined) {
            // A round that flags no files clears the note, so a later flag is posted again.
            delete s.scopeNotes[entry.issueId];
          }
          if (scope !== undefined) {
            const why =
              scope.unexplained.length === 0
                ? "reasons in the report"
                : `no reason for ${scope.unexplained.join(", ")}, flagged for review`;
            log(
              `${entry.issueKey}: edited outside its Files list: ${scope.files.join(", ")} (${why})`,
            );
          }
        } else {
          const report = shipped.error === "no changes" ? result.finalText?.trim() : undefined;
          const reason = report?.match(/^no changes:\s*(\S[\s\S]*)$/i)?.[1];
          if (reason === undefined) {
            outcome = { ...result, status: "error", error: shipped.error };
          } else {
            noChangesReason = maskEnvSecrets(reason, { ...process.env, ...options.env, ...env })
              .replace(/\s+/g, " ")
              .slice(0, 300);
          }
        }
      }
      if (blocked !== undefined) {
        outcome = { ...result, status: "error", error: `builder blocked: ${blocked}` };
        log(`${entry.issueKey}: builder blocked: ${blocked}`);
      }
      partFailure.get(entry)?.(outcome.status);
      const partLevel = runPartLevels.get(entry.issueId);
      runEnvs.delete(entry.issueId);
      runTitles.delete(entry.issueId);
      runFiles.delete(entry.issueId);
      runPartLevels.delete(entry.issueId);
      runDoneWhen.delete(entry.issueId);
      runLastEvidence.delete(entry.issueId);
      runParents.delete(entry.issueId);
      runRepos.delete(entry.issueId);
      runHarnesses.delete(entry.issueId);
      runSources.delete(entry.issueId);
      if (entry.worktree !== "") {
        await removeWithGuard(
          s,
          entry,
          entry.worktree,
          planWrong === undefined ? {} : { force: true, resumable: false },
        );
      }
      if (planWrong !== undefined) {
        const target = {
          id,
          key: entry.issueKey,
          ...(entry.issueUrl ? { url: entry.issueUrl } : {}),
        };
        const record = s.partPlans?.[id];
        if (record === undefined) {
          await escalate(
            target,
            "plan wrong",
            `Builder reports the plan is wrong: "${planWrong}". The part has no stored plan to re-plan.`,
            `**harnessd**: the builder reports the plan is wrong: "${planWrong}". This part has no stored plan, so this needs a human (D-109).`,
            { next: NEXT_STEP.readComment },
          );
          log(
            `${entry.issueKey}: builder reports plan wrong (${planWrong}), no stored plan, Needs input`,
          );
        } else if ((record.replans ?? 0) >= MAX_REPLANS) {
          delete record.pending;
          const done = record.replans ?? 0;
          await escalate(
            target,
            "plan wrong",
            `Builder reports the plan is wrong after ${done} re-plans: "${planWrong}"`,
            `**harnessd**: the builder reports the plan is wrong after ${done} re-plans: "${planWrong}". This needs a human (D-109).`,
            { next: NEXT_STEP.readComment },
          );
          log(`${entry.issueKey}: plan wrong after ${done} re-plans, Needs input`);
        } else {
          const now = clock.now().toISOString();
          record.pending = { reason: planWrong, at: now };
          delete s.attempts[id];
          delete s.qaFeedback[id];
          if (s.sessions !== undefined) delete s.sessions[id];
          if (s.scopeNotes !== undefined) delete s.scopeNotes[id];
          clearSwitch(id);
          const next = (record.replans ?? 0) + 1;
          await safely(`comment on ${entry.issueKey}`, () =>
            source.comment(
              id,
              `**harnessd**: the builder reports the plan is wrong: "${planWrong}". The architect re-plans this part (re-plan ${next} of 2, D-109).`,
            ),
          );
          await requeueEntry();
          log(`${entry.issueKey}: builder reports plan wrong (${planWrong}), re-plan ${next} of 2`);
        }
      } else if (noChangesReason !== undefined) {
        const detail = `Builder reports no changes: "${noChangesReason}"`;
        await escalate(
          { id, key: entry.issueKey, ...(entry.issueUrl ? { url: entry.issueUrl } : {}) },
          "builder reports no changes",
          detail,
          `**harnessd**: ${detail}`,
          { next: NEXT_STEP.readComment },
        );
        log(`${entry.issueKey}: builder reports no changes (${noChangesReason}), Needs input`);
      } else if (
        resumed &&
        result.status === "error" &&
        (result.turns === undefined || result.turns === 0)
      ) {
        // The harness no longer has the session: drop it and let the next run start cold,
        // with the full brief. No attempt is counted (MET-156).
        if (s.sessions !== undefined) delete s.sessions[id];
        // The scope note goes with the session (MET-289).
        if (s.scopeNotes !== undefined) delete s.scopeNotes[id];
        const why = outcome.error ? oneLine(outcome.error) : "no turns";
        await requeueEntry();
        log(`${entry.issueKey}: resume failed (${why}), cold next`);
      } else if (outcome.status === "ok" && evidenceBack !== undefined) {
        // The builder's run worked, so no attempt counts; its next run is a send-back (D-066).
        delete s.attempts[id];
        clearSwitch(id);
        s.qaFeedback[id] = evidenceBack;
        const items = evidenceBack.evidence ?? [];
        await safely(`comment on ${entry.issueKey}`, () =>
          source.comment(
            id,
            `**harnessd**: the PR has no evidence for ${items.length} Done-when item(s), so it goes back for one fix before review (D-066):\n${items.map((item) => `- ${item}`).join("\n")}`,
          ),
        );
        await requeueEntry();
        log(
          `${entry.issueKey}: PR has no evidence for ${items.length} Done-when item(s), back for one fix`,
        );
      } else if (outcome.status === "ok") {
        delete s.attempts[id];
        delete s.qaFeedback[id];
        if (s.triage?.backoff !== undefined) delete s.triage.backoff[id];
        // Its calls succeeded, so a permanent-error intake pause ends (D-068).
        triage.resumeIntake(s);
        // An ok run ends the harness switch for this issue (D-048).
        clearSwitch(id);
        await safely(`move ${entry.issueKey} to In Review`, () => source.moveTo(id, "In Review"));
        log(`${entry.issueKey}: done, In Review`);
      } else if (outcome.status === "cancelled" || outcome.status === "limited") {
        // A usage limit is no task failure: no attempt counted, no comment. noteRun held the harness (MET-70).
        await requeueEntry();
        if (!deferred) log(`${entry.issueKey}: ${outcome.status}, re-queued`);
      } else {
        const why = `${outcome.status}${outcome.error ? `: ${oneLine(outcome.error)}` : ""}`;
        // Triage the failure first (D-068): a harness failure that another harness can retry
        // and an outside error count no attempt.
        const failed = classifyRunFailure(result, outcome);
        const noAttempt =
          failed.class === "external" ||
          (failed.class === "harness" && triage.canSwitchAgain(s, id, entry.agent));
        if (noAttempt) {
          await safely(`comment on ${entry.issueKey}`, () =>
            source.comment(
              id,
              triage.runFailureComment(entry.issueKey, s.attempts[id] ?? 0, failed),
            ),
          );
          if (failed.class === "external") {
            await triage.backOff(
              s,
              { id, key: entry.issueKey, ...(entry.issueUrl ? { url: entry.issueUrl } : {}) },
              failed.evidence,
              failed.permanent === true,
            );
          }
          await requeueEntry();
          log(`${entry.issueKey}: ${failed.class} failure (${why}), no attempt counted, re-queued`);
          return;
        }
        const failures = (s.attempts[id] ?? 0) + 1;
        const workflow =
          kindOf(entry.role, config.roles) === "builder"
            ? await workflowFor(parentOfRun)
            : undefined;
        const maxAttempts = workflow?.buildMaxRounds ?? MAX_RUN_ATTEMPTS;
        const failedTimes = maxAttempts === 2 ? "twice" : `${maxAttempts} times`;
        if (failures >= maxAttempts) {
          delete s.attempts[id];
          await escalate(
            { id, key: entry.issueKey, ...(entry.issueUrl ? { url: entry.issueUrl } : {}) },
            "run failed",
            `the ${entry.agent} run failed ${failedTimes} (${why})`,
            `**harnessd**: the ${entry.agent} run failed ${failedTimes} (${why}), so this needs a human (D-014).`,
            { next: NEXT_STEP.readComment },
          );
          log(`${entry.issueKey}: failed ${failedTimes} (${why}), Needs input`);
        } else {
          s.attempts[id] = failures;
          const retryLine =
            maxAttempts === 2
              ? "Back to Ready for one retry (D-014)."
              : `Back to Ready for retry ${failures + 1} of ${maxAttempts} (D-014).`;
          await safely(`comment on ${entry.issueKey}`, () =>
            source.comment(
              id,
              `**harnessd**: the ${entry.agent} run failed (${why}). ${retryLine}`,
            ),
          );
          await requeueEntry();
          log(
            maxAttempts === 2
              ? `${entry.issueKey}: failed (${why}), retrying once`
              : `${entry.issueKey}: failed (${why}), retrying (attempt ${failures + 1} of ${maxAttempts})`,
          );
          if (partLevel === "junior") {
            log(`${entry.issueKey}: junior part failed, retry at senior`);
          }
        }
      }
    } finally {
      // Drop the run last, after the ship and the Linear move. No await runs between the
      // first three lines, so a tick cannot see half a finished run.
      live.delete(id);
      syncWatch();
      options.onChange?.();
      if (drop) {
        s.inFlight = s.inFlight.filter((e) => e !== entry);
        await save();
      }
    }
  }

  async function dispatch(
    s: LoopState,
    issue: LinkedIssue,
    role: SubIssueRole,
    qa: QaContext | undefined,
    report: TickReport,
    waiting: Set<string>,
  ): Promise<void> {
    if (pausedNow) return;
    const pendingPlan = qa === undefined ? s.partPlans?.[issue.id] : undefined;
    if (pendingPlan?.pending !== undefined) {
      await replanPart(s, issue, pendingPlan, report);
      return;
    }
    let agentName: string;
    let partLevel: AgentLevel | undefined;
    let juniorOnSenior = false;
    let retryAtSenior = false;
    let review: QaFeedback | undefined;
    let stored: PartSession | undefined;
    let qaWorkflow: ResolvedWorkflow | undefined;
    if (qa !== undefined) {
      qaWorkflow = await workflowFor(qa.parent.id);
      const qaRole = qaWorkflow.roles.qa;
      const names =
        qaRole !== undefined ? agentsForRole(config, qaRole) : agentsForKind(config, "qa");
      if (names.length === 0) {
        log(`${issue.key}: no agent has role ${qaRole ?? role}`);
        return;
      }
      agentName = names[0] as string;
    } else {
      partLevel = readPartLevel(issue.description);
      review = s.qaFeedback[issue.id];
      stored = review === undefined ? undefined : s.sessions?.[issue.id];
      // Before sessions recorded agents, dispatch always used the role's first agent.
      if (stored !== undefined && stored.agent === undefined) {
        const previousAgent = agentForRole(config, role);
        if (previousAgent !== undefined) stored = { ...stored, agent: previousAgent };
      }
      // A send-back alone counts no attempt. A failure during rework can count one.
      retryAtSenior = partLevel === "junior" && (s.attempts[issue.id] ?? 0) > 0;
      const desiredLevel: AgentLevel = retryAtSenior ? "senior" : partLevel;
      let picked: string | undefined;
      if (
        !retryAtSenior &&
        stored?.agent !== undefined &&
        agentCanRunPart(config, stored.agent, role, desiredLevel)
      ) {
        picked = stored.agent;
      } else {
        const pick = pickAgentForPart(config, role, desiredLevel);
        if (pick === undefined) {
          noteAgentWait(issue.id, issue.key, `no ${desiredLevel} ${role} agent`, waiting);
          return;
        }
        picked = pick.agent;
        juniorOnSenior = pick.juniorOnSenior;
      }
      agentName = picked;
    }
    let main = resolveAgentConfig(config, agentName);
    const budget = budgetMs(issue.size, config.limits);
    if (budget === undefined) {
      await escalate(
        issue,
        "size L",
        "L issues are split, never run",
        `**harnessd**: ${issue.key} is size L. L issues are split, never run (D-014): split it into S or M parts.`,
        { next: "Split it into S or M parts, then move them to Ready." },
      );
      report.escalated.push(issue.key);
      return;
    }
    // The per-issue token budget counts every run of the parent, grill and plan included (D-040).
    const ownerId = ownerIdOf(issue);
    let parentIssue: Issue | undefined = qa?.parent;
    if (parentIssue === undefined && ownerId === issue.id) {
      parentIssue = issue;
    } else if (parentIssue === undefined && ownerId !== undefined) {
      try {
        parentIssue = await linear.getIssue(ownerId);
      } catch (error) {
        log(`${issue.key}: could not read the parent for the token budget: ${message(error)}`);
      }
    }
    if (parentIssue !== undefined) parentSizes.set(parentIssue.id, parentIssue.size);
    if (parentIssue !== undefined && (await overTokenBudget(s, parentIssue))) return;
    // A `model:` label on the part or its parent sets a builder run's harness, model and
    // effort (MET-387). Read at every dispatch, so a label added later applies from the next run.
    if (qa === undefined && kindOf(role, config.roles) === "builder") {
      const read = modelOverrideFor(issue.labels, parentIssue?.labels ?? []);
      logInvalidModelLabels(issue.key, issue.id, read.invalid);
      if (read.override !== undefined) main = withModelOverride(main, read.override);
    }
    // The next harness in the fixed role order (D-048). With none left, the issue stays Ready.
    const choice = chooseForRun(s, issue.id, main);
    const agent = choice.agent;
    const adapter = agent && adapters[agent.harness];
    if (agent === undefined || adapter === undefined) {
      logNoHarness(issue.key, issue.id, choice.skipped);
      return;
    }
    noHarness.delete(issue.id);
    const stageQa = qa !== undefined && qa.parent.id === issue.id;
    const started =
      stageQa ||
      (await safely(`move ${issue.key} to In Progress`, () =>
        linear.moveTo(issue.id, "In Progress"),
      ));
    if (!started) return;
    const switched = switchLine(issue.key, main, agent, choice.record, choice.why);
    if (switched !== undefined) log(switched);
    if (juniorOnSenior) {
      log(
        `${issue.key}: no junior ${role} agent, running junior part on senior agent ${agentName}`,
      );
    }
    const switchReason =
      agent.harness === main.harness ? undefined : (choice.record?.reason ?? choice.why);

    const entry: InFlightRun = {
      issueId: issue.id,
      issueKey: issue.key,
      issueUrl: issue.url,
      role,
      agent: agentName,
      worktree: "",
      branch: "",
      startedAt: clock.now().toISOString(),
      pid,
    };
    s.inFlight.push(entry);
    idle.reset(qa?.parent.id ?? ownerId ?? issue.id);
    if (qa === undefined) partFailure.set(entry, trackFailure(agentName, issue.key));
    const lastEvidence = s.shipped?.[issue.id]?.evidence;
    if (lastEvidence !== undefined) runLastEvidence.set(issue.id, lastEvidence);
    // A part that runs again is no longer shipped: its state is not repaired (MET-128).
    if (s.shipped !== undefined) delete s.shipped[issue.id];
    runTitles.set(issue.id, issue.title);
    runFiles.set(issue.id, briefFiles(issue.description));
    if (partLevel !== undefined) runPartLevels.set(issue.id, partLevel);
    runDoneWhen.set(issue.id, briefDoneWhen(issue.description));
    runParents.set(issue.id, qa?.parent.id ?? ownerId ?? issue.id);
    metrics?.record({
      type: "link",
      issueId: issue.id,
      issueKey: issue.key,
      parentId: qa?.parent.id ?? ownerId ?? issue.id,
    });
    const fail = (error: unknown): Promise<void> =>
      finish(s, entry, {
        status: "error",
        exitCode: null,
        durationMs: 0,
        tokens: emptyTokenUsage(),
        error: message(error),
      });

    // Recorded before the worktree exists, so a crash from here on is re-queued.
    await save();

    if (qa !== undefined) {
      // QA always checks the PR head out afresh, so a worktree a pause kept is removed.
      const oldCheckout = s.interrupted.find(
        (e) => e.issueId === issue.id && kindOf(e.role, config.roles) === "qa",
      );
      if (oldCheckout !== undefined) {
        s.interrupted = s.interrupted.filter((e) => e !== oldCheckout);
        // A QA checkout is never kept: remove the old one even with local changes.
        await removeWithGuard(s, oldCheckout, oldCheckout.worktree, {
          force: true,
          resumable: false,
        });
        await save();
      }
      report.dispatched.push(issue.key);
      startQa(
        s,
        entry,
        issue,
        qa,
        agent,
        adapter,
        budget,
        switchReason,
        qaWorkflow ?? (await workflowFor(qa.parent.id)),
      );
      log(
        `${issue.key}: ${agentName} started QA of ${qa.parts.map((p) => p.key).join(", ")} on ${runClause(agent)}`,
      );
      return;
    }

    let run: AdapterRun;
    let resumed = false;
    const repo = repoOf(issue.description);
    runRepos.set(issue.id, repo);
    try {
      // A paused run's worktree is reused: createWorktree picks it back up on the same branch.
      const kept = s.interrupted.find((e) => e.issueId === issue.id);
      const worktree = await worktreesFor(repo).create({ issueKey: issue.key, title: issue.title });
      entry.worktree = worktree.path;
      entry.branch = worktree.branch;
      if (kept !== undefined) {
        s.interrupted = s.interrupted.filter((e) => e !== kept);
        if (kept.worktree !== worktree.path) {
          // The title, and so the branch, changed: the old worktree is not this run's.
          // Keep it and say so when it holds unshipped work, but it cannot be resumed.
          await removeWithGuard(s, kept, kept.worktree, { resumable: false });
        }
      }
      await save();
      // A part whose qaFeedback is set was sent back by QA or the merge gate (MET-156).
      const coldReason =
        review === undefined
          ? undefined
          : retryAtSenior
            ? "senior retry"
            : resumeColdReason(stored, agent.harness, worktree, adapter, agent.name);
      const resumeSessionId = coldReason === undefined ? stored?.sessionId : undefined;
      let prompt =
        resumeSessionId !== undefined && review !== undefined
          ? buildResumePrompt({ issue, review })
          : buildPartPrompt({
              agent,
              issue,
              branch: worktree.branch,
              ...(review ? { review } : {}),
              ...(memory ? { memory } : {}),
            });
      if (kept?.worktree === worktree.path) prompt += `\n\n${RESUMED_RUN_NOTE}`;
      const id = `${issue.key}-${(s.attempts[issue.id] ?? 0) + 1}`;
      if (globalDir !== undefined) {
        // Save the guard's excludes path before sync writes anything, so a crash between
        // the two does not make synced files look like uncommitted work.
        entry.excludesFile = excludesFileFor(globalDir, id, options.projectDir);
        await save();
      }
      // Before the agent starts, never in the adapter (D-002). A failure fails the run.
      const planRecord = s.partPlans?.[issue.id];
      const env = await prepareWorktree(
        worktree.path,
        id,
        agent,
        repo,
        planRecord === undefined ? undefined : formatPlanMarkdown(planRecord),
      );
      if (env !== undefined) runEnvs.set(issue.id, env);
      const task: Task = {
        id,
        title: `${issue.key}: ${issue.title}`,
        prompt,
        budgetMs: budget,
      };
      const partKind = kindOf(role, config.roles);
      if (partKind !== undefined) task.roleKind = partKind;
      const turnCap = maxTurnsFor(role, issue.size, config.limits, config.roles);
      if (turnCap !== undefined) task.maxTurns = turnCap;
      if (agent.model) task.model = agent.model;
      if (agent.effort) task.effort = agent.effort;
      if (env !== undefined) task.env = env;
      if (resumeSessionId !== undefined) {
        task.resumeSessionId = resumeSessionId;
        resumed = true;
      }
      const paused = await readPaused();
      if (paused || pausedNow) {
        entry.pausedAt = clock.now().toISOString();
        await finish(s, entry, {
          status: "cancelled",
          exitCode: null,
          durationMs: 0,
          tokens: emptyTokenUsage(),
        });
        return;
      }
      if (held(agent.harness)) {
        // Keep a previously paused worktree available for the eventual retry.
        if (kept?.worktree === entry.worktree) {
          s.interrupted.push(kept);
          entry.worktree = "";
        }
        await finish(
          s,
          entry,
          {
            status: "cancelled",
            exitCode: null,
            durationMs: 0,
            tokens: emptyTokenUsage(),
          },
          true,
        );
        return;
      }
      runHarnesses.set(issue.id, agent.harness);
      runSources.set(issue.id, linearClient);
      run = adapter.start(task, worktree.path);
      if (resumeSessionId !== undefined) {
        log(`${issue.key}: resuming ${harnessName(agent.harness)} session`);
      } else if (coldReason !== undefined) {
        log(`${issue.key}: cold run (${coldReason})`);
      }
      report.dispatched.push(issue.key);
    } catch (error) {
      await fail(error);
      return;
    }
    log(
      `${issue.key}: ${agentName} started on ${runClause(agent)} (${issue.size ?? "M"}, ${budget / 60_000} min)`,
    );
    const done = run.result.then(
      (result) => {
        noteRun(agent.harness, result, issue.key);
        return finish(s, entry, result, false, resumed);
      },
      (error) => fail(error),
    );
    const l: LiveRun = {
      key: issue.key,
      entry,
      run,
      done,
      title: issue.title,
      budgetMs: budget,
      tokens: 0,
      harness: agent.harness,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
      ...(switchReason === undefined ? {} : { switchReason }),
    };
    live.set(issue.id, l);
    follow(l, run);
    syncWatch();
    options.onChange?.();
    // Paused while this run was starting: stop it like the others.
    if (pausedNow) void pauseRuns();
  }

  /**
   * One QA round (docs/LOOP.md "QA"): each part's PR is checked out, tested and reviewed,
   * then settleQa moves the sub-issues. The round's worktree is recorded in the in-flight
   * entry, so a restart cleans it up. A pause aborts the round: it posts no review, counts
   * no QA failure, and the worktree in use is kept like a paused part's.
   */
  function startQa(
    s: LoopState,
    entry: InFlightRun,
    issue: LinkedIssue,
    qa: QaContext,
    agent: ResolvedAgentConfig,
    adapter: HarnessAdapter,
    budget: number,
    switchReason: string | undefined,
    workflow: ResolvedWorkflow,
  ): void {
    const maxRounds = workflow.qaMaxRounds;
    const abort = new AbortController();
    // D-092: the round's own lease counts its QA agent, so the agent starts on the raw adapter
    // and never takes a tick reservation or goes over max_runs.
    const slot = qa.slot;
    if (slot !== undefined) slot.taken = true;
    const inner = slot === undefined ? adapter : (options.adapters[adapter.id] ?? adapter);
    /** The QA agent's last run result, to tell a harness failure from a bad verdict (D-048). */
    let agentResult: RunResult | undefined;
    const l: LiveRun = {
      key: issue.key,
      entry,
      abort,
      done: Promise.resolve(),
      title: issue.title,
      budgetMs: budget,
      tokens: 0,
      harness: agent.harness,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
      ...(switchReason === undefined ? {} : { switchReason }),
    };
    // The QA agent's run is the live run while it lasts, so a pause cancels it.
    const qaAdapter: HarnessAdapter = {
      id: adapter.id,
      start(task, cwd) {
        const deferred = deferWhileHeld(adapter.id);
        if (deferred !== undefined) return deferred;
        const run = inner.start(task, cwd);
        const recordFailure = trackFailure(entry.agent, issue.key);
        l.run = run;
        follow(l, run);
        void run.result.then(
          (result) => {
            agentResult = result;
            recordFailure(result.status);
            noteRun(adapter.id, result, l.key);
          },
          () => recordFailure("error"),
        );
        const clear = (): void => {
          if (l.run === run) delete l.run;
        };
        void run.result.then(clear, clear);
        if (abort.signal.aborted) void run.cancel();
        return run;
      },
    };
    live.set(issue.id, l);
    syncWatch();
    options.onChange?.();
    l.done = (async () => {
      let result: QaRunResult | undefined;
      /** The Project repos and their checkouts, when a part runs `project` QA (D-097). */
      let project: ProjectQaContext | undefined;
      if (Object.values(qa.scopes).some((scope) => scope === "project")) {
        try {
          project = await qaProjectContext(issue.key);
        } catch (error) {
          // The same D-041 setup path: no QA failure and no review.
          result = {
            outcome: "error",
            reviews: qa.parts.map((part) => ({
              part,
              decision: "error" as const,
              failing: [],
              setup: true,
              error: `could not build the Project QA context: ${message(error)}`,
            })),
            tokens: emptyTokenUsage(),
          };
        }
      }
      if (result === undefined)
        try {
          result = await runQa(
            {
              qa: issue,
              parent: qa.parent,
              parts: qa.parts,
              approvedHeads: qa.approvedHeads,
              scopes: qa.scopes,
              budgetMs: budget,
              maxTurns: maxTurnsFor("qa", qa.parent.size, config.limits),
              round: (s.qaFailures[qa.parent.id] ?? 0) + 1,
              maxRounds,
              ...(s.reviewedHeads === undefined ? {} : { reviewedHeads: s.reviewedHeads }),
              evidence: shippedEvidence(s),
            },
            {
              github,
              githubFor: (repo) => githubFor(repo),
              worktrees,
              worktreesFor: (repo) => worktreesFor(repo),
              adapter: qaAdapter,
              agent,
              commands: config.qa,
              commandsFor: async (repo) => (await configFor(repo)).qa,
              repoFor: (part) => repoOf(part.description),
              roles: config.roles,
              ...(project === undefined ? {} : { project }),
              signal: abort.signal,
              ...(options.runCommand ? { runCommand: options.runCommand } : {}),
              now: () => clock.now().getTime(),
              onWorktree: (path) => {
                entry.worktree = path;
                void save();
              },
              ...(globalDir === undefined
                ? {}
                : {
                    // runQa wraps a throw in the same "sync failed" message as a part run.
                    prepare: async (worktree, runId, repo) =>
                      (
                        await syncWorktree({
                          repoDir: repo ?? repoDir,
                          globalDir,
                          worktree,
                          runId,
                          agent,
                          ...(options.projectDir ? { projectDir: options.projectDir } : {}),
                        })
                      ).env,
                  }),
              ...(memory ? { memory } : {}),
              log,
            },
          );
        } catch (error) {
          result = {
            outcome: "error",
            reviews: qa.parts.map((part) => ({
              part,
              decision: "error" as const,
              failing: [],
              error: message(error),
            })),
            tokens: emptyTokenUsage(),
          };
          if (abort.signal.aborted) result.cancelled = true;
        }
      if (result.cancelled === true) await requeueStopped(s, entry);
      recordUsage(
        s,
        qa.parent.id,
        issue.key,
        agent.name,
        result.tokens ?? emptyTokenUsage(),
        result.turns,
        result.usageUnknown === true,
      );
      if (result.cancelled === true) {
        await save();
        return;
      }
      // The switch reads the QA agent's own result, not its verdict (D-048).
      if (agentResult !== undefined) {
        if (agentResult.status === "ok") clearSwitch(issue.id);
        else {
          const why = switchWhy(agentResult);
          if (why !== undefined) recordSwitch(s, issue.id, agent.harness, why);
        }
      }
      // Each changes_requested verdict goes to the coordinator first (MET-287, D-068), unless
      // the pinned qa stage sends every failure straight to Needs input (MET-1078).
      const triaged =
        result.limited === true || workflow.qaOnFail === "needs_input"
          ? []
          : await triage.triageQa(s, issue, qa, result, agent.harness);
      const askOwner = () => triage.askOwner(issue, qa.parent, triaged);
      s.inFlight = s.inFlight.filter((e) => e !== entry);
      if (result.limited === true) {
        if (qa.parent.id === issue.id) {
          log(`${issue.key}: QA limited, it runs again`);
          await save();
          return;
        }
        // The QA agent's harness hit a usage limit: no review, no QA failure (MET-70).
        writingReady.add(issue.id);
        try {
          const moved = await moveToReadyDurably(s, issue.id, issue.key, `re-queue ${issue.key}`);
          // The run was already dropped above, so this one save clears both records.
          if (moved) clearRequeue(s, issue.id);
          log(`${issue.key}: QA limited, re-queued`);
          await save();
        } finally {
          writingReady.delete(issue.id);
        }
        return;
      }
      // The head QA judged, per part: the same head is not reviewed twice (D-040).
      for (const r of result.reviews) {
        if (r.pr === undefined || r.decision === "error") continue;
        s.reviewedHeads ??= {};
        const head: ReviewedHead = {
          sha: r.pr.headRefOid,
          verdict: r.decision === "approve" ? "approved" : "changes_requested",
        };
        // The cases survive the builder's ok run, which deletes qaFeedback (D-054).
        if (r.decision === "request_changes" && r.cases !== undefined && r.cases.length > 0) {
          head.cases = r.cases;
        }
        s.reviewedHeads[r.part.id] = head;
      }
      const judged = result.reviews.filter((r) => r.decision !== "error").length;
      if (judged > 0) metrics?.record({ type: "qa", parentId: qa.parent.id, judged });
      const record: PendingQa = {
        parentId: qa.parent.id,
        qaKey: issue.key,
        reviews: result.reviews.map(pendingQaReview),
        done: [],
      };
      s.pendingQa ??= {};
      s.pendingQa[issue.id] = record;
      if (record.reviews.some((review) => !review.done)) {
        log(`${issue.key}: QA ${result.outcome}, pending`);
        await askOwner();
        await save();
        return;
      }

      // Keep the verdict before starting Linear writes. The live run owns this first attempt.
      await save();
      const settled = await settleQa(s, { qa: issue, parent: qa.parent }, result, {
        linear,
        notifier,
        maxFailures: maxRounds,
        ...(workflow.qaOnFail === "needs_input" ? { onFail: "needs_input" as const } : {}),
        roles: config.roles,
        log,
        steps: {
          done: record.done,
          async mark(step: string) {
            record.done.push(step);
            await save();
          },
        },
      });
      await askOwner();
      if (settled === "pending") {
        log(`${issue.key}: QA ${result.outcome}, pending`);
        return;
      }
      delete s.pendingQa[issue.id];
      if (Object.keys(s.pendingQa).length === 0) delete s.pendingQa;
      log(`${issue.key}: QA ${result.outcome}, ${settled}`);
      // Each approved part is its own merge entry, pinned to the head QA reviewed (D-040).
      for (const r of result.reviews) {
        if (r.decision !== "approve" || r.pr === undefined) continue;
        s.merges = s.merges.filter((m) => !m.prs.some((p) => p.partId === r.part.id));
        s.merges.push(
          pendingMerge(issue, qa.parent, [r], clock.now(), (part) => repoOf(part.description)),
        );
      }
      await save();
    })().finally(() => {
      slot?.lease.release();
      live.delete(issue.id);
      syncWatch();
      options.onChange?.();
    });
    // Paused while this round was starting: stop it like the others.
    if (pausedNow) void pauseRuns();
  }

  /** Scope notes already logged, so each line logs once (D-084). */
  const scopeNotes = new Set<string>();

  /**
   * The effective review and QA scope of a part: the plan's choice in its body, the parent's
   * labels as read now, the docs-only skip from the files its PR changed at the last ship, and
   * the protected-path floor (D-084, D-102).
   */
  async function scopeOf(
    part: {
      id?: string;
      key: string;
      description: string;
      parentKey?: string | undefined;
      parentId?: string | undefined;
    },
    labels: readonly string[],
  ): Promise<EffectiveScope> {
    const changedFiles = part.id === undefined ? undefined : state?.shipped?.[part.id]?.files;
    const parentId =
      part.id !== undefined && state?.splits?.[part.id]?.self === true
        ? part.id
        : (part.parentId ?? parentIdForPart(part.id));
    const workflow = await workflowFor(parentId);
    const scope = effectiveScope({
      body: part.description,
      labels,
      protectedPaths: config.merge.protected_paths,
      project: await planProject(),
      workflow: scopeWorkflowOf(workflow),
      ...(changedFiles === undefined ? {} : { changedFiles }),
    });
    for (const note of scope.notes) {
      const who = note.startsWith("conflicting") ? (part.parentKey ?? part.key) : part.key;
      const line = `${who}: ${note}`;
      if (scopeNotes.has(line)) continue;
      scopeNotes.add(line);
      log(line);
    }
    return scope;
  }

  /**
   * A part with QA none gets no QA round. Once it is In Review at a head its reviewer approved
   * (or with review no), it goes straight to the merge gate. Also cancels a QA sub-issue that
   * covers no part that still needs QA, after a `qa:none` label (D-084).
   */
  async function advanceUnqaParts(s: LoopState): Promise<void> {
    for (const [parentId, record] of Object.entries(s.splits ?? {})) {
      // A build-time overlap holds the later parent: nothing of it starts, merges included.
      if (s.overlapHolds?.[parentId] !== undefined) continue;
      const self = record.self === true;
      const shipped = record.parts.filter((id) => s.shipped?.[id] !== undefined);
      if (shipped.length === 0 && record.qa === undefined) continue;
      let parent: Issue;
      try {
        parent = await linear.getIssue(parentId);
      } catch (error) {
        log(`${record.key}: could not read the parent for the QA scope: ${message(error)}`);
        continue;
      }
      if (!self && parent.state.toLowerCase() !== "in progress") continue;
      if (shipped.length === 0 && readScopeLabels(parent.labels).qa !== "none") continue;
      let children: LinkedIssue[] = [];
      let parts: LinkedIssue[];
      if (self) {
        parts = [{ ...parent, parentId, parentKey: parent.key, blockers: [] }];
      } else {
        try {
          children = await linear.listChildren(parentId);
        } catch (error) {
          log(`${record.key}: could not read the children for the QA scope: ${message(error)}`);
          continue;
        }
        parts = children.filter((child) => record.parts.includes(child.id));
      }
      for (const part of parts) {
        const info = s.shipped?.[part.id];
        if (info === undefined || part.state.toLowerCase() !== "in review") continue;
        const scope = await scopeOf(part, parent.labels);
        if (scope.qa !== "none") continue;
        const existing = s.merges.find((m) => m.prs.some((p) => p.partId === part.id));
        let pr: PullRequest | undefined;
        try {
          pr = await githubFor(repoOf(part.description)).findPrByHead(info.branch);
        } catch (error) {
          log(`${part.key}: could not read its PR for the merge: ${message(error)}`);
          continue;
        }
        if (pr === undefined) continue;
        if (existing?.prs.some((p) => p.partId === part.id && p.sha === pr.headRefOid)) continue;
        if (existing !== undefined && existing.qaId !== "") continue;
        // One review pass: an approval, or a send-back the builder has fixed (D-102).
        if (scope.review === "yes" && !reviewPassed(s.reviewerHeads?.[part.id], pr.headRefOid)) {
          continue;
        }
        s.merges = s.merges.filter((m) => !m.prs.some((p) => p.partId === part.id));
        s.merges.push(
          pendingMergeWithoutQa(part, parent, pr, clock.now(), repoOf(part.description)),
        );
        log(`${part.key}: QA none, queued for the merge gate`);
        await save();
      }
      // A qa:none label added after the split: the QA sub-issue may cover nothing now.
      const qaChild = children.find((child) => child.id === record.qa);
      const live = parts.filter(
        (part) => part.state.toLowerCase() !== "done" && !isCanceledState(part.state),
      );
      const everyNone =
        live.length > 0 &&
        (await Promise.all(live.map((part) => scopeOf(part, parent.labels)))).every(
          (scope) => scope.qa === "none",
        );
      if (
        qaChild !== undefined &&
        live.length > 0 &&
        ["ready", "backlog", "todo"].includes(qaChild.state.toLowerCase()) &&
        !s.inFlight.some((entry) => entry.issueId === qaChild.id) &&
        s.pendingQa?.[qaChild.id] === undefined &&
        !s.merges.some((m) => m.qaId === qaChild.id) &&
        everyNone
      ) {
        try {
          await linear.comment(
            qaChild.id,
            "**harnessd QA**: canceled. Every remaining part of this parent has QA none (D-084). Move it back to Ready to run QA again.\n",
          );
          // Canceled is no filing-rule state; the client matches the team's state by name.
          await linear.moveTo(qaChild.id, "Canceled" as WorkflowStateName);
          log(`${qaChild.key}: canceled, no part needs QA`);
          await safely("send the resolved notice", () =>
            notifier.notify(
              qaNothingToCheckNotice({
                parent,
                qa: qaChild,
                why: "every remaining part has QA none (D-084)",
              }),
            ),
          );
        } catch (error) {
          log(`could not cancel ${qaChild.key}: ${message(error)}`);
        }
      }
    }
  }

  /** Parents whose read failed and was logged, so a lasting error logs one line. */
  const parentReadFailed = new Set<string>();

  /**
   * The parent's state in lower case, read once per tick (`seen` lives for one tick). A read
   * error fails open: undefined lets the child run as before, and the error logs once until a
   * read succeeds.
   */
  async function parentStateCached(
    parentId: string,
    parentKey: string | undefined,
    seen: Map<string, string | undefined>,
  ): Promise<string | undefined> {
    if (seen.has(parentId)) return seen.get(parentId);
    let state: string | undefined;
    try {
      state = (await linear.getIssue(parentId)).state.toLowerCase();
      parentReadFailed.delete(parentId);
    } catch (error) {
      if (!parentReadFailed.has(parentId)) {
        parentReadFailed.add(parentId);
        log(`could not read the parent ${parentKey ?? parentId}: ${message(error)}`);
      }
    }
    seen.set(parentId, state);
    return state;
  }

  async function askOwnerGate(
    issue: LinkedIssue,
    gate: OwnerGate,
    feed: QuestionFeed,
    recorded: CoordinatorQuestionItem | undefined,
  ): Promise<void> {
    const owner = ownerIdOf(issue);
    const question =
      recorded ??
      (await feed.record({
        ...gate,
        source: "plan",
        issueId: owner ?? issue.id,
        issueKey: owner === issue.id ? issue.key : (issue.parentKey ?? issue.key),
        movedIssueIds: [issue.id],
      }));
    let stage = feed.planGateStage(question.id);
    if (stage === undefined) {
      const comment = [
        `**harnessd**: ${gate.question}`,
        ...(gate.options === undefined ? [] : ["", ...gate.options.map((option) => `- ${option}`)]),
        ...(gate.recommendation === undefined
          ? []
          : ["", `Recommendation: ${gate.recommendation}`]),
      ].join("\n");
      await linear.comment(issue.id, comment);
      await feed.savePlanGateStage(question.id, "commented");
      stage = "commented";
    }
    if (stage === "commented") {
      if (issue.state.toLowerCase() === "ready") {
        await toNeedsInput(issue, {
          reason: `Owner answer required: ${gate.question}`,
          next: NEXT_STEP.answer,
        });
      }
      await feed.savePlanGateStage(question.id, "moved");
      stage = "moved";
    }
    if (stage === "moved") {
      await notifier.notify({
        kind: "needs_input",
        issue: { key: issue.key, url: issue.url },
        prs: [],
        reason: "owner answer required",
        detail: gate.question,
      });
      await feed.savePlanGateStage(question.id, "notified");
    }
  }

  /** Ready sub-issues in priority order, plus parked gates whose writes may need recovery. */
  async function dispatchEligible(
    s: LoopState,
    report: TickReport,
    waiting: Set<string>,
    parentStates: Map<string, string | undefined>,
    gateAttempts: Set<string>,
  ): Promise<void> {
    const max = config.limits.max_concurrent;
    if (pausedNow) return;
    const candidates = await linear.listReadyContaining(
      PART_MARKER_PREFIX,
      options.questions === undefined ? undefined : OWNER_GATE_HEADING,
    );
    // D-110: a Ready self issue keeps its stored plan when its split record was dropped, for
    // example after a Canceled move. Rebuild the record and dispatch it; without a stored plan
    // leave the body unchanged and move it to Needs input.
    for (const issue of candidates) {
      if (s.splits?.[issue.id] !== undefined) continue;
      if (!isSelfDescription(issue.description)) continue;
      if (readPartMarker(issue.description, config.roles) === undefined) continue;
      const stored = s.partPlans?.[issue.id];
      if (stored === undefined) {
        const moved = await safely(`move ${issue.key} to Needs input`, () =>
          toNeedsInput(issue, {
            reason: "The self issue has no stored plan",
            next: NEXT_STEP.plan,
          }),
        );
        if (moved) log(`${issue.key}: no stored plan for the self issue, moved to Needs input`);
        continue;
      }
      const files = [...new Set(stored.plan.files.map(repoPath).filter((file) => file !== ""))];
      s.splits ??= {};
      s.splits[issue.id] = {
        key: issue.key,
        parts: [issue.id],
        self: true,
        files,
        at: clock.now().toISOString(),
      };
      await save();
    }
    const { ids: admitted, parents: holders, waits } = await admitParents(s);
    for (const issue of candidates) {
      if (pausedNow) break;
      if (s.inFlight.some((e) => e.issueId === issue.id)) continue;
      const marker = readPartMarker(issue.description, config.roles);
      if (options.studioBoard !== undefined && marker !== undefined)
        studioRoles.set(issue.id, marker.role);
      // An outside error holds this issue until its backoff ends (D-068).
      if (stillWaiting(s.triage?.backoff?.[issue.id], clock.now())) continue;
      // A review whose settlement is unfinished still owns the part: a Ready move may have
      // landed before a timeout, so do not start its builder without the findings (MET-230).
      if (
        s.pendingReview?.[issue.id] !== undefined ||
        s.pendingReviewSettle?.[issue.id] !== undefined
      )
        continue;
      if (
        s.pendingQa?.[issue.id] !== undefined ||
        Object.values(s.pendingQa ?? {}).some((record) =>
          record.reviews.some((review) => review.partId === issue.id),
        )
      )
        continue;
      if (marker === undefined) continue;
      const ownerId = ownerIdOf(issue);
      const parentRecord = ownerId === undefined ? undefined : s.splits?.[ownerId];
      // A self issue whose record is gone (Done or Canceled before) is left alone (D-110).
      if (parentRecord === undefined && isSelfDescription(issue.description)) continue;
      // A child the parent's split record does not list belongs to an older plan: leave it
      // alone, with no move and no comment (MET-217). A parent without a record keeps D-050's
      // "runs as before".
      if (
        parentRecord !== undefined &&
        !parentRecord.parts.includes(issue.id) &&
        parentRecord.qa !== issue.id
      ) {
        continue;
      }
      // A part of a Ready parent with no split record is left by a split that never finished:
      // the next split does not reuse it, so it never runs (MET-289, MET-275). A child of a
      // Done or Canceled parent lost its record with the parent: it belongs to an older plan
      // and is left alone too, with no move and no comment (MET-421).
      if (parentRecord === undefined && issue.parentId !== undefined) {
        const parentState = await parentStateCached(issue.parentId, issue.parentKey, parentStates);
        if (
          parentState === "done" ||
          (parentState !== undefined && isCanceledState(parentState)) ||
          parentState === "ready"
        ) {
          continue;
        }
      }
      // Only an admitted in-flight parent's parts and QA start (D-050, D-108). A parent
      // without a split record was not split by the loop, so its parts keep running as before.
      // A part of a parent with no slot logs the wait line once per change.
      if (ownerId !== undefined && s.splits?.[ownerId] !== undefined && !admitted.has(ownerId)) {
        const wait = waits.get(ownerId);
        if (wait === undefined) {
          noteWait(issue.id, issue.key, holders, waiting);
        } else {
          noteAgentWait(
            issue.id,
            issue.key,
            parentWaitText(wait, parentRecord?.key ?? issue.parentKey ?? ownerId),
            waiting,
          );
        }
        continue;
      }
      const ready = issue.state.toLowerCase() === "ready";
      if (kindOf(marker.role, config.roles) !== "qa") {
        if (issue.blockedBy.length > 0) continue;
        const gate = readOwnerGate(issue.description);
        if (gate.status === "waiting") {
          if (issue.blockers.some((blocker) => blocker.state.toLowerCase() !== "done")) continue;
          if (gateAttempts.has(issue.id)) continue;
          const feed = options.questions;
          if (feed !== undefined && gate.gate !== undefined) {
            const details = gate.gate;
            const question = await feed.planQuestionForPart(issue.id, details.question);
            if (
              question === undefined ||
              (feed.planGateStage(question.id) !== "notified" &&
                feed.answerOf(question.id) === undefined &&
                !feed.isAnswerInFlight(question.id))
            ) {
              gateAttempts.add(issue.id);
              await safely(`ask the owner gate for ${issue.key}`, () =>
                askOwnerGate(issue, details, feed, question),
              );
              continue;
            }
          }
          if (ready) {
            waiting.add(issue.id);
            if (waited.get(issue.id) !== "owner answer") {
              waited.set(issue.id, "owner answer");
              log(`${issue.key} waits for an owner answer`);
            }
          }
          continue;
        }
        if (s.inFlight.length >= max) continue;
      }
      if (!ready) continue;
      let qa: QaContext | undefined;
      if (kindOf(marker.role, config.roles) === "qa") {
        const parentId = issue.parentId;
        if (parentId === undefined) continue;
        // Per-part QA: review each part that is In Review at a head QA has not approved.
        // A part whose PR head did not change since its approval is not reviewed again (D-040).
        // With a split record, only the record's parts are reviewed, never an older plan's
        // marked child (MET-217).
        const record = s.splits?.[parentId];
        const children = (await linear.listChildren(parentId)).filter((child) =>
          record === undefined ? isWorkPart(child, config.roles) : record.parts.includes(child.id),
        );
        qa = await qaContextFor(s, report, waiting, issue, parentId, children);
        if (qa === undefined) continue;
      }
      // D-092: a part or QA round needs the Project's slot and a daemon run slot. A part of a
      // parent with no split record runs as before D-050, outside the Project slots.
      if (!admitRun(s, qa === undefined ? "part" : "qa", parentRecord !== undefined)) continue;
      if (qa !== undefined && !admitQa(qa)) continue;
      try {
        await dispatch(s, issue, marker.role, qa, report, waiting);
      } finally {
        // A round that did not start gives its slot back at once.
        if (qa?.slot !== undefined && !qa.slot.taken) qa.slot.lease.release();
      }
    }
    await dispatchStageQa(s, report, waiting, admitted);
  }

  /**
   * The QA round for the parts In Review at a head QA has not approved (D-040, D-084, D-102),
   * or undefined when nothing can run now. A part whose review is pending gets it first.
   */
  async function qaContextFor(
    s: LoopState,
    report: TickReport,
    waiting: Set<string>,
    qaIssue: Pick<LinkedIssue, "id" | "key">,
    parentId: string,
    children: readonly LinkedIssue[],
  ): Promise<QaContext | undefined> {
    const parts: LinkedIssue[] = [];
    const pendingReview: LinkedIssue[] = [];
    const pendingPrs = new Map<string, PullRequest>();
    const approvedHeads: Record<string, string> = {};
    const scopes: Record<string, PartQa> = {};
    // The parent's labels are read again on every tick (D-084).
    let labels: readonly string[] = [];
    try {
      labels = (await linear.getIssue(parentId)).labels;
    } catch (error) {
      log(`${qaIssue.key}: could not read the parent, retrying next tick: ${message(error)}`);
      return undefined;
    }
    for (const part of children) {
      if (part.state.toLowerCase() !== "in review") continue;
      const scope = await scopeOf(part, labels);
      // A part with QA none gets no QA round; the merge path takes it (D-084).
      if (scope.qa === "none") continue;
      let pr: PullRequest | undefined;
      try {
        pr = await githubFor(repoOf(part.description)).findPrForIssue(part.key);
      } catch (error) {
        log(`${qaIssue.key}: could not read the PR of ${part.key}: ${message(error)}`);
        continue;
      }
      // The reviewer judges the head before QA (MET-226, D-060). Check it first: an old
      // part whose head QA already approved, but which no reviewer has judged, must get
      // its review instead of being skipped (MET-233).
      // A part with review no needs no reviewer approval at its head (D-084). One review
      // pass: an approval, or a send-back the builder has fixed, lets QA start (D-102).
      if (
        pr === undefined ||
        (scope.review === "yes" && !reviewPassed(s.reviewerHeads?.[part.id], pr.headRefOid))
      ) {
        pendingReview.push(part);
        if (pr !== undefined) pendingPrs.set(part.id, pr);
        continue;
      }
      // Skip the QA run only when both approved the same current head. The merge entry
      // stays pinned to the head QA reviewed, so the gate merges once the reviewer
      // approves that same head (D-040, D-060).
      const reviewed = s.reviewedHeads?.[part.id];
      if (reviewed?.verdict === "approved" && reviewed.sha === pr.headRefOid) continue;
      parts.push(part);
      approvedHeads[part.id] = pr.headRefOid;
      scopes[part.id] = scope.qa;
    }
    if (pendingReview.length > 0) {
      // A part the normal review dispatch cannot see still gets its review (MET-226).
      await reviewRound.backfillReviews(s, report, pendingReview, pendingPrs);
      noteReviewWait(qaIssue.id, qaIssue.key, pendingReview, waiting);
      return undefined;
    }
    if (parts.length === 0 || s.inFlight.length >= config.limits.max_concurrent) return undefined;
    let parent: Issue;
    try {
      parent = await linear.getIssue(parentId);
    } catch (error) {
      log(`${qaIssue.key}: could not read the parent, retrying next tick: ${message(error)}`);
      return undefined;
    }
    return { parent, parts, approvedHeads, scopes };
  }

  /** QA as a stage (D-110): QA of each admitted self issue In Review, on its own PR. */
  async function dispatchStageQa(
    s: LoopState,
    report: TickReport,
    waiting: Set<string>,
    admitted: ReadonlySet<string>,
  ): Promise<void> {
    for (const [id, record] of Object.entries(s.splits ?? {})) {
      if (pausedNow) break;
      if (record.self !== true) continue;
      if (!admitted.has(id)) continue;
      if (s.inFlight.some((e) => e.issueId === id) || live.has(id)) continue;
      if (s.pendingQa?.[id] !== undefined) continue;
      if (s.pendingReview?.[id] !== undefined || s.pendingReviewSettle?.[id] !== undefined)
        continue;
      if (stillWaiting(s.triage?.backoff?.[id], clock.now())) continue;
      if ((s.merges ?? []).some((entry) => entry.prs.some((pr) => pr.partId === id))) continue;
      let issue: Issue;
      try {
        issue = await linear.getIssue(id);
      } catch (error) {
        log(`${record.key}: could not read it for QA: ${message(error)}`);
        continue;
      }
      if (issue.state.toLowerCase() !== "in review") continue;
      const self: LinkedIssue = { ...issue, parentId: id, parentKey: issue.key, blockers: [] };
      const qa = await qaContextFor(s, report, waiting, self, id, [self]);
      if (qa === undefined) continue;
      if (!admitRun(s, "qa", true)) continue;
      if (!admitQa(qa)) continue;
      try {
        await dispatch(s, self, (await workflowFor(id)).roles.qa ?? "qa", qa, report, waiting);
      } finally {
        // A round that did not start gives its slot back at once.
        if (qa.slot !== undefined && !qa.slot.taken) qa.slot.lease.release();
      }
    }
  }

  /** Re-plans one part after its builder reported the plan is wrong (D-109). */
  async function replanPart(
    s: LoopState,
    part: LinkedIssue,
    record: PartPlanRecord,
    report: TickReport,
  ): Promise<void> {
    const pending = record.pending;
    if (pending === undefined) return;
    const reason = pending.reason;
    let parent: Issue;
    try {
      parent = await linear.getIssue(record.parentId);
    } catch (error) {
      log(`${part.key}: could not read the parent for the re-plan: ${message(error)}`);
      return;
    }
    const workflow = await workflowFor(record.parentId);
    const name = planningAgentName(config, workflow.roles.plan);
    if (name === undefined) {
      log(`no agent has role ${workflow.roles.plan ?? "architect or coordinator"}`);
      return;
    }
    const choice = chooseForRun(s, part.id, resolveAgentConfig(config, name));
    const agent = choice.agent;
    const harness = agent && adapters[agent.harness];
    if (agent === undefined || harness === undefined) {
      logNoHarness(part.key, part.id, choice.skipped);
      return;
    }
    const splitPartIds = new Set(s.splits?.[record.parentId]?.parts ?? []);
    const siblings = Object.entries(s.partPlans ?? {})
      .filter(([id, entry]) => entry.parentId === record.parentId && splitPartIds.has(id))
      .map(([, entry]) => entry)
      .sort((a, b) => a.index - b.index);
    const index = siblings.findIndex((entry) => entry.key === record.key);
    const onIssue = s.splits?.[record.parentId]?.self === true;
    const result = await planIssue(parent, {
      adapter: tracked(harness),
      agent,
      context: await loadContext(),
      cwd: repoDir,
      calls: record.calls,
      log,
      maxTurns: maxTurnsFor("coordinator", parent.size, config.limits),
      protectedPaths: config.merge.protected_paths,
      repos: projectRepos,
      project: await planProject(),
      roles: config.roles,
      agents: config.agents,
      replan: {
        parts: onIssue
          ? [{ ...record.plan, doneWhen: record.doneWhen.map((_, i) => i + 1) }]
          : siblings.map((entry) => entry.plan),
        index: onIssue ? 0 : index,
        reason,
        partKey: part.key,
      },
      ...(workflow.roles.build === undefined ? {} : { roleOverride: workflow.roles.build }),
    });
    recordUsage(
      s,
      record.parentId,
      record.parentKey,
      agent.name,
      result.tokens ?? emptyTokenUsage(),
      result.turns,
      result.usageUnknown === true,
    );
    if (pausedNow) {
      log(`${part.key}: paused, re-plan not saved`);
      return;
    }
    if (result.source === "limited" || result.source === "harness") {
      if (result.switchReason !== undefined) {
        recordSwitch(s, part.id, agent.harness, result.switchReason);
      }
      log(
        result.source === "limited"
          ? `${part.key}: re-plan limited, retrying next tick`
          : `${part.key}: re-plan failed, retrying next tick: ${result.error ?? "unknown"}`,
      );
      return;
    }
    if (result.source === "bad") {
      delete record.pending;
      const errors = result.errors ?? [result.error ?? "unknown"];
      const checks = result.checks ?? [];
      const detail = planRejectionDetail(checks, errors);
      await escalate(
        part,
        "re-plan",
        detail,
        `**harnessd**: the architect could not fix the plan of ${part.key}: ${detail} (D-109).`,
        { reason: `Re-plan rejected: ${detail}`, next: NEXT_STEP.plan },
      );
      report.escalated.push(part.key);
      log(`${part.key}: re-plan rejected twice, Needs input`);
      return;
    }
    const fixed = result.parts[0];
    if (fixed === undefined) return;
    if (fixed.size === "L") {
      delete record.pending;
      const why = `the plan still has L parts: ${fixed.title}`;
      await escalate(
        part,
        "re-plan",
        why,
        `**harnessd**: the architect could not fix the plan of ${part.key}: ${why} (D-109).`,
        { reason: `Re-plan rejected: ${why}`, next: NEXT_STEP.plan },
      );
      report.escalated.push(part.key);
      log(`${part.key}: re-plan rejected: ${why}, Needs input`);
      return;
    }
    const keptPlan = {
      ...fixed,
      role: record.plan.role,
      level: record.plan.level ?? "senior",
    };
    const markerId = readPartMarker(part.description, config.roles)?.id ?? record.plan.role;
    const body = onIssue
      ? formatSelfDescription({
          issue: parent,
          part: keptPlan,
          doneWhen: record.doneWhen,
          calls: record.calls,
          repos: projectRepos,
        })
      : formatPartDescription(
          parent,
          {
            ...fixed,
            role: record.plan.role,
            level: record.plan.level ?? "senior",
            calls: record.calls.map((_, i) => i + 1),
          },
          markerId,
          record.calls,
          projectRepos,
        );
    if (
      !(await safely(`update the plan of ${part.key}`, () =>
        linear.updateDescription(part.id, body),
      ))
    ) {
      return;
    }
    const now = clock.now().toISOString();
    const replans = (record.replans ?? 0) + 1;
    record.plan = keptPlan;
    if (!onIssue) record.doneWhen = partDoneWhen(parent, fixed);
    record.version += 1;
    record.at = now;
    record.replans = replans;
    delete record.pending;
    const split = s.splits?.[record.parentId];
    if (split !== undefined) {
      split.files = [
        ...new Set(
          siblings.flatMap((entry) => entry.plan.files.map(repoPath).filter((file) => file !== "")),
        ),
      ];
    }
    await save();
    await safely(`comment on ${part.key}`, () =>
      linear.comment(
        part.id,
        `**harnessd**: the architect re-planned this part (plan v${record.version}, re-plan ${replans} of 2, D-109). The builder said: "${reason}"`,
      ),
    );
    log(`${part.key}: re-planned by ${agent.name} (re-plan ${replans} of 2)`);
  }

  // --- grill and split ----------------------------------------------------

  async function splitOne(
    issue: Issue,
    context: GrillContext,
    report: TickReport,
    shouldGrill: boolean,
    knownChildren?: LinkedIssue[],
  ): Promise<void> {
    const s = state;
    if (s === undefined) return;
    // A `role:<name>` label is read before the plan run: an invalid one is an error before
    // any plan is spent, with one comment and one notice (D-101).
    const roleLabel = readRoleLabel(issue.labels, config.roles);
    if (roleLabel.error !== undefined) {
      await escalate(
        issue,
        "role label",
        roleLabelErrorText(roleLabel.error),
        roleLabelComment(issue, roleLabel.error, roleLabel.builders),
        {
          reason: `Role label error: ${roleLabelErrorText(roleLabel.error)}`,
          next: NEXT_STEP.roleLabel(issue.key),
        },
      );
      report.escalated.push(issue.key);
      return;
    }
    // The pick-up from Ready pins the current workflow version at the grill start (MET-1078).
    // An existing pin stays (a retry, Needs input, a send-back); an old parent with no pin
    // reads as version 1 and is never repinned.
    if (shouldGrill && s.workflowPins?.[issue.id] === undefined) {
      try {
        const current = await workflowStore.current();
        s.workflowPins ??= {};
        s.workflowPins[issue.id] = { version: current.version, at: clock.now().toISOString() };
        await save();
      } catch (error) {
        log(`${issue.key}: could not pin the workflow version: ${message(error)}`);
      }
    }
    const workflow = await workflowFor(issue.id);
    const grillRole = workflow.roles.grill;
    const name = planningAgentName(config, grillRole);
    if (name === undefined) {
      log(`no agent has role ${grillRole ?? "architect or coordinator"}`);
      return;
    }
    const main = resolveAgentConfig(config, name);
    const record = s.splits?.[issue.id];
    // The next coordinator harness in the fixed order (D-048).
    const choice = chooseForRun(s, issue.id, main);
    const agent = choice.agent;
    const harness = agent && adapters[agent.harness];
    if (agent === undefined || harness === undefined) {
      logNoHarness(issue.key, issue.id, choice.skipped);
      return;
    }
    noHarness.delete(issue.id);
    const switched = switchLine(issue.key, main, agent, choice.record, choice.why);
    if (switched !== undefined) log(switched);
    const adapter = tracked(harness);
    // The first grill is the pick-up from Ready; the recorder keeps the first time (MET-288).
    if (shouldGrill) {
      metrics?.record({ type: "picked", parentId: issue.id, key: issue.key });
      recordStudioStop(issue.id, "plan");
    }

    // The children before this tick's grill. A marked child that was already here is an old
    // part, even when its marker matches the new plan (MET-216).
    const before = shouldGrill ? (knownChildren ?? (await linear.listChildren(issue.id))) : [];
    const beforeIds = new Set(before.map((child) => child.id));
    // A parent without a record that still has marked children is grilled afresh, and the old
    // children are left alone. One line names them before the grill (MET-217).
    if (shouldGrill && record === undefined) {
      const oldParts = before.filter(
        (child) => readPartMarker(child.description, config.roles) !== undefined,
      );
      if (oldParts.length > 0) {
        log(`${issue.key}: old parts not reused: ${oldParts.map((child) => child.key).join(", ")}`);
      }
    }
    let plan: SplitPlan = { parts: [], source: "model" };
    /** The grill's calls, rendered into each new part body (D-044). */
    let grillCalls: Call[] = [];
    /** What happened to the grill's proposed Done-when list, for a plan rejection (MET-253). */
    let normalizedProposal: NormalizedProposal | undefined;
    // splitReady's grill flag, not the presence of marked children, decides the path. A parent
    // with a split record finishes its interrupted split without grilling again (MET-154).
    if (shouldGrill) {
      const grill = await grillIssue(issue, {
        adapter,
        agent,
        context,
        cwd: repoDir,
        linear,
        notifier,
        decisions,
        maxTurns: maxTurnsFor("coordinator", issue.size, config.limits),
        needsInput: toNeedsInput,
      });
      grillCalls = grill.calls;
      if (state !== undefined) {
        recordUsage(
          state,
          issue.id,
          issue.key,
          agent.name,
          grill.tokens ?? emptyTokenUsage(),
          grill.turns,
          grill.usageUnknown === true,
        );
      }
      if (pausedNow) {
        log(`${issue.key}: paused, split skipped`);
        return;
      }
      if (grill.outcome === "limited") {
        if (grill.switchReason !== undefined) {
          recordSwitch(s, issue.id, agent.harness, grill.switchReason);
        }
        log(`${issue.key}: grill limited, the issue stays Ready`);
        return;
      }
      if (grill.normalizedDoneWhenError !== undefined) {
        normalizedProposal = {
          status: "ignored",
          why: grill.normalizedDoneWhenError,
          ...(grill.normalizedDoneWhenProposal === undefined
            ? {}
            : { items: [...grill.normalizedDoneWhenProposal] }),
        };
        log(`${issue.key}: normalized Done when ignored (${grill.normalizedDoneWhenError})`);
      }
      if (grill.outcome === "needs_input") {
        if (grill.normalizedDoneWhen !== undefined) {
          log(`${issue.key}: normalized Done when ignored (the grill escalated)`);
        }
        report.escalated.push(issue.key);
        clearSwitch(issue.id);
        // The escalation's question becomes a card in the coordinator chat (MET-315):
        // recorded after the escalation's own writes, which grillIssue already made.
        const escalated = grill.escalation;
        const feed = options.questions;
        if (feed !== undefined && escalated !== null) {
          await safely("record the question in the coordinator chat", () =>
            feed.record({
              source: "grill",
              trigger: escalated.trigger,
              question: escalated.question,
              ...(escalated.options === undefined ? {} : { options: [...escalated.options] }),
              ...(escalated.recommendation === undefined
                ? {}
                : { recommendation: escalated.recommendation }),
              issueKey: issue.key,
              issueId: issue.id,
              movedIssueIds: [issue.id],
            }),
          );
        }
        log(`${issue.key}: grill escalated, Needs input`);
        return;
      }
      if (grill.outcome === "error") {
        if (grill.switchReason !== undefined) {
          recordSwitch(s, issue.id, agent.harness, grill.switchReason);
        }
        log(`${issue.key}: grill failed, retrying next tick: ${grill.error ?? "unknown"}`);
        return;
      }
      const normalized = checkNormalizedDoneWhen(
        issue.doneWhen.map((item) => item.text),
        grill.normalizedDoneWhen,
        false,
      );
      if (normalized.ignored !== undefined) {
        const proposed = normalized.proposed ?? grill.normalizedDoneWhen;
        normalizedProposal = {
          status: "ignored",
          why: normalized.ignored,
          ...(proposed === undefined ? {} : { items: [...proposed] }),
        };
        log(`${issue.key}: normalized Done when ignored (${normalized.ignored})`);
      } else if (normalized.items !== undefined) {
        // The comment first, then the description, then plan from the re-parsed issue (D-063).
        // A failed comment writes nothing, so the next tick retries instead of planning from a
        // saved list whose old/new comment is missing.
        try {
          const fresh = await linearClient.getIssue(issue.id);
          if (doneWhenChanged(fresh.doneWhen, issue.doneWhen)) {
            log(
              `${issue.key}: normalized Done when ignored (the checklist changed during the grill)`,
            );
            return;
          }
          await linear.comment(
            issue.id,
            formatNormalizedDoneWhenComment(fresh.doneWhen, normalized.items),
          );
          // A newer edit between the comment and the save wins: re-read the description and
          // leave it in place when its checklist changed, rather than overwrite it.
          const current = await linearClient.getIssue(issue.id);
          if (doneWhenChanged(current.doneWhen, fresh.doneWhen)) {
            log(
              `${issue.key}: normalized Done when not saved, the checklist changed while ` +
                "commenting; the issue stays Ready",
            );
            return;
          }
          await linear.updateDescription(
            issue.id,
            replaceDoneWhen(current.description, normalized.items),
          );
          issue = await linearClient.getIssue(issue.id);
          normalizedProposal = { status: "saved", items: [...normalized.items] };
        } catch (error) {
          log(
            `${issue.key}: normalized Done when not saved, the issue stays Ready: ${(error as Error).message}`,
          );
          return;
        }
      }
      // The plan re-resolves the planning agent at its start (QA case C1): the grill in
      // flight kept the harness and model it started with, and a team save or a switch
      // during the grill must reach the next planning run.
      const planRole = workflow.roles.plan;
      const planName = planningAgentName(config, planRole);
      if (planName === undefined) {
        log(`no agent has role ${planRole ?? "architect or coordinator"}`);
        return;
      }
      const planChoice = chooseForRun(s, issue.id, resolveAgentConfig(config, planName));
      const planAgent = planChoice.agent;
      const planHarness = planAgent && adapters[planAgent.harness];
      if (planAgent === undefined || planHarness === undefined) {
        logNoHarness(issue.key, issue.id, planChoice.skipped);
        return;
      }
      const planAdapter = tracked(planHarness);
      if (planAgent.harness !== agent.harness) {
        log(`${issue.key}: plan runs on ${harnessName(planAgent.harness)}`);
      }
      plan = await planIssue(issue, {
        adapter: planAdapter,
        agent: planAgent,
        context,
        cwd: repoDir,
        calls: grill.calls,
        log,
        maxTurns: maxTurnsFor("coordinator", issue.size, config.limits),
        protectedPaths: config.merge.protected_paths,
        repos: projectRepos,
        project: await planProject(),
        roles: config.roles,
        agents: config.agents,
        ...(workflow.roles.build === undefined ? {} : { roleOverride: workflow.roles.build }),
      });
      if (state !== undefined) {
        recordUsage(
          state,
          issue.id,
          issue.key,
          planAgent.name,
          plan.tokens ?? emptyTokenUsage(),
          plan.turns,
          plan.usageUnknown === true,
        );
      }
      if (pausedNow) {
        log(`${issue.key}: paused, split skipped`);
        return;
      }
      if (plan.source === "limited") {
        if (plan.switchReason !== undefined) {
          // The plan's own harness, not the grill's: a mid-grill team save may have
          // moved the plan (review R1), and D-048 must record the harness that failed.
          recordSwitch(s, issue.id, planAgent.harness, plan.switchReason);
        }
        log(`${issue.key}: plan limited, the issue stays Ready`);
        return;
      }
      if (plan.source === "harness") {
        if (plan.switchReason !== undefined) {
          recordSwitch(s, issue.id, planAgent.harness, plan.switchReason);
        }
        log(`${issue.key}: plan failed, retrying next tick: ${plan.error ?? "unknown"}`);
        return;
      }
      if (plan.source === "bad") {
        // Two unusable plans: one comment, one notice, no sub-issue, Needs input (MET-160).
        // Each failing rule is named once with its decision and fix (MET-253).
        const errors = plan.errors ?? [plan.error ?? "unknown"];
        const checks = plan.checks ?? [];
        await escalate(
          issue,
          "split",
          planRejectionDetail(checks, errors),
          planRejectionComment(issue, errors, checks, normalizedProposal),
          {
            reason: `Plan rejected twice: ${planRejectionDetail(checks, errors)}`,
            next: NEXT_STEP.plan,
          },
        );
        report.escalated.push(issue.key);
        return;
      }
      const tooBig = plan.parts.filter((p) => p.size === "L");
      if (tooBig.length > 0) {
        const why = `the plan still has L parts: ${tooBig.map((p) => p.title).join("; ")}`;
        await escalate(
          issue,
          "split",
          "an L issue did not split into S or M parts",
          `**Coordinator split**: needs input. ${issue.key} must be split into S or M parts before it runs (D-014), but ${why}. Split it by hand or reword it so it splits.`,
          { reason: `Plan rejected: ${why}`, next: NEXT_STEP.plan },
        );
        report.escalated.push(issue.key);
        return;
      }
    }

    const splitOptions: SplitOptions = {
      protectedPaths: config.merge.protected_paths,
      protectedPathsFor: async (name) => {
        const repo = repoByName.get(name);
        if (repo === undefined) return config.merge.protected_paths;
        try {
          return (await configFor(repo.path)).merge.protected_paths;
        } catch (error) {
          log(
            `${repo.name}: could not read its [merge] config for the level floor: ${message(error)}`,
          );
          return config.merge.protected_paths;
        }
      },
      log,
      repos: projectRepos,
      project: await planProject(),
      roles: config.roles,
      ...(workflow.roles.build === undefined ? {} : { roleOverride: workflow.roles.build }),
      workflow: scopeWorkflowOf(workflow),
    };
    // D-110: one builder per issue. A record without `self` finishes on the old split path.
    if (record?.self === true || (record === undefined && options.legacySplit !== true)) {
      await buildOnIssue(
        s,
        issue,
        shouldGrill ? plan : undefined,
        grillCalls,
        splitOptions,
        report,
      );
      return;
    }

    // Read the children again after the grill and plan, then pass only the explicit reuse set.
    // A record names the current split; without one, this tick's plan does. Every other child
    // is left alone, never reused (MET-216). The post-grill read is a direct read: grill and
    // plan can change children mid-tick, and it is still counted for transport errors (D-096).
    // On a source with no tick read an interrupted split reads directly here too, so a child
    // canceled between the early read and the repair is not reused (review R3).
    const children = shouldGrill
      ? await linear.listChildrenFresh(issue.id)
      : tickRead === undefined
        ? await linear.listChildren(issue.id)
        : (knownChildren ?? (await linear.listChildren(issue.id)));
    const fresh = children.filter(isLiveChild);
    let reuse: LinkedIssue[];
    if (record !== undefined) {
      // The record's own order is the plan order the split was built with (D-049).
      const byId = new Map(fresh.map((child) => [child.id, child]));
      reuse = [
        ...record.parts.map((id) => byId.get(id)),
        ...(record.qa === undefined ? [] : [byId.get(record.qa)]),
      ].filter((child): child is LinkedIssue => child !== undefined);
    } else {
      const roleOverride = workflow.roles.build ?? roleLabel.role;
      const planParts =
        roleOverride === undefined
          ? plan.parts
          : plan.parts.map((part) =>
              part.role === roleOverride ? part : { ...part, role: roleOverride },
            );
      const markers = new Set(partIds(planParts));
      reuse = fresh.filter((child) => {
        if (beforeIds.has(child.id)) return false;
        const marker = readPartMarker(child.description, config.roles);
        return (
          marker !== undefined &&
          kindOf(marker.role, config.roles) !== "qa" &&
          markers.has(marker.id)
        );
      });
    }
    // A part the post-grill read found and this split reuses must be in the shared read before
    // the split adds its new successor, so the successor's blockedBy names a row dispatch can
    // see and the second dispatch pass leaves it blocked (D-094, review R1).
    if (tickRead !== undefined) {
      for (const child of reuse) tickRead.add(child);
    }
    const result = await splitIssue(issue, plan.parts, linear, reuse, grillCalls, splitOptions);
    if (state !== undefined) {
      state.splits ??= {};
      // A re-split keeps the record's first time: admission is oldest first (D-050). Only a
      // new record, after the owner canceled every part, gets a new time (MET-210).
      const at = state.splits[issue.id]?.at ?? clock.now().toISOString();
      // The union of the plan's Files lists, so a later parent's overlap is known before its
      // parts start (D-096).
      const files = [
        ...new Set(plan.parts.flatMap((part) => part.files.map(repoPath)).filter((f) => f !== "")),
      ];
      state.splits[issue.id] = {
        key: issue.key,
        parts: result.parts.map((part) => part.id),
        ...(result.qa === undefined ? {} : { qa: result.qa.id }),
        files,
        at,
      };
      if (plan.parts.length > 0) {
        const planRoleOverride = workflow.roles.build ?? roleLabel.role;
        const records = partPlansAtSplit({
          parent: issue,
          plan: plan.parts,
          parts: result.parts,
          calls: grillCalls,
          at: clock.now().toISOString(),
          ...(planRoleOverride === undefined ? {} : { roleOverride: planRoleOverride }),
        });
        state.partPlans ??= {};
        for (const [partId, record] of Object.entries(records)) {
          if (state.partPlans[partId] === undefined) state.partPlans[partId] = record;
        }
      }
      if (result.parts.some((part) => part.state === "Ready" || part.state === "In Progress")) {
        recordStudioStop(issue.id, "build");
      }
      // Saved now, not at the end of the tick: the next tick must see the split even if this
      // process stops right after the move to In Progress (MET-154).
      await save();
    }
    if (result.created.length > 0) {
      // The first split note warns once per repo that QA runs no live app (MET-180). The key
      // is written only after the note is posted, so a failed comment can still warn later.
      // Only a part with repo QA runs the agent, so only it can run "not live" (D-084).
      const warning = result.scopes.some((scope) => scope.qa === "repo")
        ? noLiveQaWarning(config.qa, state?.qaLiveWarned, clock.now().toISOString())
        : undefined;
      await linear.comment(
        issue.id,
        formatSplitComment(result, plan.reason, warning?.line, {
          plan: plan.parts,
          roles: config.roles,
          ...(projectRepos[0] === undefined ? {} : { workingRepo: projectRepos[0].name }),
        }),
      );
      if (warning !== undefined && state !== undefined) {
        state.qaLiveWarned = warning.warnedAt;
        await save();
      }
    }
    await linear.moveTo(issue.id, "In Progress");
    // The coordinator's run is done: the next Ready issue starts on the main harness (D-048).
    clearSwitch(issue.id);
    report.split.push(issue.key);
    log(
      `${issue.key}: split into ${result.parts.map((p) => p.key).join(", ")}${
        result.qa === undefined ? ", no QA sub-issue" : ` and QA ${result.qa.key}`
      }`,
    );
  }

  /**
   * One builder per issue (D-110): the plan's first part builds on the issue itself, and each
   * other part is filed as a sibling issue in Backlog. `plan` is undefined when a later tick
   * finishes a self record that is already saved. The issue stays Ready for dispatch.
   */
  async function buildOnIssue(
    s: LoopState,
    issue: Issue,
    plan: SplitPlan | undefined,
    calls: readonly Call[],
    splitOptions: SplitOptions,
    report: TickReport,
  ): Promise<void> {
    if (plan !== undefined) {
      const first = plan.parts[0];
      if (first === undefined) return;
      const part = await selfPart(issue, first, splitOptions);
      const now = clock.now().toISOString();
      const files = [...new Set(part.files.map(repoPath).filter((file) => file !== ""))];
      const at = s.splits?.[issue.id]?.at ?? now;
      s.splits ??= {};
      s.splits[issue.id] = {
        key: issue.key,
        parts: [issue.id],
        self: true,
        files,
        at,
        ...(plan.reason === undefined ? {} : { reason: plan.reason }),
        ...(plan.parts.length > 1
          ? {
              siblings: [],
              pendingSiblings: plan.parts.slice(1).map((p) => ({
                title: p.title,
                description: formatSiblingDescription(issue, p),
              })),
            }
          : {}),
      };
      s.partPlans ??= {};
      s.partPlans[issue.id] = {
        parentId: issue.id,
        parentKey: issue.key,
        key: issue.key,
        index: 0,
        plan: part,
        doneWhen: partDoneWhen(issue, first),
        calls: resolvePartCalls(first, calls),
        version: 1,
        at: now,
      };
      await save();
    }
    const record = s.splits?.[issue.id];
    const planRecord = s.partPlans?.[issue.id];
    if (record === undefined || planRecord === undefined) {
      if (record !== undefined && s.splits !== undefined) {
        delete s.splits[issue.id];
        await save();
      }
      log(`${issue.key}: no stored plan for the issue, planning again next tick`);
      return;
    }
    if (!(await fileSiblings(s, issue, record))) return;
    const description = formatSelfDescription({
      issue,
      part: planRecord.plan,
      doneWhen: planRecord.doneWhen,
      calls: planRecord.calls,
      repos: projectRepos,
      narrow: (record.siblings ?? []).length > 0,
    });

    const now = clock.now().toISOString();
    const scope = await scopeOf(
      { id: issue.id, key: issue.key, description, parentId: issue.id },
      issue.labels,
    );
    const warning =
      scope.qa === "repo" ? noLiveQaWarning(config.qa, s.qaLiveWarned, now) : undefined;
    const siblings = record.siblings ?? [];
    const reason = plan?.reason ?? record.reason;
    await linear.comment(
      issue.id,
      formatSelfPlanComment({
        key: issue.key,
        part: planRecord.plan,
        scope,
        siblings,
        ...(projectRepos[0] === undefined ? {} : { workingRepo: projectRepos[0].name }),
        ...(reason === undefined ? {} : { reason }),
        ...(warning === undefined ? {} : { noLiveQa: warning.line }),
      }),
    );
    if (warning !== undefined) {
      s.qaLiveWarned = warning.warnedAt;
      await save();
    }
    await linear.updateDescription(issue.id, description);
    recordStudioStop(issue.id, "build");
    clearSwitch(issue.id);
    report.split.push(issue.key);
    log(
      `${issue.key}: planned as one part (${planRecord.plan.role}), built on the issue` +
        (siblings.length > 0 ? `; siblings ${siblings.join(", ")}` : ""),
    );
  }

  /** Files each pending sibling issue in Backlog, related to the issue (D-110). False when a create failed. */
  async function fileSiblings(_s: LoopState, issue: Issue, record: SplitRecord): Promise<boolean> {
    while ((record.pendingSiblings ?? []).length > 0) {
      const next = record.pendingSiblings?.[0];
      if (next === undefined) break;
      let created: BoardIssue;
      try {
        created = await linear.createIssue({
          title: next.title,
          description: next.description,
          state: "Backlog",
        });
      } catch (error) {
        log(`${issue.key}: could not file a sibling issue, retrying next tick: ${message(error)}`);
        return false;
      }
      record.siblings ??= [];
      record.siblings.push(created.key);
      record.pendingSiblings?.shift();
      if ((record.pendingSiblings ?? []).length === 0) delete record.pendingSiblings;
      const relate = linear.createRelatedRelation;
      if (relate !== undefined) {
        record.pendingRelations ??= [];
        record.pendingRelations.push({ id: created.id, key: created.key });
      }
      await save();
      log(`${issue.key}: filed sibling ${created.key} in Backlog`);
      if (relate !== undefined) {
        const related = await safely(`relate ${created.key} to ${issue.key}`, () =>
          relate.call(linear, issue.id, created.id),
        );
        if (related) {
          record.pendingRelations = (record.pendingRelations ?? []).filter(
            (entry) => entry.id !== created.id,
          );
          if (record.pendingRelations.length === 0) delete record.pendingRelations;
          await save();
        }
      }
    }
    return true;
  }

  /** Retries the sibling related relations a failed call left in loop state (D-110). */
  async function retryPendingRelations(s: LoopState): Promise<void> {
    if (s.splits === undefined) return;
    const relate = linear.createRelatedRelation;
    if (relate === undefined) return;
    let changed = false;
    for (const [ownerId, record] of Object.entries(s.splits)) {
      if (record.pendingRelations === undefined) continue;
      const remaining: Array<{ id: string; key: string }> = [];
      for (const entry of record.pendingRelations) {
        const related = await safely(`relate ${entry.key} to ${record.key}`, () =>
          relate.call(linear, ownerId, entry.id),
        );
        if (!related) remaining.push(entry);
      }
      if (remaining.length === 0) delete record.pendingRelations;
      else record.pendingRelations = remaining;
      changed = true;
    }
    if (changed) await save();
  }

  /** True when a parent in this state no longer holds a max_parents slot (MET-174, MET-209). */
  function endsParentSlot(state: string): boolean {
    const current = state.toLowerCase();
    return current === "done" || isCanceledState(state);
  }

  /**
   * Parents in flight: those with a split record whose Linear state is not Done or Canceled
   * (MET-174, MET-209, D-050, D-057). A Ready parent with a record counts, and so does one
   * in Needs input: it keeps its split record but holds no slot (D-108). repairSplits drops a
   * record at Done or Canceled, and splitReady drops one whose recorded parts were all
   * canceled. Oldest split record first, so the earliest parent takes the first slot.
   * Each parent carries the files it still holds, for the overlap gate (D-096).
   */
  async function inFlightParents(
    s: LoopState | undefined,
    ready?: Set<string>,
  ): Promise<InFlightParent[]> {
    if (s?.splits === undefined) return [];
    const out: InFlightParent[] = [];
    for (const [id, record] of Object.entries(s.splits)) {
      const parent: InFlightParent = {
        id,
        key: record.key,
        at: record.at,
        needsInput: false,
        files: "all",
      };
      // A Ready parent is in flight while its record stands; splitReady dropped an all-canceled
      // record before this read.
      if (ready?.has(id) !== true) {
        let issue: Issue;
        try {
          issue = await linear.getIssue(id);
        } catch {
          // Its state is unknown: count it, so a grill never overfills the limit.
          out.push(await withFiles(s, parent, record));
          continue;
        }
        if (endsParentSlot(issue.state)) continue;
        parent.needsInput = issue.state.toLowerCase() === "needs input";
      }
      out.push(await withFiles(s, parent, record));
    }
    return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.key.localeCompare(b.key));
  }

  /**
   * The files a parent still holds: the planned files of its parts that are not Done or
   * merged, plus the changed files of its shipped parts that are not merged (D-096). A
   * record from before the key existed fails closed: it overlaps everything.
   */
  async function countedFiles(
    s: LoopState,
    id: string,
    record: NonNullable<LoopState["splits"]>[string],
  ): Promise<CountedFiles> {
    if (record.files === undefined) return "all";
    if (record.self === true) {
      const merged = (s.merges ?? []).some((entry) =>
        entry.prs.some((pr) => pr.partId === id && pr.mergedAt !== undefined),
      );
      if (merged) return [];
      const files = [...record.files, ...(s.shipped?.[id]?.files ?? [])];
      return [...new Set(files.map(repoPath).filter((file) => file !== ""))];
    }
    let children: LinkedIssue[];
    try {
      children = await linear.listChildren(id);
    } catch {
      return "all";
    }
    const byId = new Map(children.map((child) => [child.id, child]));
    const files: string[] = [];
    for (const partId of record.parts) {
      // A merged part is on main, and a later worktree is cut from main (D-096).
      const merged = (s.merges ?? []).some((entry) =>
        entry.prs.some((pr) => pr.partId === partId && pr.mergedAt !== undefined),
      );
      if (merged) continue;
      const part = byId.get(partId);
      const state = part?.state.toLowerCase();
      if (state === "done" || (state !== undefined && isCanceledState(state))) continue;
      if (part !== undefined) files.push(...briefFiles(part.description).map(repoPath));
      const shipped = s.shipped?.[partId];
      if (shipped?.files !== undefined) files.push(...shipped.files.map(repoPath));
    }
    return [...new Set(files.filter((file) => file !== ""))];
  }

  /** Attaches the counted files and any build-time hold to an in-flight parent (D-096). */
  async function withFiles(
    s: LoopState,
    parent: InFlightParent,
    record: NonNullable<LoopState["splits"]>[string],
  ): Promise<InFlightParent> {
    const hold = s.overlapHolds?.[parent.id];
    return {
      ...parent,
      files: await countedFiles(s, parent.id, record),
      ...(hold === undefined ? {} : { hold: { with: hold.with, files: hold.files } }),
    };
  }

  /** The overlap wait lines seen last, so one logs once per change (D-096, D-050). */
  const overlapWaited = new Map<string, string>();

  /** The parent waits for Studio, from the latest slot plan of the tick (MET-1083). */
  let parentWaits: ReadonlyMap<string, ParentWait> = new Map();

  /**
   * Writes a build-time hold when a ship's changed files hit another in-flight parent's files
   * (D-096). The later parent, by split record time, is held; the earlier one never pauses.
   * An earlier parent's builder that strays outside its Files list can hold a later parent too.
   */
  async function holdForBuildOverlap(
    s: LoopState,
    parentId: string,
    changed: readonly string[],
  ): Promise<void> {
    const flights = await inFlightParents(s);
    const mine = flights.find((parent) => parent.id === parentId);
    if (mine === undefined) return;
    const before = Object.keys(s.overlapHolds ?? {}).length;
    const set = (laterId: string, withKey: string, files: readonly string[]): void => {
      s.overlapHolds ??= {};
      if (s.overlapHolds[laterId] !== undefined) return;
      s.overlapHolds[laterId] = {
        with: withKey,
        files: [...new Set(files)].sort(),
        at: clock.now().toISOString(),
      };
    };
    for (const other of flights) {
      if (other.id === parentId) continue;
      const shared = sharedFiles([...changed], other.files);
      if (shared === undefined) continue;
      if (Date.parse(other.at) < Date.parse(mine.at)) {
        // Mine is the later parent: the first earlier overlap is the earliest blocker.
        set(mine.id, other.key, shared);
        continue;
      }
      // The other parent is later: it waits; mine never pauses.
      set(other.id, mine.key, shared);
    }
    if (Object.keys(s.overlapHolds ?? {}).length !== before) await save();
  }

  /** The reason a parent gives back its slot, as the log says it (MET-1083). */
  function slotReleaseReason(wait: ParentWait): string {
    if (wait.kind === "needs_input") return "needs input";
    if (wait.kind === "overlap") return `overlaps ${wait.with} on ${fileList(wait.files)}`;
    return `${wait.holders.join(", ")} hold the slots`;
  }

  /** The part wait text for a parent that holds no slot now (MET-1083, D-108). */
  function parentWaitText(wait: ParentWait, key: string): string {
    if (wait.kind === "needs_input") return `${key} needs input`;
    if (wait.kind === "overlap") return `${key} overlaps ${wait.with} on ${fileList(wait.files)}`;
    const keys = wait.holders.join(", ");
    return `${keys} ${wait.holders.length === 1 ? "is" : "are"} in flight`;
  }

  /**
   * Admits split parents into the parent slots of this tick (D-108): held parents keep a
   * slot while they can run, and the oldest waiting parent takes a free one. Saves the
   * holders in `loop.json` and logs each take, release and overlap wait once per change.
   */
  async function admitParents(
    s: LoopState | undefined,
    ready?: Set<string>,
  ): Promise<{ ids: Set<string>; parents: InFlightParent[]; waits: Map<string, ParentWait> }> {
    const inFlight = await inFlightParents(s, ready);
    const byId = new Map(inFlight.map((parent) => [parent.id, parent]));
    const previous = s?.parentSlots ?? {};
    const held = new Set(Object.keys(previous));
    const plan = planParentSlots(inFlight, held, config.limits.max_parents);
    const now = clock.now().toISOString();
    const next: Record<string, { key: string; at: string }> = {};
    for (const parent of plan.holders) {
      next[parent.id] = { key: parent.key, at: previous[parent.id]?.at ?? now };
    }
    const changed =
      Object.keys(previous).length !== Object.keys(next).length ||
      Object.entries(next).some(
        ([id, entry]) => previous[id]?.key !== entry.key || previous[id]?.at !== entry.at,
      );
    if (s !== undefined) {
      if (Object.keys(next).length === 0) delete s.parentSlots;
      else s.parentSlots = next;
    }
    for (const { parent, wait } of plan.released) {
      log(`${parent.key} gives back its parent slot: ${slotReleaseReason(wait)}`);
    }
    for (const parent of plan.taken) {
      log(`${parent.key} takes a parent slot`);
    }
    const overlapWaiting = new Set<string>();
    for (const [id, wait] of plan.waits) {
      if (wait.kind !== "overlap") continue;
      overlapWaiting.add(id);
      const parent = byId.get(id);
      if (parent === undefined) continue;
      const key = `${wait.with}|${[...wait.files].sort().join("|")}`;
      if (overlapWaited.get(id) === key) continue;
      overlapWaited.set(id, key);
      log(`${parent.key} waits, overlaps ${wait.with} on ${fileList(wait.files)}`);
    }
    for (const id of [...overlapWaited.keys()]) {
      if (!overlapWaiting.has(id)) overlapWaited.delete(id);
    }
    parentWaits = plan.waits;
    if (changed && s !== undefined) await save();
    return {
      ids: new Set(plan.holders.map((parent) => parent.id)),
      parents: plan.holders,
      waits: plan.waits,
    };
  }

  /**
   * The in-flight holders a waiting parent or part saw last, so it logs once per wait and
   * again only when that set changes (D-050). The key includes each holder's Needs-input
   * flag, so a move into Needs input logs once more (D-057). An entry is dropped at the end
   * of a tick where the issue no longer waits.
   */
  const waited = new Map<string, string>();

  /**
   * The parts whose review was still pending when QA last looked, by QA sub-issue id. One
   * log line per wait and once per change, like the queue wait (D-050, MET-226).
   */
  const reviewWaits = new Map<string, string>();

  /** The holders as a dedup key, with each holder's Needs-input flag (D-057). */
  function holdersKey(holders: readonly InFlightParent[]): string {
    return holders
      .map((holder) => `${holder.key}:${holder.needsInput ? "needs input" : "in flight"}`)
      .sort()
      .join("|");
  }

  /** `<holders in flight>`: Needs-input holders named as such, mixed with the rest (D-057). */
  function waitText(holders: readonly InFlightParent[]): string {
    if (holders.length === 0) return "no parent is in flight";
    const parked = holders.filter((holder) => holder.needsInput);
    const flying = holders.filter((holder) => !holder.needsInput);
    const clauses: string[] = [];
    if (parked.length === 1) clauses.push(`${parked[0]?.key} needs input`);
    else if (parked.length > 1) clauses.push(`${parked.map((h) => h.key).join(", ")} need input`);
    if (flying.length === 1) clauses.push(`${flying[0]?.key} is in flight`);
    else if (flying.length > 1)
      clauses.push(`${flying.map((h) => h.key).join(", ")} are in flight`);
    return clauses.join(", ");
  }

  /** Logs `<key> waits, <holders>` once per wait and once per change of the set. */
  function noteWait(
    id: string,
    key: string,
    holders: readonly InFlightParent[],
    seen: Set<string>,
  ): void {
    seen.add(id);
    const next = holdersKey(holders);
    if (waited.get(id) === next) return;
    waited.set(id, next);
    log(`${key} waits, ${waitText(holders)}`);
  }

  /** Logs `<key> waits, <text>` once per wait and once per change of the text (D-050). */
  function noteAgentWait(id: string, key: string, text: string, seen: Set<string>): void {
    seen.add(id);
    const next = `text:${text}`;
    if (waited.get(id) === next) return;
    waited.set(id, next);
    log(`${key} waits, ${text}`);
  }

  /** Forgets the waits that ended since the last tick. */
  function clearWaits(seen: Set<string>): void {
    for (const id of [...waited.keys()]) if (!seen.has(id)) waited.delete(id);
    for (const id of [...reviewWaits.keys()]) if (!seen.has(id)) reviewWaits.delete(id);
  }

  /**
   * Logs `<QA key> waits, <part key> review pending` once per wait and once per change of
   * the pending parts (MET-226, D-050).
   */
  function noteReviewWait(
    id: string,
    key: string,
    parts: readonly LinkedIssue[],
    seen: Set<string>,
  ): void {
    seen.add(id);
    const ordered = [...parts].sort((a, b) => a.key.localeCompare(b.key));
    const next = ordered.map((part) => part.key).join("|");
    if (reviewWaits.get(id) === next) return;
    reviewWaits.set(id, next);
    log(`${key} waits, ${ordered.map((part) => `${part.key} review pending`).join(", ")}`);
  }

  /** Epics already logged, by issue id (D-110). */
  const epicsLogged = new Set<string>();
  /** Self issues already logged for a part marker role that config lacks (D-110). */
  const missingRoleLogged = new Set<string>();

  async function splitReady(report: TickReport, waits: Set<string>): Promise<void> {
    const isEpicSkipped = (issue: Issue, children: readonly LinkedIssue[]): boolean => {
      if (!isEpic(children, config.roles)) return false;
      if (!epicsLogged.has(issue.id)) {
        epicsLogged.add(issue.id);
        log(
          `${issue.key} is an epic: it has child issues that are not harnessd parts, so the loop does not grill or build it`,
        );
      }
      return true;
    };
    // A permanent outside error pauses intake: no new parent is split until it ends (D-068).
    const pause = state?.triage?.intakePause;
    if (pause !== undefined) {
      // A pause holds until a call succeeds: a probe every 10 minutes ends it when the service
      // answers. Only an old file's `until` ends one by time.
      if (pause.until === undefined) {
        if (state === undefined || !(await triage.probeIntake(state))) {
          await save();
          return;
        }
        await save();
        return splitReady(report, waits);
      }
      if (stillWaiting({ until: pause.until }, clock.now())) return;
      if (state?.triage !== undefined) delete state.triage.intakePause;
      log("intake resumed");
      await save();
    }
    const issues = (await linear.listReady()).filter(
      (i) => readPartMarker(i.description, config.roles) === undefined,
    );
    if (issues.length === 0) return;
    const context = await loadContext();

    // Settle the records on Ready parents first: a stale read keeps the parent in flight, an
    // interrupted split is finished without a grill, and no recorded work part left live frees
    // the parent for a new grill (MET-154, MET-217).
    const work: Array<{ issue: Issue; grill: boolean; children?: LinkedIssue[] }> = [];
    for (const issue of issues) {
      if (pausedNow) break;
      const record = state?.splits?.[issue.id];
      if (record === undefined) {
        let children: LinkedIssue[];
        try {
          children = await linear.listChildren(issue.id);
        } catch (error) {
          log(`${issue.key}: could not read the children, retrying next tick: ${message(error)}`);
          continue;
        }
        if (isEpicSkipped(issue, children)) continue;
        work.push({ issue, grill: true, children });
        continue;
      }
      if (record.self === true) {
        const role = readPartMarkerRole(issue.description);
        if (role !== undefined && config.roles[role] === undefined) {
          const moved = await safely(`move ${issue.key} to Needs input`, () =>
            toNeedsInput(issue, {
              reason: `Role ${role} is not in config`,
              next: NEXT_STEP.plan,
            }),
          );
          if (moved && !missingRoleLogged.has(issue.id)) {
            missingRoleLogged.add(issue.id);
            log(`${issue.key}: role ${role} is not in config; moved to Needs input`);
          }
          continue;
        }
        work.push({ issue, grill: false });
        continue;
      }
      let children: LinkedIssue[];
      try {
        children = await linear.listChildren(issue.id);
        const recordedIds = [...record.parts, ...(record.qa === undefined ? [] : [record.qa])];
        if (recordedIds.some((id) => !children.some((child) => child.id === id))) {
          // The tick read omits Canceled children and older completed ones. A missing id
          // there does not prove the read is stale: ask Linear directly, so a canceled set
          // of parts lets the parent be grilled again (MET-423, D-094).
          children = await linearClient.listChildren(issue.id);
        }
      } catch (error) {
        log(`${issue.key}: could not read the children, retrying next tick: ${message(error)}`);
        continue;
      }
      const ids = new Set(children.map((child) => child.id));
      if (
        ![...record.parts, ...(record.qa === undefined ? [] : [record.qa])].every((id) =>
          ids.has(id),
        )
      ) {
        // The read lags the split: grilling again would split the parent twice (MET-154).
        log(`${issue.key}: already split at ${record.at}, Linear read is stale; skipped`);
        continue;
      }
      const recorded = children.filter((child) => record.parts.includes(child.id));
      if (recorded.some(isLiveChild)) {
        // An interrupted split: finish it, but do not grill or plan it again.
        work.push({ issue, grill: false, children });
        continue;
      }
      // No recorded work part is live: the owner canceled or finished every part and moved
      // the parent back to Ready on purpose.
      if (state?.splits !== undefined) {
        delete state.splits[issue.id];
        // Its hold, or a later parent's hold against it, ends with the record (D-096).
        if (state.overlapHolds !== undefined) {
          for (const [laterId, hold] of Object.entries(state.overlapHolds)) {
            if (hold.with === record.key || laterId === issue.id)
              delete state.overlapHolds[laterId];
          }
          if (Object.keys(state.overlapHolds).length === 0) delete state.overlapHolds;
        }
        await save();
      }
      if (isEpicSkipped(issue, children)) continue;
      work.push({ issue, grill: true, children });
    }
    if (pausedNow) return;

    // Grill only the top Ready parents, one per free max_parents slot (MET-174). A grill takes
    // no parent slot, and fewer than max_parents split parents may wait (D-108). An escalated,
    // failed or limited grill uses its slot for this tick and leaves the parent Ready for the
    // next one. Finishing an interrupted split starts no grill, so it is not limited.
    const ready = new Set(issues.map((issue) => issue.id));
    const limit = config.limits.max_parents;
    let adm = await admitParents(state, ready);
    const backlog = new Set(
      [...adm.waits].filter(([, wait]) => wait.kind !== "needs_input").map(([id]) => id),
    );
    let started = 0;
    const waitingParents: Array<{ id: string; key: string }> = [];
    for (const item of work) {
      if (pausedNow) break;
      if (item.grill) {
        if (adm.parents.length + started >= limit || backlog.size >= limit) {
          waitingParents.push({ id: item.issue.id, key: item.issue.key });
          continue;
        }
        // D-092: a new grill starts building, so it needs room under the Project's
        // max_concurrent, a Project slot and a run slot.
        if (state !== undefined && !admitRun(state, "grill")) continue;
        started++;
      }
      try {
        await splitOne(item.issue, context, report, item.grill, item.children);
      } catch (error) {
        log(`${item.issue.key}: split failed, retrying next tick: ${message(error)}`);
      }
    }
    if (waitingParents.length > 0) {
      // Recompute so a grill started in this tick is in the holder set. A parent left waiting
      // logs again only when that set changes (D-050, D-108).
      adm = await admitParents(state, ready);
      const backlogKeys = [...backlog].map((id) => state?.splits?.[id]?.key ?? id);
      for (const item of waitingParents) {
        if (backlog.size >= limit) {
          noteAgentWait(
            item.id,
            item.key,
            `${backlogKeys.join(", ")} wait for a parent slot`,
            waits,
          );
        } else {
          noteWait(item.id, item.key, adm.parents, waits);
        }
      }
    }
    if (state !== undefined) await reportBuilding(state);
  }

  // --- pause --------------------------------------------------------------

  /** Coordinator runs go through this so a pause can cancel them. */
  function tracked(adapter: HarnessAdapter): HarnessAdapter {
    return {
      id: adapter.id,
      start(task, cwd) {
        const deferred = deferWhileHeld(adapter.id);
        if (deferred !== undefined) return deferred;
        const run = adapter.start(task, cwd);
        coordinatorRuns.add(run);
        // A grill, plan, review-decision or triage run is the coordinator's `working`
        // state (MET-315). Its task id names both.
        const work = coordinatorRunOf(task.id);
        const planning =
          work !== undefined && (work.kind === "grilling" || work.kind === "planning");
        const agent = planning ? planningAgentName(config) : agentForKind(config, "coordinator");
        const issueKey = issueKeyOf(task.id);
        const recordFailure = agent === undefined ? undefined : trackFailure(agent, issueKey);
        if (work !== undefined) {
          coordinatorWork.set(run, work);
          if (planning && agent !== undefined) {
            studioPlans.set(work.issueKey, {
              issueKey: work.issueKey,
              agent,
              role: config.agents[agent]?.role ?? "coordinator",
              startedAt: clock.now().toISOString(),
            });
          }
          options.onChange?.();
        }
        syncWatch();
        void run.result
          .then(
            (result) => {
              recordFailure?.(result.status);
              noteRun(adapter.id, result, issueKey);
              if (result.status === "limited" || result.status === "ok") return save();
            },
            () => recordFailure?.("error"),
          )
          .finally(() => {
            coordinatorRuns.delete(run);
            if (work !== undefined && (work.kind === "grilling" || work.kind === "planning")) {
              studioPlans.delete(work.issueKey);
            }
            const changed = coordinatorWork.delete(run);
            if (changed || recordFailure !== undefined) options.onChange?.();
            syncWatch();
          });
        if (pausedNow) void run.cancel();
        return run;
      },
    };
  }

  /** Re-reads the flag; on an error the last known value stands. */
  async function readPaused(): Promise<boolean> {
    if (pauseInMemory) return true;
    if (options.paused !== undefined) {
      try {
        pausedNow = await options.paused();
      } catch (error) {
        log(`could not read the pause flag: ${message(error)}`);
      }
    }
    return pausedNow;
  }

  /**
   * Cancels every run in flight for a pause and waits until each has exited and been
   * recorded. Returns the keys this call cancelled.
   */
  async function pauseRuns(): Promise<string[]> {
    for (const run of coordinatorRuns) void run.cancel();
    const fresh = [...live.values()].filter((l) => l.entry.pausedAt === undefined);
    await markStopped(fresh, "pause");
    await awaitStopped([...live.values()].filter((l) => l.entry.pausedAt !== undefined));
    return fresh.map((l) => l.key);
  }

  /**
   * Marks runs as stopped with their worktree kept, before the kill, so a crash from here
   * on still keeps the worktrees. `stopReason` is unset for a pause.
   */
  async function markStopped(runs: LiveRun[], why: "pause" | "self-update"): Promise<void> {
    if (runs.length === 0) return;
    const stamp = clock.now().toISOString();
    for (const l of runs) {
      l.entry.pausedAt = stamp;
      if (why === "self-update") l.entry.stopReason = "self-update";
      else delete l.entry.stopReason;
    }
    await save();
    options.onChange?.();
    const keys = runs.map((l) => l.key).join(", ");
    log(
      why === "pause"
        ? `pause: cancelling ${keys}`
        : `self-update: cancelling ${keys}, over budget`,
    );
  }

  /** Cancels marked runs and waits until each has exited and been recorded. */
  async function awaitStopped(stopping: LiveRun[]): Promise<void> {
    await Promise.all(
      stopping.map(async (l) => {
        // A QA round between agent runs has no run: aborting stops its tests and reviews.
        l.abort?.abort();
        await l.run?.cancel();
        await l.done;
      }),
    );
  }

  /** While runs are in flight, the flag is re-read every watchMs, so a pause lands within 10 s. */
  function syncWatch(): void {
    const busy = live.size > 0 || coordinatorRuns.size > 0;
    if (busy && watch === undefined && options.paused !== undefined) {
      watch = clock.setInterval(() => void checkPause(), watchMs);
      // The watch alone never keeps the process alive.
      (watch as { unref?: () => void } | null)?.unref?.();
    } else if (!busy && watch !== undefined) {
      clock.clearInterval(watch);
      watch = undefined;
    }
  }

  async function checkPause(): Promise<void> {
    if (checking) return;
    checking = true;
    try {
      if (await readPaused()) await pauseRuns();
    } catch (error) {
      log(`pause check failed: ${message(error)}`);
    } finally {
      checking = false;
    }
  }

  // --- self-update --------------------------------------------------------

  /** Asks the updater for a newer build; a target becomes a pending update. */
  async function checkUpdate(
    s: LoopState,
    up: LoopSelfUpdate,
    trigger: SelfUpdateTrigger | undefined,
  ): Promise<void> {
    let target: Awaited<ReturnType<SelfUpdater["checkForUpdate"]>>;
    try {
      target = await up.updater.checkForUpdate();
    } catch (error) {
      log(`self-update: check failed: ${oneLine(message(error))}`);
      return;
    }
    const u = s.selfUpdate;
    if (target === undefined) {
      if (u?.state === "pending") {
        // Updated another way since: nothing is left to apply.
        delete s.selfUpdate;
        await save();
        options.onChange?.();
      }
      return;
    }
    if (u?.state === "pending" && u.to === target.to) return;
    const record: SelfUpdateRecord = {
      from: target.from,
      to: target.to,
      at: clock.now().toISOString(),
      state: "pending",
    };
    const cause = trigger ?? (u?.to === target.to ? u.trigger : undefined);
    if (cause !== undefined) record.trigger = cause;
    s.selfUpdate = record;
    await save();
    options.onChange?.();
    log(`self-update: ${shortSha(target.from)} -> ${shortSha(target.to)} waits for a safe point`);
  }

  /**
   * The safe point: no run in flight. A run over its size budget (D-014) is stopped like a
   * paused one: its worktree is kept and it runs again after the restart.
   */
  async function safePoint(s: LoopState, up: LoopSelfUpdate): Promise<void> {
    const now = clock.now().getTime();
    const over = [...live.values()].filter(
      (l) => l.entry.pausedAt === undefined && now - Date.parse(l.entry.startedAt) > l.budgetMs,
    );
    await markStopped(over, "self-update");
    await awaitStopped(over);
    if (s.inFlight.length > 0) return;
    // A chat turn is outside loop accounting (D-074), but a self-update still waits for it.
    if (options.chatRunning?.() === true) return;
    // MET-406: every Project loop's runs count, not only this loop's.
    if (options.busyElsewhere?.() === true) return;
    await applyUpdate(s, up);
  }

  async function applyUpdate(s: LoopState, up: LoopSelfUpdate): Promise<void> {
    const u = s.selfUpdate;
    if (u === undefined) return;
    const span = `${shortSha(u.from)} -> ${shortSha(u.to)}`;
    u.state = "applying";
    u.at = clock.now().toISOString();
    delete u.error;
    // Saved first: the new process reads it and finishes the record.
    await save();
    options.onChange?.();
    log(`self-update: ${span}: safe point, updating`);
    let result: SelfUpdateResult | { status: "error"; error: string };
    const tryApply = async (): Promise<typeof result> => {
      try {
        return await up.updater.applyUpdate({ from: u.from, to: u.to });
      } catch (error) {
        return { status: "error", error: message(error) };
      }
    };
    result = await tryApply();
    let secondApplyRan = false;
    let whyNoSecond = "";
    if (result.status === "stale") {
      // `main` moved after the check. Check again once and apply the new target.
      log(`self-update: ${span}: ${oneLine(result.reason)}; checking again`);
      let again: Awaited<ReturnType<SelfUpdater["checkForUpdate"]>> | undefined;
      try {
        again = await up.updater.checkForUpdate();
        if (again === undefined) whyNoSecond = "the second check found no target";
      } catch (error) {
        log(`self-update: check failed: ${oneLine(message(error))}`);
        whyNoSecond = "the second check failed";
      }
      if (again !== undefined) {
        u.from = again.from;
        u.to = again.to;
        u.at = clock.now().toISOString();
        await save();
        log(`self-update: ${shortSha(again.from)} -> ${shortSha(again.to)}: updating`);
        secondApplyRan = true;
        result = await tryApply();
      }
    }
    if (result.status === "stale") {
      // `main` still moves. Keep the old build and do not pause: the next merge or safe point
      // checks again. The trigger stays, so a later notice still reaches its issue.
      const trigger = u.trigger;
      delete s.selfUpdate;
      checkWanted ??= trigger === undefined ? {} : { trigger };
      await save();
      const what = secondApplyRan
        ? `${oneLine(result.reason)} again`
        : `${oneLine(result.reason)}; no second apply ran (${whyNoSecond})`;
      // Runs the safe point stopped for this update are requeued, so the drop is logged.
      log(
        `self-update: ${span}: ${what}; update dropped, runs stopped for it run again; ` +
          "the old build keeps running, no pause, the next check tries again",
      );
      return;
    }
    if (result.status === "applied") {
      restarting = true;
      options.onChange?.();
      log(`self-update: ${span}: built, restarting`);
      return;
    }
    const blocked = result.status === "blocked";
    const step = result.status === "failed" ? result.step : undefined;
    /** The step's output, for the comment's code block. */
    const output = result.status === "blocked" ? "" : lastLines(result.error);
    const detail =
      result.status === "blocked" ? result.reason : step ? `${step}: ${output}` : output;
    const reason = `self-update ${blocked ? "blocked" : "failed"}: ${detail}`;
    u.state = blocked ? "blocked" : "failed";
    u.error = detail;
    u.at = clock.now().toISOString();
    options.onChange?.();
    pausedNow = true;
    pausedSeen = true;
    pauseInMemory = !(await safely("pause the loop", () => up.pause(reason)));
    log(`${oneLine(reason)}; the old build keeps running, the loop is paused`);
    if (s.selfUpdateNotices[u.to] !== undefined) {
      // The same target failed before: the owner already knows.
      await save();
      return;
    }
    s.selfUpdateNotices[u.to] = clock.now().toISOString();
    await save();
    const what = blocked ? `is blocked: ${detail}` : `failed${step ? ` at ${step}` : ""}`;
    const body = [
      `**harnessd self-update**: the update from \`${shortSha(u.from)}\` to \`${shortSha(u.to)}\` ${what}. ` +
        "harnessd keeps the old build and is paused. Fix it, then run `harnessd resume`.",
      ...(blocked ? [] : ["", "```", output, "```"]),
    ].join("\n");
    const trigger = u.trigger;
    if (trigger !== undefined) {
      await safely(`comment on ${trigger.key}`, () => linear.comment(trigger.id, `${body}\n`));
      const moved = await safely(`move ${trigger.key} to Needs input`, () =>
        toNeedsInput(trigger, { reason: upperFirst(reason), next: NEXT_STEP.selfUpdate }),
      );
      if (moved) await save();
    }
    const issue = trigger
      ? { key: trigger.key, ...(trigger.url ? { url: trigger.url } : {}) }
      : { key: "harnessd" };
    await safely("send the notice", () =>
      notifier.notify({
        kind: "needs_input",
        issue,
        prs: [],
        reason: `self-update ${blocked ? "blocked" : "failed"}`,
        detail: `${shortSha(u.from)} -> ${shortSha(u.to)}: ${detail}`,
      }),
    );
  }

  /** True while an update waits or restarts: the tick then dispatches, grills and merges nothing. */
  async function holdForUpdate(s: LoopState): Promise<boolean> {
    const up = options.selfUpdate;
    if (up === undefined) return false;
    if (restarting) return true;
    if (s.selfUpdate?.state !== "pending") return false;
    await safePoint(s, up);
    return true;
  }

  // --- tick ---------------------------------------------------------------

  async function pass(): Promise<TickReport> {
    const report: TickReport = {
      paused: false,
      requeued: [],
      split: [],
      escalated: [],
      dispatched: [],
      merged: [],
    };
    // D-092: no work starts until every Project's legacy holds are in the global store.
    if (!(await holdsImported())) return report;
    const s = await init();
    s0 = s;
    intervalKind = projectIdle(s) ? "idle" : "busy";
    // D-094: while the shared gate is closed a tick does no Linear work at all. No grill,
    // plan, dispatch, settle or repair; runs in flight finish and their writes wait in the
    // pending records. The first call after the reset goes out normally.
    const limitState =
      linearClient.limitStateNow !== undefined
        ? await linearClient.limitStateNow()
        : linearClient.limitState?.();
    const limitedUntil = limitState?.limitedUntil;
    if (limitedUntil !== undefined && Date.parse(limitedUntil) > clock.now().getTime()) {
      // A pause still stops runs in flight; it is not Linear work.
      if (await readPaused()) {
        report.paused = true;
        pausedSeen = true;
        await pauseRuns();
      }
      if (!limitedLogged) {
        limitedLogged = true;
        log(`Linear limited until ${clockTime(limitedUntil)}`);
        options.onChange?.();
      }
      return report;
    }
    if (limitedLogged) {
      limitedLogged = false;
      log("Linear limit over, resuming");
      options.onChange?.();
    }
    // One board query per tick, shared by every step (MET-423, D-094). It also feeds the
    // board cache, so the poll reuses it within its TTL instead of reading Linear again.
    if (linearClient.readTick !== undefined) {
      try {
        const read = createTickRead(await linearClient.readTick());
        tickRead = read;
        options.board?.feed?.(read.boards(), clock.now().toISOString());
      } catch {
        // A failed tick read leaves the steps to their own direct reads.
        tickRead = undefined;
      }
    }
    studioBoard = await options.studioBoard?.();
    await reconcileNeedsInput(s);
    await requeue(s, report);
    await readHeldLimits();
    await releaseHolds(s);
    if (await readPaused()) {
      report.paused = true;
      pausedSeen = true;
      // Written by the CLI while no daemon was reachable: stop what still runs.
      await pauseRuns();
      return report;
    }
    s.lastPollAt = clock.now().toISOString();
    // The tick reads Linear from here to its end: the live state's `polling` source
    // (MET-315). A coordinator run in flight outranks it, and the state republishes on
    // the change either way.
    pollingNow = true;
    options.onChange?.();
    // A Ready move a network error blocked finishes before dispatch, so the part is Ready this
    // tick and no human move is fought (MET-267, D-058).
    await retryPendingRequeue(s);
    // An open question whose issue left Needs input with no chat answer closes here, so
    // the Linear reply path keeps working (MET-315). It runs while a self-update waits.
    if (options.questions !== undefined) {
      const feed = options.questions;
      await safely("sweep the resolved-outside questions", () =>
        sweepResolvedOutside({ feed, linear, log }),
      );
    }
    // Before dispatch, so the retried verdict can still merge or send back this tick (D-058).
    await retryPendingQa(s);
    // A review comment a failed post left behind goes out before any new run starts (MET-224).
    await reviewRound.retryPendingReviews(s);
    // A review settle a timeout left unfinished finishes before dispatch (MET-230).
    await reviewRound.retryReviewSettles(s);
    // Before dispatch, so QA can start on the same tick: a shipped part Linear moved back to
    // In Progress is In Review again (MET-128). It runs while a self-update waits: it starts nothing.
    await repairShipped(s);
    // Before repairSplits, so the same tick drops the record and records the done metric (D-040).
    await closeMergedParents(s);
    const terminalParents = await repairSplits(s);
    await retryPendingRelations(s);
    await repairWorkflowPins(s);
    // The idle watchdog runs after the split cleanup, so it reads only parents still in flight
    // and a run or state change this tick resets the marker before it can post (D-095).
    await checkIdleParents(s);
    // Once after start, before dispatch: a previous process's leftover goes back to Ready
    // (MET-214). It starts nothing on its own and runs while a self-update waits.
    await sweepOrphans(s);
    const up = options.selfUpdate;
    if (pausedSeen) {
      pausedSeen = false;
      // `harnessd resume` after a blocked or failed update: check again.
      const last = s.selfUpdate;
      if (last?.state === "blocked" || last?.state === "failed") {
        checkWanted ??= {};
      }
    }
    const checkedBeforeMerge = up !== undefined && checkWanted !== undefined && !restarting;
    if (checkedBeforeMerge) {
      const wanted = checkWanted;
      checkWanted = undefined;
      await checkUpdate(s, up, wanted?.trigger);
    }
    if (await holdForUpdate(s)) {
      await save();
      report.paused = pausedNow;
      return report;
    }
    // MET-406: another Project's self-update waits for a safe point; this loop holds dispatch.
    if (options.updateWaiting?.() === true) {
      await save();
      return report;
    }
    await advanceUnqaParts(s);
    if (s.merges.length > 0) {
      const studioMetrics = await metrics?.studio?.();
      const merges = await advanceMerges(s, {
        github,
        githubFor: (repo) => githubFor(repo),
        configFor: async (repo) => (await configFor(repo)).merge,
        repoFor: (pr) => pr.repo ?? repoDir,
        linear,
        notifier,
        config: config.merge,
        roles: config.roles,
        workflowFor: (parentId) => workflowFor(parentId),
        async reviewRequired(pr, entry) {
          // The labels are read at the gate, so one added after the split applies (D-084).
          try {
            const [part, parent] = await Promise.all([
              linear.getIssue(pr.partId),
              linear.getIssue(entry.parentId),
            ]);
            return (
              (
                await scopeOf(
                  { ...part, parentKey: entry.parentKey, parentId: entry.parentId },
                  parent.labels,
                )
              ).review === "yes"
            );
          } catch (error) {
            log(
              `${pr.partKey}: could not read the review scope, requiring a review: ${message(error)}`,
            );
            return true;
          }
        },
        async qaRequired(pr, entry) {
          // A qa label added after the entry was queued applies at the gate (D-084).
          try {
            const [part, parent] = await Promise.all([
              linear.getIssue(pr.partId),
              linear.getIssue(entry.parentId),
            ]);
            return (
              (
                await scopeOf(
                  { ...part, parentKey: entry.parentKey, parentId: entry.parentId },
                  parent.labels,
                )
              ).qa !== "none"
            );
          } catch (error) {
            log(`${pr.partKey}: could not read the QA scope, keeping the entry: ${message(error)}`);
            return false;
          }
        },
        maxFailures: config.limits.qa_max_failures,
        skipParents: new Set(Object.keys(s.overlapHolds ?? {})),
        onMerged(entry, pr, at) {
          // Use the ship observation, which is persisted separately from the transient run.
          const ship = studioMetrics?.tickets[entry.parentId]?.ships?.[pr.partId];
          const part = studioBoard?.issues.find((issue) => issue.id === pr.partId);
          const role = ship?.role ?? partRole(pr.partId);
          metrics?.record({
            type: "studio-merge",
            merge: {
              parentId: entry.parentId,
              partId: pr.partId,
              pr: pr.number,
              key: pr.partKey,
              title: ship?.title ?? part?.title ?? pr.partKey,
              mergedAt: at,
              author: ship?.author ?? "",
              roles: role === undefined ? ["reviewer", "qa"] : [role, "reviewer", "qa"],
            },
          });
        },
        // Re-read before every merge, so a pause stops merges too (MET-15).
        paused: readPaused,
        save,
        now: () => clock.now(),
        log,
      });
      report.merged = merges.merged;
      for (const key of merges.done) {
        const parent = Object.entries(s.splits ?? {}).find(([, split]) => split.key === key);
        if (
          parent !== undefined &&
          studioMoves.get(parent[0])?.state === "Done" &&
          parent[1].parts.every(
            (id) =>
              studioMoves.get(id)?.state === "Done" ||
              studioBoard?.issues.some(
                (issue) => issue.id === id && issue.state.toLowerCase() === "done",
              ),
          )
        ) {
          recordStudioStop(parent[0], "merged");
        }
      }
      // A merge to the default branch, by harnessd or a human, may change harnessd itself.
      // Remembered first, so a pause in the same pass does not lose it. Only a merge into the
      // install clone starts a self-update (D-033, MET-454): the merged repo is compared with
      // the install clone, not with this loop's working repo.
      const landed = merges.landed.at(-1);
      if (up !== undefined && landed !== undefined) {
        const install = up.updater.installRoot;
        if (
          install === undefined ||
          landed.repo === undefined ||
          (await samePath(landed.repo, install))
        ) {
          checkWanted = { trigger: landed };
        }
      }
      if (merges.paused) {
        report.paused = true;
        await pauseRuns();
        await save();
        return report;
      }
    }
    // Poll the default branch even when a merge happened outside the gate's queue.
    if (up !== undefined && (checkWanted !== undefined || !checkedBeforeMerge)) {
      const wanted = checkWanted;
      checkWanted = undefined;
      await checkUpdate(s, up, wanted?.trigger);
      if (await holdForUpdate(s)) {
        await save();
        report.paused = pausedNow;
        return report;
      }
    }
    // MET-406: the owner's update may have started to wait while this tick merged.
    if (options.updateWaiting?.() === true) {
      await save();
      return report;
    }
    const waiting = new Set<string>();
    const gateAttempts = new Set<string>();
    dispatching = true;
    try {
      // D-092: this tick's turn in the daemon-wide scheduler starts with a fresh claim.
      options.scheduler?.beginTick();
      await reportBuilding(s);
      // The review of an In Review part starts before QA sees the same head (MET-224).
      await reviewRound.dispatchReviews(s, report);
      // One parent read per tick for the unfinished-split and older-plan checks (MET-289,
      // MET-421). Seed the states cleanup already confirmed, so a later failed read cannot
      // let an older Ready child start after its parent reached Done.
      const parentStates = new Map<string, string | undefined>(terminalParents);
      await dispatchEligible(s, report, waiting, parentStates, gateAttempts);
      await splitReady(report, waiting);
      await dispatchEligible(s, report, waiting, parentStates, gateAttempts);
    } finally {
      dispatching = false;
      // A tick with no denied gate call ends the Project's slot wait (MET-446).
      options.scheduler?.endTick();
    }
    clearWaits(waiting);
    await save();
    report.paused = pausedNow;
    return report;
  }

  /**
   * Counts a tick whose Linear call failed in transport, and drops the pooled connections
   * after 3 in a row (MET-213, D-058). A clean tick starts the count again.
   */
  function noteLinearTick(): void {
    if (!linearNetworkThisTick) {
      linearFailedTicks = 0;
      return;
    }
    linearNetworkThisTick = false;
    linearFailedTicks += 1;
    if (linearFailedTicks < 3) return;
    linearFailedTicks = 0;
    linearClient.resetConnections?.();
    log("Linear unreachable for 3 ticks, connections reset");
  }

  async function runPass(): Promise<TickReport> {
    let report: TickReport | undefined;
    let stat: { requests: number; complexity: number } | undefined;
    try {
      if (linearClient.runTick !== undefined) {
        const out = await linearClient.runTick(pass);
        report = out.value;
        stat = { requests: out.requests, complexity: out.complexity };
      } else {
        linearClient.beginTick?.();
        report = await pass();
        stat = linearClient.endTick?.();
      }
      return report;
    } finally {
      if (report !== undefined) lastTickDispatched = report.dispatched.length;
      tickRead = undefined;
      // Read the counts and record the metric first, even when the pass threw: a failed
      // tick still reports the Linear use it made (D-094).
      try {
        stat ??= linearClient.endTick?.();
        if (stat !== undefined && options.linearMetrics !== undefined) {
          const at = clock.now().toISOString();
          options.linearMetrics.record({
            project: options.project ?? "loop",
            requests: stat.requests,
            complexity: stat.complexity,
            interval: intervalKind,
            at,
          });
          log(
            `${options.project ?? "loop"}: Linear ${stat.requests} requests, ${stat.complexity} complexity`,
          );
        }
      } catch {
        // A metric failure must not mask the pass error or skip the teardown below.
      }
      releaseReservedRuns();
      noteLinearTick();
      // The tick's Linear reads are over: the live state leaves `polling` (MET-315).
      pollingNow = false;
      nextDue =
        clock.now().getTime() +
        (state !== undefined && projectIdle(state) ? idleIntervalMs : DEFAULT_LOOP_INTERVAL_MS);
      options.onChange?.();
      if (options.onStudio !== undefined) {
        await safely("publish Studio", options.onStudio);
      }
    }
  }

  let studioBoard: BoardSnapshot | undefined;

  function partRole(id: string): SubIssueRole | undefined {
    return studioRoles.get(id);
  }

  async function studio(board: BoardSnapshot): Promise<StudioSnapshot> {
    studioBoard = board;
    const studioMetrics = await metrics?.studio?.();
    const now = clock.now();
    const s = state;
    if (s === undefined) return { lanes: [], merges: [], at: now.toISOString() };
    const coordinator = agentForKind(config, "coordinator");
    const limits = activeLimits(holdMap(), now);
    // Loop writes succeed before the cached board sees them. A later board read supersedes them.
    const fetchedAt = Date.parse(board.fetchedAt ?? "");
    for (const [id, move] of studioMoves) {
      if (fetchedAt > move.at) studioMoves.delete(id);
    }
    const issues = board.issues.map((issue) => {
      const move = studioMoves.get(issue.id);
      return move === undefined ? issue : { ...issue, state: move.state };
    });
    const heads: Record<string, string> = {};
    for (const issue of issues) {
      const shipped = s.shipped?.[issue.id];
      const head =
        (shipped === undefined ? undefined : headsByBranch.get(shipped.branch)) ??
        headsByKey.get(issue.key);
      if (head !== undefined) heads[issue.id] = head;
    }
    const snapshot = deriveStudio({
      state: s,
      roles: config.roles,
      issues,
      metrics: studioMetrics ?? { tickets: {} },
      heads,
      now,
      runs: [...studioPlans.values(), ...[...live.values()].map(({ entry }) => entry)],
      ...(coordinator === undefined ? {} : { coordinator }),
      limits,
      parentWaits,
      heldHarness(id, stop) {
        const part = partRole(id);
        const name =
          stop === "plan"
            ? planningAgentName(config)
            : stop === "qa"
              ? agentForKind(config, "qa")
              : stop === "review"
                ? agentForKind(config, "reviewer")
                : part === undefined
                  ? undefined
                  : agentForRole(config, part);
        if (name === undefined) return undefined;
        const main = resolveAgentConfig(config, name);
        if (chooseForRun(s, id, main).agent !== undefined) return undefined;
        const available = availability(id);
        const next = pickHarness(
          harnessForRun(main, { ...available, held: () => false }),
          s.harnessSwitch?.[id]?.from,
        );
        return next?.harness;
      },
    });
    const ids = new Map(issues.map(({ key, id }) => [key, id]));
    const previousStops = new Map(studioStops);
    studioStops.clear();
    for (const lane of snapshot.lanes) {
      const previous = previousStops.get(lane.key);
      const id = ids.get(lane.key);
      if (
        id !== undefined &&
        previous !== undefined &&
        previous !== lane.stop &&
        lane.stops[lane.stop] === undefined
      ) {
        metrics?.record({ type: "studio-stop", parentId: id, stop: lane.stop, at: snapshot.at });
        lane.stops[lane.stop] = snapshot.at;
      }
      studioStops.set(lane.key, lane.stop);
    }
    return snapshot;
  }

  const safeTick = (): void => {
    loop.tick().catch((error) => log(`tick failed: ${message(error)}`));
  };

  const loop: CoordinatorLoop = {
    tick() {
      ticking ??= runPass().finally(() => {
        ticking = undefined;
      });
      return ticking;
    },
    async tickSettled() {
      const running = ticking;
      if (running !== undefined) await running.catch(() => undefined);
    },
    refreshAgents(agents) {
      config = { ...config, agents };
    },
    refreshRoles(roles) {
      config = { ...config, roles };
    },
    refreshLimits(limits) {
      config = { ...config, limits };
    },
    refreshLinear(linear) {
      config = { ...config, linear };
    },
    refreshSource(source) {
      linearClient = source;
      trackedLinear = track(source);
    },
    async releaseExpiredHolds() {
      if (!(await holdsImported())) return;
      await releaseHolds(await init());
    },
    endHold,
    probeHold,
    start() {
      if (timer !== undefined) return;
      stopListening ??= options.limits?.onRead(applyLimitRead);
      stopReleases ??= options.holds?.onRelease(onReleased);
      // The loop left setup: publish the running view before the first tick (MET-291).
      options.onChange?.();
      if (fixedIntervalMs !== undefined) {
        timer = clock.setInterval(safeTick, fixedIntervalMs);
      } else {
        // D-094: wake every 30 s and run only when due, so an idle Project ticks every 120 s.
        timer = clock.setInterval(() => {
          if (clock.now().getTime() >= nextDue) safeTick();
        }, DEFAULT_LOOP_INTERVAL_MS);
      }
      safeTick();
    },
    stop() {
      // A stopped loop no longer takes reads; start() listens again.
      stopListening?.();
      stopListening = undefined;
      stopReleases?.();
      stopReleases = undefined;
      if (timer === undefined) return;
      clock.clearInterval(timer);
      timer = undefined;
    },
    async idle() {
      for (;;) {
        if (ticking) await ticking.catch(() => undefined);
        if (live.size === 0 && !ticking) break;
        await Promise.all([...live.values()].map((l) => l.done));
      }
      await saving;
    },
    running() {
      return [...live.values()].map((l) => l.key);
    },
    limitState: () => linearClient.limitState?.(),
    busy: () => dispatching || live.size > 0 || coordinatorRuns.size > 0,
    shippedPrs() {
      const prs: Record<string, string> = {};
      for (const [id, record] of Object.entries(state?.shipped ?? {})) prs[id] = record.prUrl;
      return prs;
    },
    pause() {
      pausedNow = true;
      return pauseRuns();
    },
    studio,
    snapshot() {
      const runs = [...live.values()].map((l): RunActivity => {
        const a: RunActivity = {
          issueId: l.entry.issueId,
          issueKey: l.key,
          title: l.title,
          agent: l.entry.agent,
          role: l.entry.role,
          startedAt: l.entry.startedAt,
          budgetMs: l.budgetMs,
          tokens: l.tokens,
          harness: l.harness,
          stopping: l.entry.pausedAt !== undefined,
        };
        if (l.model !== undefined) a.model = l.model;
        if (l.effort !== undefined) a.effort = l.effort;
        if (l.switchReason !== undefined) a.switchReason = l.switchReason;
        if (l.lastAction !== undefined) a.lastAction = l.lastAction;
        // The budget's parent comes from the split record only (MET-330): no record, no meter.
        const parentId = Object.entries(state?.splits ?? {}).find(
          ([, split]) => split.parts.includes(l.entry.issueId) || split.qa === l.entry.issueId,
        )?.[0];
        if (parentId !== undefined) {
          const size = parentSizes.get(parentId);
          a.parent = size === undefined ? { id: parentId } : { id: parentId, size };
        }
        return a;
      });
      const blocked = (state?.merges ?? []).flatMap((m) =>
        m.prs
          .filter((pr) => pr.needsHuman !== undefined && pr.mergedAt === undefined)
          .map((pr) => ({
            issueKey: pr.partKey,
            parentKey: m.parentKey,
            prUrl: pr.url,
            reason: pr.needsHuman ?? "",
          })),
      );
      const limits = activeLimits(holdMap(), clock.now());
      const out: LoopSnapshot = {
        lastPollAt: state?.lastPollAt ?? null,
        runs,
        blocked,
        limits,
        usage: state?.usage ?? {},
      };
      if (failed.size > 0) out.failed = Object.fromEntries(failed);
      if (state?.needsInput !== undefined) out.needsInput = { ...state.needsInput };
      if (state?.usageBaseline !== undefined) {
        out.usageBaseline = Object.fromEntries(
          Object.entries(state.usageBaseline).map(([id, b]) => [
            id,
            { input: b.input, cached: b.cached, output: b.output },
          ]),
        );
      }
      const u = state?.selfUpdate;
      if (u !== undefined) {
        out.selfUpdate = { from: u.from, to: u.to, at: u.at, state: u.state };
        if (u.error !== undefined) out.selfUpdate.error = u.error;
      }
      return out;
    },
    resume() {
      pauseInMemory = false;
      pausedNow = false;
      if (timer === undefined) return;
      // A tick already under way may have stopped at the pause check: tick again after it.
      void (ticking ?? Promise.resolve()).catch(() => undefined).then(safeTick);
    },
    wake() {
      if (timer === undefined) return;
      nextDue = 0;
      safeTick();
    },
    coordinatorRun() {
      for (const work of coordinatorWork.values()) return work;
      return undefined;
    },
    polling() {
      return pollingNow;
    },
  };
  return loop;
}

/** The issue key in a coordinator task id such as `grill-MET-12-1`, else the id itself. */
function issueKeyOf(taskId: string): string {
  return /[A-Z][A-Z0-9]*-\d+/.exec(taskId)?.[0] ?? taskId;
}

/** An ISO time as the local HH:MM the limit log line shows (D-094). */
export function clockTime(iso: string): string {
  const at = new Date(iso);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** The longest raw limit message the log keeps (MET-353). */
export const LIMIT_MESSAGE_MAX = 300;

/**
 * "<key>: <Harness> limit message: <text>" (MET-353). The text is on one line, env secret
 * values are masked as check output is, and it is cut to 300 characters.
 */
export function limitMessageLine(
  key: string,
  harness: HarnessId,
  text: string,
  env: NodeJS.ProcessEnv,
): string {
  const clean = maskEnvSecrets(text, env).replace(/\s+/g, " ").trim();
  return `${key}: ${harnessName(harness)} limit message: ${clean.slice(0, LIMIT_MESSAGE_MAX)}`;
}
