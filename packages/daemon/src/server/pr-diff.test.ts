import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DEFAULT_SETTINGS, type Issue, type PrDiffView } from "@harnessd/shared";
import { effectiveScope } from "../coordinator/scope-labels.ts";
import { createGhCli, type GitHub } from "../github/client.ts";
import { projectRoutes } from "../project/routes.ts";
import { TaskSourceError } from "../tasks/source.ts";
import { startDaemon } from "./daemon.ts";
import { type PrDiffDeps, type PrDiffLinear, prDiffRoutes } from "./pr-diff.ts";

const FIXTURE = join(import.meta.dirname, "../../test/fixtures/fake-gh-pr-diff.mjs");
const PR_URL = "https://github.test/o/r/pull/7";
const PATCH = `diff --git a/src/added.ts b/src/added.ts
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
  { path: "src/added.ts", additions: 3, deletions: 0, status: "added" },
  { path: "src/old.ts", additions: 0, deletions: 2, status: "removed" },
  { path: "src/new-name.ts", additions: 1, deletions: 1, status: "renamed" },
  { path: "assets/logo.png", additions: 0, deletions: 0, status: "modified" },
];

function viewJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    url: PR_URL,
    state: "OPEN",
    headRefOid: "sha7",
    baseRefName: "main",
    files: FILES,
    ...overrides,
  });
}

function statusJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 7,
    url: PR_URL,
    state: "OPEN",
    headRefOid: "sha7",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    changedFiles: FILES.length,
    files: FILES,
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "test",
        workflowName: "CI",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-12-07T10:00:00Z",
        completedAt: "2026-12-07T10:01:00Z",
      },
    ],
    ...overrides,
  });
}

const LIST = JSON.stringify([
  {
    number: 7,
    title: "MET-2: Serve avatars",
    url: PR_URL,
    headRefName: "met-2-serve-avatars",
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  },
]);

let root = "";
const daemons: Array<{ close(): Promise<void> }> = [];

before(async () => {
  root = await mkdtemp(join(tmpdir(), "harnessd-pr-diff-route-"));
});
after(async () => {
  for (const daemon of daemons) await daemon.close();
  await rm(root, { recursive: true, force: true });
});

interface GhFixture {
  github: GitHub;
  record: string;
  dir: string;
}

async function ghFixture(
  files: Record<string, string>,
  env: Record<string, string> = {},
): Promise<GhFixture> {
  const dir = await mkdtemp(join(root, "gh-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content);
  }
  const bin = join(dir, "gh");
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, {
    mode: 0o755,
  });
  const record = join(dir, "calls.jsonl");
  await writeFile(record, "");
  const github = createGhCli({
    cwd: dir,
    bin,
    env: {
      ...process.env,
      FAKE_GH_PR_DIFF_DIR: dir,
      FAKE_GH_RECORD: record,
      ...env,
    },
  });
  return { github, record, dir };
}

function issue(key: string, title: string, overrides: Partial<Issue> = {}): Issue {
  return {
    id: `id-${key}`,
    key,
    title,
    description: "**Review**: yes\n**QA**: verify",
    priority: 3,
    state: "In Progress",
    labels: [],
    size: "M",
    doneWhen: [],
    url: `https://linear.test/${key}`,
    blockedBy: [],
    ...overrides,
  };
}

function fakeLinear(issues: Record<string, Issue>): PrDiffLinear {
  return {
    async getIssue(key) {
      const found = issues[key];
      if (found === undefined) {
        throw new TaskSourceError("not_found", `Linear issue ${key} not found.`);
      }
      return found;
    },
  };
}

function depsFor(
  github: GitHub,
  linear: PrDiffLinear,
  extra: Partial<PrDiffDeps> = {},
): PrDiffDeps {
  return {
    github: () => github,
    linear: () => linear,
    shipped: () => ({ "id-MET-2": PR_URL }),
    partPosts: () => ({
      review: { sha: "sha7", verdict: "approved" },
      qa: { sha: "sha7", verdict: "approved" },
      queued: { sha: "sha7", qaId: "qa" },
      settling: false,
      sentThreads: [],
    }),
    partScope: async (part) =>
      effectiveScope({
        body: part.description,
        labels: [],
        protectedPaths: [...DEFAULT_SETTINGS.merge.protected_paths],
      }),
    protectedPaths: () => [...DEFAULT_SETTINGS.merge.protected_paths],
    ...extra,
  };
}

