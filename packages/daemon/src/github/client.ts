// GitHub through the `gh` CLI only (D-002): no SDK and no REST client in-process.
// Auth is whatever `gh` uses (GH_TOKEN, GITHUB_TOKEN or `gh auth login`); harnessd never
// reads or stores a token. See docs/LOOP.md.
import { spawn } from "node:child_process";
import { isRecord, type MergeMethod } from "@harnessd/shared";

/** An open pull request, as `gh pr list --json` reports it. */
export interface PullRequest {
  number: number;
  title: string;
  url: string;
  /** The PR's branch. */
  headRefName: string;
  /** The commit at the head of the PR's branch. */
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  isCrossRepository?: true;
}

export interface PullRequestFile {
  path: string;
  additions: number;
  deletions: number;
  /** GitHub's change kind, when `gh pr view --json files` reports one (MET-472). */
  status?: "added" | "removed" | "modified" | "renamed";
}

/** The PR fields the diff view reads: state, base, head and the changed files (MET-472). */
export interface PullRequestView {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefOid: string;
  baseRefName: string;
  files: PullRequestFile[];
}

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export interface ReviewInput {
  event: ReviewEvent;
  /** Markdown. */
  body: string;
  /** The commit the review is about, so a later push is not approved by accident. */
  commitId?: string;
}

/** One CI check on a PR's head: a check run or a commit status. */
export interface PullRequestCheck {
  name: string;
  state: "pass" | "pending" | "fail";
  /** GitHub's word for it: SUCCESS, IN_PROGRESS, FAILURE, … */
  detail: string;
  url?: string;
}

/** What the merge gate reads about a PR, from one `gh pr view --json` call. */
export interface PullRequestStatus {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefOid: string;
  /** MERGEABLE, CONFLICTING or UNKNOWN (GitHub is still computing it). */
  mergeable: string;
  /** The head commit's checks, one per name (the latest run wins). */
  checks: PullRequestCheck[];
  files: PullRequestFile[];
  /** How many files the PR changes; `files` may list fewer on a very large PR. */
  changedFiles: number;
  /** GitHub's merge state: BEHIND, CLEAN, DIRTY, BLOCKED, … Unset when gh did not say. */
  mergeState?: string;
  /** Check names whose earlier run failed and whose latest run passed: flaky (D-069). */
  flaky?: string[];
}

/** One open review thread on a PR: not resolved and not outdated (D-069). */
export interface ReviewThread {
  id: string;
  path: string;
  line?: number;
  /** The first comment's text. */
  body: string;
}

export interface MergeInput {
  method: MergeMethod;
  /** GitHub refuses the merge if the head moved past this commit. */
  matchHeadCommit: string;
}

/** One owner line comment on a PR diff (MET-473). */
export interface PrLineCommentInput {
  /** The PR head the comment is about. */
  commitId: string;
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
}

/** A posted PR review comment: its GitHub id and html url. */
export interface PostedPrComment {
  id: number;
  url: string;
}

export interface CreatePrInput {
  /** The default branch the PR targets. */
  base: string;
  /** The branch the run pushed. */
  head: string;
  /** `<KEY>: <title>`. */
  title: string;
  /** Markdown, sent on stdin through `--body-file -`. */
  body: string;
}

