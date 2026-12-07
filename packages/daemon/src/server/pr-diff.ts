// GET /api/issues/<key>/pr and its Project form (MET-472, D-002, D-013, D-091).
// The part's PR comes from loop.json's shipped record, else from the newest PR on the part
// branch (open first, then any state). The diff and its file counts come only through `gh`;
// the same gateState the loop uses names the merge wait, so the view and the loop cannot
// disagree. Every read of the selected Project's state is bound to that Project's unit (R1).
import type { DiffFile, GateState, Issue, PrCheck, PrDiffView, PrVerdict } from "@harnessd/shared";
import type { PartPrPosts } from "../coordinator/loop.ts";
import { gateState, protectedFiles, queuedQaApproval } from "../coordinator/merge.ts";
import type { EffectiveScope } from "../coordinator/scope-labels.ts";
import type { GitHub, PullRequestStatus, PullRequestView } from "../github/client.ts";
import { diffFilesFromList, isDiffTooLarge, parseDiff } from "../github/diff.ts";
import { maskEnvSecrets } from "../status/status.ts";
import { type TaskSource, TaskSourceError } from "../tasks/source.ts";
import { branchName } from "../worktrees/index.ts";
import { parseIssueKey, withLinearErrors } from "./board-writer.ts";
import { HttpError, type Route } from "./router.ts";

/** The Linear calls the route makes; a TaskSource satisfies it. */
export type PrDiffLinear = Pick<TaskSource, "getIssue">;

export interface PrDiffDeps {
  /** The selected Project's GitHub client; undefined when no loop runs. */
  github: () => GitHub | undefined;
  /** The selected Project's task source; undefined in setup. */
  linear: () => PrDiffLinear | undefined;
  /** Reads the part through the Project's membership check (R1). */
  readIssue?: (key: string) => Promise<Issue>;
  /** The selected Project's shipped PR url per part id (MET-307). */
  shipped: () => Record<string, string>;
  /** The part's review, QA and pending post records, from the selected Project (R5). */
  partPosts: (partId: string, prUrl?: string) => PartPrPosts;
  /** The part's D-084 scope through the loop's parent lookup (R4). */
  partScope: (part: Issue) => Promise<EffectiveScope | undefined>;
  /** `merge.protected_paths` of the selected Project. */
  protectedPaths: () => readonly string[];
  /** The daemon's env, so a diagnostic masks its secrets (R9). */
  env?: NodeJS.ProcessEnv;
  /** Parsed diffs kept per PR number and verified head. Default 64 PR heads. */
  cacheSize?: number;
}

interface CachedDiff {
  files: DiffFile[];
  tooLarge: boolean;
  /** Set when the full changed-file list could not be read (R3). */
  unverified?: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A gh failure as the route shows it: one line, the daemon's env secrets masked (R9), then
 * token-shaped text redacted. GitHub's own message is kept, so the owner can tell a login
 * problem from a timeout.
 */
export function maskedGitHubError(text: string, env: NodeJS.ProcessEnv = process.env): string {
  // Mask first: the configured value may contain repeated spaces or tabs that oneLine would
  // normalize, so collapsing first could leave a partial credential exposed (R2).
  return oneLine(maskEnvSecrets(text, { ...process.env, ...env }))
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, "[redacted]")
    .trim()
    .slice(0, 300);
}

