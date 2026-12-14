// The OpenCode CLI adapter: `opencode run --format json` in the worktree (D-002, D-036).
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type AdapterEvent,
  type AdapterRun,
  cutToolResult,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessCapabilities,
  type RunFailureReason,
  type Task,
  type TokenUsage,
  type ToolCallStatus,
} from "@harnessd/shared";
import { RUN_FILES } from "../sync/generate.ts";
import {
  count,
  isRecord,
  type LineParser,
  oneLine,
  type ParsedOutcome,
  startProcessRun,
} from "./process.ts";
import { classifyTool, headlineOf } from "./tool-kind.ts";

export interface OpenCodeOptions {
  /** Path to the `opencode` binary. Defaults to $HARNESSD_OPENCODE_BIN, then `opencode` on PATH. */
  bin?: string;
  /** Model used when the task sets none, as `<provider>/<model>[#variant]`. */
  model?: string;
  /** Time between SIGTERM and SIGKILL when the run is killed. Default 5000. */
  killGraceMs?: number;
  /** Extra environment for the child, merged over process.env. */
  env?: Record<string, string>;
}

/**
 * MET-219: the inline config a readOnly run passes through OPENCODE_CONFIG_CONTENT. It denies
 * every tool that writes, leaves the worktree or asks a question. `--auto` approves only
 * pending requests and never overrides a deny. Checked on OpenCode 2.3.2: the inline document
 * is applied after the project opencode.json, so its denies win.
 */
export const READ_ONLY_CONFIG_CONTENT = JSON.stringify({
  permission: {
    edit: "deny",
    bash: "deny",
    webfetch: "deny",
    websearch: "deny",
    task: "deny",
    external_directory: "deny",
    question: "deny",
  },
});

/**
 * Builds the argv for `opencode run --format json` (D-036). The model keeps its `#variant`:
 * OpenCode 2.x reads the thinking level from it. MET-156: a QA send-back continues the part's
 * own session with `--session <id>`; `--standalone` and the temp config dir stay.
 */
export function openCodeArgs(task: Task, options: OpenCodeOptions = {}): string[] {
  // --standalone: a private server for this run, not the owner's background service.
  // --auto answers pending permission requests inside the CLI.
  // D-083: --thinking makes OpenCode print `reasoning` parts; it adds stdout, not model tokens.
  const args = ["run", "--format", "json", "--standalone", "--auto", "--thinking"];
  if (task.resumeSessionId !== undefined) args.push("--session", task.resumeSessionId);
  const model = task.model ?? options.model;
  if (model) args.push("-m", model);
  args.push("--", task.prompt);
  return args;
}

/** MET-279: how the Team view lists OpenCode's models: the CLI's own `models` command. */
export const OPENCODE_MODELS = ["models", "--standalone"] as const;

/**
 * MET-1054: the argv for one thread's live `opencode serve` (D-101). OpenCode 2.5.1 rejects
 * `serve --standalone` ("Unrecognized flag"); a serve process is already private, so the
 * private server is the subcommand itself on a loopback port.
 */
export function openCodeSessionArgs(): string[] {
  return ["serve", "--port", "0", "--hostname", "127.0.0.1"];
}

/**
 * MET-1054: the env of one live serve process. D-036 keeps a fresh config folder and the
 * autoupdate/PWD isolation; D-038 keeps the synced allow table inline, because the inline
 * document is applied after a project `opencode.json`.
 */
