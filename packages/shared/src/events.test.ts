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
  });
});

test("isDurable names the replayable types", () => {
  const types = Object.keys(SERVER_EVENT_DURABILITY) as ServerEventType[];
  assert.deepEqual(types.filter(isDurable).sort(), [
    "coordinator.compaction",
    "coordinator.message",
    "coordinator.tool",
    "coordinator.turn",
    "job",
    "log",
  ]);
});

test("isSnapshotEvent picks the four state channels and not the durable or control ones", () => {
  const types = Object.keys(SERVER_EVENT_DURABILITY) as ServerEventType[];
  assert.deepEqual(types.filter(isSnapshotEvent).sort(), ["agents", "board", "loop", "pause"]);
});

test("a coordinator delta is accepted and stays ephemeral", () => {
  const delta: ServerEvent = {
    type: "coordinator.delta",
    data: { turnId: "turn-1", text: "hi" },
  };
  assert.equal(delta.type, "coordinator.delta");
  assert.equal(isDurable(delta.type), false);
});
