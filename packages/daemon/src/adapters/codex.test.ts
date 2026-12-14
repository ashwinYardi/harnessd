import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterEvent, AdapterRun, Task } from "@harnessd/shared";
import { CODEX_EFFORTS } from "@harnessd/shared";
import {
  CODEX_CAPABILITIES,
  CODEX_MODEL_LIST_ARGV,
  CODEX_RATE_LIMITS_METHOD,
  type CodexOptions,
  codexArgs,
  codexModelList,
  codexRateLimits,
  codexSessionArgs,
  codexSessionEnv,
  createCodexAdapter,
  parseCodexModelList,
  parseCodexRateLimits,
} from "./codex.ts";

const FIXTURES = join(import.meta.dirname, "../../test/fixtures/codex");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "harnessd-codex-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

// The fake codex: records its argv and cwd, prints one fixture, writes stderr, exits with a code.
const FAKE = join(scratch, "codex");
writeFileSync(
  FAKE,
  `#!/usr/bin/env node
const fs = require("node:fs");
const env = process.env;
if (env.FAKE_CODEX_RECORD) {
  fs.writeFileSync(env.FAKE_CODEX_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
}
if (env.FAKE_CODEX_FIXTURE) process.stdout.write(fs.readFileSync(env.FAKE_CODEX_FIXTURE, "utf8"));
if (env.FAKE_CODEX_STDERR) process.stderr.write(env.FAKE_CODEX_STDERR + "\\n");
if (env.FAKE_CODEX_HANG === "1") setInterval(() => {}, 1000);
else process.exitCode = Number(env.FAKE_CODEX_EXIT ?? "0");
`,
);
chmodSync(FAKE, 0o755);

// The worktree is a git repo, as in a real run.
const repo = join(scratch, "repo");
mkdirSync(repo);
execFileSync("git", ["init", "-q"], { cwd: repo });

function task(overrides: Partial<Task> = {}): Task {
  return { id: "MET-75", title: "Codex", prompt: "Say hi", budgetMs: 10_000, ...overrides };
}

interface Fake {
  fixture?: string;
  exit?: number;
  stderr?: string;
  hang?: boolean;
}

function run(fake: Fake, t: Task = task(), options: CodexOptions = {}) {
  const record = join(scratch, `record-${Math.random().toString(36).slice(2)}.json`);
  const env: Record<string, string> = { FAKE_CODEX_RECORD: record };
  if (fake.fixture) env.FAKE_CODEX_FIXTURE = join(FIXTURES, `${fake.fixture}.jsonl`);
  if (fake.exit !== undefined) env.FAKE_CODEX_EXIT = String(fake.exit);
  if (fake.stderr) env.FAKE_CODEX_STDERR = fake.stderr;
  if (fake.hang) env.FAKE_CODEX_HANG = "1";
  const adapter = createCodexAdapter({ bin: FAKE, ...options, env: { ...env, ...options.env } });
  return { adapter, run: adapter.start(t, repo), record };
}

async function collect(r: AdapterRun): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of r.events) events.push(event);
  return events;
}

function readRecord(path: string): { argv: string[]; cwd: string } {
  return JSON.parse(readFileSync(path, "utf8"));
}

function toolEvents(events: AdapterEvent[]): Extract<AdapterEvent, { type: "tool" }>[] {
  const calls: Extract<AdapterEvent, { type: "tool" }>[] = [];
  for (const event of events) if (event.type === "tool") calls.push(event);
  return calls;
}

const BASE = [
  "exec",
  "--json",
  "--ignore-user-config",
  "--ignore-rules",
  "--dangerously-bypass-hook-trust",
  "--sandbox",
  "danger-full-access",
  "-c",
  'approval_policy="never"',
  "-c",
  "tool_output_token_limit=5000",
];

test("codexArgs runs exec --json with full access and no approvals", () => {
  assert.deepEqual(codexArgs(task(), {}, repo), [...BASE, "--", "Say hi"]);
});

test("a resumed run uses exec resume and keeps every isolation flag", () => {
  const argv = codexArgs(task({ resumeSessionId: "thread-1" }), {}, repo);
  assert.deepEqual(argv, [
    "exec",
    "resume",
    "thread-1",
    "--json",
    "--ignore-user-config",
    "--ignore-rules",
    "--dangerously-bypass-hook-trust",
    // `codex exec resume` on 0.171.0 refuses --sandbox, so the same setting is a -c override.
    "-c",
    'sandbox_mode="danger-full-access"',
    "-c",
    'approval_policy="never"',
    "-c",
    "tool_output_token_limit=5000",
    "--",
    "Say hi",
  ]);
  assert.ok(!argv.includes("--sandbox"), "the subcommand refuses it");
  assert.equal(createCodexAdapter().canResume, true);
});

test("a readOnly task gets --sandbox read-only and keeps every isolation flag (MET-219)", () => {
  const argv = codexArgs(task({ readOnly: true }), {}, repo);
  assert.equal(argv[argv.indexOf("--sandbox") + 1], "read-only");
  assert.ok(!argv.includes("danger-full-access"));
  for (const flag of [
    "--ignore-user-config",
    "--ignore-rules",
    "--dangerously-bypass-hook-trust",
  ]) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.ok(argv.includes('approval_policy="never"'));
  assert.ok(argv.includes("tool_output_token_limit=5000"));
  assert.deepEqual(argv.slice(-2), ["--", "Say hi"]);
});

test("a readOnly resume sets sandbox_mode read-only through -c", () => {
  const argv = codexArgs(task({ readOnly: true, resumeSessionId: "thread-1" }), {}, repo);
  assert.ok(argv.includes('sandbox_mode="read-only"'));
  assert.ok(!argv.includes("--sandbox"), "the subcommand refuses it");
  assert.ok(!argv.includes('sandbox_mode="danger-full-access"'));
});

