// One live harness session per coordinator thread (D-107): a Claude Code stream-json process,
// a Codex app-server, or an OpenCode serve server. The process is started on the thread's first
// turn and kept between turns, so two threads run turns at the same time, a message during a
// turn is steered or queued, and a background task outlives the turn and reports into the
// thread.
//
// A turn ends on the harness's own turn-complete event, never on process exit (D-107): the
// Claude Code `result`, the Codex `turn/completed`, or the OpenCode `session.idle`. A process
// that exits on its own between turns is a lost session: the next turn starts it again with
// --resume, thread/resume or the stored OpenCode session id.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  AdapterEvent,
  HarnessId,
  RunResult,
  RunStatus,
  TodoItem,
  TokenUsage,
  ToolCallStatus,
} from "@harnessd/shared";
import { cutToolResult, emptyTokenUsage } from "@harnessd/shared";
import {
  BASH_MAX_OUTPUT_LENGTH,
  claudeSessionArgs,
  StreamJsonParser,
} from "../adapters/claude-code.ts";
import {
  CODEX_SESSION_THREAD_OPTIONS,
  codexSessionArgs,
  codexSessionEnv,
} from "../adapters/codex.ts";
import {
  openCodeSessionArgs,
  openCodeSessionEnv,
  openCodeSessionModel,
} from "../adapters/opencode.ts";
import {
  count,
  isRecord,
  killProcessTree,
  oneLine,
  STALL_MS,
  stopTrackingProcess,
  trackProcess,
} from "../adapters/process.ts";
import { classifyShell, classifyTool, cutLabel, headlineOf } from "../adapters/tool-kind.ts";

/** One chat turn's wall-clock budget in a live session. A turn is stopped like a timeout. */
export const CHAT_SESSION_TURN_MS = 30 * 60_000;

/** How long an interrupt waits for the harness's own result before the caller kills the tree. */
export const CHAT_SESSION_INTERRUPT_GRACE_MS = 2_000;

/** How long a harness-started turn may stay quiet with no open call before it is recorded. */
export const CHAT_SESSION_BACKGROUND_SETTLE_MS = 2_000;

/** One subagent progress line: enough for the row to show elapsed and quiet time (D-107). */
export interface ChatSessionProgress {
  callId: string;
  tool: string;
  elapsedMs: number;
  idleMs: number;
}

/** What the chat receives from a live session, in order. */
export interface ChatSessionEvent {
  /** One harness event of the current turn. */
  event?: AdapterEvent;
  /** The current turn completed on the harness's result event, after open subagents settled. */
  result?: RunResult;
  /** A harness-started turn began after the last turn ended. Record it with origin background. */
  background?: true;
  /** The harness compacted the session itself. The session stays live. */
  compaction?: { summary: string };
  /** A subagent call is quiet. Progress only; the turn is not stopped. */
  progress?: ChatSessionProgress;
  /** The process exited on its own or was stopped. */
  exit?: { code: number | null; error?: string };
}

export interface ChatSessionOptions {
  /** The harness this thread runs on. */
  harness?: HarnessId;
  /** The owner's checkout the harness runs in (D-074). */
  worktree: string;
  /** The harness's CLI binary. */
  bin: string;
  /**
   * A folder that outlives the process for harness state (Codex's thread store). The daemon
   * gives each thread its own, so thread/resume survives an idle reap or daemon restart.
   */
  stateDir?: string;
  /** Tests pass a full argv; production leaves it out and builds the harness's argv. */
  args?: string[];
  /** Extra environment, merged over process.env. */
  env?: Record<string, string>;
  model?: string;
  effort?: string;
  permissionMode?: string;
  skipPermissions?: boolean;
  /** The session to continue, from the thread's sidecar. */
  resumeSessionId?: string;
  /** No event for this long is a stall. Default STALL_MS (10 min). */
  stallMs?: number;
  /** One turn's budget. Default CHAT_SESSION_TURN_MS. */
  turnBudgetMs?: number;
  /** Time between SIGTERM and SIGKILL on a tree kill. */
  killGraceMs?: number;
  /** How long an interrupt waits before the caller kills the tree. */
  interruptGraceMs?: number;
  /** Quiet time that records a harness-started turn with no result. */
  backgroundSettleMs?: number;
  onEvent: (event: ChatSessionEvent) => void;
  log: (line: string) => void;
}

/** The live session the chat drives. One per thread (D-107). */
export interface ChatSession {
  /** True while the harness process is alive. */
  live(): boolean;
  /** The harness's session id, once it reported one. */
  sessionId(): string | undefined;
  /** Starts the process. Idempotent; a lost session starts again. */
  start(): void;
  /** Writes one owner message; false when there is no live process to take it. */
  send(text: string): Promise<boolean>;
  /** True when a message during a turn reaches the running turn, false when the harness queues it. */
  steersWhileBusy(): boolean;
  /** Requests an interrupt and keeps the process when the harness takes it. */
  interrupt(): Promise<boolean>;
  /** Kills the process tree and keeps the session id for the next start. */
  stop(): Promise<void>;
  /** True while an owner or harness-started turn runs. */
  busy(): boolean;
  /** True while a task a turn launched in the background is still running (D-107). */
  backgroundOpen(): boolean;
  /** When the oldest running background task started, if any. */
  backgroundSince(): number | undefined;
  /** The last turn or background event. */
  lastActivity(): number;
}

interface OpenCall {
  tool: string;
  /** The call's raw input, so a dead process can settle it as interrupted. */
  input: unknown;
  /** The D-083 kind fields, kept for the interrupted settle. */
  meta: EventToolMeta;
  /** A foreground subagent keeps its turn open (D-107). */
  subagent: boolean;
  /** A background call may outlive the turn and blocks the idle reap. */
  background: boolean;
  startedAt: number;
  /** The task id a background launch reported; its notification ends the call. */
  taskId?: string;
}

/** The kind fields one tool event carries (D-083), kept across the launch result. */
type EventToolMeta = Pick<
  Extract<AdapterEvent, { type: "tool" }>,
  "kind" | "label" | "todos" | "parentId"
>;

function eventMeta(event: Extract<AdapterEvent, { type: "tool" }>): EventToolMeta {
  return {
    ...(event.kind === undefined ? {} : { kind: event.kind }),
    ...(event.label === undefined ? {} : { label: event.label }),
    ...(event.todos === undefined ? {} : { todos: event.todos }),
    ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
  };
}

type Phase = "idle" | "owner" | "background";

/** The result a turn reports when the harness did not give one. */
function fallbackResult(
  status: RunStatus,
  tokens: TokenUsage,
  error: string,
  extra: Partial<RunResult> = {},
): RunResult {
  return { status, exitCode: null, durationMs: 0, tokens, error, ...extra };
}

/** Reads the summary text from a Claude Code compaction line, when it carries one. */
function compactionSummary(value: Record<string, unknown>): string | undefined {
  for (const key of ["summary", "content", "message", "text"]) {
    const text = value[key];
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  const metadata = value.compact_metadata ?? value.compactMetadata;
  if (typeof metadata === "object" && metadata !== null) {
    const summary = (metadata as Record<string, unknown>).summary;
    if (typeof summary === "string" && summary.trim() !== "") return summary.trim();
  }
  return undefined;
}

/** True when a tool call's input asks the harness to run it in the background. */
export function runsInBackground(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const value = input as Record<string, unknown>;
  return (
    value.run_in_background === true || value.runInBackground === true || value.background === true
  );
}

/** The task id a background launch or notification names, when it names one. */
export function taskIdFromText(text: string): string | undefined {
  const xml = /<task[_-]?id>\s*([^<\s]+)\s*<\/task[_-]?id>/i.exec(text)?.[1];
  if (xml !== undefined && xml !== "") return xml;
  const json = /"task[_-]?id"\s*:\s*"([^"]+)"/i.exec(text)?.[1];
  if (json !== undefined && json !== "") return json;
  const keyed = /\btask[_-]?id\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)/i.exec(text)?.[1];
  return keyed === undefined || keyed === "" ? undefined : keyed;
}

/**
 * The task notification Claude Code sends when a background task finishes or fails after
 * its turn ended. The launch tool_result is only a confirmation; this is the report (D-107).
 */
export function taskNotification(raw: string): { taskId?: string } | undefined {
  if (!/task[_-]notification/i.test(raw)) return undefined;
  const taskId = taskIdFromText(raw);
  return taskId === undefined ? {} : { taskId };
}

