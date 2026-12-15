import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CoordinatorAnswerItem,
  type CoordinatorItem,
  type CoordinatorQuestionItem,
  type CoordinatorReasoningItem,
  type CoordinatorStateView,
  ESCALATION_TRIGGER_LABELS,
  ESCALATION_TRIGGERS,
  isEscalationTrigger,
} from "./index.ts";

test("isEscalationTrigger accepts the D-011 categories only", () => {
  assert.equal(ESCALATION_TRIGGERS.length, 5);
  for (const trigger of ESCALATION_TRIGGERS) {
    assert.equal(isEscalationTrigger(trigger), true);
    assert.ok(ESCALATION_TRIGGER_LABELS[trigger].length > 0);
  }
  assert.equal(isEscalationTrigger("unclear"), false);
  assert.equal(isEscalationTrigger("Money"), false);
});

test("a question item carries the escalation's card fields (MET-315)", () => {
  const item: CoordinatorQuestionItem = {
    seq: 7,
    v: 1,
    id: "q-1",
    at: "2026-01-01T00:00:00.000Z",
    type: "question",
    issueKey: "MET-12",
    issueId: "issue-12",
    trigger: "money",
    question: "Spend on the paid API?",
    options: ["Yes", "No"],
    recommendation: "Yes",
    source: "grill",
    movedIssueIds: ["issue-12"],
  };
  assert.equal(item.type, "question");
  assert.equal(item.options?.length, 2);
  // The optional keys stay optional: a grill escalation carries no options.
  const bare: CoordinatorQuestionItem = {
    seq: 8,
    v: 1,
    id: "q-2",
    at: "2026-01-01T00:00:00.000Z",
    type: "question",
    issueKey: "MET-13",
    issueId: "issue-13",
    trigger: "taste_no_precedent",
    question: "Which wording?",
    source: "review",
    movedIssueIds: ["issue-13", "issue-14"],
  };
  assert.equal(bare.options, undefined);
  assert.equal(bare.recommendation, undefined);
});

test("an answer item names its question and may mark a Linear-side answer", () => {
  const item: CoordinatorAnswerItem = {
    seq: 9,
    v: 1,
    id: "a-1",
    at: "2026-01-01T00:01:00.000Z",
    type: "answer",
    questionId: "q-1",
    answer: "Yes",
    option: "Yes",
    commentUrl: "https://linear.app/team/issue/MET-12/title#comment-abc",
  };
  assert.equal(item.resolvedOutside, undefined);
  const outside: CoordinatorAnswerItem = {
    seq: 10,
    v: 1,
    id: "a-2",
    at: "2026-01-01T00:02:00.000Z",
    type: "answer",
    questionId: "q-1",
    answer: "",
    resolvedOutside: true,
  };
  assert.equal(outside.resolvedOutside, true);
  assert.equal(outside.commentUrl, undefined);
});

test("the state view carries the winner, the also line and the open question", () => {
  const waiting: CoordinatorStateView = {
    state: "waiting",
    also: { state: "working", kind: "grilling", issueKey: "MET-7" },
    openCount: 2,
    firstQuestionId: "q-1",
  };
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.also?.kind, "grilling");
  const idle: CoordinatorStateView = { state: "idle", openCount: 0 };
  assert.equal(idle.firstQuestionId, undefined);
});

test("a notice item is a thread item and an old thread without one still reads (D-095)", () => {
  const notice: CoordinatorItem = {
    seq: 1,
    v: 1,
    id: "n1",
    at: "2026-01-01T00:00:00.000Z",
    type: "notice",
    issueKey: "MET-12",
    issueId: "issue-12",
    kind: "needs_input",
    reason: "QA failed twice",
    prLinks: [],
    nextStep: "Move it to Ready to retry",
  };
  const old: CoordinatorItem = {
    seq: 2,
    v: 1,
    id: "u1",
    at: "2026-01-01T00:01:00.000Z",
    type: "user",
    turnId: "t1",
    text: "old item",
  };
  assert.equal(notice.type === "notice" && notice.nextStep, "Move it to Ready to retry");
  assert.equal(old.type, "user");
});

test("a reasoning item and a labelled tool item are thread items (D-083)", () => {
  const base = { seq: 1, v: 1 as const, at: "2026-01-01T00:00:00.000Z", turnId: "t1" };
  const reasoning: CoordinatorReasoningItem = {
    ...base,
    id: "r1",
    type: "reasoning",
    text: "**Plan** Read the file.",
    headline: "Plan",
  };
  const tool: CoordinatorItem = {
    ...base,
    id: "c1",
    type: "tool",
    callId: "call-1",
    tool: "TodoWrite",
    args: {},
    status: "done",
    kind: "todo",
    label: "Updated plan",
    todos: [{ text: "a", status: "in_progress" }],
    parentId: "call-0",
  };
  // An old tool item has none of the new fields and is still valid.
  const old: CoordinatorItem = {
    ...base,
    id: "c2",
    type: "tool",
    callId: "call-2",
    tool: "Read",
    args: {},
    status: "done",
  };
  assert.equal(reasoning.type, "reasoning");
  assert.equal(tool.type === "tool" && tool.kind, "todo");
  assert.equal(old.type === "tool" && old.kind, undefined);
});

test("an old user item with no delivery field still parses (D-107)", () => {
  // A line a previous daemon wrote: no delivery on the user item and no origin on the turn.
  const oldUser = JSON.parse(
    '{"seq":1,"v":1,"id":"u1","at":"2026-01-01T00:00:00.000Z","turnId":"t1","type":"user","text":"old"}',
  ) as CoordinatorItem;
  const oldTurn = JSON.parse(
    '{"seq":2,"v":1,"id":"t2","at":"2026-01-01T00:00:01.000Z","turnId":"t1","type":"turn","state":"ended"}',
  ) as CoordinatorItem;
  assert.equal(oldUser.type, "user");
  assert.equal(oldUser.type === "user" && oldUser.delivery, undefined);
  assert.equal(oldTurn.type === "turn" && oldTurn.origin, undefined);
  // The new additive fields are accepted by the same wire type.
  const steered: CoordinatorItem = { ...oldUser, delivery: "steered" } as CoordinatorItem;
  const queued: CoordinatorItem = { ...oldUser, delivery: "queued" } as CoordinatorItem;
  const background: CoordinatorItem = {
    ...oldTurn,
    origin: "background",
  } as CoordinatorItem;
  assert.equal(steered.type === "user" && steered.delivery, "steered");
  assert.equal(queued.type === "user" && queued.delivery, "queued");
  assert.equal(background.type === "turn" && background.origin, "background");
});
