import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { writeDaemonInfo } from "@harnessd/daemon";
import {
  createDaemonClient,
  DAEMON_REQUEST_TIMEOUT_MS,
  DaemonError,
  projectPath,
} from "./daemon-client.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const URL_BASE = "http://127.0.0.1:4747";

async function homeWithDaemon(url = URL_BASE): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "harnessd-daemon-client-"));
  roots.push(home);
  await writeDaemonInfo(home, { url, pid: 1, startedAt: "2026-11-19T10:00:00.000Z" });
  return home;
}

async function emptyHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "harnessd-daemon-client-"));
  roots.push(home);
  return home;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The error undici raises for a refused connection. */
function refused(): TypeError {
  return Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
}

/** A fetch that rejects with any value, including ones that are not Errors. */
function rejecting(value: unknown): typeof fetch {
  return () => Promise.reject(value);
}

test("get returns the JSON body from the daemon named in daemon.json", async () => {
  const home = await homeWithDaemon();
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return json({ paused: false });
  };
  const client = createDaemonClient(home, { fetch: fetchImpl });
  assert.deepEqual(await client.get("/api/status"), { paused: false });
  assert.equal(calls[0]?.url, `${URL_BASE}/api/status`);
  assert.equal(calls[0]?.init?.method, "GET");
  assert.equal(calls[0]?.init?.body, undefined);
});

test("post sends JSON with the JSON content type and returns the body", async () => {
  const home = await homeWithDaemon();
  let init: RequestInit | undefined;
  const fetchImpl: typeof fetch = async (_input, request) => {
    init = request;
    return json({ cancelled: 2 });
  };
  const client = createDaemonClient(home, { fetch: fetchImpl });
  assert.deepEqual(await client.post("/api/pause", { reason: "deploy freeze" }), { cancelled: 2 });
  assert.equal(init?.method, "POST");
  assert.equal(
    (init?.headers as Record<string, string> | undefined)?.["content-type"],
    "application/json",
  );
  assert.equal(init?.body, JSON.stringify({ reason: "deploy freeze" }));
});

test("an error body becomes one DaemonError with its code, message and fields", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () =>
      json(
        {
          error: "invalid_request",
          message: "path must be absolute",
          fields: { path: "Enter an absolute path." },
        },
        422,
      ),
  });
  await assert.rejects(client.post("/api/worktrees", {}), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.name, "DaemonError");
    assert.equal(error.url, URL_BASE);
    assert.equal(error.status, 422);
    assert.equal(error.code, "invalid_request");
    assert.equal(error.message, "path must be absolute");
    assert.deepEqual(error.fields, { path: "Enter an absolute path." });
    return true;
  });
});

test("a structured 500 keeps its status, error code and message", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => json({ error: "internal_error", message: "internal error" }, 500),
  });
  await assert.rejects(client.post("/api/pause", {}), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.url, URL_BASE);
    assert.equal(error.status, 500);
    assert.equal(error.code, "internal_error");
    assert.equal(error.message, "internal error");
    assert.equal(error.fields, undefined);
    return true;
  });
});

test("an error body without fields leaves fields undefined", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => json({ error: "not_paused", message: "the loop is not paused" }, 409),
  });
  await assert.rejects(client.post("/api/resume", {}), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.url, URL_BASE);
    assert.equal(error.status, 409);
    assert.equal(error.code, "not_paused");
    assert.equal(error.message, "the loop is not paused");
    assert.equal(error.fields, undefined);
    return true;
  });
});

test("a non-2xx body with no error field is http_error", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, { fetch: async () => json({}, 500) });
  await assert.rejects(client.post("/api/pause", {}), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.url, URL_BASE, "the base url only, never the endpoint path");
    assert.equal(error.status, 500);
    assert.equal(error.code, "http_error");
    assert.equal(error.message, `${URL_BASE} answered 500`);
    assert.equal(error.fields, undefined);
    return true;
  });
});

test("a non-2xx answer with an empty body is still http_error", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => new Response(null, { status: 503 }),
  });
  await assert.rejects(client.get("/api/status"), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "http_error");
    assert.equal(error.message, `${URL_BASE} answered 503`);
    return true;
  });
});

