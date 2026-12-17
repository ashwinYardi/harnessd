// Loop state at `<project>/state/loop.json`, or `<repo>/.harnessd/state/loop.json` when no
// Project lists the repo (D-091). Linear stays the source of truth;
// this only remembers what a crash would otherwise lose. See docs/LOOP.md.
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  type Call,
  type HarnessId,
  isEscalationTrigger,
  isHarnessId,
  isRecord,
  type NeedsInputReason,
  type RoleName,
  type SelfUpdateState,
  type SelfUpdateView,
  type TokenSum,
} from "@harnessd/shared";
import { writeJsonAtomic } from "../control/files.ts";
import type { ReviewEvent } from "../github/client.ts";
import type { WorktreeKeepReason } from "../worktrees/index.ts";
import type { PartPlanRecord } from "./part-plan.ts";
import type { ReviewEscalation, ReviewFinding, ReviewNotJudged } from "./review.ts";
import type { ReviewDecision, ReviewFixHint } from "./review-decision.ts";

/** A sub-issue an agent is working on. */
export interface InFlightRun {
  issueId: string;
  issueKey: string;
  /** The Linear url, for notices. Older state files lack it. */
  issueUrl?: string;
  role: RoleName;
  /** Agent name from the config. */
  agent: string;
  /** Worktree path; empty until the worktree exists. */
  worktree: string;
  branch: string;
  startedAt: string;
  /** The daemon process that started the run. */
  pid: number;
  /** Set when `harnessd pause` cancelled the run: its worktree is kept (MET-15). */
  pausedAt?: string;
  /** Why the run was cancelled with its worktree kept. Unset means `harnessd pause`. */
  stopReason?: "self-update";
  /** The run's excludes file, so synced files do not count as uncommitted changes. */
  excludesFile?: string;
}

/** Why a worktree is kept for the next run. */
export type InterruptedReason = "paused" | "self-update" | WorktreeKeepReason;

/** A run `harnessd pause` cancelled, or whose worktree holds unshipped work. */
export interface InterruptedRun {
  issueId: string;
  issueKey: string;
  role: RoleName;
  agent: string;
  worktree: string;
  branch: string;
  interruptedAt: string;
  /** `paused`: `harnessd pause`. `self-update`: over budget while an update waited. */
  reason: InterruptedReason;
  /** The run's excludes file, so synced files do not count as uncommitted changes. */
  excludesFile?: string;
}

const INTERRUPTED_REASONS: Record<InterruptedReason, true> = {
  paused: true,
  "self-update": true,
  "uncommitted changes": true,
  "commits not on the remote": true,
};

/** The issue whose merge started a self-update, for the comment and the notice. */
export interface SelfUpdateTrigger {
  id: string;
  key: string;
  url?: string;
}

/** The last self-update (docs/LOOP.md "Self-update"). */
export interface SelfUpdateRecord extends SelfUpdateView {
  /** Not set for the check at daemon start. */
  trigger?: SelfUpdateTrigger;
}

/** One failing item of a QA verdict, with how to reproduce it (D-054). */
export interface QaCase {
  /** C1, C2, … in reply order, or T1 for a case the daemon built itself. */
  id: string;
  /** The exact text of a failing verdict item, or `Tests` / `Verify`. */
  item: string;
  /** The exact command or numbered steps that reproduce the failure. */
  repro: string;
  /** What should happen. */
  expected: string;
  /** What happened. */
  actual: string;
}

/** What QA or the reviewer asked a part to fix; its next run's prompt carries it. */
export interface QaFeedback {
  /**
   * Who sent the part back: QA by default, `review` for a reviewer send-back (MET-225), and
   * `evidence` for a PR body that misses Done-when evidence (D-066).
   */
  source?: "qa" | "review" | "evidence";
  /** The part's PR, when one was found. */
  prUrl?: string;
  /** The request-changes review, when it was posted. */
  reviewUrl?: string;
  /** One line per failing item: the item and its evidence. */
  failing: string[];
  /** The last lines of the tests when they failed, for the resume prompt (MET-156). */
  testTail?: string;
  /** Each failing case with its repro, for the numbered send-back list (D-054). */
  cases?: QaCase[];
  /** The coordinator's fix hint per finding id, printed under its `R<n>` line (MET-243). */
  hints?: ReviewFixHint[];
  /**
   * The Done-when items the PR proves no evidence for, as `<n>. <item>`, while the one
   * evidence fix is due (D-066). Set on an evidence send-back and on a send-back it joined.
   */
  evidence?: string[];
  /** True once the state check moved the part back to Ready for its evidence fix (D-066). */
  reasserted?: boolean;
}

/** A part run's session, so a QA send-back can resume it (MET-156). */
export interface PartSession {
  harness: HarnessId;
  sessionId: string;
  /** The worktree and branch the session ran in; a different one starts cold. */
  worktree: string;
  branch: string;
  at: string;
  /** The absolute repo the part ran in (MET-454, D-097); missing means the working repo. */
  repo?: string;
  /** The agent that ran the session; a D-046 resume needs the same agent (MET-1075). */
  agent?: string;
}

/** One PR QA approved, waiting for the merge gate (MET-14). */
export interface MergePr {
  partId: string;
  partKey: string;
  number: number;
  url: string;
  /** The head QA reviewed and approved. Only this commit is ever merged. */
  sha: string;
  /** The absolute repo the part's PR lives in (MET-454, D-097); missing means the working repo. */
  repo?: string;
  /** Set once the PR is merged, by harnessd or by a human. */
  mergedAt?: string;
  /** Why it waits for a human (protected paths, a refused merge), once it does. */
  needsHuman?: string;
  /** True once the PR carries `merge.label`. */
  labeled?: boolean;
  /** Set when the PR was closed without being merged. */
  closedAt?: string;
}

/** A QA approval of a parent's parts, waiting to be merged (docs/LOOP.md "Merge"). */
export interface PendingMerge {
  qaId: string;
  qaKey: string;
  parentId: string;
  parentKey: string;
  parentUrl: string;
  approvedAt: string;
  prs: MergePr[];
}

/**
 * A harness that hit a usage limit (MET-70). No run starts on it while `until` is in
 * the future. An ended hold with a backoff is kept, so the next limit waits longer.
 */
export interface HarnessHold {
  /** ISO time the hold ends: the harness's reset time, or now plus the backoff. */
  until: string;
  /** ISO time the hold started. */
  since: string;
  /** The last backoff wait, when the harness gave no reset time. An ok run clears it. */
  backoffMs?: number;
  /** ISO time the hold ended; set only on a hold kept for its backoff. */
  endedAt?: string;
}

/**
 * A part whose ship step opened or found its PR. The loop reads it again on each tick, so a
 * Linear automation that moves it to In Progress does not hide it from QA (MET-128).
 */
export interface ShippedPart {
  key: string;
  /** The PR's head branch, so the state check can see whether the PR is still open. */
  branch: string;
  prUrl: string;
  at: string;
  /** The report's Evidence section at this ship, for the reviewer and QA (D-066). */
  evidence?: string;
  /** The absolute repo the part ran in (MET-454, D-097); missing means the working repo. */
  repo?: string;
  /** The files the PR changed at this ship, for the overlap gate (D-096). Optional. */
  files?: string[];
}

/** What QA decided about one part at one PR head (D-040). */
export interface ReviewedHead {
  /** The PR head sha QA read. */
  sha: string;
  verdict: "approved" | "changes_requested";
  /** The failing cases QA recorded, kept for a re-QA after the send-back (D-054). */
  cases?: QaCase[];
}

/** What the reviewer decided about one part at one PR head (MET-224, D-060). */
export interface ReviewerHead {
  /** The PR head sha the reviewer read. */
  sha: string;
  verdict: "approved" | "changes_requested";
  /** Every finding, blocking and nit, with its file and line. */
  findings: ReviewFinding[];
  at: string;
}

/**
 * True when the part passed its one review at this PR head (D-102): the reviewer approved, or
 * the reviewer requested changes at an earlier head and the builder has since pushed its one
 * fix. A part is reviewed once; QA, not a second review, checks the fix.
 */
export function reviewPassed(reviewer: ReviewerHead | undefined, head: string): boolean {
  if (reviewer === undefined) return false;
  return reviewer.verdict === "approved" || reviewer.sha !== head;
}

/**
 * A review the daemon could not post (MET-224, D-058). The verdict is already in
 * `reviewerHeads`; the loop retries only the PR comment on each tick.
 */
export interface PendingReview {
  partId: string;
  partKey: string;
  parentId: string;
  prNumber: number;
  prUrl: string;
  head: string;
  body: string;
  /** The judged verdict, so the settle runs after a failed post is retried (MET-225). */
  verdict?: "approved" | "changes_requested";
  /** The verdict's findings, kept with the verdict for that settle. */
  findings?: ReviewFinding[];
  /** True once the PR comment is posted; the settle then runs and drops the record. */
  posted?: boolean;
  /** The posted review, once a retry succeeds. */
  reviewUrl?: string;
  /** The settle steps already done, by the name the log gives them (D-058). */
  done?: string[];
}

