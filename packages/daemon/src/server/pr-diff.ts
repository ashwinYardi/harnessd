// GET /api/issues/<key>/pr and its Project form (MET-472, D-002, D-013, D-091).
// The part's PR comes from loop.json's shipped record, else from the open PR on the part
// branch. The diff and its file counts come only through `gh`; the same gateState the loop
// uses names the merge wait, so the view and the loop cannot disagree.
import { createHash } from "node:crypto";
import type {
  BoardSnapshot,
  DiffFile,
  GateState,
  Issue,
  PrCheck,
  PrDiffView,
  PrVerdict,
} from "@harnessd/shared";
import type {
  MergePartResult,
  OwnerFindingInput,
  OwnerFindingResult,
  PartPrPosts,
} from "../coordinator/loop.ts";
import { gateState, protectedFiles } from "../coordinator/merge.ts";
import { type EffectiveScope, effectiveScope } from "../coordinator/scope-labels.ts";
import type { GitHub, PullRequest, PullRequestStatus } from "../github/client.ts";
import { diffFilesFromList, isDiffTooLarge, parseDiff } from "../github/diff.ts";
import { maskEnvSecrets } from "../status/status.ts";
import { type TaskSource, TaskSourceError } from "../tasks/source.ts";
import { branchName } from "../worktrees/index.ts";
import { parseIssueKey, withLinearErrors } from "./board-writer.ts";
import { type BodySpec, parseBody } from "./body.ts";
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
  /** The running loop: owner findings and the serialized merge path (MET-473). */
  loop?: () => PrDiffLoop | undefined;
  /** One log line per successful write. */
  log?: (line: string) => void;
  /** Parsed diffs kept per PR number and head. Default 64 PR heads. */
  cacheSize?: number;
  now?: () => Date;
  /** Write idempotency lifetime and bound (D-073). */
  ttlMs?: number;
  maxEntries?: number;
  env?: NodeJS.ProcessEnv;
}