test("readOnly: false keeps today's danger-full-access argv", () => {
  assert.deepEqual(codexArgs(task({ readOnly: false }), {}, repo), [...BASE, "--", "Say hi"]);
});

test("a chat task gets the full-access argv with no approvals (D-077)", () => {
  assert.deepEqual(codexArgs(task({ chat: true, model: "gpt-5.5" }), {}, repo), [
    ...BASE,
    "--model",
    "gpt-5.5",
    "--",
    "Say hi",
  ]);
});

test("a later chat turn resumes with sandbox_mode full access through -c (D-077, D-046)", () => {
  const argv = codexArgs(task({ chat: true, resumeSessionId: "thread-9" }), {}, repo);
  assert.deepEqual(argv, [
    "exec",
    "resume",
    "thread-9",
    "--json",
    "--ignore-user-config",
    "--ignore-rules",
    "--dangerously-bypass-hook-trust",
    "-c",
    'sandbox_mode="danger-full-access"',
    "-c",
    'approval_policy="never"',
    "-c",
    "tool_output_token_limit=5000",
    "--",
    "Say hi",
  ]);
});

test("a chat is never read-only, but a readOnly loop coordinator run still is (D-077, D-059)", () => {
  const chat = codexArgs(task({ chat: true, readOnly: true }), {}, repo);
  assert.equal(chat[chat.indexOf("--sandbox") + 1], "danger-full-access");
  const loop = codexArgs(task({ role: "coordinator", readOnly: true }), {}, repo);
  assert.equal(loop[loop.indexOf("--sandbox") + 1], "read-only");
  const resumed = codexArgs(
    task({ role: "coordinator", readOnly: true, resumeSessionId: "thread-1" }),
    {},
    repo,
  );
  assert.ok(resumed.includes('sandbox_mode="read-only"'));
});

test("codexArgs passes --model from the task, then the options, and omits it when unset", () => {
  const tail = (argv: string[]) => argv.slice(BASE.length);
  assert.deepEqual(tail(codexArgs(task({ model: "gpt-5.5" }), { model: "o3" }, repo)), [
    "--model",
    "gpt-5.5",
    "--",
    "Say hi",
  ]);
  assert.deepEqual(tail(codexArgs(task(), { model: "o3" }, repo)), [
    "--model",
    "o3",
    "--",
    "Say hi",
  ]);
  assert.ok(!codexArgs(task(), {}, repo).includes("--model"));
});

test("codexArgs never persists trust or uses the bypass-all flag", () => {
  const argv = codexArgs(task({ model: "m" }), {}, repo);
  for (const flag of ["--trust", "--dangerously-bypass-approvals-and-sandbox", "--add-dir"]) {
    assert.ok(!argv.includes(flag), flag);
  }
});

test("codexArgs keeps a prompt that starts with a dash after --", () => {
  const argv = codexArgs(task({ prompt: "--help me" }), {}, repo);
  assert.deepEqual(argv.slice(-2), ["--", "--help me"]);
});

test("codexArgs passes the synced .codex/config.toml MCP servers as -c overrides", () => {
  // Codex ignores project config in an untrusted worktree, so the adapter passes it.
  const dir = mkdtempSync(join(scratch, "mcp-"));
  mkdirSync(join(dir, ".codex"));
  writeFileSync(
    join(dir, ".codex", "config.toml"),
    [
      "# generated",
      "",
      "[mcp_servers.harnessd-memory]",
      'command = "node"',
      'args = ["server.js", "--vault", "a \\"b\\""]',
      'env = { VAULT = "/v", "odd key" = "x" }',
      "",
    ].join("\n"),
  );
  const argv = codexArgs(task(), {}, dir);
  const at = argv.indexOf("--");
  assert.deepEqual(argv.slice(at - 2, at), [
    "-c",
    'mcp_servers.harnessd-memory={ command = "node", args = ["server.js", "--vault", "a \\"b\\""], env = { VAULT = "/v", "odd key" = "x" } }',
  ]);
});

test("codexArgs passes the synced skills.config entries that turn skills off (MET-286)", () => {
  const dir = mkdtempSync(join(scratch, "skills-"));
  mkdirSync(join(dir, ".codex"));
  writeFileSync(
    join(dir, ".codex", "config.toml"),
    '[[skills.config]]\nname = "code-review"\nenabled = false\n',
  );
  const argv = codexArgs(task(), {}, dir);
  const at = argv.indexOf("--");
  assert.deepEqual(argv.slice(at - 2, at), [
    "-c",
    'skills.config=[{ name = "code-review", enabled = false }]',
  ]);
});

