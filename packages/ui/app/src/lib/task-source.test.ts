import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Check } from "./checks.ts";
import { checksFor, isLocalTask, readTaskSource, saveTaskSource } from "./task-source.ts";

const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
});

const c = (id: string): Check => ({ id, state: "missing", detail: "", fix: "" });

test("readTaskSource reads the source and the configured value", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ source: "markdown", configured: null }), {
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  assert.deepEqual(await readTaskSource(), { source: "markdown", configured: null });
});

test("saveTaskSource posts the source to /api/task-source", async () => {
  let seen: { url: string; body: string } | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen = { url: String(url), body: String(init?.body) };
    return new Response(JSON.stringify({ source: "markdown", configured: "markdown" }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const v = await saveTaskSource("markdown");
  assert.match(seen?.url ?? "", /\/api\/task-source$/);
  assert.equal(seen?.body, '{"source":"markdown"}');
  assert.equal(v.configured, "markdown");
});

test("a markdown task url is a repo path, a Linear url is a web address", () => {
  assert.equal(isLocalTask(".harnessd/tasks/T-1.md"), true);
  assert.equal(isLocalTask("https://linear.app/x/issue/MET-1"), false);
});

test("checksFor drops the Linear checks for markdown only", () => {
  const all = [c("linear.key"), c("github.auth")];
  assert.deepEqual(
    checksFor(all, "markdown")?.map((x) => x.id),
    ["github.auth"],
  );
  assert.equal(checksFor(all, "linear")?.length, 2);
  assert.equal(checksFor(undefined, "markdown"), undefined);
});
