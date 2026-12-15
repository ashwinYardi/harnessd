// Project the stored thread into Studio chat rows. Group ordinary tools and creates by
// turn, and keep ctl write outcomes and merged PRs alongside them in conversation order.
import type { CoordinatorItem, StudioMerge } from "@harnessd/shared";
import { formatElapsed } from "./activity.ts";
import type { ChatEntry } from "./coordinator.ts";

export type ToolEntry = Extract<ChatEntry, { kind: "tool" }>;
export type ReasoningEntry = Extract<ChatEntry, { kind: "reasoning" }>;

/** One created issue of a plan: the key once the call returns it, and its title. */
export interface PlanPart {
  call: ToolEntry;
  key?: string;
  title: string;
}

/** An item in the coordinator’s side of the conversation. */
export type GroupItem =
  | { kind: "entry"; key: string; entry: ChatEntry }
  | { kind: "plan"; key: string; turnId: string; parts: PlanPart[]; state?: string }
  | {
      kind: "thinking";
      key: string;
      calls: ToolEntry[];
      /** The turn's reasoning blocks, finished and streaming (D-083). */
      reasoning: ReasoningEntry[];
      timing?: TurnTiming;
      /** The running turn's token totals, input and output (D-083). */
      usage?: { input: number; output: number };
    }
  | { kind: "result"; key: string; call: ToolEntry; result: CtlResult }
  | { kind: "merge"; key: string; merge: StudioMerge; anchor: string };

/** One row of the thread: an owner message, a divider, or a coordinator group. */
export type ChatRow =
  | { kind: "owner"; key: string; entry: ChatEntry }
  | { kind: "divider"; key: string; entry: ChatEntry }
  | { kind: "group"; key: string; items: GroupItem[] };

const ISSUE_KEY = /\b[A-Z][A-Z0-9]*-\d+\b/;

/**
 * Per-entry caches (MET-1025). The thread keeps an entry object while its item is unchanged,
 * so the shell parse, the ctl result's JSON and the PR scan run once per entry, not once per
 * render or per streamed token. A WeakMap lets a dropped entry go with its cache.
 */
function cached<K extends object, V>(cache: WeakMap<K, { value: V }>, key: K, make: () => V): V {
  const hit = cache.get(key);
  if (hit !== undefined) return hit.value;
  const value = make();
  cache.set(key, { value });
  return value;
}

const argsCache = new WeakMap<ToolEntry, { value: string[] }>();
const resultCache = new WeakMap<ToolEntry, { value: CtlResult | undefined }>();
const createdCache = new WeakMap<ToolEntry, { value: PlanPart }>();
const mentionCache = new WeakMap<ChatEntry, { value: number[] }>();
const timingCache = new WeakMap<readonly CoordinatorItem[], { value: Map<string, TurnTiming> }>();
const PR_MENTION = /(?:\bPR\s*#|\/pull\/)(\d+)\b/gi;

/** The adapter's command, when the tool supplies one. */
export function commandLine(tool: string, args: unknown): string {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const key of ["command", "cmd", "input", "argv"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
      if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
        return value.join(" ");
      }
    }
  }
  if (Array.isArray(args) && args.every((part) => typeof part === "string")) return args.join(" ");
  if (typeof args === "string" && args.trim() !== "") return args.trim();
  return tool;
}

const commandOf = (entry: ToolEntry) => commandLine(entry.tool, entry.args);

function shellSegments(command: string): string[][] {
  // Match whole quoted words before considering unquoted shell separators.
  const tokens = command.match(
    /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|<>])+|&&|\|\||[;|&\n]/g,
  );
  const segments: string[][] = [[]];
  for (const token of tokens ?? []) {
    if (/^(?:&&|\|\||[;|&\n])$/.test(token)) {
      segments.push([]);
      continue;
    }
    segments
      .at(-1)
      ?.push(
        token.replace(
          /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
          (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$])/g, "$1") ?? escaped,
        ),
      );
  }
  return segments;
}

