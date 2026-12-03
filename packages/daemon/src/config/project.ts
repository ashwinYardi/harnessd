// A Project is one product made of a group of repos (D-091). It lives at
// <globalDir>/projects/<name>/ and holds the Project config layer.
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Agent, ConfigError, type MergedConfig } from "@harnessd/shared";
import { tomlKey, tomlString, tomlStringArray } from "../sync/format.ts";
import { loadConfig, parseConfigText } from "./load.ts";
import { resolveAgentConfig, resolveFallbacks } from "./merge.ts";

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
export async function listProjects(globalDir: string): Promise<Project[]> {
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
    const text = await readOptional(configPath);
    if (text === undefined) continue;
    const config = parseConfigText(text, configPath, "project");
    projects.push({ name: ent.name, dir: path, repos: config.repos ?? [] });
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
  for (const project of await listProjects(globalDir)) {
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

export interface CreateProjectOptions {
  globalDir: string;
  name: string;
  /** Repo paths, already resolved. At least one. */
  repos: readonly string[];
  /** Only used to print paths as `~/...` in errors. */
  home?: string;
}

/** One inline `fallbacks` list, resolved (D-085). */
function inlineFallbacks(steps: readonly { harness: string; model?: string }[]): string {
  return `[${steps
    .map((step) =>
      step.model === undefined
        ? `{ harness = ${tomlString(step.harness)} }`
        : `{ harness = ${tomlString(step.harness)}, model = ${tomlString(step.model)} }`,
    )
    .join(", ")}]`;
}

/** One full `[agents.<name>]` table of the roster copy (D-079, D-085, D-091). */
function agentTable(name: string, agent: Agent, merged: MergedConfig): string[] {
  const resolved = resolveAgentConfig(merged, name);
  const lines = [
    `[agents.${tomlKey(name)}]`,
    `role = ${tomlString(resolved.role)}`,
    `harness = ${tomlString(resolved.harness)}`,
  ];
  if (resolved.model !== undefined && resolved.model !== "") {
    lines.push(`model = ${tomlString(resolved.model)}`);
  }
  if (resolved.effort !== undefined && resolved.effort !== "") {
    lines.push(`effort = ${tomlString(resolved.effort)}`);
  }
  if (agent.fallbacks !== undefined) {
    lines.push(`fallbacks = ${inlineFallbacks(agent.fallbacks)}`);
  } else if (agent.fallback_harness !== undefined) {
    lines.push(`fallbacks = ${inlineFallbacks(resolveFallbacks(resolved).steps)}`);
  }
  if (agent.skills !== undefined) lines.push(`skills = ${tomlStringArray(agent.skills)}`);
  if (resolved.character !== undefined) {
    lines.push(`character = ${tomlString(resolved.character)}`);
  }
  return lines;
}

/** The Project config.toml: `repos` plus the roster copy. */
export function projectConfigText(repos: readonly string[], merged: MergedConfig): string {
  const lines = [`repos = ${tomlStringArray(repos)}`, ""];
  for (const name of Object.keys(merged.agents).sort()) {
    const agent = merged.agents[name];
    if (agent === undefined) continue;
    lines.push(...agentTable(name, agent, merged), "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Creates a Project folder: config.toml with `repos` and the global roster copy, an
 * AGENTS.md, and empty vault/, state/ and coordinator/ folders. It builds in a temp
 * folder and renames it into place, so a failure leaves no half Project (D-091).
 */
export async function createProject(options: CreateProjectOptions): Promise<Project> {
  const { globalDir, name } = options;
  if (!isProjectName(name)) {
    throw new Error(
      `invalid Project name "${name}": use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit`,
    );
  }
  const repos = [...new Set(options.repos.map((repo) => resolve(repo)))];
  if (repos.length === 0) throw new Error("at least one repo is required");

  const dir = projectDir(globalDir, name);
  if (await exists(dir)) throw new Error(`Project "${name}" already exists at ${dir}`);
  for (const repo of repos) {
    const other = await findProjectForRepo(globalDir, repo);
    if (other !== undefined) {
      throw new Error(`${repo} is already listed in Project "${other.name}"`);
    }
  }

  const merged = await loadConfig({
    globalDir,
    ...(options.home === undefined ? {} : { home: options.home }),
  });
  const config = projectConfigText(repos, merged);

  const parent = projectsDir(globalDir);
  await mkdir(parent, { recursive: true });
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
  return { name, dir, repos };
}
