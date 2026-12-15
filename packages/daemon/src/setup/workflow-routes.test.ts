import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_WORKFLOW, resolveRoles, type WorkflowStage } from "@harnessd/shared";
import { startDaemon } from "../server/daemon.ts";
import { workflowRoutes } from "./workflow-routes.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const roles = resolveRoles({
  roles: { docs: { kind: "builder" }, guide: { kind: "advisor" } },
});

function stagesWith(id: string, patch: Partial<WorkflowStage>): WorkflowStage[] {
  return DEFAULT_WORKFLOW.map((stage) =>
    stage.id === id ? ({ ...stage, ...patch } as WorkflowStage) : { ...stage },
  );
}

async function serve(extra: Partial<Parameters<typeof workflowRoutes>[0]> = {}) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-workflow-routes-"));
  roots.push(root);
  const repoDir = join(root, "repo");
  const globalDir = join(root, "global");
  const projectDir = join(root, "projects", "app");
  await mkdir(join(repoDir, ".harnessd"), { recursive: true });
  await mkdir(globalDir, { recursive: true });
  const routes = workflowRoutes({
    repoDir,
    globalDir,
    roles: () => roles,
    by: "coordinator",
    now: () => new Date("2026-12-15T10:00:00.000Z"),
    ...extra,
  });
  const daemon = await startDaemon({ routes });
  const get = async (path: string) => {
    const res = await fetch(daemon.url + path);
    return { status: res.status, body: await res.json() };
  };
  const post = async (path: string, body: unknown) => {
    const res = await fetch(daemon.url + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    repoDir,
    globalDir,
    projectDir,
    url: daemon.url,
    get,
    post,
    close: () => daemon.close(),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("GET /api/workflow reports version 1 from code and writes nothing", async () => {
  const s = await serve();
  try {
    const answer = await s.get("/api/workflow");
    assert.equal(answer.status, 200);
    assert.equal((answer.body as { version: number }).version, 1);
    assert.deepEqual((answer.body as { stages: WorkflowStage[] }).stages, DEFAULT_WORKFLOW);
    assert.equal(await exists(join(s.repoDir, ".harnessd", "state", "workflow.json")), false);
    const history = await s.get("/api/workflow/history");
    assert.equal(history.status, 200);
    const body = history.body as {
      current: number;
      versions: Array<{ version: number; changedStages: string[] }>;
    };
    assert.equal(body.current, 1);
    assert.equal(body.versions.length, 1);
    assert.deepEqual(body.versions[0]?.changedStages, []);
  } finally {
    await s.close();
  }
});

test("POST /api/workflow refuses an invalid edit with invalid_workflow and its field, saving nothing", async () => {
  const s = await serve();
  try {
    const invalid = await s.post("/api/workflow", {
      stages: stagesWith("build", { role: "ghost" }),
      revision: 1,
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(
      {
        error: (invalid.body as { error: string }).error,
        field: (invalid.body as { field: string }).field,
      },
      { error: "invalid_workflow", field: "stages[2].role" },
    );
    assert.equal(typeof (invalid.body as { message: string }).message, "string");
    assert.equal(await exists(join(s.repoDir, ".harnessd", "state", "workflow.json")), false);

    const advisor = await s.post("/api/workflow", {
      stages: stagesWith("build", { kind: "advisor" }),
      revision: 1,
    });
    assert.equal(advisor.status, 400);
    assert.deepEqual(advisor.body, {
      error: "invalid_workflow",
      message: "advisor has no stage logic yet",
      field: "stages[2].kind",
      fields: { "stages[2].kind": "advisor has no stage logic yet" },
    });
  } finally {
    await s.close();
  }
});

test("POST /api/workflow saves versions, answers stale_workflow and weakens_gate, and history lists changes", async () => {
  const s = await serve();
  try {
    const file = join(s.repoDir, ".harnessd", "state", "workflow.json");
    const docs = stagesWith("build", { role: "docs" });
    const saved = await s.post("/api/workflow", { stages: docs, revision: 1 });
    assert.equal(saved.status, 200);
    const savedBody = saved.body as {
      version: number;
      basedOn: number;
      by: string;
      changedStages: string[];
      stages: WorkflowStage[];
    };
    assert.equal(savedBody.version, 2);
    assert.equal(savedBody.basedOn, 1);
    assert.equal(savedBody.by, "coordinator");
    assert.deepEqual(savedBody.changedStages, ["build"]);
    assert.deepEqual(savedBody.stages, docs);
    assert.equal(await exists(file), true);
    const onDisk = JSON.parse(await readFile(file, "utf8")) as {
      current: number;
      versions: Array<{ version: number }>;
    };
    assert.equal(onDisk.current, 2);
    assert.deepEqual(
      onDisk.versions.map((version) => version.version),
      [1, 2],
    );

    const current = await s.get("/api/workflow");
    assert.equal((current.body as { version: number }).version, 2);
    assert.deepEqual((current.body as { stages: WorkflowStage[] }).stages, docs);

    const stale = await s.post("/api/workflow", { stages: DEFAULT_WORKFLOW, revision: 1 });
    assert.equal(stale.status, 409);
    assert.equal((stale.body as { error: string }).error, "stale_workflow");

    const noReview = docs.filter((stage) => stage.id !== "review");
    const weak = await s.post("/api/workflow", { stages: noReview, revision: 2 });
    assert.equal(weak.status, 409);
    assert.equal((weak.body as { error: string }).error, "weakens_gate");
    assert.deepEqual((weak.body as { stages: string[] }).stages, ["review"]);
    assert.equal(((await s.get("/api/workflow")).body as { version: number }).version, 2);

    const confirmed = await s.post("/api/workflow", {
      stages: noReview,
      revision: 2,
      ownerConfirmed: true,
    });
    assert.equal(confirmed.status, 200);
    const confirmedBody = confirmed.body as {
      version: number;
      ownerConfirmed: boolean;
      changedStages: string[];
    };
    assert.equal(confirmedBody.version, 3);
    assert.equal(confirmedBody.ownerConfirmed, true);
    assert.deepEqual(confirmedBody.changedStages, ["review"]);

    const history = await s.get("/api/workflow/history");
    const historyBody = history.body as {
      current: number;
      versions: Array<{
        version: number;
        at: string;
        by: string;
        basedOn: number;
        changedStages: string[];
        stages: WorkflowStage[];
      }>;
    };
    assert.equal(historyBody.current, 3);
    assert.deepEqual(
      historyBody.versions.map((version) => version.version),
      [1, 2, 3],
    );
    assert.equal(historyBody.versions[1]?.at, "2026-12-15T10:00:00.000Z");
    assert.equal(historyBody.versions[1]?.by, "coordinator");
    assert.equal(historyBody.versions[1]?.basedOn, 1);
    assert.deepEqual(historyBody.versions[1]?.changedStages, ["build"]);
    assert.deepEqual(historyBody.versions[2]?.changedStages, ["review"]);
  } finally {
    await s.close();
  }
});

test("POST /api/workflow/undo appends the earlier stages and answers nothing_to_undo at version 1", async () => {
  const s = await serve();
  try {
    const atOne = await s.post("/api/workflow/undo", { revision: 1 });
    assert.equal(atOne.status, 409);
    assert.equal((atOne.body as { error: string }).error, "nothing_to_undo");

    const docs = stagesWith("build", { role: "docs" });
    assert.equal((await s.post("/api/workflow", { stages: docs, revision: 1 })).status, 200);
    const undone = await s.post("/api/workflow/undo", { revision: 2 });
    assert.equal(undone.status, 200);
    const body = undone.body as {
      version: number;
      basedOn: number;
      changedStages: string[];
      stages: WorkflowStage[];
    };
    assert.equal(body.version, 3);
    assert.equal(body.basedOn, 0);
    assert.deepEqual(body.stages, DEFAULT_WORKFLOW);
    assert.deepEqual(body.changedStages, ["build"]);
    assert.deepEqual(
      ((await s.get("/api/workflow")).body as { stages: WorkflowStage[] }).stages,
      DEFAULT_WORKFLOW,
    );
  } finally {
    await s.close();
  }
});

test("a Project workflow route stores state/workflow.json in the Project folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-workflow-project-routes-"));
  roots.push(root);
  const repoDir = join(root, "repo");
  const globalDir = join(root, "global");
  const projectDir = join(root, "projects", "app");
  await mkdir(repoDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "config.toml"), `repos = [${JSON.stringify(repoDir)}]\n`);
  const s = await serve({ repoDir, globalDir, project: { name: "app", dir: projectDir } });
  try {
    const docs = stagesWith("build", { role: "docs" });
    const saved = await s.post("/api/workflow", { stages: docs, revision: 1 });
    assert.equal(saved.status, 200);
    const file = join(projectDir, "state", "workflow.json");
    assert.equal(await exists(file), true);
    assert.equal(await exists(join(repoDir, ".harnessd", "state", "workflow.json")), false);
  } finally {
    await s.close();
  }
});