async function serve(deps: PrDiffDeps): Promise<string> {
  const daemon = await startDaemon({ routes: prDiffRoutes(deps) });
  daemons.push(daemon);
  return daemon.url;
}

async function getView(url: string, path = "/api/issues/MET-2/pr"): Promise<PrDiffView> {
  const response = await fetch(`${url}${path}`);
  assert.equal(response.status, 200);
  return (await response.json()) as PrDiffView;
}

test("GET /api/issues/:key/pr serves the multi-file diff, checks, verdicts and gate", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const view = await getView(url);

  assert.deepEqual(view.pr, {
    number: 7,
    url: PR_URL,
    state: "OPEN",
    head: "sha7",
    base: "main",
  });
  assert.equal(view.tooLarge, false);
  assert.deepEqual(
    view.files.map((file) => [file.path, file.status, file.additions, file.deletions]),
    [
      ["src/added.ts", "added", 3, 0],
      ["src/old.ts", "removed", 0, 2],
      ["src/new-name.ts", "renamed", 1, 1],
      ["assets/logo.png", "modified", 0, 0],
    ],
  );
  const renamed = view.files[2];
  assert.ok(renamed);
  assert.equal(renamed.oldPath, "src/old-name.ts");
  const binary = view.files[3];
  assert.ok(binary);
  assert.equal(binary.binary, true);
  assert.deepEqual(binary.hunks, []);
  assert.deepEqual(view.files[0]?.hunks[0]?.lines, [
    { kind: "add", oldLine: null, newLine: 1, text: "one" },
    { kind: "add", oldLine: null, newLine: 2, text: "two" },
    { kind: "add", oldLine: null, newLine: 3, text: "three" },
  ]);
  assert.deepEqual(view.checks, [{ name: "CI / test", state: "pass", detail: "SUCCESS" }]);
  assert.deepEqual(view.review, { verdict: "approved", head: "sha7", current: true });
  assert.deepEqual(view.qa, { verdict: "approved", head: "sha7", current: true });
  assert.equal(view.gate.state, "ready");
});

test("a part with no shipped record and no open PR answers pr: null", async () => {
  const { github } = await ghFixture({ "list.json": "[]", "list-all.json": "[]" });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      shipped: () => ({}),
      partPosts: () => ({ settling: false, sentThreads: [] }),
    }),
  );

  const view = await getView(url);

  assert.equal(view.pr, null);
  assert.deepEqual(view.files, []);
  assert.equal(view.tooLarge, false);
  assert.deepEqual(view.checks, []);
  assert.equal(view.review.verdict, "none");
  assert.equal(view.qa.verdict, "none");
  assert.equal(view.gate.state, "waiting_ci");
  assert.match(view.gate.reason, /No PR yet/);
});

test("the open PR on the part branch is the fallback when loop.json has no record", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": LIST,
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear, { shipped: () => ({}) }));

  const view = await getView(url);
  assert.equal(view.pr?.number, 7);
});

test("a merged PR still answers its diff, and the gate reads merged", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson({ state: "MERGED" }),
    "status.json": statusJson({
      state: "MERGED",
      mergeable: "UNKNOWN",
      statusCheckRollup: [],
    }),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const view = await getView(url);

  assert.equal(view.pr?.state, "MERGED");
  assert.equal(view.files.length, 4);
  assert.equal(view.gate.state, "merged");
});

test("a gh read failure answers 502 github_error with one masked line", async () => {
  const { github } = await ghFixture(
    { "view.json": viewJson(), "status.json": statusJson(), "list.json": "[]" },
    { FAKE_GH_PR_DIFF_FAIL: "1" },
  );
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const response = await fetch(`${url}/api/issues/MET-2/pr`);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: string; message: string };
  assert.equal(body.error, "github_error");
  assert.ok(!body.message.includes("\n"), "the message is one line");
  assert.match(body.message, /401|Bad credentials/);
});

