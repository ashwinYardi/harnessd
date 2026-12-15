import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import type {
  AdapterEvent,
  AdapterRun,
  CoordinatorItem,
  CoordinatorNoticeItem,
  CoordinatorQuestionItem,
  HarnessAdapter,
  HarnessId,
  LinearConfig,
  RunResult,
  Task,
  TokenUsage,
} from "@harnessd/shared";
import { createClaudeCodeAdapter } from "../adapters/claude-code.ts";
import { mergeLayers } from "../config/merge.ts";
import { createEventBus, type EventBus } from "../server/events.ts";
import { HttpError } from "../server/router.ts";
import type { ChatSessionFactory } from "./chat.ts";
import {
  CONTEXT_BUDGET,
  type CoordinatorChat,
  createCoordinatorChat,
  HISTORY_SEGMENT_CAP,
  parseHistoryQuery,
  selectHistory,
  summaryFromItems,
} from "./chat.ts";
import { linearAdoptionNote } from "./chat-prompt.ts";
import {
  type ChatSession,
  type ChatSessionEvent,
  type ChatSessionOptions,
  createClaudeChatSession,
  createCodexChatSession,
  createOpenCodeChatSession,
} from "./chat-session.ts";
import { coordinatorThreadDir, openThreadStore } from "./chat-store.ts";

const FAKE_CLAUDE = join(import.meta.dirname, "../../test/fixtures/fake-claude.mjs");
const LIVE_FIXTURE = join(import.meta.dirname, "../adapters/fixtures/fake-claude-stream.mjs");
const CODEX_LIVE_FIXTURE = join(
  import.meta.dirname,
  "../adapters/fixtures/fake-codex-app-server.mjs",
);
const OPENCODE_LIVE_FIXTURE = join(
  import.meta.dirname,
  "../adapters/fixtures/fake-opencode-serve.mjs",
);
const CLAUDE_FIXTURES = join(import.meta.dirname, "../../test/fixtures/claude");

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

/** A live session a test drives (D-101): the owner and background turns are pushed by hand. */
class FakeSession implements ChatSession {
  readonly options: ChatSessionOptions;
  readonly sent: string[] = [];
  readonly emitted: ChatSessionEvent[] = [];
  stopped = 0;
  #live = true;
  #busy = false;
  #background = false;
  #last = Date.now();
  #id = "fake-live";

  constructor(options: ChatSessionOptions) {
    this.options = options;
  }

  live(): boolean {
    return this.#live;
  }

  steersWhileBusy(): boolean {
    return true;
  }

  sessionId(): string | undefined {
    return this.#id;
  }

  start(): void {
    this.#live = true;
  }

