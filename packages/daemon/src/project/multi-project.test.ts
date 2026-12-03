// MET-406: one daemon runs one loop per Project under the global scheduler. Three markdown
// fixture Projects in temp repos, a temp HARNESSD_HOME and fake adapters with run ends the
// test controls. No real harness, network or GitHub call runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createApp, type DaemonApp, type RunChecks } from "../app.ts";
import { loadConfig } from "../config/load.ts";
import { createProject, loadConfigForRepo } from "../config/project.ts";
import { createFilePauseStore } from "../control/pause.ts";
import {
  BODY,
  cleanupRoots,
  fakeAdapter,
  fakeGitHub,
  plan,
  roots,
  settle,
  TEST_GIT_TIMEOUT_MS,
} from "../coordinator/loop-fakes.test-util.ts";
import type { SelfUpdater } from "../selfupdate/index.ts";
import { startDaemon } from "../server/daemon.ts";
import { locateHarness } from "../status/status.ts";
import { MarkdownTaskSource } from "../tasks/markdown.ts";
import { defaultTaskSources, type TaskSourceRegistry } from "../tasks/registry.ts";

after(cleanupRoots);

type Fake = ReturnType<typeof fakeAdapter>;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, timeout: TEST_GIT_TIMEOUT_MS, stdio: "ignore" });
}

/** A repo with one commit, a .harnessd folder and the given Ready tasks. */
async function repoWithTasks(root: string, name: string, tasks: number): Promise<string> {
  const repo = join(root, name);
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test Owner");
  git(repo, "config", "user.email", "owner@example.test");
  await writeFile(join(repo, "README.md"), `${name}\n`);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const source = new MarkdownTaskSource({ repoDir: repo });
  for (let i = 0; i < tasks; i++) {
    await source.createIssue({
      title: `${name} task ${i + 1}`,
      description: BODY("M"),
      state: "Ready",
    });
  }
  return repo;
}

/**
 * Three Projects a, b and c, each with its own repo and fake adapter. `global` is the global
 * config.toml; `repoConfig` each repo's own layer.
 */
async function threeProjects(options: {
  global: string;
  repoConfig?: Record<string, string>;
  tasks?: Record<string, number>;
  /** The plan each task gets: its key and the parts. */
  parts?: number;
  selfUpdater?: SelfUpdater;
  checks?: RunChecks;
  env?: NodeJS.ProcessEnv;
  identicalRepos?: boolean;
  projectConfig?: Record<string, string>;
  onRunStart?: (active: ReadonlyMap<string, number>) => void;
  /** Projects that dispatch through the daemon's own adapters, not a fake. */
  realAdapters?: string[];
  taskSources?: TaskSourceRegistry;
}) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-multi-"));
  roots.push(root);
  const globalDir = join(root, "home");
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(globalDir, "config.toml"), options.global);
  const names = ["a", "b", "c"];
  const fakes: Record<string, Fake> = {};
  const repos: Record<string, string> = {};
  for (const name of names) {
    const count = options.tasks?.[name] ?? 1;
    const repo = await repoWithTasks(
      root,
      options.identicalRepos ? join(name, "repo") : `repo-${name}`,
      count,
    );
    repos[name] = repo;
    const config = options.repoConfig?.[name];
    if (config !== undefined) await writeFile(join(repo, ".harnessd", "config.toml"), config);
    const project = await createProject({ globalDir, name, repos: [repo] });
    await writeFile(join(project.dir, "AGENTS.md"), `Project ${name} fixture instructions.\n`);
    const projectConfig = options.projectConfig?.[name];
    if (projectConfig !== undefined) {
      await writeFile(
        join(project.dir, "config.toml"),
        `repos = [${JSON.stringify(repo)}]\n${projectConfig}`,
      );
    }
    const parts = Array.from(
      { length: options.parts ?? 1 },
      (_, i) =>
        ["backend", "S", `${options.identicalRepos ? "same" : name} part ${i + 1}`] as [
          string,
          string,
          string,
        ],
    );
    const plans: Record<string, string> = {};
    for (let i = 1; i <= count; i++) plans[`T-${i}`] = plan(...parts);
    fakes[name] = fakeAdapter({ plans });
  }
  const active = new Map<string, number>();
  const logs: string[] = [];
  const uiDir = join(root, "ui");
  await mkdir(uiDir);
  const env = { ...options.env, HARNESSD_HOME: globalDir };
  const app = await createApp({
    repoDir: repos.a as string,
    globalDir,
    env,
    config: await loadConfig({ globalDir }),
    status: { repoDir: repos.a as string, globalDir, env },
    checks: options.checks ?? (async () => []),
    log: (line) => logs.push(line),
    github: fakeGitHub().github,
    intervalMs: 3_600_000,
    permissionMode: "default",
    uiDir,
    adapters: ({ name }) => {
      if (options.realAdapters?.includes(name)) return undefined;
      const adapter = (fakes[name] as Fake).adapter;
      return {
        "claude-code": {
          ...adapter,
          start(task, cwd) {
            const run = adapter.start(task, cwd);
            active.set(name, (active.get(name) ?? 0) + 1);
            options.onRunStart?.(active);
            const release = () => active.set(name, (active.get(name) ?? 1) - 1);
            void run.result.then(release, release);
            return run;
          },
        },
      };
    },
    ...(options.selfUpdater ? { selfUpdater: options.selfUpdater } : {}),
    ...(options.taskSources ? { taskSources: options.taskSources } : {}),
    // No CLI limit read: only the runs report a limit.
    limits: {
      has: () => false,
      read: () => assert.fail("no limit read"),
      recent: () => assert.fail("no limit read"),
      last: () => undefined,
      onRead: () => () => undefined,
    },
  });
  await app.prepare();
  await app.begin(await (options.checks?.(app.options) ?? []));
  return { app, fakes, repos, logs, globalDir };
}