function ctlSegment(words: readonly string[]): string[] | undefined {
  const start = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  if (start === -1) return undefined;
  const [bin, sub, ...args] = words.slice(start);
  // Codex records the shell invocation around the command.
  if (/(?:^|\/)(?:bash|zsh|sh)$/.test(bin ?? "") && /^-[il]*c$/.test(sub ?? "")) {
    return findCtlSegment(shellSegments(args[0] ?? ""));
  }
  if (!/(?:^|\/)harnessd$/.test(bin ?? "") || sub !== "ctl") return undefined;
  return args[0] === "issue" ? args.slice(1) : args;
}

function findCtlSegment(segments: readonly string[][]): string[] | undefined {
  for (const segment of segments) {
    const args = ctlSegment(segment);
    if (args !== undefined) return args;
  }
  return undefined;
}

function ctlArgs(entry: ToolEntry): string[] {
  return cached(argsCache, entry, () => readCtlArgs(entry));
}

function readCtlArgs(entry: ToolEntry): string[] {
  const input = entry.args;
  const argv = Array.isArray(input)
    ? input
    : input !== null && typeof input === "object"
      ? (input as Record<string, unknown>).argv
      : undefined;
  const segments =
    Array.isArray(argv) && argv.every((part) => typeof part === "string")
      ? [argv]
      : shellSegments(commandOf(entry));
  return findCtlSegment(segments) ?? [];
}

// Keep these value flags aligned with packages/cli/src/ctl.ts.
const VALUE_FLAGS = new Set([
  "--after",
  "--idempotency-key",
  "--title",
  "--description",
  "--description-file",
  "--milestone",
  "--priority",
  "--state",
  "--file",
  "--reason",
  "--role",
  "--harness",
  "--model",
  "--effort",
  "--skills",
  "--instructions-file",
]);

