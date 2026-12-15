// The chat's activity fold as pure data (MET-380, D-083): a turn's reasoning blocks and tool
// calls, in seq order, folded into steps. Explored groups, Called-n groups, the one live
// checklist and nested subagent rows are decided here, so they test without a DOM. The UI
// never reads a harness tool name to choose a row type: only the adapter's `toolKind` does.
// The tool name only counts repeated calls of one tool (D-083).
import type { TodoItem } from "@harnessd/shared";
import type { ChatEntry } from "./coordinator.ts";

export type ToolEntry = Extract<ChatEntry, { kind: "tool" }>;
export type ReasoningEntry = Extract<ChatEntry, { kind: "reasoning" }>;
export type ActivityEntry = ToolEntry | ReasoningEntry;

export type Step =
  | { type: "reasoning"; key: string; entry: ReasoningEntry }
  | { type: "tool"; key: string; call: ToolEntry }
  | {
      type: "explored";
      key: string;
      calls: ToolEntry[];
      reads: number;
      searches: number;
      running: boolean;
      error: boolean;
    }
  | {
      type: "called";
      key: string;
      tool: string;
      calls: ToolEntry[];
      running: boolean;
      error: boolean;
    }
  | {
      type: "subagent";
      key: string;
      call: ToolEntry;
      children: Step[];
      /** The latest child's label, when the subagent sent child events. */
      action?: string;
      /** When the subagent or a call under it last wrote an item, in ms (MET-1055). */
      lastOutputAt?: number;
    }
  | { type: "plan"; key: string; todos: TodoItem[]; current?: number };

/** The first line of the call's old summary: what an `other` call shows with no label. */
function summaryLine(call: ToolEntry): string {
  const args = call.args;
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const key of ["command", "cmd", "input"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return firstLine(value);
    }
  }
  if (typeof args === "string" && args.trim() !== "") return firstLine(args);
  return call.tool;
}

const firstLine = (text: string): string => text.trim().split("\n", 1)[0] ?? "";

/** A string field of the call's args, trimmed, or undefined. */
function argText(call: ToolEntry, key: string): string | undefined {
  const args = call.args;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The raw command of a run call (MET-1068): one click away, never the row's default text. */
export function rawCommand(call: ToolEntry): string | undefined {
  if (call.toolKind !== "run") return undefined;
  // A harness that sends no args still names the command in its label, "Ran <command>".
  const labelled = call.label?.startsWith("Ran ") ? call.label.slice(4).trim() : undefined;
  return argText(call, "command") ?? argText(call, "cmd") ?? (labelled || undefined);
}

/** Words for a script name: the tests, the types, the linter, a build. */
const SCRIPT_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/^(test|vitest|jest)\b/, "Ran the tests"],
  [/^(typecheck|tsc)\b/, "Checked the types"],
  [/^(lint|biome|eslint)\b/, "Ran the linter"],
  [/^(build|turbo)\b/, "Built the code"],
  [/^(format|prettier)\b/, "Formatted the code"],
  [/^(screenshots)\b/, "Took the screenshots"],
  [/^(design:detect|impeccable)\b/, "Ran the design check"],
];

const GIT_WORDS: Record<string, string> = {
  status: "Checked git status",
  diff: "Read the diff",
  log: "Read the git log",
  show: "Read a commit",
  add: "Staged files",
  commit: "Made a commit",
  push: "Pushed the branch",
  fetch: "Fetched from the remote",
  pull: "Pulled the branch",
  checkout: "Switched the branch",
  switch: "Switched the branch",
  rebase: "Rebased the branch",
  merge: "Merged a branch",
  worktree: "Changed a worktree",
};

const CTL_WORDS: Record<string, string> = {
  move: "Moved",
  comment: "Commented on",
  show: "Read",
  block: "Blocked",
  unblock: "Unblocked",
};

/**
 * A shell command in plain words (MET-1068): what it does, from its program and its first
 * argument. Each part of an `&&` chain past a `cd` counts; the last one names the step.
 */
