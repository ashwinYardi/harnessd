import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  CHARACTERS,
  CLAUDE_CODE_EFFORTS,
  CLAUDE_CODE_KNOWN_MODELS,
  CODEX_EFFORTS,
  DEFAULT_WORKFLOW,
  GROK_EFFORTS,
  type JobView,
  type RunResult,
  type ServerEvent,
  type Task,
  type TeamAgent,
} from "@harnessd/shared";
import { AGY_CAPABILITIES } from "../adapters/antigravity.ts";
import { CLAUDE_CODE_CAPABILITIES, createClaudeCodeAdapter } from "../adapters/claude-code.ts";
import { CODEX_CAPABILITIES } from "../adapters/codex.ts";
import { GROK_CAPABILITIES } from "../adapters/grok.ts";
import { createLimitReader } from "../adapters/limit-read.ts";
import { createOpenCodeAdapter, OPENCODE_CAPABILITIES } from "../adapters/opencode.ts";
import { loadConfig } from "../config/load.ts";
import { resolveAgentConfig } from "../config/merge.ts";
import { startDaemon } from "../server/daemon.ts";
import {
  createEventBus,
  type EventBus,
  formatEventId,
  type SendServerEvent,
} from "../server/events.ts";
import type { ExecResult } from "../status/detect.ts";
import { GROK_LOGIN_ARGS } from "../status/grok.ts";
import type { Check } from "../status/status.ts";
import {
  CODEX_MODELS_TIMEOUT_MS,
  MODEL_CHECK_MESSAGE_MAX,
  MODEL_CHECK_PROMPT,
  MODEL_CHECK_TIMEOUT_MS,
  MODEL_CHECK_TURNS,
  MODELS_CACHE_MS,
  type ModelCheckRun,
  parseAntigravityModels,
  type SetupOptions,
  setupRoutes,
  spawnRunner,
} from "./routes.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const WORKSPACE = `# Team for this repo.
[linear]
team_id = "MET"

# Docs writer.
[agents.docs]
role = "frontend"
harness = "claude-code"
`;

const CHECKS: Check[] = [
  { id: "node", state: "ok", detail: "v24", fix: "" },
  { id: "harness.claude-code.cli", state: "ok", detail: "2.1.4 (/bin/claude)", fix: "" },
  {
    id: "harness.claude-code.auth",
    state: "fail",
    detail: "not signed in",
    fix: "Run: claude auth login",
  },
  {
    id: "harness.claude-code.version",
    state: "ok",
    detail: "2.1.4 has no known problems",
    fix: "",
  },
  {
    id: "harness.codex.cli",
    state: "missing",
    detail: "codex is not on PATH",
    fix: "Install it: npm i -g @openai/codex",
  },
  {
    id: "harness.codex.auth",
    state: "missing",
    detail: "not checked",
    fix: "Fix harness.codex.cli first.",
  },
  {
    id: "harness.codex.version",
    state: "missing",
    detail: "not checked",
    fix: "Fix harness.codex.cli first.",
  },
];

async function serve(extra: Partial<SetupOptions> = {}, workspace = WORKSPACE) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-setup-"));
  roots.push(root);
  const repoDir = join(root, "repo");
  const globalDir = join(root, "global");
  await mkdir(join(repoDir, ".harnessd"), { recursive: true });
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(repoDir, ".harnessd", "config.toml"), workspace);
  await writeFile(join(globalDir, "config.toml"), "# Machine settings.\n[daemon]\nport = 4747\n");
  const runs: string[] = [];
  const syncs: string[] = [];
  const bus = extra.bus ?? createEventBus({ instanceId: "daemon" });
  let finish: (code: number) => void = () => {};
  const setup = setupRoutes({
    repoDir,
    globalDir,
    env: {},
    checks: async () => CHECKS,
    isExecutable: async (p) => p === "/opt/bin/claude",
    runner: (cmd, args, onLine) => {
      runs.push([cmd, ...args].join(" "));
      onLine("added 1 package");
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    sync: async (o) => {
      syncs.push(o.repoDir);
      return { changed: ["AGENTS.md"], skipped: [], paths: ["AGENTS.md"] };
    },
    ...extra,
    bus,
  });
  const daemon = await startDaemon({ routes: setup.routes });
  const get = async (path: string) => (await fetch(daemon.url + path)).json();
  const post = (path: string, body: unknown) =>
    fetch(daemon.url + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    repoDir,
    globalDir,
    runs,
    syncs,
    bus: setup.bus,
    url: daemon.url,
    get,
    post,
    finish: (code: number) => finish(code),
    close: () => daemon.close(),
  };
}

interface Frame {
  event: ServerEvent;
  id?: string;
}

/** Resolves on the next frame that matches, once the subscription has its stop function. */
function nextFrame(
  bus: EventBus,
  match: (event: ServerEvent, id?: string) => boolean,
  lastEventId?: string,
): Promise<Frame> {
  return new Promise((resolve) => {
    let stop: (() => void) | undefined;
    const send: SendServerEvent = Object.assign(
      (event: ServerEvent, id?: string): boolean => {
        if (match(event, id)) {
          const frame: Frame = id === undefined ? { event } : { event, id };
          queueMicrotask(() => {
            stop?.();
            resolve(frame);
          });
        }
        return true;
      },
      { onDrain: () => () => {}, close: () => {} },
    );
    stop = bus.subscribe(lastEventId, send);
  });
}

/** Records every job frame published on the bus while the test runs. */
function recordJobs(bus: EventBus): { jobs: JobView[]; stop: () => void } {
  const jobs: JobView[] = [];
  let stop: (() => void) | undefined;
  const send: SendServerEvent = Object.assign(
    (event: ServerEvent): boolean => {
      if (event.type === "job") jobs.push(structuredClone(event.data as JobView));
      return true;
    },
    { onDrain: () => () => {}, close: () => {} },
  );
  stop = bus.subscribe(undefined, send);
  return { jobs, stop: () => stop?.() };
}

/** A sink that reports backpressure on its first frame and now reports when it is dropped. */
function stalledSink() {
  let drain: (() => void) | undefined;
  let signalClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    signalClosed = resolve;
  });
  const send: SendServerEvent = Object.assign((): boolean => false, {
    onDrain(listener: () => void): () => void {
      drain = listener;
      return () => {
        if (drain === listener) drain = undefined;
      };
    },
    close(): void {
      signalClosed();
    },
  });
  return { send, closed };
}

test("a setup job change is a durable job frame on the one bus", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const s = await serve({ bus });
  try {
    const running = nextFrame(bus, (event) => event.type === "job");
    assert.equal((await s.post("/api/harnesses/codex/install", {})).status, 200);
    const started = await running;
    assert.equal(started.event.type, "job");
    assert.equal(started.id, "daemon:1");
    assert.equal((started.event.data as JobView).state, "running");

    const finished = nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "failed",
    );
    s.finish(1);
    // The runner emits one output line first, so the failed frame is the third change.
    assert.equal((await finished).id, "daemon:3");
  } finally {
    await s.close();
  }
});

test("a reconnect with an older Last-Event-ID replays the missed job frame", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const s = await serve({ bus });
  try {
    const running = nextFrame(bus, (event) => event.type === "job");
    await s.post("/api/harnesses/codex/install", {});
    const started = await running;
    assert.equal(started.id, "daemon:1");

    const finished = nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "failed",
    );
    s.finish(1);
    await finished;

    const replayed = await nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "failed",
      formatEventId("daemon", 1),
    );
    assert.equal(replayed.id, "daemon:3");
    assert.deepEqual((replayed.event.data as JobView).lines, ["added 1 package"]);
  } finally {
    await s.close();
  }
});

test("a replayed frame keeps the state it had when it was published", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const s = await serve({ bus });
  try {
    const running = nextFrame(bus, (event) => event.type === "job");
    await s.post("/api/harnesses/codex/install", {});
    await running;
    const finished = nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "failed",
    );
    s.finish(1);
    await finished;

    // A cursor before the first frame replays the running frame itself, not the job's
    // final state: a durable frame is a snapshot, so later changes cannot rewrite it.
    const replayed = await nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "running",
      formatEventId("daemon", 0),
    );
    assert.equal(replayed.id, "daemon:1");
    assert.deepEqual((replayed.event.data as JobView).lines, []);
  } finally {
    await s.close();
  }
});

test("a cursor too old for the ring asks for a snapshot instead of replaying jobs", async () => {
  const bus = createEventBus({ instanceId: "daemon", ringSize: 1 });
  const s = await serve({ bus });
  try {
    const running = nextFrame(bus, (event) => event.type === "job");
    await s.post("/api/harnesses/codex/install", {});
    await running;
    const finished = nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "failed",
    );
    s.finish(1);
    await finished;

    const asked = await nextFrame(
      s.bus,
      (event) => event.type === "snapshot-required",
      formatEventId("daemon", 0),
    );
    assert.deepEqual(asked.event.data, { reason: "too-old" });
  } finally {
    await s.close();
  }
});

test("a first connect gets every current job as state, without an id", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const s = await serve({ bus });
  try {
    const running = nextFrame(bus, (event) => event.type === "job");
    await s.post("/api/harnesses/codex/install", {});
    await running;

    const current = await nextFrame(
      s.bus,
      (event) => event.type === "job" && (event.data as JobView).state === "running",
    );
    assert.equal(current.id, undefined);
    assert.equal((current.event.data as JobView).harness, "codex");
  } finally {
    await s.close();
  }
});

test("a first connect queues job state after the snapshots and waits for drain", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  const s = await serve({ bus });
  try {
    const running = nextFrame(bus, (event) => event.type === "job");
    await s.post("/api/harnesses/codex/install", {});
    await running;
    bus.publish({ type: "pause", data: { paused: false } });
    bus.publish({ type: "agents", data: { agents: [], lastPollAt: null, maxConcurrent: 1 } });
    bus.publish({ type: "board", data: { fetchedAt: null, issues: [] } });
    bus.publish({ type: "loop", data: { state: "setup", blocking: [] } });

    const frames: string[] = [];
    let first = true;
    let release: () => void = () => {};
    const drained = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send: SendServerEvent = Object.assign(
      (event: ServerEvent): boolean => {
        frames.push(event.type);
        if (first) {
          first = false;
          return false;
        }
        return true;
      },
      {
        onDrain(listener: () => void): () => void {
          // The first write is backed up; the bus resumes the queue on this drain.
          queueMicrotask(() => {
            frames.push("drain");
            listener();
            release();
          });
          return () => {};
        },
        close(): void {},
      },
    );
    const stop = s.bus.subscribe(undefined, send);
    // The stalled snapshot holds every later frame, the job state included.
    assert.deepEqual(frames, ["pause"]);
    await drained;
    stop();
    assert.deepEqual(frames.slice(0, 5), ["pause", "drain", "agents", "board", "loop"]);
    assert.deepEqual(frames.slice(5), ["job", "caught-up"], "the job state, then the marker");
  } finally {
    await s.close();
  }
});

test("a stalled first-connect job frame keeps its connect-time state as the job finishes", async () => {
  const bus = createEventBus({ instanceId: "daemon" });
  let sendLine: (line: string) => void = () => {};
  let finish: (code: number) => void = () => {};
  const s = await serve({
    bus,
    runner: (_cmd, _args, onLine) => {
      onLine("started");
      sendLine = onLine;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  try {
    const started = nextFrame(bus, (event) => event.type === "job");
    await s.post("/api/harnesses/codex/install", {});
    await started;
    bus.publish({ type: "pause", data: { paused: false } });

    const jobs: Array<{ id?: string; state: JobView["state"]; lines: string[] }> = [];
    let first = true;
    let drain: (() => void) | undefined;
    const send: SendServerEvent = Object.assign(
      (event: ServerEvent, id?: string): boolean => {
        if (event.type === "job") {
          jobs.push({
            ...(id === undefined ? {} : { id }),
            state: event.data.state,
            lines: [...event.data.lines],
          });
        }
        if (first) {
          first = false;
          return false;
        }
        return true;
      },
      {
        onDrain(listener: () => void): () => void {
          drain = listener;
          return () => {
            drain = undefined;
          };
        },
        close(): void {},
      },
    );
    const stop = s.bus.subscribe(undefined, send);
    // The stalled snapshot holds the connect state and every later frame.
    assert.equal(jobs.length, 0);

    const exited = nextFrame(
      bus,
      (event) => event.type === "job" && (event.data as JobView).state === "ok",
    );
    sendLine("more output");
    finish(0);
    await exited;
    assert.ok(drain, "the stalled write arms a drain");
    drain();
    stop();

    // Connect-time state first, then the durable line frame, then the durable exit frame.
    // The queue must not hold the live job, which is already ok by the time drain runs.
    assert.equal(jobs.length, 3);
    assert.equal(jobs[0]?.id, undefined);
    assert.equal(jobs[0]?.state, "running");
    assert.deepEqual(jobs[0]?.lines, ["started"]);
    assert.ok(jobs[1]?.id);
    assert.equal(jobs[1]?.state, "running");
    assert.deepEqual(jobs[1]?.lines, ["started", "more output"]);
    assert.ok(jobs[2]?.id);
    assert.equal(jobs[2]?.state, "ok");
  } finally {
    await s.close();
  }
});

test("a client that stops reading job frames is dropped", async () => {
  const bus = createEventBus({ instanceId: "daemon", queueSize: 1 });
  const sink = stalledSink();
  bus.subscribe(undefined, sink.send);
  const s = await serve({ bus });
  try {
    assert.equal((await s.post("/api/harnesses/claude-code/install", {})).status, 200);
    assert.equal((await s.post("/api/harnesses/codex/install", {})).status, 200);
    s.finish(0);
    await sink.closed;
    assert.equal(bus.subscriberCount, 0);
  } finally {
    await s.close();
  }
});

test("GET /api/harnesses has one card per harness, from the status checks", async () => {
  const s = await serve();
  try {
    const body = (await s.get("/api/harnesses")) as {
      harnesses: Array<{
        id: string;
        name: string;
        required: boolean;
        checks: Check[];
        commands: Record<string, string>;
      }>;
    };
    assert.deepEqual(
      body.harnesses.map((h) => [h.id, h.name, h.required, h.checks.map((c) => c.id)]),
      [
        [
          "claude-code",
          "Claude Code",
          true,
          ["harness.claude-code.cli", "harness.claude-code.auth", "harness.claude-code.version"],
        ],
        [
          "codex",
          "Codex",
          true,
          ["harness.codex.cli", "harness.codex.auth", "harness.codex.version"],
        ],
        ["opencode", "OpenCode", false, []],
        ["antigravity", "Antigravity", false, []],
        ["grok", "Grok", false, []],
      ],
    );
    assert.deepEqual(body.harnesses[2]?.commands, {
      install: "curl -fsSL https://opencode.ai/install | bash",
      update: "opencode upgrade",
      signin: "opencode auth login <provider>",
    });
    assert.deepEqual(body.harnesses[0]?.commands, {
      install: "npm install -g @anthropic-ai/claude-code",
      update: "npm install -g @anthropic-ai/claude-code@latest",
      signin: "claude auth login",
    });
  } finally {
    await s.close();
  }
});

test("a fallback harness is required in setup, because the status engine checks it", async () => {
  const s = await serve({}, `${WORKSPACE}fallback_harness = "codex"\n`);
  try {
    const body = (await s.get("/api/harnesses")) as {
      harnesses: Array<{ id: string; required: boolean }>;
    };
    assert.deepEqual(
      body.harnesses.map((h) => [h.id, h.required]),
      [
        ["claude-code", true],
        ["codex", true],
        ["opencode", false],
        ["antigravity", false],
        ["grok", false],
      ],
    );
  } finally {
    await s.close();
  }
});

test("Install runs only the fixed command, streams its output and reports the result", async () => {
  const s = await serve();
  try {
    const started = await s.post("/api/harnesses/codex/install", {});
    assert.equal(started.status, 200);
    const job = (await started.json()) as { id: string; state: string; command: string };
    assert.equal(job.state, "running");
    assert.equal(job.command, "npm install -g @openai/codex");
    assert.deepEqual(s.runs, ["npm install -g @openai/codex"]);

    const busy = await s.post("/api/harnesses/codex/update", {});
    assert.equal(busy.status, 409);

    s.finish(1);
    await new Promise((r) => setTimeout(r, 10));
    const codex = (
      (await s.get("/api/harnesses")) as { harnesses: Array<{ id: string; job: unknown }> }
    ).harnesses.find((h) => h.id === "codex");
    assert.deepEqual(codex?.job as { state: string; lines: string[]; exitCode: number }, {
      ...(codex?.job as object),
      state: "failed",
      exitCode: 1,
      lines: ["added 1 package"],
    });
  } finally {
    await s.close();
  }
});

test("an action takes no text from the request: extra keys and unknown actions are refused", async () => {
  const s = await serve();
  try {
    const extra = await s.post("/api/harnesses/codex/install", { package: "evil; rm -rf /" });
    assert.equal(extra.status, 400);
    assert.equal(((await extra.json()) as { error: string }).error, "invalid_body");
    assert.equal((await s.post("/api/harnesses/codex/uninstall", {})).status, 404);
    assert.equal((await s.post("/api/harnesses/vim/install", {})).status, 404);
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

const CLAUDE_BIN = '\n[harnesses.claude-code]\nbin = "/opt/bin/claude"\n';

async function withClaudeBin(s: { globalDir: string }) {
  const file = join(s.globalDir, "config.toml");
  await writeFile(file, (await readFile(file, "utf8")) + CLAUDE_BIN);
}

const settle = () => new Promise((r) => setTimeout(r, 10));

async function jobOf(s: { get: (p: string) => Promise<unknown> }, id: string) {
  const body = (await s.get("/api/harnesses")) as {
    harnesses: Array<{ id: string; job: Record<string, unknown> | null }>;
  };
  return body.harnesses.find((h) => h.id === id)?.job ?? null;
}

// Sign-in has no platform branch any more (D-031), so SetupOptions takes no platform.
test("Sign in runs the resolved CLI with its own login argv, not Terminal", async () => {
  const s = await serve();
  try {
    await withClaudeBin(s);
    const res = await s.post("/api/harnesses/claude-code/signin", {});
    assert.equal(res.status, 200);
    const job = (await res.json()) as { command: string; state: string };
    assert.equal(job.command, "claude auth login");
    assert.equal(job.state, "running");
    assert.deepEqual(s.runs, ["/opt/bin/claude auth login"]);
    assert.doesNotMatch(s.runs.join("\n"), /osascript|Terminal/);
  } finally {
    await s.close();
  }
});

test("Sign in for Codex takes HARNESSD_CODEX_BIN and runs `login` with no extra flags", async () => {
  const s = await serve({
    env: { HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/codex",
  });
  try {
    assert.equal((await s.post("/api/harnesses/codex/signin", {})).status, 200);
    assert.deepEqual(s.runs, ["/opt/bin/codex login"]);
  } finally {
    await s.close();
  }
});

test("Sign in with no CLI found is a 400 that names the problem, and runs nothing", async () => {
  const s = await serve();
  try {
    const res = await s.post("/api/harnesses/claude-code/signin", {});
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; message: string };
    assert.equal(body.error, "not_installed");
    assert.match(body.message, /claude is not on PATH/);
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

test("the sign-in job carries the first login URL and device code, masked of env secrets", async () => {
  const s = await serve({
    env: { OPENAI_API_KEY: "sk-secret-value" },
    runner: async (_cmd, _args, onLine) => {
      onLine("Using key sk-secret-value");
      onLine("Open https://auth.example.com/device in your browser.");
      onLine("Enter this one-time code: ABCD-1234");
      onLine("Or open https://other.example.com and enter WXYZ-9876");
      return 0;
    },
  });
  try {
    await withClaudeBin(s);
    assert.equal((await s.post("/api/harnesses/claude-code/signin", {})).status, 200);
    await settle();
    const job = await jobOf(s, "claude-code");
    assert.equal(job?.state, "ok");
    assert.equal(job?.url, "https://auth.example.com/device");
    assert.equal(job?.code, "ABCD-1234");
    assert.equal((job?.lines as string[] | undefined)?.[0], "Using key ***");
    assert.doesNotMatch(JSON.stringify(job), /sk-secret-value|Terminal/);
  } finally {
    await s.close();
  }
});

test("a sign-in that fails with no URL is failed and has no url or code", async () => {
  const s = await serve({
    runner: async (_cmd, _args, onLine) => {
      onLine("error: could not reach the login server");
      return 2;
    },
  });
  try {
    await withClaudeBin(s);
    await s.post("/api/harnesses/claude-code/signin", {});
    await settle();
    const job = await jobOf(s, "claude-code");
    assert.equal(job?.state, "failed");
    assert.equal(job?.exitCode, 2);
    assert.equal("url" in (job ?? {}), false);
    assert.equal("code" in (job ?? {}), false);
  } finally {
    await s.close();
  }
});

test("install output is not read for a login URL", async () => {
  const s = await serve({
    runner: async (_cmd, _args, onLine) => {
      onLine("see https://docs.example.com and enter ABCD-1234");
      return 0;
    },
  });
  try {
    await s.post("/api/harnesses/codex/install", {});
    await settle();
    const job = await jobOf(s, "codex");
    assert.equal(job?.url, undefined);
    assert.equal(job?.code, undefined);
  } finally {
    await s.close();
  }
});

test("sign-in runs a real fake CLI from [harnesses.<id>] bin and reads its prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-fake-cli-"));
  roots.push(root);
  const bin = join(root, "claude");
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      '[ "$1 $2" = "auth login" ] || { echo "bad argv: $*" >&2; exit 9; }',
      'echo "Opening https://login.example.com/oauth?state=x"',
      'echo "Enter code: QWER-TYUI" >&2',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const s = await serve({ runner: spawnRunner, isExecutable: async (p) => p === bin });
  try {
    const file = join(s.globalDir, "config.toml");
    await writeFile(
      file,
      `${await readFile(file, "utf8")}\n[harnesses.claude-code]\nbin = "${bin}"\n`,
    );
    assert.equal((await s.post("/api/harnesses/claude-code/signin", {})).status, 200);
    let job = await jobOf(s, "claude-code");
    for (let i = 0; i < 200 && job?.state === "running"; i++) {
      await settle();
      job = await jobOf(s, "claude-code");
    }
    assert.equal(job?.state, "ok", JSON.stringify(job));
    assert.equal(job?.url, "https://login.example.com/oauth?state=x");
    assert.equal(job?.code, "QWER-TYUI");
  } finally {
    await s.close();
  }
});

test("the binary path is checked, then saved in the global config with its comments", async () => {
  const s = await serve();
  try {
    const relative = await s.post("/api/harnesses/claude-code/path", { path: "bin/claude" });
    assert.equal(relative.status, 400);
    const absent = await s.post("/api/harnesses/claude-code/path", { path: "/opt/bin/nope" });
    assert.equal(absent.status, 400);
    assert.match(((await absent.json()) as { message: string }).message, /not an executable file/);

    const saved = await s.post("/api/harnesses/claude-code/path", { path: "/opt/bin/claude" });
    assert.equal(saved.status, 200);
    const file = await readFile(join(s.globalDir, "config.toml"), "utf8");
    assert.equal(
      file,
      '# Machine settings.\n[daemon]\nport = 4747\n\n[harnesses.claude-code]\nbin = "/opt/bin/claude"\n',
    );

    await s.post("/api/harnesses/claude-code/path", { path: null });
    assert.equal(
      await readFile(join(s.globalDir, "config.toml"), "utf8"),
      "# Machine settings.\n[daemon]\nport = 4747\n",
    );
  } finally {
    await s.close();
  }
});

test("GET /api/team lists every agent and which ones can be removed", async () => {
  const s = await serve();
  try {
    const body = (await s.get("/api/team")) as {
      agents: Array<{ name: string; role: string; harness: string; removable: boolean }>;
    };
    assert.deepEqual(
      body.agents.map((a) => [a.name, a.role, a.harness, a.removable]),
      [
        ["coordinator", "coordinator", "claude-code", false],
        ["backend", "backend", "claude-code", false],
        ["frontend", "frontend", "claude-code", false],
        ["qa", "qa", "claude-code", false],
        ["reviewer", "reviewer", "codex", false],
        ["docs", "frontend", "claude-code", true],
      ],
    );
  } finally {
    await s.close();
  }
});

const TEAM = [
  { name: "coordinator", role: "coordinator", harness: "claude-code" },
  { name: "backend", role: "backend", harness: "codex", model: "gpt-5" },
  { name: "frontend", role: "frontend", harness: "claude-code" },
  { name: "qa", role: "qa", harness: "claude-code" },
  { name: "reviewer", role: "qa", harness: "claude-code", model: "opus" },
];

test("POST /api/team writes only the changes, keeps comments, then runs sync", async () => {
  const s = await serve();
  try {
    const res = await s.post("/api/team", { agents: TEAM });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { synced: string[] };
    assert.deepEqual(body.synced, ["AGENTS.md"]);
    assert.deepEqual(s.syncs, [s.repoDir]);
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.equal(
      file,
      `# Team for this repo.
