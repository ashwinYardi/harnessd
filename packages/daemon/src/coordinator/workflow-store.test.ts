import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_WORKFLOW, resolveRoles, type WorkflowStage } from "@harnessd/shared";
import { createWorkflowStore, WorkflowStoreError, workflowStorePath } from "./workflow-store.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function tempStore(options: { projectDir?: boolean; roles?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-workflow-"));
  roots.push(root);
  const repoDir = join(root, "repo");
  const projectDir = options.projectDir ? join(root, "projects", "app") : undefined;
  let tick = 0;
  const store = createWorkflowStore({
    repoDir,
    ...(projectDir === undefined ? {} : { projectDir }),
    ...(options.roles === false
      ? {}
      : {
          roles: resolveRoles({
            roles: { docs: { kind: "builder" }, guide: { kind: "advisor" } },
          }),
        }),
    now: () => new Date(Date.UTC(2026, 11, 15, 10, 0, tick++)),
  });
  return { root, repoDir, projectDir, store };
}

function stagesWith(id: string, patch: Partial<WorkflowStage>): WorkflowStage[] {
  return DEFAULT_WORKFLOW.map((stage) =>
    stage.id === id ? ({ ...stage, ...patch } as WorkflowStage) : { ...stage },
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
    assert.fail("expected a store error");
  } catch (error) {
    assert.ok(error instanceof WorkflowStoreError);
    return {
      status: error.status,
      code: error.code,
      field: error.field,
      stages: error.stages,
    };
  }
}

test("with no file the store reports version 1 from code and writes nothing", async () => {
  const { store, repoDir, projectDir } = await tempStore();
  assert.equal(store.file, workflowStorePath(repoDir, projectDir));
  assert.equal(store.file, join(repoDir, ".harnessd", "state", "workflow.json"));
  const current = await store.current();
  assert.equal(current.version, 1);
  assert.deepEqual(current.stages, DEFAULT_WORKFLOW);
  assert.deepEqual(await store.getVersion(1), current);
  assert.equal(await store.getVersion(2), undefined);
  assert.equal(await exists(store.file), false);
  const history = await store.history();
  assert.equal(history.length, 1);
  assert.equal(history[0]?.version, 1);
  assert.deepEqual(history[0]?.changedStages, []);
});

test("a Project store uses <project>/state/workflow.json", async () => {
  const { store, projectDir, repoDir } = await tempStore({ projectDir: true });
  assert.equal(store.file, join(projectDir as string, "state", "workflow.json"));
  assert.notEqual(store.file, workflowStorePath(repoDir));
});

test("the first saved edit writes version 1 and version 2 together; versions are never deleted", async () => {
  const { store } = await tempStore();
  const edited = stagesWith("build", { role: "docs" });
  const saved = await store.set(edited, 1, undefined, "coordinator");
  assert.equal(saved.version, 2);
  assert.equal(saved.basedOn, 1);
  assert.equal(saved.by, "coordinator");
  assert.deepEqual(saved.changedStages, ["build"]);
  assert.deepEqual(saved.changed, ["build"]);
  assert.equal(saved.ownerConfirmed, undefined);

  const file = JSON.parse(await readFile(store.file, "utf8")) as {
    current: number;
    versions: Array<{ version: number; stages: WorkflowStage[] }>;
  };
  assert.equal(file.current, 2);
  assert.deepEqual(
    file.versions.map((version) => version.version),
    [1, 2],
  );
  assert.deepEqual(file.versions[0]?.stages, DEFAULT_WORKFLOW);
  assert.deepEqual(file.versions[1]?.stages, edited);
  assert.deepEqual((await store.getVersion(1))?.stages, DEFAULT_WORKFLOW);
  assert.equal((await store.getVersion(2))?.stages[2]?.role, "docs");

  const next = await store.set(DEFAULT_WORKFLOW, 2, undefined, "owner");
  assert.equal(next.version, 3);
  assert.equal(next.basedOn, 2);
  const after = JSON.parse(await readFile(store.file, "utf8")) as {
    versions: Array<{ version: number }>;
  };
  assert.deepEqual(
    after.versions.map((version) => version.version),
    [1, 2, 3],
  );
});

test("an invalid edit answers 400 invalid_workflow with its field and saves nothing", async () => {
  const { store } = await tempStore();
  const badRole = await codeOf(
    store.set(stagesWith("build", { role: "ghost" }), 1, undefined, "coordinator"),
  );
  assert.deepEqual(badRole, {
    status: 400,
    code: "invalid_workflow",
    field: "stages[2].role",
    stages: undefined,
  });
  assert.equal(await exists(store.file), false);

  const advisor = await codeOf(
    store.set(stagesWith("build", { kind: "advisor" }), 1, undefined, "coordinator"),
  );
  assert.equal(advisor.code, "invalid_workflow");
  assert.equal(advisor.field, "stages[2].kind");

  const valid = await store.set(stagesWith("build", { role: "docs" }), 1, undefined, "owner");
  assert.equal(valid.version, 2);
  const before = await readFile(store.file, "utf8");
  const badPass = await codeOf(
    store.set(stagesWith("build", { pass: "nope" }), 2, undefined, "owner"),
  );
  assert.equal(badPass.code, "invalid_workflow");
  assert.equal(badPass.field, "stages[2].pass");
  assert.equal(await readFile(store.file, "utf8"), before);
});