test("an unknown part key answers 404", async () => {
  const { github } = await ghFixture({ "list.json": "[]" });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const response = await fetch(`${url}/api/issues/MET-999/pr`);
  assert.equal(response.status, 404);
  const body = (await response.json()) as { error: string };
  assert.equal(body.error, "not_found");
});

test("a diff GitHub refuses as too large answers the file list with tooLarge", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.error": "HTTP 406: the diff is too large to show\n",
    "paged-files.jsonl": `${FILES.map((file) => JSON.stringify(file)).join("\n")}\n`,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const view = await getView(url);

  assert.equal(view.tooLarge, true);
  assert.deepEqual(
    view.files.map((file) => [file.path, file.status, file.additions, file.deletions, file.hunks]),
    [
      ["src/added.ts", "added", 3, 0, []],
      ["src/old.ts", "removed", 0, 2, []],
      ["src/new-name.ts", "renamed", 1, 1, []],
      ["assets/logo.png", "modified", 0, 0, []],
    ],
  );
  assert.equal(view.gate.state, "ready");
});

test("a second read at the same head runs no gh pr diff call", async () => {
  const { github, record } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const first = await getView(url);
  const second = await getView(url);

  assert.deepEqual(second.files, first.files);
  const calls = (await readFile(record, "utf8"))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { argv: string[] });
  assert.equal(calls.filter((call) => call.argv[0] === "pr" && call.argv[1] === "diff").length, 1);
});

test("pending review and QA posts show as posting", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({
        reviewPosting: { head: "sha7" },
        qaPosting: { head: "sha7" },
        settling: false,
        sentThreads: [],
      }),
    }),
  );

  const view = await getView(url);

  assert.deepEqual(view.review, { verdict: "posting", head: "sha7", current: true });
  assert.deepEqual(view.qa, { verdict: "posting", head: "sha7", current: true });
  assert.equal(view.gate.state, "waiting_review");
});

test("review no and QA none show as not required and skip the gate (D-084)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({
    "MET-2": issue("MET-2", "Serve avatars", {
      description: "**Review**: no\n**QA**: none",
    }),
  });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({ settling: false, sentThreads: [] }),
    }),
  );

  const view = await getView(url);

  assert.deepEqual(view.review, { verdict: "not_required", head: null, current: false });
  assert.deepEqual(view.qa, { verdict: "not_required", head: null, current: false });
  assert.equal(view.gate.state, "ready");
});

test("a stale verdict is not current and waits for its new head", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({
        review: { sha: "sha6", verdict: "approved" },
        qa: { sha: "sha6", verdict: "approved" },
        settling: false,
        sentThreads: [],
      }),
    }),
  );

  const view = await getView(url);

  assert.deepEqual(view.review, { verdict: "approved", head: "sha6", current: false });
  assert.deepEqual(view.qa, { verdict: "approved", head: "sha6", current: false });
  assert.equal(view.gate.state, "waiting_review");
});

test("a head that moves between the reads is retried once, then answers pr_changed", async () => {
  const { github } = await ghFixture(
    {
      "view.json": viewJson(),
      "status.json": statusJson(),
      "status-2.json": statusJson({ headRefOid: "sha8" }),
      "diff.patch": PATCH,
      "list.json": "[]",
    },
    { FAKE_GH_PR_DIFF_STATUS_SEQUENCE: "status.json,status-2.json" },
  );
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const response = await fetch(`${url}/api/issues/MET-2/pr`);

  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: string; message: string };
  assert.equal(body.error, "pr_changed");
  assert.match(body.message, /changed while it was being read/);
});

