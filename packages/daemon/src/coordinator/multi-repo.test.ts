// MET-454, D-097: a ticket spans two Project repos. The plan names one repo per part, each
// part gets its own worktree, ship, PR, review, QA and merge in that repo, and a one-repo
// Project still runs as before.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type AdapterEvent,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type QaConfig,
  type RunResult,
  type Task,
} from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import type { CreatePrInput, GitHub, PullRequest, PullRequestStatus } from "../github/client.ts";
import type { ProjectRepo } from "../project/loops.ts";
import { createGitWorktrees, type TaskWorktrees } from "../worktrees/index.ts";
import { createCoordinatorLoop } from "./loop.ts";
import { BODY, FakeLinear, fakeGitHub, memoryStore, setup } from "./loop-fakes.test-util.ts";
import { resetReviewNotJudged } from "./review.ts";
import { shipPart } from "./ship.ts";
import { partMarker, readPartMarker, readPartRepo } from "./split.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
  }).trim();
}

/** A repo with a bare origin, a commit on main, and its worktree client under `root`. */
async function makeRepo(root: string, name: string, tag: string) {
  const dir = join(root, name);
  const remote = join(root, `${name}.git`);
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  // shipPart commits without -c identity flags, so the fixture repo needs its own identity
  // (CI has no global git user).
  git(dir, "config", "user.name", "Test Owner");
  git(dir, "config", "user.email", "owner@example.test");
  await writeFile(join(dir, "README.md"), `${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  const worktrees = createGitWorktrees({ repoDir: dir, root: join(root, "worktrees") });
  return { dir, remote, worktrees, tag };
}

type Repo = Awaited<ReturnType<typeof makeRepo>>;

/** A GitHub client for one repo: the PR head is the real pushed branch sha. */
function repoGithub(repo: Repo) {
  let next = repo.tag === "a" ? 100 : 200;
  const prs = new Map<string, PullRequest>();
  const byNumber = new Map<number, PullRequest>();
  const states = new Map<number, "OPEN" | "MERGED">();
  const created: CreatePrInput[] = [];
  const reviews: Array<{ number: number; event: string }> = [];
  const merges: number[] = [];
  const github: GitHub = {
    async defaultBranch() {
      // A sibling's default branch comes from its Git origin, never from `gh`.
      throw new Error("gh must not resolve a sibling's default branch");
    },
    async findPrByHead(branch) {
      return [...prs.values()].find((pr) => pr.headRefName === branch);
    },
    async findPrForIssue(key) {
      return prs.get(key);
    },
    async createPr(input) {
      created.push(input);
      const key = input.title.split(":")[0] ?? input.head;
      const sha = git(repo.dir, "rev-parse", `refs/heads/${input.head}`);
      const number = next++;
      const pr: PullRequest = {
        number,
        title: input.title,
        url: `https://github.test/${repo.tag}/pull/${number}`,
        headRefName: input.head,
        headRefOid: sha,
        baseRefName: input.base,
        isDraft: false,
      };
      prs.set(key, pr);
      byNumber.set(number, pr);
      states.set(number, "OPEN");
      return pr.url;
    },
    async prFiles() {
      return [{ path: "change.txt", additions: 1, deletions: 0 }];
    },
    async prDiff() {
      return "diff --git a/change.txt b/change.txt\n+change\n";
    },
    async postReview(number, review) {
      reviews.push({ number, event: review.event });
      return `https://github.test/${repo.tag}/pull/${number}#review`;
    },
    async prStatus(number) {
      const pr = byNumber.get(number);
      const status: PullRequestStatus = {
        number,
        url: pr?.url ?? "",
        state: states.get(number) ?? "OPEN",
        headRefOid: pr?.headRefOid ?? "",
        mergeable: "MERGEABLE",
        checks: [{ name: "CI / test", state: "pass", detail: "SUCCESS" }],
        files: [{ path: "change.txt", additions: 1, deletions: 0 }],
        changedFiles: 1,
      };
      return status;
    },
    async mergePr(number) {
      merges.push(number);
      states.set(number, "MERGED");
    },
    async addLabel() {},
    async commentPr() {},
  };
  return { github, created, reviews, merges };
}