test("codexArgs reads the run's Codex file over a committed .codex/config.toml (MET-286)", () => {
  const dir = mkdtempSync(join(scratch, "run-codex-"));
  mkdirSync(join(dir, ".codex"));
  writeFileSync(join(dir, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "docs"\n');
  mkdirSync(join(dir, ".harnessd-run"));
  writeFileSync(
    join(dir, ".harnessd-run", "codex.toml"),
    '[mcp_servers.harnessd-memory]\ncommand = "harnessd"\n',
  );
  const argv = codexArgs(task(), {}, dir);
  assert.ok(argv.includes('mcp_servers.harnessd-memory={ command = "harnessd" }'));
  assert.ok(!argv.some((a) => a.startsWith("mcp_servers.docs")));
});

test("a success run streams text and usage, and keeps the thread id", async () => {
  const { adapter, run: r, record } = run({ fixture: "success" });
  assert.equal(adapter.id, "codex");
  const events = await collect(r);
  const result = await r.result;
  assert.deepEqual(
    events.map((e) => e.type),
    ["start", "text", "text", "usage", "end"],
  );
  assert.deepEqual(events[1], { type: "text", text: "Looking at the code." });
  assert.deepEqual(events[3], {
    type: "usage",
    tokens: { input: 200, output: 40, cacheRead: 1000, cacheWrite: 0 },
  });
  assert.deepEqual(events.at(-1), { type: "end", result });
  assert.equal(result.status, "ok");
  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, "thread-fake-1");
  assert.equal(result.finalText, "Done.");
  // D-045: turns count completed tool items, so a text-only run reports none.
  assert.equal(result.turns, undefined);
  assert.equal(result.costUsd, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.reason, undefined);

  const { argv, cwd } = readRecord(record);
  assert.deepEqual(argv, codexArgs(task(), {}, repo));
  assert.equal(realpathSync(cwd), repo);
  const start = events[0];
  assert.ok(start?.type === "start");
  assert.deepEqual(start.argv, [FAKE, ...argv]);
  assert.equal(start.cwd, repo);
});

test("tool calls, file edits and usage totals map to tool and usage events", async () => {
  const { run: r } = run({ fixture: "tools" });
  const events = await collect(r);
  const result = await r.result;
  const command = "bash -lc 'pnpm test'";
  const todos = [
    { text: "Write the test", completed: true },
    { text: "Make it pass", completed: false },
  ];
  // MET-279: a started item is running, its completion is done, and both keep one id.
  assert.deepEqual(toolEvents(events), [
    {
      type: "tool",
      id: "item_0",
      name: "shell",
      summary: command,
      input: { command },
      status: "running",
      kind: "run",
      label: "Ran pnpm test",
    },
    {
      type: "tool",
      id: "item_0",
      name: "shell",
      summary: `${command} (exit 0)`,
      input: { command },
      status: "done",
      result: "ok\n",
      kind: "run",
      label: "Ran pnpm test",
    },
    {
      type: "tool",
      id: "item_1",
      name: "edit",
      summary: "src/a.ts, src/b.ts",
      input: ["src/a.ts", "src/b.ts"],
      status: "done",
      kind: "edit",
      label: "Edited a.ts",
    },
    {
      type: "tool",
      id: "item_2",
      name: "harnessd-memory.search_notes",
      summary: '{"query":"adapters"}',
      input: { query: "adapters" },
      status: "running",
      kind: "mcp",
      label: "Called harnessd-memory.search_notes",
    },
    {
      type: "tool",
      id: "item_2",
      name: "harnessd-memory.search_notes",
      summary: '{"query":"adapters"}',
      input: { query: "adapters" },
      status: "done",
      kind: "mcp",
      label: "Called harnessd-memory.search_notes",
    },
    {
      type: "tool",
      id: "item_3",
      name: "web_search",
      summary: "codex exec json events",
      input: { query: "codex exec json events" },
      status: "done",
      kind: "web",
      label: 'Searched web "codex exec json events"',
    },
    {
      type: "tool",
      id: "item_4",
      name: "todo",
      summary: "1/2 done: Write the test; Make it pass",
      input: { items: todos },
      status: "running",
      kind: "todo",
      label: "Updated plan",
      todos: [
        { text: "Write the test", status: "done" },
        { text: "Make it pass", status: "pending" },
      ],
    },
    // item.updated emits nothing, and the fixture ends before the todo completes: it settles.
    {
      type: "tool",
      id: "item_4",
      name: "todo",
      summary: "1/2 done: Write the test; Make it pass",
      input: { items: todos },
      status: "interrupted",
      kind: "todo",
      label: "Updated plan",
      todos: [
        { text: "Write the test", status: "done" },
        { text: "Make it pass", status: "pending" },
      ],
    },
  ]);
  assert.deepEqual(
    events.filter((e) => e.type === "usage"),
    [
      { type: "usage", tokens: { input: 400, output: 20, cacheRead: 100, cacheWrite: 0 } },
      { type: "usage", tokens: { input: 500, output: 30, cacheRead: 300, cacheWrite: 0 } },
    ],
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(result.tokens, { input: 500, output: 30, cacheRead: 300, cacheWrite: 0 });
  assert.equal(result.finalText, "Tests pass.");
  // Four completed tool items: command, file change, MCP call and web search. A todo is not one.
  assert.equal(result.turns, 4);
});

test("a crash mid-call settles the open tool call as interrupted before end (MET-279)", async () => {
  // Fixtures under test/fixtures/codex follow the CLI's JSONL shapes, not a user's recording.
  const { run: r } = run({ fixture: "crash-mid-call", exit: 2 });
  const events = await collect(r);
  const result = await r.result;
  const call = {
    type: "tool",
    id: "item_0",
    name: "shell",
    summary: "bash -lc 'pnpm test'",
    input: { command: "bash -lc 'pnpm test'" },
    kind: "run",
    label: "Ran pnpm test",
  } as const;
  assert.deepEqual(toolEvents(events), [
    { ...call, status: "running" },
    { ...call, status: "interrupted" },
  ]);
  const types = events.map((event) => event.type);
  assert.ok(types.lastIndexOf("tool") < types.lastIndexOf("end"), "interrupted comes before end");
  assert.equal(types.at(-1), "end");
  assert.equal(result.status, "error");
  assert.equal(result.exitCode, 2);
});

test("a failed command is an error call whose result is the aggregated output", async () => {
  const dir = mkdtempSync(join(scratch, "failed-tool-"));
  const fixture = join(dir, "failed.jsonl");
  writeFileSync(
    fixture,
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-fake-8" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.started",
        item: {
          id: "item_0",
          type: "command_execution",
          command: "pnpm test",
          aggregated_output: "",
          exit_code: null,
          status: "in_progress",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_0",
          type: "command_execution",
          command: "pnpm test",
          aggregated_output: "1 failing test\n",
          exit_code: 1,
          status: "completed",
        },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
      "",
    ].join("\n"),
  );
  const r = createCodexAdapter({ bin: FAKE, env: { FAKE_CODEX_FIXTURE: fixture } }).start(
    task(),
    repo,
  );
  const calls = toolEvents(await collect(r));
  assert.deepEqual(calls.at(-1), {
    type: "tool",
    id: "item_0",
    name: "shell",
    summary: "pnpm test (exit 1)",
    input: { command: "pnpm test" },
    status: "error",
    kind: "run",
    label: "Ran pnpm test",
    result: "1 failing test\n",
  });
});

test("cuts a command result at TOOL_RESULT_MAX and marks the cut (MET-279)", async () => {
  const dir = mkdtempSync(join(scratch, "long-result-"));
  const fixture = join(dir, "long-result.jsonl");
  writeFileSync(
    fixture,
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-fake-11" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_0",
          type: "command_execution",
          command: "cat big",
          aggregated_output: "x".repeat(5_000),
          exit_code: 0,
          status: "completed",
        },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
      "",
    ].join("\n"),
  );
  const r = createCodexAdapter({ bin: FAKE, env: { FAKE_CODEX_FIXTURE: fixture } }).start(
    task(),
    repo,
  );
  const done = toolEvents(await collect(r)).find((call) => call.status === "done");
  assert.ok(done !== undefined);
  assert.equal(done.result?.length, 4_000);
  assert.ok(done.result?.endsWith("…"));
});

