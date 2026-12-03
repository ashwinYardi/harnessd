// The Project routes (MET-407, D-073, D-091): each Project route is served under
// /api/projects/<name>/, and its old unscoped form follows one rule. With exactly one Project
// it answers for that Project; with no Project, for the legacy loop; with two or more it
// answers 409 project_required and changes nothing. See docs/API.md. POST /api/projects adds
// a Project while the daemon runs (MET-409).
import { isAbsolute } from "node:path";
import type { AddProjectRequest, ProjectSummary } from "@harnessd/shared";
import { isProjectName, ProjectAddError } from "../config/project.ts";
import { type ApiRequest, HttpError, JsonResult, type Route } from "../server/router.ts";

/** The prefix of every Project-scoped route. */
export const PROJECTS_PATH = "/api/projects";

/** One Project and its routes, in their unscoped form (`/api/board`). */
export interface ProjectRouteTarget {
  name: string;
  routes: readonly Route[];
}

export type { ProjectSummary } from "@harnessd/shared";

/** `/api/board` → `/api/projects/<name>/board`. */
export function scopedPath(name: string, path: string): string {
  return `${PROJECTS_PATH}/${name}${path.slice("/api".length)}`;
}

function unknownProject(name: string): HttpError {
  return new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
}

/** The 409 an old route answers with two or more Projects. */
export function projectRequired(names: readonly string[]): JsonResult {
  return new JsonResult(409, {
    error: "project_required",
    message: `Name a Project: use ${PROJECTS_PATH}/<name>/... or harnessd ctl --project <name>. Projects: ${names.join(", ")}.`,
    projects: [...names],
  });
}

function dispatch(routes: readonly Route[], template: Route, request: ApiRequest): unknown {
  const route = routes.find((r) => r.method === template.method && r.path === template.path);
  if (route === undefined) {
    throw new HttpError(404, "not_found", `no route for ${request.path}`);
  }
  return route.handler(request);
}

export interface ProjectRoutesOptions {
  /** The Project routes in their unscoped form; only method and path are read. */
  templates: readonly Route[];
  /** The Projects this daemon runs, in name order; empty for the legacy loop. */
  projects: () => readonly ProjectRouteTarget[];
  /** The legacy loop's routes, used by the old routes when there is no Project. */
  legacy: () => readonly Route[] | undefined;
  /** The rows of GET /api/projects. */
  list: () => ProjectSummary[];
  /**
   * Adds a Project and builds its loop in setup (MET-409). Throws ProjectAddError for a
   * refusal. Unset: POST /api/projects is not served.
   */
  add?: (input: AddProjectRequest) => Promise<ProjectSummary>;
}

const ADD_HINT =
  'send { "name": "app", "repos": ["/abs/repo"], "taskSource": "linear" | "markdown", "linear"?: { "teamId": "MET", "project"?: "…" } }';

function invalid(message: string): HttpError {
  return new HttpError(400, "invalid_body", `${message}; ${ADD_HINT}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The POST /api/projects body, checked key by key; anything else is 400 invalid_body. */
export function parseAddBody(body: unknown): AddProjectRequest {
  if (!isPlainObject(body)) throw invalid("the body is not an object");
  for (const key of Object.keys(body)) {
    if (!["name", "repos", "taskSource", "linear"].includes(key)) {
      throw invalid(`unknown key "${key}"`);
    }
  }
  const { name, repos, taskSource, linear } = body;
  if (typeof name !== "string" || !isProjectName(name)) {
    throw invalid(
      "name must use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit",
    );
  }
  if (!Array.isArray(repos) || repos.length === 0)
    throw invalid("repos must list at least one repo");
  for (const repo of repos) {
    // The daemon has no cwd of the caller's, so a relative path has no meaning here.
    if (typeof repo !== "string" || !isAbsolute(repo)) {
      throw invalid("each repo must be an absolute path");
    }
  }
  if (taskSource !== "linear" && taskSource !== "markdown") {
    throw invalid('taskSource must be "linear" or "markdown"');
  }
  const out: AddProjectRequest = { name, repos: [...(repos as string[])], taskSource };
  if (taskSource === "markdown") {
    if (linear !== undefined) throw invalid('linear is only for taskSource "linear"');
    return out;
  }
  if (!isPlainObject(linear)) throw invalid('taskSource "linear" needs linear.teamId');
  for (const key of Object.keys(linear)) {
    if (key !== "teamId" && key !== "project") throw invalid(`unknown key "linear.${key}"`);
  }
  if (typeof linear.teamId !== "string" || linear.teamId.trim() === "") {
    throw invalid('taskSource "linear" needs linear.teamId');
  }
  if (linear.project !== undefined && typeof linear.project !== "string") {
    throw invalid("linear.project must be a string");
  }
  out.linear = {
    teamId: linear.teamId,
    ...(linear.project === undefined ? {} : { project: linear.project }),
  };
  return out;
}

/** A refused add, with the status and code the CLI case maps to (MET-409). */
export function addRefusal(error: ProjectAddError): HttpError {
  switch (error.code) {
    case "invalid_name":
    case "no_repo":
    case "invalid_task_source":
      return new HttpError(400, "invalid_body", error.message);
    case "not_a_repo":
      return new HttpError(400, "not_a_repo", error.message);
    case "project_exists":
      return new HttpError(409, "project_exists", error.message);
    case "repo_in_project":
      return new HttpError(409, "repo_in_project", error.message);
    case "lock_held":
      return new HttpError(409, "add_locked", error.message);
  }
}

/**
 * GET /api/projects, each template under /api/projects/:project/, and each template's old
 * form under the rule above. A name that fails the D-091 pattern, or that no running
 * Project has, answers 404 unknown_project.
 */
export function projectRoutes(options: ProjectRoutesOptions): Route[] {
  const scoped = options.templates.map(
    (template): Route => ({
      method: template.method,
      path: scopedPath(":project", template.path),
      handler: (request) => {
        const { project: name = "", ...params } = request.params ?? {};
        if (!isProjectName(name)) throw unknownProject(name);
        const target = options.projects().find((p) => p.name === name);
        if (target === undefined) throw unknownProject(name);
        return dispatch(target.routes, template, { ...request, params });
      },
    }),
  );
  const old = options.templates.map(
    (template): Route => ({
      method: template.method,
      path: template.path,
      handler: (request) => {
        const projects = options.projects();
        if (projects.length >= 2) return projectRequired(projects.map((p) => p.name));
        const routes = projects[0]?.routes ?? options.legacy();
        if (routes === undefined) throw new HttpError(404, "not_found", "no loop runs");
        return dispatch(routes, template, request);
      },
    }),
  );
  const add = options.add;
  return [
    { method: "GET", path: PROJECTS_PATH, handler: () => ({ projects: options.list() }) },
    ...(add === undefined
      ? []
      : [
          {
            method: "POST" as const,
            path: PROJECTS_PATH,
            handler: async ({ body }: ApiRequest) => {
              const input = parseAddBody(body);
              try {
                return new JsonResult(201, await add(input));
              } catch (error) {
                if (error instanceof ProjectAddError) throw addRefusal(error);
                throw error;
              }
            },
          },
        ]),
    ...scoped,
    ...old,
  ];
}