/** The GitHub calls harnessd makes. `createGhCli` implements it; tests use a fake. */
export interface GitHub {
  /** The repo's default branch, such as `main`. Used to check harnessd's own install clone. */
  defaultBranch(): Promise<string>;
  /** An open PR on this exact head branch, if any. */
  findPrByHead(branch: string): Promise<PullRequest | undefined>;
  /** The newest open PR whose title carries the issue key ("MET-41"), if any. */
  findPrForIssue(issueKey: string): Promise<PullRequest | undefined>;
  /**
   * The newest PR whose title carries the issue key, open, closed or merged (MET-473).
   * Optional: an older client answers only open PRs through `findPrForIssue`.
   */
  findPrForIssueAnyState?(issueKey: string): Promise<PullRequest | undefined>;
  /** Posts one line comment on a PR diff and returns its id and url (MET-473, D-002). */
  postPrLineComment?(number: number, input: PrLineCommentInput): Promise<PostedPrComment>;
  /** Opens a PR for a pushed branch and returns its URL. */
  createPr(input: CreatePrInput): Promise<string>;
  /** Files the PR changes, for the QA prompt's diff summary. */
  prFiles(number: number): Promise<PullRequestFile[]>;
  /** The PR's unified diff (`gh pr diff`), for the QA prompt and the diff view. */
  prDiff(number: number): Promise<string>;
  /**
   * State, base, head and changed files with their status, for the diff view (MET-472).
   * Optional so an older fake without it still satisfies `GitHub`.
   */
  prView?(number: number): Promise<PullRequestView>;
  /** Posts one review and returns its URL. */
  postReview(number: number, review: ReviewInput): Promise<string>;
  /** State, head, mergeability, CI checks and changed files, for the merge gate. */
  prStatus(number: number): Promise<PullRequestStatus>;
  /** Merges the PR at exactly `matchHeadCommit`. */
  mergePr(number: number, input: MergeInput): Promise<void>;
  /** Adds a label to the PR, creating the label in the repo when it does not exist yet. */
  addLabel(number: number, label: string): Promise<void>;
  /** Posts one plain PR comment, such as the scope check note on a send-back (MET-289). */
  commentPr(number: number, body: string): Promise<void>;
  /** Merges the base into a PR branch that is only behind it (`gh pr update-branch`, D-069). */
  updateBranch?(number: number): Promise<void>;
  /** Reruns the failed jobs of one Actions run (`gh run rerun --failed`, D-069). */
  rerunFailed?(runId: string): Promise<void>;
  /** The PR's review threads that are neither resolved nor outdated (D-069). */
  openReviewThreads?(number: number): Promise<ReviewThread[]>;
}

export class GitHubError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitHubError";
  }
}

export interface GhCliOptions {
  /** A checkout of the repo; `gh` infers owner and name from its remote. */
  cwd: string;
  /** The `gh` binary. Default $HARNESSD_GH_BIN, then `gh` on PATH. */
  bin?: string;
  /** Environment for `gh`. Default process.env (where GH_TOKEN, if any, lives). */
  env?: NodeJS.ProcessEnv;
  /** Per-call timeout. Default 60 s. */
  timeoutMs?: number;
}

const PR_FIELDS = "number,title,url,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository";

/** One JSON object per file, so `gh api --paginate` output stays readable line by line. */
const PR_FILES_JQ = ".[] | {path: .filename, additions, deletions}";

type Obj = Record<string, unknown>;

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new GitHubError(`gh ${what}: output is not JSON: ${(error as Error).message}`);
  }
}

function field<T>(raw: Obj, key: string, type: "string" | "number" | "boolean", what: string): T {
  const value = raw[key];
  if (typeof value !== type) throw new GitHubError(`gh ${what}: ${key}: expected a ${type}`);
  return value as T;
}

/** Parses `gh pr list --json <PR_FIELDS>`. */
export function parsePullRequests(text: string): PullRequest[] {
  const value = parseJson(text, "pr list");
  if (!Array.isArray(value)) throw new GitHubError("gh pr list: expected a JSON array");
  return value.map((raw, i) => {
    const what = `pr list[${i}]`;
    if (!isRecord(raw)) throw new GitHubError(`gh ${what}: expected an object`);
    return {
      number: field<number>(raw, "number", "number", what),
      title: field<string>(raw, "title", "string", what),
      url: field<string>(raw, "url", "string", what),
      headRefName: field<string>(raw, "headRefName", "string", what),
      headRefOid: field<string>(raw, "headRefOid", "string", what),
      baseRefName: field<string>(raw, "baseRefName", "string", what),
      isDraft: raw.isDraft === true,
      ...(raw.isCrossRepository === true ? { isCrossRepository: true } : {}),
    };
  });
}

