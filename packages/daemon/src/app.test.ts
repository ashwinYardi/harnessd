import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createApp, findLoopBlocker } from "./app.ts";
import { loadConfig } from "./config/load.ts";
import type { GitHub } from "./github/client.ts";
import { createSecretStore } from "./secrets/store.ts";
import { createLogBuffer } from "./server/logs.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** A GitHub client that fails if the app touches it before Start. */
function stubGitHub(): GitHub {
  const unused = async (): Promise<never> => assert.fail("GitHub is not used in setup");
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
  };
}

/** The app of one daemon in setup: no Linear key, so the loop cannot start. */
async function setupApp() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-app-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await mkdir(globalDir, { recursive: true });
  await mkdir(uiDir);
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const env = { HARNESSD_HOME: globalDir };
  const secrets = createSecretStore({ globalDir, env });
  const config = await loadConfig({ globalDir, workspaceDir: join(repo, ".harnessd") });
  const readiness = await findLoopBlocker({ repoDir: repo, globalDir, secrets });
  assert.equal(readiness.ready, false, "the test needs the setup state");
  const app = await createApp({
    repoDir: repo,
    globalDir,
    env,
    config,
    readiness,
    startChecks: [],
    options: { repoDir: repo, globalDir, env, secrets },
    secrets,
    checks: async () => [],
    logs: createLogBuffer(),
    log: () => {},
    github: stubGitHub(),
    intervalMs: 30_000,
    permissionMode: "auto",
    uiDir,
  });
  return app;
}

test("createApp holds every method and path of the routes runLoop served", async () => {
  const app = await setupApp();
  try {
    assert.deepEqual(
      app.routes.map((route) => `${route.method} ${route.path}`),
      [
        "GET /api/board",
        "GET /api/agents",
        "GET /api/logs",
        "GET /api/events",
        "GET /api/status",
        "GET /api/loop",
        "POST /api/start",
        "GET /api/harnesses",
        "GET /api/team",
        "POST /api/team",
        "GET /api/setup/events",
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
      ],
    );
  } finally {
    app.close();
  }
});

test("createApp answers undefined accessors in setup", async () => {
  const app = await setupApp();
  try {
    assert.equal(app.loop(), undefined);
    assert.equal(app.linear(), undefined);
    assert.equal(app.adapters(), undefined);
    assert.equal(app.board(), undefined);
    assert.equal(app.visibility(), undefined);
    assert.equal(app.teamId(), undefined);
  } finally {
    app.close();
  }
});
