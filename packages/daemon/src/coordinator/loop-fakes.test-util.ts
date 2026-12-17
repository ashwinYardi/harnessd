// Shared fakes, config builders and fixtures for the loop and review-round tests.
// The harnessd build excludes *.test-util.ts from dist (tsconfig.build.json).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import {
  type AdapterEvent,
  type BoardIssue,
  type DecisionNote,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type LinkedIssue,
  type MergedConfig,
  type Priority,
  ROLE_PRESET_NAMES,
  type RunResult,
  type Task,
  type WorkflowStateName,
} from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import type {
  CreatePrInput,
  GitHub,
  MergeInput,
  PullRequest,
  PullRequestStatus,
  ReviewInput,
} from "../github/client.ts";
import { compareQueueOrder, parseLinkedIssue, type RawIssue } from "../linear/parse.ts";
import type { CreateIssueInput, CreateSubIssueInput } from "../tasks/source.ts";
import type { TaskWorktrees, Worktree } from "../worktrees/index.ts";
import { type CoordinatorLoopOptions, createCoordinatorLoop, type LoopLinear } from "./loop.ts";
import { formatNotice } from "./notifier.ts";
import { resetReviewNotJudged } from "./review.ts";
import { isCanceledState, partMarker, readPartMarker } from "./split.ts";
import { emptyLoopState, type LoopState, type LoopStore } from "./state.ts";
import { type TickIssue, tickIssueOf } from "./tick-read.ts";

export const roots: string[] = [];

export async function cleanupRoots(): Promise<void> {
  for (const root of roots) await rm(root, { recursive: true, force: true });
}

// A harness run exports GIT_CONFIG_* that point at that run's own excludes file. The daemon
// itself has no such entries, and these tests make their own repos, so drop them: no test
// may inherit git config from the process that happens to start it. The owner's global
// config (a credential helper or a hook, say) must not decide whether a test git call ends.
for (const key of Object.keys(process.env)) {
  if (key === "GIT_CONFIG_COUNT" || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key))
    delete process.env[key];
}
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

// --- fake Linear -----------------------------------------------------------

export interface FakeIssue {
  id: string;
  key: string;
  title: string;
  description: string;
  state: string;
  labels: string[];
  priority: Priority;
  sortOrder?: number;
  parentId?: string;
  createdAt: string;
}

export const STATE_TYPES: Record<string, string> = {
  Backlog: "backlog",
  Ready: "unstarted",
  "In Progress": "started",
  "In Review": "started",
  "Needs input": "started",
  Done: "completed",
};

/** In-memory Linear with the LoopLinear surface. Issues go through the real parser. */
export class FakeLinear implements LoopLinear {
  issues = new Map<string, FakeIssue>();
  relations: Array<{ blocker: string; blocked: string }> = [];
  related: Array<{ issue: string; related: string }> = [];
  comments: Array<{ key: string; body: string }> = [];
  descriptions: Array<{ key: string; description: string }> = [];
  moves: Array<{ key: string; state: WorkflowStateName }> = [];
  created: string[] = [];
  /** The intake probe (D-068): set to make `probe` fail like a revoked token. */
  viewerFails = false;
  viewerCalls = 0;
  /** Number of tick reads the loop made, so a test can prove the shared read ran (MET-434). */
  tickReads = 0;
  /**
   * Turns the tick read off, so the loop's direct reads run as they did before MET-423. A test
   * that asserts the direct-read path sets this; the default is on (MET-434).
   */
  tickReadOff = false;
  #next = 100;

  async probe(): Promise<string> {
    this.viewerCalls += 1;
    if (this.viewerFails) throw new Error("Linear API error: HTTP 401 Unauthorized");
    return "user-1";
  }

  add(fields: Partial<FakeIssue> & { title: string }): FakeIssue {
    const n = this.#next++;
    const issue: FakeIssue = {
      id: `id-${n}`,
      key: `MET-${n}`,
      description: "",
      state: "Ready",
      labels: [],
      priority: 3,
      createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(),
      ...fields,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }

  byKey(key: string): FakeIssue {
    const issue = [...this.issues.values()].find((i) => i.key === key);
    assert.ok(issue, `no issue ${key}`);
    return issue;
  }

  children(parent: FakeIssue): FakeIssue[] {
    return [...this.issues.values()].filter((i) => i.parentId === parent.id);
  }

  #get(id: string): FakeIssue {
    const issue = this.issues.get(id);
    assert.ok(issue, `no issue ${id}`);
    return issue;
  }

