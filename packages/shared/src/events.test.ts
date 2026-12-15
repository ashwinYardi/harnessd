import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isDurable,
  isSnapshotEvent,
  SERVER_EVENT_DURABILITY,
  type ServerEvent,
  type ServerEventType,
} from "./events.ts";

test("the durability map marks log, job and stored chat items durable", () => {
  assert.deepEqual(SERVER_EVENT_DURABILITY, {
    pause: "ephemeral",
    board: "ephemeral",
    agents: "ephemeral",
    studio: "ephemeral",
    loop: "ephemeral",
    log: "durable",
    job: "durable",
    // Control frames the bus sends on subscribe: never numbered or replayed.
    "snapshot-required": "ephemeral",
    "caught-up": "ephemeral",
    // The chat's stored items replay; streamed text is state and is never stored.
    "coordinator.message": "durable",
    "coordinator.tool": "durable",
    "coordinator.turn": "durable",
    "coordinator.compaction": "durable",
    "coordinator.delta": "ephemeral",
    // D-083: a finished reasoning block replays; the running token totals are state.
    "coordinator.reasoning": "durable",
    "coordinator.usage": "ephemeral",
    // D-107: a quiet subagent's live progress is state, never stored.
    "coordinator.progress": "ephemeral",
    // The question and answer items are stored in the thread and replay (MET-315).
    "coordinator.question": "durable",
    "coordinator.answer": "durable",
    "coordinator.answer_progress": "durable",
    // A stop posted to the chat is stored in the thread and replays (D-095).
    "coordinator.notice": "durable",
    // The coordinator's live state is state: newest wins, never replayed.
    "coordinator.state": "ephemeral",
    "coordinator.threads": "ephemeral",
    // A Recheck's per-fact progress is state for the running press only (MET-399).
    recheck: "ephemeral",
    // The Project list after a live add is state: newest wins (MET-409).
    projects: "ephemeral",
  });
});

test("isDurable names the replayable types", () => {
  const types = Object.keys(SERVER_EVENT_DURABILITY) as ServerEventType[];
  assert.deepEqual(types.filter(isDurable).sort(), [
    "coordinator.answer",
    "coordinator.answer_progress",
    "coordinator.compaction",
    "coordinator.message",
    "coordinator.notice",
    "coordinator.question",
    "coordinator.reasoning",
    "coordinator.tool",
    "coordinator.turn",
    "job",
    "log",
  ]);
});

test("isSnapshotEvent picks the six state channels and not the durable or control ones", () => {
  const types = Object.keys(SERVER_EVENT_DURABILITY) as ServerEventType[];
  assert.deepEqual(types.filter(isSnapshotEvent).sort(), [
    "agents",
    "board",
    "coordinator.state",
    "loop",
    "pause",
    "studio",
  ]);
});

test("a coordinator delta is accepted and stays ephemeral", () => {
  const delta: ServerEvent = {
    type: "coordinator.delta",
    data: { turnId: "turn-1", text: "hi" },
  };
  assert.equal(delta.type, "coordinator.delta");
  assert.equal(isDurable(delta.type), false);
});

test("a coordinator notice is accepted and replays (D-095)", () => {
  const notice: ServerEvent = {
    type: "coordinator.notice",
    data: {
      seq: 4,
      v: 1,
      id: "notice-1",
      at: "2026-12-06T10:00:00.000Z",
      type: "notice",
      issueKey: "MET-1",
      issueId: "uuid-1",
      kind: "needs_input",
      reason: "QA failed twice",
      prLinks: [],
      nextStep: "Move it to Ready to retry",
    },
  };
  assert.equal(notice.type, "coordinator.notice");
  assert.equal(isDurable(notice.type), true);
});

test("a reasoning delta carries its kind and block id (D-083)", () => {
  const delta: ServerEvent = {
    type: "coordinator.delta",
    data: { turnId: "turn-1", text: "hm", kind: "reasoning", id: "think-1" },
  };
  assert.equal(delta.type, "coordinator.delta");
  assert.equal(isDurable(delta.type), false);
});

test("coordinator.usage is accepted, ephemeral and no snapshot channel (D-083)", () => {
  const usage: ServerEvent = {
    type: "coordinator.usage",
    data: { turnId: "turn-1", input: 120, output: 40 },
  };
  assert.equal(isDurable(usage.type), false);
  assert.equal(isSnapshotEvent(usage.type), false);
});

test("coordinator.progress carries a quiet subagent's live progress (D-107)", () => {
  const progress: ServerEvent = {
    type: "coordinator.progress",
    data: {
      turnId: "turn-1",
      callId: "call-1",
      tool: "Task",
      elapsedMs: 600_000,
      idleMs: 600_000,
    },
  };
  assert.equal(isDurable(progress.type), false);
  assert.equal(isSnapshotEvent(progress.type), false);
});

test("a question and an answer are accepted and replay (MET-315)", () => {
  const question: ServerEvent = {
    type: "coordinator.question",
    data: {
      seq: 3,
      v: 1,
      id: "q1",
      at: "2026-01-01T00:00:00.000Z",
      type: "question",
      issueKey: "MET-12",
      issueId: "issue-1",
      trigger: "money",
      question: "Buy the API key?",
      source: "grill",
      movedIssueIds: ["issue-1"],
    },
  };
  assert.equal(isDurable(question.type), true);
  const answer: ServerEvent = {
    type: "coordinator.answer",
    data: {
      seq: 4,
      v: 1,
      id: "a1",
      at: "2026-01-01T00:01:00.000Z",
      type: "answer",
      questionId: "q1",
      answer: "Yes",
      option: "Yes",
    },
  };
  assert.equal(isDurable(answer.type), true);
});

test("the coordinator state is accepted and stays ephemeral", () => {
  const state: ServerEvent = {
    type: "coordinator.state",
    data: {
      state: "waiting",
      also: { state: "polling" },
      openCount: 1,
      firstQuestionId: "q1",
    },
  };
  assert.equal(isDurable(state.type), false);
  assert.equal(isSnapshotEvent(state.type), true);
});

test("Studio delivers the latest snapshot without a replay ID", () => {
  const event: ServerEvent = {
    type: "studio",
    data: { at: "2026-11-30T10:00:00.000Z", lanes: [], merges: [] },
  };
  assert.equal(isSnapshotEvent(event.type), true);
  assert.equal(isDurable(event.type), false);
});

test("named thread payloads tag durable and ephemeral events", () => {
  const turn: ServerEvent = {
    type: "coordinator.turn",
    data: {
      seq: 1,
      v: 1,
      id: "turn-item",
      at: "2026-12-08T00:00:00.000Z",
      type: "turn",
      turnId: "turn",
      state: "started",
      threadId: "topic",
    },
  };
  const list: ServerEvent = {
    type: "coordinator.threads",
    data: {
      threadId: "topic",
      threads: [
        {
          id: "topic",
          name: "Release",
          createdAt: "2026-12-08T00:00:00.000Z",
          lastActivityAt: "2026-12-08T00:00:00.000Z",
          archivedAt: null,
        },
      ],
    },
  };
  assert.equal(turn.data.threadId, list.data.threadId);
  assert.equal(isDurable(turn.type), true);
  assert.equal(isDurable(list.type), false);
});
