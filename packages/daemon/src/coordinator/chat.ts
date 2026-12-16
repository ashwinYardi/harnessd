// Coordinator chat turns use the harness session for their thread (D-099).
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import type {
  AdapterEvent,
  AdapterRun,
  CoordinatorItem,
  CoordinatorMessageAccepted,
  CoordinatorMessageDelivery,
  CoordinatorMessageRequest,
  CoordinatorMessagesView,
  CoordinatorNoticeItem,
  CoordinatorQuestionItem,
  CoordinatorStateView,
  CoordinatorStopRequest,
  CoordinatorThread,
  CoordinatorThreadsView,
  CoordinatorToolItem,
  CoordinatorTurnItem,
  CoordinatorUserItem,
  HarnessAdapter,
  HarnessId,
  MergedConfig,
  ResolvedAgentConfig,
  RunResult,
  ServerEvent,
  Task,
  TokenUsage,
} from "@harnessd/shared";
import { COORDINATOR_ITEM_TYPES, emptyTokenUsage, type TaskSourceId } from "@harnessd/shared";
import { killProcessTree } from "../adapters/process.ts";
import { resolveAgentConfig, resolveFallbacks } from "../config/merge.ts";
import { vaultDirs } from "../memory/vault.ts";
import { type BodySpec, parseBody } from "../server/body.ts";
import type { EventBus } from "../server/events.ts";
import { HttpError, JsonResult, type Route } from "../server/router.ts";
import { buildChatPrompt, linearAdoptionNote } from "./chat-prompt.ts";
import {
  type ChatSession,
  type ChatSessionEvent,
  type ChatSessionOptions,
  runsInBackground,
} from "./chat-session.ts";
import {
  coordinatorThreadDir,
  type NewCoordinatorItem,
  openThreadStore,
  type ThreadStore,
} from "./chat-store.ts";
import {
  buildThreadBrief,
  isDefaultThreadName,
  newThread,
  openThreadIndex,
  threadName,
  threadTitleFrom,
} from "./chat-threads.ts";
import { agentForKind } from "./dispatch.ts";
import { configOnHarness } from "./limits.ts";

/** After a turn at or over this context size, the thread compacts (D-074). No config key. */
export const CONTEXT_BUDGET = 150_000;

/** An idle live session is stopped after this long, and the next message resumes it (D-107). */
export const CHAT_SESSION_IDLE_MS = 30 * 60_000;

/** The D-033 safe point waits this long for open background tasks before stopping them (D-107). */
export const CHAT_UPDATE_WAIT_MS = 2 * 60 * 60_000;

/**
 * The harnesses the chat runs on (D-074, D-076, D-077). Each runs with its full toolset in the
 * owner's checkout; a harness added to HARNESSES later answers 409 harness_unsupported here
 * until its chat is built.
 */
export const CHAT_HARNESSES: readonly HarnessId[] = [
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "grok",
];

/** One chat turn's wall-clock budget. A session stays open across turns. */
export const CHAT_TURN_BUDGET_MS = 30 * 60_000;

/** The summary turn that compacts a thread. */
export const CHAT_SUMMARY_BUDGET_MS = 5 * 60_000;

const MAX_MESSAGE_BYTES = 32 * 1024;

/** The one notice a saved Linear key posts to the Project's coordinator thread (D-095, D-099). */
export const LINEAR_CONNECT_REASON = "A Linear workspace was connected";
export const LINEAR_CONNECT_NEXT_STEP = "Read the proposal and confirm it in this chat";

/** The daemon-written turn that asks the coordinator to survey and propose the mapping. */
export const LINEAR_CONNECT_MESSAGE =
  "A Linear workspace was connected. Run harnessd ctl linear survey and propose how this Project will use it.";

/** True when the chat can run on this harness. */
export function isChatHarness(harness: HarnessId): boolean {
  return CHAT_HARNESSES.includes(harness);
}

/** Why a harness cannot run the chat yet. */
export function chatHarnessRejection(harness: HarnessId): string {
  return `${harness} has no coordinator chat mode yet.`;
}

/** The `harnessd` shim the chat's PATH uses, and the CLI it runs (R3). */
export interface CtlCommand {
  /** The node that runs the CLI. */
  node: string;
  /** The running daemon's absolute CLI bin.js. */
  bin: string;
  /** The executable `harnessd` shim. */
  shim: string;
  /** The folder put first on the chat session's PATH. */
  path: string;
}

export interface CoordinatorChatOptions {
  repoDir: string;
  globalDir: string;
  /** Reads the daemon-wide pause flag while a turn is active. */
  paused?: () => Promise<boolean>;
  /** A pending daemon update holds new turns until a safe point. */
  updateWaiting?: () => boolean;
  /** The repo name the daemon shows; defaults to the path's base name. */
  repoName?: string;
  /** The Project folder when a Project lists the repo: the thread lives there (D-091). */
  projectDir?: string;
  /** The Project name; the chat's shim exports it as HARNESSD_PROJECT (MET-407). */
  project?: string;
  skillsDir?: string;
  /** The active task source, named in the base prompt (MET-392). Default `linear`. */
  taskSource?: () => TaskSourceId;
  /** True when a Linear key resolves; the adoption prompt appears even for a Markdown Project. */
  linearKeyConnected?: () => Promise<boolean> | boolean;
  config: () => MergedConfig;
  adapters: () => Partial<Record<HarnessId, HarnessAdapter>> | undefined;
  bus: EventBus;
  log: (line: string) => void;
  /** True once the loop left setup; a chat message in setup is 409 setup_incomplete. */
  ready: () => boolean;
  /** True while a hold is in force on a harness (D-035). */
  held?: (harness: HarnessId) => boolean;
  /** The running CLI's bin.js; default: `process.argv[1]` resolved with realpath. */
  cliBin?: string;
  /** The node that runs the CLI; default `process.execPath`. */
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  briefSources?: () => Promise<{ questions: string[]; parents: string[] }>;
  /** Tests inject a store; the default opens the home's thread folder. */
  store?: ThreadStore;
  /**
   * A turn started or ended (MET-315): the source of the live state's `chatting`.
   * Called at most once per change, after the turn's state moved.
   */
  onTurnChange?: (running: boolean) => void;
  /** The configured `claude` binary; defaults to $HARNESSD_CLAUDE_BIN, then `claude`. */
  claudeBin?: string;
  /** The configured `codex` binary; defaults to $HARNESSD_CODEX_BIN, then `codex`. */
  codexBin?: string;
  /** The configured `opencode` binary; defaults to $HARNESSD_OPENCODE_BIN, then `opencode`. */
  opencodeBin?: string;
  antigravityBin?: string;
  /** The configured `grok` binary; defaults to $HARNESSD_GROK_BIN, then `grok`. */
  grokBin?: string;
  /** `--permission-mode` for the live Claude Code session (D-076). */
  permissionMode?: string;
  /** Adds `--dangerously-skip-permissions` to the live session (D-076). */
  skipPermissions?: boolean;
  /**
   * The live session factory (D-107). The daemon passes the Claude Code live session; tests
   * inject a fake. Unset or `false` keeps today's per-turn transport for every harness.
   */
  session?: ChatSessionFactory | false;
  /** Tests shorten the idle reap. Default CHAT_SESSION_IDLE_MS (30 min). */
  sessionIdleMs?: number;
  /** Tests shorten the live session's no-output watchdog. Default STALL_MS (10 min). */
  sessionStallMs?: number;
  /** Tests shorten one live turn's budget. Default CHAT_SESSION_TURN_MS (30 min). */
  sessionTurnMs?: number;
}

/** Builds one live session for a thread. */
export type ChatSessionFactory = (options: ChatSessionOptions) => ChatSession | undefined;

interface ThreadChat {
  /** Validates, stores the user message and queues the turn. */
  post(input: CoordinatorMessageRequest): Promise<CoordinatorMessageAccepted>;
  /**
   * Appends the connect notice to the Project's thread and starts one survey turn when the
   * chat is idle (D-095, D-099). It runs in setup; a running turn leaves only the notice. It
   * never throws, so a key save succeeds even when the proposal cannot start.
   */
  linearConnected(blocked?: boolean): Promise<{
    notice: CoordinatorNoticeItem;
    turn?: CoordinatorMessageAccepted;
  }>;
  /**
   * Starts one survey and proposal turn (MET-460, D-074). A running turn is steered or
   * queued like any other message (D-107).
   */
  proposeLinear(): Promise<CoordinatorMessageAccepted>;
  /**
   * Sends the owner's answer to an adoption question card (MET-460, D-011). Like the proposal,
   * it runs while the Project is in setup; the loop still has to pass its own checks before
   * dispatch.
   */
  postAdoption(text: string): Promise<CoordinatorMessageAccepted>;
  /**
   * Posts one structured question card in the Project's thread (D-011, MET-460). The proposal
   * turn calls it through `harnessd ctl question`.
   */
  askQuestion(input: {
    question: string;
    options?: string[];
    recommendation?: string;
  }): Promise<CoordinatorQuestionItem>;
  /**
   * The thread after `after` (all items when undefined), in seq order. A query object adds
   * the MET-1025 window, before and types reads.
   */
  history(query?: number | HistoryQuery): Promise<CoordinatorMessagesView>;
  /** Kills the requested thread's turn, or interrupts it and keeps the live session (D-107). */
  stop(input: CoordinatorStopRequest): Promise<{ turnId: string; stopped: true }>;
  /** The ctl shim the chat uses, when the running CLI was resolved. */
  ctlCommand(): CtlCommand | undefined;
  /** Settles a turn a previous daemon left open. Called before the first message. */
  recover(): Promise<void>;
  /** True while a turn, its compaction or an open background task runs (D-033). */
  running(): boolean;
  /** Cancels an admitted turn or compaction when the daemon is paused. */
  pause(): Promise<void>;
  /** The running turn's id, for diagnostics. */
  turnId(): string | undefined;
  /** Stops the live session on archive, keeping the session id for a later cold resume. */
  reap(): Promise<void>;
  close(): void;
}

