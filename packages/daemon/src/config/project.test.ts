import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { ConfigError } from "@harnessd/shared";
import { loadConfig } from "./load.ts";
import { resolveAgentConfig, resolveFallbacks } from "./merge.ts";
import {
  createProject,
  findProjectForRepo,
  isProjectName,
  listProjects,
  loadConfigForRepo,
  PROJECT_NAME,
  projectConfigText,
  projectDir,
  projectsDir,
} from "./project.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fixture(files: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-project-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  return {
    root,
    home: join(root, "home"),
    globalDir: join(root, "home", ".harnessd"),
    repoA: join(root, "repos", "a"),
    repoB: join(root, "repos", "b"),
  };
}

function configError(message: string | RegExp) {
  return (e: unknown) =>
    e instanceof ConfigError &&
    (typeof message === "string" ? e.message === message : message.test(e.message));
}

test("a Project name is lowercase and starts with a letter or digit (D-091)", () => {
  assert.equal(PROJECT_NAME.test("harnessd"), true);
  for (const name of ["a", "a.b_c-d", "0", "x".repeat(64)]) assert.equal(isProjectName(name), true);
  for (const name of ["", "-a", ".a", "A", "a/b", "a b", "x".repeat(65)]) {
    assert.equal(isProjectName(name), false, name);
  }
});

test("Project folders live under <globalDir>/projects", async () => {
  const f = await fixture();
  assert.equal(projectsDir(f.globalDir), join(f.globalDir, "projects"));
  assert.equal(projectDir(f.globalDir, "app"), join(f.globalDir, "projects", "app"));
});

test("createProject writes config.toml, AGENTS.md, vault, state and coordinator", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": [
      "[agents.backend]",
      'model = "opus"',
      'character = "peep-07"',
      'skills = ["tdd"]',
      'fallback_harness = "codex"',
      'fallback_model = "gpt-5"',
    ].join("\n"),
  });
  await mkdir(f.repoA, { recursive: true });
  const project = await createProject({
    globalDir: f.globalDir,
    name: "app",
    repos: [f.repoA],
  });
  assert.equal(project.dir, projectDir(f.globalDir, "app"));
  for (const rel of ["config.toml", "AGENTS.md", "vault", "state", "coordinator"]) {
    assert.equal(
      (await stat(join(project.dir, rel))).isDirectory(),
      rel !== "config.toml" && rel !== "AGENTS.md",
    );
  }
  assert.equal(await readFile(join(project.dir, "AGENTS.md"), "utf8"), "# app\n");

  const text = await readFile(join(project.dir, "config.toml"), "utf8");
  assert.match(text, new RegExp(`^repos = \\["${f.repoA}"\\]$`, "m"));
  // The roster copy has every resolved field of every agent.
  assert.match(
    text,
    /\[agents\.backend\]\nrole = "backend"\nharness = "claude-code"\nmodel = "opus"\nfallback_harness = "codex"\nfallback_model = "gpt-5"\nskills = \["tdd"\]\ncharacter = "peep-07"/,
  );
  assert.match(
    text,
    /\[agents\.reviewer\]\nrole = "reviewer"\nharness = "codex"\nmodel = "gpt-6\.2-sol"/,
  );
  assert.match(text, /\[agents\.coordinator\]/);
});

test("projectConfigText writes the repos key and the default roster", async () => {
  const merged = await loadConfig({ globalDir: join(tmpdir(), "harnessd-no-such-home") });
  const text = projectConfigText(["/work/app"], merged);
  assert.match(text, /^repos = \["\/work\/app"\]$/m);
  assert.doesNotMatch(text, /fallbacks =/);
});