/** The part runs open now: started and not yet finished. */
function open(fake: Fake): number {
  return fake.pending.filter((run) => !finished.has(run)).length;
}
const finished = new WeakSet<object>();

function finish(
  fake: Fake,
  index: number,
  status: "ok" | "error" | "limited" = "error",
  resetAt?: string,
) {
  const run = fake.pending[index];
  assert.ok(run, `run ${index} has started`);
  finished.add(run);
  run.finish(status, status === "ok" ? undefined : `${status} on purpose`, undefined, resetAt);
}

/** Ticks every Project loop once and lets the started runs reach the adapter. */
async function tick(app: DaemonApp): Promise<void> {
  await app.loops.tick();
  await settle();
}

async function close(app: DaemonApp, fakes: Record<string, Fake>): Promise<void> {
  for (const fake of Object.values(fakes)) {
    for (const [i, run] of fake.pending.entries()) if (!finished.has(run)) finish(fake, i);
  }
  await app.loops.idle();
  app.close();
}

test("one daemon builds one loop per Project, each with its own source, queue and paths", async () => {
  const { app, fakes, repos, globalDir } = await threeProjects({
    global: "[limits]\nmax_projects = 3\nmax_runs = 4\n",
  });
  try {
    const projects = app.projects();
    assert.deepEqual(
      projects.map((p) => [p.name, p.state, p.primary]),
      [
        ["a", "running", true],
        ["b", "running", false],
        ["c", "running", false],
      ],
    );
    assert.deepEqual(
      projects.map((p) => p.projectDir),
      ["a", "b", "c"].map((n) => join(globalDir, "projects", n)),
    );
    assert.equal(app.loops.list().length, 3);
    await tick(app);
    // Each Project read its own Ready queue: its own task, in its own repo's worktree.
    for (const name of ["a", "b", "c"]) {
      const fake = fakes[name] as Fake;
      assert.equal(fake.pending.length, 1, `${name} started its part`);
      const run = fake.pending[0];
      assert.ok(run);
      assert.match(run.task.prompt, new RegExp(`${name} part 1`));
      assert.match(
        await readFile(join(run.cwd, "AGENTS.md"), "utf8"),
        new RegExp(`Project ${name} fixture instructions`),
      );
      const mcp = JSON.parse(await readFile(join(run.cwd, ".mcp.json"), "utf8"));
      assert.deepEqual(mcp.mcpServers["harnessd-memory"].args, [
        "mcp",
        "memory",
        "--workspace",
        repos[name],
      ]);
      assert.equal(run.task.env?.HARNESSD_HOME, globalDir);
      assert.match(
        await readFile(join(globalDir, "projects", name, "state", "loop.json"), "utf8"),
        /"inFlight"/,
      );
      assert.ok(
        fake.tasks.some((t) => t.id.startsWith("grill-T-1")),
        `${name} grilled its own task`,
      );
    }
    assert.notEqual(repos.a, repos.b);
  } finally {
    await close(app, fakes);
  }
});

