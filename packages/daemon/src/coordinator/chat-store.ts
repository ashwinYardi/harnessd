// The coordinator chat's thread store (MET-309, D-074): append-only JSONL plus a small
// atomic meta file under the harnessd home. See docs/COORDINATOR.md "Chat".
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, truncate } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  COORDINATOR_THREAD_VERSION,
  type CoordinatorAnswerItem,
  type CoordinatorAnswerProgressItem,
  type CoordinatorAssistantItem,
  type CoordinatorCompactionItem,
  type CoordinatorItem,
  type CoordinatorNoticeItem,
  type CoordinatorQuestionItem,
  type CoordinatorReasoningItem,
  type CoordinatorToolItem,
  type CoordinatorTurnItem,
  type CoordinatorUserItem,
  type HarnessId,
} from "@harnessd/shared";
import { appendJsonLine, writeJsonAtomic } from "../control/files.ts";

export const THREAD_FILE = "thread.jsonl";
export const META_FILE = "thread.json";

/** Acknowledged writes for a planned owner gate, keyed by its durable question id. */
export type PlanGateStage = "commented" | "moved" | "notified";

/** The sidecar that points at the current session. The transcript itself is the JSONL. */
export interface ThreadMeta {
  threadId: string;
  version: number;
  /** The harness that owns the current session. */
  harness?: HarnessId | undefined;
  /** The resumed session id. Absent after compaction or a harness switch. */
  sessionId?: string | undefined;
  /** Fingerprint of the adopted Linear mapping the current session was given (MET-460 R5). */
  linearMapping?: string | undefined;
  /** Fixed for the thread: Claude Code keys its sessions by cwd (D-046). */
  cwd: string;
  /** The next item's seq. */
  nextSeq: number;
  /** Input + cache read + cache write from the last usage event. */
  contextTokens: number;
  /** A named thread's next cold turn starts with a fresh brief. */
  needsBrief?: boolean | undefined;
  planGateStages?: Record<string, PlanGateStage>;
  /**
   * The notice keys already posted, with when, so a replayed settle never posts twice (D-095).
   * Kept in the metadata: it survives a restart with the thread.
   */
  noticeKeys?: Record<string, string>;
}

/** An item before the store gives it a seq, id and time. */
export type NewCoordinatorItem =
  | (Omit<CoordinatorUserItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorAssistantItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorToolItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorReasoningItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorTurnItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorCompactionItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  // The question and answer items the loop and the answer route append (MET-315). They
  // belong to no chat turn: they carry no turnId.
  | (Omit<CoordinatorQuestionItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorAnswerItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string })
  | (Omit<CoordinatorAnswerProgressItem, "seq" | "v" | "id" | "at"> & {
      id?: string;
      at?: string;
    })
  // A stop the loop posts to the chat (D-095). Like a question item, it belongs to no turn.
  | (Omit<CoordinatorNoticeItem, "seq" | "v" | "id" | "at"> & { id?: string; at?: string });

export interface ThreadStoreOptions {
  /** The harnessd home. */
  home: string;
  /** The repo the thread belongs to. */
  repoDir: string;
  /** The repo name the daemon already shows; defaults to the path's base name. */
  repoName?: string;
  /** The Project folder when a Project lists the repo: the thread lives in its coordinator/. */
  projectDir?: string;
  /** The validated index id for a named thread. Omitted for Main. */
  threadId?: string;
  onAppend?: (item: CoordinatorItem) => void;
  /** The fixed run cwd. Defaults to `repoDir`. */
  cwd?: string;
  now?: () => Date;
  /** One line per skipped malformed line or dropped torn tail. */
  log?: (line: string) => void;
}

export interface ThreadStore {
  /** The thread's folder under `<home>/coordinator/`. */
  readonly dir: string;
  readonly threadPath: string;
  readonly metaPath: string;
  /** The meta after `load`. */
  readonly meta: ThreadMeta;
  /** Every stored item, in seq order. */
  readonly items: readonly CoordinatorItem[];
  load(): Promise<void>;
  append(input: NewCoordinatorItem): Promise<CoordinatorItem>;
  /** Merges a patch into the meta and writes it atomically. */
  updateMeta(patch: Partial<ThreadMeta>): Promise<ThreadMeta>;
}

const TURN_ITEM_TYPES = new Set(["user", "assistant", "tool", "reasoning", "turn", "compaction"]);
const QUESTION_ITEM_TYPES = new Set(["question", "answer", "answer_progress"]);
const ALL_ITEM_TYPES = new Set([...TURN_ITEM_TYPES, ...QUESTION_ITEM_TYPES, "notice"]);

