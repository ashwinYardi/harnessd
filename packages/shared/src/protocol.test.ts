import assert from "node:assert/strict";
import { test } from "node:test";
import { MESSAGE_TYPES, type MessageType, validateMessage } from "./protocol.ts";

const kase = {
  id: "c1",
  item: "Done-when 2",
  repro: "pnpm test",
  expected: "pass",
  actual: "1 failed",
};
const ROUTES: Record<MessageType, [string, string]> = {
  task: ["coordinator", "builder"],
  report: ["builder", "coordinator"],
  ask: ["builder", "coordinator"],
  answer: ["coordinator", "builder"],
  review: ["reviewer", "coordinator"],
  verdict: ["qa", "coordinator"],
  fix: ["coordinator", "builder"],
  triage: ["coordinator", "coordinator"],
  notice: ["coordinator", "owner"],
  escalate: ["coordinator", "owner"],
};
const BODIES: Record<MessageType, unknown> = {
  task: {
    brief: "Build it",
    done_when: ["a"],
    verify: ["pnpm test"],
    files: ["src/a.ts"],
    budget: { minutes: 30 },
  },
  report: {
    status: "done",
    pr: "https://example.com/pr/1",
    checks: [{ command: "pnpm test", result: "pass" }],
    evidence: [{ item: "a", evidence: "test a" }],
  },
  ask: { question: "Which name?", blocks: "naming", options: ["a", "b"], pick: "a" },
  answer: { answer: "Use a", basis: "D-001 says so", source: "decision" },
  review: { result: "cases", blocking: [kase], non_blocking: [] },
  verdict: { result: "cases", cases: [kase] },
  fix: { cases: [kase] },
  triage: { class: "flaky", evidence: "passes on rerun", action: "rerun once" },
  notice: { stopped: "loop", why: "budget spent", next_step: "raise the budget" },
  escalate: {
    trigger: "money",
    question: "Pay for the plan?",
    options: ["yes", "no"],
    recommendation: "no",
    waits: "MET-1",
  },
};
// One body that breaks the type's own rules.
const BAD_BODIES: Record<MessageType, unknown> = {
  task: { brief: "", done_when: ["a"], verify: [], files: [], budget: {} },
  report: { status: "maybe", pr: null, checks: [], evidence: [] },
  ask: { question: "Which?", blocks: "x", options: [], pick: 3 },
  answer: { answer: "x", basis: "y", source: "rumor" },
  review: { result: "pass", blocking: [kase], non_blocking: [] },
  verdict: { result: "cases", cases: [] },
  fix: { cases: [{ id: "c1" }] },
  triage: { class: "bug", evidence: "e", action: "a" },
  notice: { stopped: "loop", why: "", next_step: "n" },
  escalate: { trigger: "boredom", question: "q", options: [], recommendation: "r", waits: "w" },
};

function message(type: MessageType, body: unknown) {
  const [from, to] = ROUTES[type];
  return { id: "m1", type, from, to, issue: "MET-1", part: null, round: 0, reply_to: null, body };
}

for (const type of MESSAGE_TYPES) {
  test(`validateMessage accepts a valid ${type}`, () => {
    const result = validateMessage(message(type, BODIES[type]));
    assert.equal(result.ok, true, JSON.stringify(result));
  });
  test(`validateMessage rejects an invalid ${type}`, () => {
    const result = validateMessage(message(type, BAD_BODIES[type]));
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.errors.some((e) => e.startsWith("body")));
  });
}

test("validateMessage rejects a message between two agents", () => {
  const result = validateMessage({ ...message("ask", BODIES.ask), to: "reviewer" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.errors.some((e) => e.includes("coordinator")));
});

test("validateMessage rejects an agent that writes to the owner", () => {
  const result = validateMessage({ ...message("notice", BODIES.notice), from: "builder" });
  assert.equal(result.ok, false);
});

test("validateMessage rejects an unknown type and a non-object", () => {
  assert.equal(validateMessage({ ...message("ask", BODIES.ask), type: "chat" }).ok, false);
  assert.equal(validateMessage("hi").ok, false);
  assert.equal(validateMessage({ ...message("ask", BODIES.ask), round: -1 }).ok, false);
});