/** GitHub's change kind as the diff view names it; `deleted` and `copied` map to ours. */
function fileStatus(value: unknown): PullRequestFile["status"] {
  if (typeof value !== "string") return undefined;
  const status = value.toLowerCase();
  if (status === "added" || status === "copied") return "added";
  if (status === "removed" || status === "deleted") return "removed";
  if (status === "renamed") return "renamed";
  return "modified";
}

function parseFiles(value: unknown, what: string): PullRequestFile[] {
  if (!Array.isArray(value)) throw new GitHubError(`gh ${what}: expected a files array`);
  return value.map((raw, i) => {
    const name = `${what} files[${i}]`;
    if (!isRecord(raw)) throw new GitHubError(`gh ${name}: expected an object`);
    const file: PullRequestFile = {
      path: field<string>(raw, "path", "string", name),
      additions: field<number>(raw, "additions", "number", name),
      deletions: field<number>(raw, "deletions", "number", name),
    };
    const status = fileStatus(raw.status ?? raw.changeType);
    if (status !== undefined) file.status = status;
    return file;
  });
}

/** Parses `gh pr view <n> --json files`. */
export function parsePullRequestFiles(text: string): PullRequestFile[] {
  const value = parseJson(text, "pr view");
  if (!isRecord(value)) throw new GitHubError("gh pr view: expected an object with a files array");
  return parseFiles(value.files, "pr view");
}

/** Parses `gh pr view <n> --json files,headRefOid,state,baseRefName,url` (MET-472). */
export function parsePullRequestView(text: string, number: number): PullRequestView {
  const value = parseJson(text, "pr view");
  const what = "pr view";
  if (!isRecord(value)) throw new GitHubError(`gh ${what}: expected an object`);
  const state = field<string>(value, "state", "string", what);
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") {
    throw new GitHubError(`gh ${what}: state: unexpected ${JSON.stringify(state)}`);
  }
  return {
    number,
    url: field<string>(value, "url", "string", what),
    state,
    headRefOid: field<string>(value, "headRefOid", "string", what),
    baseRefName: field<string>(value, "baseRefName", "string", what),
    files: parseFiles(value.files ?? [], what),
  };
}

/**
 * Parses the line-delimited JSON from `gh api --paginate ... --jq`: one changed file per
 * line, as `{path: .filename, additions, deletions}`.
 */
export function parsePagedPullRequestFiles(text: string): PullRequestFile[] {
  const out: PullRequestFile[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const what = "api files";
    const raw = parseJson(line, what);
    if (!isRecord(raw)) throw new GitHubError(`gh ${what}: expected an object per line`);
    out.push({
      path: field<string>(raw, "path", "string", what),
      additions: field<number>(raw, "additions", "number", what),
      deletions: field<number>(raw, "deletions", "number", what),
    });
  }
  return out;
}

export const PR_STATUS_FIELDS =
  "number,url,state,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,files,changedFiles";

/** The fields of the diff view's own read; GitHub's `files` carries each kind (MET-472). */
export const PR_VIEW_FIELDS = "files,headRefOid,state,baseRefName,url";

/** Check-run conclusions that count as passing; any other conclusion fails. */
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function str(raw: Obj, key: string): string {
  const value = raw[key];
  return typeof value === "string" ? value : "";
}

/**
 * One `statusCheckRollup` entry. A check run passes when it completed with SUCCESS,
 * NEUTRAL or SKIPPED, and is pending until it completes. A commit status passes on
 * SUCCESS and is pending on PENDING or EXPECTED. Anything else fails, except an entry of
 * an unknown kind, which stays pending: it is not green, but nobody's fault either.
 */
