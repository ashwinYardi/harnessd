#!/usr/bin/env node
// Stand-in for a live `codex app-server` in the coordinator chat tests (D-101, MET-1054).
// It speaks newline-delimited JSON-RPC on stdin/stdout and keeps the process alive between
// turns. A turn ends with `turn/completed`, not with the process exiting.
//
// FAKE_CODEX_MODE:
//   echo (default)        one agent message, then turn/completed.
//   slow                   a turn held open long enough for a turn/steer.
//   interrupt              a turn held open until turn/interrupt; then turn/completed.
//   exit-between-turns     one turn, then the process exits so the next start must resume.
//   compaction             a thread/compacted notification inside the turn.
// FAKE_CODEX_RECORD: a file to write {pid, argv, env, calls, prompts, steers} into.
// FAKE_CODEX_REJECT_STEER: answer turn/steer with an error, as a just-ended turn does.
// FAKE_CODEX_DELAY_MS: delay before the scripted events (default 20).
// FAKE_CODEX_TURN_MS: how long slow/interrupt holds the turn (default 500).
import { writeFileSync } from "node:fs";

const mode = process.env.FAKE_CODEX_MODE ?? "echo";
const recordPath = process.env.FAKE_CODEX_RECORD;
const delayMs = Number(process.env.FAKE_CODEX_DELAY_MS ?? "20");
const turnMs = Number(process.env.FAKE_CODEX_TURN_MS ?? "500");
const threadId = process.env.FAKE_CODEX_THREAD ?? "thread-fake-1";
const record = {
  pid: process.pid,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: { CODEX_HOME: process.env.CODEX_HOME },
  calls: [],
  prompts: [],
  steers: [],
};

function save() {
  if (recordPath !== undefined) writeFileSync(recordPath, JSON.stringify(record));
}

save();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method, params) {
  send({ method, params });
}

function textOf(input) {
  if (!Array.isArray(input)) return "";
  return input
    .filter((part) => part !== null && typeof part === "object" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

let turnId = "";
let pendingTurn;
let turnCount = 0;

function started(id) {
  notify("turn/started", {
    threadId,
    turn: { id, status: "inProgress", items: [] },
  });
}

function completed(id, status, text) {
  if (text !== undefined) {
    notify("item/completed", {
      threadId,
      turnId: id,
      completedAtMs: Date.now(),
      item: {
        type: "commandExecution",
        id: `cmd-${id}`,
        command: "echo hi",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "hi",
        cwd: record.cwd,
      },
    });
    notify("item/completed", {
      threadId,
      turnId: id,
      completedAtMs: Date.now(),
      item: { type: "agentMessage", id: `msg-${id}`, text },
    });
  }
  notify("thread/tokenUsage/updated", {
    threadId,
    turnId: id,
    tokenUsage: {
      total: {
        inputTokens: 12,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 0,
        outputTokens: 8,
        reasoningOutputTokens: 0,
        totalTokens: 20,
      },
      last: { inputTokens: 12, cachedInputTokens: 2, outputTokens: 8, totalTokens: 20 },
    },
  });
  notify("turn/completed", {
    threadId,
    turn: { id, status, items: [] },
  });
  if (mode === "exit-between-turns" && turnCount === 1) {
    setTimeout(() => process.exit(0), delayMs);
  }
}

function beginTurn(text) {
  turnCount += 1;
  turnId = `turn-fake-${turnCount}`;
  record.prompts.push(text);
  save();
  started(turnId);
  notify("item/started", {
    threadId,
    turnId,
    item: {
      id: `agent-${turnId}`,
      type: "collabAgentToolCall",
      tool: "spawn_agent",
      prompt: "Look around",
      status: "inProgress",
      senderThreadId: threadId,
      receiverThreadIds: [],
      agentsStates: {},
    },
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: {
      id: `agent-${turnId}`,
      type: "collabAgentToolCall",
      tool: "spawn_agent",
      prompt: "Look around",
      status: "completed",
      senderThreadId: threadId,
      receiverThreadIds: [],
      agentsStates: {},
    },
  });
  if (mode === "compaction") {
    notify("thread/compacted", { threadId, turnId });
  }
  if (mode === "slow" || mode === "interrupt") {
    notify("item/agentMessage/delta", {
      threadId,
      turnId,
      itemId: `msg-${turnId}`,
      delta: "Working.",
    });
    pendingTurn = { id: turnId, text, timer: setTimeout(() => finishTurn(turnId, text), turnMs) };
    return;
  }
  setTimeout(() => completed(turnId, "completed", `Reply: ${text}`), delayMs);
}

function finishTurn(id, text) {
  if (pendingTurn?.id !== id) return;
  clearTimeout(pendingTurn.timer);
  const steered = record.steers.length === 0 ? "" : ` Steered: ${record.steers.join(" ")}`;
  pendingTurn = undefined;
  completed(id, "completed", `Reply: ${text}${steered}`);
}

function handle(message) {
  if (message.method === "initialize") {
    if (message.id !== undefined) {
      send({ id: message.id, result: { userAgent: "fake-codex-app-server" } });
    }
    return;
  }
  if (message.method === undefined) return;
  record.calls.push({ method: message.method, params: message.params });
  save();
  if (message.method === "thread/start") {
    send({
      id: message.id,
      result: { thread: { id: threadId, cwd: process.cwd(), model: "fake", status: "idle" } },
    });
    return;
  }
  if (message.method === "thread/resume") {
    send({
      id: message.id,
      result: {
        thread: {
          id: message.params?.threadId ?? threadId,
          cwd: process.cwd(),
          model: "fake",
          status: "idle",
        },
      },
    });
    return;
  }
  if (message.method === "turn/start") {
    send({
      id: message.id,
      result: { turn: { id: `turn-fake-${turnCount + 1}`, status: "inProgress", items: [] } },
    });
    beginTurn(textOf(message.params?.input));
    return;
  }
  if (message.method === "turn/steer") {
    if (process.env.FAKE_CODEX_REJECT_STEER === "1") {
      send({ id: message.id, error: { code: -32000, message: "no active turn" } });
      return;
    }
    const text = textOf(message.params?.input);
    record.steers.push(text);
    save();
    send({ id: message.id, result: { turnId: pendingTurn?.id ?? message.params?.expectedTurnId } });
    if (mode === "slow" || mode === "interrupt") {
      notify("item/agentMessage/delta", {
        threadId,
        turnId: pendingTurn?.id,
        itemId: `msg-steer-${record.steers.length}`,
        delta: `Steered: ${text}`,
      });
    }
    return;
  }
  if (message.method === "turn/interrupt") {
    send({ id: message.id, result: {} });
    const id = pendingTurn?.id ?? message.params?.turnId ?? turnId;
    if (pendingTurn !== undefined) clearTimeout(pendingTurn.timer);
    pendingTurn = undefined;
    completed(id, "interrupted");
    return;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (line === "") continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // A malformed line is ignored, as a real app server would report it as an error.
    }
  }
});
process.stdin.on("end", () => process.exit(0));
