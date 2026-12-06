import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  HarnessAdapter,
  Issue,
  LinkedIssue,
  QaConfig,
  ResolvedAgentConfig,
  RunResult,
  Task,
} from "@harnessd/shared";
import type { GitHub, PullRequest } from "../github/client.ts";
import {
  type CommandRunner,
  type ProjectQaContext,
  type ProjectQaRepo,
  type QaRunDeps,
  type QaRunInput,
  resetQaAppFailures,
  runQa,
} from "./qa.ts";
import type { QaAppInput, QaAppStart } from "./qa-app.ts";

const parent: Issue = {
  id: "parent",
  key: "MET-455",
  title: "QA starts every Project app",
  description: "**Why**\nA Project spans repos.\n\n**Done when**\n- [ ] Works",
  priority: 2,
  state: "Ready",
  labels: [],
  size: "M",
  doneWhen: [{ text: "Works", checked: false }],
  url: "https://linear.test/MET-455",
  blockedBy: [],
};

const qa: LinkedIssue = {
  id: "qa",
  key: "MET-456",
  title: "QA: QA starts every Project app",
  description: "harnessd part: qa\nQA.",
  priority: 2,
  state: "Ready",
  labels: [],
  size: "M",
  doneWhen: [],
  url: "https://linear.test/MET-456",
  blockedBy: [],
  parentId: parent.id,
  parentKey: parent.key,
  blockers: [],
};

const part: LinkedIssue = {
  id: "part",
  key: "MET-457",
  title: "API and app",
  description:
    "harnessd part: backend\nPart of [MET-455](https://linear.test/MET-455): QA starts every Project app. Role: backend.\n\n" +
    "**Repo**: app (owner/app)\n\n**QA**: project\n**Review**: yes\n",
  priority: 2,
  state: "Ready",
  labels: [],
  size: "M",
  doneWhen: [],
  url: "https://linear.test/MET-457",
  blockedBy: [],
  parentId: parent.id,
  parentKey: parent.key,
  blockers: [],
};

const agent: ResolvedAgentConfig = {
  name: "qa",
  role: "qa",
  harness: "claude-code",
  instructions: "",
  rules: [],
  skills: [],
};

function qaTable(kind: "web" | "api"): QaConfig {
  return {
    setup_command: "",
    test_command: "pnpm test",
    kind,
    start: "node app.js",
    url: `http://127.0.0.1:{port}`,
    health: "/ok",
  };
}

const appQa = qaTable("web");
const apiQa = qaTable("api");

const verdict = JSON.stringify({
  items: [{ text: "Works", pass: true, evidence: "saw it" }],
  testsPassed: true,
  cases: [],
});

function pr(): PullRequest {
  return {
    number: 7,
    title: `${part.key}: API and app`,
    url: "https://github.test/o/app/pull/7",
    headRefName: "met-457-api-and-app",
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  };
}

interface Harness {
  deps: QaRunDeps;
  input: QaRunInput;
  tasks: Task[];
  starts: QaAppInput[];
  stopped: number;
  checkouts: string[];
  removed: string[];
  logs: string[];
}

function harness(options: { failApi?: boolean; commands?: QaConfig } = {}): Harness {
  const tasks: Task[] = [];
  const starts: QaAppInput[] = [];
  const checkouts: string[] = [];
  const removed: string[] = [];
  const logs: string[] = [];
  let stopped = 0;
  const adapter: HarnessAdapter = {
    id: "claude-code",
    start(task) {
      tasks.push(task);
      const result: RunResult = {
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        finalText: verdict,
      };
      return {
        events: (async function* () {
          yield { type: "end" as const, result };
        })(),
        result: Promise.resolve(result),
        cancel: async () => {},
      };
    },
  };
  const github: GitHub = {
    async defaultBranch() {
      return "main";
    },
    async findPrByHead() {
      return undefined;
    },
    async findPrForIssue(key) {
      return key === part.key ? pr() : undefined;
    },
    async prFiles() {
      return [];
    },
    async prDiff() {
      return "";
    },
    async prStatus(number) {
      return {
        number,
        url: `https://github.test/o/app/pull/${number}`,
        state: "OPEN",
        headRefOid: "sha7",
        mergeable: "MERGEABLE",
        checks: [],
        files: [],
        changedFiles: 0,
      };
    },
    createPr: () => Promise.reject(new Error("QA never opens a PR")),
    async postReview() {
      return "https://github.test/o/app/pull/7#review-1";
    },
    mergePr: () => Promise.reject(new Error("QA never merges")),
    addLabel: () => Promise.reject(new Error("QA never labels")),
    commentPr: () => Promise.reject(new Error("QA never comments")),
  };
  const runCommand: CommandRunner = async () => ({
    exitCode: 0,
    timedOut: false,
    output: "ok",
  });
  const startApp = async (input: QaAppInput): Promise<QaAppStart> => {
    starts.push(input);
    if (options.failApi === true && input.qa.kind === "api") {
      return { ok: false, step: "health", detail: "api did not answer", error: "did not pass" };
    }
    const port = input.port ?? 0;
    const url = input.qa.url?.replaceAll("{port}", String(port));
    return {
      ok: true,
      app: {
        ...(input.qa.kind === undefined ? {} : { kind: input.qa.kind }),
        ...(url === undefined ? {} : { url }),
        port,
        stop: async () => {
          stopped += 1;
        },
      },
    };
  };
  const deps: QaRunDeps = {
    github,
    worktrees: {
      async checkout(input) {
        return { path: `/wt/qa-${input.sha}`, branch: input.branch, resumed: false };
      },
      async remove(path) {
        removed.push(path);
        return { removed: true };
      },
    },
    adapter,
    agent,
    commands: options.commands ?? appQa,
    runCommand,
    startApp,
    log: (line) => logs.push(line),
  };
  const input: QaRunInput = {
    qa,
    parent,
    parts: [part],
    scopes: { [part.id]: "project" },
    budgetMs: 60_000,
    round: 1,
    maxRounds: 2,
  };
  return {
    deps,
    input,
    tasks,
    starts,
    get stopped() {
      return stopped;
    },
    checkouts,
    removed,
    logs,
  };
}