/**
 * A review settlement a network error left unfinished, per part id (MET-230, D-058). It
 * holds the settle inputs and the done steps, so the loop can retry an escalation that has
 * no PR comment record to replay.
 */
export interface PendingReviewSettle {
  partId: string;
  partKey: string;
  parentId: string;
  prNumber: number;
  prUrl: string;
  head: string;
  /** The judged verdict, when the settlement applies one. */
  verdict?: "approved" | "changes_requested";
  findings?: ReviewFinding[];
  /** Why the review could not judge the head. */
  notJudged?: ReviewNotJudged;
  /**
   * The not-judged escalation this settle already decided, with its reasons in order
   * (MET-232, D-052). A replay applies it instead of counting the run again.
   */
  escalation?: ReviewEscalation;
  /**
   * The coordinator's decision on a changes_requested verdict, saved before the first write
   * (MET-243). A replay applies it instead of running the coordinator again.
   */
  decision?: ReviewDecision;
  /** The run's error, for a failed review. */
  error?: string;
  /** The posted review, when there is one. */
  reviewUrl?: string;
  /** The settle steps already done, by the name the log gives them. */
  done: string[];
}

/**
 * The usage sum before a budget escalation. When a human moves the parent back to Ready,
 * the budget counts from this point (D-040).
 */
export interface UsageBaseline extends TokenSum {
  at: string;
}

/**
 * A Ready parent the loop split, by parent id (MET-154). Linear reads can lag a few seconds
 * behind writes, so this guards against a second grill and split from a stale read. Dropped
 * when Linear shows the parent Done or Canceled, or when the owner canceled every part.
 */
export interface SplitRecord {
  key: string;
  /** The work-part ids this split created or reused. */
  parts: string[];
  /** The QA sub-issue id. Absent when every part has QA none (D-084). */
  qa?: string;
  /** The union of the parts' Files lists, repo-relative and normalized (D-096). */
  files?: string[];
  /** True for an issue built on itself: one builder, one branch, one PR (D-110). `parts` is `[<issue id>]` and `qa` is absent. */
  self?: boolean;
  /** Keys of the sibling issues filed from this issue's plan, in plan order (D-110). */
  siblings?: string[];
  /** Sibling issues still to file, in plan order (D-110). */
  pendingSiblings?: Array<{ title: string; description: string }>;
  /** Sibling related relations still to create, by sibling id and key (D-110). */
  pendingRelations?: Array<{ id: string; key: string }>;
  /** Why the plan is one part or splits, for the plan comment on a retry (D-110). */
  reason?: string;
  at: string;
}

/**
 * The workflow version a parent is pinned to (D-101, MET-1078). Written when the loop takes
 * the parent from Ready at the grill start; kept until the parent is Done, Canceled or
 * Backlog. A parent with no pin reads as version 1.
 */
export interface WorkflowPin {
  version: number;
  at: string;
}

/**
 * A later parent held because its work overlaps an earlier parent in flight (D-096). Written
 * at a ship step when the PR's changed files hit the earlier parent's files. Optional for old
 * files.
 */
export interface OverlapHold {
  /** The earlier parent's key. */
  with: string;
  /** The overlapping files, repo-relative and normalized. */
  files: string[];
  at: string;
}

/**
 * A run that must move to the next harness in the role order (D-048). The next dispatch of
 * that issue picks the first usable harness after `from`.
 */
export interface HarnessSwitch {
  from: HarnessId;
  /** Why it moved, as the log says it: "timed out", "stalled", "hit its usage limit", … */
  reason: string;
  at: string;
  /**
   * Harness failures in a row for this issue, counting this one (D-068). While it is below the
   * number of usable harnesses, a harness failure counts no run attempt. Optional for old files.
   */
  tries?: number;
}

/** A flaky QA rerun a part already had: the head and the items that failed (D-068). */
export interface FlakyRerun {
  head: string;
  items: string[];
}

/** An issue that waits after an outside error, until `until` (D-068). */
export interface TriageBackoff {
  until: string;
  /** The wait this time; the next one doubles it, up to the cap. */
  ms: number;
}

/**
 * Intake paused by a permanent outside error: no new parent is split (D-068). The pause has no
 * end time: it holds until a call succeeds. `signatures` lists each error that paused it, so
 * one signature pauses and notifies once. An old file's `until` still ends its pause.
 */
export interface IntakePause {
  reason: string;
  at: string;
  until?: string;
  signatures?: string[];
  /** When the loop last probed the failing services; the next probe is 10 minutes later. */
  probedAt?: string;
}

/** Not-code QA reruns of a part at one head (D-068): the second one waits and sends a notice. */
export interface TriageRerun {
  head: string;
  count: number;
}

/** The CI rerun harnessd tried for a PR (D-069), recorded even when GitHub refused it. */
export interface CiRerun {
  head: string;
  checks: string[];
  /** Every Actions run id tried for this PR: each run gets one rerun at most. */
  runIds?: string[];
}

/** Not-judged QA rounds of a part at one head, and why (D-052). */
export interface NotJudgedCount {
  head: string;
  count: number;
  reasons: string[];
}

/** What triage keeps across ticks (D-068). Every key is optional, for old files. */
export interface TriageState {
  /** Check names that failed and then passed on a rerun, with when it was seen (D-069). */
  flakyChecks?: Record<string, string>;
  /** The CI rerun of each approved PR, by PR url (D-069). */
  ciReruns?: Record<string, CiRerun>;
  /** Review thread ids each PR already sent back, by PR url (D-069). */
  threads?: Record<string, string[]>;
  /** The head at which GitHub refused `gh pr update-branch`, by PR url (D-069). */
  branchUpdates?: Record<string, string>;
  /** Babysit fixes sent to each part, by part id, across heads; at most 3 (D-069). */
  babysitFixes?: Record<string, number>;
  flaky?: Record<string, FlakyRerun>;
  /** The cases of a part that already reran as setup, at one head (D-068). */
  setup?: Record<string, FlakyRerun>;
  /** Old files only: the loop no longer writes it; the D-052 not-judged count bounds reruns. */
  reruns?: Record<string, TriageRerun>;
  backoff?: Record<string, TriageBackoff>;
  intakePause?: IntakePause;
  /** Each signature of an ended pause, with when it ended; kept 24 hours (D-068). */
  pausedSignatures?: Record<string, string>;
  /** QA `external` verdicts of a part at one head; at most 6 (D-068). */
  externalTries?: Record<string, TriageRerun>;
  /**
   * The coordinator's own auto-resolutions per part id (D-095). A bound: resolver 1 re-queues
   * a turn-capped review once per part and head. Optional for old files; a malformed entry drops.
   */
  autoResolved?: Record<string, { head: string; kind: string }>;
}

/** One review of a QA round that a network error left to post (MET-213, D-058). */
export interface PendingQaReview {
  partId: string;
  partKey: string;
  decision: "approve" | "request_changes" | "error";
  failing: string[];
  cases?: QaCase[];
  /** The open code cases triage sends to the builder, when fewer than `cases` (D-068). */
  fixCases?: QaCase[];
  /** The PR and the head the review names. Unset when the review had no PR. */
  prNumber?: number;
  prUrl?: string;
  head?: string;
  /** The review event and body to post on the retry. */
  event?: ReviewEvent;
  body?: string;
  /** True once the review is posted, or it had no post to make. */
  done: boolean;
  /** Kept for the settle: a setup error, a not-judged reason, its evidence. */
  setup?: boolean;
  /** True when the PR head moved while QA ran; such a verdict is never settled (MET-226). */
  stale?: boolean;
  notJudged?: "turn_cap" | "timeout" | "stalled" | "not_json" | "no_cases" | "triage";
  error?: string;
  testTail?: string;
  reviewUrl?: string;
  postedAs?: ReviewEvent;
}

/**
 * A Ready move a network error blocked after a run ended, per issue id (MET-267, D-058). The
 * loop retries it before dispatch on each tick, so a part never stays In Progress with no run.
 */
export interface PendingRequeue {
  key: string;
  at: string;
}

/**
 * A QA verdict a network error left unfinished, per QA sub-issue id (MET-213, D-058).
 * The loop posts each review not done, then runs the settle with its done steps skipped,
 * early in every tick until nothing is left.
 */
export interface PendingQa {
  parentId: string;
  qaKey?: string;
  reviews: PendingQaReview[];
  /** The settle steps already done, by the name the log gives them. */
  done: string[];
}

