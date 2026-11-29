import assert from "node:assert/strict";
import { test } from "node:test";
import { briefFiles, outOfScope, scopeNote, scopeReasons, unexplained } from "./scope.ts";

const BODY = [
  "harnessd part: backend",
  "",
  "**Goal**",
  "Cap the queue.",
  "",
  "**Files**",
  "- packages/daemon/src/coordinator/metrics.ts",
  "- `packages/daemon/src/coordinator/metrics.test.ts`",
  "- docs/",
  "",
  "**Steps**",
  "1. Cap it.",
].join("\n");

test("briefFiles reads the Files list of a part body (MET-289)", () => {
  assert.deepEqual(briefFiles(BODY), [
    "packages/daemon/src/coordinator/metrics.ts",
    "packages/daemon/src/coordinator/metrics.test.ts",
    "docs/",
  ]);
  assert.deepEqual(briefFiles("no brief here"), []);
});

test("outOfScope names the edited files the Files list leaves out (MET-289)", () => {
  const allowed = briefFiles(BODY);
  assert.deepEqual(
    outOfScope(
      [
        "packages/daemon/src/coordinator/metrics.ts",
        "docs/LOOP.md",
        "biome.json",
        "packages/cli/src/pack.test.ts",
      ],
      allowed,
    ),
    ["biome.json", "packages/cli/src/pack.test.ts"],
  );
  assert.deepEqual(outOfScope(["biome.json"], []), [], "a body with no Files list flags nothing");
});

test("a Scope line in the builder's report explains the file it names (MET-289)", () => {
  const report =
    "Capped the queue.\n\nScope: biome.json: the fixture dir needs an ignore.\n- **Scope**: docs/index.md lists the page";
  assert.deepEqual(scopeReasons(report), [
    "biome.json: the fixture dir needs an ignore.",
    "docs/index.md lists the page",
  ]);
  assert.deepEqual(
    unexplained(["biome.json", "docs/index.md", "packages/cli/src/pack.test.ts"], report),
    ["packages/cli/src/pack.test.ts"],
  );
  assert.deepEqual(unexplained(["biome.json"], "Capped the queue. Tests pass."), ["biome.json"]);
  assert.deepEqual(scopeReasons(undefined), []);
});

test("scopeNote names each flagged file for the PR and the reviewer (MET-289)", () => {
  const note = scopeNote(["biome.json", "packages/cli/src/pack.test.ts"]);
  assert.match(note, /^\*\*Scope check\*\* \(MET-289\)/);
  assert.match(note, /- `biome\.json`\n- `packages\/cli\/src\/pack\.test\.ts`/);
  assert.match(note, /no reason/);
});
