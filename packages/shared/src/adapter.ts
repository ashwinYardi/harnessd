import type { HarnessCapabilities } from "./api.ts";
import type { HarnessId } from "./index.ts";
import type { RoleKind, RoleName } from "./roles.ts";

/** A unit of work handed to a harness adapter. */
export interface Task {
  id: string;
  title: string;
  /** Full prompt passed to the harness CLI. */
  prompt: string;
  /** Wall-clock budget (D-014). The run is killed and reported as `timeout` when it runs over. */
  budgetMs: number;
  /**
   * Model turns the run may take (D-045). Claude Code gets `--max-turns`; the Codex and
   * OpenCode adapters count turns and stop the run at the cap with `error` and "turn cap".
   */
  maxTurns?: number;
  /** Harness model name or alias. Omitted means the harness default. */
  model?: string;
  /**
   * The effort level, from the harness's effort list (MET-343). Claude Code passes
   * `--effort`, Codex `-c model_reasoning_effort`. Omitted means the harness default.
   */
  effort?: string;
  /** Continue the part's earlier session on a QA send-back (MET-156). */
  resumeSessionId?: string;
  /**
   * Coordinator runs get read-only tools only: no edits, commits or pushes (MET-219).
   * Each adapter maps it to its harness's own flags or env; unset means a normal run.
   */
  readOnly?: boolean;
  /**
   * A coordinator chat turn (MET-309, D-076): the harness's full toolset, as if the owner
   * used the harness directly. Only adapters on the chat harness list run it; the others
   * answer 409 until their chat is built (MET-335).
   */
  chat?: boolean;
  /**
   * The role the task runs as. A reviewer read-only run also gets the Agent tool, so the
   * code-review skill can start its sub-agents (MET-223, D-059).
   */
  role?: RoleName;
  /** The role's kind, so an adapter asks the kind, not a fixed role name (D-101). */
  roleKind?: RoleKind;
  /** Extra environment for this run, over the adapter's own (e.g. git config for the worktree). */
  env?: Record<string, string>;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** `limited`: the harness hit a usage or rate limit; the task itself did not fail (MET-70). */
export type RunStatus = "ok" | "error" | "timeout" | "cancelled" | "limited";

export interface RunResult {
  status: RunStatus;
  /** Process exit code, or null when it died from a signal or never started. */
  exitCode: number | null;
  /** Wall-clock time measured by the adapter, spawn to exit. */
  durationMs: number;
  tokens: TokenUsage;
  /** Model turns the harness reported, when it did. In memory only, never in loop.json. */
  turns?: number;
  /** True when the harness sent no usage event. In memory only, never in loop.json. */
  usageUnknown?: true;
  costUsd?: number;
  sessionId?: string;
  /** Final assistant text reported by the harness. */
  finalText?: string;
  /** Short reason when status is not `ok`. */
  error?: string;
  /** Machine-readable reason when the harness reports a usage limit or a sign-in failure. */
  reason?: RunFailureReason;
  /** ISO time the limit resets, when status is `limited` and the harness said when. */
  resetAt?: string;
  /**
   * The harness's own text that set reason `usage_limit`: the error event or the stderr line
   * (MET-353). In memory only, never in loop.json.
   */
  limitMessage?: string;
}

/**
 * A failure the human fixes outside the run: a usage limit, a harness that is not signed in,
 * a stalled run, or a turn-capped run (D-045, D-048). In memory only, never in loop.json.
 */
export type RunFailureReason = "usage_limit" | "auth" | "stalled" | "turn_cap";

/** How one tool call stands now. The latest event for an id carries the true state. */
export type ToolCallStatus = "running" | "done" | "error" | "interrupted";

/** The longest `result` an adapter reports; the daemon cuts longer output (MET-277). */
export const TOOL_RESULT_MAX = 4_000;

/** Cuts a tool result to `TOOL_RESULT_MAX`, ending a cut result with '…'. */
export function cutToolResult(text: string): string {
  return text.length > TOOL_RESULT_MAX ? `${text.slice(0, TOOL_RESULT_MAX - 1)}…` : text;
}

/** What a tool call did, set by the adapter (D-083). A missing kind reads as `other`. */
export type ToolKind =
  | "read"
  | "search"
  | "edit"
  | "run"
  | "web"
  | "mcp"
  | "todo"
  | "subagent"
  | "ctl"
  | "other";

/** One plan item from a todo-kind tool call. */
export interface TodoItem {
  text: string;
  status: "pending" | "in_progress" | "done";
}

/** Events streamed while a harness runs, in the order they happened. `end` is always last. */
export type AdapterEvent =
  | { type: "start"; taskId: string; pid: number; argv: string[]; cwd: string }
  /** A finished text block. A chat shows it as the turn's text. */
  | { type: "text"; text: string }
  /** Part of a text block still streaming; each finished block still emits `text`. */
  | { type: "text_delta"; text: string }
  /** Part of a reasoning block still streaming (D-083). Display only, never in `text`. */
  | { type: "reasoning_delta"; id: string; text: string }
  /** One finished reasoning block (D-083). Display and log only: never in a prompt or comment. */
  | { type: "reasoning"; id: string; text: string; headline?: string }
  /**
   * One tool call. A call may emit several events with the same id; only the latest status
   * counts. The daemon settles a call still `running` as `interrupted` before `end` (MET-277).
   * The id is the harness's own call id, or a run-stable `<harness>-<n>` when it gives none.
   */
  | {
      type: "tool";
      id: string;
      name: string;
      summary: string;
      /** The harness's raw input object, not cut. */
      input: unknown;
      status: ToolCallStatus;
      /** The tool output as text, cut with `cutToolResult`. An error's text when status is error. */
      result?: string;
      /** D-083: what the call did. Missing reads as `other`. */
      kind?: ToolKind;
      /** D-083: a verb and a target, at most 80 characters. */
      label?: string;
      /** D-083: the plan, on a todo-kind call. */
      todos?: TodoItem[];
      /** D-083: the id of the subagent call this call runs under. */
      parentId?: string;
    }
  /**
   * Running token totals for the run so far. `contextTokens` is the latest model call's
   * prompt size (input + cache read + cache write), not the cumulative run total; the
   * coordinator chat uses it for its compaction budget (D-074).
   */
  | { type: "usage"; tokens: TokenUsage; contextTokens?: number; costUsd?: number }
  /** A raw line the adapter did not turn into an event: stderr, or unparseable stdout. */
  | { type: "log"; stream: "stdout" | "stderr"; line: string }
  | { type: "end"; result: RunResult };

export type AdapterEventType = AdapterEvent["type"];

/**
 * What a harness CLI can do, declared by its adapter (MET-265). The type lives in the
 * shared wire types (api.ts, MET-305), so GET /api/harnesses can carry it; this re-export
 * keeps every adapter import path working.
 */
export type { HarnessCapabilities } from "./api.ts";

export interface AdapterRun {
  /** Every event of the run. Each iteration replays from the start and finishes after `end`. */
  events: AsyncIterable<AdapterEvent>;
  /** Resolves once the process has exited. Never rejects. */
  result: Promise<RunResult>;
  /** Kills the process tree; the result says `cancelled`. Resolves once the process has exited. */
  cancel(): Promise<void>;
}

/** One harness CLI driven headless (D-002). */
export interface HarnessAdapter {
  id: HarnessId;
  /** True when `Task.resumeSessionId` is honored (MET-156). Unset means a cold run. */
  canResume?: boolean;
  /** What this harness can do. Unset means unknown; the loop still reads `canResume`. */
  capabilities?: HarnessCapabilities;
  /** Starts the task with the worktree as working directory. */
  start(task: Task, worktree: string): AdapterRun;
}

export function emptyTokenUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}
