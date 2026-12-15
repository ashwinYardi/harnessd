import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_WORKFLOW, type WorkflowStage } from "@harnessd/shared";
import { resolveWorkflow } from "./workflow-run.ts";

function withStage(id: string, patch: Partial<WorkflowStage>): WorkflowStage[] {
  return DEFAULT_WORKFLOW.map((stage) =>
    stage.id === id ? ({ ...stage, ...patch } as WorkflowStage) : { ...stage },
  );
}

test("version 1 resolves to today's loop", () => {
  const wf = resolveWorkflow(DEFAULT_WORKFLOW, { version: 1, qaMaxFailures: 2 });
  assert.equal(wf.hasReview, true);
  assert.equal(wf.hasQa, true);
  assert.equal(wf.reviewWhen, "scope");
  assert.equal(wf.qaWhen, "scope");
  assert.equal(wf.reviewOnFail, "coordinator");
  assert.equal(wf.qaOnFail, "coordinator");
  assert.equal(wf.mergeGatePass, "auto");
  assert.equal(wf.buildMaxRounds, 2);
  assert.equal(wf.qaMaxRounds, 2);
  assert.equal(wf.babysitMaxRounds, 3);
  assert.deepEqual(wf.roles, {});
});

test("a missing review or qa stage resolves to no stage", () => {
  const noReview = resolveWorkflow(DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review"));
  assert.equal(noReview.hasReview, false);
  assert.equal(noReview.hasQa, true);
  const noQa = resolveWorkflow(DEFAULT_WORKFLOW.filter((stage) => stage.id !== "qa"));
  assert.equal(noQa.hasQa, false);
  assert.equal(noQa.hasReview, true);
});

test("stage maxRounds wins over the config key and absent values keep today's default", () => {
  const stages = withStage("build", { maxRounds: 4 });
  const patched = stages.map((stage) =>
    stage.id === "qa"
      ? { ...stage, maxRounds: 1 }
      : stage.id === "babysit"
        ? { ...stage, maxRounds: 5 }
        : stage,
  );
  const wf = resolveWorkflow(patched, { qaMaxFailures: 2 });
  assert.equal(wf.buildMaxRounds, 4);
  assert.equal(wf.qaMaxRounds, 1, "the stage value wins over limits.qa_max_failures");
  assert.equal(wf.babysitMaxRounds, 5);
  const fallback = resolveWorkflow(DEFAULT_WORKFLOW, { qaMaxFailures: 4 });
  assert.equal(fallback.qaMaxRounds, 4, "an absent qa maxRounds keeps the config key");
  assert.equal(fallback.buildMaxRounds, 2);
  assert.equal(fallback.babysitMaxRounds, 3);
});

test("resolves when, onFail, stage roles and merge gate pass", () => {
  let stages = withStage("review", { when: "always", onFail: "needs_input", role: "reviewer" });
  stages = stages.map((stage) =>
    stage.id === "qa"
      ? { ...stage, when: "always", onFail: "needs_input", role: "qa" }
      : stage.id === "grill"
        ? { ...stage, role: "coordinator" }
        : stage.id === "merge_gate"
          ? { ...stage, pass: "human", role: "coordinator" }
          : stage,
  );
  const wf = resolveWorkflow(stages);
  assert.equal(wf.reviewWhen, "always");
  assert.equal(wf.qaWhen, "always");
  assert.equal(wf.reviewOnFail, "needs_input");
  assert.equal(wf.qaOnFail, "needs_input");
  assert.equal(wf.mergeGatePass, "human");
  assert.deepEqual(wf.roles, {
    grill: "coordinator",
    review: "reviewer",
    qa: "qa",
    mergeGate: "coordinator",
  });
});
