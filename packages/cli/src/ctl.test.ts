import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { writeDaemonInfo } from "@harnessd/daemon";
import { runCtl } from "./ctl.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const URL_BASE = "http://127.0.0.1:4747";

async function homeWithDaemon(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "harnessd-ctl-"));
  roots.push(home);
  await writeDaemonInfo(home, { url: URL_BASE, pid: 1, startedAt: "2026-11-30T09:00:00.000Z" });
  return home;
}

async function emptyHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "harnessd-ctl-"));
  roots.push(home);
  return home;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

async function run(
  args: string[],
  options: {
    home?: string;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
    cwd?: string;
    calls?: Call[];
  } = {},
) {
  const home = options.home ?? (await homeWithDaemon());
  const calls = options.calls ?? [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) }),
    });
    if (options.fetch) return options.fetch(String(input), init);
    return json({ ok: true });
  };
  const lines: string[] = [];
  const code = await runCtl(args, {
    out: (line) => lines.push(line),
    env: { HARNESSD_HOME: home },
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    fetch: fetchImpl,
  });
  const printed = lines.join("\n");
  return { code, lines, printed, body: printed === "" ? undefined : JSON.parse(printed), calls };
}

test("ctl board GETs /api/board and prints the body", async () => {
  const board = { fetchedAt: null, issues: [] };
  const result = await run(["board"], { fetch: async () => json(board) });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, board);
  assert.deepEqual(result.calls, [{ url: `${URL_BASE}/api/board`, method: "GET" }]);
});

test("ctl show GETs the issue detail", async () => {
  const detail = { issue: { key: "MET-12" }, description: "body", doneWhen: [], parts: [] };
  const result = await run(["show", "MET-12"], { fetch: async () => json(detail) });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, detail);
  assert.equal(result.calls[0]?.url, `${URL_BASE}/api/issues/MET-12`);
});

test("ctl move sends the state, after and idempotency key", async () => {
  const top = await run(["move", "MET-12", "Ready", "--top", "--idempotency-key", "key-1234"], {
    fetch: async () => json({ key: "MET-12", state: "Ready" }),
  });
  assert.equal(top.code, 0);
  assert.deepEqual(top.calls[0], {
    url: `${URL_BASE}/api/issues/MET-12/move`,
    method: "POST",
    body: { state: "Ready", after: null, idempotencyKey: "key-1234" },
  });

  const afterKey = await run(
    ["move", "MET-12", "Ready", "--after", "MET-9", "--idempotency-key", "key-1235"],
    { fetch: async () => json({ key: "MET-12" }) },
  );
  assert.deepEqual(afterKey.calls[0]?.body, {
    state: "Ready",
    after: "MET-9",
    idempotencyKey: "key-1235",
  });

  const plain = await run(["move", "MET-12", "Ready", "--idempotency-key", "key-1236"], {
    fetch: async () => json({ key: "MET-12" }),
  });
  assert.deepEqual(plain.calls[0]?.body, { state: "Ready", idempotencyKey: "key-1236" });
});

test("ctl move uses a new UUID when no idempotency key is given", async () => {
  const result = await run(["move", "MET-12", "Ready"], {
    fetch: async () => json({ key: "MET-12" }),
  });
  const key = ((result.calls[0]?.body ?? {}) as { idempotencyKey: string }).idempotencyKey;
  assert.match(key, /^[0-9a-f-]{36}$/);
});

test("ctl create sends the title, description, milestone, priority and state", async () => {
  const result = await run(
    [
      "create",
      "--title",
      "New issue",
      "--description",
      "body",
      "--milestone",
      "v0.1 MVP",
      "--priority",
      "2",
      "--state",
      "Backlog",
      "--idempotency-key",
      "create-key-1",
    ],
    { fetch: async () => json({ key: "MET-50" }) },
  );
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls[0], {
    url: `${URL_BASE}/api/issues`,
    method: "POST",
    body: {
      title: "New issue",
      description: "body",
      milestone: "v0.1 MVP",
      priority: 2,
      state: "Backlog",
      idempotencyKey: "create-key-1",
    },
  });
});

test("ctl create reads --description-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-file-"));
  roots.push(dir);
  await writeFile(join(dir, "description.md"), "**Goal**\n\nFrom a file.");
  const result = await run(
    [
      "create",
      "--title",
      "T",
      "--description-file",
      "description.md",
      "--idempotency-key",
      "key-1-2-3",
    ],
    { cwd: dir, fetch: async () => json({ key: "MET-51" }) },
  );
  assert.equal(result.code, 0);
  assert.equal(
    ((result.calls[0]?.body ?? {}) as { description: string }).description,
    "**Goal**\n\nFrom a file.",
  );
});

test("ctl edit sends the changed fields and an idempotency key", async () => {
  const result = await run(
    [
      "edit",
      "MET-12",
      "--title",
      "New title",
      "--description",
      "New body",
      "--priority",
      "1",
      "--idempotency-key",
      "edit-key-1",
    ],
    { fetch: async () => json({ key: "MET-12" }) },
  );
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls[0], {
    url: `${URL_BASE}/api/issues/MET-12/edit`,
    method: "POST",
    body: {
      idempotencyKey: "edit-key-1",
      title: "New title",
      description: "New body",
      priority: 1,
    },
  });
});