export interface LoopState {
  version: 1;
  /** ISO time of the last poll, null before the first. */
  lastPollAt: string | null;
  inFlight: InFlightRun[];
  /** Runs cancelled by a pause, with the worktree kept for inspection. */
  interrupted: InterruptedRun[];
  /** Failed runs per sub-issue id (D-014: one retry, then Needs input). */
  attempts: Record<string, number>;
  /** Failed QA rounds per parent issue id (D-014: the second one escalates). */
  qaFailures: Record<string, number>;
  /**
   * The D-052 not-judged rounds of each part at one head, by part id (D-068). It lives in the
   * file, so a restart keeps the bound. Optional for old files.
   */
  qaNotJudged?: Record<string, NotJudgedCount>;
  /**
   * Changes_requested reviews per part id (D-062). A part gets one review pass, so this is
   * at most 1 for new work (D-102). Earlier versions also counted no-verdict runs here.
   */
  reviewFailures: Record<string, number>;
  /**
   * Failed review runs with no verdict per part id (MET-225, D-014: at `qa_max_failures`
   * they escalate). Kept apart from judged rounds, so a failed run never consumes a round
   * and a round never consumes a failed run (D-062). Optional for a file from before the
   * split; a missing key also marks its `reviewFailures` count as mixed and unusable.
   */
  reviewRunFailures?: Record<string, number>;
  /** Open QA requests per part sub-issue id, cleared when the part's next run succeeds. */
  qaFeedback: Record<string, QaFeedback>;
  /** QA approvals the merge gate has not finished, one per QA sub-issue. */
  merges: PendingMerge[];
  /** Failed CI or merge conflicts per parent issue id (D-014: the second one escalates). */
  gateFailures: Record<string, number>;
  /** PR URL to the time its needs-human ping went out, so it goes out once. */
  humanPings: Record<string, string>;
  /** Target commit to the time its blocked or failed notice went out, so it goes out once. */
  selfUpdateNotices: Record<string, string>;
  /** The last self-update, if any. */
  selfUpdate?: SelfUpdateRecord;
  /**
   * Harnesses held by a usage limit (MET-70). Legacy with a global hold store (D-092): the
   * first start moves these into `<globalDir>/state/holds.json` and leaves the key empty.
   * A loop with no hold store still keeps its holds here.
   */
  limits: Partial<Record<HarnessId, HarnessHold>>;
  /** The PR head QA last judged, per part id (D-040). Optional for old files. */
  reviewedHeads?: Record<string, ReviewedHead>;
  /** The PR head the reviewer last judged, per part id (MET-224, D-060). */
  reviewerHeads?: Record<string, ReviewerHead>;
  /** Review comments a failed post left to send, per part id (MET-224, D-058). */
  pendingReview?: Record<string, PendingReview>;
  /** Review settlements a network error left unfinished, per part id (MET-230, D-058). */
  pendingReviewSettle?: Record<string, PendingReviewSettle>;
  /** Parts the ship step moved to In Review, per part id (MET-128). Optional for old files. */
  shipped?: Record<string, ShippedPart>;
  /** Tokens used per parent issue id, across grill, plan, part and QA runs (D-040). */
  usage?: Record<string, TokenSum>;
  /** Usage at the last budget escalation, per parent issue id (D-040). */
  usageBaseline?: Record<string, UsageBaseline>;
  /** Parents the loop split, per parent issue id (MET-154). Optional for old files. */
  splits?: Record<string, SplitRecord>;
  /**
   * Split parents that hold a parent slot now, by parent id, with the key and ISO time they
   * took it (MET-1083, D-108). Optional for old files: no holders.
   */
  parentSlots?: Record<string, { key: string; at: string }>;
  /**
   * The failing case count of each parent's last failed QA round, by parent id (MET-1083).
   * Missing means no previous count. Optional for old files.
   */
  qaFailingCases?: Record<string, number>;
  /** Each part's build plan, by part id (D-109). Optional for old files. */
  partPlans?: Record<string, PartPlanRecord>;
  /** The workflow version each in-flight parent is pinned to (MET-1078). Optional for old files. */
  workflowPins?: Record<string, WorkflowPin>;
  /** Later parents held by a build-time file overlap, per later parent id (D-096). */
  overlapHolds?: Record<string, OverlapHold>;
  /** The last session of each part run, per part id (MET-156). Optional for old files. */
  sessions?: Record<string, PartSession>;
  /** The files the last scope note named, per part id, so a send-back notes a set once (MET-289). */
  scopeNotes?: Record<string, string[]>;
  /** The next harness to try, per issue id (D-048). Optional for old files. */
  harnessSwitch?: Record<string, HarnessSwitch>;
  /** QA verdicts a network error left to post and settle, per QA sub-issue id (MET-213). */
  pendingQa?: Record<string, PendingQa>;
  /**
   * Ready moves a network error blocked, per issue id (MET-267, D-058). Optional for old files.
   */
  pendingRequeue?: Record<string, PendingRequeue>;
  /**
   * When a split note first warned that the repo runs no live app (MET-180). Optional, so a
   * file from before it loads; the warning comes again only when the key is removed.
   */
  qaLiveWarned?: string;
  /** Flaky reruns, outside-error backoffs and the intake pause (D-068). Optional for old files. */
  triage?: TriageState;
  /**
   * Why each issue went to Needs input, and the owner's next step, per issue id (MET-440).
   * Written after the move lands, replaced by a new move, and cleared when the tick read
   * shows the issue in another state. Optional for old files.
   */
  needsInput?: Record<string, NeedsInputRecord>;
}

/** One Needs input record: a one-line reason, a fixed next step and the ISO time of the move. */
export type NeedsInputRecord = NeedsInputReason;

export function emptyLoopState(): LoopState {
  return {
    version: 1,
    lastPollAt: null,
    inFlight: [],
    interrupted: [],
    attempts: {},
    qaFailures: {},
    reviewFailures: {},
    // Written even when empty, so a new file is never mistaken for a pre-split one.
    reviewRunFailures: {},
    qaFeedback: {},
    merges: [],
    gateFailures: {},
    humanPings: {},
    selfUpdateNotices: {},
    limits: {},
  };
}

/** Where the loop keeps its state. */
export interface LoopStore {
  load(): Promise<LoopState>;
  save(state: LoopState): Promise<void>;
}

/**
 * The folder that holds the loop state: `<project>/state` when a Project lists the repo
 * (D-091), else the old `<repo>/.harnessd/state`.
 */
export function loopStateDir(repoDir: string, projectDir?: string): string {
  return projectDir === undefined ? join(repoDir, ".harnessd", "state") : join(projectDir, "state");
}

export function loopStatePath(repoDir: string, projectDir?: string): string {
  return join(loopStateDir(repoDir, projectDir), "loop.json");
}

function isRun(value: unknown): value is InFlightRun {
  const r = value as Partial<InFlightRun> | null;
  return (
    typeof r === "object" &&
    r !== null &&
    typeof r.issueId === "string" &&
    typeof r.issueKey === "string" &&
    typeof r.role === "string" &&
    typeof r.agent === "string" &&
    typeof r.worktree === "string" &&
    typeof r.branch === "string" &&
    typeof r.startedAt === "string" &&
    typeof r.pid === "number" &&
    (r.pausedAt === undefined || typeof r.pausedAt === "string") &&
    (r.stopReason === undefined || r.stopReason === "self-update") &&
    (r.excludesFile === undefined || typeof r.excludesFile === "string")
  );
}

function interruptedRun(value: unknown): InterruptedRun | undefined {
  const r = value as Partial<InterruptedRun> | null;
  if (
    typeof r !== "object" ||
    r === null ||
    typeof r.issueId !== "string" ||
    typeof r.issueKey !== "string" ||
    typeof r.role !== "string" ||
    typeof r.agent !== "string" ||
    typeof r.worktree !== "string" ||
    typeof r.branch !== "string" ||
    typeof r.interruptedAt !== "string" ||
    // A file from before the unshipped-work reasons has no reason: it means paused.
    (r.reason !== undefined && INTERRUPTED_REASONS[r.reason] !== true) ||
    (r.excludesFile !== undefined && typeof r.excludesFile !== "string")
  ) {
    return undefined;
  }
  return {
    issueId: r.issueId,
    issueKey: r.issueKey,
    role: r.role,
    agent: r.agent,
    worktree: r.worktree,
    branch: r.branch,
    interruptedAt: r.interruptedAt,
    reason: r.reason ?? "paused",
    ...(r.excludesFile !== undefined ? { excludesFile: r.excludesFile } : {}),
  };
}

function interruptedRuns(value: unknown): InterruptedRun[] {
  if (!Array.isArray(value)) return [];
  return value.map(interruptedRun).filter((run): run is InterruptedRun => run !== undefined);
}

function counts(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, n] of Object.entries(value)) {
    if (typeof n === "number" && Number.isInteger(n) && n > 0) out[id] = n;
  }
  return out;
}

