// `harnessd ctl`: the local API from a shell (MET-307). Every command prints one compact
// JSON object on stdout: the route's body on success, or `{ error, message, ... }` on a
// failure. A usage error exits 2, an API or daemon failure exits 1.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defaultGlobalDir } from "@harnessd/daemon";
import { createDaemonClient, DaemonError } from "./daemon-client.ts";

export interface CtlIO {
  out: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof fetch;
}

export const CTL_USAGE = `Usage: harnessd ctl <command>

Commands:
  board                         The board snapshot
  show <key>                    One issue: description, Done-when, parts, PR and state
  move <key> <state> [--after <key> | --top] [--idempotency-key <key>]
  create --title <text> [--description <text> | --description-file <path>]
         [--milestone <name>] [--priority 0-4] [--state <name>]
         [--idempotency-key <key>]
  edit <key> [--title <text>] [--description <text> | --description-file <path>]
         [--priority 0-4] [--idempotency-key <key>]
  comment <key> (<text> | --file <path>) [--idempotency-key <key>]
  pause [--reason <text>]
  resume
  status                        The loop and the pause flag`;

const NO_DAEMON = "No harnessd daemon is running. Start it with harnessd run.";

class UsageError extends Error {}

interface Parsed {
  positionals: string[];
  flags: Map<string, string | true>;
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
  "--state",
  "--file",
  "--reason",
]);
const BOOLEAN_FLAGS = new Set(["--top"]);

function parseArgs(args: readonly string[], allowed: ReadonlySet<string>): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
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
    if (value.startsWith("--")) throw new UsageError(`${arg} needs a value.`);
    if (flags.has(arg)) throw new UsageError(`${arg} was given twice.`);
    flags.set(arg, value);
    i += 1;
  }
  return { positionals, flags };
}

function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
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
    const [command = "help", ...rest] = args;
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
        return needsDaemon(await createClient(io).get("/api/board"));
      }
      case "show": {
        const parsed = parseArgs(rest, new Set());
        one(parsed, "<key>");
        const key = parsed.positionals[0] ?? "";
        return needsDaemon(await createClient(io).get(`/api/issues/${encodeURIComponent(key)}`));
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
          await createClient(io).post(`/api/issues/${encodeURIComponent(key)}/move`, body),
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
        return needsDaemon(await createClient(io).post("/api/issues", body));
      }
      case "edit": {
        const parsed = parseArgs(
          rest,
          new Set([
            "--title",
            "--description",
            "--description-file",
            "--priority",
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
        if (
          body.title === undefined &&
          body.description === undefined &&
          body.priority === undefined
        ) {
          throw new UsageError("Give --title, --description, --description-file or --priority.");
        }
        return needsDaemon(
          await createClient(io).post(`/api/issues/${encodeURIComponent(key)}/edit`, body),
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
          await createClient(io).post(`/api/issues/${encodeURIComponent(key)}/comment`, body),
        );
      }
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
      case "status": {
        one(parseArgs(rest, new Set()), "no arguments", 0);
        const [loop, pause] = await Promise.all([
          createClient(io).get("/api/loop"),
          createClient(io).get("/api/pause"),
        ]);
        if (loop === undefined || pause === undefined) {
          print({ error: "daemon_not_running", message: NO_DAEMON });
          return 1;
        }
        print({ loop, pause });
        return 0;
      }
      default:
        throw new UsageError(`Unknown command "${command}". Run "harnessd ctl help".`);
    }
  } catch (error) {
    return fail(error);
  }
}

/** The ctl help text, shared with the top-level command list. */
export function createClient(io: CtlIO) {
  return createDaemonClient(defaultGlobalDir(io.env), {
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
}
