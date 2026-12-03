import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createFileHoldStore,
  createMemoryHoldStore,
  holdsPath,
  importLegacyHolds,
  mergeHold,
} from "./holds.ts";
import type { HarnessHold } from "./state.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function globalDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-holds-"));
  roots.push(dir);
  return dir;
}

const early: HarnessHold = {
  until: "2026-12-01T10:00:00.000Z",
  since: "2026-12-01T09:00:00.000Z",
  backoffMs: 3_600_000,
};
const late: HarnessHold = {
  until: "2026-12-01T11:00:00.000Z",
  since: "2026-12-01T10:45:00.000Z",
  backoffMs: 900_000,
};

test("mergeHold keeps the latest end and the largest backoff step", () => {
  assert.deepEqual(mergeHold(early, late), { ...late, backoffMs: 3_600_000 });
  assert.deepEqual(mergeHold(late, early), { ...late, backoffMs: 3_600_000 });
  assert.deepEqual(mergeHold(undefined, early), early);
  const noBackoff = { until: late.until, since: late.since };
  assert.deepEqual(mergeHold(noBackoff, { until: early.until, since: early.since }), noBackoff);
});

test("holds.json lives in <globalDir>/state and a missing file is no holds", async () => {
  const dir = await globalDir();
  assert.equal(holdsPath(dir), join(dir, "state", "holds.json"));
  const store = createFileHoldStore(dir);
  assert.deepEqual(await store.load(), {});
  // Every caller shares the one record.
  assert.equal(await store.load(), await store.load());
});

test("adopt moves loop.json holds in: per harness the latest end and largest step", async () => {
  const dir = await globalDir();
  const store = createFileHoldStore(dir);
  await store.adopt({ codex: early });
  await store.adopt({ codex: late, "claude-code": early });
  const holds = await store.load();
  assert.deepEqual(holds.codex, { ...late, backoffMs: 3_600_000 });
  assert.deepEqual(holds["claude-code"], early);
  // Saved with the atomic writer, and a new store reads it back.
  const saved = JSON.parse(await readFile(holdsPath(dir), "utf8"));
  assert.deepEqual(saved.holds.codex, { ...late, backoffMs: 3_600_000 });
  assert.deepEqual(await createFileHoldStore(dir).load(), holds);
});

test("an unreadable holds.json is moved aside and the store starts empty", async () => {
  const dir = await globalDir();
  const store = createFileHoldStore(dir);
  await store.adopt({ codex: early });
  await writeFile(holdsPath(dir), "{not json");
  assert.deepEqual(await createFileHoldStore(dir).load(), {});
});

test("a release reaches every listener, so each loop clears its switches", async () => {
  const store = createMemoryHoldStore();
  const heard: string[] = [];
  const stop = store.onRelease((h) => heard.push(`one:${h}`));
  store.onRelease((h) => heard.push(`two:${h}`));
  store.released("codex");
  stop();
  store.released("opencode");
  assert.deepEqual(heard, ["one:codex", "two:codex", "two:opencode"]);
});

test("importLegacyHolds merges every Project's loop.json holds once and empties each key", async () => {
  const dir = await globalDir();
  const fileOf = (name: string) => join(dir, "projects", name, "state", "loop.json");
  for (const [name, hold] of [
    ["app", early],
    ["other", late],
  ] as const) {
    await mkdir(join(dir, "projects", name, "state"), { recursive: true });
    await writeFile(
      fileOf(name),
      JSON.stringify({ version: 1, inFlight: [], limits: { codex: hold } }),
    );
  }
  const files = [fileOf("app"), fileOf("other"), fileOf("missing")];
  const store = createFileHoldStore(dir);
  await importLegacyHolds(store, files);
  const merged = { ...late, backoffMs: 3_600_000 };
  assert.deepEqual((await createFileHoldStore(dir).load()).codex, merged);
  for (const name of ["app", "other"]) {
    const saved = JSON.parse(await readFile(fileOf(name), "utf8"));
    assert.deepEqual(saved.limits, {}, "the key is emptied");
    assert.deepEqual(saved.inFlight, [], "the rest of loop.json stays");
  }
  // A second start finds nothing to move and keeps the merged hold.
  await importLegacyHolds(store, files);
  assert.deepEqual((await store.load()).codex, merged);
});
