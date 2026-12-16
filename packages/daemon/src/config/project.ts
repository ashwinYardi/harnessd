// A Project is one product made of a group of repos (D-091). It lives at
// <globalDir>/projects/<name>/ and holds the Project config layer.
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type Agent,
  ConfigError,
  DEFAULT_AGENTS,
  DEFAULT_ARCHITECT,
  isRecord,
  kindOf,
  type MergedConfig,
  parseConfigFile,
  roleAllowedSkills,
} from "@harnessd/shared";
import { tomlKey, tomlString, tomlStringArray } from "../sync/format.ts";
import { loadConfig, parseConfigText, parseToml } from "./load.ts";

/** A Project name: lowercase letters, digits, dot, underscore and dash (D-091). */
export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isProjectName(name: string): boolean {
  return PROJECT_NAME.test(name);
}

/** The folder that holds every Project: `<globalDir>/projects`. */
export function projectsDir(globalDir: string): string {
  return join(globalDir, "projects");
}

/** One Project folder: `<globalDir>/projects/<name>`. */
export function projectDir(globalDir: string, name: string): string {
  return join(projectsDir(globalDir), name);
}

/** A Project and the repos it lists, absolute and resolved. */
export interface Project {
  name: string;
  dir: string;
  repos: string[];
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

async function realpathOrResolve(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** Every Project folder with a config.toml, sorted by name. Missing folders are fine. */
export async function listProjects(
  globalDir: string,
  onUnreadable?: (name: string, error: unknown) => void,
): Promise<Project[]> {
  const dir = projectsDir(globalDir);
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw e;
  }
  const projects: Project[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const path = join(dir, ent.name);
    const configPath = join(path, "config.toml");
    try {
      const text = await readOptional(configPath);
      if (text === undefined) continue;
      if (onUnreadable === undefined) {
        const config = parseConfigText(text, configPath, "project");
        projects.push({ name: ent.name, dir: path, repos: config.repos ?? [] });
        continue;
      }
      // Discover repo membership even if the Project's other settings are invalid.
      // The merged config read reports those errors only to the affected Project.
      const raw = parseToml(text, configPath);
      const config = parseConfigFile(
        isRecord(raw) && raw.repos !== undefined ? { repos: raw.repos } : {},
        configPath,
        "project",
      );
      projects.push({ name: ent.name, dir: path, repos: config.repos ?? [] });
    } catch (error) {
      if (onUnreadable === undefined) throw error;
      onUnreadable(ent.name, error);
    }
  }
  return projects.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The Project whose `repos` holds `repoDir`, compared after realpath (D-091).
 * A repo listed in two Projects is a config error. No match returns undefined, so the
 * caller falls back to the global and repo layers.
 */
export async function findProjectForRepo(
  globalDir: string,
  repoDir: string,
): Promise<Project | undefined> {
  const target = await realpathOrResolve(repoDir);
  let found: Project | undefined;
  for (const project of await listProjects(globalDir, () => undefined)) {
    for (const listed of project.repos) {
      if ((await realpathOrResolve(listed)) !== target) continue;
      if (found !== undefined && found.name !== project.name) {
        throw new ConfigError(
          join(project.dir, "config.toml"),
          "repos",
          `${target} is listed in both Project "${found.name}" and Project "${project.name}"`,
        );
      }
      found = project;
    }
  }
  return found;
}

/**
 * Loads the config for one repo: global, its Project when one lists it, then the repo
 * layer. Callers that read the daemon's config use this so run, doctor, sync and
 * loop --once agree on the lookup (D-091).
 */
export async function loadConfigForRepo(options: {
  globalDir: string;
  repoDir: string;
  home?: string;
}): Promise<MergedConfig> {
  const project = await findProjectForRepo(options.globalDir, options.repoDir);
  return loadConfig({
    globalDir: options.globalDir,
    ...(project === undefined ? {} : { projectDir: project.dir }),
    workspaceDir: join(options.repoDir, ".harnessd"),
    ...(options.home === undefined ? {} : { home: options.home }),
  });
}

/**
 * Why a Project add was refused (D-091). The CLI prints the message; POST /api/projects maps
 * the code to its HTTP error (MET-409).
 */
export type ProjectAddErrorCode =
  | "invalid_name"
  | "no_repo"
  | "invalid_task_source"
  | "project_exists"
  | "repo_in_project"
  | "not_a_repo"
  | "lock_held";

export class ProjectAddError extends Error {
  readonly code: ProjectAddErrorCode;

  constructor(code: ProjectAddErrorCode, message: string) {
    super(message);
    this.name = "ProjectAddError";
    this.code = code;
  }
}

/**
 * The task source a new Project selects (D-087, D-088): Linear with its team and optional
 * project filter, or the markdown tasks in <repo>/.harnessd/tasks/.
 */
export type NewProjectTaskSource =
  | { source: "linear"; teamId: string; project?: string }
  | { source: "markdown" };

export interface CreateProjectOptions {
  globalDir: string;
  name: string;
  /** Repo paths, already resolved. At least one. */
  repos: readonly string[];
  /** Only used to print paths as `~/...` in errors. */
  home?: string;
  /** How long to wait for another add's lock. Defaults to 10 seconds; tests shorten it. */
  lockWaitMs?: number;
  /** Written as `task_source` and `[linear]`; unset writes neither (the CLI add). */
  taskSource?: NewProjectTaskSource;
  /**
   * Runs after the rename, while the add still holds the lock: the daemon's live start
   * (MET-409 review R1). When it throws, the folder is removed under the same lock and the
   * error goes on, so a failed start never leaves a Project on disk and never waits for a lock.
   */
  onCreated?: (project: Project) => Promise<void>;
}

/** One inline TOML value: a string, a string array, a table or an array of tables. */
function tomlInline(value: unknown): string {
  if (typeof value === "string") return tomlString(value);
  if (Array.isArray(value)) return `[${value.map(tomlInline).join(", ")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, v]) => v !== undefined,
  );
  return `{ ${entries.map(([k, v]) => `${tomlKey(k)} = ${tomlInline(v)}`).join(", ")} }`;
}

/**
 * One full `[agents.<name>]` table of the roster copy (D-079, D-085, D-091). The
 * Project tables replace the global ones in the team merge, so the copy keeps each
 * field in the form the global layer gave it (review R1): the legacy fallback pair
 * stays a pair, so the D-085 role order still applies; OpenCode permissions stay;
 * and a model the global layer cleared from the built-in roster stays cleared.
 */
export function agentTable(name: string, agent: Agent): string[] {
  const lines = [
    `[agents.${tomlKey(name)}]`,
    `role = ${tomlString(agent.role)}`,
    `harness = ${tomlString(agent.harness)}`,
  ];
  if (agent.model !== undefined) {
    lines.push(`model = ${tomlString(agent.model)}`);
  } else if (DEFAULT_AGENTS[name]?.model !== undefined) {
    // Without this, the Project merge would start from the built-in model again.
    lines.push(`model = ""`);
  }
  if (agent.effort !== undefined) lines.push(`effort = ${tomlString(agent.effort)}`);
  if (agent.fallbacks !== undefined) {
    lines.push(`fallbacks = ${tomlInline(agent.fallbacks)}`);
  }
  if (agent.fallback_harness !== undefined) {
    lines.push(`fallback_harness = ${tomlString(agent.fallback_harness)}`);
  }
  if (agent.fallback_model !== undefined) {
    lines.push(`fallback_model = ${tomlString(agent.fallback_model)}`);
  }
  if (agent.opencode_permission !== undefined) {
    lines.push(`opencode_permission = ${tomlInline(agent.opencode_permission)}`);
  }
  if (agent.skills !== undefined) lines.push(`skills = ${tomlStringArray(agent.skills)}`);
  if (agent.character !== undefined) lines.push(`character = ${tomlString(agent.character)}`);
  if (agent.avatar !== undefined) lines.push(`avatar = ${tomlString(agent.avatar)}`);
  lines.push(`level = ${tomlString(agent.level)}`);
  const own = agent.instructions
    .map((block) => block.text.trim())
    .filter((text) => text !== "")
    .join("\n\n");
  if (own !== "") lines.push(`instructions = ${tomlString(own)}`);
  return lines;
}

/** The Project config.toml: `repos`, the task source when one is given, and the roster copy. */
export function projectConfigText(
  repos: readonly string[],
  merged: MergedConfig,
  taskSource?: NewProjectTaskSource,
): string {
  const lines = [`repos = ${tomlStringArray(repos)}`];
  if (taskSource !== undefined) lines.push(`task_source = ${tomlString(taskSource.source)}`);
  lines.push("");
  if (taskSource?.source === "linear") {
    lines.push("[linear]", `team_id = ${tomlString(taskSource.teamId)}`);
    if (taskSource.project !== undefined) lines.push(`project = ${tomlString(taskSource.project)}`);
    // A new Project waits for the owner to confirm the proposal (MET-460 R3).
    lines.push("adopted = false", "");
  }
  for (const name of Object.keys(merged.agents).sort()) {
    const agent = merged.agents[name];
    if (agent === undefined) continue;
    lines.push(...agentTable(name, agent), "");
  }
  const hasArchitect =
    Object.values(merged.agents).some(
      (agent) => kindOf(agent.role, merged.roles) === "architect",
    ) ||
    merged.agents.architect !== undefined ||
    (merged.roles.architect !== undefined && merged.roles.architect.kind !== "architect");
  if (!hasArchitect) {
    if (merged.roles.architect === undefined) {
      lines.push(
        "[roles.architect]",
        'kind = "architect"',
        `skills = ${tomlStringArray(roleAllowedSkills("coordinator", merged.roles))}`,
        "",
      );
    }
    lines.push(
      ...agentTable("architect", {
        name: "architect",
        role: DEFAULT_ARCHITECT.role,
        harness: DEFAULT_ARCHITECT.harness,
        model: DEFAULT_ARCHITECT.model,
        effort: DEFAULT_ARCHITECT.effort,
        level: "senior",
        instructions: [],
      }),
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** How long an add waits for another add to release the lock (review R3). */
export const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 25;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The error for a lock that stays held past LOCK_WAIT_MS. */
async function lockHeldError(lock: string): Promise<Error> {
  const pid = Number.parseInt((await readOptional(join(lock, "pid")))?.trim() ?? "", 10);
  if (Number.isInteger(pid) && pid > 0 && !isAlive(pid)) {
    return new ProjectAddError(
      "lock_held",
      `${lock} is left by process ${pid}, which has stopped; remove it and try again`,
    );
  }
  return new ProjectAddError("lock_held", `another Project add holds ${lock}; try again`);
}

/**
 * Runs `fn` while holding `<projects>/.add.lock`, so two Project adds never both pass
 * the repo check before either publishes (review R3). mkdir is atomic, so only one add
 * holds the lock. No add ever takes over or deletes a lock it did not make: a takeover
 * can race with a new owner. An add waits at most LOCK_WAIT_MS, then fails and writes
 * nothing. A lock that a stopped process left must be removed by hand; the error says so.
 */
export async function withAddLock<T>(
  parent: string,
  waitMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = join(parent, ".add.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (Date.now() >= deadline) throw await lockHeldError(lock);
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  }
  // This add made the lock, so only this add removes it.
  try {
    await writeFile(join(lock, "pid"), `${process.pid}\n`);
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Removes a folder this add just made. The caller holds the add lock. It renames the folder
 * to `.<name>.rollback` first (a dot folder is never listed as a Project), then deletes it.
 */
async function removeCreated(parent: string, project: Project): Promise<void> {
  const trash = join(parent, `.${project.name}.rollback`);
  await rm(trash, { recursive: true, force: true });
  await rename(project.dir, trash);
  await rm(trash, { recursive: true, force: true });
}

/**
 * Creates a Project folder: config.toml with `repos` and the global roster copy, an
 * AGENTS.md, and empty vault/, state/ and coordinator/ folders. It builds in a temp
 * folder and renames it into place, so a failure leaves no half Project (D-091). The
 * name and repo checks and the rename run under one lock (review R3).
 */
export async function createProject(options: CreateProjectOptions): Promise<Project> {
  const { globalDir, name } = options;
  if (!isProjectName(name)) {
    throw new ProjectAddError(
      "invalid_name",
      `invalid Project name "${name}": use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit`,
    );
  }
  const repos = [...new Set(options.repos.map((repo) => resolve(repo)))];
  if (repos.length === 0) throw new ProjectAddError("no_repo", "at least one repo is required");

  const merged = await loadConfig({
    globalDir,
    ...(options.home === undefined ? {} : { home: options.home }),
  });
  const config = projectConfigText(repos, merged, options.taskSource);

  const dir = projectDir(globalDir, name);
  const parent = projectsDir(globalDir);
  await mkdir(parent, { recursive: true });
  return withAddLock(parent, options.lockWaitMs ?? LOCK_WAIT_MS, async () => {
    if (await exists(dir)) {
      throw new ProjectAddError("project_exists", `Project "${name}" already exists at ${dir}`);
    }
    for (const repo of repos) {
      const other = await findProjectForRepo(globalDir, repo);
      if (other !== undefined) {
        throw new ProjectAddError(
          "repo_in_project",
          `${repo} is already listed in Project "${other.name}"`,
        );
      }
    }
    const temp = join(parent, `.${name}.tmp`);
    await rm(temp, { recursive: true, force: true });
    try {
      await mkdir(join(temp, "vault"), { recursive: true });
      await mkdir(join(temp, "state"), { recursive: true });
      await mkdir(join(temp, "coordinator"), { recursive: true });
      await writeFile(join(temp, "config.toml"), config);
      await writeFile(join(temp, "AGENTS.md"), `# ${name}\n`);
      await rename(temp, dir);
    } catch (e) {
      await rm(temp, { recursive: true, force: true });
      throw e;
    }
    const project: Project = { name, dir, repos };
    if (options.onCreated !== undefined) {
      try {
        await options.onCreated(project);
      } catch (e) {
        await removeCreated(parent, project);
        throw e;
      }
    }
    return project;
  });
}
