import assert from "node:assert/strict";
import { test } from "node:test";
import {
  changedStages,
  DEFAULT_WORKFLOW,
  type RoleMap,
  resolveRoles,
  validateWorkflow,
  type WorkflowStage,
  weakenedStages,
} from "./index.ts";

const presets = resolveRoles({});
const roles: RoleMap = resolveRoles({
  roles: { docs: { kind: "builder" }, guide: { kind: "advisor" }, planner: { kind: "architect" } },
});

function withStage(id: string, patch: Partial<WorkflowStage>): WorkflowStage[] {
  return DEFAULT_WORKFLOW.map((stage) =>
    stage.id === id ? ({ ...stage, ...patch } as WorkflowStage) : { ...stage },
  );
}

function fieldOf(stages: unknown, map: RoleMap = presets): string {
  const result = validateWorkflow(stages, map);
  assert.equal(result.ok, false);
  return result.ok ? "" : result.field;
}

test("DEFAULT_WORKFLOW is version 1: all seven stages in fixed order with their kinds", () => {
  assert.deepEqual(
    DEFAULT_WORKFLOW.map((stage) => [stage.id, stage.kind]),
    [
      ["grill", "coordinator"],
      ["plan", "coordinator"],
      ["build", "builder"],
      ["review", "reviewer"],
      ["qa", "qa"],
      ["babysit", "coordinator"],
      ["merge_gate", "coordinator"],
    ],
  );
  assert.deepEqual(
    DEFAULT_WORKFLOW.map((stage) => stage.when),
    ["always", "always", "always", "scope", "scope", "always", "always"],
  );
  assert.deepEqual(
    DEFAULT_WORKFLOW.map((stage) => stage.pass),
    ["no_escalation", "plan_check", "shipped", "approve", "all_items", "merge_ready", "auto"],
  );
  assert.deepEqual(
    DEFAULT_WORKFLOW.map((stage) => stage.onFail),
    [
      "needs_input",
      "needs_input",
      "needs_input",
      "coordinator",
      "coordinator",
      "needs_input",
      "needs_input",
    ],
  );
  for (const stage of DEFAULT_WORKFLOW) {
    assert.equal(stage.role, undefined);
    assert.equal(stage.maxRounds, undefined);
  }
  assert.deepEqual(validateWorkflow(DEFAULT_WORKFLOW, presets), { ok: true });
});

test("validateWorkflow refuses an unknown id, a kind mismatch and a duplicate id", () => {
  const unknown = DEFAULT_WORKFLOW.map((stage, i) => (i === 0 ? { ...stage, id: "nope" } : stage));
  assert.equal(fieldOf(unknown), "stages[0].id");

  assert.equal(fieldOf(withStage("build", { kind: "reviewer" })), "stages[2].kind");

  const duplicate = [
    ...DEFAULT_WORKFLOW.slice(0, 3),
    { ...DEFAULT_WORKFLOW[2] },
    ...DEFAULT_WORKFLOW.slice(3),
  ];
  assert.equal(fieldOf(duplicate), "stages[3].id");
});

test("validateWorkflow refuses an advisor kind with the fixed message", () => {
  const result = validateWorkflow(withStage("build", { kind: "advisor" }), roles);
  assert.deepEqual(result, {
    ok: false,
    field: "stages[2].kind",
    message: "advisor has no stage logic yet",
  });
});

test("validateWorkflow requires the required stages and the fixed order", () => {
  const noReview = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review");
  assert.deepEqual(validateWorkflow(noReview, presets), { ok: true });
  const noQa = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "qa");
  assert.deepEqual(validateWorkflow(noQa, presets), { ok: true });

  for (const id of ["grill", "plan", "build", "babysit", "merge_gate"]) {
    const missing = DEFAULT_WORKFLOW.filter((stage) => stage.id !== id);
    const result = validateWorkflow(missing, presets);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.field, "stages");
      assert.match(result.message, new RegExp(id));
    }
  }

  const swapped = [...DEFAULT_WORKFLOW];
  swapped[1] = DEFAULT_WORKFLOW[2] as WorkflowStage;
  swapped[2] = DEFAULT_WORKFLOW[1] as WorkflowStage;
  assert.equal(fieldOf(swapped), "stages[2].id");
});

test("validateWorkflow checks role against effective roles and kind", () => {
  assert.deepEqual(validateWorkflow(withStage("build", { role: "docs" }), roles), { ok: true });
  assert.deepEqual(validateWorkflow(withStage("review", { role: "reviewer" }), roles), {
    ok: true,
  });
  assert.equal(fieldOf(withStage("build", { role: "ghost" }), roles), "stages[2].role");
  assert.equal(fieldOf(withStage("review", { role: "backend" }), roles), "stages[3].role");
  assert.equal(fieldOf(withStage("build", { role: "guide" }), roles), "stages[2].role");
  assert.equal(fieldOf(withStage("grill", { role: "reviewer" }), roles), "stages[0].role");
});