/** Turns one stream-json line into adapter events and tracks the turn lifecycle (D-107). */
class ClaudeChatSession implements ChatSession {
  readonly #options: ChatSessionOptions;
  readonly #parser: StreamJsonParser;
  #child: ChildProcess | undefined;
  #phase: Phase = "idle";
  #pendingResult: RunResult | undefined;
  #open = new Map<string, OpenCall>();
  #background = new Map<string, OpenCall>();
  #last = Date.now();
  #turnStartedAt = 0;
  #sessionId: string | undefined;
  #stallTimer: NodeJS.Timeout | undefined;
  #budgetTimer: NodeJS.Timeout | undefined;
  #backgroundTimer: NodeJS.Timeout | undefined;
  /** True once a harness-started turn produced model output, so it waits for its result. */
  #backgroundSawTurn = false;
  #turnDone: (() => void) | undefined;
  #stopping = false;
  #ignoreNextResult = false;

  constructor(options: ChatSessionOptions) {
    this.#options = options;
    this.#sessionId = options.resumeSessionId;
    this.#parser = new StreamJsonParser((event) => this.#adapter(event));
  }

  live(): boolean {
    return this.#child !== undefined;
  }

  /** Claude Code takes another user message on stdin while a turn runs. */
  steersWhileBusy(): boolean {
    return true;
  }

  sessionId(): string | undefined {
    return this.#parser.sessionId ?? this.#sessionId;
  }

  busy(): boolean {
    return this.#phase !== "idle";
  }

  backgroundOpen(): boolean {
    return this.#background.size > 0;
  }

  backgroundSince(): number | undefined {
    let oldest: number | undefined;
    for (const call of this.#background.values()) {
      if (oldest === undefined || call.startedAt < oldest) oldest = call.startedAt;
    }
    return oldest;
  }

  lastActivity(): number {
    return this.#last;
  }

