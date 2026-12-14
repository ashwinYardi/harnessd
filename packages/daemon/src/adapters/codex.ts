// The Codex CLI adapter: `codex exec --json` in the worktree (D-002, D-032).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  type AdapterEvent,
  CODEX_EFFORTS,
  cutToolResult,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessCapabilities,
  type LimitRead,
  type LimitWindow,
  type RunFailureReason,
  type Task,
  type TodoItem,
  type TokenUsage,
  type ToolCallStatus,
  type ToolKind,
} from "@harnessd/shared";
import { parse as parseToml } from "smol-toml";
import { RUN_FILES } from "../sync/generate.ts";
import {
  count,
  isRecord,
  type LineParser,
  oneLine,
  type ParsedOutcome,
  startProcessRun,
} from "./process.ts";
import { classifyShell, cutLabel, headlineOf, type ToolClass } from "./tool-kind.ts";

export interface CodexOptions {
  /** Path to the `codex` binary. Defaults to $HARNESSD_CODEX_BIN, then `codex` on PATH. */
  bin?: string;
  /** Model used when the task sets none. */
  model?: string;
  /** Time between SIGTERM and SIGKILL when the run is killed. Default 5000. */
  killGraceMs?: number;
  /** Extra environment for the child, merged over process.env. */
  env?: Record<string, string>;
}

/**
 * Builds the argv for `codex exec --json` (D-032). `cwd` is the worktree: it holds the synced
 * `.codex/config.toml`, whose MCP servers go in as -c overrides, because codex ignores project
 * config in an untrusted directory.
 *
 * MET-156: a QA send-back uses `codex exec resume <id>`. On 0.171.0 that subcommand refuses
 * `--sandbox`, so the same setting goes in as the `sandbox_mode` config override. Every
 * isolation flag stays; nothing is dropped for the resume.
 */
export function codexArgs(task: Task, options: CodexOptions = {}, cwd?: string): string[] {
  const resume = task.resumeSessionId;
  // MET-219: a loop coordinator run gets the read-only sandbox in place of full access.
  // D-077: a chat is never read-only; it gets full access and network, like codex used directly.
  const readOnly = task.readOnly === true && task.chat !== true;
  const sandbox = readOnly ? "read-only" : "danger-full-access";
  const args = [
    "exec",
    ...(resume === undefined ? [] : ["resume", resume]),
    "--json",
    // D-031: no owner config, no execpolicy rules. Auth still comes from CODEX_HOME.
    "--ignore-user-config",
    "--ignore-rules",
    // The synced .codex/hooks.json comes from the skill pack, so the run need not trust it.
    "--dangerously-bypass-hook-trust",
    // D-032 (amended): a normal run gets no OS sandbox, as for Claude runs. The seatbelt
    // sandbox hides the keychain (so gh has no login) and keeps .git read-only (so git commit
    // fails). MET-219: a read-only coordinator needs neither writes nor gh, so it uses it.
    ...(resume === undefined ? ["--sandbox", sandbox] : ["-c", `sandbox_mode="${sandbox}"`]),
    // Nobody is there to answer a prompt.
    "-c",
    'approval_policy="never"',
    // D-045: about 5k tokens of one tool result, matching the Claude Code cap.
    "-c",
    "tool_output_token_limit=5000",
  ];
  if (cwd !== undefined) args.push(...mcpOverrides(cwd));
  // MET-343: the effort goes with the other -c options, before the `--` that ends them.
  if (task.effort) args.push("-c", `model_reasoning_effort=${task.effort}`);
  const model = task.model ?? options.model;
  if (model) args.push("--model", model);
  args.push("--", task.prompt);
  return args;
}

/** MET-279: what Codex can do, as the Team view reads it. `codex exec --json` has no deltas. */
export const CODEX_CAPABILITIES: HarnessCapabilities = {
  resume: true,
  interrupt: false,
  readOnly: true,
  streamingDeltas: false,
  models: { kind: "codex-app-server", argv: ["app-server"] },
  effort: CODEX_EFFORTS,
};

/** MET-343: the one-shot model query. A CLI call, not the run transport (D-032, D-002). */
export const CODEX_MODEL_LIST_ARGV = ["app-server"] as const;