function parseCtlArgs(args: readonly string[]) {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  let top = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    const equal = token.indexOf("=");
    const flag = equal < 0 ? token : token.slice(0, equal);
    if (token === "--top") {
      top = true;
    } else if (VALUE_FLAGS.has(flag)) {
      const value = equal < 0 ? args[index + 1] : token.slice(equal + 1);
      if (value !== undefined && (equal >= 0 || !value.startsWith("--"))) {
        values.set(flag, value);
        if (equal < 0) index++;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, values, top };
}

/** True for a ctl create call, which belongs to the turn's plan. */
export function isCreateCall(entry: ToolEntry): boolean {
  return ctlArgs(entry)[0] === "create";
}

interface CtlResult {
  key?: string;
  summary: string;
  error?: string;
  message?: string;
}

function resultFields(result: string | undefined): Record<string, unknown> {
  // Some shell adapters prefix stdout with execution metadata.
  const candidates = [result ?? "", ...(result ?? "").split("\n").reverse()];
  for (const candidate of candidates) {
    if (!candidate.trimStart().startsWith("{")) continue;
    try {
      return JSON.parse(candidate) as Record<string, unknown>;
    } catch {
      // A partial or non-JSON tool result still has its argv.
    }
  }
  return {};
}

const TEAM_FIELDS = ["role", "harness", "model", "effort", "skills"] as const;

function ctlError(call: ToolEntry, output: Record<string, unknown>): string | undefined {
  return typeof output.error === "string"
    ? output.error
    : call.status === "error"
      ? "Tool error"
      : undefined;
}

function teamResult(call: ToolEntry, args: readonly string[]): CtlResult | undefined {
  const [action, ...rest] = args;
  if (action !== "set" && action !== "remove") return undefined;
  const { positionals, values } = parseCtlArgs(rest);
  const subject = positionals[0] ?? "agent";
  const output = resultFields(call.result);
  const error = ctlError(call, output);
  let summary: string;
  if (action === "remove") {
    summary =
      error === undefined && call.status === "done" ? `${subject} removed` : `Remove ${subject}`;
  } else {
    const changes = TEAM_FIELDS.flatMap((field) => {
      const value = values.get(`--${field}`);
      return value === undefined
        ? []
        : [`${field} ${value || (field === "skills" ? "none" : "default")}`];
    });
    summary = [`Set ${subject}`, ...changes].join(" · ");
  }
  return {
    summary,
    ...(error === undefined ? {} : { error }),
    ...(error !== undefined && typeof output.message === "string"
      ? { message: output.message }
      : {}),
  };
}

function ctlResult(call: ToolEntry): CtlResult | undefined {
  return cached(resultCache, call, () => readCtlResult(call));
}

function readCtlResult(call: ToolEntry): CtlResult | undefined {
  const [action, ...args] = ctlArgs(call);
  if (action === "team") return teamResult(call, args);
  const loop = action === "pause" || action === "resume";
  if (
    !loop &&
    action !== "move" &&
    action !== "comment" &&
    action !== "edit" &&
    action !== "cancel"
  )
    return undefined;
  const {
    positionals: [issue, target],
    values,
    top,
  } = parseCtlArgs(args);
  const output = resultFields(call.result);
  const key = loop
    ? undefined
    : (ISSUE_KEY.exec(typeof output.key === "string" ? output.key : "")?.[0] ??
      ISSUE_KEY.exec(issue ?? "")?.[0]);
  const subject = key ?? "issue";
  const state = typeof output.state === "string" ? output.state : (target ?? values.get("--state"));
  const after = values.get("--after");
  let summary: string;
  switch (action) {
    case "move":
    case "cancel":
      summary =
        state || action === "cancel"
          ? `${subject} moved to ${state ?? "Canceled"}`
          : `${subject} moved`;
      break;
    case "comment":
      summary = `Comment on ${subject}`;
      break;
    case "edit":
      summary = `${subject} edited`;
      break;
    case "pause":
      summary = "Loop paused";
      break;
    case "resume":
      summary = "Loop resumed";
      break;
  }
  if (action === "move") {
    if (top) summary += ", top";
    else if (after !== undefined) summary += `, after ${after}`;
  }
  const error = ctlError(call, output);
  if (error !== undefined || call.status !== "done") {
    const verb = action[0]?.toUpperCase() + action.slice(1);
    summary = `${verb} ${loop ? "loop" : subject}`;
  }
  return {
    summary,
    ...(key === undefined ? {} : { key }),
    ...(error === undefined ? {} : { error }),
  };
}

interface TurnTiming {
  startedAt?: number;
  endedAt?: number;
  state?: "ended" | "stopped" | "failed";
  /** D-107: the harness started this turn by itself, after an earlier one ended. */
  origin?: "background";
}

function turnTimings(items: readonly CoordinatorItem[]): Map<string, TurnTiming> {
  return cached(timingCache, items, () => readTurnTimings(items));
}

function readTurnTimings(items: readonly CoordinatorItem[]): Map<string, TurnTiming> {
  const turns = new Map<string, TurnTiming>();
  for (const item of items) {
    if (item.type !== "turn") continue;
    const timing = turns.get(item.turnId) ?? {};
    if (item.state === "started") {
      timing.startedAt = Date.parse(item.at);
      if (item.origin === "background") timing.origin = "background";
    } else {
      timing.endedAt = Date.parse(item.at);
      timing.state = item.state;
    }
    turns.set(item.turnId, timing);
  }
  return turns;
}

export function thinkingText(item: Extract<GroupItem, { kind: "thinking" }>, now: number): string {
  const { timing, calls } = item;
  const running =
    timing?.state === undefined &&
    (timing?.startedAt !== undefined || calls.some((call) => call.live));
  const time = formatElapsed(
    timing?.startedAt === undefined ? 0 : ((timing.endedAt ?? now) - timing.startedAt) / 1000,
  );
  const outcome =
    timing?.state === "stopped" || timing?.state === "failed" ? ` · ${timing.state}` : "";
  return running ? `Thinking · ${time}` : `Thought for ${time}${outcome}`;
}

function createFlag(entry: ToolEntry, flag: string): string | undefined {
  return parseCtlArgs(ctlArgs(entry).slice(1)).values.get(flag);
}

/**
 * The issue one create call made. The result is the route's JSON answer (the ctl prints
 * the created issue); an older or partial answer falls back to the first key it names and
 * to the title the call asked for.
 */
export function createdIssue(entry: ToolEntry): PlanPart {
  return cached(createdCache, entry, () => readCreatedIssue(entry));
}

function readCreatedIssue(entry: ToolEntry): PlanPart {
  const asked = createFlag(entry, "--title");
  let key: string | undefined;
  let title: string | undefined;
  if (entry.result !== undefined) {
    try {
      const parsed = JSON.parse(entry.result) as { key?: unknown; title?: unknown };
      if (typeof parsed.key === "string") key = parsed.key;
      if (typeof parsed.title === "string") title = parsed.title;
    } catch {
      key = ISSUE_KEY.exec(entry.result)?.[0];
    }
  }
  const part: PlanPart = { call: entry, title: title ?? asked ?? commandOf(entry) };
  if (key !== undefined && entry.status === "done") part.key = key;
  return part;
}

/** The PR numbers a text names: "PR #163" or a pull url, in order, once each. */
export function prMentions(text: string): number[] {
  const out: number[] = [];
  for (const match of text.matchAll(PR_MENTION)) {
    const pr = Number(match[1]);
    if (!out.includes(pr)) out.push(pr);
  }
  return out;
}

/** The text of an entry that may name a PR: a reply, its stream, or a call's result. */
function mentionText(entry: ChatEntry): string {
  switch (entry.kind) {
    case "message":
      return entry.role === "assistant" ? entry.text : "";
    case "streaming":
      return entry.text;
    case "tool":
      return entry.result ?? "";
    default:
      return "";
  }
}

/** The PR numbers one entry names, scanned once per entry object. */
function entryMentions(entry: ChatEntry): number[] {
  const text = mentionText(entry);
  // A streaming reply grows each token; its scan is cheap next to a stored tool result.
  return text === ""
    ? []
    : entry.kind === "streaming"
      ? prMentions(text)
      : cached(mentionCache, entry, () => prMentions(text));
}

/** The created-in state when every call of the plan names the same `--state`. */
function planState(parts: readonly PlanPart[]): string | undefined {
  const states = new Set(parts.map((p) => createFlag(p.call, "--state")));
  const [only] = states;
  return states.size === 1 && only !== undefined ? only : undefined;
}

type ThinkingItem = Extract<GroupItem, { kind: "thinking" }>;
type GroupRow = Extract<ChatRow, { kind: "group" }>;

/** Where a row build starts: empty, or the end of rows already built (MET-1025 review R1). */
interface RowSeed {
  /** The open group the next item joins; the builder copies it before it adds to it. */
  group?: GroupRow;
  boundary: string;
  /** The PRs whose merge card already shows above. */
  shown: ReadonlySet<number>;
}

/** One pass of the row rules over entries, from a seed. Pure: the seed is never changed. */
function buildRows(
  entries: readonly ChatEntry[],
  merged: readonly StudioMerge[],
  items: readonly CoordinatorItem[],
  usage: ReadonlyMap<string, { input: number; output: number }>,
  seed: RowSeed,
): ChatRow[] {
  const timings = turnTimings(items);
  const rows: ChatRow[] = [];
  const plans = new Map<string, Extract<GroupItem, { kind: "plan" }>>();
  const shownMerges = new Set(seed.shown);
  const byPr = new Map(merged.map((m) => [m.pr, m]));
  let group: GroupRow | undefined;
  if (seed.group !== undefined) {
    group = { ...seed.group, items: [...seed.group.items] };
    rows.push(group);
  }
  /** The folds this pass owns; a seeded fold is copied the first time it changes. */
  const folds = new Map<string, ThinkingItem>();
  const ownFold = (turnId: string): ThinkingItem | undefined => {
    const owned = folds.get(turnId);
    if (owned !== undefined || group === undefined) return owned;
    const at = group.items.findIndex((item) => item.key === `thinking-${turnId}`);
    const seeded = group.items[at];
    if (seeded === undefined || seeded.kind !== "thinking") return undefined;
    const copy: ThinkingItem = {
      ...seeded,
      calls: [...seeded.calls],
      reasoning: [...seeded.reasoning],
    };
    group.items[at] = copy;
    folds.set(turnId, copy);
    return copy;
  };
  /** The owner message or divider before the current group. The group is keyed by it, so
   *  an item that sorts in ahead of the group's first item never remounts the group. */
  let boundary = seed.boundary;

  const push = (item: GroupItem) => {
    if (group === undefined) {
      group = { kind: "group", key: `group-after-${boundary}`, items: [] };
      rows.push(group);
    }
    group.items.push(item);
  };

  for (const entry of entries) {
    const owner = entry.kind === "pending" || (entry.kind === "message" && entry.role === "user");
    if (owner) {
      group = undefined;
      boundary = entry.key;
      rows.push({ kind: "owner", key: entry.key, entry });
      continue;
    }
    if (entry.kind === "compaction") {
      group = undefined;
      boundary = entry.key;
      rows.push({ kind: "divider", key: entry.key, entry });
      continue;
    }
    for (const pr of entryMentions(entry)) {
      const merge = byPr.get(pr);
      if (merge === undefined || shownMerges.has(pr)) continue;
      shownMerges.add(pr);
      push({ kind: "merge", key: `merge-${pr}`, merge, anchor: entry.key });
    }
    if (entry.kind === "tool" && isCreateCall(entry)) {
      const plan = plans.get(entry.turnId);
      if (plan !== undefined) {
        plan.parts.push(createdIssue(entry));
        continue;
      }
      const fresh: Extract<GroupItem, { kind: "plan" }> = {
        kind: "plan",
        key: `plan-${entry.key}`,
        turnId: entry.turnId,
        parts: [createdIssue(entry)],
      };
      plans.set(entry.turnId, fresh);
      push(fresh);
      continue;
    }
    if (entry.kind === "tool" || entry.kind === "reasoning") {
      const result = entry.kind === "tool" ? ctlResult(entry) : undefined;
      if (entry.kind === "tool" && result !== undefined) {
        push({ kind: "result", key: entry.key, call: entry, result });
      } else {
        let fold = ownFold(entry.turnId);
        if (fold === undefined) {
          const timing = timings.get(entry.turnId);
          fold = {
            kind: "thinking",
            key: `thinking-${entry.turnId}`,
            calls: [],
            reasoning: [],
            ...(timing === undefined ? {} : { timing }),
          };
          folds.set(entry.turnId, fold);
          push(fold);
        }
        if (entry.kind === "tool") fold.calls.push(entry);
        else fold.reasoning.push(entry);
      }
      continue;
    }
    push({ kind: "entry", key: entry.key, entry });
  }
  for (const plan of plans.values()) {
    const state = planState(plan.parts);
    if (state !== undefined) plan.state = state;
  }
  // A running turn's token totals (D-083) sit on its fold.
  for (const [turnId, total] of usage) {
    const fold = ownFold(turnId);
    if (fold !== undefined) fold.usage = total;
  }
  return rows;
}

/**
 * The thread as rows. `merged` is today's merges from the Studio read model; each shows
 * once, as a card just before the first entry that names its PR.
 */
export function chatRows(
  entries: readonly ChatEntry[],
  merged: readonly StudioMerge[],
  items: readonly CoordinatorItem[] = [],
  usage: ReadonlyMap<string, { input: number; output: number }> = new Map(),
): ChatRow[] {
  return buildRows(entries, merged, items, usage, { boundary: "start", shown: new Set() });
}

/** The PRs whose merge card shows in these rows. */
export function shownMerges(rows: readonly ChatRow[]): Set<number> {
  const shown = new Set<number>();
  for (const row of rows) {
    if (row.kind !== "group") continue;
    for (const item of row.items) if (item.kind === "merge") shown.add(item.merge.pr);
  }
  return shown;
}

/**
 * The rows the live tail adds to rows already built (MET-1025 review R1): streaming
 * reasoning, the streaming reply, pending sends and the running turn's token totals. Only
 * the last durable row is copied (when it is a group the tail joins); the rows above it
 * are never walked or rebuilt, so a streamed delta costs the tail, not the thread.
 * Returns the rows that replace the last durable group, and how many durable rows stay.
 */
export function tailRows(
  durable: readonly ChatRow[],
  shown: ReadonlySet<number>,
  tail: readonly ChatEntry[],
  merged: readonly StudioMerge[],
  items: readonly CoordinatorItem[] = [],
  usage: ReadonlyMap<string, { input: number; output: number }> = new Map(),
): { keep: number; rows: ChatRow[] } {
  if (tail.length === 0 && usage.size === 0) return { keep: durable.length, rows: [] };
  const last = durable.at(-1);
  const open = last?.kind === "group" ? last : undefined;
  const rows = buildRows(tail, merged, items, usage, {
    ...(open === undefined ? {} : { group: open }),
    boundary: last === undefined ? "start" : last.key,
    shown,
  });
  // A seeded group the tail did not change stays the durable row itself.
  if (open !== undefined && rows[0]?.kind === "group" && sameList(rows[0].items, open.items)) {
    rows[0] = open;
  }
  return { keep: open === undefined ? durable.length : durable.length - 1, rows };
}

/** The entry key a group item enters with: a plan with its first call, a merge with its anchor. */
export function arrivalKey(item: GroupItem): string {
  switch (item.kind) {
    case "plan":
      return item.parts[0]?.call.key ?? item.key;
    case "merge":
      return item.anchor;
    case "thinking":
      return item.calls[0]?.key ?? item.reasoning[0]?.key ?? item.key;
    default:
      return item.key;
  }
}

// --- identity reuse (MET-1025) -----------------------------------------------
// The thread rebuilds its entries and rows from state; these hand back the previous object
// wherever nothing changed, so a memoized row skips its render and the per-entry caches hit.

function shallowSame(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.is(left[key], right[key]));
}