test("max_projects 2: only two Projects build and the third logs its wait line", async () => {
  const { app, fakes, logs } = await threeProjects({ global: "[limits]\nmax_projects = 2\n" });
  try {
    await tick(app);
    assert.equal(open(fakes.a as Fake), 1);
    assert.equal(open(fakes.b as Fake), 1);
    assert.equal((fakes.c as Fake).tasks.length, 0, "c starts no run, not even a grill");
    assert.ok(
      logs.some((line) => line === "c waits, a, b are building"),
      logs.join("\n"),
    );
    // A second tick logs no second wait line: the holder set did not change.
    await tick(app);
    assert.equal(logs.filter((line) => line.includes("c waits")).length, 1);
    assert.equal((fakes.c as Fake).tasks.length, 0);
  } finally {
    await close(app, fakes);
  }
});

test("max_runs caps the agent runs across Projects; max_concurrent and max_parents hold per Project", async () => {
  let peak = 0;
  let peakC = 0;
  const { app, fakes } = await threeProjects({
    global: "[limits]\nmax_projects = 3\nmax_runs = 3\n",
    // a and b may run two parts of two parents each; c keeps the defaults of one and one.
    repoConfig: {
      a: "[limits]\nmax_concurrent = 2\nmax_parents = 2\n",
      b: "[limits]\nmax_concurrent = 2\nmax_parents = 2\n",
    },
    tasks: { a: 2, b: 2, c: 2 },
    parts: 2,
    onRunStart(active) {
      const total = [...active.values()].reduce((sum, count) => sum + count, 0);
      peak = Math.max(peak, total);
      peakC = Math.max(peakC, active.get("c") ?? 0);
    },
  });
  try {
    for (let round = 0; round < 6; round++) {
      await tick(app);
      // End one open run in a different Project each round, so slots free up and move.
      const name = ["a", "b", "c"][round % 3] as string;
      const fake = fakes[name] as Fake;
      const index = fake.pending.findIndex((run) => !finished.has(run));
      if (index !== -1) finish(fake, index);
      await settle();
    }
    assert.ok(peak <= 3, `max_runs 3 held: peak ${peak}`);
    assert.equal(peak, 3, "the cap was reached, so it was tested");
    assert.equal(peakC, 1, "c reached but never exceeded its max_concurrent");
    // c's max_parents 1: every part c ran belongs to one parent until that parent leaves.
    const cParents = new Set(
      (fakes.c as Fake).tasks
        .filter((t) => t.id.startsWith("grill-"))
        .map((t) => t.id.replace(/-\d+$/, "")),
    );
    assert.equal(cParents.size, 1, `c grilled one parent: ${[...cParents].join(", ")}`);
  } finally {
    await close(app, fakes);
  }
});

test("a limited run in Project A holds the harness for Project B", async () => {
  const { app, fakes } = await threeProjects({ global: "[limits]\nmax_projects = 3\n" });
  try {
    const [loopA, loopB] = app.loops.list();
    assert.ok(loopA && loopB);
    await loopA.tick();
    await settle();
    assert.equal(open(fakes.a as Fake), 1);
    // a's run hits the Claude Code limit before b has ticked at all.
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    finish(fakes.a as Fake, 0, "limited", resetAt);
    await loopA.idle();
    await loopB.tick();
    await settle();
    assert.ok(
      loopB.snapshot().limits.some((l) => l.harness === "claude-code"),
      "b sees the hold a's run made",
    );
    assert.deepEqual(
      (fakes.b as Fake).tasks.map((t) => t.id),
      [],
      "b starts no run, not even a grill, on the held harness",
    );
  } finally {
    await close(app, fakes);
  }
});

