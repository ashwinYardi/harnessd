import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type {
  AdapterEvent,
  AdapterRun,
  HarnessAdapter,
  HarnessId,
  RunResult,
  Task,
  TokenUsage,
} from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import { createEventBus, type EventBus } from "../server/events.ts";
import { HttpError } from "../server/router.ts";
import { CONTEXT_BUDGET, type CoordinatorChat, createCoordinatorChat } from "./chat.ts";
import { coordinatorThreadDir, openThreadStore } from "./chat-store.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function tempRoot(): Promise<{ home: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "harnessd-chat-"));
  roots.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  // Every chat test gets a real CLI bin.js, so the ctl shim can be written.
  await mkdir(join(home, "cli"), { recursive: true });
  await writeFile(join(home, "cli", "bin.js"), "#!/usr/bin/env node\n");
  return { home, repo };
}

function tokens(input = 0): TokenUsage {
  return { input, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/** A controllable adapter: the test pushes the events each turn sees. */
class FakeRun {
  readonly task: Task;
  readonly cwd: string;
  readonly runs: FakeRun[];
  events: AdapterEvent[] = [];
  waiters: Array<() => void> = [];
  closed = false;
  status: RunResult["status"] = "ok";
  finalText: string | undefined;
  sessionId: string | undefined;
  usage: TokenUsage = tokens();
  private resolveResult: (result: RunResult) => void = () => {};
  readonly result: Promise<RunResult>;

  constructor(task: Task, cwd: string, runs: FakeRun[]) {
    this.task = task;
    this.cwd = cwd;
    this.runs = runs;
    this.result = new Promise((resolve) => {
      this.resolveResult = resolve;
    });
  }

  push(event: AdapterEvent): void {
    this.events.push(event);
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  start(): void {
    this.push({
      type: "start",
      taskId: this.task.id,
      pid: 999_999,
      argv: [],
      cwd: this.cwd,
    });
  }

  tool(id: string, name: string, status: "running" | "done" = "running"): void {
    this.push({
      type: "tool",
      id,
      name,
      summary: `${name} call`,
      input: { command: `harnessd ctl ${name}` },
      status,
      ...(status === "done" ? { result: "ok" } : {}),
    });
  }

  finish(
    options: {
      status?: RunResult["status"];
      text?: string;
      sessionId?: string;
      usage?: TokenUsage;
      error?: string;
    } = {},
  ): void {
    if (this.closed) return;
    this.status = options.status ?? "ok";
    this.finalText = options.text;
    this.sessionId = options.sessionId;
    this.usage = options.usage ?? this.usage;
    const result: RunResult = {
      status: this.status,
      exitCode: 0,
      durationMs: 1,
      tokens: this.usage,
      ...(options.text === undefined ? {} : { finalText: options.text }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.error === undefined ? {} : { error: options.error }),
    };
    this.push({ type: "end", result });
    this.closed = true;
    this.wake();
    this.resolveResult(result);
  }

  cancel = async (): Promise<void> => {
    if (!this.closed) this.finish({ status: "cancelled" });
    await this.result;
  };

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  async *eventsOf(): AsyncGenerator<AdapterEvent> {
    let i = 0;
    for (;;) {
      const next = this.events[i];
      if (next !== undefined) {
        i += 1;
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  adapterRun(): AdapterRun {
    return { events: this.eventsOf(), result: this.result, cancel: this.cancel };
  }
}

function fakeAdapter(id: HarnessId = "claude-code") {
  const runs: FakeRun[] = [];
  const adapter: HarnessAdapter = {
    id,
    canResume: true,
    start(task, cwd) {
      const run = new FakeRun(task, cwd, runs);
      runs.push(run);
      return run.adapterRun();
    },
  };
  return { adapter, runs };
}

function config(
  harness: HarnessId = "claude-code",
  fallback?: HarnessId,
): ReturnType<typeof mergeLayers> {
  return mergeLayers([
    {
      scope: "workspace",
      dir: "/repo/.harnessd",
      settings: {},
      agents: {
        coordinator: {
          harness,
          model: "opus",
          label: "agents.coordinator",
          keyPrefix: "agents.coordinator",
          ...(fallback === undefined ? {} : { fallback_harness: fallback }),
        },
      },
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
}

interface Harness {
  chat: CoordinatorChat;
  fake: ReturnType<typeof fakeAdapter>;
  events: Array<{ type: string; data: unknown }>;
  bus: EventBus;
}

function makeChat(options: {
  home: string;
  repo: string;
  harness?: HarnessId;
  fallback?: HarnessId;
  adapters?: Partial<Record<HarnessId, HarnessAdapter>>;
  ready?: boolean;
}): Harness {
  const fake = fakeAdapter(options.harness ?? "claude-code");
  const bus = createEventBus({ instanceId: "test" });
  const events: Array<{ type: string; data: unknown }> = [];
  bus.subscribe(
    undefined,
    Object.assign(
      (event: { type: string; data: unknown }) => {
        events.push({ type: event.type, data: event.data });
        return true;
      },
      { onDrain: () => () => {}, close: () => {} },
    ),
  );
  const adapters = options.adapters ?? { [fake.adapter.id]: fake.adapter };
  const logs: string[] = [];
  const chat = createCoordinatorChat({
    repoDir: options.repo,
    globalDir: options.home,
    repoName: "harnessd",
    config: () => config(options.harness ?? "claude-code", options.fallback),
    adapters: () => adapters,
    bus,
    log: (line) => logs.push(line),
    ready: () => options.ready ?? true,
    cliBin: join(options.home, "cli", "bin.js"),
    nodePath: process.execPath,
    env: { HARNESSD_HOME: options.home, PATH: "/usr/bin" },
  });
  return { chat, fake, events, bus };
}

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 2_000,
  what = "a run",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function rejectsCode(task: Promise<unknown>, code: string): Promise<void> {
  try {
    await task;
    assert.fail(`expected ${code}`);
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    assert.equal(error.code, code);
  }
}

async function idle(chat: CoordinatorChat): Promise<void> {
  await waitFor(() => (chat.running() ? undefined : true), 3_000, "the turn to finish");
}

test("the first turn is cold, later turns resume the same session with only the user text", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const first = await h.chat.post({
    text: "  What is on the board?  ",
    idempotencyKey: "key-0001",
  });
  assert.equal(first.seq, 1);
  const run1 = await waitFor(() => h.fake.runs[0]);
  assert.equal(run1.task.chat, true);
  assert.equal(run1.task.model, "opus");
  assert.equal(run1.cwd, repo);
  assert.match(run1.task.prompt, /# Coordinator chat/);
  assert.match(run1.task.prompt, /Owner decision \(2026-11-28\)/);
  assert.match(run1.task.prompt, /## harnessd ctl/);
  assert.match(run1.task.prompt, /What is on the board\?/);
  assert.equal(run1.task.resumeSessionId, undefined);

  run1.start();
  run1.push({ type: "text_delta", text: "Let me look." });
  run1.tool("call-1", "ctl board");
  run1.tool("call-1", "ctl board", "done");
  run1.push({ type: "usage", tokens: tokens(10) });
  run1.finish({ text: "Three issues are ready.", sessionId: "session-1" });
  await idle(h.chat);

  const second = await h.chat.post({ text: "Move MET-1 to Ready.", idempotencyKey: "key-0002" });
  assert.equal(second.seq, 7);
  const run2 = await waitFor(() => h.fake.runs[1]);
  assert.equal(run2.task.resumeSessionId, "session-1");
  assert.equal(run2.task.prompt, "Move MET-1 to Ready.");
  run2.finish({ text: "Moved.", sessionId: "session-1" });
  await idle(h.chat);

  const history = await h.chat.history();
  const items = history.items;
  assert.deepEqual(
    items.map((item) => item.type),
    ["user", "turn", "tool", "tool", "assistant", "turn", "user", "assistant", "turn"],
  );
  assert.equal((items[0] as { text: string }).text, "What is on the board?");
  // The delta is ephemeral and never stored.
  assert.equal(
    h.events.some((event) => event.type === "coordinator.delta"),
    true,
  );
  assert.equal(
    items.some((item) => item.type === "assistant"),
    true,
  );
});

test("the history survives a reload from the harnessd home", async () => {
  const { home, repo } = await tempRoot();
  const first = makeChat({ home, repo });
  await first.chat.post({ text: "Remember this.", idempotencyKey: "key-reload" });
  const run = await waitFor(() => first.fake.runs[0]);
  run.finish({ text: "Remembered.", sessionId: "session-reload" });
  await idle(first.chat);

  const second = makeChat({ home, repo });
  const history = await second.chat.history();
  assert.equal(history.threadId.length > 0, true);
  assert.deepEqual(
    history.items.map((item) => item.type),
    ["user", "assistant", "turn"],
  );
  assert.equal((history.items[1] as { text: string }).text, "Remembered.");
});

test("a second POST while a turn runs answers 409 busy", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "First.", idempotencyKey: "key-busy-1" });
  const run = await waitFor(() => h.fake.runs[0]);
  await rejectsCode(h.chat.post({ text: "Second.", idempotencyKey: "key-busy-2" }), "busy");
  run.finish({ text: "First reply." });
  await idle(h.chat);
});

test("two POSTs in one tick with the same key share one turn and one run", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const first = h.chat.post({ text: "Same message.", idempotencyKey: "key-race-same" });
  const second = h.chat.post({ text: "Same message.", idempotencyKey: "key-race-same" });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.turnId, b.turnId);
  assert.deepEqual(a, b);
  const run = await waitFor(() => h.fake.runs[0]);
  assert.equal(h.fake.runs.length, 1, "exactly one harness spawn");
  const items = (await h.chat.history()).items;
  assert.equal(items.filter((item) => item.type === "user").length, 1);
  run.finish({ text: "One reply." });
  await idle(h.chat);
});

test("two POSTs in one tick with different keys give one 202 and one busy", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const first = h.chat.post({ text: "First.", idempotencyKey: "key-race-a" });
  const second = h.chat.post({ text: "Second.", idempotencyKey: "key-race-b" });
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.ok(b.status === "rejected" && b.reason instanceof HttpError);
  assert.equal(b.status === "rejected" ? (b.reason as HttpError).code : undefined, "busy");
  const run = await waitFor(() => h.fake.runs[0]);
  assert.equal(h.fake.runs.length, 1, "exactly one harness spawn");
  run.finish({ text: "First reply." });
  await idle(h.chat);
});

test("a message in setup answers 409 setup_incomplete", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo, ready: false });
  await rejectsCode(
    h.chat.post({ text: "Hello.", idempotencyKey: "key-setup" }),
    "setup_incomplete",
  );
});

test("a chat whose ctl shim cannot be written rejects before spawn or history", async () => {
  const { home, repo } = await tempRoot();
  const dir = coordinatorThreadDir({ home, repoDir: repo, repoName: "harnessd" });
  await mkdir(dir, { recursive: true });
  // A file where the shim folder belongs leaves the thread folder writable.
  await writeFile(join(dir, "bin"), "not a directory");
  const h = makeChat({ home, repo });
  try {
    await h.chat.post({ text: "Hello.", idempotencyKey: "key-shim" });
    assert.fail("expected ctl_unavailable");
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    assert.equal(error.code, "ctl_unavailable");
    assert.equal(error.status, 503);
    assert.match(error.message, /harnessd|bin/);
  }
  assert.equal(h.fake.runs.length, 0, "no harness spawn");
  assert.deepEqual((await h.chat.history()).items, [], "no history line");
});

test("a harness without a chat mode answers 409 harness_unsupported", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo, harness: "codex" });
  await rejectsCode(
    h.chat.post({ text: "Hello.", idempotencyKey: "key-codex" }),
    "harness_unsupported",
  );
});