const sameList = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/** `next` with each entry that equals its previous entry by key swapped for that object. */
export function reuseEntries(
  previous: readonly ChatEntry[],
  next: readonly ChatEntry[],
): ChatEntry[] {
  const byKey = new Map(previous.map((entry) => [entry.key, entry]));
  return next.map((entry) => {
    const old = byKey.get(entry.key);
    return old !== undefined && shallowSame(old, entry) ? old : entry;
  });
}

function sameGroupItem(a: GroupItem, b: GroupItem): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  switch (a.kind) {
    case "entry":
      return a.entry === (b as typeof a).entry;
    case "result":
      // The result is a pure function of the call, cached per call.
      return a.call === (b as typeof a).call;
    case "merge": {
      const other = b as typeof a;
      return a.merge === other.merge && a.anchor === other.anchor;
    }
    case "plan": {
      const other = b as typeof a;
      return a.state === other.state && a.turnId === other.turnId && sameList(a.parts, other.parts);
    }
    case "thinking": {
      const other = b as typeof a;
      return (
        sameList(a.calls, other.calls) &&
        sameList(a.reasoning, other.reasoning) &&
        a.timing === other.timing &&
        a.usage === other.usage
      );
    }
  }
}

/**
 * `next` with each row, and each group item, that equals its previous one by key swapped
 * for the previous object. A streamed token then changes only the last group's object and
 * its streaming item; every other row keeps its identity.
 */
export function reuseRows(previous: readonly ChatRow[], next: readonly ChatRow[]): ChatRow[] {
  const byKey = new Map(previous.map((row) => [row.key, row]));
  return next.map((row) => {
    const old = byKey.get(row.key);
    if (old === undefined || old.kind !== row.kind) return row;
    if (row.kind !== "group") return old.kind !== "group" && old.entry === row.entry ? old : row;
    const before = (old as typeof row).items;
    const oldItems = new Map(before.map((item) => [item.key, item]));
    const items = row.items.map((item) => {
      const kept = oldItems.get(item.key);
      return kept !== undefined && sameGroupItem(kept, item) ? kept : item;
    });
    return sameList(before, items) ? old : { ...row, items };
  });
}
