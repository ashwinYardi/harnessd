import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectSummary } from "@harnessd/shared";
import {
  addFieldErrors,
  byName,
  eventsUrl,
  fallbackToast,
  isProjectRoute,
  nameRuleError,
  pickProject,
  projectPath,
  scopedPath,
  selectProject,
} from "./projects.ts";

const project = (name: string, state: ProjectSummary["state"] = "running"): ProjectSummary => ({
  name,
  repos: [`/repos/${name}`],
  workingRepo: `/repos/${name}`,
  state,
});

test("isProjectRoute knows the Project routes and leaves the global ones", () => {
  for (const path of [
    "/api/board",
    "/api/agents",
    "/api/studio",
    "/api/events",
    "/api/issues",
    "/api/issues/MET-1/move",
    "/api/coordinator/messages?after=4",
    "/api/coordinator/stop",
    "/api/loop",
    "/api/start",
    "/api/team",
    "/api/roles",
    "/api/limits/token-budget",
  ]) {
    assert.equal(isProjectRoute(path), true, path);
  }
  for (const path of [
    "/api/pause",
    "/api/resume",
    "/api/status",
    "/api/logs",
    "/api/projects",
    "/api/task-source",
    "/api/harnesses/claude-code/recheck",
    "/api/secrets/linear.api_key",
    "/api/setup/opencode/models",
    "/api/boardroom",
  ]) {
    assert.equal(isProjectRoute(path), false, path);
  }
});

test("scopedPath keeps the old routes with no Project (the legacy loop)", () => {
  assert.equal(scopedPath("/api/board", undefined), "/api/board");
  assert.equal(scopedPath("/api/coordinator/stop", undefined), "/api/coordinator/stop");
  assert.equal(eventsUrl(undefined), "/api/events");
});

test("scopedPath names the Project for one Project and for many", () => {
  // One Project: the old route would answer too, but the scoped form is always sent.
  assert.equal(scopedPath("/api/board", "solo"), "/api/projects/solo/board");
  // Two or more: the old route answers 409 project_required, so every Project route is scoped.
  assert.equal(scopedPath("/api/issues/MET-4/edit", "web"), "/api/projects/web/issues/MET-4/edit");
  assert.equal(
    scopedPath("/api/coordinator/messages?after=3", "web"),
    "/api/projects/web/coordinator/messages?after=3",
  );
  assert.equal(scopedPath("/api/roles", "web"), "/api/projects/web/roles");
  assert.equal(
    scopedPath("/api/limits/token-budget", "web"),
    "/api/projects/web/limits/token-budget",
  );
  assert.equal(eventsUrl("web"), "/api/projects/web/events");
  // A global route keeps one form.
  assert.equal(scopedPath("/api/pause", "web"), "/api/pause");
  assert.equal(scopedPath("/api/logs", "web"), "/api/logs");
});

test("projectPath follows the selection", () => {
  selectProject("api");
  assert.equal(projectPath("/api/team"), "/api/projects/api/team");
  selectProject(undefined);
  assert.equal(projectPath("/api/team"), "/api/team");
});

test("byName lists the Projects in name order", () => {
  assert.deepEqual(
    byName([project("web"), project("api"), project("docs")]).map((p) => p.name),
    ["api", "docs", "web"],
  );
});

test("pickProject takes the hash, then the stored pick, then the first in name order", () => {
  const list = [project("web"), project("api")];
  assert.deepEqual(pickProject(list, "web", "api"), { name: "web", missing: undefined });
  assert.deepEqual(pickProject(list, undefined, "web"), { name: "web", missing: undefined });
  assert.deepEqual(pickProject(list, undefined, undefined), { name: "api", missing: undefined });
});

test("pickProject falls back to the first Project for an unknown or removed name", () => {
  const list = [project("web"), project("api")];
  assert.deepEqual(pickProject(list, "gone", "web"), { name: "api", missing: "gone" });
  assert.deepEqual(pickProject(list, undefined, "removed"), { name: "api", missing: "removed" });
  assert.deepEqual(fallbackToast("gone", "api"), {
    title: "No Project named gone",
    description: "Showing api, the first Project.",
  });
});

test("pickProject has no Project for the legacy loop", () => {
  assert.deepEqual(pickProject([], "web", "api"), { name: undefined, missing: undefined });
});

test("nameRuleError checks the D-091 pattern as the user types", () => {
  // Valid names pass with no error, empty waits for typing.
  for (const name of ["", "a", "web", "docs-site", "web_2.app", "0", "x".repeat(64)]) {
    assert.equal(nameRuleError(name), undefined, name);
  }
  for (const name of ["-web", ".web", "Web", "web site", "wéi", "web/site"]) {
    assert.match(nameRuleError(name) ?? "", /lowercase/, name);
  }
  assert.match(nameRuleError("a".repeat(65)) ?? "", /64 characters/);
});

test("addFieldErrors puts each add error on its own field", () => {
  const repos = ["/work/web", "/work/docs"];
  // 409 project_exists names the Project: the name field.
  assert.deepEqual(
    addFieldErrors(
      { code: "project_exists", message: 'harnessd already runs a Project named "web".' },
      repos,
    ),
    { name: 'harnessd already runs a Project named "web".' },
  );
  // 400 not_a_repo and 409 repo_in_project name a path: that repo field.
  const repoMsg = "/work/docs is not a git work tree";
  assert.deepEqual(addFieldErrors({ code: "not_a_repo", message: repoMsg }, repos), {
    repos: { 1: repoMsg },
  });
  const taken = "/work/docs is already in Project docs-site";
  assert.deepEqual(addFieldErrors({ code: "repo_in_project", message: taken }, repos), {
    repos: { 1: taken },
  });
  // A path the fields don't list falls to the first repo field.
  assert.deepEqual(
    addFieldErrors({ code: "not_a_repo", message: "/elsewhere is not a git work tree" }, repos),
    { repos: { 0: "/elsewhere is not a git work tree" } },
  );
  // 400 invalid_body names its part: the name, the repos, or a form line.
  assert.deepEqual(
    addFieldErrors(
      {
        code: "invalid_body",
        message:
          "name must use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit; send { ... }",
      },
      repos,
    ),
    {
      name: "name must use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit.",
    },
  );
  assert.deepEqual(
    addFieldErrors(
      { code: "invalid_body", message: "repos must list at least one repo; send { ... }" },
      repos,
    ),
    { repos: { 0: "Add at least one repo." } },
  );
  assert.deepEqual(
    addFieldErrors(
      { code: "invalid_body", message: "each repo must be an absolute path; send { ... }" },
      repos,
    ),
    {
      repos: { 0: "each repo must be an absolute path.", 1: "each repo must be an absolute path." },
    },
  );
  assert.deepEqual(
    addFieldErrors(
      { code: "invalid_body", message: 'taskSource must be "linear" or "markdown"' },
      repos,
    ),
    { form: 'taskSource must be "linear" or "markdown"' },
  );
  // Per-field messages the daemon answers with land on their own fields (MET-409 review).
  assert.deepEqual(
    addFieldErrors(
      { message: "the body is invalid", fields: { name: "Taken.", "repos.1": "Not a repo." } },
      repos,
    ),
    { name: "Taken.", repos: { 1: "Not a repo." } },
  );
});
