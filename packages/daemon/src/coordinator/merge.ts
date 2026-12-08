// The merge gate (SPEC "Autonomy loop" step 6, D-013, D-014). See docs/LOOP.md "Merge".
//
// A QA approval is recorded in loop.json with each PR's head as QA saw it. Every tick,
// each recorded PR is read again with one `gh pr view`:
// - the head moved: QA runs again on the new head, nothing merges unreviewed;
// - a protected path is touched: the PR gets `merge.label`, the parent goes to Needs input,
//   and one ping goes out, ever, per PR;
// - CI failed or the PR conflicts: the part is sent back once, then escalated (D-014);
// - CI is pending: try again next tick;
// - the reviewer has not approved the QA head: wait, so nothing merges without both (MET-226);
// - CI is green and both approvals name the PR head: `gh pr merge --squash --match-head-commit
//   <approved sha>`, part to Done.
// Once every part is merged, the QA sub-issue and the parent move to Done.
import type { GateState, Issue, LinkedIssue, MergeConfig } from "@harnessd/shared";
import type {
  GitHub,
  PullRequestCheck,
  PullRequestStatus,
  ReviewThread,
} from "../github/client.ts";
import type { TaskSource } from "../tasks/source.ts";
import { BABYSIT_MAX_FIXES, BEHIND_LINE, babysitStep, describeCheck } from "./babysit.ts";
import { NEXT_STEP, needsInputRecorder, qaParentReason } from "./needs-input.ts";
import type { Notice, NoticeIssue, NoticePr, Notifier } from "./notifier.ts";
import type { PrReview } from "./qa.ts";
import { isCanceledState, isWorkPart } from "./split.ts";
import type { LoopState, MergePr, PendingMerge } from "./state.ts";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function times(n: number): string {
  return n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
}

// --- protected paths ----------------------------------------------------------

/**
 * A `protected_paths` glob as a RegExp over repo paths, case-insensitive. `**` spans
 * directories, `*` and `?` stay within one, `{a,b}` is either. A glob without a `/`
 * matches the file name at any depth, as in .gitignore.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim().replace(/^\.\//, "").replace(/^\/+/, "");
  if (!g.includes("/")) g = `**/${g}`;
  let out = "";
  let inBraces = false;
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string;
    if (c === "*" && g[i + 1] === "*") {
      const atStart = i === 0 || g[i - 1] === "/";
      if (atStart && g[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{" && !inBraces) {
      inBraces = true;
      out += "(?:";
    } else if (c === "}" && inBraces) {
      inBraces = false;
      out += ")";
    } else if (c === "," && inBraces) out += "|";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  if (inBraces) out += ")";
  return new RegExp(`^${out}$`, "i");
}

/** The paths that match any glob. */
export function protectedFiles(paths: string[], globs: string[]): string[] {
  const res = globs.filter((g) => g.trim() !== "").map(globToRegExp);
  return paths.filter((p) => res.some((re) => re.test(p.replace(/^\/+/, ""))));
}

// --- CI -------------------------------------------------------------------------

export interface CiVerdict {
  /** Green only when there is at least one check and every check passed (D-013). */
  state: "pass" | "pending" | "fail";
  failing: PullRequestCheck[];
  pending: PullRequestCheck[];
}

/** No checks at all is pending, not green: D-013 needs CI green. */
export function ciVerdict(checks: PullRequestCheck[]): CiVerdict {
  const failing = checks.filter((c) => c.state === "fail");
  const pending = checks.filter((c) => c.state === "pending");
  const state =
    failing.length > 0 ? "fail" : pending.length > 0 || checks.length === 0 ? "pending" : "pass";
  return { state, failing, pending };
}

/** One recorded verdict, as `reviewerHeads` and `reviewedHeads` keep it. */
export interface GateVerdict {
  sha: string;
  verdict: "approved" | "changes_requested";
}

/**
 * The QA approval a queued merge entry carries at the head it pinned (R1). An empty qaId
 * means the part was queued with QA none, so a later QA-required label has no approval to
 * count; the loop and the route both call this.
 */
export function queuedQaApproval(qaId: string, sha: string): GateVerdict | undefined {
  return qaId === "" ? undefined : { sha, verdict: "approved" };
}

/** Everything the merge gate needs to name its state, from one PR read (MET-472). */
export interface GateInput {
  state: "OPEN" | "CLOSED" | "MERGED";
  head: string;
  checks: PullRequestCheck[];
  /** MERGEABLE, CONFLICTING or UNKNOWN. */
  mergeable: string;
  /** GitHub's merge state, such as BEHIND or CLEAN (D-069). */
  mergeStateStatus?: string | undefined;
  review?: GateVerdict | undefined;
  /** False for a part with review no: the reviewer is not waited for (D-084). */
  reviewRequired: boolean;
  /** The QA approval tied to the queued merge head, never a verdict still settling (R5). */
  qa?: GateVerdict | undefined;
  /** False for a part with QA none: QA is not waited for (D-084). */
  qaRequired: boolean;
  /** True while a QA or review verdict is still posting or settling (D-058, R5). */
  qaSettling?: boolean;
  /** Why the PR already waits for a human, such as protected paths or a refused merge. */
  needsHuman?: string | undefined;
  /** True when an open review thread has not gone back to the builder yet (D-069, R5). */
  unsentThreads?: boolean;
  /** The changed paths that matched `merge.protected_paths`. */
  protectedFiles: readonly string[];
}

/**
 * True while a QA or review verdict of this part is still posting or settling (D-058, R5).
 * The route and the loop share it, so an approval recorded before its settle is not ready.
 */
export function partSettling(
  state: Pick<LoopState, "pendingReview" | "pendingReviewSettle" | "pendingQa">,
  partId: string,
): boolean {
  if (state.pendingReview?.[partId] !== undefined) return true;
  if (state.pendingReviewSettle?.[partId] !== undefined) return true;
  return Object.values(state.pendingQa ?? {}).some((record) =>
    record.reviews.some((review) => review.partId === partId),
  );
}

function names(checks: PullRequestCheck[]): string {
  return checks.map((check) => check.name).join(", ");
}

/**
 * The merge gate's state and its one-line reason (D-013, D-069, D-084). `advanceMerges`
 * calls it for its last decision, so the PR view and the loop cannot disagree (MET-472).
 * `merged` and `closed` win first: no other wait matters once the PR left OPEN.
 */
export function gateState(input: GateInput): GateState {
  if (input.state === "MERGED") {
    return { state: "merged", reason: "The PR is merged." };
  }
  if (input.state === "CLOSED") {
    return { state: "closed", reason: "The PR was closed without merging." };
  }
  if (input.needsHuman !== undefined) {
    return {
      state: "protected",
      reason: `Needs a human: ${input.needsHuman}.`,
      ...(input.protectedFiles.length === 0 ? {} : { protectedFiles: [...input.protectedFiles] }),
    };
  }
  if (input.protectedFiles.length > 0) {
    const shown = input.protectedFiles.slice(0, 20).map((path) => `\`${path}\``);
    if (input.protectedFiles.length > 20) {
      shown.push(`… ${input.protectedFiles.length - 20} more`);
    }
    return {
      state: "protected",
      reason: `Touches protected paths: ${shown.join(", ")}.`,
      protectedFiles: [...input.protectedFiles],
    };
  }
  if (input.mergeable === "CONFLICTING" || input.mergeStateStatus === "DIRTY") {
    return { state: "conflict", reason: "The PR conflicts with its base." };
  }
  if (input.mergeStateStatus === "BEHIND") {
    return { state: "behind", reason: "The PR branch is behind its base." };
  }
  const ci = ciVerdict(input.checks);
  if (ci.state === "fail") {
    return { state: "ci_failed", reason: `CI failed: ${names(ci.failing)}.` };
  }
  if (input.mergeable !== "MERGEABLE") {
    return { state: "waiting_ci", reason: "GitHub is still checking mergeability." };
  }
  if (ci.state === "pending") {
    return {
      state: "waiting_ci",
      reason:
        ci.pending.length > 0
          ? `CI is still running: ${names(ci.pending)}.`
          : "No checks have run yet.",
    };
  }
  if (input.qaSettling === true) {
    return {
      state: "waiting_qa",
      reason: "QA is still posting or settling; the gate waits for it.",
    };
  }
  if (input.unsentThreads === true) {
    return {
      state: "waiting_review",
      reason: "An open review thread has not gone back to the builder yet.",
    };
  }
  if (
    input.reviewRequired &&
    (input.review?.verdict !== "approved" || input.review.sha !== input.head)
  ) {
    const reason =
      input.review === undefined
        ? "The reviewer has not approved this PR."
        : input.review.verdict === "changes_requested"
          ? "The reviewer requested changes."
          : "The reviewer approved another head.";
    return { state: "waiting_review", reason };
  }
  if (input.qaRequired && (input.qa?.verdict !== "approved" || input.qa.sha !== input.head)) {
    const reason =
      input.qa === undefined
        ? "QA has not approved this PR."
        : input.qa.verdict === "changes_requested"
          ? "QA requested changes."
          : "QA approved another head.";
    return { state: "waiting_qa", reason };
  }
  return {
    state: "ready",
    reason: "CI is green, the review and QA are done, and nothing is protected.",
  };
}