test("validateWorkflow checks when: scope only for review and qa", () => {
  assert.deepEqual(validateWorkflow(withStage("review", { when: "always" }), presets), {
    ok: true,
  });
  assert.equal(fieldOf(withStage("build", { when: "scope" })), "stages[2].when");
  assert.equal(fieldOf(withStage("review", { when: "sometimes" as "always" })), "stages[3].when");
});

test("validateWorkflow checks pass: fixed per stage, auto or human for merge_gate", () => {
  assert.equal(fieldOf(withStage("build", { pass: "no_escalation" })), "stages[2].pass");
  assert.deepEqual(validateWorkflow(withStage("merge_gate", { pass: "human" }), presets), {
    ok: true,
  });
  assert.deepEqual(validateWorkflow(withStage("merge_gate", { pass: "auto" }), presets), {
    ok: true,
  });
  assert.equal(fieldOf(withStage("merge_gate", { pass: "manual" })), "stages[6].pass");
});

test("validateWorkflow checks maxRounds: 1 to 5 for build, qa and babysit, fixed elsewhere", () => {
  for (const id of ["build", "qa", "babysit"]) {
    for (const value of [1, 3, 5]) {
      assert.deepEqual(validateWorkflow(withStage(id, { maxRounds: value }), presets), {
        ok: true,
      });
    }
    for (const value of [0, 6, 1.5]) {
      const result = validateWorkflow(withStage(id, { maxRounds: value }), presets);
      assert.equal(result.ok, false, `${id} ${value}`);
      if (!result.ok) assert.match(result.field, /\.maxRounds$/);
    }
  }
  for (const [id, good, bad] of [
    ["grill", 1, 2],
    ["plan", 2, 1],
    ["review", 1, 2],
    ["merge_gate", 1, 2],
  ] as const) {
    assert.deepEqual(validateWorkflow(withStage(id, { maxRounds: good }), presets), {
      ok: true,
    });
    assert.match(fieldOf(withStage(id, { maxRounds: bad })), /\.maxRounds$/);
  }
});

test("validateWorkflow checks onFail: coordinator only for review and qa", () => {
  assert.deepEqual(validateWorkflow(withStage("review", { onFail: "needs_input" }), presets), {
    ok: true,
  });
  assert.deepEqual(validateWorkflow(withStage("build", { onFail: "needs_input" }), presets), {
    ok: true,
  });
  assert.equal(fieldOf(withStage("build", { onFail: "coordinator" })), "stages[2].onFail");
  assert.equal(
    fieldOf(withStage("qa", { onFail: "builder" as "coordinator" })),
    "stages[4].onFail",
  );
});

test("validateWorkflow refuses a non-list stages value", () => {
  assert.equal(fieldOf(null), "stages");
  assert.equal(fieldOf({}), "stages");
});

test("weakenedStages names removed review or qa, always to scope, and human to auto", () => {
  const noReview = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review");
  assert.deepEqual(weakenedStages(DEFAULT_WORKFLOW, noReview), ["review"]);
  const noQa = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "qa");
  assert.deepEqual(weakenedStages(DEFAULT_WORKFLOW, noQa), ["qa"]);

  const strictReview = withStage("review", { when: "always" });
  assert.deepEqual(weakenedStages(strictReview, DEFAULT_WORKFLOW), ["review"]);
  assert.deepEqual(weakenedStages(DEFAULT_WORKFLOW, strictReview), []);

  const humanGate = withStage("merge_gate", { pass: "human" });
  assert.deepEqual(weakenedStages(humanGate, DEFAULT_WORKFLOW), ["merge_gate"]);
  assert.deepEqual(weakenedStages(DEFAULT_WORKFLOW, humanGate), []);

  assert.deepEqual(weakenedStages(DEFAULT_WORKFLOW, DEFAULT_WORKFLOW), []);
});

test("changedStages names each added, removed or edited stage in fixed order", () => {
  const next = withStage("build", { role: "docs" });
  assert.deepEqual(changedStages(DEFAULT_WORKFLOW, next), ["build"]);
  const noReview = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review");
  assert.deepEqual(changedStages(DEFAULT_WORKFLOW, noReview), ["review"]);
  assert.deepEqual(changedStages(DEFAULT_WORKFLOW, DEFAULT_WORKFLOW), []);
});

test("grill and plan stages accept a role of kind architect, and other stages do not (D-109)", () => {
  assert.deepEqual(validateWorkflow(withStage("grill", { role: "planner" }), roles), { ok: true });
  assert.deepEqual(validateWorkflow(withStage("plan", { role: "planner" }), roles), { ok: true });
  assert.deepEqual(validateWorkflow(withStage("grill", { role: "coordinator" }), roles), {
    ok: true,
  });
  const build = validateWorkflow(withStage("build", { role: "planner" }), roles);
  assert.equal(build.ok, false);
  if (!build.ok) {
    assert.equal(build.field, "stages[2].role");
    assert.match(build.message, /needs kind "builder"/);
  }
  const grill = validateWorkflow(withStage("grill", { role: "backend" }), roles);
  assert.equal(grill.ok, false);
  if (!grill.ok) {
    assert.equal(grill.field, "stages[0].role");
    assert.match(grill.message, /needs kind "architect" or "coordinator"/);
  }
});