/** Answers grill, plan, reviewer and QA runs at once; a builder writes a file in its worktree. */
function agentAdapter(id: HarnessId, plan: string) {
  const tasks: Task[] = [];
  let change = 0;
  const adapter: HarnessAdapter = {
    id,
    start(task, cwd) {
      tasks.push(task);
      const ok = (text?: string): RunResult => ({
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        tokens: emptyTokenUsage(),
        ...(text === undefined ? {} : { finalText: text }),
      });
      let result: RunResult;
      if (task.id.startsWith("grill-")) result = ok('{"calls":[],"escalation":null}');
      else if (task.id.startsWith("plan-")) result = ok(plan);
      else if (task.role === "reviewer") {
        result = ok(JSON.stringify({ decision: "approve", findings: [] }));
      } else if (task.id.includes("-qa-")) {
        // One pass item per Done-when item plus the last "Verify" item.
        const start = task.prompt.indexOf("## Done when (");
        const listed = start < 0 ? [] : task.prompt.slice(start).split("\n").slice(1);
        let count = 0;
        for (const line of listed) {
          if (/^\d+\. /.test(line)) count += 1;
          else if (line.trim() === "") break;
        }
        const items = Array.from({ length: Math.max(count, 1) }, (_, i) => ({
          text: i === count - 1 ? "Verify" : "Works",
          pass: true,
          evidence: "the test passed",
        }));
        result = ok(JSON.stringify({ items, testsPassed: true, cases: [] }));
      } else {
        change += 1;
        // Synchronous, so the file is in the worktree before shipPart stages it.
        writeFileSync(join(cwd, "change.txt"), `change ${change}\n`);
        result = ok("Done.\n\n## Evidence\n1. Works\n\n## Self-review\n- Checked it.");
      }
      const promise = Promise.resolve(result);
      const events: AsyncIterable<AdapterEvent> = {
        async *[Symbol.asyncIterator]() {
          yield { type: "end", result };
        },
      };
      return { events, result: promise, cancel: async () => undefined };
    },
  };
  return { adapter, tasks };
}

function part(
  repo: string,
  title: string,
  doneWhen: number | number[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    role: "backend",
    title,
    size: "S",
    goal: `${title}.`,
    doneWhen: Array.isArray(doneWhen) ? doneWhen : [doneWhen],
    files: ["change.txt"],
    repo,
    signatures: [],
    steps: [`Make the ${title} change.`],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "true", expect: "exits 0" }],
    outOfScope: "The other repo.",
    doNotTouch: ["Other parts."],
    scopeReason: "Code with a review and repo QA.",
    ...extra,
  };
}

