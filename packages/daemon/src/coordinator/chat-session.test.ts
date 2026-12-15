import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type ChatSession,
  type ChatSessionEvent,
  createClaudeChatSession,
  createCodexChatSession,
  createOpenCodeChatSession,
} from "./chat-session.ts";

const FIXTURE = join(import.meta.dirname, "../adapters/fixtures/fake-claude-stream.mjs");
const CODEX_FIXTURE = join(import.meta.dirname, "../adapters/fixtures/fake-codex-app-server.mjs");
const OPENCODE_FIXTURE = join(import.meta.dirname, "../adapters/fixtures/fake-opencode-serve.mjs");
const roots: string[] = [];
const liveSessions: ChatSession[] = [];

after(async () => {
  for (const session of liveSessions) await session.stop().catch(() => undefined);
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

interface Opened {
  session: ChatSession;
  events: ChatSessionEvent[];
  record: () => Promise<LiveRecord & { messages?: string[]; signals?: string[] }>;
  stop: () => Promise<void>;
}

async function open(
  mode: string,
  env: Record<string, string> = {},
  options: { stallMs?: number; turnBudgetMs?: number } = {},
): Promise<Opened> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-chat-session-"));
  roots.push(dir);
  const recordPath = join(dir, "record.json");
  const events: ChatSessionEvent[] = [];
  const session = createClaudeChatSession({
    worktree: dir,
    bin: process.execPath,
    args: [FIXTURE],
    env: {
      FAKE_CLAUDE_STREAM_MODE: mode,
      FAKE_CLAUDE_STREAM_RECORD: recordPath,
      FAKE_CLAUDE_STREAM_DELAY_MS: "20",
      ...env,
    },
    onEvent: (event) => events.push(event),
    log: () => undefined,
    killGraceMs: 100,
    interruptGraceMs: 100,
    ...options,
  });
  session.start();
  liveSessions.push(session);
  return {
    session,
    events,
    async record() {
      try {
        return JSON.parse(await readFile(recordPath, "utf8"));
      } catch {
        return { messages: [], signals: [], pid: 0 };
      }
    },
    stop: async () => {
      await session.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 3_000,
  what = "an event",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const results = (events: ChatSessionEvent[]) =>
  events.flatMap((event) => (event.result === undefined ? [] : [event.result]));

test("a live session starts once, keeps the process, and continues the same session", async () => {
  const opened = await open("echo");
  assert.equal(opened.session.live(), true);
  assert.equal(await opened.session.send("first"), true);
  const first = await waitFor(() => results(opened.events)[0]);
  assert.equal(first.status, "ok");
  assert.equal(first.finalText, "Reply: first");
  await waitFor(() => (opened.session.busy() ? undefined : true), 1_000, "the turn to settle");
  // The process is still alive between turns, not respawned.
  assert.equal(opened.session.live(), true);
  assert.equal(await opened.session.send("second"), true);
  const second = await waitFor(() => results(opened.events)[1]);
  assert.equal(second.finalText, "Reply: second");
  const record = await opened.record();
  assert.deepEqual(record.messages, ["first", "second"]);
  await opened.stop();
  // Stopping keeps the id for the next cold start.
  assert.equal(opened.session.sessionId(), "fake-live-1");
});

test("a turn does not end while a subagent call is open, and nothing signals the process", async () => {
  const opened = await open("two-subagents");
  await opened.session.send("run two agents");
  // The first agent hands back first; its tool_result and the turn result arrive while the
  // second Task call is still open (D-101).
  await waitFor(
    () =>
      opened.events.some(
        (event) =>
          event.event?.type === "tool" &&
          event.event.id === "task_1_1" &&
          event.event.status === "done",
      ),
    2_000,
    "the first subagent to settle",
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(results(opened.events).length, 0, "the turn waits for the second agent");
  assert.equal(opened.session.busy(), true);
  assert.equal(opened.session.live(), true, "the live process stays");
  await waitFor(() => results(opened.events)[0], 2_000, "the turn to end");
  assert.equal(results(opened.events)[0]?.finalText, "One agent is back; waiting for the other.");
  assert.equal(opened.session.live(), true);
  const record = await opened.record();
  assert.deepEqual(record.signals, [], "no process was signalled");
  await opened.stop();
});

test("a background task reports into the thread after the turn ends, in its own turn", async () => {
  const opened = await open("background");
  await opened.session.send("start a background agent");
  const turn = await waitFor(() => results(opened.events)[0]);
  assert.equal(turn.finalText, "Started; I will report when it finishes.");
  // The launch result settled the call, but the task keeps running; the notification ends it.
  const launch = opened.events.find(
    (event) =>
      event.event?.type === "tool" &&
      event.event.id === "task_1_bg" &&
      event.event.status === "done",
  );
  assert.ok(launch !== undefined, "the launch result arrived");
  assert.match((launch.event as { result?: string }).result ?? "", /bg-task-1/);
  assert.equal(opened.session.backgroundOpen(), true, "the launch result does not end the task");
  await waitFor(
    () => opened.events.find((event) => event.background === true),
    2_000,
    "a harness-started turn",
  );
  const background = await waitFor(() => results(opened.events)[1], 2_000, "the background turn");
  assert.equal(background.finalText, "The background agent finished.");
  assert.equal(opened.session.backgroundOpen(), false, "the task notification ended the task");
  await opened.stop();
});

test("a process that exits with a result pending settles the open call and ends the turn (R2)", async () => {
  const opened = await open("result-then-exit");
  await opened.session.send("run one agent");
  const result = await waitFor(() => results(opened.events)[0], 3_000, "the pending turn");
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "One agent is running.");
  const interrupted = opened.events.find(
    (event) =>
      event.event?.type === "tool" &&
      event.event.id === "task_1_open" &&
      event.event.status === "interrupted",
  );
  assert.ok(interrupted !== undefined, "the open subagent settled as interrupted");
  assert.equal(opened.session.busy(), false);
  assert.equal(opened.session.live(), false);
});

test("a quiet subagent is progress, not a stall: the turn goes on and the process is kept", async () => {
  const opened = await open(
    "quiet-subagent",
    { FAKE_CLAUDE_STREAM_QUIET_MS: "1200" },
    {
      stallMs: 300,
    },
  );
  // Wait for the fixture process to be up before starting the turn, so a slow CI startup
  // never races the short test stall window.
  const readyBy = Date.now() + 5_000;
  while ((await opened.record()).pid === 0) {
    if (Date.now() >= readyBy) throw new Error("timed out waiting for the fixture process");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await opened.session.send("wait for one agent");
  const progress = await waitFor(
    () => opened.events.find((event) => event.progress !== undefined)?.progress,
    5_000,
    "subagent progress",
  );
  assert.equal(progress.callId, "task_1_quiet");
  assert.equal(progress.tool, "Task");
  assert.ok(progress.elapsedMs >= 0);
  assert.ok(progress.idleMs >= 300);
  assert.equal(results(opened.events).length, 0, "the watchdog did not end the turn");
  assert.equal(opened.session.live(), true);
  const result = await waitFor(() => results(opened.events)[0], 5_000, "the turn to end");
  assert.equal(result.status, "ok");
  const record = await opened.record();
  assert.deepEqual(record.signals, []);
  await opened.stop();
});

test("a quiet turn with no open subagent still stalls and its process tree goes", async () => {
  const opened = await open("stall", { FAKE_CLAUDE_STREAM_SIGNAL: "ignore" }, { stallMs: 300 });
  // Wait for the fixture process to be up before starting the turn, so a slow CI startup
  // never makes the short test stall window fire before the fixture emits its init line.
  const readyBy = Date.now() + 5_000;
  while ((await opened.record()).pid === 0) {
    if (Date.now() >= readyBy) throw new Error("timed out waiting for the fixture process");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await opened.session.send("do something quiet");
  const result = await waitFor(() => results(opened.events)[0], 3_000, "the stalled turn");
  assert.equal(result.status, "error");
  assert.equal(result.reason, "stalled");
  assert.match(result.error ?? "", /stalled/);
  await waitFor(() => (opened.session.live() ? undefined : true), 2_000, "the tree to stop");
  assert.equal(opened.session.sessionId(), "fake-live-1");
  await opened.stop();
});

test("the harness compaction line is a compaction event, and the session stays live", async () => {
  const opened = await open("compact");
  await opened.session.send("hello");
  const compaction = await waitFor(
    () => opened.events.find((event) => event.compaction !== undefined)?.compaction,
    2_000,
    "a compaction",
  );
  assert.match(compaction.summary, /two issues are ready/);
  await waitFor(() => results(opened.events)[0], 2_000, "the turn to end");
  assert.equal(opened.session.live(), true);
  assert.equal(opened.session.busy(), false);
  await opened.stop();
});

interface LiveRecord {
  pid: number;
  argv?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  calls?: Array<{ method: string; params?: unknown }>;
  prompts?: Array<string | { text: string; duringTurn?: boolean; delivery?: string }>;
  steers?: string[];
  sessionRequests?: Array<{ id?: string }>;
  interrupts?: number;
  auth?: boolean[];
}

async function openCodex(
  mode: string,
  options: {
    resumeSessionId?: string;
    interruptGraceMs?: number;
    env?: Record<string, string>;
  } = {},
): Promise<Opened> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-codex-live-"));
  roots.push(dir);
  const recordPath = join(dir, "record.json");
  const source = join(dir, "codex-source");
  await mkdir(source, { recursive: true });
  const events: ChatSessionEvent[] = [];
  const session = createCodexChatSession({
    harness: "codex",
    worktree: dir,
    bin: process.execPath,
    args: [CODEX_FIXTURE],
    stateDir: join(dir, "codex-home"),
    env: {
      CODEX_HOME: source,
      FAKE_CODEX_MODE: mode,
      FAKE_CODEX_RECORD: recordPath,
      FAKE_CODEX_DELAY_MS: "20",
      FAKE_CODEX_TURN_MS: "400",
      ...options.env,
    },
    ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
    onEvent: (event) => events.push(event),
    log: () => undefined,
    killGraceMs: 100,
    interruptGraceMs: options.interruptGraceMs ?? 500,
  });
  session.start();
  liveSessions.push(session);
  return {
    session,
    events,
    async record() {
      try {
        return JSON.parse(await readFile(recordPath, "utf8")) as LiveRecord;
      } catch {
        return { pid: 0, argv: [], cwd: "", env: {} };
      }
    },
    stop: async () => {
      await session.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function openOpenCode(
  mode: string,
  options: {
    resumeSessionId?: string;
    interruptGraceMs?: number;
    stallMs?: number;
    env?: Record<string, string>;
  } = {},
): Promise<Opened> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-opencode-live-"));
  roots.push(dir);
  const recordPath = join(dir, "record.json");
  const events: ChatSessionEvent[] = [];
  const session = createOpenCodeChatSession({
    harness: "opencode",
    worktree: dir,
    bin: process.execPath,
    args: [OPENCODE_FIXTURE],
    env: {
      FAKE_OPENCODE_MODE: mode,
      FAKE_OPENCODE_RECORD: recordPath,
      FAKE_OPENCODE_SLOW_MS: "400",
      ...options.env,
    },
    ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
    ...(options.stallMs === undefined ? {} : { stallMs: options.stallMs }),
    onEvent: (event) => events.push(event),
    log: () => undefined,
    killGraceMs: 100,
    interruptGraceMs: options.interruptGraceMs ?? 1_000,
  });
  session.start();
  liveSessions.push(session);
  return {
    session,
    events,
    async record() {
      try {
        return JSON.parse(await readFile(recordPath, "utf8")) as LiveRecord;
      } catch {
        return { pid: 0, argv: [], cwd: "", env: {} };
      }
    },
    stop: async () => {
      await session.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a Codex live session steers a message and ends the turn on turn/completed (MET-1054)", async () => {
  const opened = await openCodex("slow");
  assert.equal(opened.session.steersWhileBusy(), true);
  assert.equal(await opened.session.send("first"), true);
  await waitFor(() => (opened.session.busy() ? true : undefined), 2_000, "the Codex turn");
  await waitFor(
    () => opened.events.find((event) => event.event?.type === "text_delta"),
    2_000,
    "the Codex delta",
  );
  assert.equal(await opened.session.send("second"), true);
  const result = await waitFor(() => results(opened.events)[0], 3_000, "the Codex result");
  assert.equal(result.status, "ok");
  assert.match(result.finalText ?? "", /Steered: second/);
  assert.equal(opened.session.live(), true, "turn/completed keeps the process");
  assert.ok(
    opened.events.some(
      (event) =>
        event.event?.type === "tool" &&
        event.event.kind === "subagent" &&
        event.event.name === "spawn_agent",
    ),
    "the collab agent item is a subagent row",
  );
  const record = await opened.record();
  assert.deepEqual(record.steers, ["second"]);
  assert.ok(record.calls?.some((call) => call.method === "turn/steer"));
  await opened.stop();
});

test("a Codex steer the app-server rejects answers false and keeps the turn (MET-1054 R1)", async () => {
  const opened = await openCodex("slow", { env: { FAKE_CODEX_REJECT_STEER: "1" } });
  assert.equal(await opened.session.send("first"), true);
  await waitFor(() => (opened.session.busy() ? true : undefined), 2_000, "the Codex turn");
  assert.equal(await opened.session.send("second"), false, "a rejected steer is not taken");
  const result = await waitFor(() => results(opened.events)[0], 3_000, "the Codex result");
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "Reply: first");
  const record = await opened.record();
  assert.deepEqual(record.steers, []);
  assert.ok(record.calls?.some((call) => call.method === "turn/steer"));
  await opened.stop();
});

test("a Codex interrupt ends the turn with turn/interrupt and keeps the process (MET-1054)", async () => {
  const opened = await openCodex("interrupt");
  await opened.session.send("long turn");
  await waitFor(() => (opened.session.busy() ? true : undefined), 2_000, "the Codex turn");
  assert.equal(await opened.session.interrupt(), true);
  const result = await waitFor(() => results(opened.events)[0], 2_000, "the interrupted turn");
  assert.equal(result.status, "cancelled");
  assert.equal(opened.session.live(), true);
  const record = await opened.record();
  assert.equal(record.calls?.filter((call) => call.method === "turn/interrupt").length, 1);
  await opened.stop();
});

test("a Codex process that exits between turns resumes with thread/resume (MET-1054)", async () => {
  const first = await openCodex("exit-between-turns");
  await first.session.send("first");
  await waitFor(() => results(first.events)[0], 2_000, "the first turn");
  await waitFor(
    () => (first.session.live() ? undefined : true),
    2_000,
    "the Codex process to exit",
  );
  assert.equal(first.session.sessionId(), "thread-fake-1");
  const resumed = await openCodex("echo", { resumeSessionId: "thread-fake-1" });
  await resumed.session.send("second");
  const second = await waitFor(() => results(resumed.events)[0], 2_000, "the resumed turn");
  assert.equal(second.finalText, "Reply: second");
  const record = await resumed.record();
  assert.ok(record.calls?.some((call) => call.method === "thread/resume"));
  await resumed.stop();
});

test("a Codex compaction event is a compaction record and the session stays live (MET-1054)", async () => {
  const opened = await openCodex("compaction");
  await opened.session.send("hello");
  const compaction = await waitFor(
    () => opened.events.find((event) => event.compaction !== undefined)?.compaction,
    2_000,
    "a Codex compaction",
  );
  assert.match(compaction.summary, /Codex compacted/);
  await waitFor(() => results(opened.events)[0], 2_000, "the turn to end");
  assert.equal(opened.session.live(), true);
  await opened.stop();
});

test("an OpenCode live session ends a turn on session.idle and queues a message during it (MET-1054)", async () => {
  const opened = await openOpenCode("slow");
  assert.equal(opened.session.steersWhileBusy(), false);
  assert.equal(await opened.session.send("first"), true);
  await waitFor(() => (opened.session.busy() ? true : undefined), 2_000, "the OpenCode turn");
  assert.equal(await opened.session.send("second"), true);
  const result = await waitFor(() => results(opened.events)[0], 3_000, "the OpenCode result");
  assert.equal(result.status, "ok");
  assert.match(result.finalText ?? "", /Queued: second/);
  assert.equal(opened.session.live(), true, "session.idle keeps the server");
  assert.ok(
    opened.events.some((event) => event.event?.type === "tool" && event.event.kind === "subagent"),
    "the task call is a live subagent row",
  );
  const record = await opened.record();
  assert.deepEqual(
    record.prompts?.map((prompt) => (typeof prompt === "string" ? prompt : prompt.text)),
    ["first", "second"],
  );
  assert.equal(
    typeof record.prompts?.[1] === "string" ? undefined : record.prompts?.[1]?.delivery,
    "queue",
    "the message during the turn asks the prompt route to queue",
  );
  assert.equal(
    typeof record.prompts?.[0] === "string" ? undefined : record.prompts?.[0]?.delivery,
    undefined,
    "the turn's first prompt uses the route's default start",
  );
  const tools = opened.events.flatMap((event) =>
    event.event?.type === "tool" ? [event.event] : [],
  );
  const running = tools.find((event) => event.id === "task-1" && event.status === "running");
  const done = tools.find((event) => event.id === "task-1" && event.status === "done");
  assert.ok(running !== undefined, "the task call started");
  assert.ok(done !== undefined, "the task call completed");
  assert.deepEqual(done.input, running.input);
  assert.deepEqual(done.input, { description: "Look around" });
  assert.equal(done.kind, running.kind);
  assert.equal(done.label, running.label);
  const failRunning = tools.find((event) => event.id === "fail-1" && event.status === "running");
  assert.ok(failRunning !== undefined, "the failing call started");
  const failed = tools.find((event) => event.id === "fail-1" && event.status === "error");
  assert.ok(failed !== undefined, "the failed call is recorded");
  assert.deepEqual(failed.input, failRunning.input);
  assert.deepEqual(failed.input, { command: "exit 1" });
  assert.equal(failed.kind, failRunning.kind);
  assert.equal(failed.kind, "run");
  assert.equal(failed.label, failRunning.label);
  assert.equal(failed.label, "Ran exit 1");
  assert.equal(failed.result, "exited 1");
  await opened.stop();
});

test("an OpenCode interrupt whose idle arrives before the HTTP answer keeps the server (MET-1054 R2)", async () => {
  const opened = await openOpenCode("interrupt");
  await opened.session.send("long turn");
  await waitFor(() => (opened.session.busy() ? true : undefined), 2_000, "the OpenCode turn");
  // The fixture emits execution.interrupted and session.idle before it answers the POST.
  assert.equal(await opened.session.interrupt(), true);
  const result = await waitFor(() => results(opened.events)[0], 2_000, "the interrupted turn");
  assert.equal(result.status, "cancelled");
  assert.equal(opened.session.live(), true, "the serve process stays alive");
  const record = await opened.record();
  assert.equal(record.interrupts, 1);
  await opened.stop();
});

test("an OpenCode prompt sent as soon as ready resolves still sees immediate events (MET-1054 R3)", async () => {
  const opened = await openOpenCode("immediate", { stallMs: 300 });
  assert.equal(await opened.session.send("fast"), true);
  const result = await waitFor(() => results(opened.events)[0], 1_000, "the immediate turn");
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "Reply: fast");
  assert.equal(opened.session.busy(), false);
  assert.equal(opened.session.live(), true);
  await opened.stop();
});

test("an OpenCode server that exits between turns resumes with the stored session (MET-1054)", async () => {
  const first = await openOpenCode("exit-between-turns");
  await first.session.send("first");
  await waitFor(() => results(first.events)[0], 2_000, "the first turn");
  await waitFor(
    () => (first.session.live() ? undefined : true),
    2_000,
    "the OpenCode server to exit",
  );
  assert.equal(first.session.sessionId(), "ses_fake_1");
  const resumed = await openOpenCode("echo", { resumeSessionId: "ses_fake_1" });
  await resumed.session.send("second");
  const second = await waitFor(() => results(resumed.events)[0], 2_000, "the resumed turn");
  assert.equal(second.finalText, "Reply: second");
  const record = await resumed.record();
  assert.deepEqual(record.sessionRequests?.[0], { id: "ses_fake_1" });
  await resumed.stop();
});

test("an OpenCode compaction event is a compaction record and the server stays live (MET-1054)", async () => {
  const opened = await openOpenCode("compaction");
  await opened.session.send("hello");
  const compaction = await waitFor(
    () => opened.events.find((event) => event.compaction !== undefined)?.compaction,
    2_000,
    "an OpenCode compaction",
  );
  assert.match(compaction.summary, /OpenCode compacted/);
  await waitFor(() => results(opened.events)[0], 2_000, "the turn to end");
  assert.equal(opened.session.live(), true);
  await opened.stop();
});