// --- recording an approval ----------------------------------------------------------

/** The merge record of an approved QA round: each approved PR pinned to the head QA saw. */
export function pendingMerge(
  qa: LinkedIssue,
  parent: Issue,
  reviews: PrReview[],
  now: Date,
  repoFor?: (part: LinkedIssue) => string | undefined,
): PendingMerge {
  const prs: MergePr[] = [];
  for (const r of reviews) {
    if (r.decision !== "approve" || r.pr === undefined) continue;
    const repo = repoFor?.(r.part);
    prs.push({
      partId: r.part.id,
      partKey: r.part.key,
      number: r.pr.number,
      url: r.pr.url,
      sha: r.pr.headRefOid,
      ...(repo === undefined ? {} : { repo }),
    });
  }
  return {
    qaId: qa.id,
    qaKey: qa.key,
    parentId: parent.id,
    parentKey: parent.key,
    parentUrl: parent.url,
    approvedAt: now.toISOString(),
    prs,
  };
}

/**
 * The merge record of a part with QA none: no QA sub-issue approved it, so `qaId` and `qaKey`
 * are empty and the gate skips every QA write for it (D-084).
 */
export function pendingMergeWithoutQa(
  part: LinkedIssue,
  parent: Issue,
  pr: { number: number; url: string; headRefOid: string },
  now: Date,
  repo?: string,
): PendingMerge {
  return {
    qaId: "",
    qaKey: "",
    parentId: parent.id,
    parentKey: parent.key,
    parentUrl: parent.url,
    approvedAt: now.toISOString(),
    prs: [
      {
        partId: part.id,
        partKey: part.key,
        number: pr.number,
        url: pr.url,
        sha: pr.headRefOid,
        ...(repo === undefined ? {} : { repo }),
      },
    ],
  };
}

// --- one pass -------------------------------------------------------------------------

