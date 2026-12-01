// D-083: the kind and label of a tool call, and the headline of a reasoning block. Pure
// helpers each adapter calls, so the UI never reads a harness tool name to pick a row.
import { basename } from "node:path";
import type { TodoItem, ToolKind } from "@harnessd/shared";
import { isRecord } from "./process.ts";

export const LABEL_MAX = 80;
export const HEADLINE_MAX = 60;

export interface ToolClass {
  kind: ToolKind;
  label: string;
  todos?: TodoItem[];
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== "") ?? ""
  );
}

/** `verb` plus `target`, cut so the whole label has at most 80 characters, ending with '…'. */
export function cutLabel(verb: string, target: string): string {
  const label = `${verb}${firstLine(target)}`.trimEnd();
  return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

/** The headline of a reasoning block: its leading bold text, else its first sentence. */
export function headlineOf(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const bold = /^\*\*([^*]+?)\*\*/.exec(trimmed)?.[1]?.trim();
  if (bold !== undefined && bold !== "") return bold;
  const sentence = /^[\s\S]*?[.!?](?=\s|$)/.exec(trimmed)?.[0] ?? firstLine(trimmed);
  const flat = sentence.replace(/\s+/g, " ").trim();
  return flat.length > HEADLINE_MAX ? `${flat.slice(0, HEADLINE_MAX - 1).trimEnd()}…` : flat;
}

const READ_PROGRAMS = new Set(["cat", "head", "tail", "nl", "wc"]);
const SEARCH_PROGRAMS = new Set(["rg", "grep", "find", "fd", "ls", "tree"]);

/** Splits a command at `&&`, `||`, `;`, `|` and newlines that sit outside quotes. */
function splitCommand(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote !== undefined) {
      if (c === "\\" && quote === '"') {
        current += c + (command[++i] ?? "");
        continue;
      }
      if (c === quote) quote = undefined;
      current += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      current += c;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      // `&&`, `||` and a lone `|` or `&` all end a part.
      if ((c === "|" || c === "&") && command[i + 1] === c) i++;
      parts.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/** Words of one command part; a quoted run is one word, without its quotes. */
function words(part: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(part); m !== null; m = re.exec(part)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

/** `/bin/zsh -lc 'cmd'` is `cmd`. */
function unwrap(command: string): string {
  const w = words(command.trim());
  const shell = w[0] === undefined ? "" : basename(w[0]);
  if (["sh", "bash", "zsh"].includes(shell) && w[1] !== undefined && /^-\w*c$/.test(w[1])) {
    return w[2] ?? "";
  }
  return command;
}

type PartClass = "read" | "search" | "run";

function programOf(w: string[]): { program: string; args: string[] } {
  let i = 0;
  while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i] ?? "")) i++;
  return { program: basename(w[i] ?? ""), args: w.slice(i + 1) };
}

function classifyPart(part: string): PartClass {
  const { program, args } = programOf(words(part));
  if (READ_PROGRAMS.has(program)) return "read";
  if (program === "sed" && args.includes("-n")) return "read";
  if (SEARCH_PROGRAMS.has(program)) return "search";
  return "run";
}

function pathArgs(args: string[]): string[] {
  return args.filter((a) => !a.startsWith("-"));
}

/** Sorts a shell command into read, search, ctl or run (D-083). */
export function classifyShell(rawCommand: string): ToolClass {
  const command = unwrap(rawCommand);
  const parts = splitCommand(command);
  const first = parts[0] ?? "";
  const w = words(first);
  if (w[0] === "harnessd" && w[1] === "ctl") {
    return { kind: "ctl", label: cutLabel("", firstLine(command)) };
  }
  const classes = parts.map(classifyPart);
  const run = (): ToolClass => ({ kind: "run", label: cutLabel("Ran ", firstLine(command)) });
  if (parts.length === 0 || classes.length === 0) return run();
  if (parts.length > 1) {
    return classes.every((c) => c === "read") ? readClass(w) : run();
  }
  const { program, args } = programOf(w);
  if (classes[0] === "read") return readClass(w);
  if (classes[0] === "search") {
    const rest = pathArgs(args);
    if (program === "rg" || program === "grep") {
      return { kind: "search", label: cutLabel("Searched ", `"${rest[0] ?? ""}"`) };
    }
    return { kind: "search", label: cutLabel("Listed ", rest[0] ?? ".") };
  }
  return run();
}

