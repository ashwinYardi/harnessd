import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Some issue Verify commands name `vitest run <files>` even though this repo runs `node --test`.
// The compat bin must run the named files and exit 0, so those commands are not a false failure.
const alias = fileURLToPath(new URL("../../vitest-compat/vitest.mjs", import.meta.url));
const daemon = fileURLToPath(new URL("..", import.meta.url));

test("the vitest alias runs the named node tests and exits 0", () => {
  const run = spawnSync(process.execPath, [alias, "run", "src/coordinator/state.test.ts"], {
    cwd: daemon,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(`${run.stdout}${run.stderr}`, /pendingRequeue is optional/);
});
