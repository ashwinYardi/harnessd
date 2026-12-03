// The package's test runner bounds every test (QA round on MET-400): a test file whose
// promise never settles used to stall `pnpm test` with no output until the run was torn
// down, and the whole QA round died with it. `--test-timeout` turns that silent stall
// into a named failure, so the suite can never run unbounded again.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const PACKAGE = join(import.meta.dirname, "..");

/** The hanging fixture the runner bound: a test whose promise never settles. */
const HANGING = `import { test } from "node:test";
test("never settles", () => new Promise(() => undefined));
`;

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test("the cli test script bounds every test with --test-timeout", async () => {
  const { readFile } = await import("node:fs/promises");
  const pkg = JSON.parse(await readFile(join(PACKAGE, "package.json"), "utf8"));
  assert.match(
    pkg.scripts.test,
    /node --test --test-timeout=\d+ /,
    "the runner must carry a per-test timeout",
  );
});

test("a test whose promise never settles fails fast instead of stalling the runner", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-test-timeout-"));
  roots.push(root);
  const file = join(root, "hanging.test.ts");
  await writeFile(file, HANGING);
  const started = Date.now();
  // A nested `node --test` runs no file while the outer runner's NODE_TEST_CONTEXT is in
  // the environment, so the probe clears it.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ["--test", "--test-timeout=300", file], {
    encoding: "utf8",
    timeout: 10_000,
    env,
  });
  const ms = Date.now() - started;
  assert.notEqual(res.status, 0, "the hung test must fail the file");
  assert.ok(ms < 5_000, `the runner must stop fast, took ${ms}ms`);
  assert.match(res.stdout, /timed out/i);
});
