import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { writeDaemonInfo } from "@harnessd/daemon";
import { DEFAULT_WORKFLOW } from "@harnessd/shared";
import { CTL_USAGE, runCtl } from "./ctl.ts";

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
    env?: NodeJS.ProcessEnv;
    stdin?: Readable;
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
    env: { HARNESSD_HOME: home, ...options.env },
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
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

test("ctl edit sends --add-label and --remove-label, and repeats send the same body (D-084)", async () => {
  const args = ["edit", "MET-12", "--add-label", "qa:none", "--idempotency-key", "label-key-1"];
  const first = await run(args, { fetch: async () => json({ key: "MET-12" }) });
  assert.equal(first.code, 0);
  assert.deepEqual(first.calls[0], {
    url: `${URL_BASE}/api/issues/MET-12/edit`,
    method: "POST",
    body: { idempotencyKey: "label-key-1", addLabel: "qa:none" },
  });
  const repeat = await run(args, { fetch: async () => json({ key: "MET-12" }) });
  assert.deepEqual(repeat.calls[0], first.calls[0], "a repeat sends the same idempotent body");

  const both = await run(
    [
      "edit",
      "MET-12",
      "--add-label",
      "qa:verify",
      "--remove-label",
      "qa:none",
      "--idempotency-key",
      "label-key-2",
    ],
    { fetch: async () => json({ key: "MET-12" }) },
  );
  assert.deepEqual((both.calls[0]?.body ?? {}) as object, {
    idempotencyKey: "label-key-2",
    addLabel: "qa:verify",
    removeLabel: "qa:none",
  });
  const missing = await run(["edit", "MET-12", "--add-label"]);
  assert.equal(missing.code, 2);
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

test("ctl status shows the Linear limit end at loop.linear.limitedUntil (MET-423)", async () => {
  const limitedUntil = "2026-12-06T13:30:00.000Z";
  const loop = {
    state: "running",
    blocking: [],
    linear: { limitedUntil, remaining: 0, limit: 5000 },
  };
  const result = await run(["status"], {
    fetch: async (url) => json(url.endsWith("/api/pause") ? { paused: false } : loop),
  });
  assert.equal(result.code, 0);
  assert.equal((result.body as { loop: typeof loop }).loop.linear.limitedUntil, limitedUntil);
  assert.equal((result.body as { loop: typeof loop }).loop.linear.remaining, 0);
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

/** The team as GET /api/team answers it: the five defaults and one added member. */
function teamBody() {
  const KIND: Record<string, string> = {
    coordinator: "coordinator",
    qa: "qa",
    reviewer: "reviewer",
  };
  const agent = (name: string, role: string, harness = "claude-code", removable = false) => ({
    name,
    role,
    kind: KIND[role] ?? "builder",
    harness,
    model: "",
    effort: "",
    instructions: "",
    removable,
  });
  return {
    agents: [
      agent("coordinator", "coordinator"),
      agent("backend", "backend"),
      agent("frontend", "frontend"),
      agent("qa", "qa"),
      { ...agent("reviewer", "reviewer", "codex"), model: "gpt-6.2-sol" },
      agent("docs", "frontend", "claude-code", true),
    ],
    revision: "rev-1",
  };
}

/** A fake daemon: GET /api/team answers the team; a POST answers what it received. */
function fakeTeamDaemon(
  extra: (url: string, init?: RequestInit) => Response | undefined = () => undefined,
) {
  return async (url: string, init?: RequestInit) => {
    const own = extra(url, init);
    if (own !== undefined) return own;
    if (url.endsWith("/api/team") && (init?.method ?? "GET") === "GET") return json(teamBody());
    if (url.endsWith("/api/team")) {
      const sent = JSON.parse(String(init?.body)) as { agents: unknown[] };
      return json({ agents: sent.agents, revision: "rev-2", synced: [] });
    }
    return json({ ok: true });
  };
}

test("ctl team GETs /api/team and prints it", async () => {
  const result = await run(["team"], { fetch: fakeTeamDaemon() });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, teamBody());
  assert.deepEqual(result.calls, [{ url: `${URL_BASE}/api/team`, method: "GET" }]);
});

test("ctl team set changes one member over POST /api/team and keeps the others as read (MET-343)", async () => {
  const result = await run(
    ["team", "set", "backend", "--harness", "codex", "--model", "gpt-6.2-sol", "--effort", "ultra"],
    { fetch: fakeTeamDaemon() },
  );
  assert.equal(result.code, 0, result.printed);
  assert.equal(result.lines.length, 1);
  const post = result.calls[1];
  assert.equal(post?.method, "POST");
  assert.equal(post?.url, `${URL_BASE}/api/team`);
  const body = post?.body as { agents: Array<Record<string, unknown>>; revision: string };
  assert.equal(body.revision, "rev-1");
  assert.deepEqual(body.agents[1], {
    name: "backend",
    role: "backend",
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "ultra",
  });
  // The others carry only the keys a save always sets, so their other keys are kept.
  assert.deepEqual(body.agents[0], {
    name: "coordinator",
    role: "coordinator",
    harness: "claude-code",
    model: "",
  });
  // An empty --skills and --effort remove the keys.
  const cleared = await run(["team", "set", "docs", "--skills", "", "--effort", ""], {
    fetch: fakeTeamDaemon(),
  });
  const clearedBody = cleared.calls[1]?.body as { agents: Array<Record<string, unknown>> };
  const docs = clearedBody.agents[5];
  assert.deepEqual(docs, {
    name: "docs",
    role: "frontend",
    harness: "claude-code",
    model: "",
    effort: "",
    skills: [],
  });
});

test("ctl team set sends --level junior or senior and rejects any other value with exit 2 (MET-1073)", async () => {
  const result = await run(["team", "set", "docs", "--level", "junior"], {
    fetch: fakeTeamDaemon(),
  });
  assert.equal(result.code, 0, result.printed);
  const post = result.calls[1];
  assert.equal(post?.method, "POST");
  const body = post?.body as { agents: Array<Record<string, unknown>> };
  assert.equal(body.agents[5]?.level, "junior");
  const senior = await run(["team", "set", "docs", "--level", "senior"], {
    fetch: fakeTeamDaemon(),
  });
  assert.equal(senior.code, 0, senior.printed);
  const seniorBody = senior.calls[1]?.body as { agents: Array<Record<string, unknown>> };
  assert.equal(seniorBody.agents[5]?.level, "senior");
  const bad = await run(["team", "set", "docs", "--level", "mid"], {
    fetch: fakeTeamDaemon(),
  });
  assert.equal(bad.code, 2);
  assert.equal((bad.body as { error: string }).error, "usage");
  assert.deepEqual(bad.calls, [], "a bad level is refused before any daemon call");
  assert.match(CTL_USAGE, /--level junior\|senior/);
});

test("ctl team set needs --role for a new member and refuses bad flags", async () => {
  const noRole = await run(["team", "set", "writer"], { fetch: fakeTeamDaemon() });
  assert.equal(noRole.code, 2);
  assert.match((noRole.body as { message: string }).message, /--role is required/);
  const missingName = await run(["team", "set"], { fetch: fakeTeamDaemon() });
  assert.equal(missingName.code, 2);
  const badFile = await run(
    ["team", "set", "docs", "--instructions-file", "/nonexistent/harnessd.md"],
    { fetch: fakeTeamDaemon() },
  );
  assert.equal(badFile.code, 1);
  assert.equal((badFile.body as { error: string }).error, "file_error");
});

test("ctl team remove posts the team without the member, and refuses the one coordinator (MET-343)", async () => {
  const result = await run(["team", "remove", "docs"], { fetch: fakeTeamDaemon() });
  assert.equal(result.code, 0, result.printed);
  const body = result.calls[1]?.body as { agents: Array<{ name: string }>; revision: string };
  assert.deepEqual(
    body.agents.map((a) => a.name),
    ["coordinator", "backend", "frontend", "qa", "reviewer"],
  );
  assert.equal(body.revision, "rev-1");

  const coordinator = await run(["team", "remove", "coordinator"], { fetch: fakeTeamDaemon() });
  assert.equal(coordinator.code, 1);
  assert.equal((coordinator.body as { error: string }).error, "refused");
  assert.equal(coordinator.calls.length, 1, "no POST");

  const unknown = await run(["team", "remove", "ghost"], { fetch: fakeTeamDaemon() });
  assert.equal(unknown.code, 1);
  assert.equal((unknown.body as { error: string }).error, "not_found");
});

test("ctl team remove prints the route's answer, which names a default that stays (MET-343, D-010)", async () => {
  const answer = {
    agents: teamBody().agents,
    revision: "rev-2",
    synced: [],
    stillInTeam: ["backend"],
  };
  const result = await run(["team", "remove", "backend"], {
    fetch: fakeTeamDaemon((url, init) =>
      url.endsWith("/api/team") && init?.method === "POST" ? json(answer) : undefined,
    ),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, answer);
});

test("ctl cancel moves the issue to Canceled with an idempotency key (MET-343, D-073)", async () => {
  const result = await run(["cancel", "MET-12", "--idempotency-key", "key-cancel"]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls, [
    {
      url: `${URL_BASE}/api/issues/MET-12/move`,
      method: "POST",
      body: { state: "Canceled", idempotencyKey: "key-cancel" },
    },
  ]);
  const fresh = await run(["cancel", "MET-12"]);
  assert.match(
    String((fresh.calls[0]?.body as { idempotencyKey?: string } | undefined)?.idempotencyKey),
    /^[0-9a-f-]{36}$/,
  );
  const busy = await run(["cancel", "MET-12"], {
    fetch: async () =>
      json({ error: "busy", message: "MET-12 is running. Pause or wait for the run to end." }, 409),
  });
  assert.equal(busy.code, 1);
  assert.deepEqual(busy.body, {
    error: "busy",
    message: "MET-12 is running. Pause or wait for the run to end.",
    status: 409,
  });
  const usage = await run(["cancel"]);
  assert.equal(usage.code, 2);
});

/** The roles as GET /api/roles answers them: the five presets and one custom role. */
function rolesBody() {
  const role = (
    name: string,
    kind: string,
    skills: string[],
    areas: string[],
    instructions = "",
    preset = true,
    source = "preset",
  ) => ({ name, kind, skills, areas, instructions, preset, source });
  return {
    roles: [
      role("coordinator", "coordinator", ["implement"], []),
      role("backend", "builder", ["implement", "tdd"], ["**", "!packages/ui/**"]),
      role("frontend", "builder", ["implement", "impeccable"], ["packages/ui/**"], "", true),
      role("qa", "qa", ["implement", "tdd"], []),
      role("reviewer", "reviewer", ["implement", "code-review"], []),
      role("docs", "builder", ["tdd"], ["docs/**"], "Write in STE.", false, "repo"),
    ],
    revision: "roles-rev-1",
  };
}

/** A fake daemon: GET /api/roles answers the roles; a POST answers what it received. */
function fakeRolesDaemon() {
  return async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/roles") && (init?.method ?? "GET") === "GET") return json(rolesBody());
    if (url.endsWith("/api/roles")) {
      const sent = JSON.parse(String(init?.body)) as { roles: unknown[] };
      return json({ roles: sent.roles, revision: "roles-rev-2" });
    }
    return json({ ok: true });
  };
}

test("ctl role list GETs /api/roles and prints it", async () => {
  const result = await run(["role", "list"], { fetch: fakeRolesDaemon() });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, rolesBody());
  assert.deepEqual(result.calls, [{ url: `${URL_BASE}/api/roles`, method: "GET" }]);
});

test("ctl role set adds a role with repeated --skill and --area, and keeps others as read (MET-1064)", async () => {
  const result = await run(
    [
      "role",
      "set",
      "reviewer2",
      "--kind",
      "reviewer",
      "--skill",
      "code-review",
      "--skill",
      "tdd",
      "--area",
      "docs/**",
      "--area",
      "README.md",
      "--instructions",
      "Review the docs.",
    ],
    { fetch: fakeRolesDaemon() },
  );
  assert.equal(result.code, 0, result.printed);
  const body = result.calls[1]?.body as {
    roles: Array<Record<string, unknown>>;
    revision: string;
  };
  assert.equal(result.calls[1]?.url, `${URL_BASE}/api/roles`);
  assert.equal(result.calls[1]?.method, "POST");
  assert.equal(body.revision, "roles-rev-1");
  assert.deepEqual(body.roles.at(-1), {
    name: "reviewer2",
    kind: "reviewer",
    skills: ["code-review", "tdd"],
    areas: ["docs/**", "README.md"],
    instructions: "Review the docs.",
  });
  // Read-only GET keys are not posted; an empty instructions key is dropped.
  assert.deepEqual(body.roles[2], {
    name: "frontend",
    kind: "builder",
    skills: ["implement", "impeccable"],
    areas: ["packages/ui/**"],
  });
  assert.equal(body.roles[0]?.preset, undefined);
});

test("ctl role set changes one existing role and keeps its keys (MET-1064)", async () => {
  const result = await run(["role", "set", "docs", "--instructions", "Write in plain words."], {
    fetch: fakeRolesDaemon(),
  });
  assert.equal(result.code, 0, result.printed);
  const body = result.calls[1]?.body as { roles: Array<Record<string, unknown>> };
  assert.deepEqual(
    body.roles.find((r) => r.name === "docs"),
    {
      name: "docs",
      kind: "builder",
      skills: ["tdd"],
      areas: ["docs/**"],
      instructions: "Write in plain words.",
    },
  );
  const noKind = await run(["role", "set", "new-role"], { fetch: fakeRolesDaemon() });
  assert.equal(noKind.code, 2);
  assert.match((noKind.body as { message: string }).message, /--kind is required/);
});

test("ctl role remove posts the roles without the role, and an unknown role is not_found (MET-1064)", async () => {
  const result = await run(["role", "remove", "docs"], { fetch: fakeRolesDaemon() });
  assert.equal(result.code, 0, result.printed);
  const body = result.calls[1]?.body as {
    roles: Array<Record<string, unknown>>;
    revision: string;
  };
  assert.deepEqual(
    body.roles.map((r) => r.name),
    ["coordinator", "backend", "frontend", "qa", "reviewer"],
  );
  assert.equal(body.revision, "roles-rev-1");
  const unknown = await run(["role", "remove", "ghost"], { fetch: fakeRolesDaemon() });
  assert.equal(unknown.code, 1);
  assert.equal((unknown.body as { error: string }).error, "not_found");
  assert.equal(unknown.calls.length, 1, "no POST");
});

test("the chat's flow: ctl create files an issue, then ctl team set adds a member with instructions and skills (MET-343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-flow-"));
  roots.push(dir);
  await writeFile(join(dir, "writer.md"), "Write docs in STE.\nCite the decision record.\n");
  const calls: Call[] = [];
  const home = await homeWithDaemon();
  const fetchImpl = fakeTeamDaemon((url) =>
    url.endsWith("/api/issues")
      ? json({ issue: { key: "MET-400", title: "Docs pass" } })
      : undefined,
  );
  const created = await run(
    ["create", "--title", "Docs pass", "--idempotency-key", "key-create-1"],
    { home, calls, fetch: fetchImpl },
  );
  assert.equal(created.code, 0);
  assert.equal((created.body as { issue: { key: string } }).issue.key, "MET-400");

  const added = await run(
    [
      "team",
      "set",
      "writer",
      "--role",
      "frontend",
      "--harness",
      "claude-code",
      "--effort",
      "high",
      "--skills",
      "tdd, codebase-design",
      "--instructions-file",
      "writer.md",
    ],
    { home, calls, fetch: fetchImpl, cwd: dir },
  );
  assert.equal(added.code, 0, added.printed);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.slice(URL_BASE.length)}`),
    ["POST /api/issues", "GET /api/team", "POST /api/team"],
  );
  const team = calls[2]?.body as { agents: Array<Record<string, unknown>> };
  assert.deepEqual(team.agents.at(-1), {
    name: "writer",
    role: "frontend",
    harness: "claude-code",
    model: "",
    effort: "high",
    skills: ["tdd", "codebase-design"],
    instructions: "Write docs in STE.\nCite the decision record.\n",
  });
  const printed = added.body as { agents: Array<{ name: string }> };
  assert.equal(printed.agents.at(-1)?.name, "writer");
});

// --- MET-399: ctl hold end <harness> ------------------------------------------------

test("ctl hold end POSTs {} to the harness's hold/end route, prints the answer and exits 0 (MET-399)", async () => {
  const answer = {
    harness: "opencode",
    ended: true,
    hold: null,
    endedAt: "2026-12-02T10:00:00.000Z",
  };
  const result = await run(["hold", "end", "opencode"], { fetch: async () => json(answer) });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, answer);
  assert.equal(result.lines.length, 1);
  assert.deepEqual(result.calls, [
    { url: `${URL_BASE}/api/harnesses/opencode/hold/end`, method: "POST", body: {} },
  ]);
});

test("ctl hold end on a harness with no hold prints the no-op answer and exits 0 (MET-399)", async () => {
  const answer = { harness: "codex", ended: false, reason: "no_hold" };
  const result = await run(["hold", "end", "codex"], { fetch: async () => json(answer) });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, answer);
});

test("ctl hold end then ctl status shows no OpenCode limit (MET-399)", async () => {
  let held = true;
  const fetchImpl = async (url: string) => {
    if (url.endsWith("/hold/end")) {
      held = false;
      return json({
        harness: "opencode",
        ended: true,
        hold: null,
        endedAt: "2026-12-02T10:00:00.000Z",
      });
    }
    if (url.endsWith("/api/pause")) return json({ paused: false });
    return json({
      state: "running",
      blocking: [],
      limits: held
        ? [{ harness: "opencode", until: "2026-12-02T12:00:00.000Z", backoff: false }]
        : [],
    });
  };
  const before = await run(["status"], { fetch: fetchImpl });
  assert.equal((before.body as { loop: { limits: unknown[] } }).loop.limits.length, 1);
  assert.equal((await run(["hold", "end", "opencode"], { fetch: fetchImpl })).code, 0);
  const after = await run(["status"], { fetch: fetchImpl });
  assert.deepEqual((after.body as { loop: { limits: unknown[] } }).loop.limits, []);
});

test("ctl hold end prints a route error as { error, message } and exits 1 (MET-399)", async () => {
  const result = await run(["hold", "end", "cursor"], {
    fetch: async () =>
      json(
        { error: "not_found", message: "harnessd has no harness by that id that can hold." },
        404,
      ),
  });
  assert.equal(result.code, 1);
  assert.equal((result.body as { error: string }).error, "not_found");
  assert.equal(typeof (result.body as { message: string }).message, "string");
});

test("ctl hold end with a missing or extra argument prints usage and exits 2 (MET-399)", async () => {
  for (const args of [
    ["hold"],
    ["hold", "end"],
    ["hold", "end", "opencode", "codex"],
    ["hold", "start", "opencode"],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal((result.body as { error: string }).error, "usage");
    assert.equal(result.calls.length, 0, "no route call");
  }
});

// MET-407: ctl --project and HARNESSD_PROJECT select the Project's routes.

test("ctl --project <name> sends each Project command under /api/projects/<name>/", async () => {
  const cases: Array<[string[], string, string]> = [
    [["board"], "GET", "/api/projects/alpha/board"],
    [["show", "T-1"], "GET", "/api/projects/alpha/issues/T-1"],
    [["move", "T-1", "Done"], "POST", "/api/projects/alpha/issues/T-1/move"],
    [["create", "--title", "x"], "POST", "/api/projects/alpha/issues"],
    [["edit", "T-1", "--title", "y"], "POST", "/api/projects/alpha/issues/T-1/edit"],
    [["comment", "T-1", "hi"], "POST", "/api/projects/alpha/issues/T-1/comment"],
    [["cancel", "T-1"], "POST", "/api/projects/alpha/issues/T-1/move"],
    [["team"], "GET", "/api/projects/alpha/team"],
    [["linear", "survey"], "GET", "/api/projects/alpha/linear/survey"],
  ];
  for (const [args, method, path] of cases) {
    for (const argv of [
      ["--project", "alpha", ...args],
      [...args, "--project", "alpha"],
    ]) {
      const result = await run(argv);
      assert.equal(result.code, 0, argv.join(" "));
      assert.deepEqual(
        result.calls.map((c) => `${c.method} ${c.url}`),
        [`${method} ${URL_BASE}${path}`],
        argv.join(" "),
      );
    }
  }
});

test("ctl --project keeps the global routes unprefixed: pause, resume and hold end", async () => {
  for (const [args, path] of [
    [["pause"], "/api/pause"],
    [["resume"], "/api/resume"],
    [["hold", "end", "codex"], "/api/harnesses/codex/hold/end"],
  ] as const) {
    const result = await run(["--project", "alpha", ...args]);
    assert.equal(result.code, 0);
    assert.deepEqual(
      result.calls.map((c) => c.url),
      [`${URL_BASE}${path}`],
    );
  }
  // ctl status reads the Project's loop and the global pause flag.
  const status = await run(["--project", "alpha", "status"]);
  assert.deepEqual(status.calls.map((c) => c.url).sort(), [
    `${URL_BASE}/api/pause`,
    `${URL_BASE}/api/projects/alpha/loop`,
  ]);
});

test("ctl reads HARNESSD_PROJECT without the flag, and the flag wins over it", async () => {
  const fromEnv = await run(["board"], { env: { HARNESSD_PROJECT: "beta" } });
  assert.deepEqual(
    fromEnv.calls.map((c) => c.url),
    [`${URL_BASE}/api/projects/beta/board`],
  );
  const flagWins = await run(["--project", "alpha", "board"], {
    env: { HARNESSD_PROJECT: "beta" },
  });
  assert.deepEqual(
    flagWins.calls.map((c) => c.url),
    [`${URL_BASE}/api/projects/alpha/board`],
  );
  // Without either, ctl uses the old routes.
  const old = await run(["board"]);
  assert.deepEqual(
    old.calls.map((c) => c.url),
    [`${URL_BASE}/api/board`],
  );
  // An empty variable counts as unset.
  const empty = await run(["board"], { env: { HARNESSD_PROJECT: "" } });
  assert.deepEqual(
    empty.calls.map((c) => c.url),
    [`${URL_BASE}/api/board`],
  );
});

test("ctl with a malformed Project name prints usage and exits 2, and sends nothing", async () => {
  for (const [argv, env] of [
    [["--project", "Alpha", "board"], {}],
    [["--project", "../x", "board"], {}],
    [["--project", "x".repeat(65), "board"], {}],
    [["--project"], {}],
    [["board", "--project"], {}],
    [["--project", "a", "--project", "b", "board"], {}],
    [["board"], { HARNESSD_PROJECT: "Bad Name" }],
  ] as Array<[string[], NodeJS.ProcessEnv]>) {
    const result = await run(argv, { env });
    assert.equal(result.code, 2, argv.join(" "));
    assert.equal(result.body.error, "usage", argv.join(" "));
    assert.deepEqual(result.calls, [], argv.join(" "));
  }
});

test("ctl linear survey reads the Project of the cwd repo when no flag is given (MET-459)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-ctl-survey-"));
  roots.push(root);
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  const home = await homeWithDaemon();
  await mkdir(join(home, "projects", "app"), { recursive: true });
  await writeFile(
    join(home, "projects", "app", "config.toml"),
    `repos = [${JSON.stringify(repo)}]\n`,
  );
  const survey = { teams: [{ key: "OPS", states: [] }] };
  const result = await run(["linear", "survey"], {
    home,
    cwd: repo,
    fetch: async () => json(survey),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, survey);
  assert.deepEqual(
    result.calls.map((c) => `${c.method} ${c.url}`),
    [`GET ${URL_BASE}/api/projects/app/linear/survey`],
  );
});

test("ctl linear adopt --json posts the file body and prints the route's compact JSON (MET-460)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-adopt-"));
  roots.push(dir);
  const mapping = {
    team_id: "OPS",
    project: "Atlas",
    milestone: "Beta",
    states: { ready: "Todo", needs_input: "Blocked" },
    area_labels: ["area:api"],
    createStates: ["needs_input"],
  };
  await writeFile(join(dir, "mapping.json"), JSON.stringify(mapping));
  const answer = { adopted: true, team_id: "OPS", states: { ready: "Todo" } };
  const result = await run(["--project", "alpha", "linear", "adopt", "--json", "mapping.json"], {
    cwd: dir,
    fetch: async () => json(answer),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, answer);
  assert.deepEqual(result.calls, [
    {
      url: `${URL_BASE}/api/projects/alpha/linear/adopt`,
      method: "POST",
      body: mapping,
    },
  ]);
});

test("ctl linear adopt --json - reads stdin, and a missing --json is a usage error (MET-460)", async () => {
  const mapping = { team_id: "OPS" };
  const result = await run(["--project", "alpha", "linear", "adopt", "--json", "-"], {
    stdin: Readable.from([JSON.stringify(mapping)]),
    fetch: async () => json({ adopted: true }),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls[0]?.body, mapping);

  const missing = await run(["--project", "alpha", "linear", "adopt"]);
  assert.equal(missing.code, 2);
  assert.equal((missing.body as { error: string }).error, "usage");
  assert.deepEqual(missing.calls, []);
});

test("ctl question posts one question card with its options (MET-460)", async () => {
  const card = { id: "q1", type: "question", options: ["Confirm", "Change", "Not now"] };
  const result = await run(
    [
      "--project",
      "alpha",
      "question",
      "--text",
      "Confirm this mapping?",
      "--options",
      "Confirm,Change,Not now",
      "--recommendation",
      "Confirm",
    ],
    { fetch: async () => json(card) },
  );
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, card);
  assert.deepEqual(result.calls, [
    {
      url: `${URL_BASE}/api/projects/alpha/coordinator/questions`,
      method: "POST",
      body: {
        question: "Confirm this mapping?",
        options: ["Confirm", "Change", "Not now"],
        recommendation: "Confirm",
      },
    },
  ]);
});

test("ctl linear survey refuses a repo with no Project and an unknown subcommand (MET-459)", async () => {
  const home = await homeWithDaemon();
  const missing = await run(["linear", "survey"], { home });
  assert.equal(missing.code, 1);
  assert.equal((missing.body as { error: string }).error, "project_required");
  assert.deepEqual(missing.calls, []);

  const unknown = await run(["--project", "alpha", "linear", "status"], { home });
  assert.equal(unknown.code, 2);
  assert.equal((unknown.body as { error: string }).error, "usage");
  assert.deepEqual(unknown.calls, []);
});

test("ctl prints project_required from the old routes with two or more Projects", async () => {
  const result = await run(["board"], {
    fetch: async () =>
      json(
        {
          error: "project_required",
          message: "Name a Project. Projects: alpha, beta.",
          projects: ["alpha", "beta"],
        },
        409,
      ),
  });
  assert.equal(result.code, 1);
  assert.equal(result.body.error, "project_required");
  assert.equal(result.body.status, 409);
});

test("ctl workflow show and history GET the workflow routes (MET-1077)", async () => {
  const current = { version: 1, at: "", by: "harnessd", basedOn: 0, stages: DEFAULT_WORKFLOW };
  const show = await run(["workflow", "show"], { fetch: async () => json(current) });
  assert.equal(show.code, 0);
  assert.deepEqual(show.body, current);
  assert.deepEqual(show.calls, [{ url: `${URL_BASE}/api/workflow`, method: "GET" }]);

  const history = { current: 1, versions: [{ ...current, changedStages: [] }] };
  const listed = await run(["workflow", "history"], { fetch: async () => json(history) });
  assert.equal(listed.code, 0);
  assert.deepEqual(listed.body, history);
  assert.deepEqual(listed.calls, [{ url: `${URL_BASE}/api/workflow/history`, method: "GET" }]);

  const scoped = await run(["--project", "alpha", "workflow", "show"], {
    fetch: async () => json(current),
  });
  assert.equal(scoped.code, 0);
  assert.equal(scoped.calls[0]?.url, `${URL_BASE}/api/projects/alpha/workflow`);
});

test("ctl workflow set reads a file or stdin, sends the revision and optional ownerConfirmed (MET-1077)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-workflow-"));
  roots.push(dir);
  const stages = DEFAULT_WORKFLOW.map((stage) =>
    stage.id === "build" ? { ...stage, role: "backend" } : { ...stage },
  );
  await writeFile(join(dir, "stages.json"), JSON.stringify(stages));
  const saved = {
    version: 2,
    at: "2026-12-15T10:00:00.000Z",
    by: "coordinator",
    basedOn: 1,
    stages,
    changedStages: ["build"],
  };
  const fetchWorkflow = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/workflow") && (init?.method ?? "GET") === "GET") {
      return json({ version: 1, stages: DEFAULT_WORKFLOW });
    }
    if (url.endsWith("/api/workflow") && init?.method === "POST") return json(saved);
    return json({ error: "not_found", message: "no" }, 404);
  };
  const result = await run(["workflow", "set", "stages.json"], { cwd: dir, fetch: fetchWorkflow });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, saved);
  assert.deepEqual(result.calls, [
    { url: `${URL_BASE}/api/workflow`, method: "GET" },
    { url: `${URL_BASE}/api/workflow`, method: "POST", body: { stages, revision: 1 } },
  ]);

  const confirmed = await run(["workflow", "set", "-", "--owner-confirmed"], {
    stdin: Readable.from([JSON.stringify(stages)]),
    fetch: async (url, init) => {
      if (url.endsWith("/api/workflow") && (init?.method ?? "GET") === "GET") {
        return json({ version: 2, stages: DEFAULT_WORKFLOW });
      }
      return json(saved);
    },
  });
  assert.equal(confirmed.code, 0);
  assert.deepEqual(confirmed.calls[1]?.body, {
    stages,
    revision: 2,
    ownerConfirmed: true,
  });
});

test("ctl workflow undo sends the current revision and prints the new version (MET-1077)", async () => {
  const undone = {
    version: 3,
    at: "2026-12-15T10:01:00.000Z",
    by: "coordinator",
    basedOn: 0,
    stages: DEFAULT_WORKFLOW,
    changedStages: ["build"],
  };
  const result = await run(["workflow", "undo"], {
    fetch: async (url) => {
      if (url.endsWith("/api/workflow/undo")) return json(undone);
      return json({ version: 2, stages: DEFAULT_WORKFLOW });
    },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.body, undone);
  assert.deepEqual(result.calls, [
    { url: `${URL_BASE}/api/workflow`, method: "GET" },
    { url: `${URL_BASE}/api/workflow/undo`, method: "POST", body: { revision: 2 } },
  ]);

  const confirmed = await run(["workflow", "undo", "--owner-confirmed"], {
    fetch: async (url) => {
      if (url.endsWith("/api/workflow/undo")) return json(undone);
      return json({ version: 2, stages: DEFAULT_WORKFLOW });
    },
  });
  assert.deepEqual(confirmed.calls[1]?.body, { revision: 2, ownerConfirmed: true });
});

test("ctl workflow prints a route error and exits 1 (MET-1077)", async () => {
  const result = await run(["workflow", "set", "-"], {
    stdin: Readable.from([JSON.stringify(DEFAULT_WORKFLOW)]),
    fetch: async (url, init) => {
      if ((init?.method ?? "GET") === "GET") {
        return json({ version: 1, stages: DEFAULT_WORKFLOW });
      }
      assert.equal(url.endsWith("/api/workflow"), true);
      return json(
        {
          error: "invalid_workflow",
          message: "Role is invalid.",
          field: "stages[2].role",
          fields: { "stages[2].role": "Role is invalid." },
        },
        400,
      );
    },
  });
  assert.equal(result.code, 1);
  assert.equal(result.body.error, "invalid_workflow");
  assert.equal(result.body.status, 400);
  assert.deepEqual(result.body.fields, { "stages[2].role": "Role is invalid." });
});

test("ctl workflow usage errors print usage and exit 2 (MET-1077)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-ctl-workflow-"));
  roots.push(dir);
  await writeFile(join(dir, "bad.json"), "{not json");
  for (const argv of [
    ["workflow", "set"],
    ["workflow", "show", "extra"],
    ["workflow", "show", "--owner-confirmed"],
    ["workflow", "bogus"],
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 2, argv.join(" "));
    assert.equal((result.body as { error: string }).error, "usage");
    assert.deepEqual(result.calls, []);
  }
  const bad = await run(["workflow", "set", "bad.json"], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.equal((bad.body as { error: string }).error, "usage");
  assert.deepEqual(bad.calls, []);
});