export function openCodeSessionEnv(input: {
  worktree: string;
  configDir: string;
  password: string;
  env?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  return {
    ...input.env,
    ...configContent(input.worktree, false),
    OPENCODE_CONFIG_DIR: input.configDir,
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_PASSWORD: input.password,
    PWD: input.worktree,
  };
}

/** MET-1054: a config model (`<provider>/<model>[#variant]`) as the serve API's Model.Ref. */
export function openCodeSessionModel(
  model: string | undefined,
): { id: string; providerID: string; variant?: string } | undefined {
  if (model === undefined || model === "") return undefined;
  const [withoutVariant, variant] = model.split("#", 2);
  const slash = withoutVariant?.indexOf("/") ?? -1;
  if (withoutVariant === undefined || slash <= 0) return undefined;
  const providerID = withoutVariant.slice(0, slash);
  const id = withoutVariant.slice(slash + 1);
  if (providerID === "" || id === "") return undefined;
  return { providerID, id, ...(variant === undefined || variant === "" ? {} : { variant }) };
}

/** MET-279: what OpenCode can do, as the Team view reads it. `run --format json` has no deltas. */
export const OPENCODE_CAPABILITIES: HarnessCapabilities = {
  resume: true,
  interrupt: false,
  readOnly: true,
  streamingDeltas: false,
  models: { kind: "cli", argv: OPENCODE_MODELS },
  // D-036: the model's #variant suffix picks the effort, so no separate list.
  effort: [],
};

/**
 * The inline config for a run. MET-286: a worktree run's own file (`RUN_FILES.opencode`) goes
 * in inline, because OpenCode applies the inline document after a project `opencode.json` the
 * repo may commit. MET-219: a readOnly run adds its denies last, so they still win.
 */
export function configContent(worktree: string, readOnly: boolean): Record<string, string> {
  const file = join(worktree, RUN_FILES.opencode);
  let run: Record<string, unknown> | undefined;
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (isRecord(parsed)) run = parsed;
    } catch {
      // A broken synced file must not stop the run; the project opencode.json still applies.
    }
  }
  if (run === undefined)
    return readOnly ? { OPENCODE_CONFIG_CONTENT: READ_ONLY_CONFIG_CONTENT } : {};
  if (readOnly) {
    const permission = isRecord(run.permission) ? run.permission : {};
    const denies = (JSON.parse(READ_ONLY_CONFIG_CONTENT) as { permission: Record<string, unknown> })
      .permission;
    run = { ...run, permission: { ...permission, ...denies } };
  }
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(run) };
}

export function createOpenCodeAdapter(options: OpenCodeOptions = {}): HarnessAdapter {
  return {
    id: "opencode",
    canResume: true,
    capabilities: OPENCODE_CAPABILITIES,
    start: (task, worktree) => {
      // D-036 isolation: an empty global config dir replaces ~/.config/opencode for this run.
      const configDir = mkdtempSync(join(tmpdir(), "harnessd-opencode-config-"));
      const run: AdapterRun = startProcessRun({
        task,
        worktree,
        bin: options.bin ?? process.env.HARNESSD_OPENCODE_BIN ?? "opencode",
        argv: openCodeArgs(task, options),
        parser: (emit) => new OpenCodeJsonParser(emit),
        ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
        ...(task.maxTurns === undefined ? {} : { maxTurns: task.maxTurns }),
        env: {
          ...options.env,
          // D-077: a chat gets no inline deny; only a loop coordinator run is read-only.
          ...configContent(worktree, task.readOnly === true && task.chat !== true),
          OPENCODE_CONFIG_DIR: configDir,
          // OpenCode 1.x switch for ~/.claude files; 2.0.20 ignores it (D-036 gap).
          OPENCODE_DISABLE_CLAUDE_CODE: "1",
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          // OpenCode takes its project folder from PWD before the process cwd.
          PWD: worktree,
        },
      });
      void run.result.finally(() => rmSync(configDir, { recursive: true, force: true }));
      return run;
    },
  };
}

const USAGE_LIMIT =
  /usage[ _]limit|quota|insufficient[ _](?:balance|credits?|funds)|\b402\b|payment required/i;
const RATE_LIMIT =
  /\brate[ _-]?limit(?:ed\b|_error\b|_exceeded\b|\s+(?:reached|exceeded|hit)\b)|(?:HTTP|status)\s*429\b|\b429 Too Many Requests\b/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|not (?:logged|signed) in|opencode auth login|api[ _-]?key|authenticat|token (?:has )?expired/i;

/** OpenCode 2.x error types (`error.type`) that name the reason outright. */
const TYPED_REASON: Record<string, RunFailureReason> = {
  "provider.quota": "usage_limit",
  "provider.rate-limit": "usage_limit",
  "provider.auth": "auth",
};

