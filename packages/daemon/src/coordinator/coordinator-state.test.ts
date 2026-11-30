// The coordinator's live state (MET-315): the pure derivation, the run kinds the loop's
// task ids name, and the publisher's change-only publication.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerEvent } from "@harnessd/shared";
import { createEventBus } from "../server/events.ts";
import {
  coordinatorRunOf,
  createCoordinatorStatePublisher,
  deriveCoordinatorState,
} from "./coordinator-state.ts";

test("waiting wins, carries the count and the first open question, and keeps the also line", () => {
  const state = deriveCoordinatorState({
    openQuestions: [{ id: "q-1" }, { id: "q-2" }],
    coordinatorRun: { kind: "grilling", issueKey: "MET-7" },
    chatRunning: true,
    polling: true,
  });
  assert.deepEqual(state, {
    state: "waiting",
    also: { state: "working", kind: "grilling", issueKey: "MET-7" },
    openCount: 2,
    firstQuestionId: "q-1",
  });
  // With nothing else under it, no also line.
  assert.deepEqual(
    deriveCoordinatorState({ openQuestions: [{ id: "q-9" }], chatRunning: false, polling: false }),
    {
      state: "waiting",
      openCount: 1,
      firstQuestionId: "q-9",
    },
  );
  // Chatting outranks polling in the also line.
  assert.deepEqual(
    deriveCoordinatorState({
      openQuestions: [{ id: "q-3" }],
      chatRunning: true,
      polling: true,
    }),
    { state: "waiting", also: { state: "chatting" }, openCount: 1, firstQuestionId: "q-3" },
  );
});

test("working, chatting, polling and idle follow in the winner order", () => {
  const base = { openQuestions: [], chatRunning: false, polling: false };
  assert.deepEqual(
    deriveCoordinatorState({ ...base, coordinatorRun: { kind: "planning", issueKey: "MET-8" } }),
    {
      state: "working",
      kind: "planning",
      issueKey: "MET-8",
      openCount: 0,
    },
  );
  assert.deepEqual(deriveCoordinatorState({ ...base, chatRunning: true }), {
    state: "chatting",
    openCount: 0,
  });
  assert.deepEqual(deriveCoordinatorState({ ...base, polling: true }), {
    state: "polling",
    openCount: 0,
  });
  assert.deepEqual(deriveCoordinatorState(base), { state: "idle", openCount: 0 });
});

test("a review decision run reads as deciding a review; a triage run as triaging", () => {
  assert.deepEqual(coordinatorRunOf("grill-MET-12-1"), { kind: "grilling", issueKey: "MET-12" });
  assert.deepEqual(coordinatorRunOf("plan-MET-12"), { kind: "planning", issueKey: "MET-12" });
  assert.deepEqual(coordinatorRunOf("plan-MET-12-retry"), { kind: "planning", issueKey: "MET-12" });
  assert.deepEqual(coordinatorRunOf("MET-30-review-decision-r2"), {
    kind: "deciding a review",
    issueKey: "MET-30",
  });
  assert.deepEqual(coordinatorRunOf("triage-MET-30-1a2b3c4"), {
    kind: "triaging",
    issueKey: "MET-30",
  });
  assert.deepEqual(coordinatorRunOf("triage-MET-30-run"), { kind: "triaging", issueKey: "MET-30" });
  // A reviewer run and a chat turn are not coordinator runs.
  assert.equal(coordinatorRunOf("MET-30-review-pr7"), undefined);
  assert.equal(coordinatorRunOf("coordinator-chat-<uuid>"), undefined);
});

test("the publisher publishes only on a change and answers GET with the latest", () => {
  const bus = createEventBus();
  const events: { type: string; data: unknown }[] = [];
  let signals = { openQuestions: [] as { id: string }[], chatRunning: false, polling: false };
  const publisher = createCoordinatorStatePublisher({
    bus,
    signals: () => signals,
  });
  const realPublish = bus.publish.bind(bus);
  (bus as unknown as { publish: (e: ServerEvent) => void }).publish = (event) => {
    events.push(event);
    realPublish(event);
  };
  publisher.refresh();
  publisher.refresh();
  assert.deepEqual(events, [{ type: "coordinator.state", data: { state: "idle", openCount: 0 } }]);
  assert.deepEqual(publisher.view(), { state: "idle", openCount: 0 });
  signals = { openQuestions: [{ id: "q-1" }], chatRunning: false, polling: false };
  publisher.refresh();
  assert.deepEqual(events.at(-1), {
    type: "coordinator.state",
    data: { state: "waiting", openCount: 1, firstQuestionId: "q-1" },
  });
});
