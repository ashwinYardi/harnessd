// `harnessd project add`, `project list` and `project connect-linear`: Projects without a
// daemon, and one Project's Linear key through the running daemon (D-091, MET-460).
import { execFile } from "node:child_process";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import {
  addProject,
  defaultGlobalDir,
  invalidNameMessage,
  isProjectName,
  listProjects,
  type Project,
  ProjectAddError,
} from "@harnessd/daemon";
import { createDaemonClient, DaemonError } from "./daemon-client.ts";

const execFileAsync = promisify(execFile);

/** Runs one command and returns its stdout, for `op read`. */
async function execStdout(command: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(command, [...args]);
  return stdout;
}

export const PROJECT_USAGE = `Usage: harnessd project add <name> --repo <path>...
       harnessd project list
       harnessd project connect-linear <name> (--key-stdin | --key-ref op://...|env:NAME)`;

export const PROJECT_ADD_USAGE = "Usage: harnessd project add <name> --repo <path>...";
export const PROJECT_LIST_USAGE = "Usage: harnessd project list";
export const PROJECT_CONNECT_USAGE =
  "Usage: harnessd project connect-linear <name> (--key-stdin | --key-ref op://...|env:NAME)";

export interface ProjectIO {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** `connect-linear --key-stdin` reads this; defaults to process.stdin. */
  stdin?: Readable;
  /** The daemon client's fetch; defaults to the global fetch. */
  fetch?: typeof fetch;
  /**
   * Runs `op read <reference>`. Defaults to the real 1Password CLI. Tests may replace it.
   */
  exec?: (command: string, args: readonly string[]) => Promise<string>;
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

/** How a Project takes its Linear key: stdin, or a 1Password or env reference. */
export type ConnectKeySource = { stdin: true } | { ref: string };

export interface ConnectArgs {
  name: string;
  key: ConnectKeySource;
}

/** Parses `project connect-linear` arguments; a string is a usage error. */
export function parseConnectArgs(args: readonly string[]): ConnectArgs | string {
  const [name, ...rest] = args;
  if (name === undefined || name.startsWith("-")) return "expected a Project name";
  let stdin = false;
  let ref: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "--key-stdin") {
      if (stdin) return "--key-stdin was given twice";
      stdin = true;
      continue;
    }
    if (arg === "--key-ref") {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) return "--key-ref: expected a reference";
      if (ref !== undefined) return "--key-ref was given twice";
      ref = value;
      continue;
    }
    return `unexpected argument "${arg}"`;
  }
  if (stdin && ref !== undefined) return "use either --key-stdin or --key-ref";
  if (!stdin && ref === undefined) return "give --key-stdin or --key-ref";
  return { name, key: stdin ? { stdin: true } : { ref: ref as string } };
}

async function readStdin(io: ProjectIO): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin ?? process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The key for `--key-ref`: `env:NAME` from the environment, `op://...` through `op read`.
 * The reference is printed in an error; the value never is.
 */
async function resolveKeyRef(ref: string, io: ProjectIO): Promise<string> {
  const env = io.env ?? process.env;
  if (ref.startsWith("env:")) {
    const name = ref.slice("env:".length);
    const value = env[name]?.trim();
    if (value === undefined || value === "") throw new Error(`${ref} is not set`);
    return value;
  }
  if (ref.startsWith("op://")) {
    const run = io.exec ?? execStdout;
    const output = await run("op", ["read", ref]);
    const value = output.trim();
    if (value === "") throw new Error(`op read ${ref} returned nothing`);
    return value;
  }
  throw new Error("--key-ref takes op://... or env:NAME");
}

async function connectLinear(args: readonly string[], io: ProjectIO): Promise<number> {
  const parsed = parseConnectArgs(args);
  if (typeof parsed === "string") {
    io.err(`harnessd project connect-linear: ${parsed}`);
    io.err(PROJECT_CONNECT_USAGE);
    return 2;
  }
  if (!isProjectName(parsed.name)) {
    io.err(`harnessd project connect-linear: ${invalidNameMessage(parsed.name)}`);
    io.err(PROJECT_CONNECT_USAGE);
    return 2;
  }
  let key: string;
  try {
    key = (
      "stdin" in parsed.key ? await readStdin(io) : await resolveKeyRef(parsed.key.ref, io)
    ).trim();
  } catch (error) {
    io.err(
      `harnessd project connect-linear: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  if (key === "") {
    io.err("harnessd project connect-linear: the key is empty");
    return 1;
  }
  // The Project route saves the key; the daemon posts the notice and starts the survey turn.
  try {
    const answer = await createDaemonClient(
      defaultGlobalDir(io.env),
      io.fetch === undefined ? {} : { fetch: io.fetch },
    ).post(`/api/projects/${encodeURIComponent(parsed.name)}/secrets/linear.api_key`, {
      value: key,
    });
    if (answer === undefined) {
      io.err("harnessd project connect-linear: start harnessd run first");
      return 1;
    }
    io.out(
      `Connected Project "${parsed.name}" to Linear. The coordinator will propose the mapping in chat.`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof DaemonError ? error.message : String(error);
    io.err(`harnessd project connect-linear: ${message}`);
    return 1;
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
    case "connect-linear":
      return connectLinear(rest, io);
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