  start(): void {
    if (this.#child !== undefined) return;
    this.#stopping = false;
    const argv =
      this.#options.args ??
      claudeSessionArgs(
        {
          ...(this.#options.resumeSessionId === undefined
            ? {}
            : { resumeSessionId: this.#options.resumeSessionId }),
          ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
          ...(this.#options.effort === undefined ? {} : { effort: this.#options.effort }),
          ...(this.#options.permissionMode === undefined
            ? {}
            : { permissionMode: this.#options.permissionMode }),
          ...(this.#options.skipPermissions === undefined
            ? {}
            : { skipPermissions: this.#options.skipPermissions }),
        },
        this.#options.worktree,
      );
    let child: ChildProcess;
    try {
      child = spawn(this.#options.bin, argv, {
        cwd: this.#options.worktree,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...this.#options.env,
          // D-045: about 5k tokens of one Bash result, as every Claude Code run.
          BASH_MAX_OUTPUT_LENGTH,
        },
      });
    } catch (error) {
      this.#emit({
        exit: { code: null, error: error instanceof Error ? error.message : String(error) },
      });
      return;
    }
    this.#child = child;
    trackProcess(child);
    this.#last = Date.now();
    this.#emit({
      event: {
        type: "start",
        taskId: `coordinator-chat-${process.pid}-${Date.now()}`,
        pid: child.pid ?? 0,
        argv: [this.#options.bin, ...argv],
        cwd: this.#options.worktree,
      },
    });
    this.#readLines(child);
    this.#armStall();
    child.on("error", (error) => {
      this.#options.log(`coordinator chat: the live session failed: ${error.message}`);
    });
    child.on("exit", (code) => this.#exit(code));
  }

  async send(text: string): Promise<boolean> {
    const child = this.#child;
    if (child === undefined || child.stdin === null || !child.stdin.writable) return false;
    // Claude Code stream-json input: one user message per line (D-107).
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
    });
    try {
      child.stdin.write(`${line}\n`);
    } catch {
      return false;
    }
    this.#last = Date.now();
    if (this.#phase === "idle") {
      this.#phase = "owner";
      this.#turnStartedAt = this.#last;
      this.#pendingResult = undefined;
      this.#armBudget();
      this.#armStall();
    }
    return true;
  }

  async interrupt(): Promise<boolean> {
    if (this.#phase === "idle") return true;
    const child = this.#child;
    if (child === undefined) return false;
    const done = new Promise<boolean>((resolve) => {
      this.#turnDone = () => resolve(true);
      const timer = setTimeout(() => resolve(false), this.#options.interruptGraceMs ?? 2_000);
      timer.unref();
    });
    try {
      // The docs: SIGINT ends the turn; SIGTERM leaves it unfinished (D-107).
      child.kill("SIGINT");
    } catch {
      return false;
    }
    const ended = await done;
    this.#turnDone = undefined;
    return ended;
  }

  async stop(): Promise<void> {
    const wasBusy = this.#phase !== "idle";
    this.#stopping = true;
    if (wasBusy) this.#finish(fallbackResult("cancelled", this.#tokens(), "cancelled"));
    this.#phase = "idle";
    await this.#kill();
    this.#emit({ exit: { code: null, error: "stopped" } });
  }

  #readLines(child: ChildProcess): void {
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (stdout !== null) {
      let buffer = "";
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          this.#line(buffer.slice(0, newline).replace(/\r$/, ""));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      });
      stdout.on("end", () => {
        if (buffer !== "") this.#line(buffer);
        buffer = "";
      });
      stdout.on("error", () => {});
    }
    if (stderr !== null) {
      let buffer = "";
      stderr.setEncoding("utf8");
      stderr.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          if (line.trim() !== "") {
            this.#parser.stderr?.(line);
            this.#emit({ event: { type: "log", stream: "stderr", line } });
          }
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      });
      stderr.on("end", () => {
        buffer = "";
      });
      stderr.on("error", () => {});
    }
  }

  #line(raw: string): void {
    const line = raw.trim();
    if (line === "") return;
    this.#last = Date.now();
    this.#armStall();
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.#parser.line(raw);
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      this.#parser.line(raw);
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      record.type === "system" &&
      typeof record.subtype === "string" &&
      /compact/i.test(record.subtype)
    ) {
      this.#parser.line(raw);
      const summary = compactionSummary(record);
      this.#emit({
        compaction: { summary: summary ?? "Claude Code compacted this thread's session." },
      });
      return;
    }
    if (record.type === "system") {
      // init and other system lines carry no turn.
      this.#parser.line(raw);
      this.#sessionId = this.#parser.sessionId ?? this.#sessionId;
      return;
    }
    if (record.type !== "result") {
      const note = taskNotification(raw);
      if (note !== undefined) {
        // A completed background task reports here; its launch result already settled.
        this.#completeBackground(note.taskId);
        if (this.#phase === "idle") this.#beginBackground();
        this.#parser.line(raw);
        this.#sessionId = this.#parser.sessionId ?? this.#sessionId;
        this.#armBackgroundSettle();
        return;
      }
    }
    if (record.type === "result") {
      if (this.#ignoreNextResult) {
        this.#ignoreNextResult = false;
        return;
      }
      if (this.#phase === "idle") this.#beginBackground();
      this.#parser.line(raw);
      this.#sessionId = this.#parser.sessionId ?? this.#sessionId;
      const outcome = this.#parser.outcome(0);
      const result: RunResult = {
        status: outcome.ok ? "ok" : outcome.limited ? "limited" : "error",
        exitCode: 0,
        durationMs: Math.max(0, Date.now() - this.#turnStartedAt),
        tokens: outcome.tokens,
        ...(outcome.sessionId === undefined ? {} : { sessionId: outcome.sessionId }),
        ...(outcome.finalText === undefined ? {} : { finalText: outcome.finalText }),
        ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }),
        ...(outcome.turns === undefined ? {} : { turns: outcome.turns }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        ...(outcome.resetAt === undefined ? {} : { resetAt: outcome.resetAt }),
        ...(outcome.limitMessage === undefined ? {} : { limitMessage: outcome.limitMessage }),
      };
      this.#pendingResult = result;
      this.#maybeComplete();
      return;
    }
    if (this.#phase === "idle") this.#beginBackground();
    if (record.type === "assistant" || record.type === "stream_event") {
      this.#backgroundSawTurn = true;
    }
    this.#parser.line(raw);
    this.#sessionId = this.#parser.sessionId ?? this.#sessionId;
    this.#armBackgroundSettle();
  }

  #beginBackground(): void {
    this.#phase = "background";
    this.#turnStartedAt = Date.now();
    this.#pendingResult = undefined;
    this.#backgroundSawTurn = false;
    this.#emit({ background: true });
    this.#armBudget();
    this.#armBackgroundSettle();
  }

  #adapter(event: AdapterEvent): void {
    if (event.type === "tool" && event.id !== undefined) {
      if (event.status === "running") {
        const background = runsInBackground(event.input);
        const call: OpenCall = {
          tool: event.name,
          input: event.input,
          meta: eventMeta(event),
          subagent: event.kind === "subagent" && !background,
          background,
          startedAt: Date.now(),
        };
        this.#open.set(event.id, call);
        // The same object is in both maps, so the launch result can name the task id.
        if (background) this.#background.set(event.id, call);
      } else {
        const call = this.#open.get(event.id);
        this.#open.delete(event.id);
        if (call?.background === true) {
          // Claude Code settles a background call at launch with a confirmation. The task
          // keeps running; only its task notification ends it (D-107).
          const taskId = taskIdFromText(event.result ?? "");
          if (taskId !== undefined) call.taskId = taskId;
        } else {
          this.#background.delete(event.id);
        }
      }
    }
    this.#emit({ event });
    if (event.type === "tool" && event.status !== "running") this.#maybeComplete();
  }

  /** Removes the background task a task notification reported; the oldest matches a bare one. */
  #completeBackground(taskId?: string): void {
    if (this.#background.size === 0) return;
    if (taskId !== undefined) {
      for (const [id, call] of this.#background) {
        if (call.taskId === taskId) {
          this.#background.delete(id);
          return;
        }
      }
    }
    let oldest: [string, OpenCall] | undefined;
    for (const entry of this.#background) {
      if (taskId !== undefined && entry[1].taskId !== undefined) continue;
      if (oldest === undefined || entry[1].startedAt < oldest[1].startedAt) oldest = entry;
    }
    if (oldest !== undefined) this.#background.delete(oldest[0]);
  }

  /** Settles every open call when the process dies; no further event can arrive. */
  #interruptOpenCalls(): void {
    for (const [id, call] of this.#open) {
      this.#emit({
        event: {
          type: "tool",
          id,
          name: call.tool,
          summary: "",
          input: call.input,
          status: "interrupted",
          ...call.meta,
        },
      });
    }
    this.#open.clear();
    this.#background.clear();
  }

  /** Ends the turn on the harness result, once no foreground subagent call is open. */
  #maybeComplete(): void {
    if (this.#pendingResult === undefined) return;
    if ([...this.#open.values()].some((call) => call.subagent)) return;
    const result = this.#pendingResult;
    this.#pendingResult = undefined;
    this.#finish(result);
  }

  #finish(result: RunResult): void {
    if (this.#phase === "idle" && this.#pendingResult === undefined) return;
    this.#phase = "idle";
    this.#pendingResult = undefined;
    this.#clearTimers();
    this.#backgroundTimer = undefined;
    this.#turnDone?.();
    this.#emit({ result });
  }

  #exit(code: number | null): void {
    const pid = this.#child?.pid;
    if (pid !== undefined) stopTrackingProcess(pid);
    this.#child = undefined;
    this.#clearTimers();
    if (this.#phase !== "idle") {
      // A dead process sends no tool_result: settle every open call, then finish with the
      // result it already reported. Otherwise a pending result would hang the turn (R2).
      const pending = this.#pendingResult;
      this.#interruptOpenCalls();
      this.#finish(
        pending ??
          (this.#stopping
            ? fallbackResult("cancelled", this.#tokens(), "cancelled", { exitCode: code })
            : fallbackResult("error", this.#tokens(), "the harness process exited", {
                exitCode: code,
              })),
      );
    }
    this.#phase = "idle";
    this.#emit({ exit: { code } });
  }

  #tokens(): TokenUsage {
    return this.#parser.tokens();
  }

  #emit(event: ChatSessionEvent): void {
    try {
      this.#options.onEvent(event);
    } catch (error) {
      this.#options.log(`coordinator chat: a live session event failed: ${String(error)}`);
    }
  }

  #armStall(): void {
    clearTimeout(this.#stallTimer);
    if (this.#child === undefined) return;
    const stallMs = this.#options.stallMs ?? STALL_MS;
    if (!Number.isFinite(stallMs) || stallMs <= 0) return;
    this.#stallTimer = setTimeout(() => this.#stall(stallMs), stallMs);
    this.#stallTimer.unref();
  }

  /** A quiet subagent is progress, not a stall (D-107). A quiet turn with no subagent stops. */
  #stall(stallMs: number): void {
    const idleMs = Math.max(stallMs, Date.now() - this.#last);
    const quiet = [...this.#open.values()].filter((call) => call.subagent || call.background);
    if (quiet.length > 0) {
      for (const [callId, call] of this.#open) {
        if (!call.subagent && !call.background) continue;
        this.#emit({
          progress: {
            callId,
            tool: call.tool,
            elapsedMs: Date.now() - call.startedAt,
            idleMs,
          },
        });
      }
      this.#armStall();
      return;
    }
    if (this.#phase === "idle") {
      this.#armStall();
      return;
    }
    this.#ignoreNextResult = true;
    this.#options.log(
      `coordinator chat: the live session stalled (no output for ${Math.round(stallMs / 60_000)} min)`,
    );
    void this.#stopTurn(
      fallbackResult("error", this.#tokens(), "stalled (no output for 10 min)", {
        reason: "stalled",
      }),
    );
  }

  #armBudget(): void {
    clearTimeout(this.#budgetTimer);
    const budgetMs = this.#options.turnBudgetMs ?? CHAT_SESSION_TURN_MS;
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
    this.#budgetTimer = setTimeout(() => {
      if (this.#phase === "idle") return;
      this.#ignoreNextResult = true;
      void this.#stopTurn(
        fallbackResult("timeout", this.#tokens(), `budget of ${budgetMs}ms exceeded`),
      );
    }, budgetMs);
    this.#budgetTimer.unref();
  }

  /** Stops a turn the watchdog ended: record it now, then end the process tree. */
  #stopTurn(result: RunResult): void {
    if (this.#phase === "idle") return;
    this.#stopping = true;
    void this.#kill();
    this.#finish(result);
  }

  /** Kills the process tree and keeps the session id; emits no result of its own. */
  async #kill(): Promise<void> {
    this.#clearTimers();
    const pid = this.#child?.pid;
    if (pid !== undefined) {
      await killProcessTree(pid, this.#options.killGraceMs ?? 5_000).catch(() => undefined);
      stopTrackingProcess(pid);
    }
    this.#child = undefined;
  }

  #armBackgroundSettle(): void {
    clearTimeout(this.#backgroundTimer);
    if (this.#phase !== "background") return;
    this.#backgroundTimer = setTimeout(() => {
      if (this.#phase !== "background") return;
      if (this.#backgroundSawTurn) return;
      if ([...this.#open.values()].some((call) => call.subagent)) return;
      this.#finish(fallbackResult("ok", this.#tokens(), ""));
    }, this.#options.backgroundSettleMs ?? CHAT_SESSION_BACKGROUND_SETTLE_MS);
    this.#backgroundTimer.unref();
  }

  #clearTimers(): void {
    clearTimeout(this.#stallTimer);
    clearTimeout(this.#budgetTimer);
    clearTimeout(this.#backgroundTimer);
  }
}

interface JsonRpcMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
}

interface CodexToolCall {
  tool: string;
  input: unknown;
  meta: EventToolMeta;
  subagent: boolean;
  startedAt: number;
}

/** The text of one Codex reasoning/content array, for the reasoning row. */
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value
      .map(contentText)
      .filter((text) => text !== "")
      .join("\n");
  if (isRecord(value) && typeof value.text === "string") return value.text;
  return "";
}

/** A Codex item status as a tool call status. */
function codexToolStatus(value: unknown): ToolCallStatus {
  if (value === "failed" || value === "declined") return "error";
  if (value === "inProgress" || value === "running" || value === "pending") return "running";
  return "done";
}

/**
 * One thread's live `codex app-server` (D-107). It keeps the JSON-RPC process between turns:
 * `thread/start` or `thread/resume`, then `turn/start`; a message during a turn is
 * `turn/steer`, and stop is `turn/interrupt`. A turn ends on `turn/completed`, never on exit.
 */
class CodexChatSession implements ChatSession {
  readonly #options: ChatSessionOptions;
  #child: ChildProcess | undefined;
  #phase: Phase = "idle";
  #last = Date.now();
  #turnStartedAt = 0;
  #sessionId: string | undefined;
  #threadId: string | undefined;
  #turnId: string | undefined;
  #thread: Promise<string> | undefined;
  #ready: Promise<void> | undefined;
  #resolveReady: (() => void) | undefined;
  #rejectReady: ((error: Error) => void) | undefined;
  #nextId = 1;
  #requests = new Map<number, (message: JsonRpcMessage) => void>();
  /** Deliveries run in order, so a second message sees the first turn's id. */
  #deliveries: Promise<void> = Promise.resolve();
  #open = new Map<string, CodexToolCall>();
  #seenItems = new Set<string>();
  #tokens = emptyTokenUsage();
  #lastText: string | undefined;
  #failure: string | undefined;
  #pendingResult: RunResult | undefined;
  #stallTimer: NodeJS.Timeout | undefined;
  #budgetTimer: NodeJS.Timeout | undefined;
  #backgroundTimer: NodeJS.Timeout | undefined;
  #turnDone: (() => void) | undefined;
  #stopping = false;
  #temporaryHome: string | undefined;

  constructor(options: ChatSessionOptions) {
    this.#options = options;
    this.#sessionId = options.resumeSessionId;
  }

  live(): boolean {
    return this.#child !== undefined;
  }

  steersWhileBusy(): boolean {
    return true;
  }

  sessionId(): string | undefined {
    return this.#sessionId;
  }

  busy(): boolean {
    return this.#phase !== "idle";
  }

  /** Codex's background terminals are experimental; a background subagent is a gap (PARITY). */
  backgroundOpen(): boolean {
    return false;
  }

  backgroundSince(): number | undefined {
    return undefined;
  }

  lastActivity(): number {
    return this.#last;
  }

  start(): void {
    if (this.#child !== undefined) return;
    this.#stopping = false;
    const argv =
      this.#options.args ??
      codexSessionArgs({
        cwd: this.#options.worktree,
        ...(this.#options.effort === undefined ? {} : { effort: this.#options.effort }),
      });
    let home = this.#options.stateDir;
    if (home === undefined) {
      home = mkdtempSync(join(tmpdir(), "harnessd-codex-chat-"));
      this.#temporaryHome = home;
    }
    const env = codexSessionEnv({
      home,
      env: { ...process.env, ...this.#options.env },
    });
    let child: ChildProcess;
    try {
      child = spawn(this.#options.bin, argv, {
        cwd: this.#options.worktree,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      this.#emit({
        exit: { code: null, error: error instanceof Error ? error.message : String(error) },
      });
      return;
    }
    this.#child = child;
    trackProcess(child);
    this.#last = Date.now();
    this.#emit({
      event: {
        type: "start",
        taskId: `coordinator-chat-${process.pid}-${Date.now()}`,
        pid: child.pid ?? 0,
        argv: [this.#options.bin, ...argv],
        cwd: this.#options.worktree,
      },
    });
    this.#ready = new Promise((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    // A rejected start must not surface as an unhandled rejection.
    void this.#ready.catch(() => undefined);
    this.#readLines(child);
    this.#armStall();
    child.on("error", (error) => {
      this.#options.log(`coordinator chat: the Codex app-server failed: ${error.message}`);
      this.#rejectReady?.(error);
    });
    child.on("exit", (code) => this.#exit(code));
    this.#write({
      id: 0,
      method: "initialize",
      params: { clientInfo: { name: "harnessd", version: "0" } },
    });
    this.#write({ method: "initialized" });
  }

  send(text: string): Promise<boolean> {
    if (this.#child === undefined) return Promise.resolve(false);
    if (this.#phase === "idle") this.#beginOwner();
    // The delivery outcome decides whether the chat records the message as steered or
    // queues it for the next turn (D-107). Sends run one after another so a steer sees the
    // turn the previous send started.
    const delivery = this.#deliveries.then(() => this.#deliver(text));
    const settled = delivery.then(
      (ok) => ok,
      (error: unknown) => {
        this.#failDelivery(error);
        return false;
      },
    );
    this.#deliveries = settled.then(() => undefined);
    return settled;
  }

  async interrupt(): Promise<boolean> {
    if (this.#phase === "idle") return true;
    // A message sent just now may still be starting the turn; wait for its answer.
    await this.#deliveries.catch(() => undefined);
    const turnId = this.#turnId;
    const threadId = this.#threadId;
    if (turnId === undefined || threadId === undefined) return false;
    const ended = new Promise<boolean>((resolve) => {
      this.#turnDone = () => resolve(true);
      const timer = setTimeout(() => resolve(false), this.#options.interruptGraceMs ?? 2_000);
      timer.unref();
    });
    const answer = await this.#request("turn/interrupt", { threadId, turnId });
    if (answer === undefined) {
      this.#turnDone = undefined;
      return false;
    }
    const done = await ended;
    this.#turnDone = undefined;
    return done;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#phase !== "idle") {
      this.#finish(fallbackResult("cancelled", this.#tokens, "cancelled"));
    }
    this.#phase = "idle";
    await this.#kill();
    this.#emit({ exit: { code: null, error: "stopped" } });
  }

  async #deliver(text: string): Promise<boolean> {
    const ready = this.#ready;
    if (ready === undefined) return false;
    await ready;
    const threadId = await this.#threadReady();
    if (this.#turnId !== undefined) {
      const answer = await this.#request("turn/steer", {
        threadId,
        expectedTurnId: this.#turnId,
        input: [{ type: "text", text }],
      });
      if (answer === undefined) {
        // The turn may have just ended or rejected the steer. Tell the caller so it queues
        // the message for the next turn instead of losing it.
        this.#options.log("coordinator chat: Codex could not steer");
        return false;
      }
      return true;
    }
    const answer = await this.#request("turn/start", {
      threadId,
      input: [{ type: "text", text }],
      ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
      ...(this.#options.effort === undefined ? {} : { effort: this.#options.effort }),
    });
    if (answer === undefined) {
      this.#finish(fallbackResult("error", this.#tokens, "Codex did not start the turn"));
      return false;
    }
    const turn = isRecord(answer.turn) ? answer.turn : {};
    if (typeof turn.id === "string") this.#turnId = turn.id;
    return true;
  }

  #threadReady(): Promise<string> {
    const existing = this.#threadId;
    if (existing !== undefined) return Promise.resolve(existing);
    this.#thread ??= (async () => {
      const resume = this.#options.resumeSessionId ?? this.#sessionId;
      const params = {
        ...(resume === undefined ? {} : { threadId: resume }),
        cwd: this.#options.worktree,
        ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
        ...CODEX_SESSION_THREAD_OPTIONS,
      };
      let answer = await this.#request(
        resume === undefined ? "thread/start" : "thread/resume",
        params,
      );
      // A stored thread can be gone (a cleaned home): start a new one rather than hang.
      if (answer === undefined && resume !== undefined) {
        answer = await this.#request("thread/start", {
          cwd: this.#options.worktree,
          ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
          ...CODEX_SESSION_THREAD_OPTIONS,
        });
      }
      const thread = answer !== undefined && isRecord(answer.thread) ? answer.thread : {};
      const id = typeof thread.id === "string" ? thread.id : resume;
      if (id === undefined || id === "") {
        this.#thread = undefined;
        throw new Error("Codex did not return a thread id");
      }
      this.#threadId = id;
      this.#sessionId = id;
      return id;
    })();
    return this.#thread;
  }

  #beginOwner(): void {
    this.#phase = "owner";
    this.#turnStartedAt = Date.now();
    this.#pendingResult = undefined;
    this.#lastText = undefined;
    this.#turnId = undefined;
    this.#armBudget();
    this.#armStall();
  }

  #beginBackground(): void {
    this.#phase = "background";
    this.#turnStartedAt = Date.now();
    this.#pendingResult = undefined;
    this.#lastText = undefined;
    this.#emit({ background: true });
    this.#armBudget();
  }

  #failDelivery(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.#options.log(`coordinator chat: a Codex message failed: ${message}`);
    if (this.#phase !== "idle") {
      this.#finish(fallbackResult("error", this.#tokens, message));
    }
  }

  #readLines(child: ChildProcess): void {
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (stdout !== null) {
      let buffer = "";
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          this.#line(buffer.slice(0, newline).replace(/\r$/, ""));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      });
      stdout.on("end", () => {
        if (buffer !== "") this.#line(buffer);
        buffer = "";
      });
      stdout.on("error", () => {});
    }
    if (stderr !== null) {
      let buffer = "";
      stderr.setEncoding("utf8");
      stderr.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          if (line.trim() !== "") this.#options.log(`coordinator chat: codex: ${line.trim()}`);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      });
      stderr.on("end", () => {
        buffer = "";
      });
      stderr.on("error", () => {});
    }
  }

  #line(raw: string): void {
    const line = raw.trim();
    if (line === "") return;
    this.#last = Date.now();
    this.#armStall();
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.#options.log(`coordinator chat: codex app-server: ${line}`);
      return;
    }
    if (!isRecord(value)) return;
    const message = value as JsonRpcMessage;
    if (typeof message.id === "number") {
      const pending = this.#requests.get(message.id);
      if (pending !== undefined) {
        this.#requests.delete(message.id);
        pending(message);
        return;
      }
      if (message.id === 0) {
        if (message.error === undefined) this.#resolveReady?.();
        else {
          this.#options.log(
            `coordinator chat: the Codex app-server did not initialize: ${
              message.error.message ?? "unknown error"
            }`,
          );
          this.#rejectReady?.(new Error(message.error.message ?? "initialize failed"));
        }
        return;
      }
    }
    if (typeof message.method === "string") this.#notification(message.method, message.params);
  }

  #notification(method: string, params: unknown): void {
    const input = isRecord(params) ? params : {};
    switch (method) {
      case "turn/started": {
        if (this.#phase === "idle") this.#beginBackground();
        const turn = isRecord(input.turn) ? input.turn : {};
        if (typeof turn.id === "string") this.#turnId = turn.id;
        return;
      }
      case "turn/completed":
        this.#turnCompleted(input);
        return;
      case "item/started":
      case "item/completed": {
        if (!isRecord(input.item)) return;
        this.#item(method === "item/started" ? "started" : "completed", input.item);
        return;
      }
      case "item/agentMessage/delta": {
        const delta = typeof input.delta === "string" ? input.delta : "";
        if (delta === "") return;
        if (this.#phase === "idle") this.#beginBackground();
        this.#lastText = `${this.#lastText ?? ""}${delta}`;
        this.#emit({ event: { type: "text_delta", text: delta } });
        return;
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        const delta = typeof input.delta === "string" ? input.delta : "";
        if (delta === "") return;
        if (this.#phase === "idle") this.#beginBackground();
        this.#emit({
          event: {
            type: "reasoning_delta",
            id: typeof input.itemId === "string" ? input.itemId : "codex-reasoning",
            text: delta,
          },
        });
        return;
      }
      case "thread/tokenUsage/updated":
        this.#usage(input.tokenUsage);
        return;
      case "thread/compacted":
        this.#emit({ compaction: { summary: "Codex compacted this thread's session." } });
        return;
      case "thread/started": {
        const thread = isRecord(input.thread) ? input.thread : {};
        if (typeof thread.id === "string") this.#sessionId = thread.id;
        return;
      }
      case "error": {
        const error = isRecord(input.error) ? input.error : input;
        if (typeof error.message === "string" && error.message !== "") {
          this.#failure = error.message;
          this.#options.log(`coordinator chat: Codex reported: ${error.message}`);
        }
        return;
      }
      default:
        return;
    }
  }

  #turnCompleted(params: Record<string, unknown>): void {
    const turn = isRecord(params.turn) ? params.turn : {};
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (!isRecord(item) || typeof item.id !== "string" || this.#seenItems.has(item.id)) continue;
      this.#item("completed", item);
    }
    const status = typeof turn.status === "string" ? turn.status : "completed";
    const error =
      isRecord(turn.error) && typeof turn.error.message === "string"
        ? turn.error.message
        : undefined;
    const failed = status === "failed" || (status !== "completed" && status !== "interrupted");
    const result: RunResult = {
      status: status === "interrupted" || this.#stopping ? "cancelled" : failed ? "error" : "ok",
      exitCode: null,
      durationMs: Math.max(0, Date.now() - this.#turnStartedAt),
      tokens: { ...this.#tokens },
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
      ...(this.#lastText === undefined ? {} : { finalText: this.#lastText }),
      ...(failed ? { error: error ?? this.#failure ?? "the Codex turn failed" } : {}),
    };
    this.#pendingResult = result;
    this.#maybeComplete();
  }

  #maybeComplete(): void {
    if (this.#pendingResult === undefined) return;
    this.#finish(this.#pendingResult);
  }

  #item(phase: "started" | "completed", item: Record<string, unknown>): void {
    if (this.#phase === "idle") this.#beginBackground();
    const id =
      typeof item.id === "string" && item.id !== ""
        ? item.id
        : `codex-${phase}-${this.#seenItems.size}`;
    if (phase === "completed") this.#seenItems.add(id);
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "agentMessage") {
      if (phase === "completed" && typeof item.text === "string" && item.text !== "") {
        this.#lastText = item.text;
        this.#emit({ event: { type: "text", text: item.text } });
      }
      return;
    }
    if (type === "reasoning") {
      if (phase === "completed") {
        const text = contentText(item.content) || contentText(item.summary);
        if (text.trim() !== "") {
          const headline = headlineOf(text);
          this.#emit({
            event: {
              type: "reasoning",
              id,
              text,
              ...(headline === undefined ? {} : { headline }),
            },
          });
        }
      }
      return;
    }
    if (type === "contextCompaction") {
      if (phase === "completed") {
        this.#emit({ compaction: { summary: "Codex compacted this thread's session." } });
      }
      return;
    }
    if (type === "commandExecution") {
      const command = typeof item.command === "string" ? item.command : "";
      const meta = classifyShell(command);
      const status = codexToolStatus(item.status);
      this.#tool(id, {
        tool: "shell",
        name: "shell",
        summary: command,
        input: { command },
        status,
        meta,
        ...(status === "done" && typeof item.aggregatedOutput === "string"
          ? { result: cutToolResult(item.aggregatedOutput) }
          : {}),
        ...(status === "error" && typeof item.aggregatedOutput === "string"
          ? { result: cutToolResult(item.aggregatedOutput) }
          : {}),
      });
      return;
    }
    if (type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.flatMap((change) =>
        isRecord(change) && typeof change.path === "string" ? [change.path] : [],
      );
      const status = codexToolStatus(item.status);
      this.#tool(id, {
        tool: "edit",
        name: "edit",
        summary: paths.join(", "),
        input: paths,
        status,
        meta: {
          kind: "edit",
          label: cutLabel("Edited ", basename(paths[0] ?? "") || "file"),
        },
      });
      return;
    }
    if (type === "mcpToolCall") {
      const server = typeof item.server === "string" ? item.server : "mcp";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const args = item.arguments === undefined ? "" : (JSON.stringify(item.arguments) ?? "");
      const status = codexToolStatus(item.status);
      this.#tool(id, {
        tool: `${server}.${tool}`,
        name: `${server}.${tool}`,
        summary: args,
        input: item.arguments ?? {},
        status,
        meta: { kind: "mcp", label: cutLabel("Called ", `${server}.${tool}`) },
        ...(item.result === undefined
          ? {}
          : { result: cutToolResult(JSON.stringify(item.result) ?? "") }),
        ...(isRecord(item.error) && typeof item.error.message === "string"
          ? { result: item.error.message }
          : {}),
      });
      return;
    }
    if (type === "webSearch") {
      const query = typeof item.query === "string" ? item.query : "";
      const status = codexToolStatus(item.status);
      this.#tool(id, {
        tool: "web_search",
        name: "web_search",
        summary: query,
        input: { query },
        status,
        meta: { kind: "web", label: cutLabel("Searched web ", `"${query}"`) },
      });
      return;
    }
    if (type === "collabAgentToolCall") {
      const prompt = typeof item.prompt === "string" ? item.prompt : "";
      const tool = typeof item.tool === "string" ? item.tool : "agent";
      const status = codexToolStatus(item.status);
      this.#tool(id, {
        tool,
        name: tool,
        summary: prompt,
        input: { tool, prompt },
        status,
        meta: { kind: "subagent", label: cutLabel("Agent ", `"${prompt === "" ? tool : prompt}"`) },
      });
      return;
    }
    if (type === "plan") {
      const items = Array.isArray(item.items) ? item.items : [];
      const todos = items.flatMap((entry): TodoItem[] =>
        isRecord(entry) && typeof entry.text === "string"
          ? [{ text: entry.text, status: entry.status === "completed" ? "done" : "pending" }]
          : [],
      );
      const status = codexToolStatus(item.status);
      this.#tool(id, {
        tool: "todo",
        name: "todo",
        summary: `${todos.filter((todo) => todo.status === "done").length}/${todos.length} done`,
        input: { items },
        status,
        meta: { kind: "todo", label: "Updated plan", todos },
      });
    }
  }

  #tool(
    id: string,
    call: {
      tool: string;
      name: string;
      summary: string;
      input: unknown;
      status: ToolCallStatus;
      meta: EventToolMeta;
      result?: string;
    },
  ): void {
    if (call.status === "running") {
      if (!this.#open.has(id)) {
        this.#open.set(id, {
          tool: call.tool,
          input: call.input,
          meta: call.meta,
          subagent: call.meta.kind === "subagent",
          startedAt: Date.now(),
        });
      }
    } else {
      this.#open.delete(id);
    }
    const event: AdapterEvent = {
      type: "tool",
      id,
      name: call.name,
      summary: oneLine(call.summary),
      input: call.input,
      status: call.status,
      ...call.meta,
    } as AdapterEvent;
    if (call.result !== undefined) (event as { result?: string }).result = call.result;
    this.#emit({ event });
  }

  #usage(value: unknown): void {
    if (!isRecord(value)) return;
    const total = isRecord(value.total) ? value.total : {};
    const last = isRecord(value.last) ? value.last : total;
    const cached = count(total.cachedInputTokens);
    this.#tokens = {
      input: Math.max(0, count(total.inputTokens) - cached),
      output: count(total.outputTokens),
      cacheRead: cached,
      cacheWrite: count(total.cacheWriteInputTokens),
    };
    const contextTokens = count(last.totalTokens);
    this.#emit({
      event: {
        type: "usage",
        tokens: { ...this.#tokens },
        ...(contextTokens === 0 ? {} : { contextTokens }),
      },
    });
  }

  #finish(result: RunResult): void {
    if (this.#phase === "idle" && this.#pendingResult === undefined) return;
    this.#phase = "idle";
    this.#pendingResult = undefined;
    this.#turnId = undefined;
    this.#clearTimers();
    this.#turnDone?.();
    this.#emit({ result });
  }

  #exit(code: number | null): void {
    const pid = this.#child?.pid;
    if (pid !== undefined) stopTrackingProcess(pid);
    this.#child = undefined;
    this.#thread = undefined;
    this.#threadId = undefined;
    this.#ready = undefined;
    this.#clearTimers();
    if (this.#phase !== "idle") {
      this.#interruptOpenCalls();
      this.#finish(
        this.#pendingResult ??
          fallbackResult(
            this.#stopping ? "cancelled" : "error",
            this.#tokens,
            this.#stopping ? "cancelled" : "the Codex app-server exited",
            { exitCode: code },
          ),
      );
    }
    this.#phase = "idle";
    this.#emit({ exit: { code } });
  }

  #interruptOpenCalls(): void {
    for (const [id, call] of this.#open) {
      this.#emit({
        event: {
          type: "tool",
          id,
          name: call.tool,
          summary: "",
          input: call.input,
          status: "interrupted",
          ...call.meta,
        },
      });
    }
    this.#open.clear();
  }

  #request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const id = this.#nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#requests.delete(id);
        resolve(undefined);
      }, 60_000);
      timer.unref();
      this.#requests.set(id, (message) => {
        clearTimeout(timer);
        if (message.error !== undefined) {
          this.#options.log(
            `coordinator chat: Codex ${method} failed: ${message.error.message ?? "unknown"}`,
          );
          resolve(undefined);
          return;
        }
        resolve(isRecord(message.result) ? message.result : {});
      });
      if (!this.#write({ id, method, params })) {
        clearTimeout(timer);
        this.#requests.delete(id);
        resolve(undefined);
      }
    });
  }

  #write(message: Record<string, unknown>): boolean {
    const stdin = this.#child?.stdin;
    if (stdin === null || stdin === undefined || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  #emit(event: ChatSessionEvent): void {
    try {
      this.#options.onEvent(event);
    } catch (error) {
      this.#options.log(`coordinator chat: a Codex session event failed: ${String(error)}`);
    }
  }

  #armStall(): void {
    clearTimeout(this.#stallTimer);
    if (this.#child === undefined) return;
    const stallMs = this.#options.stallMs ?? STALL_MS;
    if (!Number.isFinite(stallMs) || stallMs <= 0) return;
    this.#stallTimer = setTimeout(() => this.#stall(stallMs), stallMs);
    this.#stallTimer.unref();
  }

  #stall(stallMs: number): void {
    // An open tool or subagent is work in progress; the turn's own event ends it.
    if (this.#open.size > 0 || this.#phase === "idle") {
      this.#armStall();
      return;
    }
    this.#options.log(
      `coordinator chat: the Codex session stalled (no output for ${Math.round(stallMs / 60_000)} min)`,
    );
    this.#stopTurn(
      fallbackResult("error", this.#tokens, "stalled (no output for 10 min)", {
        reason: "stalled",
      }),
    );
  }

  #armBudget(): void {
    clearTimeout(this.#budgetTimer);
    const budgetMs = this.#options.turnBudgetMs ?? CHAT_SESSION_TURN_MS;
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
    this.#budgetTimer = setTimeout(() => {
      if (this.#phase === "idle") return;
      this.#stopTurn(fallbackResult("timeout", this.#tokens, `budget of ${budgetMs}ms exceeded`));
    }, budgetMs);
    this.#budgetTimer.unref();
  }

  #stopTurn(result: RunResult): void {
    if (this.#phase === "idle") return;
    this.#stopping = true;
    void this.#kill();
    this.#finish(result);
  }

  async #kill(): Promise<void> {
    this.#clearTimers();
    const pid = this.#child?.pid;
    if (pid !== undefined) {
      await killProcessTree(pid, this.#options.killGraceMs ?? 5_000).catch(() => undefined);
      stopTrackingProcess(pid);
    }
    this.#child = undefined;
    if (this.#temporaryHome !== undefined) {
      rmSync(this.#temporaryHome, { recursive: true, force: true });
      this.#temporaryHome = undefined;
    }
  }

  #clearTimers(): void {
    clearTimeout(this.#stallTimer);
    clearTimeout(this.#budgetTimer);
    clearTimeout(this.#backgroundTimer);
  }
}

/** Opens one live Codex app-server for a thread (D-107). */
export function createCodexChatSession(options: ChatSessionOptions): ChatSession {
  return new CodexChatSession(options);
}
// --- OpenCode serve (MET-1054) ---

/** One open OpenCode tool call, so a dead server can settle it as interrupted. */
interface OpenCodeCall {
  tool: string;
  input: unknown;
  meta: EventToolMeta;
  startedAt: number;
}

/** The text of an OpenCode tool result content list. */
function openCodeContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.text === "string") return value.text;
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((part) => {
      if (typeof part === "string") return [part];
      if (isRecord(part) && typeof part.text === "string") return [part.text];
      return [];
    })
    .join("\n");
}

