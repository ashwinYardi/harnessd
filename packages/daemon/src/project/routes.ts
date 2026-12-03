// The Project routes (MET-407, D-073, D-091): each Project route is served under
// /api/projects/<name>/, and its old unscoped form follows one rule. With exactly one Project
// it answers for that Project; with no Project, for the legacy loop; with two or more it
// answers 409 project_required and changes nothing. See docs/API.md.
import { isProjectName } from "../config/project.ts";
import { type ApiRequest, HttpError, JsonResult, type Route } from "../server/router.ts";

/** The prefix of every Project-scoped route. */
export const PROJECTS_PATH = "/api/projects";

/** One Project and its routes, in their unscoped form (`/api/board`). */
export interface ProjectRouteTarget {
  name: string;
  routes: readonly Route[];
}

/** One row of GET /api/projects. */
export interface ProjectSummary {
  name: string;
  /** Every repo the Project lists. */
  repos: string[];
  /** The repo its loop works in: the first of `repos`. */
  workingRepo: string;
  state: "running" | "setup";
}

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
  return [
    { method: "GET", path: PROJECTS_PATH, handler: () => ({ projects: options.list() }) },
    ...scoped,
    ...old,
  ];
}