/** Sorts a failure message into a reason the human fixes outside the run. */
export function openCodeFailureReason(message: string): RunFailureReason | undefined {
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

/** The reset time a limit message gives: "in N hours", or "at <date>". */
function resetFromMessage(message: string, now: number): string | undefined {
  const relative = /\b(?:try again|resets?) in (\d+) (second|minute|hour|day)s?\b/i.exec(message);
  if (relative?.[2] !== undefined) {
    const unit = relative[2].toLowerCase() as keyof typeof UNIT_MS;
    return new Date(now + Number(relative[1]) * UNIT_MS[unit]).toISOString();
  }
  const absolute = /\b(?:try again|resets?) at (\S+?)[.]?(?:\s|$)/i.exec(message)?.[1];
  if (absolute === undefined) return undefined;
  const reset = Date.parse(absolute);
  return Number.isFinite(reset) ? new Date(reset).toISOString() : undefined;
}

interface Failure {
  message: string;
  type?: string;
  retryAfterMs?: number;
}

const CANCELLED_INPUT = "Cancelled a request for input this run cannot answer:";

/** Turns `opencode run --format json` lines into adapter events and tracks run totals. */
class OpenCodeJsonParser implements LineParser {
  #emit: (event: AdapterEvent) => void;
  #sessionId: string | undefined;
  #finalText: string | undefined;
  #tokens = emptyTokenUsage();
  #cost: number | undefined;
  #steps = 0;
  #cancelledInput = false;
  #failure: Failure | undefined;
  #lastStderr: string | undefined;
  #stderrError: string | undefined;
  /** Tool calls already shown, so a call is shown once. */
  #shown = new Set<string>();
  /** Fallback ids for parts the harness did not name: one `<harness>-<n>` per call. */
  #fallbackTools = 0;
  #fallbackReasoning = 0;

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
      this.#raw(raw);
      return;
    }
    if (!isRecord(value) || !this.#event(value)) this.#raw(raw);
  }

  stderr(line: string): void {
    const message = stripVTControlCharacters(line).trim();
    if (message !== "") this.#lastStderr = message;
    if (message.startsWith("Error: ")) this.#stderrError ??= message;
  }

  turnCount(): number {
    return this.#steps;
  }

  outcome(exitCode: number | null): ParsedOutcome {
    const ok = this.#steps > 0 && this.#failure === undefined;
    const out: ParsedOutcome = { ok, tokens: { ...this.#tokens } };
    if (this.#steps > 0) out.turns = this.#steps;
    if (this.#cost !== undefined) out.costUsd = this.#cost;
    if (this.#sessionId !== undefined) out.sessionId = this.#sessionId;
    if (this.#finalText !== undefined) out.finalText = this.#finalText;
    let failure = this.#failure;
    if (failure === undefined && (!ok || exitCode !== 0)) {
      const message = this.#stderrError ?? this.#lastStderr;
      if (message !== undefined) failure = { message };
    }
    const reason =
      failure === undefined
        ? undefined
        : ((failure.type === undefined ? undefined : TYPED_REASON[failure.type]) ??
          openCodeFailureReason(failure.message));
    if (
      ok &&
      this.#cancelledInput &&
      exitCode === 1 &&
      this.#stderrError === undefined &&
      reason === undefined
    ) {
      out.exitExplained = true;
      return out;
    }
    if (failure === undefined) {
      if (exitCode !== 0) out.error = `exited with code ${exitCode}`;
      else if (this.#steps === 0) out.error = "no step event";
      return out;
    }
    if (reason === undefined) {
      out.error = failure.message;
      return out;
    }
    out.reason = reason;
    out.error = `${REASON_PREFIX[reason]}: ${failure.message}`;
    if (reason === "usage_limit") {
      out.limitMessage = failure.message;
      const now = Date.now();
      const resetAt =
        failure.retryAfterMs !== undefined
          ? new Date(now + failure.retryAfterMs).toISOString()
          : resetFromMessage(failure.message, now);
      if (resetAt !== undefined) out.resetAt = resetAt;
    }
    return out;
  }

  /** Handles one event; false means it is unknown and goes to the log as raw. */
  #event(value: Record<string, unknown>): boolean {
    if (typeof value.sessionID === "string") this.#sessionId ??= value.sessionID;
    const part = isRecord(value.part) ? value.part : {};
    switch (value.type) {
      case "step_start":
        this.#steps++;
        return true;
      case "step_finish":
        // 2.0.20 prints no step_finish for the last step, so a start alone counts as a step.
        this.#usage(part);
        return true;
      case "text":
        if (typeof part.text === "string" && part.text !== "") {
          this.#finalText = part.text;
          this.#emit({ type: "text", text: part.text });
        }
        return true;
      case "reasoning":
        this.#reasoning(part);
        return true;
      case "tool_use":
        this.#tool(part);
        return true;
      case "error":
        this.#error(value.error);
        return true;
      default:
        // future event types.
        return false;
    }
  }

  /** D-083: a finished reasoning part. Its text never goes to `text` or `finalText`. */
  #reasoning(part: Record<string, unknown>): void {
    const text = typeof part.text === "string" ? part.text : "";
    if (text.trim() === "") return;
    const id =
      typeof part.id === "string" && part.id !== ""
        ? part.id
        : `opencode-reasoning-${++this.#fallbackReasoning}`;
    const headline = headlineOf(text);
    this.#emit({ type: "reasoning", id, text, ...(headline === undefined ? {} : { headline }) });
  }

  #tool(part: Record<string, unknown>): void {
    const given = typeof part.id === "string" && part.id !== "" ? part.id : undefined;
    if (given !== undefined) {
      if (this.#shown.has(given)) return;
      this.#shown.add(given);
    }
    const id = given ?? `opencode-${++this.#fallbackTools}`;
    const name = typeof part.tool === "string" ? part.tool : "tool";
    const state = isRecord(part.state) ? part.state : {};
    let summary = inputSummary(state.input);
    const status = toolStatus(state.status);
    if (status === "error") {
      const error = typeof state.error === "string" ? state.error : "failed";
      summary = summary === "" ? `error: ${error}` : `${summary} (error: ${error})`;
    }
    const result =
      status === "error"
        ? resultText(state.error)
        : status === "done"
          ? resultText(state.output)
          : undefined;
    const meta = classifyTool(name, state.input, oneLine(summary));
    const event: AdapterEvent = {
      type: "tool",
      id,
      name,
      summary: oneLine(summary),
      input: state.input,
      status,
      kind: meta.kind,
      label: meta.label,
      ...(meta.todos === undefined ? {} : { todos: meta.todos }),
    };
    if (result !== undefined) event.result = result;
    this.#emit(event);
  }

  #usage(part: Record<string, unknown>): void {
    const t = isRecord(part.tokens) ? part.tokens : {};
    const cache = isRecord(t.cache) ? t.cache : {};
    // OpenCode's input already excludes cache reads: a cached step reports less input than read.
    const add: TokenUsage = {
      input: count(t.input),
      output: count(t.output) + count(t.reasoning),
      cacheRead: count(cache.read),
      cacheWrite: count(cache.write),
    };
    this.#tokens = {
      input: this.#tokens.input + add.input,
      output: this.#tokens.output + add.output,
      cacheRead: this.#tokens.cacheRead + add.cacheRead,
      cacheWrite: this.#tokens.cacheWrite + add.cacheWrite,
    };
    if (typeof part.cost === "number" && Number.isFinite(part.cost)) {
      this.#cost = (this.#cost ?? 0) + part.cost;
    }
    const event: AdapterEvent = { type: "usage", tokens: { ...this.#tokens } };
    if (this.#cost !== undefined) event.costUsd = this.#cost;
    this.#emit(event);
  }

  #error(error: unknown): void {
    const e = isRecord(error) ? error : {};
    const message =
      typeof e.message === "string" && e.message !== "" ? e.message : "harness reported an error";
    if (message.startsWith(CANCELLED_INPUT)) {
      this.#cancelledInput = true;
      const title = message.slice(CANCELLED_INPUT.length).trim();
      this.#raw(`${oneLine(title)} request cancelled; the run goes on`);
      return;
    }
    // Keep the first failure. Cancelled input is only a log event.
    if (this.#failure !== undefined) return;
    const failure: Failure = { message };
    if (typeof e.type === "string") failure.type = e.type;
    const retry = e.retryAfterMs ?? (isRecord(e.rateLimit) ? e.rateLimit.retryAfterMs : undefined);
    if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) {
      failure.retryAfterMs = retry;
    }
    this.#failure = failure;
  }

  #raw(line: string): void {
    this.#emit({ type: "log", stream: "stdout", line });
  }
}

/** The one input field that says what a tool call did, else the input as JSON. */
function inputSummary(input: unknown): string {
  if (!isRecord(input)) return "";
  for (const key of ["command", "path", "filePath", "pattern", "url", "query", "description"]) {
    const value = input[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return Object.keys(input).length === 0 ? "" : (JSON.stringify(input) ?? "");
}

/** MET-279: a finished part is done or error; a part still in flight stays running. */
function toolStatus(value: unknown): ToolCallStatus {
  if (value === "error") return "error";
  if (value === "running" || value === "pending") return "running";
  return "done";
}

/** A tool result as text, cut with `cutToolResult`; undefined when the harness sent none. */
function resultText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? undefined : cutToolResult(text);
}