export function describeCommand(command: string): string {
  const parts = command
    .split(/\s*(?:&&|\|\||;|\n)\s*/)
    .map((part) => part.trim())
    .filter((part) => part !== "" && !/^(cd|export|set|source)\b/.test(part));
  const words = (parts.at(-1) ?? command.trim()).split(/\s+/).filter((w) => !/^\w+=/.test(w));
  const [program = "", ...rest] = words;
  const args = rest.filter((word) => !word.startsWith("-"));
  const name = program.split("/").at(-1) ?? program;
  if (name === "git") return GIT_WORDS[args[0] ?? ""] ?? `Ran git ${args[0] ?? ""}`.trim();
  if (name === "harnessd" && args[0] === "ctl") {
    const verb = CTL_WORDS[args[1] ?? ""];
    const key = args.find((word) => /^[A-Z][A-Z0-9]*-\d+$/.test(word));
    if (verb !== undefined && key !== undefined) return `${verb} ${key}`;
    return `Ran harnessd ctl ${args[1] ?? ""}`.trim();
  }
  if (["pnpm", "npm", "yarn", "bun", "npx"].includes(name)) {
    // `pnpm --filter x test`: the script is the first word that is not a flag's value.
    const script = rest.find(
      (word, i) => !word.startsWith("-") && !(rest[i - 1] ?? "").match(/^--?(filter|F|C|dir)$/),
    );
    const run = script === "run" || script === "exec" ? rest[rest.indexOf(script) + 1] : script;
    for (const [pattern, text] of SCRIPT_WORDS) if (pattern.test(run ?? "")) return text;
    if (run === "install" || run === "i") return "Installed the packages";
    return run === undefined ? `Ran ${name}` : `Ran ${name} ${run}`;
  }
  for (const [pattern, text] of SCRIPT_WORDS) if (pattern.test(name)) return text;
  if (["rg", "grep", "find", "fd", "ag"].includes(name)) return "Searched the code";
  if (["ls", "tree"].includes(name)) return "Listed files";
  if (["cat", "head", "tail", "sed", "nl", "wc", "less"].includes(name)) return "Read a file";
  return `Ran ${name}`;
}

/**
 * The row's text: what the call did in plain words (MET-1068). A run call takes the
 * harness's own description, else its command in plain words; any other call takes the
 * adapter's label (a verb and a target), else the old summary.
 */
export function toolLabel(call: ToolEntry): string {
  if (call.toolKind === "run") {
    const description = argText(call, "description");
    if (description !== undefined) return firstLine(description);
    const command = rawCommand(call);
    if (command !== undefined) return describeCommand(command);
  }
  return call.label !== undefined && call.label.trim() !== "" ? call.label : summaryLine(call);
}

/** "12s", "1m 5s": the fold's time format. */
export function formatElapsed(seconds: number): string {
  const s = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Whole seconds between two clock times; an end of `undefined` reads `now`. */
export function secondsBetween(startIso: string, endIso: string | undefined, now: number): number {
  const start = Date.parse(startIso);
  const end = endIso === undefined ? now : Date.parse(endIso);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, (end - start) / 1000) : 0;
}