/** The Linear calls the gate makes. A TaskSource satisfies it. */
export type MergeLinear = Pick<TaskSource, "comment" | "moveTo" | "listChildren" | "getIssue">;

export interface MergeDeps {
  github: Pick<
    GitHub,
    | "prStatus"
    | "prFiles"
    | "mergePr"
    | "addLabel"
    | "updateBranch"
    | "rerunFailed"
    | "openReviewThreads"
  >;
  /** The GitHub client of one repo (MET-454, D-097). Default: `github`. */
  githubFor?: (repoDir: string) => MergeDeps["github"];
  linear: MergeLinear;
  notifier: Notifier;
  config: MergeConfig;
  /** The repo's own `[merge]` table (MET-454, D-097). Default: `config`. */
  configFor?: (repoDir: string) => Promise<MergeConfig> | MergeConfig;
  /** The absolute repo a part's PR lives in (MET-454, D-097). */
  repoFor?: (pr: MergePr, entry: PendingMerge) => string | undefined;
  /**
   * True when the part needs a reviewer approval at its head before it merges. Called each
   * pass, so a label added later applies. Absent means every part needs one (D-013, D-084).
   */
  reviewRequired?: (pr: MergePr, entry: PendingMerge) => boolean | Promise<boolean>;
  /**
   * True when the part now needs QA (verify or repo). Called each pass for an entry queued
   * with no QA sub-issue (`qaId` ""), so a qa label added later drops it from the gate and the
   * QA path takes the part (D-084). Absent means no part needs QA.
   */
  qaRequired?: (pr: MergePr, entry: PendingMerge) => boolean | Promise<boolean>;
  /** `limits.qa_max_failures`: gate failures per parent before the human is asked (D-014). */
  maxFailures: number;
  /** The pause flag, re-read before each PR and right before each merge (MET-15). */
  paused: () => boolean | Promise<boolean>;
  /**
   * Parent ids the file overlap gate holds: no new merge of their PRs starts (D-096).
   */
  skipParents?: ReadonlySet<string>;
  /** Persists the state; called before anything irreversible is reported. */
  save: () => Promise<void>;
  onMerged?: (entry: PendingMerge, pr: MergePr, at: string) => void;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface MergeReport {
  /** Part keys merged by harnessd this pass. */
  merged: string[];
  /** Part keys whose PR started waiting for a human this pass. */
  needsHuman: string[];
  /** Part keys sent back for failed CI or a conflict. */
  sentBack: string[];
  /** Parent keys moved to Done. */
  done: string[];
  /** The parent of each PR merged this pass, by harnessd or a human, once per parent. */
  landed: Array<{ id: string; key: string; url: string; repo?: string }>;
  /** True when a pause stopped the pass. */
  paused: boolean;
}

type GateLoopState = Pick<
  LoopState,
  | "needsInput"
  | "merges"
  | "gateFailures"
  | "humanPings"
  | "qaFeedback"
  | "sessions"
  | "shipped"
  | "reviewedHeads"
  | "reviewerHeads"
  | "triage"
  | "pendingReview"
  | "pendingReviewSettle"
  | "pendingQa"
>;

/** Drops a part's saved cases, so its next QA after the gate runs a full round (D-056). */
function clearSavedCases(state: GateLoopState, partId: string): void {
  const reviewed = state.reviewedHeads?.[partId];
  if (reviewed !== undefined) delete reviewed.cases;
  const feedback = state.qaFeedback[partId];
  if (feedback !== undefined) delete feedback.cases;
}

/** A PR the gate sends back to its part, with one line per reason. */
interface GateFailure {
  pr: MergePr;
  failing: string[];
  /** Which babysit fix this is at the PR head, 1 to BABYSIT_MAX_FIXES (D-069). */
  fix: number;
}

/** The issue a merge notice links: the parent the owner follows. */
function parentIssue(entry: PendingMerge): NoticeIssue {
  return { key: entry.parentKey, url: entry.parentUrl };
}

function noticePr(pr: { number: number; url: string }): NoticePr {
  return { number: pr.number, url: pr.url };
}

/**
 * Advances every recorded QA approval by one step (see the file comment). Never throws:
 * a `gh` or Linear error is logged and the PR is looked at again next tick.
 */
export async function advanceMerges(state: GateLoopState, deps: MergeDeps): Promise<MergeReport> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const report: MergeReport = {
    merged: [],
    needsHuman: [],
    sentBack: [],
    done: [],
    landed: [],
    paused: false,
  };
  /**
   * Parents whose Needs input move failed this pass: a sibling human merge must not move them
   * on, or the failed hold is lifted before the next tick can retry it (D-057).
   */
  const heldByFailedMove = new Set<string>();
  const safely = async (what: string, fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (error) {
      log(`could not ${what}: ${message(error)}`);
      return false;
    }
  };
  /** Every move to Needs input goes through the recorder (MET-440). */
  const toNeedsInput = needsInputRecorder({
    moveTo: (id, to) => deps.linear.moveTo(id, to),
    state: () => state,
    now,
  });
  const paused = async (): Promise<boolean> => {
    try {
      if (await deps.paused()) report.paused = true;
    } catch (error) {
      // An unreadable flag never lets a merge through.
      log(`could not read the pause flag, not merging: ${message(error)}`);
      report.paused = true;
    }
    return report.paused;
  };
  const drop = (entry: PendingMerge): void => {
    state.merges = state.merges.filter((m) => m !== entry);
  };

  /** One ping per PR, ever: recorded and saved before it is sent. */
  async function noticeOnce(pr: MergePr, notice: Notice): Promise<void> {
    if (state.humanPings[pr.url] !== undefined) return;
    state.humanPings[pr.url] = now().toISOString();
    await deps.save();
    await safely("send the notice", () => deps.notifier.notify(notice));
  }