function readClass(w: string[]): ToolClass {
  const { args } = programOf(w);
  const file =
    pathArgs(args)
      .filter((a) => !/^\d+(,\d+)?p?$/.test(a))
      .at(-1) ?? "";
  return { kind: "read", label: cutLabel("Read ", file === "" ? "file" : basename(file)) };
}

function str(input: unknown, ...keys: string[]): string {
  if (!isRecord(input)) return "";
  for (const key of keys) {
    const v = input[key];
    if (typeof v === "string" && v !== "") return v;
  }
  return "";
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const TODO_STATUS: Record<string, TodoItem["status"]> = {
  completed: "done",
  done: "done",
  in_progress: "in_progress",
  pending: "pending",
};

/** Plan items from Claude Code TodoWrite or OpenCode todowrite input. */
export function parseTodos(input: unknown): TodoItem[] {
  const list = isRecord(input) && Array.isArray(input.todos) ? input.todos : [];
  const todos: TodoItem[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const text = str(item, "content", "text", "activeForm");
    if (text === "") continue;
    const status = typeof item.status === "string" ? TODO_STATUS[item.status] : undefined;
    todos.push({ text, status: status ?? "pending" });
  }
  return todos;
}

const BUILTIN_OTHER = new Set(["patch", "apply_patch", "skill", "question", "lsp", "invalid"]);

/**
 * The kind and label of one tool call, by the harness's tool name (Claude Code and OpenCode).
 * Case is ignored. `summary` is the old one-line summary, used for an unknown tool.
 */
export function classifyTool(name: string, input: unknown, summary: string): ToolClass {
  const lower = name.toLowerCase();
  const claudeMcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (claudeMcp !== null) {
    return { kind: "mcp", label: cutLabel("Called ", `${claudeMcp[1]}.${claudeMcp[2]}`) };
  }
  switch (lower) {
    case "read":
      return {
        kind: "read",
        label: cutLabel("Read ", basename(str(input, "file_path", "filePath", "path")) || "file"),
      };
    case "grep":
    case "glob":
      return {
        kind: "search",
        label: cutLabel("Searched ", `"${str(input, "pattern", "query")}"`),
      };
    case "list":
    case "ls":
      return {
        kind: "search",
        label: cutLabel("Listed ", str(input, "path", "directory") || "."),
      };
    case "edit":
    case "multiedit":
    case "write":
    case "notebookedit":
      return {
        kind: "edit",
        label: cutLabel("Edited ", basename(str(input, "file_path", "filePath", "path")) || "file"),
      };
    case "bash":
      return classifyShell(str(input, "command"));
    case "websearch":
      return { kind: "web", label: cutLabel("Searched web ", `"${str(input, "query")}"`) };
    case "webfetch":
      return { kind: "web", label: cutLabel("Fetched ", host(str(input, "url"))) };
    case "todowrite":
    case "todoread":
      return { kind: "todo", label: "Updated plan", todos: parseTodos(input) };
    case "task":
    case "agent":
      return {
        kind: "subagent",
        label: cutLabel("Agent ", `"${str(input, "description", "subagent_type", "prompt")}"`),
      };
  }
  const opencodeMcp = /^([^_]+)_(.+)$/.exec(name);
  if (opencodeMcp !== null && !BUILTIN_OTHER.has(lower)) {
    return { kind: "mcp", label: cutLabel("Called ", `${opencodeMcp[1]}.${opencodeMcp[2]}`) };
  }
  return { kind: "other", label: cutLabel("", summary === "" ? name : `${name} ${summary}`) };
}