/** The board's compact count with one decimal under 100k: 950, 12.4k, 118k, 1.3M. */
export function compactTokens(n: number): string {
  if (n < 1000) return String(Math.max(0, Math.round(n)));
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** The status line's token text: input plus output, `12.4k tok`. Cached tokens are not here. */
export function tokenText(
  usage: { input: number; output: number } | undefined,
): string | undefined {
  return usage === undefined ? undefined : `${compactTokens(usage.input + usage.output)} tok`;
}

/** The first `max` lines of a result and how many lines the preview leaves out. */
export function previewLines(result: string, max = 3): { lines: string[]; more: number } {
  const all = result.replace(/\s+$/, "").split("\n");
  return { lines: all.slice(0, max), more: Math.max(0, all.length - max) };
}

/** The checklist's current item: the first in_progress, else the first pending. */
export function currentTodo(todos: readonly TodoItem[]): number | undefined {
  const active = todos.findIndex((todo) => todo.status === "in_progress");
  if (active !== -1) return active;
  const pending = todos.findIndex((todo) => todo.status === "pending");
  return pending === -1 ? undefined : pending;
}

const GROUPED_BY_NAME = new Set(["mcp", "web", "other"]);

/** Folds one ordered list of entries into steps: the grouping rules of D-083. */
function foldList(list: readonly (ActivityEntry | PlanMark)[], children: ChildMap): Step[] {
  const steps: Step[] = [];
  let run: ToolEntry[] = [];
  let runType: "explore" | "called" | undefined;
  const flush = () => {
    const calls = run;
    const type = runType;
    run = [];
    runType = undefined;
    const [first] = calls;
    if (first === undefined) return;
    if (calls.length < 2) {
      steps.push({ type: "tool", key: first.key, call: first });
      return;
    }
    const running = calls.some((call) => call.live);
    const error = calls.some((call) => call.status === "error");
    if (type === "explore") {
      const searches = calls.filter((call) => call.toolKind === "search").length;
      steps.push({
        type: "explored",
        key: `explored-${first.key}`,
        calls,
        reads: calls.length - searches,
        searches,
        running,
        error,
      });
    } else {
      steps.push({
        type: "called",
        key: `called-${first.key}`,
        tool: first.tool,
        calls,
        running,
        error,
      });
    }
  };
  for (const entry of list) {
    if (entry.kind === "plan-mark") {
      flush();
      steps.push({
        type: "plan",
        key: entry.key,
        todos: entry.todos,
        ...(currentTodo(entry.todos) === undefined
          ? {}
          : { current: currentTodo(entry.todos) as number }),
      });
      continue;
    }
    if (entry.kind === "reasoning") {
      flush();
      steps.push({ type: "reasoning", key: entry.key, entry });
      continue;
    }
    const kind = entry.toolKind;
    if (kind === "read" || kind === "search") {
      if (runType !== "explore") flush();
      runType = "explore";
      run.push(entry);
      continue;
    }
    if (GROUPED_BY_NAME.has(kind)) {
      const [first] = run;
      if (runType !== "called" || first === undefined || first.tool !== entry.tool) flush();
      runType = "called";
      run.push(entry);
      continue;
    }
    flush();
    if (kind === "subagent") {
      const kids = foldList(sortBySeq(children.get(entry.callId) ?? []), children);
      const latest = sortBySeq(children.get(entry.callId) ?? []).at(-1);
      const last = lastOutputAt(entry, children);
      steps.push({
        type: "subagent",
        key: entry.key,
        call: entry,
        children: kids,
        ...(Number.isFinite(last) ? { lastOutputAt: last } : {}),
        ...(latest === undefined || latest.kind !== "tool" ? {} : { action: toolLabel(latest) }),
      });
      continue;
    }
    steps.push({ type: "tool", key: entry.key, call: entry });
  }
  flush();
  return steps;
}

/** The latest start or settle time of a call and every call under it, in ms. */
function lastOutputAt(call: ToolEntry, children: ChildMap, seen = new Set<string>()): number {
  const times = [Date.parse(call.startedAt), Date.parse(call.endedAt ?? "")].filter(
    Number.isFinite,
  );
  let last = Math.max(...times, Number.NEGATIVE_INFINITY);
  // A call that names itself as its own child's parent never loops.
  if (seen.has(call.callId)) return last;
  seen.add(call.callId);
  for (const child of children.get(call.callId) ?? []) {
    last = Math.max(last, lastOutputAt(child, children, seen));
  }
  return last;
}

/** A live subagent that wrote nothing for this long shows its quiet line. */
export const QUIET_AFTER_MS = 60_000;

/**
 * The live subagent's quiet line (MET-1055): "No output for 3 min" once it wrote nothing for
 * a minute. The chat's stall watchdog never stops a turn with an open subagent (D-101), so
 * this line is the owner's progress signal, not a warning that the turn will end.
 */
export function quietText(lastOutput: number | undefined, now: number): string | undefined {
  if (lastOutput === undefined || now - lastOutput < QUIET_AFTER_MS) return undefined;
  return `No output for ${Math.floor((now - lastOutput) / 60_000)} min`;
}

interface PlanMark {
  kind: "plan-mark";
  key: string;
  seq: number;
  todos: TodoItem[];
}
type ChildMap = Map<string, ToolEntry[]>;

const seqOf = (entry: ActivityEntry | PlanMark): number => entry.seq;
function sortBySeq<T extends ActivityEntry | PlanMark>(list: readonly T[]): T[] {
  return list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => seqOf(a.entry) - seqOf(b.entry) || a.index - b.index)
    .map(({ entry }) => entry);
}