  raw(issue: FakeIssue): RawIssue {
    const parent = issue.parentId ? this.#get(issue.parentId) : undefined;
    const raw: RawIssue = {
      id: issue.id,
      identifier: issue.key,
      title: issue.title,
      description: issue.description,
      priority: issue.priority,
      url: `https://linear.test/${issue.key}`,
      createdAt: issue.createdAt,
      state: { name: issue.state },
      team: { id: "team-1", key: "MET" },
      labels: { nodes: issue.labels.map((name) => ({ name })) },
      parent: parent ? { id: parent.id, identifier: parent.key } : null,
      inverseRelations: {
        nodes: this.relations
          .filter((r) => r.blocked === issue.id)
          .map((r) => {
            const blocker = this.#get(r.blocker);
            return {
              type: "blocks",
              issue: {
                id: blocker.id,
                identifier: blocker.key,
                state: {
                  name: blocker.state,
                  type: isCanceledState(blocker.state)
                    ? "canceled"
                    : (STATE_TYPES[blocker.state] ?? "started"),
                },
              },
            };
          }),
      },
    };
    if (issue.sortOrder !== undefined) raw.sortOrder = issue.sortOrder;
    return raw;
  }

  #linked(issue: FakeIssue): LinkedIssue {
    return parseLinkedIssue(this.raw(issue));
  }

  #ready(): LinkedIssue[] {
    return [...this.issues.values()]
      .filter((i) => i.state === "Ready")
      .sort((a, b) => compareQueueOrder(a, b))
      .map((i) => this.#linked(i));
  }

  async listReady() {
    return this.#ready().filter((i) => i.blockedBy.length === 0);
  }

  async listReadyContaining(text: string, needsInputText?: string) {
    const ready = this.#ready().filter((i) => i.description.includes(text));
    if (needsInputText === undefined) return ready;
    return ready.concat(
      [...this.issues.values()]
        .filter(
          (i) =>
            i.state === "Needs input" &&
            i.description.includes(text) &&
            i.description.includes(needsInputText),
        )
        .map((i) => this.#linked(i)),
    );
  }

  async listChildren(parentId: string) {
    return this.children(this.#get(parentId)).map((i) => this.#linked(i));
  }

  async createSubIssue(parentId: string, input: CreateSubIssueInput) {
    const parent = this.#get(parentId);
    for (const label of input.labels ?? []) assert.ok(parent.labels.includes(label));
    const child = this.add({
      title: input.title,
      description: input.description,
      state: input.state,
      labels: [...(input.labels ?? [])],
      priority: parent.priority,
      parentId,
    });
    this.created.push(child.key);
    return this.#linked(child);
  }

  async createBlocksRelation(blockerId: string, blockedId: string) {
    this.relations.push({ blocker: blockerId, blocked: blockedId });
  }

  async createRelatedRelation(issueId: string, relatedId: string) {
    this.related.push({ issue: issueId, related: relatedId });
  }

  async createIssue(input: CreateIssueInput): Promise<BoardIssue> {
    const issue = this.add({
      title: input.title,
      description: input.description ?? "",
      state: input.state,
      priority: 3,
    });
    this.created.push(issue.key);
    return {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      state: issue.state,
      priority: issue.priority,
      labels: issue.labels,
      url: `https://linear.test/${issue.key}`,
      blockedBy: [],
      updatedAt: issue.createdAt,
    };
  }

  async moveTo(issueId: string, state: WorkflowStateName) {
    const issue = this.#get(issueId);
    issue.state = state;
    this.moves.push({ key: issue.key, state });
  }

  async comment(issueId: string, body: string) {
    this.comments.push({ key: this.#get(issueId).key, body });
    return `comment-${this.comments.length}`;
  }

  async updateDescription(issueId: string, description: string) {
    const issue = this.#get(issueId);
    issue.description = description;
    this.descriptions.push({ key: issue.key, description });
  }

  async getIssue(keyOrId: string) {
    const issue = this.issues.get(keyOrId) ?? this.byKey(keyOrId);
    return this.#linked(issue);
  }

  /**
   * The one board read a tick shares (MET-423, D-094), built the way `LinearClient.readTick`
   * does. A test that sets `tickReadOff` gets no read, so the loop uses its direct reads.
   */
  get readTick(): (() => Promise<TickIssue[]>) | undefined {
    if (this.tickReadOff) return undefined;
    return async () => {
      this.tickReads += 1;
      return this.#tickRows();
    };
  }

  /** The board rows: Canceled left out as `boardFilter` does, Done kept because it has no completedAt. */
  #tickRows(): TickIssue[] {
    return [...this.issues.values()]
      .filter((issue) => !isCanceledState(issue.state))
      .map((issue) => {
        const raw = this.raw(issue);
        const linked = parseLinkedIssue(raw);
        const board: BoardIssue = {
          id: linked.id,
          key: linked.key,
          title: linked.title,
          state: linked.state,
          priority: linked.priority,
          labels: [...linked.labels],
          url: linked.url,
          blockedBy: linked.blockedBy,
          updatedAt: raw.updatedAt ?? raw.createdAt,
        };
        if (linked.size !== undefined) board.size = linked.size;
        if (linked.sortOrder !== undefined) board.sortOrder = linked.sortOrder;
        if (linked.parentKey !== undefined) board.parentKey = linked.parentKey;
        return tickIssueOf(raw, board);
      });
  }

  /** A fake Linear has no pool; the loop's 3-tick reset test replaces this (MET-213). */
  resetConnections(): void {}
}

// --- fake adapter ----------------------------------------------------------

/** One valid fix hint per open finding the decision prompt lists (MET-243). */
export function fixDecisionReply(prompt: string): string {
  const ids = [...new Set([...prompt.matchAll(/^- (R\d+) \(/gm)].map((match) => match[1]))];
  return JSON.stringify({
    decision: "fix",
    findings: ids.map((id) => ({ id, hint: `Fix ${id}.` })),
  });
}

/** Every failing case the triage prompt lists is `code`: the QA send-back as before (D-068). */
export function codeTriageReply(prompt: string): string {
  const ids = [...new Set([...prompt.matchAll(/^- ([TC]\d+) \(/gm)].map((match) => match[1]))];
  return JSON.stringify({
    cases: ids.map((id) => ({ id, class: "code", evidence: `${id} is a code fault` })),
  });
}

export interface PendingRun {
  task: Task;
  cwd: string;
  finish(
    status?: RunResult["status"],
    error?: string,
    text?: string,
    resetAt?: string,
    tokens?: RunResult["tokens"],
    turns?: number,
    sessionId?: string,
    reason?: RunResult["reason"],
    usageUnknown?: true,
    limitMessage?: string,
  ): void;
}

/**
 * Answers grill runs with `grillReply`, plan runs with `plans[key]` (or "not json"), a review
 * decision with one valid fix hint per open finding, and keeps every other run open until the
 * test finishes it.
 */
export function fakeAdapter(
  options: {
    grillReply?: string;
    plans?: Record<string, string>;
    /** Replies per plan key, in order; the last one repeats. Overrides `plans`. */
    planReplies?: Record<string, string[]>;
    id?: HarnessId;
    /** Grill and plan runs end with this status instead of `ok`. */
    grillStatus?: RunResult["status"];
    planStatus?: RunResult["status"];
    /** The error and reason of a failed plan run, e.g. a turn cap (D-045). */
    planError?: string;
    planReason?: RunResult["reason"];
    /** True when the fake adapter honors `Task.resumeSessionId` (MET-156). */
    canResume?: boolean;
    /** The coordinator's strict reply to a review decision (MET-243). */
    reviewDecision?: string;
    /** The coordinator's reply to a QA triage (D-068); the default makes every case code. */
    triageReply?: string | ((prompt: string) => string);
    /** Makes the triage run itself fail, for example a timeout (D-068). */
    triageFail?: { status: RunResult["status"]; error: string };
    /** Runs at each start, before the run's reply is wired: a test hooks a mid-run
     *  change here, such as the refreshAgents a team save runs (QA case C1). */
    onStart?: (task: Task) => void;
  } = {},
) {
  const tasks: Task[] = [];
  const pending: PendingRun[] = [];
  const adapter: HarnessAdapter = {
    id: options.id ?? "claude-code",
    ...(options.canResume === true ? { canResume: true } : {}),
    start(task, cwd) {
      options.onStart?.(task);
      tasks.push(task);
      const result = (
        status: RunResult["status"],
        text?: string,
        error?: string,
        resetAt?: string,
        tokens?: RunResult["tokens"],
        turns?: number,
        sessionId?: string,
        reason?: RunResult["reason"],
        usageUnknown?: true,
      ): RunResult => {
        const r: RunResult = {
          status,
          exitCode: 0,
          durationMs: 1,
          tokens: tokens ?? emptyTokenUsage(),
        };
        if (text !== undefined) r.finalText = text;
        if (error !== undefined) r.error = error;
        if (resetAt !== undefined) r.resetAt = resetAt;
        if (turns !== undefined) r.turns = turns;
        if (sessionId !== undefined) r.sessionId = sessionId;
        if (reason !== undefined) r.reason = reason;
        if (usageUnknown === true) r.usageUnknown = true;
        return r;
      };
      let resolve: (r: RunResult) => void = () => {};
      let promise: Promise<RunResult>;
      if (task.id.startsWith("grill-")) {
        promise = Promise.resolve(
          result(
            options.grillStatus ?? "ok",
            options.grillReply ?? '{"calls":[],"escalation":null}',
          ),
        );
      } else if (task.id.startsWith("plan-")) {
        const key = task.id.slice("plan-".length).replace(/-retry$/, "");
        const queue = options.planReplies?.[key];
        const text =
          queue === undefined
            ? (options.plans?.[key] ?? "not json")
            : queue.length > 1
              ? (queue.shift() as string)
              : queue[0];
        promise = Promise.resolve(
          result(
            options.planStatus ?? "ok",
            text,
            options.planError,
            undefined,
            undefined,
            undefined,
            undefined,
            options.planReason,
          ),
        );
      } else if (task.id.startsWith("triage-") && options.triageFail !== undefined) {
        promise = Promise.resolve(
          result(options.triageFail.status, undefined, options.triageFail.error),
        );
      } else if (task.id.startsWith("triage-")) {
        const reply = options.triageReply;
        promise = Promise.resolve(
          result(
            "ok",
            typeof reply === "function"
              ? reply(task.prompt)
              : (reply ?? codeTriageReply(task.prompt)),
          ),
        );
      } else if (task.id.includes("-review-decision-r")) {
        promise = Promise.resolve(
          result("ok", options.reviewDecision ?? fixDecisionReply(task.prompt)),
        );
      } else {
        promise = new Promise((r) => {
          resolve = r;
        });
        pending.push({
          task,
          cwd,
          finish: (
            status = "ok",
            error,
            text,
            resetAt,
            tokens,
            turns,
            sessionId,
            reason,
            usageUnknown,
            limitMessage,
          ) => {
            const r = result(
              status,
              text,
              error,
              resetAt,
              tokens,
              turns,
              sessionId,
              reason,
              usageUnknown,
            );
            if (limitMessage !== undefined) r.limitMessage = limitMessage;
            resolve(r);
          },
        });
      }
      // Like a real adapter, each iteration replays the run from the start.
      const events: AsyncIterable<AdapterEvent> = {
        async *[Symbol.asyncIterator]() {
          yield { type: "end", result: await promise };
        },
      };
      const cancel = async () => {
        resolve(result("cancelled", undefined, "cancelled"));
        await promise;
      };
      return { events, result: promise, cancel };
    },
  };
  return { adapter, tasks, pending, runs: () => tasks.filter((t) => /^MET-/.test(t.id)) };
}

export function fakeWorktrees() {
  const created: string[] = [];
  const removed: string[] = [];
  const checkouts: Array<{
    issueKey: string;
    title: string;
    suffix?: string;
    branch: string;
    sha: string;
  }> = [];
  const worktrees: TaskWorktrees = {
    async create({ issueKey }): Promise<Worktree> {
      created.push(issueKey);
      return { path: `/wt/${issueKey}`, branch: issueKey.toLowerCase(), resumed: false };
    },
    async checkout(input): Promise<Worktree> {
      checkouts.push(input);
      return {
        path: `/wt/${input.issueKey}${input.suffix === undefined ? "" : `-${input.suffix}`}-${input.sha}`,
        branch: input.branch,
        resumed: false,
      };
    },
    async remove(path) {
      removed.push(path);
      return { removed: true };
    },
    async recover() {},
  };
  return { worktrees, created, removed, checkouts };
}

export function fakeGitHub() {
  const prs: Record<string, PullRequest> = {};
  const reviews: Array<ReviewInput & { number: number }> = [];
  /** What `gh pr view` reports per PR number; the default is open, green and unprotected. */
  const statuses: Record<number, Partial<PullRequestStatus>> = {};
  const merges: Array<{ number: number } & MergeInput> = [];
  const labels: Array<{ number: number; label: string }> = [];
  const views: number[] = [];
  const createdPrs: CreatePrInput[] = [];
  const prComments: Array<{ number: number; body: string }> = [];
  let commentError: Error | undefined;
  let nextPr = 100;
  const github: GitHub = {
    async defaultBranch() {
      return "main";
    },
    async findPrByHead(branch) {
      return Object.values(prs).find((pr) => pr.headRefName === branch);
    },
    async findPrForIssue(key) {
      return prs[key];
    },
    async createPr(input) {
      createdPrs.push(input);
      const n = nextPr++;
      const url = `https://github.test/o/r/pull/${n}`;
      const key = input.title.split(":")[0] ?? input.head;
      prs[key] = {
        number: n,
        title: input.title,
        url,
        headRefName: input.head,
        headRefOid: `sha${n}`,
        baseRefName: input.base,
        isDraft: false,
      };
      return url;
    },
    async prFiles() {
      return [{ path: "src/x.ts", additions: 3, deletions: 1 }];
    },
    async prDiff() {
      return "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;";
    },
    async postReview(number, review) {
      reviews.push({ number, ...review });
      return `https://github.test/o/r/pull/${number}#review-${reviews.length}`;
    },
    async prStatus(number) {
      views.push(number);
      const files = statuses[number]?.files ?? [{ path: "src/x.ts", additions: 3, deletions: 1 }];
      return {
        number,
        url: `https://github.test/o/r/pull/${number}`,
        state: "OPEN",
        headRefOid: `sha${number}`,
        mergeable: "MERGEABLE",
        checks: [{ name: "CI / test", state: "pass", detail: "SUCCESS" }],
        files,
        changedFiles: files.length,
        ...statuses[number],
      };
    },
    async mergePr(number, input) {
      merges.push({ number, ...input });
      statuses[number] = { ...statuses[number], state: "MERGED" };
    },
    async addLabel(number, label) {
      labels.push({ number, label });
    },
    async commentPr(number, body) {
      if (commentError !== undefined) throw commentError;
      prComments.push({ number, body });
    },
  };
  const open = (key: string, number: number, branch = key.toLowerCase()): PullRequest => {
    const pr: PullRequest = {
      number,
      title: `${key}: work`,
      url: `https://github.test/o/r/pull/${number}`,
      headRefName: branch,
      headRefOid: `sha${number}`,
      baseRefName: "main",
      isDraft: false,
    };
    prs[key] = pr;
    return pr;
  };
  return {
    github,
    prs,
    reviews,
    statuses,
    merges,
    labels,
    views,
    open,
    createdPrs,
    prComments,
    setCommentError(error: Error | undefined) {
      commentError = error;
    },
  };
}

export function memoryStore(
  initial: LoopState = emptyLoopState(),
): LoopStore & { state: LoopState } {
  const store = {
    state: structuredClone(initial),
    async load() {
      return structuredClone(store.state);
    },
    async save(next: LoopState) {
      store.state = structuredClone(next);
    },
  };
  return store;
}

/** One part in the fixed brief shape the plan check accepts (MET-160). */
export function briefPart(role: string, size: string, title: string, doneWhen: number[]) {
  const files =
    role === ROLE_PRESET_NAMES.frontend ? [`packages/ui/app/src/${role}.tsx`] : [`src/${role}.ts`];
  return {
    role,
    size,
    title,
    goal: `${title}.`,
    doneWhen,
    files,
    signatures: [],
    steps: [`Do ${title}.`],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "The other parts.",
    doNotTouch: ["Other parts."],
    scopeReason: "Code with a review and repo QA.",
  };
}

export function plan(...parts: Array<[string, string, string]>): string {
  return JSON.stringify({
    parts: parts.map(([role, size, title], i) =>
      briefPart(role, size, title, parts.length === 1 ? [1, 2] : [i === 0 ? 1 : 2]),
    ),
    reason: "The work does not fit one M part.",
  });
}

/** A plan whose parts name their own Files lists, so two parents can stay disjoint (D-096). */
export function planWithFiles(...parts: Array<[string, string, string, string[]]>): string {
  return JSON.stringify({
    parts: parts.map(([role, size, title, files], i) => ({
      ...briefPart(role, size, title, parts.length === 1 ? [1, 2] : [i === 0 ? 1 : 2]),
      files,
    })),
    reason: "The work does not fit one M part.",
  });
}

/** A plan with no reason: invalid, so the loop must retry once and then ask a human. */
export function planWithoutReason(...parts: Array<[string, string, string]>): string {
  return JSON.stringify({
    parts: parts.map(([role, size, title], i) => briefPart(role, size, title, [i + 1])),
  });
}

export const BODY = (size: string) =>
  `**Why**\nThe loop needs it.\n\n**Done when**\n- [ ] Works\n- [ ] Has tests\n\n**Size**: ${size}`;

/** A docs-only ticket with the given Done-when list (MET-252). */
export function docsBody(items: readonly string[], size = "S"): string {
  return (
    `**Why**\nRecords the run.\n\n**Done when**\n` +
    `${items.map((item) => `- [ ] ${item}`).join("\n")}\n\n**Size**: ${size}`
  );
}

export function setup(
  options: {
    config?: MergedConfig;
    adapter?: ReturnType<typeof fakeAdapter>;
    store?: LoopStore;
    worktrees?: TaskWorktrees;
    linear?: FakeLinear;
    extra?: Partial<CoordinatorLoopOptions>;
  } = {},
) {
  resetReviewNotJudged();
  const linear = options.linear ?? new FakeLinear();
  const adapter = options.adapter ?? fakeAdapter();
  const wt = fakeWorktrees();
  const gh = fakeGitHub();
  const commands: Array<{ command: string; cwd: string }> = [];
  const memory = memoryStore();
  const store = options.store ?? memory;
  const notes: DecisionNote[] = [];
  const pings: string[] = [];
  const logs: string[] = [];
  // Most loop tests predate the serial default (D-040) and exercise several runs at once.
  // They set max_concurrent explicitly; the default itself is tested on mergeLayers([]).
  const config =
    options.config ??
    mergeLayers([
      {
        scope: "repo",
        dir: "/repo/.harnessd",
        settings: { limits: { max_concurrent: 3 } },
        agents: {},
        rules: [],
        skills: [],
        mcp: {},
        skillSettings: {},
      },
    ]);
  const loop = createCoordinatorLoop({
    config,
    linear,
    adapters: { [adapter.adapter.id]: adapter.adapter },
    worktrees: options.worktrees ?? wt.worktrees,
    github: gh.github,
    runCommand: async (command, cwd) => {
      commands.push({ command, cwd });
      return { exitCode: 0, timedOut: false, output: "all green" };
    },
    store,
    repoDir: "/repo",
    context: async () => ({ spec: "SPEC", decisions: [] }),
    decisions: {
      async write(note) {
        notes.push(note);
        return note.title;
      },
    },
    notifier: {
      async notify(notice) {
        pings.push(formatNotice(notice));
      },
    },
    log: (line) => logs.push(line),
    pid: 4242,
    // Existing loop tests use fake worktree paths: the real ship step needs a real repo.
    // The ship tests below pass `shipPart` and a temp git repo with a bare remote.
    ship:
      options.extra?.ship ??
      (async () => ({
        ok: true as const,
        committed: false,
        prUrl: "https://github.test/o/r/pull/1",
        created: false,
      })),
    legacySplit: true,
    ...options.extra,
  });
  return { loop, linear, adapter, wt, gh, commands, memory, notes, pings, logs };
}

/** The issue keys the loop grilled, in order, from `grill-MET-100-1` task ids. */
export function grilled(t: ReturnType<typeof setup>): string[] {
  return t.adapter.tasks
    .filter((task) => task.id.startsWith("grill-"))
    .map((task) => task.id.slice("grill-".length).replace(/-\d+$/, ""));
}

/** Lets every pending promise chain run (the fakes do no I/O). */
export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Waits until the fake adapter has started `count` runs. Under load, one `settle()` can be
 * too early; finishing a run that does not exist yet would leave `loop.idle()` pending. A
 * review starts after real git calls, so the wait uses a wall-clock deadline rather than a
 * fixed number of event-loop turns (MET-252 QA).
 */
export async function nextRun(
  adapter: ReturnType<typeof fakeAdapter>,
  count = 1,
  timeoutMs = 10_000,
): Promise<PendingRun> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = adapter.pending[count - 1];
    if (run !== undefined) return run;
    if (Date.now() >= deadline) {
      throw new Error(`the adapter did not start run ${count}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function roleOf(issue: FakeIssue): string | undefined {
  return readPartMarker(issue.description)?.id;
}
/** A parent with one backend part and its QA sub-issue, as a split leaves them. */
export function qaFixture(t: ReturnType<typeof setup>, partState = "In Review") {
  const parent = t.linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const backend = t.linear.add({
    title: "API",
    parentId: parent.id,
    state: partState,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.linear.relations.push({ blocker: backend.id, blocked: qa.id });
  // MET-226: QA starts only after the reviewer approved the current PR head. These tests
  // use PR #7 at sha7, so the part is review-approved unless a test says otherwise.
  t.memory.state.reviewerHeads ??= {};
  t.memory.state.reviewerHeads[backend.id] = {
    sha: "sha7",
    verdict: "approved",
    findings: [],
    at: "2026-11-23T10:00:00.000Z",
  };
  return { parent, backend, qa };
}

/** Give a synthetic QA fixture the records a real shipped part would already have. */
export function trackShippedPart(
  t: ReturnType<typeof setup>,
  { parent, backend, qa }: ReturnType<typeof qaFixture>,
) {
  t.memory.state.splits = {
    [parent.id]: { key: parent.key, parts: [backend.id], qa: qa.id, at: "2026-11-23T10:00:00Z" },
  };
  t.memory.state.shipped = {
    [backend.id]: {
      key: backend.key,
      branch: backend.key.toLowerCase(),
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:00:00Z",
    },
  };
}

export const verdict = (...pass: boolean[]) => {
  let n = 0;
  const cases: Array<{
    id: string;
    item: string;
    repro: string;
    expected: string;
    actual: string;
  }> = [];
  pass.forEach((p, i) => {
    if (p) return;
    n += 1;
    cases.push({
      id: `C${n}`,
      item: `item ${i + 1}`,
      repro: "pnpm test",
      expected: "it passes",
      actual: `evidence ${i + 1}`,
    });
  });
  return JSON.stringify({
    items: pass.map((p, i) => ({ text: `item ${i + 1}`, pass: p, evidence: `evidence ${i + 1}` })),
    testsPassed: true,
    cases,
  });
};
/** A split parent with one shipped part at PR #7, In Review, and its QA sub-issue. */
export function reviewFixture(options: { partSize?: string; withQa?: boolean } = {}) {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: [
      partMarker("backend"),
      "",
      "**Goal**",
      "Ship the API.",
      "",
      "**Done when**",
      "- [ ] Works",
      "",
      `**Size**: ${options.partSize ?? "S"}`,
    ].join("\n"),
  });
  let qa: FakeIssue | undefined;
  let qaId = "qa-1";
  if (options.withQa !== false) {
    qa = linear.add({
      title: "QA: P",
      parentId: parent.id,
      state: "Ready",
      description: `${partMarker("qa")}\n**Size**: M`,
    });
    qaId = qa.id;
    linear.relations.push({ blocker: part.id, blocked: qa.id });
  }
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: qaId,
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.shipped = {
    [part.id]: {
      key: part.key,
      branch: part.key.toLowerCase(),
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:01:00.000Z",
    },
  };
  return { linear, parent, part, qa, state };
}

export const ONE_AT_A_TIME = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 1 } },
    agents: {},
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);
export const TEST_GIT_TIMEOUT_MS = 30_000;

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
    timeout: TEST_GIT_TIMEOUT_MS,
  }).trim();
}