test("self-update: one updater in the install Project; every loop holds dispatch until no Project runs", async () => {
  const applied: string[] = [];
  const updater: SelfUpdater = {
    runningCommit: "a".repeat(40),
    checkForUpdate: async () => ({ from: "a".repeat(40), to: "b".repeat(40) }),
    applyUpdate: async (target) => {
      applied.push(target.to);
      return { status: "blocked", reason: "test stops here" };
    },
  };
  // a is the cwd repo, so it owns the updater by default.
  const { app, fakes, logs } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    selfUpdater: updater,
  });
  try {
    const [loopA, loopB, loopC] = app.loops.list();
    assert.ok(loopA && loopB && loopC);
    // b starts a run before the update is seen.
    await loopB.tick();
    await settle();
    assert.equal(open(fakes.b as Fake), 1);
    // a sees the update; b's run is in flight, so it is no safe point.
    await loopA.tick();
    assert.equal(loopA.snapshot().selfUpdate?.state, "pending");
    assert.deepEqual(applied, [], "the update waits for b's run");
    assert.ok(logs.some((line) => /self-update: \w+ -> \w+ waits for a safe point/.test(line)));
    assert.deepEqual((fakes.a as Fake).tasks, [], "a holds dispatch while its update waits");
    // c holds dispatch while a's update waits.
    await loopC.tick();
    await settle();
    assert.deepEqual((fakes.c as Fake).tasks, [], "c starts nothing while the update waits");
    // b's run ends: the next tick of a is the safe point.
    finish(fakes.b as Fake, 0);
    await loopB.idle();
    await loopA.tick();
    assert.deepEqual(applied, ["b".repeat(40)]);
  } finally {
    await close(app, fakes);
  }
});

test("a working repo's failed task check leaves the other Projects running", async () => {
  const { app, fakes } = await threeProjects({
    global: "",
    checks: async ({ repoDir }) =>
      repoDir.endsWith("repo-b")
        ? [{ id: "tasks.markdown", state: "fail", detail: "tasks unreadable", fix: "" }]
        : [],
  });
  try {
    assert.deepEqual(
      app.projects().map(({ name, state, blocking }) => [name, state, blocking]),
      [
        ["a", "running", []],
        ["b", "setup", ["tasks.markdown"]],
        ["c", "running", []],
      ],
    );
  } finally {
    await close(app, fakes);
  }
});

test("a harness failure on another Project keeps every Project in setup", async () => {
  const { app, fakes } = await threeProjects({
    global: "",
    checks: async ({ repoDir }) =>
      repoDir.endsWith("repo-b")
        ? [{ id: "harness.codex", state: "fail", detail: "sign-in required", fix: "" }]
        : [],
  });
  try {
    assert.deepEqual(
      app.projects().map(({ state, blocking }) => [state, blocking]),
      Array.from({ length: 3 }, () => ["setup", ["harness.codex"]]),
    );
  } finally {
    await close(app, fakes);
  }
});

test("duplicate Linear scopes leave the later Project in setup and name its owner", async () => {
  const { app, fakes, logs } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    repoConfig: {
      a: '[linear]\nteam_id = "MET"\nproject = "Test"\n',
      b: '[linear]\nteam_id = "MET"\nproject = "Test"\n',
    },
  });
  try {
    assert.deepEqual(
      app.projects().map(({ state, blocking }) => [state, blocking]),
      [
        ["running", []],
        ["setup", ["tasks.source.shared"]],
        ["running", []],
      ],
    );
    assert.ok(logs.some((line) => line.includes('Project "a" already reads')));
  } finally {
    await close(app, fakes);
  }
});