test("a too-large diff reads every file page, so a protected path after 100 is caught", async () => {
  const files = Array.from({ length: 101 }, (_, i) => ({
    path: i === 100 ? ".github/workflows/release.yml" : `src/file-${i}.ts`,
    additions: 1,
    deletions: 0,
    status: "modified",
  }));
  const { github } = await ghFixture({
    "view.json": viewJson({ files: files.slice(0, 100) }),
    "status.json": statusJson({ files: files.slice(0, 100), changedFiles: 101 }),
    "diff.error": "HTTP 406: the diff is too large to show\n",
    "paged-files.jsonl": `${files.map((file) => JSON.stringify(file)).join("\n")}\n`,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const view = await getView(url);

  assert.equal(view.tooLarge, true);
  assert.equal(view.files.length, 101);
  assert.equal(view.files[100]?.path, ".github/workflows/release.yml");
  assert.equal(view.gate.state, "protected");
  assert.deepEqual(view.gate.protectedFiles, [".github/workflows/release.yml"]);
});

test("a too-large diff whose full file list cannot be read is never ready (R3)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.error": "HTTP 406: the diff is too large to show\n",
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const view = await getView(url);

  assert.equal(view.tooLarge, true);
  assert.equal(view.gate.state, "waiting_ci");
  assert.match(view.gate.reason, /full changed-file list/);
});

test("a QA-none queued entry is not QA approval when QA is now required (R1)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({
        review: { sha: "sha7", verdict: "approved" },
        qa: { sha: "sha7", verdict: "approved" },
        queued: { sha: "sha7", qaId: "" },
        settling: false,
        sentThreads: [],
      }),
    }),
  );

  const view = await getView(url);

  assert.equal(view.gate.state, "waiting_qa");
});

test("a needsHuman hold on the queued PR is never ready (R5)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({
        review: { sha: "sha7", verdict: "approved" },
        qa: { sha: "sha7", verdict: "approved" },
        queued: { sha: "sha7", qaId: "qa", needsHuman: "GitHub refused the merge" },
        settling: false,
        sentThreads: [],
      }),
    }),
  );

  const view = await getView(url);

  assert.equal(view.gate.state, "protected");
  assert.match(view.gate.reason, /Needs a human/);
});

test("an incomplete paginated read retries on the next request at the same head (R3)", async () => {
  const { github, dir } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.error": "HTTP 406: the diff is too large to show\n",
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear));

  const first = await getView(url);
  assert.equal(first.tooLarge, true);
  assert.equal(first.gate.state, "waiting_ci");

  await writeFile(
    join(dir, "paged-files.jsonl"),
    `${FILES.map((file) => JSON.stringify(file)).join("\n")}\n`,
  );
  const second = await getView(url);
  assert.equal(second.tooLarge, true);
  assert.equal(second.files.length, FILES.length);
  assert.equal(second.gate.state, "ready");
});

test("review no on the plan never beats review:yes on the parent (R4)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({
    "MET-2": issue("MET-2", "Serve avatars", {
      description: "**Review**: no\n**QA**: none",
    }),
  });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({
        settling: false,
        sentThreads: [],
      }),
      partScope: async (part) =>
        effectiveScope({
          body: part.description,
          labels: ["review:yes"],
          protectedPaths: [...DEFAULT_SETTINGS.merge.protected_paths],
        }),
    }),
  );

  const view = await getView(url);

  assert.equal(view.review.verdict, "none");
  assert.equal(view.gate.state, "waiting_review");
});

test("a scope that cannot be read is never ready (R4)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      partScope: async () => undefined,
    }),
  );

  const view = await getView(url);

  assert.equal(view.gate.state, "waiting_review");
  assert.match(view.gate.reason, /scope is unknown/);
});

test("an approval still settling is not ready (R5)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      partPosts: () => ({
        review: { sha: "sha7", verdict: "approved" },
        qa: { sha: "sha7", verdict: "approved" },
        queued: { sha: "sha7", qaId: "qa" },
        settling: true,
        sentThreads: [],
      }),
    }),
  );

  const view = await getView(url);

  assert.equal(view.gate.state, "waiting_qa");
  assert.match(view.gate.reason, /settling/);
});

test("an unsent review thread holds the gate (R5)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const openReviewThreads = async () => [
    { id: "t1", path: "src/a.ts", body: "Handle the empty list." },
  ];
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      github: () => Object.assign(github, { openReviewThreads }),
    }),
  );

  const view = await getView(url);

  assert.equal(view.gate.state, "waiting_review");
  assert.match(view.gate.reason, /review thread/);
});