[linear]
team_id = "MET"

[agents.backend]
role = "backend"
harness = "codex"
model = "gpt-5"

[agents.reviewer]
role = "qa"
harness = "claude-code"
model = "opus"
`,
    );
  } finally {
    await s.close();
  }
});

test("a Codex save passes validation and a new row gets a saved character", async () => {
  const s = await serve({}, WORKSPACE.slice(0, WORKSPACE.indexOf("# Docs writer.")));
  try {
    const team = [
      { name: "coordinator", role: "coordinator", harness: "claude-code" },
      { name: "backend", role: "backend", harness: "codex" },
      { name: "frontend", role: "frontend", harness: "claude-code" },
      { name: "qa", role: "qa", harness: "claude-code" },
      { name: "reviewer", role: "reviewer", harness: "codex" },
      { name: "docs", role: "frontend", harness: "claude-code" },
    ];
    const res = await s.post("/api/team", { agents: team });
    assert.equal(res.status, 200);
    assert.deepEqual(s.syncs, [s.repoDir]);
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.match(file, /\[agents\.backend\]\nrole = "backend"\nharness = "codex"\n/);
    const merged = await loadConfig({
      globalDir: s.globalDir,
      workspaceDir: join(s.repoDir, ".harnessd"),
    });
    assert.equal(resolveAgentConfig(merged, "backend").harness, "codex");
    const listed = (await s.get("/api/team")) as {
      agents: Array<{ name: string; harness: string; character?: string }>;
    };
    assert.equal(listed.agents.find((a) => a.name === "backend")?.harness, "codex");
    const character = listed.agents.find((a) => a.name === "docs")?.character ?? "";
    assert.match(character, /^peep-(0[1-9]|1[0-2])$/);
    assert.equal(merged.agents.docs?.character, character);

    const rename = team.map((agent) =>
      agent.name === "docs" ? { ...agent, name: "writer" } : agent,
    );
    const renamed = await s.post("/api/team", { agents: rename });
    assert.equal(renamed.status, 200);
    const renamedTeam = (await renamed.json()) as typeof listed;
    assert.equal(
      renamedTeam.agents.some((a) => a.name === "docs"),
      false,
    );
    const newCharacter = renamedTeam.agents.find((a) => a.name === "writer")?.character ?? "";
    assert.match(newCharacter, /^peep-(0[1-9]|1[0-2])$/);
    assert.notEqual(newCharacter, character);
  } finally {
    await s.close();
  }
});

test("GET /api/team answers with a revision, and a POST with a stale one is a 409 that writes nothing (review R1)", async () => {
  const s = await serve();
  try {
    const first = (await s.get("/api/team")) as { agents: unknown[]; revision: string };
    assert.match(first.revision, /^[0-9a-f]+$/);
    const stale = await s.post("/api/team", { agents: TEAM, revision: "0".repeat(16) });
    assert.equal(stale.status, 409);
    assert.match(
      ((await stale.json()) as { message: string }).message,
      /changed since it was read/,
    );
    // The stale save wrote nothing and ran no sync.
    assert.deepEqual(s.syncs, []);
    // The revision the read returned is still current: a POST with it saves.
    const current = await s.post("/api/team", { agents: TEAM, revision: first.revision });
    assert.equal(current.status, 200);
  } finally {
    await s.close();
  }
});

test('Harness default writes model = "" and the merged config drops the built-in reviewer\'s model (review R2)', async () => {
  const s = await serve();
  try {
    // The reviewer keeps Codex but picks Harness default: the row's model is empty.
    const team = [
      { name: "coordinator", role: "coordinator", harness: "claude-code" },
      { name: "backend", role: "backend", harness: "claude-code" },
      { name: "frontend", role: "frontend", harness: "claude-code" },
      { name: "qa", role: "qa", harness: "claude-code" },
      { name: "reviewer", role: "reviewer", harness: "codex", model: "" },
      { name: "docs", role: "frontend", harness: "claude-code" },
    ];
    const res = await s.post("/api/team", { agents: team });
    assert.equal(res.status, 200);
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.match(file, /\[agents\.reviewer\]\nrole = "reviewer"\nharness = "codex"\nmodel = ""\n/);
    const merged = await loadConfig({
      globalDir: s.globalDir,
      workspaceDir: join(s.repoDir, ".harnessd"),
    });
    // The resolver treats the empty key as the harness default: no model id survives.
    assert.equal(resolveAgentConfig(merged, "reviewer").model, undefined);
    const listed = (await s.get("/api/team")) as {
      agents: Array<{ name: string; model: string }>;
    };
    assert.equal(listed.agents.find((a) => a.name === "reviewer")?.model, "");
  } finally {
    await s.close();
  }
});

test("an invalid team writes nothing and names each bad field", async () => {
  const s = await serve();
  try {
    const res = await s.post("/api/team", {
      agents: [...TEAM.slice(0, 4), { name: "Bad Name", role: "qa", harness: "claude-code" }],
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; fields: Record<string, string> };
    assert.equal(body.error, "invalid_body");
    assert.deepEqual(Object.keys(body.fields), ["4.name"]);
    const noDefault = await s.post("/api/team", { agents: TEAM.slice(1) });
    assert.equal(noDefault.status, 400);
    assert.equal(await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"), WORKSPACE);
    assert.deepEqual(s.syncs, []);
  } finally {
    await s.close();
  }
});

async function withSkill(globalDir: string, name: string) {
  await mkdir(join(globalDir, "skills", name), { recursive: true });
  await writeFile(join(globalDir, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nBody.\n`);
}

test("POST /api/team writes a member's effort, skills and instructions, and GET lists them (MET-343)", async () => {
  const s = await serve();
  try {
    await withSkill(s.globalDir, "tdd");
    await withSkill(s.globalDir, "codebase-design");
    const docs = {
      name: "docs",
      role: "frontend",
      harness: "claude-code",
      model: "opus",
      effort: "high",
      skills: ["tdd"],
      instructions: 'Write docs in STE.\nQuote "sources".\n',
    };
    const res = await s.post("/api/team", { agents: [...TEAM, docs] });
    assert.equal(res.status, 200);
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.match(
      file,
      /\[agents\.docs\]\nrole = "frontend"\nharness = "claude-code"\nmodel = "opus"\neffort = "high"\nskills = \["tdd"\]\ninstructions = """\n/,
    );
    const listed = (await s.get("/api/team")) as { agents: TeamAgent[] };
    const row = listed.agents.find((a) => a.name === "docs");
    assert.equal(row?.effort, "high");
    assert.deepEqual(row?.skills, ["tdd"]);
    assert.equal(row?.instructions, 'Write docs in STE.\nQuote "sources".');
    // A save that does not name the keys keeps them.
    const again = await s.post("/api/team", {
      agents: [
        ...TEAM,
        { name: "docs", role: "frontend", harness: "claude-code", model: "sonnet" },
      ],
    });
    assert.equal(again.status, 200);
    const kept = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.match(kept, /model = "sonnet"\neffort = "high"\nskills = \["tdd"\]\ninstructions = """/);
    // Empty values remove them.
    const cleared = await s.post("/api/team", {
      agents: [...TEAM, { ...docs, effort: "", skills: [], instructions: "" }],
    });
    assert.equal(cleared.status, 200);
    const gone = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.doesNotMatch(gone, /effort|skills|instructions/);
  } finally {
    await s.close();
  }
});

