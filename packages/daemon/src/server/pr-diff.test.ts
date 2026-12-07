import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DEFAULT_SETTINGS, type Issue, type PrDiffView } from "@harnessd/shared";
import type {
  MergePartResult,
  OwnerFindingInput,
  OwnerFindingResult,
} from "../coordinator/loop.ts";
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
  return { github, record };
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
  const { github } = await ghFixture({ "list.json": "[]" });
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const url = await serve(depsFor(github, linear, { shipped: () => ({}), partPosts: () => ({}) }));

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
      partPosts: () => ({}),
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
      }),
    }),
  );

  const view = await getView(url);

  assert.deepEqual(view.review, { verdict: "approved", head: "sha6", current: false });
  assert.deepEqual(view.qa, { verdict: "approved", head: "sha6", current: false });
  assert.equal(view.gate.state, "waiting_review");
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

// --- owner line comments and the gated merge (MET-473) ----------------------

const LIST_PR = JSON.stringify([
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

interface WriteCalls {
  owner: OwnerFindingInput[];
  merge: Array<{ key: string; head: string }>;
}

function fakeWriteLoop(
  calls: WriteCalls,
  result: MergePartResult = { kind: "merged", number: 7, url: PR_URL, head: "sha7" },
): {
  ownerFinding(input: OwnerFindingInput): Promise<OwnerFindingResult>;
  mergePart(input: { key: string; head: string }): Promise<MergePartResult>;
} {
  return {
    async ownerFinding(input) {
      calls.owner.push(input);
      return {
        finding: {
          id: "O1",
          path: input.path,
          line: input.line,
          body: input.body,
          head: input.head,
          commentId: input.commentId,
        },
        sentBack: false,
      };
    },
    async mergePart(input) {
      calls.merge.push(input);
      return result;
    },
  };
}

async function commentWorld(calls: WriteCalls, fail = false) {
  const { github, record } = await ghFixture(
    {
      "view.json": viewJson(),
      "status.json": statusJson(),
      "diff.patch": PATCH,
      "list.json": LIST_PR,
    },
    fail ? { FAKE_GH_PR_DIFF_FAIL: "1" } : {},
  );
  const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
  const loop = fakeWriteLoop(calls);
  const url = await serve(depsFor(github, linear, { loop: () => loop, env: {} }));
  return { url, record };
}

function postJson(url: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const COMMENT = {
  head: "sha7",
  path: "src/added.ts",
  line: 2,
  side: "RIGHT",
  body: "Rename this.",
  idempotencyKey: "comment-key-1",
};

test("POST /api/issues/:key/pr/comments posts one PR review comment (MET-473)", async () => {
  const calls: WriteCalls = { owner: [], merge: [] };
  const { url, record } = await commentWorld(calls);
  const response = await postJson(url, "/api/issues/MET-2/pr/comments", COMMENT);
  assert.equal(response.status, 200);
  const answer = (await response.json()) as {
    comment: { id: number; url: string };
    finding: { id: string };
    sentBack: boolean;
  };
  assert.deepEqual(answer.comment, { id: 99, url: `${PR_URL}#discussion_r99` });
  assert.equal(answer.finding.id, "O1");
  assert.equal(answer.sentBack, false);
  assert.equal(calls.owner[0]?.key, "MET-2");
  assert.equal(calls.owner[0]?.partId, "id-MET-2");
  assert.equal(calls.owner[0]?.commentId, "99");
  const argv = (await readFile(record, "utf8"))
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
  assert.deepEqual(
    argv.find((args) => args[0] === "api" && args[1]?.endsWith("/comments")),
    [
      "api",
      "repos/{owner}/{repo}/pulls/7/comments",
      "-f",
      "commit_id=sha7",
      "-f",
      "path=src/added.ts",
      "-F",
      "line=2",
      "-f",
      "side=RIGHT",
      "-f",
      "body=Rename this.",
    ],
  );
});

test("a stale head is 409 stale_head and posts nothing (MET-473)", async () => {
  const calls: WriteCalls = { owner: [], merge: [] };
  const { url } = await commentWorld(calls);
  const response = await postJson(url, "/api/issues/MET-2/pr/comments", {
    ...COMMENT,
    head: "sha6",
  });
  assert.equal(response.status, 409);
  assert.equal(((await response.json()) as { error: string }).error, "stale_head");
  assert.equal(calls.owner.length, 0);
});

test("a closed or merged PR is 409 pr_closed (MET-473)", async () => {
  for (const state of ["CLOSED", "MERGED"]) {
    const calls: WriteCalls = { owner: [], merge: [] };
    const { github } = await ghFixture({
      "view.json": viewJson({ state }),
      "status.json": statusJson({ state }),
      "diff.patch": PATCH,
      "list.json": LIST_PR,
    });
    const linear = fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") });
    const url = await serve(depsFor(github, linear, { loop: () => fakeWriteLoop(calls) }));
    const response = await postJson(url, "/api/issues/MET-2/pr/comments", COMMENT);
    assert.equal(response.status, 409, state);
    assert.equal(((await response.json()) as { error: string }).error, "pr_closed");
    assert.equal(calls.owner.length, 0);
  }
});

test("a line outside a diff hunk is 400 invalid_body (MET-473)", async () => {
  const calls: WriteCalls = { owner: [], merge: [] };
  const { url } = await commentWorld(calls);
  for (const bad of [
    { path: "src/added.ts", line: 9, side: "RIGHT" },
    { path: "src/old.ts", line: 3, side: "LEFT" },
    { path: "src/new-name.ts", line: 3, side: "RIGHT" },
  ]) {
    const response = await postJson(url, "/api/issues/MET-2/pr/comments", {
      ...COMMENT,
      ...bad,
    });
    assert.equal(response.status, 400, JSON.stringify(bad));
    const body = (await response.json()) as { error: string; fields: Record<string, string> };
    assert.equal(body.error, "invalid_body");
    assert.match(body.fields.line ?? "", /not inside a diff hunk/);
  }
  assert.equal(calls.owner.length, 0);
});

test("the same key replays the saved answer; a changed body conflicts (MET-473)", async () => {
  const calls: WriteCalls = { owner: [], merge: [] };
  const { url, record } = await commentWorld(calls);
  const first = await postJson(url, "/api/issues/MET-2/pr/comments", COMMENT);
  const firstBody = await first.json();
  const replay = await postJson(url, "/api/issues/MET-2/pr/comments", COMMENT);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), firstBody);
  assert.equal(calls.owner.length, 1, "a replay saves nothing again");
  assert.equal(
    (await readFile(record, "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line.includes("/comments")).length,
    1,
    "a replay makes no second gh api comment call",
  );

  const conflict = await postJson(url, "/api/issues/MET-2/pr/comments", {
    ...COMMENT,
    body: "A different comment.",
  });
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as { error: string }).error, "idempotency_conflict");
  assert.equal(calls.owner.length, 1);
});

test("a gh failure is 502 github_error on one masked line (MET-473)", async () => {
  const calls: WriteCalls = { owner: [], merge: [] };
  const { url } = await commentWorld(calls, true);
  const response = await postJson(url, "/api/issues/MET-2/pr/comments", COMMENT);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: string; message: string };
  assert.equal(body.error, "github_error");
  assert.equal(body.message.includes("\n"), false);
});