test("a merged part keeps its PR after the shipped record is gone (R6)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson({ state: "MERGED" }),
    "status.json": statusJson({ state: "MERGED", mergeable: "UNKNOWN", statusCheckRollup: [] }),
    "diff.patch": PATCH,
    "list.json": "[]",
    "list-all.json": LIST,
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear, { shipped: () => ({}) }));

  const view = await getView(url);

  assert.equal(view.pr?.number, 7);
  assert.equal(view.pr?.state, "MERGED");
  assert.equal(view.files.length, 4);
  assert.equal(view.gate.state, "merged");
});

test("a gh error masks an env secret with no known token prefix (R9)", async () => {
  const secret = "supersecretvalue";
  const { github } = await ghFixture(
    {
      "view.json": viewJson(),
      "status.json": statusJson(),
      "list.json": "[]",
      "fail.error": `HTTP 401: token ${secret} rejected\n`,
    },
    { FAKE_GH_PR_DIFF_FAIL: "1", CUSTOM_TOKEN: secret },
  );
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(
    depsFor(github, linear, {
      env: { CUSTOM_TOKEN: secret },
    }),
  );

  const response = await fetch(`${url}/api/issues/MET-2/pr`);

  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: string; message: string };
  assert.equal(body.error, "github_error");
  assert.ok(!body.message.includes(secret), body.message);
  assert.match(body.message, /\*\*\*/);
});

test("masking runs before whitespace is collapsed, so a spaced secret is hidden (R2)", async () => {
  const secret = "super  secret\tvalue";
  const { github } = await ghFixture(
    {
      "view.json": viewJson(),
      "status.json": statusJson(),
      "list.json": "[]",
      "fail.error": `HTTP 401: token ${secret} rejected\n`,
    },
    { FAKE_GH_PR_DIFF_FAIL: "1", CUSTOM_TOKEN: secret },
  );
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear, { env: { CUSTOM_TOKEN: secret } }));

  const response = await fetch(`${url}/api/issues/MET-2/pr`);

  assert.equal(response.status, 502);
  const body = (await response.json()) as { message: string };
  assert.ok(!body.message.includes("super"), body.message);
  assert.ok(!body.message.includes("secret"), body.message);
  assert.match(body.message, /\*\*\*/);
});

test("a secondary Project's read uses its own unit, never the primary's (R1)", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const secondary = depsFor(github, linear);
  const primary = depsFor(github, linear, {
    github: () => undefined,
    linear: () => undefined,
    shipped: () => ({}),
  });
  const routes = projectRoutes({
    templates: prDiffRoutes(primary),
    projects: () => [
      { name: "alpha", routes: prDiffRoutes(primary) },
      { name: "beta", routes: prDiffRoutes(secondary) },
    ],
    legacy: () => undefined,
    list: () => [],
  });
  const daemon = await startDaemon({ routes });
  daemons.push(daemon);

  const view = await getView(daemon.url, "/api/projects/beta/issues/MET-2/pr");
  assert.equal(view.pr?.number, 7);

  const primaryResponse = await fetch(`${daemon.url}/api/projects/alpha/issues/MET-2/pr`);
  assert.equal(primaryResponse.status, 409, "the primary unit stays in setup");
});

test("the Project form serves the same read", async () => {
  const { github } = await ghFixture({
    "view.json": viewJson(),
    "status.json": statusJson(),
    "diff.patch": PATCH,
    "list.json": "[]",
  });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const deps = depsFor(github, linear);
  const routes = projectRoutes({
    templates: prDiffRoutes(deps),
    projects: () => [{ name: "alpha", routes: prDiffRoutes(deps) }],
    legacy: () => undefined,
    list: () => [],
  });
  const daemon = await startDaemon({ routes });
  daemons.push(daemon);

  const view = await getView(daemon.url, "/api/projects/alpha/issues/MET-2/pr");
  assert.equal(view.pr?.number, 7);
});