/** One Project over the given repos, with a fake GitHub and worktrees per repo. */
async function world(options: {
  repos: 1 | 2;
  plan: string;
  /** The repo layer [qa] of one repo; default: tests only, no live app. */
  qa?: (repo: "repo-a" | "repo-b") => QaConfig;
}) {
  resetReviewNotJudged();
  const root = await mkdtemp(join(tmpdir(), "harnessd-multi-repo-"));
  roots.push(root);
  const a = await makeRepo(root, "repo-a", "a");
  const b = options.repos === 2 ? await makeRepo(root, "repo-b", "b") : undefined;
  const ghA = repoGithub(a);
  const ghB = b === undefined ? undefined : repoGithub(b);
  const created: Array<{ repo: string; path: string }> = [];
  const checkouts: Array<{
    repo: string;
    path: string;
    input: { issueKey: string; title: string; branch: string; sha: string; suffix?: string };
  }> = [];
  const removals: Array<{ repo: string; path: string }> = [];
  const track = (repo: Repo): TaskWorktrees => ({
    ...repo.worktrees,
    create: async (input) => {
      const worktree = await repo.worktrees.create(input);
      created.push({ repo: repo.dir, path: worktree.path });
      return worktree;
    },
    checkout: async (input) => {
      const worktree = await repo.worktrees.checkout(input);
      checkouts.push({ repo: repo.dir, path: worktree.path, input });
      created.push({ repo: repo.dir, path: worktree.path });
      return worktree;
    },
    remove: async (path, more) => {
      removals.push({ repo: repo.dir, path });
      return repo.worktrees.remove(path, more);
    },
  });
  const worktreesA = track(a);
  const worktreesB = b === undefined ? undefined : track(b);
  const repos: ProjectRepo[] = [
    { name: "repo-a", path: a.dir, origin: "acme/a" },
    ...(b === undefined ? [] : [{ name: "repo-b", path: b.dir, origin: "acme/b" }]),
  ];
  const configForRepo = (repo: Repo) =>
    mergeLayers([
      {
        scope: "repo",
        dir: join(repo.dir, ".harnessd"),
        settings: {
          limits: { max_concurrent: 3 },
          qa: options.qa?.(repo.tag === "a" ? "repo-a" : "repo-b") ?? {
            setup_command: "",
            test_command: "true",
          },
        },
        agents: {},
        rules: [],
        skills: [],
        mcp: {},
        skillSettings: {},
      },
    ]);
  const config = configForRepo(a);
  const configB = b === undefined ? undefined : configForRepo(b);
  const linear = new FakeLinear();
  const store = memoryStore();
  const logs: string[] = [];
  const commandCwds: string[] = [];
  const claude = agentAdapter("claude-code", options.plan);
  const codex = agentAdapter("codex", options.plan);
  const loop = createCoordinatorLoop({
    config,
    linear,
    adapters: { "claude-code": claude.adapter, codex: codex.adapter },
    worktrees: worktreesA,
    worktreesFor: (repo) => (repo === b?.dir ? (worktreesB as TaskWorktrees) : worktreesA),
    github: ghA.github,
    githubFor: (repo) => (repo === b?.dir && ghB !== undefined ? ghB.github : ghA.github),
    configFor: async (repo) => (repo === b?.dir && configB !== undefined ? configB : config),
    repos,
    store,
    repoDir: a.dir,
    context: async () => ({ spec: "SPEC", decisions: [] }),
    runCommand: async (_command, cwd) => {
      commandCwds.push(cwd);
      return { exitCode: 0, timedOut: false, output: "ok" };
    },
    ship: shipPart,
    legacySplit: true,
    log: (line) => logs.push(line),
    pid: 4242,
  });
  return {
    root,
    a,
    b,
    ghA,
    ghB,
    created,
    checkouts,
    removals,
    linear,
    store,
    loop,
    logs,
    commandCwds,
    tasks: claude.tasks,
  };
}

/** Ticks until `done`, finishing every run the fake adapter starts. */
async function drive(
  loop: ReturnType<typeof createCoordinatorLoop>,
  done: () => boolean,
  logs: readonly string[] = [],
) {
  for (let i = 0; i < 20; i++) {
    if (done()) return;
    await loop.tick();
    await loop.idle();
  }
  assert.fail(`the loop did not finish the ticket in 20 ticks:\n${logs.join("\n")}`);
}

