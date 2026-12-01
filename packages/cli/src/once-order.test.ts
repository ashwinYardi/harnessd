import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runLoop } from "./loop.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test("--once names the Linear key before it reads the built UI", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-once-"));
  roots.push(root);
  const repo = join(root, "repo");
  const home = join(root, "global");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    join(repo, ".harnessd", "config.toml"),
    'task_source = "linear"\n\n[daemon]\nport = 0\nself_update = false\n',
  );
  // A file where the UI folder would be: its read fails with ENOTDIR, not ENOENT.
  const notAFolder = join(root, "not-a-folder");
  await writeFile(notAFolder, "");
  const out: string[] = [];
  const err: string[] = [];
  const code = await runLoop(["--once"], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    cwd: repo,
    env: { HARNESSD_HOME: home },
    uiDir: join(notAFolder, "ui"),
    checks: async () => [],
  });
  assert.equal(code, 1);
  assert.match(err.join("\n"), /No Linear key is saved and LINEAR_API_KEY is not set/);
  assert.doesNotMatch(err.join("\n"), /could not start the API/);
  assert.deepEqual(out, []);
});

test("a UI read error after the checks is still the API startup error", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-once-"));
  roots.push(root);
  const repo = join(root, "repo");
  const home = join(root, "global");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    join(repo, ".harnessd", "config.toml"),
    '[linear]\nteam_id = "MET"\n\n[daemon]\nport = 0\nself_update = false\n',
  );
  const notAFolder = join(root, "not-a-folder");
  await writeFile(notAFolder, "");
  const out: string[] = [];
  const err: string[] = [];
  const code = await runLoop(["--once"], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    cwd: repo,
    env: { HARNESSD_HOME: home, LINEAR_API_KEY: "k" },
    uiDir: join(notAFolder, "ui"),
    checks: async () => [],
  });
  assert.equal(code, 1);
  assert.match(err.join("\n"), /harnessd run: could not start the API: .*ENOTDIR/);
  assert.deepEqual(out, []);
});