test("POST /api/issues/:key/pr/merge maps gate_closed, stale_head, busy and not_found (MET-473)", async () => {
  const cases: Array<{ result: MergePartResult; status: number; code: string }> = [
    {
      result: { kind: "gate_closed", reason: "Waiting for CI: test." },
      status: 409,
      code: "gate_closed",
    },
    { result: { kind: "stale_head" }, status: 409, code: "stale_head" },
    { result: { kind: "busy" }, status: 409, code: "busy" },
    { result: { kind: "no_pr" }, status: 404, code: "not_found" },
  ];
  for (const item of cases) {
    const calls: WriteCalls = { owner: [], merge: [] };
    const loop = fakeWriteLoop(calls, item.result);
    const url = await serve(
      depsFor({} as GitHub, fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") }), {
        loop: () => loop,
      }),
    );
    const response = await postJson(url, "/api/issues/MET-2/pr/merge", {
      head: "sha7",
      idempotencyKey: "merge-key-1",
    });
    assert.equal(response.status, item.status, JSON.stringify(item.result));
    const body = (await response.json()) as { error: string; message: string };
    assert.equal(body.error, item.code);
    if (item.result.kind === "gate_closed") assert.equal(body.message, item.result.reason);
  }
});

test("a ready merge runs through the loop's own merge path (MET-473)", async () => {
  const calls: WriteCalls = { owner: [], merge: [] };
  const url = await serve(
    depsFor({} as GitHub, fakeLinear({ "MET-2": issue("MET-2", "Serve avatars") }), {
      loop: () => fakeWriteLoop(calls),
    }),
  );
  const body = { head: "sha7", idempotencyKey: "merge-key-2" };
  const response = await postJson(url, "/api/issues/MET-2/pr/merge", body);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    merged: true,
    pr: { number: 7, url: PR_URL },
    head: "sha7",
  });
  assert.deepEqual(calls.merge, [{ key: "MET-2", head: "sha7" }]);
  const replay = await postJson(url, "/api/issues/MET-2/pr/merge", body);
  assert.equal(replay.status, 200);
  assert.equal(calls.merge.length, 1, "a replay merges nothing again");
});