function isQaCase(value: unknown): value is QaCase {
  const c = value as Partial<QaCase> | null;
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  return (
    typeof c === "object" &&
    c !== null &&
    nonEmpty(c.id) &&
    nonEmpty(c.item) &&
    nonEmpty(c.repro) &&
    nonEmpty(c.expected) &&
    nonEmpty(c.actual)
  );
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** The cases array, or undefined when absent or any entry is malformed (D-054). */
function qaCases(value: unknown): QaCase[] | undefined {
  if (!Array.isArray(value) || !value.every(isQaCase)) return undefined;
  return value;
}

/** One fix hint, or undefined when its id or hint is missing (MET-243). */
function reviewFixHint(value: unknown): ReviewFixHint | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const h = value as Partial<ReviewFixHint>;
  if (!isText(h.id) || !isText(h.hint)) return undefined;
  return { id: h.id.trim(), hint: h.hint.trim() };
}

/** The fix hints, or undefined when absent or any entry is malformed (MET-243). */
function reviewFixHints(value: unknown): ReviewFixHint[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ReviewFixHint[] = [];
  for (const raw of value) {
    const hint = reviewFixHint(raw);
    if (hint === undefined) return undefined;
    out.push(hint);
  }
  return out;
}

/** A saved coordinator review decision, or undefined when malformed (MET-243). */
function reviewDecision(value: unknown): ReviewDecision | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const d = value as Record<string, unknown>;
  if (d.decision === "fix") {
    const hints = reviewFixHints(d.hints === undefined ? [] : d.hints);
    if (hints === undefined) return undefined;
    return { decision: "fix", hints };
  }
  if (d.decision !== "escalate") return undefined;
  if (typeof d.trigger !== "string" || !isEscalationTrigger(d.trigger)) return undefined;
  if (!isText(d.question) || !isText(d.recommendation)) return undefined;
  if (!Array.isArray(d.options) || d.options.length === 0) return undefined;
  if (!d.options.every(isText)) return undefined;
  return {
    decision: "escalate",
    trigger: d.trigger,
    question: d.question.trim(),
    options: d.options.map((option) => option.trim()),
    recommendation: d.recommendation.trim(),
  };
}

function feedback(value: unknown): Record<string, QaFeedback> {
  const out: Record<string, QaFeedback> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const f = raw as Partial<QaFeedback> | null;
    if (typeof f !== "object" || f === null || !Array.isArray(f.failing)) continue;
    const entry: QaFeedback = { failing: f.failing.filter((l) => typeof l === "string") };
    if (f.source === "qa" || f.source === "review" || f.source === "evidence") {
      entry.source = f.source;
    }
    if (typeof f.prUrl === "string") entry.prUrl = f.prUrl;
    if (typeof f.reviewUrl === "string") entry.reviewUrl = f.reviewUrl;
    if (typeof f.testTail === "string") entry.testTail = f.testTail;
    const cases = qaCases(f.cases);
    if (cases !== undefined) entry.cases = cases;
    const hints = f.hints === undefined ? undefined : reviewFixHints(f.hints);
    if (hints !== undefined) entry.hints = hints;
    if (Array.isArray(f.evidence)) {
      entry.evidence = f.evidence.filter((line) => typeof line === "string");
    }
    if (f.reasserted === true) entry.reasserted = true;
    out[id] = entry;
  }
  return out;
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isMergePr(value: unknown): value is MergePr {
  const p = value as Partial<MergePr> | null;
  return (
    typeof p === "object" &&
    p !== null &&
    typeof p.partId === "string" &&
    typeof p.partKey === "string" &&
    typeof p.number === "number" &&
    typeof p.url === "string" &&
    typeof p.sha === "string" &&
    p.sha !== "" &&
    optionalString(p.mergedAt) &&
    optionalString(p.needsHuman) &&
    optionalString(p.closedAt) &&
    optionalString(p.repo) &&
    (p.labeled === undefined || typeof p.labeled === "boolean")
  );
}

function merges(value: unknown): PendingMerge[] {
  if (!Array.isArray(value)) return [];
  const out: PendingMerge[] = [];
  for (const raw of value) {
    const m = raw as Partial<PendingMerge> | null;
    if (
      typeof m !== "object" ||
      m === null ||
      typeof m.qaId !== "string" ||
      typeof m.qaKey !== "string" ||
      typeof m.parentId !== "string" ||
      typeof m.parentKey !== "string" ||
      typeof m.parentUrl !== "string" ||
      typeof m.approvedAt !== "string" ||
      !Array.isArray(m.prs) ||
      !m.prs.every(isMergePr)
    ) {
      // A half-readable approval is dropped rather than merged on a guess.
      continue;
    }
    out.push(m as PendingMerge);
  }
  return out;
}

/** The noted file lists per part id; a non-list entry drops, and so does a non-string file. */
function scopeNotes(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isRecord(value)) return out;
  for (const [id, files] of Object.entries(value)) {
    if (!Array.isArray(files)) continue;
    out[id] = files.filter((file): file is string => typeof file === "string");
  }
  return out;
}

function strings(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [key, v] of Object.entries(value)) if (typeof v === "string") out[key] = v;
  return out;
}

const SELF_UPDATE_STATES: readonly SelfUpdateState[] = [
  "pending",
  "applying",
  "done",
  "blocked",
  "failed",
];

function selfUpdate(value: unknown): SelfUpdateRecord | undefined {
  const u = value as Partial<SelfUpdateRecord> | null;
  if (
    typeof u !== "object" ||
    u === null ||
    typeof u.from !== "string" ||
    typeof u.to !== "string" ||
    typeof u.at !== "string" ||
    !SELF_UPDATE_STATES.includes(u.state as SelfUpdateState)
  ) {
    return undefined;
  }
  const out: SelfUpdateRecord = {
    from: u.from,
    to: u.to,
    at: u.at,
    state: u.state as SelfUpdateState,
  };
  if (typeof u.error === "string") out.error = u.error;
  const t = u.trigger as Partial<SelfUpdateTrigger> | undefined;
  if (
    typeof t === "object" &&
    t !== null &&
    typeof t.id === "string" &&
    typeof t.key === "string"
  ) {
    out.trigger = { id: t.id, key: t.key, ...(typeof t.url === "string" ? { url: t.url } : {}) };
  }
  return out;
}

/** Reads saved holds, keeping only well-formed ones (loop.json `limits`, holds.json). */
export function parseHolds(value: unknown): Partial<Record<HarnessId, HarnessHold>> {
  const out: Partial<Record<HarnessId, HarnessHold>> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const h = raw as Partial<HarnessHold> | null;
    if (!isHarnessId(id) || typeof h !== "object" || h === null) continue;
    if (typeof h.until !== "string" || typeof h.since !== "string") continue;
    const hold: HarnessHold = { until: h.until, since: h.since };
    if (typeof h.backoffMs === "number" && h.backoffMs > 0) hold.backoffMs = h.backoffMs;
    if (typeof h.endedAt === "string") hold.endedAt = h.endedAt;
    out[id] = hold;
  }
  return out;
}

function reviewedHeads(value: unknown): Record<string, ReviewedHead> {
  const out: Record<string, ReviewedHead> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const h = raw as Partial<ReviewedHead> | null;
    if (typeof h !== "object" || h === null) continue;
    if (typeof h.sha !== "string" || h.sha === "") continue;
    if (h.verdict !== "approved" && h.verdict !== "changes_requested") continue;
    const entry: ReviewedHead = { sha: h.sha, verdict: h.verdict };
    const cases = qaCases(h.cases);
    if (cases !== undefined) entry.cases = cases;
    out[id] = entry;
  }
  return out;
}

function reviewFinding(value: unknown): ReviewFinding | undefined {
  const f = value as Partial<ReviewFinding> | null;
  if (typeof f !== "object" || f === null) return undefined;
  if (typeof f.file !== "string" || f.file.trim() === "") return undefined;
  if (typeof f.line !== "number" || !Number.isInteger(f.line) || f.line < 1) return undefined;
  if (f.severity !== "blocking" && f.severity !== "nit") return undefined;
  if (f.kind !== "code" && f.kind !== "design") return undefined;
  if (typeof f.text !== "string" || f.text.trim() === "") return undefined;
  const finding: ReviewFinding = {
    file: f.file,
    line: f.line,
    severity: f.severity,
    kind: f.kind,
    text: f.text,
  };
  // The reason a blocking finding blocks (D-067); an unknown value is dropped.
  if (
    f.why === "correctness" ||
    f.why === "security" ||
    f.why === "scope" ||
    f.why === "done_when"
  ) {
    finding.why = f.why;
  }
  return finding;
}

function reviewFindings(value: unknown): ReviewFinding[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ReviewFinding[] = [];
  for (const raw of value) {
    const finding = reviewFinding(raw);
    if (finding === undefined) return undefined;
    out.push(finding);
  }
  return out;
}

