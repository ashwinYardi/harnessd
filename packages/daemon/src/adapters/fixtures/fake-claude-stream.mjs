#!/usr/bin/env node
// Stand-in for a live `claude -p --input-format stream-json --output-format stream-json` run
// in the coordinator chat tests (D-101). It reads one user message per stdin line and writes
// stream-json lines, the way the harness does, and it stays alive for the next message.
//
// FAKE_CLAUDE_STREAM_MODE:
//   two-subagents (default)  two parallel Task calls; one tool_result and the turn result
//                            arrive before the other agent hands back.
//   background               a background Task outlives the turn result, then reports in a
//                            harness-started turn of its own.
//   quiet-subagent           one open Task call and no output; the stall watchdog must show
//                            progress and must not stop the turn.
//   stall                    no output and no open call; the stall watchdog must stop it.
//   compact                  a system compact_boundary line inside a turn.
//   echo                     one text reply per message.
// FAKE_CLAUDE_STREAM_RECORD: a file to write {pid, argv, signals} into. A signal handler
//   appends its name, so a test can prove the daemon did not signal the process.
// FAKE_CLAUDE_STREAM_DELAY_MS: delay between the scripted lines (default 40).
// FAKE_CLAUDE_STREAM_QUIET_MS: how long quiet-subagent waits before its result (default 800).
// FAKE_CLAUDE_STREAM_SESSION: the session id (default fake-live-1).
import { appendFileSync, writeFileSync } from "node:fs";

const mode = process.env.FAKE_CLAUDE_STREAM_MODE ?? "two-subagents";
const recordPath = process.env.FAKE_CLAUDE_STREAM_RECORD;
const delayMs = Number(process.env.FAKE_CLAUDE_STREAM_DELAY_MS ?? "40");
const quietMs = Number(process.env.FAKE_CLAUDE_STREAM_QUIET_MS ?? "800");
const sessionId = process.env.FAKE_CLAUDE_STREAM_SESSION ?? "fake-live-1";
const record = {
  pid: process.pid,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  messages: [],
  signals: [],
};

function save() {
  if (recordPath !== undefined) writeFileSync(recordPath, JSON.stringify(record));
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    record.signals.push(signal);
    save();
    if (process.env.FAKE_CLAUDE_STREAM_SIGNAL === "ignore") return;
    process.exit(0);
  });
}

save();

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function usage(input, output) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

function init() {
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "fake", tools: [] });
}

function text(message, body) {
  emit({
    type: "assistant",
    message: {
      id: message,
      role: "assistant",
      content: [{ type: "text", text: body }],
      usage: usage(3, 2),
    },
    session_id: sessionId,
  });
}

function task(message, calls) {
  emit({
    type: "assistant",
    message: {
      id: message,
      role: "assistant",
      content: calls.map((call) => ({
        type: "tool_use",
        id: call.id,
        name: call.name ?? "Task",
        input: {
          description: call.description ?? call.id,
          prompt: "Do the work.",
          subagent_type: "Explore",
          ...(call.background === true ? { run_in_background: true } : {}),
        },
      })),
      usage: usage(4, 3),
    },
    session_id: sessionId,
  });
}

function toolResult(id, body) {
  emit({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: body }],
    },
    session_id: sessionId,
  });
}

function result(body, isError = false) {
  emit({
    type: "result",
    subtype: isError ? "error_during_execution" : "success",
    is_error: isError,
    duration_ms: 10,
    result: body,
    session_id: sessionId,
    usage: usage(10, 8),
    num_turns: 1,
    total_cost_usd: 0.001,
  });
}

function later(fn, ms = delayMs) {
  setTimeout(fn, ms);
}

// After the scripted part of a message, the next one gets a plain reply.
let turns = 0;

function twoSubagents(turn) {
  init();
  text(`msg_${turn}_a`, "Starting two agents.");
  task(`msg_${turn}_b`, [{ id: `task_${turn}_1` }, { id: `task_${turn}_2` }]);
  later(() => {
    // The first agent hands back first.
    toolResult(`task_${turn}_1`, "Agent one is back.");
    result("One agent is back; waiting for the other.");
  });
  later(() => toolResult(`task_${turn}_2`, "Agent two is back."), delayMs * 3);
}

function background(turn) {
  init();
  text(`msg_${turn}_a`, "Starting a background agent.");
  task(`msg_${turn}_b`, [{ id: `task_${turn}_bg`, background: true }]);
  const taskId = `bg-task-${turn}`;
  later(() => {
    // Claude Code settles a background call at launch with a confirmation. The task keeps
    // running; only its task notification ends it.
    toolResult(`task_${turn}_bg`, `Background task launched. task_id=${taskId}`);
    result("Started; I will report when it finishes.");
  });
  later(() => {
    emit({
      type: "user",
      message: {
        role: "user",
        content:
          `<task-notification>\n<task-id>${taskId}</task-id>\n` +
          "<status>completed</status>\n" +
          "<summary>The background agent finished.</summary>\n</task-notification>",
      },
      session_id: sessionId,
    });
    text(`msg_${turn}_c`, "The background agent finished.");
    result("The background agent finished.");
  }, delayMs * 4);
}

function quietSubagent(turn) {
  init();
  text(`msg_${turn}_a`, "Waiting on one agent.");
  task(`msg_${turn}_b`, [{ id: `task_${turn}_quiet` }]);
  later(() => {
    toolResult(`task_${turn}_quiet`, "The agent finished.");
    text(`msg_${turn}_c`, "The agent finished.");
    result("The agent finished.");
  }, quietMs);
}

function stall(turn) {
  init();
  text(`msg_${turn}_a`, "Working on it.");
}

/** A result arrives while a foreground subagent is open, then the process exits (R2). */
function resultThenExit(turn) {
  init();
  text(`msg_${turn}_a`, "One agent is running.");
  task(`msg_${turn}_b`, [{ id: `task_${turn}_open` }]);
  later(() => result("One agent is running."));
  later(() => process.exit(0), delayMs * 3);
}

function compact(turn) {
  init();
  emit({
    type: "system",
    subtype: "compact_boundary",
    session_id: sessionId,
    summary: "The owner asked about the board; two issues are ready.",
  });
  text(`msg_${turn}_a`, "I compacted the session first.");
  result("I compacted the session first.");
}

function echo(turn, body) {
  init();
  text(`msg_${turn}_a`, `Reply: ${body}`);
  result(`Reply: ${body}`);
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
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const content = message?.message?.content;
    const body = Array.isArray(content)
      ? content
          .filter((part) => part?.type === "text" && typeof part.text === "string")
          .map((part) => part.text)
          .join("\n")
      : "";
    record.messages.push(body);
    save();
    turns += 1;
    if (mode === "two-subagents" && turns === 1) twoSubagents(turns);
    else if (mode === "background" && turns === 1) background(turns);
    else if (mode === "quiet-subagent" && turns === 1) quietSubagent(turns);
    else if (mode === "stall" && turns === 1) stall(turns);
    else if (mode === "result-then-exit" && turns === 1) resultThenExit(turns);
    else if (mode === "compact" && turns === 1) compact(turns);
    else echo(turns, body);
  }
});
process.stdin.on("end", () => {
  // The daemon closes stdin when it reaps a session.
  process.exit(0);
});
