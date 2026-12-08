import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { startDaemon } from "../server/daemon.ts";
import { type Check, runStatus, type StatusOptions } from "../status/status.ts";
import { secretRoutes } from "./routes.ts";
import { createSecretStore } from "./store.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const KEY = "lin_api_ROUTEVALUE0123456789";
const HOOK = "https://hooks.slack.com/services/T1/B1/ROUTEHOOK42";
const VALUES = /ROUTEVALUE|ROUTEHOOK/;

async function serve(env: NodeJS.ProcessEnv = {}) {
  const globalDir = await mkdtemp(join(tmpdir(), "harnessd-secret-routes-"));
  roots.push(globalDir);
  const store = createSecretStore({ globalDir, env });
  const logs: string[] = [];
  const asked: Array<Partial<StatusOptions>> = [];
  const routes = secretRoutes({
    store,
    projects: () => [{ name: "app", repoDir: "/work/app" }],
    log: (line) => logs.push(line),
    checks: async (o) => {
      asked.push(o);
      // Like status: null is the global chain; unset infers the Project of repoDir.
      const project =
        o.project === null
          ? undefined
          : (o.project ?? (o.repoDir === "/work/app" ? "app" : undefined));
      const value = await store.value("linear.api_key", project);
      const check: Check = {
        id: o.connectionsOnly?.[0] === "slack" ? "slack.webhook" : "linear.key",
        state: value ? "ok" : "missing",
        // A careless check would echo the key; the route must still mask it.
        detail: value ? `accepted ${value}` : "not set",
        fix: "",
      };
      return [check];
    },
  });
  const daemon = await startDaemon({ routes });
  const texts: string[] = [];
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(daemon.url + path, init);
    const text = await res.text();
    texts.push(text);
    return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  const post = (path: string, body: unknown, type = "application/json") =>
    call(path, {
      method: "POST",
      headers: { "content-type": type },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return {
    globalDir,
    store,
    logs,
    asked,
    texts,
    url: daemon.url,
    get: (path: string) => call(path),
    post,
    close: () => daemon.close(),
  };
}

test("GET /api/secrets says set and the source for each fixed id, never a value", async () => {
  const s = await serve({ HARNESSD_SLACK_WEBHOOK_URL: HOOK });
  try {
    assert.deepEqual((await s.get("/api/secrets")).body, {
      secrets: [
        { id: "linear.api_key", set: false, source: null, stored: false },
        { id: "slack.webhook_url", set: true, source: "env", stored: false },
      ],
    });
  } finally {
    await s.close();
  }
});

test("POST saves a value, re-runs that connection's checks and never echoes the value", async () => {
  const s = await serve();
  try {
    const saved = await s.post("/api/secrets/linear.api_key", { value: KEY });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, {
      secret: { id: "linear.api_key", set: true, source: "saved", stored: true },
      checks: [{ id: "linear.key", state: "ok", detail: "accepted ***", fix: "" }],
    });
    assert.deepEqual(s.asked, [{ connectionsOnly: ["linear"], project: null }]);
    assert.equal((await stat(join(s.globalDir, "secrets", "linear.api_key"))).mode & 0o777, 0o600);

    const ref = await s.post("/api/secrets/slack.webhook_url", {
      value: "op://Private/Slack/webhook",
    });
    assert.deepEqual(ref.body.secret, {
      id: "slack.webhook_url",
      set: true,
      source: "1Password",
      stored: true,
    });
    assert.match(await readFile(join(s.globalDir, "config.toml"), "utf8"), /op:\/\/Private/);

    const removed = await s.post("/api/secrets/linear.api_key/remove", {});
    assert.deepEqual(removed.body.secret, {
      id: "linear.api_key",
      set: false,
      source: null,
      stored: false,
    });
    assert.deepEqual(s.logs, [
      "settings: saved linear.api_key (saved)",
      "settings: saved slack.webhook_url (1Password)",
      "settings: removed linear.api_key",
    ]);
    assert.doesNotMatch([...s.texts, ...s.logs].join("\n"), VALUES);
  } finally {
    await s.close();
  }
});

test("bad bodies and bad values are 400s that never repeat the value", async () => {
  const s = await serve();
  try {
    const cases: Array<[string, unknown, string]> = [
      ["/api/secrets/linear.api_key", { value: `${KEY} extra` }, "invalid_body"],
      ["/api/secrets/linear.api_key", { value: KEY, other: 1 }, "invalid_body"],
      ["/api/secrets/linear.api_key", { value: 42 }, "invalid_body"],
      ["/api/secrets/linear.api_key", [KEY], "invalid_body"],
      ["/api/secrets/slack.webhook_url", { value: "http://ROUTEHOOK" }, "invalid_body"],
      ["/api/secrets/linear.api_key/remove", { value: KEY }, "invalid_body"],
    ];
    for (const [path, body, code] of cases) {
      const res = await s.post(path, body);
      assert.equal(res.status, 400, path);
      assert.equal(res.body.error, code);
    }
    assert.equal((await s.post("/api/secrets/linear.api_key", `{"value":"${KEY}`)).status, 400);
    const plain = await s.post("/api/secrets/linear.api_key", KEY, "text/plain");
    assert.equal(plain.status, 415);
    assert.equal((await s.post("/api/secrets/..%2Fconfig.toml", { value: KEY })).status, 404);
    assert.equal((await s.post("/api/secrets/github.token", { value: KEY })).status, 404);
    assert.equal((await s.get("/api/secrets/linear.api_key")).status, 405);
    assert.doesNotMatch([...s.texts, ...s.logs].join("\n"), VALUES);
    assert.deepEqual(s.logs, []);
  } finally {
    await s.close();
  }
});

test("a non-loopback Host is refused before the body is read", async () => {
  const s = await serve();
  try {
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${s.url}/api/secrets/linear.api_key`,
        {
          method: "POST",
          headers: { host: "evil.example", "content-type": "application/json" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ value: KEY }));
    });
    assert.equal(status, 403);
    assert.equal(await s.store.value("linear.api_key"), undefined);
  } finally {
    await s.close();
  }
});

test("a broken config.toml is a 400 invalid_config, and nothing is written", async () => {
  const s = await serve();
  try {
    await writeFile(join(s.globalDir, "config.toml"), "[secrets.linear]\napi_key = 3\n");
    const res = await s.post("/api/secrets/linear.api_key", { value: "env:MY_KEY" });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_config");
    assert.equal(
      await readFile(join(s.globalDir, "config.toml"), "utf8"),
      "[secrets.linear]\napi_key = 3\n",
    );
  } finally {
    await s.close();
  }
});

// MET-409: a Project's own Linear key, through fixed write-only routes.
const PROJECT_KEY = "lin_api_ROUTEVALUEPROJECT987654";

test("POST /api/projects/<name>/secrets/linear.api_key saves the Project key, write-only", async () => {
  const s = await serve();
  try {
    const saved = await s.post("/api/projects/app/secrets/linear.api_key", { value: PROJECT_KEY });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.secret, {
      project: "app",
      id: "linear.api_key",
      set: true,
      source: "saved (Project)",
      stored: true,
    });
    // The Linear check re-runs in the Project's working repo; its echo is masked.
    assert.deepEqual(s.asked.at(-1), {
      connectionsOnly: ["linear"],
      repoDir: "/work/app",
      project: "app",
    });
    assert.deepEqual(saved.body.checks, [
      { id: "linear.key", state: "ok", detail: "accepted ***", fix: "" },
    ]);
    const file = join(s.globalDir, "secrets", "project.app.linear.api_key");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(await readFile(file, "utf8"), PROJECT_KEY);
    // The global list does not name the Project key, and the global key stays unset.
    assert.deepEqual((await s.get("/api/secrets")).body, {
      secrets: [
        { id: "linear.api_key", set: false, source: null, stored: false },
        { id: "slack.webhook_url", set: false, source: null, stored: false },
      ],
    });
    assert.deepEqual(s.logs, ["settings: saved linear.api_key for Project app"]);

    const removed = await s.post("/api/projects/app/secrets/linear.api_key/remove", {});
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.secret, {
      project: "app",
      id: "linear.api_key",
      set: false,
      source: null,
      stored: false,
    });
    assert.equal(await stat(file).catch(() => null), null);
    for (const text of s.texts) assert.doesNotMatch(text, VALUES);
    for (const line of s.logs) assert.doesNotMatch(line, VALUES);
  } finally {
    await s.close();
  }
});

test("a Project key save replaces the key a survey captured (MET-460 R2)", async () => {
  const s = await serve();
  try {
    assert.equal(
      (await s.post("/api/projects/app/secrets/linear.api_key", { value: PROJECT_KEY })).status,
      200,
    );
    const captured = await s.store.value("linear.api_key", "app");
    const next = "lin_api_ROUTEVALUEPROJECT000000";
    assert.equal(
      (await s.post("/api/projects/app/secrets/linear.api_key", { value: next })).status,
      200,
    );
    assert.equal(captured, PROJECT_KEY);
    assert.equal(await s.store.value("linear.api_key", "app"), next);
    assert.notEqual(captured, next, "a captured survey key is stale after a save");
    for (const text of s.texts) assert.doesNotMatch(text, VALUES);
  } finally {
    await s.close();
  }
});

test("a Project key route answers 404 for an unknown or malformed Project, and writes nothing", async () => {
  const s = await serve();
  try {
    for (const name of ["other", "BAD", "x%20y", "a%2Fb", ".app", "app.."]) {
      const res = await s.post(`/api/projects/${name}/secrets/linear.api_key`, {
        value: PROJECT_KEY,
      });
      assert.equal(res.status, 404, name);
      assert.equal(res.body.error, "unknown_project", name);
      const off = await s.post(`/api/projects/${name}/secrets/linear.api_key/remove`, {});
      assert.equal(off.status, 404, name);
    }
    assert.equal(await stat(join(s.globalDir, "secrets")).catch(() => null), null);
  } finally {
    await s.close();
  }
});

test("a Project key route refuses a reference, a bad body and options on remove", async () => {
  const s = await serve();
  try {
    for (const body of [
      { value: "op://vault/linear/key" },
      { value: "env:LINEAR_API_KEY" },
      { value: "" },
      { value: PROJECT_KEY, extra: 1 },
      { key: PROJECT_KEY },
      [PROJECT_KEY],
    ]) {
      const res = await s.post("/api/projects/app/secrets/linear.api_key", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error, "invalid_body");
    }
    const off = await s.post("/api/projects/app/secrets/linear.api_key/remove", { all: true });
    assert.equal(off.status, 400);
    // No GET route returns a Project value.
    assert.equal((await s.get("/api/projects/app/secrets/linear.api_key")).status, 405);
    assert.equal(await stat(join(s.globalDir, "secrets")).catch(() => null), null);
    assert.equal(await stat(join(s.globalDir, "config.toml")).catch(() => null), null);
    for (const text of s.texts) assert.doesNotMatch(text, VALUES);
  } finally {
    await s.close();
  }
});

test("review R3: a global Linear save or remove checks the global key, not a Project's own", async () => {
  const globalDir = await mkdtemp(join(tmpdir(), "harnessd-secret-routes-r3-"));
  roots.push(globalDir);
  const repoDir = join(globalDir, "repo");
  await mkdir(join(globalDir, "projects", "app"), { recursive: true });
  await writeFile(
    join(globalDir, "projects", "app", "config.toml"),
    `repos = [${JSON.stringify(repoDir)}]\n`,
  );
  const store = createSecretStore({ globalDir, env: {} });
  // Linear accepts the Project's own key only.
  const fetchLinear = (async (_url: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    return auth === PROJECT_KEY
      ? Response.json({ data: { viewer: { id: "u1" } } })
      : Response.json({ errors: [{ message: "bad key" }] }, { status: 401 });
  }) as typeof fetch;
  const routes = secretRoutes({
    store,
    projects: () => [{ name: "app", repoDir }],
    // The daemon's checks run in the primary Project's repo, as createApp does.
    checks: (o) =>
      runStatus({ repoDir, globalDir, env: {}, secrets: store, fetch: fetchLinear, ...o }),
  });
  const daemon = await startDaemon({ routes });
  const post = async (path: string, body: unknown) => {
    const res = await fetch(daemon.url + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { secret: Record<string, unknown>; checks: Check[] };
  };
  const linearKey = (answer: { checks: Check[] }) =>
    answer.checks.find((c) => c.id === "linear.key");
  try {
    const own = await post("/api/projects/app/secrets/linear.api_key", { value: PROJECT_KEY });
    assert.equal(linearKey(own)?.state, "ok");
    assert.equal(linearKey(own)?.detail, "accepted (saved (Project))");

    const saved = await post("/api/secrets/linear.api_key", { value: "lin_api_INVALIDGLOBAL0000" });
    assert.equal(saved.secret.source, "saved");
    assert.equal(linearKey(saved)?.state, "fail", JSON.stringify(saved.checks));
    assert.match(linearKey(saved)?.detail ?? "", /rejected the key \(saved\)/);

    const removed = await post("/api/secrets/linear.api_key/remove", {});
    assert.deepEqual(removed.secret, {
      id: "linear.api_key",
      set: false,
      source: null,
      stored: false,
    });
    assert.equal(linearKey(removed)?.state, "missing", JSON.stringify(removed.checks));
    // The Project's own key is still saved and still used for that Project.
    assert.equal(await store.value("linear.api_key", "app"), PROJECT_KEY);
  } finally {
    await daemon.close();
  }
});
