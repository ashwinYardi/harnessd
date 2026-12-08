import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoordinatorTurnItem, StudioMerge } from "@harnessd/shared";
import {
  chatRows,
  createdIssue,
  prMentions,
  shownMerges,
  type ToolEntry,
  tailRows,
  thinkingText,
} from "./chatCards.ts";
import type { ChatEntry } from "./coordinator.ts";

const tool = (key: string, command: string, result?: string, turnId = "t1"): ToolEntry => ({
  kind: "tool",
  key,
  callId: key,
  tool: "Bash",
  args: { command },
  status: "done",
  turnId,
  live: false,
  toolKind: "other",
  seq: 0,
  startedAt: "2026-12-01T10:00:00.000Z",
  ...(result === undefined ? {} : { result }),
});

const say = (key: string, text: string): ChatEntry => ({
  kind: "message",
  key,
  role: "assistant",
  text,
  at: "2026-12-01T10:00:00.000Z",
});

test("createdIssue reads the key and title from the ctl's JSON, and falls back to the call", () => {
  const json = tool(
    "a",
    'harnessd ctl issue create --title "Ask"',
    '{"key":"MET-9","title":"Made"}',
  );
  assert.deepEqual(
    { key: createdIssue(json).key, title: createdIssue(json).title },
    { key: "MET-9", title: "Made" },
  );
  const text = tool("b", "harnessd ctl issue create --title 'Quoted title'", "Created MET-10");
  assert.deepEqual(
    { key: createdIssue(text).key, title: createdIssue(text).title },
    { key: "MET-10", title: "Quoted title" },
  );
  const running = {
    ...tool("c", 'harnessd ctl create --title "Soon"'),
    status: "running" as const,
  };
  assert.equal(createdIssue(running).key, undefined);
});

test("prMentions finds PR #n and pull urls once each", () => {
  assert.deepEqual(prMentions("PR #12 and https://github.com/o/r/pull/40, then PR#12"), [12, 40]);
});

test("chatRows folds one turn's create calls into one plan and a merged PR into a card", () => {
  const merges: StudioMerge[] = [
    { pr: 36, key: "MET-36", title: "T", mergedAt: "", author: "frontend", roles: [] },
  ];
  const rows = chatRows(
    [
      { kind: "message", key: "u1", role: "user", text: "Plan it", at: "" },
      tool("c1", 'harnessd ctl issue create --title "One" --state Backlog', '{"key":"MET-1"}'),
      tool("show", "harnessd ctl issue show MET-1"),
      tool("c2", 'harnessd ctl issue create --title "Two" --state Backlog', '{"key":"MET-2"}'),
      say("a1", "PR #36 merged. PR #36 again."),
    ],
    merges,
  );
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["owner", "group"],
  );
  const group = rows[1];
  assert.ok(group?.kind === "group");
  assert.deepEqual(
    group.items.map((i) => i.kind),
    ["plan", "thinking", "merge", "entry"],
  );
  const plan = group.items[0];
  assert.ok(plan?.kind === "plan");
  assert.deepEqual(
    plan.parts.map((p) => p.key),
    ["MET-1", "MET-2"],
  );
  assert.equal(plan.state, "Backlog");
});

test("reads across a turn share one fold, with writes and assistant text in place", () => {
  const [group] = chatRows(
    [
      tool("a", "harnessd ctl board"),
      say("reply", "The queue is clear."),
      tool("b", "harnessd ctl issue move MET-12 'In Progress'", '{"key":"MET-12","state":"Ready"}'),
      tool("c", "harnessd ctl issue get MET-12"),
      tool("d", "harnessd ctl pause"),
      tool("e", "harnessd ctl list", undefined, "t2"),
    ],
    [],
  );
  assert.ok(group?.kind === "group");
  assert.deepEqual(
    group.items.map((item) => item.kind),
    ["thinking", "entry", "result", "result", "thinking"],
  );
  const [fold, , move] = group.items;
  assert.ok(fold?.kind === "thinking" && move?.kind === "result");
  assert.deepEqual(
    fold.calls.map((call) => call.key),
    ["a", "c"],
  );
  assert.equal(move.result.summary, "MET-12 moved to Ready");
});

test("thinking time uses turn records, with fixed stopped and failed durations", () => {
  const start = "2026-12-01T10:00:00.000Z";
  const turn = (state: CoordinatorTurnItem["state"], at: string): CoordinatorTurnItem => ({
    type: "turn",
    v: 1,
    id: state,
    seq: state === "started" ? 1 : 3,
    turnId: "t1",
    state,
    at,
  });
  const started = turn("started", start);
  const read = tool("read", "harnessd ctl board");
  const label = (end?: CoordinatorTurnItem) => {
    const [group] = chatRows([read], [], end === undefined ? [started] : [started, end]);
    const fold = group?.kind === "group" ? group.items[0] : undefined;
    assert.ok(fold?.kind === "thinking");
    return thinkingText(fold, Date.parse("2026-12-01T10:00:18.000Z"));
  };
  assert.equal(label(), "Thinking · 18s");
  assert.equal(label(turn("ended", "2026-12-01T10:00:12.000Z")), "Thought for 12s");
  assert.equal(label(turn("stopped", "2026-12-01T10:01:04.000Z")), "Thought for 1m 4s · stopped");
  assert.equal(label(turn("failed", "2026-12-01T10:00:02.000Z")), "Thought for 2s · failed");
});

