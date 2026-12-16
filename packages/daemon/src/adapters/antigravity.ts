import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import {
  type AdapterEvent,
  type AdapterRun,
  cutToolResult,
  effortsOf,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessCapabilities,
  type LimitRead,
  type LimitWindow,
  type RunResult,
  type Task,
} from "@harnessd/shared";
import type { ChatSession, ChatSessionOptions } from "../coordinator/chat-session.ts";
import {
  count,
  isRecord,
  killProcessTree,
  type LineParser,
  type ParsedOutcome,
  STALL_MS,
  startProcessRun,
  stopTrackingProcess,
  trackProcess,
} from "./process.ts";
import { classifyShell, classifyTool, headlineOf } from "./tool-kind.ts";

export const AGY_MIN_VERSION = "1.5.32";
export const AGY_INSTALL = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
export const AGY_CAPABILITIES: HarnessCapabilities = {
  resume: true,
  interrupt: false,
  readOnly: false,
  streamingDeltas: true,
  models: { kind: "cli", argv: ["models"] },
  effort: effortsOf("antigravity"),
};

export function agyHome(
  globalDir = process.env.HARNESSD_HOME ?? join(homedir(), ".harnessd"),
): string {
  return join(globalDir, "antigravity-home");
}

export function agyEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
  };
}

/** Terminal equivalent of the daemon's sign-in, with its private CLI home. */
export function agyLoginCommand(home: string, bin: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const env = Object.entries(agyEnv(home))
    .map(([key, value]) => `${key}=${quote(value)}`)
    .join(" ");
  return `mkdir -p -m 700 ${quote(home)} && ${env} ${quote(bin)} login --no-browser`;
}

interface AntigravityOptions {
  bin?: string;
  home?: string;
  env?: Record<string, string>;
}

export function agyArgs(
  task: Pick<Task, "model" | "effort" | "resumeSessionId" | "budgetMs">,
  apiKey: boolean,
): string[] {
  const timeout = Math.ceil(((task.budgetMs || 7_200_000) + 300_000) / 1000);
  const argv = [
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--print-timeout",
    `${timeout}s`,
  ];
  if (apiKey) argv.push("--settings", '{"modelProvider":"gemini"}');
  if (task.model) argv.push("--model", task.model);
  if (task.effort) argv.push("--effort", task.effort);
  if (task.resumeSessionId) argv.push("--conversation", task.resumeSessionId);
  return argv;
}

export function createAntigravityAdapter(options: AntigravityOptions = {}): HarnessAdapter {
  return {
    id: "antigravity",
    canResume: true,
    capabilities: AGY_CAPABILITIES,
    start(task, worktree) {
      if (task.readOnly) return failedRun("agy cannot enforce a read-only task");
      const override = options.bin ?? process.env.HARNESSD_AGY_BIN?.trim();
      if (override && (!isAbsolute(override) || basename(override) !== "agy")) {
        return failedRun("agy binary override must be an absolute path ending in agy");
      }
      const bin = override || "agy";
      const env = { ...process.env, ...options.env, ...task.env };
      const home = options.home ?? agyHome();
      try {
        mkdirSync(home, { recursive: true, mode: 0o700 });
      } catch {
        return failedRun("could not create the isolated agy home");
      }
      const isolated = agyEnv(home);
      return startProcessRun({
        worktree,
        task: { ...task, env: { ...task.env, ...isolated, PWD: worktree } },
        bin,
        argv: [`--print=${task.prompt}`, ...agyArgs(task, Boolean(env.GEMINI_API_KEY))],
        parser: (emit) => new AntigravityParser(emit, Boolean(task.resumeSessionId)),
        ...(task.maxTurns === undefined ? {} : { maxTurns: task.maxTurns }),
        ...(options.env === undefined ? {} : { env: options.env }),
      });
    },
  };
}

