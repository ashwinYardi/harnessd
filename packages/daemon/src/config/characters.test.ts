import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHARACTERS } from "@harnessd/shared";
import { createApp } from "../app.ts";
import { loadConfig } from "./load.ts";

test("setup startup saves five mixed defaults and a restart leaves the file untouched", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-characters-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repoDir = join(root, "repo");
  const globalDir = join(root, "home", ".harnessd");
  await mkdir(repoDir);
  await mkdir(globalDir, { recursive: true });
  const file = join(globalDir, "config.toml");
  const original =
    'task_source = "linear"\n# Keep these lines\n[agents.backend] # backend\nmodel = "" # default\n\n\n# Keep spacing\n';
  await writeFile(file, original);
  const load = () => loadConfig({ globalDir, workspaceDir: join(repoDir, ".harnessd") });
  let seed = 32;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  async function start(characterRandom: () => number) {
    const env = {};
    const app = await createApp({
      repoDir,
      globalDir,
      config: await load(),
      env,
      status: { repoDir, globalDir, env },
      checks: async () => [],
      log: () => {},
      intervalMs: 30_000,
      permissionMode: "auto",
      uiDir: root,
      characterRandom,
    });
    try {
      assert.equal((await app.prepare()).ready, false);
    } finally {
      app.close();
    }
  }
  const ids = async () => Object.values((await load()).agents).map((a) => a.character);
  await start(random);
  const first = await ids();
  assert.equal(first.length, 5);
  assert.ok(first.every((id) => CHARACTERS.some((preset) => preset.id === id)));
  assert.equal(new Set(first).size, 5);
  for (const look of ["woman", "man"]) {
    assert.ok(
      CHARACTERS.filter((preset) => preset.look === look && first.includes(preset.id)).length >= 2,
    );
  }
  const saved = await readFile(file, "utf8");
  assert.ok(saved.replace(/^character = .*\n/gm, "").includes(original));
  await assert.rejects(stat(join(repoDir, ".harnessd")), { code: "ENOENT" });
  const before = await stat(file);
  await start(() => assert.fail("restart requested another pick"));
  assert.deepEqual(await ids(), first);
  assert.equal((await stat(file)).ino, before.ino);
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
});