test("two anonymous calls with identical input get distinct ids and settle one each", async () => {
  const dir = mkdtempSync(join(scratch, "no-id-"));
  const fixture = join(dir, "no-id.jsonl");
  const item = { type: "command_execution", command: "ls", aggregated_output: "", exit_code: 0 };
  writeFileSync(
    fixture,
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-fake-10" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.started", item: { ...item, status: "in_progress" } }),
      JSON.stringify({ type: "item.completed", item: { ...item, status: "completed" } }),
      JSON.stringify({ type: "item.started", item: { ...item, status: "in_progress" } }),
      JSON.stringify({ type: "item.completed", item: { ...item, status: "completed" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
      "",
    ].join("\n"),
  );
  const r = createCodexAdapter({ bin: FAKE, env: { FAKE_CODEX_FIXTURE: fixture } }).start(
    task(),
    repo,
  );
  const calls = toolEvents(await collect(r));
  assert.deepEqual(
    calls.map((call) => [call.id, call.status]),
    [
      ["codex-1", "running"],
      ["codex-1", "done"],
      ["codex-2", "running"],
      ["codex-2", "done"],
    ],
  );
  // Two calls, two ids, and neither is left open at the end of the run.
  assert.deepEqual(new Set(calls.map((call) => call.id)), new Set(["codex-1", "codex-2"]));
  assert.equal(calls.filter((call) => call.status === "running").length, 2);
  assert.equal(calls.filter((call) => call.status === "interrupted").length, 0);
});

test("an MCP failure reads the 0.171.0 { message } error, capped as its result", async () => {
  const dir = mkdtempSync(join(scratch, "mcp-error-"));
  const fixture = join(dir, "mcp-error.jsonl");
  const message = `MCP call failed: ${"x".repeat(5_000)}`;
  writeFileSync(
    fixture,
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-fake-12" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.started",
        item: {
          id: "item_0",
          type: "mcp_tool_call",
          server: "harnessd-memory",
          tool: "search_notes",
          arguments: { query: "adapters" },
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_0",
          type: "mcp_tool_call",
          server: "harnessd-memory",
          tool: "search_notes",
          arguments: { query: "adapters" },
          result: null,
          error: { message },
        },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
      "",
    ].join("\n"),
  );
  const r = createCodexAdapter({ bin: FAKE, env: { FAKE_CODEX_FIXTURE: fixture } }).start(
    task(),
    repo,
  );
  const failed = toolEvents(await collect(r)).at(-1);
  assert.ok(failed !== undefined);
  assert.equal(failed.status, "error");
  assert.equal(failed.result?.length, 4_000);
  assert.ok(failed.result?.endsWith("…"));
  assert.ok(failed.result?.startsWith("MCP call failed: "));
});

test("Codex declares its capabilities and resume matches canResume (MET-279)", () => {
  const adapter = createCodexAdapter();
  assert.deepEqual(CODEX_CAPABILITIES, {
    resume: true,
    interrupt: false,
    readOnly: true,
    streamingDeltas: false,
    models: { kind: "codex-app-server", argv: ["app-server"] },
    effort: CODEX_EFFORTS,
  });
  assert.deepEqual(adapter.capabilities, CODEX_CAPABILITIES);
  assert.equal(adapter.capabilities?.resume, adapter.canResume);
});

test("an unset model adds no --model flag, so no Default id is sent (MET-279)", () => {
  const argv = codexArgs(task(), {}, repo);
  assert.ok(!argv.includes("--model"));
  assert.ok(!argv.includes("Default"));
});

test("a recorded 0.171.0 stream reports its exact usage totals", async () => {
  const { run: r } = run({ fixture: "recorded-0.171.0" });
  const events = await collect(r);
  const result = await r.result;
  // D-032: input excludes cached tokens, cached tokens are reported apart, cacheWrite is 0.
  assert.deepEqual(
    events.filter((e) => e.type === "usage"),
    [{ type: "usage", tokens: { input: 11_591, output: 39, cacheRead: 27_904, cacheWrite: 0 } }],
  );
  assert.deepEqual(result.tokens, {
    input: 11_591,
    output: 39,
    cacheRead: 27_904,
    cacheWrite: 0,
  });
  assert.equal(result.status, "ok");
  // One completed command item is one turn (D-045).
  assert.equal(result.turns, 1);
  assert.equal(result.usageUnknown, undefined);
});