  async send(text: string): Promise<boolean> {
    if (!this.#live) return false;
    this.sent.push(text);
    this.#busy = true;
    this.#last = Date.now();
    return true;
  }

  async interrupt(): Promise<boolean> {
    this.emit({
      result: {
        status: "cancelled",
        exitCode: null,
        durationMs: 1,
        tokens: tokens(),
        sessionId: this.#id,
        error: "cancelled",
      },
    });
    return true;
  }

  async stop(): Promise<void> {
    this.stopped += 1;
    this.#live = false;
    this.#busy = false;
    this.#background = false;
  }

  busy(): boolean {
    return this.#busy;
  }

  backgroundOpen(): boolean {
    return this.#background;
  }

  backgroundSince(): number | undefined {
    return this.#background ? Date.now() : undefined;
  }

  lastActivity(): number {
    return this.#last;
  }

  emit(event: ChatSessionEvent): void {
    this.emitted.push(event);
    this.options.onEvent(event);
  }

  text(text: string): void {
    this.emit({ event: { type: "text", text } });
  }

  tool(
    id: string,
    name: string,
    kind: "subagent" | "other",
    status: "running" | "done",
    input: unknown = { description: "work" },
  ): void {
    this.emit({
      event: {
        type: "tool",
        id,
        name,
        summary: name,
        input,
        status,
        kind,
        ...(status === "done" ? { result: "ok" } : {}),
      },
    });
  }

  finish(text?: string): void {
    this.#busy = false;
    this.emit({
      result: {
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        tokens: tokens(10),
        sessionId: this.#id,
        ...(text === undefined ? {} : { finalText: text }),
      },
    });
  }

  beginBackground(): void {
    this.#busy = true;
    this.#background = true;
    this.emit({ background: true });
  }

  endBackground(): void {
    this.#background = false;
  }

  /** A background call starts while the owner turn runs; the task outlives the turn. */
  launchBackground(id: string): void {
    this.#background = true;
    this.tool(id, "Task", "subagent", "running", {
      description: "long job",
      run_in_background: true,
    });
  }

  /** Claude Code's launch confirmation settles the call; the task keeps running (R1). */
  settleLaunch(id: string): void {
    this.tool(id, "Task", "subagent", "done", {
      description: "long job",
      run_in_background: true,
    });
  }

  /** The task notification starts a harness-started turn and carries the report. */
  reportBackground(text: string): void {
    this.#busy = true;
    this.emit({ background: true });
    this.text(text);
    this.finish(text);
    this.#background = false;
  }
}

function fakeSessions(): { sessions: FakeSession[]; factory: ChatSessionFactory } {
  const sessions: FakeSession[] = [];
  const factory: ChatSessionFactory = (options) => {
    const session = new FakeSession(options);
    sessions.push(session);
    return session;
  };
  return { sessions, factory };
}

function config(
  harness: HarnessId = "claude-code",
  fallback?: HarnessId,
  fallbacks?: Array<{ harness: HarnessId; model?: string }>,
  linear?: () => LinearConfig | undefined,
): ReturnType<typeof mergeLayers> {
  const linearConfig = linear?.();
  return mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: linearConfig === undefined ? {} : { linear: linearConfig },
      agents: {
        coordinator: {
          harness,
          model: "opus",
          label: "agents.coordinator",
          keyPrefix: "agents.coordinator",
          ...(fallback === undefined ? {} : { fallback_harness: fallback }),
          ...(fallbacks === undefined ? {} : { fallbacks }),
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
  fallbacks?: Array<{ harness: HarnessId; model?: string }>;
  held?: (harness: HarnessId) => boolean;
  adapters?: Partial<Record<HarnessId, HarnessAdapter>>;
  ready?: boolean;
  path?: string;
  taskSource?: "linear" | "markdown";
  /** A Markdown Project with a Linear key connected still gets the adoption instructions. */
  linearKeyConnected?: () => boolean;
  /** The current merged [linear] mapping, for a mapping change between turns (R5). */
  linear?: () => LinearConfig | undefined;
  /** A Project chat: its folder and name (MET-407). */
  project?: { dir: string; name: string };
  /** The coordinator harness at each post, for a switch between turns. */
  harnessNow?: () => HarnessId;
  /** A live session factory; a test that drives live turns passes one (D-101). */
  session?: ChatSessionFactory | false;
  sessionIdleMs?: number;
  sessionStallMs?: number;
  sessionTurnMs?: number;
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
    ...(options.project === undefined
      ? {}
      : { projectDir: options.project.dir, project: options.project.name }),
    ...(options.taskSource === undefined
      ? {}
      : { taskSource: () => options.taskSource ?? "linear" }),
    ...(options.linearKeyConnected === undefined
      ? {}
      : { linearKeyConnected: options.linearKeyConnected }),
    config: () =>
      config(
        options.harnessNow?.() ?? options.harness ?? "claude-code",
        options.fallback,
        options.fallbacks,
        options.linear,
      ),
    ...(options.held === undefined ? {} : { held: options.held }),
    adapters: () => adapters,
    bus,
    log: (line) => logs.push(line),
    ready: () => options.ready ?? true,
    cliBin: join(options.home, "cli", "bin.js"),
    nodePath: process.execPath,
    // The adapter tests drive today's per-turn transport. A live test injects a session.
    session: options.session ?? false,
    ...(options.sessionIdleMs === undefined ? {} : { sessionIdleMs: options.sessionIdleMs }),
    ...(options.sessionStallMs === undefined ? {} : { sessionStallMs: options.sessionStallMs }),
    ...(options.sessionTurnMs === undefined ? {} : { sessionTurnMs: options.sessionTurnMs }),
    env: { HARNESSD_HOME: options.home, PATH: options.path ?? "/usr/bin" },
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

/** Polls an async fact until it is true (a history read, say). */
async function waitForAsync(
  read: () => Promise<boolean>,
  timeoutMs = 2_000,
  what = "a fact",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await read()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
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

test("a message during a turn is accepted and queued, then sent when the turn ends (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "First.", idempotencyKey: "key-busy-1" });
  const run = await waitFor(() => h.fake.runs[0]);
  const accepted = await h.chat.post({ text: "Second.", idempotencyKey: "key-busy-2" });
  assert.equal(accepted.delivery, "queued");
  run.finish({ text: "First reply.", sessionId: "session-busy" });
  const queuedRun = await waitFor(() => h.fake.runs[1]);
  assert.equal(queuedRun.task.prompt, "Second.");
  queuedRun.finish({ text: "Second reply." });
  await idle(h.chat);
  const users = (await h.chat.history()).items.filter((item) => item.type === "user");
  assert.deepEqual(
    users.map((item) => (item as { delivery?: string }).delivery),
    ["steered", "queued"],
  );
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

test("two POSTs in one tick with different keys start one turn and queue the other (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const first = h.chat.post({ text: "First.", idempotencyKey: "key-race-a" });
  const second = h.chat.post({ text: "Second.", idempotencyKey: "key-race-b" });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.delivery, "steered");
  assert.equal(b.delivery, "queued");
  const run = await waitFor(() => h.fake.runs[0]);
  assert.equal(h.fake.runs.length, 1, "exactly one harness spawn");
  run.finish({ text: "First reply.", sessionId: "session-race" });
  const queuedRun = await waitFor(() => h.fake.runs[1]);
  assert.equal(queuedRun.task.prompt, "Second.");
  queuedRun.finish({ text: "Second reply." });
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

test("linearConnected posts one notice and one survey turn; a busy chat gets only the notice", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const first = await h.chat.linearConnected();
  assert.equal(first.notice.type, "notice");
  assert.equal(first.notice.reason, "A Linear workspace was connected");
  assert.equal(first.notice.nextStep, "Read the proposal and confirm it in this chat");
  assert.ok(first.turn !== undefined);

  // The first survey turn is still running: the second connect appends no second turn.
  const second = await h.chat.linearConnected();
  assert.equal(second.turn, undefined);

  const run = await waitFor(() => h.fake.runs[0]);
  assert.match(run.task.prompt, /Run harnessd ctl linear survey/);
  run.finish({ text: "Here is the proposal." });
  await idle(h.chat);

  const history = await h.chat.history();
  assert.equal(history.items.filter((item) => item.type === "notice").length, 2);
  assert.equal(
    history.items.some(
      (item) => item.type === "assistant" && item.text === "Here is the proposal.",
    ),
    true,
  );
});

test("the adoption turn runs while the Project is in setup; a normal message still 409", async () => {
  const { home, repo } = await tempRoot();
  // The same false ready covers a fresh Project in setup and a loop blocked by linear.adopted:
  // neither has an active loop, and both must still let the owner get the proposal.
  const h = makeChat({ home, repo, ready: false });
  await rejectsCode(
    h.chat.post({ text: "Hello.", idempotencyKey: "key-setup-normal" }),
    "setup_incomplete",
  );
  const connected = await h.chat.linearConnected();
  assert.ok(connected.turn !== undefined);
  const run = await waitFor(() => h.fake.runs[0]);
  assert.match(run.task.prompt, /harnessd ctl linear survey/);
  run.finish({ text: "Proposal." });
  await idle(h.chat);

  const proposed = await h.chat.proposeLinear();
  assert.equal(typeof proposed.turnId, "string");
  const run2 = await waitFor(() => h.fake.runs[1]);
  run2.finish({ text: "Proposal again." });
  await idle(h.chat);

  // The owner's confirmation comes back as an adoption turn, still with no active loop.
  const confirmed = await h.chat.postAdoption('Owner answer to "Confirm this mapping?": Confirm');
  assert.equal(typeof confirmed.turnId, "string");
  const run3 = await waitFor(() => h.fake.runs[2]);
  assert.match(run3.task.prompt, /Owner answer to "Confirm this mapping\?": Confirm/);
  run3.finish({ text: "Adopted." });
  await idle(h.chat);
});

test("proposeLinear starts the survey turn and steers or queues a second one (MET-460, D-101)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const started = await h.chat.proposeLinear();
  assert.equal(typeof started.turnId, "string");
  const second = await h.chat.proposeLinear();
  assert.equal(second.delivery, "queued");
  const run = await waitFor(() => h.fake.runs[0]);
  assert.match(run.task.prompt, /A Linear workspace was connected/);
  run.finish({ text: "Proposed." });
  const secondRun = await waitFor(() => h.fake.runs[1]);
  assert.match(secondRun.task.prompt, /A Linear workspace was connected/);
  secondRun.finish({ text: "Proposed twice." });
  await idle(h.chat);
});

test("the base prompt names the active task source and drops Linear wording for markdown (MET-392)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo, taskSource: "markdown" });
  await h.chat.post({ text: "hello", idempotencyKey: "key-md-0001" });
  const run = await waitFor(() => h.fake.runs[0]);
  assert.match(run.task.prompt, /## Task source/);
  assert.match(run.task.prompt, /local markdown tasks/);
  assert.match(run.task.prompt, /\.harnessd\/tasks\/<key>\.md/);
  assert.match(run.task.prompt, /ctl move <key> --state Canceled/);
  const note = run.task.prompt.slice(
    run.task.prompt.indexOf("## Task source"),
    run.task.prompt.indexOf("## Repo docs"),
  );
  assert.doesNotMatch(note, /Linear/);

  const { home: home2, repo: repo2 } = await tempRoot();
  const linear = makeChat({ home: home2, repo: repo2, taskSource: "linear" });
  await linear.chat.post({ text: "hello", idempotencyKey: "key-ln-0001" });
  const run2 = await waitFor(() => linear.fake.runs[0]);
  assert.match(run2.task.prompt, /The task source is Linear/);

  // A Markdown Project that saved a Linear key still gets the proposal instructions.
  const { home: home3, repo: repo3 } = await tempRoot();
  const connected = makeChat({
    home: home3,
    repo: repo3,
    taskSource: "markdown",
    linearKeyConnected: () => true,
  });
  await connected.chat.post({ text: "hello", idempotencyKey: "key-md-0002" });
  const run3 = await waitFor(() => connected.fake.runs[0]);
  assert.match(run3.task.prompt, /## Linear workspace/);
  assert.match(run3.task.prompt, /harnessd ctl linear adopt/);
});

test("a resumed chat opened before the key gets the adoption instructions on the proposal turn (MET-460 R4)", async () => {
  const { home, repo } = await tempRoot();
  let connected = false;
  const h = makeChat({
    home,
    repo,
    taskSource: "markdown",
    linearKeyConnected: () => connected,
  });
  // Open the session before any Linear key: its base prompt has no adoption workflow.
  await h.chat.post({ text: "Hello.", idempotencyKey: "key-before-connect" });
  const first = await waitFor(() => h.fake.runs[0]);
  first.finish({ text: "Hello.", sessionId: "session-before" });
  await idle(h.chat);

  connected = true;
  const connectedTurn = await h.chat.linearConnected();
  assert.ok(connectedTurn.turn !== undefined);
  const run = await waitFor(() => h.fake.runs[1]);
  assert.equal(run.task.resumeSessionId, "session-before", "the turn resumes the open session");
  assert.match(run.task.prompt, /Run harnessd ctl linear survey/);
  assert.match(run.task.prompt, /question card/);
  assert.match(run.task.prompt, /final confirmation card/);
  assert.match(run.task.prompt, /harnessd ctl linear adopt --json/);
  run.finish({ text: "Here is the proposal.", sessionId: "session-before" });
  await idle(h.chat);
});

test("a mapping changed through ctl refreshes the resumed filing guidance (MET-460 R5)", async () => {
  const { home, repo } = await tempRoot();
  let mapping: LinearConfig | undefined;
  const h = makeChat({ home, repo, linear: () => mapping });
  await h.chat.post({ text: "Hello.", idempotencyKey: "key-map-before" });
  const first = await waitFor(() => h.fake.runs[0]);
  first.finish({ text: "Hello.", sessionId: "session-mapping" });
  await idle(h.chat);

  // The adopt route changes the mapping while this session stays open.
  mapping = {
    team_id: "OPS",
    adopted: true,
    adopted_at: "2026-12-06T10:00:00.000Z",
    states: { ready: "Todo" },
    title_pattern: "[New] Title",
    body_template: "## New body",
  };
  await h.chat.post({ text: "File the next issue.", idempotencyKey: "key-map-after" });
  const run = await waitFor(() => h.fake.runs[1]);
  assert.equal(run.task.resumeSessionId, "session-mapping", "the session is resumed");
  assert.match(run.task.prompt, /New issue titles follow: \[New\] Title/);
  assert.match(run.task.prompt, /New issue bodies follow this template:\n\n## New body/);
  run.finish({ text: "Filed it.", sessionId: "session-mapping" });
  await idle(h.chat);
});

test("linearAdoptionNote asks for a proposal before adoption and names the adopted pattern after (MET-460)", () => {
  const before = linearAdoptionNote({ team_id: "OPS" });
  assert.match(before, /harnessd ctl linear survey/);
  assert.match(before, /Needs input/);
  assert.match(before, /harnessd ctl linear adopt --json/);
  assert.match(before, /Never edit config\.toml by hand/);
  // R1: every proposal ends with a confirmation card, even an unambiguous one, so the
  // owner's yes runs in setup instead of being refused as an ordinary chat reply.
  assert.match(before, /final confirmation card/);
  assert.match(before, /Adopt this mapping\?/);
  assert.match(before, /--options "Confirm,Change,Not now"/);
  assert.match(before, /never ask for confirmation only in prose/i);

  const after = linearAdoptionNote({
    team_id: "OPS",
    project: "Atlas",
    milestone: "Beta",
    states: { ready: "Todo", needs_input: "Blocked" },
    area_labels: ["area:api"],
    title_pattern: "[Area] Title",
    body_template: "## Goal\n\n## Done when",
    adopted_at: "2026-12-06T10:00:00.000Z",
  });
  assert.match(after, /adopted the Linear workspace/);
  assert.match(after, /team OPS/);
  assert.match(after, /ready=Todo/);
  assert.match(after, /area labels area:api/);
  assert.match(after, /New issue titles follow: \[Area\] Title/);
  assert.match(after, /New issue bodies follow this template:\n\n## Goal/);
  assert.match(after, /File new issues through the task source/);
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

test("a Project chat's shim sits in <project>/coordinator/bin and exports HARNESSD_PROJECT (MET-407)", async () => {
  const { home, repo } = await tempRoot();
  const dir = join(home, "projects", "alpha");
  const h = makeChat({ home, repo, project: { dir, name: "alpha" } });
  await h.chat.post({ text: "Hello.", idempotencyKey: "key-project-shim" });
  const run = await waitFor(() => h.fake.runs[0]);
  const path = run.task.env?.PATH?.split(delimiter) ?? [];
  assert.equal(path[0], join(dir, "coordinator", "bin"));
  const shim = await readFile(join(dir, "coordinator", "bin", "harnessd"), "utf8");
  assert.equal(
    shim,
    `#!/bin/sh\nHARNESSD_PROJECT='alpha'\nexport HARNESSD_PROJECT\nexec '${process.execPath}' '${realpathSync(join(home, "cli", "bin.js"))}' "$@"\n`,
  );
  // The chat prompt names the Project in its ctl usage.
  assert.match(run.task.prompt, /This chat belongs to the Project `alpha`/);
  assert.match(run.task.prompt, /HARNESSD_PROJECT=alpha/);
  run.finish({ text: "Hi.", sessionId: "s-alpha" });
  await idle(h.chat);
});

test("a chat with no Project keeps the per-repo shim with no HARNESSD_PROJECT", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "Hello.", idempotencyKey: "key-legacy-shim" });
  const run = await waitFor(() => h.fake.runs[0]);
  const path = run.task.env?.PATH?.split(delimiter) ?? [];
  const shim = await readFile(join(path[0] ?? "", "harnessd"), "utf8");
  assert.doesNotMatch(shim, /HARNESSD_PROJECT/);
  assert.doesNotMatch(run.task.prompt, /This chat belongs to the Project/);
  run.finish({ text: "Hi.", sessionId: "s-legacy" });
  await idle(h.chat);
});

for (const harness of ["codex", "opencode"] as const) {
  test(`a ${harness} chat runs in the owner's checkout with the ctl shim first on PATH (D-077)`, async () => {
    const { home, repo } = await tempRoot();
    const h = makeChat({ home, repo, harness });
    await h.chat.post({ text: "Hello.", idempotencyKey: `key-${harness}` });
    const run = await waitFor(() => h.fake.runs[0]);
    // D-074: the owner's checkout, with no worktree and no sync.
    assert.equal(run.cwd, repo);
    assert.equal(run.task.chat, true);
    // D-077: a chat is never read-only; the adapter gives it the full toolset.
    assert.notEqual(run.task.readOnly, true);
    const path = run.task.env?.PATH?.split(delimiter) ?? [];
    assert.ok(path.length >= 2, "the shim folder goes before the inherited PATH");
    assert.ok(existsSync(join(path[0] ?? "", "harnessd")), "the harnessd shim is first on PATH");
    assert.equal(path.at(-1), "/usr/bin");
    run.finish({ text: "Hi.", sessionId: `${harness}-session` });
    await idle(h.chat);

    await h.chat.post({ text: "Again.", idempotencyKey: `key-${harness}-2` });
    const second = await waitFor(() => h.fake.runs[1]);
    assert.equal(second.task.resumeSessionId, `${harness}-session`);
    assert.equal(second.cwd, repo);
    second.finish({ text: "Hi again.", sessionId: `${harness}-session` });
    await idle(h.chat);
  });
}

test("a Claude Code chat turn that runs WebSearch and a subagent stores both calls (D-076)", async () => {
  const { home, repo } = await tempRoot();
  const scratch = await mkdtemp(join(tmpdir(), "harnessd-chat-claude-"));
  roots.push(scratch);
  const record = join(scratch, "record.json");
  const claude = createClaudeCodeAdapter({
    bin: FAKE_CLAUDE,
    permissionMode: "auto",
    env: {
      FAKE_CLAUDE_TRANSCRIPT: join(CLAUDE_FIXTURES, "chat-websearch-agent.jsonl"),
      FAKE_CLAUDE_RECORD: record,
    },
  });
  await mkdir(repo, { recursive: true });
  // The fake CLI is a node script, so node must be on the chat's PATH.
  const h = makeChat({
    home,
    repo,
    adapters: { "claude-code": claude },
    path: dirname(process.execPath),
  });
  await h.chat.post({ text: "Search the web and ask a subagent.", idempotencyKey: "key-tools" });
  let items = (await h.chat.history()).items;
  const deadline = Date.now() + 5_000;
  while (!items.some((item) => item.type === "turn" && item.state !== "started")) {
    assert.ok(Date.now() < deadline, "the turn ends");
    await new Promise((resolve) => setTimeout(resolve, 10));
    items = (await h.chat.history()).items;
  }
  const tools = items.filter((item) => item.type === "tool");
  assert.deepEqual(
    tools.map((item) => [item.tool, item.status]),
    [
      ["WebSearch", "running"],
      ["WebSearch", "done"],
      ["Agent", "running"],
      ["Agent", "done"],
    ],
  );
  const published = h.events.filter((event) => event.type === "coordinator.tool");
  assert.equal(published.length, 4, "each call is a coordinator.tool event");
  const turn = items.filter((item) => item.type === "turn").at(-1);
  assert.equal(turn?.type === "turn" ? turn.state : undefined, "ended");
  const reply = items.find((item) => item.type === "assistant");
  assert.equal(
    reply?.type === "assistant" ? reply.text : undefined,
    "The search and the subagent both answered.",
  );

  // The turn ran with the full toolset and the daemon's permission mode.
  const argv = (JSON.parse(await readFile(record, "utf8")) as { argv: string[] }).argv;
  for (const flag of ["--tools", "--disallowedTools", "--allowedTools"]) {
    assert.ok(!argv.includes(flag), `no tool limit: ${flag}`);
  }
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "auto");
});

test("a harness without a chat mode still answers 409 harness_unsupported", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo, harness: "cursor" });
  await rejectsCode(
    h.chat.post({ text: "Hello.", idempotencyKey: "key-cursor" }),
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
    // This test checks the per-turn cold-summary path, not the live session (D-101).
    session: false,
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

test("a reasoning block is a stored item and a delta with kind reasoning (D-083)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "Think first.", idempotencyKey: "key-reason-1" });
  const run = await waitFor(() => h.fake.runs[0]);
  run.start();
  run.push({ type: "reasoning_delta", id: "r1", text: "Let me " });
  run.push({ type: "reasoning_delta", id: "r1", text: "see." });
  run.push({ type: "reasoning", id: "r1", text: "Let me see.", headline: "Let me see." });
  run.push({
    type: "tool",
    id: "c1",
    name: "TodoWrite",
    summary: "plan",
    input: {},
    status: "running",
    kind: "todo",
    label: "Updated plan",
    todos: [{ text: "a", status: "in_progress" }],
    parentId: "parent-1",
  });
  run.push({ type: "text", text: "The answer." });
  run.finish({ text: "The answer.", sessionId: "session-r" });
  await idle(h.chat);

  const items = (await h.chat.history()).items;
  const reasoning = items.filter((item) => item.type === "reasoning");
  assert.equal(reasoning.length, 1);
  assert.equal((reasoning[0] as { text: string }).text, "Let me see.");
  assert.equal((reasoning[0] as { headline?: string }).headline, "Let me see.");
  const tool = items.find((item) => item.type === "tool");
  assert.deepEqual(
    {
      kind: (tool as { kind?: string }).kind,
      label: (tool as { label?: string }).label,
      todos: (tool as { todos?: unknown }).todos,
      parentId: (tool as { parentId?: string }).parentId,
    },
    {
      kind: "todo",
      label: "Updated plan",
      todos: [{ text: "a", status: "in_progress" }],
      parentId: "parent-1",
    },
  );
  const turnId = (items[0] as { turnId: string }).turnId;
  const deltas = h.events.filter((e) => e.type === "coordinator.delta").map((e) => e.data);
  assert.deepEqual(deltas, [
    { turnId, text: "Let me ", kind: "reasoning", id: "r1" },
    { turnId, text: "see.", kind: "reasoning", id: "r1" },
  ]);
  assert.equal(h.events.filter((e) => e.type === "coordinator.reasoning").length, 1);
  // The reply holds no reasoning.
  const reply = items.find((item) => item.type === "assistant") as { text: string };
  assert.equal(reply.text, "The answer.");
});

test("reasoning text never reaches a reply built from deltas or the fallback summary (D-083)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "Q?", idempotencyKey: "key-reason-2" });
  const run = await waitFor(() => h.fake.runs[0]);
  run.start();
  run.push({ type: "reasoning_delta", id: "r1", text: "SECRET THOUGHT" });
  run.push({ type: "reasoning", id: "r1", text: "SECRET THOUGHT" });
  run.push({ type: "text_delta", text: "Visible." });
  run.finish({ sessionId: "session-r2" });
  await idle(h.chat);

  const items = (await h.chat.history()).items;
  const reply = items.find((item) => item.type === "assistant") as { text: string };
  assert.equal(reply.text, "Visible.");
  const summary = summaryFromItems(items);
  assert.ok(!summary.includes("SECRET THOUGHT"));
  assert.match(summary, /Visible\./);
});

test("the fallback summary counts only user and assistant items (D-083)", () => {
  const base = { v: 1 as const, at: "2026-01-01T00:00:00.000Z", turnId: "t" };
  const items: CoordinatorItem[] = [
    { ...base, seq: 1, id: "u", type: "user", text: "first" },
    ...Array.from(
      { length: 30 },
      (_, i): CoordinatorItem => ({
        ...base,
        seq: i + 2,
        id: `r${i}`,
        type: "reasoning",
        text: "x",
      }),
    ),
    { ...base, seq: 40, id: "a", type: "assistant", text: "reply" },
  ];
  assert.equal(summaryFromItems(items), "Owner: first\nCoordinator: reply");
});

test("a usage event publishes coordinator.usage without cached tokens, and stores nothing (D-083)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  await h.chat.post({ text: "Count.", idempotencyKey: "key-usage-1" });
  const run = await waitFor(() => h.fake.runs[0]);
  run.start();
  run.push({
    type: "usage",
    tokens: { input: 120, output: 30, cacheRead: 9_000, cacheWrite: 500 },
  });
  run.finish({ text: "Done.", sessionId: "session-u" });
  await idle(h.chat);

  const usage = h.events.filter((e) => e.type === "coordinator.usage");
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0]?.data, {
    turnId: ((await h.chat.history()).items[0] as { turnId: string }).turnId,
    input: 120,
    output: 30,
  });
  const types = new Set((await h.chat.history()).items.map((item) => item.type));
  assert.equal(types.has("usage" as never), false);
});

