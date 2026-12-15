import assert from "node:assert/strict";
import { test } from "node:test";
import type { TodoItem, ToolKind } from "@harnessd/shared";
import {
  type ActivityEntry,
  buildSteps,
  callCountText,
  compactTokens,
  currentTodo,
  formatElapsed,
  previewLines,
  rawCommand,
  secondsBetween,
  statusHeadline,
  tokenText,
  toolLabel,
} from "./activity.ts";

let counter = 0;
const call = (
  toolKind: ToolKind,
  tool: string,
  extra: Partial<Extract<ActivityEntry, { kind: "tool" }>> = {},
): Extract<ActivityEntry, { kind: "tool" }> => {
  counter += 1;
  return {
    kind: "tool",
    key: `t1:c${counter}`,
    callId: `c${counter}`,
    tool,
    args: { command: `${tool} ${counter}` },
    status: "done",
    turnId: "t1",
    live: false,
    toolKind,
    label: `${toolKind} ${counter}`,
    seq: counter,
    startedAt: "2026-12-01T10:00:00.000Z",
    ...extra,
  };
};
const think = (
  headline?: string,
  extra: Partial<Extract<ActivityEntry, { kind: "reasoning" }>> = {},
) => {
  counter += 1;
  return {
    kind: "reasoning" as const,
    key: `r${counter}`,
    turnId: "t1",
    seq: counter,
    text: "A thought.\n\nMore.",
    streaming: false,
    ...(headline === undefined ? {} : { headline }),
    ...extra,
  };
};
const types = (entries: ActivityEntry[]) => buildSteps(entries).map((s) => s.type);

test("consecutive read and search calls fold into one Explored group with counts", () => {
  const steps = buildSteps([call("read", "Read"), call("search", "Grep"), call("read", "Read")]);
  assert.equal(steps.length, 1);
  const [group] = steps;
  assert.equal(group?.type, "explored");
  if (group?.type === "explored") {
    assert.equal(group.reads, 2);
    assert.equal(group.searches, 1);
    assert.equal(group.calls.length, 3);
    assert.equal(group.running, false);
  }
});

test("a reasoning block, an edit or a run between reads splits the Explored group", () => {
  assert.deepEqual(
    types([
      call("read", "Read"),
      call("read", "Read"),
      think("x"),
      call("read", "Read"),
      call("read", "Read"),
    ]),
    ["explored", "reasoning", "explored"],
  );
  assert.deepEqual(
    types([call("read", "Read"), call("read", "Read"), call("edit", "Edit"), call("read", "Read")]),
    ["explored", "tool", "tool"],
  );
});

test("a lone read stays one row, and a running call stays in its group and marks it running", () => {
  assert.deepEqual(types([call("read", "Read")]), ["tool"]);
  const [group] = buildSteps([
    call("read", "Read"),
    call("search", "Grep", { live: true, status: "running" }),
  ]);
  assert.equal(group?.type === "explored" && group.running, true);
});

test("two or more consecutive calls of one mcp, web or other tool fold into Called-n", () => {
  const steps = buildSteps([
    call("mcp", "linear_get"),
    call("mcp", "linear_get"),
    call("mcp", "linear_get"),
  ]);
  assert.equal(steps[0]?.type, "called");
  const [group] = steps;
  assert.equal(group?.type === "called" && group.tool, "linear_get");
  assert.equal(group?.type === "called" && group.calls.length, 3);
  assert.deepEqual(types([call("web", "WebFetch"), call("web", "WebFetch")]), ["called"]);
  assert.deepEqual(types([call("other", "Foo"), call("other", "Foo")]), ["called"]);
});

test("different tool names, or a break between, never fold into Called-n", () => {
  assert.deepEqual(types([call("mcp", "a"), call("mcp", "b")]), ["tool", "tool"]);
  assert.deepEqual(types([call("mcp", "a"), call("run", "Bash"), call("mcp", "a")]), [
    "tool",
    "tool",
    "tool",
  ]);
});

test("run, edit, todo, subagent and ctl calls never group", () => {
  for (const kind of ["run", "edit", "ctl"] as const) {
    assert.deepEqual(types([call(kind, "Same"), call(kind, "Same")]), ["tool", "tool"]);
  }
  const plan = (n: string) =>
    call("todo", "TodoWrite", { todos: [{ text: n, status: "pending" }] });
  assert.deepEqual(types([call("subagent", "Task"), call("subagent", "Task")]), [
    "subagent",
    "subagent",
  ]);
  assert.deepEqual(types([plan("a"), call("edit", "Edit")]), ["plan", "tool"]);
});