/**
 * One thread's live `opencode serve` (D-107). The server starts on the first turn and stays;
 * `POST /api/session/:id/prompt` starts or queues a turn, `POST /api/session/:id/interrupt`
 * stops one, and the event stream's `session.idle` ends the turn.
 */
class OpenCodeChatSession implements ChatSession {
  readonly #options: ChatSessionOptions;
  #child: ChildProcess | undefined;
  #phase: Phase = "idle";
  #last = Date.now();
  #turnStartedAt = 0;
  #sessionId: string | undefined;
  #baseUrl: string | undefined;
  #password = randomBytes(24).toString("base64url");
  #configDir: string | undefined;
  #ready: Promise<void> | undefined;
  #resolveReady: (() => void) | undefined;
  #rejectReady: ((error: Error) => void) | undefined;
  #stream: AbortController | undefined;
  #open = new Map<string, OpenCodeCall>();
  #toolNames = new Map<string, string>();
  #tokens = emptyTokenUsage();
  #costUsd: number | undefined;
  #lastText: string | undefined;
  #pendingResult: RunResult | undefined;
  #failure: string | undefined;
  #turnDone: (() => void) | undefined;
  #stallTimer: NodeJS.Timeout | undefined;
  #budgetTimer: NodeJS.Timeout | undefined;
  #stopping = false;