test("the HTTP pause endpoint stops the active runs of both Projects", async () => {
  const { app, fakes, globalDir } = await threeProjects({ global: "" });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    await tick(app);
    assert.equal(app.loops.running().length, 2);
    const response = await fetch(new URL("/api/pause", daemon.url), {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "fixture pause" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ...(await createFilePauseStore(globalDir).read()),
      cancelled: 2,
    });
    assert.deepEqual(app.loops.running(), []);
    assert.equal((await createFilePauseStore(globalDir).read()).paused, true);
    await tick(app);
    assert.deepEqual(app.loops.running(), []);
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("Projects with the same checkout folder name and issue branch get separate worktrees", async () => {
  const { app, fakes } = await threeProjects({ global: "", identicalRepos: true });
  try {
    await tick(app);
    const a = fakes.a?.pending[0];
    const b = fakes.b?.pending[0];
    assert.ok(a && b);
    assert.notEqual(a.cwd, b.cwd);
    assert.match(await readFile(join(a.cwd, "AGENTS.md"), "utf8"), /Project a fixture/);
    assert.match(await readFile(join(b.cwd, "AGENTS.md"), "utf8"), /Project b fixture/);
  } finally {
    await close(app, fakes);
  }
});

test("a Project layer with invalid settings does not prevent other Project loops", async () => {
  const { app, fakes } = await threeProjects({
    global: "",
    projectConfig: { b: '[limits]\nmax_concurrent = "wrong type"\n' },
    env: { LINEAR_API_KEY: "fixture-key" },
  });
  try {
    assert.deepEqual(
      app.projects().map(({ state, blocking }) => [state, blocking]),
      [
        ["running", []],
        ["setup", ["config"]],
        ["running", []],
      ],
    );
  } finally {
    await close(app, fakes);
  }
});

const TEAM_UUID = "00112233-4455-6677-8899-aabbccddeeff";

test("a Linear team key and UUID that resolve to the same team share the queue", async () => {
  const { app, fakes } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    repoConfig: {
      a: '[linear]\nteam_id = "MET"\nproject = "Test"\n',
      b: '[linear]\nteam_id = "00112233-4455-6677-8899-aabbccddeeff"\nproject = "test"\n',
    },
    checks: async ({ repoDir, onLinearTeam }) => {
      if (repoDir.endsWith("repo-c")) return [];
      onLinearTeam?.({ id: TEAM_UUID, key: "MET" });
      return [{ id: "linear.team", state: "ok", detail: "MET", fix: "" }];
    },
  });
  try {
    assert.deepEqual(
      app.projects().map(({ state, blocking }) => [state, blocking]),
      [
        ["running", []],
        ["setup", ["tasks.source.shared"]],
        ["running", []],
      ],
    );
  } finally {
    await close(app, fakes);
  }
});

/** A fake harness CLI: it appends its own path to `marker` and exits. */
async function fakeCli(dir: string, name: string, marker: string): Promise<string> {
  const bin = join(dir, name);
  await writeFile(bin, `#!/bin/sh\necho "$0" >> ${JSON.stringify(marker)}\n`);
  await chmod(bin, 0o755);
  return bin;
}

test("a Project's own Codex binary is the one its checks find and its runs launch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-bins-"));
  roots.push(dir);
  const marker = join(dir, "launched.log");
  const own = await fakeCli(dir, "codex-b", marker);
  const fromEnv = await fakeCli(dir, "codex-env", marker);
  const env = { HARNESSD_CODEX_BIN: fromEnv };
  const { app, fakes, repos, globalDir, logs } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    env,
    realAdapters: ["b"],
    projectConfig: {
      b: `[harnesses.codex]\nbin = ${JSON.stringify(own)}\n[agents.coordinator]\nharness = "codex"\n[agents.backend]\nharness = "codex"\n`,
    },
  });
  try {
    // The checks: b's merged config resolves b's own binary, as its start checks do.
    const config = await loadConfigForRepo({ globalDir, repoDir: repos.b as string });
    assert.deepEqual(await locateHarness("codex", { config, env: { ...env, PATH: "" } }), {
      path: own,
    });
    // The dispatch: b's first run launches that same binary, not the env or PATH default.
    await tick(app);
    assert.ok(
      logs.some((line) => line.startsWith("b: T-1: grill failed")),
      "b's grill ran and ended",
    );
    const launched = (await readFile(marker, "utf8")).trim().split("\n");
    assert.ok(launched.length > 0);
    assert.deepEqual([...new Set(launched)], [own]);
  } finally {
    await close(app, fakes);
  }
});