function reviewerHeads(value: unknown): Record<string, ReviewerHead> {
  const out: Record<string, ReviewerHead> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const h = raw as Partial<ReviewerHead> | null;
    if (typeof h !== "object" || h === null) continue;
    if (typeof h.sha !== "string" || h.sha === "") continue;
    if (h.verdict !== "approved" && h.verdict !== "changes_requested") continue;
    const findings = reviewFindings(h.findings);
    if (findings === undefined) continue;
    if (typeof h.at !== "string" || h.at === "") continue;
    out[id] = { sha: h.sha, verdict: h.verdict, findings, at: h.at };
  }
  return out;
}

/** A half-readable pending review is dropped: its comment cannot be replayed safely. */
function pendingReviews(value: unknown): Record<string, PendingReview> {
  const out: Record<string, PendingReview> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<PendingReview> | null;
    if (typeof r !== "object" || r === null) continue;
    if (typeof r.partId !== "string" || r.partId === "") continue;
    if (typeof r.partKey !== "string" || r.partKey === "") continue;
    if (typeof r.parentId !== "string" || r.parentId === "") continue;
    if (typeof r.prNumber !== "number" || !Number.isInteger(r.prNumber) || r.prNumber <= 0) {
      continue;
    }
    if (typeof r.prUrl !== "string") continue;
    if (typeof r.head !== "string" || r.head === "") continue;
    if (typeof r.body !== "string") continue;
    if (r.reviewUrl !== undefined && typeof r.reviewUrl !== "string") continue;
    if (r.verdict !== undefined && r.verdict !== "approved" && r.verdict !== "changes_requested") {
      continue;
    }
    if (r.posted !== undefined && typeof r.posted !== "boolean") continue;
    if (
      r.done !== undefined &&
      (!Array.isArray(r.done) || !r.done.every((s) => typeof s === "string"))
    ) {
      continue;
    }
    const findings = r.findings === undefined ? undefined : reviewFindings(r.findings);
    if (r.findings !== undefined && findings === undefined) continue;
    out[id] = {
      partId: r.partId,
      partKey: r.partKey,
      parentId: r.parentId,
      prNumber: r.prNumber,
      prUrl: r.prUrl,
      head: r.head,
      body: r.body,
      ...(r.verdict === undefined ? {} : { verdict: r.verdict }),
      ...(findings === undefined ? {} : { findings }),
      ...(r.posted === undefined ? {} : { posted: r.posted }),
      ...(r.reviewUrl === undefined ? {} : { reviewUrl: r.reviewUrl }),
      ...(r.done === undefined ? {} : { done: r.done }),
    };
  }
  return out;
}

/** A half-readable pending settlement is dropped: its writes cannot be replayed safely. */
function pendingReviewSettles(value: unknown): Record<string, PendingReviewSettle> {
  const out: Record<string, PendingReviewSettle> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<PendingReviewSettle> | null;
    if (typeof r !== "object" || r === null) continue;
    if (typeof r.partId !== "string" || r.partId === "") continue;
    if (typeof r.partKey !== "string" || r.partKey === "") continue;
    if (typeof r.parentId !== "string" || r.parentId === "") continue;
    if (typeof r.prNumber !== "number" || !Number.isInteger(r.prNumber) || r.prNumber <= 0) {
      continue;
    }
    if (typeof r.prUrl !== "string") continue;
    if (typeof r.head !== "string" || r.head === "") continue;
    if (r.verdict !== undefined && r.verdict !== "approved" && r.verdict !== "changes_requested") {
      continue;
    }
    if (r.notJudged !== undefined && !isReviewNotJudged(r.notJudged)) continue;
    if (!optionalString(r.error) || !optionalString(r.reviewUrl)) continue;
    const findings = r.findings === undefined ? undefined : reviewFindings(r.findings);
    if (r.findings !== undefined && findings === undefined) continue;
    const escalation = r.escalation === undefined ? undefined : reviewEscalation(r.escalation);
    if (r.escalation !== undefined && escalation === undefined) continue;
    // A malformed decision drops only that field, so the settle still replays its writes and
    // the loop decides again (MET-243).
    const decision = r.decision === undefined ? undefined : reviewDecision(r.decision);
    if (!Array.isArray(r.done) || !r.done.every((step) => typeof step === "string")) continue;
    out[id] = {
      partId: r.partId,
      partKey: r.partKey,
      parentId: r.parentId,
      prNumber: r.prNumber,
      prUrl: r.prUrl,
      head: r.head,
      ...(r.verdict === undefined ? {} : { verdict: r.verdict }),
      ...(findings === undefined ? {} : { findings }),
      ...(r.notJudged === undefined ? {} : { notJudged: r.notJudged }),
      ...(escalation === undefined ? {} : { escalation }),
      ...(decision === undefined ? {} : { decision }),
      ...(r.error === undefined ? {} : { error: r.error }),
      ...(r.reviewUrl === undefined ? {} : { reviewUrl: r.reviewUrl }),
      done: r.done,
    };
  }
  return out;
}

function reviewEscalation(value: unknown): ReviewEscalation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const e = value as Partial<ReviewEscalation>;
  if (!Array.isArray(e.reasons) || e.reasons.length === 0) return undefined;
  if (!e.reasons.every((reason) => typeof reason === "string" && reason !== "")) return undefined;
  return { reasons: e.reasons };
}

function isReviewNotJudged(value: unknown): value is ReviewNotJudged {
  return value === "turn_cap" || value === "timeout" || value === "stalled" || value === "not_json";
}

function shippedParts(value: unknown): Record<string, ShippedPart> {
  const out: Record<string, ShippedPart> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const p = raw as Partial<ShippedPart> | null;
    if (typeof p !== "object" || p === null) continue;
    if (typeof p.key !== "string" || p.key === "") continue;
    if (typeof p.branch !== "string" || p.branch === "") continue;
    out[id] = {
      key: p.key,
      branch: p.branch,
      prUrl: typeof p.prUrl === "string" ? p.prUrl : "",
      at: typeof p.at === "string" ? p.at : "",
      ...(typeof p.evidence === "string" ? { evidence: p.evidence } : {}),
      // An old file has no repo: it ran in the working repo. A malformed value drops only it.
      ...(typeof p.repo === "string" && p.repo !== "" ? { repo: p.repo } : {}),
      ...(Array.isArray(p.files) && p.files.every((f) => typeof f === "string" && f !== "")
        ? { files: p.files }
        : {}),
    };
  }
  return out;
}

function splitRecords(value: unknown): Record<string, SplitRecord> {
  const out: Record<string, SplitRecord> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const s = raw as Partial<SplitRecord> | null;
    if (typeof s !== "object" || s === null) continue;
    if (typeof s.key !== "string" || s.key === "") continue;
    if (!Array.isArray(s.parts) || s.parts.length === 0) continue;
    if (!s.parts.every((p) => typeof p === "string" && p !== "")) continue;
    if (s.self === true && (s.parts.length !== 1 || s.parts[0] !== id)) continue;
    if (s.qa !== undefined && (typeof s.qa !== "string" || s.qa === "")) continue;
    if (typeof s.at !== "string" || s.at === "") continue;
    const pendingSiblings =
      Array.isArray(s.pendingSiblings) && s.pendingSiblings.length > 0
        ? s.pendingSiblings.map((entry) =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { title?: unknown }).title === "string" &&
            (entry as { title: string }).title !== "" &&
            typeof (entry as { description?: unknown }).description === "string"
              ? {
                  title: (entry as { title: string }).title,
                  description: (entry as { description: string }).description,
                }
              : undefined,
          )
        : undefined;
    const pendingRelations =
      Array.isArray(s.pendingRelations) && s.pendingRelations.length > 0
        ? s.pendingRelations.map((entry) =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { id?: unknown }).id === "string" &&
            (entry as { id: string }).id !== "" &&
            typeof (entry as { key?: unknown }).key === "string" &&
            (entry as { key: string }).key !== ""
              ? { id: (entry as { id: string }).id, key: (entry as { key: string }).key }
              : undefined,
          )
        : undefined;
    out[id] = {
      key: s.key,
      parts: s.parts,
      ...(s.qa === undefined ? {} : { qa: s.qa }),
      ...(Array.isArray(s.files) && s.files.every((f) => typeof f === "string" && f !== "")
        ? { files: s.files }
        : {}),
      ...(s.self === true ? { self: true } : {}),
      ...(Array.isArray(s.siblings) && s.siblings.every((k) => typeof k === "string" && k !== "")
        ? { siblings: s.siblings }
        : {}),
      ...(pendingSiblings?.every((entry) => entry !== undefined)
        ? { pendingSiblings: pendingSiblings as Array<{ title: string; description: string }> }
        : {}),
      ...(pendingRelations?.every((entry) => entry !== undefined)
        ? { pendingRelations: pendingRelations as Array<{ id: string; key: string }> }
        : {}),
      ...(typeof s.reason === "string" && s.reason !== "" ? { reason: s.reason } : {}),
      at: s.at,
    };
  }
  return out;
}

