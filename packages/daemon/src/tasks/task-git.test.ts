import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createTaskGit, TASKS_REF } from "./task-git.ts";

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function gitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-taskgit-"));
  roots.push(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "t");
  await writeFile(join(dir, "README.md"), "hi\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return dir;
}

test("a commit lands on harnessd/tasks and leaves HEAD, the index and the tree alone", async () => {
  const repo = await gitRepo();
  const git = createTaskGit(repo);
  await git.ensureExcluded();
  await mkdir(join(repo, ".harnessd/tasks"), { recursive: true });
  await writeFile(join(repo, ".harnessd/tasks/T-1.md"), "one\n");
  const head = sh(repo, "rev-parse", "HEAD");
  const index = sh(repo, "ls-files", "-s");

  assert.equal(await git.tip(), undefined);
  assert.equal(await git.commit("tasks: T-1 created"), true);
  const first = await git.tip();
  assert.ok(first);
  assert.equal(sh(repo, "rev-parse", TASKS_REF), first);
  assert.equal(sh(repo, "show", `${TASKS_REF}:.harnessd/tasks/T-1.md`), "one");

  await writeFile(join(repo, ".harnessd/tasks/T-2.md"), "two\n");
  assert.equal(await git.commit("tasks: T-2 created"), true);
  assert.equal(sh(repo, "rev-parse", `${TASKS_REF}^`), first);
  assert.equal(
    sh(repo, "ls-tree", "--name-only", TASKS_REF, ".harnessd/tasks/"),
    ".harnessd/tasks/T-1.md\n.harnessd/tasks/T-2.md",
  );

  assert.equal(sh(repo, "rev-parse", "HEAD"), head);
  assert.equal(sh(repo, "ls-files", "-s"), index);
  assert.equal(sh(repo, "branch", "--show-current"), "main");
  assert.equal(sh(repo, "status", "--porcelain"), "");
});

test("a commit with no change makes no new commit", async () => {
  const repo = await gitRepo();
  const git = createTaskGit(repo);
  await mkdir(join(repo, ".harnessd/tasks"), { recursive: true });
  await writeFile(join(repo, ".harnessd/tasks/T-1.md"), "one\n");
  await git.commit("a");
  const tip = await git.tip();
  assert.equal(await git.commit("b"), false);
  assert.equal(await git.tip(), tip);
});

test("the exclude line is added once and .gitignore is untouched", async () => {
  const repo = await gitRepo();
  const git = createTaskGit(repo);
  await git.ensureExcluded();
  await createTaskGit(repo).ensureExcluded();
  const exclude = await readFile(join(repo, ".git/info/exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((l) => l === ".harnessd/tasks/").length, 1);
  await assert.rejects(readFile(join(repo, ".gitignore")), /ENOENT/);
});

test("a commit outside a git repo throws", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-nogit-"));
  roots.push(dir);
  await assert.rejects(createTaskGit(dir).commit("x"), /git .* failed/);
});
