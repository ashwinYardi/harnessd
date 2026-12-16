// The Grok Build CLI adapter: `grok -p --output-format streaming-json` in the worktree
// (D-108). Grok's interactions go through its CLI only (D-002); no vendor SDK and no ACP.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type AdapterEvent,
  type AdapterRun,
  cutToolResult,
  emptyTokenUsage,
  GROK_EFFORTS,
  type HarnessAdapter,
  type HarnessCapabilities,
  kindOf,
  type RunFailureReason,
  type Task,
  type TokenUsage,
  type ToolCallStatus,
} from "@harnessd/shared";
import {
  count,
  isRecord,
  type LineParser,
  oneLine,
  type ParsedOutcome,
  startProcessRun,
} from "./process.ts";
import { classifyShell, classifyTool, headlineOf, type ToolClass } from "./tool-kind.ts";

export interface GrokOptions {
  /** Path to the `grok` binary. Defaults to $HARNESSD_GROK_BIN, then `grok` on PATH. */
  bin?: string;
  /** Model used when the task sets none. */
  model?: string;
  /** The owner's Grok home whose auth files are linked into each run. Default $GROK_HOME then ~/.grok. */
  home?: string;
  /** A daemon-owned sessions folder linked into each run's temp home so `--resume` works. */
  sessionsDir?: string;
  /** Time between SIGTERM and SIGKILL when the run is killed. Default 5000. */
  killGraceMs?: number;
  /** Extra environment for the child, merged over process.env. */
  env?: Record<string, string>;
}

/** MET-279: how the Team view lists Grok's models: the CLI's own `models` command. */
export const GROK_MODELS = ["models"] as const;

/** What Grok Build can do, as the Team view reads it. */
export const GROK_CAPABILITIES: HarnessCapabilities = {
  resume: true,
  interrupt: false,
  readOnly: true,
  streamingDeltas: true,
  models: { kind: "cli", argv: GROK_MODELS },
  effort: [...GROK_EFFORTS],
};

/** Files of the owner's Grok home that carry sign-in; linked, never copied, into a temp home. */
const AUTH_FILES = ["auth.json", "auth-xai-subscription-token.json", "mcp_credentials.json"];

/**
 * The isolation environment for one run: a private GROK_HOME, the autoupdater off, and the
 * Claude/Cursor compatibility scanners off so the owner's files never load. Project
 * `.agents/skills` still loads natively.
 */
export function grokIsolationEnv(home: string): Record<string, string> {
  return {
    GROK_HOME: home,
    GROK_DISABLE_AUTOUPDATER: "1",
    GROK_CLAUDE_SKILLS_ENABLED: "0",
    GROK_CLAUDE_RULES_ENABLED: "0",
    GROK_CLAUDE_AGENTS_ENABLED: "0",
    GROK_CLAUDE_MCPS_ENABLED: "0",
    GROK_CLAUDE_HOOKS_ENABLED: "0",
    GROK_CURSOR_SKILLS_ENABLED: "0",
    GROK_CURSOR_RULES_ENABLED: "0",
    GROK_CURSOR_AGENTS_ENABLED: "0",
    GROK_CURSOR_MCPS_ENABLED: "0",
    GROK_CURSOR_HOOKS_ENABLED: "0",
  };
}

const FULL_RULES = [
  "--permission-mode",
  "dontAsk",
  "--allow",
  "Bash",
  "--allow",
  "Edit",
  "--allow",
  "Read",
  "--allow",
  "Grep",
  "--allow",
  "MCPTool",
  "--allow",
  "WebFetch",
  "--allow",
  "WebSearch",
  "--allow",
  "Task",
];

/** Read-only rules. MET-223/D-059: only a reviewer may start sub-agents. */
function readOnlyRules(reviewer: boolean): string[] {
  return [
    "--permission-mode",
    "dontAsk",
    "--allow",
    "Read",
    "--allow",
    "Grep",
    "--allow",
    "MCPTool(harnessd-memory__*)",
    ...(reviewer ? ["--allow", "Task"] : []),
    "--deny",
    "Bash",
    "--deny",
    "Edit",
    "--deny",
    "WebFetch",
    "--deny",
    "WebSearch",
    ...(reviewer ? [] : ["--deny", "Task"]),
    "--deny",
    "MCPTool(harnessd-memory__write_note)",
  ];
}