/** Reads saved workflow pins, keeping only well-formed entries (MET-1078). */
export function parseWorkflowPins(value: unknown): Record<string, WorkflowPin> {
  const out: Record<string, WorkflowPin> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const pin = raw as Partial<WorkflowPin> | null;
    if (typeof pin !== "object" || pin === null) continue;
    if (typeof pin.version !== "number" || !Number.isInteger(pin.version) || pin.version < 1) {
      continue;
    }
    if (typeof pin.at !== "string" || pin.at === "") continue;
    out[id] = { version: pin.version, at: pin.at };
  }
  return out;
}

function parentSlotRecords(value: unknown): Record<string, { key: string; at: string }> {
  const out: Record<string, { key: string; at: string }> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const entry = raw as Partial<{ key: string; at: string }> | null;
    if (typeof entry !== "object" || entry === null) continue;
    if (typeof entry.key !== "string" || entry.key === "") continue;
    if (typeof entry.at !== "string" || entry.at === "") continue;
    out[id] = { key: entry.key, at: entry.at };
  }
  return out;
}

function overlapHoldRecords(value: unknown): Record<string, OverlapHold> {
  const out: Record<string, OverlapHold> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const h = raw as Partial<OverlapHold>;
    if (typeof h.with !== "string" || h.with === "") continue;
    if (!Array.isArray(h.files) || !h.files.every((f) => typeof f === "string" && f !== ""))
      continue;
    if (typeof h.at !== "string" || h.at === "") continue;
    out[id] = { with: h.with, files: h.files, at: h.at };
  }
  return out;
}

function harnessSwitches(value: unknown): Record<string, HarnessSwitch> {
  const out: Record<string, HarnessSwitch> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const s = raw as Partial<HarnessSwitch> | null;
    if (typeof s !== "object" || s === null) continue;
    if (typeof s.from !== "string" || !isHarnessId(s.from)) continue;
    if (typeof s.reason !== "string" || s.reason === "") continue;
    if (typeof s.at !== "string" || s.at === "") continue;
    out[id] = { from: s.from, reason: s.reason, at: s.at };
    if (typeof s.tries === "number" && Number.isInteger(s.tries) && s.tries > 0) {
      out[id].tries = s.tries;
    }
  }
  return out;
}

function pendingQaReview(value: unknown): PendingQaReview | undefined {
  const r = value as Partial<PendingQaReview> | null;
  if (typeof r !== "object" || r === null) return undefined;
  if (typeof r.partId !== "string" || r.partId === "") return undefined;
  if (typeof r.partKey !== "string" || r.partKey === "") return undefined;
  if (r.decision !== "approve" && r.decision !== "request_changes" && r.decision !== "error") {
    return undefined;
  }
  if (!Array.isArray(r.failing) || !r.failing.every((line) => typeof line === "string")) {
    return undefined;
  }
  if (typeof r.done !== "boolean") return undefined;
  if (r.cases !== undefined && qaCases(r.cases) === undefined) return undefined;
  if (r.fixCases !== undefined && qaCases(r.fixCases) === undefined) return undefined;
  const optionalEvent = (v: unknown): v is ReviewEvent | undefined =>
    v === undefined || v === "APPROVE" || v === "REQUEST_CHANGES" || v === "COMMENT";
  if (
    !optionalString(r.prUrl) ||
    !optionalString(r.head) ||
    !optionalString(r.body) ||
    !optionalString(r.error) ||
    !optionalString(r.testTail) ||
    !optionalString(r.reviewUrl) ||
    !optionalEvent(r.event) ||
    !optionalEvent(r.postedAs) ||
    (r.setup !== undefined && typeof r.setup !== "boolean") ||
    (r.stale !== undefined && typeof r.stale !== "boolean") ||
    (r.notJudged !== undefined &&
      r.notJudged !== "turn_cap" &&
      r.notJudged !== "timeout" &&
      r.notJudged !== "stalled" &&
      r.notJudged !== "not_json" &&
      r.notJudged !== "no_cases" &&
      r.notJudged !== "triage") ||
    (r.prNumber !== undefined &&
      (typeof r.prNumber !== "number" || !Number.isInteger(r.prNumber) || r.prNumber <= 0))
  ) {
    return undefined;
  }
  if (!r.done && (r.prNumber === undefined || !r.head || !r.event || r.body === undefined)) {
    return undefined;
  }
  const out: PendingQaReview = {
    partId: r.partId,
    partKey: r.partKey,
    decision: r.decision,
    failing: r.failing,
    done: r.done,
  };
  const cases = qaCases(r.cases);
  if (cases !== undefined) out.cases = cases;
  const fixCases = qaCases(r.fixCases);
  if (fixCases !== undefined) out.fixCases = fixCases;
  if (r.prNumber !== undefined) out.prNumber = r.prNumber;
  if (r.prUrl !== undefined) out.prUrl = r.prUrl;
  if (r.head !== undefined) out.head = r.head;
  if (r.event !== undefined) out.event = r.event;
  if (r.body !== undefined) out.body = r.body;
  if (r.setup !== undefined) out.setup = r.setup;
  if (r.stale !== undefined) out.stale = r.stale;
  if (r.notJudged !== undefined) out.notJudged = r.notJudged;
  if (r.error !== undefined) out.error = r.error;
  if (r.testTail !== undefined) out.testTail = r.testTail;
  if (r.reviewUrl !== undefined) out.reviewUrl = r.reviewUrl;
  if (r.postedAs !== undefined) out.postedAs = r.postedAs;
  return out;
}

/** A half-readable pending QA record is dropped: its verdict cannot be replayed safely. */
function pendingQaRecords(value: unknown): Record<string, PendingQa> {
  const out: Record<string, PendingQa> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const p = raw as Partial<PendingQa> | null;
    if (typeof p !== "object" || p === null) continue;
    if (typeof p.parentId !== "string" || p.parentId === "") continue;
    if (!Array.isArray(p.reviews)) continue;
    const reviews = p.reviews.map(pendingQaReview);
    if (reviews.some((review) => review === undefined)) continue;
    if (!Array.isArray(p.done) || !p.done.every((step) => typeof step === "string")) continue;
    const entry: PendingQa = {
      parentId: p.parentId,
      reviews: reviews as PendingQaReview[],
      done: p.done,
    };
    if (typeof p.qaKey === "string") entry.qaKey = p.qaKey;
    out[id] = entry;
  }
  return out;
}

/** A malformed Needs input entry is dropped; the rest of the file still loads (MET-440). */
function needsInputRecords(value: unknown): Record<string, NeedsInputRecord> {
  const out: Record<string, NeedsInputRecord> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<NeedsInputRecord> | null;
    if (typeof r !== "object" || r === null) continue;
    if (typeof r.reason !== "string" || r.reason === "") continue;
    if (typeof r.next !== "string" || r.next === "") continue;
    if (!isoString(r.at)) continue;
    out[id] = { reason: r.reason, next: r.next, at: r.at };
  }
  return out;
}

/** A half-readable re-queue record is dropped: its move cannot be retried safely. */
function pendingRequeues(value: unknown): Record<string, PendingRequeue> {
  const out: Record<string, PendingRequeue> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<PendingRequeue> | null;
    if (typeof r !== "object" || r === null) continue;
    if (typeof r.key !== "string" || r.key === "") continue;
    if (typeof r.at !== "string" || r.at === "") continue;
    out[id] = { key: r.key, at: r.at };
  }
  return out;
}

function partSessions(value: unknown): Record<string, PartSession> {
  const out: Record<string, PartSession> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const s = raw as Partial<PartSession> | null;
    if (typeof s !== "object" || s === null) continue;
    if (typeof s.harness !== "string" || !isHarnessId(s.harness)) continue;
    if (typeof s.sessionId !== "string" || s.sessionId === "") continue;
    if (typeof s.worktree !== "string" || s.worktree === "") continue;
    if (typeof s.branch !== "string" || s.branch === "") continue;
    if (typeof s.at !== "string" || s.at === "") continue;
    out[id] = {
      harness: s.harness,
      sessionId: s.sessionId,
      worktree: s.worktree,
      branch: s.branch,
      at: s.at,
      // An old file has no repo: it ran in the working repo. A malformed value drops only it.
      ...(typeof s.repo === "string" && s.repo !== "" ? { repo: s.repo } : {}),
      // An old file has no agent: a malformed value drops only it (MET-1075).
      ...(typeof s.agent === "string" && s.agent !== "" ? { agent: s.agent } : {}),
    };
  }
  return out;
}

function tokenSum(value: unknown): TokenSum | undefined {
  const s = value as Partial<TokenSum> | null;
  if (typeof s !== "object" || s === null) return undefined;
  const part = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0);
  return { input: part(s.input), cached: part(s.cached), output: part(s.output) };
}