/** The PR number in a `https://github.com/o/r/pull/41` url, or undefined. */
export function prNumberFromUrl(url: string): number | undefined {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
  if (match?.[1] === undefined) return undefined;
  const number = Number(match[1]);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function verdictOf(
  required: boolean,
  posting: { head?: string } | undefined,
  recorded: { sha: string; verdict: "approved" | "changes_requested" } | undefined,
  prHead: string | null,
): PrVerdict {
  if (!required) return { verdict: "not_required", head: null, current: false };
  if (posting !== undefined) {
    const head = posting.head ?? null;
    return { verdict: "posting", head, current: head !== null && head === prHead };
  }
  if (recorded === undefined) return { verdict: "none", head: null, current: false };
  return {
    verdict: recorded.verdict,
    head: recorded.sha,
    current: prHead !== null && recorded.sha === prHead,
  };
}

/** The empty view of a part with no shipped record and no PR on its branch. */
function noPrView(scope: EffectiveScope | undefined, posts: PartPrPosts): PrDiffView {
  return {
    pr: null,
    files: [],
    tooLarge: false,
    checks: [],
    review: verdictOf(
      scope === undefined || scope.review === "yes",
      posts.reviewPosting,
      posts.review,
      null,
    ),
    qa: verdictOf(scope === undefined || scope.qa !== "none", posts.qaPosting, posts.qa, null),
    gate: {
      state: "waiting_ci",
      reason: "No PR yet: the builder has not shipped this part.",
    },
  };
}

/** One stable read of a PR: its status, file metadata and diff, all at one verified head. */
interface StableRead {
  status: PullRequestStatus;
  view: PullRequestView;
  diff: CachedDiff;
  head: string;
}

/** Builds the read behind `GET /api/issues/<key>/pr`; the route below wraps it. */
export function createPrDiffReader(deps: PrDiffDeps): (key: string) => Promise<PrDiffView> {
  const cacheSize = deps.cacheSize ?? 64;
  const diffs = new Map<string, CachedDiff>();

  function remember(key: string, value: CachedDiff): void {
    diffs.delete(key);
    diffs.set(key, value);
    while (diffs.size > cacheSize) {
      const oldest = diffs.keys().next().value;
      if (oldest === undefined) break;
      diffs.delete(oldest);
    }
  }

  /** The part's PR: its shipped record first, then the branch in any state (R6). */
  async function findPrNumber(github: GitHub, part: Issue): Promise<number | undefined> {
    const shippedUrl = deps.shipped()[part.id];
    if (shippedUrl !== undefined) {
      const number = prNumberFromUrl(shippedUrl);
      if (number !== undefined) return number;
    }
    const branch = branchName(part.key, part.title);
    const open = await github.findPrByHead(branch);
    if (open !== undefined) return open.number;
    if (github.findPrByHeadAll === undefined) return undefined;
    return (await github.findPrByHeadAll(branch))?.number;
  }

  /**
   * The diff at a stable head. A push between the status, file-list and patch reads never
   * pairs one head's approvals with another head's hunks, and only a verified head is cached
   * (R2). The read retries once, then the route answers a `pr_changed` error.
   */
  async function readStable(
    github: GitHub,
    prView: GitHub["prView"],
    number: number,
  ): Promise<StableRead> {
    if (prView === undefined) {
      throw new HttpError(502, "github_error", "gh pr view is unavailable.");
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = await github.prStatus(number);
      const head = status.headRefOid;
      const view = await prView(number);
      if (view.headRefOid !== head) continue;

      const cacheKey = `${number}:${head}`;
      let diff = diffs.get(cacheKey);
      if (diff === undefined) {
        try {
          diff = { files: parseDiff(await github.prDiff(number), view.files), tooLarge: false };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (!isDiffTooLarge(detail)) throw error;
          // The PR view stops at 100 files; reuse the gate's paginated read so a protected
          // path later in the list still counts (R3).
          try {
            const all = await github.prFiles(number);
            diff = {
              files: diffFilesFromList(all),
              tooLarge: true,
              ...(all.length < status.changedFiles
                ? {
                    unverified: `GitHub listed ${all.length} of ${status.changedFiles} changed files, so the protected paths could not be checked.`,
                  }
                : {}),
            };
          } catch {
            diff = {
              files: diffFilesFromList(view.files),
              tooLarge: true,
              unverified:
                "Could not read the full changed-file list, so the protected paths could not be checked.",
            };
          }
        }
      }

      const after = await github.prStatus(number);
      if (after.headRefOid !== head) continue;
      // An incomplete file list is not cached, so the next request at this head retries the
      // paginated read and can recover once GitHub answers fully (R3).
      if (diff.unverified === undefined) remember(cacheKey, diff);
      return { status: after, view, diff, head };
    }
    throw new HttpError(
      409,
      "pr_changed",
      "The PR changed while it was being read. Reload the view.",
    );
  }

  async function read(key: string): Promise<PrDiffView> {
    const github = deps.github();
    const linear = deps.linear();
    if (github === undefined || linear === undefined) {
      throw new HttpError(
        409,
        "setup_incomplete",
        "The loop has not started. Finish setup in Settings.",
      );
    }

    const part = await withLinearErrors(() =>
      deps.readIssue === undefined ? linear.getIssue(key) : deps.readIssue(key),
    );
    let scope: EffectiveScope | undefined;
    try {
      scope = await deps.partScope(part);
    } catch {
      scope = undefined;
    }

    const number = await findPrNumber(github, part);
    if (number === undefined) return noPrView(scope, deps.partPosts(part.id));

    const prView = github.prView;
    const stable = await readStable(github, prView, number);
    const { status, view, diff, head } = stable;

    const checks: PrCheck[] = status.checks.map((check) => ({
      name: check.name,
      state: check.state,
      detail: check.detail,
      ...(check.url === undefined ? {} : { url: check.url }),
    }));
    const posts = deps.partPosts(part.id, view.url);
    const reviewRequired = scope === undefined || scope.review === "yes";
    const qaRequired = scope === undefined || scope.qa !== "none";
    const review = verdictOf(reviewRequired, posts.reviewPosting, posts.review, head);
    const qa = verdictOf(qaRequired, posts.qaPosting, posts.qa, head);

    let unsentThreads = false;
    if (status.mergeable !== "CONFLICTING" && github.openReviewThreads !== undefined) {
      try {
        const threads = await github.openReviewThreads(number);
        const sent = new Set(posts.sentThreads);
        unsentThreads = threads.some((thread) => !sent.has(thread.id));
      } catch {
        // The loop logs the failure and goes on with no threads; mirror it here.
      }
    }

    const touched = protectedFiles(
      diff.files.map((file) => file.path),
      [...deps.protectedPaths()],
    );
    const queued = posts.queued;
    const qaApproval =
      queued === undefined || queued.closedAt !== undefined || queued.mergedAt !== undefined
        ? undefined
        : queuedQaApproval(queued.qaId, queued.sha);
    let gate: GateState = gateState({
      state: status.state,
      head,
      checks: status.checks,
      mergeable: status.mergeable,
      ...(status.mergeState === undefined ? {} : { mergeStateStatus: status.mergeState }),
      ...(posts.review === undefined ? {} : { review: posts.review }),
      reviewRequired,
      ...(qaApproval === undefined ? {} : { qa: qaApproval }),
      qaRequired,
      qaSettling: posts.settling,
      ...(queued?.needsHuman === undefined ? {} : { needsHuman: queued.needsHuman }),
      unsentThreads,
      protectedFiles: touched,
    });
    if (gate.state === "ready" && diff.unverified !== undefined) {
      gate = { state: "waiting_ci", reason: diff.unverified };
    }
    if (gate.state === "ready" && scope === undefined) {
      gate = {
        state: "waiting_review",
        reason: "Review and QA scope is unknown: the part's parent could not be read.",
      };
    }

    return {
      pr: { number, url: view.url, state: view.state, head, base: view.baseRefName },
      files: diff.files,
      tooLarge: diff.tooLarge,
      checks,
      review,
      qa,
      gate,
    };
  }

  return async (key) => {
    try {
      return await read(key);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof TaskSourceError) {
        throw error.code === "not_found"
          ? new HttpError(404, "not_found", error.message)
          : new HttpError(502, "linear_error", error.message);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new HttpError(502, "github_error", maskedGitHubError(detail, deps.env));
    }
  };
}

/** `GET /api/issues/<key>/pr`; the Project form is added by `projectRoutes` (D-091). */
export function prDiffRoutes(deps: PrDiffDeps): Route[] {
  const reader = createPrDiffReader(deps);
  return [
    {
      method: "GET",
      path: "/api/issues/:key/pr",
      handler: ({ params }) => reader(parseIssueKey(params)),
    },
  ];
}
