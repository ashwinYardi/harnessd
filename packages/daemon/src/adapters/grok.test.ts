import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterEvent, AdapterRun, Task } from "@harnessd/shared";
import { GROK_EFFORTS } from "@harnessd/shared";
import {
  createGrokAdapter,
  GROK_CAPABILITIES,
  GROK_MODELS,
  type GrokOptions,
  grokArgs,
  grokIsolationEnv,
} from "./grok.ts";

const FIXTURES = join(import.meta.dirname, "fixtures/grok");
const FAKE = join(import.meta.dirname, "fixtures/fake-grok.mjs");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "harnessd-grok-")));
const ownerHome = join(scratch, "owner-grok");
mkdirSync(ownerHome, { recursive: true });
writeFileSync(join(ownerHome, "auth.json"), "{}\n");
writeFileSync(join(ownerHome, "auth-xai-subscription-token.json"), "{}\n");
writeFileSync(join(ownerHome, "mcp_credentials.json"), "{}\n");
chmodSync(FAKE, 0o755);

after(() => rmSync(scratch, { recursive: true, force: true }));

const repo = join(scratch, "repo");
mkdirSync(repo);
execFileSync("git", ["init", "-q"], { cwd: repo });

function task(overrides: Partial<Task> = {}): Task {
  return { id: "MET-1089", title: "Grok", prompt: "Say hi", budgetMs: 10_000, ...overrides };
}

interface Fake {
  fixture?: string;
  case?: string;
  exit?: number;
  stderr?: string;
  hang?: boolean;
  build?: string;
}

interface Record_ {
  argv: string[];
  cwd: string;
  grokHome: string | null;
  grokHomeEntries: string[] | null;
  disableAutoupdater: string | null;
  claudeSkills: string | null;
  claudeRules: string | null;
  claudeAgents: string | null;
  claudeMcps: string | null;
  claudeHooks: string | null;
  cursorSkills: string | null;
  xaiApiKey: string | null;
  pwd: string | null;
}

function run(fake: Fake, t: Task = task(), options: GrokOptions = {}) {
  const record = join(scratch, `record-${Math.random().toString(36).slice(2)}.json`);
  const env: Record<string, string> = { FAKE_GROK_RECORD: record };
  if (fake.fixture) env.FAKE_GROK_FIXTURE = join(FIXTURES, `${fake.fixture}.jsonl`);
  if (fake.case) env.FAKE_GROK_CASE = fake.case;
  if (fake.exit !== undefined) env.FAKE_GROK_EXIT = String(fake.exit);
  if (fake.stderr) env.FAKE_GROK_STDERR = fake.stderr;
  if (fake.hang) env.FAKE_GROK_HANG = "1";
  if (fake.build) env.FAKE_GROK_BUILD = fake.build;
  const adapter = createGrokAdapter({
    bin: FAKE,
    home: ownerHome,
    ...options,
    env: { ...env, ...options.env },
  });
  return { adapter, run: adapter.start(t, repo), record };
}

async function collect(r: AdapterRun): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of r.events) events.push(event);
  return events;
}

function readRecord(path: string): Record_ {
  return JSON.parse(readFileSync(path, "utf8")) as Record_;
}

function toolEvents(events: AdapterEvent[]): Extract<AdapterEvent, { type: "tool" }>[] {
  const calls: Extract<AdapterEvent, { type: "tool" }>[] = [];
  for (const event of events) if (event.type === "tool") calls.push(event);
  return calls;
}

const BASE = ["-p", "--output-format", "streaming-json", "--no-auto-update", "--trust"];
const FULL_RULES = [
  "--permission-mode",
  "dontAsk",
  "--allow",
  "Bash",
  "--allow",
  "Edit",
  "--allow",
  "Read",
  "--allow",
  "Grep",
  "--allow",
  "MCPTool",
  "--allow",
  "WebFetch",
  "--allow",
  "WebSearch",
  "--allow",
  "Task",
];
const READ_ONLY_RULES = [
  "--permission-mode",
  "dontAsk",
  "--allow",
  "Read",
  "--allow",
  "Grep",
  "--allow",
  "MCPTool(harnessd-memory__*)",
  "--deny",
  "Bash",
  "--deny",
  "Edit",
  "--deny",
  "WebFetch",
  "--deny",
  "WebSearch",
  "--deny",
  "Task",
  "--deny",
  "MCPTool(harnessd-memory__write_note)",
];

