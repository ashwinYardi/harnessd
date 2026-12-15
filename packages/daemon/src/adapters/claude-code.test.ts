import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import {
  type AdapterEvent,
  type AdapterRun,
  CLAUDE_CODE_EFFORTS,
  CLAUDE_CODE_KNOWN_MODELS,
  type Task,
} from "@harnessd/shared";
import {
  CLAUDE_AUTH,
  CLAUDE_CODE_CAPABILITIES,
  CLAUDE_USAGE_ARGV,
  type ClaudeCodeOptions,
  classifyLimit,
  claudeArgs,
  claudeCodeModels,
  claudeSessionArgs,
  claudeUsage,
  createClaudeCodeAdapter,
  NO_MCP_SERVERS,
  parseClaudeHelp,
  parseClaudeUsage,
  parseResetAt,
  parseUsageReset,
  summarizeInput,
} from "./claude-code.ts";
import { killAllLiveRuns } from "./process.ts";

const FAKE = join(import.meta.dirname, "../../test/fixtures/fake-claude.mjs");
const CLAUDE_FIXTURES = join(import.meta.dirname, "../../test/fixtures/claude");
const scratch = mkdtempSync(join(tmpdir(), "harnessd-claude-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function task(overrides: Partial<Task> = {}): Task {
  return { id: "MET-8", title: "Adapter", prompt: "Say hi", budgetMs: 10_000, ...overrides };
}

function start(env: Record<string, string>, t: Task = task(), options: ClaudeCodeOptions = {}) {
  const record = join(scratch, `record-${Math.random().toString(36).slice(2)}.json`);
  const adapter = createClaudeCodeAdapter({
    bin: FAKE,
    ...options,
    env: { ...env, FAKE_CLAUDE_RECORD: record, ...options.env },
  });
  return { adapter, run: adapter.start(t, scratch), record };
}

function run(mode: string, t: Task = task(), options: ClaudeCodeOptions = {}) {
  return start({ FAKE_CLAUDE_MODE: mode }, t, options);
}

/** Replays a transcript under test/fixtures/claude through the real parser (MET-278). */
function replay(fixture: string, exitCode: number, t: Task = task()) {
  return start(
    {
      FAKE_CLAUDE_TRANSCRIPT: join(CLAUDE_FIXTURES, `${fixture}.jsonl`),
      FAKE_CLAUDE_EXIT: String(exitCode),
    },
    t,
  );
}

async function collect(r: AdapterRun): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of r.events) events.push(event);
  return events;
}