test("a stream cut before turn.completed marks usage unknown and keeps the tool turns", async () => {
  const { run: r } = run({ fixture: "recorded-0.171.0-cut" });
  const events = await collect(r);
  const result = await r.result;
  assert.deepEqual(
    events.filter((e) => e.type === "usage"),
    [],
    "a killed run sends no usage event",
  );
  assert.deepEqual(result.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(result.usageUnknown, true);
  assert.equal(result.turns, 1);
  assert.equal(result.status, "error");
  assert.equal(result.error, "no turn.completed event");
});

test("a run over the turn cap is killed and reports turn cap", async () => {
  const started = Date.now();
  const { run: r } = run({ fixture: "tools", hang: true }, task({ maxTurns: 2 }));
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "turn cap (2 turns)");
  assert.equal(result.reason, "turn_cap");
  // The run ended at the cap, not at its 10 s budget.
  assert.ok(Date.now() - started < 5_000);
});

test("tool summaries stay on one line of at most 120 characters", async () => {
  const dir = mkdtempSync(join(scratch, "long-"));
  const fixture = join(dir, "long.jsonl");
  const command = `echo ${"x".repeat(300)}\nsecond line`;
  writeFileSync(
    fixture,
    `${JSON.stringify({ type: "item.started", item: { id: "i", type: "command_execution", command } })}\n`,
  );
  const r = createCodexAdapter({ bin: FAKE, env: { FAKE_CODEX_FIXTURE: fixture } }).start(
    task(),
    repo,
  );
  const tool = (await collect(r)).find((e) => e.type === "tool");
  assert.ok(tool?.type === "tool");
  assert.equal(tool.summary.length, 120);
  assert.ok(!tool.summary.includes("\n"));
});

test("unknown events, warnings and bad JSON become raw stdout logs", async () => {
  const { run: r } = run({ fixture: "unknown" });
  const events = await collect(r);
  const result = await r.result;
  const lines = readFileSync(join(FIXTURES, "unknown.jsonl"), "utf8").trim().split("\n");
  const logs = events.filter((e) => e.type === "log" && e.stream === "stdout");
  assert.deepEqual(
    logs.map((e) => (e.type === "log" ? e.line : "")),
    [lines[1], lines[4], lines[5], lines[6], lines[7], lines[8]],
  );
  // A reconnect notice and an item warning do not fail a run that completes its turn.
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "Still done.");
});

test("a usage limit ends the run as limited with a reset time", async () => {
  const started = Date.now();
  const { run: r } = run({ fixture: "usage-limit", exit: 1 });
  const result = await r.result;
  assert.equal(result.status, "limited");
  const reset = Date.parse(result.resetAt ?? "");
  assert.ok(reset >= started + 7_200_000 && reset <= Date.now() + 7_200_000);
  assert.equal(result.reason, "usage_limit");
  assert.equal(
    result.error,
    "usage limit reached: You've hit your usage limit. Try again in 2 hours.",
  );
  // MET-353: the raw text that set the limit, for the loop's log line.
  assert.equal(result.limitMessage, "You've hit your usage limit. Try again in 2 hours.");
});

test("a terminal rate limit on stderr ends the run as limited", async () => {
  const result = await run({
    fixture: "empty",
    exit: 1,
    stderr: "Error: HTTP 429 Too Many Requests",
  }).run.result;
  assert.equal(result.status, "limited");
  assert.equal(result.resetAt, undefined);
});

test("a dated Codex retry time is preserved as an ISO timestamp", async () => {
  const result = await run({
    fixture: "empty",
    exit: 1,
    stderr: "You've hit your usage limit. Try again at 2026-11-22T01:15:00Z.",
  }).run.result;
  assert.equal(result.status, "limited");
  assert.equal(result.resetAt, "2026-11-22T01:15:00.000Z");
});

test("an auth failure ends with a clear error and reason auth", async () => {
  // Codex can exit 0 after a failed turn; the turn.failed still makes the run an error.
  const { run: r } = run({ fixture: "auth", exit: 0 });
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.reason, "auth");
  assert.match(result.error ?? "", /^not signed in: unexpected status 401 Unauthorized/);
});

test("any other failed turn keeps its message and sets no reason", async () => {
  const { run: r } = run({ fixture: "failed", exit: 1 });
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "stream closed before response.completed");
  assert.equal(result.reason, undefined);
});

test("a non-zero exit with no events reads the reason from stderr", async () => {
  const auth = await run({
    fixture: "empty",
    exit: 1,
    stderr: "Error: Not logged in. Run codex login.",
  }).run.result;
  assert.equal(auth.status, "error");
  assert.equal(auth.reason, "auth");
  assert.equal(auth.error, "not signed in: Error: Not logged in. Run codex login.");

  const other = await run({ fixture: "empty", exit: 2, stderr: "error: unexpected argument" }).run
    .result;
  assert.equal(other.status, "error");
  assert.equal(other.reason, undefined);
  assert.equal(other.error, "error: unexpected argument");
});

test("exit 0 with no completed turn is not ok", async () => {
  const result = await run({ fixture: "empty", exit: 0 }).run.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "no turn.completed event");
});

