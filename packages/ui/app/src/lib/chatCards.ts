// The coordinator thread's Studio layout (MET-332): the render list from lib/coordinator.ts
// folded into what the prototype draws. Owner messages stand alone at the right; the
// coordinator's entries share one group with one gutter character; the compaction divider
// spans the column. Two cards come only from data that exists today, with no new wire item:
// the plan card gathers a turn's `harnessd ctl issue create` calls, and the merge card shows
// a PR that the Studio read lists as merged today, at the first entry that names it.
import type { StudioMerge } from "@harnessd/shared";
import type { ChatEntry } from "./coordinator.ts";

export type ToolEntry = Extract<ChatEntry, { kind: "tool" }>;

/** One created issue of a plan: the key once the call returns it, and its title. */
export interface PlanPart {
  call: ToolEntry;
  key?: string;
  title: string;
}

/** What a coordinator group holds: a thread entry, a plan card or a merge card. */
export type GroupItem =
  | { kind: "entry"; key: string; entry: ChatEntry }
  | { kind: "plan"; key: string; turnId: string; parts: PlanPart[]; state?: string }
  | { kind: "merge"; key: string; merge: StudioMerge; anchor: string };

/** One row of the thread: an owner message, a divider, or a coordinator group. */
export type ChatRow =
  | { kind: "owner"; key: string; entry: ChatEntry }
  | { kind: "divider"; key: string; entry: ChatEntry }
  | { kind: "group"; key: string; items: GroupItem[] };

const CREATE = /\bharnessd\s+ctl\s+(?:issue\s+)?create\b/;
const ISSUE_KEY = /\b[A-Z][A-Z0-9]*-\d+\b/;
const PR_MENTION = /(?:\bPR\s*#|\/pull\/)(\d+)\b/gi;

/** The command a tool call ran: a Bash command, or the tool's name. */
function commandOf(entry: ToolEntry): string {
  const args = entry.args;
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const command = (args as Record<string, unknown>).command;
    if (typeof command === "string") return command;
  }
  return typeof args === "string" ? args : entry.tool;
}

/** True for a `harnessd ctl issue create` call. */
export function isCreateCall(entry: ToolEntry): boolean {
  return CREATE.test(commandOf(entry));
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
export function chatRows(entries: readonly ChatEntry[], merged: readonly StudioMerge[]): ChatRow[] {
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
    default:
      return item.key;
  }
}
