// The Settings Global and Project views (MET-1093, D-091): two segments and a Project
// switcher in the Project view, with the legacy repo loop as its one disabled option.
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectChoices, scopeView, viewTarget } from "./scope.ts";

test("scopeView maps Global to Global and a Project or repo to the Project view", () => {
  assert.equal(scopeView({ kind: "global" }), "global");
  assert.equal(scopeView({ kind: "project", name: "web" }), "project");
  assert.equal(scopeView({ kind: "repo", name: "harnessd" }), "project");
});

test("projectChoices sorts Projects and enables the switcher", () => {
  assert.deepEqual(projectChoices(["web", "api"], "harnessd"), {
    options: [
      { kind: "project", name: "api" },
      { kind: "project", name: "web" },
    ],
    disabled: false,
  });
});

test("projectChoices in the legacy loop offers the repo as its one disabled option", () => {
  assert.deepEqual(projectChoices([], "harnessd"), {
    options: [{ kind: "repo", name: "harnessd" }],
    disabled: true,
  });
});

test("viewTarget picks Global, the selected or first Project, or the repo in the legacy loop", () => {
  assert.deepEqual(viewTarget("global", ["api"], "api", "r"), { kind: "global" });
  assert.deepEqual(viewTarget("project", ["web", "api"], "web", "r"), {
    kind: "project",
    name: "web",
  });
  assert.deepEqual(viewTarget("project", ["web", "api"], undefined, "r"), {
    kind: "project",
    name: "api",
  });
  assert.deepEqual(viewTarget("project", [], undefined, "r"), { kind: "repo", name: "r" });
});
