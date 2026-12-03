// `harnessd project add` and `harnessd project list`: Projects without a daemon (D-091).
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  createProject,
  defaultGlobalDir,
  isProjectName,
  listProjects,
  type Project,
} from "@harnessd/daemon";

export const PROJECT_USAGE = `Usage: harnessd project add <name> --repo <path>...
       harnessd project list`;

export const PROJECT_ADD_USAGE = "Usage: harnessd project add <name> --repo <path>...";
export const PROJECT_LIST_USAGE = "Usage: harnessd project list";

export interface ProjectIO {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * The git worktree root that holds `dir`, or undefined when `dir` is not in a git
   * work tree. Defaults to `git rev-parse --show-toplevel`. Tests may replace it.
   */
  gitRoot?: (dir: string) => Promise<string | undefined>;
}

export interface AddArgs {
  name: string;
  repos: string[];
}

/** Parses `project add` arguments; a string is a usage error. */
export function parseAddArgs(args: readonly string[]): AddArgs | string {
  const [name, ...rest] = args;
  if (name === undefined || name.startsWith("-")) return "expected a Project name";
  const repos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg !== "--repo") return `unexpected argument "${arg}"`;
    const path = rest[++i];
    if (path === undefined || path.startsWith("-")) return "--repo: expected a path";
    repos.push(path);
  }
  if (repos.length === 0) return "at least one --repo is required";
  return { name, repos };
}

const execFileAsync = promisify(execFile);

/** The root of the git work tree that holds `dir`, or undefined outside one. */
async function gitRoot(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
    // Strip only git's line end: a folder name may start or end with a space (review R2).
    const root = stdout.replace(/\r?\n$/, "");
    return root === "" ? undefined : root;
  } catch {
    return undefined;
  }
}

function line(project: Project): string {
  return project.repos.length === 0 ? project.name : `${project.name}  ${project.repos.join(" ")}`;
}

async function add(args: readonly string[], io: ProjectIO): Promise<number> {
  const parsed = parseAddArgs(args);
  if (typeof parsed === "string") {
    io.err(`harnessd project add: ${parsed}`);
    io.err(PROJECT_ADD_USAGE);
    return 2;
  }
  if (!isProjectName(parsed.name)) {
    io.err(
      `harnessd project add: invalid Project name "${parsed.name}": use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit`,
    );
    io.err(PROJECT_ADD_USAGE);
    return 2;
  }
  const cwd = io.cwd ?? process.cwd();
  // Store each repo as its canonical worktree root, so a subdirectory or a symlink
  // still matches the daemon's realpath lookup from the repo root (review R2).
  const rootOf = io.gitRoot ?? gitRoot;
  const repos: string[] = [];
  for (const path of parsed.repos) {
    const input = resolve(cwd, path);
    const root = await rootOf(input);
    // The root must exist as git printed it; never fall back to the input path.
    const canonical = root === undefined ? undefined : await realpath(root).catch(() => undefined);
    if (canonical === undefined) {
      io.err(`harnessd project add: ${input} is not a git work tree`);
      return 1;
    }
    if (!repos.includes(canonical)) repos.push(canonical);
  }
  try {
    const project = await createProject({
      globalDir: defaultGlobalDir(io.env),
      name: parsed.name,
      repos,
    });
    io.out(`Created Project "${project.name}" at ${project.dir}`);
    for (const repo of project.repos) io.out(`  ${repo}`);
    return 0;
  } catch (e) {
    io.err(`harnessd project add: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function list(args: readonly string[], io: ProjectIO): Promise<number> {
  if (args.length > 0) {
    io.err(`harnessd project list: unexpected argument "${args[0]}"`);
    io.err(PROJECT_LIST_USAGE);
    return 2;
  }
  try {
    for (const project of await listProjects(defaultGlobalDir(io.env))) io.out(line(project));
    return 0;
  } catch (e) {
    io.err(`harnessd project list: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** Runs `harnessd project`; returns the process exit code. */
export async function runProject(args: readonly string[], io: ProjectIO): Promise<number> {
  const [command = "", ...rest] = args;
  switch (command) {
    case "add":
      return add(rest, io);
    case "list":
      return list(rest, io);
    default:
      io.err(
        command === ""
          ? "harnessd project: expected a command"
          : `harnessd project: unknown command "${command}"`,
      );
      io.err(PROJECT_USAGE);
      return 2;
  }
}