/**
 * Builds the argv for `grok -p --output-format streaming-json`. `--permission-mode dontAsk`
 * plus explicit allow rules gives a full builder run without prompts; a readOnly loop run
 * keeps read rules and denies every write, shell, web and subagent tool. The prompt goes
 * after `--` so a leading dash is never read as a flag.
 */
export function grokArgs(task: Task, options: GrokOptions = {}): string[] {
  const readOnly = (task.readOnly === true || task.roleKind === "advisor") && task.chat !== true;
  const kind = task.roleKind ?? kindOf(task.role);
  const args = [
    "-p",
    "--output-format",
    "streaming-json",
    "--no-auto-update",
    "--trust",
    ...(readOnly ? readOnlyRules(kind === "reviewer") : FULL_RULES),
  ];
  const model = task.model ?? options.model;
  if (model) args.push("--model", model);
  if (task.effort) args.push("--reasoning-effort", task.effort);
  if (task.resumeSessionId !== undefined) args.push("--resume", task.resumeSessionId);
  args.push("--", task.prompt);
  return args;
}

function ownerHome(options: GrokOptions): string {
  return options.home ?? process.env.GROK_HOME?.trim() ?? join(homedir(), ".grok");
}

/** Creates the private GROK_HOME for one run and links the owner's sign-in into it. */
function prepareHome(options: GrokOptions): string {
  const home = mkdtempSync(join(tmpdir(), "harnessd-grok-home-"));
  const source = ownerHome(options);
  for (const file of AUTH_FILES) {
    const from = join(source, file);
    if (!existsSync(from)) continue;
    try {
      symlinkSync(from, join(home, file));
    } catch {
      // A home without the link still starts; the CLI reports its own sign-in error.
    }
  }
  if (options.sessionsDir !== undefined) {
    try {
      mkdirSync(options.sessionsDir, { recursive: true, mode: 0o700 });
      symlinkSync(options.sessionsDir, join(home, "sessions"));
    } catch {
      // A run without the shared sessions folder still works; resume is per-run only.
    }
  }
  return home;
}

export function createGrokAdapter(options: GrokOptions = {}): HarnessAdapter {
  return {
    id: "grok",
    canResume: true,
    capabilities: GROK_CAPABILITIES,
    start: (task, worktree) => {
      const home = prepareHome(options);
      const run: AdapterRun = startProcessRun({
        task,
        worktree,
        bin: options.bin ?? process.env.HARNESSD_GROK_BIN ?? "grok",
        argv: grokArgs(task, options),
        parser: (emit) => new GrokJsonParser(emit),
        ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
        ...(task.maxTurns === undefined ? {} : { maxTurns: task.maxTurns }),
        env: {
          ...options.env,
          ...grokIsolationEnv(home),
          PWD: worktree,
        },
      });
      void run.result.finally(() => rmSync(home, { recursive: true, force: true }));
      return run;
    },
  };
}

const USAGE_LIMIT =
  /usage[ _-]?limit|quota|insufficient[ _-]?(?:credits?|balance|funds)|\b402\b|payment required/i;
const RATE_LIMIT =
  /\brate[ _-]?limit(?:ed\b|_error\b|_exceeded\b|\s+(?:reached|exceeded|hit)\b)|(?:HTTP|status)\s*429\b|\b429 Too Many Requests\b|\b429\b/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|not (?:logged|signed) in|grok login|invalid[ _-]?(?:api[ _-]?)?key|missing[ _-]?api[ _-]?key|api[ _-]?key|authenticat|token (?:has )?expired/i;

/** Sorts a failure message into a reason the human fixes outside the run. */
export function grokFailureReason(message: string): RunFailureReason | undefined {
  if (USAGE_LIMIT.test(message) || RATE_LIMIT.test(message)) return "usage_limit";
  if (AUTH.test(message)) return "auth";
  return undefined;
}

const REASON_PREFIX: Record<RunFailureReason, string> = {
  usage_limit: "usage limit reached",
  auth: "not signed in",
  stalled: "stalled",
  turn_cap: "turn cap",
};