function parseCheck(raw: Obj): PullRequestCheck & { key: string; at: string } {
  // A re-run starts after the run it replaces; an unfinished run has no real completedAt.
  const at = str(raw, "startedAt") || str(raw, "completedAt");
  if (raw.__typename === "StatusContext" || ("context" in raw && !("status" in raw))) {
    const detail = str(raw, "state") || "UNKNOWN";
    const name = str(raw, "context") || "status";
    const state =
      detail === "SUCCESS"
        ? "pass"
        : detail === "PENDING" || detail === "EXPECTED"
          ? "pending"
          : "fail";
    const check: PullRequestCheck & { key: string; at: string } = {
      name,
      state,
      detail,
      key: `status:${name}`,
      at,
    };
    if (str(raw, "targetUrl")) check.url = str(raw, "targetUrl");
    return check;
  }
  if (raw.__typename === "CheckRun" || "status" in raw) {
    const status = str(raw, "status") || "UNKNOWN";
    const conclusion = str(raw, "conclusion");
    const workflow = str(raw, "workflowName");
    const base = str(raw, "name") || "check";
    const name = workflow ? `${workflow} / ${base}` : base;
    const done = status === "COMPLETED";
    const state = !done ? "pending" : PASSING_CONCLUSIONS.has(conclusion) ? "pass" : "fail";
    const check: PullRequestCheck & { key: string; at: string } = {
      name,
      state,
      detail: done ? conclusion || "UNKNOWN" : status,
      key: `run:${name}`,
      at,
    };
    if (str(raw, "detailsUrl")) check.url = str(raw, "detailsUrl");
    return check;
  }
  return { name: "unknown check", state: "pending", detail: "UNKNOWN", key: "unknown", at };
}

/** Parses `gh pr view <n> --json <PR_STATUS_FIELDS>`. */
export function parsePullRequestStatus(text: string): PullRequestStatus {
  const value = parseJson(text, "pr view");
  const what = "pr view";
  if (!isRecord(value)) throw new GitHubError(`gh ${what}: expected an object`);
  const state = field<string>(value, "state", "string", what);
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") {
    throw new GitHubError(`gh ${what}: state: unexpected ${JSON.stringify(state)}`);
  }
  const rollup = value.statusCheckRollup ?? [];
  if (!Array.isArray(rollup))
    throw new GitHubError(`gh ${what}: statusCheckRollup: expected an array`);
  // A re-run leaves the earlier run in the rollup too: the latest one per name decides.
  const latest = new Map<string, PullRequestCheck & { key: string; at: string }>();
  const failedOnce = new Set<string>();
  for (const raw of rollup) {
    if (!isRecord(raw)) continue;
    const check = parseCheck(raw);
    if (check.state === "fail") failedOnce.add(check.key);
    const seen = latest.get(check.key);
    if (seen === undefined || check.at >= seen.at) latest.set(check.key, check);
  }
  // A check whose latest run passed after an earlier one failed was rerun green: flaky (D-069).
  const flaky = [...latest.values()]
    .filter((c) => c.state === "pass" && failedOnce.has(c.key))
    .map((c) => c.name);
  const checks = [...latest.values()].map(({ key: _key, at: _at, ...check }) => check);
  const files = parsePullRequestFiles(JSON.stringify({ files: value.files ?? [] }));
  const changed = value.changedFiles;
  return {
    number: field<number>(value, "number", "number", what),
    url: field<string>(value, "url", "string", what),
    state,
    headRefOid: field<string>(value, "headRefOid", "string", what),
    mergeable: typeof value.mergeable === "string" ? value.mergeable : "UNKNOWN",
    checks,
    files,
    changedFiles: typeof changed === "number" ? changed : files.length,
    ...(typeof value.mergeStateStatus === "string" && value.mergeStateStatus !== ""
      ? { mergeState: value.mergeStateStatus }
      : {}),
    ...(flaky.length > 0 ? { flaky } : {}),
  };
}

