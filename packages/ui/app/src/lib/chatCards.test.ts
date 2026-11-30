import assert from "node:assert/strict";
import { test } from "node:test";
import type { StudioMerge } from "@harnessd/shared";
import { chatRows, createdIssue, prMentions, type ToolEntry } from "./chatCards.ts";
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
    ["plan", "entry", "merge", "entry"],
  );
  const plan = group.items[0];
  assert.ok(plan?.kind === "plan");
  assert.deepEqual(
    plan.parts.map((p) => p.key),
    ["MET-1", "MET-2"],
  );
  assert.equal(plan.state, "Backlog");
});