test("ctl writes classify argv across shell wrappers, with a JSON error for a rejected write", () => {
  const [group] = chatRows(
    [
      tool("after", "harnessd ctl move MET-12 Ready --after MET-13"),
      tool("top", "harnessd ctl move --top MET-12 Ready"),
      {
        ...tool("edit", ""),
        args: { argv: ["harnessd", "ctl", "edit", "MET-12", "--title", "New title"] },
      },
      tool("comment", "/bin/zsh -lc 'harnessd ctl comment MET-12 \"Ready to merge\"'"),
      tool("resume", "harnessd ctl resume"),
      tool("pause", "harnessd ctl pause --reason='Inspect MET-12'"),
      tool(
        "failed",
        "harnessd ctl move --top MET-12 Ready",
        'Output:\n{"error":"busy","message":"Running"}',
      ),
      tool("echo", 'echo "harnessd ctl pause"'),
    ],
    [],
  );
  assert.ok(group?.kind === "group");
  assert.deepEqual(
    group.items.flatMap((item) => (item.kind === "result" ? [item.result] : [])),
    [
      { key: "MET-12", summary: "MET-12 moved to Ready, after MET-13" },
      { key: "MET-12", summary: "MET-12 moved to Ready, top" },
      { key: "MET-12", summary: "MET-12 edited" },
      { key: "MET-12", summary: "Comment on MET-12" },
      { summary: "Loop resumed" },
      { summary: "Loop paused" },
      { key: "MET-12", summary: "Move MET-12", error: "busy" },
    ],
  );
  assert.equal(group.items.at(-1)?.kind, "thinking");
});

test("team mutations get result cards and bare team remains a read", () => {
  const [group] = chatRows(
    [
      tool("read", "harnessd ctl team"),
      tool(
        "set",
        'harnessd ctl team set --role frontend writer --harness=codex --model "gpt-5" --effort "" --skills tdd,impeccable',
      ),
      tool("remove", "harnessd ctl team remove writer"),
      tool(
        "refused",
        "harnessd ctl team remove coordinator",
        '{"error":"refused","message":"The team needs exactly one coordinator."}',
      ),
      tool(
        "missing",
        "harnessd ctl team remove writer",
        '{"error":"not_found","message":"The team has no agent named writer."}',
      ),
    ],
    [],
  );
  assert.ok(group?.kind === "group");
  assert.deepEqual(
    group.items.map((item) => item.kind),
    ["thinking", "result", "result", "result", "result"],
  );
  assert.deepEqual(
    group.items.flatMap((item) => (item.kind === "result" ? [item.result] : [])),
    [
      {
        summary:
          "Set writer · role frontend · harness codex · model gpt-5 · effort default · skills tdd,impeccable",
      },
      { summary: "writer removed" },
      {
        summary: "Remove coordinator",
        error: "refused",
        message: "The team needs exactly one coordinator.",
      },
      {
        summary: "Remove writer",
        error: "not_found",
        message: "The team has no agent named writer.",
      },
    ],
  );
});

for (const [command, title] of [
  ["cd /repo && harnessd ctl create --title 'Fix the queue'", "Fix the queue"],
  [
    'ROOT="/repo; x" harnessd ctl issue create --title="Fix \\"the queue\\"" --state Ready',
    'Fix "the queue"',
  ],
  [
    "printf 'a; harnessd ctl create --title wrong'; harnessd ctl create --title 'Keep | and &&' ",
    "Keep | and &&",
  ],
  ["cd /repo\nharnessd ctl create --title 'Run next'", "Run next"],
] as const) {
  test(`create after shell setup stays in the plan: ${title}`, () => {
    const [group] = chatRows([tool("create", command, '{"key":"MET-12"}')], []);
    assert.ok(group?.kind === "group");
    assert.equal(group.items.length, 1);
    const [plan] = group.items;
    assert.ok(plan?.kind === "plan");
    assert.equal(plan.parts[0]?.title, title);
    assert.equal(plan.parts[0]?.key, "MET-12");
  });
}