/** The zero-model-turn result of agy usage --json (account sign-in only). */
export function parseAntigravityQuota(stdout: string): LimitRead {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { reason: "agy returned unreadable quota data" };
  }
  if (
    !isRecord(data) ||
    data.status !== "SUCCESS" ||
    !isRecord(data.command) ||
    data.command.name !== "usage" ||
    !isRecord(data.command.data) ||
    !Array.isArray(data.command.data.groups)
  )
    return { reason: "agy returned no quota groups" };
  const windows: LimitWindow[] = [];
  for (const group of data.command.data.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const fraction = bucket.remaining_fraction;
      const windowMinutes =
        bucket.window === "weekly" ? 10_080 : bucket.window === "5h" ? 300 : undefined;
      if (
        windowMinutes === undefined ||
        typeof fraction !== "number" ||
        !Number.isFinite(fraction) ||
        fraction < 0 ||
        fraction > 1
      )
        continue;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      windows.push({
        usedPercent: (1 - fraction) * 100,
        windowMinutes,
        ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}),
        ...(typeof group.name === "string" ? { label: group.name } : {}),
      });
    }
  }
  return windows.length ? { windows } : { reason: "agy returned no quota windows" };
}

function failedRun(error: string): AdapterRun {
  const result: RunResult = {
    status: "error",
    error,
    durationMs: 0,
    exitCode: null,
    tokens: emptyTokenUsage(),
    usageUnknown: true,
  };
  return {
    events: (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "end", result };
    })(),
    result: Promise.resolve(result),
    cancel: async () => {},
  };
}

const LIMIT = /\b429\b|quota|usage[ _-]limit|rate[ _-]?limit|resource_exhausted/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|authenticat(?:ion|e) (?:required|failed|timed out)|not (?:signed|logged) in|invalid (?:gemini )?api[ _-]key|sign[ -]in required/i;
const REFUSED =
  /permission denied|\btool\s+\S+\s+was\s+(?:denied|rejected|refused)\b|(?:tool|permission) (?:call |request )?(?:denied|rejected|refused)|not approved|blocked by (?:a )?permission|denied (?:the )?permission/i;

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const TOOL_NAMES: Readonly<Record<string, string>> = {
  view_file: "read",
  read_file: "read",
  write_file: "write",
  write_to_file: "write",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  list_directory: "list",
  find_by_name: "glob",
  grep_search: "grep",
  search_web: "websearch",
  read_url_content: "webfetch",
};

function diagnostic(value: unknown): string | undefined {
  return string(value) ?? (isRecord(value) ? string(value.message) : undefined);
}

export class AntigravityParser implements LineParser {
  #turns = new Set<number>();
  #blocks = new Map<string, string>();
  #refused = new Set<string>();
  #refusal?: string;
  #sessionId?: string;
  #finalText?: string;
  #error?: string;
  #limit?: string;
  #resetAt?: string;
  #auth = false;
  #ok = false;
  #reportedTurns = 0;
  #tokens = emptyTokenUsage();
  #usage = false;
  #cost?: number;

  readonly #emit: (event: AdapterEvent) => void;
  readonly #completed: (() => void) | undefined;
  readonly #cumulativeResult: boolean;

  constructor(
    emit: (event: AdapterEvent) => void,
    cumulativeResult = false,
    completed?: () => void,
  ) {
    this.#emit = emit;
    this.#completed = completed;
    this.#cumulativeResult = cumulativeResult;
  }

  turnCount(): number {
    return this.#turns.size;
  }

  stderr(line: string): void {
    if (LIMIT.test(line) || AUTH.test(line)) this.#failure(line, {});
    if (REFUSED.test(line)) this.#textRefusal(line, false);
  }

