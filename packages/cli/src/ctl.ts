// `harnessd ctl`: the local API from a shell (MET-307). Every command prints one compact
// JSON object on stdout: the route's body on success, or `{ error, message, ... }` on a
// failure. A usage error exits 2, an API or daemon failure exits 1.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { defaultGlobalDir, findProjectForRepo, isProjectName } from "@harnessd/daemon";
import { isAgentLevel } from "@harnessd/shared";
import { createDaemonClient, DaemonError, PROJECT_ENV, projectPath } from "./daemon-client.ts";

export interface CtlIO {
  out: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof fetch;
  /** The stream `--json -` reads; defaults to process.stdin. */
  stdin?: Readable;
}

export const CTL_USAGE = `Usage: harnessd ctl [--project <name>] <command>

  --project <name>              The Project to act on. Default: $HARNESSD_PROJECT, else
                                the only Project. pause, resume and hold end are global.

Commands:
  board                         The board snapshot
  show <key>                    One issue: description, Done-when, parts, PR and state
  move <key> <state> [--after <key> | --top] [--idempotency-key <key>]
  create --title <text> [--description <text> | --description-file <path>]
         [--milestone <name>] [--priority 0-4] [--state <name>]
         [--idempotency-key <key>]
  edit <key> [--title <text>] [--description <text> | --description-file <path>]
         [--priority 0-4] [--add-label <name>] [--remove-label <name>]
         [--idempotency-key <key>]
  comment <key> (<text> | --file <path>) [--idempotency-key <key>]
  cancel <key> [--idempotency-key <key>]
                                Move the issue to Canceled
  team                          The team: every agent and its keys
  team set <name> [--role <role>] [--harness <id>] [--model <id>]
         [--level junior|senior] [--effort <level>] [--skills a,b]
         [--instructions-file <path>]
  team remove <name>
  role list                     Every role with its kind, skills, instructions and areas
  role set <name> --kind <k> [--skill <s>]... [--area <glob>]...
         [--instructions <text>]
  role remove <name>
  workflow show                 The current workflow version and stages
  workflow set <file|-> [--owner-confirmed]
                                Save a JSON stages list as the next version
  workflow history              Every saved workflow version
  workflow undo [--owner-confirmed]
                                Append the previous version's stages as a new version
  pause [--reason <text>]
  resume
  status                        The loop and the pause flag
  linear survey                 The Linear workspace the Project's key reaches, read only
  linear adopt --json <file|->  Save the Linear mapping the owner confirmed in chat
  question --text <text> [--options "A,B"] [--recommendation <text>]
                                Post a question card in the coordinator chat
  hold end <harness>            End a usage-limit hold: opencode, codex or claude-code`;

const NO_DAEMON = "No harnessd daemon is running. Start it with harnessd run.";

class UsageError extends Error {}

interface Parsed {
  positionals: string[];
  flags: Map<string, string | true | string[]>;
}

/** The flags that take a value; `--top` is the only boolean flag. */
const VALUE_FLAGS = new Set([
  "--after",
  "--idempotency-key",
  "--title",
  "--description",
  "--description-file",
  "--milestone",
  "--priority",
  "--add-label",
  "--remove-label",
  "--state",
  "--file",
  "--reason",
  "--role",
  "--harness",
  "--model",
  "--level",
  "--effort",
  "--skills",
  "--instructions-file",
  "--json",
  "--text",
  "--options",
  "--recommendation",
  "--kind",
  "--skill",
  "--area",
  "--instructions",
]);
const BOOLEAN_FLAGS = new Set(["--top", "--owner-confirmed"]);

