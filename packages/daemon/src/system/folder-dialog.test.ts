import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { startDaemon } from "../server/daemon.ts";
import {
  FOLDER_DIALOG_ARGV,
  FOLDER_DIALOG_LIMIT_MS,
  type FolderDialogRun,
  type FolderDialogRunner,
  folderDialogRoutes,
} from "./folder-dialog.ts";

/** A fake runner: each call records its argv and answers with the next result. */
function fakeRunner(...results: Array<FolderDialogRun | (() => Promise<FolderDialogRun>)>): {
  runner: FolderDialogRunner;
  calls: Array<{ argv: readonly string[]; limitMs: number }>;
} {
  const calls: Array<{ argv: readonly string[]; limitMs: number }> = [];
  const runner: FolderDialogRunner = async (argv, limitMs) => {
    calls.push({ argv, limitMs });
    const next = results.shift();
    if (next === undefined) throw new Error("no more runs");
    return typeof next === "function" ? next() : next;
  };
  return { runner, calls };
}

async function withDaemon(
  options: Parameters<typeof folderDialogRoutes>[0],
  body: (url: string) => Promise<void>,
): Promise<void> {
  const daemon = await startDaemon({ routes: folderDialogRoutes(options) });
  try {
    await body(daemon.url);
  } finally {
    await daemon.close();
  }
}

function post(url: string, body: unknown = {}): Promise<Response> {
  return fetch(`${url}/api/system/folder-dialog`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const exit0 = (stdout: string): FolderDialogRun => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

test("choose: the chosen folder comes back, trailing newline and slash dropped", async () => {
  const { runner, calls } = fakeRunner(exit0("/Users/me/work/web/\n"));
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const res = await post(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { path: "/Users/me/work/web" });
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.argv, FOLDER_DIALOG_ARGV);
  assert.equal(calls[0]?.limitMs, FOLDER_DIALOG_LIMIT_MS);
  assert.equal(FOLDER_DIALOG_LIMIT_MS, 10 * 60 * 1000);
  assert.ok(
    FOLDER_DIALOG_ARGV.every((arg) => !/tell\s+application/i.test(arg)),
    "the dialog drives no other app (D-100)",
  );
});

test("choose: the root folder keeps its slash", async () => {
  const { runner } = fakeRunner(exit0("/\n"));
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    assert.deepEqual(await (await post(url)).json(), { path: "/" });
  });
});

test("choose: a non-absolute answer is 502 folder_dialog_failed", async () => {
  const { runner } = fakeRunner(exit0("work/web\n"));
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const res = await post(url);
    assert.equal(res.status, 502);
    assert.equal(((await res.json()) as { error: string }).error, "folder_dialog_failed");
  });
});

test("cancel: error -128 answers { path: null }", async () => {
  const { runner } = fakeRunner({
    code: 1,
    stdout: "",
    stderr: "0:63: execution error: User canceled. (-128)\n",
    timedOut: false,
  });
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const res = await post(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { path: null });
  });
});

test("failure: another non-zero exit is 502 with one masked stderr line", async () => {
  const { runner } = fakeRunner({
    code: 1,
    stdout: "",
    stderr:
      "execution error: no user interaction allowed token=abcdef123456 (-1713)\nsecond line\n",
    timedOut: false,
  });
  await withDaemon(
    { runner, supported: async () => true, env: { GH_TOKEN: "abcdef123456" } },
    async (url) => {
      const res = await post(url);
      assert.equal(res.status, 502);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, "folder_dialog_failed");
      assert.match(body.message, /no user interaction allowed/);
      assert.doesNotMatch(body.message, /abcdef123456/, "the secret is masked");
      assert.doesNotMatch(body.message, /second line/, "only one line");
    },
  );
});

test("timeout: the 10-minute limit answers { path: null }", async () => {
  const { runner } = fakeRunner({ code: null, stdout: "", stderr: "", timedOut: true });
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const res = await post(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { path: null });
  });
});

test("timeout: the default runner stops the dialog with killProcessTree", async () => {
  const { spawnFolderDialog } = await import("./folder-dialog.ts");
  const killed: number[] = [];
  const run = await spawnFolderDialog(["30"], 50, {
    bin: "/bin/sleep",
    kill: async (pid) => {
      killed.push(pid);
      process.kill(pid, "SIGKILL");
    },
  });
  assert.equal(run.timedOut, true);
  assert.equal(killed.length, 1);
});

test("unsupported: GET says supported:false and POST is 409 with no spawn", async () => {
  const { runner, calls } = fakeRunner();
  await withDaemon({ runner, supported: async () => false }, async (url) => {
    const get = await fetch(`${url}/api/system/folder-dialog`);
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), { supported: false });
    const res = await post(url);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: string }).error, "unsupported");
  });
  assert.equal(calls.length, 0);
});

test("supported: GET says supported:true", async () => {
  const { runner } = fakeRunner();
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    assert.deepEqual(await (await fetch(`${url}/api/system/folder-dialog`)).json(), {
      supported: true,
    });
  });
});

test("busy: a second POST while one dialog is open is 409", async () => {
  let release: (run: FolderDialogRun) => void = () => {};
  const open = new Promise<FolderDialogRun>((resolve) => {
    release = resolve;
  });
  const { runner, calls } = fakeRunner(() => open, exit0("/b\n"));
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const first = post(url);
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 5));
    const second = await post(url);
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { error: string }).error, "busy");
    release(exit0("/a\n"));
    assert.deepEqual(await (await first).json(), { path: "/a" });
    // The dialog closed, so the next one opens.
    assert.deepEqual(await (await post(url)).json(), { path: "/b" });
  });
});

test("invalid body: any key is 400 invalid_body with no spawn", async () => {
  const { runner, calls } = fakeRunner();
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const res = await post(url, { prompt: "x" });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, "invalid_body");
  });
  assert.equal(calls.length, 0);
});

test("non-loopback Host: 403 forbidden_host and the runner never runs", async () => {
  const { runner, calls } = fakeRunner(exit0("/a\n"));
  await withDaemon({ runner, supported: async () => true }, async (url) => {
    const answer = await new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        const req = request(
          `${url}/api/system/folder-dialog`,
          { method: "POST", headers: { host: "evil.test", "content-type": "application/json" } },
          (res) => {
            let body = "";
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode, body }));
          },
        );
        req.on("error", reject);
        req.end("{}");
      },
    );
    assert.equal(answer.status, 403);
    assert.equal((JSON.parse(answer.body) as { error: string }).error, "forbidden_host");
  });
  assert.equal(calls.length, 0);
});
