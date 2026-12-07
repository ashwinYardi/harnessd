// The loop-side review round: dispatch a review of a shipped part before QA, start the run,
// post its verdict, settle it, and retry what a failed write left behind (MET-224, MET-225,
// MET-230, MET-243, D-058, D-060, D-062). review.ts runs the review and parses the verdict;
// review-decision.ts runs the coordinator's decision. See docs/LOOP.md.

import {
  type AdapterRun,
  type AgentRole,
  type EscalationTrigger,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type Issue,
  type LinkedIssue,
  type MergedConfig,
  type ResolvedAgentConfig,
  type RunResult,
  type TokenUsage,
} from "@harnessd/shared";
import { resolveAgentConfig } from "../config/merge.ts";
import type { GitHub, PullRequest } from "../github/client.ts";
import { isNetworkError } from "../net-error.ts";
import type { TaskWorktrees } from "../worktrees/index.ts";
import { agentForRole, budgetMs } from "./dispatch.ts";
import type { HarnessSkipReason } from "./limits.ts";
import { HARNESS_ORDER, switchWhy } from "./limits.ts";
import type { LoopClock, LoopLinear, TickReport } from "./loop.ts";
import type { MetricsRecorder } from "./metrics.ts";
import { runClause } from "./model-label.ts";
import type { EscalationRecord } from "./needs-input.ts";
import { autoResolvedTurnCap, clearAutoResolved } from "./notice-resolvers.ts";
import type { Notifier } from "./notifier.ts";
import type { AgentMemory } from "./prompt.ts";
import type { ReviewFinding, ReviewRunResult, ReviewSettleInput } from "./review.ts";
import { doubledReviewCap, runReview, settleReview } from "./review.ts";
import { decideReview, type ReviewDecision } from "./review-decision.ts";
import type {
  HarnessSwitch,
  InFlightRun,
  LoopState,
  PendingReview,
  PendingReviewSettle,
  ReviewerHead,
} from "./state.ts";
import { syncWorktree } from "./worktree-sync.ts";

/** A parent in flight, with the split record time that orders the queue (D-050). */
export interface InFlightParent {
  id: string;
  key: string;
  at: string;
  /** True while Linear shows it in Needs input: it holds its slot but nothing of it starts. */
  needsInput: boolean;
  /**
   * The files this parent still holds: its live parts' planned files plus its shipped parts'
   * changed files, or `all` when an old split record has no `files` (D-096, fail closed).
   */
  files: string[] | "all";
  /** The build-time overlap that keeps it unadmitted, if any (D-096). */
  hold?: { with: string; files: string[] };
}

/** A run this process started. */
export interface LiveRun {
  key: string;
  entry: InFlightRun;
  /** The agent run. A QA round has one only while its QA agent runs. */
  run?: AdapterRun;
  /** A QA round's stop switch: aborting it stops the tests, the agent and the reviews. */
  abort?: AbortController;
  /** Settles once the run has finished and been recorded. */
  done: Promise<void>;
  title: string;
  budgetMs: number;
  /** Input plus output tokens so far. */
  tokens: number;
  /** The harness this run really started on (D-048). */
  harness: HarnessId;
  /** The model and effort the task passes (MET-387). */
  model?: string;
  effort?: string;
  /** Why it is not the agent's configured harness (D-048). */
  switchReason?: string;
  lastAction?: string;
}

/** The run fields the worktree guard needs, from an in-flight or interrupted run. */
type ReviewKeptRun = Pick<
  InFlightRun,
  "issueId" | "issueKey" | "role" | "agent" | "branch" | "excludesFile"
>;

