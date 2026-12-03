// A minimal MCP server over stdio, hand-rolled (no SDK, D-002): newline-delimited
// JSON-RPC 2.0 with initialize, notifications/initialized, ping, tools/list and tools/call.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isRecord, VERSION } from "@harnessd/shared";
import {
  type FrontmatterValue,
  readNote,
  searchNotes,
  VaultError,
  type VaultScope,
  type Vaults,
  writeNote,
} from "./vault.ts";

export const MEMORY_SERVER_NAME = "harnessd-memory";

/** Newest first. A client asking for one of these gets it back; anything else gets the first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Id = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: Id;
  result?: unknown;
  error?: { code: number; message: string };
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const scopeSchema = {
  type: "string",
  enum: ["project", "global", "workspace"],
  default: "project",
  description:
    "project: this Project's vault (~/.harnessd/projects/<name>/vault, or the repo's .harnessd/vault when no Project lists it). global: ~/.harnessd/vault, shared by every repo. workspace: an alias of project.",
};

export const MEMORY_TOOLS = [
  {
    name: "search_notes",
    description:
      "Search memory notes by title and text (case-insensitive). Returns the best matches with snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words or a phrase to look for." },
        scope: scopeSchema,
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_note",
    description: "Read one memory note, frontmatter included.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path, such as decisions/MET-7-sync. .md is optional.",
        },
        scope: scopeSchema,
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_note",
    description:
      "Create or overwrite a memory note at <path>.md (Obsidian-compatible markdown), with optional YAML frontmatter.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path, such as notes/build. .md is optional.",
        },
        content: { type: "string", description: "Markdown body." },
        frontmatter: {
          type: "object",
          description: "Optional YAML frontmatter: string, number, boolean or string-list values.",
          additionalProperties: {
            anyOf: [
              { type: "string" },
              { type: "number" },
              { type: "boolean" },
              { type: "array", items: { type: "string" } },
            ],
          },
        },
        scope: scopeSchema,
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
];

class ParamsError extends Error {}

type Args = Record<string, unknown>;

/** The scope a call names: `project` by default; `workspace` is its alias (D-091). */
function scopeOf(args: Args): string {
  return (args.scope as string | undefined) ?? "project";
}

function vaultFor(vaults: Vaults, args: Args): string {
  const scope = args.scope ?? "project";
  if (scope !== "global" && scope !== "project" && scope !== "workspace") {
    throw new VaultError(
      `scope must be "project", "global" or "workspace", got ${JSON.stringify(scope)}`,
    );
  }
  const key: VaultScope = scope === "global" ? "global" : "workspace";
  const dir = vaults[key];
  if (dir === undefined) {
    throw new VaultError(
      'no project vault: start the server inside a repo with .harnessd/, or use scope "global"',
    );
  }
  return dir;
}

function stringArg(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new VaultError(`${key} must be a string`);
  return value;
}

async function callTool(vaults: Vaults, name: string, args: Args): Promise<unknown> {
  switch (name) {
    case "search_notes": {
      const limit = args.limit ?? 10;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new VaultError("limit must be an integer from 1 to 50");
      }
      const scope = scopeOf(args);
      const results = await searchNotes(vaultFor(vaults, args), stringArg(args, "query"), limit);
      return { scope, results };
    }
    case "read_note":
      return {
        scope: scopeOf(args),
        ...(await readNote(vaultFor(vaults, args), stringArg(args, "path"))),
      };
    case "write_note": {
      const fm = args.frontmatter;
      if (fm !== undefined && (typeof fm !== "object" || fm === null || Array.isArray(fm))) {
        throw new VaultError("frontmatter must be an object");
      }
      const path = await writeNote(
        vaultFor(vaults, args),
        stringArg(args, "path"),
        stringArg(args, "content"),
        fm as Record<string, FrontmatterValue> | undefined,
      );
      return { scope: scopeOf(args), path, written: true };
    }
    default:
      throw new ParamsError(`unknown tool ${JSON.stringify(name)}`);
  }
}

/**
 * Handles one decoded JSON-RPC message. Returns the response, or undefined for
 * notifications. Tool failures (bad path, missing note) come back as
 * `isError: true` results, as MCP asks, so the model can read and recover.
 */
export async function handleMessage(
  vaults: Vaults,
  message: unknown,
): Promise<JsonRpcResponse | undefined> {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id =
      isRecord(message) && (typeof message.id === "string" || typeof message.id === "number")
        ? message.id
        : null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: INVALID_REQUEST, message: "invalid JSON-RPC 2.0 request" },
    };
  }
  if (!("id" in message)) return undefined; // notification: initialized, cancelled, ...
  const id = message.id as Id;
  const params = isRecord(message.params) ? message.params : {};
  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, msg: string): JsonRpcResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code, message: msg },
  });

  switch (message.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : PROTOCOL_VERSIONS[0];
      return ok({
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: MEMORY_SERVER_NAME, version: VERSION },
        instructions:
          "Long-term memory as markdown notes. Search before deciding; write down decisions and facts worth keeping.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: MEMORY_TOOLS });
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string") return fail(INVALID_PARAMS, "tools/call needs a tool name");
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        const result = await callTool(vaults, name, args);
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (e) {
        if (e instanceof ParamsError) return fail(INVALID_PARAMS, e.message);
        if (e instanceof VaultError)
          return ok({ content: [{ type: "text", text: e.message }], isError: true });
        return fail(INTERNAL_ERROR, (e as Error).message);
      }
    }
    default:
      return fail(METHOD_NOT_FOUND, `method not found: ${message.method}`);
  }
}

export interface ServeOptions {
  vaults: Vaults;
  input: Readable;
  output: Writable;
}

/** Serves MCP over newline-delimited JSON until `input` ends. Responses keep request order. */
export async function serveMemory(options: ServeOptions): Promise<void> {
  const lines = createInterface({ input: options.input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    let message: unknown;
    let response: JsonRpcResponse | undefined;
    try {
      message = JSON.parse(line);
    } catch {
      response = { jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "parse error" } };
    }
    if (response === undefined) {
      try {
        response = await handleMessage(options.vaults, message);
      } catch (e) {
        const id = isRecord(message) && "id" in message ? (message.id as Id) : null;
        const error = { code: INTERNAL_ERROR, message: (e as Error).message };
        response = { jsonrpc: "2.0", id, error };
      }
    }
    if (response !== undefined) options.output.write(`${JSON.stringify(response)}\n`);
  }
}