  constructor(options: ChatSessionOptions) {
    this.#options = options;
    this.#sessionId = options.resumeSessionId;
  }

  live(): boolean {
    return this.#child !== undefined;
  }

  /** OpenCode queues a message sent during a turn through the prompt route (D-107). */
  steersWhileBusy(): boolean {
    return false;
  }

  sessionId(): string | undefined {
    return this.#sessionId;
  }

  busy(): boolean {
    return this.#phase !== "idle";
  }

  /** OpenCode task subagents run in the foreground; background tasks are a gap (PARITY). */
  backgroundOpen(): boolean {
    return false;
  }

  backgroundSince(): number | undefined {
    return undefined;
  }

  lastActivity(): number {
    return this.#last;
  }

  start(): void {
    if (this.#child !== undefined) return;
    this.#stopping = false;
    this.#configDir = mkdtempSync(join(tmpdir(), "harnessd-opencode-chat-"));
    const argv = this.#options.args ?? openCodeSessionArgs();
    const env = openCodeSessionEnv({
      worktree: this.#options.worktree,
      configDir: this.#configDir,
      password: this.#password,
      env: { ...process.env, ...this.#options.env },
    });
    let child: ChildProcess;
    try {
      child = spawn(this.#options.bin, argv, {
        cwd: this.#options.worktree,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      this.#emit({
        exit: { code: null, error: error instanceof Error ? error.message : String(error) },
      });
      return;
    }
    this.#child = child;
    trackProcess(child);
    this.#last = Date.now();
    this.#emit({
      event: {
        type: "start",
        taskId: `coordinator-chat-${process.pid}-${Date.now()}`,
        pid: child.pid ?? 0,
        argv: [this.#options.bin, ...argv],
        cwd: this.#options.worktree,
      },
    });
    this.#ready = new Promise((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    // A rejected start must not surface as an unhandled rejection.
    void this.#ready.catch(() => undefined);
    void this.#readLines(child);
    child.on("error", (error) => {
      this.#options.log(`coordinator chat: the OpenCode server failed: ${error.message}`);
      this.#rejectReady?.(error);
    });
    child.on("exit", (code) => this.#exit(code));
  }

  async send(text: string): Promise<boolean> {
    if (this.#child === undefined) return false;
    const ready = this.#ready;
    if (ready === undefined) return false;
    try {
      await ready;
    } catch {
      return false;
    }
    const idle = this.#phase === "idle";
    if (idle) this.#beginOwner();
    // A message during a turn is queued, not steered: the brief's rule for OpenCode. The
    // prompt route steers by default, so the delivery mode must be explicit.
    const sent = await this.#post(`/api/session/${this.#sessionId}/prompt`, {
      text,
      ...(idle ? {} : { delivery: "queue" }),
    });
    if (!sent) {
      if (idle) {
        this.#phase = "idle";
        this.#clearTimers();
      }
      return false;
    }
    return true;
  }

