import assert from "node:assert/strict";
import { test } from "node:test";
import { overlapEntries } from "./overlap.ts";

test("the same path overlaps, after repoPath normalization (D-096)", () => {
  assert.deepEqual(overlapEntries(["./packages/daemon/src/a.ts"], ["packages/daemon/src/a.ts"]), [
    "packages/daemon/src/a.ts",
  ]);
  assert.deepEqual(overlapEntries(["src/a.ts", "src/b.ts"], ["src/b.ts", "src/c.ts"]), [
    "src/b.ts",
  ]);
});

test("a folder entry that ends in / holds a path under it (D-096)", () => {
  assert.deepEqual(
    overlapEntries(["packages/daemon/src/"], ["packages/daemon/src/coordinator/loop.ts"]),
    ["packages/daemon/src/"],
  );
  assert.deepEqual(
    overlapEntries(["packages/daemon/src/coordinator/loop.ts"], ["packages/daemon/src/"]),
    ["packages/daemon/src/coordinator/loop.ts"],
  );
});

test("a folder path with no slash still holds a path under it (D-096)", () => {
  assert.deepEqual(
    overlapEntries(["packages/daemon/src"], ["packages/daemon/src/coordinator/loop.ts"]),
    ["packages/daemon/src"],
  );
  assert.deepEqual(
    overlapEntries(["packages/daemon/src/coordinator/loop.ts"], ["packages/daemon/src"]),
    ["packages/daemon/src/coordinator/loop.ts"],
  );
});

test("a glob matches the other entry (D-096)", () => {
  assert.deepEqual(
    overlapEntries(
      ["packages/daemon/src/coordinator/*.ts"],
      ["packages/daemon/src/coordinator/loop.ts"],
    ),
    ["packages/daemon/src/coordinator/*.ts"],
  );
  assert.deepEqual(
    overlapEntries(
      ["packages/daemon/src/coordinator/hold-*.ts"],
      ["packages/daemon/src/coordinator/loop.ts"],
    ),
    [],
    "a glob that does not match shares nothing",
  );
  assert.deepEqual(overlapEntries(["**/loop.ts"], ["packages/daemon/src/coordinator/loop.ts"]), [
    "**/loop.ts",
  ]);
});

test("entries that do not touch share nothing (D-096)", () => {
  assert.deepEqual(
    overlapEntries(
      ["packages/daemon/src/coordinator/loop.ts", "docs/LOOP.md"],
      ["packages/ui/app/src/app.tsx", "docs/decisions/D-096.md"],
    ),
    [],
  );
  assert.deepEqual(
    overlapEntries(["packages/daemon/"], ["packages/daemon-ui/"]),
    [],
    "a folder does not match a sibling whose name starts with its own",
  );
  assert.deepEqual(overlapEntries(["src/a.ts"], []), []);
  assert.deepEqual(overlapEntries([], ["src/a.ts"]), []);
});

test("the result keeps each planned entry once, normalized (D-096)", () => {
  assert.deepEqual(
    overlapEntries(["./src/a.ts", "src/a.ts", "/src/b.ts", "src/"], ["src/a.ts", "src/b.ts"]),
    ["src/a.ts", "src/b.ts", "src/"],
  );
});