test("HARNESSD_CODEX_BIN picks the binary when no bin option is given", async () => {
  const previous = process.env.HARNESSD_CODEX_BIN;
  process.env.HARNESSD_CODEX_BIN = FAKE;
  try {
    const r = createCodexAdapter({
      env: { FAKE_CODEX_FIXTURE: join(FIXTURES, "success.jsonl") },
    }).start(task(), repo);
    assert.equal((await r.result).status, "ok");
  } finally {
    if (previous === undefined) delete process.env.HARNESSD_CODEX_BIN;
    else process.env.HARNESSD_CODEX_BIN = previous;
  }
});

test("the budget timeout kills the run and reports timeout", async () => {
  const { run: r } = run({ fixture: "success", hang: true }, task({ budgetMs: 500 }), {
    killGraceMs: 500,
  });
  const result = await r.result;
  assert.equal(result.status, "timeout");
  assert.equal(result.error, "budget of 500ms exceeded");
  assert.equal(result.reason, undefined);
});

test("cancel() stops the run and reports cancelled", async () => {
  const { run: r } = run({ fixture: "success", hang: true }, task({ budgetMs: 30_000 }));
  for await (const event of r.events) {
    if (event.type === "text") await r.cancel();
  }
  assert.equal((await r.result).status, "cancelled");
});

test("a missing binary is an error, not a throw", async () => {
  const r = createCodexAdapter({ bin: join(scratch, "no-such-codex") }).start(task(), repo);
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.match(result.error ?? "", /ENOENT/);
});

test("codexArgs passes the effort as -c model_reasoning_effort, with the other -c options before -- (MET-343)", () => {
  const tail = (argv: string[]) => argv.slice(BASE.length);
  assert.deepEqual(tail(codexArgs(task({ model: "gpt-6.2-sol", effort: "ultra" }), {}, repo)), [
    "-c",
    "model_reasoning_effort=ultra",
    "--model",
    "gpt-6.2-sol",
    "--",
    "Say hi",
  ]);
  const resumed = codexArgs(task({ effort: "low", resumeSessionId: "s-1" }), {}, repo);
  assert.ok(resumed.indexOf("model_reasoning_effort=low") < resumed.indexOf("--"));
  assert.ok(!codexArgs(task(), {}, repo).some((a) => a.startsWith("model_reasoning_effort")));
});

const MODEL_LIST = readFileSync(join(FIXTURES, "model-list.jsonl"), "utf8");

test("parseCodexModelList reads the model ids and each model's effort levels (MET-343)", () => {
  assert.deepEqual(parseCodexModelList(MODEL_LIST), {
    models: ["gpt-6.2-sol", "gpt-6-luna", "codex-internal"],
    modelEffort: {
      "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "gpt-6-luna": ["low", "medium", "high"],
    },
  });
  assert.equal(parseCodexModelList('{"id":1,"error":{"message":"not signed in"}}\n'), undefined);
  assert.equal(parseCodexModelList("not json\n"), undefined);
});

// A fake app server: answers initialize and model/list from stdin, then exits on stdin's end.
const APP_SERVER = join(scratch, "codex-app-server");
writeFileSync(
  APP_SERVER,
  `#!/usr/bin/env node
const fs = require("node:fs");
const seen = [];
const params = [];
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\\n");
  rest = lines.pop();
  for (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line);
    seen.push(msg.method);
    if (msg.method === "model/list") params.push(msg.params);
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    if (msg.method === "account/rateLimits/read") {
      const result = JSON.parse(fs.readFileSync(process.env.FAKE_LIMITS, "utf8"));
      process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
    }
    if (msg.method === "model/list" && process.env.FAKE_PAGES) {
      // FAKE_PAGES: a JSON list of model/list results; the cursor "p<n>" asks for page n.
      const pages = JSON.parse(fs.readFileSync(process.env.FAKE_PAGES, "utf8"));
      const at = msg.params.cursor ? Number(msg.params.cursor.slice(1)) : 0;
      const page = pages[at];
      if (page === "error") process.stdout.write(JSON.stringify({ id: msg.id, error: { message: "boom" } }) + "\\n");
      else process.stdout.write(JSON.stringify({ id: msg.id, result: page }) + "\\n");
    } else if (msg.method === "model/list") {
      const answer = fs.readFileSync(process.env.FAKE_LIST, "utf8").split("\\n")[2];
      process.stdout.write(answer + "\\n");
    }
  }
});
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), seen, params }));
  process.exit(0);
});
`,
);
chmodSync(APP_SERVER, 0o755);

test("codexModelList starts the app server once, sends model/list on stdin and lets it exit (MET-343)", async () => {
  const record = join(scratch, "app-server-record.json");
  const read = await codexModelList(APP_SERVER, {
    env: { ...process.env, FAKE_LIST: join(FIXTURES, "model-list.jsonl"), FAKE_RECORD: record },
    cwd: repo,
    timeoutMs: 10_000,
  });
  assert.deepEqual(read, {
    models: ["gpt-6.2-sol", "gpt-6-luna", "codex-internal"],
    modelEffort: {
      "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "gpt-6-luna": ["low", "medium", "high"],
    },
  });
  const seen = JSON.parse(readFileSync(record, "utf8"));
  assert.deepEqual(seen, {
    argv: [...CODEX_MODEL_LIST_ARGV],
    seen: ["initialize", "initialized", "model/list"],
    params: [{ includeHidden: true }],
  });
});

const effortOf = (...levels: string[]) => levels.map((reasoningEffort) => ({ reasoningEffort }));

