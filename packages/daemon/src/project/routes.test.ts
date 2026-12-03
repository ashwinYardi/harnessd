// MET-407: the Project routes under /api/projects/<name>/ and the old-route rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddProjectRequest } from "@harnessd/shared";
import { ProjectAddError, type ProjectAddErrorCode } from "../config/project.ts";
import {
  type ApiRequest,
  HttpError,
  JsonResult,
  matchRoute,
  type Route,
} from "../server/router.ts";
import { type ProjectRouteTarget, type ProjectSummary, projectRoutes } from "./routes.ts";

/** One Project's routes: each answers with the Project name, so a test sees who answered. */
function routesOf(name: string, calls: string[] = []): Route[] {
  return [
    { method: "GET", path: "/api/board", handler: () => ({ board: name }) },
    {
      method: "POST",
      path: "/api/issues/:key/move",
      handler: (request: ApiRequest) => {
        calls.push(`${name}:${request.params?.key}`);
        return { moved: request.params?.key, by: name, params: request.params };
      },
    },
  ];
}

function api(options: {
  projects: ProjectRouteTarget[];
  legacy?: Route[];
  list?: ProjectSummary[];
}) {
  const routes = projectRoutes({
    templates: routesOf("template"),
    projects: () => options.projects,
    legacy: () => options.legacy,
    list: () => options.list ?? [],
  });
  return async (
    method: "GET" | "POST",
    path: string,
  ): Promise<{ status: number; body: unknown }> => {
    const route = matchRoute(routes, method, path);
    if (route instanceof HttpError) return { status: route.status, body: { error: route.code } };
    const params: Record<string, string> = {};
    const want = route.path.split("/");
    const got = path.split("/");
    for (const [i, part] of want.entries())
      if (part.startsWith(":")) params[part.slice(1)] = got[i] ?? "";
    try {
      const result = await route.handler({ method, path, body: {}, params });
      if (result instanceof JsonResult) return { status: result.status, body: result.body };
      return { status: 200, body: result };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { status: error.status, body: { error: error.code, message: error.message } };
    }
  };
}

test("/api/projects/<name>/... answers for that Project, with two Projects", async () => {
  const calls: string[] = [];
  const call = api({
    projects: [
      { name: "alpha", routes: routesOf("alpha", calls) },
      { name: "beta", routes: routesOf("beta", calls) },
    ],
  });
  assert.deepEqual(await call("GET", "/api/projects/alpha/board"), {
    status: 200,
    body: { board: "alpha" },
  });
  assert.deepEqual(await call("GET", "/api/projects/beta/board"), {
    status: 200,
    body: { board: "beta" },
  });
  const moved = await call("POST", "/api/projects/beta/issues/T-1/move");
  assert.equal(moved.status, 200);
  // The Project's route sees its own params, without the project segment.
  assert.deepEqual(moved.body, { moved: "T-1", by: "beta", params: { key: "T-1" } });
  assert.deepEqual(calls, ["beta:T-1"]);
});

test("with two or more Projects, an old route answers 409 project_required and changes nothing", async () => {
  const calls: string[] = [];
  const call = api({
    projects: [
      { name: "alpha", routes: routesOf("alpha", calls) },
      { name: "beta", routes: routesOf("beta", calls) },
    ],
  });
  for (const [method, path] of [
    ["GET", "/api/board"],
    ["POST", "/api/issues/T-1/move"],
  ] as const) {
    const answer = await call(method, path);
    assert.equal(answer.status, 409);
    const body = answer.body as { error: string; message: string; projects: string[] };
    assert.equal(body.error, "project_required");
    assert.deepEqual(body.projects, ["alpha", "beta"]);
    assert.match(body.message, /alpha, beta/);
  }
  assert.deepEqual(calls, [], "no Project route ran");
});

test("with exactly one Project, the old routes answer for it as before", async () => {
  const calls: string[] = [];
  const call = api({ projects: [{ name: "solo", routes: routesOf("solo", calls) }] });
  assert.deepEqual(await call("GET", "/api/board"), { status: 200, body: { board: "solo" } });
  assert.equal((await call("POST", "/api/issues/T-2/move")).status, 200);
  assert.deepEqual(calls, ["solo:T-2"]);
  assert.deepEqual(await call("GET", "/api/projects/solo/board"), {
    status: 200,
    body: { board: "solo" },
  });
});

test("with no Project, the old routes answer for the legacy loop", async () => {
  const call = api({ projects: [], legacy: routesOf("legacy") });
  assert.deepEqual(await call("GET", "/api/board"), { status: 200, body: { board: "legacy" } });
});

test("an unknown or malformed name answers 404 unknown_project", async () => {
  const calls: string[] = [];
  const call = api({ projects: [{ name: "alpha", routes: routesOf("alpha", calls) }] });
  for (const name of ["gamma", "Alpha", "-bad", "a%2Fb", "x".repeat(65)]) {
    const answer = await call("GET", `/api/projects/${name}/board`);
    assert.equal(answer.status, 404, name);
    assert.equal((answer.body as { error: string }).error, "unknown_project", name);
  }
  assert.equal((await call("POST", "/api/projects/gamma/issues/T-1/move")).status, 404);
  assert.deepEqual(calls, []);
  // The legacy loop is not a Project: it has no scoped routes.
  const legacy = api({ projects: [], legacy: routesOf("legacy") });
  assert.equal((await legacy("GET", "/api/projects/legacy/board")).status, 404);
});

