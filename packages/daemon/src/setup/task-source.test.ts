import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { applyRootKey } from "../config/edit.ts";
import { startDaemon } from "../server/daemon.ts";
import { createEventBus } from "../server/events.ts";
import { setupRoutes } from "./routes.ts";

const roots: string[] = [];
const daemons: Array<{ close(): Promise<void> }> = [];
after(async () => {
  for (const d of daemons) await d.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function serve(workspace: string | undefined) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-tsrc-"));
  roots.push(root);
  const repoDir = join(root, "repo");
  const globalDir = join(root, "global");
  await mkdir(join(repoDir, ".harnessd"), { recursive: true });
  await mkdir(globalDir, { recursive: true });
  const file = join(repoDir, ".harnessd", "config.toml");
  if (workspace !== undefined) await writeFile(file, workspace);
  const setup = setupRoutes({
    repoDir,
    globalDir,
    env: {},
    bus: createEventBus({ instanceId: "daemon" }),
    checks: async () => [],
  });
  const daemon = await startDaemon({ routes: setup.routes });
  daemons.push(daemon);
  const get = async () => (await fetch(`${daemon.url}/api/task-source`)).json();
  const post = (body: unknown) =>
    fetch(`${daemon.url}/api/task-source`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { file, get, post };
}

const WORKSPACE = `# Team for this repo.
[linear]
team_id = "MET"

# Docs writer.
[agents.docs]
role = "frontend"
harness = "claude-code"
`;

test("GET /api/task-source answers the active source and the configured value", async () => {
  const withTeam = await serve(WORKSPACE);
  assert.deepEqual(await withTeam.get(), { source: "linear", configured: null });
  const bare = await serve("# nothing\n");
  assert.deepEqual(await bare.get(), { source: "markdown", configured: null });
  const explicit = await serve('task_source = "markdown"\n\n[linear]\nteam_id = "MET"\n');
  assert.deepEqual(await explicit.get(), { source: "markdown", configured: "markdown" });
});

test("POST /api/task-source writes top-level task_source and keeps comments", async () => {
  const s = await serve(WORKSPACE);
  const res = await s.post({ source: "markdown" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { source: "markdown", configured: "markdown" });
  const text = await readFile(s.file, "utf8");
  assert.equal(text, `task_source = "markdown"\n\n${WORKSPACE}`);
  assert.match(text, /# Docs writer\./);

  const back = await s.post({ source: "linear" });
  assert.equal(back.status, 200);
  const again = await readFile(s.file, "utf8");
  assert.equal(again, `task_source = "linear"\n\n${WORKSPACE}`);
  assert.deepEqual(await s.get(), { source: "linear", configured: "linear" });
});

test("POST /api/task-source creates the workspace file when it is missing", async () => {
  const s = await serve(undefined);
  const res = await s.post({ source: "markdown" });
  assert.equal(res.status, 200);
  assert.equal(await readFile(s.file, "utf8"), 'task_source = "markdown"\n');
});

test("POST /api/task-source rejects an unknown source and writes nothing", async () => {
  const s = await serve(WORKSPACE);
  const res = await s.post({ source: "jira" });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: string }).error, "invalid_body");
  assert.equal((await s.post({})).status, 400);
  assert.equal(await readFile(s.file, "utf8"), WORKSPACE);
});

test("applyRootKey replaces a root key, inserts before the first table and keeps comments", () => {
  assert.equal(
    applyRootKey('# c\ntask_source = "linear" # keep\n[a]\nx = 1\n', "task_source", "markdown"),
    '# c\ntask_source = "markdown" # keep\n[a]\nx = 1\n',
  );
  assert.equal(
    applyRootKey('# header\n\n[a]\ntask_source = "x"\n', "task_source", "markdown"),
    'task_source = "markdown"\n\n# header\n\n[a]\ntask_source = "x"\n',
  );
  assert.equal(applyRootKey("", "task_source", "markdown"), 'task_source = "markdown"\n');
  assert.equal(applyRootKey('a = 1\ntask_source = "linear"\n', "task_source", null), "a = 1\n");
});