test("Start refuses a fixed Project whose Linear scope a running Project already owns", async () => {
  const scope = '[linear]\nteam_id = "MET"\nproject = "Test"\n';
  const { app, fakes, repos, globalDir } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    projectConfig: { a: '[limits]\nmax_concurrent = "wrong type"\n', b: scope },
  });
  try {
    assert.deepEqual(
      app.projects().map(({ state, blocking }) => [state, blocking]),
      [
        ["setup", ["config"]],
        ["running", []],
        ["running", []],
      ],
    );
    // a is fixed, but to b's scope. a is first by name, yet b's running loop owns the queue.
    await writeFile(
      join(globalDir, "projects", "a", "config.toml"),
      `repos = [${JSON.stringify(repos.a)}]\n${scope}`,
    );
    await assert.rejects(app.start(), (error: Error & { status?: number }) => {
      assert.equal(error.status, 409);
      assert.match(error.message, /tasks\.source\.shared/);
      assert.match(error.message, /Project "b" already reads/);
      return true;
    });
    assert.deepEqual(
      app.projects().map(({ name, state, blocking }) => [name, state, blocking]),
      [
        ["a", "setup", ["tasks.source.shared"]],
        ["b", "running", []],
        ["c", "running", []],
      ],
    );
    assert.equal(app.loops.list().length, 2);
  } finally {
    await close(app, fakes);
  }
});

test("a loop claims the queue its own build read, even when the config changed after the checks", async () => {
  const bad = '[limits]\nmax_concurrent = "wrong type"\n';
  const scope = (project: string) => `[linear]\nteam_id = "MET"\nproject = "${project}"\n`;
  // One hook: the first Linear readiness read after `arm` rewrites b's config, so the
  // Start's scope read sees "One" and its build reads "Two".
  let arm: (() => void) | undefined;
  const sources = defaultTaskSources();
  const has = sources.has.bind(sources);
  sources.has = (id: string) => {
    if (id === "linear" && arm !== undefined) {
      const fire = arm;
      arm = undefined;
      fire();
    }
    return has(id);
  };
  const { app, fakes, repos, globalDir } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    projectConfig: { b: bad, c: bad },
    taskSources: sources,
  });
  const write = (name: string, body: string) =>
    writeFileSync(
      join(globalDir, "projects", name, "config.toml"),
      `repos = [${JSON.stringify(repos[name])}]\n${body}`,
    );
  try {
    write("b", scope("One"));
    arm = () => write("b", scope("Two"));
    await app.start();
    assert.equal(arm, undefined, "the hook fired during Start");
    assert.deepEqual(
      app.projects().map(({ state }) => state),
      ["running", "running", "setup"],
    );
    // b polls "Two". c, fixed to "Two", must not start next to it.
    write("c", scope("Two"));
    await app.start();
    assert.deepEqual(
      app.projects().map(({ name, state, blocking }) => [name, state, blocking]),
      [
        ["a", "running", []],
        ["b", "running", []],
        ["c", "setup", ["tasks.source.shared"]],
      ],
    );
    assert.equal(app.loops.list().length, 2);
  } finally {
    await close(app, fakes);
  }
});

test("each Project launches the Codex its checks found: PATH under a blank env, or its own bin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-bins-"));
  roots.push(dir);
  const marker = join(dir, "launched.log");
  await mkdir(join(dir, "path"));
  const onPath = await fakeCli(join(dir, "path"), "codex", marker);
  const own = await fakeCli(dir, "codex-c", marker);
  // A blank HARNESSD_CODEX_BIN: the checks trim it and look on PATH.
  const env = { HARNESSD_CODEX_BIN: "  ", PATH: `${join(dir, "path")}:${process.env.PATH}` };
  const codexTeam =
    '[agents.coordinator]\nharness = "codex"\n[agents.backend]\nharness = "codex"\n';
  const { app, fakes, repos, globalDir, logs } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    env,
    realAdapters: ["b", "c"],
    projectConfig: {
      b: codexTeam,
      c: `[harnesses.codex]\nbin = ${JSON.stringify(own)}\n${codexTeam}`,
    },
  });
  try {
    // The checks: b finds the PATH codex, c its own bin.
    const found: Record<string, unknown> = {};
    for (const name of ["b", "c"]) {
      const config = await loadConfigForRepo({ globalDir, repoDir: repos[name] as string });
      found[name] = await locateHarness("codex", { config, env });
    }
    assert.deepEqual(found, { b: { path: onPath }, c: { path: own } });
    // The dispatch: each Project's run launches that same binary.
    await tick(app);
    for (const name of ["b", "c"]) {
      assert.ok(
        logs.some((line) => line.startsWith(`${name}: T-1: grill failed`)),
        `${name}'s grill ran and ended`,
      );
    }
    const launched = new Set((await readFile(marker, "utf8")).trim().split("\n"));
    assert.deepEqual([...launched].sort(), [onPath, own].sort());
  } finally {
    await close(app, fakes);
  }
});

