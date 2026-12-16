// The Workflow view's pure reads (MET-1081): the paths, the stage rows, the undo plan and
// the restored version of an undo entry (D-103).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_WORKFLOW, type WorkflowVersionView } from "@harnessd/shared";
import { restoredBy, stageRole, stageRows, undoPlan, workflowPath } from "./workflow.ts";

test("the routes are the Project's own, or the unscoped ones in the legacy layout", () => {
  assert.equal(workflowPath(undefined), "/api/workflow");
  assert.equal(workflowPath(undefined, "/history"), "/api/workflow/history");
  assert.equal(workflowPath("web app", "/undo"), "/api/projects/web%20app/workflow/undo");
});

test("a removed review or QA stage keeps its slot; the order is fixed", () => {
  const stages = DEFAULT_WORKFLOW.filter((s) => s.id !== "qa");
  const rows = stageRows(stages);
  assert.deepEqual(
    rows.map((r) => r.id),
    ["grill", "plan", "build", "review", "qa", "babysit", "merge_gate"],
  );
  assert.equal(rows[4]?.stage, undefined);
});

test("a stage with no role reads the preset role of its kind", () => {
  const build = DEFAULT_WORKFLOW.find((s) => s.id === "build");
  const review = DEFAULT_WORKFLOW.find((s) => s.id === "review");
  assert.ok(build && review);
  assert.equal(stageRole(build), "backend or frontend");
  assert.equal(stageRole(review), "reviewer");
  assert.equal(stageRole({ ...build, role: "docs" }), "docs");
});

test("a grill or plan stage with no role reads architect, else coordinator (D-109)", () => {
  const grill = DEFAULT_WORKFLOW.find((s) => s.id === "grill");
  const plan = DEFAULT_WORKFLOW.find((s) => s.id === "plan");
  assert.ok(grill && plan);
  assert.equal(stageRole(grill), "architect, else coordinator");
  assert.equal(stageRole(plan), "architect, else coordinator");
});

const version = (n: number, basedOn: number, stages = DEFAULT_WORKFLOW): WorkflowVersionView => ({
  version: n,
  at: "2026-12-15T10:00:00.000Z",
  by: "coordinator",
  basedOn,
  stages: [...stages],
});

test("the undo plan names the version it makes, the one it restores and the stages", () => {
  const noQa = DEFAULT_WORKFLOW.filter((s) => s.id !== "qa");
  const versions = [version(1, 0), version(2, 1, noQa)];
  assert.deepEqual(undoPlan(versions[1] as WorkflowVersionView, versions), {
    creates: 3,
    restores: 1,
    stages: ["qa"],
  });
  assert.equal(undoPlan(versions[0] as WorkflowVersionView, versions), undefined);
});

test("an undo entry names the version it restored; an edit names none", () => {
  const versions = [version(1, 0), version(2, 1), version(3, 2), version(4, 1)];
  assert.equal(restoredBy(versions[3] as WorkflowVersionView, versions), 2);
  assert.equal(restoredBy(versions[2] as WorkflowVersionView, versions), undefined);
  assert.equal(restoredBy(versions[0] as WorkflowVersionView, versions), undefined);
});