test("an old thread file with no reasoning items still loads (D-083)", async () => {
  const { home, repo } = await tempRoot();
  const dir = coordinatorThreadDir({ home, repoDir: repo, repoName: "harnessd" });
  await mkdir(dir, { recursive: true });
  const at = "2026-01-01T00:00:00.000Z";
  const lines = [
    { seq: 1, v: 1, id: "u1", at, turnId: "t1", type: "user", text: "hi" },
    {
      seq: 2,
      v: 1,
      id: "c1",
      at,
      turnId: "t1",
      type: "tool",
      callId: "x",
      tool: "Read",
      args: {},
      status: "done",
    },
    { seq: 3, v: 1, id: "a1", at, turnId: "t1", type: "assistant", text: "hello" },
  ];
  await writeFile(join(dir, "thread.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const store = openThreadStore({ home, repoDir: repo, repoName: "harnessd" });
  await store.load();
  assert.deepEqual(
    store.items.map((item) => item.type),
    ["user", "tool", "assistant"],
  );
  assert.equal((store.items[1] as { kind?: string }).kind, undefined);
});

test("while the main harness is held the chat takes the first usable step of the fallback list, never the role order (D-085, D-074)", async () => {
  const { home, repo } = await tempRoot();
  const codex = fakeAdapter("codex");
  const held = (harness: HarnessId) => harness === "claude-code";
  // Step one has no adapter; step two runs the chat.
  const h = makeChat({
    home,
    repo,
    held,
    fallbacks: [{ harness: "opencode" }, { harness: "codex" }],
    adapters: { codex: codex.adapter },
  });
  await h.chat.post({ text: "Hello.", idempotencyKey: "key-list" });
  await waitFor(() => codex.runs[0]);
  // An empty list has no fallback: the chat is refused, though the role order has Codex.
  const none = makeChat({
    home,
    repo,
    held,
    fallbacks: [],
    adapters: { codex: codex.adapter },
  });
  await rejectsCode(none.chat.post({ text: "Hello.", idempotencyKey: "key-empty" }), "no_harness");
});

test("a topic owns its session and restarts from a fresh brief after archive", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const {
    threads: [main],
  } = await h.chat.threads();
  assert.ok(main);
  assert.equal(main.name, "Main");
  assert.equal((await h.chat.history()).threadId, main.id);
  await h.chat.post({ text: "Main transcript stays here.", idempotencyKey: "key-main-private" });
  const mainRun = await waitFor(() => h.fake.runs[0]);
  mainRun.finish({ text: "Main only.", sessionId: "main-session" });
  await idle(h.chat);
  await rejectsCode(h.chat.renameThread(main.id, "Other"), "main_thread");
  await rejectsCode(h.chat.archiveThread(main.id, true), "main_thread");
  await rejectsCode(h.chat.createThread(" ".repeat(3)), "invalid_body");
  await rejectsCode(h.chat.createThread("x".repeat(81)), "invalid_body");
  const topic = await h.chat.createThread();
  assert.equal(topic.name, "Thread 1");
  assert.equal((await h.chat.renameThread(topic.id, "  Release  ")).name, "Release");
  const message = {
    threadId: topic.id,
    text: "Review the release.",
    idempotencyKey: "key-thread-1",
  };
  await h.chat.post(message);
  await rejectsCode(h.chat.archiveThread(topic.id, true), "busy");
  const first = await waitFor(() => h.fake.runs[1]);
  assert.equal(first.task.resumeSessionId, undefined);
  assert.match(first.task.prompt, /Thread brief/);
  assert.doesNotMatch(first.task.prompt, /Main transcript stays here/);
  first.finish({ text: "Release reply", sessionId: "release-session" });
  await idle(h.chat);
  await h.chat.post({ ...message, idempotencyKey: "key-thread-resume" });
  const second = await waitFor(() => h.fake.runs[2]);
  assert.equal(second.task.resumeSessionId, "release-session");
  second.finish({ text: "Resumed", sessionId: "release-session" });
  await idle(h.chat);
  assert.ok((await h.chat.archiveThread(topic.id, true)).archivedAt);
  await rejectsCode(h.chat.post(message), "archived");
  assert.equal((await h.chat.renameThread(topic.id, "Archived release")).name, "Archived release");
  assert.ok((await h.chat.history(undefined, topic.id)).items.length > 0);
  assert.equal((await h.chat.archiveThread(topic.id, false)).archivedAt, null);
  await h.chat.post({ ...message, idempotencyKey: "key-thread-2" });
  const third = await waitFor(() => h.fake.runs[3]);
  assert.equal(third.task.resumeSessionId, undefined);
  assert.match(third.task.prompt, /Thread brief/);
  assert.doesNotMatch(third.task.prompt, /Release reply/);
  third.finish({ text: "Fresh reply" });
  await idle(h.chat);
  assert.ok(
    (await h.chat.history()).items.some(
      (item) => item.type === "user" && item.text === "Main transcript stays here.",
    ),
  );
  await h.chat.threads(); // Let the index activity writes finish before reopening it.
  const reopened = makeChat({ home, repo });
  await reopened.chat.recover();
  assert.deepEqual(
    (await reopened.chat.threads()).threads.map(({ id, name }) => [id, name]),
    [
      [main.id, "Main"],
      [topic.id, "Archived release"],
    ],
  );
  assert.ok(
    (await reopened.chat.history(undefined, topic.id)).items.some(
      (item) => item.type === "assistant" && item.text === "Fresh reply",
    ),
  );
  assert.ok(
    h.events.some(
      (event) =>
        event.type === "coordinator.message" &&
        (event.data as { threadId?: string }).threadId === topic.id,
    ),
  );
  assert.ok(h.events.some((event) => event.type === "coordinator.threads"));
});

// D-101: two threads run turns at once on their own live sessions.
test("two threads run turns at once and neither refuses the other (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory });
  const topic = await h.chat.createThread("Release");
  const topicMessage = await h.chat.post({
    threadId: topic.id,
    text: "Topic work.",
    idempotencyKey: "key-live-topic",
  });
  const mainMessage = await h.chat.post({
    text: "Main work.",
    idempotencyKey: "key-live-main",
  });
  assert.equal(topicMessage.delivery, "steered");
  assert.equal(mainMessage.delivery, "steered");
  // Both threads started a turn; neither answered 409 busy.
  const pair = await waitFor(
    () => {
      const topicSession = live.sessions.find((session) =>
        session.sent.some((text) => text.includes("Topic work.")),
      );
      const mainSession = live.sessions.find((session) =>
        session.sent.some((text) => text.includes("Main work.")),
      );
      return topicSession !== undefined && mainSession !== undefined
        ? { topicSession, mainSession }
        : undefined;
    },
    2_000,
    "both live sessions to take their turn",
  );
  const { topicSession, mainSession } = pair;
  assert.equal(topicSession.busy(), true);
  assert.equal(mainSession.busy(), true);
  // The turn ends on the harness result, and the process stays (D-101).
  topicSession.finish("Topic reply.");
  mainSession.finish("Main reply.");
  await waitForAsync(() => hasAssistant(h, topic.id, "Topic reply."), 2_000, "the topic reply");
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "assistant" && item.text === "Main reply.",
      ),
    2_000,
    "the Main reply",
  );
  await h.chat.threads();
  const topicItems = (await h.chat.history(undefined, topic.id)).items;
  const mainItems = (await h.chat.history()).items;
  assert.ok(topicItems.some((item) => item.type === "assistant" && item.text === "Topic reply."));
  assert.ok(mainItems.some((item) => item.type === "assistant" && item.text === "Main reply."));
  assert.equal(topicSession.live(), true, "the live process stays after the turn");
  assert.equal(mainSession.live(), true);
});