test("POST /api/team checks effort against the harness and skills against the installed pack (MET-343)", async () => {
  const s = await serve();
  try {
    await withSkill(s.globalDir, "tdd");
    const docs = { name: "docs", role: "frontend", harness: "claude-code" };
    const badEffort = await s.post("/api/team", {
      agents: [...TEAM, { ...docs, effort: "ultra" }],
    });
    assert.equal(badEffort.status, 400);
    assert.deepEqual(((await badEffort.json()) as { fields: unknown }).fields, {
      "5.effort": "Pick an effort: low, medium, high, xhigh, max.",
    });
    const badSkill = await s.post("/api/team", {
      agents: [...TEAM, { ...docs, skills: ["tdd", "nope"] }],
    });
    assert.equal(badSkill.status, 400);
    assert.match(
      ((await badSkill.json()) as { fields: Record<string, string> }).fields["5.skills"] ?? "",
      /No installed skill is named nope/,
    );
    assert.equal(await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"), WORKSPACE);
    assert.deepEqual(s.syncs, []);
  } finally {
    await s.close();
  }
});

test("GET /api/team sends a level per agent, senior when config sets none (MET-1073)", async () => {
  const s = await serve();
  try {
    const body = (await s.get("/api/team")) as { agents: TeamAgent[] };
    assert.ok(body.agents.length > 0);
    for (const agent of body.agents) assert.equal(agent.level, "senior", agent.name);
  } finally {
    await s.close();
  }
});

test("POST /api/team writes an optional level into the chosen layer and GET returns it (MET-1073)", async () => {
  const s = await serve();
  try {
    const docs = { name: "docs", role: "frontend", harness: "claude-code", level: "junior" };
    const res = await s.post("/api/team", { agents: [...TEAM, docs] });
    assert.equal(res.status, 200);
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    assert.match(
      await readFile(repoFile, "utf8"),
      /\[agents\.docs\]\nrole = "frontend"\nharness = "claude-code"\n(?:model = ""\n)?level = "junior"\n/,
    );
    const listed = (await s.get("/api/team")) as { agents: TeamAgent[] };
    assert.equal(listed.agents.find((a) => a.name === "docs")?.level, "junior");
    assert.equal(listed.agents.find((a) => a.name === "backend")?.level, "senior");
    // A save that leaves level out keeps the saved level.
    const kept = await s.post("/api/team", {
      agents: [...TEAM, { name: "docs", role: "frontend", harness: "claude-code" }],
    });
    assert.equal(kept.status, 200);
    assert.match(await readFile(repoFile, "utf8"), /level = "junior"/);
    // A global save writes the level into the global file.
    const globalRes = await s.post("/api/team", {
      agents: [...WITH_DOCS.map((a) => (a.name === "docs" ? { ...docs, level: "senior" } : a))],
      layer: "global",
    });
    assert.equal(globalRes.status, 200);
    assert.match(
      await readFile(join(s.globalDir, "config.toml"), "utf8"),
      /\[agents\.docs\]\nrole = "frontend"\nharness = "claude-code"\n(?:model = ""\n)?level = "senior"\n/,
    );
  } finally {
    await s.close();
  }
});

test("POST /api/team rejects a bad level with 400 invalid_body and writes nothing (MET-1073)", async () => {
  const s = await serve();
  try {
    const res = await s.post("/api/team", {
      agents: [...TEAM, { name: "docs", role: "frontend", harness: "claude-code", level: "mid" }],
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; fields?: Record<string, string> };
    assert.equal(body.error, "invalid_body");
    assert.equal(body.fields?.["5.level"], "Pick a level: junior, senior.");
    assert.equal(await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"), WORKSPACE);
    assert.deepEqual(s.syncs, []);
  } finally {
    await s.close();
  }
});

test("a harness change that keeps the effort drops it, as a level belongs to one harness (MET-343)", async () => {
  const s = await serve({}, `${WORKSPACE}effort = "max"\n`);
  try {
    const res = await s.post("/api/team", {
      agents: [...TEAM, { name: "docs", role: "frontend", harness: "opencode", model: "" }],
    });
    assert.equal(res.status, 200);
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.doesNotMatch(file, /effort/);
  } finally {
    await s.close();
  }
});

test("POST /api/team removes a default agent's workspace table, and says it is still in the team (MET-343, D-010)", async () => {
  const s = await serve(
    {},
    `${WORKSPACE}\n[agents.backend]\nrole = "backend"\nharness = "codex"\nmodel = "gpt-5"\n`,
  );
  try {
    const current = (await s.get("/api/team")) as { agents: TeamAgent[] };
    const rows = current.agents
      .filter((a) => a.name !== "backend")
      .map(({ name, role, harness, model }) => ({ name, role, harness, model }));
    const res = await s.post("/api/team", { agents: rows });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { agents: TeamAgent[]; stillInTeam?: string[] };
    assert.deepEqual(body.stillInTeam, ["backend"]);
    assert.equal(body.agents.find((a) => a.name === "backend")?.harness, "claude-code");
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.doesNotMatch(file, /agents\.backend/);
    // A default with no workspace table still cannot be removed here.
    const noTable = await s.post("/api/team", {
      agents: rows.filter((r) => r.name !== "frontend"),
    });
    assert.equal(noTable.status, 400);
    // The one coordinator is never removed.
    const noCoordinator = await s.post("/api/team", {
      agents: rows.filter((r) => r.name !== "coordinator"),
    });
    assert.equal(noCoordinator.status, 400);
    assert.match(
      ((await noCoordinator.json()) as { message: string }).message,
      /exactly one coordinator/,
    );
  } finally {
    await s.close();
  }
});

test("the binary path must name the harness's own CLI", async () => {
  const s = await serve({ isExecutable: async () => true });
  try {
    const other = await s.post("/api/harnesses/claude-code/path", { path: "/usr/bin/python3" });
    assert.equal(other.status, 400);
    assert.match(((await other.json()) as { message: string }).message, /must end in \/claude/);
    assert.equal((await s.post("/api/harnesses/codex/path", { path: "/opt/codex" })).status, 200);
  } finally {
    await s.close();
  }
});

test("a broken workspace config is a 400 that names the key, not an internal error", async () => {
  const s = await serve();
  try {
    await writeFile(
      join(s.repoDir, ".harnessd", "config.toml"),
      '[limits]\nmax_concurrent = "x"\n',
    );
    const body = (await s.get("/api/team")) as { error: string; message: string };
    assert.equal(body.error, "invalid_config");
    assert.match(body.message, /max_concurrent/);
  } finally {
    await s.close();
  }
});

// OpenCode (MET-92). A fake `opencode` script answers with recorded output and logs argv.
const AUTH_LIST = JSON.stringify([
  { id: "opencode", name: "OpenCode Zen", connections: [{ type: "credential", method: "oauth" }] },
  { id: "deepseek", name: "DeepSeek", connections: [{ type: "credential", method: "key" }] },
  { id: "Bad Id", name: "ignored", connections: [{ type: "credential" }] },
]);
const MODELS = [
  "deepseek/deepseek-chat",
  "deepseek/deepseek-reasoner",
  "openrouter/qwen/qwen3-coder:free",
  "not a model",
  "Bad/upper-provider",
  "deepseek/deepseek-chat",
  "",
].join("\n");

async function fakeOpencode(models = MODELS, auth = AUTH_LIST) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-fake-opencode-"));
  roots.push(root);
  const bin = join(root, "opencode");
  const log = join(root, "argv.log");
  await writeFile(join(root, "models.txt"), models);
  await writeFile(join(root, "auth.json"), auth);
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$*" in',
      `  "auth list --format json --standalone") cat '${join(root, "auth.json")}' ;;`,
      `  "models --standalone") cat '${join(root, "models.txt")}' ;;`,
      '  *) echo "bad argv: $*" >&2; exit 9 ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const calls = async () =>
    (await readFile(log, "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
  return { bin, calls };
}

const OPENCODE_TEAM = `${WORKSPACE}
[agents.builder]
role = "backend"
harness = "opencode"
model = "kimi/kimi-k2"
`;

async function serveOpencode(extra: Partial<SetupOptions> = {}, models?: string) {
  const fake = await fakeOpencode(models);
  let clock = 1_000_000;
  const s = await serve({
    env: { HARNESSD_OPENCODE_BIN: fake.bin },
    isExecutable: async (p) => p === fake.bin,
    now: () => clock,
    ...extra,
  });
  await writeFile(join(s.repoDir, ".harnessd", "config.toml"), OPENCODE_TEAM);
  return { ...s, fake, tick: (ms: number) => (clock += ms) };
}

test("GET /api/setup/opencode/models lists valid provider/model ids once each, and caches them", async () => {
  const s = await serveOpencode();
  try {
    const want = {
      models: [
        "deepseek/deepseek-chat",
        "deepseek/deepseek-reasoner",
        "openrouter/qwen/qwen3-coder:free",
      ],
    };
    assert.deepEqual(await s.get("/api/setup/opencode/models"), want);
    s.tick(MODELS_CACHE_MS - 1);
    assert.deepEqual(await s.get("/api/setup/opencode/models"), want);
    assert.deepEqual(await s.fake.calls(), ["models --standalone"]);
    s.tick(1);
    assert.deepEqual(await s.get("/api/setup/opencode/models"), want);
    assert.deepEqual(await s.fake.calls(), ["models --standalone", "models --standalone"]);
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

test("the models route gives an empty list and a reason, never a 500", async () => {
  const missing = await serve();
  try {
    const res = (await missing.get("/api/setup/opencode/models")) as {
      models: string[];
      reason: string;
    };
    assert.deepEqual(res.models, []);
    assert.match(res.reason, /opencode is not on PATH/);
  } finally {
    await missing.close();
  }
  const empty = await serveOpencode({}, "\n");
  try {
    const res = (await empty.get("/api/setup/opencode/models")) as {
      models: string[];
      reason: string;
    };
    assert.deepEqual(res.models, []);
    assert.match(res.reason, /no models/);
  } finally {
    await empty.close();
  }
  const replies: ExecResult[] = [
    { code: 124, stdout: "", stderr: "" },
    { code: 2, stdout: "", stderr: "Error: token sk-secret-value\n" },
  ];
  const broken = await serveOpencode({
    env: { HARNESSD_OPENCODE_BIN: "/opt/bin/opencode", OPENAI_API_KEY: "sk-secret-value" },
    isExecutable: async (p) => p === "/opt/bin/opencode",
    exec: async () => replies.shift() ?? { code: 0, stdout: "", stderr: "" },
  });
  try {
    const timeout = (await broken.get("/api/setup/opencode/models")) as { reason: string };
    assert.match(timeout.reason, /timed out after 30 s/);
    const failed = (await broken.get("/api/setup/opencode/models")) as { reason: string };
    assert.equal(failed.reason, "opencode models --standalone exited 2");
    assert.doesNotMatch(JSON.stringify(failed), /sk-secret-value|token/);
  } finally {
    await broken.close();
  }
});

test("GET /api/harnesses cards carry the adapter's capabilities (MET-305)", async () => {
  const s = await serve();
  try {
    const body = (await s.get("/api/harnesses")) as {
      harnesses: Array<{ id: string; capabilities?: unknown }>;
    };
    assert.deepEqual(
      body.harnesses.map((h) => [h.id, h.capabilities]),
      [
        ["claude-code", CLAUDE_CODE_CAPABILITIES],
        ["codex", CODEX_CAPABILITIES],
        ["opencode", OPENCODE_CAPABILITIES],
        ["antigravity", AGY_CAPABILITIES],
        ["grok", GROK_CAPABILITIES],
      ],
    );
  } finally {
    await s.close();
  }
});

test("GET /api/harnesses/opencode/models shares the setup models read and its cache (MET-305)", async () => {
  const s = await serveOpencode();
  try {
    const want = {
      models: [
        "deepseek/deepseek-chat",
        "deepseek/deepseek-reasoner",
        "openrouter/qwen/qwen3-coder:free",
      ],
    };
    // OpenCode has no separate effort list: the #variant picks it (D-036).
    const withEffort = { ...want, effort: [] };
    assert.deepEqual(await s.get("/api/harnesses/opencode/models"), withEffort);
    // The same read and cache as /api/setup/opencode/models: no second command.
    assert.deepEqual(await s.get("/api/setup/opencode/models"), want);
    assert.deepEqual(await s.fake.calls(), ["models --standalone"]);
    s.tick(MODELS_CACHE_MS - 1);
    assert.deepEqual(await s.get("/api/harnesses/opencode/models"), withEffort);
    assert.deepEqual(await s.fake.calls(), ["models --standalone"]);
    s.tick(1);
    assert.deepEqual(await s.get("/api/harnesses/opencode/models"), withEffort);
    assert.deepEqual(await s.fake.calls(), ["models --standalone", "models --standalone"]);
    // No request text reaches a command line, and no setup job runs.
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

// The shape of `claude --help` on 2.1.329, in our own words.
const CLAUDE_HELP = [
  "Options:",
  "  --effort <level>             Effort for the session",
  "                               (low, medium, high, xhigh, max)",
  "  --model <model>              The model. An alias (e.g. 'fable', 'opus', or",
  "                               'sonnet') or a full name.",
  "  -n, --name <name>            A name",
].join("\n");

test("GET /api/harnesses/claude-code/models lists the help aliases, then the known full ids, and the effort levels (MET-343, MET-1040)", async () => {
  const calls: string[] = [];
  const s = await serve({
    env: { HARNESSD_CLAUDE_BIN: "/opt/bin/claude" },
    exec: async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return { code: 0, stdout: CLAUDE_HELP, stderr: "" };
    },
  });
  try {
    assert.deepEqual(await s.get("/api/harnesses/claude-code/models"), {
      models: ["fable", "opus", "sonnet", ...CLAUDE_CODE_KNOWN_MODELS],
      effort: ["low", "medium", "high", "xhigh", "max"],
    });
    assert.deepEqual(calls, ["/opt/bin/claude --help"]);
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

test("GET /api/harnesses/codex/models answers model/list's ids and each model's effort (MET-343)", async () => {
  const bins: string[] = [];
  const s = await serve({
    env: { HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/codex",
    codexModels: async (bin) => {
      bins.push(bin);
      return {
        models: ["gpt-6.2-sol", "gpt-6-luna"],
        modelEffort: { "gpt-6-luna": ["low", "medium", "high"] },
      };
    },
  });
  try {
    assert.deepEqual(await s.get("/api/harnesses/codex/models"), {
      models: ["gpt-6.2-sol", "gpt-6-luna"],
      effort: [...CODEX_EFFORTS],
      modelEffort: { "gpt-6-luna": ["low", "medium", "high"] },
    });
    // The list is cached like OpenCode's: a second read starts no second app server.
    await s.get("/api/harnesses/codex/models");
    assert.deepEqual(bins, ["/opt/bin/codex"]);
  } finally {
    await s.close();
  }
});

test("the Codex list read gets its own 5 s budget for every page (MET-1040)", async () => {
  const budgets: number[] = [];
  const s = await serve({
    env: { HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/codex",
    codexModels: async (_bin, o) => {
      budgets.push(o.timeoutMs);
      return { models: ["gpt-a"], modelEffort: {} };
    },
  });
  try {
    await s.get("/api/harnesses/codex/models");
    assert.deepEqual(budgets, [CODEX_MODELS_TIMEOUT_MS]);
    assert.equal(CODEX_MODELS_TIMEOUT_MS, 5_000);
  } finally {
    await s.close();
  }
});

// A fake app server that answers page 1 with a cursor and never answers page 2.
const CODEX_STALL = join(tmpdir(), `harnessd-codex-stall-${process.pid}`);
writeFileSync(
  CODEX_STALL,
  // The route passes only its own env, with no PATH, so the shebang names node itself.
  `#!${process.execPath}
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\\n");
  rest = lines.pop();
  for (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: 0, result: {} }) + "\\n");
    if (msg.method === "model/list" && msg.id === 1) {
      process.stdout.write(JSON.stringify({ id: 1, result: { data: [{ id: "gpt-a", hidden: false }], nextCursor: "p1" } }) + "\\n");
    }
  }
});
setInterval(() => {}, 1000);
`,
);
chmodSync(CODEX_STALL, 0o755);
roots.push(CODEX_STALL);

test("a Codex list that stalls on page 2 ends within the 5 s budget and keeps page 1 (MET-1040)", async () => {
  const logs: string[] = [];
  const s = await serve({
    env: { HARNESSD_CODEX_BIN: CODEX_STALL },
    isExecutable: async (p) => p === CODEX_STALL,
    log: (line) => logs.push(line),
  });
  try {
    const started = Date.now();
    const body = (await s.get("/api/harnesses/codex/models")) as { models: string[] };
    const took = Date.now() - started;
    assert.deepEqual(body.models, ["gpt-a"]);
    assert.ok(took < CODEX_MODELS_TIMEOUT_MS + 2_000, `took ${took} ms`);
    assert.ok(took >= CODEX_MODELS_TIMEOUT_MS - 100, `took ${took} ms`);
    assert.match(logs.join("\n"), /kept 1 page\(s\): codex app-server timed out after 5 s/);
  } finally {
    await s.close();
  }
});

test("a failed Claude Code or Codex list answers the reason, an empty list and the effort list (MET-343)", async () => {
  const s = await serve({
    env: { HARNESSD_CLAUDE_BIN: "/opt/bin/claude", HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/claude" || p === "/opt/bin/codex",
    exec: async () => ({ code: 2, stdout: "", stderr: "token sk-secret" }),
    codexModels: async () => ({ reason: "codex app-server exited 1 before it listed models" }),
  });
  try {
    const claude = await s.get("/api/harnesses/claude-code/models");
    assert.deepEqual(claude, {
      models: [],
      effort: [...CLAUDE_CODE_EFFORTS],
      reason: "claude-code --help exited 2",
    });
    assert.deepEqual(await s.get("/api/harnesses/codex/models"), {
      models: [],
      effort: [...CODEX_EFFORTS],
      reason: "codex app-server exited 1 before it listed models",
    });
  } finally {
    await s.close();
  }
  const absent = await serve({ isExecutable: async () => false });
  try {
    const body = (await absent.get("/api/harnesses/codex/models")) as { reason: string };
    assert.match(body.reason, /Install Codex first/);
  } finally {
    await absent.close();
  }
});

test("GET /api/harnesses/<unknown id>/models is a 404 that runs nothing (MET-305)", async () => {
  const s = await serveOpencode();
  try {
    for (const id of ["cursor"]) {
      const res = await fetch(`${s.url}/api/harnesses/${id}/models`);
      assert.equal(res.status, 404, id);
    }
    assert.deepEqual(await s.fake.calls(), []);
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

test("GET /api/setup/opencode/providers lists signed-in and required providers, ids only", async () => {
  const s = await serveOpencode();
  try {
    assert.deepEqual(await s.get("/api/setup/opencode/providers"), {
      providers: [
        {
          id: "deepseek",
          signedIn: true,
          required: false,
          command: "opencode auth login deepseek",
        },
        { id: "kimi", signedIn: false, required: true, command: "opencode auth login kimi" },
        {
          id: "opencode",
          signedIn: true,
          required: false,
          command: "opencode auth login opencode",
        },
      ],
    });
  } finally {
    await s.close();
  }
});

test("provider sign-in runs `opencode auth login --standalone -- <provider>` from the daemon's own set", async () => {
  const s = await serveOpencode();
  try {
    const res = await s.post("/api/setup/opencode/providers/kimi/signin", {});
    assert.equal(res.status, 200);
    const job = (await res.json()) as { command: string; provider: string; state: string };
    assert.equal(job.command, "opencode auth login kimi");
    assert.equal(job.provider, "kimi");
    assert.deepEqual(s.runs, [`${s.fake.bin} auth login --standalone -- kimi`]);
    // stdin is closed, so a provider that waits for a typed key fails: the job gives the command.
    s.finish(1);
    await settle();
    const done = await jobOf(s, "opencode");
    assert.equal(done?.state, "failed");
    assert.equal(done?.manual, "opencode auth login kimi");
    const body = await s.post("/api/setup/opencode/providers/deepseek/signin", { key: "sk-x" });
    assert.equal(body.status, 400);
  } finally {
    await s.close();
  }
});

test("provider sign-in refuses an id outside the set or the regex with a 404, and runs nothing", async () => {
  const s = await serveOpencode();
  try {
    for (const id of ["openai", "--help", "-x", "Kimi", "a%20b", "x".repeat(65), "..", "a;b"]) {
      const res = await s.post(`/api/setup/opencode/providers/${id}/signin`, {});
      assert.equal(res.status, 404, id);
      // fetch folds ".." away, so the router answers that one before the handler.
      const error = ((await res.json()) as { error: string }).error;
      assert.equal(error, id === ".." ? "not_found" : "unknown_provider", id);
    }
    assert.deepEqual(s.runs, []);
    // Only "openai" passes the regex, so only it reads the set.
    assert.deepEqual(await s.fake.calls(), ["auth list --format json --standalone"]);
  } finally {
    await s.close();
  }
});

test("OpenCode update runs `opencode upgrade`; install gives the installer to copy and runs nothing", async () => {
  const s = await serveOpencode();
  try {
    const install = await s.post("/api/harnesses/opencode/install", {});
    assert.equal(install.status, 200);
    const job = (await install.json()) as Record<string, unknown>;
    assert.equal(job.state, "failed");
    assert.equal(job.command, "curl -fsSL https://opencode.ai/install | bash");
    assert.equal(job.manual, "curl -fsSL https://opencode.ai/install | bash");
    assert.deepEqual(s.runs, []);
    assert.equal((await s.post("/api/harnesses/opencode/signin", {})).status, 404);
    const update = await s.post("/api/harnesses/opencode/update", {});
    assert.equal(update.status, 200);
    assert.equal(((await update.json()) as { command: string }).command, "opencode upgrade");
    assert.deepEqual(s.runs, [`${s.fake.bin} upgrade`]);
  } finally {
    await s.close();
  }
});

// --- MET-353: GET /api/harnesses/<id>/limits ---------------------------------------

test("GET /api/harnesses/<id>/limits answers the read, the source and the hold after it (MET-353)", async () => {
  let reads = 0;
  let hold: { until: string } | undefined = { until: "2026-12-01T07:28:00.000Z" };
  const limits = createLimitReader({
    sources: {
      codex: async () => {
        reads++;
        await new Promise((r) => setTimeout(r, 20));
        return {
          windows: [{ usedPercent: 4, windowMinutes: 300, resetsAt: "2026-12-01T10:30:04.000Z" }],
        };
      },
    },
  });
  // The loop's listener: a read with room ends the hold before the route answers.
  limits.onRead(() => {
    hold = undefined;
  });
  const s = await serve({ limits, hold: (id) => (id === "codex" ? hold : undefined) });
  try {
    const [a, b] = await Promise.all([
      s.get("/api/harnesses/codex/limits"),
      s.get("/api/harnesses/codex/limits"),
    ]);
    const want = {
      source: true,
      read: {
        windows: [{ usedPercent: 4, windowMinutes: 300, resetsAt: "2026-12-01T10:30:04.000Z" }],
      },
    };
    assert.deepEqual(a, want);
    assert.deepEqual(b, want);
    assert.equal(reads, 1, "two calls at once share one read");
    // OpenCode has no read source: runs detect its limits.
    assert.deepEqual(await s.get("/api/harnesses/opencode/limits"), { source: false });
    const unknown = await fetch(`${s.url}/api/harnesses/cursor/limits`);
    assert.equal(unknown.status, 404);
  } finally {
    await s.close();
  }
});

test("a failed limit read answers its reason and the hold in force, never a 500 (MET-353)", async () => {
  const limits = createLimitReader({
    sources: { "claude-code": async () => Promise.reject(new Error("spawn EACCES")) },
  });
  const s = await serve({
    limits,
    hold: () => ({ until: "2026-12-01T09:00:00.000Z" }),
  });
  try {
    const res = await fetch(`${s.url}/api/harnesses/claude-code/limits`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      source: true,
      read: { reason: "the limit read failed: spawn EACCES" },
      hold: { until: "2026-12-01T09:00:00.000Z" },
    });
  } finally {
    await s.close();
  }
});

test("renaming a teammate on a full roster picks a different character", async (t) => {
  const roster = [
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
    "writer",
    "helper",
    "tester",
    "builder",
    "planner",
    "editor",
    "designer",
  ];
  const config = roster
    .map((name, index) => {
      const role = index < 5 ? name : "frontend";
      return `[agents.${name}]\nrole = "${role}"\nharness = "claude-code"\ncharacter = "${CHARACTERS[index]?.id}"\n`;
    })
    .join("\n");
  const oldId = CHARACTERS[5]?.id;
  const s = await serve({}, config);
  // In the old picker every preset has one use, including the removed teammate's.
  t.mock.method(Math, "random", () => 5.5 / 12);
  try {
    const { agents } = (await s.get("/api/team")) as { agents: TeamAgent[] };
    const response = await s.post("/api/team", {
      agents: agents.map(({ name, role, harness, model }) => ({
        name: name === "writer" ? "scribe" : name,
        role,
        harness,
        model,
      })),
    });
    assert.equal(response.status, 200);
    const saved = (await response.json()) as { agents: TeamAgent[] };
    const id = saved.agents.find((agent) => agent.name === "scribe")?.character;
    assert.ok(CHARACTERS.some((preset) => preset.id === id));
    assert.notEqual(id, oldId);
  } finally {
    await s.close();
  }
});

const KEEP = [
  { name: "coordinator", role: "coordinator", harness: "claude-code" },
  { name: "backend", role: "backend", harness: "claude-code" },
  { name: "frontend", role: "frontend", harness: "claude-code" },
  { name: "qa", role: "qa", harness: "claude-code" },
  { name: "reviewer", role: "reviewer", harness: "codex" },
  { name: "docs", role: "frontend", harness: "claude-code" },
];

type TeamBody = {
  agents: Array<{
    name: string;
    fallbacks: Array<{ harness: string; model: string }>;
    fallbacksSource: string;
  }>;
  revision: string;
};

test("fallbacks: GET shows them, the revision covers an edit, and a stale save is a 409 (D-085)", async () => {
  const s = await serve();
  try {
    const first = (await s.get("/api/team")) as TeamBody;
    const docs = first.agents.find((a) => a.name === "docs");
    assert.deepEqual(docs?.fallbacks, []);
    assert.equal(docs?.fallbacksSource, "role");

    const rows = KEEP.map((r) =>
      r.name === "docs"
        ? { ...r, fallbacks: [{ harness: "codex", model: "gpt-6.2-sol" }, { harness: "opencode" }] }
        : r,
    );
    const saved = await s.post("/api/team", { agents: rows, revision: first.revision });
    assert.equal(saved.status, 200);
    const file = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.match(
      file,
      /fallbacks = \[\{ harness = "codex", model = "gpt-6\.2-sol" \}, \{ harness = "opencode" \}\]/,
    );
    const after = (await s.get("/api/team")) as TeamBody;
    const edited = after.agents.find((a) => a.name === "docs");
    assert.deepEqual(edited?.fallbacks, [
      { harness: "codex", model: "gpt-6.2-sol" },
      { harness: "opencode", model: "" },
    ]);
    assert.equal(edited?.fallbacksSource, "list");
    assert.notEqual(after.revision, first.revision);

    const stale = await s.post("/api/team", { agents: rows, revision: first.revision });
    assert.equal(stale.status, 409);
    assert.equal(
      ((await stale.json()) as { code?: string; error?: string }).code ?? "stale_team",
      "stale_team",
    );

    // A row with no fallbacks key keeps the list; [] writes it empty; null removes it.
    const kept = await s.post("/api/team", { agents: KEEP });
    assert.equal(kept.status, 200);
    assert.match(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      /fallbacks = \[\{/,
    );
    const none = KEEP.map((r) => (r.name === "docs" ? { ...r, fallbacks: [] } : r));
    await s.post("/api/team", { agents: none });
    assert.match(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      /fallbacks = \[\]/,
    );
    const cleared = KEEP.map((r) => (r.name === "docs" ? { ...r, fallbacks: null } : r));
    await s.post("/api/team", { agents: cleared });
    assert.doesNotMatch(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      /fallbacks/,
    );
  } finally {
    await s.close();
  }
});

test("fallbacks: a duplicate harness or an unknown one is a 400 that writes nothing (D-085)", async () => {
  const s = await serve();
  try {
    for (const fallbacks of [[{ harness: "codex" }, { harness: "codex" }], [{ harness: "vim" }]]) {
      const rows = KEEP.map((r) => (r.name === "docs" ? { ...r, fallbacks } : r));
      const res = await s.post("/api/team", { agents: rows });
      assert.equal(res.status, 400);
    }
    assert.deepEqual(s.syncs, []);
  } finally {
    await s.close();
  }
});

// --- MET-387: the Team save picks the config layer -----------------------------------

// The repo's own `docs` agent stays in every row set: a global save never removes it.
const WITH_DOCS = [...TEAM, { name: "docs", role: "frontend", harness: "claude-code" }];

test('POST /api/team with layer "global" writes the global agent tables and keeps every other table and comment', async () => {
  const s = await serve();
  try {
    const globalFile = join(s.globalDir, "config.toml");
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const repoBefore = await readFile(repoFile, "utf8");
    const res = await s.post("/api/team", { agents: WITH_DOCS, layer: "global" });
    assert.equal(res.status, 200);
    assert.deepEqual(s.syncs, [s.repoDir]);
    assert.equal(await readFile(repoFile, "utf8"), repoBefore, "the repo file is untouched");
    const file = await readFile(globalFile, "utf8");
    assert.match(file, /^# Machine settings\.\n\[daemon\]\nport = 4747\n/);
    assert.match(
      file,
      /\[agents\.backend\]\nrole = "backend"\nharness = "codex"\nmodel = "gpt-5"\n/,
    );
  } finally {
    await s.close();
  }
});

test("a global save keeps [secrets.*] and the comments of the global file", async () => {
  const s = await serve();
  try {
    const globalFile = join(s.globalDir, "config.toml");
    await writeFile(
      globalFile,
      '# Mine.\n[daemon]\nport = 4747\n\n# Keep this.\n[agents.backend]\nrole = "backend"\nharness = "claude-code"\n',
    );
    const res = await s.post("/api/team", { agents: WITH_DOCS, layer: "global" });
    assert.equal(res.status, 200);
    const file = await readFile(globalFile, "utf8");
    assert.match(file, /# Mine\.\n\[daemon\]/);
    assert.match(file, /# Keep this\.\n\[agents\.backend\]\nrole = "backend"\nharness = "codex"/);
  } finally {
    await s.close();
  }
});

test("the layer defaults to the repo, and any other value is a 400 that writes nothing", async () => {
  const s = await serve();
  try {
    const bad = await s.post("/api/team", { agents: WITH_DOCS, layer: "workspace" });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { message: string }).message, /layer must be/);
    assert.deepEqual(s.syncs, []);
    const repo = await s.post("/api/team", { agents: WITH_DOCS, layer: "repo" });
    assert.equal(repo.status, 200);
    assert.match(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      /\[agents\.backend\]/,
    );
    assert.doesNotMatch(await readFile(join(s.globalDir, "config.toml"), "utf8"), /agents/);
  } finally {
    await s.close();
  }
});

test("the revision covers both layers: a save from either surface makes the other's revision stale", async () => {
  const s = await serve();
  try {
    const first = (await s.get("/api/team")) as { revision: string };
    assert.equal((await s.post("/api/team", { agents: WITH_DOCS, layer: "global" })).status, 200);
    const stale = await s.post("/api/team", {
      agents: WITH_DOCS.map((a) => (a.name === "qa" ? { ...a, model: "sonnet" } : a)),
      revision: first.revision,
      layer: "repo",
    });
    assert.equal(stale.status, 409);
    const second = (await s.get("/api/team")) as { revision: string };
    assert.equal(
      (await s.post("/api/team", { agents: WITH_DOCS, revision: second.revision, layer: "repo" }))
        .status,
      200,
    );
    const staleGlobal = await s.post("/api/team", {
      agents: WITH_DOCS,
      revision: first.revision,
      layer: "global",
    });
    assert.equal(staleGlobal.status, 409);
  } finally {
    await s.close();
  }
});

test("a global save lists the fields the repo layer still sets", async () => {
  const s = await serve();
  try {
    await writeFile(
      join(s.repoDir, ".harnessd", "config.toml"),
      '[agents.backend]\nrole = "backend"\nharness = "claude-code"\nmodel = "opus"\n',
    );
    const res = await s.post("/api/team", {
      agents: WITH_DOCS.map((a) =>
        a.name === "backend" ? { ...a, harness: "codex", model: "gpt-6" } : a,
      ),
      layer: "global",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { shadowed?: Record<string, string[]> };
    assert.deepEqual(body.shadowed?.backend, ["role", "harness", "model"]);
    assert.match(await readFile(join(s.globalDir, "config.toml"), "utf8"), /model = "gpt-6"/);
  } finally {
    await s.close();
  }
});

test("a global save removes a row only when the global file holds that table", async () => {
  const s = await serve();
  try {
    const rows = WITH_DOCS.filter((a) => a.name !== "docs");
    const res = await s.post("/api/team", { agents: rows, layer: "global" });
    assert.equal(res.status, 400);
    assert.match(
      ((await res.json()) as { message: string }).message,
      /outside the global config\.toml/,
    );
    await s.post("/api/team", {
      agents: [...TEAM, { name: "docs", role: "frontend", harness: "claude-code" }],
      layer: "global",
    });
    const removed = await s.post("/api/team", { agents: WITH_DOCS, layer: "global" });
    assert.equal(removed.status, 200);
    assert.doesNotMatch(await readFile(join(s.globalDir, "config.toml"), "utf8"), /agents\.ops/);
  } finally {
    await s.close();
  }
});

// --- instruction layers and the token budget (MET-395) -----------------------

type LayerBody = {
  agents: TeamAgent[];
  revision: string;
  limits: { token_budget: { S: number; M: number }; cached_token_weight: number; revision: string };
};

test("GET /api/team lists the instruction layers in merge order, with empty layers (MET-395)", async () => {
  const s = await serve();
  try {
    await writeFile(join(s.globalDir, "AGENTS.md"), "Global rules.\n");
    await mkdir(join(s.globalDir, "agents"), { recursive: true });
    await writeFile(
      join(s.globalDir, "agents", "docs.md"),
      "---\nrole: frontend\n---\nGlobal docs.\n",
    );
    await writeFile(
      join(s.repoDir, ".harnessd", "config.toml"),
      `${WORKSPACE}instructions = "Repo docs."\n`,
    );
    const body = (await s.get("/api/team")) as LayerBody;
    const docs = body.agents.find((a) => a.name === "docs");
    assert.deepEqual(docs?.layers, [
      { source: "global_agents_md", file: "~/.harnessd/AGENTS.md", text: "Global rules." },
      { source: "repo_agents_md", file: ".harnessd/AGENTS.md", text: "" },
      { source: "own_global", file: "~/.harnessd/agents/docs.md", text: "Global docs." },
      { source: "own_repo", file: ".harnessd/config.toml", text: "Repo docs." },
    ]);
    assert.equal(
      docs?.instructions,
      "Global docs.\n\nRepo docs.",
      "the joined string is unchanged",
    );
    const backend = body.agents.find((a) => a.name === "backend");
    assert.deepEqual(
      backend?.layers?.map((l) => [l.source, l.file, l.text === ""]),
      [
        ["global_agents_md", "~/.harnessd/AGENTS.md", false],
        ["repo_agents_md", ".harnessd/AGENTS.md", true],
        ["own_global", "~/.harnessd/config.toml", true],
        ["own_repo", ".harnessd/config.toml", true],
      ],
    );
    assert.deepEqual(body.limits.token_budget, { S: 3_000_000, M: 6_000_000 });
    assert.equal(typeof body.limits.cached_token_weight, "number");
  } finally {
    await s.close();
  }
});

test("a save to an agents/<name>.md layer rewrites only the body and keeps the frontmatter (MET-395)", async () => {
  const s = await serve();
  try {
    const file = join(s.repoDir, ".harnessd", "agents", "docs.md");
    await mkdir(join(s.repoDir, ".harnessd", "agents"), { recursive: true });
    const front = "---\n# the docs writer\nmodel:   opus\n---\n";
    await writeFile(file, `${front}\nOld body.\n`);
    const before = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    const read = (await s.get("/api/team")) as LayerBody;
    const docs = read.agents.find((a) => a.name === "docs");
    assert.equal(docs?.layers?.[3]?.file, ".harnessd/agents/docs.md");
    assert.equal(docs?.layers?.[3]?.text, "Old body.");
    const res = await s.post("/api/team", {
      revision: read.revision,
      agents: read.agents.map((a) =>
        a.name === "docs"
          ? {
              name: a.name,
              role: a.role,
              harness: a.harness,
              model: a.model,
              instructions: "New body.",
            }
          : { name: a.name, role: a.role, harness: a.harness, model: a.model },
      ),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await readFile(file, "utf8"), `${front}\nNew body.\n`);
    assert.equal(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      before,
      "no instructions key is added to config.toml",
    );
    const after = (await res.json()) as LayerBody;
    assert.equal(after.agents.find((a) => a.name === "docs")?.layers?.[3]?.text, "New body.");
  } finally {
    await s.close();
  }
});

test("a repo save writes only the repo block and never copies the global own block (MET-395)", async () => {
  const s = await serve();
  try {
    await writeFile(
      join(s.globalDir, "config.toml"),
      '[agents.docs]\nrole = "frontend"\nharness = "claude-code"\ninstructions = "Global docs."\n',
    );
    const read = (await s.get("/api/team")) as LayerBody;
    const row = (a: TeamAgent, instructions?: string) => ({
      name: a.name,
      role: a.role,
      harness: a.harness,
      model: a.model,
      ...(instructions === undefined ? {} : { instructions }),
    });
    const res = await s.post("/api/team", {
      revision: read.revision,
      agents: read.agents.map((a) => row(a, a.name === "docs" ? "Repo docs." : undefined)),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const repo = await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.match(repo, /instructions = """\nRepo docs\."""/);
    assert.doesNotMatch(repo, /Global docs/);
    const docs = ((await res.json()) as LayerBody).agents.find((a) => a.name === "docs");
    assert.deepEqual(
      docs?.layers?.slice(2).map((l) => l.text),
      ["Global docs.", "Repo docs."],
    );
    // A stale revision answers 409 and writes nothing.
    const stale = await s.post("/api/team", {
      revision: read.revision,
      agents: read.agents.map((a) => row(a, a.name === "docs" ? "Other." : undefined)),
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { error: string }).error, "stale_team");
  } finally {
    await s.close();
  }
});

test("an instructions-only save writes only the instructions key and keeps each layer's model (MET-396 R1)", async () => {
  const s = await serve({}, `${WORKSPACE}model = "model-b"\n`);
  try {
    const globalFile = join(s.globalDir, "config.toml");
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    await writeFile(
      globalFile,
      '# Machine.\n[agents.docs]\nrole = "frontend"\nharness = "claude-code"\nmodel = "model-a"\n',
    );
    const read = (await s.get("/api/team")) as LayerBody;
    assert.equal(read.agents.find((a) => a.name === "docs")?.model, "model-b");
    const rows = (instructions: string) =>
      read.agents.map((a) => ({
        name: a.name,
        role: a.role,
        harness: a.harness,
        model: a.model,
        ...(a.name === "docs" ? { instructions } : {}),
      }));
    const res = await s.post("/api/team", {
      revision: read.revision,
      layer: "global",
      agents: rows("All repos docs."),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const global = await readFile(globalFile, "utf8");
    assert.match(global, /model = "model-a"/);
    assert.doesNotMatch(global, /model-b/);
    assert.match(global, /instructions = """\nAll repos docs\."""/);
    assert.match(await readFile(repoFile, "utf8"), /model = "model-b"/);

    // A layer with no table for the member gets its role and the instructions, no model.
    await writeFile(globalFile, "# Machine.\n");
    const again = (await s.get("/api/team")) as LayerBody;
    const second = await s.post("/api/team", {
      revision: again.revision,
      layer: "global",
      agents: again.agents.map((a) => ({
        name: a.name,
        role: a.role,
        harness: a.harness,
        model: a.model,
        ...(a.name === "docs" ? { instructions: "Only this." } : {}),
      })),
    });
    assert.equal(second.status, 200, await second.clone().text());
    assert.match(
      await readFile(globalFile, "utf8"),
      /\[agents\.docs\]\nrole = "frontend"\ninstructions = """\nOnly this\."""\n?$/,
    );
  } finally {
    await s.close();
  }
});

test("GET /api/team names the skills list each layer sets (MET-396)", async () => {
  const s = await serve({}, `${WORKSPACE}skills = ["tdd"]\n`);
  try {
    await writeFile(
      join(s.globalDir, "config.toml"),
      '[agents.docs]\nrole = "frontend"\nharness = "claude-code"\nskills = []\n',
    );
    const read = (await s.get("/api/team")) as { agents: TeamAgent[] };
    const docs = read.agents.find((a) => a.name === "docs");
    assert.deepEqual(docs?.skillsByLayer, { global: [], repo: ["tdd"] });
    assert.deepEqual(read.agents.find((a) => a.name === "backend")?.skillsByLayer, {});
  } finally {
    await s.close();
  }
});

const LIMITS_FILE = `# Workspace.
[linear]
team_id = "MET"

[limits]
max_parents = 2 # keep me
token_budget = { S = 1000000, M = 2000000 } # budget

# Docs writer.
[agents.docs]
role = "frontend"
harness = "claude-code"
`;

test("POST /api/limits/token-budget writes only [limits] token_budget and keeps comments (D-089)", async () => {
  const s = await serve({}, LIMITS_FILE);
  try {
    const read = (await s.get("/api/team")) as LayerBody;
    assert.deepEqual(read.limits.token_budget, { S: 1_000_000, M: 2_000_000 });
    const res = await s.post("/api/limits/token-budget", {
      M: 5_000_000,
      revision: read.limits.revision,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const answer = (await res.json()) as LayerBody["limits"];
    assert.deepEqual(answer.token_budget, { S: 1_000_000, M: 5_000_000 });
    assert.notEqual(answer.revision, read.limits.revision);
    assert.equal(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      LIMITS_FILE.replace("M = 2000000", "M = 5000000"),
    );
    // The old revision is now stale.
    const stale = await s.post("/api/limits/token-budget", {
      S: 7,
      revision: read.limits.revision,
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { error: string }).error, "stale_limits");
  } finally {
    await s.close();
  }
});

test("POST /api/limits/token-budget rejects 0, fractions, strings and an empty body (D-089)", async () => {
  const s = await serve({}, LIMITS_FILE);
  try {
    const { limits } = (await s.get("/api/team")) as LayerBody;
    for (const body of [
      { S: 0 },
      { M: 1.5 },
      { S: "7" },
      { S: -3 },
      {},
      { S: 1, layer: "other" },
      { S: 1, extra: true },
    ]) {
      const res = await s.post("/api/limits/token-budget", { ...body, revision: limits.revision });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(((await res.json()) as { error: string }).error, "invalid_body");
    }
    const noRevision = await s.post("/api/limits/token-budget", { S: 1 });
    assert.equal(noRevision.status, 400);
    assert.equal(await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"), LIMITS_FILE);
  } finally {
    await s.close();
  }
});

test("a global token budget save keeps [secrets.*] and the other tables (D-089)", async () => {
  const s = await serve();
  try {
    const global = `# Machine.
[daemon]
port = 4747

[secrets.linear]
api_key = "env:LINEAR_API_KEY" # reference only
`;
    await writeFile(join(s.globalDir, "config.toml"), global);
    const { limits } = (await s.get("/api/team")) as LayerBody;
    const res = await s.post("/api/limits/token-budget", {
      S: 111,
      layer: "global",
      revision: limits.revision,
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(
      await readFile(join(s.globalDir, "config.toml"), "utf8"),
      `${global}\n[limits]\ntoken_budget = { S = 111 }\n`,
    );
    const after = (await s.get("/api/team")) as LayerBody;
    assert.deepEqual(after.limits.token_budget, { S: 111, M: 6_000_000 });
  } finally {
    await s.close();
  }
});

test("a save whose text starts with a rule keeps the member file loadable (MET-395)", async () => {
  const s = await serve();
  try {
    const dir = join(s.repoDir, ".harnessd", "agents");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "docs.md"), "Plain body.\n");
    const read = (await s.get("/api/team")) as LayerBody;
    const res = await s.post("/api/team", {
      revision: read.revision,
      agents: read.agents.map((a) => ({
        name: a.name,
        role: a.role,
        harness: a.harness,
        model: a.model,
        ...(a.name === "docs" ? { instructions: "---\nAbove the line.\n---\nBelow." } : {}),
      })),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const after = (await res.json()) as LayerBody;
    assert.equal(
      after.agents.find((a) => a.name === "docs")?.layers?.[3]?.text,
      "---\nAbove the line.\n---\nBelow.",
    );
    const config = await loadConfig({
      globalDir: s.globalDir,
      workspaceDir: join(s.repoDir, ".harnessd"),
    });
    assert.ok(resolveAgentConfig(config, "docs").instructions.includes("Above the line."));
  } finally {
    await s.close();
  }
});

test("the limits revision covers both layers, so a global save is stale for a second editor (D-089)", async () => {
  const s = await serve({}, LIMITS_FILE);
  try {
    const read = (await s.get("/api/team")) as LayerBody;
    // The repo sets S, so the effective S does not change with a global S save.
    const first = await s.post("/api/limits/token-budget", {
      S: 42,
      layer: "global",
      revision: read.limits.revision,
    });
    assert.equal(first.status, 200, await first.clone().text());
    const answer = (await first.json()) as LayerBody["limits"];
    assert.equal(answer.token_budget.S, 1_000_000, "the repo value still wins");
    assert.notEqual(answer.revision, read.limits.revision);
    const second = await s.post("/api/limits/token-budget", {
      S: 43,
      layer: "global",
      revision: read.limits.revision,
    });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { error: string }).error, "stale_limits");
    assert.match(await readFile(join(s.globalDir, "config.toml"), "utf8"), /S = 42/);
  } finally {
    await s.close();
  }
});

test("skills: no skill, then null restores the role default, through POST /api/team (MET-396)", async () => {
  const s = await serve();
  try {
    await withSkill(s.globalDir, "tdd");
    const docs = { name: "docs", role: "frontend", harness: "claude-code", model: "opus" };
    const read = async () =>
      ((await s.get("/api/team")) as { agents: TeamAgent[] }).agents.find((a) => a.name === "docs");
    const file = () => readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8");
    assert.equal((await s.post("/api/team", { agents: [...TEAM, docs] })).status, 200);
    assert.equal((await read())?.skills, undefined);
    // An explicit no-skill selection is a saved empty list.
    assert.equal(
      (await s.post("/api/team", { agents: [...TEAM, { ...docs, noSkills: true }] })).status,
      200,
    );
    assert.match(await file(), /skills = \[\]/);
    assert.deepEqual((await read())?.skills, []);
    // A repeat is unchanged; an empty list and null both remove the override, so they are not.
    assert.equal(
      (await s.post("/api/team", { agents: [...TEAM, { ...docs, skills: null }] })).status,
      200,
    );
    assert.doesNotMatch(await file(), /skills/);
    assert.equal((await read())?.skills, undefined);
    assert.equal(
      (await s.post("/api/team", { agents: [...TEAM, { ...docs, noSkills: true }] })).status,
      200,
    );
    assert.equal(
      (await s.post("/api/team", { agents: [...TEAM, { ...docs, skills: [] }] })).status,
      200,
    );
    assert.doesNotMatch(await file(), /skills/);
  } finally {
    await s.close();
  }
});

// --- MET-1040: POST /api/harnesses/<id>/models/check ---------------------------------

const RUN_BASE: RunResult = {
  status: "ok",
  exitCode: 0,
  durationMs: 1,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** A fake check runner: records each call and answers the given run. */
function fakeCheck(answer: Partial<RunResult>) {
  const calls: Array<{ harness: string; bin: string; task: Task; cwd: string }> = [];
  const run: ModelCheckRun = async (harness, bin, task, cwd) => {
    calls.push({ harness, bin, task, cwd });
    return { ...RUN_BASE, ...answer };
  };
  return { calls, run };
}

const checkPost = async (s: Awaited<ReturnType<typeof serve>>, id: string, body: unknown) => {
  const res = await s.post(`/api/harnesses/${id}/models/check`, body);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

test("POST models/check runs one read-only, one-turn, 60 s test run with the typed model (MET-1040)", async () => {
  const fake = fakeCheck({ status: "ok" });
  const s = await serve({
    env: { HARNESSD_CLAUDE_BIN: "/opt/bin/claude" },
    modelCheckRun: fake.run,
  });
  try {
    assert.deepEqual(await checkPost(s, "claude-code", { model: "claude-opus-5-5" }), {
      status: 200,
      body: { result: "ok" },
    });
    assert.equal(fake.calls.length, 1);
    const call = fake.calls[0];
    assert.equal(call?.harness, "claude-code");
    assert.equal(call?.bin, "/opt/bin/claude");
    assert.equal(call?.cwd, s.repoDir);
    assert.equal(call?.task.model, "claude-opus-5-5");
    assert.equal(call?.task.readOnly, true);
    assert.equal(call?.task.maxTurns, 1);
    assert.equal(call?.task.budgetMs, MODEL_CHECK_TIMEOUT_MS);
    assert.equal(call?.task.budgetMs, 60_000);
    assert.equal(call?.task.prompt, MODEL_CHECK_PROMPT);
    assert.equal(call?.task.chat, undefined);
    // A setup job never ran.
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

test("POST models/check answers unknown_model with the masked message cut to 300 characters (MET-1040)", async () => {
  const long = `model not found: sk-live-secret ${"x".repeat(1000)}`;
  const fake = fakeCheck({ status: "error", exitCode: 1, error: long });
  const s = await serve({
    env: { HARNESSD_CLAUDE_BIN: "/opt/bin/claude", ANTHROPIC_API_KEY: "sk-live-secret" },
    modelCheckRun: fake.run,
  });
  try {
    const { status, body } = await checkPost(s, "claude-code", { model: "claude-nope-1" });
    assert.equal(status, 200);
    assert.equal(body.result, "unknown_model");
    const message = String(body.message);
    assert.equal(message.length, MODEL_CHECK_MESSAGE_MAX);
    assert.equal(message.length, 300);
    assert.ok(message.startsWith("model not found: "));
    assert.ok(!message.includes("sk-live-secret"));
  } finally {
    await s.close();
  }
});

test("POST models/check answers not_checked for a limit, a sign-in error, a timeout and a missing harness (MET-1040)", async () => {
  const cases: Array<[Partial<RunResult>, string]> = [
    [{ status: "limited", reason: "usage_limit", error: "limit" }, "limited"],
    [{ status: "error", reason: "auth", error: "Not logged in" }, "auth"],
    [{ status: "timeout", error: "budget of 60000ms exceeded" }, "timeout"],
  ];
  for (const [run, reason] of cases) {
    const fake = fakeCheck(run);
    const s = await serve({
      env: { HARNESSD_CLAUDE_BIN: "/opt/bin/claude" },
      modelCheckRun: fake.run,
    });
    try {
      assert.deepEqual(await checkPost(s, "claude-code", { model: "opus" }), {
        status: 200,
        body: { result: "not_checked", reason },
      });
    } finally {
      await s.close();
    }
  }
  const fake = fakeCheck({ status: "ok" });
  const absent = await serve({ isExecutable: async () => false, modelCheckRun: fake.run });
  try {
    assert.deepEqual(await checkPost(absent, "codex", { model: "gpt-6.2-sol" }), {
      status: 200,
      body: { result: "not_checked", reason: "not_installed" },
    });
    assert.equal(fake.calls.length, 0);
  } finally {
    await absent.close();
  }
});

test("POST models/check takes a capped run as ok only when the model replied first (MET-1040)", async () => {
  const silent = fakeCheck({ status: "error", reason: "turn_cap", error: "turn cap (1 turns)" });
  const quiet = await serve({
    env: { HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/codex",
    modelCheckRun: silent.run,
  });
  try {
    assert.deepEqual(await checkPost(quiet, "codex", { model: "gpt-6.2-sol" }), {
      status: 200,
      body: { result: "not_checked", reason: "no_reply" },
    });
  } finally {
    await quiet.close();
  }
  const fake = fakeCheck({
    status: "error",
    reason: "turn_cap",
    error: "turn cap (1 turns)",
    finalText: "ok",
  });
  const s = await serve({
    env: { HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/codex",
    modelCheckRun: fake.run,
  });
  try {
    assert.deepEqual(await checkPost(s, "codex", { model: "gpt-6.2-sol" }), {
      status: 200,
      body: { result: "ok" },
    });
  } finally {
    await s.close();
  }
});

// A fake OpenCode that starts a step and a second one with no reply, then hangs: the cap
// kills it right after a step_start (review R1).
const OPENCODE_NO_REPLY = join(tmpdir(), `harnessd-oc-no-reply-${process.pid}`);
writeFileSync(
  OPENCODE_NO_REPLY,
  `#!/usr/bin/env node
const step = (n) => JSON.stringify({ type: "step_start", timestamp: n, sessionID: "ses_c", part: { id: "prt_" + n, sessionID: "ses_c", messageID: "msg_" + n, type: "step-start" } });
process.stdout.write(step(1) + "\\n" + step(2) + "\\n");
setInterval(() => {}, 1000);
`,
);
chmodSync(OPENCODE_NO_REPLY, 0o755);
roots.push(OPENCODE_NO_REPLY);

test("POST models/check: an OpenCode run killed right after step_start is not ok (MET-1040)", async () => {
  const tasks: Task[] = [];
  const s = await serve({
    env: { HARNESSD_OPENCODE_BIN: OPENCODE_NO_REPLY },
    isExecutable: async (p) => p === OPENCODE_NO_REPLY,
    // The real adapter and parser, so the turn cap and the events are OpenCode's own.
    modelCheckRun: (_harness, bin, task, cwd) => {
      tasks.push(task);
      return createOpenCodeAdapter({ bin, killGraceMs: 200 }).start(task, cwd).result;
    },
  });
  try {
    assert.deepEqual(await checkPost(s, "opencode", { model: "deepseek/deepseek-chat" }), {
      status: 200,
      body: { result: "not_checked", reason: "no_reply" },
    });
    // OpenCode counts a step at its start, so its cap lets the first step reply.
    assert.equal(tasks[0]?.maxTurns, MODEL_CHECK_TURNS.opencode);
    assert.equal(MODEL_CHECK_TURNS.opencode, 2);
  } finally {
    await s.close();
  }
});

test("POST models/check: a Claude Code sign-in failure, parsed by the real adapter, is not_checked auth (MET-1040)", async () => {
  const fakeClaude = join(import.meta.dirname, "../../test/fixtures/fake-claude.mjs");
  const transcript = join(import.meta.dirname, "../../test/fixtures/claude/auth-invalid-key.jsonl");
  const s = await serve({
    env: { HARNESSD_CLAUDE_BIN: fakeClaude },
    isExecutable: async (p) => p === fakeClaude,
    modelCheckRun: (_harness, bin, task, cwd) =>
      createClaudeCodeAdapter({
        bin,
        env: { FAKE_CLAUDE_TRANSCRIPT: transcript, FAKE_CLAUDE_EXIT: "1" },
      }).start(task, cwd).result,
  });
  try {
    assert.deepEqual(await checkPost(s, "claude-code", { model: "claude-opus-5-5" }), {
      status: 200,
      body: { result: "not_checked", reason: "auth" },
    });
  } finally {
    await s.close();
  }
});

test("POST models/check rejects a model that starts with - or a bad body, and starts no process (MET-1040)", async () => {
  const fake = fakeCheck({ status: "ok" });
  const s = await serve({
    env: { HARNESSD_CLAUDE_BIN: "/opt/bin/claude" },
    modelCheckRun: fake.run,
  });
  try {
    for (const body of [
      { model: "--dangerously-skip-permissions" },
      { model: "-m" },
      { model: "" },
      { model: "a\nb" },
      { model: "opus", extra: 1 },
      { model: 3 },
      [],
    ]) {
      const res = await checkPost(s, "claude-code", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error, "invalid_body");
    }
    // OpenCode takes the team save's own <provider>/<model> rule.
    assert.equal((await checkPost(s, "opencode", { model: "no-provider" })).status, 400);
    assert.equal((await checkPost(s, "nope", { model: "opus" })).status, 404);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(s.runs, []);
  } finally {
    await s.close();
  }
});

// --- MET-399: POST /api/harnesses/<id>/recheck -------------------------------------

const OPENCODE_OK: Check[] = [
  { id: "harness.opencode.cli", state: "ok", detail: "2.3.2 (/bin/opencode)", fix: "" },
  { id: "harness.opencode.auth", state: "ok", detail: "1 provider signed in", fix: "" },
];

/** Collects every `recheck` event the bus sends live. */
function recheckEvents(bus: EventBus) {
  const seen: Array<{ fact: string; state: string; harness: string }> = [];
  const send: SendServerEvent = Object.assign(
    (event: ServerEvent): boolean => {
      if (event.type === "recheck") seen.push(event.data);
      return true;
    },
    { onDrain: () => () => {}, close: () => {} },
  );
  const stop = bus.subscribe(undefined, send);
  return { seen, stop };
}

test("Recheck refreshes cli, auth, models, effort and limits; a held OpenCode is probed and each fact marks a change (MET-399)", async () => {
  let hold: { until: string } | undefined = { until: "2026-12-02T12:00:00.000Z" };
  let probes = 0;
  const fresh: Check[][] = [];
  let held: Check[] = [
    OPENCODE_OK[0] as Check,
    { id: "harness.opencode.auth", state: "fail", detail: "no provider", fix: "x" },
  ];
  const s = await serveOpencode({
    checks: async (o) => {
      assert.deepEqual(o.harnessesOnly, ["opencode"]);
      return OPENCODE_OK;
    },
    // The daemon's held checks: auth failed before; a Recheck's fresh checks replace them.
    checksBefore: () => held,
    onChecks: (c) => {
      fresh.push([...c]);
      held = [...c];
    },
    hold: (id) => (id === "opencode" ? hold : undefined),
    probe: async () => {
      probes++;
      hold = undefined;
      return { kind: "ended", endedAt: "2026-12-02T10:00:00.000Z" };
    },
  });
  const events = recheckEvents(s.bus);
  try {
    // A cached list from before; the Recheck reads again with the cache skipped.
    await s.get("/api/harnesses/opencode/models");
    const before = (await s.fake.calls()).length;
    await writeFile(join(dirname(s.fake.bin), "models.txt"), "kimi/kimi-k2\n");
    const res = await s.post("/api/harnesses/opencode/recheck", {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as { facts: Array<Record<string, unknown>> };
    assert.deepEqual(
      body.facts.map((f) => [f.fact, f.state, f.changed]),
      [
        ["cli", "ok", false],
        ["auth", "ok", true],
        ["models", "ok", true],
        ["effort", "ok", false],
        ["limits", "ok", true],
      ],
    );
    assert.equal(body.facts[2]?.detail, "1 model");
    assert.equal(body.facts[4]?.detail, "probe passed, hold ended");
    assert.equal(probes, 1);
    assert.equal((await s.fake.calls()).length, before + 1, "the model list was read again");
    assert.deepEqual(fresh[0], OPENCODE_OK, "the fresh checks reach the daemon");
    assert.deepEqual(events.seen.map((e) => e.fact).sort(), [
      "auth",
      "cli",
      "effort",
      "limits",
      "models",
    ]);
    assert.ok(events.seen.every((e) => e.harness === "opencode"));

    // A second Recheck: nothing moved, and the harness is no longer held, so no probe.
    const again = (await (await s.post("/api/harnesses/opencode/recheck", {})).json()) as {
      facts: Array<{ fact: string; changed: boolean; detail: string }>;
    };
    assert.equal(probes, 1, "an unheld harness is never probed");
    assert.deepEqual(
      again.facts.map((f) => f.changed),
      [false, false, false, false, false],
    );
    assert.equal(again.facts[4]?.detail, "no hold; this CLI has no live limit read");
  } finally {
    events.stop();
    await s.close();
  }
});

test("a Recheck fact that fails is that fact's fail, never a 500 (MET-399)", async () => {
  const s = await serveOpencode({
    checks: async () => {
      throw new Error("status engine down");
    },
    hold: () => ({ until: "2026-12-02T12:00:00.000Z" }),
    probe: async () => ({ kind: "failed", reason: "OpenCode is not signed in: 401" }),
  });
  try {
    await writeFile(join(dirname(s.fake.bin), "models.txt"), "");
    const res = await s.post("/api/harnesses/opencode/recheck", {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      facts: Array<{ fact: string; state: string; detail: string }>;
    };
    assert.deepEqual(
      body.facts.map((f) => [f.fact, f.state]),
      [
        ["cli", "fail"],
        ["auth", "fail"],
        ["models", "fail"],
        ["effort", "fail"],
        ["limits", "fail"],
      ],
    );
    assert.equal(body.facts[0]?.detail, "status engine down");
    assert.equal(body.facts[4]?.detail, "probe failed: OpenCode is not signed in: 401");
  } finally {
    await s.close();
  }
});

test("a limited probe keeps the hold and the limits fact names the new end (MET-399)", async () => {
  let hold = { until: "2026-12-02T12:00:00.000Z" };
  const s = await serveOpencode({
    checks: async () => OPENCODE_OK,
    hold: () => hold,
    probe: async () => {
      hold = { until: "2026-12-02T14:00:00.000Z" };
      return { kind: "held", until: hold.until };
    },
  });
  try {
    const body = (await (await s.post("/api/harnesses/opencode/recheck", {})).json()) as {
      facts: Array<{ fact: string; state: string; detail: string; changed: boolean }>;
    };
    assert.deepEqual(body.facts[4], {
      fact: "limits",
      state: "warn",
      detail: "probe hit the limit, held until 2026-12-02T14:00:00.000Z",
      changed: true,
    });
  } finally {
    await s.close();
  }
});

test("Recheck reads a harness with a limit source through the shared reader, never a probe (MET-399)", async () => {
  let probes = 0;
  let reads = 0;
  const limits = createLimitReader({
    sources: {
      codex: async () => {
        reads++;
        return { windows: [{ usedPercent: 41, windowMinutes: 300 }] };
      },
    },
  });
  const s = await serve({
    limits,
    hold: () => ({ until: "2026-12-02T12:00:00.000Z" }),
    probe: async () => {
      probes++;
      return { kind: "not_held" };
    },
  });
  try {
    const body = (await (await s.post("/api/harnesses/codex/recheck", {})).json()) as {
      facts: Array<{ fact: string; state: string; detail: string }>;
    };
    assert.equal(probes, 0);
    assert.equal(reads, 1);
    assert.equal(body.facts[4]?.fact, "limits");
    // The fake hold does not end on the read here; the loop's listener does that for real.
    assert.equal(body.facts[4]?.detail, "held until 2026-12-02T12:00:00.000Z");
    // cli is missing in CHECKS: the fact is fail.
    assert.equal(body.facts[0]?.state, "fail");
  } finally {
    await s.close();
  }
});

test("Recheck marks the limits fact changed when the live usage moves under the same hold (MET-399, R2)", async () => {
  let used = 41;
  // Every write has the same timestamp, so only the values may decide `changed`.
  const at = 1_000_000;
  const limits = createLimitReader({
    now: () => at,
    sources: {
      codex: async () => ({
        windows: [
          {
            usedPercent: used,
            windowMinutes: 300,
            resetsAt: "2026-12-02T17:00:00.000Z",
            label: "5h",
          },
        ],
      }),
    },
  });
  const s = await serve({
    now: () => at,
    limits,
    hold: () => ({ until: "2026-12-02T12:00:00.000Z" }),
  });
  try {
    const read = async () =>
      (await (await s.post("/api/harnesses/codex/recheck", {})).json()) as {
        facts: Array<{ fact: string; state: string; detail: string; changed: boolean }>;
      };
    const first = await read();
    assert.equal(first.facts[4]?.state, "warn");
    assert.equal(first.facts[4]?.changed, false, "nothing was known before the first read");

    // Another route reads meanwhile. Its fresher value is the fact's value before the next
    // Recheck, even when the Recheck reads the older value again.
    used = 50;
    await limits.read("codex");
    used = 41;
    const second = await read();
    assert.equal(second.facts[4]?.state, "warn");
    assert.equal(second.facts[4]?.detail, "held until 2026-12-02T12:00:00.000Z");
    assert.equal(second.facts[4]?.changed, true, "a fresher intervening read is the before");

    used = 62;
    const third = await read();
    assert.equal(third.facts[4]?.changed, true, "a usage move changes the fact");

    const fourth = await read();
    assert.equal(fourth.facts[4]?.changed, false, "the same usage and hold did not move");
  } finally {
    await s.close();
  }
});

test("a failed live limit read is a fail fact with a safe reason, not a false success (MET-399, R2)", async () => {
  const token = "sk-live-read-7d1e";
  let fail = false;
  const limits = createLimitReader({
    sources: {
      codex: async () =>
        fail
          ? { reason: `usage read failed with ${token}` }
          : { windows: [{ usedPercent: 20, windowMinutes: 300 }] },
    },
  });
  const s = await serve({ env: { OPENAI_API_KEY: token }, limits });
  const events = recheckEvents(s.bus);
  try {
    await s.post("/api/harnesses/codex/recheck", {});
    fail = true;
    const res = await s.post("/api/harnesses/codex/recheck", {});
    const body = (await res.json()) as {
      facts: Array<{ fact: string; state: string; detail: string; changed: boolean }>;
    };
    assert.equal(body.facts[4]?.state, "fail");
    assert.equal(body.facts[4]?.changed, true, "a good read to a failed read is a change");
    assert.doesNotMatch(body.facts[4]?.detail ?? "", new RegExp(token));
    assert.match(body.facts[4]?.detail ?? "", /\*\*\*/);
    const event = events.seen.filter((e) => e.fact === "limits").at(-1) as
      | { detail?: string }
      | undefined;
    assert.equal(event?.detail, body.facts[4]?.detail);
  } finally {
    events.stop();
    await s.close();
  }
});

test("Recheck uses Codex's live per-model effort levels, and a failed model read fails the effort fact (MET-399, R2)", async () => {
  let fail = false;
  let levels = ["low", "medium", "high"];
  const s = await serve({
    env: { HARNESSD_CODEX_BIN: "/opt/bin/codex" },
    isExecutable: async (p) => p === "/opt/bin/codex",
    codexModels: async () =>
      fail
        ? { reason: "codex app-server exited 1" }
        : { models: ["gpt-6-luna"], modelEffort: { "gpt-6-luna": levels } },
  });
  try {
    const read = async () =>
      (await (await s.post("/api/harnesses/codex/recheck", {})).json()) as {
        facts: Array<{ fact: string; state: string; detail: string; changed: boolean }>;
      };
    const first = await read();
    assert.deepEqual(first.facts[3], {
      fact: "effort",
      state: "ok",
      detail: "gpt-6-luna: low, medium, high",
      changed: false,
    });

    // A live per-model change is a change, even with the same models.
    levels = ["low", "high"];
    const changed = await read();
    assert.equal(changed.facts[3]?.state, "ok");
    assert.equal(changed.facts[3]?.detail, "gpt-6-luna: low, high");
    assert.equal(changed.facts[3]?.changed, true);

    fail = true;
    const failed = await read();
    assert.equal(failed.facts[3]?.state, "fail");
    assert.equal(failed.facts[3]?.changed, true);
    assert.equal(failed.facts[3]?.detail, "codex app-server exited 1");
    assert.doesNotMatch(failed.facts[3]?.detail ?? "", /low, medium, high/);

    // Recovery to the same levels as before the failure is still a change from the failure.
    fail = false;
    levels = ["low", "medium", "high"];
    const recovered = await read();
    assert.equal(recovered.facts[3]?.state, "ok");
    assert.equal(recovered.facts[3]?.detail, "gpt-6-luna: low, medium, high");
    assert.equal(recovered.facts[3]?.changed, true);
  } finally {
    await s.close();
  }
});

test("a probe failure masks an echoed provider secret in the answer and the event (MET-399, R3)", async () => {
  const token = "sk-live-probe-1a2b";
  const fake = await fakeOpencode();
  const s = await serve({
    env: { HARNESSD_OPENCODE_BIN: fake.bin, OPENAI_API_KEY: token },
    isExecutable: async (p) => p === fake.bin,
    hold: () => ({ until: "2026-12-02T12:00:00.000Z" }),
    probe: async () => ({ kind: "failed", reason: `provider echoed ${token}` }),
  });
  const events = recheckEvents(s.bus);
  try {
    const body = (await (await s.post("/api/harnesses/opencode/recheck", {})).json()) as {
      facts: Array<{ fact: string; state: string; detail: string }>;
    };
    const limits = body.facts[4];
    assert.equal(limits?.state, "fail");
    assert.doesNotMatch(limits?.detail ?? "", new RegExp(token));
    assert.equal(limits?.detail, "probe failed: provider echoed ***");
    const event = events.seen.filter((e) => e.fact === "limits").at(-1) as
      | { detail?: string }
      | undefined;
    assert.equal(event?.detail, limits?.detail);
    assert.doesNotMatch(JSON.stringify(events.seen), new RegExp(token));
  } finally {
    events.stop();
    await s.close();
  }
});

test("Recheck answers 404 for an unknown harness and 400 for a body with options (MET-399)", async () => {
  const s = await serve();
  try {
    assert.equal((await s.post("/api/harnesses/cursor/recheck", {})).status, 404);
    assert.equal((await s.post("/api/harnesses/codex/recheck", { fresh: true })).status, 400);
  } finally {
    await s.close();
  }
});

// --- MET-403: the 'project' save layer (D-086, D-089, D-091) ------------------------

const PROJECT_FILE = (repo: string) => `repos = [${JSON.stringify(repo)}]

# The Project team.
[agents.backend]
role = "backend"
harness = "claude-code"

[limits]
token_budget = { S = 3000000, M = 6000000 }
`;

/** A Project folder that lists the served repo. */
async function withProject(s: { globalDir: string; repoDir: string }): Promise<string> {
  const dir = join(s.globalDir, "projects", "harnessd");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.toml"), PROJECT_FILE(s.repoDir));
  return join(dir, "config.toml");
}

test("with a Project, a Team save with no layer writes the Project config.toml (MET-403)", async () => {
  const s = await serve();
  try {
    const projectFile = await withProject(s);
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const globalFile = join(s.globalDir, "config.toml");
    const [repoBefore, globalBefore] = await Promise.all([
      readFile(repoFile, "utf8"),
      readFile(globalFile, "utf8"),
    ]);
    const res = await s.post("/api/team", { agents: WITH_DOCS });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as LayerBody & { synced: string[] };
    // The response shape does not change.
    assert.ok(Array.isArray(body.agents) && typeof body.revision === "string");
    assert.deepEqual(body.synced, ["AGENTS.md"]);
    assert.equal(await readFile(repoFile, "utf8"), repoBefore, "the repo file is untouched");
    assert.equal(await readFile(globalFile, "utf8"), globalBefore, "the global file is untouched");
    const file = await readFile(projectFile, "utf8");
    assert.match(file, /^repos = \[/);
    assert.match(
      file,
      /# The Project team\.\n\[agents\.backend\]\nrole = "backend"\nharness = "codex"\nmodel = "gpt-5"\n/,
    );
    assert.equal(body.agents.find((a) => a.name === "backend")?.model, "gpt-5");
  } finally {
    await s.close();
  }
});

test('with a Project, layer "repo" and "global" still write their own files (MET-403)', async () => {
  const s = await serve();
  try {
    const projectFile = await withProject(s);
    const projectBefore = await readFile(projectFile, "utf8");
    const rows = WITH_DOCS.map((r) => (r.name === "docs" ? { ...r, model: "opus" } : r));
    const repo = await s.post("/api/team", { agents: rows, layer: "repo" });
    assert.equal(repo.status, 200, await repo.clone().text());
    assert.match(
      await readFile(join(s.repoDir, ".harnessd", "config.toml"), "utf8"),
      /\[agents\.docs\]\nrole = "frontend"\nharness = "claude-code"\nmodel = "opus"/,
    );
    const global = await s.post("/api/team", {
      agents: rows.map((r) => (r.name === "qa" ? { ...r, model: "sonnet" } : r)),
      layer: "global",
    });
    assert.equal(global.status, 200, await global.clone().text());
    assert.match(await readFile(join(s.globalDir, "config.toml"), "utf8"), /\[agents\.qa\]/);
    assert.equal(
      await readFile(projectFile, "utf8"),
      projectBefore,
      "the Project file is untouched",
    );
  } finally {
    await s.close();
  }
});

test('layer "project" with no Project is a 400 that writes nothing (MET-403)', async () => {
  const s = await serve();
  try {
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const before = await readFile(repoFile, "utf8");
    const res = await s.post("/api/team", { agents: WITH_DOCS, layer: "project" });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { message: string }).message, /No Project lists this repo/);
    const budget = await s.post("/api/limits/token-budget", {
      S: 1,
      layer: "project",
      revision: ((await s.get("/api/team")) as LayerBody).limits.revision,
    });
    assert.equal(budget.status, 400);
    assert.equal(await readFile(repoFile, "utf8"), before);
    assert.deepEqual(s.syncs, []);
  } finally {
    await s.close();
  }
});

test("with a Project, a token budget save with no layer writes the Project file; repo still works (MET-403)", async () => {
  const s = await serve();
  try {
    const projectFile = await withProject(s);
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const repoBefore = await readFile(repoFile, "utf8");
    const read = (await s.get("/api/team")) as LayerBody;
    assert.deepEqual(read.limits.token_budget, { S: 3_000_000, M: 6_000_000 });
    const res = await s.post("/api/limits/token-budget", {
      M: 7_000_000,
      revision: read.limits.revision,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const answer = (await res.json()) as LayerBody["limits"];
    assert.deepEqual(answer.token_budget, { S: 3_000_000, M: 7_000_000 });
    assert.match(
      await readFile(projectFile, "utf8"),
      /token_budget = \{ S = 3000000, M = 7000000 \}/,
    );
    assert.equal(await readFile(repoFile, "utf8"), repoBefore);
    // The revision covers the Project file: the old one is stale now.
    const stale = await s.post("/api/limits/token-budget", {
      S: 1,
      revision: read.limits.revision,
    });
    assert.equal(stale.status, 409);
    const repo = await s.post("/api/limits/token-budget", {
      S: 1_500_000,
      layer: "repo",
      revision: answer.revision,
    });
    assert.equal(repo.status, 200, await repo.clone().text());
    assert.match(await readFile(repoFile, "utf8"), /S = 1500000/);
  } finally {
    await s.close();
  }
});

// --- MET-1064: roles as Project data on fixed kinds (D-101) -------------------------

interface RoleView {
  name: string;
  kind: string;
  skills: string[];
  instructions: string;
  areas: string[];
  preset: boolean;
  source: string;
}

interface RolesBody {
  roles: RoleView[];
  revision: string;
}

const writableRoles = (roles: readonly RoleView[]) =>
  roles.map(({ name, kind, skills, instructions, areas }) => ({
    name,
    kind,
    skills,
    instructions,
    areas,
  }));

test("a Project can define builder role docs; GET /api/roles lists it, GET /api/team names its kind, and an agent on docs passes validation (MET-1064)", async () => {
  const s = await serve({}, "# Repo settings.\n");
  try {
    const projectDir = join(s.globalDir, "projects", "harnessd");
    await mkdir(projectDir, { recursive: true });
    const projectFile = join(projectDir, "config.toml");
    await writeFile(
      projectFile,
      `repos = [${JSON.stringify(s.repoDir)}]

# Docs role.
[roles.docs]
kind = "builder"
skills = ["tdd"]
instructions = "Write docs in STE."
areas = ["docs/**"]

[agents.docs]
role = "docs"
harness = "claude-code"
`,
    );
    const listed = (await s.get("/api/roles")) as RolesBody;
    assert.deepEqual(
      listed.roles.map((r) => [r.name, r.preset, r.source]),
      [
        ["coordinator", true, "preset"],
        ["backend", true, "preset"],
        ["frontend", true, "preset"],
        ["qa", true, "preset"],
        ["reviewer", true, "preset"],
        ["docs", false, "project"],
      ],
    );
    assert.deepEqual(
      listed.roles.find((r) => r.name === "docs"),
      {
        name: "docs",
        kind: "builder",
        skills: ["tdd"],
        instructions: "Write docs in STE.",
        areas: ["docs/**"],
        preset: false,
        source: "project",
      },
    );

    const team = (await s.get("/api/team")) as { agents: TeamAgent[]; revision: string };
    const docsAgent = team.agents.find((a) => a.name === "docs");
    assert.equal(docsAgent?.role, "docs");
    assert.equal(docsAgent?.kind, "builder");
    const rows = team.agents.map(({ name, role, harness, model }) => ({
      name,
      role,
      harness,
      model,
    }));
    const saved = await s.post("/api/team", { agents: rows });
    assert.equal(saved.status, 200, await saved.clone().text());

    const merged = await loadConfig({
      globalDir: s.globalDir,
      projectDir,
      workspaceDir: join(s.repoDir, ".harnessd"),
    });
    const resolved = resolveAgentConfig(merged, "docs");
    assert.equal(resolved.kind, "builder");
    assert.deepEqual(resolved.role_skills, ["tdd"]);
    assert.match(resolved.instructions, /Write docs in STE\./);

    // With a Project, a role save with no layer writes the Project config.toml.
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const repoBefore = await readFile(repoFile, "utf8");
    const res = await s.post("/api/roles", {
      roles: [
        ...writableRoles(listed.roles),
        { name: "guide", kind: "advisor", instructions: "Answer questions." },
      ],
      revision: listed.revision,
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await readFile(repoFile, "utf8"), repoBefore);
    assert.match(
      await readFile(projectFile, "utf8"),
      /# Docs role\.\n\[roles\.docs\]\nkind = "builder"/,
    );
    assert.match(
      await readFile(projectFile, "utf8"),
      /\[roles\.guide\]\nkind = "advisor"\ninstructions = """\nAnswer questions\."""/,
    );
  } finally {
    await s.close();
  }
});

test("GET/POST /api/roles adds and removes a role, keeps comments, rejects a stale revision and a role in use (MET-1064)", async () => {
  const s = await serve();
  try {
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const initialFile = await readFile(repoFile, "utf8");
    const initial = (await s.get("/api/roles")) as RolesBody;
    assert.match(initial.revision, /^[0-9a-f]+$/);
    assert.deepEqual(
      initial.roles.map((r) => [r.name, r.preset, r.source]),
      [
        ["coordinator", true, "preset"],
        ["backend", true, "preset"],
        ["frontend", true, "preset"],
        ["qa", true, "preset"],
        ["reviewer", true, "preset"],
      ],
    );

    const stale = await s.post("/api/roles", {
      roles: writableRoles(initial.roles),
      revision: "0".repeat(16),
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { error: string }).error, "stale_roles");
    assert.equal(await readFile(repoFile, "utf8"), initialFile);

    const docs = {
      name: "docs",
      kind: "builder",
      skills: ["tdd"],
      instructions: 'Write docs in STE.\n\nQuote "sources".',
      areas: ["docs/**"],
    };
    const added = await s.post("/api/roles", {
      roles: [...writableRoles(initial.roles), docs],
      revision: initial.revision,
    });
    assert.equal(added.status, 200, await added.clone().text());
    const after = (await added.json()) as RolesBody;
    assert.notEqual(after.revision, initial.revision);
    assert.deepEqual(
      after.roles.find((r) => r.name === "docs"),
      {
        ...docs,
        preset: false,
        source: "repo",
      },
    );

    const file = await readFile(repoFile, "utf8");
    assert.match(file, /^# Team for this repo\.\n\[linear\]\nteam_id = "MET"/);
    assert.match(
      file,
      /\[roles\.docs\]\nkind = "builder"\nskills = \["tdd"\]\ninstructions = """\nWrite docs in STE\.\n\nQuote \\"sources\\"\."""\nareas = \["docs\/\*\*"\]\n/,
    );

    // An agent on docs passes Team validation and GET /api/team answers its kind.
    const team = (await s.get("/api/team")) as { agents: TeamAgent[]; revision: string };
    const rows = team.agents.map(({ name, role, harness, model }) => ({
      name,
      role: name === "docs" ? "docs" : role,
      harness,
      model,
    }));
    const savedTeam = await s.post("/api/team", { agents: rows });
    assert.equal(savedTeam.status, 200, await savedTeam.clone().text());
    const teamAfter = (await s.get("/api/team")) as { agents: TeamAgent[] };
    const docsAgent = teamAfter.agents.find((a) => a.name === "docs");
    assert.equal(docsAgent?.role, "docs");
    assert.equal(docsAgent?.kind, "builder");

    // The revision read before the save is stale now.
    const staleAgain = await s.post("/api/roles", {
      roles: writableRoles(after.roles),
      revision: initial.revision,
    });
    assert.equal(staleAgain.status, 409);
    assert.equal(((await staleAgain.json()) as { error: string }).error, "stale_roles");

    // Removing a custom role an agent uses is a 409.
    const current = (await s.get("/api/roles")) as RolesBody;
    const inUse = await s.post("/api/roles", {
      roles: writableRoles(current.roles.filter((r) => r.name !== "docs")),
      revision: current.revision,
    });
    assert.equal(inUse.status, 409);
    const inUseBody = (await inUse.json()) as { error: string; message: string };
    assert.equal(inUseBody.error, "role_in_use");
    assert.match(inUseBody.message, /docs/);

    // Move docs off the role, then removal succeeds and keeps the agent table.
    const moved = teamAfter.agents.map(({ name, role, harness, model }) => ({
      name,
      role: name === "docs" ? "frontend" : role,
      harness,
      model,
    }));
    assert.equal((await s.post("/api/team", { agents: moved })).status, 200);
    const current2 = (await s.get("/api/roles")) as RolesBody;
    const removed = await s.post("/api/roles", {
      roles: writableRoles(current2.roles.filter((r) => r.name !== "docs")),
      revision: current2.revision,
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const removedBody = (await removed.json()) as RolesBody;
    assert.equal(
      removedBody.roles.some((r) => r.name === "docs"),
      false,
    );
    const fileAfter = await readFile(repoFile, "utf8");
    assert.doesNotMatch(fileAfter, /roles\.docs/);
    assert.match(fileAfter, /\[agents\.docs\]/);

    // A bad role name is a 400 invalid_body.
    const invalid = await s.post("/api/roles", {
      roles: [...writableRoles(removedBody.roles), { name: "Bad Role", kind: "builder" }],
      revision: removedBody.revision,
    });
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as { error: string }).error, "invalid_body");

    // A role used by the merged team cannot be removed even if the body omits it.
    const teamNow = (await s.get("/api/team")) as { agents: TeamAgent[] };
    assert.equal(teamNow.agents.find((a) => a.name === "docs")?.role, "frontend");
  } finally {
    await s.close();
  }
});

test("POST /api/roles refuses removing a role the current workflow version names (MET-1077)", async () => {
  const s = await serve();
  try {
    const projectDir = join(s.globalDir, "projects", "harnessd");
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(projectDir, "config.toml"),
      `repos = [${JSON.stringify(s.repoDir)}]

[roles.docs]
kind = "builder"
`,
    );
    const workflowFile = join(projectDir, "state", "workflow.json");
    await mkdir(dirname(workflowFile), { recursive: true });
    const docsStages = DEFAULT_WORKFLOW.map((stage) =>
      stage.id === "build" ? { ...stage, role: "docs" } : { ...stage },
    );
    await writeFile(
      workflowFile,
      JSON.stringify({
        current: 2,
        versions: [
          {
            version: 1,
            at: "1970-01-01T00:00:00.000Z",
            by: "harnessd",
            basedOn: 0,
            stages: DEFAULT_WORKFLOW,
          },
          {
            version: 2,
            at: "2026-12-15T10:00:00.000Z",
            by: "coordinator",
            basedOn: 1,
            stages: docsStages,
          },
        ],
      }),
    );
    const initial = (await s.get("/api/roles")) as RolesBody;
    assert.equal(
      initial.roles.some((role) => role.name === "docs"),
      true,
    );
    const refused = await s.post("/api/roles", {
      roles: writableRoles(initial.roles.filter((role) => role.name !== "docs")),
      revision: initial.revision,
    });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { error: string; message: string };
    assert.equal(body.error, "role_in_use");
    assert.match(body.message, /docs/);
    assert.match(body.message, /workflow/);

    // Once the current version no longer names the role, removal succeeds.
    await writeFile(
      workflowFile,
      JSON.stringify({
        current: 3,
        versions: [
          {
            version: 1,
            at: "1970-01-01T00:00:00.000Z",
            by: "harnessd",
            basedOn: 0,
            stages: DEFAULT_WORKFLOW,
          },
          {
            version: 2,
            at: "2026-12-15T10:00:00.000Z",
            by: "coordinator",
            basedOn: 1,
            stages: docsStages,
          },
          {
            version: 3,
            at: "2026-12-15T10:01:00.000Z",
            by: "coordinator",
            basedOn: 2,
            stages: DEFAULT_WORKFLOW,
          },
        ],
      }),
    );
    const removed = await s.post("/api/roles", {
      roles: writableRoles(initial.roles.filter((role) => role.name !== "docs")),
      revision: initial.revision,
    });
    assert.equal(removed.status, 200, await removed.clone().text());
  } finally {
    await s.close();
  }
});

test("POST /api/roles writes only a preset override's changed fields and removal restores the preset (MET-1064)", async () => {
  const s = await serve();
  try {
    const repoFile = join(s.repoDir, ".harnessd", "config.toml");
    const initial = (await s.get("/api/roles")) as RolesBody;
    const edited = initial.roles.map((r) =>
      r.name === "frontend"
        ? { name: "frontend", kind: r.kind, instructions: "Use the design system." }
        : { name: r.name, kind: r.kind },
    );
    const res = await s.post("/api/roles", { roles: edited, revision: initial.revision });
    assert.equal(res.status, 200, await res.clone().text());
    const file = await readFile(repoFile, "utf8");
    assert.match(
      file,
      /\[roles\.frontend\]\nkind = "builder"\ninstructions = """\nUse the design system\."""\n/,
    );
    assert.doesNotMatch(file, /\[roles\.frontend\][\s\S]*skills =/);
    const after = (await res.json()) as RolesBody;
    const front = after.roles.find((r) => r.name === "frontend");
    assert.equal(front?.preset, true);
    assert.equal(front?.source, "repo");
    assert.equal(front?.instructions, "Use the design system.");
    assert.equal(front?.skills.includes("impeccable"), true);
    assert.deepEqual(front?.areas, ["packages/ui/**", "!**/*.md"]);

    // Omitting the preset from the list removes only its override table.
    const removed = await s.post("/api/roles", {
      roles: writableRoles(after.roles.filter((r) => r.name !== "frontend")),
      revision: after.revision,
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const restored = (await removed.json()) as RolesBody;
    const preset = restored.roles.find((r) => r.name === "frontend");
    assert.equal(preset?.preset, true);
    assert.equal(preset?.source, "preset");
    assert.equal(preset?.instructions, "");
    assert.doesNotMatch(await readFile(repoFile, "utf8"), /roles\.frontend/);
  } finally {
    await s.close();
  }
});

test("POST /api/roles refuses removing a role any pinned workflow version names (MET-1078)", async () => {
  const s = await serve();
  try {
    const projectDir = join(s.globalDir, "projects", "harnessd");
    await mkdir(join(projectDir, "state"), { recursive: true });
    await writeFile(
      join(projectDir, "config.toml"),
      `repos = [${JSON.stringify(s.repoDir)}]

[roles.docs]
kind = "builder"
`,
    );
    const docsStages = DEFAULT_WORKFLOW.map((stage) =>
      stage.id === "build" ? { ...stage, role: "docs" } : { ...stage },
    );
    await writeFile(
      join(projectDir, "state", "workflow.json"),
      JSON.stringify({
        current: 3,
        versions: [
          {
            version: 1,
            at: "1970-01-01T00:00:00.000Z",
            by: "harnessd",
            basedOn: 0,
            stages: DEFAULT_WORKFLOW,
          },
          {
            version: 2,
            at: "2026-12-15T10:00:00.000Z",
            by: "coordinator",
            basedOn: 1,
            stages: docsStages,
          },
          {
            version: 3,
            at: "2026-12-15T10:01:00.000Z",
            by: "coordinator",
            basedOn: 2,
            stages: DEFAULT_WORKFLOW,
          },
        ],
      }),
    );
    const loopFile = join(projectDir, "state", "loop.json");
    await writeFile(
      loopFile,
      JSON.stringify({
        version: 1,
        inFlight: [],
        workflowPins: { "parent-1": { version: 2, at: "2026-12-15T10:02:00.000Z" } },
      }),
    );
    const initial = (await s.get("/api/roles")) as RolesBody;
    const refused = await s.post("/api/roles", {
      roles: writableRoles(initial.roles.filter((role) => role.name !== "docs")),
      revision: initial.revision,
    });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { error: string; message: string };
    assert.equal(body.error, "role_in_use");
    assert.match(body.message, /docs/);
    assert.match(body.message, /workflow/);

    // Once no parent pins that version, removal succeeds.
    await writeFile(loopFile, JSON.stringify({ version: 1, inFlight: [], workflowPins: {} }));
    const removed = await s.post("/api/roles", {
      roles: writableRoles(initial.roles.filter((role) => role.name !== "docs")),
      revision: initial.revision,
    });
    assert.equal(removed.status, 200, await removed.clone().text());
  } finally {
    await s.close();
  }
});

test("GET /api/harnesses/grok/models lists the CLI's own models and its effort levels", async () => {
  const calls: string[][] = [];
  const s = await serve({
    env: { HARNESSD_GROK_BIN: "/opt/bin/grok" },
    isExecutable: async (path) => path === "/opt/bin/grok",
    exec: async (bin, args) => {
      calls.push([bin, ...args]);
      return {
        code: 0,
        stdout:
          "You are not authenticated.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5\n",
        stderr: "",
      };
    },
  });
  try {
    assert.deepEqual(await s.get("/api/harnesses/grok/models"), {
      models: ["grok-4.6", "grok-4.5"],
      effort: [...GROK_EFFORTS],
    });
    assert.deepEqual(calls, [["/opt/bin/grok", "models"]]);
  } finally {
    await s.close();
  }
});

test("Grok Settings installs from the official npm package, updates with grok update and signs in headless", async () => {
  const calls: string[][] = [];
  const s = await serve({
    env: { HARNESSD_GROK_BIN: "/opt/bin/grok" },
    isExecutable: async (path) => path === "/opt/bin/grok",
    runner: async (cmd, args, onLine) => {
      calls.push([cmd, ...args]);
      if (args[0] === "login") {
        onLine("To sign in, open this URL in your browser:");
        onLine("  https://accounts.x.ai/oauth2/device?user_code=ABCD-1234");
        onLine("Confirm this code in your browser:");
        onLine("  ABCD-1234");
      }
      return 0;
    },
  });
  try {
    const install = (await (await s.post("/api/harnesses/grok/install", {})).json()) as JobView;
    assert.equal(install.command, "npm install -g @xai-official/grok");
    await settle();
    const update = await s.post("/api/harnesses/grok/update", {});
    assert.equal(update.status, 200);
    assert.equal(((await update.json()) as JobView).command, "grok update");
    await settle();
    const signin = await s.post("/api/harnesses/grok/signin", {});
    assert.equal(signin.status, 200);
    assert.equal(((await signin.json()) as JobView).command, "grok login");
    await settle();
    const job = await jobOf(s, "grok");
    assert.equal(job?.state, "ok");
    assert.equal(job?.url, "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234");
    assert.equal(job?.code, "ABCD-1234");
    assert.deepEqual(calls, [
      ["npm", "install", "-g", "@xai-official/grok"],
      ["/opt/bin/grok", "update"],
      ["/opt/bin/grok", "login"],
    ]);
    const { harnesses } = (await s.get("/api/harnesses")) as {
      harnesses: Array<{ id: string; commands: Record<string, string> }>;
    };
    assert.deepEqual(harnesses.find((card) => card.id === "grok")?.commands, {
      install: "npm install -g @xai-official/grok",
      update: "grok update",
      signin: "grok login",
    });
  } finally {
    await s.close();
  }
});

test("GET /api/harnesses/antigravity/models uses agy's model listing", async () => {
  const calls: string[][] = [];
  const s = await serve({
    env: { HARNESSD_AGY_BIN: "/opt/bin/agy" },
    isExecutable: async (path) => path === "/opt/bin/agy",
    exec: async (bin, args) => {
      calls.push([bin, ...args]);
      return {
        code: 0,
        stdout: "gemini-example\tGemini Example\ngemini-example\tGemini Example\n",
        stderr: "",
      };
    },
  });
  try {
    assert.deepEqual(await s.get("/api/harnesses/antigravity/models"), {
      models: ["gemini-example"],
      effort: ["none", "low", "medium", "high", "xhigh", "max"],
    });
    assert.deepEqual(calls, [["/opt/bin/agy", "models"]]);
  } finally {
    await s.close();
  }
});

test("GET /api/harnesses/antigravity/models parses space-aligned agy listings", async () => {
  const listing =
    "Available models:\n" +
    "MODEL ID                    DISPLAY NAME\n" +
    "\n" +
    "gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)\n" +
    "gemini-4-neon-high            Gemini 4 Neon (High)   \n" +
    "gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)\n" +
    "gemini-only\n";
  const s = await serve({
    env: { HARNESSD_AGY_BIN: "/opt/bin/agy" },
    isExecutable: async (path) => path === "/opt/bin/agy",
    exec: async () => ({ code: 0, stdout: listing, stderr: "" }),
  });
  try {
    assert.deepEqual(await s.get("/api/harnesses/antigravity/models"), {
      models: ["gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-only"],
      effort: ["none", "low", "medium", "high", "xhigh", "max"],
    });
    assert.deepEqual(parseAntigravityModels(listing), [
      { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { id: "gemini-only", name: "gemini-only" },
    ]);
  } finally {
    await s.close();
  }
});

test("Antigravity Settings shows status and gives a terminal command for typed sign-in", async () => {
  const calls: Array<{ argv: string[]; home?: string }> = [];
  const s = await serve({
    env: { HARNESSD_AGY_BIN: "/opt/bin/agy" },
    isExecutable: async (path) => path === "/opt/bin/agy",
    checks: async () => [
      { id: "harness.antigravity.cli", state: "ok", detail: "1.5.32", fix: "" },
      { id: "harness.antigravity.auth", state: "fail", detail: "not signed in", fix: "" },
    ],
    runner: async (bin, args, onLine, env) => {
      calls.push({ argv: [bin, ...args], ...(env?.HOME === undefined ? {} : { home: env.HOME }) });
      onLine("Open https://example.test/device and enter code ABCD-WXYZ");
      return 1;
    },
  });
  try {
    const install = (await (
      await s.post("/api/harnesses/antigravity/install", {})
    ).json()) as JobView;
    assert.equal(install.manual, "curl -fsSL https://antigravity.google/cli/install.sh | bash");
    assert.deepEqual(calls, []);
    const finished = nextFrame(
      s.bus,
      (frame) => frame.type === "job" && (frame.data as JobView).state === "failed",
    );
    const response = await s.post("/api/harnesses/antigravity/signin", {});
    assert.equal(response.status, 200);
    const job = (await finished).event.data as JobView;
    assert.equal(job.url, "https://example.test/device");
    assert.equal(job.code, "ABCD-WXYZ");
    assert.match(job.manual ?? "", /login --no-browser$/);
    assert.deepEqual(calls, [
      {
        argv: ["/opt/bin/agy", "login"],
        home: join(s.globalDir, "antigravity-home"),
      },
    ]);
    const { harnesses } = (await s.get("/api/harnesses")) as {
      harnesses: { id: string; checks: Check[] }[];
    };
    assert.deepEqual(
      harnesses.find((card) => card.id === "antigravity")?.checks.map((check) => check.state),
      ["ok", "fail"],
    );
  } finally {
    await s.close();
  }
});

test("each harness's sign-in route runs its fixed argv and ends ok, then failed after the end", async () => {
  const table = [
    {
      id: "claude-code",
      bin: "/opt/bin/claude",
      env: "HARNESSD_CLAUDE_BIN",
      args: ["auth", "login"],
    },
    { id: "codex", bin: "/opt/bin/codex", env: "HARNESSD_CODEX_BIN", args: ["login"] },
    { id: "antigravity", bin: "/opt/bin/agy", env: "HARNESSD_AGY_BIN", args: ["login"] },
    { id: "grok", bin: "/opt/bin/grok", env: "HARNESSD_GROK_BIN", args: [...GROK_LOGIN_ARGS] },
  ];
  const env: NodeJS.ProcessEnv = Object.fromEntries(table.map((row) => [row.env, row.bin]));
  const bins = new Set(table.map((row) => row.bin));
  const calls: Array<{ argv: string[]; env?: NodeJS.ProcessEnv }> = [];
  const pending: Array<(code: number) => void> = [];
  const s = await serve({
    env,
    isExecutable: async (p) => bins.has(p),
    runner: (cmd, args, _onLine, childEnv) => {
      calls.push({
        argv: [cmd, ...args],
        ...(childEnv === undefined ? {} : { env: childEnv }),
      });
      return new Promise<number>((resolve) => {
        pending.push(resolve);
      });
    },
  });
  try {
    const recorded = recordJobs(s.bus);
    for (const row of table) {
      calls.length = 0;
      const res = await s.post(`/api/harnesses/${row.id}/signin`, {});
      assert.equal(res.status, 200, row.id);
      const running = (await res.json()) as JobView;
      assert.equal(running.state, "running", row.id);
      assert.deepEqual(
        calls.map((call) => call.argv),
        [[row.bin, ...row.args]],
        row.id,
      );
      const ok = nextFrame(
        s.bus,
        (frame) =>
          frame.type === "job" &&
          (frame.data as JobView).harness === row.id &&
          (frame.data as JobView).state === "ok",
      );
      pending.shift()?.(0);
      const okFrame = (await ok).event.data as JobView;
      assert.equal(okFrame.exitCode, 0, row.id);

      // The next POST is accepted: the ended job no longer holds the busy lock.
      const second = await s.post(`/api/harnesses/${row.id}/signin`, {});
      assert.equal(second.status, 200, row.id);
      assert.equal(((await second.json()) as JobView).state, "running", row.id);
      assert.equal(calls.length, 2, row.id);
      const failed = nextFrame(
        s.bus,
        (frame) =>
          frame.type === "job" &&
          (frame.data as JobView).harness === row.id &&
          (frame.data as JobView).state === "failed",
      );
      pending.shift()?.(1);
      const failedFrame = (await failed).event.data as JobView;
      assert.equal(failedFrame.exitCode, 1, row.id);

      const frames = recorded.jobs.filter((job) => job.harness === row.id);
      assert.deepEqual(
        frames.map((job) => [job.state, job.exitCode]),
        [
          ["running", undefined],
          ["ok", 0],
          ["running", undefined],
          ["failed", 1],
        ],
        row.id,
      );
    }
    recorded.stop();
  } finally {
    await s.close();
  }
});

test("install and update jobs emit one ended frame with exitCode", async () => {
  for (const action of ["install", "update"] as const) {
    let run = 0;
    const s = await serve({
      env: { HARNESSD_GROK_BIN: "/opt/bin/grok" },
      isExecutable: async (p) => p === "/opt/bin/grok",
      runner: async (_cmd, _args, onLine) => {
        run += 1;
        if (run === 1) {
          if (action === "update") onLine("Already up to date (1.0.112)");
          return 0;
        }
        return 1;
      },
    });
    try {
      const recorded = recordJobs(s.bus);
      const firstRes = await s.post(`/api/harnesses/grok/${action}`, {});
      assert.equal(firstRes.status, 200);
      const firstJob = (await firstRes.json()) as JobView;
      for (let i = 0; i < 200; i++) {
        if (recorded.jobs.some((job) => job.id === firstJob.id && job.state !== "running")) break;
        await settle();
      }
      const okFrames = recorded.jobs.filter(
        (job) => job.id === firstJob.id && job.state !== "running",
      );
      assert.equal(okFrames.length, 1, action);
      assert.equal(okFrames[0]?.state, "ok", action);
      assert.equal(okFrames[0]?.exitCode, 0, action);
      if (action === "update") {
        assert.ok(
          okFrames[0]?.lines.includes("Already up to date (1.0.112)"),
          okFrames[0]?.lines.join("\n"),
        );
      }

      const secondRes = await s.post(`/api/harnesses/grok/${action}`, {});
      assert.equal(secondRes.status, 200, action);
      const secondJob = (await secondRes.json()) as JobView;
      for (let i = 0; i < 200; i++) {
        if (recorded.jobs.some((job) => job.id === secondJob.id && job.state !== "running")) {
          break;
        }
        await settle();
      }
      const failedFrames = recorded.jobs.filter(
        (job) => job.id === secondJob.id && job.state !== "running",
      );
      assert.equal(failedFrames.length, 1, action);
      assert.equal(failedFrames[0]?.state, "failed", action);
      assert.equal(failedFrames[0]?.exitCode, 1, action);
      recorded.stop();
    } finally {
      await s.close();
    }
  }
});

test("spawnRunner runs a fake CLI with stdin closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-spawn-runner-"));
  roots.push(root);
  const okBin = join(root, "login-ok");
  await writeFile(
    okBin,
    [
      "#!/bin/sh",
      'echo "Open https://example.test/device and enter code ABCD-WXYZ"',
      "read x",
      'echo "stdin:$?"',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const okLines: string[] = [];
  assert.equal(await spawnRunner(okBin, [], (line) => okLines.push(line)), 0);
  assert.ok(okLines.includes("Open https://example.test/device and enter code ABCD-WXYZ"));
  assert.ok(okLines.includes("stdin:1"), okLines.join("\n"));

  const failBin = join(root, "login-fail");
  await writeFile(failBin, ["#!/bin/sh", 'echo "error: login failed"', "exit 1", ""].join("\n"), {
    mode: 0o755,
  });
  const failLines: string[] = [];
  assert.equal(await spawnRunner(failBin, [], (line) => failLines.push(line)), 1);
  assert.deepEqual(failLines, ["error: login failed"]);
});

test("Antigravity sign-in with a fake agy through spawnRunner reads its prompt and env", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-fake-agy-"));
  roots.push(root);
  const okBin = join(root, "agy");
  await writeFile(
    okBin,
    [
      "#!/bin/sh",
      'echo "argv:$*"',
      'echo "home:$HOME"',
      'echo "Open https://example.test/device and enter code ABCD-WXYZ"',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const s = await serve({
    runner: spawnRunner,
    env: { HARNESSD_AGY_BIN: okBin },
    isExecutable: async (p) => p === okBin,
  });
  try {
    const finished = nextFrame(
      s.bus,
      (frame) =>
        frame.type === "job" &&
        (frame.data as JobView).harness === "antigravity" &&
        (frame.data as JobView).state === "ok",
    );
    const res = await s.post("/api/harnesses/antigravity/signin", {});
    assert.equal(res.status, 200);
    const job = (await finished).event.data as JobView;
    assert.equal(job.url, "https://example.test/device");
    assert.ok(job.lines.includes("argv:login"), job.lines.join("\n"));
    assert.ok(
      job.lines.every((line) => !line.startsWith("argv:") || !line.includes("--no-browser")),
      job.lines.join("\n"),
    );
    assert.ok(
      job.lines.some((line) => line.startsWith("home:") && line.endsWith("antigravity-home")),
      job.lines.join("\n"),
    );
  } finally {
    await s.close();
  }

  const failRoot = await mkdtemp(join(tmpdir(), "harnessd-fake-agy-fail-"));
  roots.push(failRoot);
  const failBin = join(failRoot, "agy");
  await writeFile(failBin, ["#!/bin/sh", 'echo "error: login failed"', "exit 1", ""].join("\n"), {
    mode: 0o755,
  });
  const failing = await serve({
    runner: spawnRunner,
    env: { HARNESSD_AGY_BIN: failBin },
    isExecutable: async (p) => p === failBin,
  });
  try {
    const failed = nextFrame(
      failing.bus,
      (frame) =>
        frame.type === "job" &&
        (frame.data as JobView).harness === "antigravity" &&
        (frame.data as JobView).state === "failed",
    );
    assert.equal((await failing.post("/api/harnesses/antigravity/signin", {})).status, 200);
    const job = (await failed).event.data as JobView;
    assert.equal(job.lines.at(-1), "error: login failed");
    assert.match(job.manual ?? "", /login --no-browser$/);
  } finally {
    await failing.close();
  }
});

test("Grok sign-in with a fake grok through spawnRunner reads the device prompt and ends ok", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-fake-grok-"));
  roots.push(root);
  const bin = join(root, "grok");
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      'echo "Open https://example.test/device"',
      'echo "Enter code: ABCD-WXYZ"',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const s = await serve({
    runner: spawnRunner,
    env: { HARNESSD_GROK_BIN: bin },
    isExecutable: async (p) => p === bin,
  });
  try {
    const recorded = recordJobs(s.bus);
    const finished = nextFrame(
      s.bus,
      (frame) =>
        frame.type === "job" &&
        (frame.data as JobView).harness === "grok" &&
        (frame.data as JobView).state === "ok",
    );
    assert.equal((await s.post("/api/harnesses/grok/signin", {})).status, 200);
    const job = (await finished).event.data as JobView;
    assert.equal(job.state, "ok");
    assert.equal(job.exitCode, 0);
    const running = recorded.jobs.find(
      (frame) =>
        frame.harness === "grok" &&
        frame.state === "running" &&
        frame.url !== undefined &&
        frame.code !== undefined,
    );
    assert.ok(running, JSON.stringify(recorded.jobs));
    assert.equal(running.url, "https://example.test/device");
    assert.equal(running.code, "ABCD-WXYZ");
    assert.equal(job.url, "https://example.test/device");
    assert.equal(job.code, "ABCD-WXYZ");
    recorded.stop();
  } finally {
    await s.close();
  }
});
