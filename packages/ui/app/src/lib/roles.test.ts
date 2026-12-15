import assert from "node:assert/strict";
import { test } from "node:test";
import { agentKind, byKindOrder, isCoordinator, roleOptions } from "./roles.ts";

test("agentKind reads the row's kind, then the roles, then the presets", () => {
  assert.equal(agentKind({ role: "docs", kind: "builder" }), "builder");
  assert.equal(agentKind({ role: "docs" }, [{ name: "docs", kind: "builder" }]), "builder");
  assert.equal(agentKind({ role: "coordinator" }), "coordinator");
  assert.equal(agentKind({ role: "docs" }), undefined);
});

test("isCoordinator checks the kind, never the name", () => {
  assert.equal(isCoordinator({ role: "lead", kind: "coordinator" }), true);
  assert.equal(isCoordinator({ role: "coordinator", kind: "builder" }), false);
  assert.equal(isCoordinator({ role: "coordinator" }), true);
});

test("byKindOrder orders by kind, then by the roles list, and is stable", () => {
  const roles = [
    { name: "coordinator", kind: "coordinator" as const },
    { name: "backend", kind: "builder" as const },
    { name: "frontend", kind: "builder" as const },
    { name: "qa", kind: "qa" as const },
    { name: "reviewer", kind: "reviewer" as const },
    { name: "docs", kind: "builder" as const },
  ];
  const rows = [
    { name: "r", role: "reviewer" },
    { name: "d", role: "docs", kind: "builder" as const },
    { name: "q", role: "qa" },
    { name: "f1", role: "frontend" },
    { name: "c", role: "coordinator" },
    { name: "b", role: "backend" },
    { name: "f2", role: "frontend" },
  ];
  assert.deepEqual(
    byKindOrder(rows, roles).map((r) => r.name),
    ["c", "b", "f1", "f2", "d", "q", "r"],
  );
  // Without the roles route the presets give each kind and the role order.
  assert.deepEqual(
    byKindOrder(rows).map((r) => r.name),
    ["c", "b", "f1", "f2", "d", "q", "r"],
  );
});

test("roleOptions lists the Project's roles, and keeps a saved role the list lacks", () => {
  const roles = [
    { name: "coordinator", kind: "coordinator" as const },
    { name: "docs", kind: "builder" as const },
  ];
  assert.deepEqual(roleOptions(roles), ["coordinator", "docs"]);
  assert.deepEqual(roleOptions(roles, "legacy"), ["coordinator", "docs", "legacy"]);
  assert.deepEqual(roleOptions(undefined), [
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
  ]);
});
