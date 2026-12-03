import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProject } from "../config/project.ts";
import { planProjectLoops } from "./loops.ts";

test("the plan uses the legacy cwd only when there are no Projects", async (t) => {
  const globalDir = await mkdtemp(join(tmpdir(), "harnessd-project-loops-"));
  t.after(() => rm(globalDir, { recursive: true, force: true }));
  const repoDir = join(globalDir, "cwd");
  const lines: string[] = [];
  const options = { globalDir, repoDir, log: (line: string) => lines.push(line) };
  assert.deepEqual(await planProjectLoops(options), [{ name: "cwd", repoDir }]);

  const later = join(globalDir, "later");
  const first = join(globalDir, "first");
  const other = join(globalDir, "other");
  const beta = await createProject({ globalDir, name: "beta", repos: [later] });
  const alpha = await createProject({ globalDir, name: "alpha", repos: [first, other] });

  assert.deepEqual(await planProjectLoops(options), [
    { name: "alpha", repoDir: first, projectDir: alpha.dir },
    { name: "beta", repoDir: later, projectDir: beta.dir },
  ]);
  assert.deepEqual(lines, [`alpha: works in ${first}, other repos not used yet`]);
});
