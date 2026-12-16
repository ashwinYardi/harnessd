import assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessId, LimitRead } from "@harnessd/shared";
import { classifyLimit, createLimitReader, harnessLimitSources } from "./limit-read.ts";

const RESET_A = "2026-12-01T10:30:00.000Z";
const RESET_B = "2026-12-01T12:00:00.000Z";

test("classifyLimit: every window below 100 percent is room (MET-353)", () => {
  const read: LimitRead = {
    windows: [
      { usedPercent: 99, windowMinutes: 300, resetsAt: RESET_A },
      { usedPercent: 0, windowMinutes: 10080 },
    ],
  };
  assert.deepEqual(classifyLimit(read), { kind: "room" });
});

test("classifyLimit: a reached limit ends at the latest reset among the reached windows", () => {
  const read: LimitRead = {
    windows: [
      { usedPercent: 100, windowMinutes: 300, resetsAt: RESET_A },
      { usedPercent: 104, windowMinutes: 10080, resetsAt: RESET_B },
      // Not reached, so its later reset does not count.
      { usedPercent: 50, windowMinutes: 10080, resetsAt: "2026-12-09T00:00:00.000Z" },
    ],
  };
  assert.deepEqual(classifyLimit(read), { kind: "reached", until: RESET_B });
});

test("classifyLimit: a reached window with no reset time, a failure or no window is unknown", () => {
  assert.equal(
    classifyLimit({ windows: [{ usedPercent: 100, windowMinutes: 300 }] }).kind,
    "unknown",
  );
  assert.deepEqual(classifyLimit({ reason: "codex is not on PATH" }), {
    kind: "unknown",
    reason: "codex is not on PATH",
  });
  assert.equal(classifyLimit({ windows: [] }).kind, "unknown");
});

test("the reader shares a read in flight, so one Recheck starts one process (MET-353)", async () => {
  let calls = 0;
  let finish: (read: LimitRead) => void = () => undefined;
  const reader = createLimitReader({
    sources: {
      codex: () => {
        calls++;
        return new Promise((done) => {
          finish = done;
        });
      },
    },
  });
  const heard: Array<[HarnessId, LimitRead]> = [];
  reader.onRead((harness, read) => heard.push([harness, read]));
  const a = reader.read("codex");
  const b = reader.read("codex");
  finish({ windows: [{ usedPercent: 10, windowMinutes: 300 }] });
  assert.deepEqual(await a, await b);
  assert.equal(calls, 1);
  // Each finished read is heard once, whoever started it.
  assert.equal(heard.length, 1);
  // The next read starts a new process.
  const c = reader.read("codex");
  finish({ reason: "x" });
  await c;
  assert.equal(calls, 2);
});

test("the reader gives each read the 5 s status limit and fails a source that hangs", async () => {
  let given = 0;
  const reader = createLimitReader({
    sources: {
      codex: (timeoutMs) => {
        given = timeoutMs;
        return new Promise(() => undefined);
      },
    },
    timeoutMs: 50,
  });
  assert.deepEqual(await reader.read("codex"), {
    reason: "the limit read timed out after 0.05 s",
  });
  assert.equal(given, 50);
  assert.equal(createLimitReader({ sources: {} }).has("codex"), false);
});

test("a source that throws is a failed read, and a harness with no source reads none", async () => {
  const reader = createLimitReader({
    sources: { codex: () => Promise.reject(new Error("boom")) },
  });
  assert.deepEqual(await reader.read("codex"), { reason: "the limit read failed: boom" });
  assert.equal(reader.has("opencode"), false);
  assert.deepEqual(await reader.read("opencode"), { reason: "this harness has no limit read" });
});

test("the real sources include the Antigravity account quota read (D-078)", async () => {
  const sources = harnessLimitSources({
    env: { PATH: "/nowhere" },
    cwd: "/tmp",
    config: async () => undefined,
    isExecutable: async () => false,
  });
  assert.deepEqual(Object.keys(sources).sort(), ["antigravity", "claude-code", "codex"]);
  // A CLI that is not found is a failed read with the lookup's reason.
  assert.deepEqual(await sources.codex?.(5_000), { reason: "codex is not on PATH" });
});