test("Start refuses a team key when a running Project owns the same team by its UUID", async () => {
  const bad = '[limits]\nmax_concurrent = "wrong type"\n';
  const { app, fakes, repos, globalDir } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    projectConfig: { a: bad, b: `[linear]\nteam_id = "${TEAM_UUID}"\nproject = "Test"\n` },
    // Every linear.team check finds the one team: key MET, id TEAM_UUID.
    checks: async ({ onLinearTeam }) => {
      onLinearTeam?.({ id: TEAM_UUID, key: "MET" });
      return [];
    },
  });
  try {
    assert.deepEqual(
      app.projects().map(({ state }) => state),
      ["setup", "running", "running"],
    );
    // a is fixed to the same team by its key, and the same project filter.
    await writeFile(
      join(globalDir, "projects", "a", "config.toml"),
      `repos = [${JSON.stringify(repos.a)}]\n[linear]\nteam_id = "MET"\nproject = "test"\n`,
    );
    await assert.rejects(app.start(), (error: Error & { status?: number }) => {
      assert.equal(error.status, 409);
      assert.match(error.message, /tasks\.source\.shared/);
      assert.match(error.message, /Project "b" already reads/);
      return true;
    });
    assert.deepEqual(
      app.projects().map(({ name, state, blocking }) => [name, state, blocking]),
      [
        ["a", "setup", ["tasks.source.shared"]],
        ["b", "running", []],
        ["c", "running", []],
      ],
    );
    // Only b polls that Ready queue: a has no loop.
    assert.equal(app.loops.list().length, 2);
  } finally {
    await close(app, fakes);
  }
});

test("loops built with a team key and an unchecked UUID never both start", async () => {
  // No check reports a team, so harnessd cannot tell whether MET and the UUID are one team.
  const { app, fakes } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    projectConfig: {
      a: '[linear]\nteam_id = "MET"\nproject = "Test"\n',
      b: `[linear]\nteam_id = "${TEAM_UUID}"\nproject = "test"\n`,
    },
  });
  try {
    assert.deepEqual(
      app.projects().map(({ name, state, blocking }) => [name, state, blocking]),
      [
        ["a", "running", []],
        ["b", "setup", ["tasks.source.shared"]],
        ["c", "running", []],
      ],
    );
    assert.equal(app.loops.list().length, 2);
  } finally {
    await close(app, fakes);
  }
});

test("an unknown team id waits behind one team, but does not block a third Project's team", async () => {
  // No check reports a team: the UUID may be MET or OPS, but MET and OPS are two teams.
  const { app, fakes, logs } = await threeProjects({
    global: "",
    env: { LINEAR_API_KEY: "fixture-key" },
    projectConfig: {
      a: '[linear]\nteam_id = "MET"\nproject = "Test"\n',
      b: `[linear]\nteam_id = "${TEAM_UUID}"\nproject = "test"\n`,
      c: '[linear]\nteam_id = "OPS"\nproject = "test"\n',
    },
  });
  const view = () =>
    app.projects().map(({ name, state, blocking }) => [name, state, blocking] as const);
  const expected = [
    ["a", "running", []],
    ["b", "setup", ["tasks.source.shared"]],
    ["c", "running", []],
  ];
  try {
    assert.deepEqual(view(), expected);
    assert.ok(logs.some((line) => /^b: .*Project "a" already reads/.test(line)));
    assert.equal(app.loops.list().length, 2);
    // Start reads each Project's readiness again, with the same owner rule: no change.
    await app.start();
    assert.deepEqual(view(), expected);
    assert.equal(app.loops.list().length, 2);
  } finally {
    await close(app, fakes);
  }
});
