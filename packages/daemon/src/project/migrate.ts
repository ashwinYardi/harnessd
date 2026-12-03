// The first-start migration (MET-403, D-091): `harnessd run` moves today's repo state,
// coordinator thread, team and vault into a Project named after the repo. It backs up
// first, builds the Project in a temp folder, renames it into place, then removes the
// moved sources. A second start finds the Project that lists the repo and moves nothing.
import { cp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Agent, ConfigError, type MergedConfig } from "@harnessd/shared";
import { removeConfigRoots } from "../config/edit.ts";
import { parseFrontmatter } from "../config/frontmatter.ts";
import { loadConfig } from "../config/load.ts";
import {
  agentTable,
  findProjectForRepo,
  isProjectName,
  LOCK_WAIT_MS,
  type Project,
  projectDir,
  projectsDir,
  withAddLock,
} from "../config/project.ts";
import { legacyCoordinatorThreadDir } from "../coordinator/chat-store.ts";
import { type Exec, execFile } from "../status/detect.ts";
import { tomlStringArray } from "../sync/format.ts";

/** The repo config roots that move into the Project; [qa] and [merge] stay (D-091). */
export const MOVED_ROOTS = ["agents", "linear", "task_source", "limits"] as const;

/** The settings roots copied as written; the team is written as the merged roster. */
const COPIED_ROOTS = new Set(["linear", "task_source", "limits"]);

export interface MigrateOptions {
  globalDir: string;
  /** The repo, as `harnessd run` resolves it. The thread id hashes this path. */
  repoDir: string;
  /** The repo name the daemon shows. Default: read from the git origin, as the app does. */
  repoName?: string;
  log: (line: string) => void;
  now?: () => Date;
  /** Copies one file or folder for the backup. Tests make it fail. */
  copy?: (from: string, to: string) => Promise<void>;
  /** Runs `git`. Default: the real machine. */
  exec?: Exec;
}

export type MigrateResult =
  /** A Project already lists the repo: nothing moves (the second start). */
  | { kind: "listed"; project: Project }
  /** This start moved the repo into a new Project. */
  | { kind: "migrated"; project: Project; backup: string }
  /** Nothing moved; the daemon runs on the old layers. */
  | { kind: "skipped"; reason: string };

