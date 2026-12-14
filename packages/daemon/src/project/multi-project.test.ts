// MET-406: one daemon runs one loop per Project under the global scheduler. Three markdown
// fixture Projects in temp repos, a temp HARNESSD_HOME and fake adapters with run ends the
// test controls. No real harness, network or GitHub call runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { Check } from "@harnessd/shared";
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
import type { ModelCheckRun } from "../setup/routes.ts";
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
  /** The Project names. Default a, b and c. */
  names?: string[];
  /** Runs right before createApp, with the temp home. */
  beforeApp?: (globalDir: string) => Promise<void>;
  /** The board poll and cache time of open streams. */
  boardPollMs?: number;
  /** The model check's test turn (MET-1040). */
  modelCheckRun?: ModelCheckRun;
}) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-multi-"));
  roots.push(root);
  const globalDir = join(root, "home");
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(globalDir, "config.toml"), options.global);
  const names = options.names ?? ["a", "b", "c"];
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
  const first = repos[names[0] as string] as string;
  await options.beforeApp?.(globalDir);
  const app = await createApp({
    repoDir: first,
    globalDir,
    env,
    config: await loadConfig({ globalDir }),
    status: { repoDir: first, globalDir, env },
    checks: options.checks ?? (async () => []),
    log: (line) => logs.push(line),
    github: fakeGitHub().github,
    intervalMs: 3_600_000,
    ...(options.boardPollMs === undefined ? {} : { boardPollMs: options.boardPollMs }),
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
    ...(options.modelCheckRun ? { modelCheckRun: options.modelCheckRun } : {}),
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

// MET-407: the Project routes under /api/projects/<name>/, the old-route rule and the
// project field on events, over HTTP against the daemon the Projects run in.

type Frame = { id?: string; event: string; data: Record<string, unknown> };

/** Reads server-sent events until `until` holds, then closes the stream. */
async function readEvents(res: Response, until: (events: Frame[]) => boolean): Promise<Frame[]> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: Frame[] = [];
  let buffer = "";
  while (!until(events)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const id = /^id: (.*)$/m.exec(frame)?.[1];
      const event = /^event: (.*)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (event && data) {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        events.push(id === undefined ? { event, data: parsed } : { id, event, data: parsed });
      }
      end = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel();
  return events;
}

async function call(
  base: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(new URL(path, base), {
    method,
    signal: AbortSignal.timeout(10_000),
    ...(method === "POST"
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }
      : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const titles = (board: Record<string, unknown>): string[] =>
  (board.issues as Array<{ title: string }>).map((issue) => issue.title).sort();

test("each Project answers under /api/projects/<name>/; the old routes answer 409 with two or more", async () => {
  const { app, fakes, repos } = await threeProjects({ global: "[limits]\nmax_projects = 3\n" });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const list = await call(daemon.url, "GET", "/api/projects");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, {
      projects: ["a", "b", "c"].map((name) => ({
        name,
        repos: [repos[name]],
        workingRepo: repos[name],
        state: "running",
      })),
    });

    // Each Project's board, loop and team are its own.
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/projects/a/board")).body), [
      "repo-a task 1",
    ]);
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/projects/b/board")).body), [
      "repo-b task 1",
    ]);
    const loop = await call(daemon.url, "GET", "/api/projects/c/loop");
    assert.equal(loop.status, 200);
    assert.equal(loop.body.state, "running");
    assert.equal(loop.body.repo, "repo-c");
    assert.equal((await call(daemon.url, "GET", "/api/projects/b/team")).status, 200);

    // An issue write goes to the named Project's task source only.
    const created = await call(daemon.url, "POST", "/api/projects/b/issues", {
      title: "written to b",
      idempotencyKey: "met-407-create-b",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/projects/b/board")).body), [
      "repo-b task 1",
      "written to b",
    ]);
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/projects/a/board")).body), [
      "repo-a task 1",
    ]);

    // Old routes: 409 project_required with the names, and nothing changes.
    for (const [method, path] of [
      ["GET", "/api/board"],
      ["GET", "/api/loop"],
      ["POST", "/api/start"],
      ["POST", "/api/issues"],
      ["GET", "/api/team"],
    ] as const) {
      const answer = await call(daemon.url, method, path, {
        title: "must not land",
        idempotencyKey: "met-407-old-route",
      });
      assert.equal(answer.status, 409, `${method} ${path}`);
      assert.equal(answer.body.error, "project_required");
      assert.deepEqual(answer.body.projects, ["a", "b", "c"]);
    }
    for (const name of ["a", "b", "c"]) {
      const board = (await call(daemon.url, "GET", `/api/projects/${name}/board`)).body;
      assert.ok(!titles(board).includes("must not land"), `${name} got no write`);
    }

    // An unknown or malformed name is 404 unknown_project.
    for (const name of ["zzz", "A", "_x", "a..%2F"]) {
      const answer = await call(daemon.url, "GET", `/api/projects/${name}/board`);
      assert.equal(answer.status, 404, name);
      assert.equal(answer.body.error, "unknown_project", name);
    }

    // The global routes keep their unprefixed paths.
    assert.equal((await call(daemon.url, "GET", "/api/pause")).status, 200);
    assert.equal((await call(daemon.url, "GET", "/api/logs")).status, 200);
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R1: each Project's task-source and status answer under /api/projects/<name>/, bound to it", async () => {
  const seen: Array<{ repoDir: string; project?: string | null | undefined }> = [];
  const projectChecksFixture: Check[] = [
    { id: "linear.key", state: "ok", detail: "Key set", fix: "" },
  ];
  const { app, fakes, repos } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    projectConfig: { a: 'task_source = "markdown"\n' },
    checks: async (o) => {
      seen.push({ repoDir: o.repoDir, project: o.project });
      return o.project === undefined ? [] : projectChecksFixture;
    },
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    // The Project's task source: a's own config layer sets markdown; b sets none.
    const a = await call(daemon.url, "GET", "/api/projects/a/task-source");
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, { source: "markdown", configured: "markdown" });
    const b = await call(daemon.url, "GET", "/api/projects/b/task-source");
    assert.equal(b.status, 200);
    assert.equal((b.body as { configured: string | null }).configured, null);
    assert.ok(
      (b.body as { source: string }).source === "linear" ||
        (b.body as { source: string }).source === "markdown",
    );

    // The Project's status runs with the Project's repo and name, and answers with them.
    const status = await call(daemon.url, "GET", "/api/projects/a/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.body, { checks: projectChecksFixture });
    assert.equal(seen.at(-1)?.project, "a");
    assert.equal(seen.at(-1)?.repoDir, repos.a);
    // One run at a time per Project: a second call shares the first's run.
    const before = seen.length;
    await call(daemon.url, "GET", "/api/projects/a/status");
    assert.equal(seen.length, before + 1);

    // The unscoped status keeps answering for the daemon, with no Project binding.
    const wide = await call(daemon.url, "GET", "/api/status");
    assert.equal(wide.status, 200);
    assert.deepEqual(wide.body, { checks: [] });
    assert.equal(seen.at(-1)?.project, undefined);

    // An unknown name is 404 unknown_project, on both reads.
    for (const path of ["/api/projects/zzz/status", "/api/projects/zzz/task-source"]) {
      const answer = await call(daemon.url, "GET", path);
      assert.equal(answer.status, 404, path);
      assert.equal(answer.body.error, "unknown_project", path);
    }
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("a Project stream carries its own events and the global ones; /api/events carries all with project fields", async () => {
  const { app, fakes } = await threeProjects({ global: "[limits]\nmax_projects = 3\n" });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const caughtUp = (events: Frame[]) => events.some((e) => e.event === "caught-up");
    const scoped = await readEvents(
      await fetch(new URL("/api/projects/b/events", daemon.url)),
      caughtUp,
    );
    const boards = scoped.filter((e) => e.event === "board");
    assert.deepEqual(
      boards.map((e) => e.data.project),
      ["b"],
    );
    assert.deepEqual(titles(boards[0]?.data ?? {}), ["repo-b task 1"]);
    const loops = scoped.filter((e) => e.event === "loop");
    assert.deepEqual(
      loops.map((e) => e.data.project),
      ["b"],
    );
    // The pause flag is global: it reaches every stream, with no project field.
    const pause = scoped.find((e) => e.event === "pause");
    assert.ok(pause, "the pause state is on the Project stream");
    assert.equal(pause.data.project, undefined);

    const all = await readEvents(await fetch(new URL("/api/events", daemon.url)), caughtUp);
    assert.deepEqual(
      all
        .filter((e) => e.event === "board")
        .map((e) => e.data.project)
        .sort(),
      ["a", "b", "c"],
    );
    assert.equal(all.find((e) => e.event === "pause")?.data.project, undefined);
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("with one Project, the old routes and /api/events answer for it as before", async () => {
  const { app, fakes, repos } = await threeProjects({ global: "", names: ["solo"] });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/board")).body), [
      "repo-solo task 1",
    ]);
    assert.equal((await call(daemon.url, "GET", "/api/loop")).body.state, "running");
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/projects/solo/board")).body), [
      "repo-solo task 1",
    ]);
    assert.deepEqual((await call(daemon.url, "GET", "/api/projects")).body, {
      projects: [{ name: "solo", repos: [repos.solo], workingRepo: repos.solo, state: "running" }],
    });
    const caughtUp = (events: Frame[]) => events.some((e) => e.event === "caught-up");
    const old = await readEvents(await fetch(new URL("/api/events", daemon.url)), caughtUp);
    const board = old.find((e) => e.event === "board");
    assert.ok(board, "the old stream sends the board");
    assert.equal("project" in board.data, false, "the old stream has no project field");
    const scoped = await readEvents(
      await fetch(new URL("/api/projects/solo/events", daemon.url)),
      caughtUp,
    );
    assert.equal(scoped.find((e) => e.event === "board")?.data.project, "solo");
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

/** One open SSE stream, read frame by frame across several waits. */
function openStream(res: Response) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: Frame[] = [];
  let buffer = "";
  return {
    events,
    /** Reads until `until` holds for the frames read so far. */
    async until(until: (events: Frame[]) => boolean): Promise<Frame[]> {
      while (!until(events)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the stream ended");
        buffer += decoder.decode(value, { stream: true });
        let end = buffer.indexOf("\n\n");
        while (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
          end = buffer.indexOf("\n\n");
        }
      }
      return events;
    },
    close: () => reader.cancel(),
  };
}