test("a missing daemon.json answers undefined and sends no request", async () => {
  const home = await emptyHome();
  let called = false;
  const client = createDaemonClient(home, {
    fetch: async () => {
      called = true;
      return json({});
    },
  });
  assert.equal(await client.get("/api/status"), undefined);
  assert.equal(await client.post("/api/pause", {}), undefined);
  assert.equal(called, false);
});

test("a nested ECONNREFUSED cause answers undefined: no daemon is running", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => {
      throw refused();
    },
  });
  assert.equal(await client.get("/api/status"), undefined);
  assert.equal(await client.post("/api/pause", {}), undefined);
});

test("a top-level ECONNREFUSED code answers undefined: no daemon is running", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, { fetch: rejecting({ code: "ECONNREFUSED" }) });
  assert.equal(await client.get("/api/status"), undefined);
  assert.equal(await client.post("/api/pause", {}), undefined);
});

for (const value of [null, undefined, "boom", { nope: true }]) {
  test(`a rejection with ${String(value)} becomes an unreachable DaemonError`, async () => {
    const home = await homeWithDaemon();
    const client = createDaemonClient(home, { fetch: rejecting(value) });
    await assert.rejects(client.get("/api/status"), (error: unknown) => {
      assert.ok(error instanceof DaemonError);
      assert.equal(error.url, URL_BASE);
      assert.equal(error.status, undefined);
      assert.equal(error.code, "unreachable");
      assert.equal(error.message, `${URL_BASE} did not answer: ${String(value)}`);
      assert.equal(error.cause, value);
      return true;
    });
  });
}

test("a timeout is an unreachable DaemonError", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
  });
  await assert.rejects(client.post("/api/pause", {}), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.url, URL_BASE);
    assert.equal(error.status, undefined);
    assert.equal(error.code, "unreachable");
    assert.match(error.message, new RegExp(`^${URL_BASE} did not answer: .*timeout`));
    assert.match((error.cause as Error).message, /timeout/);
    return true;
  });
});

test("an empty 2xx body rejects instead of meaning no daemon", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => new Response(null, { status: 200 }),
  });
  await assert.rejects(client.post("/api/pause", {}), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.status, undefined);
    assert.equal(error.code, "unreachable");
    assert.match(error.message, new RegExp(`^${URL_BASE} did not answer: `));
    return true;
  });
});

test("a whitespace-only 2xx body rejects instead of meaning no daemon", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => new Response("  \n\t", { status: 200 }),
  });
  await assert.rejects(client.get("/api/status"), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.status, undefined);
    assert.equal(error.code, "unreachable");
    assert.match(error.message, new RegExp(`^${URL_BASE} did not answer: `));
    return true;
  });
});

test("a 2xx body that is not JSON rejects", async () => {
  const home = await homeWithDaemon();
  const client = createDaemonClient(home, {
    fetch: async () => new Response("not json", { status: 200 }),
  });
  await assert.rejects(client.get("/api/status"), (error: unknown) => {
    assert.ok(error instanceof DaemonError);
    assert.equal(error.code, "unreachable");
    assert.match(error.message, new RegExp(`^${URL_BASE} did not answer: `));
    return true;
  });
});

test("the default timeout is 20 s and every request carries it", async () => {
  assert.equal(DAEMON_REQUEST_TIMEOUT_MS, 20_000);
  const home = await homeWithDaemon();
  let signal: AbortSignal | undefined;
  const client = createDaemonClient(home, {
    fetch: async (_input, init) => {
      signal = init?.signal ?? undefined;
      return json({});
    },
  });
  await client.get("/api/status");
  assert.ok(signal instanceof AbortSignal);
});

test("projectPath puts a Project route under /api/projects/<name>/ (MET-407)", () => {
  assert.equal(projectPath("alpha", "/api/board"), "/api/projects/alpha/board");
  assert.equal(
    projectPath("a.b-c_1", "/api/issues/T-1/move"),
    "/api/projects/a.b-c_1/issues/T-1/move",
  );
  assert.equal(projectPath(undefined, "/api/board"), "/api/board");
  assert.throws(() => projectPath("Bad", "/api/board"), /not a Project name/);
});
