// The first-start migration (MET-403, D-091): `harnessd run` moves today's repo state,
// coordinator thread, team and vault into a Project named after the repo. It backs up
// first, builds the Project in a temp folder, renames it into place, then removes the
// moved sources. A second start finds the Project that lists the repo and moves nothing.
import {
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Agent, ConfigError, type MergedConfig } from "@harnessd/shared";
import { parse } from "smol-toml";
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
  /** Runs after the Project goes live, before step 4. Tests throw here to act as an exit. */
  afterPublish?: () => Promise<void>;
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
 * The frontmatter of an `agents/<name>.md`, fences included, with LF line ends, or "" when it
 * has none. It splits lines as parseFrontmatter does, so a CRLF file keeps no body bytes.
 */
export function frontmatterHead(md: string): string {
  const lines = md.replace(/^\uFEFF/, "").split(/\r?\n/);
  const fence = /^---\s*$/;
  if (!fence.test(lines[0] ?? "")) return "";
  const end = lines.findIndex((line, i) => i > 0 && fence.test(line));
  return end === -1 ? "" : `${lines.slice(0, end + 1).join("\n")}\n`;
}

/**
 * The Project team: the merged roster of the old global and repo layers, in the roster-copy
 * form (D-091). A Project with agents leaves the global tables out of the team merge, so the
 * copy carries what the global layer gave each agent too: the team stays the same. A field
 * that the moved `agents/<name>.md` sets stays in that file only, else the Project layer would
 * set it twice. The same holds for instructions: one layer takes one instruction source, so
 * when the Markdown file has a body, every block joins that body in merge order (review R1):
 * the blocks from lower layers first, then the repo body. The Project config.toml then has
 * no `instructions` key for that agent.
 */
async function rosterTables(
  merged: MergedConfig,
  agentsDir: string,
): Promise<{ lines: string[]; markdown: Map<string, string> }> {
  const lines: string[] = [];
  /** The new text of each moved `agents/<name>.md` whose body takes the other blocks. */
  const markdown = new Map<string, string>();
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
        const others = agent.instructions.filter((b) => b.source !== mdPath);
        copy = { ...agent, instructions: [] };
        if (others.length > 0) {
          const blocks = [...others.map((b) => b.text.trim()), body.trim()];
          markdown.set(name, `${frontmatterHead(md)}${blocks.join("\n\n")}\n`);
        }
      }
    }
    const table = agentTable(name, copy).filter((line, i) => {
      if (i === 0) return true;
      return !skip.has(line.slice(0, line.indexOf(" = ")).trim());
    });
    lines.push(...table, "");
  }
  return { lines, markdown };
}