const UNIT_MS = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/** The reset time a limit message gives: "resets in N hours", or "resets at <date>". */
function resetFromMessage(message: string, now: number): string | undefined {
  const relative = /\b(?:try again|resets?) in (\d+) (second|minute|hour|day)s?\b/i.exec(message);
  if (relative?.[2] !== undefined) {
    const unit = relative[2].toLowerCase() as keyof typeof UNIT_MS;
    return new Date(now + Number(relative[1]) * UNIT_MS[unit]).toISOString();
  }
  const absolute =
    /\b(?:try again|resets?) at ([0-9]{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:\s*(?:Z|UTC|[+-]\d\d:?\d\d))?)?)[.]?(?:\s|$)/i.exec(
      message,
    )?.[1];
  if (absolute === undefined) return undefined;
  const normalized = absolute.replace(/ (\d\d:\d\d)/, "T$1").replace(/\s+UTC$/i, "Z");
  const reset = Date.parse(normalized);
  return Number.isFinite(reset) ? new Date(reset).toISOString() : undefined;
}

interface ToolState {
  name: string;
  summary: string;
  input: unknown;
  meta: ToolClass;
}

/** Turns `grok -p --output-format streaming-json` lines into adapter events and run totals. */
class GrokJsonParser implements LineParser {
  #emit: (event: AdapterEvent) => void;
  #sessionId: string | undefined;
  #finalText: string | undefined;
  #tokens = emptyTokenUsage();
  #sawUsage = false;
  #cost: number | undefined;
  #sawEnd = false;
  #failure: string | undefined;
  #lastStderr: string | undefined;
  #turns = 0;
  #reportedTurns = 0;
  #completed = new Set<string>();
  #calls = new Map<string, ToolState>();
  #fallbackTools = 0;
  #reasoningSeq = 0;
  #thoughtId: string | undefined;
  #thoughtChunks: string[] = [];
  #textChunks: string[] = [];

  constructor(emit: (event: AdapterEvent) => void) {
    this.#emit = emit;
  }

  line(raw: string): void {
    const line = raw.trim();
    if (line === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.#flushBlocks();
      this.#raw(raw);
      return;
    }
    if (!isRecord(value) || !this.#event(value)) {
      this.#flushBlocks();
      this.#raw(raw);
    }
  }

  stderr(line: string): void {
    const message = stripVTControlCharacters(line).trim();
    if (message !== "") this.#lastStderr = message;
  }

  turnCount(): number {
    return this.#turns;
  }

  outcome(exitCode: number | null): ParsedOutcome {
    this.#flushBlocks();
    const ok = this.#sawEnd && this.#failure === undefined;
    const out: ParsedOutcome = { ok, tokens: { ...this.#tokens } };
    if (!this.#sawUsage) out.usageUnknown = true;
    const turns = this.#reportedTurns > 0 ? this.#reportedTurns : this.#turns;
    if (turns > 0) out.turns = turns;
    if (this.#cost !== undefined) out.costUsd = this.#cost;
    if (this.#sessionId !== undefined) out.sessionId = this.#sessionId;
    if (this.#finalText !== undefined) out.finalText = this.#finalText;
    let message = this.#failure;
    if (message === undefined && (!ok || exitCode !== 0)) {
      message = this.#lastStderr;
    }
    if (message === undefined) {
      if (!ok && exitCode === 0) out.error = "no end event";
      return out;
    }
    const reason = grokFailureReason(message);
    if (reason === undefined) {
      out.error = message;
      return out;
    }
    out.reason = reason;
    out.error = `${REASON_PREFIX[reason]}: ${message}`;
    if (reason === "usage_limit") {
      out.limited = true;
      out.limitMessage = message;
      const resetAt = resetFromMessage(message, Date.now());
      if (resetAt !== undefined) out.resetAt = resetAt;
    }
    return out;
  }

  /** Handles one event; false means it is unknown and goes to the log as raw. */
  #event(value: Record<string, unknown>): boolean {
    if (typeof value.sessionId === "string" && value.sessionId !== "") {
      this.#sessionId = value.sessionId;
    }
    switch (value.type) {
      case "thought": {
        const data = typeof value.data === "string" ? value.data : "";
        if (data === "") return true;
        this.#flushText();
        if (this.#thoughtId === undefined) {
          this.#thoughtId = `grok-reasoning-${++this.#reasoningSeq}`;
        }
        this.#thoughtChunks.push(data);
        this.#emit({ type: "reasoning_delta", id: this.#thoughtId, text: data });
        return true;
      }
      case "text": {
        const data = typeof value.data === "string" ? value.data : "";
        if (data === "") return true;
        this.#flushThought();
        this.#textChunks.push(data);
        this.#emit({ type: "text_delta", text: data });
        return true;
      }
      case "tool_call":
        this.#flushBlocks();
        this.#toolCall(value);
        return true;
      case "tool_call_update":
        this.#flushBlocks();
        this.#toolUpdate(value);
        return true;
      case "usage":
        this.#flushBlocks();
        this.#readUsage(value.usage);
        this.#sawUsage = true;
        this.#emit({ type: "usage", tokens: { ...this.#tokens } });
        return true;
      case "end":
        this.#flushBlocks();
        this.#end(value);
        return true;
      case "error":
        this.#flushBlocks();
        this.#error(value);
        return true;
      default:
        // plan, available_commands, max_turns_reached, auto_compact_* and future types.
        return false;
    }
  }

  #flushThought(): void {
    const id = this.#thoughtId;
    const text = this.#thoughtChunks.join("");
    this.#thoughtId = undefined;
    this.#thoughtChunks = [];
    if (id === undefined || text.trim() === "") return;
    const headline = headlineOf(text);
    this.#emit({
      type: "reasoning",
      id,
      text,
      ...(headline === undefined ? {} : { headline }),
    });
  }

  #flushText(): void {
    const text = this.#textChunks.join("");
    this.#textChunks = [];
    if (text === "") return;
    this.#finalText = text;
    this.#emit({ type: "text", text });
  }

  #flushBlocks(): void {
    this.#flushThought();
    this.#flushText();
  }