test("ctl edit reads --description-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-file-"));
  roots.push(dir);
  await writeFile(join(dir, "description.md"), "From a file.");
  const result = await run(
    ["edit", "MET-12", "--description-file", "description.md", "--idempotency-key", "edit-key-2"],
    { cwd: dir, fetch: async () => json({ key: "MET-12" }) },
  );
  assert.equal(result.code, 0);
  assert.equal(
    ((result.calls[0]?.body ?? {}) as { description: string }).description,
    "From a file.",
  );
});

test("ctl comment sends text or a file", async () => {
  const text = await run(["comment", "MET-12", "Picked up.", "--idempotency-key", "comment-key1"], {
    fetch: async () => json({ key: "MET-12" }),
  });
  assert.deepEqual(text.calls[0], {
    url: `${URL_BASE}/api/issues/MET-12/comment`,
    method: "POST",
    body: { body: "Picked up.", idempotencyKey: "comment-key1" },
  });

  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-file-"));
  roots.push(dir);
  await writeFile(join(dir, "comment.md"), "From a file.");
  const file = await run(
    ["comment", "MET-12", "--file", "comment.md", "--idempotency-key", "comment-key2"],
    { cwd: dir, fetch: async () => json({ key: "MET-12" }) },
  );
  assert.equal(((file.calls[0]?.body ?? {}) as { body: string }).body, "From a file.");
});

test("ctl pause and resume call their routes and print the answer", async () => {
  const paused = { paused: true, since: "2026-11-30T09:00:00.000Z", cancelled: 1 };
  const pause = await run(["pause", "--reason", "deploy"], { fetch: async () => json(paused) });
  assert.deepEqual(pause.body, paused);
  assert.deepEqual(pause.calls[0], {
    url: `${URL_BASE}/api/pause`,
    method: "POST",
    body: { reason: "deploy" },
  });

  const resume = await run(["resume"], { fetch: async () => json({ paused: false }) });
  assert.equal(resume.code, 0);
  assert.deepEqual(resume.calls[0], {
    url: `${URL_BASE}/api/resume`,
    method: "POST",
    body: {},
  });
});

test("ctl pause and resume accept the optional idempotency key", async () => {
  const paused = { paused: true, since: "2026-11-30T09:00:00.000Z", cancelled: 1 };
  const pause = await run(["pause", "--idempotency-key", "met-308-pause"], {
    fetch: async () => json(paused),
  });
  assert.equal(pause.code, 0);
  assert.deepEqual(pause.body, paused);
  assert.deepEqual(pause.calls[0], {
    url: `${URL_BASE}/api/pause`,
    method: "POST",
    body: {},
  });

  const resume = await run(["resume", "--idempotency-key", "met-308-resume"], {
    fetch: async () => json({ paused: false }),
  });
  assert.equal(resume.code, 0);
  assert.deepEqual(resume.body, { paused: false });
  assert.deepEqual(resume.calls[0], {
    url: `${URL_BASE}/api/resume`,
    method: "POST",
    body: {},
  });
});

test("ctl status reads /api/loop and /api/pause, never /api/status", async () => {
  const loop = { state: "running", blocking: [] };
  const pause = { paused: false };
  const result = await run(["status"], {
    fetch: async (url) => json(url.endsWith("/api/pause") ? pause : loop),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, { loop, pause });
  assert.deepEqual(result.calls.map((call) => call.url).sort(), [
    `${URL_BASE}/api/loop`,
    `${URL_BASE}/api/pause`,
  ]);
});

test("ctl prints daemon_not_running when no daemon.json exists", async () => {
  const home = await emptyHome();
  let called = false;
  const result = await run(["board"], {
    home,
    fetch: async () => {
      called = true;
      return json({});
    },
  });
  assert.equal(result.code, 1);
  assert.deepEqual(result.body, {
    error: "daemon_not_running",
    message: "No harnessd daemon is running. Start it with harnessd run.",
  });
  assert.equal(called, false);
});

test("ctl prints daemon_not_running when the connection is refused", async () => {
  const result = await run(["status"], {
    fetch: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    },
  });
  assert.equal(result.code, 1);
  assert.equal((result.body as { error: string }).error, "daemon_not_running");
});

test("ctl prints the unreachable code when the daemon does not answer", async () => {
  const result = await run(["board"], {
    fetch: async () => {
      throw new Error("socket hang up");
    },
  });
  assert.equal(result.code, 1);
  assert.equal((result.body as { error: string }).error, "unreachable");
});

test("ctl prints an API error with its status and fields and exits 1", async () => {
  const result = await run(["create", "--title", "T", "--idempotency-key", "key-1-2-3"], {
    fetch: async () =>
      json(
        {
          error: "invalid_body",
          message: "the request body is invalid",
          fields: { title: "Must not be empty." },
        },
        400,
      ),
  });
  assert.equal(result.code, 1);
  assert.deepEqual(result.body, {
    error: "invalid_body",
    message: "the request body is invalid",
    status: 400,
    fields: { title: "Must not be empty." },
  });
});

test("ctl prints one usage object and exits 2", async () => {
  for (const args of [
    ["move", "MET-12"],
    ["move", "MET-12", "Ready", "--top", "--after", "MET-9"],
    ["create"],
    ["edit", "MET-12"],
    ["edit", "MET-12", "--title", "T", "--priority", "9"],
    ["comment", "MET-12"],
    ["create", "--title", "T", "--priority", "9"],
    ["nope"],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal((result.body as { error: string }).error, "usage");
    assert.equal(result.lines.length, 1, "one JSON object");
  }
});
