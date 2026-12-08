import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { resolveTaskSource } from "@harnessd/shared";
import { loadConfigForRepo, projectDir, projectsDir } from "../config/project.ts";
import { type AddProjectInput, addProject, ProjectAddError } from "./add.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harnessd-add-")));
  roots.push(root);
  const globalDir = join(root, "home");
  const repoA = join(root, "repos", "a");
  const repoB = join(root, "repos", "b");
  await mkdir(join(repoA, "sub"), { recursive: true });
  await mkdir(repoB, { recursive: true });
  // Each repo folder is its own git root in these tests.
  const gitRoot = async (dir: string) =>
    dir.startsWith(repoA) ? repoA : dir.startsWith(repoB) ? repoB : undefined;
  const add = (input: Partial<AddProjectInput>) =>
    addProject({ globalDir, name: "app", repos: [repoA], gitRoot, ...input });
  return { root, globalDir, repoA, repoB, gitRoot, add };
}

async function refused(promise: Promise<unknown>, code: string): Promise<ProjectAddError> {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof ProjectAddError, String(e));
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

test("addProject stores each repo as its git root, once, and builds the Project", async () => {
  const f = await fixture();
  const project = await f.add({ repos: [join(f.repoA, "sub"), f.repoA, f.repoB] });
  assert.deepEqual(project.repos, [f.repoA, f.repoB]);
  assert.equal(project.dir, projectDir(f.globalDir, "app"));
  const text = await readFile(join(project.dir, "config.toml"), "utf8");
  assert.match(text, /\[agents\.backend\]/, "the roster copy");
  assert.doesNotMatch(text, /task_source/, "no task source unless one is asked for");
  for (const sub of ["vault", "state", "coordinator"]) {
    assert.equal(await exists(join(project.dir, sub)), true, sub);
  }
});

test("addProject resolves a relative repo against cwd", async () => {
  const f = await fixture();
  const project = await f.add({ repos: ["repos/b"], cwd: f.root });
  assert.deepEqual(project.repos, [f.repoB]);
});

test("a linear task source writes task_source and [linear] team_id and project", async () => {
  const f = await fixture();
  const project = await f.add({
    taskSource: "linear",
    linear: { teamId: "MET", project: "harnessd" },
  });
  const text = await readFile(join(project.dir, "config.toml"), "utf8");
  assert.match(text, /^task_source = "linear"$/m);
  assert.match(text, /^\[linear\]\nteam_id = "MET"\nproject = "harnessd"\nadopted = false$/m);
  const merged = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repoA });
  assert.equal(resolveTaskSource(merged), "linear");
  assert.equal(merged.linear.team_id, "MET");
  assert.equal(merged.linear.project, "harnessd");
  assert.equal(merged.linear.adopted, false);
});

test("a linear task source with no project writes only team_id", async () => {
  const f = await fixture();
  const project = await f.add({ taskSource: "linear", linear: { teamId: "MET" } });
  const text = await readFile(join(project.dir, "config.toml"), "utf8");
  assert.match(text, /^\[linear\]\nteam_id = "MET"\nadopted = false\n\n/m);
  assert.doesNotMatch(text, /^project = /m);
  assert.doesNotMatch(text, /^adopted = true$/m);
});

test("a markdown task source writes task_source and no [linear] table", async () => {
  const f = await fixture();
  const project = await f.add({ taskSource: "markdown" });
  const text = await readFile(join(project.dir, "config.toml"), "utf8");
  assert.match(text, /^task_source = "markdown"$/m);
  assert.doesNotMatch(text, /\[linear\]/);
  const merged = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repoA });
  assert.equal(resolveTaskSource(merged), "markdown");
});

test("bad input is refused with a code and writes nothing", async () => {
  const f = await fixture();
  await refused(f.add({ name: "Bad Name" }), "invalid_name");
  await refused(f.add({ repos: [] }), "no_repo");
  await refused(f.add({ taskSource: "linear" }), "invalid_task_source");
  await refused(f.add({ taskSource: "linear", linear: { teamId: " " } }), "invalid_task_source");
  await refused(
    f.add({ taskSource: "markdown", linear: { teamId: "MET" } }),
    "invalid_task_source",
  );
  await refused(f.add({ repos: [join(f.root, "elsewhere")] }), "not_a_repo");
  assert.equal(await exists(projectsDir(f.globalDir)), false);
});

