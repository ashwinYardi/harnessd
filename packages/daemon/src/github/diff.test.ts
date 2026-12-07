import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createGhCli } from "./client.ts";
import { diffFilesFromList, isDiffTooLarge, parseDiff } from "./diff.ts";

const DIFF = `diff --git a/src/added.ts b/src/added.ts
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/src/added.ts
@@ -0,0 +1,3 @@
+one
+two
+three
diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 2222222..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-old one
-old two
diff --git a/src/old-name.ts b/src/new-name.ts
similarity index 80%
rename from src/old-name.ts
rename to src/new-name.ts
index 3333333..4444444 100644
--- a/src/old-name.ts
+++ b/src/new-name.ts
@@ -1,2 +1,2 @@
 same
-old
+new
diff --git a/assets/logo.png b/assets/logo.png
index 5555555..6666666 100644
Binary files a/assets/logo.png and b/assets/logo.png differ
`;

const FILES = [
  { path: "src/added.ts", additions: 3, deletions: 0, status: "added" as const },
  { path: "src/old.ts", additions: 0, deletions: 2, status: "removed" as const },
  {
    path: "src/new-name.ts",
    additions: 1,
    deletions: 1,
    status: "renamed" as const,
  },
  { path: "assets/logo.png", additions: 0, deletions: 0, status: "modified" as const },
];

let dir = "";

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "harnessd-pr-diff-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the parser reads files, hunks and old/new line numbers from a multi-file diff", () => {
  const files = parseDiff(DIFF, FILES);
  assert.equal(files.length, 4);

  const added = files[0];
  assert.ok(added);
  assert.equal(added.path, "src/added.ts");
  assert.equal(added.status, "added");
  assert.equal(added.additions, 3);
  assert.equal(added.deletions, 0);
  assert.equal(added.binary, false);
  assert.equal(added.hunks.length, 1);
  assert.deepEqual(added.hunks[0]?.lines, [
    { kind: "add", oldLine: null, newLine: 1, text: "one" },
    { kind: "add", oldLine: null, newLine: 2, text: "two" },
    { kind: "add", oldLine: null, newLine: 3, text: "three" },
  ]);

  const removed = files[1];
  assert.ok(removed);
  assert.equal(removed.status, "removed");
  assert.equal(removed.additions, 0);
  assert.equal(removed.deletions, 2);
  assert.deepEqual(removed.hunks[0]?.lines, [
    { kind: "del", oldLine: 1, newLine: null, text: "old one" },
    { kind: "del", oldLine: 2, newLine: null, text: "old two" },
  ]);

  const renamed = files[2];
  assert.ok(renamed);
  assert.equal(renamed.status, "renamed");
  assert.equal(renamed.oldPath, "src/old-name.ts");
  assert.equal(renamed.additions, 1);
  assert.equal(renamed.deletions, 1);
  assert.deepEqual(renamed.hunks[0]?.lines, [
    { kind: "ctx", oldLine: 1, newLine: 1, text: "same" },
    { kind: "del", oldLine: 2, newLine: null, text: "old" },
    { kind: "add", oldLine: null, newLine: 2, text: "new" },
  ]);

  const binary = files[3];
  assert.ok(binary);
  assert.equal(binary.path, "assets/logo.png");
  assert.equal(binary.binary, true);
  assert.deepEqual(binary.hunks, []);
});

test("without GitHub's file list, the parser counts the diff's own lines", () => {
  const files = parseDiff(DIFF);
  assert.deepEqual(
    files.map((file) => [file.path, file.status, file.additions, file.deletions]),
    [
      ["src/added.ts", "added", 3, 0],
      ["src/old.ts", "removed", 0, 2],
      ["src/new-name.ts", "renamed", 1, 1],
      ["assets/logo.png", "modified", 0, 0],
    ],
  );
});

test("a file GitHub lists but the diff omits keeps its counts and no hunks", () => {
  const files = parseDiff("", FILES);
  assert.equal(files.length, 4);
  assert.deepEqual(
    files.map((file) => [file.path, file.status, file.additions, file.deletions, file.hunks]),
    [
      ["src/added.ts", "added", 3, 0, []],
      ["src/old.ts", "removed", 0, 2, []],
      ["src/new-name.ts", "renamed", 1, 1, []],
      ["assets/logo.png", "modified", 0, 0, []],
    ],
  );
});

test("a one-line replacement honours the hunk counts and adds no empty line 2 (R7)", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old
+new
`;
  const [file] = parseDiff(diff);
  assert.ok(file);
  assert.deepEqual(file.hunks[0]?.lines, [
    { kind: "del", oldLine: 1, newLine: null, text: "old" },
    { kind: "add", oldLine: null, newLine: 1, text: "new" },
  ]);
});

test("a quoted binary filename decodes its octal UTF-8 path and stays one entry (R8)", () => {
  const diff = `diff --git "a/caf\\303\\251.png" "b/caf\\303\\251.png"
index 1111111..2222222 100644
Binary files "a/caf\\303\\251.png" and "b/caf\\303\\251.png" differ
`;
  const files = parseDiff(diff, [{ path: "café.png", additions: 0, deletions: 0 }]);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.path, "café.png");
  assert.equal(files[0]?.binary, true);
});

test("a refused diff is recognised as too large and keeps the file list", () => {
  assert.equal(
    isDiffTooLarge("gh pr diff exited with code 1: HTTP 406: the diff is too large to show"),
    true,
  );
  assert.equal(isDiffTooLarge("gh pr diff exited with code 1: bad credentials"), false);
  assert.deepEqual(diffFilesFromList(FILES), parseDiff("", FILES));
});

test("the client reads the diff view's own PR fields through gh", async () => {
  const bin = join(dir, "gh");
  await writeFile(
    bin,
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "../../test/fixtures/fake-gh-pr-diff.mjs")}" "$@"\n`,
    {
      mode: 0o755,
    },
  );
  await writeFile(
    join(dir, "view.json"),
    JSON.stringify({
      url: "https://github.test/o/r/pull/7",
      state: "OPEN",
      headRefOid: "sha7",
      baseRefName: "main",
      files: FILES,
    }),
  );
  const record = join(dir, "calls.jsonl");
  await writeFile(record, "");
  const gh = createGhCli({
    cwd: dir,
    bin,
    env: { ...process.env, FAKE_GH_PR_DIFF_DIR: dir, FAKE_GH_RECORD: record },
  });
  assert.ok(gh.prView, "the real client implements prView");
  const view = await gh.prView(7);
  assert.deepEqual(view, {
    number: 7,
    url: "https://github.test/o/r/pull/7",
    state: "OPEN",
    headRefOid: "sha7",
    baseRefName: "main",
    files: FILES,
  });
  const [call] = (await readFile(record, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { argv: string[] });
  assert.deepEqual(call?.argv, [
    "pr",
    "view",
    "7",
    "--json",
    "files,headRefOid,state,baseRefName,url",
  ]);
});