  async function label(pr: MergePr, gh: MergeDeps["github"], config: MergeConfig): Promise<void> {
    if (pr.labeled === true) return;
    if (await safely(`label PR #${pr.number}`, () => gh.addLabel(pr.number, config.label))) {
      pr.labeled = true;
      await deps.save();
    }
  }

  /** The PR waits for a human: the label, one comment, the parent to Needs input, one ping. */
  async function needsHuman(
    entry: PendingMerge,
    pr: MergePr,
    reason: string,
    details: string[],
    gh: MergeDeps["github"],
    config: MergeConfig,
  ): Promise<void> {
    pr.needsHuman = reason;
    await deps.save();
    report.needsHuman.push(pr.partKey);
    log(`${pr.partKey}: PR #${pr.number} needs a human (${reason})`);
    await label(pr, gh, config);
    const next =
      `It is labelled \`${config.label}\` and harnessd will not merge it. ` +
      `Once a human merges it, ${pr.partKey} moves to Done and ${entry.parentKey} moves on to its next part.`;
    const body = [
      `**harnessd merge**: [PR #${pr.number}](${pr.url}) of ${pr.partKey} needs a human (D-013): ${reason}. ${next}`,
      ...(details.length > 0 ? ["", ...details.map((d) => `- ${d}`)] : []),
    ].join("\n");
    await safely(`comment on ${entry.parentKey}`, () =>
      deps.linear.comment(entry.parentId, `${body}\n`),
    );
    await safely(`move ${entry.parentKey} to Needs input`, () =>
      toNeedsInput(
        { id: entry.parentId, key: entry.parentKey },
        {
          reason: `${pr.partKey} PR #${pr.number} needs a human: ${reason}`,
          next: NEXT_STEP.pr(`PR #${pr.number}`),
        },
      ),
    );
    await noticeOnce(pr, {
      kind: "needs_human",
      issue: parentIssue(entry),
      part: pr.partKey,
      prs: [noticePr(pr)],
      headSha: pr.sha,
      reason,
    });
  }

  /**
   * A PR closed without merging. Move the parent first, then save the hold: a hold saved
   * before a failed move would look like a human override on the next tick. If the move
   * fails, nothing is recorded and the next tick reads the closed PR again.
   */
  async function closedWithoutMerge(entry: PendingMerge, pr: MergePr): Promise<void> {
    const moved = await safely(`move ${entry.parentKey} to Needs input`, () =>
      toNeedsInput(
        { id: entry.parentId, key: entry.parentKey },
        {
          reason: `${pr.partKey} PR #${pr.number} closed without merging`,
          next: NEXT_STEP.readComment,
        },
      ),
    );
    if (!moved) {
      heldByFailedMove.add(entry.parentId);
      return;
    }
    pr.closedAt = now().toISOString();
    pr.needsHuman = "closed without merging";
    await deps.save();
    report.needsHuman.push(pr.partKey);
    log(`${pr.partKey}: PR #${pr.number} needs a human (closed without merging)`);
    const body =
      `**harnessd merge**: [PR #${pr.number}](${pr.url}) of ${pr.partKey} needs a human (D-013): closed without merging. ` +
      `harnessd leaves ${entry.parentKey} to a human.`;
    await safely(`comment on ${entry.parentKey}`, () =>
      deps.linear.comment(entry.parentId, `${body}\n`),
    );
    await noticeOnce(pr, {
      kind: "needs_human",
      issue: parentIssue(entry),
      part: pr.partKey,
      prs: [noticePr(pr)],
      headSha: pr.sha,
      reason: "closed without merging",
    });
  }

  async function merged(
    entry: PendingMerge,
    pr: MergePr,
    by: "harnessd" | "a human",
    config: MergeConfig,
  ): Promise<boolean> {
    pr.mergedAt = now().toISOString();
    if (by === "harnessd") deps.onMerged?.(entry, pr, pr.mergedAt);
    // A merged part needs no more babysitting.
    if (state.triage?.babysitFixes !== undefined) delete state.triage.babysitFixes[pr.partId];
    await deps.save();
    if (by === "harnessd") report.merged.push(pr.partKey);
    if (!report.landed.some((p) => p.id === entry.parentId)) {
      const repo = state.shipped?.[pr.partId]?.repo ?? state.sessions?.[pr.partId]?.repo;
      report.landed.push({
        id: entry.parentId,
        key: entry.parentKey,
        url: entry.parentUrl,
        ...(repo === undefined ? {} : { repo }),
      });
    }
    log(`${pr.partKey}: PR #${pr.number} merged by ${by}, Done`);
    const how =
      by === "harnessd" ? `${config.method} merged at \`${short(pr.sha)}\`` : "merged by a human";
    await safely(`comment on ${pr.partKey}`, () =>
      deps.linear.comment(pr.partId, `**harnessd merge**: [PR #${pr.number}](${pr.url}) ${how}.\n`),
    );
    // The part stays in the entry if this fails, so finish() retries only the Done move.
    const moved = await safely(`move ${pr.partKey} to Done`, () =>
      deps.linear.moveTo(pr.partId, "Done"),
    );
    // The part is done: its session is no longer needed for a send-back (MET-156).
    if (state.sessions !== undefined) delete state.sessions[pr.partId];
    // D-015: one line per merge.
    await safely("send the merge line", () =>
      deps.notifier.notify({
        kind: "merged",
        issue: parentIssue(entry),
        part: pr.partKey,
        prs: [noticePr(pr)],
      }),
    );
    return moved;
  }