test("GET /api/projects lists each Project's name, repos, working repo and state", async () => {
  const list: ProjectSummary[] = [
    { name: "alpha", repos: ["/r/a", "/r/a2"], workingRepo: "/r/a", state: "running" },
    { name: "beta", repos: ["/r/b"], workingRepo: "/r/b", state: "setup" },
  ];
  const call = api({ projects: [], legacy: routesOf("legacy"), list });
  assert.deepEqual(await call("GET", "/api/projects"), { status: 200, body: { projects: list } });
});

// MET-409: POST /api/projects, with the body checks and the CLI's error cases.
function addApi(add: (input: AddProjectRequest) => Promise<ProjectSummary>) {
  const routes = projectRoutes({
    templates: routesOf("template"),
    projects: () => [],
    legacy: () => undefined,
    list: () => [],
    add,
  });
  return async (body: unknown): Promise<{ status: number; body: unknown }> => {
    const route = matchRoute(routes, "POST", "/api/projects");
    assert.ok(!(route instanceof HttpError));
    try {
      const result = await route.handler({ method: "POST", path: "/api/projects", body });
      if (result instanceof JsonResult) return { status: result.status, body: result.body };
      return { status: 200, body: result };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { status: error.status, body: { error: error.code } };
    }
  };
}

const SUMMARY: ProjectSummary = {
  name: "app",
  repos: ["/work/app"],
  workingRepo: "/work/app",
  state: "setup",
};

test("POST /api/projects answers 201 with the new Project, and passes the body on", async () => {
  const seen: AddProjectRequest[] = [];
  const call = addApi(async (input) => {
    seen.push(input);
    return SUMMARY;
  });
  assert.deepEqual(
    await call({
      name: "app",
      repos: ["/work/app"],
      taskSource: "linear",
      linear: { teamId: "MET", project: "harnessd" },
    }),
    { status: 201, body: SUMMARY },
  );
  assert.deepEqual(await call({ name: "app", repos: ["/work/app"], taskSource: "markdown" }), {
    status: 201,
    body: SUMMARY,
  });
  assert.deepEqual(seen, [
    {
      name: "app",
      repos: ["/work/app"],
      taskSource: "linear",
      linear: { teamId: "MET", project: "harnessd" },
    },
    { name: "app", repos: ["/work/app"], taskSource: "markdown" },
  ]);
});

test("POST /api/projects answers 400 invalid_body for a bad body, and never adds", async () => {
  let added = 0;
  const call = addApi(async () => {
    added++;
    return SUMMARY;
  });
  const ok = { name: "app", repos: ["/work/app"], taskSource: "markdown" };
  for (const body of [
    undefined,
    [],
    "app",
    { ...ok, name: "Bad Name" },
    { ...ok, name: 7 },
    { ...ok, repos: [] },
    { ...ok, repos: "/work/app" },
    { ...ok, repos: [""] },
    { ...ok, repos: ["relative/path"] },
    { ...ok, taskSource: "jira" },
    { name: "app", repos: ["/work/app"] },
    { ...ok, taskSource: "linear" },
    { ...ok, taskSource: "linear", linear: {} },
    { ...ok, taskSource: "linear", linear: { teamId: " " } },
    { ...ok, taskSource: "linear", linear: { teamId: "MET", extra: 1 } },
    { ...ok, taskSource: "linear", linear: { teamId: "MET", project: 3 } },
    { ...ok, taskSource: "markdown", linear: { teamId: "MET" } },
    { ...ok, unknown: true },
  ]) {
    const res = await call(body);
    assert.deepEqual(res, { status: 400, body: { error: "invalid_body" } }, JSON.stringify(body));
  }
  assert.equal(added, 0);
});

test("POST /api/projects maps each add refusal as the CLI names it", async () => {
  const cases: Array<[ProjectAddErrorCode, number, string]> = [
    ["invalid_name", 400, "invalid_body"],
    ["no_repo", 400, "invalid_body"],
    ["invalid_task_source", 400, "invalid_body"],
    ["project_exists", 409, "project_exists"],
    ["repo_in_project", 409, "repo_in_project"],
    ["not_a_repo", 400, "not_a_repo"],
    ["lock_held", 409, "add_locked"],
  ];
  for (const [code, status, error] of cases) {
    const call = addApi(async () => {
      throw new ProjectAddError(code, `refused: ${code}`);
    });
    assert.deepEqual(
      await call({ name: "app", repos: ["/work/app"], taskSource: "markdown" }),
      { status, body: { error } },
      code,
    );
  }
});

test("POST /api/projects is not served when the daemon gives no add", async () => {
  const routes = projectRoutes({
    templates: routesOf("template"),
    projects: () => [],
    legacy: () => undefined,
    list: () => [],
  });
  assert.ok(matchRoute(routes, "POST", "/api/projects") instanceof HttpError);
});
