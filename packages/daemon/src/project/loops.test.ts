import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProject } from "../config/project.ts";
import { createTeamAliases, planProjectLoops, sharedSourceOwner } from "./loops.ts";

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

test("a running Project owns its shared source, whatever its name (D-087)", () => {
  const key = '["met","test"]';
  // No loop runs: the first Project by name keeps the source.
  assert.equal(sharedSourceOwner("b", key, [{ name: "a", key }]), "a");
  assert.equal(sharedSourceOwner("a", key, [{ name: "b", key }]), undefined);
  // b's loop runs: a, though first by name, waits for it.
  assert.equal(sharedSourceOwner("a", key, [{ name: "b", key, active: true }]), "b");
  // A source with no key (markdown) never collides.
  assert.equal(sharedSourceOwner("a", undefined, [{ name: "b", key, active: true }]), undefined);
});

test("team aliases give a team key and its id one name", () => {
  const aliases = createTeamAliases();
  assert.equal(aliases.canonical("MET"), "met", "an unknown team keeps its own name");
  aliases.learn({ id: "Team-UUID", key: "MET" });
  assert.equal(aliases.canonical(" met "), "team-uuid");
  assert.equal(aliases.canonical("TEAM-UUID"), "team-uuid");
  assert.equal(aliases.canonical("OPS"), "ops");
});