/** A stable folder name: the repo name, then a short hash of its path. */
export function coordinatorRepoId(repoDir: string, repoName = basename(repoDir)): string {
  const slug =
    repoName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repo";
  return `${slug}-${createHash("sha256").update(repoDir).digest("hex").slice(0, 8)}`;
}

/**
 * `<project>/coordinator` when a Project lists the repo (D-074, D-091), else the old
 * `<home>/coordinator/<repo id>`.
 */
export function coordinatorThreadDir(options: {
  home: string;
  repoDir: string;
  repoName?: string;
  projectDir?: string | undefined;
}): string {
  if (options.projectDir !== undefined) return join(options.projectDir, "coordinator");
  return legacyCoordinatorThreadDir(options);
}

/** `<home>/coordinator/<repo id>`: the thread folder before Projects (D-074). */
export function legacyCoordinatorThreadDir(options: {
  home: string;
  repoDir: string;
  repoName?: string;
}): string {
  const id = coordinatorRepoId(options.repoDir, options.repoName);
  return join(options.home, "coordinator", id);
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readBufferIfPresent(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * A second guard for the repair path: if the file still does not end in a newline
 * (a crash between the repair and the append, say), terminate the last line before
 * appending. Without it, the new JSON object joins the old bytes (R1).
 */
async function endWithNewline(path: string): Promise<void> {
  const handle = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (handle === undefined) return;
  try {
    const { size } = await handle.stat();
    if (size === 0) return;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    if (last[0] !== 0x0a) await appendFile(path, "\n");
  } finally {
    await handle.close();
  }
}

/** The notice keys seen in the thread metadata: only non-empty keys and times survive. */
function noticeKeys(value: object): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, at] of Object.entries(value)) {
    if (key !== "" && typeof at === "string" && at !== "") out[key] = at;
  }
  return out;
}

function parseMeta(text: string | undefined, cwd: string): ThreadMeta {
  const empty: ThreadMeta = {
    threadId: randomUUID(),
    version: COORDINATOR_THREAD_VERSION,
    cwd,
    nextSeq: 1,
    contextTokens: 0,
  };
  if (text === undefined) return empty;
  try {
    const value = JSON.parse(text) as Partial<ThreadMeta>;
    if (typeof value.threadId !== "string" || value.threadId === "") return empty;
    return {
      threadId: value.threadId,
      version: typeof value.version === "number" ? value.version : COORDINATOR_THREAD_VERSION,
      cwd: typeof value.cwd === "string" && value.cwd !== "" ? value.cwd : cwd,
      nextSeq: typeof value.nextSeq === "number" && value.nextSeq > 0 ? value.nextSeq : 1,
      contextTokens:
        typeof value.contextTokens === "number" && value.contextTokens >= 0
          ? value.contextTokens
          : 0,
      ...(value.planGateStages !== undefined &&
      value.planGateStages !== null &&
      typeof value.planGateStages === "object"
        ? { planGateStages: value.planGateStages }
        : {}),
      ...(value.noticeKeys !== undefined &&
      value.noticeKeys !== null &&
      typeof value.noticeKeys === "object" &&
      !Array.isArray(value.noticeKeys)
        ? { noticeKeys: noticeKeys(value.noticeKeys) }
        : {}),
      ...(typeof value.harness === "string" ? { harness: value.harness as HarnessId } : {}),
      ...(typeof value.needsBrief === "boolean" ? { needsBrief: value.needsBrief } : {}),
      ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
    };
  } catch {
    return empty;
  }
}

/** A line's parse result: a usable item, an unknown type, or malformed. */
type ParsedLine =
  | { kind: "item"; item: CoordinatorItem }
  | { kind: "unknown" }
  | { kind: "malformed" };

/**
 * Reads one thread line. A well-formed envelope of an item type this reader does not know
 * (a newer format, say) is `unknown`: it is skipped without a log line, the way an older
 * reader skips the question and answer items (MET-315). Anything else is malformed.
 */
function parseLine(line: string): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: "malformed" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kind: "malformed" };
  }
  const item = value as Record<string, unknown>;
  const envelopeOk =
    typeof item.seq === "number" &&
    Number.isSafeInteger(item.seq) &&
    item.seq >= 1 &&
    item.v === 1 &&
    typeof item.id === "string" &&
    item.id !== "" &&
    typeof item.at === "string" &&
    item.at !== "";
  if (!envelopeOk) return { kind: "malformed" };
  if (typeof item.type !== "string" || !ALL_ITEM_TYPES.has(item.type)) return { kind: "unknown" };
  // The chat-turn items carry the turn they belong to; the question and answer items the
  // loop and the answer route append belong to no turn (MET-315).
  if (TURN_ITEM_TYPES.has(item.type)) {
    if (typeof item.turnId !== "string" || item.turnId === "") return { kind: "malformed" };
  }
  return { kind: "item", item: item as unknown as CoordinatorItem };
}