test("grokArgs runs -p with streaming JSON, dontAsk and explicit allow rules, ending with --", () => {
  assert.deepEqual(grokArgs(task()), [...BASE, ...FULL_RULES, "--", "Say hi"]);
  const argv = grokArgs(task());
  assert.ok(!argv.includes("--always-approve"), "no always-approve when dontAsk exists");
  assert.ok(!argv.includes("--yolo"));
  assert.ok(!argv.join(" ").includes("agent stdio"), "no ACP for loop runs");
});

test("grokArgs passes --model from the task, then the options, and omits it when unset", () => {
  assert.deepEqual(grokArgs(task({ model: "grok-4.6" }), { model: "grok-4.5" }), [
    ...BASE,
    ...FULL_RULES,
    "--model",
    "grok-4.6",
    "--",
    "Say hi",
  ]);
  assert.deepEqual(grokArgs(task(), { model: "grok-4.5" }), [
    ...BASE,
    ...FULL_RULES,
    "--model",
    "grok-4.5",
    "--",
    "Say hi",
  ]);
  assert.ok(!grokArgs(task()).includes("--model"));
});

test("grokArgs passes --reasoning-effort for an effort level", () => {
  assert.deepEqual(grokArgs(task({ effort: "high" })), [
    ...BASE,
    ...FULL_RULES,
    "--reasoning-effort",
    "high",
    "--",
    "Say hi",
  ]);
});

test("a resumed run adds --resume and keeps every isolation flag", () => {
  assert.deepEqual(grokArgs(task({ resumeSessionId: "sess-grok-1" })), [
    ...BASE,
    ...FULL_RULES,
    "--resume",
    "sess-grok-1",
    "--",
    "Say hi",
  ]);
  const adapter = createGrokAdapter();
  assert.equal(adapter.canResume, true);
  assert.equal(adapter.capabilities?.resume, true);
});

test("a readOnly task gets dontAsk with read-only allows and write/shell denies, never full access", () => {
  const argv = grokArgs(task({ readOnly: true, role: "coordinator" }));
  assert.deepEqual(argv, [...BASE, ...READ_ONLY_RULES, "--", "Say hi"]);
  assert.ok(!argv.includes("--always-approve"));
  assert.ok(!argv.join(" ").includes("--allow Bash"));
  assert.ok(!argv.join(" ").includes("--allow Edit"));
  // The deny rules are explicit, so a deny wins over an allow in the CLI.
  for (const denied of ["Bash", "Edit", "WebFetch", "WebSearch", "Task"]) {
    assert.ok(argv.includes(denied), denied);
  }
});

test("a read-only reviewer may start sub-agents, while a coordinator may not (D-059)", () => {
  const reviewer = grokArgs(task({ readOnly: true, roleKind: "reviewer" }));
  const has = (argv: string[], flag: string, value: string) =>
    argv.some((item, index) => item === flag && argv[index + 1] === value);
  assert.equal(has(reviewer, "--allow", "Task"), true);
  assert.equal(has(reviewer, "--deny", "Task"), false);
  assert.equal(has(reviewer, "--deny", "Bash"), true);
  assert.equal(has(reviewer, "--deny", "Edit"), true);
  const coordinator = grokArgs(task({ readOnly: true, roleKind: "coordinator" }));
  assert.equal(has(coordinator, "--allow", "Task"), false);
  assert.equal(has(coordinator, "--deny", "Task"), true);
});

test("a chat task keeps the full toolset even when readOnly is set (D-077)", () => {
  assert.deepEqual(grokArgs(task({ chat: true, readOnly: true })), [
    ...BASE,
    ...FULL_RULES,
    "--",
    "Say hi",
  ]);
});