/** The Project config.toml: `repos`, the moved settings and the team (MET-403). */
async function projectConfig(
  repo: string,
  repoText: string,
  merged: MergedConfig,
  agentsDir: string,
): Promise<{ text: string; repoText: string; markdown: Map<string, string> }> {
  const removed = removeConfigRoots(repoText, MOVED_ROOTS);
  const lines = [`repos = ${tomlStringArray([repo])}`];
  for (const key of removed.rootKeys) if (COPIED_ROOTS.has(key.root)) lines.push(...key.lines);
  lines.push("");
  const roster = await rosterTables(merged, agentsDir);
  lines.push(...roster.lines);
  for (const table of removed.tables) {
    if (!COPIED_ROOTS.has(table.root)) continue;
    lines.push(...table.lines, "");
  }
  return {
    text: `${lines.join("\n").trimEnd()}\n`,
    repoText: removed.text,
    markdown: roster.markdown,
  };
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

function parseOptional(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    return parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The marker a migration keeps in its backup folder (review R2). */
interface MigrationMarker {
  project: string;
  /** The repo, after realpath. */
  repo: string;
  /**
   * `pending`: the Project is about to go live and the cleanup has not finished.
   * `done`: the moves and the repo config edit finished. `abandoned`: the build failed.
   */
  state: "pending" | "done" | "abandoned";
}

const MARKER = "migration.json";

/**
 * The stamp inside the Project folder: the name of the backup folder whose migration built
 * it. It is written into the temp folder, so the rename publishes it atomically with the
 * moved files (review R1). Only a Project with a matching stamp is that migration's output.
 */
const PROJECT_STAMP = ".migrated-from.json";

/** True when the live Project holds the stamp of this backup folder. */
async function projectFromBackup(projectDir: string, backup: string): Promise<boolean> {
  const text = await readOptional(join(projectDir, PROJECT_STAMP));
  if (text === undefined) return false;
  try {
    return (JSON.parse(text) as { backup?: unknown }).backup === basename(backup);
  } catch {
    return false;
  }
}

async function writeMarker(backup: string, marker: MigrationMarker): Promise<void> {
  await writeAtomic(join(backup, MARKER), `${JSON.stringify(marker, null, 2)}\n`);
}

/** The newest backup folder of this Project and repo that has a marker, if any. */
async function latestMigration(
  globalDir: string,
  project: string,
  repo: string,
): Promise<{ backup: string; marker: MigrationMarker } | undefined> {
  const dir = join(globalDir, "backups");
  const names = (await readdir(dir).catch(() => [] as string[]))
    .filter((n) => n.endsWith(`-migrate-${project}`))
    .sort()
    .reverse();
  for (const name of names) {
    const text = await readOptional(join(dir, name, MARKER));
    if (text === undefined) continue;
    let marker: MigrationMarker;
    try {
      marker = JSON.parse(text) as MigrationMarker;
    } catch {
      continue;
    }
    if (marker.project === project && marker.repo === repo) {
      return { backup: join(dir, name), marker };
    }
  }
  return undefined;
}

/** The moved roots the repo config still holds with the same value as in the backup. */
function movedRootsLeft(repoText: string | undefined, backupText: string | undefined): string[] {
  const repo = parseOptional(repoText);
  const backup = parseOptional(backupText);
  if (repo === undefined || backup === undefined) return [];
  return MOVED_ROOTS.filter(
    (root) => repo[root] !== undefined && isDeepStrictEqual(repo[root], backup[root]),
  );
}

/**
 * Step 4, shared by the first start and a resumed one (review R2): removes the moved
 * sources, then takes out of the repo config.toml each moved root that still equals the
 * backup's value, with the text editor and an atomic write. A root that differs from the
 * backup, or that the backup never had, is a repo override and stays. Then the marker says
 * `done`, so no later start edits the repo config again. Running it twice changes nothing.
 */
async function finishMove(
  sources: Sources,
  backup: string,
  marker: MigrationMarker,
): Promise<string[]> {
  for (const path of [sources.state, sources.vault, sources.agents, sources.thread]) {
    await rm(path, { recursive: true, force: true });
  }
  const text = await readOptional(sources.config);
  const roots = movedRootsLeft(text, await readOptional(join(backup, "repo", "config.toml")));
  if (text !== undefined && roots.length > 0) {
    await writeAtomic(sources.config, removeConfigRoots(text, roots).text);
  }
  await writeMarker(backup, { ...marker, state: "done" });
  return roots;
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
    const real = await realpath(options.repoDir);
    const last = await latestMigration(globalDir, listed.name, real);
    if (last?.marker.state === "pending" && (await projectFromBackup(listed.dir, last.backup))) {
      // An exit came after the Project went live and before step 4 finished: finish it. The
      // stamp proves the live Project holds the moved files, so the sources may go.
      const roots = await finishMove(sources, last.backup, last.marker);
      log(
        `migration: finished the move into Project "${listed.name}"` +
          (roots.length > 0 ? `; took ${roots.join(", ")} out of ${sources.config}` : ""),
      );
      return { kind: "listed", project: listed };
    }
    const left: string[] = [];
    for (const path of [sources.state, sources.vault, sources.agents, sources.thread]) {
      if (await exists(path)) left.push(path);
    }
    if (last !== undefined) {
      // After a finished move, never edit the repo config again: name what still overrides.
      const roots = movedRootsLeft(
        await readOptional(sources.config),
        await readOptional(join(last.backup, "repo", "config.toml")),
      );
      if (roots.length > 0) left.push(`${sources.config} (${roots.join(", ")})`);
    }
    if (left.length > 0) {
      const config = left.some((l) => l.startsWith(sources.config));
      const folders = left.length > (config ? 1 : 0);
      const why = [
        ...(folders ? ["harnessd ignores the folders"] : []),
        ...(config ? ["the config.toml keys still override the Project"] : []),
      ];
      log(
        `migration: Project "${listed.name}" lists this repo; old sources are left in ${left.join(", ")}; ${why.join(", and ")}`,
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

  const marker: MigrationMarker = { project: name, repo, state: "pending" };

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
      for (const [agent, text] of planned.markdown) {
        await writeFile(join(temp, "agents", `${agent}.md`), text);
      }
      // The stamp goes live with the rename, in the same folder (review R1).
      await writeFile(
        join(temp, PROJECT_STAMP),
        `${JSON.stringify({ backup: basename(backup) }, null, 2)}\n`,
      );
      // The new layer must load before it goes live, with the real loader.
      await loadConfig({ globalDir, projectDir: temp, workspaceDir: sources.layer });
      // The marker goes first: a start after an exit past the rename resumes step 4.
      await writeMarker(backup, { ...marker, state: "pending" });
      await rename(temp, dir);
    } catch (e) {
      await rm(temp, { recursive: true, force: true });
      await writeMarker(backup, { ...marker, state: "abandoned" }).catch(() => undefined);
      throw e;
    }
    return { name, dir, repos: [repo] };
  });
  if (typeof project === "string") {
    log(`migration: ${project}; moving nothing and running on the old layout`);
    return { kind: "skipped", reason: project };
  }

  await options.afterPublish?.();

  // Step 4: remove the moved sources. The repo config keeps every comment, [qa] and
  // [merge]; this edit stays a kept local change of the tracked file (D-042).
  await finishMove(sources, backup, marker);
  log(`migration: moved this repo into Project "${name}" at ${dir}; backup at ${backup}`);
  return { kind: "migrated", project, backup };
}