  #toolCall(value: Record<string, unknown>): void {
    const given = stringOf(value.toolCallId);
    const id = given ?? `grok-tool-${++this.#fallbackTools}`;
    const name = stringOf(value.toolName) ?? stringOf(value.title) ?? "tool";
    const input = value.rawInput ?? {};
    const summary = inputSummary(input) || stringOf(value.title) || "";
    const meta = grokToolClass(name, value.kind, input, summary);
    const status = toolStatus(value.status, "running");
    this.#calls.set(id, { name, summary, input, meta });
    if (status === "done" || status === "error") this.#completedTool(id);
    const result = resultOf(value);
    this.#emit({
      type: "tool",
      id,
      name,
      summary: oneLine(summary),
      input,
      status,
      kind: meta.kind,
      label: meta.label,
      ...(meta.todos === undefined ? {} : { todos: meta.todos }),
      ...(result === undefined ? {} : { result }),
    });
  }

  #toolUpdate(value: Record<string, unknown>): void {
    const given = stringOf(value.toolCallId);
    const id = given ?? `grok-tool-${++this.#fallbackTools}`;
    const previous = this.#calls.get(id);
    const name = previous?.name ?? stringOf(value.toolName) ?? "tool";
    const input = previous?.input ?? value.rawInput ?? {};
    const summary = previous?.summary ?? inputSummary(input);
    const meta = previous?.meta ?? grokToolClass(name, value.kind, input, summary);
    const status = toolStatus(value.status, "running");
    if (status === "done" || status === "error") this.#completedTool(id);
    const result = resultOf(value);
    this.#emit({
      type: "tool",
      id,
      name,
      summary: oneLine(summary),
      input,
      status,
      kind: meta.kind,
      label: meta.label,
      ...(meta.todos === undefined ? {} : { todos: meta.todos }),
      ...(result === undefined ? {} : { result }),
    });
  }

  #completedTool(id: string): void {
    if (this.#completed.has(id)) return;
    this.#completed.add(id);
    this.#turns++;
  }

  #readUsage(usage: unknown): void {
    this.#tokens = tokenUsageOf(usage);
  }

  #end(value: Record<string, unknown>): void {
    this.#sawEnd = true;
    if (typeof value.num_turns === "number" && Number.isFinite(value.num_turns)) {
      this.#reportedTurns = value.num_turns;
    }
    if (value.usage !== undefined) {
      this.#sawUsage = true;
      this.#readUsage(value.usage);
    }
    const cost =
      typeof value.total_cost_usd === "number" && Number.isFinite(value.total_cost_usd)
        ? value.total_cost_usd
        : undefined;
    if (value.usage !== undefined || cost !== undefined) {
      if (cost !== undefined) this.#cost = cost;
      this.#emit({
        type: "usage",
        tokens: { ...this.#tokens },
        ...(cost === undefined ? {} : { costUsd: cost }),
      });
    }
    const stopReason = stringOf(value.stopReason);
    if (stopReason !== undefined && !OK_STOP_REASONS.has(stopReason)) {
      this.#failure ??= `unexpected stop reason ${stopReason}`;
    }
    if (typeof value.error === "string" && value.error !== "") {
      this.#failure ??= value.error;
    }
  }

  #error(value: Record<string, unknown>): void {
    const message =
      typeof value.message === "string" && value.message !== ""
        ? value.message
        : "harness reported an error";
    this.#failure ??= message;
    if (this.#finalText === undefined && typeof value.text === "string" && value.text !== "") {
      this.#finalText = value.text;
    }
  }

  #raw(line: string): void {
    this.#emit({ type: "log", stream: "stdout", line });
  }
}

