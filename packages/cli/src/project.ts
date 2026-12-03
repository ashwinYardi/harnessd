// `harnessd project add` and `harnessd project list`: Projects without a daemon (D-091).
import {
  addProject,
  defaultGlobalDir,
  invalidNameMessage,
  isProjectName,
  listProjects,
  type Project,
  ProjectAddError,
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
    io.err(`harnessd project add: ${invalidNameMessage(parsed.name)}`);
    io.err(PROJECT_ADD_USAGE);
    return 2;
  }
  // One add for the CLI and POST /api/projects (MET-409): name, git root, lock, rename, roster.
  try {
    const project = await addProject({
      globalDir: defaultGlobalDir(io.env),
      name: parsed.name,
      repos: parsed.repos,
      cwd: io.cwd ?? process.cwd(),
      ...(io.gitRoot === undefined ? {} : { gitRoot: io.gitRoot }),
    });
    io.out(`Created Project "${project.name}" at ${project.dir}`);
    for (const repo of project.repos) io.out(`  ${repo}`);
    return 0;
  } catch (e) {
    if (e instanceof ProjectAddError && e.code === "invalid_name") {
      io.err(`harnessd project add: ${e.message}`);
      io.err(PROJECT_ADD_USAGE);
      return 2;
    }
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
