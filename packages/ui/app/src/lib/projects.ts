// The selected Project (MET-410, D-091): which Project every view reads, the scoped path
// helper that names it in each Project route, and the pure rules the switcher follows. With
// no Project (the legacy loop) the helper keeps the unscoped routes. With one or more
// Projects it always sends the scoped form, because with two or more an unscoped Project
// route answers 409 project_required (docs/API.md "Project routes").
import type { ProjectSummary } from "@harnessd/shared";

export type { ProjectSummary };

/** Where the last pick is kept, for a hash that names no Project. */
export const PROJECT_STORAGE_KEY = "harnessd.project";

/**
 * The Project routes in their unscoped form, after "/api/" (docs/API.md). Every other route
 * is global: pause, resume, status, logs, projects, task-source, harnesses, setup, secrets.
 */
const PROJECT_ROUTES = [
  "board",
  "agents",
  "studio",
  "events",
  "issues",
  "coordinator",
  "loop",
  "start",
  "metrics",
  "team",
  "limits/token-budget",
] as const;

/** True when `path` is a Project route in its unscoped form, such as "/api/board". */
export function isProjectRoute(path: string): boolean {
  if (!path.startsWith("/api/")) return false;
  const rest = path.slice("/api/".length);
  return PROJECT_ROUTES.some(
    (route) => rest === route || rest.startsWith(`${route}/`) || rest.startsWith(`${route}?`),
  );
}

/**
 * The path a request sends: "/api/board" becomes "/api/projects/<name>/board" when a Project
 * is selected. A global route, or no Project (the legacy loop), keeps the path as it is.
 */
export function scopedPath(path: string, project: string | undefined): string {
  if (project === undefined || !isProjectRoute(path)) return path;
  return `/api/projects/${encodeURIComponent(project)}${path.slice("/api".length)}`;
}

/** The event stream of the selected Project, or the old stream of the legacy loop (D-024). */
export function eventsUrl(project: string | undefined): string {
  return scopedPath("/api/events", project);
}

// The page's one selection. The app sets it before the views of the new Project mount, so
// each request and the stream they open name it (see App.tsx).
let selected: string | undefined;

/** Sets the Project every scoped path names. Undefined is the legacy loop. */
export function selectProject(name: string | undefined): void {
  selected = name;
}

/** The Project every scoped path names now. */
export function selectedProject(): string | undefined {
  return selected;
}

/** The scoped path helper: a Project route names the selected Project. */
export function projectPath(path: string): string {
  return scopedPath(path, selected);
}

/** The switcher's order: name order, as GET /api/projects answers. */
export function byName(list: readonly ProjectSummary[]): ProjectSummary[] {
  return [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The Project the views read, and the name that fell back, if one did. */
export interface ProjectPick {
  /** Undefined with no Project: the legacy loop. */
  name: string | undefined;
  /** The unknown or removed name the hash or the store named; the app shows one toast. */
  missing: string | undefined;
}

/**
 * Picks the Project: the hash's name first, then the stored last pick, then the first in
 * name order. An unknown or removed name falls back to the first Project.
 */
export function pickProject(
  list: readonly ProjectSummary[],
  fromHash: string | undefined,
  stored: string | undefined,
): ProjectPick {
  const first = byName(list)[0]?.name;
  if (first === undefined) return { name: undefined, missing: undefined };
  const known = (name: string) => list.some((p) => p.name === name);
  const wanted = fromHash ?? stored;
  if (wanted === undefined) return { name: first, missing: undefined };
  return known(wanted) ? { name: wanted, missing: undefined } : { name: first, missing: wanted };
}

/** The toast text for a name that fell back. */
export function fallbackToast(missing: string, to: string): { title: string; description: string } {
  return {
    title: `No Project named ${missing}`,
    description: `Showing ${to}, the first Project.`,
  };
}