function parseArgs(
  args: readonly string[],
  allowed: ReadonlySet<string>,
  repeatable: ReadonlySet<string> = new Set(),
): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string | true | string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      if (!allowed.has(arg)) throw new UsageError(`${arg} is not valid here.`);
      if (flags.has(arg)) throw new UsageError(`${arg} was given twice.`);
      flags.set(arg, true);
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) throw new UsageError(`Unknown option ${arg}.`);
    if (!allowed.has(arg)) throw new UsageError(`${arg} is not valid here.`);
    const value = args[i + 1];
    if (value === undefined) throw new UsageError(`${arg} needs a value.`);
    // An empty value is allowed: `--effort ""` removes the key (MET-343).
    if (value.startsWith("--")) throw new UsageError(`${arg} needs a value.`);
    if (flags.has(arg)) {
      if (!repeatable.has(arg)) throw new UsageError(`${arg} was given twice.`);
      const previous = flags.get(arg);
      const list = Array.isArray(previous) ? previous : [String(previous)];
      flags.set(arg, [...list, value]);
    } else {
      flags.set(arg, repeatable.has(arg) ? [value] : value);
    }
    i += 1;
  }
  return { positionals, flags };
}

/**
 * Takes `--project <name>` out of the arguments, at any place. The flag wins over
 * HARNESSD_PROJECT; an empty variable is unset. A name that fails the D-091 pattern is a
 * usage error (MET-407).
 */
function takeProject(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { project: string | undefined; rest: string[] } {
  const rest: string[] = [];
  let flagged: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg !== "--project") {
      rest.push(arg);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError("--project needs a value.");
    }
    if (flagged !== undefined) throw new UsageError("--project was given twice.");
    flagged = value;
    i += 1;
  }
  const fromEnv = env[PROJECT_ENV];
  const project = flagged ?? (fromEnv === undefined || fromEnv === "" ? undefined : fromEnv);
  if (project !== undefined && !isProjectName(project)) {
    const source = flagged === undefined ? PROJECT_ENV : "--project";
    throw new UsageError(
      `${source} must be a Project name: lower-case letters, digits, ".", "_" or "-", up to 64.`,
    );
  }
  return { project, rest };
}

function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function multiFlag(parsed: Parsed, name: string): string[] | undefined {
  const value = parsed.flags.get(name);
  if (Array.isArray(value)) return value;
  return typeof value === "string" ? [value] : undefined;
}

function idempotencyKey(parsed: Parsed): string {
  return flag(parsed, "--idempotency-key") ?? randomUUID();
}

function one(parsed: Parsed, what: string, count = 1): void {
  if (parsed.positionals.length !== count) {
    throw new UsageError(`Expected ${what}.`);
  }
}

async function readText(io: CtlIO, path: string): Promise<string> {
  return readFile(resolve(io.cwd ?? process.cwd(), path), "utf8");
}

/** Reads all of stdin, for `--json -`. */
async function readStdin(io: CtlIO): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin ?? process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The `--json` body: a file, or `-` for stdin. A parse failure names no value. */
async function readJson(io: CtlIO, path: string): Promise<unknown> {
  const text = path === "-" ? await readStdin(io) : await readText(io, path);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`--json is not valid JSON: ${(error as Error).message}`);
  }
}

/** The Project a linear route acts on: `--project`, else the cwd repo's Project. */
async function linearProject(io: CtlIO, project: string | undefined): Promise<string | undefined> {
  if (project !== undefined) return project;
  const env = io.env ?? process.env;
  return (
    await findProjectForRepo(defaultGlobalDir(env), io.cwd ?? process.cwd()).catch(() => undefined)
  )?.name;
}

