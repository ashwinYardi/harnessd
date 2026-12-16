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
  "roles",
  "limits/token-budget",
  "docs",
  "workflow",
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

// --- Add Project (MET-411, D-091) ---------------------------------------------

/** The D-091 name pattern (docs/API.md "Names"): the Project folder's own rule. */
export const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The rule as the dialog shows it while the name is empty or valid. */
export const NAME_RULE =
  "Lowercase letters, digits, dots, hyphens and underscores. Starts with a letter or a digit, up to 64 characters.";

/** The one rule the typed name breaks, or undefined while it is valid or still empty. */
export function nameRuleError(name: string): string | undefined {
  if (name === "") return undefined;
  if (!/^[a-z0-9]/.test(name)) return "Start with a lowercase letter or a digit.";
  if (name.length > 64) return "Use 64 characters or fewer.";
  if (!PROJECT_NAME_PATTERN.test(name))
    return "Use lowercase letters, digits, dots, hyphens or underscores.";
  return undefined;
}

/** The per-field errors an add refusal shows inline (MET-411). */
export interface AddFieldErrors {
  /** The name field's line, when the error names the name. */
  name?: string;
  /** Each repo field's line, keyed by its index, when the error names a repo. */
  repos?: Record<number, string>;
  /** The form's own line, when no field takes the error. */
  form?: string;
}

/** The repo field a message names: the one whose path it quotes, else the first. */
export function repoIndexOf(message: string, repos: readonly string[]): number {
  const at = repos.findIndex((repo) => repo !== "" && message.includes(repo));
  return at === -1 ? 0 : at;
}

const clean = (message: string): string => message.replace(/;\s*send\s*\{.*\}\s*$/, ".");

/**
 * Maps a refused add (docs/API.md "Add a Project") to its fields: the name errors go to the
 * name field, the repo errors to the repo field whose path the message names, and a body
 * error with no field keeps its message as a form line. The daemon's own per-field body
 * (`fields`) lands on its fields first.
 */
export function addFieldErrors(
  error: {
    code?: string | undefined;
    message: string;
    fields?: Record<string, string> | undefined;
  },
  repos: readonly string[],
): AddFieldErrors {
  const out: AddFieldErrors = {};
  for (const [field, text] of Object.entries(error.fields ?? {})) {
    const repo = /^repos\.(\d+)$/.exec(field);
    if (repo) {
      out.repos ??= {};
      out.repos[Number(repo[1])] = text;
    } else if (field === "name") out.name = text;
    else if (field === "repos") {
      out.repos ??= {};
      out.repos[0] = text;
    } else out.form = text;
  }
  if (out.name !== undefined || out.repos !== undefined || out.form !== undefined) return out;
  const { code, message } = error;
  if (code === "project_exists") return { name: message };
  if (code === "not_a_repo" || code === "repo_in_project") {
    const index = repoIndexOf(message, repos);
    return { repos: { [index]: message } };
  }
  if (code === "invalid_body") {
    if (/^name /.test(message)) return { name: clean(message) };
    if (/repo/.test(message)) {
      if (/each repo/.test(message))
        return {
          repos: Object.fromEntries(repos.map((_, i) => [i, clean(message)])),
        };
      return {
        repos: { 0: /at least one/.test(message) ? "Add at least one repo." : clean(message) },
      };
    }
    return { form: message };
  }
  return { form: message };
}