function usageSums(value: unknown): Record<string, TokenSum> {
  const out: Record<string, TokenSum> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const sum = tokenSum(raw);
    if (sum !== undefined) out[id] = sum;
  }
  return out;
}

function usageBaselines(value: unknown): Record<string, UsageBaseline> {
  const out: Record<string, UsageBaseline> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const b = raw as Partial<UsageBaseline> | null;
    const sum = tokenSum(raw);
    if (sum === undefined || typeof b !== "object" || b === null) continue;
    if (typeof b.at !== "string") continue;
    out[id] = { ...sum, at: b.at };
  }
  return out;
}

function isoString(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value));
}

/** The triage record, keeping only well-formed entries (D-068). Undefined when nothing is left. */
function triageState(value: unknown): TriageState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const out: TriageState = {};
  const caseRecords = (key: string): Record<string, FlakyRerun> => {
    const records: Record<string, FlakyRerun> = {};
    for (const [id, entry] of Object.entries((raw[key] as Record<string, unknown>) ?? {})) {
      const f = entry as Partial<FlakyRerun> | null;
      if (typeof f !== "object" || f === null || typeof f.head !== "string" || f.head === "")
        continue;
      if (!Array.isArray(f.items) || !f.items.every((item) => typeof item === "string")) continue;
      records[id] = { head: f.head, items: [...f.items] };
    }
    return records;
  };
  const flaky = caseRecords("flaky");
  if (Object.keys(flaky).length > 0) out.flaky = flaky;
  const setup = caseRecords("setup");
  if (Object.keys(setup).length > 0) out.setup = setup;
  const reruns: Record<string, TriageRerun> = {};
  for (const [id, entry] of Object.entries((raw.reruns as Record<string, unknown>) ?? {})) {
    const r = entry as Partial<TriageRerun> | null;
    if (typeof r !== "object" || r === null || typeof r.head !== "string" || r.head === "")
      continue;
    if (typeof r.count !== "number" || !Number.isInteger(r.count) || r.count <= 0) continue;
    reruns[id] = { head: r.head, count: r.count };
  }
  if (Object.keys(reruns).length > 0) out.reruns = reruns;
  const backoff: Record<string, TriageBackoff> = {};
  for (const [id, entry] of Object.entries((raw.backoff as Record<string, unknown>) ?? {})) {
    const b = entry as Partial<TriageBackoff> | null;
    if (typeof b !== "object" || b === null || !isoString(b.until)) continue;
    if (typeof b.ms !== "number" || !Number.isFinite(b.ms) || b.ms <= 0) continue;
    backoff[id] = { until: b.until, ms: b.ms };
  }
  if (Object.keys(backoff).length > 0) out.backoff = backoff;
  const flakyChecks: Record<string, string> = {};
  for (const [name, at] of Object.entries((raw.flakyChecks as Record<string, unknown>) ?? {})) {
    if (name !== "" && isoString(at)) flakyChecks[name] = at;
  }
  if (Object.keys(flakyChecks).length > 0) out.flakyChecks = flakyChecks;
  const ciReruns: Record<string, CiRerun> = {};
  for (const [url, entry] of Object.entries((raw.ciReruns as Record<string, unknown>) ?? {})) {
    const r = entry as Partial<CiRerun> | null;
    if (typeof r !== "object" || r === null || typeof r.head !== "string" || r.head === "")
      continue;
    if (!Array.isArray(r.checks) || !r.checks.every((c) => typeof c === "string")) continue;
    const runIds = Array.isArray(r.runIds)
      ? r.runIds.filter((id): id is string => typeof id === "string" && id !== "")
      : [];
    ciReruns[url] = {
      head: r.head,
      checks: [...r.checks],
      ...(runIds.length > 0 ? { runIds } : {}),
    };
  }
  if (Object.keys(ciReruns).length > 0) out.ciReruns = ciReruns;
  const threads: Record<string, string[]> = {};
  for (const [url, ids] of Object.entries((raw.threads as Record<string, unknown>) ?? {})) {
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) threads[url] = [...ids];
  }
  if (Object.keys(threads).length > 0) out.threads = threads;
  const branchUpdates: Record<string, string> = {};
  for (const [url, head] of Object.entries((raw.branchUpdates as Record<string, unknown>) ?? {})) {
    if (typeof head === "string" && head !== "") branchUpdates[url] = head;
  }
  if (Object.keys(branchUpdates).length > 0) out.branchUpdates = branchUpdates;
  const babysitFixes: Record<string, number> = {};
  for (const [id, count] of Object.entries((raw.babysitFixes as Record<string, unknown>) ?? {})) {
    if (typeof count === "number" && Number.isInteger(count) && count > 0) babysitFixes[id] = count;
  }
  if (Object.keys(babysitFixes).length > 0) out.babysitFixes = babysitFixes;
  const pausedSignatures: Record<string, string> = {};
  for (const [sig, at] of Object.entries((raw.pausedSignatures as Record<string, unknown>) ?? {})) {
    if (sig !== "" && isoString(at)) pausedSignatures[sig] = at;
  }
  if (Object.keys(pausedSignatures).length > 0) out.pausedSignatures = pausedSignatures;
  const externalTries: Record<string, TriageRerun> = {};
  for (const [id, entry] of Object.entries((raw.externalTries as Record<string, unknown>) ?? {})) {
    const r = entry as Partial<TriageRerun> | null;
    if (typeof r !== "object" || r === null || typeof r.head !== "string" || r.head === "")
      continue;
    if (typeof r.count !== "number" || !Number.isInteger(r.count) || r.count <= 0) continue;
    externalTries[id] = { head: r.head, count: r.count };
  }
  if (Object.keys(externalTries).length > 0) out.externalTries = externalTries;
  const autoResolved: Record<string, { head: string; kind: string }> = {};
  for (const [id, entry] of Object.entries((raw.autoResolved as Record<string, unknown>) ?? {})) {
    const a = entry as Partial<{ head: string; kind: string }> | null;
    if (typeof a !== "object" || a === null) continue;
    if (typeof a.head !== "string" || a.head === "") continue;
    if (typeof a.kind !== "string" || a.kind === "") continue;
    autoResolved[id] = { head: a.head, kind: a.kind };
  }
  if (Object.keys(autoResolved).length > 0) out.autoResolved = autoResolved;
  const pause = raw.intakePause as Partial<IntakePause> | null | undefined;
  if (
    typeof pause === "object" &&
    pause !== null &&
    typeof pause.reason === "string" &&
    pause.reason !== "" &&
    isoString(pause.at) &&
    (pause.until === undefined || isoString(pause.until))
  ) {
    const signatures = Array.isArray(pause.signatures)
      ? pause.signatures.filter((x): x is string => typeof x === "string" && x !== "")
      : [];
    out.intakePause = {
      reason: pause.reason,
      at: pause.at,
      ...(pause.until === undefined ? {} : { until: pause.until }),
      ...(signatures.length > 0 ? { signatures } : {}),
      ...(isoString(pause.probedAt) ? { probedAt: pause.probedAt } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A part plan record whose plan holds the fields the loader checks (D-109). */
function validPlanPart(plan: unknown): plan is PartPlanRecord["plan"] {
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) return false;
  const p = plan as Record<string, unknown>;
  const isStrings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");
  for (const key of ["role", "title", "size", "goal", "outOfScope"]) {
    if (typeof p[key] !== "string" || p[key] === "") return false;
  }
  for (const key of ["files", "steps"]) {
    if (!isStrings(p[key])) return false;
  }
  for (const key of ["signatures", "tests", "doNotTouch"]) {
    if (p[key] !== undefined && !isStrings(p[key])) return false;
  }
  if (p.decisions !== undefined) {
    if (!Array.isArray(p.decisions)) return false;
    for (const entry of p.decisions) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
      const decision = entry as Record<string, unknown>;
      if (typeof decision.id !== "string" || typeof decision.line !== "string") return false;
    }
  }
  if (!Array.isArray(p.verify)) return false;
  for (const entry of p.verify) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    const verify = entry as Record<string, unknown>;
    if (typeof verify.run !== "string" || typeof verify.expect !== "string") return false;
  }
  return true;
}

