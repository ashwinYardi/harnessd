// The one Project add (D-091, MET-409): `harnessd project add` and POST /api/projects both
// call addProject. It checks the name, stores each repo as its canonical git root, and builds
// the Project under projects/.add.lock in projects/.<name>.tmp, then renames it into place
// with the roster copy and, for the API add, the task source keys (D-087, D-088).
import { execFile } from "node:child_process";
import { realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  createProject,
  isProjectName,
  LOCK_WAIT_MS,
  type NewProjectTaskSource,
  type Project,
  ProjectAddError,
  projectsDir,
  withAddLock,
} from "../config/project.ts";

export { ProjectAddError, type ProjectAddErrorCode } from "../config/project.ts";

/** The message for a name that fails the D-091 pattern. */
export function invalidNameMessage(name: string): string {
  return `invalid Project name "${name}": use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit`;
}

export interface AddProjectInput {
  globalDir: string;
  name: string;
  /** Repo paths; each may be a subfolder or a link inside a git work tree. */
  repos: readonly string[];
  /** Resolves relative repo paths. Default process.cwd(). */
  cwd?: string;
  /** Unset: the Project config gets no task_source key (the CLI add). */
  taskSource?: "linear" | "markdown";
  /** Required with taskSource "linear"; refused with "markdown". */
  linear?: { teamId: string; project?: string };
  /**
   * The git worktree root that holds `dir`, or undefined outside one. Default
   * `git rev-parse --show-toplevel`. Tests replace it.
   */
  gitRoot?: (dir: string) => Promise<string | undefined>;
  /** Only used to print paths as `~/...` in errors. */
  home?: string;
  /** How long to wait for another add's lock. Default 10 seconds. */
  lockWaitMs?: number;
}

const execFileAsync = promisify(execFile);

/** The root of the git work tree that holds `dir`, or undefined outside one. */
export async function gitRoot(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
    // Strip only git's line end: a folder name may start or end with a space (review R2).
    const root = stdout.replace(/\r?\n$/, "");
    return root === "" ? undefined : root;
  } catch {
    return undefined;
  }
}

function taskSourceOf(input: AddProjectInput): NewProjectTaskSource | undefined {
  const refuse = (message: string): never => {
    throw new ProjectAddError("invalid_task_source", message);
  };
  if (input.taskSource === undefined) {
    if (input.linear !== undefined) refuse("linear is set but taskSource is not");
    return undefined;
  }
  if (input.taskSource === "markdown") {
    if (input.linear !== undefined) refuse('linear is only for taskSource "linear"');
    return { source: "markdown" };
  }
  const teamId = input.linear?.teamId.trim() ?? "";
  if (teamId === "") refuse('taskSource "linear" needs linear.teamId, e.g. "MET"');
  const project = input.linear?.project?.trim();
  return { source: "linear", teamId, ...(project ? { project } : {}) };
}

/**
 * Adds a Project. Every refusal is a ProjectAddError whose message the CLI prints as before
 * and whose code POST /api/projects maps; a refused add writes nothing.
 */
export async function addProject(input: AddProjectInput): Promise<Project> {
  if (!isProjectName(input.name)) {
    throw new ProjectAddError("invalid_name", invalidNameMessage(input.name));
  }
  if (input.repos.length === 0) {
    throw new ProjectAddError("no_repo", "at least one repo is required");
  }
  const taskSource = taskSourceOf(input);
  const cwd = input.cwd ?? process.cwd();
  // Store each repo as its canonical worktree root, so a subdirectory or a symlink still
  // matches the daemon's realpath lookup from the repo root (review R2).
  const rootOf = input.gitRoot ?? gitRoot;
  const repos: string[] = [];
  for (const path of input.repos) {
    const dir = resolve(cwd, path);
    const root = await rootOf(dir);
    // The root must exist as git printed it; never fall back to the input path.
    const canonical = root === undefined ? undefined : await realpath(root).catch(() => undefined);
    if (canonical === undefined) {
      throw new ProjectAddError("not_a_repo", `${dir} is not a git work tree`);
    }
    if (!repos.includes(canonical)) repos.push(canonical);
  }
  return createProject({
    globalDir: input.globalDir,
    name: input.name,
    repos,
    ...(taskSource === undefined ? {} : { taskSource }),
    ...(input.home === undefined ? {} : { home: input.home }),
    ...(input.lockWaitMs === undefined ? {} : { lockWaitMs: input.lockWaitMs }),
  });
}

/**
 * Undoes an add whose live start failed (review R1), so a retry with the same name works.
 * Under the add lock, it renames the Project folder to `.<name>.rollback` (a dot folder is
 * never listed as a Project), then deletes it. It removes only the folder `project` names.
 */
export async function rollbackProject(
  globalDir: string,
  project: Project,
  lockWaitMs = LOCK_WAIT_MS,
): Promise<void> {
  const parent = projectsDir(globalDir);
  await withAddLock(parent, lockWaitMs, async () => {
    const trash = join(parent, `.${project.name}.rollback`);
    await rm(trash, { recursive: true, force: true });
    try {
      await rename(project.dir, trash);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    await rm(trash, { recursive: true, force: true });
  });
}