export interface CoordinatorChat extends ThreadChat {
  history(query?: number | HistoryQuery, threadId?: string): Promise<CoordinatorMessagesView>;
  threads(): Promise<CoordinatorThreadsView>;
  createThread(name?: string): Promise<CoordinatorThread>;
  renameThread(id: string, name: string): Promise<CoordinatorThread>;
  archiveThread(id: string, archived: boolean): Promise<CoordinatorThread>;
  state(
    threadId: string | undefined,
    main: () => CoordinatorStateView,
  ): Promise<CoordinatorStateView>;
  mainRunning(): boolean;
  recordActivity(at: string, threadId?: string): void;
}

interface OpenCall {
  tool: string;
  args: unknown;
  /** D-083: the call's kind fields, kept so an interrupted settle carries them too. */
  meta: ToolMeta;
  /** D-107: the harness runs this call in the background, so it may outlive the turn. */
  background?: boolean;
}

type ToolMeta = Pick<CoordinatorToolItem, "kind" | "label" | "todos" | "parentId">;

/** The D-083 fields of a tool event, only those it set. */
function toolMeta(event: ToolMeta): ToolMeta {
  return {
    ...(event.kind === undefined ? {} : { kind: event.kind }),
    ...(event.label === undefined ? {} : { label: event.label }),
    ...(event.todos === undefined ? {} : { todos: event.todos }),
    ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
  };
}

interface LiveTurn {
  turnId: string;
  messageId: string;
  /** D-107: an owner message or a harness-started background turn. */
  origin: "owner" | "background";
  harness: HarnessId;
  /** The harness's adapter; a live session uses it only as a cold-start fallback. */
  adapter: HarnessAdapter;
  /** D-107: this turn runs on the thread's live session when one is available. */
  live: boolean;
  /** The resolved coordinator agent, for the live session's model and effort. */
  agent: ResolvedAgentConfig;
  model?: string;
  /** The effort level the turn passes (MET-343). */
  effort?: string;
  run?: AdapterRun;
  pid?: number;
  started: boolean;
  stopRequested: boolean;
  ended: boolean;
  openCalls: Map<string, OpenCall>;
  blocks: string[];
  deltaText: string;
  tokens: TokenUsage;
  /** The latest model call's prompt size, from usage events only (D-074). */
  contextTokens?: number;
  result?: RunResult;
  done: Promise<void>;
  finish: () => void;
}

/** One owner message waiting for the running turn to end (D-107). */
interface QueuedMessage {
  text: string;
  messageId: string;
  turnId: string;
}

interface SavedAnswer {
  hash: string;
  answer: CoordinatorMessageAccepted;
}

/** A POST that holds the per-repo turn while its user message is being made durable. */
interface Admission {
  key: string;
  hash: string;
  turnId: string;
  answer: Promise<CoordinatorMessageAccepted>;
}

const MESSAGE_BODY: BodySpec = {
  threadId: { type: "string" },
  text: { type: "string", required: true, nonEmpty: true, max: MAX_MESSAGE_BYTES },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

const STOP_BODY: BodySpec = {
  threadId: { type: "string" },
  turnId: { type: "string", required: true, nonEmpty: true, max: 128 },
};

/** POST /api/coordinator/messages. The text is measured after trimming. */
export function parseMessageBody(body: unknown): CoordinatorMessageRequest {
  const value = parseBody(body, MESSAGE_BODY);
  const text = (value.text as string).trim();
  if (text.length === 0) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      text: "Must not be empty.",
    });
  }
  if (Buffer.byteLength(text, "utf8") > MAX_MESSAGE_BYTES) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      text: `Must be at most ${MAX_MESSAGE_BYTES} bytes.`,
    });
  }
  return {
    text,
    idempotencyKey: value.idempotencyKey as string,
    ...(typeof value.threadId === "string" ? { threadId: value.threadId } : {}),
  };
}

export function parseStopBody(body: unknown): CoordinatorStopRequest {
  const value = parseBody(body, STOP_BODY);
  return {
    turnId: value.turnId as string,
    ...(typeof value.threadId === "string" ? { threadId: value.threadId } : {}),
  };
}

/** POST /api/coordinator/questions: one structured question card from the chat (MET-460). */
export function parseQuestionBody(body: unknown): {
  question: string;
  options?: string[];
  recommendation?: string;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", "the request body is invalid");
  }
  const input = body as Record<string, unknown>;
  const allowed = new Set(["question", "options", "recommendation"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, "invalid_body", "the request body is invalid", {
        [key]: "Unknown field.",
      });
    }
  }
  if (typeof input.question !== "string" || input.question.trim() === "") {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      question: "Must be a non-empty string.",
    });
  }
  let options: string[] | undefined;
  if (input.options !== undefined) {
    if (
      !Array.isArray(input.options) ||
      input.options.some((option) => typeof option !== "string" || option.trim() === "")
    ) {
      throw new HttpError(400, "invalid_body", "the request body is invalid", {
        options: "Must be a list of non-empty strings.",
      });
    }
    options = input.options.map((option) => (option as string).trim());
  }
  if (
    input.recommendation !== undefined &&
    (typeof input.recommendation !== "string" || input.recommendation.trim() === "")
  ) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      recommendation: "Must be a non-empty string.",
    });
  }
  return {
    question: input.question.trim(),
    ...(options === undefined ? {} : { options }),
    ...(input.recommendation === undefined
      ? {}
      : { recommendation: (input.recommendation as string).trim() }),
  };
}

/** One GET messages read (MET-1025). `after`, `window` and `before` exclude each other. */
export interface HistoryQuery {
  after?: number;
  /** The items from the last compaction record on, plus every unanswered question. */
  window?: "latest";
  /** The previous compaction segment before this seq, capped at the newest items. */
  before?: number;
  /** Only items of these types. */
  types?: ReadonlySet<CoordinatorItem["type"]>;
}

/** The most items one `before` read returns. */
export const HISTORY_SEGMENT_CAP = 500;

const ITEM_TYPES: ReadonlySet<string> = new Set(COORDINATOR_ITEM_TYPES);

function parseSeq(query: URLSearchParams | undefined, name: string): number | undefined {
  const raw = query?.get(name);
  if (raw === null || raw === undefined || raw === "") return undefined;
  const message = `${name} must be a whole number from 0.`;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, "invalid_query", message);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new HttpError(400, "invalid_query", message);
  return value;
}

/** GET messages: the after, window, before and types query values (MET-1025). */
export function parseHistoryQuery(query: URLSearchParams | undefined): HistoryQuery {
  const result: HistoryQuery = {};
  const after = parseSeq(query, "after");
  if (after !== undefined) result.after = after;
  const before = parseSeq(query, "before");
  if (before !== undefined) result.before = before;
  const window = query?.get("window");
  if (window !== null && window !== undefined && window !== "") {
    if (window !== "latest") {
      throw new HttpError(400, "invalid_query", "window must be latest.");
    }
    result.window = "latest";
  }
  const picked = [result.after, result.before, result.window].filter((v) => v !== undefined);
  if (picked.length > 1) {
    throw new HttpError(400, "invalid_query", "Use only one of after, window and before.");
  }
  const types = query?.get("types");
  if (types !== null && types !== undefined) {
    const names = types.split(",").map((name) => name.trim());
    const unknown = names.filter((name) => !ITEM_TYPES.has(name));
    if (names.length === 0 || unknown.length > 0) {
      throw new HttpError(
        400,
        "invalid_body",
        `types must list item types from: ${COORDINATOR_ITEM_TYPES.join(", ")}.`,
      );
    }
    result.types = new Set(names as CoordinatorItem["type"][]);
  }
  return result;
}

/** The items one history read returns, and whether older items remain (MET-1025). */
export function selectHistory(
  items: readonly CoordinatorItem[],
  query: HistoryQuery,
): { items: CoordinatorItem[]; earlier?: boolean } {
  const filter = (list: CoordinatorItem[]): CoordinatorItem[] =>
    query.types === undefined ? list : list.filter((item) => query.types?.has(item.type));
  if (query.window === "latest") {
    let start = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.type === "compaction") {
        start = i;
        break;
      }
    }
    const answered = new Set<string>();
    for (const item of items) if (item.type === "answer") answered.add(item.questionId);
    const open = items
      .slice(0, start)
      .filter((item) => item.type === "question" && !answered.has(item.id));
    return { items: filter([...open, ...items.slice(start)]), earlier: start > 0 };
  }
  if (query.before !== undefined) {
    const before = query.before;
    let end = items.findIndex((item) => item.seq >= before);
    if (end === -1) end = items.length;
    if (query.types !== undefined) {
      // A filtered read crosses compactions: it takes the newest matches below `before`,
      // up to the cap, so a page is empty only when no older match is left (review R8).
      const picked: CoordinatorItem[] = [];
      let i = end - 1;
      for (; i >= 0 && picked.length < HISTORY_SEGMENT_CAP; i--) {
        const item = items[i];
        if (item !== undefined && query.types.has(item.type)) picked.push(item);
      }
      let earlier = false;
      for (; i >= 0 && !earlier; i--) {
        const item = items[i];
        if (item !== undefined && query.types.has(item.type)) earlier = true;
      }
      return { items: picked.reverse(), earlier };
    }
    let start = 0;
    for (let i = end - 1; i >= 0; i--) {
      if (items[i]?.type === "compaction") {
        start = i;
        break;
      }
    }
    if (end - start > HISTORY_SEGMENT_CAP) start = end - HISTORY_SEGMENT_CAP;
    return { items: items.slice(start, end), earlier: start > 0 };
  }
  const after = query.after;
  return { items: filter(after === undefined ? [...items] : items.filter((i) => i.seq > after)) };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A stable hash of the trimmed text, so the same key with new text is a conflict. */