test("codexModelList reads every model/list page on one app server, hidden models last (MET-1040)", async () => {
  const record = join(scratch, "app-server-pages-record.json");
  const pages = join(scratch, "pages.json");
  writeFileSync(
    pages,
    JSON.stringify([
      {
        data: [
          { id: "gpt-a", hidden: false, supportedReasoningEfforts: effortOf("low", "high") },
          { id: "gpt-secret", hidden: true, supportedReasoningEfforts: effortOf("max") },
        ],
        nextCursor: "p1",
      },
      {
        data: [{ id: "gpt-b", hidden: false, supportedReasoningEfforts: effortOf("medium") }],
        nextCursor: null,
      },
    ]),
  );
  const read = await codexModelList(APP_SERVER, {
    env: { ...process.env, FAKE_PAGES: pages, FAKE_RECORD: record },
    cwd: repo,
    timeoutMs: 10_000,
  });
  assert.deepEqual(read, {
    models: ["gpt-a", "gpt-b", "gpt-secret"],
    modelEffort: { "gpt-a": ["low", "high"], "gpt-b": ["medium"], "gpt-secret": ["max"] },
  });
  const seen = JSON.parse(readFileSync(record, "utf8"));
  assert.deepEqual(seen.seen, ["initialize", "initialized", "model/list", "model/list"]);
  assert.deepEqual(seen.params, [{ includeHidden: true }, { includeHidden: true, cursor: "p1" }]);
});

test("codexModelList keeps the pages it read when a later page fails, and fails on page 1 (MET-1040)", async () => {
  const pages = join(scratch, "pages-broken.json");
  writeFileSync(
    pages,
    JSON.stringify([{ data: [{ id: "gpt-a", hidden: false }], nextCursor: "p1" }, "error"]),
  );
  const env = { ...process.env, FAKE_PAGES: pages, FAKE_RECORD: join(scratch, "r1.json") };
  const read = await codexModelList(APP_SERVER, { env, cwd: repo, timeoutMs: 10_000 });
  assert.deepEqual(read, { models: ["gpt-a"], modelEffort: {} });
  writeFileSync(pages, JSON.stringify(["error"]));
  const failed = await codexModelList(APP_SERVER, { env, cwd: repo, timeoutMs: 10_000 });
  assert.deepEqual(failed, { reason: "codex app-server answered model/list with an error" });
});

test("parseCodexModelList lists visible models first, then hidden ones (MET-1040)", () => {
  const page = {
    id: 3,
    result: {
      data: [
        { id: "h1", hidden: true },
        { id: "v1", hidden: false },
        { id: "h2", hidden: true },
        { id: "v2" },
      ],
      nextCursor: "next",
    },
  };
  assert.deepEqual(parseCodexModelList(`${JSON.stringify(page)}\n`, 3), {
    models: ["v1", "v2", "h1", "h2"],
    modelEffort: {},
    nextCursor: "next",
  });
});

test("codexModelList answers a reason when the app server fails or hangs (MET-343)", async () => {
  const failed = await codexModelList(FAKE, {
    env: { ...process.env, FAKE_CODEX_EXIT: "3" },
    cwd: repo,
    timeoutMs: 5_000,
  });
  assert.deepEqual(failed, { reason: "codex app-server exited 3 before it listed models" });
  const hung = await codexModelList(FAKE, {
    env: { ...process.env, FAKE_CODEX_HANG: "1" },
    cwd: repo,
    timeoutMs: 300,
  });
  assert.deepEqual(hung, { reason: "codex app-server timed out after 0.3 s" });
});

// MET-353: a scrubbed real `account/rateLimits/read` answer from codex-cli 0.171.0.
const RATE_LIMITS = join(import.meta.dirname, "fixtures", "codex-rate-limits.json");

test("parseCodexRateLimits maps the rate-limits answer to windows with ISO reset times (MET-353)", () => {
  const result = JSON.parse(readFileSync(RATE_LIMITS, "utf8"));
  assert.deepEqual(parseCodexRateLimits(`${JSON.stringify({ id: 1, result })}\n`), {
    windows: [
      { usedPercent: 37, windowMinutes: 300, resetsAt: "2026-12-01T10:30:04.000Z" },
      { usedPercent: 12, windowMinutes: 10080, resetsAt: "2026-12-08T05:37:10.000Z" },
    ],
  });
  // A window with no reset time keeps its percent; a null window is left out.
  const partial = {
    rateLimits: {
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    },
  };
  assert.deepEqual(parseCodexRateLimits(`${JSON.stringify({ id: 1, result: partial })}\n`), {
    windows: [{ usedPercent: 100, windowMinutes: 300 }],
  });
  assert.equal(parseCodexRateLimits('{"id":1,"error":{"message":"not signed in"}}\n'), undefined);
});

test("codexRateLimits starts the app server once and sends account/rateLimits/read (MET-353)", async () => {
  const record = join(scratch, "rate-limits-record.json");
  const read = await codexRateLimits(APP_SERVER, {
    env: { ...process.env, FAKE_LIMITS: RATE_LIMITS, FAKE_RECORD: record },
    cwd: repo,
    timeoutMs: 10_000,
  });
  assert.ok("windows" in read);
  assert.equal(read.windows.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
    argv: [...CODEX_MODEL_LIST_ARGV],
    seen: ["initialize", "initialized", CODEX_RATE_LIMITS_METHOD],
    params: [],
  });
});

test("codexRateLimits answers a reason when the app server fails or hangs (MET-353)", async () => {
  const failed = await codexRateLimits(FAKE, {
    env: { ...process.env, FAKE_CODEX_EXIT: "3" },
    cwd: repo,
    timeoutMs: 5_000,
  });
  assert.deepEqual(failed, { reason: "codex app-server exited 3 before it read the rate limits" });
  const hung = await codexRateLimits(FAKE, {
    env: { ...process.env, FAKE_CODEX_HANG: "1" },
    cwd: repo,
    timeoutMs: 300,
  });
  assert.deepEqual(hung, { reason: "codex app-server timed out after 0.3 s" });
});

