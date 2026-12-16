import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterEvent, Task } from "@harnessd/shared";
import { createAntigravityAdapter, createAntigravityChatSession } from "./antigravity.ts";

const scratch = mkdtempSync(join(tmpdir(), "harnessd-agy-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const bin = join(scratch, "agy");
writeFileSync(
  bin,
  `#!/usr/bin/env node
const fs = require("node:fs");
const fixture = fs.readFileSync(process.env.FAKE_AGY_FIXTURE, "utf8");
if (process.argv.includes("--input-format")) {
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const prompt = JSON.parse(line);
    if (prompt.event === "user") process.stdout.write(fixture.replace('"response":"Built."', '"response":' + JSON.stringify(prompt.message.content)));
  });
} else process.stdout.write(fixture);
if (process.env.FAKE_AGY_FIXTURE.endsWith("turn-cap.jsonl")) setInterval(() => {}, 1000);
`,
  { mode: 0o755 },
);

async function run(fixture: string, task: Partial<Task> = {}) {
  const adapter = createAntigravityAdapter({
    bin,
    home: join(scratch, "agy-home"),
    env: {
      FAKE_AGY_FIXTURE: join(
        import.meta.dirname,
        "../../test/fixtures/antigravity",
        `${fixture}.jsonl`,
      ),
    },
  });
  const started = adapter.start(
    { id: "test", title: "test", prompt: "-leading dash", budgetMs: 10_000, ...task },
    scratch,
  );
  const events: AdapterEvent[] = [];
  for await (const event of started.events) events.push(event);
  return { events, result: await started.result };
}

test("agy streams tools and text, and reports usage separately from cache reads", async () => {
  const { events, result } = await run("success");
  assert.equal(result.status, "ok");
  assert.equal(result.sessionId, "test-conversation");
  assert.equal(result.finalText, "Built.");
  assert.deepEqual(result.tokens, { input: 20, output: 4, cacheRead: 8, cacheWrite: 0 });
  assert.ok(events.some((e) => e.type === "tool" && e.status === "done" && e.result === "clean"));
  assert.ok(events.some((e) => e.type === "text_delta" && e.text === "Built."));
});

test("agy refuses a tool even when the process exits zero", async () => {
  const { events, result } = await run("refused-tool");
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, "error");
  assert.equal(result.error, "tool refused: run_command");
  assert.equal(events.filter((e) => e.type === "tool" && e.status === "error").length, 1);
});

test("agy treats a named tool denial as a refusal even before a successful result", async () => {
  const { events, result } = await run("named-denial");
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, "error");
  assert.equal(result.error, "tool refused: run_command");
  assert.ok(
    events.some((e) => e.type === "tool" && e.name === "run_command" && e.status === "error"),
  );
});

test("agy does not treat Permission denied in successful tool output as a refusal", async () => {
  const { events, result } = await run("permission-output");
  assert.equal(result.status, "ok");
  assert.equal(result.error, undefined);
  assert.ok(
    events.some(
      (e) =>
        e.type === "tool" &&
        e.name === "view_file" &&
        e.status === "done" &&
        e.result?.startsWith("Permission denied"),
    ),
  );
  assert.equal(events.filter((e) => e.type === "tool" && e.status === "error").length, 0);
});

test("agy quota errors carry a reset time and the original diagnostic", async () => {
  const { result } = await run("usage-limit");
  assert.equal(result.status, "limited");
  assert.equal(result.reason, "usage_limit");
  assert.equal(result.resetAt, "2026-12-17T12:00:00.000Z");
  assert.match(result.limitMessage ?? "", /^HTTP 429/);
});

test("agy authentication failures retain their reason", async () => {
  assert.equal((await run("auth")).result.reason, "auth");
});

test("agy kills a running process at the model turn cap", async () => {
  const { result } = await run("turn-cap", { maxTurns: 2 });
  assert.equal(result.reason, "turn_cap");
  assert.equal(result.error, "turn cap (2 turns)");
});

test("agy resumes an explicit conversation with the same run flags", async () => {
  const { events } = await run("success", { resumeSessionId: "previous" });
  const start = events.find((e) => e.type === "start");
  assert.ok(start);
  assert.deepEqual(start.argv.slice(-2), ["--conversation", "previous"]);
  assert.ok(start.argv.includes("--print=-leading dash"));
  assert.ok(start.argv.includes("310s"));
  assert.ok(start.argv.includes("--dangerously-skip-permissions"));
});

test("agy rejects a read-only task before invoking the CLI", async () => {
  const { events, result } = await run("success", { readOnly: true });
  assert.equal(result.status, "error");
  assert.match(result.error ?? "", /read-only/);
  assert.ok(!events.some((e) => e.type === "start"));
});

test("agy chat reads two owner turns through one stdin session", async () => {
  const results: string[] = [];
  let completed: () => void;
  const chat = createAntigravityChatSession(
    {
      bin,
      worktree: scratch,
      killGraceMs: 1,
      env: {
        FAKE_AGY_FIXTURE: join(
          import.meta.dirname,
          "../../test/fixtures/antigravity/success.jsonl",
        ),
      },
      onEvent: ({ result }) => {
        if (result) {
          assert.equal(result.tokens.input, 20);
          results.push(result.finalText ?? "");
          completed();
        }
      },
      log: () => {},
    },
    join(scratch, "chat-home"),
  );
  chat.start();
  try {
    for (const text of ["first", "second"]) {
      const done = new Promise<void>((resolve) => {
        completed = resolve;
      });
      assert.equal(await chat.send(text), true);
      await done;
      assert.equal(chat.sessionId(), "test-conversation");
      assert.equal(chat.live(), true);
    }
    assert.deepEqual(results, ["first", "second"]);
  } finally {
    await chat.stop();
  }
});
