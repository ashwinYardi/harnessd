// GET /api/issues/<key>/pr and its Project form (MET-472, D-002, D-013, D-091).
// The part's PR comes from loop.json's shipped record, else from the open PR on the part
// branch. The diff and its file counts come only through `gh`; the same gateState the loop
// uses names the merge wait, so the view and the loop cannot disagree.
import type {
  BoardSnapshot,
  DiffFile,
  GateState,
  Issue,
  PrCheck,
  PrDiffView,
  PrVerdict,
} from "@harnessd/shared";
import type { PartPrPosts } from "../coordinator/loop.ts";
import { gateState, protectedFiles } from "../coordinator/merge.ts";
import { type EffectiveScope, effectiveScope } from "../coordinator/scope-labels.ts";
import type { GitHub } from "../github/client.ts";
import { diffFilesFromList, isDiffTooLarge, parseDiff } from "../github/diff.ts";
import { type TaskSource, TaskSourceError } from "../tasks/source.ts";
import { branchName } from "../worktrees/index.ts";
import { parseIssueKey, withLinearErrors } from "./board-writer.ts";
import { HttpError, type Route } from "./router.ts";

/** The Linear calls the route makes; a TaskSource satisfies it. */
export type PrDiffLinear = Pick<TaskSource, "getIssue">;

export interface PrDiffDeps {
  /** The running Project's GitHub client; undefined when no loop runs. */
  github: () => GitHub | undefined;
  /** The running Project's task source; undefined in setup. */
  linear: () => PrDiffLinear | undefined;
  /** The loop's shipped PR url per part id (MET-307). */
  shipped: () => Record<string, string>;
  /** The part's review, QA and pending post records (MET-472). */
  partPosts: (partId: string) => PartPrPosts;
  /** `merge.protected_paths` of the running Project. */
  protectedPaths: () => readonly string[];
  /** The board cache, for the part's parent labels (D-084). */
  board?: () => BoardSnapshot | undefined;
  /** Parsed diffs kept per PR number and head. Default 64 PR heads. */
  cacheSize?: number;
}

interface CachedDiff {
  files: DiffFile[];
  tooLarge: boolean;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A gh failure as the route shows it: one line, with token-shaped text redacted. GitHub's
 * own message is kept, so the owner can tell a login problem from a timeout.
 */
export function maskedGitHubError(text: string): string {
  return oneLine(text)
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, "[redacted]")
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

/** The empty view of a part with no shipped record and no open PR. */
function noPrView(scope: EffectiveScope, posts: PartPrPosts): PrDiffView {
  return {
    pr: null,
    files: [],
    tooLarge: false,
    checks: [],
    review: verdictOf(scope.review === "yes", posts.reviewPosting, posts.review, null),
    qa: verdictOf(scope.qa !== "none", posts.qaPosting, posts.qa, null),
    gate: {
      state: "waiting_ci",
      reason: "No PR yet: the builder has not shipped this part.",
    },
  };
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

  /** The part's review and QA scope: its body, its parent's labels and protected paths. */
  async function scopeOf(part: Issue, linear: PrDiffLinear): Promise<EffectiveScope> {
    let labels: readonly string[] = [];
    const parentKey = deps
      .board?.()
      ?.issues.find((issue) => issue.id === part.id || issue.key === part.key)?.parentKey;
    if (parentKey !== undefined) {
      try {
        labels = (await linear.getIssue(parentKey)).labels;
      } catch {
        // A parent read failure leaves the plan's own scope; the gate names its wait.
      }
    }
    return effectiveScope({
      body: part.description,
      labels,
      protectedPaths: deps.protectedPaths(),
    });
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

    const part = await withLinearErrors(() => linear.getIssue(key));
    const scope = await scopeOf(part, linear);

    let number: number | undefined;
    const shippedUrl = deps.shipped()[part.id];
    if (shippedUrl !== undefined) number = prNumberFromUrl(shippedUrl);
    if (number === undefined) {
      const pr = await github.findPrByHead(branchName(part.key, part.title));
      number = pr?.number;
    }
    if (number === undefined) return noPrView(scope, deps.partPosts(part.id));

    const prView = github.prView;
    if (prView === undefined) {
      throw new HttpError(502, "github_error", "gh pr view is unavailable.");
    }
    const [status, view] = await Promise.all([github.prStatus(number), prView(number)]);
    const head = status.headRefOid;

    const cacheKey = `${number}:${head}`;
    let cached = diffs.get(cacheKey);
    if (cached === undefined) {
      try {
        cached = {
          files: parseDiff(await github.prDiff(number), view.files),
          tooLarge: false,
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!isDiffTooLarge(detail)) throw error;
        cached = { files: diffFilesFromList(view.files), tooLarge: true };
      }
      remember(cacheKey, cached);
    }

    const checks: PrCheck[] = status.checks.map((check) => ({
      name: check.name,
      state: check.state,
      detail: check.detail,
      ...(check.url === undefined ? {} : { url: check.url }),
    }));
    const posts = deps.partPosts(part.id);
    const review = verdictOf(scope.review === "yes", posts.reviewPosting, posts.review, head);
    const qa = verdictOf(scope.qa !== "none", posts.qaPosting, posts.qa, head);
    const touched = protectedFiles(
      cached.files.map((file) => file.path),
      [...deps.protectedPaths()],
    );
    const gate: GateState = gateState({
      state: status.state,
      head,
      checks: status.checks,
      mergeable: status.mergeable,
      ...(status.mergeState === undefined ? {} : { mergeStateStatus: status.mergeState }),
      ...(posts.review === undefined ? {} : { review: posts.review }),
      reviewRequired: scope.review === "yes",
      ...(posts.qa === undefined ? {} : { qa: posts.qa }),
      qaRequired: scope.qa !== "none",
      protectedFiles: touched,
    });

    return {
      pr: { number, url: view.url, state: view.state, head, base: view.baseRefName },
      files: cached.files,
      tooLarge: cached.tooLarge,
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
      throw new HttpError(502, "github_error", maskedGitHubError(detail));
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