function readRecord(path: string): {
  argv: string[];
  cwd: string;
  grandchildPid?: number;
  probe?: string;
  bashMaxOutput?: string;
} {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** What `ps` printed and how it exited, for the liveness classifier. */
interface PsProbe {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** The signal-0 probe and, when it survived, the `ps` probe. */
interface LivenessProbe {
  killError?: unknown;
  ps?: PsProbe;
}

/**
 * True when the pid is alive, false when a probe proved it gone. A probe that failed for
 * any other reason throws, so a cleanup assertion never passes over a process we could not
 * inspect (MET-253).
 */
function classifyLiveness(pid: number, probe: LivenessProbe): boolean {
  if (probe.killError !== undefined) {
    // ESRCH is the only "gone" answer; EPERM means the process exists but is not ours.
    if ((probe.killError as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw probe.killError;
  }
  const ps = probe.ps;
  if (ps === undefined) throw new Error(`could not inspect process ${pid}: ps did not run`);
  const stdout = ps.stdout.trim();
  const stderr = ps.stderr.trim();
  if (ps.error !== undefined || ps.signal !== null || ps.status === null) {
    throw new Error(`could not inspect process ${pid}: ${describePsFailure(ps)}`);
  }
  // ps exits 1 with nothing on either stream when there is no such pid.
  if (ps.status === 1 && stdout === "" && stderr === "") return false;
  if (ps.status !== 0) {
    throw new Error(`could not inspect process ${pid}: ${describePsFailure(ps)}`);
  }
  if (stdout === "") {
    throw new Error(`could not inspect process ${pid}: ps ${describePsFailure(ps)}`);
  }
  return !stdout.startsWith("Z");
}

/** Names the exit status or signal and the stderr of a failed probe (MET-253). */
function describePsFailure(ps: PsProbe): string {
  const parts = [`status ${ps.status ?? "none"}`];
  if (ps.signal !== null) parts.push(`signal ${ps.signal}`);
  if (ps.stderr.trim() !== "") parts.push(`stderr: ${ps.stderr.trim()}`);
  if (ps.error !== undefined) parts.push(`error: ${ps.error.message}`);
  return parts.join(", ");
}

function isAlive(pid: number): boolean {
  let killError: unknown;
  try {
    process.kill(pid, 0);
  } catch (error) {
    killError = error;
  }
  if (killError !== undefined) return classifyLiveness(pid, { killError });
  // An unreaped zombie still answers signal 0. /proc tells them apart on Linux; on macOS,
  // where /proc is absent, `ps` does. A killed run reads as dead once it stops running.
  if (existsSync("/proc/self/stat")) {
    // The entry can vanish between checks once the process is reaped, which means dead.
    try {
      return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return classifyLiveness(pid, {
    ps: {
      status: result.status,
      signal: result.signal,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      ...(result.error === undefined ? {} : { error: result.error }),
    },
  });
}

async function waitDead(pid: number, ms = 2_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

test("classifyLiveness reads a gone pid, a zombie and a failure (MET-253, R1)", () => {
  const ps = (fields: Partial<PsProbe> = {}): PsProbe => ({
    status: 0,
    signal: null,
    stdout: "S+\n",
    stderr: "",
    ...fields,
  });
  // ps found no such pid.
  assert.equal(classifyLiveness(12, { ps: ps({ status: 1, stdout: "" }) }), false);
  // A zombie is dead; a running process is alive.
  assert.equal(classifyLiveness(12, { ps: ps({ stdout: "Z+\n" }) }), false);
  assert.equal(classifyLiveness(12, { ps: ps({ stdout: "S+\n" }) }), true);
  // The only signal-0 "gone" answer is ESRCH; EPERM means the process exists.
  assert.equal(
    classifyLiveness(12, { killError: Object.assign(new Error("gone"), { code: "ESRCH" }) }),
    false,
  );
  assert.throws(
    () =>
      classifyLiveness(12, { killError: Object.assign(new Error("denied"), { code: "EPERM" }) }),
    /denied/,
  );
  // Any other ps failure fails loudly instead of passing a cleanup assertion.
  assert.throws(
    () => classifyLiveness(12, { ps: ps({ status: 1, stdout: "", stderr: "sandbox denied" }) }),
    /process 12.*status 1.*sandbox denied/,
  );
  assert.throws(
    () => classifyLiveness(12, { ps: ps({ status: 2, stdout: "", stderr: "bad usage" }) }),
    /process 12.*status 2.*bad usage/,
  );
  assert.throws(
    () =>
      classifyLiveness(12, {
        ps: ps({ status: null, error: new Error("spawn ps EACCES") }),
      }),
    /spawn ps EACCES/,
  );
});

test("ok run streams events in order and reports totals", async () => {
  const { adapter, run: r } = run("ok");
  assert.equal(adapter.id, "claude-code");
  const events = await collect(r);
  const result = await r.result;

  // stderr arrives on its own pipe, so its position relative to stdout is not fixed.
  const stderr = events.filter((e) => e.type === "log" && e.stream === "stderr");
  assert.deepEqual(stderr, [{ type: "log", stream: "stderr", line: "warning: fake stderr line" }]);
  const ordered = events.filter((e) => !(e.type === "log" && e.stream === "stderr"));
  assert.deepEqual(
    ordered.map((e) => e.type),
    ["start", "text", "usage", "tool", "tool", "text", "usage", "usage", "end"],
  );
  assert.deepEqual(ordered[1], { type: "text", text: "Reading the file." });
  const call = {
    type: "tool",
    id: "tu_1",
    name: "Bash",
    summary: "ls -la src",
    input: { command: "ls -la\n  src" },
    // A newline ends a command, so the second line is a command of its own: a run.
    kind: "run",
    label: "Ran ls -la",
  } as const;
  assert.deepEqual(ordered[3], { ...call, status: "running" });
  assert.deepEqual(ordered[4], { ...call, status: "done", result: "a b" });
  // Running totals count msg_1 once even though its usage repeats on each content block.
  assert.deepEqual(ordered[6], {
    type: "usage",
    tokens: { input: 13, output: 12, cacheRead: 300, cacheWrite: 20 },
    // The latest message's prompt size, not the run's cumulative total.
    contextTokens: 203,
  });
  assert.deepEqual(events.at(-1), { type: "end", result });

  assert.equal(result.status, "ok");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.tokens, { input: 13, output: 12, cacheRead: 300, cacheWrite: 20 });
  assert.equal(result.costUsd, 0.0123);
  assert.equal(result.sessionId, "fake-session-1");
  assert.equal(result.finalText, "Done.");
  assert.equal(result.turns, 2);
  assert.equal(result.error, undefined);
  assert.ok(result.durationMs >= 0);
});

test("the result usage keeps the last model call's context, not the cumulative total", async () => {
  const transcript = join(scratch, `usage-context-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(
    transcript,
    `${[
      {
        type: "system",
        session_id: "ctx-session",
      },
      {
        type: "assistant",
        message: {
          id: "msg_1",
          role: "assistant",
          content: [{ type: "text", text: "Working." }],
          usage: {
            input_tokens: 79_000,
            output_tokens: 20,
            cache_read_input_tokens: 1_000,
            cache_creation_input_tokens: 0,
          },
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        session_id: "ctx-session",
        usage: {
          input_tokens: 160_000,
          output_tokens: 100,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n")}\n`,
  );
  const { run: r } = start({ FAKE_CLAUDE_TRANSCRIPT: transcript, FAKE_CLAUDE_EXIT: "0" }, task());
  const events = await collect(r);
  const usages = events.filter(
    (event): event is Extract<AdapterEvent, { type: "usage" }> => event.type === "usage",
  );
  const last = usages.at(-1);
  assert.ok(last);
  assert.equal(last.contextTokens, 80_000, "the latest model call's prompt size");
  assert.equal(last.tokens.input, 160_000, "accounting stays cumulative");
  await r.result;
});

test("passes prompt, model, permissions and worktree cwd to the CLI", async () => {
  const { run: r, record } = run("ok", task({ prompt: "Fix the bug", model: "sonnet" }), {
    permissionMode: "acceptEdits",
    skipPermissions: true,
  });
  const events = await collect(r);
  const { argv, cwd } = readRecord(record);
  const expected = [
    "-p",
    "Fix the bug",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    NO_MCP_SERVERS,
    "--model",
    "sonnet",
    "--permission-mode",
    "acceptEdits",
    "--dangerously-skip-permissions",
  ];
  assert.deepEqual(argv, expected);
  assert.equal(realpathSync(cwd), realpathSync(scratch));
  const start = events[0];
  assert.equal(start?.type, "start");
  if (start?.type === "start") {
    assert.deepEqual(start.argv, [FAKE, ...expected]);
    assert.equal(start.cwd, scratch);
    assert.equal(start.taskId, "MET-8");
  }
});

test("adds --max-turns and the bash output cap to every run", async () => {
  const { run: r, record } = run("ok", task({ maxTurns: 80 }));
  const result = await r.result;
  const { argv, bashMaxOutput } = readRecord(record);
  assert.deepEqual(argv.slice(-2), ["--max-turns", "80"]);
  assert.equal(bashMaxOutput, "20000");
  assert.equal(result.status, "ok");
});

test("a worktree's run files go in with --settings and --mcp-config (MET-286)", () => {
  const dir = mkdtempSync(join(scratch, "run-files-"));
  // A committed .mcp.json alone is what a run without sync reads.
  writeFileSync(join(dir, ".mcp.json"), '{"mcpServers":{}}\n');
  const before = claudeArgs(task(), {}, dir);
  assert.ok(!before.includes("--settings"));
  assert.equal(before[before.indexOf("--mcp-config") + 1], ".mcp.json");
  mkdirSync(join(dir, ".harnessd-run"));
  writeFileSync(join(dir, ".harnessd-run", "claude-settings.json"), "{}\n");
  writeFileSync(join(dir, ".harnessd-run", "mcp.json"), '{"mcpServers":{}}\n');
  const argv = claudeArgs(task(), {}, dir);
  assert.equal(
    argv[argv.indexOf("--settings") + 1],
    join(dir, ".harnessd-run", "claude-settings.json"),
  );
  assert.equal(argv[argv.indexOf("--mcp-config") + 1], ".harnessd-run/mcp.json");
  assert.ok(argv.includes("--strict-mcp-config"));
});

test("a readOnly task gets read-only tools and no skip-permissions or auto mode (MET-219)", () => {
  const argv = claudeArgs(
    task({ readOnly: true, maxTurns: 12 }),
    { permissionMode: "auto", skipPermissions: true },
    scratch,
  );
  assert.equal(argv[argv.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(
    argv[argv.indexOf("--disallowedTools") + 1],
    "Edit,Write,NotebookEdit,Bash,mcp__harnessd-memory__write_note",
  );
  assert.ok(!argv.includes("--dangerously-skip-permissions"));
  assert.ok(!argv.includes("--permission-mode"));
  for (const flag of ["--setting-sources", "--strict-mcp-config", "--mcp-config"]) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.deepEqual(argv.slice(-2), ["--max-turns", "12"]);
});

test("a read-only reviewer gets the Agent tool and no write tools (MET-223, D-059)", () => {
  const argv = claudeArgs(
    task({ readOnly: true, role: "reviewer", maxTurns: 15 }),
    { permissionMode: "auto", skipPermissions: true },
    scratch,
  );
  const tools = argv[argv.indexOf("--tools") + 1]?.split(",") ?? [];
  assert.deepEqual(tools, ["Read", "Grep", "Glob", "Agent"]);
  assert.equal(
    argv[argv.indexOf("--disallowedTools") + 1],
    "Edit,Write,NotebookEdit,Bash,mcp__harnessd-memory__write_note",
  );
  for (const tool of ["Edit", "Write", "NotebookEdit", "Bash"]) {
    assert.ok(!tools.includes(tool), tool);
  }
  assert.ok(!argv.includes("--dangerously-skip-permissions"));
  assert.ok(!argv.includes("--permission-mode"));
  assert.deepEqual(argv.slice(-2), ["--max-turns", "15"]);
});

test("a chat task gets the full Claude Code toolset and the run's permission mode (D-076)", () => {
  const argv = claudeArgs(
    task({ chat: true, maxTurns: 30 }),
    { permissionMode: "auto", skipPermissions: true },
    scratch,
  );
  for (const flag of ["--tools", "--disallowedTools", "--allowedTools"]) {
    assert.ok(!argv.includes(flag), `no tool limit: ${flag}`);
  }
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "auto");
  assert.ok(argv.includes("--dangerously-skip-permissions"));
  for (const flag of ["--setting-sources", "--strict-mcp-config", "--mcp-config"]) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.deepEqual(argv.slice(-2), ["--max-turns", "30"]);
});

test("a later chat turn resumes with no tool limit and keeps the isolation flags (D-076)", () => {
  const argv = claudeArgs(
    task({ chat: true, readOnly: true, resumeSessionId: "chat-1" }),
    { permissionMode: "acceptEdits" },
    scratch,
  );
  for (const flag of ["--tools", "--disallowedTools", "--allowedTools"]) {
    assert.ok(!argv.includes(flag), `no tool limit: ${flag}`);
  }
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.equal(argv[argv.indexOf("--resume") + 1], "chat-1");
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "project");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(argv.includes("--mcp-config"));
});

test("a task without readOnly keeps today's argv and gains no tool limits", () => {
  const argv = claudeArgs(task(), { permissionMode: "auto", skipPermissions: true }, scratch);
  assert.deepEqual(argv, [
    "-p",
    "Say hi",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    NO_MCP_SERVERS,
    "--permission-mode",
    "auto",
    "--dangerously-skip-permissions",
  ]);
  assert.ok(!argv.includes("--tools"));
  assert.ok(!argv.includes("--disallowedTools"));
});

test("a resumed run adds --resume and keeps every isolation flag and the turn cap", () => {
  const argv = claudeArgs(task({ resumeSessionId: "sess-1", maxTurns: 80 }), {}, scratch);
  assert.equal(argv[argv.indexOf("--resume") + 1], "sess-1");
  for (const flag of ["--setting-sources", "--strict-mcp-config", "--mcp-config"]) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.deepEqual(argv.slice(-2), ["--max-turns", "80"]);
  assert.equal(createClaudeCodeAdapter().canResume, true);
});

test("a live session reads stream-json from stdin, keeps the isolation flags and no tool limit (D-107)", () => {
  const dir = mkdtempSync(join(scratch, "live-"));
  const argv = claudeSessionArgs(
    {
      resumeSessionId: "sess-live",
      model: "opus",
      effort: "high",
      permissionMode: "auto",
      skipPermissions: true,
    },
    dir,
  );
  assert.equal(argv[0], "-p");
  assert.equal(argv[argv.indexOf("--input-format") + 1], "stream-json");
  assert.equal(argv[argv.indexOf("--output-format") + 1], "stream-json");
  assert.ok(argv.includes("--verbose"));
  assert.ok(argv.includes("--include-partial-messages"));
  assert.equal(argv[argv.indexOf("--resume") + 1], "sess-live");
  assert.equal(argv[argv.indexOf("--model") + 1], "opus");
  assert.equal(argv[argv.indexOf("--effort") + 1], "high");
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "auto");
  assert.ok(argv.includes("--dangerously-skip-permissions"));
  // D-031: the owner's user config and MCP servers stay unloaded.
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "project");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(argv.includes("--mcp-config"));
  // D-076 / D-077: the chat has the harness's full toolset, so no tool limit.
  for (const flag of ["--tools", "--disallowedTools", "--allowedTools"]) {
    assert.ok(!argv.includes(flag), `no tool limit: ${flag}`);
  }
});

test("every argv form turns on partial messages and keeps the isolation flags (MET-278)", () => {
  const forms = [
    claudeArgs(task()),
    claudeArgs(
      task({ model: "sonnet" }),
      { model: "opus", permissionMode: "auto", skipPermissions: true },
      scratch,
    ),
    claudeArgs(task({ readOnly: true, maxTurns: 12 }), {}, scratch),
    claudeArgs(task({ readOnly: true, role: "reviewer", maxTurns: 15 }), {}, scratch),
    claudeArgs(task({ resumeSessionId: "sess-1", maxTurns: 80 }), {}, scratch),
  ];
  for (const argv of forms) {
    assert.ok(argv.includes("--include-partial-messages"), argv.join(" "));
    // D-031: the owner's user-level config stays out of every form.
    for (const flag of ["--setting-sources", "--strict-mcp-config", "--mcp-config"]) {
      assert.ok(argv.includes(flag), flag);
    }
  }
});

test("Claude Code declares its capabilities and resume matches canResume (MET-278)", () => {
  const adapter = createClaudeCodeAdapter();
  assert.deepEqual(CLAUDE_CODE_CAPABILITIES, {
    resume: true,
    interrupt: false,
    readOnly: true,
    streamingDeltas: true,
    models: { kind: "claude-help", argv: ["--help"] },
    effort: CLAUDE_CODE_EFFORTS,
  });
  assert.deepEqual(adapter.capabilities, CLAUDE_CODE_CAPABILITIES);
  assert.equal(adapter.capabilities?.resume, adapter.canResume);
});

function toolEvents(events: AdapterEvent[]): Extract<AdapterEvent, { type: "tool" }>[] {
  const calls: Extract<AdapterEvent, { type: "tool" }>[] = [];
  for (const event of events) if (event.type === "tool") calls.push(event);
  return calls;
}

// Fixtures under test/fixtures/claude are built from the CLI's stream-json shapes, not from a
// user's recording: ids, paths and text are fixture values, never personal data.
test("replays text deltas and still emits the finished block (MET-278)", async () => {
  const { run: r } = replay("deltas", 0);
  const events = await collect(r);
  const result = await r.result;

  const deltas: string[] = [];
  for (const event of events) if (event.type === "text_delta") deltas.push(event.text);
  assert.deepEqual(deltas, ["Reading ", "the file."]);
  // The finished block still emits `text`, and only finished text reaches finalText.
  assert.deepEqual(
    events.filter((event) => event.type === "text"),
    [{ type: "text", text: "Reading the file." }],
  );
  // message_start, content_block_start, content_block_stop and message_delta stayed silent.
  assert.deepEqual(toolEvents(events), []);
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "Reading the file.");
  assert.equal(result.turns, 1);
  assert.deepEqual(result.tokens, { input: 12, output: 4, cacheRead: 100, cacheWrite: 20 });
});

test("replays a tool_use paired with done and error tool_results (MET-278)", async () => {
  const { run: r } = replay("tool-pair", 0);
  const events = await collect(r);
  const result = await r.result;

  const bash = {
    type: "tool",
    id: "tu_1",
    name: "Bash",
    summary: "cat notes.txt",
    input: { command: "cat notes.txt" },
    kind: "read",
    label: "Read notes.txt",
  } as const;
  const read = {
    type: "tool",
    id: "tu_2",
    name: "Read",
    summary: "/worktree/missing.ts",
    input: { file_path: "/worktree/missing.ts" },
    kind: "read",
    label: "Read missing.ts",
  } as const;
  assert.deepEqual(toolEvents(events), [
    { ...bash, status: "running" },
    { ...bash, status: "done", result: "line one\nline two" },
    { ...read, status: "running" },
    // A text-block result joins its blocks; is_error makes it an error result.
    { ...read, status: "error", result: "File does not exist\n/worktree/missing.ts" },
  ]);
  assert.equal(result.status, "ok");
  assert.equal(result.finalText, "One call failed.");
});

test("a crash mid-call settles the open tool call as interrupted before end (MET-278)", async () => {
  const { run: r } = replay("crash-mid-call", 2);
  const events = await collect(r);
  const result = await r.result;

  const call = {
    type: "tool",
    id: "tu_9",
    name: "Bash",
    summary: "pnpm test",
    input: { command: "pnpm test" },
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

test("cuts a tool result at TOOL_RESULT_MAX and marks the cut (MET-278)", async () => {
  // A CLI-shaped transcript written here, so no huge fixture sits in the repo.
  const transcript = join(scratch, "long-tool-result.jsonl");
  const long = "x".repeat(5_000);
  writeFileSync(
    transcript,
    [
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_1",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_long", name: "Bash", input: { command: "cat big" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_long", content: long }],
        },
      }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" }),
      "",
    ].join("\n"),
  );
  const { run: r } = start({ FAKE_CLAUDE_TRANSCRIPT: transcript, FAKE_CLAUDE_EXIT: "0" });
  const events = await collect(r);
  const done = toolEvents(events).find((event) => event.status === "done");
  assert.ok(done !== undefined);
  assert.equal(done.result?.length, 4_000);
  assert.ok(done.result?.endsWith("…"));
});

test("an error_max_turns result is an error with turn cap and reason turn_cap", async () => {
  const { run: r } = run("max-turns", task({ maxTurns: 80 }));
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "turn cap (80 turns)");
  assert.equal(result.reason, "turn_cap");
});

test("omits --model and permission flags when not configured", async () => {
  const { run: r, record } = run("ok");
  await r.result;
  const { argv } = readRecord(record);
  assert.deepEqual(argv, [
    "-p",
    "Say hi",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    NO_MCP_SERVERS,
  ]);
  // No harness ever gets a made-up "Default" model (MET-278).
  assert.ok(!argv.includes("--model"));
});

test("every run skips the owner's user-level config (D-031)", () => {
  const isolation = [
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    ".mcp.json",
  ];
  const plain = claudeArgs(task());
  const full = claudeArgs(task({ model: "sonnet" }), { permissionMode: "auto" });
  for (const argv of [plain, full]) {
    const at = argv.indexOf("--setting-sources");
    assert.deepEqual(argv.slice(at, at + isolation.length), isolation);
    assert.ok(!argv.includes("--bare"), "--bare skips skill hooks and keychain sign-in");
    assert.ok(!argv.includes("--safe-mode"), "--safe-mode drops project skills and hooks");
  }
  assert.deepEqual(full.slice(-4), ["--model", "sonnet", "--permission-mode", "auto"]);
});

test("--mcp-config names the worktree's .mcp.json only when it exists", () => {
  const repo = mkdtempSync(join(scratch, "repo-"));
  const mcpArg = (argv: string[]) => argv[argv.indexOf("--mcp-config") + 1];
  // claude exits with "MCP config file not found" for a missing path, so no file means no servers.
  assert.equal(mcpArg(claudeArgs(task(), {}, repo)), NO_MCP_SERVERS);
  assert.deepEqual(JSON.parse(NO_MCP_SERVERS), { mcpServers: {} });
  writeFileSync(join(repo, ".mcp.json"), '{"mcpServers":{}}');
  assert.equal(mcpArg(claudeArgs(task(), {}, repo)), ".mcp.json");
});

test("adapter model applies when the task sets none", async () => {
  const { run: r, record } = run("ok", task(), { model: "opus" });
  await r.result;
  assert.deepEqual(readRecord(record).argv.slice(-2), ["--model", "opus"]);
});

test("HARNESSD_CLAUDE_BIN picks the binary when no bin option is given", async () => {
  const previous = process.env.HARNESSD_CLAUDE_BIN;
  process.env.HARNESSD_CLAUDE_BIN = FAKE;
  try {
    const r = createClaudeCodeAdapter({ env: { FAKE_CLAUDE_MODE: "ok" } }).start(task(), scratch);
    assert.equal((await r.result).status, "ok");
  } finally {
    if (previous === undefined) delete process.env.HARNESSD_CLAUDE_BIN;
    else process.env.HARNESSD_CLAUDE_BIN = previous;
  }
});

test("non-zero exit is an error", async () => {
  const { run: r } = run("error");
  const events = await collect(r);
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.exitCode, 1);
  assert.equal(result.error, "error_during_execution");
  assert.deepEqual(result.tokens, { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 });
  assert.equal(result.turns, undefined, "no num_turns in the result event");
  assert.equal(events.at(-1)?.type, "end");
});

test("malformed and unknown lines become stdout logs without breaking the run", async () => {
  const { run: r } = run("malformed");
  const events = await collect(r);
  const result = await r.result;
  const logs = events.filter((e) => e.type === "log" && e.stream === "stdout");
  assert.deepEqual(logs, [
    { type: "log", stream: "stdout", line: "this is not json" },
    { type: "log", stream: "stdout", line: "[1,2]" },
  ]);
  assert.equal(result.status, "ok");
  assert.equal(result.tokens.output, 12);
});

test("timeout kills the process tree with SIGTERM", async () => {
  const budgetMs = 1_000;
  const killGraceMs = 2_000;
  const { run: r, record } = run("hang", task({ budgetMs }), { killGraceMs });
  const result = await r.result;
  assert.equal(result.status, "timeout");
  assert.equal(result.exitCode, null);
  assert.ok(result.durationMs >= budgetMs - 50, `ran ${result.durationMs}ms`);
  // The fake obeys SIGTERM, so it never waits for the grace period.
  assert.ok(result.durationMs < budgetMs + killGraceMs, `ran ${result.durationMs}ms`);
  const { grandchildPid } = readRecord(record);
  assert.ok(grandchildPid !== undefined);
  assert.ok(await waitDead(grandchildPid), "grandchild still running");
});

test("a stall stops the run with reason stalled and kills a detached grandchild (D-048)", async () => {
  const { run: r, record } = run("silent", task({ budgetMs: 30_000 }), {
    stallMs: 250,
    killGraceMs: 500,
  });
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "stalled (no output for 10 min)");
  assert.equal(result.reason, "stalled");
  assert.ok(result.durationMs < 5_000, `ran ${result.durationMs}ms`);
  const { grandchildPid } = readRecord(record);
  assert.ok(grandchildPid !== undefined);
  assert.ok(await waitDead(grandchildPid, 5_000), "the detached grandchild outlived the stall");
});

test("timeout escalates to SIGKILL after the grace period", async () => {
  const budgetMs = 1_000;
  const killGraceMs = 300;
  const { run: r, record } = run("hang-stubborn", task({ budgetMs }), { killGraceMs });
  const result = await r.result;
  assert.equal(result.status, "timeout");
  assert.equal(result.error, "budget of 1000ms exceeded");
  assert.ok(result.durationMs >= budgetMs + killGraceMs - 50, `ran ${result.durationMs}ms`);
  assert.ok(result.durationMs < budgetMs + killGraceMs + 1_500, `ran ${result.durationMs}ms`);
  const { grandchildPid } = readRecord(record);
  assert.ok(grandchildPid !== undefined);
  assert.ok(await waitDead(grandchildPid), "grandchild still running");
});

test("cancel() stops the run and reports cancelled", async () => {
  const { run: r } = run("hang", task({ budgetMs: 30_000 }));
  const seen: AdapterEvent["type"][] = [];
  for await (const event of r.events) {
    seen.push(event.type);
    if (event.type === "text") await r.cancel();
  }
  const result = await r.result;
  assert.equal(result.status, "cancelled");
  assert.equal(seen.at(-1), "end");
  assert.ok(result.durationMs < 30_000);
  await r.cancel(); // no-op once finished
});

test("a run left live when the daemon exits is killed with its whole group", async () => {
  const { run: r, record } = run("hang-stubborn", task({ budgetMs: 60_000 }), {
    killGraceMs: 10_000,
  });
  // The fake writes the grandchild pid from its own process, so the tree exists before the kill.
  const deadline = Date.now() + 2_000;
  let grandchild: number | undefined;
  while (grandchild === undefined && Date.now() < deadline) {
    try {
      grandchild = (readRecord(record) as { grandchildPid?: number }).grandchildPid;
    } catch {
      grandchild = undefined;
    }
    if (grandchild === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(grandchild !== undefined, "the fake wrote its grandchild pid");

  killAllLiveRuns();

  const result = await r.result;
  assert.notEqual(result.status, "ok");
  assert.ok(await waitDead(grandchild), "the grandchild outlived the daemon");
});

test("a missing binary is an error, not a throw", async () => {
  const r = createClaudeCodeAdapter({ bin: join(scratch, "no-such-claude") }).start(
    task(),
    scratch,
  );
  const events = await collect(r);
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.exitCode, null);
  assert.match(result.error ?? "", /ENOENT/);
  assert.deepEqual(
    events.map((e) => e.type),
    ["end"],
  );
});

test("summarizeInput prefers a descriptive key and stays short", () => {
  assert.equal(summarizeInput({ file_path: "/a/b.ts", content: "x" }), "/a/b.ts");
  assert.equal(summarizeInput({ todos: [1] }), '{"todos":[1]}');
  assert.equal(summarizeInput(undefined), "");
  const long = summarizeInput({ command: "x".repeat(500) });
  assert.equal(long.length, 120);
  assert.ok(long.endsWith("…"));
});

test("a task's env reaches the child over the adapter's env", async () => {
  const { run: r, record } = run("ok", task({ env: { FAKE_CLAUDE_PROBE: "from-task" } }), {
    env: { FAKE_CLAUDE_PROBE: "from-adapter" },
  });
  assert.equal((await r.result).status, "ok");
  assert.equal(readRecord(record).probe, "from-task");
});

/** No failed run may report the bare subtype: that is how "failed (error: success)" happened. */
function assertRealReason(error: string | undefined): void {
  assert.ok(error !== undefined && error.trim() !== "", "a failed run needs a reason");
  assert.notEqual(error, "success");
  assert.doesNotMatch(error, /^(error: )?success$/);
}

// Recorded lines Claude Code prints when a limit stops a run, from the result event or stderr.
const LIMIT_FIXTURES = [
  "Claude AI usage limit reached|1763660400",
  "You've hit your limit · resets 7pm (America/New_York)",
  "5-hour limit reached ∙ resets 3am",
  'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}',
  "Request rejected (429) · rate limit exceeded",
  "HTTP 429 Too Many Requests",
  'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  'API Error (api_error): {"message":"Overloaded"}',
];

test("classifyLimit matches every recorded limit message", () => {
  for (const line of LIMIT_FIXTURES) assert.ok(classifyLimit(line), line);
});

test("classifyLimit ignores ordinary failures", () => {
  for (const line of [
    "error_during_execution",
    "API Error: 500 internal server error",
    "Error: invalid model name",
    "Tests failed: 429 passed, 3 failed",
    "Added rate limit handling to the API client",
    "The rate limiter test failed",
    "",
  ]) {
    assert.equal(classifyLimit(line), undefined, line);
  }
});

test("parseResetAt reads a unix epoch after a pipe", () => {
  const now = new Date("2026-11-20T17:37:00Z");
  assert.equal(
    parseResetAt("Claude AI usage limit reached|1763660400", now),
    new Date(1763660400 * 1000).toISOString(),
  );
});

test("parseResetAt reads a millisecond epoch too", () => {
  const now = new Date("2026-11-20T17:37:00Z");
  assert.equal(parseResetAt("limit|1763660400000", now), new Date(1763660400000).toISOString());
});

test("parseResetAt reads a clock time as the next one after now", () => {
  const now = new Date("2026-11-20T17:37:00Z");
  assert.equal(parseResetAt("resets 7pm (UTC)", now), "2026-11-20T19:00:00.000Z");
  assert.equal(parseResetAt("resets 19:00", now), "2026-11-20T19:00:00.000Z");
  // Already past today, so tomorrow.
  assert.equal(parseResetAt("5-hour limit reached ∙ resets 3am", now), "2026-11-21T03:00:00.000Z");
  assert.equal(parseResetAt("resets 5:30pm", now), "2026-11-21T17:30:00.000Z");
  assert.equal(parseResetAt("resets 12am (UTC)", now), "2026-11-21T00:00:00.000Z");
  // New York is UTC-5 in November: 7pm there is 00:00 UTC the next day.
  assert.equal(
    parseResetAt("You've hit your limit · resets 7pm (America/New_York)", now),
    "2026-11-21T00:00:00.000Z",
  );
  // 1pm New York (18:00 UTC) is still ahead of now.
  assert.equal(parseResetAt("resets 1pm (America/New_York)", now), "2026-11-20T18:00:00.000Z");
});

test("parseResetAt leaves the time unset when nothing parses", () => {
  const now = new Date("2026-11-20T17:37:00Z");
  assert.equal(parseResetAt("usage limit reached", now), undefined);
  assert.equal(parseResetAt("resets 7pm (Nowhere/Atlantis)", now), undefined);
  assert.equal(parseResetAt("resets 25:00", now), undefined);
  assert.equal(parseResetAt("rate limit|abc", now), undefined);
});

test("a limit in the result event ends the run as limited with the reset time", async () => {
  const { run: r } = run("limit-result");
  const result = await r.result;
  assert.equal(result.status, "limited");
  assert.equal(result.resetAt, new Date(1763660400 * 1000).toISOString());
  assert.equal(result.error, "Claude AI usage limit reached|1763660400");
  // MET-353: the raw text that set the limit, for the loop's log line.
  assert.equal(result.limitMessage, "Claude AI usage limit reached|1763660400");
});

test("a reset time beyond the error summary survives a long limit message", async () => {
  const { run: r } = run("limit-result-long");
  const result = await r.result;
  assert.equal(result.status, "limited");
  assert.equal(result.resetAt, "2025-11-20T17:40:00.000Z");
  assert.match(result.error ?? "", /…$/);
});

test("a limit on stderr ends the run as limited", async () => {
  const { run: r } = run("limit-stderr");
  const result = await r.result;
  assert.equal(result.status, "limited");
  assert.equal(result.resetAt, undefined);
  assert.match(result.error ?? "", /rate_limit_error/);
  assert.match(result.limitMessage ?? "", /rate_limit_error/);
});

test("a retried rate limit in a run that succeeds stays ok", async () => {
  const { run: r } = run("rate-limit-ok");
  const result = await r.result;
  assert.equal(result.status, "ok");
  assert.equal(result.error, undefined);
});

test("an earlier retried 429 on stderr does not hide a real failure", async () => {
  const { run: r } = run("rate-limit-then-error");
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "Error: invalid model name");
});

test("a budget timeout beats a limit", async () => {
  const { run: r } = run("limit-hang", task({ budgetMs: 500 }), { killGraceMs: 300 });
  const result = await r.result;
  assert.equal(result.status, "timeout");
  assert.equal(result.resetAt, undefined);
});

test("cancel beats a limit", async () => {
  const { run: r } = run("limit-hang", task({ budgetMs: 30_000 }));
  for await (const event of r.events) {
    if (event.type === "text") await r.cancel();
  }
  const result = await r.result;
  assert.equal(result.status, "cancelled");
  assert.equal(result.resetAt, undefined);
});

test("is_error with subtype success reports the result text, never 'success'", async () => {
  const { run: r } = run("error-success");
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "API Error: 500 internal server error");
  assertRealReason(result.error);
});

test("stderr explains an empty error result with a generic failure subtype", async () => {
  const { run: r } = run("error-stderr");
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.error, "Error: invalid model name");
});

test("no failed run reports 'success' or 'error: success' as its reason", async () => {
  for (const mode of ["error", "error-success", "error-stderr", "limit-result", "limit-stderr"]) {
    const { run: r } = run(mode);
    const result = await r.result;
    assert.notEqual(result.status, "ok", mode);
    assertRealReason(result.error);
    assert.doesNotMatch(`${result.status}: ${result.error}`, /^error: success$/, mode);
  }
});

test("claudeArgs passes --effort after --model, and omits it when unset (MET-343)", () => {
  const t = { id: "t", title: "t", prompt: "p", budgetMs: 1_000 };
  const argv = claudeArgs({ ...t, model: "opus", effort: "xhigh" });
  const at = argv.indexOf("--effort");
  assert.deepEqual(argv.slice(at - 2, at + 2), ["--model", "opus", "--effort", "xhigh"]);
  assert.ok(!claudeArgs(t).includes("--effort"));
});

// The shape of `claude --help` on 2.1.329: option, then wrapped description lines.
const HELP = [
  "Usage: claude [options] [command] [prompt]",
  "",
  "Options:",
  "  --effort <level>             Effort for the session",
  "                               (low, medium, high, xhigh, max)",
  "  --fallback-model <model>     Models to try when the main one is busy,",
  "                               such as 'haiku'",
  "  --model <model>              The session's model. An alias (e.g.",
  "                               'fable', 'opus', or 'sonnet') or a full",
  "                               model name.",
  "  -n, --name <name>            A display name ('ignored')",
].join("\n");

test("parseClaudeHelp reads the model aliases and effort levels the CLI names (MET-343)", () => {
  assert.deepEqual(parseClaudeHelp(HELP), {
    models: ["fable", "opus", "sonnet"],
    effort: ["low", "medium", "high", "xhigh", "max"],
  });
  assert.deepEqual(parseClaudeHelp("Usage: claude\n"), { models: [], effort: [] });
});

test("a sign-in failure in the result event is reason auth, through the real parser (MET-1040)", async () => {
  const { run: r } = replay("auth-invalid-key", 1);
  const result = await r.result;
  assert.equal(result.status, "error");
  assert.equal(result.reason, "auth");
  assert.match(result.error ?? "", /Invalid API key/);
  // An unknown model is not a sign-in failure.
  assert.equal(
    CLAUDE_AUTH.test(
      "There's an issue with the selected model (claude-nope-9). It may not exist or you may not have access to it.",
    ),
    false,
  );
  for (const text of ["Not logged in · Please run /login", "OAuth token has expired", "401"]) {
    assert.equal(CLAUDE_AUTH.test(text), true, text);
  }
});

test("claudeCodeModels lists the --help aliases, then the known full ids, with no duplicates (MET-1040)", () => {
  assert.deepEqual(claudeCodeModels(["fable", "opus", "claude-opus-5-5", "sonnet"]), [
    "fable",
    "opus",
    "claude-opus-5-5",
    "sonnet",
    "claude-fable-5-2",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]);
  // A help with no aliases still lists the full ids.
  assert.deepEqual(claudeCodeModels([]), [...CLAUDE_CODE_KNOWN_MODELS]);
});

// MET-353: a scrubbed real `claude -p /usage --output-format json` answer from 2.1.329.
const USAGE = readFileSync(join(import.meta.dirname, "fixtures", "claude-usage.json"), "utf8");

test("parseClaudeUsage reads each /usage window with its percent, length and reset (MET-353)", () => {
  // 2026-12-01 09:00 UTC is 14:30 in Asia/Calcutta (UTC+5:30).
  const now = new Date("2026-12-01T09:00:00Z");
  assert.deepEqual(parseClaudeUsage(USAGE, now), {
    windows: [
      {
        usedPercent: 25,
        windowMinutes: 300,
        label: "Current session",
        resetsAt: "2026-12-01T10:29:00.000Z",
      },
      {
        usedPercent: 41,
        windowMinutes: 10080,
        label: "Current week (all models)",
        resetsAt: "2026-12-03T09:59:00.000Z",
      },
      {
        usedPercent: 0,
        windowMinutes: 10080,
        label: "Current week (Fable)",
        resetsAt: "2026-12-03T10:00:00.000Z",
      },
    ],
  });
});

test("parseClaudeUsage answers a reason for an error, no JSON or no window (MET-353)", () => {
  const now = new Date("2026-12-01T09:00:00Z");
  assert.deepEqual(parseClaudeUsage("nope", now), {
    reason: "claude /usage did not answer JSON",
  });
  assert.deepEqual(parseClaudeUsage('{"is_error":true,"result":"Not logged in"}', now), {
    reason: "claude /usage failed: Not logged in",
  });
  assert.deepEqual(parseClaudeUsage('{"result":"Unknown command: /usage"}', now), {
    reason: "claude /usage named no limit window",
  });
});

test("parseUsageReset reads a clock time, a date and a year (MET-353)", () => {
  const now = new Date("2026-12-01T09:00:00Z");
  assert.equal(parseUsageReset("4pm (UTC)", now), "2026-12-01T16:00:00.000Z");
  // A clock time already past today is tomorrow's.
  assert.equal(parseUsageReset("8:30am (UTC)", now), "2026-12-02T08:30:00.000Z");
  assert.equal(parseUsageReset("Jan 2 at 1:00am (UTC)", now), "2027-01-02T01:00:00.000Z");
  assert.equal(parseUsageReset("Dec 3, 2026 at 3:29pm (UTC)", now), "2026-12-03T15:29:00.000Z");
  assert.equal(parseUsageReset("3pm (Nowhere/Atlantis)", now), undefined);
  assert.equal(parseUsageReset("soon", now), undefined);
});

test("claudeUsage runs the fixed /usage argv once and maps its failures (MET-353)", async () => {
  const seen: Array<{ cmd: string; args: readonly string[] }> = [];
  const answer =
    (code: number, stdout = "") =>
    async (cmd: string, args: readonly string[]) => {
      seen.push({ cmd, args });
      return { code, stdout, stderr: "secret-looking stderr" };
    };
  const base = { env: {}, cwd: "/tmp", timeoutMs: 5_000 };
  const ok = await claudeUsage("/bin/claude", { ...base, exec: answer(0, USAGE) });
  assert.ok("windows" in ok && ok.windows.length === 3);
  assert.deepEqual(seen[0], { cmd: "/bin/claude", args: CLAUDE_USAGE_ARGV });
  // No model turn: print mode runs the local /usage command, saves no session, reads no settings.
  assert.deepEqual(CLAUDE_USAGE_ARGV.slice(0, 5), [
    "-p",
    "/usage",
    "--output-format",
    "json",
    "--no-session-persistence",
  ]);
  assert.deepEqual(await claudeUsage("/bin/claude", { ...base, exec: answer(124) }), {
    reason: "claude /usage timed out after 5 s",
  });
  assert.deepEqual(await claudeUsage("/bin/claude", { ...base, exec: answer(1) }), {
    reason: "claude /usage exited 1",
  });
});

// D-083: these fixtures follow the stream-json shapes of Claude Code 2.1.329, with ids and
// paths scrubbed, the same as the fixtures above.
test("replays reasoning deltas and finished thinking blocks (D-083)", async () => {
  const { run: r } = replay("reasoning", 0);
  const events = await collect(r);
  const result = await r.result;

  const deltas = events.filter((e) => e.type === "reasoning_delta");
  assert.deepEqual(deltas, [
    { type: "reasoning_delta", id: "msg_1:thinking-0", text: "I should read " },
    { type: "reasoning_delta", id: "msg_1:thinking-0", text: "the config first." },
  ]);
  // The finished block carries the same id and a first-sentence headline. The empty and the
  // redacted block emit nothing.
  assert.deepEqual(
    events.filter((e) => e.type === "reasoning"),
    [
      {
        type: "reasoning",
        id: "msg_1:thinking-0",
        text: "I should read the config first. Then I will answer.",
        headline: "I should read the config first.",
      },
    ],
  );
  // Reasoning never reaches text, text_delta or finalText.
  const shown = events.flatMap((e) =>
    e.type === "text" || e.type === "text_delta" ? [e.text] : [],
  );
  assert.ok(shown.every((t) => !t.includes("config")));
  assert.equal(result.finalText, "Done.");
});

test("TodoWrite carries kind todo and its todos (D-083)", async () => {
  const { run: r } = replay("todo", 0);
  const calls = toolEvents(await collect(r));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.kind, "todo");
    assert.equal(call.label, "Updated plan");
    assert.deepEqual(call.todos, [
      { text: "Write the test", status: "done" },
      { text: "Make it pass", status: "in_progress" },
      { text: "Run lint", status: "pending" },
    ]);
  }
  assert.deepEqual(
    calls.map((c) => c.status),
    ["running", "done"],
  );
});

test("a subagent's own calls nest under its Task call (D-083)", async () => {
  const { run: r } = replay("subagent", 0);
  const calls = toolEvents(await collect(r));
  const task = calls.filter((c) => c.id === "toolu_task1");
  const child = calls.filter((c) => c.id === "toolu_child1");
  assert.deepEqual(
    task.map((c) => c.status),
    ["running", "done"],
  );
  for (const c of task) {
    assert.equal(c.kind, "subagent");
    assert.equal(c.label, 'Agent "Find the adapter tests"');
    assert.equal(c.parentId, undefined);
  }
  assert.deepEqual(
    child.map((c) => c.status),
    ["running", "done"],
  );
  for (const c of child) {
    assert.equal(c.kind, "search");
    assert.equal(c.label, 'Searched "adapter"');
    assert.equal(c.parentId, "toolu_task1");
  }
});