/** The loop calls the write routes make (MET-473). */
export interface PrDiffLoop {
  ownerFinding(input: OwnerFindingInput): Promise<OwnerFindingResult>;
  mergePart(input: { key: string; head: string }): Promise<MergePartResult>;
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

/** A write idempotency key's lifetime and the most answers kept (D-073). */
export const PR_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
export const PR_IDEMPOTENCY_MAX_ENTRIES = 1_000;

export type CommentSide = "LEFT" | "RIGHT";

/** POST /api/issues/<key>/pr/comments (MET-473). */
export interface PrCommentBody {
  head: string;
  path: string;
  line: number;
  side: CommentSide;
  body: string;
  idempotencyKey: string;
}

/** POST /api/issues/<key>/pr/merge (MET-473). */
export interface PrMergeBody {
  head: string;
  idempotencyKey: string;
}

/** The answer of a posted owner comment. */
export interface PrCommentAnswer {
  comment: { id: number; url: string };
  finding: OwnerFindingResult["finding"];
  sentBack: boolean;
}

/** The answer of a ready merge. */
export interface PrMergeAnswer {
  merged: true;
  pr: { number: number; url: string };
  head: string;
}

const COMMENT_BODY: BodySpec = {
  head: { type: "string", required: true, nonEmpty: true, max: 128 },
  path: { type: "string", required: true, nonEmpty: true, max: 4_096 },
  line: { type: "integer", required: true, min: 1, max: 1_000_000 },
  side: { type: "string", required: true, nonEmpty: true, max: 8 },
  body: { type: "string", required: true, min: 1, max: 65_535 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

const MERGE_BODY: BodySpec = {
  head: { type: "string", required: true, nonEmpty: true, max: 128 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

export function parsePrCommentBody(body: unknown): PrCommentBody {
  const value = parseBody(body, COMMENT_BODY);
  const side = value.side as string;
  if (side !== "LEFT" && side !== "RIGHT") {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      side: "Use LEFT or RIGHT.",
    });
  }
  return {
    head: value.head as string,
    path: value.path as string,
    line: value.line as number,
    side,
    body: value.body as string,
    idempotencyKey: value.idempotencyKey as string,
  };
}

export function parsePrMergeBody(body: unknown): PrMergeBody {
  const value = parseBody(body, MERGE_BODY);
  return { head: value.head as string, idempotencyKey: value.idempotencyKey as string };
}

/**
 * True when `line` appears in a hunk of `path` on the given side, so GitHub takes the review
 * comment there (MET-473). The parser is the read route's own (MET-472).
 */
export function lineInDiff(
  files: readonly DiffFile[],
  path: string,
  side: CommentSide,
  line: number,
): boolean {
  for (const file of files) {
    const filePath = side === "LEFT" ? (file.oldPath ?? file.path) : file.path;
    if (filePath !== path) continue;
    for (const hunk of file.hunks) {
      for (const entry of hunk.lines) {
        if (side === "LEFT" ? entry.oldLine === line : entry.newLine === line) return true;
      }
    }
  }
  return false;
}

function bodyHash(input: object): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

interface SavedAnswer {
  hash: string;
  answer: unknown;
  expiresAt: number;
}

interface WriteContext {
  github: GitHub;
  linear: PrDiffLinear;
  loop: PrDiffLoop;
}

/** The two owner write routes, with the D-073 idempotency rule (MET-473). */
function createPrDiffWriter(deps: PrDiffDeps): {
  comment(key: string, input: PrCommentBody): Promise<PrCommentAnswer>;
  merge(key: string, input: PrMergeBody): Promise<PrMergeAnswer>;
} {
  const now = deps.now ?? (() => new Date());
  const ttlMs = deps.ttlMs ?? PR_IDEMPOTENCY_TTL_MS;
  const maxEntries = deps.maxEntries ?? PR_IDEMPOTENCY_MAX_ENTRIES;
  const env = deps.env ?? process.env;
  const log = deps.log ?? (() => {});
  const saved = new Map<string, SavedAnswer>();
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function repeat(route: string, key: string, hash: string): SavedAnswer | undefined {
    const entry = saved.get(`${route}:${key}`);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now().getTime()) {
      saved.delete(`${route}:${key}`);
      return undefined;
    }
    if (entry.hash !== hash) {
      throw new HttpError(
        409,
        "idempotency_conflict",
        "This idempotency key was already used with a different body.",
      );
    }
    return entry;
  }

  function save(route: string, key: string, hash: string, answer: unknown): void {
    const at = now().getTime();
    saved.set(`${route}:${key}`, { hash, answer, expiresAt: at + ttlMs });
    for (const [stored, entry] of saved) {
      if (entry.expiresAt <= at) saved.delete(stored);
    }
    while (saved.size > maxEntries) {
      const oldest = saved.keys().next().value;
      if (oldest === undefined) break;
      saved.delete(oldest);
    }
  }

  function context(): WriteContext {
    const github = deps.github();
    const linear = deps.linear();
    const loop = deps.loop?.();
    if (github === undefined || linear === undefined || loop === undefined) {
      throw new HttpError(
        409,
        "setup_incomplete",
        "The loop has not started. Finish setup in Settings.",
      );
    }
    return { github, linear, loop };
  }

  function githubError(error: unknown): HttpError {
    const text = maskEnvSecrets(
      oneLine(error instanceof Error ? error.message : String(error)),
      env,
    );
    return new HttpError(502, "github_error", text.slice(0, 300) || "GitHub failed.");
  }

  /** An open PR first, then a closed or merged one for the `pr_closed` answer. */
  async function findPr(github: GitHub, key: string): Promise<PullRequest | undefined> {
    const open = await github.findPrForIssue(key);
    if (open !== undefined) return open;
    if (github.findPrForIssueAnyState === undefined) return undefined;
    return github.findPrForIssueAnyState(key);
  }

  async function postComment(
    key: string,
    input: PrCommentBody,
    write: WriteContext,
  ): Promise<PrCommentAnswer> {
    let part: Issue;
    try {
      part = await write.linear.getIssue(key);
    } catch (error) {
      if (error instanceof TaskSourceError && error.code === "not_found") {
        throw new HttpError(404, "not_found", `Linear has no issue ${key}.`);
      }
      throw new HttpError(
        502,
        "linear_error",
        oneLine(error instanceof Error ? error.message : String(error)),
      );
    }
    let pr: PullRequest | undefined;
    let status: PullRequestStatus;
    try {
      pr = await findPr(write.github, key);
      if (pr === undefined) throw new HttpError(404, "not_found", `GitHub has no PR for ${key}.`);
      status = await write.github.prStatus(pr.number);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw githubError(error);
    }
    if (status.state !== "OPEN") throw new HttpError(409, "pr_closed", "The PR is closed.");
    if (status.headRefOid !== input.head) {
      throw new HttpError(409, "stale_head", "The PR head moved. Reload the diff and try again.");
    }
    let files: DiffFile[];
    try {
      files = parseDiff(await write.github.prDiff(pr.number));
    } catch (error) {
      throw githubError(error);
    }
    if (!lineInDiff(files, input.path, input.side, input.line)) {
      throw new HttpError(400, "invalid_body", "the request body is invalid", {
        line: `Line ${input.line} is not inside a diff hunk of ${input.path} on ${input.side}.`,
      });
    }
    if (write.github.postPrLineComment === undefined) {
      throw new HttpError(502, "github_error", "This GitHub client cannot post a PR comment.");
    }
    let posted: { id: number; url: string };
    try {
      posted = await write.github.postPrLineComment(pr.number, {
        commitId: input.head,
        path: input.path,
        line: input.line,
        side: input.side,
        body: input.body,
      });
    } catch (error) {
      throw githubError(error);
    }
    let threadId = String(posted.id);
    if (write.github.openReviewThreads !== undefined) {
      try {
        const threads = await write.github.openReviewThreads(pr.number);
        const found = threads.find(
          (thread) =>
            thread.path === input.path &&
            thread.line === input.line &&
            oneLine(thread.body) === oneLine(input.body),
        );
        if (found !== undefined) threadId = found.id;
      } catch {
        // The comment is posted; the id is only for the D-069 skip. Keep the comment id.
      }
    }
    const result = await write.loop.ownerFinding({
      partId: part.id,
      key,
      prUrl: pr.url,
      path: input.path,
      line: input.line,
      body: input.body,
      head: input.head,
      commentId: String(posted.id),
      threadId,
      partState: part.state,
    });
    log(`${key}: owner comment on ${input.path}:${input.line}`);
    return {
      comment: { id: posted.id, url: posted.url },
      finding: result.finding,
      sentBack: result.sentBack,
    };
  }

  async function merge(key: string, input: PrMergeBody, loop: PrDiffLoop): Promise<PrMergeAnswer> {
    const result = await loop.mergePart({ key, head: input.head });
    if (result.kind === "merged") {
      log(`${key}: merged PR #${result.number} by the owner`);
      return { merged: true, pr: { number: result.number, url: result.url }, head: result.head };
    }
    if (result.kind === "stale_head") {
      throw new HttpError(409, "stale_head", "The PR head moved. Reload the diff and try again.");
    }
    if (result.kind === "busy") {
      throw new HttpError(409, "busy", `${key}'s merge is already running.`);
    }
    if (result.kind === "no_pr") {
      throw new HttpError(404, "not_found", `GitHub has no PR for ${key}.`);
    }
    throw new HttpError(409, "gate_closed", result.reason);
  }

  return {
    comment(key, input) {
      const route = `pr-comment:${key}`;
      const hash = bodyHash(input);
      return enqueue(async () => {
        const previous = repeat(route, input.idempotencyKey, hash);
        if (previous !== undefined) return previous.answer as PrCommentAnswer;
        const answer = await postComment(key, input, context());
        save(route, input.idempotencyKey, hash, answer);
        return answer;
      });
    },
    merge(key, input) {
      const route = `pr-merge:${key}`;
      const hash = bodyHash(input);
      return enqueue(async () => {
        const previous = repeat(route, input.idempotencyKey, hash);
        if (previous !== undefined) return previous.answer as PrMergeAnswer;
        const loop = context().loop;
        const answer = await merge(key, input, loop);
        save(route, input.idempotencyKey, hash, answer);
        return answer;
      });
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

/** `GET /api/issues/<key>/pr`, its owner line comment and its gated merge (MET-472, MET-473). */
export function prDiffRoutes(deps: PrDiffDeps): Route[] {
  const reader = createPrDiffReader(deps);
  const writer = createPrDiffWriter(deps);
  return [
    {
      method: "GET",
      path: "/api/issues/:key/pr",
      handler: ({ params }) => reader(parseIssueKey(params)),
    },
    {
      method: "POST",
      path: "/api/issues/:key/pr/comments",
      handler: ({ body, params }) =>
        writer.comment(parseIssueKey(params), parsePrCommentBody(body)),
    },
    {
      method: "POST",
      path: "/api/issues/:key/pr/merge",
      handler: ({ body, params }) => writer.merge(parseIssueKey(params), parsePrMergeBody(body)),
    },
  ];
}
