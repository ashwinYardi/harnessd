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
}

function turnTimings(items: readonly CoordinatorItem[]): Map<string, TurnTiming> {
  const turns = new Map<string, TurnTiming>();
  for (const item of items) {
    if (item.type !== "turn") continue;
    const timing = turns.get(item.turnId) ?? {};
    if (item.state === "started") timing.startedAt = Date.parse(item.at);
    else {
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

/** The created-in state when every call of the plan names the same `--state`. */
function planState(parts: readonly PlanPart[]): string | undefined {
  const states = new Set(parts.map((p) => createFlag(p.call, "--state")));
  const [only] = states;
  return states.size === 1 && only !== undefined ? only : undefined;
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
  const timings = turnTimings(items);
  const folds = new Map<string, Extract<GroupItem, { kind: "thinking" }>>();
  const rows: ChatRow[] = [];
  const plans = new Map<string, Extract<GroupItem, { kind: "plan" }>>();
  const shownMerges = new Set<number>();
  const byPr = new Map(merged.map((m) => [m.pr, m]));
  let group: Extract<ChatRow, { kind: "group" }> | undefined;
  /** The owner message or divider before the current group. The group is keyed by it, so
   *  an item that sorts in ahead of the group's first item never remounts the group. */
  let boundary = "start";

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
    for (const pr of prMentions(mentionText(entry))) {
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
        let fold = folds.get(entry.turnId);
        if (fold === undefined) {
          const timing = timings.get(entry.turnId);
          const total = usage.get(entry.turnId);
          fold = {
            kind: "thinking",
            key: `thinking-${entry.turnId}`,
            calls: [],
            reasoning: [],
            ...(timing === undefined ? {} : { timing }),
            ...(total === undefined ? {} : { usage: total }),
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
  return rows;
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
