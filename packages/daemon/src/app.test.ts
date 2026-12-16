import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import type { JobView, LoopView, StudioSnapshot } from "@harnessd/shared";
import { createApp } from "./app.ts";
import { loadConfig } from "./config/load.ts";
import { resolveCtlCommand } from "./coordinator/chat.ts";
import type { LoopClock } from "./coordinator/loop.ts";
import { emptyLoopState } from "./coordinator/state.ts";
import type { GitHub } from "./github/client.ts";
import type { LinearClient } from "./linear/client.ts";
import { surveyOr } from "./linear/survey-fake.test-util.ts";
import type { SelfUpdateRunner } from "./selfupdate/detect.ts";
import { startDaemon } from "./server/daemon.ts";
import type { SetupRunner } from "./setup/routes.ts";
import type { Check } from "./status/status.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** A GitHub client that fails if the app uses it. */
function stubGitHub(): GitHub {
  const unused = async (): Promise<never> => assert.fail("GitHub is not used in this test");
  return {
    defaultBranch: unused,
    findPrByHead: unused,
    findPrForIssue: unused,
    createPr: unused,
    prFiles: unused,
    prDiff: unused,
    postReview: unused,
    prStatus: unused,
    mergePr: unused,
    addLabel: unused,
    commentPr: unused,
  };
}

/** A Linear client that records the team of each board read. */
function stubLinear(teams: string[]): LinearClient {
  const unused = async (): Promise<never> => assert.fail("Linear is not used in this test");
  return {
    listReady: unused,
    listReadyContaining: unused,
    // The source owns its scope (D-087): the board read passes no team.
    listBoard: async (...args: unknown[]) => {
      teams.push(args.length === 0 ? "scoped" : "arg");
      return [];
    },
    listChildren: unused,
    getIssue: unused,
    comment: unused,
    moveTo: unused,
  } as unknown as LinearClient;
}

/** A Linear stub that counts its board and tick-read requests (R1). */
function countingLinear(counts: { requests: number }): LinearClient {
  const unused = async (): Promise<never> => assert.fail("Linear is not used in this test");
  let tickMark = 0;
  return {
    listBoard: async () => {
      counts.requests += 1;
      return [];
    },
    listBoardChildren: unused,
    listReady: async () => [],
    listReadyContaining: async () => [],
    listChildren: async () => {
      counts.requests += 1;
      return [];
    },
    getIssue: unused,
    readIssue: unused,
    createIssue: unused,
    updateIssue: unused,
    updateDescription: unused,
    moveTo: unused,
    comment: unused,
    createSubIssue: unused,
    createBlocksRelation: unused,
    probe: unused,
    readTick: async () => {
      counts.requests += 1;
      return [];
    },
    limitState: () => undefined,
    beginTick: () => {
      tickMark = counts.requests;
    },
    endTick: () => ({ requests: counts.requests - tickMark, complexity: 0 }),
  } as unknown as LinearClient;
}

/** A fake loop, board and stream clock that fires its timers in order. */
function fakeClock(start = Date.parse("2026-12-06T10:00:00.000Z")): {
  clock: LoopClock;
  advance(ms: number, after?: () => Promise<void>): Promise<void>;
} {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { fn: () => void; ms: number; next: number }>();
  const clock: LoopClock = {
    now: () => new Date(now),
    setInterval(fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn, ms, next: now + ms });
      return id;
    },
    clearInterval(handle) {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    async advance(ms, after) {
      const target = now + ms;
      for (;;) {
        let earliest:
          | { id: number; timer: { fn: () => void; ms: number; next: number } }
          | undefined;
        for (const [id, timer] of timers) {
          if (timer.next > target) continue;
          if (earliest === undefined || timer.next < earliest.timer.next) earliest = { id, timer };
        }
        if (earliest === undefined) break;
        now = earliest.timer.next;
        earliest.timer.next += earliest.timer.ms;
        earliest.timer.fn();
        await new Promise((resolve) => setImmediate(resolve));
        await after?.();
      }
      now = target;
    },
  };
}