test("a message during a live turn is steered to the running process (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory });
  const first = await h.chat.post({ text: "Start.", idempotencyKey: "key-steer-1" });
  const session = await waitFor(() => live.sessions[0], 2_000, "the live session");
  const second = await h.chat.post({ text: "Also this.", idempotencyKey: "key-steer-2" });
  assert.equal(second.delivery, "steered");
  assert.equal(second.turnId, first.turnId, "the steer joins the running turn");
  assert.ok(session.sent.includes("Also this."), "the message reached the live stdin");
  const users = (await h.chat.history()).items.filter((item) => item.type === "user");
  assert.deepEqual(
    users.map((item) => (item as { delivery?: string }).delivery),
    ["steered", "steered"],
  );
  session.finish("Done.");
  await idle(h.chat);
});

test("a background task reports into the thread after the turn, as a background turn (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory });
  const topic = await h.chat.createThread("Background");
  await h.chat.post({
    threadId: topic.id,
    text: "Start a background agent.",
    idempotencyKey: "key-bg-1",
  });
  const session = await waitFor(() => live.sessions[0], 2_000, "the live session");
  session.finish("Started; I will report when it finishes.");
  await waitForAsync(
    () => hasAssistant(h, topic.id, "Started; I will report when it finishes."),
    2_000,
    "the owner turn",
  );
  // The harness starts a turn by itself after the owner turn ended.
  session.beginBackground();
  session.tool("bg-task", "Task", "subagent", "running", {
    description: "long job",
    run_in_background: true,
  });
  session.tool("bg-task", "Task", "subagent", "done", {
    description: "long job",
    run_in_background: true,
  });
  session.text("The background agent finished.");
  session.finish("The background agent finished.");
  session.endBackground();
  await waitForAsync(
    async () => {
      const items = (await h.chat.history(undefined, topic.id)).items;
      return items.some(
        (item) => item.type === "turn" && item.origin === "background" && item.state === "ended",
      );
    },
    2_000,
    "the background turn to end",
  );
  await waitFor(() => (session.backgroundOpen() ? undefined : true), 2_000, "background to close");
  const items = (await h.chat.history(undefined, topic.id)).items;
  const turns = items.filter((item) => item.type === "turn");
  assert.equal(turns.at(-1)?.state, "ended");
  assert.equal((turns.at(-1) as { origin?: string }).origin, "background");
  assert.ok(
    items.some(
      (item) => item.type === "tool" && item.callId === "bg-task" && item.status === "done",
    ),
  );
  // The durable event carries the thread id.
  assert.ok(
    h.events.some(
      (event) =>
        event.type === "coordinator.turn" &&
        (event.data as { origin?: string; threadId?: string }).origin === "background" &&
        (event.data as { threadId?: string }).threadId === topic.id,
    ),
  );
});