test("grokArgs keeps a prompt that starts with a dash after --", () => {
  assert.deepEqual(grokArgs(task({ prompt: "--help me" })).slice(-2), ["--", "--help me"]);
});

test("grokArgs passes no read-only limits to a normal builder run", () => {
  const argv = grokArgs(task({ readOnly: false }));
  assert.ok(!argv.includes("--deny"));
  assert.ok(argv.includes("Bash"));
  assert.ok(argv.includes("Edit"));
});

test("grokIsolationEnv sets a private GROK_HOME, autoupdater off and vendor compat off", () => {
  const env = grokIsolationEnv("/tmp/grok-home");
  assert.equal(env.GROK_HOME, "/tmp/grok-home");
  assert.equal(env.GROK_DISABLE_AUTOUPDATER, "1");
  for (const key of [
    "GROK_CLAUDE_SKILLS_ENABLED",
    "GROK_CLAUDE_RULES_ENABLED",
    "GROK_CLAUDE_AGENTS_ENABLED",
    "GROK_CLAUDE_MCPS_ENABLED",
    "GROK_CLAUDE_HOOKS_ENABLED",
    "GROK_CURSOR_SKILLS_ENABLED",
  ]) {
    assert.equal(env[key], "0", key);
  }
});

test("a run gets a fresh temp GROK_HOME with auth linked in, and deletes it after", async () => {
  const sessionsDir = join(scratch, `sessions-${Math.random().toString(36).slice(2)}`);
  const { run: r, record } = run({ case: "success" }, task(), { sessionsDir });
  const result = await r.result;
  assert.equal(result.status, "ok");
  const rec = readRecord(record);
  assert.deepEqual(rec.argv, grokArgs(task()));
  assert.equal(realpathSync(rec.cwd), repo);
  assert.ok(rec.grokHome?.includes("harnessd-grok-home-"), rec.grokHome ?? "");
  assert.deepEqual(rec.grokHomeEntries, [
    "auth-xai-subscription-token.json",
    "auth.json",
    "mcp_credentials.json",
    "sessions",
  ]);
  assert.equal(rec.disableAutoupdater, "1");
  for (const flag of [rec.claudeSkills, rec.claudeRules, rec.claudeAgents, rec.claudeMcps]) {
    assert.equal(flag, "0");
  }
  assert.equal(rec.cursorSkills, "0");
  assert.equal(rec.pwd, repo);
  assert.equal(existsSync(rec.grokHome ?? ""), false, "the temp home is removed after the run");
  assert.equal(existsSync(sessionsDir), true, "the daemon session store stays");
});

test("each run gets its own temp GROK_HOME", async () => {
  const a = run({ case: "success" });
  const b = run({ case: "success" });
  await Promise.all([a.run.result, b.run.result]);
  assert.notEqual(readRecord(a.record).grokHome, readRecord(b.record).grokHome);
});