test("a git root that does not exist is not a repo; the input path is never used instead", async () => {
  const f = await fixture();
  await refused(f.add({ gitRoot: async () => join(f.root, "gone") }), "not_a_repo");
});

test("an existing name and a repo in another Project are refused and change nothing", async () => {
  const f = await fixture();
  await f.add({});
  const before = await readFile(join(projectDir(f.globalDir, "app"), "config.toml"), "utf8");
  await refused(f.add({ repos: [f.repoB] }), "project_exists");
  const err = await refused(f.add({ name: "other" }), "repo_in_project");
  assert.match(err.message, /already listed in Project "app"/);
  assert.equal(await readFile(join(projectDir(f.globalDir, "app"), "config.toml"), "utf8"), before);
  assert.deepEqual(await readdir(projectsDir(f.globalDir)), ["app"]);
});

test("a held lock is never taken over: the add fails after the wait and writes nothing", async () => {
  const f = await fixture();
  await mkdir(join(projectsDir(f.globalDir), ".add.lock"), { recursive: true });
  await writeFile(join(projectsDir(f.globalDir), ".add.lock", "pid"), `${process.pid}\n`);
  await refused(f.add({ lockWaitMs: 50 }), "lock_held");
  assert.equal(await exists(projectDir(f.globalDir, "app")), false);
  assert.equal(await exists(join(projectsDir(f.globalDir), ".add.lock", "pid")), true);
});

test("the add builds in .<name>.tmp and renames it; no temp folder is left", async () => {
  const f = await fixture();
  // A temp folder a crashed add left is replaced, not reused.
  await mkdir(join(projectsDir(f.globalDir), ".app.tmp", "junk"), { recursive: true });
  await f.add({});
  assert.deepEqual(await readdir(projectsDir(f.globalDir)), ["app"]);
  assert.equal(await exists(join(projectDir(f.globalDir, "app"), "junk")), false);
});

test("concurrent adds of one repo: one wins, the rest get repo_in_project", async () => {
  const f = await fixture();
  const results = await Promise.allSettled(["a1", "a2", "a3", "a4"].map((name) => f.add({ name })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of results) {
    if (r.status === "rejected")
      assert.equal((r.reason as ProjectAddError).code, "repo_in_project");
  }
});

test("a failing onCreated removes the folder under the held lock; the same add works again (review R1)", async () => {
  const f = await fixture();
  let sawFolder = false;
  const err = await f
    .add({
      taskSource: "markdown",
      onCreated: async (project) => {
        sawFolder = await exists(join(project.dir, "config.toml"));
        // The lock is still held while the live start runs.
        assert.equal(await exists(join(projectsDir(f.globalDir), ".add.lock")), true);
        throw new Error("live start failed");
      },
    })
    .then(
      () => assert.fail("expected the add to fail"),
      (e: unknown) => e as Error,
    );
  assert.equal(err.message, "live start failed");
  assert.equal(sawFolder, true);
  assert.deepEqual(await readdir(projectsDir(f.globalDir)), [], "no folder, temp, trash or lock");
  const again = await f.add({ taskSource: "markdown", onCreated: async () => undefined });
  assert.equal(again.name, "app");
});

test("another add waiting on the lock cannot stop the rollback (review R1)", async () => {
  const f = await fixture();
  let other: Promise<unknown> | undefined;
  await assert.rejects(
    f.add({
      lockWaitMs: 50,
      onCreated: async () => {
        // Another add starts now and waits for the lock longer than its own wait.
        other = f.add({ name: "other", repos: [f.repoB], lockWaitMs: 5_000 });
        await new Promise((r) => setTimeout(r, 200));
        throw new Error("live start failed");
      },
    }),
    /live start failed/,
  );
  await other;
  assert.deepEqual(await readdir(projectsDir(f.globalDir)), ["other"]);
  // The name is free again: the retry does not answer project_exists.
  const again = await f.add({});
  assert.equal(again.name, "app");
});