test("no usable adapter answers 409 no_harness with a reason", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo, adapters: {} });
  await rejectsCode(h.chat.post({ text: "Hello.", idempotencyKey: "key-none" }), "no_harness");
});

test("stop before the turn starts is 409 not_started and settles running calls when it runs", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const accepted = await h.chat.post({ text: "Do it.", idempotencyKey: "key-stop" });
  const run = await waitFor(() => h.fake.runs[0]);
  await rejectsCode(h.chat.stop({ turnId: accepted.turnId }), "not_started");

  run.start();
  run.tool("call-stop", "ctl pause");
  await waitFor(() =>
    h.events.some((event) => (event.data as { type?: string }).type === "tool") ? true : undefined,
  );
  await h.chat.stop({ turnId: accepted.turnId });
  await idle(h.chat);
  const items = (await h.chat.history()).items;
  const tools = items.filter((item) => item.type === "tool");
  assert.deepEqual(
    tools.map((item) => (item as { status: string }).status),
    ["running", "interrupted"],
  );
  assert.equal(items.at(-1)?.type, "turn");
  assert.equal((items.at(-1) as { state: string }).state, "stopped");
  await rejectsCode(h.chat.stop({ turnId: accepted.turnId }), "not_running");
});

test("recover settles a turn a restarted daemon left open", async () => {
  const { home, repo } = await tempRoot();
  const store = openThreadStore({ home, repoDir: repo, repoName: "harnessd" });
  await store.load();
  await store.append({ type: "turn", turnId: "old-turn", state: "started" });
  await store.append({
    type: "tool",
    turnId: "old-turn",
    callId: "call-old",
    tool: "ctl board",
    args: {},
    status: "running",
  });

  const h = makeChat({ home, repo });
  await h.chat.recover();
  const items = (await h.chat.history()).items;
  assert.deepEqual(
    items.map((item) => [
      item.type,
      (item as { status?: string; state?: string }).status ?? (item as { state?: string }).state,
    ]),
    [
      ["turn", "started"],
      ["tool", "running"],
      ["tool", "interrupted"],
      ["turn", "failed"],
    ],
  );
  assert.equal((items.at(-1) as { error?: string }).error, "daemon restarted");
});