  #textRefusal(line: string, log: boolean): void {
    const name =
      line.match(
        /\b(?:tool(?: call)?|permission for)\s+["'`]?([\w.-]+)["'`]?\s+(?:was\s+)?(?:denied|rejected|refused)/i,
      )?.[1] ??
      line.match(/(?:permission denied|tool refused)\s*(?:for\s+|:\s*)["'`]?([\w.-]+)/i)?.[1] ??
      "unknown";
    this.#tool(name, `refusal-${name}`, {}, "error", line, true, log);
  }

  line(raw: string): void {
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      if (!raw.trim()) return;
      if (LIMIT.test(raw) || AUTH.test(raw)) this.#failure(raw, {});
      if (REFUSED.test(raw)) this.#textRefusal(raw, true);
      else this.#emit({ type: "log", stream: "stdout", line: raw });
      return;
    }
    if (!isRecord(event)) return;
    const session = string(event.conversation_id);
    if (session) this.#sessionId = session;
    switch (event.event) {
      case "step_update":
        if (isRecord(event.step_update)) this.#step(event.step_update);
        break;
      case "result":
        if (isRecord(event.result)) this.#result(event.result);
        break;
      case "error": {
        const payload = isRecord(event.error) ? event.error : event;
        const message = diagnostic(event.error) ?? string(event.message) ?? "agy error";
        this.#failure(message, payload);
        if (REFUSED.test(message)) this.#textRefusal(message, true);
        break;
      }
    }
  }

  #step(step: Record<string, unknown>): void {
    const index = count(step.step_index);
    const id = `agy-${index}`;
    const done = step.state === "DONE";
    if (step.step_type === "tool") {
      const info = isRecord(step.tool_info) ? step.tool_info : {};
      const name = string(step.tool_name) ?? string(info.name) ?? "unknown";
      const errorText = diagnostic(info.error) ?? diagnostic(step.error);
      const output = errorText ?? string(info.output);
      const state = string(step.state) ?? "";
      const statusText = string(step.status) ?? string(info.status) ?? "";
      const isError = step.is_error === true || info.is_error === true;
      const failedState = /^(?:ERROR|FAILED|CANCELED)$/i.test(state);
      const deniedState = [state, statusText].some((value) =>
        /^(?:DENIED|REFUSED|PERMISSION[_-]?DENIED)$/i.test(value),
      );
      // Only structured error/denial fields or a failed result can mark a refusal.
      // Successful tool output may legitimately contain words such as "Permission denied".
      const refused =
        deniedState ||
        (errorText !== undefined && REFUSED.test(errorText)) ||
        ((failedState || isError) && output !== undefined && REFUSED.test(output));
      const failed = state === "ERROR" || state === "FAILED" || state === "CANCELED";
      const status = refused || failed ? "error" : done ? "done" : "running";
      this.#tool(name, id, info.parameters ?? {}, status, output, refused);
      return;
    }
    if (step.step_type === "agent_response" && done && !this.#turns.has(index)) {
      this.#turns.add(index);
      if (isRecord(step.usage)) this.#readUsage(step.usage, false);
    }
    if (step.step_type === "reasoning" || step.step_type === "thinking") {
      this.#block(id, "reasoning", string(step.text_delta), string(step.text), done);
      return;
    }
    this.#block(id, "text", string(step.text_delta), string(step.text), done);
    this.#block(
      id,
      "reasoning",
      string(step.reasoning_delta) ?? string(step.thinking_delta),
      string(step.reasoning) ?? string(step.thinking),
      done,
    );
  }

  #block(
    id: string,
    kind: "text" | "reasoning",
    delta: string | undefined,
    full: string | undefined,
    done: boolean,
  ): void {
    const key = `${id}-${kind}`;
    let text = this.#blocks.get(key) ?? "";
    if (delta && !(done && delta === text)) {
      text = done && delta.startsWith(text) ? delta : text + delta;
      this.#emit(
        kind === "text"
          ? { type: "text_delta", text: delta }
          : { type: "reasoning_delta", id, text: delta },
      );
    }
    if (!done) {
      if (text) this.#blocks.set(key, text);
      return;
    }
    this.#blocks.delete(key);
    text = full ?? text;
    if (!text) return;
    const headline = headlineOf(text);
    this.#emit(
      kind === "text"
        ? { type: "text", text }
        : {
            type: "reasoning",
            id,
            text,
            ...(headline === undefined ? {} : { headline }),
          },
    );
  }

  #tool(
    name: string,
    id: string,
    input: unknown,
    status: "running" | "done" | "error",
    output: string | undefined,
    refused: boolean,
    log = true,
  ): void {
    if (refused) {
      if (this.#refused.has(id)) return;
      this.#refused.add(id);
      const error = `tool refused: ${name}`;
      this.#refusal ??= error;
      // stderr is already logged by startProcessRun.
      if (log) this.#emit({ type: "log", stream: "stdout", line: error });
      output ??= error;
    }
    const params = isRecord(input) ? input : {};
    const command = name === "run_command" ? string(params.CommandLine) : undefined;
    const kind = Object.hasOwn(TOOL_NAMES, name) ? (TOOL_NAMES[name] ?? name) : name;
    const summary = command ?? name;
    this.#emit({
      type: "tool",
      id,
      name,
      input,
      status,
      summary,
      ...(command === undefined
        ? classifyTool(
            kind,
            { path: params.Path, pattern: params.Query, query: params.Query, url: params.Url },
            summary,
          )
        : classifyShell(command)),
      ...(output === undefined ? {} : { result: cutToolResult(output) }),
    });
  }

  #readUsage(usage: Record<string, unknown>, total: boolean): void {
    const input = count(usage.input_tokens);
    const output = count(usage.output_tokens);
    const cacheRead = count(usage.cache_read_tokens);
    const cacheWrite = count(usage.cache_write_tokens);
    // agy reports fresh input separately; observed cache reads can exceed input_tokens.
    const previous = total ? emptyTokenUsage() : this.#tokens;
    this.#tokens = {
      input: previous.input + input,
      output: previous.output + output,
      cacheRead: previous.cacheRead + cacheRead,
      cacheWrite: previous.cacheWrite + cacheWrite,
    };
    this.#usage = true;
    this.#emit({
      type: "usage",
      tokens: this.#tokens,
      ...(total ? {} : { contextTokens: input + cacheRead + cacheWrite }),
    });
  }

  #failure(message: string, payload: Record<string, unknown>): void {
    if (
      LIMIT.test(message) ||
      [payload.code, payload.status].some((code) => code === 429 || code === "429")
    ) {
      this.#limit ??= message.slice(0, 300);
      const reset =
        payload.reset_at ??
        payload.resetAt ??
        message.match(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/)?.[0];
      const timestamp =
        typeof reset === "number"
          ? reset < 1e12
            ? reset * 1000
            : reset
          : typeof reset === "string"
            ? Date.parse(reset)
            : NaN;
      const retry = message.match(
        /retry (?:after|in) (\d+(?:\.\d+)?)\s*(ms|s(?:ec(?:onds?)?)?|m(?:in(?:utes?)?)?|h(?:ours?)?)\b/i,
      );
      const unit = retry?.[2]?.toLowerCase();
      const scale =
        unit === "ms"
          ? 1
          : unit?.startsWith("h")
            ? 3_600_000
            : unit?.startsWith("m")
              ? 60_000
              : 1000;
      const date = new Date(
        Number.isFinite(timestamp) ? timestamp : Date.now() + Number(retry?.[1]) * scale,
      );
      if (Number.isFinite(date.getTime())) this.#resetAt ??= date.toISOString();
    }
    if (
      AUTH.test(message) ||
      [payload.code, payload.status].some((code) => code === 401 || code === "401")
    )
      this.#auth = true;
    this.#error ??= message;
  }

  #result(result: Record<string, unknown>): void {
    this.#ok = result.status === "SUCCESS";
    const session = string(result.conversation_id);
    if (session) this.#sessionId = session;
    if (!this.#cumulativeResult) this.#reportedTurns = count(result.num_turns);
    const response = string(result.response);
    if (response) this.#finalText = response;
    if (!this.#cumulativeResult && isRecord(result.usage)) this.#readUsage(result.usage, true);
    const cost = result.cost_usd ?? (isRecord(result.usage) ? result.usage.cost_usd : undefined);
    if (!this.#cumulativeResult && typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
      this.#cost = cost;
      this.#emit({ type: "usage", tokens: this.#tokens, costUsd: cost });
    }
    if (!this.#ok) {
      const message = diagnostic(result.error) ?? "agy did not complete the run";
      this.#failure(message, { ...result, ...(isRecord(result.error) ? result.error : {}) });
      if (REFUSED.test(message) && this.#refusal === undefined) this.#textRefusal(message, true);
    }
    this.#completed?.();
  }

  outcome(_exitCode: number | null): ParsedOutcome {
    const refusal = this.#refusal;
    const limitMessage = refusal === undefined ? this.#limit : undefined;
    const limited = limitMessage !== undefined;
    const turns = Math.max(this.turnCount(), this.#reportedTurns);
    const reason = limited
      ? "usage_limit"
      : refusal === undefined && this.#auth
        ? "auth"
        : undefined;
    const error = refusal ?? (limited ? this.#limit : this.#error);
    return {
      ok: this.#ok && !reason && !refusal,
      tokens: this.#tokens,
      ...(this.#usage ? {} : { usageUnknown: true }),
      ...(turns > 0 ? { turns } : {}),
      ...(error === undefined ? {} : { error }),
      ...(reason === undefined ? {} : { reason }),
      ...(limitMessage === undefined ? {} : { limited, limitMessage }),
      ...(this.#resetAt === undefined ? {} : { resetAt: this.#resetAt }),
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
      ...(this.#finalText === undefined ? {} : { finalText: this.#finalText }),
      ...(this.#cost === undefined ? {} : { costUsd: this.#cost }),
    };
  }
}

/** agy's stdin protocol takes one prompt per turn, with no steer or cancel message. */
export function createAntigravityChatSession(
  options: ChatSessionOptions,
  home: string,
): ChatSession {
  type ToolEvent = Extract<AdapterEvent, { type: "tool" }>;
  const pending = new Map<string, ToolEvent>();
  const env = { ...process.env, ...options.env };
  let child: ChildProcessWithoutNullStreams | undefined;
  let closing: Promise<void> | undefined;
  let parser: AntigravityParser | undefined;
  let sessionId = options.resumeSessionId;
  let activity = Date.now();
  let started = 0;
  let stall: NodeJS.Timeout | undefined;
  let budget: NodeJS.Timeout | undefined;

  function armStall(): void {
    clearTimeout(stall);
    stall = setTimeout(() => {
      finish(null, "error", "stalled", "agy stopped reporting progress");
      void stop();
    }, options.stallMs ?? STALL_MS);
    stall.unref();
  }

  function finish(
    exitCode: number | null,
    status?: RunResult["status"],
    reason?: RunResult["reason"],
    error?: string,
  ): void {
    if (!parser) return;
    clearTimeout(stall);
    clearTimeout(budget);
    const { ok, limited, reason: parsedReason, ...parsed } = parser.outcome(exitCode);
    const failureReason = reason ?? parsedReason;
    parser = undefined;
    sessionId = parsed.sessionId ?? sessionId;
    for (const event of pending.values())
      options.onEvent({ event: { ...event, status: "interrupted" } });
    pending.clear();
    const result: RunResult = {
      ...parsed,
      status: status ?? (ok ? "ok" : limited ? "limited" : "error"),
      exitCode,
      durationMs: Date.now() - started,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(failureReason === undefined ? {} : { reason: failureReason }),
      ...(error === undefined || parsed.error !== undefined ? {} : { error }),
    };
    options.onEvent({ result });
  }

  async function stop(): Promise<void> {
    if (closing) return closing;
    const process = child;
    if (!process) return;
    child = undefined;
    finish(null, "cancelled", undefined, "agy chat stopped");
    process.stdin.destroy();
    const pid = process.pid;
    if (pid === undefined) return;
    closing = killProcessTree(pid, options.killGraceMs ?? 5_000).finally(() => {
      stopTrackingProcess(pid);
      closing = undefined;
    });
    return closing;
  }

  return {
    live: () => child !== undefined,
    sessionId: () => sessionId,
    start() {
      if (child || closing) return;
      if (options.bin !== "agy" && (!isAbsolute(options.bin) || basename(options.bin) !== "agy")) {
        throw new Error("agy binary override must be an absolute path ending in agy");
      }
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const budgetMs = options.turnBudgetMs ?? 30 * 60_000;
      const args = options.args ?? [
        "--input-format",
        "stream-json",
        ...agyArgs(
          {
            budgetMs,
            ...(options.model === undefined ? {} : { model: options.model }),
            ...(options.effort === undefined ? {} : { effort: options.effort }),
            ...(sessionId === undefined ? {} : { resumeSessionId: sessionId }),
          },
          Boolean(env.GEMINI_API_KEY),
        ),
      ];
      const process = spawn(options.bin, args, {
        cwd: options.worktree,
        env: { ...env, ...agyEnv(home), PWD: options.worktree },
        detached: true,
        stdio: "pipe",
      });
      child = process;
      trackProcess(process);
      const lines = createInterface({ input: process.stdout });
      lines.on("line", (line) => {
        if (process !== child || !parser) return;
        activity = Date.now();
        armStall();
        parser.line(line);
      });
      const errors = createInterface({ input: process.stderr });
      errors.on("line", (line) => {
        if (process !== child) return;
        parser?.stderr(line);
        if (parser) options.onEvent({ event: { type: "log", stream: "stderr", line } });
      });
      // A failed write is also reported by its callback. Keep the pipe error from crashing the daemon.
      process.stdin.on("error", () => {});
      let spawnError: string | undefined;
      process.on("error", (e) => {
        spawnError = e.message;
      });
      process.on("close", (code) => {
        if (process !== child) return;
        child = undefined;
        finish(code, undefined, undefined, spawnError ?? "agy exited before reporting a result");
        const pid = process.pid;
        if (pid !== undefined) {
          closing = killProcessTree(pid, options.killGraceMs ?? 5_000).finally(() => {
            stopTrackingProcess(pid);
            closing = undefined;
          });
        }
        options.onEvent({
          exit: { code, ...(spawnError === undefined ? {} : { error: spawnError }) },
        });
      });
    },
    async send(text) {
      const process = child;
      if (!process || parser || process.stdin.destroyed) return false;
      started = activity = Date.now();
      parser = new AntigravityParser(
        (event) => {
          if (event.type === "tool") {
            if (event.status === "running") pending.set(event.id, event);
            else pending.delete(event.id);
          }
          options.onEvent({ event });
        },
        true,
        () => finish(0),
      );
      armStall();
      budget = setTimeout(
        () => {
          finish(null, "timeout", undefined, "agy chat turn timed out");
          void stop();
        },
        options.turnBudgetMs ?? 30 * 60_000,
      );
      budget.unref();
      return new Promise<boolean>((resolve) => {
        process.stdin.write(
          `${JSON.stringify({ event: "user", message: { content: text } })}\n`,
          (error) => {
            if (error && process === child) void stop();
            resolve(!error);
          },
        );
      });
    },
    steersWhileBusy: () => false,
    interrupt: async () => false,
    stop,
    busy: () => parser !== undefined,
    backgroundOpen: () => false,
    backgroundSince: () => undefined,
    lastActivity: () => activity,
  };
}
