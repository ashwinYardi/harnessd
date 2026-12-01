// Project the stored thread into Studio chat rows. Group ordinary tools and creates by
// turn, and keep ctl write outcomes and merged PRs alongside them in conversation order.
import type { CoordinatorItem, StudioMerge } from "@harnessd/shared";
import type { ChatEntry } from "./coordinator.ts";

export type ToolEntry = Extract<ChatEntry, { kind: "tool" }>;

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
  | { kind: "thinking"; key: string; calls: ToolEntry[]; timing?: TurnTiming }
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

function shellWords(command: string): string[] {
  // Keep quoted arguments together, including fragments in words such as --state="In Progress".
  return (command.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|<>])+/g) ?? []).map((word) =>
    word.replace(
      /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
      (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$])/g, "$1") ?? escaped,
    ),
  );
}

function ctlArgs(entry: ToolEntry): string[] {
  const input = entry.args;
  const argv = Array.isArray(input)
    ? input
    : input !== null && typeof input === "object"
      ? (input as Record<string, unknown>).argv
      : undefined;
  const words =
    Array.isArray(argv) && argv.every((part) => typeof part === "string")
      ? argv
      : shellWords(commandOf(entry));
  // Codex records the shell invocation around the command.
  const command =
    /(?:^|\/)(?:bash|zsh|sh)$/.test(words[0] ?? "") && /^-[il]*c$/.test(words[1] ?? "")
      ? shellWords(words[2] ?? "")
      : words;
  if (!/(?:^|\/)harnessd$/.test(command[0] ?? "") || command[1] !== "ctl") return [];
  return command.slice(command[2] === "issue" ? 3 : 2);
}

/** True for a ctl create call, which belongs to the turn's plan. */
export function isCreateCall(entry: ToolEntry): boolean {
  return ctlArgs(entry)[0] === "create";
}

interface CtlResult {
  key?: string;
  summary: string;
  error?: string;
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

function ctlResult(call: ToolEntry): CtlResult | undefined {
  const [action, issue, ...args] = ctlArgs(call);
  const loop = action === "pause" || action === "resume";
  if (
    !loop &&
    action !== "move" &&
    action !== "reorder" &&
    action !== "comment" &&
    action !== "edit" &&
    action !== "cancel"
  )
    return undefined;
  const output = resultFields(call.result);
  const key = loop
    ? undefined
    : (ISSUE_KEY.exec(typeof output.key === "string" ? output.key : "")?.[0] ??
      ISSUE_KEY.exec(issue ?? "")?.[0]);
  const subject = key ?? "issue";
  const state =
    typeof output.state === "string"
      ? output.state
      : args[0] === "--state"
        ? args[1]
        : args[0]?.startsWith("--state=")
          ? args[0].slice(8)
          : args[0]?.startsWith("-")
            ? undefined
            : args[0];
  let summary: string;
  switch (action) {
    case "move":
    case "cancel":
      summary =
        state || action === "cancel"
          ? `${subject} moved to ${state ?? "Canceled"}`
          : `${subject} moved`;
      break;
    case "reorder":
      summary = `${subject} reordered`;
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
  const error =
    typeof output.error === "string"
      ? output.error
      : call.status === "error"
        ? "Tool error"
        : undefined;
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
  const elapsed =
    timing?.startedAt === undefined
      ? 0
      : Math.floor(((timing.endedAt ?? now) - timing.startedAt) / 1000);
  const seconds = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const outcome =
    timing?.state === "stopped" || timing?.state === "failed" ? ` · ${timing.state}` : "";
  return running ? `Thinking · ${time}` : `Thought for ${time}${outcome}`;
}

/** A flag's value in a command line: `--title "x"`, `--title 'x'` or `--title x`. */
function flagValue(command: string, flag: string): string | undefined {
  const match = new RegExp(`${flag}(?:=|\\s+)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|(\\S+))`).exec(
    command,
  );
  if (match === null) return undefined;
  return (match[1] ?? match[2] ?? match[3])?.replace(/\\"/g, '"');
}

/**
 * The issue one create call made. The result is the route's JSON answer (the ctl prints
 * the created issue); an older or partial answer falls back to the first key it names and
 * to the title the call asked for.
 */
export function createdIssue(entry: ToolEntry): PlanPart {
  const asked = flagValue(commandOf(entry), "--title");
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
  const states = new Set(parts.map((p) => flagValue(commandOf(p.call), "--state")));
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
    if (entry.kind === "tool") {
      const result = ctlResult(entry);
      if (result !== undefined) {
        push({ kind: "result", key: entry.key, call: entry, result });
      } else {
        const existing = folds.get(entry.turnId);
        if (existing !== undefined) {
          existing.calls.push(entry);
        } else {
          const timing = timings.get(entry.turnId);
          const fold: Extract<GroupItem, { kind: "thinking" }> = {
            kind: "thinking",
            key: `thinking-${entry.turnId}`,
            calls: [entry],
            ...(timing === undefined ? {} : { timing }),
          };
          folds.set(entry.turnId, fold);
          push(fold);
        }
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
      return item.calls[0]?.key ?? item.key;
    default:
      return item.key;
  }
}
