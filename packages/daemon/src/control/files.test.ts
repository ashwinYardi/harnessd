import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { appendJsonLine, writeJsonAtomic } from "./files.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-files-"));
  roots.push(dir);
  return dir;
}

test("writeJsonAtomic writes the value and a folder .gitignore by default", async () => {
  const dir = await temp();
  const file = join(dir, "state", "loop.json");
  await writeJsonAtomic(file, { paused: true, runs: [] });

  assert.equal(await readFile(file, "utf8"), '{\n  "paused": true,\n  "runs": []\n}\n');
  assert.equal(await readFile(join(dir, "state", ".gitignore"), "utf8"), "*\n");
  assert.deepEqual((await readdir(join(dir, "state"))).sort(), [".gitignore", "loop.json"]);
});

test("writeJsonAtomic leaves the folder .gitignore alone when asked not to", async () => {
  const dir = await temp();
  const file = join(dir, "worktrees.json");
  await writeJsonAtomic(file, { version: 1, entries: [] }, { gitignore: false });

  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, entries: [] });
  assert.deepEqual(await readdir(dir), ["worktrees.json"]);
});

test("writeJsonAtomic keeps an existing .gitignore", async () => {
  const dir = await temp();
  const file = join(dir, "nested", "daemon.json");
  await writeJsonAtomic(file, { pid: 1 });
  await writeJsonAtomic(file, { pid: 2 });

  assert.equal(await readFile(join(dir, "nested", ".gitignore"), "utf8"), "*\n");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { pid: 2 });
  assert.deepEqual((await readdir(join(dir, "nested"))).sort(), [".gitignore", "daemon.json"]);
});

test("appendJsonLine adds one JSON line per call and keeps the folder .gitignore", async () => {
  const dir = await temp();
  const file = join(dir, "coordinator", "repo", "thread.jsonl");
  await appendJsonLine(file, { seq: 1, type: "user", text: "one" });
  await appendJsonLine(file, { seq: 2, type: "assistant", text: "two" });

  assert.equal(
    await readFile(file, "utf8"),
    '{"seq":1,"type":"user","text":"one"}\n{"seq":2,"type":"assistant","text":"two"}\n',
  );
  assert.equal(await readFile(join(dir, "coordinator", "repo", ".gitignore"), "utf8"), "*\n");
});

test("the loop store and the worktree manifest keep no JSON write of their own", async () => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  const state = await read("../coordinator/state.ts");
  const worktrees = await read("../worktrees/index.ts");

  assert.match(state, /writeJsonAtomic\(file, state\)/);
  assert.match(worktrees, /writeJsonAtomic\(manifestPath\(root\), manifest/);
  for (const source of [state, worktrees]) assert.doesNotMatch(source, /rename\(tmp/);
});