/** One daemon app on a temp workspace. Without a key it is in setup. */
async function makeApp(
  options: {
    key?: string;
    team?: string;
    github?: GitHub;
    origin?: string;
    checks?: () => Promise<Check[]>;
    selfUpdateRunner?: SelfUpdateRunner;
    stopSignal?: () => Promise<string>;
    linear?: LinearClient;
    setupRunner?: SetupRunner;
    cliBin?: string;
    /** A fake loop, board and stream timer clock (D-094). */
    clock?: LoopClock;
    /** The fetch the status engine and the Linear survey route use. */
    statusFetch?: typeof fetch;
    /** Files to write before the app starts, by path relative to the temp root. */
    files?: (root: { repo: string; globalDir: string }) => Record<string, string>;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-app-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  if (options.origin) {
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", options.origin], { cwd: repo });
  }
  await mkdir(globalDir, { recursive: true });
  await mkdir(uiDir);
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  if (options.team !== undefined) {
    await writeFile(
      join(repo, ".harnessd", "config.toml"),
      `[linear]\nteam_id = "${options.team}"\n\n[daemon]\nport = 0\n`,
    );
  } else {
    // With no team the default source is markdown, which needs no setup (D-088).
    await writeFile(join(repo, ".harnessd", "config.toml"), 'task_source = "linear"\n');
  }
  const env = {
    HARNESSD_HOME: globalDir,
    ...(options.key === undefined ? {} : { LINEAR_API_KEY: options.key }),
  };
  for (const [path, text] of Object.entries(options.files?.({ repo, globalDir }) ?? {})) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  const config = await loadConfig({ globalDir, workspaceDir: join(repo, ".harnessd") });
  const app = await createApp({
    repoDir: repo,
    globalDir,
    env,
    config,
    status: {
      repoDir: repo,
      globalDir,
      env,
      ...(options.statusFetch === undefined ? {} : { fetch: options.statusFetch }),
    },
    checks: options.checks ?? (async (): Promise<Check[]> => []),
    log: () => {},
    ...(options.github ? { github: options.github } : {}),
    ...(options.selfUpdateRunner ? { selfUpdateRunner: options.selfUpdateRunner } : {}),
    ...(options.stopSignal ? { stopSignal: options.stopSignal } : {}),
    ...(options.linear ? { linear: options.linear } : {}),
    ...(options.setupRunner ? { setupRunner: options.setupRunner } : {}),
    ...(options.cliBin ? { cliBin: options.cliBin } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    permissionMode: "auto",
    uiDir,
  });
  return { app, repo, globalDir };
}

/** Every method and path runLoop served before MET-407. Each one is still served. */
const OLD_ROUTES = [
  "GET /api/board",
  "GET /api/agents",
  "GET /api/studio",
  "GET /api/logs",
  "GET /api/events",
  "POST /api/issues",
  "POST /api/issues/:key/edit",
  "POST /api/issues/:key/move",
  "POST /api/issues/:key/comment",
  "GET /api/issues/:key",
  "GET /api/coordinator/threads",
  "POST /api/coordinator/threads",
  "POST /api/coordinator/threads/:id/rename",
  "POST /api/coordinator/threads/:id/archive",
  "POST /api/coordinator/threads/:id/unarchive",
  "POST /api/coordinator/messages",
  "GET /api/coordinator/messages",
  "POST /api/coordinator/questions",
  "POST /api/coordinator/stop",
  "POST /api/coordinator/questions/:id/answer",
  "GET /api/coordinator/state",
  "GET /api/status",
  "GET /api/loop",
  "POST /api/start",
  "POST /api/harnesses/:id/hold/end",
  "GET /api/metrics",
  "GET /api/task-source",
  "POST /api/task-source",
  "GET /api/harnesses",
  "GET /api/team",
  "POST /api/team",
  "POST /api/limits/token-budget",
  "GET /api/harnesses/:id/models",
  "GET /api/harnesses/:id/limits",
  "POST /api/harnesses/:id/recheck",
  "POST /api/harnesses/claude-code/install",
  "POST /api/harnesses/claude-code/update",
  "POST /api/harnesses/claude-code/signin",
  "POST /api/harnesses/claude-code/path",
  "POST /api/harnesses/codex/install",
  "POST /api/harnesses/codex/update",
  "POST /api/harnesses/codex/signin",
  "POST /api/harnesses/codex/path",
  "POST /api/harnesses/opencode/install",
  "POST /api/harnesses/opencode/update",
  "POST /api/harnesses/opencode/path",
  "GET /api/setup/opencode/models",
  "GET /api/setup/opencode/providers",
  "POST /api/setup/opencode/providers/:provider/signin",
  "GET /api/secrets",
  "POST /api/secrets/linear.api_key",
  "POST /api/secrets/linear.api_key/remove",
  "POST /api/secrets/slack.webhook_url",
  "POST /api/secrets/slack.webhook_url/remove",
  "GET /index.html",
  "GET /",
];

/** The Project routes, in their unscoped form; each is also under /api/projects/<name>/. */
const PROJECT_ROUTES = [
  "GET /api/board",
  "GET /api/agents",
  "GET /api/studio",
  "GET /api/events",
  "POST /api/issues",
  "POST /api/issues/:key/edit",
  "POST /api/issues/:key/move",
  "POST /api/issues/:key/comment",
  "GET /api/issues/:key",
  "GET /api/coordinator/threads",
  "POST /api/coordinator/threads",
  "POST /api/coordinator/threads/:id/rename",
  "POST /api/coordinator/threads/:id/archive",
  "POST /api/coordinator/threads/:id/unarchive",
  "POST /api/coordinator/messages",
  "GET /api/coordinator/messages",
  "POST /api/coordinator/questions",
  "POST /api/coordinator/stop",
  "POST /api/coordinator/questions/:id/answer",
  "GET /api/coordinator/state",
  "GET /api/loop",
  "POST /api/start",
  "GET /api/metrics",
  "GET /api/team",
  "POST /api/team",
  "POST /api/limits/token-budget",
];

test("createApp holds every method and path of the routes runLoop served", async () => {
  const { app } = await makeApp();
  try {
    assert.equal(
      app.routes.some((route) => route.path === "/"),
      false,
      "createApp reads no page before the --once refusals",
    );
    await app.begin([]);
    const served = app.routes.map((route) => `${route.method} ${route.path}`);
    assert.deepEqual(
      OLD_ROUTES.filter((route) => !served.includes(route)),
      [],
      "every old route is still served",
    );
    // MET-407: GET /api/projects, and each Project route under /api/projects/:project/.
    const scoped = PROJECT_ROUTES.map((route) =>
      route.replace(" /api/", " /api/projects/:project/"),
    );
    assert.deepEqual(
      served.filter((route) => !OLD_ROUTES.includes(route)).sort(),
      [
        "GET /api/projects",
        // MET-409: the live add and a Project's own Linear key.
        "POST /api/projects",
        "POST /api/projects/:project/secrets/linear.api_key",
        "POST /api/projects/:project/secrets/linear.api_key/remove",
        // MET-410 review R1: the Project's own settings reads, scoped only.
        "GET /api/projects/:project/status",
        "GET /api/projects/:project/task-source",
        // MET-1037: each config value's source, global and Project scope.
        "GET /api/config/sources",
        "GET /api/projects/:project/config/sources",
        // MET-459: the read-only Linear workspace survey.
        "GET /api/projects/:project/linear/survey",
        // MET-460: the saved mapping, the proposal turn and the adopt write.
        "GET /api/projects/:project/linear/adoption",
        "POST /api/projects/:project/linear/propose",
        "POST /api/projects/:project/linear/adopt",
        // MET-1064: roles read and write, unscoped and scoped to a Project (D-101).
        "GET /api/roles",
        "POST /api/roles",
        "GET /api/projects/:project/roles",
        "POST /api/projects/:project/roles",
        // MET-1077: the workflow routes, unscoped and scoped to a Project (D-103).
        "GET /api/workflow",
        "POST /api/workflow",
        "GET /api/workflow/history",
        "POST /api/workflow/undo",
        "GET /api/projects/:project/workflow",
        "POST /api/projects/:project/workflow",
        "GET /api/projects/:project/workflow/history",
        "POST /api/projects/:project/workflow/undo",
        // MET-1038: the daemon-wide OS folder dialog for Add Project.
        "GET /api/system/folder-dialog",
        "POST /api/system/folder-dialog",
        // MET-1040: the one-turn check of a typed model id, and each Project's own.
        "POST /api/harnesses/:id/models/check",
        "POST /api/harnesses/antigravity/install",
        "POST /api/harnesses/antigravity/path",
        "POST /api/harnesses/antigravity/signin",
        "POST /api/harnesses/antigravity/update",
        "POST /api/harnesses/grok/install",
        "POST /api/harnesses/grok/path",
        "POST /api/harnesses/grok/signin",
        "POST /api/harnesses/grok/update",
        "POST /api/projects/:project/harnesses/:id/models/check",
        // MET-1045: the read-only Docs routes, unscoped and scoped (D-093).
        "GET /api/docs",
        "GET /api/docs/file",
        "GET /api/docs/search",
        "GET /api/projects/:project/docs",
        "GET /api/projects/:project/docs/file",
        "GET /api/projects/:project/docs/search",
        ...scoped,
      ].sort(),
    );
    assert.equal(new Set(served).size, served.length, "each route is served once");
  } finally {
    app.close();
  }
});

test("the coordinator routes answer in setup: an empty thread, a 409 POST and a 409 stop", async () => {
  const { app } = await makeApp();
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const history = await fetch(`${daemon.url}/api/coordinator/messages`);
    assert.equal(history.status, 200);
    const view = (await history.json()) as { threadId: string; version: number; items: unknown[] };
    assert.equal(view.version, 1);
    assert.equal(view.threadId.length > 0, true);
    assert.deepEqual(view.items, []);
    const threadList = await fetch(`${daemon.url}/api/coordinator/threads`);
    assert.equal(threadList.status, 200);
    const { threads } = (await threadList.json()) as { threads: { id: string; name: string }[] };
    assert.deepEqual(
      threads.map(({ id, name }) => ({ id, name })),
      [{ id: view.threadId, name: "Main" }],
    );
    const unknown = await fetch(`${daemon.url}/api/coordinator/state?threadId=missing`);
    assert.equal(unknown.status, 404);

    // MET-1025: the window and types reads go through the same route.
    const latest = await fetch(`${daemon.url}/api/coordinator/messages?window=latest`);
    assert.equal(latest.status, 200);
    assert.deepEqual(await latest.json(), { ...view, earlier: false });
    const filtered = await fetch(`${daemon.url}/api/coordinator/messages?after=0&types=notice`);
    assert.equal(filtered.status, 200);
    const badType = await fetch(`${daemon.url}/api/coordinator/messages?types=notice,bogus`);
    assert.equal(badType.status, 400);
    assert.equal(((await badType.json()) as { error: string }).error, "invalid_body");

    const posted = await fetch(`${daemon.url}/api/coordinator/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello.", idempotencyKey: "key-setup-1" }),
    });
    assert.equal(posted.status, 409);
    assert.equal(((await posted.json()) as { error: string }).error, "setup_incomplete");

    const stopped = await fetch(`${daemon.url}/api/coordinator/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "turn-1" }),
    });
    assert.equal(stopped.status, 409);
    assert.equal(((await stopped.json()) as { error: string }).error, "not_running");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("named coordinator thread routes keep archived history available", async () => {
  const { app } = await makeApp({
    files: ({ repo, globalDir }) => ({
      [join(globalDir, "projects", "release", "config.toml")]:
        `repos = [${JSON.stringify(repo)}]\n`,
    }),
  });
  const daemon = await startDaemon({ routes: app.routes });
  const base = `${daemon.url}/api/projects/release/coordinator`;
  const post = (route: string, body = {}) =>
    fetch(`${base}/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const created = await post("threads", { name: "  Release  " });
    assert.equal(created.status, 201);
    const { id, name } = (await created.json()) as { id: string; name: string };
    assert.equal(name, "Release");
    const list = await fetch(`${daemon.url}/api/coordinator/threads`);
    const { threads } = (await list.json()) as { threads: { id: string }[] };
    assert.equal(threads[1]?.id, id);
    const history = await fetch(`${base}/messages?threadId=${id}`);
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), { threadId: id, version: 1, items: [] });
    const archived = await post(`threads/${id}/archive`);
    assert.equal(archived.status, 200);
    assert.equal(typeof ((await archived.json()) as { archivedAt: unknown }).archivedAt, "string");
    const blocked = await post("messages", {
      threadId: id,
      text: "Hello",
      idempotencyKey: "key-named-http",
    });
    assert.equal(blocked.status, 409);
    assert.equal(((await blocked.json()) as { error: string }).error, "archived");
    const renamed = await post(`threads/${id}/rename`, { name: "Ship" });
    assert.equal(renamed.status, 200);
    assert.equal(((await renamed.json()) as { name: string }).name, "Ship");
    const reopened = await post(`threads/${id}/unarchive`);
    assert.equal(reopened.status, 200);
    assert.equal(((await reopened.json()) as { archivedAt: unknown }).archivedAt, null);
    const stop = await post("stop", { turnId: "missing", threadId: id });
    assert.equal(stop.status, 409);
    assert.equal(((await stop.json()) as { error: string }).error, "not_running");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("the question routes answer in setup and hold the D-073 contract (MET-315)", async () => {
  const { app } = await makeApp();
  const daemon = await startDaemon({ routes: app.routes });
  try {
    // The live state in setup is idle: setup and pause both read as idle.
    const state = await fetch(`${daemon.url}/api/coordinator/state`);
    assert.equal(state.status, 200);
    assert.deepEqual((await state.json()) as Record<string, unknown>, {
      state: "idle",
      openCount: 0,
    });

    // The answer route needs the loop: in setup it is 409 setup_incomplete.
    const answer = await fetch(
      `${daemon.url}/api/coordinator/questions/00000000-0000-4000-8000-000000000001/answer`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          answer: "Yes",
          idempotencyKey: "key-answer-app",
        }),
      },
    );
    assert.equal(answer.status, 409);
    assert.equal(((await answer.json()) as { error: string }).error, "setup_incomplete");

    // A malformed question id is 400, not 404 or 500.
    const bad = await fetch(`${daemon.url}/api/coordinator/questions/not-a-uuid/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer: "Yes", idempotencyKey: "key-answer-app" }),
    });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, "invalid_body");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("the chat resolves the running CLI to a node+bin shim, not the bin folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-cli-"));
  roots.push(root);
  const cli = join(root, "clone", "packages", "cli", "dist", "bin.js");
  await mkdir(dirname(cli), { recursive: true });
  const out = join(root, "argv1.txt");
  await writeFile(cli, `require("node:fs").writeFileSync(process.env.OUT, process.argv[1]);\n`);
  const wrapper = join(root, "harnessd");
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  await writeFile(wrapper, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, {
    mode: 0o755,
  });

  const launched = spawnSync(wrapper, ["--version"], {
    env: { ...process.env, OUT: out },
    encoding: "utf8",
  });
  assert.equal(launched.status, 0, launched.stderr);
  const childArgv1 = readFileSync(out, "utf8").trim();
  assert.equal(realpathSync(childArgv1), realpathSync(cli));

  const { app } = await makeApp({ cliBin: cli });
  try {
    const command = app.chat.ctlCommand();
    assert.ok(command);
    assert.equal(realpathSync(command.node), realpathSync(process.execPath));
    assert.equal(realpathSync(command.bin), realpathSync(cli));
    assert.equal(command.bin, realpathSync(childArgv1));
    assert.deepEqual(resolveCtlCommand({ argv1: childArgv1 }), {
      node: command.node,
      bin: command.bin,
    });
    assert.equal(command.path, dirname(command.shim));
    assert.equal(command.path.split(delimiter)[0], command.path);
    assert.equal(accessSync(command.shim, constants.X_OK), undefined);
    const shim = readFileSync(command.shim, "utf8");
    assert.equal(shim.startsWith("#!/bin/sh\n"), true);
    assert.equal(shim.includes(command.node), true);
    assert.equal(shim.includes(command.bin), true);
  } finally {
    app.close();
  }
});