/** Two fixture repos with their own [qa] table, plus a third with none. */
async function fixtureProject(): Promise<{
  dir: string;
  repos: ProjectQaRepo[];
  project: ProjectQaContext;
  checkouts: string[];
  removed: string[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-multi-repo-"));
  const repos: ProjectQaRepo[] = [];
  for (const [name, qa] of [
    ["app", appQa],
    ["api", apiQa],
    ["docs", undefined],
  ] as const) {
    const path = join(dir, name);
    await mkdir(join(path, ".harnessd"), { recursive: true });
    const table =
      qa === undefined
        ? ""
        : `[qa]\nkind = "${qa.kind}"\nstart = "${qa.start}"\nurl = "${qa.url}"\nhealth = "${qa.health}"\n`;
    await writeFile(join(path, ".harnessd", "config.toml"), table);
    repos.push({ name, path, qa: qa ?? { setup_command: "", test_command: "pnpm test" } });
  }
  const checkouts: string[] = [];
  const removed: string[] = [];
  const project: ProjectQaContext = {
    repos,
    partRepo: "app",
    async checkout(repo) {
      const path = `${repo.path}-qa-scratch`;
      checkouts.push(path);
      return path;
    },
    async remove(path) {
      removed.push(path);
    },
  };
  return { dir, repos, project, checkouts, removed };
}

test("a project QA round starts both fixture apps with both urls and tears them down", async () => {
  resetQaAppFailures();
  const fixture = await fixtureProject();
  try {
    const h = harness();
    const result = await runQa(h.input, { ...h.deps, project: fixture.project });
    assert.equal(result.outcome, "approved");

    assert.equal(h.starts.length, 2, "the part's app and the other repo's app start");
    assert.deepEqual(
      fixture.checkouts,
      [`${join(fixture.dir, "api")}-qa-scratch`],
      "the other repo is checked out at its default branch",
    );
    const urls = h.starts.map((input) => input.qa.url?.replaceAll("{port}", String(input.port)));
    assert.ok(
      new Set(h.starts.map((input) => input.port)).size === 2,
      "each app gets its own port",
    );
    const env = h.starts[0]?.extraEnv ?? {};
    assert.equal(env.HARNESSD_QA_URL_APP, urls[0]);
    assert.equal(env.HARNESSD_QA_URL_API, urls[1]);
    assert.deepEqual(h.starts[1]?.extraEnv, env, "every app gets every app's url");

    const prompt = h.tasks[0]?.prompt ?? "";
    assert.match(prompt, /## Apps/);
    assert.ok(prompt.includes(`- app: ${urls[0]} (kind web)`), prompt);
    assert.ok(prompt.includes(`- api: ${urls[1]} (kind api)`), prompt);
    assert.ok(prompt.includes("HARNESSD_QA_URL_APP, HARNESSD_QA_URL_API"), prompt);

    assert.equal(h.stopped, 2, "both apps stop at teardown");
    assert.deepEqual(fixture.removed, fixture.checkouts, "the scratch checkout is removed");
    assert.deepEqual(h.removed, ["/wt/qa-sha7"], "the PR checkout is removed too");
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("a project app setup failure names its repo and stops and removes what started", async () => {
  resetQaAppFailures();
  const fixture = await fixtureProject();
  try {
    const h = harness({ failApi: true });
    const result = await runQa(h.input, { ...h.deps, project: fixture.project });
    assert.equal(result.reviews[0]?.setup, true);
    assert.equal(result.reviews[0]?.error, "app health failed for api: api did not answer");
    assert.equal(h.tasks.length, 0, "no QA agent runs on a setup error");
    assert.equal(h.stopped, 1, "the app that did start is stopped");
    assert.deepEqual(fixture.removed, fixture.checkouts, "the scratch checkout is removed");
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("the third project app setup error on one head runs with no live apps (D-051)", async () => {
  resetQaAppFailures();
  const fixture = await fixtureProject();
  try {
    const h = harness({ failApi: true });
    assert.equal(
      (await runQa(h.input, { ...h.deps, project: fixture.project })).reviews[0]?.setup,
      true,
    );
    assert.equal(
      (await runQa(h.input, { ...h.deps, project: fixture.project })).reviews[0]?.setup,
      true,
    );
    assert.equal(h.tasks.length, 0, "two setup errors run no agent");
    const third = await runQa(h.input, { ...h.deps, project: fixture.project });
    assert.equal(third.outcome, "approved");
    assert.equal(third.reviews[0]?.appSetup, "app health failed for api: api did not answer");
    assert.doesNotMatch(h.tasks[0]?.prompt ?? "", /## Apps/, "no app is named after the fallback");
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});