/** True when the thread has an assistant item with this text. */
async function hasAssistant(h: Harness, threadId: string, text: string): Promise<boolean> {
  const items = (await h.chat.history(undefined, threadId)).items;
  return items.some((item) => item.type === "assistant" && item.text === text);
}

test("the idle reap stops the live process and the next message resumes it (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory, sessionIdleMs: 30 });
  await h.chat.post({ text: "Hello.", idempotencyKey: "key-idle-1" });
  const first = await waitFor(() => live.sessions[0], 2_000, "the live session");
  first.finish("Hi.");
  await waitFor(() => (first.stopped > 0 ? true : undefined), 2_000, "the idle reap");
  assert.equal(first.live(), false);
  // The session id was kept, so the next turn starts cold with --resume.
  await h.chat.post({ text: "Again.", idempotencyKey: "key-idle-2" });
  const second = await waitFor(() => live.sessions[1], 2_000, "the resumed session");
  assert.equal(second.options.resumeSessionId, "fake-live");
  second.finish("Back.");
  await idle(h.chat);
});

test("an open background task blocks the idle reap until its notification (D-101, R1)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory, sessionIdleMs: 30 });
  await h.chat.post({ text: "Start.", idempotencyKey: "key-bg-idle-1" });
  const session = await waitFor(() => live.sessions[0], 2_000, "the live session");
  session.launchBackground("bg-idle");
  session.settleLaunch("bg-idle");
  session.finish("Started.");
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "assistant" && item.text === "Started.",
      ),
    2_000,
    "the owner turn",
  );
  // The launch result settled the call; the task is still open, so the idle reap waits.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(session.stopped, 0, "a background task blocks the idle reap");
  assert.equal(session.live(), true);
  session.reportBackground("Background done.");
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "turn" && item.origin === "background" && item.state === "ended",
      ),
    2_000,
    "the background report",
  );
  assert.ok(
    (await h.chat.history()).items.some(
      (item) => item.type === "assistant" && item.text === "Background done.",
    ),
  );
  // The report closed the task, so the idle reap may now stop the process.
  await waitFor(() => (session.stopped > 0 ? true : undefined), 2_000, "the idle reap");
  // The reap writes the kept session id after it stops the process; let it land.
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("a quiet subagent's progress reaches the stream and does not end the turn (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory });
  const posted = await h.chat.post({ text: "Wait for it.", idempotencyKey: "key-progress-1" });
  const session = await waitFor(() => live.sessions[0], 2_000, "the live session");
  session.tool("slow-agent", "Task", "subagent", "running");
  session.emit({
    progress: { callId: "slow-agent", tool: "Task", elapsedMs: 600_000, idleMs: 600_000 },
  });
  const progress = await waitFor(
    () =>
      h.events.find((event) => event.type === "coordinator.progress")?.data as
        | { turnId?: string; callId?: string; idleMs?: number }
        | undefined,
    2_000,
    "coordinator.progress",
  );
  assert.equal(progress.turnId, posted.turnId);
  assert.equal(progress.callId, "slow-agent");
  assert.equal(progress.idleMs, 600_000);
  assert.equal(session.busy(), true, "the turn goes on");
  session.tool("slow-agent", "Task", "subagent", "done");
  session.finish("It finished.");
  await idle(h.chat);
});