/** Loads the stored part plan records from loop.json, dropping malformed entries (D-109). */
export function partPlanRecords(raw: unknown): Record<string, PartPlanRecord> {
  const out: Record<string, PartPlanRecord> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const r = value as Partial<PartPlanRecord> & Record<string, unknown>;
    if (typeof r.parentId !== "string" || r.parentId === "") continue;
    if (typeof r.parentKey !== "string" || r.parentKey === "") continue;
    if (typeof r.key !== "string" || r.key === "") continue;
    if (typeof r.index !== "number" || !Number.isInteger(r.index) || r.index < 0) continue;
    if (typeof r.version !== "number" || !Number.isInteger(r.version) || r.version < 1) continue;
    if (!isoString(r.at)) continue;
    if (!Array.isArray(r.doneWhen) || !r.doneWhen.every((item) => typeof item === "string")) {
      continue;
    }
    if (!Array.isArray(r.calls)) continue;
    if (!validPlanPart(r.plan)) continue;
    const calls: Call[] = [];
    for (const call of r.calls) {
      if (typeof call !== "object" || call === null || Array.isArray(call)) continue;
      const c = call as unknown as Record<string, unknown>;
      if (
        typeof c.question !== "string" ||
        typeof c.answer !== "string" ||
        typeof c.basis !== "string"
      ) {
        continue;
      }
      calls.push({
        question: c.question,
        answer: c.answer,
        basis: c.basis,
      });
    }
    if (r.replans !== undefined) {
      if (typeof r.replans !== "number" || !Number.isInteger(r.replans) || r.replans < 0) {
        continue;
      }
    }
    const record: PartPlanRecord = {
      parentId: r.parentId,
      parentKey: r.parentKey,
      key: r.key,
      index: r.index,
      plan: r.plan,
      doneWhen: [...r.doneWhen],
      calls,
      version: r.version,
      at: r.at,
    };
    if (r.replans !== undefined) record.replans = r.replans;
    if (typeof r.pending === "object" && r.pending !== null && !Array.isArray(r.pending)) {
      const p = r.pending as Record<string, unknown>;
      if (typeof p.reason === "string" && p.reason !== "" && isoString(p.at)) {
        record.pending = { reason: p.reason, at: p.at };
      }
    }
    out[id] = record;
  }
  return out;
}

/** Reads a state file's JSON, keeping only well-formed parts. Throws on anything unreadable. */
export function parseLoopState(text: string): LoopState {
  const raw = JSON.parse(text) as Partial<LoopState> | null;
  if (typeof raw !== "object" || raw === null || !Array.isArray(raw.inFlight)) {
    throw new Error("no inFlight array");
  }
  const update = selfUpdate(raw.selfUpdate);
  // Before D-062, reviewFailures mixed judged rounds with failed runs, so it cannot be used
  // as a round count. A new file always writes reviewRunFailures, even when it is empty.
  const splitCounters =
    typeof raw.reviewRunFailures === "object" &&
    raw.reviewRunFailures !== null &&
    !Array.isArray(raw.reviewRunFailures);
  const legacyCounts = counts(raw.reviewFailures);
  const legacyRounds: Record<string, number> = {};
  if (!splitCounters) {
    // Keep the D-061 re-review trigger for a completed legacy send-back: one round keeps
    // `reviewFailures > 0` true without trusting the mixed legacy magnitude. Any pending
    // record stays at 0, even with every step marked done, because its replay is about to
    // count that same verdict once.
    const heads = raw.reviewerHeads === undefined ? {} : reviewerHeads(raw.reviewerHeads);
    const pending = raw.pendingReview === undefined ? {} : pendingReviews(raw.pendingReview);
    const settles =
      raw.pendingReviewSettle === undefined ? {} : pendingReviewSettles(raw.pendingReviewSettle);
    for (const [id, head] of Object.entries(heads)) {
      if (head.verdict !== "changes_requested") continue;
      if (!head.findings.some((finding) => finding.severity === "blocking")) continue;
      if ((legacyCounts[id] ?? 0) <= 0) continue;
      if (pending[id] !== undefined || settles[id] !== undefined) continue;
      legacyRounds[id] = 1;
    }
  }
  const requeues =
    raw.pendingRequeue === undefined ? undefined : pendingRequeues(raw.pendingRequeue);
  // An empty record drops the key, so a finished retry leaves no trace in the file.
  const pendingRequeue =
    requeues !== undefined && Object.keys(requeues).length > 0 ? requeues : undefined;
  const triage = triageState(raw.triage);
  const qaNotJudged: Record<string, NotJudgedCount> = {};
  for (const [id, entry] of Object.entries((raw.qaNotJudged as Record<string, unknown>) ?? {})) {
    const n = entry as Partial<NotJudgedCount> | null;
    if (typeof n !== "object" || n === null || typeof n.head !== "string") continue;
    if (typeof n.count !== "number" || !Number.isInteger(n.count) || n.count < 1) continue;
    const reasons = Array.isArray(n.reasons)
      ? n.reasons.filter((r): r is string => typeof r === "string")
      : [];
    qaNotJudged[id] = { head: n.head, count: n.count, reasons };
  }
  const needsInput = needsInputRecords(raw.needsInput);
  const workflowPins =
    raw.workflowPins === undefined ? undefined : parseWorkflowPins(raw.workflowPins);
  const parentSlots =
    raw.parentSlots === undefined ? undefined : parentSlotRecords(raw.parentSlots);
  const qaFailingCases = counts(raw.qaFailingCases);
  const partPlans = partPlanRecords(raw.partPlans);
  return {
    version: 1,
    lastPollAt: typeof raw.lastPollAt === "string" ? raw.lastPollAt : null,
    inFlight: raw.inFlight.filter(isRun),
    interrupted: interruptedRuns(raw.interrupted),
    attempts: counts(raw.attempts),
    qaFailures: counts(raw.qaFailures),
    reviewFailures: splitCounters ? legacyCounts : legacyRounds,
    reviewRunFailures: counts(raw.reviewRunFailures),
    qaFeedback: feedback(raw.qaFeedback),
    merges: merges(raw.merges),
    gateFailures: counts(raw.gateFailures),
    humanPings: strings(raw.humanPings),
    selfUpdateNotices: strings(raw.selfUpdateNotices),
    ...(update ? { selfUpdate: update } : {}),
    limits: parseHolds(raw.limits),
    ...(raw.reviewedHeads === undefined ? {} : { reviewedHeads: reviewedHeads(raw.reviewedHeads) }),
    ...(raw.reviewerHeads === undefined ? {} : { reviewerHeads: reviewerHeads(raw.reviewerHeads) }),
    ...(raw.pendingReview === undefined
      ? {}
      : { pendingReview: pendingReviews(raw.pendingReview) }),
    ...(raw.pendingReviewSettle === undefined
      ? {}
      : { pendingReviewSettle: pendingReviewSettles(raw.pendingReviewSettle) }),
    ...(raw.shipped === undefined ? {} : { shipped: shippedParts(raw.shipped) }),
    ...(raw.usage === undefined ? {} : { usage: usageSums(raw.usage) }),
    ...(raw.usageBaseline === undefined
      ? {}
      : { usageBaseline: usageBaselines(raw.usageBaseline) }),
    ...(raw.splits === undefined ? {} : { splits: splitRecords(raw.splits) }),
    ...(parentSlots !== undefined && Object.keys(parentSlots).length > 0 ? { parentSlots } : {}),
    ...(Object.keys(qaFailingCases).length > 0 ? { qaFailingCases } : {}),
    ...(Object.keys(partPlans).length > 0 ? { partPlans } : {}),
    ...(workflowPins === undefined ? {} : { workflowPins }),
    ...(raw.overlapHolds === undefined
      ? {}
      : { overlapHolds: overlapHoldRecords(raw.overlapHolds) }),
    ...(raw.sessions === undefined ? {} : { sessions: partSessions(raw.sessions) }),
    ...(raw.scopeNotes === undefined ? {} : { scopeNotes: scopeNotes(raw.scopeNotes) }),
    ...(raw.harnessSwitch === undefined
      ? {}
      : { harnessSwitch: harnessSwitches(raw.harnessSwitch) }),
    ...(raw.pendingQa === undefined ? {} : { pendingQa: pendingQaRecords(raw.pendingQa) }),
    ...(pendingRequeue === undefined ? {} : { pendingRequeue }),
    ...(typeof raw.qaLiveWarned === "string" && raw.qaLiveWarned !== ""
      ? { qaLiveWarned: raw.qaLiveWarned }
      : {}),
    ...(triage === undefined ? {} : { triage }),
    ...(Object.keys(qaNotJudged).length > 0 ? { qaNotJudged } : {}),
    ...(Object.keys(needsInput).length > 0 ? { needsInput } : {}),
  };
}

/**
 * The file store. Writes are atomic (tmp, fsync, rename). A missing file is an empty
 * state; an unreadable one is moved aside to `loop.json.corrupt-<ts>` and the loop
 * starts empty, since Linear holds the real state. The folder gets a `.gitignore`.
 */
export function createFileLoopStore(repoDir: string, projectDir?: string): LoopStore {
  const file = loopStatePath(repoDir, projectDir);
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLoopState();
        throw error;
      }
      try {
        return parseLoopState(text);
      } catch {
        await rename(file, `${file}.corrupt-${Date.now()}`);
        return emptyLoopState();
      }
    },
    async save(state) {
      await writeJsonAtomic(file, state);
    },
  };
}