/**
 * MET-1054: the argv for one thread's live `codex app-server` (D-101). The app-server has no
 * `--ignore-user-config` or `--ignore-rules` flag on 0.177.4, so its isolation comes from a
 * private CODEX_HOME with no config.toml: the project is untrusted, so its `.codex` config,
 * hooks and exec policies never load, and only the auth file is linked in. The D-077 full
 * access, no-approval and 5k tool result cap stay as config overrides.
 */
export function codexSessionArgs(input: { cwd: string; effort?: string }): string[] {
  // Codex canonicalizes the project path before matching it, so a symlinked cwd must be
  // resolved here or the trust entry would not apply.
  let cwd = input.cwd;
  try {
    cwd = realpathSync(cwd);
  } catch {
    // A path that does not exist yet keeps the value it was given.
  }
  const args = [
    "app-server",
    "-c",
    'approval_policy="never"',
    "-c",
    "tool_output_token_limit=5000",
    "-c",
    'sandbox_mode="danger-full-access"',
    // D-032: the owner's .rules and the project's own .codex config stay out. Codex keys
    // project trust by the canonical path, so the entry must be the real path.
    "-c",
    `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
    ...mcpOverrides(input.cwd),
  ];
  if (input.effort !== undefined) args.push("-c", `model_reasoning_effort=${input.effort}`);
  return args;
}

/** MET-1054: the thread/start and thread/resume options a live Codex session always sends. */
export const CODEX_SESSION_THREAD_OPTIONS = {
  sandbox: "danger-full-access",
  approvalPolicy: "never",
} as const;

/**
 * MET-1054: the env of a live app-server. CODEX_HOME is the thread's own folder, so no owner
 * `config.toml` or execpolicy `.rules` load. `auth.json` and the model cache are linked in, so
 * the owner's login still works (D-032: auth still comes from CODEX_HOME).
 */
export function codexSessionEnv(input: {
  home: string;
  sourceHome?: string;
  env?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  mkdirSync(input.home, { recursive: true });
  const source =
    input.sourceHome ??
    input.env?.CODEX_HOME ??
    process.env.CODEX_HOME ??
    join(homedir(), ".codex");
  for (const file of ["auth.json", "models_cache.json"]) {
    const from = join(source, file);
    const to = join(input.home, file);
    if (!existsSync(from) || existsSync(to)) continue;
    try {
      symlinkSync(from, to);
    } catch {
      // A home without the link still starts; the harness reports its own sign-in error.
    }
  }
  return { ...input.env, CODEX_HOME: input.home };
}

/** The model ids and each model's effort levels from `model/list` answers. */
export interface CodexModelList {
  models: string[];
  modelEffort: Record<string, string[]>;
}

/** MET-1040: the most `model/list` pages one read follows. */
export const CODEX_MODEL_PAGES_MAX = 20;

/** One `model/list` page: its visible and hidden ids apart, and the cursor of the next page. */
interface CodexModelPage {
  visible: string[];
  hidden: string[];
  modelEffort: Record<string, string[]>;
  nextCursor?: string;
}

/** Reads one `model/list` answer message. Undefined when it is an error or holds no list. */
function readModelPage(msg: Record<string, unknown>): CodexModelPage | undefined {
  const result = msg.result;
  if (!isRecord(result) || !Array.isArray(result.data)) return undefined;
  const page: CodexModelPage = { visible: [], hidden: [], modelEffort: {} };
  for (const model of result.data) {
    if (!isRecord(model) || typeof model.id !== "string") continue;
    // MET-1040: a hidden model is listed too, after the visible ones.
    (model.hidden === true ? page.hidden : page.visible).push(model.id);
    const levels = Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.flatMap((e) =>
          isRecord(e) && typeof e.reasoningEffort === "string" ? [e.reasoningEffort] : [],
        )
      : [];
    if (levels.length > 0) page.modelEffort[model.id] = levels;
  }
  if (typeof result.nextCursor === "string" && result.nextCursor !== "") {
    page.nextCursor = result.nextCursor;
  }
  return page;
}

/** The answer line with this id out of app-server output, parsed. */
function answerOf(stdout: string, id: number): Record<string, unknown> | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(msg) && msg.id === id) return msg;
  }
  return undefined;
}

/**
 * Reads one `model/list` answer (id 1 by default) out of app-server output: visible models
 * first in answer order, then hidden ones, and the next page's cursor when there is one.
 * Undefined when the output holds no answer or an error.
 */
export function parseCodexModelList(
  stdout: string,
  id = 1,
): (CodexModelList & { nextCursor?: string }) | undefined {
  const msg = answerOf(stdout, id);
  const page = msg === undefined ? undefined : readModelPage(msg);
  if (page === undefined) return undefined;
  return {
    models: [...page.visible, ...page.hidden],
    modelEffort: page.modelEffort,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

/** What one answer does: ask the next request with these params, or end with this value. */
type AppServerStep<T> = { next: Record<string, unknown> } | { done: T | { reason: string } };

/** How an app-server conversation asks, reads each answer and words its failures. */
interface AppServerAsk<T> {
  method: string;
  /** The first request's params. */
  params: Record<string, unknown>;
  /** Reads the answer message to request `id`: ask again, or end. */
  answer: (msg: Record<string, unknown>, id: number) => AppServerStep<T>;
  /**
   * The value when the conversation stops early with this reason: a timeout, an exit or a
   * start failure. Default: the reason.
   */
  stopped?: (reason: string) => T | { reason: string };
  /** "listed models": the reason reads "exited 3 before it <done>". */
  done: string;
  /** The reason when the server closed with no answer. */
  none: string;
}

/**
 * MET-343: starts `codex app-server` once and sends the handshake and a request on stdin.
 * MET-1040: each answer may ask a next request (ids 1, 2, 3 and on) on the same process, so
 * stdin stays open between them. When the last answer comes, stdin closes and the process
 * exits. The whole conversation shares one timeout. Its error output is never shown: it
 * could hold a secret. MET-353 reuses it for the rate limits.
 */
function appServer<T>(
  bin: string,
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number },
  ask: AppServerAsk<T>,
): Promise<T | { reason: string }> {
  const stopped = ask.stopped ?? ((reason: string) => ({ reason }));
  return new Promise((done) => {
    const child = spawn(bin, [...CODEX_MODEL_LIST_ARGV], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let id = 1;
    let rest = "";
    let answer: T | { reason: string } | undefined;
    let kill: NodeJS.Timeout | undefined;
    const send = (msgs: unknown[]) =>
      child.stdin.write(`${msgs.map((m) => JSON.stringify(m)).join("\n")}\n`);
    // The answer is kept; the promise settles when the process has exited.
    const settle = (value: T | { reason: string }) => {
      if (answer !== undefined) return;
      answer = value;
      clearTimeout(timer);
      // The server exits on stdin's end; a stuck one is killed shortly after.
      child.stdin.end();
      kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
    };
    // An early stop words its reason only when no answer has ended the conversation yet.
    const stop = (reason: string) => {
      if (answer === undefined) settle(stopped(reason));
    };
    const timer = setTimeout(() => {
      stop(`codex app-server timed out after ${options.timeoutMs / 1000} s`);
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      // Only whole lines are read; the last part waits for its line end.
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (answer !== undefined) return;
        const msg = answerOf(line, id);
        if (msg === undefined) continue;
        const step = ask.answer(msg, id);
        if ("done" in step) {
          settle(step.done);
          return;
        }
        id += 1;
        send([{ id, method: ask.method, params: step.next }]);
      }
    });
    let started = true;
    child.on("error", (e) => {
      started = false;
      stop(`codex app-server could not start: ${e.message}`);
      clearTimeout(kill);
      done(answer ?? { reason: e.message });
    });
    child.on("close", (code) => {
      if (!started) return;
      clearTimeout(kill);
      stop(`codex app-server exited ${code ?? 1} before it ${ask.done}`);
      done(answer ?? { reason: ask.none });
    });
    // A server that exits at once must not break the write.
    child.stdin.on("error", () => undefined);
    send([
      { id: 0, method: "initialize", params: { clientInfo: { name: "harnessd", version: "0" } } },
      { method: "initialized" },
      { id: 1, method: ask.method, params: ask.params },
    ]);
  });
}

/**
 * MET-343, MET-1040: the `model/list` read. One app server serves every page: the first
 * request asks for hidden models too, and each next one carries the answer's `nextCursor`,
 * up to CODEX_MODEL_PAGES_MAX pages. Visible models of every page come first, then hidden
 * ones. A failure on page 1 answers its reason; a later one keeps the pages already read
 * and calls `log` with the reason.
 */
export function codexModelList(
  bin: string,
  options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    timeoutMs: number;
    log?: (line: string) => void;
  },
): Promise<CodexModelList | { reason: string }> {
  const visible: string[] = [];
  const hidden: string[] = [];
  const modelEffort: Record<string, string[]> = {};
  let pages = 0;
  const list = (): CodexModelList => ({
    models: [...new Set([...visible, ...hidden])],
    modelEffort,
  });
  const partial = (reason: string): CodexModelList | { reason: string } => {
    if (pages === 0) return { reason };
    options.log?.(`codex model/list: kept ${pages} page(s): ${reason}`);
    return list();
  };
  const params = { includeHidden: true };
  return appServer<CodexModelList>(bin, options, {
    method: "model/list",
    params,
    answer: (msg) => {
      const page = readModelPage(msg);
      if (page === undefined) {
        return { done: partial("codex app-server answered model/list with an error") };
      }
      pages += 1;
      visible.push(...page.visible);
      hidden.push(...page.hidden);
      Object.assign(modelEffort, page.modelEffort);
      if (page.nextCursor === undefined) return { done: list() };
      if (pages >= CODEX_MODEL_PAGES_MAX) {
        return { done: partial(`stopped at ${CODEX_MODEL_PAGES_MAX} pages`) };
      }
      return { next: { ...params, cursor: page.nextCursor } };
    },
    stopped: partial,
    done: "listed models",
    none: "codex app-server listed no models",
  });
}

/** MET-353: the app-server request that reads the account's rate limits. It runs no model turn. */
export const CODEX_RATE_LIMITS_METHOD = "account/rateLimits/read";

/**
 * Reads the rate-limit windows out of an `account/rateLimits/read` answer (id 1): the
 * `rateLimits` snapshot's primary and secondary windows. `resetsAt` is Unix seconds.
 * Undefined when the output holds no answer or an error.
 */
export function parseCodexRateLimits(stdout: string): { windows: LimitWindow[] } | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(msg) || msg.id !== 1) continue;
    const result = msg.result;
    if (!isRecord(result) || !isRecord(result.rateLimits)) return undefined;
    const snapshot = result.rateLimits;
    const windows: LimitWindow[] = [];
    for (const key of ["primary", "secondary"] as const) {
      const w = snapshot[key];
      if (!isRecord(w) || typeof w.usedPercent !== "number") continue;
      if (typeof w.windowDurationMins !== "number") continue;
      const window: LimitWindow = {
        usedPercent: w.usedPercent,
        windowMinutes: w.windowDurationMins,
      };
      if (typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt)) {
        window.resetsAt = new Date(w.resetsAt * 1000).toISOString();
      }
      windows.push(window);
    }
    return { windows };
  }
  return undefined;
}

/**
 * MET-353: the no-token limit read. One `codex app-server` per read, the same argv, handshake,
 * env and timeout as the model list (D-077, D-031).
 */
export function codexRateLimits(
  bin: string,
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number },
): Promise<LimitRead> {
  return appServer<LimitRead>(bin, options, {
    method: CODEX_RATE_LIMITS_METHOD,
    params: {},
    answer: (msg) => ({
      done: parseCodexRateLimits(`${JSON.stringify(msg)}\n`) ?? {
        reason: `codex app-server answered ${CODEX_RATE_LIMITS_METHOD} with an error`,
      },
    }),
    done: "read the rate limits",
    none: "codex app-server read no rate limits",
  });
}

export function createCodexAdapter(options: CodexOptions = {}): HarnessAdapter {
  return {
    id: "codex",
    canResume: true,
    capabilities: CODEX_CAPABILITIES,
    start: (task, worktree) =>
      startProcessRun({
        task,
        worktree,
        bin: options.bin ?? process.env.HARNESSD_CODEX_BIN ?? "codex",
        argv: codexArgs(task, options, worktree),
        parser: (emit) => new CodexJsonParser(emit),
        ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(task.maxTurns === undefined ? {} : { maxTurns: task.maxTurns }),
      }),
  };
}

/**
 * One `-c mcp_servers.<name>={...}` per server in the run's Codex file (`RUN_FILES.codex`, else
 * the worktree's `.codex/config.toml`), and one
 * `-c skills.config=[...]` for its `[[skills.config]]` entries, which turn off withheld skills
 * (MET-286).
 */
function mcpOverrides(cwd: string): string[] {
  // MET-286: a worktree run's own file wins over a `.codex/config.toml` the repo may commit.
  const run = join(cwd, RUN_FILES.codex);
  const file = existsSync(run) ? run : join(cwd, ".codex", "config.toml");
  if (!existsSync(file)) return [];
  let config: Record<string, unknown>;
  try {
    config = parseToml(readFileSync(file, "utf8"));
  } catch {
    // A broken synced file must not stop the run; the run just has no MCP servers.
    return [];
  }
  const servers = config.mcp_servers;
  const args = isRecord(servers)
    ? Object.entries(servers).flatMap(([name, server]) =>
        isRecord(server) ? ["-c", `mcp_servers.${tomlKey(name)}=${inlineToml(server)}`] : [],
      )
    : [];
  const skills = isRecord(config.skills) ? config.skills.config : undefined;
  if (Array.isArray(skills) && skills.length > 0) {
    args.push("-c", `skills.config=${inlineToml(skills)}`);
  }
  return args;
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function tomlKey(key: string): string {
  return BARE_KEY.test(key) ? key : JSON.stringify(key);
}

/** A TOML inline value. A JSON string is a valid TOML basic string. */
function inlineToml(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(inlineToml).join(", ")}]`;
  if (isRecord(value)) {
    const pairs = Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${inlineToml(v)}`);
    return pairs.length === 0 ? "{}" : `{ ${pairs.join(", ")} }`;
  }
  return JSON.stringify(String(value));
}

/** Codex prints these while it retries; the run goes on, so they are logs, not failures. */
const TRANSIENT_ERROR = /^Reconnecting\.\.\./;
/** Transient reconnect events are filtered before classifying terminal failures. */
const USAGE_LIMIT = /usage[ _]limit|insufficient_quota|quota (?:exceeded|exhausted)/i;
const RATE_LIMIT =
  /\brate[ _-]?limit(?:ed\b|_error\b|_exceeded\b|\s+(?:reached|exceeded|hit)\b)|(?:HTTP|status)\s*429\b|\b429 Too Many Requests\b/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|not (logged|signed) in|log ?in again|codex login|authenticat|api key|token (has )?expired/i;

/** Sorts a failure message into a reason the human fixes outside the run. */
export function failureReason(message: string): RunFailureReason | undefined {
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

/** Codex can report either a retry interval or a dated retry time. */
function codexResetAt(message: string, now: number): string | undefined {
  const relative = /\btry again in (\d+) (second|minute|hour|day)s?\b/i.exec(message);
  if (relative?.[2] !== undefined) {
    const unitMs = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };
    const unit = relative[2].toLowerCase() as keyof typeof unitMs;
    const reset = new Date(now + Number(relative[1]) * unitMs[unit]);
    if (Number.isFinite(reset.getTime())) return reset.toISOString();
  }
  const absolute = /\btry again at (.+?)[.]?$/i.exec(message)?.[1];
  if (absolute === undefined) return undefined;
  const reset = Date.parse(absolute);
  return Number.isFinite(reset) ? new Date(reset).toISOString() : undefined;
}

type ItemPhase = "item.started" | "item.updated" | "item.completed";

/** Turns `codex exec --json` lines into adapter events and tracks run totals. */
class CodexJsonParser implements LineParser {
  #emit: (event: AdapterEvent) => void;
  #sessionId: string | undefined;
  #finalText: string | undefined;
  #tokens = emptyTokenUsage();
  /** Completed tool items, the turn count for the cap and the D-043 log line (D-045). */
  #turns = 0;
  /** One `turn.completed` per prompt marks a run that produced a turn. */
  #turnCompleted = 0;
  #failure: string | undefined;
  #lastStderr: string | undefined;
  /** Fallback ids for items the harness did not name: one `<harness>-<n>` per call. */
  #fallbackTools = 0;
  /** Ids of anonymous calls still open, one queue per input signature. */
  #pendingIds = new Map<string, string[]>();
  /** D-083: the reasoning text already streamed per item id, so an update sends only its tail. */
  #reasoningSeen = new Map<string, string>();
  #reasoningSeq = 0;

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
    if (line.trim() !== "") this.#lastStderr = line.trim();
  }

  turnCount(): number {
    return this.#turns;
  }

  outcome(exitCode: number | null): ParsedOutcome {
    const ok = this.#turnCompleted > 0 && this.#failure === undefined;
    const out: ParsedOutcome = { ok, tokens: { ...this.#tokens } };
    // A killed run never sends turn.completed, so its zeros mean "unknown", not "none" (MET-187).
    if (this.#turnCompleted === 0) out.usageUnknown = true;
    if (this.#turns > 0) out.turns = this.#turns;
    if (this.#sessionId !== undefined) out.sessionId = this.#sessionId;
    if (this.#finalText !== undefined) out.finalText = this.#finalText;
    const message = this.#failure ?? (!ok || exitCode !== 0 ? this.#lastStderr : undefined);
    const reason = message === undefined ? undefined : failureReason(message);
    if (reason !== undefined && message !== undefined) {
      out.reason = reason;
      out.error = `${REASON_PREFIX[reason]}: ${message}`;
      if (reason === "usage_limit") {
        out.limitMessage = message;
        const resetAt = codexResetAt(message, Date.now());
        if (resetAt !== undefined) out.resetAt = resetAt;
      }
    } else if (message !== undefined) {
      out.error = message;
    } else if (exitCode !== 0) {
      out.error = `exited with code ${exitCode}`;
    } else if (this.#turnCompleted === 0) {
      out.error = "no turn.completed event";
    }
    return out;
  }

  /** Handles one event; false means it is unknown and goes to the log as raw. */
  #event(value: Record<string, unknown>): boolean {
    switch (value.type) {
      case "thread.started":
        if (typeof value.thread_id === "string") this.#sessionId = value.thread_id;
        return true;
      case "turn.started":
        return true;
      case "turn.completed":
        this.#turn(value.usage);
        return true;
      case "turn.failed": {
        const error = isRecord(value.error) ? value.error.message : undefined;
        // The turn's own message is the final word, over an earlier error event.
        this.#failure = typeof error === "string" && error !== "" ? error : "turn failed";
        return true;
      }
      case "error": {
        const message = typeof value.message === "string" ? value.message : "";
        if (TRANSIENT_ERROR.test(message)) return false;
        this.#failure ??= message || "harness reported an error";
        return true;
      }
      case "item.started":
      case "item.updated":
      case "item.completed": {
        if (!isRecord(value.item)) return false;
        const handled = this.#item(value.type, value.item);
        if (handled && value.type === "item.completed" && countsAsTurn(value.item.type)) {
          this.#turns++;
        }
        return handled;
      }
      default:
        return false;
    }
  }

  #item(phase: ItemPhase, item: Record<string, unknown>): boolean {
    switch (item.type) {
      case "agent_message":
        if (phase === "item.completed" && typeof item.text === "string" && item.text !== "") {
          this.#finalText = item.text;
          this.#emit({ type: "text", text: item.text });
        }
        return true;
      case "reasoning":
        this.#reasoning(phase, item);
        return true;
      case "command_execution": {
        const command = typeof item.command === "string" ? item.command : "";
        const meta = classifyShell(command);
        // MET-279: the raw input is the command; started and completed keep one call id.
        const input = { command };
        const key = `command:${command}`;
        if (phase === "item.started") {
          const id = this.#startId(item, key);
          this.#tool({ id, name: "shell", summary: command, input, status: "running", ...meta });
        } else if (phase === "item.completed") {
          const id = this.#completedId(item, key);
          const exit = typeof item.exit_code === "number" ? item.exit_code : undefined;
          const failed = item.status === "failed" || (exit !== undefined && exit !== 0);
          this.#tool({
            id,
            name: "shell",
            summary: exit === undefined ? command : `${command} (exit ${exit})`,
            input,
            status: failed ? "error" : "done",
            ...meta,
            ...resultField(item.aggregated_output),
          });
        }
        return true;
      }
      case "file_change": {
        // Codex sends a file change only finished: one done event, with its paths as input.
        if (phase !== "item.completed") return true;
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes.flatMap((c) =>
          isRecord(c) && typeof c.path === "string" ? [c.path] : [],
        );
        this.#tool({
          id: this.#completedId(item, `file_change:${paths.join(",")}`),
          name: "edit",
          summary: paths.join(", "),
          input: paths,
          status: "done",
          kind: "edit",
          label: cutLabel("Edited ", basename(paths[0] ?? "") || "file"),
        });
        return true;
      }
      case "mcp_tool_call": {
        const server = typeof item.server === "string" ? item.server : "mcp";
        const tool = typeof item.tool === "string" ? item.tool : "tool";
        const args = item.arguments === undefined ? "" : (JSON.stringify(item.arguments) ?? "");
        const input = item.arguments ?? {};
        const key = `mcp:${server}.${tool}:${args}`;
        const meta: ToolClass = { kind: "mcp", label: cutLabel("Called ", `${server}.${tool}`) };
        if (phase === "item.started") {
          const id = this.#startId(item, key);
          this.#tool({
            id,
            name: `${server}.${tool}`,
            summary: args,
            input,
            status: "running",
            ...meta,
          });
        } else if (phase === "item.completed") {
          const id = this.#completedId(item, key);
          const error = mcpError(item.error);
          const failed = error !== undefined || item.status === "failed";
          this.#tool({
            id,
            name: `${server}.${tool}`,
            summary: args,
            input,
            status: failed ? "error" : "done",
            ...meta,
            ...resultField(error ?? item.result),
          });
        }
        return true;
      }
      case "web_search": {
        const query = typeof item.query === "string" ? item.query : "";
        const input = { query };
        const key = `web_search:${query}`;
        const meta: ToolClass = {
          kind: "web",
          label: cutLabel("Searched web ", `"${query}"`),
        };
        if (phase === "item.started") {
          const id = this.#startId(item, key);
          this.#tool({ id, name: "web_search", summary: query, input, status: "running", ...meta });
        } else if (phase === "item.completed") {
          const id = this.#completedId(item, key);
          this.#tool({
            id,
            name: "web_search",
            summary: query,
            input,
            status: item.status === "failed" ? "error" : "done",
            ...meta,
          });
        }
        return true;
      }
      case "collab_tool_call": {
        // D-083: an agent-spawn item. A later CLI may name more tools; each one is a subagent row.
        const prompt = typeof item.prompt === "string" ? item.prompt : "";
        const tool = typeof item.tool === "string" ? item.tool : "agent";
        const input = { tool, prompt };
        const key = `collab:${tool}:${prompt}`;
        const meta: ToolClass = {
          kind: "subagent",
          label: cutLabel("Agent ", `"${prompt === "" ? tool : prompt}"`),
        };
        if (phase === "item.started") {
          const id = this.#startId(item, key);
          this.#tool({ id, name: tool, summary: prompt, input, status: "running", ...meta });
        } else if (phase === "item.completed") {
          const id = this.#completedId(item, key);
          this.#tool({
            id,
            name: tool,
            summary: prompt,
            input,
            status: item.status === "failed" ? "error" : "done",
            ...meta,
          });
        }
        return true;
      }
      case "todo_list": {
        const items = Array.isArray(item.items) ? item.items : [];
        const input = { items };
        // The item texts stay the same as the list is ticked, so started and completed pair.
        const key = `todo:${todoKey(items)}`;
        const meta: ToolClass = { kind: "todo", label: "Updated plan", todos: codexTodos(items) };
        if (phase === "item.started") {
          const id = this.#startId(item, key);
          this.#tool({
            id,
            name: "todo",
            summary: todoSummary(items),
            input,
            status: "running",
            ...meta,
          });
        } else if (phase === "item.completed") {
          const id = this.#completedId(item, key);
          this.#tool({
            id,
            name: "todo",
            summary: todoSummary(items),
            input,
            status: "done",
            ...meta,
          });
        }
        return true;
      }
      default:
        // error warnings and future item types.
        return false;
    }
  }

  /** The item's own id, or a fresh `<harness>-<n>` that its completion will consume. */
  #startId(item: Record<string, unknown>, key: string): string {
    if (typeof item.id === "string" && item.id !== "") return item.id;
    const id = this.#newId();
    const pending = this.#pendingIds.get(key);
    if (pending === undefined) this.#pendingIds.set(key, [id]);
    else pending.push(id);
    return id;
  }

  /** The id of the open anonymous call this completion ends, or a fresh one when none is open. */
  #completedId(item: Record<string, unknown>, key: string): string {
    if (typeof item.id === "string" && item.id !== "") return item.id;
    const pending = this.#pendingIds.get(key);
    const id = pending?.shift();
    if (pending !== undefined && pending.length === 0) this.#pendingIds.delete(key);
    return id ?? this.#newId();
  }

  #newId(): string {
    return `codex-${++this.#fallbackTools}`;
  }

  /** D-083: reasoning text goes to its own events and never to `text` or `finalText`. */
  #reasoning(phase: ItemPhase, item: Record<string, unknown>): void {
    const text = typeof item.text === "string" ? item.text : "";
    const id =
      typeof item.id === "string" && item.id !== ""
        ? item.id
        : `codex-reasoning-${++this.#reasoningSeq}`;
    if (phase === "item.started") return;
    const seen = this.#reasoningSeen.get(id) ?? "";
    if (phase === "item.updated") {
      const tail = text.startsWith(seen) ? text.slice(seen.length) : text;
      if (tail !== "") {
        this.#reasoningSeen.set(id, text);
        this.#emit({ type: "reasoning_delta", id, text: tail });
      }
      return;
    }
    this.#reasoningSeen.delete(id);
    if (text.trim() === "") return;
    const headline = headlineOf(text);
    this.#emit({
      type: "reasoning",
      id,
      text,
      ...(headline === undefined ? {} : { headline }),
    });
  }

  #tool(call: {
    id: string;
    name: string;
    summary: string;
    input: unknown;
    status: ToolCallStatus;
    result?: string;
    kind?: ToolKind;
    label?: string;
    todos?: TodoItem[];
  }): void {
    this.#emit({ type: "tool", ...call, summary: oneLine(call.summary) });
  }

  #turn(usage: unknown): void {
    this.#turnCompleted++;
    // A turn with no usage still emits the running totals.
    const u = isRecord(usage) ? usage : {};
    const cached = count(u.cached_input_tokens);
    const add: TokenUsage = {
      input: Math.max(0, count(u.input_tokens) - cached),
      output: count(u.output_tokens),
      cacheRead: cached,
      cacheWrite: 0,
    };
    this.#tokens = {
      input: this.#tokens.input + add.input,
      output: this.#tokens.output + add.output,
      cacheRead: this.#tokens.cacheRead + add.cacheRead,
      cacheWrite: 0,
    };
    this.#emit({ type: "usage", tokens: { ...this.#tokens } });
  }

  #raw(line: string): void {
    this.#emit({ type: "log", stream: "stdout", line });
  }
}

