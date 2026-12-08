import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { BoardIssue } from "@harnessd/shared";
import { createApp, findLoopBlocker } from "../app.ts";
import { loadConfig } from "../config/load.ts";
import type { LoopSnapshot } from "../coordinator/loop.ts";
import { LinearClient, LinearError } from "../linear/client.ts";
import { createSecretStore } from "../secrets/store.ts";
import { createBoardWriter, issueRoutes } from "../server/board-writer.ts";
import { startDaemon } from "../server/daemon.ts";
import { createEventBus } from "../server/events.ts";
import { createBoardSource } from "../server/ui.ts";
import type { Check } from "../status/status.ts";
import { runStatus } from "../status/status.ts";
import { defaultTaskSources, linearEntry, type TaskSourceEntry } from "./registry.ts";
import { type TaskSource, TaskSourceError } from "./source.ts";

const roots: string[] = [];
const closers: Array<{ close(): Promise<void> }> = [];
after(async () => {
  for (const daemon of closers) await daemon.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const idle: LoopSnapshot = { lastPollAt: null, runs: [], blocked: [], limits: [], usage: {} };

function card(key: string, state = "Ready"): BoardIssue {
  return {
    id: `id-${key}`,
    key,
    title: `Title ${key}`,
    state,
    priority: 3,
    labels: [],
    url: `https://tasks.test/${key}`,
    blockedBy: [],
    updatedAt: "2026-11-30T09:00:00.000Z",
  };
}

/** A source that is not Linear. It has no name lookups, no resetConnections and no Linear scope. */
function fakeSource(overrides: Partial<TaskSource> = {}): TaskSource & { moves: string[] } {
  const moves: string[] = [];
  const unused = async (): Promise<never> => assert.fail("not used in this test");
  const source: TaskSource = {
    listBoard: async () => [card("T-1")],
    listBoardChildren: async () => [],
    listReady: async () => [],
    listReadyContaining: async () => [],
    listChildren: async () => [],
    getIssue: unused,
    readIssue: async (key) => {
      if (key === "T-404") throw new TaskSourceError("not_found", `Task ${key} not found.`);
      if (key === "T-500") throw new TaskSourceError("disk", "The task folder is unreadable.");
      const board = card(key);
      return {
        issue: {
          id: board.id,
          key,
          title: board.title,
          description: "",
          priority: 3,
          state: "Ready",
          labels: [],
          size: undefined,
          doneWhen: [],
          url: board.url,
          blockedBy: [],
        },
        board,
        team: null,
        project: null,
      };
    },
    createIssue: async (input) => card("T-2", input.state),
    updateIssue: async (id, input) => {
      moves.push(`${id}:${input.stateId}:${input.sortOrder}`);
      return card("T-1", input.stateId ?? "Ready");
    },
    updateDescription: async () => {},
    moveTo: async () => {},
    comment: async () => "comment-1",
    createSubIssue: unused,
    createBlocksRelation: async () => {},
    probe: async () => "me",
    ...overrides,
  };
  return Object.assign(source, { moves });
}

test("the issue routes run on a source that is not Linear: not_found is 404, any other error is 502", async () => {
  const source = fakeSource();
  const board = createBoardSource({ read: async () => [card("T-1")], loop: () => idle });
  await board.read();
  const writer = createBoardWriter({
    linear: () => source,
    team: () => undefined,
    board,
    loop: () => idle,
    shipped: () => ({}),
    bus: createEventBus(),
    log: () => {},
  });
  const daemon = await startDaemon({ routes: issueRoutes(writer) });
  closers.push(daemon);

  const read = await fetch(`${daemon.url}/api/issues/T-1`);
  assert.equal(read.status, 200);

  const move = await fetch(`${daemon.url}/api/issues/T-1/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: "Done", after: null, idempotencyKey: "move-key-1" }),
  });
  assert.equal(move.status, 200);
  // A source with no name lookups takes the state name as its id.
  assert.deepEqual(source.moves, ["id-T-1:Done:0"]);

  const missing = await fetch(`${daemon.url}/api/issues/T-404`);
  assert.equal(missing.status, 404);

  const failed = await fetch(`${daemon.url}/api/issues/T-500`);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), {
    error: "linear_error",
    message: "The task folder is unreadable.",
  });
});

test("the Linear source still answers 502 linear_error and 404 not_found", async () => {
  const error = new LinearError("graphql", "Linear is down.");
  assert.ok(error instanceof TaskSourceError);
  assert.equal(error.code, "graphql");
  const source = fakeSource({
    readIssue: async (key) => {
      if (key === "MET-404") throw new LinearError("not_found", "Linear issue MET-404 not found.");
      throw error;
    },
  });
  const board = createBoardSource({ read: async () => [], loop: () => idle });
  const writer = createBoardWriter({
    linear: () => source,
    team: () => undefined,
    board,
    loop: () => idle,
    shipped: () => ({}),
    bus: createEventBus(),
    log: () => {},
  });
  const daemon = await startDaemon({ routes: issueRoutes(writer) });
  closers.push(daemon);
  assert.equal((await fetch(`${daemon.url}/api/issues/MET-404`)).status, 404);
  const failed = await fetch(`${daemon.url}/api/issues/MET-1`);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "linear_error", message: "Linear is down." });
});

test("the Linear client is a TaskSource: scoped calls, probe and resetConnections", async () => {
  const sent: Array<{ query: string; variables: Record<string, unknown> }> = [];
  let resets = 0;
  const client = new LinearClient({
    apiKey: async () => "lin_api_test",
    scope: { teamId: "MET" },
    fetch: (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
      sent.push(body);
      const data = body.query.includes("viewer")
        ? { viewer: { id: "user-1" } }
        : { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
      return Response.json({ data });
    }) as unknown as typeof fetch,
    newDispatcher: () => {
      resets += 1;
      return { close: async () => {} } as never;
    },
  });
  const source: TaskSource = client;
  assert.equal(await source.probe(), "user-1");
  assert.deepEqual(await source.listReady(), []);
  assert.deepEqual(await source.listReadyContaining("marker"), []);
  assert.deepEqual(sent[1]?.variables.filter, {
    team: { key: { eqIgnoreCase: "MET" } },
    state: { name: { eqIgnoreCase: "Ready" } },
  });
  const before = resets;
  source.resetConnections?.();
  assert.equal(resets, before + 1);
});

test("the registry holds linear and markdown", () => {
  const sources = defaultTaskSources();
  assert.deepEqual([...sources.keys()], ["linear", "markdown"]);
  assert.deepEqual(sources.get("linear")?.checks, [
    "linear.key",
    "linear.team",
    "linear.states",
    "linear.adopted",
  ]);
});

async function workspace(config: string) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-source-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await mkdir(globalDir, { recursive: true });
  await mkdir(uiDir);
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  await writeFile(join(repo, ".harnessd", "config.toml"), config);
  return { repo, globalDir, uiDir, env: { HARNESSD_HOME: globalDir } };
}

const statusOptions = (w: { repo: string; globalDir: string; env: NodeJS.ProcessEnv }) => ({
  repoDir: w.repo,
  globalDir: w.globalDir,
  env: w.env,
  exec: (async () => {
    throw new Error("no process in this test");
  }) as never,
  isExecutable: async () => false,
  portFree: async () => true,
  fetch: (async () => {
    throw new Error("no network in this test");
  }) as unknown as typeof fetch,
});

test("a selected source with no factory blocks with tasks.source and no linear check", async () => {
  const w = await workspace('task_source = "markdown"\n');
  const linearOnly = new Map([["linear", linearEntry]]);
  const checks = await runStatus({ ...statusOptions(w), taskSources: linearOnly });
  const source = checks.find((c) => c.id === "tasks.source");
  assert.equal(source?.state, "missing");
  assert.equal(source?.detail, "markdown source is not built yet");
  assert.equal(
    source?.fix,
    'Set [linear] team_id, or task_source = "linear", in .harnessd/config.toml.',
  );
  assert.deepEqual(
    checks.filter((c) => c.id.startsWith("linear.")),
    [],
  );
  const config = await loadConfig({
    globalDir: w.globalDir,
    workspaceDir: join(w.repo, ".harnessd"),
  });
  assert.ok(config);
  const secrets = createSecretStore({ globalDir: w.globalDir, env: w.env });
  const ready = await findLoopBlocker({
    repoDir: w.repo,
    globalDir: w.globalDir,
    secrets,
    taskSources: linearOnly,
  });
  assert.equal(ready.ready, false);
  if (!ready.ready) assert.equal(ready.check, "tasks.source");
});

test("task_source = markdown is built: no tasks.source blocker, and its own check runs", async () => {
  const w = await workspace('task_source = "markdown"\n');
  const checks = await runStatus(statusOptions(w));
  assert.equal(
    checks.some((c) => c.id === "tasks.source"),
    false,
  );
  assert.equal(
    checks.some((c) => c.id.startsWith("linear.")),
    false,
  );
  assert.ok(checks.some((c) => c.id === "tasks.markdown"));
  const secrets = createSecretStore({ globalDir: w.globalDir, env: w.env });
  const ready = await findLoopBlocker({ repoDir: w.repo, globalDir: w.globalDir, secrets });
  assert.equal(ready.ready, true);
});

test("a [linear] team selects the linear source: the Linear checks run", async () => {
  const w = await workspace('[linear]\nteam_id = "MET"\n');
  const checks = await runStatus(statusOptions(w));
  assert.ok(checks.some((c) => c.id === "linear.key"));
  assert.equal(
    checks.some((c) => c.id === "tasks.source"),
    false,
  );
});

test("a registered second source starts the loop with no Linear key and no team_id", async () => {
  const w = await workspace('task_source = "markdown"\n');
  const source = fakeSource();
  const entry: TaskSourceEntry = { id: "markdown", checks: [], create: () => source };
  const taskSources = new Map([...defaultTaskSources(), ["markdown", entry]]);
  const config = await loadConfig({
    globalDir: w.globalDir,
    workspaceDir: join(w.repo, ".harnessd"),
  });
  const app = await createApp({
    repoDir: w.repo,
    globalDir: w.globalDir,
    env: w.env,
    config,
    status: { ...statusOptions(w), taskSources },
    checks: async (options): Promise<Check[]> => runStatus(options),
    taskSources,
    log: () => {},
    intervalMs: 30_000,
    permissionMode: "auto",
    uiDir: w.uiDir,
  });
  try {
    const readiness = await app.prepare();
    assert.equal(readiness.ready, true);
    const checks = await runStatus({ ...statusOptions(w), taskSources });
    assert.deepEqual(
      checks.filter((c) => c.id.startsWith("linear.") || c.id === "tasks.source"),
      [],
    );
    await app.begin(checks.filter((c) => c.id.startsWith("linear.")));
    assert.ok(app.loop());
    assert.equal(app.linear(), source);
    assert.equal(app.teamId(), undefined);
    assert.deepEqual(
      (await app.board()?.read())?.issues.map((i) => i.key),
      ["T-1"],
    );
  } finally {
    app.close();
  }
});