test("a two-repo ticket plans, ships, reviews, QAs and merges one PR per repo (MET-454, D-097)", async () => {
  const plan = JSON.stringify({
    parts: [part("repo-a", "API change", 1), part("repo-b", "Client change", 2)],
    reason: "The ticket spans two repos, so it splits into one part per repo.",
  });
  const w = await world({ repos: 2, plan });
  const parent = w.linear.add({ title: "Span two repos", description: BODY("M") });

  await drive(w.loop, () => parent.state === "Done", w.logs);

  // Two sub-issues, each naming its repo, chained with a blocks edge in plan order.
  const parts = w.linear
    .children(parent)
    .filter((child) => readPartMarker(child.description)?.role !== "qa");
  assert.deepEqual(
    parts.map((p) => readPartRepo(p.description)),
    ["repo-a", "repo-b"],
  );
  assert.ok(
    w.linear.relations.some(
      (relation) => relation.blocker === parts[0]?.id && relation.blocked === parts[1]?.id,
    ),
    "the first part blocks the second",
  );
  assert.equal(parent.state, "Done");

  // Each worktree sits in its own repo, and each origin received only its part's branch.
  const worktreesA = w.created.filter((entry) => entry.repo === w.a.dir);
  const worktreesB = w.created.filter((entry) => entry.repo === w.b?.dir);
  assert.ok(worktreesA.length >= 2, "repo-a got a builder and a QA/review checkout");
  assert.ok(worktreesB.length >= 2, "repo-b got a builder and a QA/review checkout");
  const branchA = git(w.a.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads")
    .split("\n")
    .find((ref) => ref.startsWith((parts[0]?.key ?? "").toLowerCase()));
  const branchB = git(w.b?.remote ?? "", "for-each-ref", "--format=%(refname:short)", "refs/heads")
    .split("\n")
    .find((ref) => ref.startsWith((parts[1]?.key ?? "").toLowerCase()));
  assert.ok(branchA, "repo-a has the first part's branch");
  assert.ok(branchB, "repo-b has the second part's branch");
  assert.ok(
    !git(w.a.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads")
      .split("\n")
      .includes(branchB ?? ""),
    "repo-a never got the second part's branch",
  );

  // One PR, one review plus one QA review, and one merge in each repo.
  assert.deepEqual(
    w.ghA.created.map((pr) => pr.title.split(":")[0]),
    [parts[0]?.key],
  );
  assert.deepEqual(
    w.ghB?.created.map((pr) => pr.title.split(":")[0]),
    [parts[1]?.key],
  );
  assert.equal(w.ghA.reviews.length, 2, "the reviewer and QA each posted in repo-a");
  assert.equal(w.ghB?.reviews.length, 2, "the reviewer and QA each posted in repo-b");
  assert.ok(
    w.commandCwds.some((cwd) => cwd.includes("/repo-a/")),
    "QA ran repo-a's commands in its own checkout",
  );
  assert.ok(
    w.commandCwds.some((cwd) => cwd.includes("/repo-b/")),
    "QA ran repo-b's commands in its own checkout",
  );
  assert.deepEqual(w.ghA.merges, [100], "repo-a merged its own PR");
  assert.deepEqual(w.ghB?.merges, [200], "repo-b merged its own PR");
});

test("a one-repo Project plans, ships and merges exactly as before (MET-454)", async () => {
  // No repo field: the part runs in the working repo.
  const only = part("repo-a", "API change", [1, 2]);
  delete only.repo;
  const plan = JSON.stringify({
    parts: [only],
    reason: "The work fits one part.",
  });
  const w = await world({ repos: 1, plan });
  const parent = w.linear.add({ title: "One repo", description: BODY("M") });

  await drive(w.loop, () => parent.state === "Done", w.logs);

  const parts = w.linear
    .children(parent)
    .filter((child) => readPartMarker(child.description)?.role !== "qa");
  assert.equal(parts.length, 1);
  assert.equal(readPartRepo(parts[0]?.description ?? ""), "repo-a");
  assert.equal(w.ghA.created.length, 1);
  assert.equal(w.ghA.reviews.length, 2);
  assert.deepEqual(w.ghA.merges, [100]);
  assert.ok(w.created.every((entry) => entry.repo === w.a.dir));
  assert.ok(
    w.logs.every((line) => !line.includes("other repos not used yet")),
    "the old one-repo log line is gone",
  );
});

const LIVE_API = `const http=require("node:http");http.createServer((q,s)=>{s.statusCode=204;s.end()}).listen(Number(process.env.PORT),"127.0.0.1")`;

/** A live api app, so a project round starts a real process for each repo. */
function liveApi(envFile?: string): QaConfig {
  const dump =
    envFile === undefined
      ? ""
      : `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(envFile)},JSON.stringify(process.env));`;
  return {
    setup_command: "",
    test_command: "true",
    kind: "api",
    start: `node -e '${dump}${LIVE_API}'`,
    url: "http://127.0.0.1:{port}",
    health: "/ok",
  };
}

test("a project QA round starts both repo apps with both urls and removes the sibling checkout (D-097)", async () => {
  const plan = JSON.stringify({
    parts: [
      part("repo-a", "Project QA", [1, 2], {
        qa: "project",
        scopeReason: "The API and the app must run together.",
      }),
    ],
    reason: "One repo's app cannot prove the item, so project QA runs both.",
  });
  const envDir = await mkdtemp(join(tmpdir(), "harnessd-qa-env-"));
  roots.push(envDir);
  const envFiles = {
    "repo-a": join(envDir, "repo-a.json"),
    "repo-b": join(envDir, "repo-b.json"),
  };
  const w = await world({
    repos: 2,
    plan,
    qa: (repo) => liveApi(envFiles[repo]),
  });
  const parent = w.linear.add({ title: "Project QA", description: BODY("M") });

  await drive(w.loop, () => parent.state === "Done", w.logs);

  const qaTask = w.tasks.find((task) => task.id.includes("-qa-"));
  assert.ok(qaTask, "the QA agent ran");
  const prompt = qaTask.prompt;
  const appA = /^- repo-a: (http:\/\/127\.0\.0\.1:\d+) \(kind api\)$/m.exec(prompt)?.[1];
  const appB = /^- repo-b: (http:\/\/127\.0\.0\.1:\d+) \(kind api\)$/m.exec(prompt)?.[1];
  assert.ok(appA, prompt);
  assert.ok(appB, prompt);
  assert.notEqual(new URL(appA).port, new URL(appB).port, "each app gets its own port");
  assert.match(prompt, /HARNESSD_QA_URL_REPO_A, HARNESSD_QA_URL_REPO_B/);
  for (const repo of ["repo-a", "repo-b"] as const) {
    const env = JSON.parse(await readFile(envFiles[repo], "utf8")) as Record<string, string>;
    assert.equal(env.HARNESSD_QA_URL_REPO_A, appA, `${repo}'s app env has repo-a's url`);
    assert.equal(env.HARNESSD_QA_URL_REPO_B, appB, `${repo}'s app env has repo-b's url`);
  }

  assert.ok(w.b, "the Project lists repo-b");
  const sibling = w.checkouts.find(
    (entry) => entry.repo === w.b?.dir && entry.input.title.startsWith("project qa"),
  );
  assert.ok(sibling, "repo-b is checked out at its default branch for project QA");
  assert.equal(sibling.input.branch, "main", "the local bare origin's default branch");
  assert.equal(
    sibling.input.sha,
    git(w.b.remote, "rev-parse", "main"),
    "the checkout is at the origin default-branch head",
  );
  assert.ok(
    w.removals.some((entry) => entry.repo === w.b?.dir && entry.path === sibling.path),
    "the sibling checkout is removed after the round",
  );
});

test("a plan choosing project in a one-repo Project is rejected (D-097)", async () => {
  const plan = JSON.stringify({
    parts: [
      part("repo-a", "Project QA", [1, 2], {
        qa: "project",
        scopeReason: "The API and the app must run together.",
      }),
    ],
    reason: "Project QA.",
  });
  const w = await world({ repos: 1, plan, qa: liveApi });
  const parent = w.linear.add({ title: "One repo", description: BODY("M") });

  await drive(w.loop, () => parent.state === "Needs input", w.logs);

  assert.equal(parent.state, "Needs input");
  assert.ok(
    w.linear.comments.some((comment) =>
      comment.body.includes("project needs at least two Project repos"),
    ),
    w.linear.comments.map((comment) => comment.body).join("\n"),
  );
});

test("the merge gate reads a human-merged PR in the part's repo after shipped is gone (MET-454, R2)", async () => {
  const working = fakeGitHub();
  const other = fakeGitHub();
  const t = setup({
    extra: {
      repos: [
        { name: "working", path: "/work" },
        { name: "other", path: "/other" },
      ],
      github: working.github,
      githubFor: (repo) => (repo === "/other" ? other.github : working.github),
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = t.linear.add({
    title: "A",
    parentId: parent.id,
    state: "Done",
    description: `${partMarker("backend")}\n**Repo**: other\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.memory.state.splits = {
    [parent.id]: { key: parent.key, parts: [part.id], qa: qa.id, at: "2026-11-23T10:00:00.000Z" },
  };
  // The state-repair pass already dropped shipped[id], and this part reported no session.
  other.statuses[7] = { state: "MERGED", headRefOid: "sha7" };
  t.memory.state.merges = [
    {
      qaId: qa.id,
      qaKey: qa.key,
      parentId: parent.id,
      parentKey: parent.key,
      parentUrl: `https://linear.test/${parent.key}`,
      approvedAt: "2026-11-23T10:00:00.000Z",
      prs: [
        {
          partId: part.id,
          partKey: part.key,
          number: 7,
          url: "https://github.test/other/pull/7",
          sha: "sha7",
          repo: "/other",
        },
      ],
    },
  ];

  await t.loop.tick();

  assert.deepEqual(
    other.views,
    [7],
    `the gate read PR #7 in the part's repo:\n${t.logs.join("\n")}`,
  );
  assert.deepEqual(working.views, [], "the working repo was never read");
  assert.deepEqual(working.labels, [], "nothing in the working repo was labelled");
  assert.deepEqual(working.merges, [], "nothing in the working repo was merged");
  assert.equal(parent.state, "Done");
});