const OK_STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function tokenUsageOf(usage: unknown): TokenUsage {
  const u = isRecord(usage) ? usage : {};
  const num = (snake: string, camel: string): number =>
    typeof u[snake] === "number" ? count(u[snake]) : count(u[camel]);
  return {
    input: num("input_tokens", "inputTokens"),
    output: num("output_tokens", "outputTokens"),
    cacheRead: num("cache_read_input_tokens", "cacheReadTokens"),
    cacheWrite: num("cache_creation_input_tokens", "cacheWriteTokens"),
  };
}

function toolStatus(value: unknown, fallback: ToolCallStatus): ToolCallStatus {
  switch (value) {
    case "completed":
    case "done":
    case "success":
      return "done";
    case "failed":
    case "error":
    case "cancelled":
    case "canceled":
      return "error";
    case "in_progress":
    case "running":
    case "pending":
      return "running";
    default:
      return fallback;
  }
}

/** The one input field that says what a tool call did, else the input as JSON. */
function inputSummary(input: unknown): string {
  if (!isRecord(input)) return "";
  for (const key of [
    "command",
    "cmd",
    "path",
    "file_path",
    "filePath",
    "pattern",
    "url",
    "query",
    "description",
  ]) {
    const value = input[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return Object.keys(input).length === 0 ? "" : (JSON.stringify(input) ?? "");
}

/** The kind and label of a Grok tool call from its tool id, ACP kind, and input. */
function grokToolClass(name: string, kind: unknown, input: unknown, summary: string): ToolClass {
  const lower = name.toLowerCase();
  const command = isRecord(input) && typeof input.command === "string" ? input.command : "";
  if (
    command !== "" ||
    lower === "run_terminal_cmd" ||
    lower === "run_terminal_command" ||
    lower === "bash" ||
    lower === "shell" ||
    kind === "execute"
  ) {
    return classifyShell(command !== "" ? command : summary);
  }
  if (lower === "read_file" || lower === "hashline_read" || lower === "read" || kind === "read") {
    return classifyTool("read", input, summary);
  }
  if (lower === "grep" || lower === "hashline_grep" || kind === "search") {
    return classifyTool("grep", input, summary);
  }
  if (lower === "glob" || lower === "list_dir" || lower === "list") {
    return classifyTool("glob", input, summary);
  }
  if (
    lower === "write" ||
    lower === "search_replace" ||
    lower === "hashline_edit" ||
    lower === "edit" ||
    kind === "edit" ||
    kind === "delete"
  ) {
    return classifyTool("edit", input, summary);
  }
  if (lower === "web_search" || lower === "x_search" || kind === "websearch") {
    return classifyTool("websearch", input, summary);
  }
  if (lower === "web_fetch" || lower === "webfetch" || kind === "web") {
    return classifyTool("webfetch", input, summary);
  }
  if (lower === "task" || lower === "spawn_subagent" || kind === "subagent") {
    return classifyTool("task", input, summary);
  }
  if (lower === "todowrite" || lower === "todo" || kind === "todo") {
    return classifyTool("todowrite", input, summary);
  }
  return classifyTool(name, input, summary);
}

/** A tool result as text: rawOutput wins, then any text content blocks. */
function resultOf(value: Record<string, unknown>): string | undefined {
  if (value.rawOutput !== undefined && value.rawOutput !== null) {
    const text =
      typeof value.rawOutput === "string" ? value.rawOutput : JSON.stringify(value.rawOutput);
    if (text !== undefined) return cutToolResult(text);
  }
  const content = value.content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    if (typeof item.text === "string") {
      parts.push(item.text);
      continue;
    }
    if (isRecord(item.content)) {
      if (typeof item.content.text === "string") parts.push(item.content.text);
      else if (typeof item.content.data === "string") parts.push(item.content.data);
    }
  }
  return parts.length === 0 ? undefined : cutToolResult(parts.join("\n"));
}