test("stop interrupts a live turn and keeps the process and session (D-101)", async () => {
  const { home, repo } = await tempRoot();
  const live = fakeSessions();
  const h = makeChat({ home, repo, session: live.factory });
  const posted = await h.chat.post({ text: "Long turn.", idempotencyKey: "key-stop-live" });
  const session = await waitFor(() => live.sessions[0], 2_000, "the live session");
  await h.chat.stop({ turnId: posted.turnId });
  const items = (await h.chat.history()).items;
  const last = items.at(-1);
  assert.equal(last?.type, "turn");
  assert.equal((last as { state?: string }).state, "stopped");
  assert.equal(session.stopped, 0, "the process was not killed");
  assert.equal(session.live(), true);
});

test("a process that exits with a result pending ends the turn and runs the queued message (R2)", async () => {
  const { home, repo } = await tempRoot();
  await mkdir(repo, { recursive: true });
  let spawned = 0;
  const h = makeChat({
    home,
    repo,
    session: (options) =>
      createClaudeChatSession({
        ...options,
        bin: process.execPath,
        args: [LIVE_FIXTURE],
        killGraceMs: 100,
        env: {
          ...options.env,
          FAKE_CLAUDE_STREAM_MODE: spawned++ === 0 ? "result-then-exit" : "echo",
          FAKE_CLAUDE_STREAM_DELAY_MS: "20",
        },
      }),
  });
  await h.chat.post({ text: "First.", idempotencyKey: "key-exit-1" });
  const queued = await h.chat.post({ text: "Second.", idempotencyKey: "key-exit-2" });
  assert.equal(queued.delivery, "queued");
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "assistant" && item.text === "One agent is running.",
      ),
    4_000,
    "the pending turn to end",
  );
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "assistant" && item.text === "Reply: Second.",
      ),
    4_000,
    "the queued turn",
  );
  const items = (await h.chat.history()).items;
  assert.ok(
    items.some(
      (item) =>
        item.type === "tool" && item.callId === "task_1_open" && item.status === "interrupted",
    ),
    "the open subagent settled as interrupted",
  );
  assert.ok(items.some((item) => item.type === "turn" && item.state === "ended"));
  // The echo session is still live; stop its process so the test runner can exit.
  await h.chat.reap();
});