test("createApp answers undefined accessors in setup and keeps one log and secret store", async () => {
  const { app } = await makeApp();
  try {
    const readiness = await app.prepare();
    assert.equal(readiness.ready, false);
    assert.equal(app.loop(), undefined);
    assert.equal(app.linear(), undefined);
    assert.equal(app.adapters(), undefined);
    assert.equal(app.board(), undefined);
    assert.equal(app.visibility(), undefined);
    assert.equal(app.teamId(), undefined);
    // The start checks and the Settings routes use the same store (D-030).
    assert.equal(app.options.secrets, app.secrets);
    app.log("one line");
    assert.deepEqual(
      app.logs.tail().map(({ text }) => text),
      ["one line"],
    );
  } finally {
    app.close();
  }
});

test("createApp uses the injected GitHub client over the default", async () => {
  const github = stubGitHub();
  const { app } = await makeApp({ github });
  try {
    assert.equal(app.github, github);
  } finally {
    app.close();
  }
});

test("createApp passes the self-update runner and the stop signal through", async () => {
  const selfUpdateRunner: SelfUpdateRunner = {
    async exec() {
      return { code: 0, stdout: "", stderr: "" };
    },
    async pathKind() {
      return undefined;
    },
  };
  const stopSignal = async () => "SIGTERM";
  const { app } = await makeApp({ selfUpdateRunner, stopSignal });
  try {
    assert.equal(app.selfUpdateRunner, selfUpdateRunner);
    assert.equal(app.stopSignal, stopSignal);
  } finally {
    app.close();
  }
});

test("createApp uses the injected Linear client once the loop starts", async () => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  try {
    await app.prepare();
    await app.begin([]);
    assert.equal(app.linear(), linear);
  } finally {
    app.close();
  }
});

test("the Linear accessor is undefined before the loop starts", async () => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  try {
    await app.prepare();
    assert.equal(app.linear(), undefined);
  } finally {
    app.close();
  }
});

test("createApp builds the loop at begin, and GET /api/loop keeps both states", async () => {
  const setup = await makeApp({ team: "MET" });
  await setup.app.prepare();
  const setupDaemon = await startDaemon({ routes: setup.app.routes });
  try {
    const body = await (await fetch(`${setupDaemon.url}/api/loop`)).json();
    assert.deepEqual(body, { state: "setup", blocking: ["linear.key"], repo: "repo" });
  } finally {
    setup.app.close();
    await setupDaemon.close();
  }

  const { app } = await makeApp({ key: "lin_api_test", team: "MET" });
  try {
    const readiness = await app.prepare();
    assert.equal(readiness.ready, true);
    assert.equal(app.loop(), undefined, "the loop is not built before the CLI begins");
    await app.begin([]);
    assert.ok(app.loop());
    assert.ok(app.linear());
    assert.ok(app.adapters());
    assert.ok(app.board());

    const daemon = await startDaemon({ routes: app.routes });
    try {
      const body = await (await fetch(`${daemon.url}/api/loop`)).json();
      assert.deepEqual(body, { state: "running", blocking: [], repo: "repo", limits: [] });
    } finally {
      await daemon.close();
    }
  } finally {
    app.close();
  }
});