/** Completed items that count as one turn for the cap and the D-043 log line (D-045). */
function countsAsTurn(type: unknown): boolean {
  return (
    type === "command_execution" ||
    type === "file_change" ||
    type === "mcp_tool_call" ||
    type === "web_search"
  );
}

/** The plan from a `todo_list` item: Codex marks only done, so the rest is pending. */
function codexTodos(items: unknown[]): TodoItem[] {
  return items.flatMap((i): TodoItem[] =>
    isRecord(i) && typeof i.text === "string" && i.text !== ""
      ? [{ text: i.text, status: i.completed === true ? "done" : "pending" }]
      : [],
  );
}

function todoSummary(items: unknown): string {
  const list = Array.isArray(items) ? items.filter(isRecord) : [];
  const done = list.filter((i) => i.completed === true).length;
  const texts = list.flatMap((i) => (typeof i.text === "string" ? [i.text] : []));
  return `${done}/${list.length} done: ${texts.join("; ")}`;
}

/** The item texts alone, so a ticked list pairs with the call it started. */
function todoKey(items: unknown[]): string {
  return items
    .flatMap((i) => (isRecord(i) && typeof i.text === "string" ? [i.text] : []))
    .join("|");
}

/** An MCP failure's text: a string, or the 0.171.0 `{ message }` shape. */
function mcpError(value: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (isRecord(value) && typeof value.message === "string" && value.message !== "") {
    return value.message;
  }
  return undefined;
}

/** A tool result as text, cut with `cutToolResult`; no field when the harness sent none. */
function resultField(value: unknown): { result?: string } {
  if (value === undefined || value === null) return {};
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? {} : { result: cutToolResult(text) };
}
