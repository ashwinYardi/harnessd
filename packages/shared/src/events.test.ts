import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isDurable,
  isSnapshotEvent,
  SERVER_EVENT_DURABILITY,
  type ServerEvent,
  type ServerEventType,
} from "./events.ts";

test("the durability map marks log and job durable, and pause, board, agents and loop ephemeral", () => {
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
    // Reserved for chat (MET-49), whose deltas must replay.
    chat: "durable",
  });
});

test("isDurable names the replayable types", () => {
  const types = Object.keys(SERVER_EVENT_DURABILITY) as ServerEventType[];
  assert.deepEqual(types.filter(isDurable).sort(), ["chat", "job", "log"]);
});

test("isSnapshotEvent picks the four state channels and not the durable or control ones", () => {
  const types = Object.keys(SERVER_EVENT_DURABILITY) as ServerEventType[];
  assert.deepEqual(types.filter(isSnapshotEvent).sort(), ["agents", "board", "loop", "pause"]);
});

test("the reserved chat slot accepts a payload and is durable", () => {
  const chat: ServerEvent = { type: "chat", data: { sessionId: "s1", delta: "hi" } };
  assert.equal(chat.type, "chat");
  assert.equal(isDurable(chat.type), true);
});