test("GET /api/loop names the repo: the workspace folder's name, never an owner (MET-303)", async () => {
  const { app, repo } = await makeApp({ key: "lin_api_test", team: "MET" });
  await app.begin([]);
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const body = (await (await fetch(`${daemon.url}/api/loop`)).json()) as LoopView;
    assert.equal(body.repo, basename(repo));
    assert.ok(!String(body.repo).includes("/"), "the name alone, no owner or path");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("GET /api/loop prefers the GitHub repo name to the local folder", async () => {
  const { app } = await makeApp({ origin: "git@github.com:example/RemoteRepo.git" });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const body = (await (await fetch(`${daemon.url}/api/loop`)).json()) as LoopView;
    assert.equal(body.repo, "RemoteRepo");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("POST /api/start publishes the running loop view on /api/events", async () => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const res = await fetch(`${daemon.url}/api/events`, { signal: AbortSignal.timeout(5_000) });
    const seen = readEvents(res, (events) =>
      events.some((e) => e.event === "loop" && (e.data as { state?: string }).state === "running"),
    );
    const started = await fetch(`${daemon.url}/api/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(started.status, 200);
    const events = await seen;
    const loop = events.find(
      (e) => e.event === "loop" && (e.data as { state?: string }).state === "running",
    )?.data;
    assert.deepEqual(loop, { state: "running", blocking: [], repo: "repo", limits: [] });
  } finally {
    app.close();
    await daemon.close();
  }
});

test("a pause flag written outside the routes publishes on the next read", async () => {
  const { app, globalDir } = await makeApp();
  await app.begin([]);
  const daemon = await startDaemon({ pause: app.pause, routes: app.routes });
  try {
    const res = await fetch(`${daemon.url}/api/events`, { signal: AbortSignal.timeout(5_000) });
    const seen = readEvents(res, (events) =>
      events.some((e) => e.event === "pause" && (e.data as { paused?: boolean }).paused === true),
    );
    // The CLI writes the flag directly, with no daemon route (R1).
    await mkdir(join(globalDir, "state"), { recursive: true });
    await writeFile(
      join(globalDir, "state", "paused.json"),
      JSON.stringify({ paused: true, since: "2026-11-20T10:00:00.000Z", reason: "cli" }),
    );
    // A status read sees the CLI write, and the bus publishes the full state.
    assert.deepEqual(await app.pause.status(), {
      paused: true,
      since: "2026-11-20T10:00:00.000Z",
      reason: "cli",
    });
    const events = await seen;
    assert.deepEqual(
      events.find((e) => e.event === "pause" && (e.data as { paused?: boolean }).paused)?.data,
      { paused: true, since: "2026-11-20T10:00:00.000Z", reason: "cli" },
    );
  } finally {
    app.close();
    await daemon.close();
  }
});

test("pause and resume routes publish the new pause flag", async () => {
  const { app } = await makeApp();
  await app.begin([]);
  const daemon = await startDaemon({ pause: app.pause, routes: app.routes });
  try {
    const res = await fetch(`${daemon.url}/api/events`, { signal: AbortSignal.timeout(5_000) });
    const seen = readEvents(
      res,
      (events) => events.filter((e) => e.event === "pause").length === 3,
    );
    for (const route of ["pause", "resume"]) {
      const response = await fetch(`${daemon.url}/api/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 200);
    }
    const events = (await seen).filter((e) => e.event === "pause");
    assert.deepEqual(
      events.map((e) => (e.data as { paused: boolean }).paused),
      [false, true, false],
    );
  } finally {
    app.close();
    await daemon.close();
  }
});

test("a setup job change goes out on /api/events as a durable frame", async () => {
  let finish: (code: number) => void = () => {};
  const setupRunner: SetupRunner = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const { app } = await makeApp({ setupRunner });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const stream = await fetch(`${daemon.url}/api/events`, {
      signal: AbortSignal.timeout(5_000),
    });
    const seen = readEvents(stream, (events) =>
      events.some((e) => e.event === "job" && e.id !== undefined),
    );
    const started = await fetch(`${daemon.url}/api/harnesses/codex/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(started.status, 200);
    await started.json();
    const running = (await seen).find((e) => e.event === "job" && e.id !== undefined);
    assert.ok(running, "the job frame arrives on /api/events");
    assert.ok(running.id, "the job frame carries a durable id");
    assert.equal((running.data as JobView).state, "running");
  } finally {
    finish(0);
    app.close();
    await daemon.close();
  }
});

test("a first connect gets the current setup job as state, without an id", async () => {
  let finish: (code: number) => void = () => {};
  const setupRunner: SetupRunner = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const { app } = await makeApp({ setupRunner });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const started = await fetch(`${daemon.url}/api/harnesses/codex/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(started.status, 200);
    await started.json();
    const stream = await fetch(`${daemon.url}/api/events`, {
      signal: AbortSignal.timeout(5_000),
    });
    const seen = await readEvents(stream, (events) =>
      events.some((e) => e.event === "job" && e.id === undefined),
    );
    const current = seen.find((e) => e.event === "job" && e.id === undefined);
    assert.ok(current, "the current job arrives on a first connect");
    assert.equal((current.data as JobView).state, "running");
  } finally {
    finish(0);
    app.close();
    await daemon.close();
  }
});

test("a reconnect with an older Last-Event-ID replays the missed job frame", async () => {
  let finish: (code: number) => void = () => {};
  const setupRunner: SetupRunner = (_cmd, _args, onLine) => {
    onLine("added 1 package");
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const { app } = await makeApp({ setupRunner });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const stream = await fetch(`${daemon.url}/api/events`, {
      signal: AbortSignal.timeout(5_000),
    });
    const seen = readEvents(stream, (events) =>
      events.some((e) => e.event === "job" && (e.data as JobView).state === "failed"),
    );
    const started = await fetch(`${daemon.url}/api/harnesses/codex/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(started.status, 200);
    await started.json();
    finish(1);
    const events = await seen;
    const running = events.find(
      (e) => e.event === "job" && (e.data as JobView).state === "running",
    );
    const failed = events.find((e) => e.event === "job" && (e.data as JobView).state === "failed");
    assert.ok(running?.id, "the running frame has a durable id");
    assert.ok(failed?.id, "the failed frame has a durable id");

    const replay = await fetch(`${daemon.url}/api/events`, {
      headers: { "Last-Event-ID": running.id },
      signal: AbortSignal.timeout(5_000),
    });
    const replayed = readEvents(replay, (list) =>
      list.some((e) => e.event === "job" && (e.data as JobView).state === "failed"),
    );
    const missed = (await replayed).find(
      (e) => e.event === "job" && (e.data as JobView).state === "failed",
    );
    assert.ok(missed, "the missed job frame is sent again");
    assert.equal(missed.id, failed.id, "the replay keeps the frame's id");
    assert.deepEqual((missed.data as JobView).lines, ["added 1 package"]);
  } finally {
    finish(0);
    app.close();
    await daemon.close();
  }
});

test("a team save while the loop runs refreshes the running loop's agent table (MET-305)", async (t) => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  const daemon = await startDaemon({ routes: app.routes });
  const post = (path: string, body: unknown) =>
    fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const seen = readEvents(
      await fetch(`${daemon.url}/api/events`, { signal: AbortSignal.timeout(10_000) }),
      (events) =>
        events.some(
          (e) =>
            e.event === "agents" &&
            ((e.data as { agents?: Array<{ name: string; harness: string }> }).agents ?? []).some(
              (a) => a.name === "backend" && a.harness === "codex",
            ),
        ),
    );
    const started = await post("/api/start", {});
    assert.equal(started.status, 200);
    const loop = app.loop();
    assert.ok(loop);
    const refresh = t.mock.method(loop, "refreshAgents");

    const before = (await (await fetch(`${daemon.url}/api/agents`)).json()) as {
      agents: Array<{ name: string; harness: string }>;
    };
    assert.equal(
      before.agents.find((a) => a.name === "backend")?.harness,
      "claude-code",
      "the loop starts on the config it was built with",
    );

    // The card save: the whole team, with only backend's harness and model changed.
    const team = (await (await fetch(`${daemon.url}/api/team`)).json()) as {
      agents: Array<{ name: string; role: string; harness: string; model: string }>;
    };
    const rows = team.agents.map(({ name, role, harness, model }) => ({
      name,
      role,
      harness,
      model,
    }));
    const backend = rows.find((a) => a.name === "backend");
    assert.ok(backend);
    backend.harness = "codex";
    backend.model = "gpt-5";
    const saved = await post("/api/team", { agents: rows });
    assert.equal(saved.status, 200);

    // Verify the route updates the dispatch table, as well as the published agent view.
    assert.equal(refresh.mock.callCount(), 1);
    const refreshed = refresh.mock.calls[0]?.arguments[0].backend;
    assert.equal(refreshed?.harness, "codex");
    assert.equal(refreshed?.model, "gpt-5");
    const after = (await (await fetch(`${daemon.url}/api/agents`)).json()) as typeof before;
    assert.equal(after.agents.find((a) => a.name === "backend")?.harness, "codex");
    const events = await seen;
    const published = events.find(
      (e) =>
        e.event === "agents" &&
        ((e.data as { agents: Array<{ name: string; harness: string }> }).agents ?? []).some(
          (a) => a.name === "backend" && a.harness === "codex",
        ),
    );
    assert.ok(published, "the refresh publishes an agents event");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("a token budget save while the loop runs refreshes the running loop's limits (MET-395, D-089)", async (t) => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  const daemon = await startDaemon({ routes: app.routes });
  const post = (path: string, body: unknown) =>
    fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post("/api/start", {})).status, 200);
    const loop = app.loop();
    assert.ok(loop);
    const refresh = t.mock.method(loop, "refreshLimits");
    const read = (await (await fetch(`${daemon.url}/api/team`)).json()) as {
      limits: { token_budget: { S: number; M: number }; revision: string };
    };
    const saved = await post("/api/limits/token-budget", {
      S: 111_000,
      M: 222_000,
      revision: read.limits.revision,
    });
    assert.equal(saved.status, 200);
    assert.equal(refresh.mock.callCount(), 1);
    assert.deepEqual(refresh.mock.calls[0]?.arguments[0].token_budget, { S: 111_000, M: 222_000 });
    const after = (await (await fetch(`${daemon.url}/api/team`)).json()) as typeof read;
    assert.deepEqual(after.limits.token_budget, { S: 111_000, M: 222_000 });
    // A rejected save does not refresh anything.
    const stale = await post("/api/limits/token-budget", { S: 5, revision: read.limits.revision });
    assert.equal(stale.status, 409);
    assert.equal(refresh.mock.callCount(), 1);
  } finally {
    app.close();
    await daemon.close();
  }
});

test("a harness switch with the model unset drops the built-in reviewer's model at the next dispatch (review R2)", async (t) => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  const daemon = await startDaemon({ routes: app.routes });
  const post = (path: string, body: unknown) =>
    fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const started = await post("/api/start", {});
    assert.equal(started.status, 200);
    const loop = app.loop();
    assert.ok(loop);
    const refresh = t.mock.method(loop, "refreshAgents");

    const before = (await (await fetch(`${daemon.url}/api/team`)).json()) as {
      agents: Array<{ name: string; role: string; harness: string; model: string }>;
    };
    const reviewer = before.agents.find((a) => a.name === "reviewer");
    assert.equal(reviewer?.harness, "codex");
    assert.equal(reviewer?.model, "gpt-6.2-sol");

    // The card save: the reviewer switches harness with 'Harness default', which saves
    // an empty model. The old Codex model id must not pass to the new harness.
    const rows = before.agents.map((row) =>
      row.name === "reviewer"
        ? { name: row.name, role: row.role, harness: "claude-code", model: "" }
        : { name: row.name, role: row.role, harness: row.harness, model: row.model },
    );
    const saved = await post("/api/team", { agents: rows });
    assert.equal(saved.status, 200);

    assert.equal(refresh.mock.callCount(), 1);
    const refreshed = refresh.mock.calls[0]?.arguments[0].reviewer;
    assert.equal(refreshed?.harness, "claude-code");
    assert.equal(refreshed?.model, undefined, "the harness default, not the inherited id");
    // The team list also shows the effective model: empty, not the inherited id.
    const after = (await (await fetch(`${daemon.url}/api/team`)).json()) as typeof before;
    assert.equal(after.agents.find((a) => a.name === "reviewer")?.model, "");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("Harness default with the harness unchanged clears the built-in reviewer's model at the next dispatch (review R2)", async (t) => {
  const linear = stubLinear([]);
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  const daemon = await startDaemon({ routes: app.routes });
  const post = (path: string, body: unknown) =>
    fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const started = await post("/api/start", {});
    assert.equal(started.status, 200);
    const loop = app.loop();
    assert.ok(loop);
    const refresh = t.mock.method(loop, "refreshAgents");

    const before = (await (await fetch(`${daemon.url}/api/team`)).json()) as {
      agents: Array<{ name: string; role: string; harness: string; model: string }>;
    };
    assert.equal(before.agents.find((a) => a.name === "reviewer")?.model, "gpt-6.2-sol");

    // The card save: the reviewer keeps Codex and picks Harness default, which saves an
    // empty model. The inherited gpt-6.2-sol must not reach the next dispatch.
    const rows = before.agents.map((row) =>
      row.name === "reviewer"
        ? { name: row.name, role: row.role, harness: row.harness, model: "" }
        : { name: row.name, role: row.role, harness: row.harness, model: row.model },
    );
    const saved = await post("/api/team", { agents: rows });
    assert.equal(saved.status, 200);

    assert.equal(refresh.mock.callCount(), 1);
    const refreshed = refresh.mock.calls[0]?.arguments[0].reviewer;
    assert.equal(refreshed?.harness, "codex");
    assert.equal(refreshed?.model, undefined, "the harness default, not the inherited id");
    const after = (await (await fetch(`${daemon.url}/api/team`)).json()) as typeof before;
    assert.equal(after.agents.find((a) => a.name === "reviewer")?.model, "");
  } finally {
    app.close();
    await daemon.close();
  }
});

/** Reads server-sent events until `until` holds. */
async function readEvents(
  res: Response,
  until: (events: Array<{ id?: string; event: string; data: unknown }>) => boolean,
) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: Array<{ id?: string; event: string; data: unknown }> = [];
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
        events.push(
          id === undefined
            ? { event, data: JSON.parse(data) }
            : { id, event, data: JSON.parse(data) },
        );
      }
      end = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel();
  return events;
}

test("a team change after createApp is the one the loop and the board use", async () => {
  const teams: string[] = [];
  const { app, repo } = await makeApp({
    key: "lin_api_test",
    team: "OLD",
    linear: stubLinear(teams),
  });
  try {
    // This rewrite stands for a settings change while the self-update work runs.
    await writeFile(
      join(repo, ".harnessd", "config.toml"),
      '[linear]\nteam_id = "NEW"\n\n[daemon]\nport = 0\n',
    );
    const readiness = await app.prepare();
    if (!readiness.ready) assert.fail(readiness.message);
    assert.equal(readiness.teamId, "NEW");
    await app.begin([]);
    assert.equal(app.teamId(), "NEW");
    await app.board()?.read();
    assert.deepEqual(teams, ["scoped"]);
  } finally {
    app.close();
  }
});

test("GET /api/loop shows the Linear limit and its end while the gate is closed", async () => {
  const limitedUntil = "2026-12-06T13:30:00.000Z";
  const linear = {
    ...stubLinear([]),
    limitState: () => ({ limitedUntil, remaining: 0, limit: 5000 }),
  } as unknown as LinearClient;
  const { app } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  try {
    const readiness = await app.prepare();
    if (!readiness.ready) assert.fail(readiness.message);
    await app.begin([]);
    const daemon = await startDaemon({ routes: app.routes });
    try {
      const body = (await (await fetch(`${daemon.url}/api/loop`)).json()) as {
        linear?: { limitedUntil?: string; remaining?: number };
      };
      assert.equal(body.linear?.limitedUntil, limitedUntil);
      assert.equal(body.linear?.remaining, 0);
    } finally {
      await daemon.close();
    }
  } finally {
    app.close();
  }
});

test("the default startup schedule stays under the Linear budget with and without a stream (R1)", async () => {
  const counts = { requests: 0 };
  const fake = fakeClock();
  const { app } = await makeApp({
    key: "lin_api_test",
    team: "MET",
    linear: countingLinear(counts),
    clock: fake.clock,
  });
  const readiness = await app.prepare();
  if (!readiness.ready) assert.fail(readiness.message);
  await app.begin([]);
  // The default path: no --interval, so the loop uses 30 s busy / 120 s idle.
  app.loops.start();
  const daemon = await startDaemon({ routes: app.routes });
  const controller = new AbortController();
  try {
    const stream = await fetch(`${daemon.url}/api/events`, { signal: controller.signal });
    assert.equal(stream.status, 200);
    const reader = stream.body?.getReader();
    void (async () => {
      if (reader === undefined) return;
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    })().catch(() => undefined);

    await fake.advance(3_600_000, () => app.loops.idle());
    await app.loops.idle();
    const connectedHour = counts.requests;
    counts.requests = 0;

    controller.abort();
    await fake.advance(3_600_000, () => app.loops.idle());
    await app.loops.idle();
    const idleHour = counts.requests;

    assert.ok(connectedHour <= 1_000, `connected hour made ${connectedHour} requests`);
    assert.ok(idleHour <= 1_000, `stream-less hour made ${idleHour} requests`);
    assert.ok(connectedHour > 200, `the connected stream polled the board: ${connectedHour}`);
    assert.ok(idleHour > 20, `the idle loop ticked: ${idleHour}`);
    assert.ok(idleHour < connectedHour, "no stream means no 15 s board poll");
    assert.ok(idleHour <= 60, `120 s idle ticks make ~30 requests an hour, not 120: ${idleHour}`);

    const metrics = (await (await fetch(`${daemon.url}/api/metrics`)).json()) as {
      linear?: { lastTick?: { requests: number; interval: string } };
    };
    assert.ok(
      (metrics.linear?.lastTick?.requests ?? 99) <= 2,
      "an idle tick makes at most 2 requests",
    );
    assert.equal(metrics.linear?.lastTick?.interval, "idle");
  } finally {
    controller.abort();
    app.close();
    await daemon.close();
  }
});

test("a team removed after createApp is the blocker the app reports", async () => {
  const { app, repo } = await makeApp({ key: "lin_api_test", team: "OLD" });
  try {
    // This rewrite stands for a settings change while the self-update work runs.
    await writeFile(
      join(repo, ".harnessd", "config.toml"),
      'task_source = "linear"\n\n[daemon]\nport = 0\n',
    );
    const readiness = await app.prepare();
    if (readiness.ready) assert.fail("the team was removed");
    assert.equal(readiness.check, "linear.team");
    await app.begin([]);
    assert.equal(app.loop(), undefined);
  } finally {
    app.close();
  }
});

test("GET /api/metrics serves the rows in metrics.json and the totals, in setup too", async () => {
  const { app, repo } = await makeApp();
  await mkdir(join(repo, ".harnessd", "state"), { recursive: true });
  await writeFile(
    join(repo, ".harnessd", "state", "metrics.json"),
    JSON.stringify({
      version: 1,
      tickets: {
        p1: {
          parentId: "p1",
          key: "MET-1",
          pickedAt: "2026-11-20T10:00:00.000Z",
          doneAt: "2026-11-20T10:20:00.000Z",
          runs: { coordinator: 2, builder: 1, reviewer: 1, qa: 1 },
          reviewRounds: 1,
          qaRounds: 1,
          prs: ["MET-2"],
          needsInput: 0,
          humanActions: 0,
          stalls: 0,
          stops: {},
        },
      },
      links: {},
    }),
  );
  await app.prepare();
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const res = await fetch(`${daemon.url}/api/metrics`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      tickets: Array<{ key: string; leadMinutes: number; zeroTouch: boolean }>;
      totals: Record<string, unknown>;
    };
    assert.equal(body.tickets.length, 1);
    assert.equal(body.tickets[0]?.key, "MET-1");
    assert.equal(body.tickets[0]?.leadMinutes, 20);
    assert.equal(body.tickets[0]?.zeroTouch, true);
    assert.deepEqual(body.totals.leadMinutesMedian, {
      value: 20,
      target: 30,
      goal: "at_most",
      met: true,
    });
    assert.deepEqual(body.totals.runsPerPr, { value: 3, target: 3, goal: "at_most", met: true });
    assert.equal(body.totals.tickets, 1);

    const limited = (await (await fetch(`${daemon.url}/api/metrics?limit=1`)).json()) as {
      tickets: unknown[];
    };
    assert.equal(limited.tickets.length, 1);
    const bad = await fetch(`${daemon.url}/api/metrics?limit=0`);
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, "invalid_query");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("with a Project, the app reads metrics and the coordinator thread from the Project folder (MET-403)", async () => {
  const metrics = {
    version: 1,
    tickets: {
      p1: {
        parentId: "p1",
        key: "MET-403",
        pickedAt: "2026-12-03T09:00:00.000Z",
        runs: { coordinator: 1, builder: 1, reviewer: 0, qa: 0 },
        reviewRounds: 0,
        qaRounds: 0,
        prs: [],
        needsInput: 0,
        humanActions: 0,
        stalls: 0,
        stops: {},
      },
    },
    links: {},
  };
  const { app } = await makeApp({
    files: ({ repo, globalDir }) => {
      const project = join(globalDir, "projects", "harnessd");
      return {
        [join(project, "config.toml")]: `repos = [${JSON.stringify(repo)}]\n`,
        [join(project, "state", "metrics.json")]: JSON.stringify(metrics),
        [join(project, "coordinator", "thread.json")]: JSON.stringify({
          threadId: "thread-in-project",
          version: 1,
          cwd: repo,
          nextSeq: 1,
          contextTokens: 0,
        }),
        // The old repo paths hold other data, which the app must not read.
        [join(repo, ".harnessd", "state", "metrics.json")]: JSON.stringify({
          version: 1,
          tickets: {},
          links: {},
        }),
      };
    },
  });
  await app.prepare();
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const body = (await (await fetch(`${daemon.url}/api/metrics`)).json()) as {
      tickets: Array<{ key: string }>;
    };
    assert.deepEqual(
      body.tickets.map((t) => t.key),
      ["MET-403"],
    );
    const thread = (await (await fetch(`${daemon.url}/api/coordinator/messages`)).json()) as {
      threadId: string;
    };
    assert.equal(thread.threadId, "thread-in-project");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("GET /api/studio returns an empty snapshot during setup", async () => {
  const { app } = await makeApp();
  await app.prepare();
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const response = await fetch(`${daemon.url}/api/studio`);
    assert.equal(response.status, 200);
    const { at, ...studio } = (await response.json()) as StudioSnapshot;
    assert.ok(Number.isFinite(Date.parse(at)));
    assert.deepEqual(studio, { lanes: [], merges: [] });
    const stream = await fetch(`${daemon.url}/api/events`, { signal: AbortSignal.timeout(5_000) });
    const events = await readEvents(stream, (items) =>
      items.some((item) => item.event === "studio"),
    );
    const frame = events.find((item) => item.event === "studio");
    assert.equal(frame?.id, undefined);
    assert.deepEqual(frame?.data, { ...studio, at });
    // fetch cannot set Host, so a raw request checks the loopback rule.
    const forbidden = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${daemon.url}/api/studio`, { headers: { host: "evil.test" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(forbidden, 403);
  } finally {
    await daemon.close();
    await app.close();
  }
});

// --- MET-459: GET /api/projects/<name>/linear/survey --------------------------------

test("the Project's Linear survey route answers the workspace through its own key (MET-459)", async () => {
  const seen: string[] = [];
  const statusFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string };
    seen.push(body.query);
    return Response.json({
      data: surveyOr(body, {
        teams: {
          nodes: [
            {
              id: "team-1",
              key: "OPS",
              name: "Operations",
              states: { nodes: [{ id: "s1", name: "Todo", type: "unstarted", position: 0 }] },
              labels: { nodes: [{ id: "l1", name: "area:api" }] },
              projects: {
                nodes: [
                  {
                    id: "p1",
                    name: "Atlas",
                    projectMilestones: { nodes: [{ id: "m1", name: "Beta" }] },
                  },
                ],
              },
            },
          ],
        },
      }),
    });
  }) as typeof fetch;
  const { app } = await makeApp({
    key: "lin_api_project",
    statusFetch,
    files: ({ repo, globalDir }) => ({
      [join(globalDir, "projects", "app", "config.toml")]: [
        `repos = [${JSON.stringify(repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        'team_id = "OPS"',
        "",
      ].join("\n"),
    }),
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/linear/survey`);
    assert.equal(answer.status, 200);
    const body = (await answer.json()) as { teams: Array<{ key: string; states: unknown[] }> };
    assert.equal(body.teams[0]?.key, "OPS");
    assert.equal(body.teams[0]?.states.length, 1);
    assert.match(seen[0] ?? "", /query SurveyTeams/);

    const unknown = await fetch(`${daemon.url}/api/projects/zzz/linear/survey`);
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { error: string }).error, "unknown_project");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("the survey route answers 409 linear_key_missing and 502 linear_error (MET-459)", async () => {
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => ({
    [join(globalDir, "projects", "app", "config.toml")]: [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      "",
    ].join("\n"),
  });

  const noKey = await makeApp({ files });
  const noKeyDaemon = await startDaemon({ routes: noKey.app.routes });
  try {
    const answer = await fetch(`${noKeyDaemon.url}/api/projects/app/linear/survey`);
    assert.equal(answer.status, 409);
    assert.equal(((await answer.json()) as { error: string }).error, "linear_key_missing");
  } finally {
    await noKeyDaemon.close();
    noKey.app.close();
  }

  const failing = await makeApp({
    key: "lin_api_project",
    files,
    statusFetch: (async () =>
      Response.json({ errors: [{ message: "Linear is down." }] })) as unknown as typeof fetch,
  });
  const failingDaemon = await startDaemon({ routes: failing.app.routes });
  try {
    const answer = await fetch(`${failingDaemon.url}/api/projects/app/linear/survey`);
    assert.equal(answer.status, 502);
    const body = (await answer.json()) as { error: string; message: string };
    assert.equal(body.error, "linear_error");
    assert.match(body.message, /Linear is down/);
  } finally {
    await failingDaemon.close();
    failing.app.close();
  }
});

// --- MET-460: the adopt, adoption and propose routes --------------------------------

test("the adopt route answers 400 with the unknown names and writes nothing (MET-460)", async () => {
  const statusFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string };
    return Response.json({
      data: surveyOr(body, {
        teams: {
          nodes: [
            {
              id: "team-1",
              key: "OPS",
              name: "Operations",
              states: { nodes: [{ id: "s1", name: "Todo", type: "unstarted", position: 0 }] },
              labels: { nodes: [{ id: "l1", name: "area:api" }] },
              projects: { nodes: [{ id: "p1", name: "Atlas", projectMilestones: { nodes: [] } }] },
            },
          ],
        },
      }),
    });
  }) as typeof fetch;
  let configText = "";
  let configPath = "";
  const { app } = await makeApp({
    key: "lin_api_project",
    statusFetch,
    files: ({ repo, globalDir }) => {
      configPath = join(globalDir, "projects", "app", "config.toml");
      configText = [
        "# keep",
        `repos = [${JSON.stringify(repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        'team_id = "OPS"',
        "",
      ].join("\n");
      return { [configPath]: configText };
    },
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        project: "Nope",
        states: { ready: "Nowhere" },
        area_labels: ["area:none"],
      }),
    });
    assert.equal(answer.status, 400);
    const body = (await answer.json()) as {
      error: string;
      fields?: Record<string, string>;
    };
    assert.equal(body.error, "invalid_body");
    assert.equal(body.fields?.project !== undefined, true);
    assert.equal(body.fields?.["states.ready"] !== undefined, true);
    assert.equal(body.fields?.area_labels !== undefined, true);
    assert.equal(readFileSync(configPath, "utf8"), configText, "a refused adopt writes nothing");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("adopt refuses a repo task_source that would win after a restart (MET-460 R4)", async () => {
  let configText = "";
  let configPath = "";
  const statusFetch = (async () => {
    throw new Error("the adopt route must check the source before any Linear read");
  }) as typeof fetch;
  const { app } = await makeApp({
    key: "lin_api_project",
    statusFetch,
    files: ({ repo, globalDir }) => {
      configPath = join(globalDir, "projects", "app", "config.toml");
      configText = [
        `repos = [${JSON.stringify(repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        'team_id = "OPS"',
        "",
      ].join("\n");
      return {
        // The repo layer merges last, so an explicit markdown there wins after a restart.
        [join(repo, ".harnessd", "config.toml")]: 'task_source = "markdown"\n',
        [configPath]: configText,
      };
    },
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        states: {
          backlog: "Backlog",
          ready: "Todo",
          in_progress: "Doing",
          in_review: "Blocked",
          done: "Done",
          needs_input: "Needs input",
          canceled: "Canceled",
        },
        createStates: ["backlog", "needs_input"],
      }),
    });
    assert.equal(answer.status, 409);
    const body = (await answer.json()) as { error: string; message: string };
    assert.equal(body.error, "task_source_conflict");
    assert.match(body.message, /\.harnessd\/config\.toml/);
    assert.match(body.message, /task_source = "markdown"/);
    assert.equal(readFileSync(configPath, "utf8"), configText, "a refused adopt writes nothing");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("adopt refuses a repo [linear] team that differs from the confirmed one, before any write (MET-460)", async () => {
  const teams = (key: string, id: string) => ({
    id,
    key,
    name: key,
    states: {
      nodes: [
        { id: `${id}-backlog`, name: "Backlog", type: "backlog", position: 0 },
        { id: `${id}-todo`, name: "Todo", type: "unstarted", position: 1 },
        { id: `${id}-doing`, name: "Doing", type: "started", position: 2 },
        { id: `${id}-review`, name: "Review", type: "started", position: 3 },
        { id: `${id}-done`, name: "Done", type: "completed", position: 4 },
        { id: `${id}-input`, name: "Needs input", type: "started", position: 5 },
        { id: `${id}-canceled`, name: "Canceled", type: "canceled", position: 6 },
      ],
    },
    labels: { nodes: [{ id: `${id}-label`, name: "area:api" }] },
    projects: { nodes: [] },
  });
  let mutations = 0;
  const statusFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string };
    if (/^\s*mutation/.test(body.query)) mutations += 1;
    return Response.json({
      data: surveyOr(body, {
        teams: { nodes: [teams("OPS", "team-ops"), teams("WEB", "team-web")] },
      }),
    });
  }) as typeof fetch;
  let configText = "";
  let configPath = "";
  const { app } = await makeApp({
    key: "lin_api_project",
    statusFetch,
    files: ({ repo, globalDir }) => {
      configPath = join(globalDir, "projects", "app", "config.toml");
      configText = [
        `repos = [${JSON.stringify(repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        'team_id = "OPS"',
        "",
      ].join("\n");
      return {
        // The repo layer merges last, so its team would win over the confirmed OPS.
        [join(repo, ".harnessd", "config.toml")]:
          'task_source = "linear"\n\n[linear]\nteam_id = "WEB"\n',
        [configPath]: configText,
      };
    },
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        states: {
          backlog: "Icebox",
          ready: "Todo",
          in_progress: "Doing",
          in_review: "Review",
          done: "Done",
          needs_input: "Needs input",
          canceled: "Canceled",
        },
        createStates: ["backlog"],
      }),
    });
    assert.equal(answer.status, 409, await answer.clone().text());
    const body = (await answer.json()) as { error: string; message: string };
    assert.equal(body.error, "linear_mapping_conflict");
    assert.match(body.message, /\.harnessd\/config\.toml/);
    assert.match(body.message, /team_id = "WEB"/);
    assert.match(body.message, /OPS/);
    assert.equal(readFileSync(configPath, "utf8"), configText, "a refused adopt writes nothing");
    assert.equal(mutations, 0, "a refused adopt creates no remote state");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("GET adoption answers the saved mapping, unadopted before a confirmation (MET-460)", async () => {
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => ({
    [join(globalDir, "projects", "app", "config.toml")]: [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      'milestone = "Beta"',
      "",
    ].join("\n"),
  });
  const { app } = await makeApp({ files });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/linear/adoption`);
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), {
      team_id: "OPS",
      milestone: "Beta",
      adopted: false,
    });
  } finally {
    await daemon.close();
    app.close();
  }
});

test("GET adoption follows the linear.adopted check, not adopted_at alone (MET-460 R11)", async () => {
  let state: Check["state"] = "ok";
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => ({
    [join(globalDir, "projects", "app", "config.toml")]: [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      'adopted_at = "2026-12-06T10:00:00.000Z"',
      "",
    ].join("\n"),
  });
  const { app } = await makeApp({
    files,
    checks: async () => [
      {
        id: "linear.adopted",
        state,
        detail: state === "ok" ? "workspace adopted" : "no key is saved",
        fix: state === "ok" ? "" : "Paste a Linear key.",
      },
    ],
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const okAnswer = await fetch(`${daemon.url}/api/projects/app/linear/adoption`);
    assert.equal(((await okAnswer.json()) as { adopted: boolean }).adopted, true);

    state = "missing";
    const missing = await fetch(`${daemon.url}/api/projects/app/linear/adoption`);
    const body = (await missing.json()) as { adopted: boolean; reason?: string };
    assert.equal(body.adopted, false);
    assert.match(body.reason ?? "", /no key/);
  } finally {
    await daemon.close();
    app.close();
  }
});

test("GET adoption names the linear.key detail and keyMissing when no key resolves (MET-1085)", async () => {
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => ({
    [join(globalDir, "projects", "app", "config.toml")]: [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      "",
    ].join("\n"),
  });
  const waitingOnKey =
    (key: Check): (() => Promise<Check[]>) =>
    async () => [
      key,
      {
        id: "linear.adopted",
        state: "missing",
        detail: "not checked",
        fix: "Fix linear.key first.",
      },
    ];

  const noKey = await makeApp({
    files,
    checks: waitingOnKey({
      id: "linear.key",
      state: "missing",
      detail: "no key is saved and LINEAR_API_KEY is not set",
      fix: "Paste a Linear personal API key in Settings.",
    }),
  });
  const noKeyDaemon = await startDaemon({ routes: noKey.app.routes });
  try {
    const answer = await fetch(`${noKeyDaemon.url}/api/projects/app/linear/adoption`);
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), {
      team_id: "OPS",
      adopted: false,
      reason: "no key is saved and LINEAR_API_KEY is not set",
      keyMissing: true,
    });
  } finally {
    await noKeyDaemon.close();
    noKey.app.close();
  }

  // A key that resolves but Linear rejects names the cause, and keeps keyMissing out.
  const rejected = await makeApp({
    key: "lin_api_project",
    files,
    checks: waitingOnKey({
      id: "linear.key",
      state: "fail",
      detail: "Linear rejected the key (env)",
      fix: "Create a new personal API key in Linear.",
    }),
  });
  const rejectedDaemon = await startDaemon({ routes: rejected.app.routes });
  try {
    const body = (await (
      await fetch(`${rejectedDaemon.url}/api/projects/app/linear/adoption`)
    ).json()) as Record<string, unknown>;
    assert.equal(body.adopted, false);
    assert.equal(body.reason, "Linear rejected the key (env)");
    assert.equal("keyMissing" in body, false);
  } finally {
    await rejectedDaemon.close();
    rejected.app.close();
  }

  // A rate limit is no wait on the key: the reason stays the adopted check's own detail.
  const limitedDetail = "Linear limited until 2026-12-16T10:00:00.000Z";
  const limited = await makeApp({
    key: "lin_api_project",
    files,
    checks: async () => [
      { id: "linear.key", state: "warn", detail: limitedDetail, fix: "Wait for the reset." },
      { id: "linear.adopted", state: "warn", detail: limitedDetail, fix: "Wait for the reset." },
    ],
  });
  const limitedDaemon = await startDaemon({ routes: limited.app.routes });
  try {
    const body = (await (
      await fetch(`${limitedDaemon.url}/api/projects/app/linear/adoption`)
    ).json()) as Record<string, unknown>;
    assert.equal(body.reason, limitedDetail);
    assert.equal("keyMissing" in body, false);
  } finally {
    await limitedDaemon.close();
    limited.app.close();
  }
});

test("GET adoption answers keyMissing when the saved key file cannot be read (MET-1085 R1)", {
  skip: process.getuid?.() === 0 ? "root reads any file" : false,
}, async () => {
  let keyFile = "";
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => {
    keyFile = join(globalDir, "secrets", "linear.api_key");
    return {
      [join(globalDir, "projects", "app", "config.toml")]: [
        `repos = [${JSON.stringify(repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        'team_id = "OPS"',
        "",
      ].join("\n"),
      [keyFile]: "lin_api_saved",
    };
  };
  // The status check turns the read failure into the linear.key detail (status.ts lookup).
  const detail = "could not read the secret: EACCES: permission denied";
  const { app } = await makeApp({
    files,
    checks: async () => [
      { id: "linear.key", state: "fail", detail, fix: "Fix the key named above." },
      {
        id: "linear.adopted",
        state: "missing",
        detail: "not checked",
        fix: "Fix linear.key first.",
      },
    ],
  });
  await chmod(dirname(keyFile), 0o700);
  await chmod(keyFile, 0o000);
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/linear/adoption`);
    assert.equal(answer.status, 200);
    const body = (await answer.json()) as Record<string, unknown>;
    assert.equal(body.adopted, false);
    assert.equal(body.keyMissing, true);
    assert.match(String(body.reason), /EACCES/);
  } finally {
    await chmod(keyFile, 0o600);
    await daemon.close();
    app.close();
  }
});

const postJson = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

// --- MET-1037: config value-source routes -----------------------------------------

test("the Project config sources route reports each layer, and unknown is 404 unknown_project", async () => {
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => ({
    [join(globalDir, "config.toml")]: [
      "[limits]",
      "max_concurrent = 2",
      "[linear]",
      'team_id = "GLOBAL"',
    ].join("\n"),
    [join(globalDir, "agents", "qa.md")]: "---\nmodel: global-qa\n---\n",
    [join(globalDir, "projects", "app", "config.toml")]: [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "[linear]",
      'team_id = "APP"',
      "",
    ].join("\n"),
    [join(globalDir, "projects", "app", "agents", "reviewer.md")]:
      "---\nmodel: app-reviewer\n---\n",
    [join(globalDir, "projects", "other", "config.toml")]: [
      `repos = [${JSON.stringify(join(repo, "..", "other"))}]`,
      'task_source = "markdown"',
      "",
    ].join("\n"),
    [join(repo, ".harnessd", "config.toml")]: "[limits]\nmax_concurrent = 5\n",
  });
  const { app } = await makeApp({ files });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/projects/app/config/sources`);
    assert.equal(answer.status, 200);
    const { sources } = (await answer.json()) as { sources: Record<string, string> };
    assert.equal(sources.task_source, "project");
    assert.equal(sources["limits.max_concurrent"], "repo");
    assert.equal(sources["linear.team_id"], "project");
    assert.equal(sources["agents.reviewer.model"], "agent");
    assert.equal(sources["limits.max_runs"], "default");

    const unknown = await fetch(`${daemon.url}/api/projects/zzz/config/sources`);
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { error: string }).error, "unknown_project");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("the global config sources route answers with two Projects present and never 409s", async () => {
  const files = ({ repo, globalDir }: { repo: string; globalDir: string }) => ({
    [join(globalDir, "config.toml")]: [
      "[limits]",
      "max_concurrent = 2",
      "[linear]",
      'team_id = "GLOBAL"',
    ].join("\n"),
    [join(globalDir, "agents", "qa.md")]: "---\nmodel: global-qa\n---\n",
    [join(globalDir, "projects", "app", "config.toml")]: [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "[linear]",
      'team_id = "APP"',
      "",
    ].join("\n"),
    [join(globalDir, "projects", "other", "config.toml")]: [
      `repos = [${JSON.stringify(join(repo, "..", "other"))}]`,
      'task_source = "markdown"',
      "",
    ].join("\n"),
    [join(repo, ".harnessd", "config.toml")]: "[limits]\nmax_concurrent = 5\n",
  });
  const { app } = await makeApp({ files });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const answer = await fetch(`${daemon.url}/api/config/sources`);
    assert.equal(answer.status, 200);
    const { sources } = (await answer.json()) as { sources: Record<string, string> };
    assert.equal(sources["limits.max_concurrent"], "global");
    assert.equal(sources["linear.team_id"], "global");
    assert.equal(sources["agents.qa.model"], "agent");
    assert.equal(sources.task_source, "default");
    assert.equal(sources["agents.reviewer.model"], "default");
    assert.equal(Object.values(sources).includes("repo"), false);
    assert.equal(Object.values(sources).includes("project"), false);
  } finally {
    await daemon.close();
    app.close();
  }
});

test("hold/end answers 404 for an unknown harness and 409 setup_incomplete in setup (MET-399)", async () => {
  const { app } = await makeApp({ team: "MET" });
  await app.prepare();
  const daemon = await startDaemon({ routes: app.routes });
  try {
    const unknown = await postJson(`${daemon.url}/api/harnesses/cursor/hold/end`, {});
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { error: string }).error, "not_found");
    const nonsense = await postJson(`${daemon.url}/api/harnesses/nope/hold/end`, {});
    assert.equal(nonsense.status, 404);

    const setup = await postJson(`${daemon.url}/api/harnesses/opencode/hold/end`, {});
    assert.equal(setup.status, 409);
    const body = (await setup.json()) as { error: string; message: string };
    assert.equal(body.error, "setup_incomplete");
    assert.match(body.message, /linear\.key/);

    const options = await postJson(`${daemon.url}/api/harnesses/opencode/hold/end`, { x: 1 });
    assert.equal(options.status, 400, "the body takes no options");
  } finally {
    app.close();
    await daemon.close();
  }
});

test("hold/end ends the OpenCode hold before it answers, so GET /api/loop lists none; a second call is a no-op (MET-399)", async () => {
  const linear = stubLinear([]);
  const { app, repo } = await makeApp({ key: "lin_api_test", team: "MET", linear });
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const state = {
    ...emptyLoopState(),
    limits: { opencode: { until, since: new Date().toISOString() } },
  };
  await mkdir(join(repo, ".harnessd", "state"), { recursive: true });
  await writeFile(join(repo, ".harnessd", "state", "loop.json"), JSON.stringify(state));
  const daemon = await startDaemon({ routes: app.routes });
  try {
    assert.equal((await postJson(`${daemon.url}/api/start`, {})).status, 200);
    const loop = app.loop();
    assert.ok(loop);
    await loop.releaseExpiredHolds();
    const before = (await (await fetch(`${daemon.url}/api/loop`)).json()) as LoopView;
    assert.deepEqual("limits" in before ? before.limits?.map((l) => l.harness) : undefined, [
      "opencode",
    ]);

    const ended = await postJson(`${daemon.url}/api/harnesses/opencode/hold/end`, {});
    assert.equal(ended.status, 200);
    const answer = (await ended.json()) as Record<string, unknown>;
    assert.equal(answer.harness, "opencode");
    assert.equal(answer.ended, true);
    assert.equal(answer.hold, null);
    assert.equal(typeof answer.endedAt, "string");

    const after = (await (await fetch(`${daemon.url}/api/loop`)).json()) as LoopView;
    assert.deepEqual("limits" in after ? after.limits : undefined, []);

    const again = await postJson(`${daemon.url}/api/harnesses/opencode/hold/end`, {});
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { harness: "opencode", ended: false, reason: "no_hold" });
  } finally {
    app.close();
    await daemon.close();
  }
});
