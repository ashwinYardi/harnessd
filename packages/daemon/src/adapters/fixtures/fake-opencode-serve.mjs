#!/usr/bin/env node
import { writeFileSync } from "node:fs";
// Stand-in for one thread's live `opencode serve` (D-101, MET-1054). It serves the v2 API the
// daemon uses: POST /api/session, POST /api/session/:id/prompt, POST
// /api/session/:id/interrupt and the GET /api/event stream. A turn ends on session.idle.
//
// FAKE_OPENCODE_MODE:
//   echo (default)       one turn per prompt; the server stays between turns.
//   slow                 the first turn waits, so a prompt sent during it is queued.
//   interrupt            the interrupt route ends the turn and keeps the server.
//   exit-between-turns   the server exits after the first idle; the next start resumes.
//   compaction           a session.compaction.ended event arrives before idle.
//   immediate            execution, text and session.idle fire right after the prompt.
// FAKE_OPENCODE_RECORD: a JSON file with argv, env, prompts, sessionRequests, interrupts.
// FAKE_OPENCODE_SLOW_MS: how long a slow turn waits (default 600).
import { createServer } from "node:http";

const mode = process.env.FAKE_OPENCODE_MODE ?? "echo";
const recordPath = process.env.FAKE_OPENCODE_RECORD;
const slowMs = Number(process.env.FAKE_OPENCODE_SLOW_MS ?? "600");
const password = process.env.OPENCODE_PASSWORD;
const record = {
  pid: process.pid,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    OPENCODE_DISABLE_AUTOUPDATE: process.env.OPENCODE_DISABLE_AUTOUPDATE,
    OPENCODE_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT,
    PWD: process.env.PWD,
  },
  prompts: [],
  sessionRequests: [],
  interrupts: 0,
  auth: [],
};

function save() {
  if (recordPath !== undefined) writeFileSync(recordPath, JSON.stringify(record));
}

save();

let sessionId = "ses_fake_1";
let turnSeq = 0;
let active;
let finishedTurns = 0;
let eventSeq = 0;
const clients = new Set();
const queued = [];

function sendEvent(client, type, data) {
  const frame = {
    id: `evt-${++eventSeq}`,
    type,
    created: Date.now(),
    data: { sessionID: sessionId, ...data },
  };
  client.write(`event: ${type}\ndata: ${JSON.stringify(frame)}\n\n`);
}

function emit(type, data = {}) {
  for (const client of clients) sendEvent(client, type, data);
}

function reply(text, extra = "") {
  const body = `Reply: ${text}${extra}`;
  emit("session.execution.started");
  emit("session.text.started", { assistantMessageID: `msg-${turnSeq}`, ordinal: 0 });
  emit("session.text.delta", {
    assistantMessageID: `msg-${turnSeq}`,
    ordinal: 0,
    delta: body,
  });
  emit("session.text.ended", {
    assistantMessageID: `msg-${turnSeq}`,
    ordinal: 0,
    text: body,
  });
  emit("session.tool.input.started", {
    assistantMessageID: `msg-${turnSeq}`,
    id: `task-${turnSeq}`,
    name: "task",
  });
  emit("session.tool.called", {
    assistantMessageID: `msg-${turnSeq}`,
    id: `task-${turnSeq}`,
    input: { description: "Look around" },
    executed: true,
  });
  emit("session.tool.success", {
    assistantMessageID: `msg-${turnSeq}`,
    id: `task-${turnSeq}`,
    content: [{ type: "text", text: "done" }],
    executed: true,
  });
  emit("session.tool.input.started", {
    assistantMessageID: `msg-${turnSeq}`,
    id: `fail-${turnSeq}`,
    name: "bash",
  });
  emit("session.tool.called", {
    assistantMessageID: `msg-${turnSeq}`,
    id: `fail-${turnSeq}`,
    input: { command: "exit 1" },
    executed: true,
  });
  emit("session.tool.failed", {
    assistantMessageID: `msg-${turnSeq}`,
    id: `fail-${turnSeq}`,
    error: { message: "exited 1" },
    executed: true,
  });
  emit("session.usage.updated", {
    tokens: { input: 9, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.001,
  });
  if (mode === "compaction") {
    emit("session.compaction.ended", {
      reason: "auto",
      text: "OpenCode compacted this thread's session.",
    });
  }
  emit("session.execution.succeeded");
  emit("session.idle");
}

function finishTurn() {
  if (active === undefined) return;
  const turn = active;
  active = undefined;
  const extra = queued.length === 0 ? "" : `\nQueued: ${queued.join(" ")}`;
  queued.length = 0;
  reply(turn.text, extra);
  finishedTurns += 1;
  if (mode === "exit-between-turns" && finishedTurns === 1) {
    setTimeout(() => {
      server.close();
      process.exit(0);
    }, 20);
  }
}

function startTurn(text) {
  turnSeq += 1;
  active = { id: `turn-${turnSeq}`, text };
  if (mode === "slow" || mode === "interrupt") {
    active.timer = setTimeout(finishTurn, slowMs);
    return;
  }
  if (mode === "immediate") {
    finishTurn();
    return;
  }
  setTimeout(finishTurn, 20);
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function body(request) {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  if (raw === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function authorized(request) {
  const header = request.headers.authorization;
  record.auth.push(typeof header === "string" ? header.startsWith("Basic ") : false);
  save();
  if (password === undefined) return true;
  const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  return header === expected;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (!authorized(request)) {
    json(response, 401, { _tag: "UnauthorizedError", message: "Authentication required" });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/event") {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    response.write("retry: 1000\n\n");
    clients.add(response);
    request.on("close", () => clients.delete(response));
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/session") {
    const input = await body(request);
    record.sessionRequests.push(input);
    save();
    if (typeof input.id === "string") sessionId = input.id;
    json(response, 200, { data: { id: sessionId } });
    return;
  }
  const prompt = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
  if (request.method === "POST" && prompt !== null) {
    const input = await body(request);
    const text = typeof input.text === "string" ? input.text : "";
    record.prompts.push({
      text,
      duringTurn: active !== undefined,
      ...(typeof input.delivery === "string" ? { delivery: input.delivery } : {}),
    });
    save();
    json(response, 200, {
      data: {
        id: `msg-user-${record.prompts.length}`,
        sessionID: sessionId,
        type: "user",
      },
    });
    if (active === undefined) startTurn(text);
    else queued.push(text);
    return;
  }
  const interrupt = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname);
  if (request.method === "POST" && interrupt !== null) {
    record.interrupts += 1;
    save();
    if (active !== undefined) clearTimeout(active.timer);
    active = undefined;
    emit("session.execution.interrupted", { reason: "user" });
    emit("session.idle");
    // The events reach the daemon before the HTTP answer, as on a busy server.
    setTimeout(() => json(response, 200, { data: { interrupted: true } }), 30);
    return;
  }
  json(response, 404, { _tag: "NotFoundError", message: "not found" });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  process.stdout.write(`server listening on http://127.0.0.1:${port}\n`);
});

process.on("SIGTERM", () => {
  server.close();
  process.exit(0);
});
process.on("SIGINT", () => {
  server.close();
  process.exit(0);
});
process.stdin.on("end", () => {
  server.close();
  process.exit(0);
});
process.stdin.resume();
