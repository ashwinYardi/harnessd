import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createFileHoldStore,
  createMemoryHoldStore,
  holdsPath,
  importLegacyHolds,
  legacyHoldFiles,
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

/** Writes `<globalDir>/projects/<name>/state/loop.json` with these legacy holds. */
async function legacyFile(dir: string, name: string, limits: object): Promise<string> {
  const file = join(dir, "projects", name, "state", "loop.json");
  await mkdir(join(dir, "projects", name, "state"), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, inFlight: [], limits }));
  return file;
}

test("legacyHoldFiles lists every Project folder, config or not, and the repo layer", async () => {
  const dir = await globalDir();
  await mkdir(join(dir, "projects", "b"), { recursive: true });
  await mkdir(join(dir, "projects", "a"), { recursive: true });
  await mkdir(join(dir, "projects", ".add.lock"), { recursive: true });
  assert.deepEqual(await legacyHoldFiles(dir), [
    join(dir, "projects", "a", "state", "loop.json"),
    join(dir, "projects", "b", "state", "loop.json"),
  ]);
  assert.deepEqual(await legacyHoldFiles(join(dir, "none"), "/repo"), [
    join("/repo", ".harnessd", "state", "loop.json"),
  ]);
});

test("two Projects' active holds on one harness merge with the store's own hold", async () => {
  const dir = await globalDir();
  await legacyFile(dir, "app", { codex: early });
  await legacyFile(dir, "other", { codex: late });
  const store = createFileHoldStore(dir);
  const own: HarnessHold = {
    until: "2026-12-01T10:30:00.000Z",
    since: early.since,
    backoffMs: 7_200_000,
  };
  (await store.load()).codex = own;
  await importLegacyHolds(store, await legacyHoldFiles(dir));
  assert.deepEqual((await createFileHoldStore(dir).load()).codex, {
    ...late,
    backoffMs: 7_200_000,
  });
});

test("a failed holds.json write throws and leaves every legacy hold in its file", async () => {
  const dir = await globalDir();
  const app = await legacyFile(dir, "app", { codex: early });
  const other = await legacyFile(dir, "other", { codex: late });
  // The state folder exists and holds.json is missing, so the read succeeds with no holds.
  // The folder is read-only, so the atomic write of holds.json fails.
  await mkdir(join(dir, "state"));
  await chmod(join(dir, "state"), 0o555);
  try {
    const store = createFileHoldStore(dir);
    assert.deepEqual(await store.load(), {}, "the read succeeds");
    await assert.rejects(importLegacyHolds(store, [app, other]), { code: "EACCES" });
    for (const [file, hold] of [
      [app, early],
      [other, late],
    ] as const) {
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")).limits, { codex: hold });
    }
  } finally {
    await chmod(join(dir, "state"), 0o755);
  }
});

test("a failed holds.json read is retried: the same store imports once the file reads (D-092)", async () => {
  const dir = await globalDir();
  const app = await legacyFile(dir, "app", { codex: early });
  const store = createFileHoldStore(dir);
  await store.adopt({ "claude-code": late });
  // A transient read error: holds.json cannot be read for a moment.
  await chmod(holdsPath(dir), 0o000);
  const again = createFileHoldStore(dir);
  try {
    await assert.rejects(importLegacyHolds(again, [app]), { code: "EACCES" });
    assert.deepEqual(JSON.parse(await readFile(app, "utf8")).limits, { codex: early });
  } finally {
    await chmod(holdsPath(dir), 0o644);
  }
  // The same store reads holds.json again: its own hold stays and the legacy one comes in.
  await importLegacyHolds(again, [app]);
  assert.deepEqual(await again.load(), { "claude-code": late, codex: early });
  assert.deepEqual(JSON.parse(await readFile(app, "utf8")).limits, {});
});