export async function runCtl(args: readonly string[], io: CtlIO): Promise<number> {
  const print = (body: unknown): void => io.out(JSON.stringify(body));
  const fail = (error: unknown): number => {
    if (error instanceof UsageError) {
      print({ error: "usage", message: error.message });
      return 2;
    }
    if (error instanceof DaemonError) {
      print({
        error: error.code,
        message: error.message,
        ...(error.status === undefined ? {} : { status: error.status }),
        ...(error.fields === undefined ? {} : { fields: error.fields }),
      });
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    print({ error: "file_error", message });
    return 1;
  };

  try {
    const { project, rest: commandArgs } = takeProject(args, io.env ?? process.env);
    /** A Project route, under the Project's prefix when one is selected. */
    const scoped = (path: string): string => projectPath(project, path);
    const [command = "help", ...rest] = commandArgs;
    const needsDaemon = (body: unknown): number => {
      if (body === undefined) {
        print({ error: "daemon_not_running", message: NO_DAEMON });
        return 1;
      }
      print(body);
      return 0;
    };

    switch (command) {
      case "board": {
        one(parseArgs(rest, new Set()), "no arguments", 0);
        return needsDaemon(await createClient(io).get(scoped("/api/board")));
      }
      case "show": {
        const parsed = parseArgs(rest, new Set());
        one(parsed, "<key>");
        const key = parsed.positionals[0] ?? "";
        return needsDaemon(
          await createClient(io).get(scoped(`/api/issues/${encodeURIComponent(key)}`)),
        );
      }
      case "move": {
        const parsed = parseArgs(rest, new Set(["--after", "--top", "--idempotency-key"]));
        if (parsed.positionals.length !== 2) {
          throw new UsageError("Expected <key> <state>.");
        }
        const [key, state] = parsed.positionals as [string, string];
        if (parsed.flags.has("--top") && parsed.flags.has("--after")) {
          throw new UsageError("Use either --after <key> or --top.");
        }
        const body: Record<string, unknown> = {
          state,
          idempotencyKey: idempotencyKey(parsed),
        };
        if (parsed.flags.has("--top")) body.after = null;
        else if (flag(parsed, "--after") !== undefined) body.after = flag(parsed, "--after");
        return needsDaemon(
          await createClient(io).post(scoped(`/api/issues/${encodeURIComponent(key)}/move`), body),
        );
      }
      case "create": {
        const parsed = parseArgs(
          rest,
          new Set([
            "--title",
            "--description",
            "--description-file",
            "--milestone",
            "--priority",
            "--state",
            "--idempotency-key",
          ]),
        );
        one(parsed, "no positional arguments", 0);
        const title = flag(parsed, "--title");
        if (title === undefined) throw new UsageError("--title is required.");
        if (parsed.flags.has("--description") && parsed.flags.has("--description-file")) {
          throw new UsageError("Use either --description or --description-file.");
        }
        const body: Record<string, unknown> = {
          title,
          idempotencyKey: idempotencyKey(parsed),
        };
        const description = flag(parsed, "--description");
        const file = flag(parsed, "--description-file");
        if (description !== undefined) body.description = description;
        else if (file !== undefined) body.description = await readText(io, file);
        const milestone = flag(parsed, "--milestone");
        if (milestone !== undefined) body.milestone = milestone;
        const state = flag(parsed, "--state");
        if (state !== undefined) body.state = state;
        const priority = flag(parsed, "--priority");
        if (priority !== undefined) {
          if (!/^\d$/.test(priority) || Number(priority) > 4) {
            throw new UsageError("--priority must be an integer from 0 to 4.");
          }
          body.priority = Number(priority);
        }
        return needsDaemon(await createClient(io).post(scoped("/api/issues"), body));
      }
      case "edit": {
        const parsed = parseArgs(
          rest,
          new Set([
            "--title",
            "--description",
            "--description-file",
            "--priority",
            "--add-label",
            "--remove-label",
            "--idempotency-key",
          ]),
        );
        one(parsed, "<key>");
        const key = parsed.positionals[0] ?? "";
        if (parsed.flags.has("--description") && parsed.flags.has("--description-file")) {
          throw new UsageError("Use either --description or --description-file.");
        }
        const body: Record<string, unknown> = { idempotencyKey: idempotencyKey(parsed) };
        const title = flag(parsed, "--title");
        if (title !== undefined) body.title = title;
        const description = flag(parsed, "--description");
        const file = flag(parsed, "--description-file");
        if (description !== undefined) body.description = description;
        else if (file !== undefined) body.description = await readText(io, file);
        const priority = flag(parsed, "--priority");
        if (priority !== undefined) {
          if (!/^\d$/.test(priority) || Number(priority) > 4) {
            throw new UsageError("--priority must be an integer from 0 to 4.");
          }
          body.priority = Number(priority);
        }
        const addLabel = flag(parsed, "--add-label");
        if (addLabel !== undefined) body.addLabel = addLabel;
        const removeLabel = flag(parsed, "--remove-label");
        if (removeLabel !== undefined) body.removeLabel = removeLabel;
        if (
          body.title === undefined &&
          body.description === undefined &&
          body.priority === undefined &&
          body.addLabel === undefined &&
          body.removeLabel === undefined
        ) {
          throw new UsageError(
            "Give --title, --description, --description-file, --priority, --add-label or --remove-label.",
          );
        }
        return needsDaemon(
          await createClient(io).post(scoped(`/api/issues/${encodeURIComponent(key)}/edit`), body),
        );
      }
      case "comment": {
        const parsed = parseArgs(rest, new Set(["--file", "--idempotency-key"]));
        if (parsed.positionals.length < 1) throw new UsageError("Expected <key> and text.");
        const key = parsed.positionals[0] ?? "";
        const file = flag(parsed, "--file");
        const text = parsed.positionals.slice(1);
        if (file !== undefined && text.length > 0) {
          throw new UsageError("Use either text or --file <path>.");
        }
        if (file === undefined && text.length !== 1) {
          throw new UsageError("Expected one text argument or --file <path>.");
        }
        const body = {
          body: file === undefined ? (text[0] ?? "") : await readText(io, file),
          idempotencyKey: idempotencyKey(parsed),
        };
        if (body.body.trim() === "") throw new UsageError("The comment must not be empty.");
        return needsDaemon(
          await createClient(io).post(
            scoped(`/api/issues/${encodeURIComponent(key)}/comment`),
            body,
          ),
        );
      }
      case "cancel": {
        // D-073: a cancel is a move to the team's canceled state, with an idempotency key.
        const parsed = parseArgs(rest, new Set(["--idempotency-key"]));
        one(parsed, "<key>");
        const key = parsed.positionals[0] ?? "";
        return needsDaemon(
          await createClient(io).post(scoped(`/api/issues/${encodeURIComponent(key)}/move`), {
            state: CANCELED_STATE,
            idempotencyKey: idempotencyKey(parsed),
          }),
        );
      }
      case "team":
        return await team(rest, io, print, needsDaemon, scoped);
      case "role":
        return await role(rest, io, print, needsDaemon, scoped);
      case "workflow":
        return await workflow(rest, io, needsDaemon, scoped);
      case "pause": {
        const parsed = parseArgs(rest, new Set(["--reason", "--idempotency-key"]));
        one(parsed, "no positional arguments", 0);
        const reason = flag(parsed, "--reason");
        // The pause route has no idempotency key; ctl accepts the flag for a uniform CLI.
        return needsDaemon(
          await createClient(io).post("/api/pause", reason === undefined ? {} : { reason }),
        );
      }
      case "resume": {
        one(parseArgs(rest, new Set(["--idempotency-key"])), "no arguments", 0);
        return needsDaemon(await createClient(io).post("/api/resume", {}));
      }
      case "hold": {
        // MET-399: `hold end <harness>`. The harness is a path segment; the body is {}.
        const parsed = parseArgs(rest, new Set());
        if (parsed.positionals[0] !== "end") throw new UsageError("Expected hold end <harness>.");
        one(parsed, "hold end <harness>", 2);
        const harness = parsed.positionals[1] ?? "";
        return needsDaemon(
          await createClient(io).post(`/api/harnesses/${encodeURIComponent(harness)}/hold/end`, {}),
        );
      }
      case "question": {
        const parsed = parseArgs(rest, new Set(["--text", "--options", "--recommendation"]));
        one(parsed, "no positional arguments", 0);
        const text = flag(parsed, "--text");
        if (text === undefined || text.trim() === "") throw new UsageError("--text is required.");
        const body: Record<string, unknown> = { question: text };
        const options = flag(parsed, "--options");
        if (options !== undefined) {
          const list = options
            .split(",")
            .map((option) => option.trim())
            .filter((option) => option !== "");
          if (list.length === 0) throw new UsageError("--options needs at least one choice.");
          body.options = list;
        }
        const recommendation = flag(parsed, "--recommendation");
        if (recommendation !== undefined) body.recommendation = recommendation;
        return needsDaemon(await createClient(io).post(scoped("/api/coordinator/questions"), body));
      }
      case "status": {
        one(parseArgs(rest, new Set()), "no arguments", 0);
        const [loop, pause] = await Promise.all([
          createClient(io).get(scoped("/api/loop")),
          createClient(io).get("/api/pause"),
        ]);
        if (loop === undefined || pause === undefined) {
          print({ error: "daemon_not_running", message: NO_DAEMON });
          return 1;
        }
        print({ loop, pause });
        return 0;
      }
      case "linear": {
        const parsed = parseArgs(rest, new Set(["--json"]));
        one(parsed, "linear survey | linear adopt", 1);
        if (parsed.positionals[0] === "survey") {
          if (parsed.flags.has("--json")) throw new UsageError("survey takes no --json.");
          // The route is scoped only: use --project, else the Project this cwd repo belongs to.
          const name = await linearProject(io, project);
          if (name === undefined) {
            print({
              error: "project_required",
              message:
                "No Project runs for this repo. Pass --project <name>, or set HARNESSD_PROJECT.",
            });
            return 1;
          }
          return needsDaemon(
            await createClient(io).get(`/api/projects/${encodeURIComponent(name)}/linear/survey`),
          );
        }
        if (parsed.positionals[0] === "adopt") {
          const json = flag(parsed, "--json");
          if (json === undefined) {
            throw new UsageError("linear adopt needs --json <file|->.");
          }
          const name = await linearProject(io, project);
          if (name === undefined) {
            print({
              error: "project_required",
              message:
                "No Project runs for this repo. Pass --project <name>, or set HARNESSD_PROJECT.",
            });
            return 1;
          }
          const body = await readJson(io, json);
          return needsDaemon(
            await createClient(io).post(
              `/api/projects/${encodeURIComponent(name)}/linear/adopt`,
              body,
            ),
          );
        }
        throw new UsageError(
          `Unknown linear command "${parsed.positionals[0]}". Use linear survey or linear adopt.`,
        );
      }
      default:
        throw new UsageError(`Unknown command "${command}". Run "harnessd ctl help".`);
    }
  } catch (error) {
    return fail(error);
  }
}

/** The workflow state `ctl cancel` moves an issue to: Linear's default canceled state. */
export const CANCELED_STATE = "Canceled";

/** One team member as GET /api/team answers it. */
interface TeamMember {
  name: string;
  role: string;
  kind?: string;
  harness: string;
  model: string;
}

/** The keys a save always sets. The others (effort, skills, instructions) are kept when
 *  a row leaves them out, so only the changed member carries them. */
const rowOf = (a: TeamMember) => ({
  name: a.name,
  role: a.role,
  harness: a.harness,
  model: a.model,
});

/**
 * `ctl team`, `ctl team set` and `ctl team remove` (MET-343). Each reads the team, changes
 * one member, and saves through POST /api/team, the route the Team view uses (D-026). The
 * save carries the revision it read, so a change made in between is not overwritten.
 */
async function team(
  args: readonly string[],
  io: CtlIO,
  print: (body: unknown) => void,
  needsDaemon: (body: unknown) => number,
  scoped: (path: string) => string,
): Promise<number> {
  const [sub, ...rest] = args;
  const client = createClient(io);
  if (sub === undefined) return needsDaemon(await client.get(scoped("/api/team")));
  if (sub !== "set" && sub !== "remove") {
    throw new UsageError(`Unknown team command "${sub}". Use team, team set or team remove.`);
  }
  const parsed = parseArgs(
    rest,
    sub === "remove"
      ? new Set()
      : new Set([
          "--role",
          "--harness",
          "--model",
          "--level",
          "--effort",
          "--skills",
          "--instructions-file",
        ]),
  );
  one(parsed, "<name>");
  const name = parsed.positionals[0] ?? "";
  const level = flag(parsed, "--level");
  if (level !== undefined && !isAgentLevel(level)) {
    throw new UsageError("--level must be junior or senior.");
  }
  // Read the file before the daemon, so a bad path changes nothing.
  const file = flag(parsed, "--instructions-file");
  const instructions = file === undefined ? undefined : await readText(io, file);
  const current = (await client.get(scoped("/api/team"))) as
    | { agents: TeamMember[]; revision: string }
    | undefined;
  if (current === undefined) return needsDaemon(undefined);
  const found = current.agents.find((a) => a.name === name);

  if (sub === "remove") {
    if (found === undefined) {
      print({ error: "not_found", message: `The team has no agent named ${name}.` });
      return 1;
    }
    const coordinators = current.agents.filter((a) => a.kind === "coordinator");
    if (found.kind === "coordinator" && coordinators.length === 1) {
      print({
        error: "refused",
        message: `${name} is the one coordinator. The team needs exactly one coordinator.`,
      });
      return 1;
    }
    const agents = current.agents.filter((a) => a.name !== name).map(rowOf);
    return needsDaemon(
      await client.post(scoped("/api/team"), { agents, revision: current.revision }),
    );
  }

  const role = flag(parsed, "--role") ?? found?.role;
  if (role === undefined) throw new UsageError(`--role is required for a new agent (${name}).`);
  const row: Record<string, unknown> = {
    name,
    role,
    harness: flag(parsed, "--harness") ?? found?.harness ?? "claude-code",
    model: flag(parsed, "--model") ?? found?.model ?? "",
  };
  if (level !== undefined) row.level = level;
  const effort = flag(parsed, "--effort");
  if (effort !== undefined) row.effort = effort;
  const skills = flag(parsed, "--skills");
  if (skills !== undefined) {
    row.skills = skills
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
  }
  if (instructions !== undefined) row.instructions = instructions;
  const agents: Array<Record<string, unknown>> = current.agents.map((a) =>
    a.name === name ? row : rowOf(a),
  );
  if (found === undefined) agents.push(row);
  return needsDaemon(
    await client.post(scoped("/api/team"), { agents, revision: current.revision }),
  );
}

/** One role as GET /api/roles answers it. */
interface RoleMember {
  name: string;
  kind: string;
  skills?: string[];
  instructions?: string;
  areas?: string[];
}

const roleOf = (r: RoleMember) => ({
  name: r.name,
  kind: r.kind,
  ...(r.skills === undefined ? {} : { skills: [...r.skills] }),
  ...(r.instructions === undefined || r.instructions === ""
    ? {}
    : { instructions: r.instructions }),
  ...(r.areas === undefined ? {} : { areas: [...r.areas] }),
});

/**
 * `ctl role list`, `ctl role set` and `ctl role remove` (D-101). Each reads the roles,
 * changes one role and posts the whole list with the revision it read.
 */
async function role(
  args: readonly string[],
  io: CtlIO,
  print: (body: unknown) => void,
  needsDaemon: (body: unknown) => number,
  scoped: (path: string) => string,
): Promise<number> {
  const [sub, ...rest] = args;
  const client = createClient(io);
  if (sub === undefined || sub === "list") {
    parseArgs(rest, new Set());
    return needsDaemon(await client.get(scoped("/api/roles")));
  }
  if (sub !== "set" && sub !== "remove") {
    throw new UsageError(`Unknown role command "${sub}". Use role list, role set or role remove.`);
  }
  const parsed = parseArgs(
    rest,
    sub === "remove" ? new Set() : new Set(["--kind", "--skill", "--area", "--instructions"]),
    new Set(["--skill", "--area"]),
  );
  one(parsed, "<name>");
  const name = parsed.positionals[0] ?? "";
  const current = (await client.get(scoped("/api/roles"))) as
    | { roles: RoleMember[]; revision: string }
    | undefined;
  if (current === undefined) return needsDaemon(undefined);
  const found = current.roles.find((r) => r.name === name);
  if (sub === "remove") {
    if (found === undefined) {
      print({ error: "not_found", message: `The roles have no role named ${name}.` });
      return 1;
    }
    const roles = current.roles.filter((r) => r.name !== name).map(roleOf);
    return needsDaemon(
      await client.post(scoped("/api/roles"), { roles, revision: current.revision }),
    );
  }
  const kind = flag(parsed, "--kind") ?? found?.kind;
  if (kind === undefined) throw new UsageError(`--kind is required for a new role (${name}).`);
  const skills = multiFlag(parsed, "--skill");
  const areas = multiFlag(parsed, "--area");
  const instructions = flag(parsed, "--instructions");
  let row: Record<string, unknown>;
  if (found === undefined) {
    row = { name, kind };
    if (skills !== undefined) row.skills = skills;
    if (areas !== undefined) row.areas = areas;
    if (instructions !== undefined) row.instructions = instructions;
  } else {
    row = {
      name,
      kind,
      skills: skills ?? found.skills ?? [],
      instructions: instructions ?? found.instructions ?? "",
      areas: areas ?? found.areas ?? [],
    };
  }
  const roles: Array<Record<string, unknown>> = current.roles.map((r) =>
    r.name === name ? row : roleOf(r),
  );
  if (found === undefined) roles.push(row);
  return needsDaemon(
    await client.post(scoped("/api/roles"), { roles, revision: current.revision }),
  );
}

/** Reads a JSON stages list from a file or `-` for stdin (MET-1077). */
async function readWorkflowStages(io: CtlIO, path: string): Promise<unknown> {
  const text = path === "-" ? await readStdin(io) : await readText(io, path);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`The workflow stages are not valid JSON: ${(error as Error).message}`);
  }
}