/** A line that is safe to use: an object of this format with the required strings. */
/** Opens the thread in {@link coordinatorThreadDir}. Reads it on `load`. */
export function openThreadStore(options: ThreadStoreOptions): ThreadStore {
  const now = options.now ?? (() => new Date());
  const root = coordinatorThreadDir(options);
  const dir = options.threadId === undefined ? root : join(root, "threads", options.threadId);
  const threadPath = join(dir, THREAD_FILE);
  const metaPath = join(dir, META_FILE);
  const cwd = options.cwd ?? options.repoDir;
  let meta: ThreadMeta = {
    threadId: randomUUID(),
    version: COORDINATOR_THREAD_VERSION,
    cwd,
    nextSeq: 1,
    contextTokens: 0,
  };
  let items: CoordinatorItem[] = [];
  let loading: Promise<void> | undefined;
  let appends = Promise.resolve();

  let metaWrites = Promise.resolve();
  async function saveMeta(): Promise<ThreadMeta> {
    const snapshot = { ...meta };
    const write = metaWrites.then(() => writeJsonAtomic(metaPath, snapshot));
    metaWrites = write.catch(() => {});
    await write;
    return snapshot;
  }

  async function loadFromDisk(): Promise<void> {
    await mkdir(dir, { recursive: true });
    const storedMeta = await readIfPresent(metaPath);
    meta = parseMeta(storedMeta, cwd);
    if (options.threadId !== undefined) meta.threadId = options.threadId;
    // An older meta may lack fields the current format has.
    meta = {
      ...meta,
      version: COORDINATOR_THREAD_VERSION,
      cwd: meta.cwd || cwd,
      contextTokens: meta.contextTokens ?? 0,
    };
    const raw = await readBufferIfPresent(threadPath);
    const text = raw?.toString("utf8") ?? "";
    const lines = text.split("\n");
    // A write that stopped between the line and its newline leaves a torn tail. Drop it
    // in memory *and* repair the file, so the next append cannot join its bytes (R2).
    // The offset comes from the original bytes: re-encoding the decoded text would move
    // the cut when an earlier malformed line held an invalid UTF-8 byte.
    if (raw !== undefined && raw.length > 0 && raw[raw.length - 1] !== 0x0a) {
      const tailStart = raw.lastIndexOf(0x0a) + 1;
      const tail = raw.subarray(tailStart).toString("utf8");
      if (parseLine(tail).kind === "malformed") {
        await truncate(threadPath, tailStart);
        lines.pop();
        options.log?.("coordinator chat: dropped a torn last thread line");
      } else {
        // A complete line that only lacks its newline: keep it and terminate it now.
        await appendFile(threadPath, "\n");
      }
    }
    const read: CoordinatorItem[] = [];
    for (const [index, line] of lines.entries()) {
      if (line.trim() === "") continue;
      const parsed = parseLine(line);
      if (parsed.kind === "unknown") continue;
      if (parsed.kind === "malformed") {
        options.log?.(`coordinator chat: skipped malformed thread line ${index + 1}`);
        continue;
      }
      read.push(parsed.item);
    }
    items = read;
    const last = read.at(-1)?.seq ?? 0;
    meta = { ...meta, nextSeq: Math.max(meta.nextSeq, last + 1) };
    if (options.threadId !== undefined) {
      if (raw === undefined) await appendFile(threadPath, "");
      if (storedMeta === undefined) await saveMeta();
    }
  }

  function load(): Promise<void> {
    loading ??= loadFromDisk().catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
    return loading;
  }

  return {
    dir,
    threadPath,
    metaPath,
    get meta() {
      return meta;
    },
    get items() {
      return items;
    },

    load,

    append(input) {
      const write = appends.then(async () => {
        await load();
        await endWithNewline(threadPath);
        const base = {
          ...input,
          seq: meta.nextSeq,
          v: 1 as const,
          id: input.id ?? randomUUID(),
          at: input.at ?? now().toISOString(),
        };
        const item = base as CoordinatorItem;
        await appendJsonLine(threadPath, item);
        items = [...items, item];
        meta = { ...meta, nextSeq: item.seq + 1 };
        await saveMeta();
        options.onAppend?.(item);
        return item;
      });
      appends = write.then(
        () => undefined,
        () => undefined,
      );
      return write;
    },

    async updateMeta(patch) {
      await load();
      meta = { ...meta, ...patch };
      return saveMeta();
    },
  };
}