/** Parses the review threads of `gh api graphql` (D-069): only open, current ones. */
export function parseReviewThreads(text: string): ReviewThread[] {
  const value = parseJson(text, "api graphql");
  const nodes = (value as { data?: { node?: { reviewThreads?: { nodes?: unknown } } } })?.data?.node
    ?.reviewThreads?.nodes;
  if (!Array.isArray(nodes)) {
    throw new GitHubError("gh api graphql: reviewThreads.nodes: expected an array");
  }
  const out: ReviewThread[] = [];
  for (const raw of nodes) {
    if (!isRecord(raw) || raw.isResolved === true || raw.isOutdated === true) continue;
    const id = str(raw, "id");
    if (id === "") continue;
    const first = (raw.comments as { nodes?: unknown[] } | undefined)?.nodes?.[0];
    const body = isRecord(first) ? str(first, "body") : "";
    const thread: ReviewThread = {
      id,
      path: str(raw, "path") || "(no file)",
      body: body || "(no text)",
    };
    if (typeof raw.line === "number") thread.line = raw.line;
    out.push(thread);
  }
  return out;
}

const REVIEW_THREADS_QUERY =
  "query($id: ID!) { node(id: $id) { ... on PullRequest { reviewThreads(first: 100) { nodes { id isResolved isOutdated path line comments(first: 1) { nodes { body } } } } } } }";