/**
 * `ctl workflow show`, `set <file|->`, `history` and `undo` (D-103, MET-1077). Each command
 * prints one compact JSON object; set and undo read the current version first to send the
 * revision they edited.
 */
async function workflow(
  args: readonly string[],
  io: CtlIO,
  needsDaemon: (body: unknown) => number,
  scoped: (path: string) => string,
): Promise<number> {
  const [rawSub, ...rest] = args;
  const sub = rawSub ?? "show";
  const client = createClient(io);
  if (sub === "show") {
    one(parseArgs(rest, new Set()), "no arguments", 0);
    return needsDaemon(await client.get(scoped("/api/workflow")));
  }
  if (sub === "history") {
    one(parseArgs(rest, new Set()), "no arguments", 0);
    return needsDaemon(await client.get(scoped("/api/workflow/history")));
  }
  if (sub === "set") {
    const parsed = parseArgs(rest, new Set(["--owner-confirmed"]));
    one(parsed, "<file|->");
    const path = parsed.positionals[0] ?? "";
    const stages = await readWorkflowStages(io, path);
    const current = (await client.get(scoped("/api/workflow"))) as
      | { version?: number; revision?: number }
      | undefined;
    if (current === undefined) return needsDaemon(undefined);
    const revision = current.version ?? current.revision;
    if (typeof revision !== "number") {
      throw new Error("GET /api/workflow answered no current version.");
    }
    return needsDaemon(
      await client.post(scoped("/api/workflow"), {
        stages,
        revision,
        ...(parsed.flags.has("--owner-confirmed") ? { ownerConfirmed: true } : {}),
      }),
    );
  }
  if (sub === "undo") {
    const parsed = parseArgs(rest, new Set(["--owner-confirmed"]));
    one(parsed, "no arguments", 0);
    const current = (await client.get(scoped("/api/workflow"))) as
      | { version?: number; revision?: number }
      | undefined;
    if (current === undefined) return needsDaemon(undefined);
    const revision = current.version ?? current.revision;
    if (typeof revision !== "number") {
      throw new Error("GET /api/workflow answered no current version.");
    }
    return needsDaemon(
      await client.post(scoped("/api/workflow/undo"), {
        revision,
        ...(parsed.flags.has("--owner-confirmed") ? { ownerConfirmed: true } : {}),
      }),
    );
  }
  throw new UsageError(
    `Unknown workflow command "${sub}". Use workflow show, set, history or undo.`,
  );
}

/** The ctl help text, shared with the top-level command list. */
export function createClient(io: CtlIO) {
  return createDaemonClient(defaultGlobalDir(io.env), {
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
}
