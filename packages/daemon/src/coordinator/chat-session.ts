// One live Claude Code stream-json session per coordinator thread (D-101). The process is
// started on the thread's first turn and kept between turns, so two threads run turns at the
// same time, a message during a turn is handed to the running process, and a background
// subagent outlives the turn and reports into the thread.
//
// A turn ends on the harness's own `result` event, never on process exit (D-101). The session
// holds the turn open while a foreground subagent call is still running. A process that exits
// on its own between turns is a lost session: the next turn starts it again with --resume.
import { type ChildProcess, spawn } from "node:child_process";
import type { AdapterEvent, RunResult, RunStatus, TokenUsage } from "@harnessd/shared";
import {
  BASH_MAX_OUTPUT_LENGTH,
  claudeSessionArgs,
  StreamJsonParser,
} from "../adapters/claude-code.ts";
import {
  killProcessTree,
  STALL_MS,
  stopTrackingProcess,
  trackProcess,
} from "../adapters/process.ts";

/** One chat turn's wall-clock budget in a live session. A turn is stopped like a timeout. */
export const CHAT_SESSION_TURN_MS = 30 * 60_000;

/** How long an interrupt waits for the harness's own result before the caller kills the tree. */
export const CHAT_SESSION_INTERRUPT_GRACE_MS = 2_000;

/** How long a harness-started turn may stay quiet with no open call before it is recorded. */
export const CHAT_SESSION_BACKGROUND_SETTLE_MS = 2_000;

/** One subagent progress line: enough for the row to show elapsed and quiet time (D-101). */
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
  /** The owner's checkout the harness runs in (D-074). */
  worktree: string;
  /** The `claude` binary. */
  bin: string;
  /** Tests pass a full argv; production leaves it out and builds claudeSessionArgs. */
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

/** The live session the chat drives. One per thread (D-101). */
export interface ChatSession {
  /** True while the harness process is alive. */
  live(): boolean;
  /** The harness's session id, once it reported one. */
  sessionId(): string | undefined;
  /** Starts the process. Idempotent; a lost session starts again. */
  start(): void;
  /** Writes one owner message; false when there is no live process to take it. */
  send(text: string): boolean;
  /** Requests an interrupt and keeps the process when the harness takes it. */
  interrupt(): Promise<boolean>;
  /** Kills the process tree and keeps the session id for the next start. */
  stop(): Promise<void>;
  /** True while an owner or harness-started turn runs. */
  busy(): boolean;
  /** True while a task a turn launched in the background is still running (D-101). */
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
  /** A foreground subagent keeps its turn open (D-101). */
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
 * its turn ended. The launch tool_result is only a confirmation; this is the report (D-101).
 */
export function taskNotification(raw: string): { taskId?: string } | undefined {
  if (!/task[_-]notification/i.test(raw)) return undefined;
  const taskId = taskIdFromText(raw);
  return taskId === undefined ? {} : { taskId };
}

/** Turns one stream-json line into adapter events and tracks the turn lifecycle (D-101). */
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

  send(text: string): boolean {
    const child = this.#child;
    if (child === undefined || child.stdin === null || !child.stdin.writable) return false;
    // Claude Code stream-json input: one user message per line (D-101).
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
      // The docs: SIGINT ends the turn; SIGTERM leaves it unfinished (D-101).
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
          // keeps running; only its task notification ends it (D-101).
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

  /** A quiet subagent is progress, not a stall (D-101). A quiet turn with no subagent stops. */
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

/** Opens one live Claude Code session for a thread (D-101). */
export function createClaudeChatSession(options: ChatSessionOptions): ChatSession {
  return new ClaudeChatSession(options);
}