  /** QA approved another commit: QA runs again on the new head. No failure is counted. */
  async function headMoved(entry: PendingMerge, pr: MergePr, head: string): Promise<void> {
    if (entry.qaId === "") {
      // A part with QA none: the loop queues it again once the new head has its review.
      log(`${pr.partKey}: PR #${pr.number} moved from ${short(pr.sha)} to ${short(head)}`);
      drop(entry);
      await deps.save();
      return;
    }
    log(`${pr.partKey}: PR #${pr.number} moved from ${short(pr.sha)} to ${short(head)}, QA again`);
    await safely(`comment on ${entry.qaKey}`, () =>
      deps.linear.comment(
        entry.qaId,
        `**harnessd merge**: [PR #${pr.number}](${pr.url}) of ${pr.partKey} moved from \`${short(pr.sha)}\` to \`${short(head)}\` after QA approved it. ` +
          `Nothing merges unreviewed, so ${entry.qaKey} runs again on the new head.\n`,
      ),
    );
    if (await safely(`re-queue ${entry.qaKey}`, () => deps.linear.moveTo(entry.qaId, "Ready"))) {
      drop(entry);
    }
  }

  /**
   * A part that already had BABYSIT_MAX_FIXES babysit fixes still cannot merge: the honest stop.
   * QA and the parent move to Needs input with one comment and one notice, and the approval is
   * dropped. The counts reset, so a human move starts again (D-069).
   */
  async function babysitCapped(
    entry: PendingMerge,
    capped: ReadonlyArray<{ pr: MergePr; count: number; failing: string[] }>,
  ): Promise<void> {
    drop(entry);
    for (const { pr } of capped) {
      if (state.triage?.babysitFixes !== undefined) delete state.triage.babysitFixes[pr.partId];
    }
    await deps.save();
    const keys = capped.map(({ pr }) => pr.partKey).join(", ");
    const count = Math.max(...capped.map((c) => c.count));
    const reason = `babysit fixed ${keys} ${times(count)}`;
    const lines = capped.flatMap(({ pr, failing }) => [
      `- ${pr.partKey} [PR #${pr.number}](${pr.url}):`,
      ...failing.map((f) => `  - ${f}`),
    ]);
    await safely(`comment on ${entry.parentKey}`, () =>
      deps.linear.comment(
        entry.parentId,
        `**harnessd merge**: ${reason} and it still cannot merge (D-069). ${entry.qaId === "" ? entry.parentKey : `${entry.qaKey} and ${entry.parentKey}`} ${entry.qaId === "" ? "is" : "are"} in Needs input, and nothing is sent back again.\n\n${lines.join("\n")}\n`,
      ),
    );
    const next =
      entry.qaId === "" ? NEXT_STEP.mergeGate(keys) : NEXT_STEP.qa(entry.qaKey, entry.parentKey);
    if (entry.qaId !== "") {
      await safely(`move ${entry.qaKey} to Needs input`, () =>
        toNeedsInput({ id: entry.qaId, key: entry.qaKey }, { reason, next }),
      );
    }
    await safely(`move ${entry.parentKey} to Needs input`, () =>
      toNeedsInput(
        { id: entry.parentId, key: entry.parentKey },
        { reason: entry.qaId === "" ? reason : qaParentReason(entry.qaKey, reason), next },
      ),
    );
    await safely("send the notice", () =>
      deps.notifier.notify({
        kind: "needs_input",
        issue: parentIssue(entry),
        prs: capped.map(({ pr }) => noticePr(pr)),
        ...(capped[0] === undefined ? {} : { headSha: capped[0].pr.sha }),
        reason,
      }),
    );
    log(`${entry.parentKey}: ${reason}, Needs input`);
  }

  /**
   * A babysit fix (conflict, review thread or CI): the part goes back to its builder. It counts
   * no D-014 gate failure and never moves the parent to Needs input; the cap per head bounds it
   * (D-069).
   */
  async function sendBack(entry: PendingMerge, failures: GateFailure[]): Promise<void> {
    const lines = failures.flatMap(({ pr, failing }) => [
      `- ${pr.partKey} [PR #${pr.number}](${pr.url}):`,
      ...failing.map((f) => `  - ${f}`),
    ]);
    drop(entry);
    for (const { pr, failing } of failures) {
      state.qaFeedback[pr.partId] = { prUrl: pr.url, failing };
      clearSavedCases(state, pr.partId);
      report.sentBack.push(pr.partKey);
    }
    await deps.save();
    for (const { pr, failing, fix } of failures) {
      const body = [
        `**harnessd merge**: [PR #${pr.number}](${pr.url}) cannot merge (babysit fix ${fix} of ${BABYSIT_MAX_FIXES}, D-069). ` +
          "Back to Ready so its agent fixes the PR; QA then checks it again.",
        "",
        ...failing.map((f) => `- ${f}`),
      ].join("\n");
      await safely(`comment on ${pr.partKey}`, () => deps.linear.comment(pr.partId, `${body}\n`));
      await safely(`re-queue ${pr.partKey}`, () => deps.linear.moveTo(pr.partId, "Ready"));
      log(`${pr.partKey}: PR #${pr.number} cannot merge, sent back`);
    }
    if (entry.qaId === "") return;
    await safely(`comment on ${entry.qaKey}`, () =>
      deps.linear.comment(
        entry.qaId,
        "**harnessd merge**: the merge gate sent a babysit fix; no gate failure counts (D-069). " +
          `${entry.qaKey} runs again once every part is back in review.\n\n${lines.join("\n")}\n`,
      ),
    );
    await safely(`re-queue ${entry.qaKey}`, () => deps.linear.moveTo(entry.qaId, "Ready"));
  }