test("projectConfigText adds the default architect to a new Project once (D-109)", async () => {
  const merged = await loadConfig({ globalDir: join(tmpdir(), "harnessd-no-such-home") });
  const text = projectConfigText(["/work/app"], merged);
  assert.match(text, /\[roles\.architect\]\nkind = "architect"\nskills = \[/);
  assert.match(
    text,
    /\[agents\.architect\]\nrole = "architect"\nharness = "claude-code"\nmodel = "opus"\neffort = "high"\nlevel = "senior"/,
  );
  const withAgent = structuredClone(merged);
  withAgent.agents.architect = {
    name: "architect",
    role: "architect",
    harness: "claude-code",
    model: "sonnet",
    level: "senior",
    instructions: [],
  };
  const has = projectConfigText(["/work/app"], withAgent);
  assert.doesNotMatch(has, /\[roles\.architect\]/);
  assert.equal(has.match(/\[agents\.architect\]/g)?.length, 1);
  assert.doesNotMatch(has, /model = "opus"/);
});

test("findProjectForRepo compares after realpath and returns none without a match", async () => {
  const f = await fixture({
    "home/.harnessd/projects/alpha/config.toml": `repos = ["${join("ROOT", "repos", "a")}"]\n`,
    "home/.harnessd/projects/beta/config.toml": `repos = ["${join("ROOT", "repos", "b")}"]\n`,
  });
  const alpha = await readFile(join(f.globalDir, "projects", "alpha", "config.toml"), "utf8");
  const beta = await readFile(join(f.globalDir, "projects", "beta", "config.toml"), "utf8");
  await writeFile(
    join(f.globalDir, "projects", "alpha", "config.toml"),
    alpha.replaceAll("ROOT", f.root),
  );
  await writeFile(
    join(f.globalDir, "projects", "beta", "config.toml"),
    beta.replaceAll("ROOT", f.root),
  );
  await mkdir(f.repoA, { recursive: true });
  await mkdir(f.repoB, { recursive: true });

  assert.equal((await findProjectForRepo(f.globalDir, f.repoA))?.name, "alpha");
  assert.equal((await findProjectForRepo(f.globalDir, join(f.repoA, ".")))?.name, "alpha");
  assert.equal((await findProjectForRepo(f.globalDir, f.repoB))?.name, "beta");
  assert.equal(await findProjectForRepo(f.globalDir, join(f.root, "repos", "none")), undefined);
});

test("a repo listed in two Projects is a config error", async () => {
  const f = await fixture({
    "home/.harnessd/projects/alpha/config.toml": `repos = ["${join("ROOT", "repos", "a")}"]\n`,
    "home/.harnessd/projects/beta/config.toml": `repos = ["${join("ROOT", "repos", "a")}"]\n`,
  });
  for (const name of ["alpha", "beta"]) {
    const path = join(f.globalDir, "projects", name, "config.toml");
    await writeFile(path, (await readFile(path, "utf8")).replaceAll("ROOT", f.root));
  }
  await mkdir(f.repoA, { recursive: true });
  await assert.rejects(
    findProjectForRepo(f.globalDir, f.repoA),
    configError(/repos: .*repos\/a is listed in both Project "alpha" and Project "beta"/),
  );
});

test("listProjects sorts by name and skips folders without config.toml", async () => {
  const f = await fixture({
    "home/.harnessd/projects/beta/config.toml": `repos = ["/work/b"]\n`,
    "home/.harnessd/projects/alpha/config.toml": `repos = ["/work/a"]\n`,
    "home/.harnessd/projects/empty/AGENTS.md": "# empty\n",
  });
  assert.deepEqual(
    (await listProjects(f.globalDir)).map((p) => [p.name, p.repos]),
    [
      ["alpha", ["/work/a"]],
      ["beta", ["/work/b"]],
    ],
  );
  assert.deepEqual(await listProjects(join(f.root, "missing")), []);
});

test("a Project config.toml with [qa] is a config error when listed or loaded", async () => {
  const f = await fixture({
    "home/.harnessd/projects/alpha/config.toml":
      'repos = ["/work/a"]\n[qa]\ntest_command = "pnpm test"\n',
  });
  await assert.rejects(
    listProjects(f.globalDir),
    configError(/config\.toml: qa: not allowed in a Project config\.toml/),
  );
});

test("createProject refuses an existing name and a repo in another Project, writing nothing", async () => {
  const f = await fixture({
    "home/.harnessd/projects/alpha/config.toml": `repos = ["${"/work/a"}"]\n`,
  });
  await mkdir(f.repoA, { recursive: true });
  await mkdir(f.repoB, { recursive: true });

  await createProject({ globalDir: f.globalDir, name: "app", repos: [f.repoB] });
  const before = await readFile(join(projectDir(f.globalDir, "app"), "config.toml"), "utf8");
  await assert.rejects(
    createProject({ globalDir: f.globalDir, name: "app", repos: [f.repoA] }),
    /Project "app" already exists/,
  );
  await assert.rejects(
    createProject({ globalDir: f.globalDir, name: "other", repos: [f.repoB] }),
    /is already listed in Project "app"/,
  );
  assert.equal(await readFile(join(projectDir(f.globalDir, "app"), "config.toml"), "utf8"), before);
  await assert.rejects(
    createProject({ globalDir: f.globalDir, name: "bad name", repos: [f.repoA] }),
    /invalid Project name/,
  );
});

test("a global agent changed after the copy does not reach the Project (D-091)", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": '[agents.backend]\nmodel = "opus"\n',
  });
  await mkdir(f.repoA, { recursive: true });
  await createProject({ globalDir: f.globalDir, name: "app", repos: [f.repoA] });

  await writeFile(
    join(f.globalDir, "config.toml"),
    [
      "[agents.backend]",
      'model = "sonnet"',
      "",
      "[agents.docs]",
      'role = "backend"',
      'harness = "codex"',
    ].join("\n"),
  );

  const merged = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repoA });
  assert.equal(merged.agents.backend?.model, "opus");
  assert.equal(merged.agents.docs, undefined);
});