test("reasoning and tool calls of one turn share one fold, with the turn's usage (MET-380)", () => {
  const reasoning = (key: string, turnId = "t1"): ChatEntry => ({
    kind: "reasoning",
    key,
    turnId,
    seq: 1,
    text: "Thinking it over.",
    headline: "Thinking it over",
    streaming: false,
  });
  const rows = chatRows(
    [reasoning("r1"), tool("a", "ls"), reasoning("r2"), say("m", "Done.")],
    [],
    [],
    new Map([["t1", { input: 900, output: 100 }]]),
  );
  const [row] = rows;
  assert.equal(row?.kind, "group");
  const fold = row?.kind === "group" ? row.items[0] : undefined;
  assert.equal(fold?.kind, "thinking");
  if (fold?.kind === "thinking") {
    assert.equal(fold.calls.length, 1);
    assert.equal(fold.reasoning.length, 2);
    assert.deepEqual(fold.usage, { input: 900, output: 100 });
  }
  // A turn with reasoning alone still gets a fold; the reply stays outside it.
  const only = chatRows([reasoning("r3", "t2"), say("m2", "Hi.")], []);
  const items = only[0]?.kind === "group" ? only[0].items.map((i) => i.kind) : [];
  assert.deepEqual(items, ["thinking", "entry"]);
});

test("chatRows keeps a notice card in seq order next to a question card (MET-438)", () => {
  const question: ChatEntry = {
    kind: "question",
    key: "q1",
    question: {
      type: "question",
      seq: 1,
      v: 1,
      id: "q1",
      at: "2026-12-01T10:00:00.000Z",
      issueKey: "MET-16",
      issueId: "i16",
      trigger: "money",
      question: "Spend on the paid API?",
      source: "grill",
      movedIssueIds: [],
    },
  };
  const notice: ChatEntry = {
    kind: "notice",
    key: "n3",
    notice: {
      type: "notice",
      seq: 3,
      v: 1,
      id: "n3",
      at: "2026-12-01T10:01:00.000Z",
      issueKey: "MET-16",
      issueId: "i16",
      kind: "needs_human",
      reason: "touches protected paths",
      // A notice's PR is the stop, not a merge: it never pulls in a merge card.
      prLinks: ["https://github.com/o/r/pull/52"],
      nextStep: "Merge PR #52 by hand (protected path)",
    },
  };
  const merge: StudioMerge = {
    pr: 52,
    key: "MET-52",
    title: "x",
    mergedAt: "2026-12-01T10:02:00.000Z",
    author: "frontend",
    roles: ["frontend"],
  };
  const rows = chatRows([question, say("a2", "ok"), notice], [merge]);
  assert.equal(rows.length, 1);
  const group = rows[0];
  assert.equal(group?.kind, "group");
  if (group?.kind !== "group") return;
  assert.deepEqual(
    group.items.map((item) => item.key),
    ["q1", "a2", "n3"],
  );
});

test("tailRows adds the live tail to built rows like a full build, and leaves them alone (MET-1025 review R1)", () => {
  const owner = (key: string): ChatEntry => ({
    kind: "message",
    key,
    role: "user",
    text: "Go",
    at: "2026-12-01T10:00:00.000Z",
  });
  const durable: ChatEntry[] = [
    owner("u1"),
    tool("a", "harnessd ctl issue show MET-1", "MET-1 sits in Ready.", "t1"),
    say("r1", "Done."),
    owner("u2"),
    tool("b", "harnessd ctl issue show MET-2", "MET-2 sits in Ready.", "t2"),
  ];
  const tail: ChatEntry[] = [
    {
      kind: "reasoning",
      key: "reasoning-live-t2-x",
      turnId: "t2",
      seq: Number.MAX_SAFE_INTEGER,
      text: "Thinking",
      streaming: true,
    },
    { kind: "streaming", key: "turn-t2", turnId: "t2", text: "Nearly there, PR #7" },
    {
      kind: "pending",
      key: "send-1",
      message: { key: "send-1", text: "Next", sentAt: 0, state: "pending" },
    },
  ];
  const merges: StudioMerge[] = [
    { pr: 7, key: "MET-7", title: "Seven", mergedAt: "", author: "", roles: [] },
  ];
  const usage = new Map([["t2", { input: 10, output: 2 }]]);
  const built = chatRows(durable, merges);
  const frozen = JSON.stringify(built);
  const { keep, rows } = tailRows(built, shownMerges(built), tail, merges, [], usage);
  // Same rows as one full build over the whole thread.
  assert.deepEqual(
    [...built.slice(0, keep), ...rows],
    chatRows([...durable, ...tail], merges, [], usage),
  );
  // Only the last durable group is replaced; the rows above it are the same objects.
  assert.equal(keep, built.length - 1);
  assert.equal(JSON.stringify(built), frozen, "the built rows are never changed");
  // No tail and no totals: nothing to add, the built rows stand as they are.
  assert.deepEqual(tailRows(built, shownMerges(built), [], merges), {
    keep: built.length,
    rows: [],
  });
});