function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The last 20 messages as a plain summary, the fallback when a summary turn fails. */
export function summaryFromItems(items: readonly CoordinatorItem[], limit = 20): string {
  const lines: string[] = [];
  // D-083: the last 20 messages count only user, assistant and compaction items, so reasoning
  // and tool items never push a message out and never enter the summary.
  const messages = items.filter(
    (item) => item.type === "user" || item.type === "assistant" || item.type === "compaction",
  );
  for (const item of messages.slice(-limit)) {
    if (item.type === "user") lines.push(`Owner: ${oneLine(item.text)}`);
    else if (item.type === "assistant") lines.push(`Coordinator: ${oneLine(item.text)}`);
    else if (item.type === "compaction") lines.push(`Earlier summary: ${oneLine(item.summary)}`);
  }
  return lines.join("\n");
}

/** The most recent compaction's summary, when there is one. */
export function lastCompactionSummary(items: readonly CoordinatorItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.type === "compaction") return item.summary;
  }
  return undefined;
}

const SUMMARY_PROMPT = [
  "Summarize the conversation so far for a fresh session that continues it.",
  "Cover, in a few short sections: the open decisions, the issues and keys you touched, and the owner's preferences and instructions.",
  "Write only the summary. Do not call a tool and do not edit anything.",
].join("\n");

/**
 * Resolves the running daemon's own CLI. A source install runs `dist/bin.js` through a
 * wrapper, so its folder has no `harnessd`; the chat needs the file itself (R3).
 */