test("steps follow seq order, whatever the input order", () => {
  const a = call("run", "Bash");
  const b = think("b");
  const c = call("edit", "Edit");
  assert.deepEqual(
    buildSteps([c, a, b]).map((s) => s.key),
    [a.key, b.key, c.key],
  );
});

test("one checklist per turn: the latest todo call, at the point it last updated", () => {
  const first: TodoItem[] = [{ text: "Read", status: "in_progress" }];
  const second: TodoItem[] = [
    { text: "Read", status: "done" },
    { text: "Edit", status: "in_progress" },
    { text: "Test", status: "pending" },
  ];
  const t1 = call("todo", "TodoWrite", { todos: first });
  const mid = call("run", "Bash");
  const t2 = call("todo", "TodoWrite", { todos: second });
  const steps = buildSteps([t1, mid, t2]);
  assert.deepEqual(
    steps.map((s) => s.type),
    ["tool", "plan"],
  );
  const plan = steps[1];
  assert.equal(plan?.type === "plan" && plan.todos.length, 3);
  assert.equal(plan?.type === "plan" && plan.current, 1);
  // The key does not change when the plan updates, so the checklist updates in place.
  assert.equal(buildSteps([t1]).find((s) => s.type === "plan")?.key, plan?.key);
});

test("a todo call with no list stays a plain row", () => {
  assert.deepEqual(types([call("todo", "TodoWrite")]), ["tool"]);
});

test("the current item is the first in progress, else the first pending", () => {
  assert.equal(
    currentTodo([
      { text: "a", status: "done" },
      { text: "b", status: "pending" },
      { text: "c", status: "in_progress" },
    ]),
    2,
  );
  assert.equal(
    currentTodo([
      { text: "a", status: "done" },
      { text: "b", status: "pending" },
    ]),
    1,
  );
  assert.equal(currentTodo([{ text: "a", status: "done" }]), undefined);
});

test("children nest under their subagent call, with its latest child label as the action", () => {
  const parent = call("subagent", "Task", { live: true, status: "running" });
  const k1 = call("read", "Read", { parentId: parent.callId, label: "Read a.ts" });
  const k2 = call("read", "Read", { parentId: parent.callId, label: "Read b.ts" });
  const k3 = call("run", "Bash", {
    parentId: parent.callId,
    args: { command: "pnpm test" },
    label: "Ran pnpm test",
  });
  const after = call("edit", "Edit");
  const steps = buildSteps([parent, k1, k2, k3, after]);
  assert.deepEqual(
    steps.map((s) => s.type),
    ["subagent", "tool"],
  );
  const sub = steps[0];
  assert.equal(sub?.type === "subagent" && sub.action, "Ran the tests");
  // The children fold by the same rules, inside the subagent.
  assert.deepEqual(sub?.type === "subagent" && sub.children.map((s) => s.type), [
    "explored",
    "tool",
  ]);
});

test("a subagent with no child events has no action; an orphan child stays top level", () => {
  const parent = call("subagent", "Task");
  const [sub] = buildSteps([parent]);
  assert.equal(sub?.type === "subagent" && sub.action, undefined);
  assert.equal(sub?.type === "subagent" && sub.children.length, 0);
  const orphan = call("run", "Bash", { parentId: "gone" });
  assert.deepEqual(types([orphan]), ["tool"]);
});

test("toolLabel uses the adapter label, else the old summary", () => {
  assert.equal(toolLabel(call("read", "Read", { label: "Read app.ts" })), "Read app.ts");
  const old = call("other", "Bash", { args: { command: "ls -la\nfoo" } });
  delete (old as { label?: string }).label;
  assert.equal(toolLabel(old), "ls -la");
  const bare = call("other", "Mystery", { args: undefined });
  delete (bare as { label?: string }).label;
  assert.equal(toolLabel(bare), "Mystery");
});