  async interrupt(): Promise<boolean> {
    if (this.#phase === "idle") return true;
    // Install the completion signal before the POST: the interrupt's execution.interrupted
    // and session.idle events can arrive before the HTTP answer (D-107).
    const done = new Promise<boolean>((resolve) => {
      this.#turnDone = () => resolve(true);
      const timer = setTimeout(() => resolve(false), this.#options.interruptGraceMs ?? 2_000);
      timer.unref();
    });
    const ok = await this.#post(`/api/session/${this.#sessionId}/interrupt`, {});
    if (!ok) {
      this.#turnDone = undefined;
      return false;
    }
    const ended = await done;
    this.#turnDone = undefined;
    return ended;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#phase !== "idle")
      this.#finish(fallbackResult("cancelled", this.#tokens, "cancelled"));
    this.#phase = "idle";
    await this.#kill();
    this.#emit({ exit: { code: null, error: "stopped" } });
  }

  #beginOwner(): void {
    this.#phase = "owner";
    this.#turnStartedAt = Date.now();
    this.#pendingResult = undefined;
    this.#lastText = undefined;
    this.#failure = undefined;
    this.#armBudget();
    this.#armStall();
  }

  #beginBackground(): void {
    this.#phase = "background";
    this.#turnStartedAt = Date.now();
    this.#pendingResult = undefined;
    this.#lastText = undefined;
    this.#emit({ background: true });
    this.#armBudget();
  }