/**
 * One turn's steps, in seq order. Consecutive read and search calls, with no reasoning block
 * between them, fold into one Explored group. Two or more consecutive calls of one tool name
 * of kind mcp, web or other fold into Called-n. Run, edit, todo, subagent and ctl calls never
 * group. A call with a parentId nests under its subagent call. Only the latest todo list
 * shows, as one checklist at the point it was last updated.
 */
export function buildSteps(entries: readonly ActivityEntry[]): Step[] {
  const ordered = sortBySeq(entries);
  const calls = ordered.filter((entry): entry is ToolEntry => entry.kind === "tool");
  const ids = new Set(calls.map((call) => call.callId));
  const children: ChildMap = new Map();
  const nested = new Set<string>();
  for (const call of calls) {
    if (call.parentId === undefined || call.parentId === call.callId || !ids.has(call.parentId)) {
      continue;
    }
    nested.add(call.key);
    children.set(call.parentId, [...(children.get(call.parentId) ?? []), call]);
  }
  const top = ordered.filter((entry) => entry.kind === "reasoning" || !nested.has(entry.key));
  const plans = top.filter(
    (entry): entry is ToolEntry =>
      entry.kind === "tool" && entry.toolKind === "todo" && (entry.todos?.length ?? 0) > 0,
  );
  const latest = plans.at(-1);
  const list = top.flatMap((entry): (ActivityEntry | PlanMark)[] => {
    if (entry.kind === "tool" && plans.includes(entry)) {
      return entry === latest && entry.todos !== undefined
        ? [{ kind: "plan-mark", key: `plan-${entry.turnId}`, seq: entry.seq, todos: entry.todos }]
        : [];
    }
    return [entry];
  });
  return foldList(list, children);
}

/**
 * The status line's text while a turn runs: the latest reasoning headline or the running
 * tool's label, whichever came last, else `Thinking`. A streaming block has no headline yet.
 */
export function statusHeadline(entries: readonly ActivityEntry[]): string {
  const ordered = sortBySeq(entries);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const entry = ordered[i];
    if (entry === undefined) continue;
    if (entry.kind === "reasoning") {
      if (entry.headline !== undefined && entry.headline.trim() !== "") return entry.headline;
    } else if (entry.live) {
      return toolLabel(entry);
    }
  }
  return "Thinking";
}

/** The finished summary (MET-1068): `4 actions, 2 files`; nothing when no call ran. */
export function callCountText(entries: readonly ActivityEntry[]): string | undefined {
  const calls = entries.filter((entry): entry is ToolEntry => entry.kind === "tool");
  const n = calls.length;
  if (n === 0) return undefined;
  const files = new Set<string>();
  for (const call of calls) {
    if (call.toolKind !== "read" && call.toolKind !== "edit") continue;
    const path =
      argText(call, "file_path") ??
      argText(call, "path") ??
      argText(call, "filePath") ??
      argText(call, "notebook_path");
    if (path !== undefined) files.add(path);
  }
  const actions = `${n} ${n === 1 ? "action" : "actions"}`;
  return files.size === 0
    ? actions
    : `${actions}, ${files.size} ${files.size === 1 ? "file" : "files"}`;
}