test("the headline is the latest reasoning headline or running label, else Thinking", () => {
  assert.equal(statusHeadline([]), "Thinking");
  assert.equal(statusHeadline([think()]), "Thinking");
  assert.equal(statusHeadline([think("Planning the fix")]), "Planning the fix");
  const plan = think("Planning the fix");
  const running = call("run", "Bash", {
    live: true,
    status: "running",
    args: { command: "pnpm test" },
    label: "Ran pnpm test",
  });
  assert.equal(statusHeadline([plan, running]), "Ran the tests");
  const later = think("Reading results");
  assert.equal(statusHeadline([running, later]), "Reading results");
  // A finished call is not current: the older headline holds.
  assert.equal(
    statusHeadline([think("Planning the fix"), call("run", "Bash")]),
    "Planning the fix",
  );
});

test("tokens are input plus output in compact form", () => {
  assert.equal(tokenText({ input: 12_000, output: 400 }), "12.4k tok");
  assert.equal(tokenText({ input: 500, output: 20 }), "520 tok");
  assert.equal(tokenText(undefined), undefined);
  assert.equal(compactTokens(10_000), "10k");
  assert.equal(compactTokens(118_400), "118k");
  assert.equal(compactTokens(1_250_000), "1.3M");
});

test("elapsed time reads 12s and 1m 5s; a running call counts to now", () => {
  assert.equal(formatElapsed(12.9), "12s");
  assert.equal(formatElapsed(65), "1m 5s");
  assert.equal(formatElapsed(Number.NaN), "0s");
  assert.equal(
    secondsBetween("2026-12-01T10:00:00.000Z", undefined, Date.parse("2026-12-01T10:00:07.000Z")),
    7,
  );
  assert.equal(secondsBetween("2026-12-01T10:00:00.000Z", "2026-12-01T10:00:03.000Z", 0), 3);
  assert.equal(secondsBetween("nope", undefined, 5), 0);
});

test("a result previews its first 3 lines and counts the rest", () => {
  assert.deepEqual(previewLines("a\nb\nc\nd\ne\n"), { lines: ["a", "b", "c"], more: 2 });
  assert.deepEqual(previewLines("a\nb"), { lines: ["a", "b"], more: 0 });
});

test("the finished summary counts actions and the files they touched (MET-1068)", () => {
  assert.equal(callCountText([think("x")]), undefined);
  assert.equal(callCountText([call("run", "Bash")]), "1 action");
  assert.equal(callCountText([call("run", "Bash"), call("run", "Bash"), think()]), "2 actions");
  const file = (kind: "read" | "edit", path: string) =>
    call(kind, kind === "read" ? "Read" : "Edit", { args: { file_path: path } });
  assert.equal(
    callCountText([
      file("read", "a.ts"),
      file("edit", "a.ts"),
      file("edit", "b.ts"),
      call("run", "Bash"),
    ]),
    "4 actions, 2 files",
  );
  assert.equal(callCountText([file("read", "a.ts")]), "1 action, 1 file");
});

test("a run row says what the command does in plain words, never the raw command", () => {
  const run = (command: string, extra: Record<string, unknown> = {}) =>
    call("run", "Bash", { args: { command, ...extra }, label: `Ran ${command}` });
  // The harness's own description wins.
  assert.equal(
    toolLabel(run("pnpm --filter @harnessd/ui test", { description: "Run the UI tests" })),
    "Run the UI tests",
  );
  assert.equal(toolLabel(run("pnpm --filter @harnessd/ui test")), "Ran the tests");
  assert.equal(toolLabel(run("pnpm typecheck")), "Checked the types");
  assert.equal(toolLabel(run("pnpm lint")), "Ran the linter");
  assert.equal(toolLabel(run("git status --short")), "Checked git status");
  assert.equal(toolLabel(run("git diff main")), "Read the diff");
  assert.equal(toolLabel(run("harnessd ctl move MET-48 --state ready")), "Moved MET-48");
  assert.equal(toolLabel(run("harnessd ctl create --title x")), "Ran harnessd ctl create");
  assert.equal(toolLabel(run("cd packages/ui && make build")), "Ran make");
  // The raw command stays one click away, in the row's title and its open body.
  assert.equal(rawCommand(run("git diff main")), "git diff main");
  assert.equal(rawCommand(call("read", "Read", { args: { file_path: "a.ts" } })), undefined);
  // A harness that sends no args: the label's command, still in plain words.
  const bare = call("run", "Bash", { args: {}, label: "Ran pnpm --filter @harnessd/ui test" });
  assert.equal(toolLabel(bare), "Ran the tests");
  assert.equal(rawCommand(bare), "pnpm --filter @harnessd/ui test");
});