test("XAI_API_KEY from the daemon environment is passed to the run", async () => {
  const previous = process.env.XAI_API_KEY;
  process.env.XAI_API_KEY = "xai-test-secret";
  try {
    const { run: r, record } = run({ case: "success" });
    await r.result;
    assert.equal(readRecord(record).xaiApiKey, "xai-test-secret");
  } finally {
    if (previous === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previous;
  }
});

test("a success run streams reasoning, text and usage, and keeps session id, turns and cost", async () => {
  const { adapter, run: r, record } = run({ case: "success" });
  assert.equal(adapter.id, "grok");
  const events = await collect(r);
  const result = await r.result;
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "reasoning_delta", "reasoning", "text_delta", "text", "usage", "usage", "end"],
  );
  assert.deepEqual(events[1], {
    type: "reasoning_delta",
    id: "grok-reasoning-1",
    text: "Looking at the task.",
  });
  assert.deepEqual(events[2], {
    type: "reasoning",
    id: "grok-reasoning-1",
    text: "Looking at the task.",
    headline: "Looking at the task.",
  });
  assert.deepEqual(events[3], { type: "text_delta", text: "All done." });
  assert.deepEqual(events[4], { type: "text", text: "All done." });
  assert.deepEqual(events[5], {
    type: "usage",
    tokens: { input: 812, output: 45, cacheRead: 16, cacheWrite: 0 },
  });
  assert.deepEqual(events[6], {
    type: "usage",
    tokens: { input: 812, output: 45, cacheRead: 16, cacheWrite: 0 },
    costUsd: 0.0127,
  });
  assert.deepEqual(events.at(-1), { type: "end", result });
  assert.equal(result.status, "ok");
  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, "sess-grok-1");
  assert.equal(result.finalText, "All done.");
  assert.equal(result.turns, 1);
  assert.equal(result.costUsd, 0.0127);
  assert.deepEqual(result.tokens, { input: 812, output: 45, cacheRead: 16, cacheWrite: 0 });
  assert.equal(result.error, undefined);
  assert.equal(result.reason, undefined);

  const rec = readRecord(record);
  assert.deepEqual(rec.argv, grokArgs(task()));
  const start = events[0];
  assert.ok(start?.type === "start");
  assert.deepEqual(start.argv, [FAKE, ...rec.argv]);
  assert.equal(start.cwd, repo);
});

test("a text-only run is ok, has no usage event and marks usage unknown", async () => {
  const { run: r } = run({ case: "text-only" });
  const events = await collect(r);
  const result = await r.result;
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "hi");
  assert.deepEqual(result.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(result.usageUnknown, true);
  assert.equal(result.turns, 1);
  assert.equal(result.costUsd, undefined);
  assert.equal(
    events.filter((event) => event.type === "usage").length,
    0,
    "a run with no usage adds nothing",
  );
  assert.deepEqual(
    events.filter((event) => event.type === "text"),
    [{ type: "text", text: "hi" }],
  );
  assert.deepEqual(
    events.filter((event) => event.type === "text_delta"),
    [{ type: "text_delta", text: "hi" }],
  );
});

test("tool calls map to tool events with classifyShell and classifyTool kinds and labels", async () => {
  const { run: r } = run({ case: "tools" });
  const events = await collect(r);
  const result = await r.result;
  assert.deepEqual(toolEvents(events), [
    {
      type: "tool",
      id: "call_1",
      name: "run_terminal_cmd",
      summary: "pnpm test",
      input: { command: "pnpm test" },
      status: "running",
      kind: "run",
      label: "Ran pnpm test",
    },
    {
      type: "tool",
      id: "call_1",
      name: "run_terminal_cmd",
      summary: "pnpm test",
      input: { command: "pnpm test" },
      status: "done",
      result: '{"stdout":"ok","exitCode":0}',
      kind: "run",
      label: "Ran pnpm test",
    },
    {
      type: "tool",
      id: "call_2",
      name: "read_file",
      summary: "src/a.ts",
      input: { path: "src/a.ts" },
      status: "running",
      kind: "read",
      label: "Read a.ts",
    },
    {
      type: "tool",
      id: "call_2",
      name: "read_file",
      summary: "src/a.ts",
      input: { path: "src/a.ts" },
      status: "done",
      result: "export const x = 1;",
      kind: "read",
      label: "Read a.ts",
    },
  ]);
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "Tests pass.");
  assert.equal(result.turns, 2);
  assert.deepEqual(result.tokens, { input: 100, output: 20, cacheRead: 5, cacheWrite: 1 });
  assert.equal(result.sessionId, "sess-grok-tools");
  assert.equal(result.costUsd, undefined);
});

test("a quota error ends the run limited, with the reset time and raw limit text", async () => {
  const { run: r } = run({ case: "usage-limit", exit: 1 });
  const result = await r.result;
  assert.equal(result.status, "limited");
  assert.equal(result.reason, "usage_limit");
  assert.equal(result.resetAt, "2026-12-17T12:00:00.000Z");
  assert.match(result.error ?? "", /^usage limit reached: /);
  assert.match(result.limitMessage ?? "", /^API error 429: usage limit reached/);
});