/** The loop helpers and shared state the review round uses, as one explicit object. */
export interface ReviewRoundDeps {
  config: MergedConfig;
  linear: LoopLinear;
  github: GitHub;
  /** The GitHub client of one repo (MET-454, D-097). Default: `github`. */
  githubFor?: (repoDir: string) => GitHub;
  worktrees: TaskWorktrees;
  /** The worktree client of one repo (MET-454, D-097). Default: `worktrees`. */
  worktreesFor?: (repoDir: string) => TaskWorktrees;
  /** The absolute repo a part runs in (MET-454, D-097). Default: `repoDir`. */
  repoFor?: (part: { description: string }) => string;
  adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  clock: LoopClock;
  pid: number;
  repoDir: string;
  globalDir?: string;
  memory?: AgentMemory;
  log: (line: string) => void;
  notifier: Notifier;
  /** The loop's live runs, by sub-issue id. The same Map, not a copy. */
  live: Map<string, LiveRun>;
  /** The no-harness log line kept per issue id. The same Map, not a copy. */
  noHarness: Map<string, string>;
  /** The pause flag as the loop holds it now; never a copy of its value. */
  isPaused(): boolean;
  save(): Promise<void>;
  saveRequired(): Promise<void>;
  chooseForRun(
    s: LoopState,
    issueId: string,
    main: ResolvedAgentConfig,
  ): {
    agent: ResolvedAgentConfig | undefined;
    skipped: Array<{ harness: HarnessId; why: HarnessSkipReason }>;
    record: HarnessSwitch | undefined;
    why: string | undefined;
  };
  logNoHarness(
    key: string,
    issueId: string,
    skipped: Array<{ harness: HarnessId; why: HarnessSkipReason }>,
  ): void;
  switchLine(
    key: string,
    main: ResolvedAgentConfig,
    chosen: ResolvedAgentConfig,
    record: HarnessSwitch | undefined,
    why: string | undefined,
  ): string | undefined;
  recordUsage(
    s: LoopState,
    parentId: string | undefined,
    key: string,
    agent: string,
    tokens: TokenUsage,
    turns?: number,
    usageUnknown?: boolean,
  ): void;
  recordSwitch(s: LoopState, issueId: string, from: HarnessId, reason: string): void;
  clearSwitch(issueId: string): void;
  overTokenBudget(s: LoopState, parent: Issue): Promise<boolean>;
  inFlightParents(s: LoopState | undefined, ready?: Set<string>): Promise<InFlightParent[]>;
  admittedParents(inFlight: InFlightParent[]): { ids: Set<string>; parents: InFlightParent[] };
  tracked(adapter: HarnessAdapter): HarnessAdapter;
  /**
   * True when the daemon-wide scheduler lets this Project start one more agent run now
   * (D-092): a Project slot and a run slot. Unset: only `max_concurrent` limits it.
   */
  runSlot?(): boolean;
  follow(l: LiveRun, run: AdapterRun): void;
  syncWatch(): void;
  deferWhileHeld(harness: HarnessId): AdapterRun | undefined;
  trackFailure(agent: string, issueKey: string): (status: RunResult["status"]) => void;
  onChange?(): void;
  noteRun(harness: HarnessId, result: RunResult, key?: string): void;
  escalate(
    target: { id: string; key: string; url?: string },
    reason: string,
    summary: string,
    comment: string,
    /** The next step and reason the Needs input record keeps (MET-440). */
    record: EscalationRecord,
    question?: {
      trigger: EscalationTrigger;
      options?: string[];
      recommendation?: string;
      movedIssueIds: string[];
    },
  ): Promise<void>;
  /**
   * Records the review escalate decision's question as a card in the coordinator chat
   * (MET-315). Passed down to the settle; the loop wires it to the question feed.
   */
  onQuestion?: (input: {
    trigger: EscalationTrigger;
    question: string;
    options: string[];
    recommendation: string;
    parentKey: string;
    parentId: string;
    movedIssueIds: string[];
  }) => Promise<void>;
  maxTurnsFor(
    role: AgentRole,
    size: Issue["size"] | undefined,
    limits: MergedConfig["limits"],
  ): number;
  removeWithGuard(
    s: LoopState,
    entry: ReviewKeptRun,
    path: string,
    options?: { force?: boolean; resumable?: boolean },
  ): Promise<void>;
  pauseRuns(): Promise<string[]>;
  /** Per-ticket metrics (MET-288): one review event per judged head. */
  metrics?: MetricsRecorder;
  /**
   * The effective review scope of a part, with the parent's labels read now (D-084). Absent
   * means every part gets a review.
   */
  scopeOf?: (
    part: { key: string; description: string; parentKey?: string | undefined },
    labels: readonly string[],
  ) => { review: "yes" | "no" } | Promise<{ review: "yes" | "no" }>;
}