export function resolveCtlCommand(
  options: { argv1?: string; bin?: string; node?: string } = {},
): { node: string; bin: string } | undefined {
  const explicit = options.bin;
  const raw = explicit ?? options.argv1 ?? process.argv[1];
  if (raw === undefined || raw === "") return undefined;
  let bin: string;
  try {
    bin = realpathSync(raw);
  } catch {
    return undefined;
  }
  // Only the documented CLI is accepted from argv; an injected value is already vetted.
  if (explicit === undefined && basename(bin) !== "bin.js") return undefined;
  return { node: options.node ?? process.execPath, bin };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function ctlShimPath(input: {
  home: string;
  repoDir: string;
  repoName?: string;
  projectDir?: string | undefined;
}): {
  dir: string;
  shim: string;
} {
  const dir = join(
    coordinatorThreadDir({
      home: input.home,
      repoDir: input.repoDir,
      ...(input.repoName === undefined ? {} : { repoName: input.repoName }),
      projectDir: input.projectDir,
    }),
    "bin",
  );
  return { dir, shim: join(dir, "harnessd") };
}

/** The shim's text: it names the Project, when there is one, then runs the daemon's CLI. */
export function ctlShimText(input: { node: string; bin: string; project?: string }): string {
  const project =
    input.project === undefined
      ? ""
      : `HARNESSD_PROJECT=${shellQuote(input.project)}\nexport HARNESSD_PROJECT\n`;
  return `#!/bin/sh\n${project}exec ${shellQuote(input.node)} ${shellQuote(input.bin)} "$@"\n`;
}

/**
 * Writes the `harnessd` shim that runs this daemon's own node and bin.js: per Project in
 * `<project>/coordinator/bin`, where it sets HARNESSD_PROJECT (MET-407), else per repo.
 */
function ensureCtlShim(input: {
  home: string;
  repoDir: string;
  repoName?: string;
  projectDir?: string | undefined;
  project?: string | undefined;
  node: string;
  bin: string;
}): CtlCommand {
  const { dir, shim } = ctlShimPath(input);
  mkdirSync(dir, { recursive: true });
  const content = ctlShimText({
    node: input.node,
    bin: input.bin,
    ...(input.project === undefined ? {} : { project: input.project }),
  });
  let current: string | undefined;
  try {
    current = readFileSync(shim, "utf8");
  } catch {
    // Missing: write it below.
  }
  if (current !== content) writeFileSync(shim, content, { mode: 0o755 });
  chmodSync(shim, 0o755);
  return { node: input.node, bin: input.bin, shim, path: dir };
}

function resolveChatCtl(options: CoordinatorChatOptions): { command?: CtlCommand; error?: string } {
  const resolved = resolveCtlCommand({
    ...(options.cliBin === undefined ? {} : { bin: options.cliBin }),
    ...(options.nodePath === undefined ? {} : { node: options.nodePath }),
  });
  let ctlCommand: CtlCommand | undefined;
  let shimError: string | undefined;
  if (resolved === undefined) {
    shimError = "the running daemon's CLI bin.js could not be resolved";
  } else {
    try {
      ctlCommand = ensureCtlShim({
        home: options.globalDir,
        repoDir: options.repoDir,
        ...(options.repoName === undefined ? {} : { repoName: options.repoName }),
        projectDir: options.projectDir,
        project: options.projectDir === undefined ? undefined : options.project,
        ...resolved,
      });
    } catch (error) {
      const { shim } = ctlShimPath({
        home: options.globalDir,
        repoDir: options.repoDir,
        ...(options.repoName === undefined ? {} : { repoName: options.repoName }),
        projectDir: options.projectDir,
      });
      shimError = `could not write ${shim}: ${(error as Error).message}`;
      options.log(`coordinator chat: the ctl shim is unavailable: ${shimError}`);
    }
  }
  return ctlCommand === undefined
    ? { error: shimError ?? "ctl shim unavailable" }
    : { command: ctlCommand };
}

function createThreadChat(
  options: CoordinatorChatOptions & { store: ThreadStore; threadId?: string },
  ctl: ReturnType<typeof resolveChatCtl>,
): ThreadChat {
  const env = options.env ?? process.env;
  const { command: ctlCommand, error: shimError } = ctl;
  const { workspace: vaultDir } = vaultDirs(options.globalDir, options.repoDir, options.projectDir);
  let current: LiveTurn | undefined;
  /** The harness-started turn that is recording a background task's report (D-107). */
  let background: LiveTurn | undefined;
  /** The thread's live harness process, when its harness keeps one (D-107). */
  let session: ChatSession | undefined;
  /** The harness, model and effort the live process was started with. */
  let sessionKey: string | undefined;
  /** Owner messages held until the running turn ends (D-107). */
  const queued: QueuedMessage[] = [];
  /** Background calls that outlived their turn, for the 2-hour safe-point stop (D-107). */
  const backgroundCalls = new Map<
    string,
    { call: OpenCall; turnId: string; session: ChatSession | undefined }
  >();
  /** Session events are handled in order, one store append at a time. */
  let sessionQueue = Promise.resolve();
  let idleTimer: NodeJS.Timeout | undefined;
  /** Reservations made synchronously, before the first await of a POST (R1). */
  let admission: Admission | undefined;
  const saved = new Map<string, SavedAnswer>();

  async function loaded(): Promise<ThreadStore> {
    await options.store.load();
    return options.store;
  }

  function ready(): void {
    if (!options.ready()) {
      throw new HttpError(
        409,
        "setup_incomplete",
        "The loop has not started. Finish setup in Settings.",
      );
    }
  }

  /** The coordinator agent resolved through its role kind (D-101). */
  function coordinatorAgent(): ResolvedAgentConfig {
    const config = options.config();
    const name = agentForKind(config, "coordinator");
    if (name === undefined) {
      throw new Error(
        `unknown coordinator agent, expected one whose role kind is coordinator among ${Object.keys(config.agents).join(", ")}`,
      );
    }
    return resolveAgentConfig(config, name);
  }

  /** The coordinator's harness and model, or a 409 that names every reason. */
  function chooseHarness(): {
    harness: HarnessId;
    adapter: HarnessAdapter;
    agent: ResolvedAgentConfig;
  } {
    let agent: ResolvedAgentConfig;
    try {
      agent = coordinatorAgent();
    } catch (error) {
      throw new HttpError(
        409,
        "no_harness",
        `No coordinator agent is configured: ${(error as Error).message}`,
      );
    }
    const adapters = options.adapters() ?? {};
    const reasons: string[] = [];
    const candidates: HarnessId[] = [];
    // D-035: while a hold is on the configured harness, only the fallback applies.
    if (options.held?.(agent.harness) === true) {
      // D-085: each step of the resolved list, in order. Never the role order (D-074).
      const { steps } = resolveFallbacks(agent);
      if (steps.length === 0) reasons.push(`${agent.harness}: held`);
      for (const step of steps) candidates.push(step.harness);
    } else {
      candidates.push(agent.harness);
    }
    let unsupported: HarnessId | undefined;
    for (const harness of candidates) {
      const adapter = adapters[harness];
      if (adapter === undefined) {
        reasons.push(`${harness}: no adapter is available`);
        continue;
      }
      if (!isChatHarness(harness)) {
        unsupported ??= harness;
        reasons.push(`${harness}: ${chatHarnessRejection(harness)}`);
        continue;
      }
      return {
        harness,
        adapter,
        agent,
      };
    }
    const message = reasons.join(" ");
    if (unsupported !== undefined) {
      throw new HttpError(
        409,
        "harness_unsupported",
        `The coordinator chat cannot run on ${unsupported}. ${message}`,
      );
    }
    throw new HttpError(409, "no_harness", `No harness can run the coordinator chat. ${message}`);
  }

  /**
   * PATH first has the per-repo `harnessd` shim, so `harnessd ctl` is this daemon. Without
   * that shim there is no PATH override: the inherited PATH is never a fallback (R2).
   */
  function chatEnv(): Record<string, string> {
    const home = env.HARNESSD_HOME ?? options.globalDir;
    if (ctlCommand === undefined) return { HARNESSD_HOME: home };
    const path = [ctlCommand.path, env.PATH]
      .filter((value): value is string => value !== undefined && value !== "")
      .join(delimiter);
    return {
      HARNESSD_HOME: home,
      ...(path === "" ? {} : { PATH: path }),
    };
  }

  function emit(event: ServerEvent): void {
    options.bus.publish(
      options.threadId === undefined
        ? event
        : ({ ...event, data: { ...event.data, threadId: options.threadId } } as ServerEvent),
    );
  }

  function publish(item: CoordinatorItem): void {
    switch (item.type) {
      case "user":
      case "assistant":
        emit({ type: "coordinator.message", data: item });
        return;
      case "tool":
        emit({ type: "coordinator.tool", data: item });
        return;
      case "reasoning":
        emit({ type: "coordinator.reasoning", data: item });
        return;
      case "turn":
        emit({ type: "coordinator.turn", data: item });
        return;
      case "compaction":
        emit({ type: "coordinator.compaction", data: item });
        return;
      case "notice":
        // MET-460: the connect notice reaches open streams as the loop's notices do.
        options.bus.publish({ type: "coordinator.notice", data: item });
        return;
      case "question":
        options.bus.publish({ type: "coordinator.question", data: item });
        return;
    }
  }

  async function append(t: ThreadStore, item: NewCoordinatorItem): Promise<CoordinatorItem> {
    const stored = await t.append(item);
    publish(stored);
    return stored;
  }

  async function turnRecord(
    t: ThreadStore,
    turnId: string,
    state: CoordinatorTurnItem["state"],
    error?: string,
    origin?: "owner" | "background",
  ): Promise<CoordinatorTurnItem> {
    const item = (await t.append({
      type: "turn",
      turnId,
      state,
      ...(error === undefined ? {} : { error }),
      ...(origin === "background" ? { origin: "background" as const } : {}),
    })) as CoordinatorTurnItem;
    publish(item);
    return item;
  }

  /** Every call still running in this turn settles as interrupted before the end record. */
  async function settleOpenCalls(t: ThreadStore, live: LiveTurn, all = false): Promise<void> {
    for (const [callId, call] of live.openCalls) {
      // D-107: a live session keeps a background task open past the turn; its own result
      // arrives in a harness-started turn later. The background stop settles it instead.
      if (!all && live.live && call.background === true) {
        backgroundCalls.set(callId, { call, turnId: live.turnId, session });
        continue;
      }
      await append(t, {
        type: "tool",
        turnId: live.turnId,
        callId,
        tool: call.tool,
        args: call.args,
        status: "interrupted",
        ...call.meta,
      });
    }
    live.openCalls.clear();
  }

  function liveTurn(
    turnId: string,
    messageId: string,
    chosen: { harness: HarnessId; adapter: HarnessAdapter; agent: ResolvedAgentConfig },
    origin: "owner" | "background" = "owner",
    liveSession = false,
  ): LiveTurn {
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // MET-343: the model and effort for the harness the turn runs on, its default included.
    const { model, effort } = configOnHarness(chosen.agent, chosen.harness);
    return {
      turnId,
      messageId,
      origin,
      harness: chosen.harness,
      adapter: chosen.adapter,
      live: liveSession,
      agent: chosen.agent,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      started: false,
      stopRequested: false,
      ended: false,
      openCalls: new Map(),
      blocks: [],
      deltaText: "",
      tokens: emptyTokenUsage(),
      done,
      finish: () => {
        if (origin === "owner") {
          current = undefined;
          options.onTurnChange?.(false);
        } else {
          background = undefined;
        }
        finish();
      },
    };
  }

  async function handleEvent(t: ThreadStore, live: LiveTurn, event: AdapterEvent): Promise<void> {
    switch (event.type) {
      case "start":
        live.pid = event.pid;
        // A live session is already marked started when its first message was written.
        if (live.started) return;
        live.started = true;
        await turnRecord(t, live.turnId, "started", undefined, live.origin);
        return;
      case "text_delta":
        live.deltaText += event.text;
        emit({
          type: "coordinator.delta",
          data: { turnId: live.turnId, text: event.text },
        });
        return;
      case "text":
        live.blocks.push(event.text);
        return;
      case "reasoning_delta":
        // D-083: display only. Reasoning text never joins the reply blocks or the deltaText.
        emit({
          type: "coordinator.delta",
          data: { turnId: live.turnId, text: event.text, kind: "reasoning", id: event.id },
        });
        return;
      case "reasoning":
        await append(t, {
          type: "reasoning",
          turnId: live.turnId,
          text: event.text,
          ...(event.headline === undefined ? {} : { headline: event.headline }),
        });
        return;
      case "tool":
        if (event.status === "running") {
          // A harness may repeat a running update; the start is stored once.
          if (live.openCalls.has(event.id)) return;
          live.openCalls.set(event.id, {
            tool: event.name,
            args: event.input,
            meta: toolMeta(event),
            ...(runsInBackground(event.input) ? { background: true } : {}),
          });
          await append(t, {
            type: "tool",
            turnId: live.turnId,
            callId: event.id,
            tool: event.name,
            args: event.input,
            status: "running",
            ...toolMeta(event),
          });
        } else {
          live.openCalls.delete(event.id);
          backgroundCalls.delete(event.id);
          await append(t, {
            type: "tool",
            turnId: live.turnId,
            callId: event.id,
            tool: event.name,
            args: event.input,
            status: event.status,
            ...(event.result === undefined ? {} : { result: event.result }),
            ...toolMeta(event),
          });
        }
        return;
      case "usage":
        live.tokens = event.tokens;
        // D-083: the running input and output totals, cached tokens left out. Never stored.
        emit({
          type: "coordinator.usage",
          data: {
            turnId: live.turnId,
            input: event.tokens.input,
            output: event.tokens.output,
          },
        });
        // Only the adapter's per-call context counts; cumulative tokens never set it.
        if (event.contextTokens !== undefined) live.contextTokens = event.contextTokens;
        return;
      case "end":
        // Context size comes from the last usage event, never the cumulative end total.
        live.result = event.result;
        live.tokens = event.result.tokens;
        return;
      default:
        return;
    }
  }

  /** The assistant text: the harness's final result, then the finished blocks, then deltas. */
  function replyText(live: LiveTurn): string {
    const final = live.result?.finalText?.trim();
    if (final !== undefined && final !== "") return live.result?.finalText ?? final;
    if (live.blocks.length > 0) return live.blocks.join("\n\n");
    return live.deltaText;
  }

  function logUsage(live: LiveTurn, result: RunResult | undefined): void {
    const tokens = result?.tokens ?? live.tokens;
    const cached = tokens.cacheRead + tokens.cacheWrite;
    options.log(
      `coordinator chat: ${live.harness} used ${tokens.input} input, ${cached} cached, ${tokens.output} output tokens`,
    );
  }

  /** The identity of the adopted mapping the current session was briefed on (MET-460 R5). */
  function linearMappingFingerprint(linear: MergedConfig["linear"] | undefined): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          adopted: linear?.adopted,
          adopted_at: linear?.adopted_at,
          team_id: linear?.team_id,
          project: linear?.project,
          milestone: linear?.milestone,
          states: linear?.states,
          area_labels: linear?.area_labels,
          title_pattern: linear?.title_pattern,
          body_template: linear?.body_template,
        }),
      )
      .digest("hex");
  }

  /** The prompt, the brief and the session bookkeeping one turn needs (D-074, D-099). */
  async function prepareTurn(
    t: ThreadStore,
    live: LiveTurn,
    text: string,
  ): Promise<{ prompt: string; switched: boolean; cold: boolean; resume?: string }> {
    const meta = t.meta;
    const switched = meta.harness !== undefined && meta.harness !== live.harness;
    const needsBrief =
      options.threadId !== undefined && (meta.needsBrief ?? meta.harness === undefined);
    const summary = needsBrief
      ? undefined
      : switched
        ? (lastCompactionSummary(t.items) ?? summaryFromItems(t.items))
        : lastCompactionSummary(t.items);
    const cold = meta.sessionId === undefined || switched;
    const linearConnected = (await options.linearKeyConnected?.()) ?? false;
    const linearConfig = options.config().linear;
    const mappingVersion = linearMappingFingerprint(linearConfig);
    // A resumed session opened before the key was connected has the old base prompt. The
    // proposal turn carries the adoption instructions again, so it still asks the cards and
    // gets the final confirmation (MET-460 R4). A mapping changed through ctl refreshes the
    // title and body guidance on the next ordinary turn too (MET-460 R5).
    const proposalTurn = text === LINEAR_CONNECT_MESSAGE;
    const mappingChanged = !cold && t.meta.linearMapping !== mappingVersion;
    const brief = needsBrief
      ? await buildThreadBrief({
          repoDir: options.repoDir,
          ...(vaultDir === undefined ? {} : { vaultDir }),
          ...((await options.briefSources?.()) ?? { questions: [], parents: [] }),
        })
      : "";
    const prompt = cold
      ? `${await buildChatPrompt({
          repoDir: options.repoDir,
          ...(options.taskSource === undefined ? {} : { taskSource: options.taskSource() }),
          linear: linearConfig,
          linearConnected,
          ...(options.skillsDir === undefined ? {} : { skillsDir: options.skillsDir }),
          ...(options.project === undefined || options.projectDir === undefined
            ? {}
            : { project: options.project }),
          ...(summary === undefined || summary === "" ? {} : { summary }),
        })}${brief === "" ? "" : `\n\n${brief}`}\n## Owner message\n\n${text}\n`
      : proposalTurn || mappingChanged
        ? `${linearAdoptionNote(linearConfig)}\n## Owner message\n\n${text}\n`
        : text;
    if (switched || (meta.harness === undefined && !needsBrief)) {
      await t.updateMeta({
        harness: live.harness,
        ...(switched ? { sessionId: undefined } : {}),
      });
    }
    if (t.meta.linearMapping !== mappingVersion) {
      await t.updateMeta({ linearMapping: mappingVersion });
    }
    const resume = cold ? undefined : t.meta.sessionId;
    return { prompt, switched, cold, ...(resume === undefined ? {} : { resume }) };
  }

  /** Stops the thread's live process and forgets it; the next live turn starts it again. */
  async function reapLiveSession(): Promise<void> {
    if (session === undefined) return;
    const previous = session;
    session = undefined;
    sessionKey = undefined;
    await previous.stop();
  }

  /** One turn on today's per-turn CLI process (Codex, OpenCode and Grok; D-107, D-108). */
  async function runTurn(t: ThreadStore, live: LiveTurn, text: string): Promise<void> {
    try {
      const { prompt, resume } = await prepareTurn(t, live, text);
      // D-107: a switch to the per-turn transport reaps the thread's live Claude Code
      // process, so a later switch back starts a new cold session, not the old conversation.
      await reapLiveSession();
      const task: Task = {
        id: `coordinator-chat-${live.turnId}`,
        title: "Coordinator chat",
        prompt,
        budgetMs: CHAT_TURN_BUDGET_MS,
        chat: true,
        env: chatEnv(),
        ...(live.model === undefined ? {} : { model: live.model }),
        ...(live.effort === undefined ? {} : { effort: live.effort }),
        ...(resume === undefined ? {} : { resumeSessionId: resume }),
      };
      const paused = await options.paused?.();
      if (live.stopRequested || paused) {
        live.stopRequested = true;
        await finishTurn(t, live);
        return;
      }
      if (t.meta.needsBrief === true)
        await t.updateMeta({ harness: live.harness, needsBrief: false });
      if (live.stopRequested) {
        await finishTurn(t, live);
        return;
      }
      const adapter = live.adapter;
      const run = adapter.start(task, options.repoDir);
      live.run = run;
      for await (const event of run.events) {
        await handleEvent(t, live, event);
      }
      await finishTurn(t, live);
    } catch (error) {
      await failTurn(t, live, error);
    }
  }

  /**
   * One turn on the thread's live session (D-107). The turn ends on the harness result,
   * handled by onSessionEvent, never on this function's return.
   */
  async function runLiveTurn(t: ThreadStore, live: LiveTurn, text: string): Promise<void> {
    const { prompt, switched } = await prepareTurn(t, live, text);
    if (switched || t.meta.needsBrief === true) {
      await t.updateMeta({ harness: live.harness, needsBrief: false });
    }
    const paused = await options.paused?.();
    if (live.stopRequested || paused) {
      live.stopRequested = true;
      await finishTurn(t, live);
      return;
    }
    const active = await ensureSession(t, live);
    if (active === undefined) {
      // No live session factory: fall back to today's per-turn process.
      await runTurn(t, live, text);
      return;
    }
    live.started = true;
    await turnRecord(t, live.turnId, "started", undefined, live.origin);
    if (!(await active.send(prompt))) {
      throw new Error("the live session could not take the message");
    }
    armIdle();
  }

  /** The thread's live session, started or restarted for this turn (D-107). */
  async function ensureSession(t: ThreadStore, live: LiveTurn): Promise<ChatSession | undefined> {
    if (typeof options.session !== "function") {
      await reapLiveSession();
      return undefined;
    }
    const { model, effort } = configOnHarness(live.agent, live.harness);
    const key = `${live.harness}|${model ?? ""}|${effort ?? ""}`;
    if (session !== undefined && sessionKey !== key) await reapLiveSession();
    // A process that exited on its own is a lost session (D-107). Do not restart the same
    // object: its argv and env are from the old turn. A new session resumes from the meta.
    if (session !== undefined && !session.live()) {
      session = undefined;
      sessionKey = undefined;
    }
    if (session === undefined) {
      const factory: ChatSessionFactory = options.session as ChatSessionFactory;
      let created: ChatSession | undefined;
      const next = factory({
        harness: live.harness,
        worktree: options.repoDir,
        bin: sessionBin(live.harness),
        env: chatEnv(),
        ...(live.harness === "claude-code" && options.permissionMode !== undefined
          ? { permissionMode: options.permissionMode }
          : {}),
        ...(live.harness === "claude-code" && options.skipPermissions !== undefined
          ? { skipPermissions: options.skipPermissions }
          : {}),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(t.meta.sessionId === undefined ? {} : { resumeSessionId: t.meta.sessionId }),
        // Codex keeps its thread store in CODEX_HOME; a per-thread folder lets a later
        // process resume with thread/resume after an idle reap or daemon restart.
        ...(live.harness === "codex" ? { stateDir: join(t.dir, "codex-home") } : {}),
        ...(options.sessionStallMs === undefined ? {} : { stallMs: options.sessionStallMs }),
        ...(options.sessionTurnMs === undefined ? {} : { turnBudgetMs: options.sessionTurnMs }),
        onEvent: (event) => onSessionEvent(t, event, created),
        log: options.log,
      });
      if (next === undefined) return undefined;
      created = next;
      session = next;
      sessionKey = key;
    }
    if (!session.live()) session.start();
    return session;
  }

  /** The harness binary a live session starts, from the role's config or the environment. */
  function sessionBin(harness: HarnessId): string {
    if (harness === "codex") return options.codexBin ?? env.HARNESSD_CODEX_BIN ?? "codex";
    if (harness === "opencode") {
      return options.opencodeBin ?? env.HARNESSD_OPENCODE_BIN ?? "opencode";
    }
    if (harness === "antigravity")
      return options.antigravityBin ?? env.HARNESSD_AGY_BIN?.trim() ?? "agy";
    if (harness === "grok") return options.grokBin ?? env.HARNESSD_GROK_BIN ?? "grok";
    return options.claudeBin ?? env.HARNESSD_CLAUDE_BIN ?? "claude";
  }

  async function finishTurn(t: ThreadStore, live: LiveTurn, completed?: RunResult): Promise<void> {
    if (live.ended) return;
    live.ended = true;
    try {
      const result = completed ?? live.result;
      if (completed !== undefined) live.result = completed;
      await settleOpenCalls(t, live);
      const text = replyText(live);
      if (text.trim() !== "") {
        await append(t, {
          type: "assistant",
          turnId: live.turnId,
          text,
        } satisfies NewCoordinatorItem);
      }
      const stopped = live.stopRequested || result?.status === "cancelled";
      if (stopped) {
        await turnRecord(t, live.turnId, "stopped", undefined, live.origin);
      } else if (result === undefined || result.status !== "ok") {
        await turnRecord(
          t,
          live.turnId,
          "failed",
          result?.error ?? result?.status ?? "the harness ended without a result",
          live.origin,
        );
      } else {
        await turnRecord(t, live.turnId, "ended", undefined, live.origin);
      }
      logUsage(live, result);
      const sessionId = result?.sessionId ?? t.meta.sessionId;
      await t.updateMeta({
        ...(sessionId === undefined ? {} : { sessionId }),
        contextTokens: live.contextTokens ?? t.meta.contextTokens,
      });
      // D-107: a live session uses the harness's own compaction. The D-074 summary turn
      // stays for the per-turn transport (Codex and OpenCode).
      if (
        !live.live &&
        !live.stopRequested &&
        live.contextTokens !== undefined &&
        live.contextTokens >= CONTEXT_BUDGET
      ) {
        try {
          await compact(t, live);
        } catch (error) {
          // The turn itself ended and is recorded; a failed compaction must not hide that.
          options.log(`coordinator chat: compaction failed: ${(error as Error).message}`);
        }
      }
    } finally {
      live.finish();
    }
    void afterTurn(t);
  }

  async function failTurn(t: ThreadStore, live: LiveTurn, error: unknown): Promise<void> {
    if (live.ended) return;
    live.ended = true;
    try {
      await settleOpenCalls(t, live);
      const message = error instanceof Error ? error.message : String(error);
      await turnRecord(t, live.turnId, "failed", message, live.origin);
      logUsage(live, live.result);
    } catch (secondary) {
      options.log(`coordinator chat: could not record the failed turn: ${String(secondary)}`);
    } finally {
      live.finish();
    }
    void afterTurn(t);
  }

  /** After a turn: the next queued message starts a turn, or the live session may idle out. */
  async function afterTurn(t: ThreadStore): Promise<void> {
    if (current !== undefined || background !== undefined) return;
    if (queued.length > 0) {
      const next = queued.shift() as QueuedMessage;
      await startQueuedTurn(t, next);
      return;
    }
    armIdle();
  }

  /** Starts the turn one queued message was waiting for (D-107). */
  async function startQueuedTurn(
    t: ThreadStore,
    next: QueuedMessage,
  ): Promise<LiveTurn | undefined> {
    let chosen: { harness: HarnessId; adapter: HarnessAdapter; agent: ResolvedAgentConfig };
    try {
      chosen = chooseHarness();
    } catch (error) {
      await turnRecord(
        t,
        next.turnId,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
    const useLive = typeof options.session === "function" && isChatHarness(chosen.harness);
    const live = liveTurn(next.turnId, next.messageId, chosen, "owner", useLive);
    current = live;
    options.onTurnChange?.(true);
    void startTurn(t, live, next.text);
    return live;
  }

  /** Runs one owner turn on the live session or the per-turn transport. */
  async function startTurn(t: ThreadStore, live: LiveTurn, text: string): Promise<void> {
    try {
      if (live.live) await runLiveTurn(t, live, text);
      else await runTurn(t, live, text);
    } catch (error) {
      await failTurn(t, live, error);
    }
  }

  /**
   * Routes one live session event to the owner turn or the harness-started turn (D-107).
   * One queue keeps a fast event stream from interleaving store appends.
   */
  function onSessionEvent(t: ThreadStore, event: ChatSessionEvent, owner?: ChatSession): void {
    sessionQueue = sessionQueue
      .then(async () => {
        // A replaced or reaped session must not report into the thread's next turn.
        if (event.exit === undefined && owner !== undefined && owner !== session) return;
        if (event.background === true) {
          await startBackgroundTurn(t);
          return;
        }
        if (event.event !== undefined) {
          const live = current ?? background;
          if (live !== undefined) await handleEvent(t, live, event.event);
          return;
        }
        if (event.compaction !== undefined) {
          await recordCompaction(t, event.compaction.summary);
          return;
        }
        if (event.progress !== undefined) {
          const live = current ?? background;
          if (live === undefined) return;
          emit({
            type: "coordinator.progress",
            data: { turnId: live.turnId, ...event.progress },
          });
          return;
        }
        if (event.result !== undefined) {
          const live = current ?? background;
          if (live === undefined) return;
          await finishTurn(t, live, event.result);
          return;
        }
        if (event.exit !== undefined) {
          // A process that exits between turns is a lost session (D-107); its background
          // tasks are over, so they settle interrupted, and the next turn starts with
          // --resume.
          for (const [callId, entry] of backgroundCalls) {
            if (owner !== undefined && entry.session !== owner) continue;
            await append(t, {
              type: "tool",
              turnId: entry.turnId,
              callId,
              tool: entry.call.tool,
              args: entry.call.args,
              status: "interrupted",
              ...entry.call.meta,
            });
            backgroundCalls.delete(callId);
          }
          if (session === owner) {
            session = undefined;
            sessionKey = undefined;
            armIdle();
          }
        }
      })
      .catch((error: unknown) => {
        options.log(`coordinator chat: a live session event failed: ${String(error)}`);
      });
  }

  /** A harness-started turn: a task result or a notification that begins a new turn (D-107). */
  async function startBackgroundTurn(t: ThreadStore): Promise<void> {
    if (background !== undefined || current !== undefined) return;
    const chosen = chooseHarnessOrLast(t);
    const live = liveTurn(randomUUID(), "", chosen, "background", true);
    background = live;
    live.started = true;
    await turnRecord(t, live.turnId, "started", undefined, "background");
  }

  /** The harness a background turn runs on: the thread's own, else the configured one. */
  function chooseHarnessOrLast(t: ThreadStore): {
    harness: HarnessId;
    adapter: HarnessAdapter;
    agent: ResolvedAgentConfig;
  } {
    const agent = coordinatorAgent();
    const stored = t.meta.harness;
    if (stored !== undefined) {
      const adapter = options.adapters()?.[stored];
      if (adapter !== undefined) return { harness: stored, adapter, agent };
    }
    return chooseHarness();
  }

  /** Records a harness compaction line as the thread's compaction item (D-107). */
  async function recordCompaction(t: ThreadStore, summary: string): Promise<void> {
    const before = t.items.filter((item) => item.type === "compaction").at(-1)?.seq ?? 0;
    const replaced = t.items.filter((item) => item.seq > before);
    const first = replaced[0];
    const last = replaced.at(-1);
    if (first === undefined || last === undefined) return;
    const turnId =
      current?.turnId ??
      background?.turnId ??
      (last as { turnId?: string }).turnId ??
      (first as { turnId?: string }).turnId ??
      "harness";
    await append(t, {
      type: "compaction",
      turnId,
      summary,
      replaces: [first.id, last.id],
    });
  }

  /** Stops the live process after the idle window, keeping the session id (D-107). */
  function armIdle(): void {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (session === undefined || current !== undefined || background !== undefined) return;
    if (session.backgroundOpen()) return;
    const idleMs = options.sessionIdleMs ?? CHAT_SESSION_IDLE_MS;
    const waited = Math.max(0, idleMs - (Date.now() - session.lastActivity()));
    idleTimer = setTimeout(() => {
      void reapIdle();
    }, waited);
    idleTimer.unref();
  }

  async function reapIdle(): Promise<void> {
    if (session === undefined || current !== undefined || background !== undefined) return;
    if (session.backgroundOpen()) return;
    const previous = session;
    session = undefined;
    sessionKey = undefined;
    const sessionId = previous.sessionId() ?? options.store.meta.sessionId;
    await previous.stop();
    if (sessionId !== undefined) await options.store.updateMeta({ sessionId });
    options.log(
      "coordinator chat: stopped an idle live session; the next message resumes it with --resume",
    );
  }

  /**
   * The self-update safe point (D-033, D-107): open background tasks past the 2-hour bound are
   * stopped and recorded as interrupted, so the update is not held forever.
   */
  async function expireLongBackground(): Promise<void> {
    const since = session?.backgroundSince();
    if (since === undefined || Date.now() - since < CHAT_UPDATE_WAIT_MS) return;
    const t = await loaded();
    const live = background;
    const previous = session;
    session = undefined;
    sessionKey = undefined;
    for (const [callId, { call, turnId }] of backgroundCalls) {
      await append(t, {
        type: "tool",
        turnId,
        callId,
        tool: call.tool,
        args: call.args,
        status: "interrupted",
        ...call.meta,
      });
    }
    backgroundCalls.clear();
    if (live !== undefined) {
      await settleOpenCalls(t, live, true);
      if (!live.ended) {
        live.ended = true;
        await turnRecord(
          t,
          live.turnId,
          "failed",
          "stopped by the self-update after 2 hours",
          "background",
        );
        live.finish();
      }
    }
    await previous?.stop();
    options.log("coordinator chat: stopped a background task after 2 hours for the self-update");
  }

  /** One summary turn, then a compaction record and a cold next message (D-074). */
  async function compact(t: ThreadStore, live: LiveTurn): Promise<void> {
    const before = t.items.filter((item) => item.type === "compaction").at(-1)?.seq ?? 0;
    const replaced = t.items.filter((item) => item.seq > before);
    const summary = (await summaryTurn(t, live)) || summaryFromItems(t.items);
    const first = replaced[0];
    const last = replaced.at(-1);
    if (first === undefined || last === undefined) return;
    await append(t, {
      type: "compaction",
      turnId: live.turnId,
      summary,
      replaces: [first.id, last.id],
    });
    // Drop the session, so the next message starts cold with the base prompt and summary.
    await t.updateMeta({ sessionId: undefined, contextTokens: 0 });
  }

  /**
   * Runs one summary turn on the same session. Any failure falls back to the last 20
   * messages, so a compaction never stalls the chat.
   */
  async function summaryTurn(t: ThreadStore, live: LiveTurn): Promise<string | undefined> {
    // A live session compacts itself; the summary turn is the per-turn transport's (D-107).
    if (live.live) return undefined;
    const sessionId = t.meta.sessionId;
    if (sessionId === undefined) return undefined;
    const prompt = SUMMARY_PROMPT;
    const task: Task = {
      id: `coordinator-chat-${live.turnId}-summary`,
      title: "Compact the coordinator chat",
      prompt,
      budgetMs: CHAT_SUMMARY_BUDGET_MS,
      chat: true,
      resumeSessionId: sessionId,
      env: chatEnv(),
      ...(live.model === undefined ? {} : { model: live.model }),
      ...(live.effort === undefined ? {} : { effort: live.effort }),
    };
    let text: string | undefined;
    let result: RunResult | undefined;
    try {
      if (live.stopRequested) return undefined;
      const run = live.adapter.start(task, options.repoDir);
      live.run = run;
      for await (const event of run.events) {
        if (event.type === "end") result = event.result;
      }
      if (result?.status === "ok" && result.finalText !== undefined) {
        text = result.finalText.trim();
      }
      if (result !== undefined) {
        const tokens = result.tokens;
        options.log(
          `coordinator chat: ${live.harness} used ${tokens.input} input, ${
            tokens.cacheRead + tokens.cacheWrite
          } cached, ${tokens.output} output tokens (summary)`,
        );
      }
    } catch (error) {
      options.log(`coordinator chat: summary turn failed: ${(error as Error).message}`);
    }
    return text === undefined || text === "" ? undefined : text;
  }

  async function postInternal(
    input: CoordinatorMessageRequest,
    adoption: boolean,
  ): Promise<CoordinatorMessageAccepted> {
    // MET-460: the adoption conversation runs before the loop starts, because
    // linear.adopted itself can keep the Project in setup. Dispatch stays blocked.
    if (!adoption) ready();
    const text = input.text.trim();
    if (text.length === 0 || Buffer.byteLength(text, "utf8") > MAX_MESSAGE_BYTES) {
      throw new HttpError(400, "invalid_body", "The message text is invalid.");
    }
    if (shimError !== undefined) {
      throw new HttpError(
        503,
        "ctl_unavailable",
        `The coordinator chat needs its own harnessd ctl command. ${shimError}`,
      );
    }
    const hash = textHash(text);
    const previous = saved.get(input.idempotencyKey);
    if (previous !== undefined) {
      if (previous.hash !== hash) {
        throw new HttpError(
          409,
          "idempotency_conflict",
          "This idempotency key was already used with a different message.",
        );
      }
      return previous.answer;
    }
    // A second POST in one tick is not busy any more (D-107): it waits for the first user
    // item to be durable, then steers or queues like any message during a turn (R1).
    const reserved = admission;
    if (reserved !== undefined && reserved.key !== input.idempotencyKey) {
      await reserved.answer.catch(() => undefined);
    }
    if (admission !== undefined && admission.key === input.idempotencyKey) {
      if (admission.hash !== hash) {
        throw new HttpError(
          409,
          "idempotency_conflict",
          "This idempotency key was already used with a different message.",
        );
      }
      return admission.answer;
    }
    if (options.updateWaiting?.()) {
      throw new HttpError(409, "self_update_pending", "The daemon is waiting to apply an update.");
    }
    const running = current ?? background;
    const chosen = running === undefined ? chooseHarness() : undefined;
    let turnId = running?.turnId ?? randomUUID();
    let resolveAnswer: (answer: CoordinatorMessageAccepted) => void = () => {};
    let rejectAnswer: (error: unknown) => void = () => {};
    const answerPromise = new Promise<CoordinatorMessageAccepted>((resolve, reject) => {
      resolveAnswer = resolve;
      rejectAnswer = reject;
    });
    // A failed POST with no same-key waiter must not leave an unhandled rejection.
    void answerPromise.catch(() => undefined);
    const reservation: Admission = {
      key: input.idempotencyKey,
      hash,
      turnId,
      answer: answerPromise,
    };
    admission = reservation;
    try {
      const t = await loaded();
      // D-107: a message during a turn is accepted, never refused. Codex steers with
      // turn/steer, Claude Code takes it on stdin; OpenCode queues it through prompt.
      let delivery: CoordinatorMessageDelivery = "steered";
      if (running !== undefined) {
        const active = session?.live() === true ? session : undefined;
        const accepted = active === undefined ? false : await active.send(text);
        if (!accepted) {
          // A message the live process cannot take starts its own turn when this one ends.
          turnId = randomUUID();
          queued.push({ text, messageId: "", turnId });
          delivery = "queued";
        } else if (active !== undefined && !active.steersWhileBusy()) {
          delivery = "queued";
        }
      }
      const user = (await append(t, {
        type: "user",
        turnId,
        text,
        delivery,
      })) as CoordinatorUserItem;
      if (delivery === "queued") {
        const waiting = queued.find((item) => item.turnId === turnId && item.messageId === "");
        if (waiting !== undefined) waiting.messageId = user.id;
      }
      const answer: CoordinatorMessageAccepted = {
        messageId: user.id,
        turnId,
        seq: user.seq,
        delivery,
      };
      saved.set(input.idempotencyKey, { hash, answer });
      if (running === undefined && chosen !== undefined) {
        const useLive = typeof options.session === "function" && isChatHarness(chosen.harness);
        const live = liveTurn(turnId, user.id, chosen, "owner", useLive);
        current = live;
        options.onTurnChange?.(true);
        resolveAnswer(answer);
        const watch =
          options.paused === undefined
            ? undefined
            : setInterval(() => {
                void options
                  .paused?.()
                  .then((paused) => {
                    if (paused && current === live) return pause();
                  })
                  .catch((error: unknown) =>
                    options.log(`coordinator chat: pause check failed: ${String(error)}`),
                  );
              }, 1_000);
        watch?.unref();
        void startTurn(t, live, text).finally(() => clearInterval(watch));
      } else {
        resolveAnswer(answer);
      }
      return answer;
    } catch (error) {
      rejectAnswer(error);
      throw error;
    } finally {
      if (admission === reservation) admission = undefined;
    }
  }

  async function post(input: CoordinatorMessageRequest): Promise<CoordinatorMessageAccepted> {
    return postInternal(input, false);
  }

  /** The Project (or repo) the connect notice names, since it belongs to no issue. */
  function connectSubject(): string {
    return `project:${options.project ?? options.repoName ?? basename(options.repoDir)}`;
  }

  async function linearConnected(blocked = false): Promise<{
    notice: CoordinatorNoticeItem;
    turn?: CoordinatorMessageAccepted;
  }> {
    const t = await loaded();
    const subject = connectSubject();
    const notice = (await append(t, {
      type: "notice",
      issueKey: subject,
      issueId: subject,
      kind: "notice",
      reason: LINEAR_CONNECT_REASON,
      prLinks: [],
      nextStep: LINEAR_CONNECT_NEXT_STEP,
    })) as CoordinatorNoticeItem;
    // D-099: a running turn or a Project still in setup gets only the notice. The owner asks
    // for the proposal in chat, or the POST /linear/propose route starts it once free.
    if (blocked || admission !== undefined || current !== undefined) return { notice };
    try {
      return {
        notice,
        turn: await postInternal(
          { text: LINEAR_CONNECT_MESSAGE, idempotencyKey: randomUUID() },
          true,
        ),
      };
    } catch (error) {
      if (error instanceof HttpError) {
        options.log(`coordinator chat: the Linear proposal did not start: ${error.message}`);
        return { notice };
      }
      throw error;
    }
  }

  async function proposeLinear(): Promise<CoordinatorMessageAccepted> {
    return postInternal({ text: LINEAR_CONNECT_MESSAGE, idempotencyKey: randomUUID() }, true);
  }

  async function postAdoption(text: string): Promise<CoordinatorMessageAccepted> {
    return postInternal({ text, idempotencyKey: randomUUID() }, true);
  }

  async function askQuestion(input: {
    question: string;
    options?: string[];
    recommendation?: string;
  }): Promise<CoordinatorQuestionItem> {
    const t = await loaded();
    const subject = connectSubject();
    const item = (await append(t, {
      type: "question",
      issueKey: subject,
      issueId: subject,
      trigger: "taste_no_precedent",
      question: input.question,
      ...(input.options === undefined ? {} : { options: [...input.options] }),
      ...(input.recommendation === undefined ? {} : { recommendation: input.recommendation }),
      source: "grill",
      movedIssueIds: [],
    })) as CoordinatorQuestionItem;
    options.log(`coordinator chat: question ${item.id} for ${item.issueKey}`);
    return item;
  }

  async function history(query?: number | HistoryQuery): Promise<CoordinatorMessagesView> {
    const t = await loaded();
    const read = typeof query === "number" ? { after: query } : (query ?? {});
    return { threadId: t.meta.threadId, version: t.meta.version, ...selectHistory(t.items, read) };
  }

  async function cancelTurn(live: LiveTurn): Promise<void> {
    if (live.stopRequested) return live.done;
    live.stopRequested = true;
    if (live.pid !== undefined) {
      // D-048: the turn's process tree goes, grace included; the adapter settles the run.
      void killProcessTree(live.pid, 5_000).catch(() => undefined);
    }
    await live.run?.cancel();
    await live.done;
  }

  async function pause(): Promise<void> {
    if (admission !== undefined) await admission.answer.catch(() => undefined);
    const active = session;
    if (active !== undefined) {
      // Keep the session reference until its cancelled result settles the running turn.
      await active.stop();
      if (current !== undefined) await current.done;
      if (background !== undefined) await background.done;
      if (session === active) {
        session = undefined;
        sessionKey = undefined;
      }
    }
    if (current !== undefined) await cancelTurn(current);
    if (background !== undefined) await cancelTurn(background);
  }

  async function stop(input: CoordinatorStopRequest): Promise<{ turnId: string; stopped: true }> {
    const t = await loaded();
    const live = current ?? background;
    if (live === undefined || live.turnId !== input.turnId || live.ended) {
      throw new HttpError(409, "not_running", "That coordinator chat turn is not running.");
    }
    if (!live.started) {
      throw new HttpError(409, "not_started", "That coordinator chat turn has not started yet.");
    }
    if (live.stopRequested) {
      throw new HttpError(409, "not_running", "That coordinator chat turn is already stopping.");
    }
    if (live.live && session?.live()) {
      live.stopRequested = true;
      // D-107: interrupt the requested turn and keep the process and session alive. A
      // turn with an open background task is never killed with the tree.
      const hasBackground = session.backgroundOpen();
      const interrupted = await session.interrupt().catch(() => false);
      if (!interrupted && !hasBackground) {
        const previous = session;
        session = undefined;
        sessionKey = undefined;
        await previous.stop();
      }
      // The session's own result settles the turn; a lost session gets the D-074 settle.
      if (interrupted) {
        const timer = new Promise<void>((resolve) => {
          const handle = setTimeout(resolve, options.sessionTurnMs ?? CHAT_TURN_BUDGET_MS);
          handle.unref();
        });
        await Promise.race([live.done, timer]);
      }
      if (!live.ended) {
        await finishTurn(t, live, {
          status: "cancelled",
          exitCode: null,
          durationMs: 0,
          tokens: live.tokens,
          error: "cancelled",
        });
      }
      return { turnId: live.turnId, stopped: true };
    }
    await cancelTurn(live);
    return { turnId: live.turnId, stopped: true };
  }

  async function recover(): Promise<void> {
    const t = await loaded();
    let openTurn: CoordinatorTurnItem | undefined;
    for (const item of t.items) {
      if (item.type === "turn") {
        if (item.state === "started") openTurn = item;
        else openTurn = undefined;
      }
    }
    if (openTurn === undefined) return;
    const open = new Map<string, OpenCall>();
    for (const item of t.items) {
      if (item.seq <= openTurn.seq || item.type !== "tool") continue;
      if (item.status === "running") {
        open.set(item.callId, {
          tool: item.tool,
          args: item.args,
          meta: toolMeta(item),
        });
      } else open.delete(item.callId);
    }
    for (const [callId, call] of open) {
      await append(t, {
        type: "tool",
        turnId: openTurn.turnId,
        callId,
        tool: call.tool,
        args: call.args,
        status: "interrupted",
        ...call.meta,
      });
    }
    await turnRecord(t, openTurn.turnId, "failed", "daemon restarted", openTurn.origin);
  }

  /** Stops the live process on archive and keeps the session id for a later resume (D-107). */
  async function reap(): Promise<void> {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (session !== undefined) {
      const previous = session;
      session = undefined;
      sessionKey = undefined;
      await previous.stop();
    }
    current = undefined;
    background = undefined;
    queued.length = 0;
    backgroundCalls.clear();
    options.onTurnChange?.(false);
  }

  return {
    post,
    linearConnected,
    proposeLinear,
    postAdoption,
    askQuestion,
    history,
    stop,
    ctlCommand: () => ctlCommand,
    recover,
    running: () => {
      void expireLongBackground().catch((error: unknown) =>
        options.log(`coordinator chat: could not stop a long background task: ${String(error)}`),
      );
      return (
        admission !== undefined ||
        current !== undefined ||
        background !== undefined ||
        session?.backgroundOpen() === true
      );
    },
    pause,
    turnId: () => (current ?? background)?.turnId,
    reap,
    close: () => {
      clearTimeout(idleTimer);
      idleTimer = undefined;
      if (session !== undefined) {
        const previous = session;
        session = undefined;
        sessionKey = undefined;
        void previous.stop();
      }
      current = undefined;
      background = undefined;
      backgroundCalls.clear();
      options.onTurnChange?.(false);
    },
  };
}

/** One admission queue for all coordinator threads that share the owner's checkout. */
export function createCoordinatorChat(options: CoordinatorChatOptions): CoordinatorChat {
  const now = options.now ?? (() => new Date());
  const storeOptions = {
    home: options.globalDir,
    repoDir: options.repoDir,
    ...(options.repoName === undefined ? {} : { repoName: options.repoName }),
    ...(options.projectDir === undefined ? {} : { projectDir: options.projectDir }),
    now,
    log: options.log,
  };
  const mainStore =
    options.store ??
    openThreadStore({
      ...storeOptions,
      onAppend: (item) => recordActivity(item.at),
    });
  const ctl = resolveChatCtl(options);
  const main = createThreadChat({ ...options, store: mainStore }, ctl);
  const index = openThreadIndex(mainStore.dir, options.log);
  const named = new Map<string, { chat: ThreadChat; store: ThreadStore }>();
  let rows: CoordinatorThread[] = [];
  let initialization: Promise<void> | undefined;
  let pending = Promise.resolve();

  async function load(): Promise<void> {
    await mainStore.load();
    let file = await stat(mainStore.metaPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (file === undefined) {
      await mainStore.updateMeta({});
      file = await stat(mainStore.metaPath);
    }
    const stored = await index.load();
    const id = mainStore.meta.threadId;
    const previous = stored.find((row) => row.id === id);
    const createdAt = previous?.createdAt ?? mainStore.items[0]?.at ?? file.birthtime.toISOString();
    rows = [
      {
        id,
        name: "Main",
        createdAt,
        lastActivityAt: mainStore.items.at(-1)?.at ?? previous?.lastActivityAt ?? createdAt,
        archivedAt: null,
      },
      ...stored.filter((row) => row.id !== id),
    ];
  }

  function initialize(): Promise<void> {
    initialization ??= load().catch((error: unknown) => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  }

  function serialize<T>(work: () => T | Promise<T>): Promise<T> {
    const operation = pending.then(async () => {
      await initialize();
      return work();
    });
    pending = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function find(id?: string): CoordinatorThread {
    const row = id === undefined ? rows[0] : rows.find((entry) => entry.id === id);
    if (row === undefined)
      throw new HttpError(404, "thread_not_found", "Unknown coordinator thread.");
    return row;
  }

  function resolveNamed(id: string): { chat: ThreadChat; store: ThreadStore } {
    const existing = named.get(id);
    if (existing !== undefined) return existing;
    const store = openThreadStore({
      ...storeOptions,
      threadId: id,
      onAppend: (item) => recordActivity(item.at, id),
    });
    const chat = createThreadChat(
      {
        ...options,
        store,
        threadId: id,
        onTurnChange: (running) => {
          options.bus.publish({
            type: "coordinator.state",
            data: { threadId: id, state: running ? "chatting" : "idle", openCount: 0 },
          });
          if (!running) nameFromFirstMessage(id, store);
        },
      },
      ctl,
    );
    const entry = { chat, store };
    named.set(id, entry);
    return entry;
  }

  function chatFor(id: string): ThreadChat {
    return id === mainStore.meta.threadId ? main : resolveNamed(id).chat;
  }

  async function save(next: CoordinatorThread[], threadId?: string): Promise<void> {
    await index.save(next);
    rows = next;
    options.bus.publish({
      type: "coordinator.threads",
      data: { threads: next, ...(threadId === undefined ? {} : { threadId }) },
    });
  }

  async function update(row: CoordinatorThread): Promise<CoordinatorThread> {
    await save(
      rows.map((previous) => (previous.id === row.id ? row : previous)),
      row.id === mainStore.meta.threadId ? undefined : row.id,
    );
    return row;
  }

  function recordActivity(at: string, id?: string): void {
    void serialize(async () => {
      const row = find(id);
      await update({ ...row, lastActivityAt: at });
    }).catch((error: unknown) =>
      options.log(`coordinator chat: could not record activity: ${String(error)}`),
    );
  }

  /**
   * MET-1068 owner point 5: after a turn ends, a thread that still has its placeholder name
   * takes a short title from its first owner message. A name the owner set is kept.
   */
  function nameFromFirstMessage(id: string, store: ThreadStore): void {
    void serialize(async () => {
      const row = rows.find((entry) => entry.id === id);
      if (row === undefined || !isDefaultThreadName(row.name)) return;
      const first = store.items.find((item) => item.type === "user");
      const title = first === undefined ? undefined : threadTitleFrom(first.text);
      if (title !== undefined) await update({ ...row, name: title });
    }).catch((error: unknown) =>
      options.log(`coordinator chat: could not name thread: ${String(error)}`),
    );
  }

  function busy(id: string): never {
    throw new HttpError(409, "busy", "A coordinator chat turn is running.", { threadId: id });
  }

  /** Every thread chat this Project knows: Main plus each named thread. */
  function allChats(): ThreadChat[] {
    return [main, ...[...named.values()].map((entry) => entry.chat)];
  }

  function mutableThread(id: string): CoordinatorThread {
    const row = find(id);
    if (id === mainStore.meta.threadId) throw new HttpError(409, "main_thread", "Main is fixed.");
    return row;
  }

  return {
    ctlCommand: main.ctlCommand,
    mainRunning: main.running,
    // D-107: D-033's safe point waits for any thread's turn and any open background task.
    running: () => allChats().some((chat) => chat.running()),
    turnId: () =>
      allChats()
        .find((chat) => chat.turnId() !== undefined)
        ?.turnId(),
    async pause() {
      // A POST waiting for index I/O must observe the daemon's pause before starting its harness.
      for (const chat of allChats()) await chat.pause();
    },
    close() {
      main.close();
      for (const { chat } of named.values()) chat.close();
    },
    async reap() {
      for (const chat of allChats()) await chat.reap();
    },
    async recover() {
      await initialize();
      await main.recover();
      for (const row of rows.slice(1)) {
        if (row.archivedAt !== null) continue;
        const { chat, store } = resolveNamed(row.id);
        await chat.recover();
        const last = store.items.at(-1);
        if (last !== undefined && Date.parse(last.at) > Date.parse(row.lastActivityAt)) {
          recordActivity(last.at, row.id);
        }
      }
      await pending;
    },
    async threads() {
      await pending;
      await initialize();
      return { threads: [...rows] };
    },
    recordActivity,
    linearConnected() {
      return serialize(() => {
        // D-095: the notice lands in Main even while Main runs a turn (D-107).
        return main.linearConnected(main.running());
      });
    },
    proposeLinear() {
      return serialize(() => main.proposeLinear());
    },
    postAdoption(text) {
      return serialize(() => main.postAdoption(text));
    },
    askQuestion(input) {
      return serialize(() => main.askQuestion(input));
    },
    createThread(name) {
      return serialize(async () => {
        const row = newThread(
          threadName(name === undefined ? `Thread ${rows.length}` : name),
          now().toISOString(),
        );
        try {
          await resolveNamed(row.id).store.load();
          await save([...rows, row], row.id);
        } catch (error) {
          named.delete(row.id);
          throw error;
        }
        return row;
      });
    },
    renameThread(id, name) {
      return serialize(() => {
        const row = mutableThread(id);
        return update({ ...row, name: threadName(name) });
      });
    },
    archiveThread(id, archived) {
      return serialize(async () => {
        const row = mutableThread(id);
        const { chat, store } = resolveNamed(id);
        // D-099: archive of the running thread is refused. D-107: every other thread may
        // keep running; archive only reaps this thread's live process.
        if (chat.running()) busy(id);
        if (archived === (row.archivedAt !== null)) return row;
        await store.load();
        const { sessionId, contextTokens, needsBrief } = store.meta;
        try {
          await chat.reap();
          await store.updateMeta({ sessionId: undefined, contextTokens: 0, needsBrief: true });
          return await update({ ...row, archivedAt: archived ? now().toISOString() : null });
        } catch (error) {
          await store
            .updateMeta({ sessionId, contextTokens, needsBrief })
            .catch((rollback: unknown) =>
              options.log(
                `coordinator chat: could not restore session metadata: ${String(rollback)}`,
              ),
            );
          throw error;
        }
      });
    },
    post(input) {
      return serialize(() => {
        const row = find(input.threadId);
        if (row.archivedAt !== null)
          throw new HttpError(409, "archived", "This thread is archived.");
        // D-107: each thread admits its own turn. A post to another thread never 409s busy.
        return chatFor(row.id).post(input);
      });
    },
    async history(query, threadId) {
      await initialize();
      return chatFor(find(threadId).id).history(query);
    },
    async stop(input) {
      await initialize();
      return chatFor(find(input.threadId).id).stop(input);
    },
    async state(threadId, mainState) {
      await initialize();
      const row = find(threadId);
      if (row.id === mainStore.meta.threadId) return mainState();
      return { state: chatFor(row.id).running() ? "chatting" : "idle", openCount: 0 };
    },
  };
}

/** The coordinator routes shared by the default and Project namespaces. */
export function coordinatorRoutes(chat: CoordinatorChat): Route[] {
  const threadsPath = "/api/coordinator/threads";
  return [
    { method: "GET", path: threadsPath, handler: () => chat.threads() },
    {
      method: "POST",
      path: threadsPath,
      handler: async ({ body }) => {
        const { name } = parseBody(body === undefined ? {} : body, { name: { type: "string" } });
        return new JsonResult(201, await chat.createThread(name as string | undefined));
      },
    },
    {
      method: "POST",
      path: `${threadsPath}/:id/rename`,
      handler: ({ body, params }) =>
        chat.renameThread(
          params?.id ?? "",
          parseBody(body, {
            name: { type: "string", required: true },
          }).name as string,
        ),
    },
    ...[true, false].map(
      (archived): Route => ({
        method: "POST",
        path: `${threadsPath}/:id/${archived ? "archive" : "unarchive"}`,
        handler: ({ params }) => chat.archiveThread(params?.id ?? "", archived),
      }),
    ),
    {
      method: "POST",
      path: "/api/coordinator/messages",
      handler: async ({ body }) => new JsonResult(202, await chat.post(parseMessageBody(body))),
    },
    {
      method: "GET",
      path: "/api/coordinator/messages",
      handler: ({ query }) =>
        chat.history(parseHistoryQuery(query), query?.get("threadId") ?? undefined),
    },
    {
      method: "POST",
      path: "/api/coordinator/questions",
      handler: async ({ body }) =>
        new JsonResult(201, await chat.askQuestion(parseQuestionBody(body))),
    },
    {
      method: "POST",
      path: "/api/coordinator/stop",
      handler: ({ body }) => chat.stop(parseStopBody(body)),
    },
  ];
}
