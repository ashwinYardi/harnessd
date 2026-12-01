import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isNetworkError } from "../net-error.ts";
import { MarkdownSourceError, MarkdownTaskSource } from "./markdown.ts";
import type { TaskGit } from "./task-git.ts";

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function fixture(options: { git?: TaskGit; log?: (l: string) => void } = {}) {
  const repo = await mkdtemp(join(tmpdir(), "harnessd-md-"));
  roots.push(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.email", "t@example.com");
  sh(repo, "config", "user.name", "t");
  await writeFile(join(repo, "README.md"), "hi\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "init");
  let tick = 0;
  const source = new MarkdownTaskSource({
    repoDir: repo,
    now: () => new Date(Date.UTC(2026, 11, 1, 10, 0, tick++)),
    ...(options.git ? { git: options.git } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
  return { repo, source };
}

const BODY = "## Why\n\nBecause.\n\n## Done when\n\n- [ ] a\n- [x] b\n\n## Links\n\n- none";

test("keys count up from the highest T-number and are never reused", async () => {
  const { repo, source } = await fixture();
  const a = await source.createIssue({ title: "A", state: "Ready", description: BODY });
  const b = await source.createIssue({ title: "B", state: "Backlog" });
  assert.deepEqual([a.key, b.key], ["T-1", "T-2"]);
  assert.equal(a.id, a.key);
  assert.equal(a.url, ".harnessd/tasks/T-1.md");
  await source.updateIssue("T-2", { stateId: "Canceled" });
  const c = await source.createIssue({ title: "C", state: "Backlog" });
  assert.equal(c.key, "T-3");
  assert.deepEqual((await readdir(join(repo, ".harnessd/tasks"))).sort(), [
    "T-1.md",
    "T-2.md",
    "T-3.md",
  ]);
  const board = await source.listBoard();
  assert.deepEqual(
    board.map((i) => i.key),
    ["T-1", "T-3"],
  );
});

test("a hand-made file with a higher number moves the next key past it", async () => {
  const { repo, source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready" });
  await writeFile(
    join(repo, ".harnessd/tasks/T-9.md"),
    "---\nkey: T-9\ntitle: hand\nstate: Ready\norder: 9\n---\n\nbody\n",
  );
  assert.equal((await source.createIssue({ title: "B", state: "Ready" })).key, "T-10");
});

test("a read gives the Issue fields, size from frontmatter first and body second", async () => {
  const { repo, source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready", description: `${BODY}\n\n**Size**: L` });
  let issue = await source.getIssue("t-1");
  assert.equal(issue.size, "L");
  assert.deepEqual(issue.doneWhen, [
    { text: "a", checked: false },
    { text: "b", checked: true },
  ]);
  const path = join(repo, ".harnessd/tasks/T-1.md");
  const text = await readFile(path, "utf8");
  await writeFile(path, text.replace("blocks: []", "blocks: []\nsize: S\narea: ui"));
  issue = await source.getIssue("T-1");
  assert.equal(issue.size, "S");
  assert.deepEqual(issue.labels, ["ui"]);
  await assert.rejects(source.getIssue("T-99"), { code: "not_found" });
  await assert.rejects(source.getIssue("../x"), { code: "not_found" });
});

test("comments round trip, and the description and Done when edits never touch them", async () => {
  const { source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready", description: BODY });
  assert.equal(await source.comment("T-1", "from loop"), "T-1#1");
  assert.equal(await source.comment("T-1", "from app\n\nmore", "owner"), "T-1#2");
  await source.updateDescription("T-1", "## Why\n\nNew.\n\n## Done when\n\n- [ ] z");
  const issue = await source.getIssue("T-1");
  assert.equal(issue.description.includes("Comments"), false);
  assert.deepEqual(issue.doneWhen, [{ text: "z", checked: false }]);
  assert.equal(await source.comment("T-1", "third"), "T-1#3");
  await assert.rejects(source.updateDescription("T-1", "x\n## Comments\ny"), { code: "invalid" });
});

test("the file holds the comment entries as written", async () => {
  const { repo, source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready", description: BODY });
  await source.comment("T-1", "hello", "owner");
  const text = await readFile(join(repo, ".harnessd/tasks/T-1.md"), "utf8");
  assert.match(text, /\n## Comments\n\n### 2026-12-01T10:00:\d\d\.000Z · owner\n\nhello\n$/);
});

test("blockedBy comes from every file's blocks, minus Done and Canceled", async () => {
  const { source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready" });
  await source.createIssue({ title: "B", state: "Ready" });
  await source.createIssue({ title: "C", state: "Ready" });
  await source.createBlocksRelation("T-1", "T-3");
  await source.createBlocksRelation("T-1", "T-3");
  await source.createBlocksRelation("T-2", "T-3");
  assert.deepEqual((await source.getIssue("T-3")).blockedBy, ["T-1", "T-2"]);
  assert.deepEqual(
    (await source.listReady()).map((i) => i.key),
    ["T-1", "T-2"],
  );
  await source.moveTo("T-1", "Done");
  await source.updateIssue("T-2", { stateId: "Canceled" });
  assert.deepEqual((await source.getIssue("T-3")).blockedBy, []);
  assert.deepEqual(
    (await source.listReady()).map((i) => i.key),
    ["T-3"],
  );
  const linked = (await source.listReadyContaining(""))[0];
  assert.deepEqual(
    linked?.blockers.map((b) => [b.key, b.state]),
    [
      ["T-1", "Done"],
      ["T-2", "Canceled"],
    ],
  );
  await assert.rejects(source.createBlocksRelation("T-1", "T-1"), { code: "invalid" });
});

test("createSubIssue sets the parent, copies area and labels, and lists in creation order", async () => {
  const { source } = await fixture();
  await source.createIssue({ title: "Parent", state: "Ready" });
  await source.updateIssue("T-1", { labelIds: ["ui", "scope:full"] });
  const one = await source.createSubIssue("T-1", {
    title: "Part 1",
    description: "**Size**: S",
    state: "Backlog",
    labels: ["ui"],
  });
  await source.createSubIssue("T-1", { title: "Part 2", description: "x", state: "Backlog" });
  assert.equal(one.parentKey, "T-1");
  assert.deepEqual(one.labels, ["ui", "scope:full"]);
  assert.equal(one.size, "S");
  assert.deepEqual(
    (await source.listChildren("T-1")).map((c) => c.key),
    ["T-2", "T-3"],
  );
  assert.deepEqual(
    (await source.listBoardChildren("T-1")).map((c) => c.parentKey),
    ["T-1", "T-1"],
  );
  await assert.rejects(
    source.createSubIssue("T-1", {
      title: "x",
      description: "",
      state: "Backlog",
      labels: ["infra"],
    }),
    { code: "invalid" },
  );
});

test("listReady sorts by order, then priority, then created", async () => {
  const { source } = await fixture();
  for (const t of ["A", "B", "C", "D"]) await source.createIssue({ title: t, state: "Ready" });
  await source.updateIssue("T-4", { sortOrder: 0.5 });
  await source.updateIssue("T-2", { sortOrder: 3, priority: 1 });
  await source.updateIssue("T-3", { sortOrder: 3, priority: 2 });
  assert.deepEqual(
    (await source.listReady()).map((i) => i.key),
    ["T-4", "T-1", "T-2", "T-3"],
  );
  assert.equal((await source.listBoard()).find((c) => c.key === "T-4")?.sortOrder, 0.5);
});

test("listReadyContaining finds Ready by text and Needs input by both texts", async () => {
  const { source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready", description: "alpha beta" });
  await source.createIssue({ title: "B", state: "Needs input", description: "alpha beta" });
  await source.createIssue({ title: "C", state: "Needs input", description: "alpha" });
  assert.deepEqual(
    (await source.listReadyContaining("alpha")).map((i) => i.key),
    ["T-1"],
  );
  assert.deepEqual(
    (await source.listReadyContaining("alpha", "beta")).map((i) => i.key),
    ["T-1", "T-2"],
  );
});

test("the board hides Canceled and Done older than 7 days", async () => {
  const { repo, source } = await fixture();
  await source.createIssue({ title: "A", state: "Done" });
  await source.createIssue({ title: "B", state: "Backlog" });
  await source.createIssue({ title: "C", state: "Canceled" });
  assert.deepEqual(
    (await source.listBoard()).map((i) => i.key),
    ["T-1", "T-2"],
  );
  const later = new MarkdownTaskSource({
    repoDir: repo,
    now: () => new Date(Date.UTC(2026, 11, 20)),
  });
  assert.deepEqual(
    (await later.listBoard()).map((i) => i.key),
    ["T-2"],
  );
});

test("every change commits to harnessd/tasks and leaves HEAD and the index alone", async () => {
  const { repo, source } = await fixture();
  const head = sh(repo, "rev-parse", "HEAD");
  const index = sh(repo, "ls-files", "-s");
  await source.createIssue({ title: "A", state: "Ready" });
  await source.comment("T-1", "x");
  await source.moveTo("T-1", "In Progress");
  assert.equal(sh(repo, "rev-list", "--count", "refs/heads/harnessd/tasks"), "3");
  assert.equal(
    sh(repo, "log", "-1", "--format=%s", "refs/heads/harnessd/tasks"),
    "tasks: T-1 updated",
  );
  assert.match(
    sh(repo, "show", "refs/heads/harnessd/tasks:.harnessd/tasks/T-1.md"),
    /state: "In Progress"/,
  );
  assert.equal(sh(repo, "rev-parse", "HEAD"), head);
  assert.equal(sh(repo, "ls-files", "-s"), index);
  assert.equal(sh(repo, "status", "--porcelain"), "");
  assert.equal(sh(repo, "remote").length, 0);
});

test("a hand edit lands in the next commit", async () => {
  const { repo, source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready" });
  await writeFile(join(repo, ".harnessd/tasks/notes.md"), "hand note\n");
  await source.createIssue({ title: "B", state: "Ready" });
  assert.equal(sh(repo, "show", "refs/heads/harnessd/tasks:.harnessd/tasks/notes.md"), "hand note");
});

test("a file that fails to parse is skipped and logged once per content", async () => {
  const lines: string[] = [];
  const { repo, source } = await fixture({ log: (l) => lines.push(l) });
  await source.createIssue({ title: "A", state: "Ready" });
  const bad = join(repo, ".harnessd/tasks/T-5.md");
  await writeFile(bad, "garbage");
  assert.deepEqual(
    (await source.listBoard()).map((i) => i.key),
    ["T-1"],
  );
  await source.listBoard();
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /T-5\.md.*no frontmatter/);
  await writeFile(bad, "other garbage");
  await source.listBoard();
  assert.equal(lines.length, 2);
});

test("writes run one at a time: parallel creates get distinct keys", async () => {
  const { source } = await fixture();
  const made = await Promise.all(
    Array.from({ length: 8 }, (_, i) => source.createIssue({ title: `t${i}`, state: "Backlog" })),
  );
  assert.equal(new Set(made.map((m) => m.key)).size, 8);
});

test("a git commit failure is a code-class error that never reads as a network error", async () => {
  const git: TaskGit = {
    async ensureExcluded() {},
    async tip() {
      return undefined;
    },
    async commit() {
      const e = new Error("git commit-tree failed: fatal: bad object");
      e.name = "TaskGitError";
      throw e;
    },
  };
  const { source } = await fixture({ git });
  const error = await source.createIssue({ title: "A", state: "Ready" }).catch((e: unknown) => e);
  assert.ok(error instanceof MarkdownSourceError);
  assert.equal((error as MarkdownSourceError).code, "git");
  assert.equal(isNetworkError(error), false);
});

test("probe reads the folder and the ref, and fails on a git error", async () => {
  const { source } = await fixture();
  assert.match(await source.probe(), /^0 tasks, no commits yet$/);
  await source.createIssue({ title: "A", state: "Ready" });
  assert.match(await source.probe(), /^1 task, refs\/heads\/harnessd\/tasks$/);
  const outside = await mkdtemp(join(tmpdir(), "harnessd-md-nogit-"));
  roots.push(outside);
  await assert.rejects(new MarkdownTaskSource({ repoDir: outside }).probe(), { code: "fs" });
  assert.equal("resetConnections" in source, false);
});

test("invalid input is rejected before any write", async () => {
  const { source } = await fixture();
  await assert.rejects(source.createIssue({ title: " ", state: "Ready" }), { code: "invalid" });
  await assert.rejects(source.createIssue({ title: "A", state: "Nope" }), { code: "invalid" });
  await assert.rejects(source.createIssue({ title: "A", state: "Ready", priority: 7 }), {
    code: "invalid",
  });
  assert.deepEqual(await source.listBoard(), []);
});

test("the resolvers: findState, and labelIdsAfter swaps the area label", async () => {
  const { source } = await fixture();
  await source.createIssue({ title: "A", state: "Ready" });
  await source.updateIssue("T-1", { labelIds: ["ui", "scope:full"] });
  assert.equal(await source.findState("", "in progress"), "In Progress");
  assert.equal(await source.findState("", "nope"), undefined);
  assert.deepEqual(await source.labelIdsAfter("T-1", { add: "infra" }), ["scope:full", "infra"]);
  assert.deepEqual(await source.labelIdsAfter("T-1", { remove: "scope:full" }), ["ui"]);
});