test("compaction writes one record and starts the next message cold with the summary", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "Old context.", idempotencyKey: "key-compact-1" });
  const first = await waitFor(() => h.fake.runs[0]);
  first.start();
  first.push({
    type: "usage",
    tokens: { input: CONTEXT_BUDGET + 1, output: 10, cacheRead: 0, cacheWrite: 0 },
    contextTokens: CONTEXT_BUDGET + 1,
  });
  first.finish({
    text: "The old reply.",
    sessionId: "session-old",
    usage: { input: CONTEXT_BUDGET, output: 10, cacheRead: 0, cacheWrite: 0 },
  });

  const summary = await waitFor(() => h.fake.runs[1], 3_000, "the summary turn");
  assert.equal(summary.task.resumeSessionId, "session-old");
  assert.match(summary.task.prompt, /open decisions/i);
  summary.finish({
    text: "Open decisions: none. Issues: MET-1. Owner prefers terse replies.",
    sessionId: "session-old",
  });
  await idle(h.chat);

  const after = (await h.chat.history()).items;
  const compaction = after.find((item) => item.type === "compaction");
  assert.ok(compaction);
  assert.equal((compaction as { replaces: [string, string] }).replaces.length, 2);
  assert.match((compaction as { summary: string }).summary, /Open decisions/);

  await h.chat.post({ text: "Fresh start.", idempotencyKey: "key-compact-2" });
  const next = await waitFor(() => h.fake.runs[2], 3_000, "the next turn");
  assert.equal(next.task.resumeSessionId, undefined);
  assert.match(next.task.prompt, /Open decisions: none/);
  assert.match(next.task.prompt, /Fresh start\./);
  next.finish({ text: "Done.", sessionId: "session-new" });
  await idle(h.chat);
});