/** True when the title names the key as a whole word: "MET-4" is not in "MET-41: x". */
export function titleHasKey(title: string, issueKey: string): boolean {
  const key = issueKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9-])${key}(?![0-9A-Za-z])`, "i").test(title);
}

interface GhResult {
  stdout: string;
}

/** Wraps the `gh` CLI. Every read uses `--json`; reviews go through `gh api` with JSON on stdin. */
export function createGhCli(options: GhCliOptions): GitHub {
  const env = options.env ?? process.env;
  const bin = options.bin ?? env.HARNESSD_GH_BIN ?? "gh";
  const timeoutMs = options.timeoutMs ?? 60_000;

  function gh(args: string[], stdin?: string): Promise<GhResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: options.cwd,
        env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ stdout });
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done(new GitHubError(`gh ${args[0] ?? ""} timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (error) =>
        done(new GitHubError(`could not run ${bin}: ${error.message}`, { cause: error })),
      );
      child.on("close", (code) => {
        if (code === 0) return done();
        const detail = stderr.trim() || stdout.trim();
        done(
          new GitHubError(
            `gh ${args.slice(0, 2).join(" ")} exited with code ${code}${detail ? `: ${detail}` : ""}`,
          ),
        );
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin ?? "");
    });
  }

  /**
   * Every changed file, past the 100-file list `gh pr view --json files` stops at.
   * GitHub's REST list itself stops at 3000 files; a shorter result is left to the gate.
   */
  async function pagedFiles(number: number): Promise<PullRequestFile[]> {
    const { stdout } = await gh([
      "api",
      "--paginate",
      `repos/{owner}/{repo}/pulls/${number}/files?per_page=100`,
      "--jq",
      PR_FILES_JQ,
    ]);
    return parsePagedPullRequestFiles(stdout);
  }

  return {
    async defaultBranch() {
      const { stdout } = await gh(["repo", "view", "--json", "defaultBranchRef"]);
      const value = parseJson(stdout, "repo view");
      const ref = isRecord(value) ? value.defaultBranchRef : undefined;
      const name = isRecord(ref) ? ref.name : undefined;
      if (typeof name !== "string" || name === "") {
        throw new GitHubError("gh repo view: defaultBranchRef: expected a branch name");
      }
      return name;
    },

    async findPrByHead(branch) {
      const { stdout } = await gh([
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "open",
        "--json",
        PR_FIELDS,
      ]);
      return parsePullRequests(stdout).find(
        (pr) => pr.headRefName === branch && !pr.isCrossRepository,
      );
    },

    async findPrForIssue(issueKey) {
      const { stdout } = await gh([
        "pr",
        "list",
        "--state",
        "open",
        "--search",
        `${issueKey} in:title`,
        "--limit",
        "30",
        "--json",
        PR_FIELDS,
      ]);
      const matches = parsePullRequests(stdout).filter((pr) => titleHasKey(pr.title, issueKey));
      return matches.sort((a, b) => b.number - a.number)[0];
    },

    async findPrForIssueAnyState(issueKey) {
      const { stdout } = await gh([
        "pr",
        "list",
        "--state",
        "all",
        "--search",
        `${issueKey} in:title`,
        "--limit",
        "30",
        "--json",
        PR_FIELDS,
      ]);
      const matches = parsePullRequests(stdout).filter((pr) => titleHasKey(pr.title, issueKey));
      return matches.sort((a, b) => b.number - a.number)[0];
    },

    async createPr(input) {
      const { stdout } = await gh(
        [
          "pr",
          "create",
          "--base",
          input.base,
          "--head",
          input.head,
          "--title",
          input.title,
          "--body-file",
          "-",
        ],
        input.body,
      );
      const url = stdout.trim().split("\n").at(-1)?.trim() ?? "";
      if (url === "") throw new GitHubError("gh pr create: no pull request URL in the output");
      return url;
    },

    async prFiles(number) {
      return pagedFiles(number);
    },

    async prDiff(number) {
      const { stdout } = await gh(["pr", "diff", String(number)]);
      return stdout;
    },

    async prView(number) {
      const { stdout } = await gh(["pr", "view", String(number), "--json", PR_VIEW_FIELDS]);
      return parsePullRequestView(stdout, number);
    },

    async postReview(number, review) {
      const payload: Record<string, string> = { event: review.event, body: review.body };
      if (review.commitId !== undefined) payload.commit_id = review.commitId;
      const { stdout } = await gh(
        ["api", "--method", "POST", `repos/{owner}/{repo}/pulls/${number}/reviews`, "--input", "-"],
        JSON.stringify(payload),
      );
      const value = parseJson(stdout, "api reviews");
      if (!isRecord(value) || typeof value.html_url !== "string") {
        throw new GitHubError("gh api reviews: expected an object with html_url");
      }
      return value.html_url;
    },

    async postPrLineComment(number, input) {
      const { stdout } = await gh([
        "api",
        `repos/{owner}/{repo}/pulls/${number}/comments`,
        "-f",
        `commit_id=${input.commitId}`,
        "-f",
        `path=${input.path}`,
        "-F",
        `line=${input.line}`,
        "-f",
        `side=${input.side}`,
        "-f",
        `body=${input.body}`,
      ]);
      const value = parseJson(stdout, "api comments");
      if (!isRecord(value) || typeof value.id !== "number" || typeof value.html_url !== "string") {
        throw new GitHubError("gh api comments: expected an object with id and html_url");
      }
      return { id: value.id, url: value.html_url };
    },

    async prStatus(number) {
      const { stdout } = await gh(["pr", "view", String(number), "--json", PR_STATUS_FIELDS]);
      return parsePullRequestStatus(stdout);
    },

    async mergePr(number, input) {
      await gh([
        "pr",
        "merge",
        String(number),
        `--${input.method}`,
        "--match-head-commit",
        input.matchHeadCommit,
      ]);
    },

    async updateBranch(number) {
      await gh(["pr", "update-branch", String(number)]);
    },

    async rerunFailed(runId) {
      await gh(["run", "rerun", runId, "--failed"]);
    },

    async openReviewThreads(number) {
      const { stdout } = await gh(["pr", "view", String(number), "--json", "id"]);
      const view = parseJson(stdout, "pr view");
      const id = isRecord(view) ? str(view, "id") : "";
      if (id === "") throw new GitHubError("gh pr view: id: expected a string");
      const result = await gh([
        "api",
        "graphql",
        "-f",
        `query=${REVIEW_THREADS_QUERY}`,
        "-f",
        `id=${id}`,
      ]);
      return parseReviewThreads(result.stdout);
    },

    async commentPr(number, body) {
      await gh(["pr", "comment", String(number), "--body-file", "-"], body);
    },

    async addLabel(number, label) {
      const add = () => gh(["pr", "edit", String(number), "--add-label", label]);
      try {
        await add();
      } catch {
        // Most likely the label does not exist yet in this repo: create it, then retry.
        await gh([
          "label",
          "create",
          label,
          "--description",
          "harnessd: waits for a human before merge (D-013)",
          "--color",
          "B60205",
        ]).catch(() => undefined);
        await add();
      }
    },
  };
}