/** The repo folder's base name made into a Project name, or undefined when none is left. */
export function migrationProjectName(repoDir: string): string | undefined {
  const name = basename(repoDir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
  return isProjectName(name) ? name : undefined;
}

const GITHUB_REPO =
  /^(?:https?:\/\/(?:[^/@\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)[\w.-]+\/([\w.-]+)\/?$/i;

/** The repo name the daemon shows: the GitHub repo of `origin`, else the folder's base name. */
export async function repoNameFor(repoDir: string, exec: Exec = execFile): Promise<string> {
  const origin = await exec("git", ["config", "--get", "remote.origin.url"], {
    cwd: repoDir,
    timeoutMs: 2_000,
  });
  return GITHUB_REPO.exec(origin.stdout.trim())?.[1]?.replace(/\.git$/i, "") || basename(repoDir);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** The legacy places that hold what moves: repo state, vault, team files and the thread. */
interface Sources {
  layer: string;
  state: string;
  vault: string;
  config: string;
  agents: string;
  thread: string;
}

function sourcesFor(options: MigrateOptions, repoName: string): Sources {
  const layer = join(options.repoDir, ".harnessd");
  return {
    layer,
    state: join(layer, "state"),
    vault: join(layer, "vault"),
    config: join(layer, "config.toml"),
    agents: join(layer, "agents"),
    thread: legacyCoordinatorThreadDir({
      home: options.globalDir,
      repoDir: options.repoDir,
      repoName,
    }),
  };
}

/**
 * The Project team: the merged roster of the old global and repo layers, in the roster-copy
 * form (D-091). A Project with agents leaves the global tables out of the team merge, so the
 * copy carries what the global layer gave each agent too: the team stays the same. A field
 * or the instructions that the moved `agents/<name>.md` sets stay in that file only, else the
 * Project layer would set them twice.
 */
async function rosterTables(merged: MergedConfig, agentsDir: string): Promise<string[]> {
  const lines: string[] = [];
  for (const name of Object.keys(merged.agents).sort()) {
    const agent = merged.agents[name];
    if (agent === undefined) continue;
    const mdPath = join(agentsDir, `${name}.md`);
    const md = await readOptional(mdPath);
    let skip = new Set<string>();
    let copy: Agent = agent;
    if (md !== undefined) {
      const { data, body } = parseFrontmatter(md, mdPath);
      skip = new Set(Object.keys(data));
      if (body.trim() !== "") {
        copy = { ...agent, instructions: agent.instructions.filter((b) => b.source !== mdPath) };
      }
    }
    const table = agentTable(name, copy).filter((line, i) => {
      if (i === 0) return true;
      return !skip.has(line.slice(0, line.indexOf(" = ")).trim());
    });
    lines.push(...table, "");
  }
  return lines;
}

/** The Project config.toml: `repos`, the moved settings and the team (MET-403). */
async function projectConfig(
  repo: string,
  repoText: string,
  merged: MergedConfig,
  agentsDir: string,
): Promise<{ text: string; repoText: string }> {
  const removed = removeConfigRoots(repoText, MOVED_ROOTS);
  const lines = [`repos = ${tomlStringArray([repo])}`];
  for (const key of removed.rootKeys) if (COPIED_ROOTS.has(key.root)) lines.push(...key.lines);
  lines.push("");
  lines.push(...(await rosterTables(merged, agentsDir)));
  for (const table of removed.tables) {
    if (!COPIED_ROOTS.has(table.root)) continue;
    lines.push(...table.lines, "");
  }
  return { text: `${lines.join("\n").trimEnd()}\n`, repoText: removed.text };
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, text);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

/** `2026-12-03T09-49-08.123Z`: an ISO time that is a safe folder name. */
function stamp(date: Date): string {
  return date.toISOString().replace(/:/g, "-");
}

/**
 * Runs the first-start migration for one repo. It never throws: a failure is one log line
 * and a `skipped` result, and the daemon runs on the old layers.
 */
export async function migrateRepoToProject(options: MigrateOptions): Promise<MigrateResult> {
  try {
    return await migrate(options);
  } catch (e) {
    const message = e instanceof ConfigError ? e.message : (e as Error).message;
    options.log(`migration: ${message}; running on the old layout`);
    return { kind: "skipped", reason: message };
  }
}

async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const { globalDir, log } = options;
  const repoName = options.repoName ?? (await repoNameFor(options.repoDir, options.exec));
  const sources = sourcesFor(options, repoName);

  // The second start: a Project lists the repo, so nothing moves.
  const listed = await findProjectForRepo(globalDir, options.repoDir);
  if (listed !== undefined) {
    const left: string[] = [];
    for (const path of [sources.state, sources.vault, sources.agents, sources.thread]) {
      if (await exists(path)) left.push(path);
    }
    if (left.length > 0) {
      log(
        `migration: Project "${listed.name}" lists this repo; old sources are left in ${left.join(", ")} and harnessd ignores them`,
      );
    }
    return { kind: "listed", project: listed };
  }
  if (!(await exists(sources.layer))) {
    return { kind: "skipped", reason: "the repo has no .harnessd/ folder" };
  }

  const repo = await realpath(options.repoDir);
  const name = migrationProjectName(repo);
  if (name === undefined) {
    const reason = `the folder name "${basename(repo)}" gives no valid Project name`;
    log(`migration: ${reason}; running on the old layout`);
    return { kind: "skipped", reason };
  }
  const dir = projectDir(globalDir, name);
  if (await exists(dir)) {
    const reason = `Project "${name}" exists and does not list ${repo}`;
    log(`migration: ${reason}; moving nothing and running on the old layout`);
    return { kind: "skipped", reason };
  }

  // Read and plan before anything is written, so a config error moves nothing.
  const repoText = (await readOptional(sources.config)) ?? "";
  const merged = await loadConfig({ globalDir, workspaceDir: sources.layer });
  const planned = await projectConfig(repo, repoText, merged, sources.agents);

  // Step 1: the backup. A failed backup stops the migration; the old layout runs.
  const backup = join(
    globalDir,
    "backups",
    `${stamp((options.now ?? (() => new Date()))())}-migrate-${name}`,
  );
  const copy =
    options.copy ??
    ((from: string, to: string) =>
      cp(from, to, { recursive: true, errorOnExist: true, force: false }));
  try {
    await mkdir(backup, { recursive: true });
    for (const [from, to] of [
      [sources.state, join(backup, "repo", "state")],
      [sources.vault, join(backup, "repo", "vault")],
      [sources.config, join(backup, "repo", "config.toml")],
      [sources.agents, join(backup, "repo", "agents")],
      [sources.thread, join(backup, "coordinator", basename(sources.thread))],
    ] as const) {
      if (await exists(from)) await copy(from, to);
    }
  } catch (e) {
    const reason = `the backup to ${backup} failed (${(e as Error).message})`;
    log(`migration: ${reason}; moving nothing and running on the old layout`);
    return { kind: "skipped", reason };
  }

  // Steps 2 and 3: build projects/.<name>.tmp and rename it into place, under the add lock.
  const parent = projectsDir(globalDir);
  await mkdir(parent, { recursive: true });
  const project = await withAddLock(parent, LOCK_WAIT_MS, async (): Promise<Project | string> => {
    if (await exists(dir)) return `Project "${name}" exists and does not list ${repo}`;
    const other = await findProjectForRepo(globalDir, repo);
    if (other !== undefined) return `Project "${other.name}" lists ${repo} now`;
    const temp = join(parent, `.${name}.tmp`);
    await rm(temp, { recursive: true, force: true });
    try {
      await mkdir(temp, { recursive: true });
      for (const [from, to] of [
        [sources.state, join(temp, "state")],
        [sources.vault, join(temp, "vault")],
        [sources.agents, join(temp, "agents")],
        [sources.thread, join(temp, "coordinator")],
      ] as const) {
        if (await exists(from)) await cp(from, to, { recursive: true });
        else if (!to.endsWith("agents")) await mkdir(to, { recursive: true });
      }
      await writeFile(join(temp, "config.toml"), planned.text);
      // The new layer must load before it goes live.
      await loadConfig({ globalDir, projectDir: temp, workspaceDir: sources.layer });
      await rename(temp, dir);
    } catch (e) {
      await rm(temp, { recursive: true, force: true });
      throw e;
    }
    return { name, dir, repos: [repo] };
  });
  if (typeof project === "string") {
    log(`migration: ${project}; moving nothing and running on the old layout`);
    return { kind: "skipped", reason: project };
  }

  // Step 4: remove the moved sources. The repo config keeps every comment, [qa] and
  // [merge]; this edit stays a kept local change of the tracked file (D-042).
  for (const path of [sources.state, sources.vault, sources.agents, sources.thread]) {
    await rm(path, { recursive: true, force: true });
  }
  if (planned.repoText !== repoText) await writeAtomic(sources.config, planned.repoText);
  log(`migration: moved this repo into Project "${name}" at ${dir}; backup at ${backup}`);
  return { kind: "migrated", project, backup };
}
