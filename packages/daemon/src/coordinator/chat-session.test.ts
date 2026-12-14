import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type ChatSession,
  type ChatSessionEvent,
  createClaudeChatSession,
} from "./chat-session.ts";

const FIXTURE = join(import.meta.dirname, "../adapters/fixtures/fake-claude-stream.mjs");
const roots: string[] = [];

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

interface Opened {
  session: ChatSession;
  events: ChatSessionEvent[];
  record: () => Promise<{ messages: string[]; signals: string[]; pid: number }>;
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
  assert.equal(opened.session.send("first"), true);
  const first = await waitFor(() => results(opened.events)[0]);
  assert.equal(first.status, "ok");
  assert.equal(first.finalText, "Reply: first");
  await waitFor(() => (opened.session.busy() ? undefined : true), 1_000, "the turn to settle");
  // The process is still alive between turns, not respawned.
  assert.equal(opened.session.live(), true);
  assert.equal(opened.session.send("second"), true);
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
  opened.session.send("run two agents");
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
  opened.session.send("start a background agent");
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
  opened.session.send("run one agent");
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
    { FAKE_CLAUDE_STREAM_QUIET_MS: "500" },
    {
      stallMs: 80,
    },
  );
  opened.session.send("wait for one agent");
  const progress = await waitFor(
    () => opened.events.find((event) => event.progress !== undefined)?.progress,
    2_000,
    "subagent progress",
  );
  assert.equal(progress.callId, "task_1_quiet");
  assert.equal(progress.tool, "Task");
  assert.ok(progress.elapsedMs >= 0);
  assert.ok(progress.idleMs >= 80);
  assert.equal(results(opened.events).length, 0, "the watchdog did not end the turn");
  assert.equal(opened.session.live(), true);
  const result = await waitFor(() => results(opened.events)[0], 2_000, "the turn to end");
  assert.equal(result.status, "ok");
  const record = await opened.record();
  assert.deepEqual(record.signals, []);
  await opened.stop();
});

test("a quiet turn with no open subagent still stalls and its process tree goes", async () => {
  const opened = await open("stall", { FAKE_CLAUDE_STREAM_SIGNAL: "ignore" }, { stallMs: 80 });
  opened.session.send("do something quiet");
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
  opened.session.send("hello");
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