  /**
   * A PR closed without merging keeps the parent in Needs input. Drop its approval once a
   * human has acted: the parent left Needs input, or the closed part left In Review. A read
   * error keeps the hold for the next tick. False means the entry is still a hold record.
   */
  async function releaseClosedHold(entry: PendingMerge): Promise<boolean> {
    const closed = entry.prs.filter((p) => p.closedAt !== undefined && p.mergedAt === undefined);
    if (closed.length === 0) return false;
    let parent: Awaited<ReturnType<MergeLinear["getIssue"]>>;
    try {
      parent = await deps.linear.getIssue(entry.parentId);
    } catch (error) {
      log(`${entry.parentKey}: could not read the parent, retrying next tick: ${message(error)}`);
      return false;
    }
    if (parent.state.toLowerCase() !== "needs input") return true;
    let children: LinkedIssue[];
    try {
      children = await deps.linear.listChildren(entry.parentId);
    } catch (error) {
      log(`${entry.parentKey}: could not read the parts, retrying next tick: ${message(error)}`);
      return false;
    }
    return !closed.some(
      (pr) => children.find((child) => child.id === pr.partId)?.state.toLowerCase() === "in review",
    );
  }

  /**
   * After a human merges a needs-human PR, move a split parent out of Needs input so its next
   * part can dispatch (D-013, D-057). The loop never fights a human move, and it waits while
   * another needs-human PR of the parent or another child still needs input. False means a
   * read or move failed, so the entry must stay for the next tick.
   */
  async function moveParentOn(
    entry: PendingMerge,
    children: LinkedIssue[],
    merged: Set<string>,
  ): Promise<"moved" | "not-needed" | "failed"> {
    const human = entry.prs.find((p) => p.needsHuman !== undefined && p.mergedAt !== undefined);
    if (human === undefined) return "not-needed";
    // A closed PR whose Needs input move failed holds the parent for the rest of this pass.
    if (heldByFailedMove.has(entry.parentId)) {
      log(`${entry.parentKey}: ${human.partKey} merged by a human, parent held by a closed PR`);
      return "not-needed";
    }
    const waiting = state.merges.some(
      (other) =>
        other !== entry &&
        other.parentId === entry.parentId &&
        other.prs.some(
          (p) =>
            p.mergedAt === undefined && (p.closedAt !== undefined || p.needsHuman !== undefined),
        ),
    );
    if (waiting) return "not-needed";
    const otherNeedsInput = children.some(
      (child) => !merged.has(child.id) && child.state.toLowerCase() === "needs input",
    );
    if (otherNeedsInput) return "not-needed";
    let parent: Awaited<ReturnType<MergeLinear["getIssue"]>>;
    try {
      parent = await deps.linear.getIssue(entry.parentId);
    } catch (error) {
      log(`${entry.parentKey}: could not read the parent, retrying next tick: ${message(error)}`);
      return "failed";
    }
    if (parent.state.toLowerCase() !== "needs input") return "not-needed";
    try {
      await deps.linear.moveTo(entry.parentId, "In Progress");
    } catch (error) {
      log(
        `${entry.parentKey}: could not move the parent to In Progress, retrying next tick: ${message(error)}`,
      );
      return "failed";
    }
    log(`${entry.parentKey}: ${human.partKey} merged by a human, back to In Progress`);
    await safely("send the resolved notice", () =>
      deps.notifier.notify({
        kind: "notice",
        issue: { ...parentIssue(entry), id: entry.parentId },
        part: human.partKey,
        prs: [],
        reason: "part merged by a human",
        detail: `${human.partKey} merged by a human; ${entry.parentKey} is back In Progress.`,
        resolved: { action: `Moved ${entry.parentKey} back to In Progress` },
        nextStep: "No action needed; the coordinator moved the parent on.",
      }),
    );
    return "moved";
  }

  /** Every PR merged: QA to Done, and the parent once every part of it is Done. */
  async function finish(entry: PendingMerge): Promise<void> {
    let children: LinkedIssue[];
    try {
      children = await deps.linear.listChildren(entry.parentId);
    } catch (error) {
      log(`${entry.parentKey}: could not read the parts, retrying next tick: ${message(error)}`);
      return;
    }
    // A merge saved before its part's Done move failed: retry only that move, with no second
    // part comment or notice, before the parent resumes.
    for (const pr of entry.prs) {
      if (pr.mergedAt === undefined) continue;
      const part = children.find((child) => child.id === pr.partId);
      if (part === undefined || part.state.toLowerCase() === "done") continue;
      try {
        await deps.linear.moveTo(pr.partId, "Done");
      } catch (error) {
        log(`${pr.partKey}: could not move it to Done, retrying next tick: ${message(error)}`);
        return;
      }
    }
    const parts = children.filter(isWorkPart);
    const merged = new Set(entry.prs.map((p) => p.partId));
    // A canceled part never gets a PR, so it must not hold the parent and QA open (MET-154).
    const open = parts.filter(
      (p) => p.state.toLowerCase() !== "done" && !isCanceledState(p.state) && !merged.has(p.id),
    );
    if (open.length > 0) {
      // Keep the entry until the parent move has succeeded or is ruled not needed: a failed
      // read or move retries next tick, and the saved mergedAt keeps the part writes off it.
      const moved = await moveParentOn(entry, children, merged);
      if (moved === "failed") return;
      drop(entry);
      await deps.save();
      // Per-part QA: the QA sub-issue stays until the last part of the parent is merged.
      log(`${entry.parentKey}: merged, but ${open.map((p) => p.key).join(", ")} not Done yet`);
      return;
    }
    drop(entry);
    delete state.gateFailures[entry.parentId];
    await deps.save();
    if (entry.qaId !== "") {
      await safely(`move ${entry.qaKey} to Done`, () => deps.linear.moveTo(entry.qaId, "Done"));
    }
    const prs = entry.prs.map((p) => `[PR #${p.number}](${p.url})`).join(", ");
    await safely(`comment on ${entry.parentKey}`, () =>
      deps.linear.comment(
        entry.parentId,
        `**harnessd merge**: every part is merged${prs ? ` (${prs})` : ""}. ${entry.parentKey} is Done.\n`,
      ),
    );
    await safely(`move ${entry.parentKey} to Done`, () =>
      deps.linear.moveTo(entry.parentId, "Done"),
    );
    report.done.push(entry.parentKey);
    log(`${entry.parentKey}: every part merged, Done`);
  }

