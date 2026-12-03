import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { projectDir } from "@harnessd/daemon";
import { parseAddArgs, runProject } from "./project.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-project-cli-"));
  roots.push(root);
  const home = join(root, "home");
  const repoA = join(root, "repos", "a");
  const repoB = join(root, "repos", "b");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  return { root, home, repoA, repoB, env: { HARNESSD_HOME: home } };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

test("parseAddArgs takes a name and one or more --repo paths", () => {
  assert.deepEqual(parseAddArgs(["app", "--repo", "a", "--repo", "b"]), {
    name: "app",
    repos: ["a", "b"],
  });
  assert.equal(parseAddArgs([]), "expected a Project name");
  assert.equal(parseAddArgs(["-x"]), "expected a Project name");
  assert.equal(parseAddArgs(["app"]), "at least one --repo is required");
  assert.equal(parseAddArgs(["app", "--repo"]), "--repo: expected a path");
  assert.equal(parseAddArgs(["app", "--repo", "a", "extra"]), 'unexpected argument "extra"');
});

test("project add creates the Project and project list prints it", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", "repos/a", "--repo", "repos/b"], {
      ...c.io,
      cwd: f.root,
      env: f.env,
      isGitWorkTree: async () => true,
    }),
    0,
  );
  assert.deepEqual(c.err, []);
  assert.match(c.out[0] ?? "", /Created Project "app"/);
  const dir = projectDir(f.home, "app");
  const text = await readFile(join(dir, "config.toml"), "utf8");
  assert.match(text, new RegExp(`repos = \\["${f.repoA}", "${f.repoB}"\\]`));
  assert.equal((await stat(join(dir, "vault"))).isDirectory(), true);
  assert.equal((await stat(join(dir, "state"))).isDirectory(), true);
  assert.equal((await stat(join(dir, "coordinator"))).isDirectory(), true);

  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`app  ${f.repoA} ${f.repoB}`]);
  assert.deepEqual(list.err, []);
});

test("project list is empty and exits 0 with no Projects", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(await runProject(["list"], { ...c.io, env: f.env }), 0);
  assert.deepEqual(c.out, []);
  assert.deepEqual(c.err, []);
});

test("project list prints Projects in name order", async () => {
  const f = await fixture();
  for (const [name, repo] of [
    ["beta", f.repoB],
    ["alpha", f.repoA],
  ] as const) {
    const c = capture();
    assert.equal(
      await runProject(["add", name, "--repo", repo], {
        ...c.io,
        env: f.env,
        isGitWorkTree: async () => true,
      }),
      0,
    );
  }
  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`alpha  ${f.repoA}`, `beta  ${f.repoB}`]);
});

test("a missing name, a missing repo or a bad name is a usage error and writes nothing", async () => {
  const f = await fixture();
  for (const args of [["add"], ["add", "app"], ["add", "Bad Name", "--repo", f.repoA]]) {
    const c = capture();
    assert.equal(
      await runProject(args, { ...c.io, env: f.env, isGitWorkTree: async () => true }),
      2,
      args.join(" "),
    );
    assert.equal(c.err.length, 2);
  }
  assert.equal(
    await stat(join(f.home, "projects")).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test("an existing name exits 1 and leaves the Project as it was", async () => {
  const f = await fixture();
  const first = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", f.repoA], {
      ...first.io,
      env: f.env,
      isGitWorkTree: async () => true,
    }),
    0,
  );
  const before = await readFile(join(projectDir(f.home, "app"), "config.toml"), "utf8");
  const again = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", f.repoB], {
      ...again.io,
      env: f.env,
      isGitWorkTree: async () => true,
    }),
    1,
  );
  assert.equal(again.err.length, 1);
  assert.match(again.err[0] ?? "", /Project "app" already exists/);
  assert.equal(await readFile(join(projectDir(f.home, "app"), "config.toml"), "utf8"), before);
});

test("a repo listed in another Project exits 1 and writes nothing", async () => {
  const f = await fixture();
  const first = capture();
  assert.equal(
    await runProject(["add", "alpha", "--repo", f.repoA], {
      ...first.io,
      env: f.env,
      isGitWorkTree: async () => true,
    }),
    0,
  );
  const second = capture();
  assert.equal(
    await runProject(["add", "beta", "--repo", f.repoA], {
      ...second.io,
      env: f.env,
      isGitWorkTree: async () => true,
    }),
    1,
  );
  assert.equal(second.err.length, 1);
  assert.match(second.err[0] ?? "", /already listed in Project "alpha"/);
  assert.equal(
    await stat(projectDir(f.home, "beta")).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test("a path that is not a git work tree exits 1 and writes nothing", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(await runProject(["add", "app", "--repo", f.repoA], { ...c.io, env: f.env }), 1);
  assert.equal(c.err.length, 1);
  assert.match(c.err[0] ?? "", /is not a git work tree/);
  assert.equal(
    await stat(projectDir(f.home, "app")).then(
      () => true,
      () => false,
    ),
    false,
  );
});