test("MET-1040: a Project's model check runs in that Project's repo, not the primary one", async () => {
  const bin = await mkdtemp(join(tmpdir(), "harnessd-check-bin-"));
  roots.push(bin);
  const claude = join(bin, "claude");
  await writeFile(claude, "#!/bin/sh\nexit 0\n");
  await chmod(claude, 0o755);
  const cwds: string[] = [];
  const { app, fakes, repos } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    env: { HARNESSD_CLAUDE_BIN: claude },
    modelCheckRun: async (_harness, _bin, _task, cwd) => {
      cwds.push(cwd);
      return {
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const checked = await call(
      daemon.url,
      "POST",
      "/api/projects/b/harnesses/claude-code/models/check",
      { model: "claude-opus-5-5" },
    );
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.deepEqual(checked.body, { result: "ok" });
    // Project b is not the primary one (a): the check ran in b's repo.
    assert.deepEqual(cwds, [repos.b]);
    assert.notEqual(repos.b, repos.a);
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R1: a global task-source save and a Project token-budget save on one repo keep both edits", async () => {
  const { app, fakes, repos } = await threeProjects({ global: "", names: ["solo"] });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const team = await call(daemon.url, "GET", "/api/projects/solo/team");
    const revision = (team.body.limits as { revision: string }).revision;
    const [source, budget] = await Promise.all([
      call(daemon.url, "POST", "/api/task-source", { source: "markdown" }),
      call(daemon.url, "POST", "/api/projects/solo/limits/token-budget", {
        S: 123_456,
        layer: "repo",
        revision,
      }),
    ]);
    assert.equal(source.status, 200, JSON.stringify(source.body));
    assert.equal(budget.status, 200, JSON.stringify(budget.body));
    const text = await readFile(join(repos.solo as string, ".harnessd", "config.toml"), "utf8");
    assert.match(text, /task_source = "markdown"/, "the task-source edit is kept");
    assert.match(text, /S = 123456/, "the token-budget edit is kept");
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R2: a team save for Project A answers 409 project_changed once A's repo moved to B", async () => {
  const { app, fakes, repos, globalDir } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const team = await call(daemon.url, "GET", "/api/projects/a/team");
    assert.equal(team.status, 200);
    // The repo moves from a to b while the daemon runs.
    const aFile = join(globalDir, "projects", "a", "config.toml");
    const bFile = join(globalDir, "projects", "b", "config.toml");
    await writeFile(aFile, "repos = []\n");
    await writeFile(bFile, `repos = ${JSON.stringify([repos.b, repos.a])}\n`);
    const bBefore = await readFile(bFile, "utf8");

    const agents = (team.body.agents as Array<Record<string, unknown>>).map((agent) => ({
      name: agent.name,
      role: agent.role,
      harness: agent.harness,
      model: agent.model,
    }));
    const saved = await call(daemon.url, "POST", "/api/projects/a/team", {
      agents: [...agents, { name: "extra", role: "backend", harness: "claude-code" }],
      revision: team.body.revision,
    });
    assert.equal(saved.status, 409, JSON.stringify(saved.body));
    assert.equal(saved.body.error, "project_changed");
    const budget = await call(daemon.url, "POST", "/api/projects/a/limits/token-budget", {
      S: 222_222,
      revision: (team.body.limits as { revision: string }).revision,
    });
    assert.equal(budget.status, 409);
    assert.equal(budget.body.error, "project_changed");
    assert.equal(await readFile(bFile, "utf8"), bBefore, "b's config is unchanged");
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R3: a hold A starts, and its end, reach B's Project stream", async () => {
  const { app, fakes } = await threeProjects({ global: "[limits]\nmax_projects = 3\n" });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  const res = await fetch(new URL("/api/projects/b/events", daemon.url));
  const stream = openStream(res);
  try {
    await stream.until((events) => events.some((e) => e.event === "caught-up"));
    const [loopA] = app.loops.list();
    assert.ok(loopA);
    await loopA.tick();
    await settle();
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    finish(fakes.a as Fake, 0, "limited", resetAt);
    await loopA.idle();

    const held = (e: Frame) =>
      ((e.data.limits as Array<{ harness: string }> | undefined) ?? []).some(
        (l) => l.harness === "claude-code",
      );
    const start = stream.events.length;
    await stream.until((events) =>
      events.slice(start).some((e) => e.event === "loop" && e.data.project === "b" && held(e)),
    );
    await stream.until((events) =>
      events.slice(start).some((e) => e.event === "agents" && e.data.project === "b" && held(e)),
    );

    const ended = await call(daemon.url, "POST", "/api/harnesses/claude-code/hold/end", {});
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.equal(ended.body.ended, true);
    const after = stream.events.length;
    await stream.until((events) =>
      events.slice(after).some((e) => e.event === "loop" && e.data.project === "b" && !held(e)),
    );
    await stream.until((events) =>
      events.slice(after).some((e) => e.event === "agents" && e.data.project === "b" && !held(e)),
    );
  } finally {
    await stream.close();
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R1: a hold A starts and ends reaches B in setup, even when the first hold read failed", async () => {
  const holdsFile = (home: string) => join(home, "state", "holds.json");
  const { app, fakes, globalDir } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    names: ["a", "b"],
    // b's invalid layer keeps it in setup: it has no loop, no state and no harness switch.
    projectConfig: { b: '[limits]\nmax_concurrent = "wrong type"\n' },
    // A folder where holds.json belongs makes the daemon's first hold read fail.
    beforeApp: (home) => mkdir(holdsFile(home), { recursive: true }).then(() => undefined),
  });
  // The read works again before a's loop starts.
  await rm(holdsFile(globalDir), { recursive: true, force: true });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  const stream = openStream(await fetch(new URL("/api/projects/b/events", daemon.url)));
  try {
    assert.deepEqual(
      app.projects().map((p) => [p.name, p.state]),
      [
        ["a", "running"],
        ["b", "setup"],
      ],
    );
    await stream.until((events) => events.some((e) => e.event === "caught-up"));
    const [loopA] = app.loops.list();
    assert.ok(loopA);
    await loopA.tick();
    await settle();
    finish(fakes.a as Fake, 0, "limited", new Date(Date.now() + 3_600_000).toISOString());
    await loopA.idle();

    const held = (e: Frame) =>
      ((e.data.limits as Array<{ harness: string }> | undefined) ?? []).some(
        (l) => l.harness === "claude-code",
      );
    const start = stream.events.length;
    const fromB = (from: number, type: string, want: boolean) => (events: Frame[]) =>
      events
        .slice(from)
        .some((e) => e.event === type && e.data.project === "b" && held(e) === want);
    await stream.until(fromB(start, "agents", true));
    await stream.until(fromB(start, "loop", true));
    const loopView = await call(daemon.url, "GET", "/api/projects/b/loop");
    assert.equal(loopView.body.state, "setup");
    assert.ok(held({ event: "loop", data: loopView.body }), "GET loop in setup shows the hold");

    const ended = await call(daemon.url, "POST", "/api/harnesses/claude-code/hold/end", {});
    assert.equal(ended.body.ended, true);
    const after = stream.events.length;
    await stream.until(fromB(after, "agents", false));
    await stream.until(fromB(after, "loop", false));
  } finally {
    await stream.close();
    await close(app, fakes);
    await daemon.close();
  }
});

test("POST /api/projects adds a Project live in setup; it starts only on its Start (MET-409)", async () => {
  const { app, fakes, globalDir, repos } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    names: ["a"],
    realAdapters: ["fresh"],
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const repo = await realpath(await repoWithTasks(dirname(globalDir), "repo-fresh", 1));
    const events = await fetch(new URL("/api/events", daemon.url));
    const seen = readEvents(events, (frames) => frames.some((f) => f.event === "projects"));

    // A subfolder of the repo is stored as its git root.
    const added = await call(daemon.url, "POST", "/api/projects", {
      name: "fresh",
      repos: [join(repo, ".harnessd")],
      taskSource: "markdown",
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const fresh = { name: "fresh", repos: [repo], workingRepo: repo, state: "setup" };
    assert.deepEqual(added.body, fresh);
    const text = await readFile(join(globalDir, "projects", "fresh", "config.toml"), "utf8");
    assert.match(text, /^task_source = "markdown"$/m);

    // The unscoped stream gets the new list; GET /api/projects shows it, with no restart.
    const a = { name: "a", repos: [repos.a], workingRepo: repos.a, state: "running" };
    const frame = (await seen).find((f) => f.event === "projects");
    assert.deepEqual(frame?.data, { projects: [a, fresh] });
    assert.deepEqual((await call(daemon.url, "GET", "/api/projects")).body, {
      projects: [a, fresh],
    });

    // Its own routes and stream answer; it is in setup and no loop of it runs.
    const loop = await call(daemon.url, "GET", "/api/projects/fresh/loop");
    assert.equal(loop.status, 200);
    assert.equal(loop.body.state, "setup");
    assert.deepEqual(titles((await call(daemon.url, "GET", "/api/projects/fresh/board")).body), []);
    const scoped = await readEvents(
      await fetch(new URL("/api/projects/fresh/events", daemon.url)),
      (frames) => frames.some((f) => f.event === "caught-up"),
    );
    assert.deepEqual(
      scoped.filter((f) => f.event === "loop").map((f) => [f.data.project, f.data.state]),
      [["fresh", "setup"]],
    );
    assert.equal(app.loops.list().length, 1);
    assert.equal(app.projects().find((p) => p.name === "fresh")?.state, "setup");

    // Start runs its checks, then starts it in the loop group.
    const started = await call(daemon.url, "POST", "/api/projects/fresh/start");
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.state, "running");
    assert.equal(app.loops.list().length, 2);
    assert.deepEqual(
      (
        (await call(daemon.url, "GET", "/api/projects")).body.projects as Array<{ state: string }>
      ).map((p) => p.state),
      ["running", "running"],
    );

    // The CLI's error cases.
    const again = await call(daemon.url, "POST", "/api/projects", {
      name: "fresh",
      repos: [repo],
      taskSource: "markdown",
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "project_exists");
    const taken = await call(daemon.url, "POST", "/api/projects", {
      name: "other",
      repos: [repo],
      taskSource: "markdown",
    });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error, "repo_in_project");
    const plain = join(dirname(globalDir), "not-a-repo");
    await mkdir(plain);
    const notRepo = await call(daemon.url, "POST", "/api/projects", {
      name: "other",
      repos: [plain],
      taskSource: "markdown",
    });
    assert.equal(notRepo.status, 400);
    assert.equal(notRepo.body.error, "not_a_repo");
    const bad = await call(daemon.url, "POST", "/api/projects", {
      name: "other",
      repos: [repo],
      taskSource: "linear",
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "invalid_body");
    // A refused add adds nothing.
    assert.equal(
      ((await call(daemon.url, "GET", "/api/projects")).body.projects as unknown[]).length,
      2,
    );
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("a Project added live keeps its own Linear key: saved, used first, then removed (MET-409)", async () => {
  const { app, fakes, globalDir } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    names: ["a"],
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const repo = await realpath(await repoWithTasks(dirname(globalDir), "repo-lin", 0));
    const added = await call(daemon.url, "POST", "/api/projects", {
      name: "lin",
      repos: [repo],
      taskSource: "linear",
      linear: { teamId: "MET", project: "harnessd" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const text = await readFile(join(globalDir, "projects", "lin", "config.toml"), "utf8");
    assert.match(
      text,
      /^task_source = "linear"\n\n\[linear\]\nteam_id = "MET"\nproject = "harnessd"$/m,
    );
    // No key resolves, so linear.key keeps it in setup.
    const before = await call(daemon.url, "GET", "/api/projects/lin/loop");
    assert.equal(before.body.state, "setup");
    assert.ok(
      (before.body.blocking as string[]).includes("linear.key"),
      JSON.stringify(before.body),
    );

    const key = "lin_api_LIVEPROJECTKEY0123";
    const saved = await call(daemon.url, "POST", "/api/projects/lin/secrets/linear.api_key", {
      value: key,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((saved.body.secret as { source: string }).source, "saved (Project)");
    assert.doesNotMatch(JSON.stringify(saved.body), /LIVEPROJECTKEY/);
    assert.equal(await app.secrets.value("linear.api_key", "lin"), key);
    assert.equal(await app.secrets.value("linear.api_key"), undefined);
    // The loop reads it on each request: the blocker is gone with no restart.
    const after = await call(daemon.url, "GET", "/api/projects/lin/loop");
    assert.ok(
      !(after.body.blocking as string[]).includes("linear.key"),
      JSON.stringify(after.body),
    );

    assert.equal(
      (await call(daemon.url, "POST", "/api/projects/zzz/secrets/linear.api_key", { value: key }))
        .status,
      404,
    );
    const removed = await call(
      daemon.url,
      "POST",
      "/api/projects/lin/secrets/linear.api_key/remove",
    );
    assert.equal(removed.status, 200);
    assert.equal(await app.secrets.value("linear.api_key", "lin"), undefined);
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R1: a live add whose loop build fails keeps nothing, and the same add works again", async () => {
  // "boom" has no fake adapter until it joins realAdapters, so its first loop build throws.
  const realAdapters: string[] = [];
  const { app, fakes, globalDir } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    names: ["a"],
    realAdapters,
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    const repo = await realpath(await repoWithTasks(dirname(globalDir), "repo-boom", 0));
    const body = { name: "boom", repos: [repo], taskSource: "markdown" };
    const failed = await call(daemon.url, "POST", "/api/projects", body);
    assert.equal(failed.status, 500);
    assert.equal(
      await readFile(join(globalDir, "projects", "boom", "config.toml"), "utf8").catch(() => null),
      null,
      "no Project folder is left",
    );
    assert.deepEqual(
      (
        (await call(daemon.url, "GET", "/api/projects")).body.projects as Array<{ name: string }>
      ).map((p) => p.name),
      ["a"],
    );
    assert.equal((await call(daemon.url, "GET", "/api/projects/boom/loop")).status, 404);
    assert.equal(
      app.projects().some((p) => p.name === "boom"),
      false,
    );

    realAdapters.push("boom");
    const retried = await call(daemon.url, "POST", "/api/projects", body);
    assert.equal(retried.status, 201, JSON.stringify(retried.body));
    assert.equal((await call(daemon.url, "GET", "/api/projects/boom/loop")).body.state, "setup");
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});

test("review R2: an unscoped stream open before a live add gets the new Project's board changes", async () => {
  const { app, fakes, globalDir } = await threeProjects({
    global: "[limits]\nmax_projects = 3\n",
    names: ["a"],
    realAdapters: ["fresh"],
    boardPollMs: 50,
  });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  const controller = new AbortController();
  try {
    const repo = await realpath(await repoWithTasks(dirname(globalDir), "repo-fresh", 0));
    const events = await fetch(new URL("/api/events", daemon.url), { signal: controller.signal });
    const titleOf = (f: Frame) =>
      f.event === "board" && f.data.project === "fresh" ? titles(f.data) : [];
    const seen = readEvents(events, (frames) =>
      frames.some((f) => titleOf(f).includes("written outside")),
    );
    const added = await call(daemon.url, "POST", "/api/projects", {
      name: "fresh",
      repos: [repo],
      taskSource: "markdown",
    });
    assert.equal(added.status, 201);
    assert.equal((await call(daemon.url, "POST", "/api/projects/fresh/start")).status, 200);
    // A change outside the daemon: only the board poll can find it.
    await new MarkdownTaskSource({ repoDir: repo }).createIssue({
      title: "written outside",
      description: BODY("S"),
      state: "Ready",
    });
    const frames = await Promise.race([
      seen,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("no board event for the new Project")), 5_000),
      ),
    ]);
    assert.ok(frames.some((f) => titleOf(f).includes("written outside")));
  } finally {
    controller.abort();
    await close(app, fakes);
    await daemon.close();
  }
});

test("MET-446: the studio snapshot carries the live slot wait; a raised max_projects clears it", async () => {
  const { app, fakes, globalDir } = await threeProjects({ global: "[limits]\nmax_projects = 2\n" });
  const daemon = await startDaemon({ port: 0, routes: app.routes, pause: app.pause });
  try {
    await tick(app);
    const c = await call(daemon.url, "GET", "/api/projects/c/studio");
    assert.equal(c.status, 200);
    assert.deepEqual(c.body.slotWait, { holders: ["a", "b"] });
    const a = await call(daemon.url, "GET", "/api/projects/a/studio");
    assert.equal(a.body.slotWait, undefined, "a holds a slot");

    const stream = openStream(await fetch(new URL("/api/projects/c/events", daemon.url)));
    const studio = (events: Frame[]) => events.filter((e) => e.event === "studio");
    await stream.until((events) => studio(events).length > 0);
    assert.deepEqual(studio(stream.events).at(-1)?.data.slotWait, { holders: ["a", "b"] });

    // A limits refresh frees a slot: c's snapshot is published again, with no wait, before
    // c ticks.
    await writeFile(join(globalDir, "config.toml"), "[limits]\nmax_projects = 3\n");
    const team = await call(daemon.url, "GET", "/api/projects/a/team");
    const agents = (team.body.agents as Array<Record<string, unknown>>).map((agent) => ({
      name: agent.name,
      role: agent.role,
      harness: agent.harness,
      model: agent.model,
    }));
    const saved = await call(daemon.url, "POST", "/api/projects/a/team", {
      agents,
      revision: team.body.revision,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    await stream.until((events) => {
      const last = studio(events).at(-1);
      return last !== undefined && last.data.slotWait === undefined;
    });
    await stream.close();
    const after = await call(daemon.url, "GET", "/api/projects/c/studio");
    assert.equal(after.body.slotWait, undefined);
    assert.equal((fakes.c as Fake).tasks.length, 0, "c has not ticked");
  } finally {
    await close(app, fakes);
    await daemon.close();
  }
});