test("a stale revision answers 409 stale_workflow and saves nothing", async () => {
  const { store } = await tempStore();
  await store.set(stagesWith("build", { maxRounds: 3 }), 1, undefined, "coordinator");
  const before = await readFile(store.file, "utf8");
  const stale = await codeOf(
    store.set(stagesWith("build", { maxRounds: 4 }), 1, undefined, "coordinator"),
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.code, "stale_workflow");
  assert.equal(await readFile(store.file, "utf8"), before);
});

test("a weakening edit answers 409 weakens_gate unless ownerConfirmed is true", async () => {
  const { store } = await tempStore();
  const noReview = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review");
  const refused = await codeOf(store.set(noReview, 1, undefined, "coordinator"));
  assert.equal(refused.status, 409);
  assert.equal(refused.code, "weakens_gate");
  assert.deepEqual(refused.stages, ["review"]);
  assert.equal(await exists(store.file), false);

  const confirmed = await store.set(noReview, 1, true, "coordinator");
  assert.equal(confirmed.version, 2);
  assert.equal(confirmed.ownerConfirmed, true);
  assert.deepEqual(confirmed.changedStages, ["review"]);

  const noQa = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "qa");
  const both = [...noReview.filter((stage) => stage.id !== "qa")];
  assert.equal(both.length, 5);
  const refusedBoth = await codeOf(store.set(both, 2, undefined, "coordinator"));
  assert.deepEqual(refusedBoth.stages, ["qa"]);
  const accepted = await store.set(noQa, 2, true, "coordinator");
  assert.equal(accepted.version, 3);
});

test("undo appends version N+1 with the earlier stages and repeated undo walks the chain", async () => {
  const { store } = await tempStore();
  const v2Stages = stagesWith("build", { role: "docs" });
  const v3Stages = stagesWith("build", { role: "docs", maxRounds: 4 });
  await store.set(v2Stages, 1, undefined, "coordinator");
  await store.set(v3Stages, 2, undefined, "coordinator");

  const undo1 = await store.undo(3, undefined, "owner");
  assert.equal(undo1.version, 4);
  assert.equal(undo1.basedOn, 1);
  assert.deepEqual(undo1.stages, v2Stages);
  assert.deepEqual(undo1.changedStages, ["build"]);
  assert.equal((await store.current()).version, 4);

  const undo2 = await store.undo(4, undefined, "owner");
  assert.equal(undo2.version, 5);
  assert.equal(undo2.basedOn, 0);
  assert.deepEqual(undo2.stages, DEFAULT_WORKFLOW);

  const nothing = await codeOf(store.undo(5, undefined, "owner"));
  assert.equal(nothing.status, 409);
  assert.equal(nothing.code, "nothing_to_undo");

  const history = await store.history();
  assert.deepEqual(
    history.map((entry) => entry.version),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(history[3]?.changedStages, ["build"]);
  assert.deepEqual(history[4]?.changedStages, ["build"]);
  const versions = JSON.parse(await readFile(store.file, "utf8")) as {
    versions: Array<{ version: number }>;
  };
  assert.equal(versions.versions.length, 5);
});

test("undo at version 1 answers 409 nothing_to_undo", async () => {
  const { store } = await tempStore();
  const nothing = await codeOf(store.undo(1, undefined, "owner"));
  assert.equal(nothing.status, 409);
  assert.equal(nothing.code, "nothing_to_undo");
  assert.equal(await exists(store.file), false);
});

test("an undo that weakens the workflow follows the weakens_gate rule and records ownerConfirmed", async () => {
  const { store } = await tempStore();
  const humanGate = stagesWith("merge_gate", { pass: "human" });
  await store.set(humanGate, 1, undefined, "coordinator");
  const refused = await codeOf(store.undo(2, undefined, "owner"));
  assert.equal(refused.code, "weakens_gate");
  assert.deepEqual(refused.stages, ["merge_gate"]);
  assert.equal((await store.current()).version, 2);

  const undone = await store.undo(2, true, "owner");
  assert.equal(undone.version, 3);
  assert.equal(undone.ownerConfirmed, true);
  assert.deepEqual(undone.stages, DEFAULT_WORKFLOW);
});