test("an auth error ends the run as error with reason auth", async () => {
  const { run: r } = run({ case: "auth-error", exit: 1 });
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.reason, "auth");
  assert.match(result.error ?? "", /^not signed in: /);
});

test("stderr gives the reason when the run fails with no error event", async () => {
  const cases: Array<[string, string]> = [
    ["Error: 429 Too Many Requests: quota exceeded", "usage_limit"],
    ["Error: 401 Unauthorized: invalid API key", "auth"],
  ];
  for (const [stderr, reason] of cases) {
    const result = await run({ exit: 1, stderr }).run.result;
    assert.equal(result.reason, reason, stderr);
    assert.equal(result.status, reason === "usage_limit" ? "limited" : "error", stderr);
    assert.ok(result.error?.endsWith(stderr), stderr);
  }
});

test("a run over the turn cap is killed and reports turn cap", async () => {
  const started = Date.now();
  const { run: r } = run({ case: "turn-cap", hang: true }, task({ maxTurns: 1 }));
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "turn cap (1 turns)");
  assert.equal(result.reason, "turn_cap");
  assert.ok(Date.now() - started < 5_000);
});

test("unknown lines and bad JSON go to the log only", async () => {
  const dir = mkdtempSync(join(scratch, "unknown-"));
  const fixture = join(dir, "unknown.jsonl");
  writeFileSync(
    fixture,
    [
      JSON.stringify({ type: "plan", entries: [] }),
      "not json",
      JSON.stringify({ type: "end", stopReason: "end_turn", sessionId: "sess-unknown" }),
      "",
    ].join("\n"),
  );
  const r = createGrokAdapter({
    bin: FAKE,
    home: ownerHome,
    env: { FAKE_GROK_FIXTURE: fixture },
  }).start(task(), repo);
  const events = await collect(r);
  const result = await r.result;
  assert.deepEqual(
    events.filter((event) => event.type === "log" && event.stream === "stdout"),
    [
      { type: "log", stream: "stdout", line: JSON.stringify({ type: "plan", entries: [] }) },
      { type: "log", stream: "stdout", line: "not json" },
    ],
  );
  assert.equal(result.status, "ok");
  assert.equal(result.sessionId, "sess-unknown");
});

test("a non-zero exit with no error event is not ok", async () => {
  const result = await run({ case: "success", exit: 3 }).run.result;
  assert.equal(result.status, "error");
  assert.match(result.error ?? "", /exited with code 3/);
});

test("HARNESSD_GROK_BIN picks the binary when no bin option is given", async () => {
  const previous = process.env.HARNESSD_GROK_BIN;
  process.env.HARNESSD_GROK_BIN = FAKE;
  try {
    const r = createGrokAdapter({
      home: ownerHome,
      env: { FAKE_GROK_CASE: "success" },
    }).start(task(), repo);
    assert.equal((await r.result).status, "ok");
  } finally {
    if (previous === undefined) delete process.env.HARNESSD_GROK_BIN;
    else process.env.HARNESSD_GROK_BIN = previous;
  }
});

test("the budget timeout kills the run and reports timeout", async () => {
  const { run: r } = run({ case: "success", hang: true }, task({ budgetMs: 500 }), {
    killGraceMs: 500,
  });
  const result = await r.result;
  assert.equal(result.status, "timeout");
  assert.equal(result.error, "budget of 500ms exceeded");
  assert.equal(result.reason, undefined);
});

test("grok declares its capabilities, models argv and effort levels", () => {
  const adapter = createGrokAdapter();
  assert.deepEqual(GROK_MODELS, ["models"]);
  assert.deepEqual(GROK_CAPABILITIES, {
    resume: true,
    interrupt: false,
    readOnly: true,
    streamingDeltas: true,
    models: { kind: "cli", argv: GROK_MODELS },
    effort: [...GROK_EFFORTS],
  });
  assert.deepEqual(adapter.capabilities, GROK_CAPABILITIES);
  assert.equal(adapter.capabilities?.resume, adapter.canResume);
});