/** The loop-side review round. */
export interface ReviewRound {
  dispatchReviews(s: LoopState, report: TickReport): Promise<void>;
  backfillReviews(
    s: LoopState,
    report: TickReport,
    pending: readonly LinkedIssue[],
    prs: ReadonlyMap<string, PullRequest>,
  ): Promise<void>;
  settlePendingReview(s: LoopState, partId: string, options?: { retry?: boolean }): Promise<void>;
  retryPendingReviews(s: LoopState): Promise<void>;
  retryReviewSettles(s: LoopState): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The round from which a blocking verdict files follow-ups instead of a send-back (D-095). */
export const FOLLOW_UP_ROUND = 2;

/** The `why` values a follow-up may carry; security, a missing why or an unknown one fail closed. */
const FOLLOW_UP_WHYS = new Set(["correctness", "scope", "done_when"]);

/**
 * True when a changes_requested verdict at this round files follow-ups instead of a send-back
 * (D-095). Every open blocking finding needs a non-security `why`; otherwise the verdict keeps
 * the D-062 path. The finding's kind (code or design) does not matter.
 */
export function canFileFollowUps(round: number, findings: readonly ReviewFinding[]): boolean {
  const blocking = findings.filter((finding) => finding.severity === "blocking");
  return (
    round >= FOLLOW_UP_ROUND &&
    blocking.length > 0 &&
    blocking.every((finding) => finding.why !== undefined && FOLLOW_UP_WHYS.has(finding.why))
  );
}

/** One follow-up issue body: Why, Done when, Spec links and Size (D-095). */
function followUpBody(parent: Issue, pr: PullRequest, finding: ReviewFinding): string {
  return [
    `**Why**\n${finding.text}\n\nWhy: ${finding.why ?? "unknown"}`,
    `**Done when**\n- [ ] The finding is fixed at ${finding.file}:${finding.line}.`,
    `**Spec links**\n- ${parent.key}: ${parent.url}\n- PR: ${pr.url}`,
    "**Size**: S",
  ].join("\n\n");
}

/** The one PR comment that lists the follow-ups and says the part goes on to QA (D-095). */
function followUpNote(
  part: LinkedIssue,
  pr: PullRequest,
  round: number,
  findings: readonly ReviewFinding[],
  keys: readonly string[],
): string {
  const lines = findings.map((finding, i) => {
    const key = keys[i] ?? "(not filed)";
    return `- ${key}: ${finding.file}:${finding.line} (${finding.why ?? "unknown"}) ${finding.text}`;
  });
  return [
    `**harnessd review** (reviewer): round ${round} left ${findings.length} blocking finding(s) on ${part.key}, PR #${pr.number}.`,
    "",
    ...lines,
    "",
    `${part.key} goes on to QA with these findings filed as follow-ups.`,
  ].join("\n");
}

/** A pending review whose verdict is ready to settle (MET-230). */
interface PreparedReview {
  record: PendingReview;
  verdict: "approved" | "changes_requested";
  findings: ReviewFinding[];
}

export function createReviewRound(deps: ReviewRoundDeps): ReviewRound {
  const {
    config,
    linear,
    github,
    worktrees,
    adapters,
    clock,
    pid,
    repoDir,
    globalDir,
    memory,
    log,
    notifier,
    live,
    noHarness,
  } = deps;
  const {
    save,
    saveRequired,
    chooseForRun,
    logNoHarness,
    switchLine,
    recordUsage,
    recordSwitch,
    clearSwitch,
    overTokenBudget,
    inFlightParents,
    admittedParents,
    tracked,
    follow,
    syncWatch,
    deferWhileHeld,
    noteRun,
    trackFailure,
    onChange,
    maxTurnsFor,
    removeWithGuard,
    pauseRuns,
    onQuestion,
  } = deps;

  /** The repo a part runs in (MET-454, D-097). */
  const repoOf = (part: { description: string }): string => deps.repoFor?.(part) ?? repoDir;
  /** The GitHub client of a part's repo. */
  const githubOf = (part: { description: string }): GitHub =>
    deps.githubFor?.(repoOf(part)) ?? github;
  /** The worktree client of a part's repo. */
  const worktreesOf = (part: { description: string }): TaskWorktrees =>
    deps.worktreesFor?.(repoOf(part)) ?? worktrees;

  /** Posts a saved verdict, leaving failed writes for the next tick (D-058). */
  async function postPendingReview(s: LoopState, partId: string): Promise<boolean> {
    const records = s.pendingReview;
    const record = records?.[partId];
    if (records === undefined || record === undefined) return false;
    if (record.posted === true) return true;
    try {
      const repo = s.shipped?.[partId]?.repo ?? s.sessions?.[partId]?.repo ?? repoDir;
      const gh = deps.githubFor?.(repo) ?? github;
      const url = await gh.postReview(record.prNumber, {
        event: "COMMENT",
        body: record.body,
        commitId: record.head,
      });
      record.reviewUrl = url;
      record.posted = true;
      await save();
      return true;
    } catch (error) {
      log(
        `${record.partKey}: could not post the review on PR #${record.prNumber}: ${message(error)}`,
      );
      return false;
    }
  }

  /**
   * Validates a pending review before its comment goes out (MET-230). A legacy record with
   * no verdict takes it from reviewerHeads when the head matches; otherwise it is dropped
   * with one line, so a stale verdict is never posted and a bad record never blocks reviews.
   */
  async function preparePendingReview(
    s: LoopState,
    partId: string,
  ): Promise<PreparedReview | undefined> {
    const record = s.pendingReview?.[partId];
    if (record === undefined) return undefined;
    let verdict = record.verdict;
    let findings = record.findings;
    if (verdict === undefined || findings === undefined) {
      const recorded = s.reviewerHeads?.[partId];
      if (recorded === undefined || recorded.sha !== record.head) {
        log(
          `${record.partKey}: dropped the pending review at ${record.head.slice(0, 7)}: no verdict for that head`,
        );
        const records = s.pendingReview;
        if (records !== undefined) {
          delete records[partId];
          if (Object.keys(records).length === 0) delete s.pendingReview;
        }
        await save();
        return undefined;
      }
      verdict = recorded.verdict;
      findings = recorded.findings;
      record.verdict = verdict;
      record.findings = findings;
    }
    if (verdict === undefined || findings === undefined) return undefined;
    return { record, verdict, findings };
  }

  /**
   * Settles a review whose PR comment is posted, then drops its pending record (MET-225).
   * The settle moves to the pendingReviewSettle record, which holds the coordinator's
   * decision so a restart replays it (MET-243, D-058). A failed post, a network error on a
   * settle write or the Linear reads it needs keep the record, so a later tick finishes the
   * settle without running the reviewer again for that verdict.
   */
  async function settlePendingReview(
    s: LoopState,
    partId: string,
    options: { retry?: boolean } = {},
  ): Promise<void> {
    const record = s.pendingReview?.[partId];
    if (record === undefined || record.posted !== true) return;
    const prepared = await preparePendingReview(s, partId);
    if (prepared === undefined) return;
    const { verdict, findings } = prepared;
    let part: Issue;
    let parent: Issue;
    try {
      part = await linear.getIssue(record.partId);
      parent = await linear.getIssue(record.parentId);
    } catch (error) {
      log(`${record.partKey}: could not read it for the review settle: ${message(error)}`);
      return;
    }
    const pr: PullRequest = {
      number: record.prNumber,
      title: `${record.partKey}: review`,
      url: record.prUrl,
      headRefName: "",
      headRefOid: record.head,
      baseRefName: "",
      isDraft: false,
    };
    const linked: LinkedIssue = {
      ...part,
      parentId: record.parentId,
      parentKey: parent.key,
      blockers: [],
    };
    await settleReviewPersisted(
      s,
      linked,
      parent,
      pr,
      {
        ...(verdict === undefined
          ? {}
          : {
              verdict: {
                decision: verdict === "approved" ? "approve" : "changes_requested",
                findings: findings ?? [],
              },
            }),
        ...(record.reviewUrl === undefined ? {} : { reviewUrl: record.reviewUrl }),
      },
      // A legacy record's done steps carry over, so a completed comment is never posted
      // twice after the upgrade (MET-243).
      { ...options, legacyDone: record.done ?? [] },
    );
    if (s.pendingReviewSettle?.[partId] !== undefined) {
      // A network error stopped a write: keep the PR record and the settle record for the
      // next tick, as QA does (D-058).
      await save();
      return;
    }
    const records = s.pendingReview;
    if (records !== undefined) {
      delete records[partId];
      if (Object.keys(records).length === 0) delete s.pendingReview;
    }
    await save();
  }

  /**
   * Asks the coordinator to decide one blocking review (MET-243). It picks the next coordinator
   * harness by D-048, runs `decideReview` read-only in the owner's checkout, adds the run's
   * usage to the parent's budget and records the switch. Undefined means no coordinator harness
   * is available; the settle then waits without writing, so a fallback fix is never applied
   * without being saved (MET-243).
   */
  async function decideReviewFor(
    s: LoopState,
    part: LinkedIssue,
    parent: Issue,
    record: PendingReviewSettle,
  ): Promise<ReviewDecision | undefined> {
    const findings = (record.findings ?? []).filter((finding) => finding.severity === "blocking");
    if (findings.length === 0) return { decision: "fix", hints: [] };
    const name = agentForRole(config, "coordinator");
    if (name === undefined) {
      log("no agent has role coordinator");
      return undefined;
    }
    const main = resolveAgentConfig(config, name);
    const choice = chooseForRun(s, part.id, main);
    const agent = choice.agent;
    const adapter = agent === undefined ? undefined : adapters[agent.harness];
    if (agent === undefined || adapter === undefined) {
      logNoHarness(part.key, part.id, choice.skipped);
      return undefined;
    }
    noHarness.delete(part.id);
    const switched = switchLine(part.key, main, agent, choice.record, choice.why);
    if (switched !== undefined) log(switched);
    const result = await decideReview(
      {
        part,
        findings,
        round: (s.reviewFailures[part.id] ?? 0) + 1,
        maxRounds: config.limits.max_review_rounds,
        ...(memory === undefined ? {} : { memory }),
      },
      { adapter: tracked(adapter), agent, cwd: repoOf(part), log },
    );
    recordUsage(
      s,
      parent.id,
      part.key,
      agent.name,
      result.tokens ?? emptyTokenUsage(),
      result.turns,
      result.usageUnknown === true,
    );
    if (result.switchReason !== undefined) {
      recordSwitch(s, part.id, agent.harness, result.switchReason);
    } else if (result.error === undefined) {
      // An ok coordinator run ends any switch for the part (D-048).
      clearSwitch(part.id);
    }
    return result.decision;
  }

  /**
   * Files one Backlog follow-up per open blocking finding, posts the one PR note and moves the
   * part on to QA with an approved reviewer head (D-095). Every created issue key, the note and
   * the moves are done steps, so a replay after a restart files no issue twice. A network error
   * leaves the settle pending and counts no review failure (D-058).
   */
  async function settleFollowUp(
    s: LoopState,
    part: LinkedIssue,
    parent: Issue,
    pr: PullRequest,
    record: PendingReviewSettle,
    round: number,
  ): Promise<"done" | "pending"> {
    const findings = (record.findings ?? []).filter((finding) => finding.severity === "blocking");
    const steps = new Set(record.done);
    const keys: string[] = [];
    let stopped = false;
    const mark = async (step: string): Promise<void> => {
      if (steps.has(step)) return;
      steps.add(step);
      record.done.push(step);
      await save();
    };
    // The index keeps two findings at the same file:line apart, so each files its own issue.
    const prefixOf = (index: number, finding: ReviewFinding): string =>
      `review follow-up ${index + 1} ${finding.file}:${finding.line}`;
    for (const [index, finding] of findings.entries()) {
      const prefix = prefixOf(index, finding);
      const doneStep = record.done.find(
        (step) => step === prefix || step.startsWith(`${prefix}: `),
      );
      if (doneStep !== undefined) {
        const key = doneStep === prefix ? "" : doneStep.slice(prefix.length + 2);
        if (key !== "") keys.push(key);
        continue;
      }
      if (stopped) break;
      try {
        const created = await linear.createIssue({
          title: `${parent.key} review follow-up: ${finding.file}:${finding.line}`,
          description: followUpBody(parent, pr, finding),
          state: "Backlog",
        });
        await mark(`${prefix}: ${created.key}`);
        keys.push(created.key);
      } catch (error) {
        log(
          `${part.key}: could not file the review follow-up for ${finding.file}:${finding.line}: ${message(error)}`,
        );
        if (isNetworkError(error)) {
          stopped = true;
          break;
        }
      }
    }
    // A failed create leaves the settle pending so a later tick can file the rest; a restart
    // never files an issue whose done step is saved.
    if (stopped || keys.length !== findings.length) return "pending";

    const noteStep = `note the review follow-ups on PR #${pr.number}`;
    if (!steps.has(noteStep)) {
      try {
        await githubOf(part).commentPr(pr.number, followUpNote(part, pr, round, findings, keys));
        await mark(noteStep);
      } catch (error) {
        log(
          `${part.key}: could not note the review follow-ups on PR #${pr.number}: ${message(error)}`,
        );
        if (isNetworkError(error)) return "pending";
        // A failed note never fails the round; the moves still happen (D-095).
        await mark(noteStep);
      }
    }

    const moveStep = `record the review follow-ups on ${part.key}`;
    if (!steps.has(moveStep)) {
      const nits = (record.findings ?? []).filter((finding) => finding.severity === "nit");
      const head: ReviewerHead = {
        sha: pr.headRefOid,
        verdict: "approved",
        findings: nits,
        followUps: keys,
        at: clock.now().toISOString(),
      };
      s.reviewerHeads ??= {};
      s.reviewerHeads[part.id] = head;
      if (s.qaFeedback[part.id]?.source === "review") delete s.qaFeedback[part.id];
      await mark(moveStep);
    }
    log(
      `${part.key}: review round ${round} left ${findings.length} finding(s), filed as follow-ups, on to QA`,
    );
    return "done";
  }

  /** Drops the pending review records once a follow-up settle finished (D-095). */
  async function dropFollowUpRecords(s: LoopState, partId: string): Promise<void> {
    const settles = s.pendingReviewSettle;
    if (settles !== undefined) {
      delete settles[partId];
      if (Object.keys(settles).length === 0) delete s.pendingReviewSettle;
    }
    const reviews = s.pendingReview;
    if (reviews !== undefined) {
      delete reviews[partId];
      if (Object.keys(reviews).length === 0) delete s.pendingReview;
    }
    await save();
  }

  /**
   * True when a pending settle from before MET-243 had already escalated: the parent comment
   * went out and no part send-back step did. A legacy fix send-back always posts the part
   * comment first, so its done steps name the part.
   */
  function legacyEscalationStarted(
    done: readonly string[],
    part: LinkedIssue,
    parent: Issue,
  ): boolean {
    if (!done.includes(`comment on ${parent.key}`)) return false;
    return !done.includes(`comment on ${part.key}`) && !done.includes(`re-queue ${part.key}`);
  }

  /**
   * Saves a direct review settlement before its writes and keeps it until every step is
   * done (MET-230, D-058). Not-judged and failed-run settles have no PR comment record, so
   * an escalation that times out needs its own record to retry.
   *
   * A changes_requested verdict takes the coordinator's decision here, once, before the first
   * Linear write (MET-243). The saved decision is replayed after a restart with no second
   * coordinator run; a save that fails writes nothing and returns pending. A retry needs a
   * free run slot before a new coordinator run, and no coordinator harness leaves the round
   * pending with no writes. A legacy settle that already escalated only finishes its writes.
   */
  async function settleReviewPersisted(
    s: LoopState,
    part: LinkedIssue,
    parent: Issue,
    pr: PullRequest,
    input: Omit<ReviewSettleInput, "part" | "parent" | "pr">,
    options: { retry?: boolean; legacyDone?: readonly string[] } = {},
  ): Promise<void> {
    s.pendingReviewSettle ??= {};
    let record = s.pendingReviewSettle[part.id];
    if (record === undefined) {
      record = {
        partId: part.id,
        partKey: part.key,
        parentId: parent.id,
        prNumber: pr.number,
        prUrl: pr.url,
        head: pr.headRefOid,
        ...(input.verdict === undefined
          ? {}
          : {
              verdict: input.verdict.decision === "approve" ? "approved" : "changes_requested",
              findings: input.verdict.findings,
            }),
        ...(input.notJudged === undefined ? {} : { notJudged: input.notJudged }),
        ...(input.error === undefined ? {} : { error: input.error }),
        ...(input.reviewUrl === undefined ? {} : { reviewUrl: input.reviewUrl }),
        done: [...(options.legacyDone ?? [])],
      };
      s.pendingReviewSettle[part.id] = record;
      await save();
    }
    // A settle from before MET-243 already decided to escalate (a design finding, a second
    // failed round or a failed review with no verdict) and its writes stopped. The saved
    // parent comment is the proof, with no verdict needed: finish the remaining writes instead
    // of asking the coordinator again or re-queueing the run. A not-judged record keeps its
    // own saved escalation.
    const legacyEscalation =
      record.decision === undefined &&
      record.roundCap !== true &&
      record.notJudged === undefined &&
      record.escalation === undefined &&
      legacyEscalationStarted(record.done, part, parent);
    // A send-back from before MET-243 that has started was already a fix: its part comment
    // promised the Ready move. Finish it as a fix with no coordinator run, so an escalate
    // reply or a missing harness can never strand the move.
    const legacySendBack =
      record.decision === undefined &&
      record.notJudged === undefined &&
      record.escalation === undefined &&
      record.verdict === "changes_requested" &&
      (record.done.includes(`comment on ${part.key}`) ||
        record.done.includes(`re-queue ${part.key}`));
    const roundNumber = (s.reviewFailures[part.id] ?? 0) + 1;
    // From round 2 a blocking verdict whose every finding is a safe follow-up files issues and
    // moves the part on to QA, before the coordinator decision and the round cap (D-095). A
    // security finding, a missing why or an unknown one keeps the D-062 path.
    if (
      record.verdict === "changes_requested" &&
      record.decision === undefined &&
      record.roundCap !== true &&
      record.followUp !== true &&
      !legacyEscalation &&
      !legacySendBack &&
      canFileFollowUps(roundNumber, record.findings ?? [])
    ) {
      record.followUp = true;
      try {
        // The decision must be durable before the first Linear write, so a restart files no
        // issue twice (D-058, D-095).
        await saveRequired();
      } catch (error) {
        delete record.followUp;
        log(`${part.key}: could not save the review follow-up decision: ${message(error)}`);
        return;
      }
    }
    if (
      record.verdict === "changes_requested" &&
      record.decision === undefined &&
      record.roundCap !== true &&
      record.followUp !== true &&
      !legacyEscalation
    ) {
      const nextRound = (s.reviewFailures[part.id] ?? 0) + 1;
      // A legacy send-back keeps its promised Ready move. A new round at the cap saves the cap
      // decision before the first write, so a retry sends the cap reason, not a legacy one
      // (MET-244, D-062).
      if (legacySendBack || nextRound < config.limits.max_review_rounds) {
        let decision: ReviewDecision;
        if (legacySendBack) {
          decision = { decision: "fix", hints: [] };
        } else {
          if (
            options.retry === true &&
            (s.inFlight.length >= config.limits.max_concurrent || deps.runSlot?.() === false)
          ) {
            // A retry does not inherit the reviewer's slot. Keep the round pending until one is
            // free, so the coordinator run never exceeds max_concurrent (MET-243).
            log(`${part.key}: no run slot for the review decision, the settle waits`);
            return;
          }
          const decided = await decideReviewFor(s, part, parent, record);
          if (decided === undefined) {
            // No coordinator harness can run. Wait instead of applying an unsaved fallback that
            // a later replay could replace with an escalation (MET-243).
            log(`${part.key}: no coordinator harness for the review decision, the settle waits`);
            return;
          }
          decision = decided;
        }
        record.decision = decision;
        try {
          // The decision must be durable before the first Linear write, so a restart replays
          // it instead of running the coordinator again (MET-243).
          await saveRequired();
        } catch (error) {
          delete record.decision;
          log(`${part.key}: could not save the review decision: ${message(error)}`);
          return;
        }
      } else {
        record.roundCap = true;
        try {
          // The cap must be durable before the first Linear write, so a retry replays the cap
          // escalation instead of reading the started comment as a legacy escalation (D-062).
          await saveRequired();
        } catch (error) {
          delete record.roundCap;
          log(`${part.key}: could not save the review round cap: ${message(error)}`);
          return;
        }
      }
    }
    if (record.followUp === true) {
      const done = await settleFollowUp(s, part, parent, pr, record, roundNumber);
      if (done === "pending") {
        await save();
        return;
      }
      await dropFollowUpRecords(s, part.id);
      return;
    }
    const settled = await settleReview(
      s,
      {
        part,
        parent,
        pr,
        ...(record.verdict === undefined
          ? {}
          : {
              verdict: {
                decision: record.verdict === "approved" ? "approve" : "changes_requested",
                findings: record.findings ?? [],
              },
            }),
        ...(record.decision === undefined ? {} : { decision: record.decision }),
        ...(record.roundCap === true ? { roundCap: true } : {}),
        ...(record.notJudged === undefined ? {} : { notJudged: record.notJudged }),
        ...(record.escalation === undefined ? {} : { escalation: record.escalation }),
        ...(legacyEscalation ? { legacyEscalation: true } : {}),
        ...(record.error === undefined ? {} : { error: record.error }),
        ...(record.reviewUrl === undefined ? {} : { reviewUrl: record.reviewUrl }),
        ...(input.harness === undefined ? {} : { harness: input.harness }),
      },
      {
        linear,
        notifier,
        maxFailures: config.limits.qa_max_failures,
        maxReviewRounds: config.limits.max_review_rounds,
        log,
        now: () => clock.now(),
        reviewerOrder: HARNESS_ORDER.reviewer,
        ...(onQuestion === undefined ? {} : { onQuestion }),
        steps: {
          done: record.done,
          async mark(step: string) {
            record.done.push(step);
            await save();
          },
          async decide(escalation) {
            // Save the escalation before the first Linear write, so a restart replays it
            // instead of counting the run again from an empty map (MET-232).
            record.escalation = escalation;
            try {
              await saveRequired();
            } catch (error) {
              // The write failed, so the decision is not durable. Drop it from memory and
              // let the retry decide again instead of treating it as saved (MET-232).
              delete record.escalation;
              throw error;
            }
          },
        },
      },
    );
    if (settled === "pending") {
      // A network error stopped a write: keep the record and its done steps for next tick.
      await save();
      return;
    }
    const records = s.pendingReviewSettle;
    if (records !== undefined) {
      delete records[part.id];
      if (Object.keys(records).length === 0) delete s.pendingReviewSettle;
    }
    // The posted-review record goes in the same save, so a crash cannot replay a finished
    // settle from a fresh record (MET-243).
    const posted = s.pendingReview;
    if (posted !== undefined) {
      delete posted[part.id];
      if (Object.keys(posted).length === 0) delete s.pendingReview;
    }
    await save();
  }

  /** Retries review settlements a network error left unfinished (MET-230, D-058). */
  async function retryReviewSettles(s: LoopState): Promise<void> {
    for (const partId of Object.keys(s.pendingReviewSettle ?? {})) {
      if (live.has(partId)) continue;
      // A posted verdict's record was already retried by retryPendingReviews this tick; its
      // owner deletes both records once the settle finishes (MET-243).
      if (s.pendingReview?.[partId] !== undefined) continue;
      const record = s.pendingReviewSettle?.[partId];
      if (record === undefined) continue;
      let part: Issue;
      let parent: Issue;
      try {
        part = await linear.getIssue(record.partId);
        parent = await linear.getIssue(record.parentId);
      } catch (error) {
        log(`${record.partKey}: could not read it for the review settle: ${message(error)}`);
        continue;
      }
      const pr: PullRequest = {
        number: record.prNumber,
        title: `${record.partKey}: review`,
        url: record.prUrl,
        headRefName: "",
        headRefOid: record.head,
        baseRefName: "",
        isDraft: false,
      };
      const linked: LinkedIssue = {
        ...part,
        parentId: record.parentId,
        parentKey: parent.key,
        blockers: [],
      };
      // The record already holds the inputs; the empty input is only a type placeholder.
      await settleReviewPersisted(s, linked, parent, pr, {}, { retry: true });
    }
  }

  async function retryPendingReviews(s: LoopState): Promise<void> {
    for (const partId of Object.keys(s.pendingReview ?? {})) {
      if (live.has(partId)) continue;
      // Validate before the post: a legacy record with no matching head is dropped, never
      // published, and leaves reviewer dispatch free (MET-230).
      if ((await preparePendingReview(s, partId)) === undefined) continue;
      if (!(await postPendingReview(s, partId))) continue;
      await settlePendingReview(s, partId, { retry: true });
    }
  }
  /**
   * Starts one review for a shipped part of an admitted parent in In Review that has no
   * reviewer verdict at its PR head (MET-224, D-060). It runs before QA and holds a
   * `max_concurrent` slot. A parent without a split record keeps running as before (D-050).
   */
  async function dispatchReviews(s: LoopState, report: TickReport): Promise<void> {
    const max = config.limits.max_concurrent;
    const shipped = s.shipped;
    if (deps.isPaused() || s.inFlight.length >= max || shipped === undefined) return;
    const agentName = agentForRole(config, "reviewer");
    if (agentName === undefined) {
      log("no agent has role reviewer");
      return;
    }
    const main = resolveAgentConfig(config, agentName);
    const { ids: admitted, parents: holders } = admittedParents(await inFlightParents(s));
    const needsInput = new Set(holders.filter((p) => p.needsInput).map((p) => p.id));
    const parents = new Map<string, Issue>();
    for (const [id, record] of Object.entries(shipped)) {
      if (deps.isPaused() || s.inFlight.length >= max) break;
      if (live.has(id) || s.inFlight.some((entry) => entry.issueId === id)) continue;
      if (s.pendingReview?.[id] !== undefined || s.pendingReviewSettle?.[id] !== undefined) {
        continue;
      }
      let part: Issue;
      try {
        part = await linear.getIssue(id);
      } catch (error) {
        log(`${record.key}: could not read it for the review: ${message(error)}`);
        continue;
      }
      if (part.state.toLowerCase() !== "in review") continue;
      // Only a part of a parent the loop split and admitted gets a review (D-050, D-057).
      let parentId: string | undefined;
      for (const [candidate, parentRecord] of Object.entries(s.splits ?? {})) {
        if (parentRecord.parts.includes(part.id)) {
          parentId = candidate;
          break;
        }
      }
      if (parentId === undefined) continue;
      if (!admitted.has(parentId) || needsInput.has(parentId)) continue;
      let pr: PullRequest | undefined;
      try {
        pr = await githubOf(part).findPrByHead(record.branch);
      } catch (error) {
        log(`${record.key}: could not read its PR for the review: ${message(error)}`);
        continue;
      }
      if (pr === undefined) continue;
      if (s.reviewerHeads?.[id]?.sha === pr.headRefOid) continue;
      let parent = parents.get(parentId);
      if (parent === undefined) {
        try {
          parent = await linear.getIssue(parentId);
          parents.set(parentId, parent);
        } catch (error) {
          log(`${record.key}: could not read the parent for the review: ${message(error)}`);
          continue;
        }
      }
      const linked: LinkedIssue = {
        ...part,
        parentId,
        parentKey: parent.key,
        blockers: [],
      };
      await reviewPart(s, report, linked, parent, pr, main);
    }
  }

  /**
   * Starts one review of a part at its PR head when its budget allows (MET-224, D-060).
   * The caller has already checked the same-head gate and the dispatch guards. Returns true
   * when the review started.
   */
  async function reviewPart(
    s: LoopState,
    report: TickReport,
    part: LinkedIssue,
    parent: Issue,
    pr: PullRequest,
    main: ResolvedAgentConfig,
  ): Promise<boolean> {
    // A part with review no starts no review run, posts no comment and records no head (D-084).
    if ((await deps.scopeOf?.(part, parent.labels))?.review === "no") return false;
    const budget = budgetMs(part.size, config.limits);
    if (budget === undefined) return false;
    if (await overTokenBudget(s, parent)) return false;
    const choice = chooseForRun(s, part.id, main);
    const agent = choice.agent;
    const adapter = agent && adapters[agent.harness];
    if (agent === undefined || adapter === undefined) {
      logNoHarness(part.key, part.id, choice.skipped);
      return false;
    }
    // D-092: the reviewer run needs the Project's slot and a daemon run slot.
    if (deps.runSlot?.() === false) return false;
    noHarness.delete(part.id);
    startReview(s, part, parent, pr, agent, adapter, budget, report);
    return true;
  }

  /**
   * The review a waiting QA round needs when the normal dispatch cannot see the part: a part
   * the loop never shipped in this state, or one of a parent it never split (MET-226). The
   * same-head gate holds, so a part with a verdict at this head is not reviewed again.
   */
  async function backfillReviews(
    s: LoopState,
    report: TickReport,
    pending: readonly LinkedIssue[],
    prs: ReadonlyMap<string, PullRequest>,
  ): Promise<void> {
    const max = config.limits.max_concurrent;
    const parents = new Map<string, Issue>();
    let main: ResolvedAgentConfig | undefined;
    for (const part of pending) {
      if (deps.isPaused() || s.inFlight.length >= max) return;
      const pr = prs.get(part.id);
      if (pr === undefined) continue;
      if (s.reviewerHeads?.[part.id]?.sha === pr.headRefOid) continue;
      if (s.inFlight.some((entry) => entry.issueId === part.id)) continue;
      if (
        s.pendingReview?.[part.id] !== undefined ||
        s.pendingReviewSettle?.[part.id] !== undefined
      ) {
        continue;
      }
      const parentId = part.parentId;
      if (parentId === undefined) continue;
      let parent = parents.get(parentId);
      if (parent === undefined) {
        try {
          parent = await linear.getIssue(parentId);
          parents.set(parentId, parent);
        } catch (error) {
          log(`${part.key}: could not read its parent for the review: ${message(error)}`);
          continue;
        }
      }
      if (main === undefined) {
        const name = agentForRole(config, "reviewer");
        if (name === undefined) {
          log("no agent has role reviewer");
          return;
        }
        main = resolveAgentConfig(config, name);
      }
      await reviewPart(s, report, part, parent, pr, main);
    }
  }

  /**
   * One review run (MET-224, D-060). It stays in flight until it posts and records its
   * verdict, so a tick cannot start a second review of the same part. The part stays In
   * Review: a review creates no Linear state and no sub-issue.
   */
  function startReview(
    s: LoopState,
    part: LinkedIssue,
    parent: Issue,
    pr: PullRequest,
    agent: ResolvedAgentConfig,
    adapter: HarnessAdapter,
    budget: number,
    report: TickReport,
  ): void {
    // A review means the builder's run is over: an evidence fix still due is stale (D-066).
    if (s.qaFeedback[part.id]?.evidence !== undefined) delete s.qaFeedback[part.id];
    const entry: InFlightRun = {
      issueId: part.id,
      issueKey: part.key,
      issueUrl: part.url,
      role: "reviewer",
      agent: agent.name,
      worktree: "",
      branch: pr.headRefName,
      startedAt: clock.now().toISOString(),
      pid,
    };
    s.inFlight.push(entry);
    const abort = new AbortController();
    let agentResult: RunResult | undefined;
    const l: LiveRun = {
      key: part.key,
      entry,
      abort,
      done: Promise.resolve(),
      title: part.title,
      budgetMs: budget,
      tokens: 0,
      harness: agent.harness,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
    };
    log(`${part.key}: ${agent.name} started review on ${runClause(agent)}`);
    // The reviewer's run is the live run while it lasts, so a pause cancels it.
    const reviewAdapter: HarnessAdapter = {
      id: adapter.id,
      start(task, cwd) {
        const deferred = deferWhileHeld(adapter.id);
        if (deferred !== undefined) return deferred;
        const run = adapter.start(task, cwd);
        const recordFailure = trackFailure(agent.name, part.key);
        l.run = run;
        follow(l, run);
        onChange?.();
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
    live.set(part.id, l);
    syncWatch();
    report.dispatched.push(part.key);
    l.done = (async () => {
      let result: ReviewRunResult;
      const recorded = s.reviewerHeads?.[part.id];
      const savedBlocking = (recorded?.findings ?? []).filter(
        (finding) => finding.severity === "blocking",
      );
      const rounds = s.reviewFailures[part.id] ?? 0;
      // A re-review checks only the saved findings and the delta (MET-234, D-061).
      const reReview =
        recorded?.verdict === "changes_requested" &&
        savedBlocking.length > 0 &&
        recorded.sha !== pr.headRefOid &&
        rounds > 0;
      // An escalated review cleared its round count, so the next review after the head
      // moves is a full first review, not a delta from the rejected head (D-061).
      const useSince = recorded !== undefined && (recorded.verdict === "approved" || rounds > 0);
      // The builder's Evidence from the last ship, for the one-pass review (D-066, D-067).
      const evidence = s.shipped?.[part.id]?.evidence;
      // A turn-capped review retries once at double the cap on the same part and head (D-094).
      // Resolver 1's re-queue (D-095) also runs at the doubled cap, across a restart.
      const bound = s.triage?.autoResolved?.[part.id];
      if (bound !== undefined && bound.head !== pr.headRefOid) clearAutoResolved(s, part.id);
      const reviewerCap = maxTurnsFor("reviewer", part.size, config.limits);
      const doubled =
        doubledReviewCap(part.id, pr.headRefOid) || autoResolvedTurnCap(s, part.id, pr.headRefOid);
      const maxTurns = doubled ? reviewerCap * 2 : reviewerCap;
      try {
        result = await runReview(
          {
            part,
            parent,
            pr,
            budgetMs: budget,
            maxTurns,
            ...(useSince && recorded !== undefined
              ? { since: { sha: recorded.sha, findings: recorded.findings } }
              : {}),
            ...(reReview ? { reReview: true } : {}),
            ...(evidence === undefined ? {} : { evidence }),
          },
          {
            github: githubOf(part),
            worktrees: worktreesOf(part),
            adapter: reviewAdapter,
            agent,
            signal: abort.signal,
            onWorktree: (path) => {
              entry.worktree = path;
              void save();
            },
            ...(globalDir === undefined
              ? {}
              : {
                  prepare: async (worktree, runId) =>
                    (
                      await syncWorktree({
                        repoDir: repoOf(part),
                        globalDir,
                        worktree,
                        runId,
                        agent,
                      })
                    ).env,
                }),
            ...(memory ? { memory } : {}),
            log,
          },
        );
      } catch (error) {
        result = { pr, tokens: emptyTokenUsage(), error: message(error) };
      }
      recordUsage(
        s,
        parent.id,
        part.key,
        agent.name,
        result.tokens ?? emptyTokenUsage(),
        result.turns,
        result.usageUnknown === true,
      );
      if (agentResult !== undefined) {
        if (agentResult.status === "ok") clearSwitch(part.id);
        else {
          const why = switchWhy(agentResult);
          if (why !== undefined) recordSwitch(s, part.id, agent.harness, why);
        }
      }
      if (entry.worktree !== "") {
        // A review checkout is never kept, even when the run failed (D-041).
        await removeWithGuard(s, entry, entry.worktree, { force: true });
      }
      if (result.cancelled === true) return;
      if (result.limited === true) {
        log(`${part.key}: review limited, retrying next tick`);
        return;
      }
      if (result.verdict !== undefined && result.body !== undefined) {
        const head: ReviewerHead = {
          sha: pr.headRefOid,
          verdict: result.verdict.decision === "approve" ? "approved" : "changes_requested",
          findings: result.verdict.findings,
          at: clock.now().toISOString(),
        };
        s.reviewerHeads ??= {};
        s.reviewerHeads[part.id] = head;
        deps.metrics?.record({ type: "review", parentId: parent.id });
        s.pendingReview ??= {};
        s.pendingReview[part.id] = {
          partId: part.id,
          partKey: part.key,
          parentId: parent.id,
          prNumber: pr.number,
          prUrl: pr.url,
          head: pr.headRefOid,
          body: result.body,
          verdict: head.verdict,
          findings: head.findings,
        };
        await save();
        if (await postPendingReview(s, part.id)) {
          await settlePendingReview(s, part.id);
          log(`${part.key}: review ${head.verdict}, PR #${pr.number}`);
        }
      } else if (result.notJudged !== undefined) {
        // A turn cap, timeout, stall or invalid JSON is not judged: no review failure (D-052).
        await settleReviewPersisted(s, part, parent, pr, {
          notJudged: result.notJudged,
          ...(result.error === undefined ? {} : { error: result.error }),
          harness: agent.harness,
        });
      } else {
        // A schema error or any other agent error counts a failed review (D-014, D-052).
        await settleReviewPersisted(s, part, parent, pr, {
          ...(result.error === undefined ? {} : { error: result.error }),
          harness: agent.harness,
        });
        log(
          `${part.key}: review failed (${oneLine(result.error ?? "no verdict")}), retrying next tick`,
        );
      }
    })().finally(async () => {
      s.inFlight = s.inFlight.filter((e) => e !== entry);
      live.delete(part.id);
      syncWatch();
      onChange?.();
      await save();
    });
    // Paused while this review was starting: stop it like the others.
    if (deps.isPaused()) void pauseRuns();
  }

  return {
    dispatchReviews,
    backfillReviews,
    settlePendingReview,
    retryPendingReviews,
    retryReviewSettles,
  };
}