test("the sources use [harnesses.<id>] bin first, then pass the env and cwd (D-031)", async () => {
  const seen: unknown[] = [];
  const sources = harnessLimitSources({
    env: { PATH: "/nowhere", CODEX_HOME: "/home/codex" },
    cwd: "/repo",
    config: async () =>
      ({
        harnesses: { codex: { bin: "/opt/codex" }, "claude-code": { bin: "/opt/claude" } },
      }) as never,
    isExecutable: async () => true,
    codex: async (bin, o) => {
      seen.push({ bin, ...o });
      return { windows: [] };
    },
    claude: async (bin, o) => {
      seen.push({ bin, cwd: o.cwd, timeoutMs: o.timeoutMs });
      return { windows: [] };
    },
  });
  await sources.codex?.(5_000);
  await sources["claude-code"]?.(5_000);
  assert.deepEqual(seen, [
    {
      bin: "/opt/codex",
      env: { PATH: "/nowhere", CODEX_HOME: "/home/codex" },
      cwd: "/repo",
      timeoutMs: 5_000,
    },
    { bin: "/opt/claude", cwd: "/repo", timeoutMs: 5_000 },
  ]);
});

test("recent reuses a read younger than the age it is given, else reads again", async () => {
  let clock = 0;
  let calls = 0;
  const reader = createLimitReader({
    sources: {
      codex: async () => {
        calls++;
        return { windows: [{ usedPercent: calls, windowMinutes: 300 }] };
      },
    },
    now: () => clock,
  });
  await reader.recent("codex", 60_000);
  clock = 59_000;
  assert.deepEqual(await reader.recent("codex", 60_000), {
    windows: [{ usedPercent: 1, windowMinutes: 300 }],
  });
  assert.equal(calls, 1);
  clock = 60_000;
  await reader.recent("codex", 60_000);
  assert.equal(calls, 2);
});

test("last gives the finished read and its time without starting another (MET-399)", async () => {
  let clock = 0;
  let calls = 0;
  const reader = createLimitReader({
    sources: {
      codex: async () => {
        calls++;
        return { windows: [{ usedPercent: calls, windowMinutes: 300 }] };
      },
    },
    now: () => clock,
  });
  assert.equal(reader.last("codex"), undefined);
  await reader.read("codex");
  assert.deepEqual(reader.last("codex"), {
    at: 0,
    read: { windows: [{ usedPercent: 1, windowMinutes: 300 }] },
  });
  clock = 5;
  assert.equal(reader.last("codex")?.at, 0, "the time is when the read finished");
  assert.equal(reader.last("opencode"), undefined);
  assert.equal(calls, 1, "asking for the last read starts no process");
});

test("Antigravity account quota uses named fields from agy usage without a model turn", async () => {
  const env = { HARNESSD_AGY_BIN: "/opt/agy" };
  const sources = harnessLimitSources({
    env,
    cwd: "/repo",
    globalDir: "/daemon",
    config: async () => undefined,
    isExecutable: async () => true,
    exec: async (bin, args, options) => {
      assert.equal(bin, "/opt/agy");
      assert.deepEqual(args, ["usage", "--json"]);
      assert.equal(options?.env?.HOME, "/daemon/antigravity-home");
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Model group",
                  buckets: [{ remaining_fraction: 0, reset_time: RESET_A, window: "5h" }],
                },
              ],
            },
          },
        }),
      };
    },
  });
  const read = await sources.antigravity?.(5_000);
  assert.ok(read);
  assert.deepEqual(classifyLimit(read), { kind: "reached", until: RESET_A });
  assert.equal(
    harnessLimitSources({
      env: { GEMINI_API_KEY: "test-fixture" },
      cwd: "/repo",
      config: async () => undefined,
    }).antigravity,
    undefined,
  );
});