test("a message during a Codex live turn answers delivery steered (MET-1054)", async () => {
  const { home, repo } = await tempRoot();
  await mkdir(repo, { recursive: true });
  const recordPath = join(home, "codex-record.json");
  const sessions: ChatSession[] = [];
  const h = makeChat({
    home,
    repo,
    harness: "codex",
    adapters: { codex: fakeAdapter("codex").adapter },
    session: (options) => {
      const session = createCodexChatSession({
        ...options,
        bin: process.execPath,
        args: [CODEX_LIVE_FIXTURE],
        env: {
          ...options.env,
          CODEX_HOME: join(home, "empty-codex"),
          FAKE_CODEX_MODE: "slow",
          FAKE_CODEX_RECORD: recordPath,
          FAKE_CODEX_TURN_MS: "500",
        },
      });
      sessions.push(session);
      return session;
    },
  });
  const first = await h.chat.post({ text: "First.", idempotencyKey: "key-codex-steer-1" });
  await waitFor(
    () => (sessions[0]?.busy() === true ? true : undefined),
    2_000,
    "the Codex live turn",
  );
  const second = await h.chat.post({ text: "Second.", idempotencyKey: "key-codex-steer-2" });
  assert.equal(second.delivery, "steered");
  assert.equal(second.turnId, first.turnId, "the steer joins the running turn");
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "assistant" && /Steered: Second/.test(item.text),
      ),
    3_000,
    "the steered Codex reply",
  );
  await h.chat.reap();
});

test("a Codex message the app-server refuses to steer is queued and runs as the next turn (MET-1054 R1)", async () => {
  const { home, repo } = await tempRoot();
  await mkdir(repo, { recursive: true });
  const recordPath = join(home, "codex-reject-record.json");
  const sessions: ChatSession[] = [];
  const h = makeChat({
    home,
    repo,
    harness: "codex",
    adapters: { codex: fakeAdapter("codex").adapter },
    session: (options) => {
      const session = createCodexChatSession({
        ...options,
        bin: process.execPath,
        args: [CODEX_LIVE_FIXTURE],
        env: {
          ...options.env,
          CODEX_HOME: join(home, "empty-codex"),
          FAKE_CODEX_MODE: "slow",
          FAKE_CODEX_RECORD: recordPath,
          FAKE_CODEX_REJECT_STEER: "1",
          FAKE_CODEX_TURN_MS: "300",
        },
      });
      sessions.push(session);
      return session;
    },
  });
  const first = await h.chat.post({ text: "First.", idempotencyKey: "key-codex-reject-1" });
  await waitFor(
    () => (sessions[0]?.busy() === true ? true : undefined),
    2_000,
    "the Codex live turn",
  );
  const second = await h.chat.post({ text: "Second.", idempotencyKey: "key-codex-reject-2" });
  assert.equal(second.delivery, "queued");
  assert.notEqual(second.turnId, first.turnId, "the queued message starts the next turn");
  const record = await (async () => {
    try {
      return JSON.parse(await readFile(recordPath, "utf8")) as { steers?: string[] };
    } catch {
      return {};
    }
  })();
  assert.deepEqual(record.steers ?? [], []);
  await waitForAsync(
    async () => {
      const items = (await h.chat.history()).items;
      const user = items.find((item) => item.type === "user" && item.text === "Second.");
      const replies = items.flatMap((item) => (item.type === "assistant" ? [item.text] : []));
      return (
        user?.type === "user" &&
        user.delivery === "queued" &&
        user.turnId === second.turnId &&
        replies.some((text) => text.includes("Reply:") && text.includes("First.")) &&
        replies.some((text) => text === "Reply: Second.")
      );
    },
    4_000,
    "the queued Codex message to run as the next turn",
  );
  await h.chat.reap();
});

test("a message during an OpenCode live turn answers delivery queued (MET-1054)", async () => {
  const { home, repo } = await tempRoot();
  await mkdir(repo, { recursive: true });
  const recordPath = join(home, "opencode-record.json");
  const sessions: ChatSession[] = [];
  const h = makeChat({
    home,
    repo,
    harness: "opencode",
    adapters: { opencode: fakeAdapter("opencode").adapter },
    session: (options) => {
      const session = createOpenCodeChatSession({
        ...options,
        bin: process.execPath,
        args: [OPENCODE_LIVE_FIXTURE],
        env: {
          ...options.env,
          FAKE_OPENCODE_MODE: "slow",
          FAKE_OPENCODE_RECORD: recordPath,
          FAKE_OPENCODE_SLOW_MS: "600",
        },
      });
      sessions.push(session);
      return session;
    },
  });
  const first = await h.chat.post({ text: "First.", idempotencyKey: "key-open-queue-1" });
  await waitFor(() => (sessions[0]?.busy() === true ? true : undefined), 2_000, "the turn");
  const second = await h.chat.post({ text: "Second.", idempotencyKey: "key-open-queue-2" });
  assert.equal(second.delivery, "queued");
  assert.equal(second.turnId, first.turnId, "the queued message joins the running turn");
  await waitForAsync(
    async () =>
      (await h.chat.history()).items.some(
        (item) => item.type === "assistant" && /Queued: Second/.test(item.text),
      ),
    3_000,
    "the queued OpenCode reply",
  );
  await h.chat.reap();
});