// D-083: these fixtures follow the JSONL shapes of Codex 0.171.0, with ids scrubbed. The
// recorded run has no reasoning items because it was a trivial run, so no summary flag is added.
// Codex 0.171.0 has no subagent tool in `exec`: the subagent fixture follows the
// `collab_tool_call` item shape of the CLI source.
test("a reasoning item emits reasoning with a bold headline and never text (D-083)", async () => {
  const { run: r } = run({ fixture: "reasoning" });
  const events = await collect(r);
  const result = await r.result;
  assert.deepEqual(
    events.filter((e) => e.type === "reasoning"),
    [
      {
        type: "reasoning",
        id: "item_0",
        text: "**Planning the read**\n\nI will open the config, then answer.",
        headline: "Planning the read",
      },
    ],
  );
  // An empty block emits nothing, and nothing falls into the raw log.
  assert.deepEqual(
    events.filter((e) => e.type === "log"),
    [],
  );
  assert.deepEqual(
    events.filter((e) => e.type === "text"),
    [{ type: "text", text: "Done." }],
  );
  assert.equal(result.finalText, "Done.");
  assert.equal(result.turns, undefined);
});

test("item updates of a reasoning item stream only the new text (D-083)", async () => {
  const dir = mkdtempSync(join(scratch, "reasoning-update-"));
  const fixture = join(dir, "r.jsonl");
  const item = (text: string) => ({ id: "item_0", type: "reasoning", text });
  writeFileSync(
    fixture,
    [
      { type: "thread.started", thread_id: "thread-fake-r" },
      { type: "turn.started" },
      { type: "item.updated", item: item("**Plan**") },
      { type: "item.updated", item: item("**Plan** read it") },
      { type: "item.completed", item: item("**Plan** read it") },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n"),
  );
  const r = createCodexAdapter({ bin: FAKE, env: { FAKE_CODEX_FIXTURE: fixture } }).start(
    task(),
    repo,
  );
  const events = await collect(r);
  assert.deepEqual(
    events.filter((e) => e.type === "reasoning_delta"),
    [
      { type: "reasoning_delta", id: "item_0", text: "**Plan**" },
      { type: "reasoning_delta", id: "item_0", text: " read it" },
    ],
  );
  assert.equal(events.filter((e) => e.type === "reasoning").length, 1);
});

test("a todo_list item carries todos from its completed flag and counts no turn (D-083, D-045)", async () => {
  const { run: r } = run({ fixture: "todo" });
  const events = await collect(r);
  const result = await r.result;
  const calls = toolEvents(events);
  assert.deepEqual(
    calls.map((c) => c.status),
    ["running", "done"],
  );
  assert.equal(calls[0]?.kind, "todo");
  assert.equal(calls[0]?.label, "Updated plan");
  assert.deepEqual(calls[0]?.todos, [
    { text: "Write the test", status: "done" },
    { text: "Make it pass", status: "pending" },
  ]);
  assert.deepEqual(calls[1]?.todos, [
    { text: "Write the test", status: "done" },
    { text: "Make it pass", status: "done" },
  ]);
  assert.equal(result.turns, undefined);
});

test("an agent-spawn item is a subagent call (D-083)", async () => {
  const { run: r } = run({ fixture: "subagent" });
  const calls = toolEvents(await collect(r));
  assert.deepEqual(
    calls.map((c) => c.status),
    ["running", "done"],
  );
  for (const c of calls) {
    assert.equal(c.id, "item_0");
    assert.equal(c.kind, "subagent");
    assert.equal(c.label, 'Agent "Find the adapter test files and list them."');
  }
});

test("a shell read is kind read, and a search is kind search (D-083)", async () => {
  const { run: r } = run({ fixture: "recorded-0.171.0" });
  const calls = toolEvents(await collect(r));
  // `/bin/zsh -lc ls` unwraps to `ls`: a listing of the working directory.
  assert.equal(calls[0]?.kind, "search");
  assert.equal(calls[0]?.label, "Listed .");
});

test("a live app-server keeps the isolation and full-access settings (MET-1054)", () => {
  const args = codexSessionArgs({ cwd: "/repo", effort: "high" });
  assert.equal(args[0], "app-server");
  assert.ok(!args.includes("exec"));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(args.includes('sandbox_mode="danger-full-access"'));
  assert.ok(args.includes("tool_output_token_limit=5000"));
  assert.ok(args.includes('projects={"/repo"={trust_level="untrusted"}}'));
  // Codex canonicalizes the cwd, so a symlinked worktree must pass its real path.
  const real = mkdtempSync(join(scratch, "real-"));
  const link = join(scratch, "link");
  symlinkSync(real, link);
  assert.ok(
    codexSessionArgs({ cwd: link }).includes(
      `projects={${JSON.stringify(real)}={trust_level="untrusted"}}`,
    ),
  );
  assert.ok(args.includes("model_reasoning_effort=high"));
  // 0.177.4 rejects these two flags on app-server; the private home is the isolation.
  assert.ok(!args.includes("--ignore-user-config"));
  assert.ok(!args.includes("--ignore-rules"));
});

test("a live app-server gets a private CODEX_HOME with the owner's auth linked in (MET-1054)", () => {
  const source = join(scratch, "codex-source");
  const home = join(scratch, "codex-home");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "auth.json"), '{"token":"fake"}');
  const env = codexSessionEnv({ home, sourceHome: source });
  assert.equal(env.CODEX_HOME, home);
  assert.equal(readFileSync(join(home, "auth.json"), "utf8"), '{"token":"fake"}');
});
