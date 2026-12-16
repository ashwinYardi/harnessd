// The full loop on markdown tasks (MET-392, D-088): a temp git repo with no Linear config, a
// bare origin, the real markdown source, real worktrees and the real ship step. Fake adapters
// and a fake GitHub client stand in for the harness and the network. No real harness runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MarkdownTaskSource } from "../tasks/markdown.ts";
import { createGitWorktrees } from "../worktrees/index.ts";
import {
  BODY,
  cleanupRoots,
  type FakeLinear,
  fakeAdapter,
  git,
  nextRun,
  plan,
  roots,
  settle,
  setup,
  TEST_GIT_TIMEOUT_MS,
  verdict,
} from "./loop-fakes.test-util.ts";
import { shipPart } from "./ship.ts";

after(cleanupRoots);

function remoteGit(remote: string, ...args: string[]): string {
  return execFileSync("git", ["--git-dir", remote, ...args], {
    encoding: "utf8",
    timeout: TEST_GIT_TIMEOUT_MS,
  }).trim();
}

/** A repo with a bare origin and no Linear config; its task folder is empty. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-loop-md-"));
  roots.push(root);
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote], { timeout: TEST_GIT_TIMEOUT_MS });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  git(repo, "config", "user.name", "Test Owner");
  git(repo, "config", "user.email", "owner@example.test");
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const globalDir = join(root, "global");
  await mkdir(globalDir, { recursive: true });
  const source = new MarkdownTaskSource({ repoDir: repo });
  return {
    root,
    repo,
    remote,
    globalDir,
    source,
    worktrees: createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") }),
  };
}

const taskFile = (repo: string, key: string) =>
  readFile(join(repo, ".harnessd", "tasks", `${key}.md`), "utf8");

const stateOf = async (repo: string, key: string) =>
  /^state: "?([^"\n]+)"?$/m.exec(await taskFile(repo, key))?.[1];

const tasksLog = (repo: string) =>
  git(repo, "log", "--format=%s", "refs/heads/harnessd/tasks").split("\n").filter(Boolean);

test("the full loop runs on markdown tasks: grill, split, build, review, QA, merge gate, Done", async () => {
  const r = await fixture();
  const adapter = fakeAdapter({
    plans: { "T-1": plan(["backend", "S", "API for avatars"]) },
  });
  const t = setup({
    linear: r.source as unknown as FakeLinear,
    adapter,
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });
  const parent = await r.source.createIssue({
    title: "Agents show avatars",
    description: BODY("M"),
    state: "Ready",
  });
  assert.equal(parent.key, "T-1");
  assert.equal(parent.url, ".harnessd/tasks/T-1.md");

  // Grill and split: the part and its QA sub-issue are task files.
  const report = await t.loop.tick();
  assert.equal(report.split[0], "T-1");
  assert.equal(await stateOf(r.repo, "T-1"), "In Progress");
  const [part, qa] = ["T-2", "T-3"];
  assert.match(await taskFile(r.repo, "T-2"), /API for avatars/);
  assert.match(await taskFile(r.repo, "T-3"), /QA: Agents show avatars/);
  const parentText = await taskFile(r.repo, "T-1");
  assert.match(parentText, /## Comments/);
  assert.match(parentText, /Coordinator grill/);
  assert.match(parentText, /Coordinator split/);
  assert.match(parentText, /· harnessd\n/, "loop comments are authored by harnessd");
  assert.deepEqual(report.dispatched, ["T-2"]);

  // Build: the run writes a file, the daemon ships it.
  const worktree = adapter.pending[0]?.cwd ?? "";
  await mkdir(join(worktree, "src"), { recursive: true });
  await writeFile(join(worktree, "src", "backend.ts"), "export const avatars = true;\n");
  adapter.pending[0]?.finish(
    "ok",
    undefined,
    "Add avatars.\n\n## Evidence\n1. Works: pnpm test passes.\n2. Has tests: src/backend.ts.",
  );
  await t.loop.idle();
  assert.equal(await stateOf(r.repo, "T-2"), "In Review", t.logs.join("\n"));
  const pr = t.gh.createdPrs[0];
  assert.ok(pr);
  assert.equal(pr.title, "T-2: API for avatars");
  assert.match(pr.head, /^t-2-/);
  assert.match(pr.body, /Issue: \.harnessd\/tasks\/T-2\.md/);

  // No part branch holds the task folder, locally or on origin.
  const onBranch = (ref: string) => git(r.repo, "ls-tree", "-r", "--name-only", ref);
  assert.doesNotMatch(onBranch(pr.head), /\.harnessd\/tasks/);
  assert.doesNotMatch(remoteGit(r.remote, "ls-tree", "-r", "--name-only", pr.head), /tasks/);
  assert.doesNotMatch(onBranch("main"), /\.harnessd\/tasks/);
  assert.throws(() => remoteGit(r.remote, "rev-parse", "refs/heads/harnessd/tasks"));

  // Point the fake PR at the real pushed head, so review and QA check out real code.
  const head = remoteGit(r.remote, "rev-parse", pr.head);
  const fakePr = t.gh.prs["T-2"];
  assert.ok(fakePr);
  fakePr.headRefOid = head;
  t.gh.statuses[fakePr.number] = { headRefOid: head };

  // Review: a reviewer run approves the head.
  assert.deepEqual((await t.loop.tick()).dispatched, ["T-2"]);
  (await nextRun(adapter, 2)).finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();

  // QA: the QA task runs on the reviewed head and approves.
  assert.deepEqual((await t.loop.tick()).dispatched, ["T-3"]);
  await settle();
  (await nextRun(adapter, 3)).finish("ok", undefined, verdict(true, true, true, true));
  await t.loop.idle();
  assert.equal(t.gh.reviews.at(-1)?.event, "APPROVE", t.logs.join("\n"));
  assert.match(await taskFile(r.repo, "T-3"), /approved/i);

  // Merge gate: green CI, nothing protected, so it squash-merges and the parent is Done.
  const gate = await t.loop.tick();
  assert.deepEqual(gate.merged, ["T-2"]);
  assert.equal(t.gh.merges[0]?.method, "squash");
  assert.equal(await stateOf(r.repo, "T-2"), "Done");
  assert.equal(await stateOf(r.repo, qa as string), "Done");
  assert.equal(await stateOf(r.repo, "T-1"), "Done");
  assert.match(await taskFile(r.repo, "T-1"), /every part is merged/);
  assert.ok(part);

  // Every write is a harnessd/tasks commit; the working branch has none of them.
  const log = tasksLog(r.repo);
  assert.ok(log.length >= 6, log.join("\n"));
  assert.ok(log.every((subject) => subject.length > 0));
  assert.equal(
    git(r.repo, "log", "--format=%s", "main").split("\n").length,
    1,
    "main is unchanged",
  );
});

test("a grill escalation moves a markdown task to Needs input and the notice names its file", async () => {
  const r = await fixture();
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: { trigger: "irreversible", question: "Drop the table?", why: "No undo." },
    }),
  });
  const t = setup({
    linear: r.source as unknown as FakeLinear,
    adapter,
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });
  await r.source.createIssue({ title: "Drop it", description: BODY("S"), state: "Ready" });

  await t.loop.tick();

  assert.equal(await stateOf(r.repo, "T-1"), "Needs input");
  assert.equal(t.pings.length, 1);
  assert.match(t.pings[0] ?? "", /T-1/);
  assert.match(t.pings[0] ?? "", /\.harnessd\/tasks\/T-1\.md/);
  assert.match(await taskFile(r.repo, "T-1"), /Drop the table\?/);
});

test("on markdown tasks, a record clears once a tick sees the issue elsewhere, and a hand move back shows none (MET-440)", async () => {
  const r = await fixture();
  // The default adapter replies with unusable plans: the plan is rejected twice.
  const t = setup({
    linear: r.source as unknown as FakeLinear,
    worktrees: r.worktrees,
    extra: {
      repoDir: r.repo,
      globalDir: r.globalDir,
      ship: shipPart,
      // The board read the tick already makes for a source with no tick read.
      studioBoard: async () => ({
        fetchedAt: new Date().toISOString(),
        issues: await r.source.listBoard(),
      }),
    },
  });
  const issue = await r.source.createIssue({
    title: "Agents show avatars",
    description: BODY("S"),
    state: "Ready",
  });

  await t.loop.tick();
  assert.equal(await stateOf(r.repo, issue.key), "Needs input");
  const first = (await t.memory.load()).needsInput?.[issue.id];
  assert.match(first?.reason ?? "", /^Plan rejected twice: /);
  assert.equal(t.loop.snapshot().needsInput?.[issue.id]?.at, first?.at, "the board and ctl see it");

  // The owner moves it on; a tick reads the markdown board and drops the record.
  await r.source.moveTo(issue.id, "Backlog");
  await t.loop.tick();
  assert.equal((await t.memory.load()).needsInput?.[issue.id], undefined);

  // A hand move back to Needs input shows no old reason or time.
  await r.source.moveTo(issue.id, "Needs input");
  await t.loop.tick();
  assert.equal((await t.memory.load()).needsInput?.[issue.id], undefined);
  assert.equal(t.loop.snapshot().needsInput?.[issue.id], undefined, "the board and ctl show none");
});