test("the roster copy keeps each agent's effective config: permissions, model resets, legacy fallbacks (review R1)", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": [
      "[agents.backend]",
      'harness = "opencode"',
      'fallback_harness = "claude-code"',
      'opencode_permission = { websearch = "deny", bash = { "git push*" = "deny", "*" = "allow" } }',
      "",
      "[agents.reviewer]",
      'model = ""',
      "",
      "[agents.qa]",
      'fallback_harness = "codex"',
      'fallback_model = "gpt-6.2-sol"',
      'character = "Careful."',
      "",
      "[agents.docs]",
      'role = "backend"',
      'harness = "codex"',
      'fallbacks = [{ harness = "claude-code", model = "opus" }]',
      'skills = ["tdd"]',
      "",
    ].join("\n"),
    "home/.harnessd/agents/frontend.md": "---\neffort: high\n---\nShip it small.\n",
  });
  await mkdir(f.repoA, { recursive: true });
  const globalOnly = await loadConfig({ globalDir: f.globalDir });
  await createProject({ globalDir: f.globalDir, name: "app", repos: [f.repoA] });
  const withProject = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repoA });

  assert.deepEqual(
    Object.keys(withProject.agents).sort(),
    [...Object.keys(globalOnly.agents), "architect"].sort(),
  );
  for (const name of Object.keys(globalOnly.agents)) {
    const { instructions: _a, ...before } = resolveAgentConfig(globalOnly, name);
    const { instructions: _b, ...after } = resolveAgentConfig(withProject, name);
    assert.deepEqual(after, before, name);
    assert.deepEqual(resolveFallbacks(after), resolveFallbacks(before), name);
    assert.deepEqual(
      withProject.agents[name]?.instructions.map((b) => b.text),
      globalOnly.agents[name]?.instructions.map((b) => b.text),
      name,
    );
  }
  assert.equal(withProject.agents.reviewer?.model, undefined);
  assert.equal(withProject.agents.backend?.opencode_permission?.websearch, "deny");
  assert.equal(withProject.agents.qa?.fallbacks, undefined);
  assert.equal(withProject.agents.qa?.fallback_harness, "codex");
});

test("concurrent adds of one repo under different names: exactly one Project (review R3)", async () => {
  const f = await fixture();
  await mkdir(f.repoA, { recursive: true });
  const results = await Promise.allSettled([
    createProject({ globalDir: f.globalDir, name: "alpha", repos: [f.repoA] }),
    createProject({ globalDir: f.globalDir, name: "beta", repos: [f.repoA] }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected");
  assert.match(String((rejected as PromiseRejectedResult).reason), /already listed in Project/);
  assert.equal((await listProjects(f.globalDir)).length, 1);
  assert.equal(await stat(join(projectsDir(f.globalDir), ".add.lock")).catch(() => null), null);
});

test("a lock left by a stopped add is never taken over: add fails, names it and writes nothing (review R3)", async () => {
  const f = await fixture({ "home/.harnessd/projects/.add.lock/pid": "999999999\n" });
  await mkdir(f.repoA, { recursive: true });
  await assert.rejects(
    createProject({ globalDir: f.globalDir, name: "app", repos: [f.repoA], lockWaitMs: 50 }),
    /\.add\.lock is left by process 999999999, which has stopped; remove it/,
  );
  assert.equal(await stat(projectDir(f.globalDir, "app")).catch(() => null), null);
  assert.equal(
    await readFile(join(projectsDir(f.globalDir), ".add.lock", "pid"), "utf8"),
    "999999999\n",
  );
});

test("a lock held by a live add makes a second add fail after the wait, writing nothing (review R3)", async () => {
  const f = await fixture({ "home/.harnessd/projects/.add.lock/pid": `${process.pid}\n` });
  await mkdir(f.repoA, { recursive: true });
  await assert.rejects(
    createProject({ globalDir: f.globalDir, name: "app", repos: [f.repoA], lockWaitMs: 50 }),
    /another Project add holds .*\.add\.lock/,
  );
  assert.equal(await stat(projectDir(f.globalDir, "app")).catch(() => null), null);
});

test("many concurrent adds of one repo: exactly one Project, the rest fail with the ownership error", async () => {
  const f = await fixture();
  await mkdir(f.repoA, { recursive: true });
  const names = ["a1", "a2", "a3", "a4", "a5", "a6"];
  const results = await Promise.allSettled(
    names.map((name) => createProject({ globalDir: f.globalDir, name, repos: [f.repoA] })),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of results) {
    if (r.status === "rejected") assert.match(String(r.reason), /already listed in Project/);
  }
  assert.equal((await listProjects(f.globalDir)).length, 1);
});