test("the last usage event decides the budget, not the cumulative end total", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "A long turn.", idempotencyKey: "key-context-1" });
  const first = await waitFor(() => h.fake.runs[0]);
  first.start();
  // The production sequence: a per-call usage, then a final usage carrying the
  // cumulative accounting totals, then end.
  first.push({ type: "usage", tokens: tokens(80_000), contextTokens: 100_000 });
  first.push({ type: "usage", tokens: tokens(160_000), contextTokens: 100_000 });
  first.finish({
    text: "Done.",
    sessionId: "qa-context",
    usage: tokens(160_000),
  });
  await idle(h.chat);

  assert.equal(h.fake.runs.length, 1, "no summary run");
  const items = (await h.chat.history()).items;
  assert.equal(
    items.some((item) => item.type === "compaction"),
    false,
    "no compaction record",
  );

  await h.chat.post({ text: "Next.", idempotencyKey: "key-context-2" });
  const next = await waitFor(() => h.fake.runs[1]);
  assert.equal(next.task.resumeSessionId, "qa-context");
  next.finish({ text: "Again.", sessionId: "qa-context" });
  await idle(h.chat);
});

test("a harness switch starts cold from the last summary", async () => {
  const { home, repo } = await tempRoot();
  const claude = fakeAdapter("claude-code");
  const bus = createEventBus({ instanceId: "test" });
  const store = openThreadStore({ home, repoDir: repo, repoName: "harnessd" });
  const chat = createCoordinatorChat({
    repoDir: repo,
    globalDir: home,
    repoName: "harnessd",
    config: () => config("claude-code"),
    adapters: () => ({ "claude-code": claude.adapter }),
    bus,
    log: () => {},
    ready: () => true,
    cliBin: join(home, "cli", "bin.js"),
    nodePath: process.execPath,
    env: { HARNESSD_HOME: home },
    store,
  });
  // The first turn runs on Claude Code and leaves a summary.
  await chat.post({ text: "One.", idempotencyKey: "key-switch-1" });
  const first = await waitFor(() => claude.runs[0]);
  first.finish({ text: "One reply.", sessionId: "session-1" });
  await idle(chat);

  // The meta names another harness, as if the owner switched the coordinator's harness.
  await store.updateMeta({ harness: "codex" });
  await chat.post({ text: "Two.", idempotencyKey: "key-switch-2" });
  const second = await waitFor(() => claude.runs[1]);
  assert.equal(second.task.resumeSessionId, undefined);
  assert.match(second.task.prompt, /One reply\.|Owner: One\./);
  second.finish({ text: "Two reply.", sessionId: "session-2" });
  await idle(chat);
});