  /** One recorded approval. Returns false when a pause stopped it. */
  async function advance(entry: PendingMerge): Promise<boolean> {
    if (await releaseClosedHold(entry)) {
      drop(entry);
      await deps.save();
      log(`${entry.parentKey}: closed PR hold released`);
      return true;
    }
    const failures: GateFailure[] = [];
    const capped: Array<{ pr: MergePr; count: number; failing: string[] }> = [];
    for (const pr of entry.prs) {
      if (pr.mergedAt !== undefined || pr.closedAt !== undefined) continue;
      if (await paused()) return false;
      if (entry.qaId === "" && (await (deps.qaRequired?.(pr, entry) ?? false))) {
        log(`${pr.partKey}: QA is now required (label), dropped from the merge gate`);
        drop(entry);
        await deps.save();
        return true;
      }
      // Route every read and write to the part's own repo (MET-454, D-097).
      const repo = deps.repoFor?.(pr, entry);
      const gh = repo === undefined ? deps.github : (deps.githubFor?.(repo) ?? deps.github);
      const mergeConfig =
        repo === undefined ? deps.config : ((await deps.configFor?.(repo)) ?? deps.config);
      let status: PullRequestStatus;
      try {
        status = await gh.prStatus(pr.number);
      } catch (error) {
        log(
          `${pr.partKey}: could not read PR #${pr.number}, retrying next tick: ${message(error)}`,
        );
        continue;
      }
      if (status.state === "MERGED") {
        if (!(await merged(entry, pr, "a human", mergeConfig))) return true;
        continue;
      }
      if (status.state === "CLOSED") {
        await closedWithoutMerge(entry, pr);
        continue;
      }
      if (status.headRefOid !== pr.sha) {
        await headMoved(entry, pr, status.headRefOid);
        return true;
      }
      if (pr.needsHuman !== undefined) {
        await label(pr, gh, mergeConfig);
        continue;
      }
      // The embedded GraphQL list stops at 100 files. Read every page only now, after the
      // MERGED, CLOSED, head-moved and needs-human checks, so a files error never hides a state.
      let files = status.files;
      if (files.length < status.changedFiles) {
        try {
          files = await gh.prFiles(pr.number);
        } catch (error) {
          log(
            `${pr.partKey}: could not read all changed files of PR #${pr.number}, retrying next tick: ${message(error)}`,
          );
          continue;
        }
      }
      const touched = protectedFiles(
        files.map((f) => f.path),
        mergeConfig.protected_paths,
      );
      if (touched.length > 0) {
        const shown = touched.slice(0, 20).map((p) => `\`${p}\``);
        if (touched.length > 20) shown.push(`… ${touched.length - 20} more`);
        await needsHuman(entry, pr, "touches protected paths", shown, gh, mergeConfig);
        continue;
      }
      if (files.length < status.changedFiles) {
        await needsHuman(
          entry,
          pr,
          `GitHub listed ${files.length} of ${status.changedFiles} changed files, so the protected paths could not be checked`,
          [],
          gh,
          mergeConfig,
        );
        continue;
      }
      // Babysit (D-069): conflicts, then open review threads, then CI. A check rerun green
      // before is known-flaky, and a failure of only such checks gets one rerun.
      if (status.flaky !== undefined) {
        state.triage ??= {};
        for (const name of status.flaky) {
          state.triage.flakyChecks = { ...state.triage.flakyChecks, [name]: now().toISOString() };
        }
      }
      let threads: ReviewThread[] = [];
      if (status.mergeable !== "CONFLICTING" && gh.openReviewThreads !== undefined) {
        try {
          threads = await gh.openReviewThreads(pr.number);
        } catch (error) {
          log(
            `${pr.partKey}: could not read the review threads of PR #${pr.number}: ${message(error)}`,
          );
        }
      }
      const rerun = state.triage?.ciReruns?.[pr.url];
      let step = babysitStep({
        status,
        threads,
        sentThreads: state.triage?.threads?.[pr.url] ?? [],
        flakyChecks: state.triage?.flakyChecks ?? {},
        ...(rerun === undefined ? {} : { rerun }),
        canUpdateBranch: gh.updateBranch !== undefined,
        ...(state.triage?.branchUpdates?.[pr.url] === undefined
          ? {}
          : { updateRefusedAt: state.triage.branchUpdates[pr.url] }),
        canRerun: gh.rerunFailed !== undefined,
      });
      if (step.kind === "update_branch") {
        const update = gh.updateBranch;
        if (
          update !== undefined &&
          (await safely(`update PR #${pr.number}`, () => update(pr.number)))
        ) {
          log(`${pr.partKey}: PR #${pr.number} is behind its base, branch updated`);
          continue;
        }
        // GitHub refused: record it for this head, so the update is never retried every tick,
        // and the builder merges the base itself. The fix counts toward the cap (D-069).
        state.triage ??= {};
        state.triage.branchUpdates = {
          ...state.triage.branchUpdates,
          [pr.url]: status.headRefOid,
        };
        log(`${pr.partKey}: PR #${pr.number} branch update refused, sent to the builder`);
        step = { kind: "fix", why: "behind", failing: [BEHIND_LINE] };
      }
      if (step.kind === "rerun") {
        // One rerun per Actions run. The attempt is recorded even when GitHub refuses it, so a
        // refused rerun never retries every tick; it falls through to a fix (D-069).
        const rerunFailed = gh.rerunFailed;
        let ok = rerunFailed !== undefined;
        for (const runId of step.runIds) {
          if (rerunFailed === undefined) break;
          ok = (await safely(`rerun run ${runId}`, () => rerunFailed(runId))) && ok;
        }
        state.triage ??= {};
        state.triage.ciReruns = {
          ...state.triage.ciReruns,
          [pr.url]: {
            head: status.headRefOid,
            checks: step.checks,
            runIds: [...new Set([...(rerun?.runIds ?? []), ...step.runIds])],
          },
        };
        await deps.save();
        if (ok) {
          log(`${pr.partKey}: PR #${pr.number} flaky CI (${step.checks.join(", ")}), one rerun`);
          continue;
        }
        log(`${pr.partKey}: PR #${pr.number} CI rerun refused, sent to the builder`);
        step = {
          kind: "fix",
          why: "ci",
          failing: status.checks.filter((c) => c.state === "fail").map(describeCheck),
        };
      }
      if (step.kind === "fix") {
        // At most BABYSIT_MAX_FIXES per part, across heads; then the parent goes to Needs input.
        state.triage ??= {};
        const count = state.triage.babysitFixes?.[pr.partId] ?? 0;
        if (count >= BABYSIT_MAX_FIXES) {
          capped.push({ pr, count, failing: step.failing });
          continue;
        }
        state.triage.babysitFixes = { ...state.triage.babysitFixes, [pr.partId]: count + 1 };
        if (step.threads !== undefined) {
          const sent = state.triage.threads?.[pr.url] ?? [];
          state.triage.threads = { ...state.triage.threads, [pr.url]: [...sent, ...step.threads] };
        }
        failures.push({ pr, failing: step.failing, fix: count + 1 });
        continue;
      }
      // The same function the diff view calls, so a PR never reads ready here and waits there
      // (MET-472, D-013). QA's approval is the merge entry's pinned head (MET-226); a part
      // with QA none has no QA sub-issue and skips it (D-084).
      const reviewRequired = await (deps.reviewRequired?.(pr, entry) ?? true);
      const qaApproval = queuedQaApproval(entry.qaId, pr.sha);
      const gate = gateState({
        state: status.state,
        head: status.headRefOid,
        checks: status.checks,
        mergeable: status.mergeable,
        ...(status.mergeState === undefined ? {} : { mergeStateStatus: status.mergeState }),
        ...(state.reviewerHeads?.[pr.partId] === undefined
          ? {}
          : { review: state.reviewerHeads[pr.partId] }),
        reviewRequired,
        ...(qaApproval === undefined ? {} : { qa: qaApproval }),
        qaRequired: entry.qaId !== "",
        qaSettling: partSettling(state, pr.partId),
        ...(pr.needsHuman === undefined ? {} : { needsHuman: pr.needsHuman }),
        unsentThreads: threads.some(
          (thread) => !(state.triage?.threads?.[pr.url] ?? []).includes(thread.id),
        ),
        protectedFiles: touched,
      });
      if (gate.state === "waiting_ci") {
        const ci = ciVerdict(status.checks);
        const why =
          status.mergeable !== "MERGEABLE"
            ? "GitHub is still checking mergeability"
            : ci.pending.length > 0
              ? `${ci.pending.map((c) => c.name).join(", ")} pending`
              : "no checks yet";
        log(`${pr.partKey}: PR #${pr.number} waits (${why})`);
        continue;
      }
      if (gate.state !== "ready") {
        const why =
          gate.state === "waiting_review" ? "reviewer approval pending" : gate.reason.toLowerCase();
        log(`${pr.partKey}: PR #${pr.number} waits (${why})`);
        continue;
      }
      if (await paused()) return false;
      try {
        await gh.mergePr(pr.number, {
          method: mergeConfig.method,
          matchHeadCommit: pr.sha,
        });
      } catch (error) {
        await needsHuman(
          entry,
          pr,
          "GitHub refused the merge",
          [oneLine(message(error))],
          gh,
          mergeConfig,
        );
        continue;
      }
      if (!(await merged(entry, pr, "harnessd", mergeConfig))) return true;
    }
    if (capped.length > 0) {
      await babysitCapped(entry, capped);
      return true;
    }
    if (failures.length > 0) {
      await sendBack(entry, failures);
      return true;
    }
    if (entry.prs.every((p) => p.mergedAt !== undefined)) await finish(entry);
    else if (entry.prs.every((p) => p.mergedAt !== undefined || p.closedAt !== undefined)) {
      // A PR closed without merging is the human's hold: keep the entry, and release it only
      // when a human acts (R2).
    }
    return true;
  }

  for (const entry of [...state.merges]) {
    // A build-time overlap holds the later parent: its PRs wait (D-096).
    if (deps.skipParents?.has(entry.parentId) === true) continue;
    if (!(await advance(entry))) break;
  }
  return report;
}
