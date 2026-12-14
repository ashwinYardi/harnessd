import assert from "node:assert/strict";
import { test } from "node:test";
import { admitDemoMessage } from "./demo-chat.ts";

test("with no turn running, a message starts its own turn", () => {
  assert.deepEqual(admitDemoMessage(undefined, "main", "turn-2"), {
    kind: "start",
    turnId: "turn-2",
  });
});

test("QA C1: a follow-up sent while the thread's turn runs is steered, never refused", () => {
  // Send "QA activity check" in Main, then "QA follow-up while running" during its turn.
  const running = { threadId: "main", turnId: "turn-1" };
  assert.deepEqual(admitDemoMessage(running, "main", "turn-9"), {
    kind: "steered",
    turnId: "turn-1",
  });
});

test("a message for another thread during a turn is queued for its own next turn", () => {
  const running = { threadId: "main", turnId: "turn-1" };
  assert.deepEqual(admitDemoMessage(running, "topic-1", "turn-9"), {
    kind: "queued",
    turnId: "turn-9",
  });
});