  async #readLines(child: ChildProcess): Promise<void> {
    const stdout = child.stdout;
    if (stdout === null) return;
    let buffer = "";
    stdout.setEncoding("utf8");
    for await (const chunk of stdout) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        const match = /server listening on (http:\/\/\S+)/.exec(line);
        if (match?.[1] !== undefined) {
          this.#baseUrl = match[1].replace(/\/$/, "");
          void this.#connect();
        } else if (line.trim() !== "") {
          this.#options.log(`coordinator chat: opencode: ${line.trim()}`);
        }
      }
    }
  }

  async #connect(): Promise<void> {
    try {
      await this.#openSession();
      // Ready waits for the SSE subscription: a prompt sent before it exists can lose
      // execution, text and session.idle events (D-107).
      await new Promise<void>((resolve, reject) => {
        void this.#streamEvents({ resolve, reject });
      });
      this.#resolveReady?.();
      this.#resolveReady = undefined;
    } catch (error) {
      this.#rejectReady?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async #openSession(): Promise<void> {
    const base = this.#baseUrl;
    if (base === undefined) throw new Error("the OpenCode server did not name its URL");
    const resume = this.#options.resumeSessionId;
    const model = openCodeSessionModel(this.#options.model);
    const create = async (body: Record<string, unknown>): Promise<string | undefined> => {
      try {
        const response = await fetch(`${base}/api/session`, {
          method: "POST",
          headers: this.#headers(true),
          body: JSON.stringify(body),
        });
        if (!response.ok) return undefined;
        const answer = (await response.json()) as unknown;
        const data = isRecord(answer) && isRecord(answer.data) ? answer.data : undefined;
        return data !== undefined && typeof data.id === "string" ? data.id : undefined;
      } catch {
        return undefined;
      }
    };
    let id = await create({
      ...(resume === undefined ? {} : { id: resume }),
      ...(model === undefined ? {} : { model }),
    });
    // A fresh server or a missing stored session: create one rather than hang.
    if (id === undefined) id = await create(model === undefined ? {} : { model });
    if (id === undefined) throw new Error("the OpenCode server did not create a session");
    this.#sessionId = id;
  }

  #headers(json: boolean): Record<string, string> {
    return {
      authorization: `Basic ${Buffer.from(`opencode:${this.#password}`).toString("base64")}`,
      ...(json ? { "content-type": "application/json" } : {}),
    };
  }

  async #post(path: string, body: Record<string, unknown>): Promise<boolean> {
    const base = this.#baseUrl;
    if (base === undefined || this.#sessionId === undefined) return false;
    try {
      const response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: this.#headers(true),
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        this.#options.log(
          `coordinator chat: OpenCode ${path} answered ${response.status} ${response.statusText}`,
        );
      }
      return response.ok;
    } catch {
      return false;
    }
  }

  /** One SSE stream for the whole server lifetime; `session.idle` ends the turn. */
  async #streamEvents(open?: {
    resolve: () => void;
    reject: (error: Error) => void;
  }): Promise<void> {
    let signaled = open === undefined;
    const resolveOpen = (): void => {
      if (signaled) return;
      signaled = true;
      open?.resolve();
    };
    const rejectOpen = (error: Error): void => {
      if (signaled) return;
      signaled = true;
      open?.reject(error);
    };
    while (this.#child !== undefined) {
      const base = this.#baseUrl;
      if (base === undefined) {
        rejectOpen(new Error("the OpenCode server did not name its URL"));
        return;
      }
      const controller = new AbortController();
      this.#stream = controller;
      try {
        const response = await fetch(`${base}/api/event`, {
          headers: this.#headers(false),
          signal: controller.signal,
        });
        if (!response.ok || response.body === null) {
          const error = new Error(
            `the OpenCode event stream answered ${response.ok ? "with no body" : response.status}`,
          );
          if (!signaled) {
            rejectOpen(error);
            return;
          }
          this.#options.log(`coordinator chat: ${error.message}`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            if (!signaled) {
              rejectOpen(new Error("the OpenCode event stream closed before any event"));
            }
            return;
          }
          // The first chunk proves the subscription is open before a prompt can race it.
          resolveOpen();
          buffer += decoder.decode(value, { stream: true });
          let split = buffer.indexOf("\n\n");
          while (split !== -1) {
            this.#frame(buffer.slice(0, split));
            buffer = buffer.slice(split + 2);
            split = buffer.indexOf("\n\n");
          }
        }
      } catch (error) {
        if (controller.signal.aborted || this.#child === undefined) return;
        const wrapped = error instanceof Error ? error : new Error(String(error));
        if (!signaled) {
          rejectOpen(wrapped);
          return;
        }
        this.#options.log(`coordinator chat: the OpenCode event stream dropped: ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  #frame(raw: string): void {
    const lines = raw.split("\n");
    const eventName = lines
      .find((line) => line.startsWith("event:"))
      ?.slice(6)
      .trim();
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
      .trim();
    if (data === "") return;
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(value)) return;
    if (typeof value.type === "string") {
      this.#event(value.type, isRecord(value.data) ? value.data : {});
      return;
    }
    if (eventName !== undefined && eventName !== "") {
      this.#event(eventName, value);
      return;
    }
    if (typeof value.event === "string") {
      let inner: unknown = value.data;
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch {
          inner = undefined;
        }
      }
      this.#event(value.event, isRecord(inner) ? inner : {});
    }
  }

  #event(type: string, data: Record<string, unknown>): void {
    if (
      typeof data.sessionID === "string" &&
      this.#sessionId !== undefined &&
      data.sessionID !== this.#sessionId
    ) {
      return;
    }
    this.#last = Date.now();
    this.#armStall();
    const work =
      type.startsWith("session.text.") ||
      type.startsWith("session.reasoning.") ||
      type.startsWith("session.tool.");
    if (this.#phase === "idle" && work) this.#beginBackground();
    switch (type) {
      case "session.text.delta": {
        const delta = typeof data.delta === "string" ? data.delta : "";
        if (delta === "") return;
        this.#lastText = `${this.#lastText ?? ""}${delta}`;
        this.#emit({ event: { type: "text_delta", text: delta } });
        return;
      }
      case "session.text.ended": {
        const text = typeof data.text === "string" ? data.text : "";
        if (text.trim() === "") return;
        this.#lastText = text;
        this.#emit({ event: { type: "text", text } });
        return;
      }
      case "session.reasoning.delta": {
        const delta = typeof data.delta === "string" ? data.delta : "";
        if (delta === "") return;
        this.#emit({
          event: {
            type: "reasoning_delta",
            id: typeof data.assistantMessageID === "string" ? data.assistantMessageID : "opencode",
            text: delta,
          },
        });
        return;
      }
      case "session.reasoning.ended": {
        const text = typeof data.text === "string" ? data.text : "";
        if (text.trim() === "") return;
        const headline = headlineOf(text);
        this.#emit({
          event: {
            type: "reasoning",
            id:
              typeof data.assistantMessageID === "string"
                ? data.assistantMessageID
                : "opencode-reasoning",
            text,
            ...(headline === undefined ? {} : { headline }),
          },
        });
        return;
      }
      case "session.tool.input.started": {
        if (typeof data.id === "string") {
          this.#toolNames.set(data.id, typeof data.name === "string" ? data.name : "tool");
        }
        return;
      }
      case "session.tool.called": {
        const id = typeof data.id === "string" ? data.id : `opencode-tool-${Date.now()}`;
        const name = this.#toolNames.get(id) ?? "tool";
        const input = isRecord(data.input) ? data.input : {};
        const meta = classifyTool(name, input, "");
        this.#open.set(id, { tool: name, input, meta, startedAt: Date.now() });
        this.#emit({
          event: {
            type: "tool",
            id,
            name,
            summary: "",
            input,
            status: "running",
            ...meta,
          },
        });
        return;
      }
      case "session.tool.success": {
        const id = typeof data.id === "string" ? data.id : `opencode-tool-${Date.now()}`;
        const call = this.#open.get(id);
        this.#open.delete(id);
        const name = call?.tool ?? this.#toolNames.get(id) ?? "tool";
        const input = call?.input ?? {};
        const meta = call?.meta ?? classifyTool(name, input, "");
        const result = openCodeContent(data.content);
        this.#emit({
          event: {
            type: "tool",
            id,
            name,
            summary: "",
            input,
            ...meta,
            status: "done",
            ...(result === "" ? {} : { result: cutToolResult(result) }),
          },
        });
        return;
      }
      case "session.tool.failed": {
        const id = typeof data.id === "string" ? data.id : `opencode-tool-${Date.now()}`;
        const call = this.#open.get(id);
        this.#open.delete(id);
        const name = call?.tool ?? this.#toolNames.get(id) ?? "tool";
        const input = call?.input ?? {};
        const meta = call?.meta ?? classifyTool(name, input, "");
        const error = isRecord(data.error) ? data.error : {};
        this.#emit({
          event: {
            type: "tool",
            id,
            name,
            summary: typeof error.message === "string" ? error.message : "tool failed",
            input,
            ...meta,
            status: "error",
            ...(typeof error.message === "string" ? { result: error.message } : {}),
          },
        });
        return;
      }
      case "session.compaction.ended": {
        const text = typeof data.text === "string" ? data.text : "";
        this.#emit({
          compaction: {
            summary: text.trim() === "" ? "OpenCode compacted this thread's session." : text,
          },
        });
        return;
      }
      case "session.usage.updated": {
        this.#usage(data.tokens, data.cost);
        return;
      }
      case "session.execution.started": {
        if (this.#phase === "idle") this.#beginBackground();
        return;
      }
      case "session.execution.failed": {
        const error = isRecord(data.error) ? data.error : {};
        this.#failure = typeof error.message === "string" ? error.message : "the turn failed";
        const result: RunResult = {
          status: "error",
          exitCode: null,
          durationMs: Math.max(0, Date.now() - this.#turnStartedAt),
          tokens: { ...this.#tokens },
          ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
          ...(this.#lastText === undefined ? {} : { finalText: this.#lastText }),
          error: this.#failure,
        };
        this.#pendingResult = result;
        this.#finish(result);
        return;
      }
      case "session.execution.interrupted": {
        const result: RunResult = {
          status: "cancelled",
          exitCode: null,
          durationMs: Math.max(0, Date.now() - this.#turnStartedAt),
          tokens: { ...this.#tokens },
          ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
          ...(this.#lastText === undefined ? {} : { finalText: this.#lastText }),
          error: "cancelled",
        };
        this.#pendingResult = result;
        this.#finish(result);
        return;
      }
      case "session.idle": {
        this.#finish(
          this.#pendingResult ?? {
            status: "ok",
            exitCode: null,
            durationMs: Math.max(0, Date.now() - this.#turnStartedAt),
            tokens: { ...this.#tokens },
            ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
            ...(this.#lastText === undefined ? {} : { finalText: this.#lastText }),
            ...(this.#costUsd === undefined ? {} : { costUsd: this.#costUsd }),
          },
        );
        return;
      }
      default:
        return;
    }
  }

  #usage(tokens: unknown, cost: unknown): void {
    if (!isRecord(tokens)) return;
    const cache = isRecord(tokens.cache) ? tokens.cache : {};
    this.#tokens = {
      input: count(tokens.input),
      output: count(tokens.output) + count(tokens.reasoning),
      cacheRead: count(cache.read),
      cacheWrite: count(cache.write),
    };
    if (typeof cost === "number" && Number.isFinite(cost)) this.#costUsd = cost;
    this.#emit({
      event: {
        type: "usage",
        tokens: { ...this.#tokens },
        ...(this.#costUsd === undefined ? {} : { costUsd: this.#costUsd }),
      },
    });
  }

  #finish(result: RunResult): void {
    if (this.#phase === "idle") return;
    this.#phase = "idle";
    this.#pendingResult = undefined;
    this.#clearTimers();
    this.#turnDone?.();
    this.#emit({ result });
  }

  #exit(code: number | null): void {
    const pid = this.#child?.pid;
    if (pid !== undefined) stopTrackingProcess(pid);
    this.#child = undefined;
    this.#stream?.abort();
    this.#stream = undefined;
    this.#ready = undefined;
    this.#clearTimers();
    if (this.#phase !== "idle") {
      this.#interruptOpenCalls();
      this.#finish(
        this.#pendingResult ??
          (this.#stopping
            ? fallbackResult("cancelled", this.#tokens, "cancelled", { exitCode: code })
            : fallbackResult("error", this.#tokens, "the OpenCode server exited", {
                exitCode: code,
              })),
      );
    }
    this.#phase = "idle";
    this.#emit({ exit: { code } });
    this.#cleanConfigDir();
  }

  #interruptOpenCalls(): void {
    for (const [id, call] of this.#open) {
      this.#emit({
        event: {
          type: "tool",
          id,
          name: call.tool,
          summary: "",
          input: call.input,
          status: "interrupted",
          ...call.meta,
        },
      });
    }
    this.#open.clear();
  }

  #cleanConfigDir(): void {
    if (this.#configDir === undefined) return;
    rmSync(this.#configDir, { recursive: true, force: true });
    this.#configDir = undefined;
  }

  async #kill(): Promise<void> {
    this.#stream?.abort();
    this.#stream = undefined;
    this.#clearTimers();
    const pid = this.#child?.pid;
    if (pid !== undefined) {
      await killProcessTree(pid, this.#options.killGraceMs ?? 5_000).catch(() => undefined);
      stopTrackingProcess(pid);
    }
    this.#child = undefined;
    this.#cleanConfigDir();
  }

  #emit(event: ChatSessionEvent): void {
    try {
      this.#options.onEvent(event);
    } catch (error) {
      this.#options.log(`coordinator chat: an OpenCode session event failed: ${String(error)}`);
    }
  }

  #armStall(): void {
    clearTimeout(this.#stallTimer);
    if (this.#child === undefined) return;
    const stallMs = this.#options.stallMs ?? STALL_MS;
    if (!Number.isFinite(stallMs) || stallMs <= 0) return;
    this.#stallTimer = setTimeout(() => this.#stall(stallMs), stallMs);
    this.#stallTimer.unref();
  }

  #stall(stallMs: number): void {
    if (this.#open.size > 0 || this.#phase === "idle") {
      this.#armStall();
      return;
    }
    this.#options.log(
      `coordinator chat: the OpenCode session stalled (no output for ${Math.round(stallMs / 60_000)} min)`,
    );
    this.#stopTurn(
      fallbackResult("error", this.#tokens, "stalled (no output for 10 min)", {
        reason: "stalled",
      }),
    );
  }

  #armBudget(): void {
    clearTimeout(this.#budgetTimer);
    const budgetMs = this.#options.turnBudgetMs ?? CHAT_SESSION_TURN_MS;
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
    this.#budgetTimer = setTimeout(() => {
      if (this.#phase === "idle") return;
      this.#stopTurn(fallbackResult("timeout", this.#tokens, `budget of ${budgetMs}ms exceeded`));
    }, budgetMs);
    this.#budgetTimer.unref();
  }

  #stopTurn(result: RunResult): void {
    if (this.#phase === "idle") return;
    this.#stopping = true;
    void this.#kill();
    this.#finish(result);
  }

  #clearTimers(): void {
    clearTimeout(this.#stallTimer);
    clearTimeout(this.#budgetTimer);
  }
}

/** Opens one live OpenCode serve process for a thread (D-107). */
export function createOpenCodeChatSession(options: ChatSessionOptions): ChatSession {
  return new OpenCodeChatSession(options);
}

/** Opens one live Claude Code session for a thread (D-107). */
export function createClaudeChatSession(options: ChatSessionOptions): ChatSession {
  return new ClaudeChatSession(options);
}