test("a switch to a harness with no live session reaps the live process and a switch back starts cold (R3)", async () => {
  const { home, repo } = await tempRoot();
  let harness: HarnessId = "claude-code";
  const claude = fakeAdapter("claude-code");
  const codex = fakeAdapter("codex");
  const live = fakeSessions();
  const h = makeChat({
    home,
    repo,
    harnessNow: () => harness,
    adapters: { "claude-code": claude.adapter, codex: codex.adapter },
    // A harness whose factory declines keeps today's per-turn transport (D-101).
    session: (options) => (options.harness === "codex" ? undefined : live.factory(options)),
  });
  await h.chat.post({ text: "One.", idempotencyKey: "key-switch-live-1" });
  const first = await waitFor(() => live.sessions[0], 2_000, "the live session");
  first.finish("One reply.");
  await idle(h.chat);

  harness = "codex";
  await h.chat.post({ text: "Two.", idempotencyKey: "key-switch-live-2" });
  const codexRun = await waitFor(() => codex.runs[0], 2_000, "the codex run");
  assert.equal(first.stopped, 1, "the live process is reaped on the switch");
  assert.equal(first.live(), false);
  assert.equal(codexRun.task.resumeSessionId, undefined);
  assert.match(codexRun.task.prompt, /# Coordinator chat/);
  codexRun.start();
  codexRun.finish({ text: "Two reply.", sessionId: "codex-1" });
  await idle(h.chat);

  harness = "claude-code";
  await h.chat.post({ text: "Three.", idempotencyKey: "key-switch-live-3" });
  const second = await waitFor(
    () =>
      live.sessions[1] !== undefined && live.sessions[1].sent.length > 0
        ? live.sessions[1]
        : undefined,
    2_000,
    "the new live session's turn",
  );
  assert.equal(live.sessions.length, 2, "a switch back starts a new process");
  assert.equal(second.options.resumeSessionId, undefined, "the switch back is cold");
  assert.match(second.sent[0] ?? "", /# Coordinator chat/);
  second.finish("Three reply.");
  await idle(h.chat);
});

// MET-1025: the windowed history reads.
function historyItem(seq: number, type: CoordinatorItem["type"], extra = {}): CoordinatorItem {
  const base = { seq, v: 1 as const, id: `i-${seq}`, at: "2026-01-01T00:00:00.000Z", turnId: "t" };
  switch (type) {
    case "compaction":
      return { ...base, type, summary: `summary ${seq}`, replaces: ["i-1", "i-2"], ...extra };
    case "question": {
      // Typed, not cast: a fixture that drifts from the item type fails the typecheck.
      const question: CoordinatorQuestionItem = {
        ...base,
        type,
        issueKey: "MET-1",
        issueId: "id-1",
        trigger: "money",
        question: "Which?",
        source: "grill",
        movedIssueIds: [],
      };
      return { ...question, ...extra };
    }
    case "answer":
      return { ...base, type, questionId: "q", answer: "Yes", ...extra } as CoordinatorItem;
    case "notice": {
      const notice: CoordinatorNoticeItem = {
        ...base,
        type,
        issueKey: "MET-1",
        issueId: "id-1",
        kind: "notice",
        reason: "Stopped.",
        prLinks: [],
        nextStep: "Look at the issue.",
        source: "loop",
      };
      return { ...notice, ...extra };
    }
    default:
      return { ...base, type: "user", text: `message ${seq}`, ...extra } as CoordinatorItem;
  }
}

/** A thread of `count` user items with a compaction record at each seq in `compactions`. */
function historyThread(count: number, compactions: number[] = []): CoordinatorItem[] {
  return Array.from({ length: count }, (_, i) =>
    historyItem(i + 1, compactions.includes(i + 1) ? "compaction" : "user"),
  );
}

const seqs = (items: CoordinatorItem[]) => items.map((item) => item.seq);
const query = (text: string) => parseHistoryQuery(new URLSearchParams(text));

test("history with no parameters and with after reads as before (MET-1025)", () => {
  const items = historyThread(6, [3]);
  assert.deepEqual(query(""), {});
  const all = selectHistory(items, query(""));
  assert.deepEqual(seqs(all.items), [1, 2, 3, 4, 5, 6]);
  assert.equal("earlier" in all, false, "no earlier field on a plain read");
  const after = selectHistory(items, query("after=4"));
  assert.deepEqual(seqs(after.items), [5, 6]);
  assert.equal("earlier" in after, false);
});

test("window=latest with no compaction returns the whole thread (MET-1025)", () => {
  const view = selectHistory(historyThread(4), query("window=latest"));
  assert.deepEqual(seqs(view.items), [1, 2, 3, 4]);
  assert.equal(view.earlier, false);
});

test("window=latest starts at the last compaction record, inclusive (MET-1025)", () => {
  const one = selectHistory(historyThread(8, [5]), query("window=latest"));
  assert.deepEqual(seqs(one.items), [5, 6, 7, 8]);
  assert.equal(one.items[0]?.type, "compaction");
  assert.equal(one.earlier, true);
  const several = selectHistory(historyThread(12, [3, 6, 10]), query("window=latest"));
  assert.deepEqual(seqs(several.items), [10, 11, 12]);
  assert.equal(several.earlier, true);
  const first = selectHistory(historyThread(3, [1]), query("window=latest"));
  assert.deepEqual(seqs(first.items), [1, 2, 3]);
  assert.equal(first.earlier, false, "a compaction at the thread start leaves nothing older");
});

test("window=latest keeps an unanswered question from before the window (MET-1025)", () => {
  const items = [
    historyItem(1, "question", { id: "q-open" }),
    historyItem(2, "question", { id: "q-done" }),
    historyItem(3, "answer", { questionId: "q-done" }),
    historyItem(4, "notice"),
    historyItem(5, "compaction"),
    historyItem(6, "user"),
  ];
  const view = selectHistory(items, query("window=latest"));
  assert.deepEqual(seqs(view.items), [1, 5, 6]);
  assert.equal(view.earlier, true);
});

test("before returns the previous compaction segment, capped at the newest 500 (MET-1025)", () => {
  const items = historyThread(20, [5, 12]);
  const segment = selectHistory(items, query("before=12"));
  assert.deepEqual(seqs(segment.items), [5, 6, 7, 8, 9, 10, 11]);
  assert.equal(segment.earlier, true);
  const head = selectHistory(items, query("before=5"));
  assert.deepEqual(seqs(head.items), [1, 2, 3, 4]);
  assert.equal(head.earlier, false);

  const long = historyThread(HISTORY_SEGMENT_CAP + 300, [100, HISTORY_SEGMENT_CAP + 250]);
  const capped = selectHistory(long, query(`before=${HISTORY_SEGMENT_CAP + 250}`));
  assert.equal(capped.items.length, HISTORY_SEGMENT_CAP);
  assert.equal(capped.items.at(-1)?.seq, HISTORY_SEGMENT_CAP + 249);
  assert.equal(capped.earlier, true, "the rest of the segment is still older");
  const rest = selectHistory(long, query(`before=${capped.items[0]?.seq}`));
  assert.equal(rest.items[0]?.seq, 100, "the next read ends the same segment");
  assert.equal(rest.earlier, true);
});

test("types combines with after and keeps only those item types (MET-1025)", () => {
  const items = [
    historyItem(1, "notice"),
    historyItem(2, "user"),
    historyItem(3, "question", { id: "q-1" }),
    historyItem(4, "notice"),
    historyItem(5, "user"),
  ];
  const view = selectHistory(items, query("after=1&types=notice,question"));
  assert.deepEqual(seqs(view.items), [3, 4]);
});

test("before with types skips the cap and compactions to reach an older match (review R8)", () => {
  // The newest 600 items below `before` hold no notice; one notice sits below them.
  const items = historyThread(700, [50, 400]);
  items[9] = historyItem(10, "notice");
  const page = selectHistory(items, query("before=700&types=notice"));
  assert.deepEqual(seqs(page.items), [10]);
  assert.equal(page.earlier, false, "no older notice is left");
  items[4] = historyItem(5, "notice");
  const capped = selectHistory(
    Array.from({ length: HISTORY_SEGMENT_CAP + 10 }, (_, i) => historyItem(i + 1, "notice")),
    query(`before=${HISTORY_SEGMENT_CAP + 11}&types=notice`),
  );
  assert.equal(capped.items.length, HISTORY_SEGMENT_CAP);
  assert.equal(capped.items[0]?.seq, 11);
  assert.equal(capped.earlier, true, "ten older notices remain");
  const next = selectHistory(items, query("before=10&types=notice"));
  assert.deepEqual(seqs(next.items), [5]);
});

test("an unknown item type is 400 invalid_body (review R7)", () => {
  assert.throws(
    () => query("types=notice,bogus"),
    (error: unknown) =>
      error instanceof HttpError && error.status === 400 && error.code === "invalid_body",
  );
});

test("a bad history query is a 400 (MET-1025)", () => {
  for (const text of [
    "types=notice,bogus",
    "types=",
    "window=all",
    "before=-1",
    "after=x",
    "after=1&window=latest",
    "before=4&after=2",
  ]) {
    assert.throws(
      () => query(text),
      (error: unknown) => error instanceof HttpError && error.status === 400,
      text,
    );
  }
});

test("chat.history takes a number or a query object (MET-1025)", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const view = await h.chat.history({ window: "latest" });
  assert.deepEqual(view.items, []);
  assert.equal(view.earlier, false);
  assert.equal((await h.chat.history(0)).earlier, undefined);
});

// MET-1068: a new thread takes a title from its first owner message after the first turn.
test("a default-named thread takes its title and summary after the first turn", async () => {
  const { home, repo } = await tempRoot();
  const h = makeChat({ home, repo });
  const topic = await h.chat.createThread();
  assert.equal(topic.name, "Thread 1");
  await h.chat.post({
    threadId: topic.id,
    text: "Why is the QA browser flaky? It failed twice today.",
    idempotencyKey: "key-title-1",
  });
  const run = await waitFor(() => h.fake.runs[0]);
  run.finish({ text: "The port was taken. I moved QA to a free port." });
  await idle(h.chat);
  const named = async () =>
    (await h.chat.threads()).threads.find((thread) => thread.id === topic.id);
  await waitForAsync(async () => (await named())?.nameSource === "auto", 2_000, "the title");
  const titled = await named();
  assert.ok(titled);
  assert.equal(titled.name, "Why is the QA browser flaky");
  assert.equal(titled.summary, "The port was taken.");
  // The owner's rename wins, and a later turn never retitles it.
  assert.equal((await h.chat.renameThread(topic.id, "QA port")).nameSource, "owner");
});
