import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { CreatePrInput, GitHub, PullRequest } from "../github/client.ts";
import { createGitWorktrees } from "../worktrees/index.ts";
import {
  evidenceSection,
  MAX_COMMIT_BODY,
  missingEvidence,
  prBody,
  selfReviewSection,
  shipPart,
  shipTitle,
} from "./ship.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function remoteGit(remote: string, ...args: string[]): string {
  return execFileSync("git", ["--git-dir", remote, ...args], { encoding: "utf8" }).trim();
}

function fakeGithub(open?: PullRequest) {
  const created: CreatePrInput[] = [];
  const comments: Array<{ number: number; body: string }> = [];
  const github: GitHub = {
    async defaultBranch() {
      return "main";
    },
    async findPrByHead(branch) {
      return open?.headRefName === branch ? open : undefined;
    },
    async findPrForIssue(key) {
      return open?.title.startsWith(`${key}:`) ? open : undefined;
    },
    async createPr(input) {
      created.push(input);
      return "https://github.test/o/r/pull/99";
    },
    prFiles: () => Promise.reject(new Error("ship never reads files")),
    prDiff: () => Promise.reject(new Error("ship never reads the diff")),
    postReview: () => Promise.reject(new Error("ship never reviews")),
    prStatus: () => Promise.reject(new Error("ship never reads the status")),
    mergePr: () => Promise.reject(new Error("ship never merges")),
    addLabel: () => Promise.reject(new Error("ship never labels")),
    async commentPr(number, body) {
      comments.push({ number, body });
    },
  };
  return { github, created, comments };
}

/** A repo with a bare origin, the branch checked out in a worktree, and a git identity. */
async function repo() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-ship-"));
  roots.push(root);
  const remote = join(root, "remote.git");
  const dir = join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, "config", "user.name", "Test Owner");
  git(dir, "config", "user.email", "owner@example.test");
  await writeFile(join(dir, "README.md"), "hi\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  const worktrees = createGitWorktrees({ repoDir: dir, root: join(root, "worktrees") });
  const worktree = await worktrees.create({ issueKey: "MET-41", title: "Ship it" });
  return { root, dir, remote, worktree };
}

function excludesEnv(file: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: file,
  };
}

test("shipPart commits the worktree, pushes the branch and opens a PR as the daemon", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    issueUrl: "https://linear.test/MET-41",
    finalText: "Add the ship step.\n\nChecked with pnpm test.",
    github,
  });

  assert.deepEqual(result, {
    ok: true,
    committed: true,
    prUrl: "https://github.test/o/r/pull/99",
    created: true,
    changedFiles: ["ship.ts"],
  });
  const local = git(r.worktree.path, "rev-parse", "HEAD");
  assert.equal(remoteGit(r.remote, "rev-parse", `refs/heads/${r.worktree.branch}`), local);
  assert.equal(git(r.worktree.path, "log", "-1", "--format=%s"), "MET-41: Ship it");
  assert.match(git(r.worktree.path, "log", "-1", "--format=%b"), /Add the ship step\./);
  assert.equal(git(r.worktree.path, "log", "-1", "--format=%an"), "Test Owner");
  assert.deepEqual(created, [
    {
      base: "main",
      head: r.worktree.branch,
      title: "MET-41: Ship it",
      body: "Add the ship step.\n\nChecked with pnpm test.\n\nIssue: https://linear.test/MET-41",
    },
  ]);
});

test("a part title with a parent key prefix gives a commit and PR title with one key", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-124",
    title: "MET-123: cut token spend per parent",
    github,
  });

  assert.equal(result.ok, true);
  const subject = "MET-124: cut token spend per parent";
  assert.equal(git(r.worktree.path, "log", "-1", "--format=%s"), subject);
  assert.equal(created[0]?.title, subject, "the PR names only the part key");
  assert.deepEqual(created[0]?.title.match(/MET-\d+/g), ["MET-124"]);
});

test("a markdown T- key gives a t-12 branch and a `T-12: <title>` PR title (MET-392)", async () => {
  const r = await repo();
  const worktrees = createGitWorktrees({ repoDir: r.dir, root: join(r.root, "md-worktrees") });
  const worktree = await worktrees.create({ issueKey: "T-12", title: "Add the thing" });
  assert.match(worktree.branch, /^t-12-/);
  const { github, created } = fakeGithub();
  await writeFile(join(worktree.path, "thing.ts"), "export const thing = true;\n");

  const result = await shipPart({
    worktree: worktree.path,
    branch: worktree.branch,
    issueKey: "T-12",
    title: "T-12: Add the thing",
    issueUrl: ".harnessd/tasks/T-12.md",
    github,
  });

  assert.equal(result.ok, true);
  assert.equal(git(worktree.path, "log", "-1", "--format=%s"), "T-12: Add the thing");
  assert.equal(created[0]?.title, "T-12: Add the thing", "the leading T-12: copy is cut");
  assert.equal(created[0]?.head, worktree.branch);
  assert.equal(shipTitle("T-12", "[T-3] Add the thing"), "T-12: Add the thing");
});

test("shipTitle cuts leading key prefixes only, and never adds a second key", () => {
  assert.equal(shipTitle("MET-124", "MET-123: cut spend"), "MET-124: cut spend");
  assert.equal(shipTitle("MET-124", "[MET-123] cut spend"), "MET-124: cut spend");
  assert.equal(shipTitle("MET-124", "MET-123 cut spend"), "MET-124: cut spend");
  assert.equal(shipTitle("MET-124", "MET-123: MET-120: cut spend"), "MET-124: cut spend");
  assert.equal(shipTitle("MET-124", "MET-123"), "MET-124", "a title that is only a key");
  assert.equal(
    shipTitle("MET-124", "Cut MET-123 from the title"),
    "MET-124: Cut MET-123 from the title",
  );
  assert.equal(shipTitle("MET-124", "UTF-8 support"), "MET-124: UTF-8 support");
  assert.equal(shipTitle("MET-124", "OTHER-9: work"), "MET-124: OTHER-9: work");
});

test("a run with no changes fails as no changes and pushes nothing", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    github,
  });

  assert.deepEqual(result, { ok: false, error: "no changes" });
  assert.deepEqual(created, []);
  assert.throws(
    () => remoteGit(r.remote, "rev-parse", "--verify", `refs/heads/${r.worktree.branch}`),
    /fatal/,
  );
});

test("a rejected push fails with push failed and never forces", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  const hook = join(r.remote, "hooks", "pre-receive");
  await mkdir(join(r.remote, "hooks"), { recursive: true });
  await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    github,
  });

  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.error, /^push failed: /);
  assert.deepEqual(created, []);
  assert.equal(git(r.worktree.path, "log", "-1", "--format=%s"), "MET-41: Ship it");
});

test("the push updates an open PR on the run branch even after its PR title changes", async () => {
  const r = await repo();
  const open: PullRequest = {
    number: 7,
    title: "Ship it",
    url: "https://github.test/o/r/pull/7",
    headRefName: r.worktree.branch,
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  };
  const { github, created } = fakeGithub(open);
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    github,
  });

  assert.deepEqual(result, {
    ok: true,
    committed: true,
    prUrl: "https://github.test/o/r/pull/7",
    created: false,
    changedFiles: ["ship.ts"],
  });
  assert.deepEqual(created, []);
  assert.equal(
    remoteGit(r.remote, "rev-parse", `refs/heads/${r.worktree.branch}`),
    git(r.worktree.path, "rev-parse", "HEAD"),
  );
});

test("an open PR for the issue on a different branch blocks a second PR", async () => {
  const r = await repo();
  const { github, created } = fakeGithub({
    number: 7,
    title: "MET-41: Old title",
    url: "https://github.test/o/r/pull/7",
    headRefName: "met-41-old-title",
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  });
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    github,
  });

  assert.deepEqual(result, {
    ok: false,
    error: `the open PR for MET-41 is on branch met-41-old-title, not ${r.worktree.branch}`,
  });
  assert.deepEqual(created, []);
});

test("the run's excludes file keeps a synced file out of the commit", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "AGENTS.md"), "# generated by sync\n");
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");
  const excludes = join(r.root, "run.gitignore");
  await writeFile(excludes, "/AGENTS.md\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    env: excludesEnv(excludes),
    github,
  });

  assert.equal(result.ok, true);
  const tree = remoteGit(r.remote, "ls-tree", "-r", "--name-only", r.worktree.branch);
  assert.match(tree, /ship\.ts/);
  assert.doesNotMatch(tree, /AGENTS\.md/);
  assert.equal(created.length, 1);
});

test("prBody has the final text and one issue line", () => {
  assert.equal(
    prBody("Summary\n\nHow: pnpm test", "https://linear.test/MET-41"),
    "Summary\n\nHow: pnpm test\n\nIssue: https://linear.test/MET-41",
  );
  assert.equal(
    prBody(undefined, "https://linear.test/MET-41"),
    "Issue: https://linear.test/MET-41",
  );
  assert.equal(prBody("  ", undefined), "");
  assert.equal(MAX_COMMIT_BODY, 2_000);
});

test("an edit outside the Files list with no reason goes into the commit and the PR body (MET-289)", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");
  await writeFile(join(r.worktree.path, "biome.json"), "{}\n");
  // An agent commit counts too: the check compares the branch with base.
  await mkdir(join(r.worktree.path, "packages"), { recursive: true });
  await writeFile(join(r.worktree.path, "packages", "pack.test.ts"), "// hidden\n");
  git(r.worktree.path, "add", "packages");
  git(r.worktree.path, "commit", "-q", "-m", "agent commit");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Add the ship step.",
    allowedFiles: ["ship.ts"],
    github,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.outOfScope, {
    files: ["biome.json", "packages/pack.test.ts"],
    unexplained: ["biome.json", "packages/pack.test.ts"],
  });
  const body = created[0]?.body ?? "";
  assert.match(body, /^Add the ship step\.\n\n\*\*Scope check\*\* \(MET-289\)/);
  assert.match(body, /- `biome\.json`\n- `packages\/pack\.test\.ts`/);
  assert.match(git(r.worktree.path, "log", "-1", "--format=%b"), /\*\*Scope check\*\*/);
});

test("an edit outside the Files list with a Scope reason is not flagged in the PR (MET-289)", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");
  await writeFile(join(r.worktree.path, "biome.json"), "{}\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Add the ship step.\n\nScope: biome.json: the new folder needs a lint ignore.",
    allowedFiles: ["ship.ts"],
    github,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.outOfScope, { files: ["biome.json"], unexplained: [] });
  assert.doesNotMatch(created[0]?.body ?? "", /Scope check/);
});

test("the scope check diffs from the branch point, so a later main commit is not flagged (MET-289)", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  // main moves on after the branch point.
  await writeFile(join(r.dir, "later.ts"), "export const later = true;\n");
  git(r.dir, "add", "later.ts");
  git(r.dir, "commit", "-q", "-m", "later on main");
  git(r.dir, "push", "-q", "origin", "main");
  git(r.worktree.path, "fetch", "-q", "origin");
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Add the ship step.",
    allowedFiles: ["ship.ts"],
    github,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.outOfScope, undefined, "the main commit is not the run's edit");
  assert.doesNotMatch(created[0]?.body ?? "", /Scope check/);
});

test("a send-back to an open PR posts the scope note as a PR comment (MET-289)", async () => {
  const r = await repo();
  const { github, created, comments } = fakeGithub({
    number: 7,
    title: "MET-41: Ship it",
    url: "https://github.test/o/r/pull/7",
    headRefName: r.worktree.branch,
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  });
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");
  await writeFile(join(r.worktree.path, "biome.json"), "{}\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Fix the finding.",
    allowedFiles: ["ship.ts"],
    github,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.created, false);
  assert.deepEqual(created, [], "no second PR");
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.number, 7);
  assert.match(comments[0]?.body ?? "", /^\*\*Scope check\*\* \(MET-289\)/);
  assert.match(comments[0]?.body ?? "", /- `biome\.json`/);

  // A send-back with every file explained posts no comment.
  const quiet = fakeGithub({
    number: 7,
    title: "MET-41: Ship it",
    url: "https://github.test/o/r/pull/7",
    headRefName: r.worktree.branch,
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  });
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = 2;\n");
  await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Fix it.\n\nScope: biome.json: lint ignore.",
    allowedFiles: ["ship.ts"],
    github: quiet.github,
  });
  assert.deepEqual(quiet.comments, []);
});

test("a send-back posts the scope note only when the flagged files changed since the last note (MET-289)", async () => {
  const r = await repo();
  const pr: PullRequest = {
    number: 7,
    title: "MET-41: Ship it",
    url: "https://github.test/o/r/pull/7",
    headRefName: r.worktree.branch,
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  };
  await writeFile(join(r.worktree.path, "biome.json"), "{}\n");
  const ship = async (lastScopeNote: readonly string[]) => {
    const fake = fakeGithub(pr);
    await writeFile(join(r.worktree.path, "ship.ts"), `export const n = ${Math.random()};\n`);
    const result = await shipPart({
      worktree: r.worktree.path,
      branch: r.worktree.branch,
      issueKey: "MET-41",
      title: "Ship it",
      finalText: "Fix it.",
      allowedFiles: ["ship.ts"],
      lastScopeNote,
      github: fake.github,
    });
    return { result, comments: fake.comments };
  };

  const same = await ship(["biome.json"]);
  assert.equal(same.result.ok, true);
  assert.deepEqual(same.comments, [], "the same set was already noted");
  const changed = await ship(["other.json"]);
  assert.equal(changed.comments.length, 1, "a changed set is noted again");
});

// --- builder evidence (D-066) ------------------------------------------------

const ITEMS = ["The queue caps at one", "It has tests"];

test("missingEvidence names every Done-when item when the report has no Evidence section (D-066)", () => {
  assert.equal(evidenceSection("Capped it."), undefined);
  assert.deepEqual(missingEvidence("Capped it.", ITEMS), ITEMS);
  assert.deepEqual(missingEvidence(undefined, ITEMS), ITEMS);
});

test("missingEvidence names only the items with no numbered entry (D-066)", () => {
  const text = [
    "Capped it.",
    "",
    "## Evidence",
    "1. The queue caps at one: `pnpm test -- queue` → 3 passed",
    "",
    "## Notes",
    "2. It has tests: this line is outside the section",
  ].join("\n");
  assert.deepEqual(missingEvidence(text, ITEMS), ["It has tests"]);
  assert.equal(evidenceSection(text), "1. The queue caps at one: `pnpm test -- queue` → 3 passed");
});

test("missingEvidence passes a full Evidence section, in bullets or a bold header (D-066)", () => {
  const heading = "## Evidence\n1. caps: `pnpm test` → ok\n2. tests: screenshot qa/run/home.png";
  assert.deepEqual(missingEvidence(heading, ITEMS), []);
  const bold =
    "**Evidence**\n- 1) caps: note: read the cap in limits.ts\n- 2) tests: `pnpm test` exit 0";
  assert.deepEqual(missingEvidence(bold, ITEMS), []);
  assert.deepEqual(missingEvidence("no section", []), [], "no items, nothing to prove");
});

test("shipPart reports the missing evidence and still opens the PR (D-066)", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Capped it.\n\n## Evidence\n1. caps: `pnpm test` → ok",
    doneWhen: ITEMS,
    github,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.evidence, {
    section: "1. caps: `pnpm test` → ok",
    missing: ["It has tests"],
  });
  assert.equal(created.length, 1, "the PR opens: the loop decides the send-back");
});

test("a send-back to an open PR posts its Evidence section as a PR comment (D-066)", async () => {
  const r = await repo();
  const { github, comments } = fakeGithub({
    number: 7,
    title: "MET-41: Ship it",
    url: "https://github.test/o/r/pull/7",
    headRefName: r.worktree.branch,
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  });
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");

  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Fixed it.\n\n## Evidence\n1. caps: ok\n2. tests: `pnpm test` → ok",
    doneWhen: ITEMS,
    github,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.evidence?.missing, []);
  assert.deepEqual(comments, [
    { number: 7, body: "## Evidence\n1. caps: ok\n2. tests: `pnpm test` → ok" },
  ]);
});

test("shipPart with no Done-when items reports no evidence check (D-066)", async () => {
  const r = await repo();
  const { github } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");
  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Capped it.",
    github,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.evidence, undefined);
});

// --- a lenient Evidence check (D-066 review) ----------------------------------

const THREE = ["Works", "Has tests", "Logs once"];

test("every Evidence header form counts, in any case (D-066)", () => {
  for (const header of [
    "## Evidence",
    "### EVIDENCE",
    "## Evidence (D-066)",
    "## Evidence:",
    "**Evidence**",
    "**Evidence:**",
    "**Evidence**:",
    "**evidence**",
  ]) {
    const text = `Did it.\n\n${header}\n1. a\n2. b\n3. c`;
    assert.deepEqual(missingEvidence(text, THREE), [], header);
  }
});

test("a fenced block or a sub-heading per item does not end the Evidence section (D-066)", () => {
  const fenced = [
    "## Evidence",
    "1. Works: `node --test`",
    "```text",
    "# tests 4",
    "## not a heading",
    "```",
    "2. Has tests: ok",
    "3. Logs once: ok",
    "## Notes",
    "unrelated",
  ].join("\n");
  assert.deepEqual(missingEvidence(fenced, THREE), []);
  const sub = [
    "## Evidence",
    "### 1. Works",
    "`pnpm test` → ok",
    "### 2. Has tests",
    "ok",
    "### 3. Logs once",
    "ok",
  ].join("\n");
  assert.deepEqual(missingEvidence(sub, THREE), []);
  const ended = "## Evidence\n1. a\n## Next\n2. b\n3. c";
  assert.deepEqual(
    missingEvidence(ended, THREE),
    ["Has tests", "Logs once"],
    "a same-level heading ends it",
  );
});

test("bullets, bold numbers, table rows and lazy numbering each count as entries (D-066)", () => {
  const forms: Record<string, string> = {
    bullets: "- works: ok\n- tests: ok\n* logs: ok",
    bold: "**1.** works: ok\n**2. Has tests**: ok\n**3.** logs: ok",
    table:
      "| # | Item | Proof |\n|---|---|---|\n| 1 | Works | ok |\n| 2 | Has tests | ok |\n| 3 | Logs once | ok |",
    lazy: "1. works: ok\n1. tests: ok\n1. logs: ok",
  };
  for (const [name, body] of Object.entries(forms)) {
    assert.deepEqual(missingEvidence(`## Evidence\n${body}`, THREE), [], name);
  }
  const header = "## Evidence\n| Item | Proof |\n|---|---|\n| Works | ok |";
  assert.deepEqual(
    missingEvidence(header, THREE),
    ["Has tests", "Logs once"],
    "the header row is no entry",
  );
});

test("nested sub-items are not entries, but an item named by its text counts (D-066)", () => {
  const nested = "## Evidence\n1. works: ok\n   - step one\n   - step two\n   - step three";
  assert.deepEqual(missingEvidence(nested, THREE), ["Has tests", "Logs once"]);
  const named = "## Evidence\n- Works and Logs once: `pnpm test` → ok";
  assert.deepEqual(
    missingEvidence(named, THREE),
    ["Has tests"],
    "order gives item 1, text gives item 3",
  );
});

test("a report with no Self-review section logs one line and still ships (D-095)", async () => {
  const r = await repo();
  const { github, created } = fakeGithub();
  await writeFile(join(r.worktree.path, "ship.ts"), "export const shipped = true;\n");
  const logs: string[] = [];
  const result = await shipPart({
    worktree: r.worktree.path,
    branch: r.worktree.branch,
    issueKey: "MET-41",
    title: "Ship it",
    finalText: "Add the ship step.\n\nChecked with pnpm test.",
    github,
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true, "a missing section never fails the ship");
  assert.deepEqual(
    logs.filter((line) => line === "MET-41: report has no Self-review section"),
    ["MET-41: report has no Self-review section"],
    "one log line and no send-back",
  );
  assert.equal(created.length, 1, "the PR still opens");
});

test("the Self-review section reads the D-066 heading forms and keeps code fences (D-095)", () => {
  for (const header of [
    "## Self-review",
    "### SELF-REVIEW (rules)",
    "## Self-review:",
    "**Self-review**",
    "**Self-review:**",
  ]) {
    const text = [
      header,
      "- correctness: checked the diff.",
      "```",
      "## not a heading",
      "```",
      "## Next",
      "not this",
    ].join("\n");
    const section = selfReviewSection(text);
    assert.ok(section?.includes("correctness: checked the diff."), header);
    assert.ok(section?.includes("## not a heading"), header);
    assert.ok(!section?.includes("not this"), `${header} ends at the next heading`);
  }
  assert.equal(selfReviewSection("## Evidence\n1. x"), undefined, "Evidence is not Self-review");
});

test("the Evidence comment goes out only when the check passes and the section changed (D-066)", async () => {
  const r = await repo();
  const open: PullRequest = {
    number: 7,
    title: "MET-41: Ship it",
    url: "https://github.test/o/r/pull/7",
    headRefName: r.worktree.branch,
    headRefOid: "sha7",
    baseRefName: "main",
    isDraft: false,
  };
  const ship = async (finalText: string, lastEvidence?: string) => {
    const fake = fakeGithub(open);
    await writeFile(join(r.worktree.path, "ship.ts"), `export const n = ${Math.random()};\n`);
    await shipPart({
      worktree: r.worktree.path,
      branch: r.worktree.branch,
      issueKey: "MET-41",
      title: "Ship it",
      finalText,
      doneWhen: ITEMS,
      ...(lastEvidence === undefined ? {} : { lastEvidence }),
      github: fake.github,
    });
    return fake.comments;
  };
  assert.deepEqual(await ship("## Evidence\n1. caps: ok"), [], "a failing check posts nothing");
  assert.deepEqual(
    await ship("## Evidence\n1. caps: ok\n2. tests: ok", "1. caps: ok\n2. tests: ok"),
    [],
    "the same section is not posted twice",
  );
  assert.equal((await ship("## Evidence\n1. caps: ok\n2. tests: ok", "1. caps: ok")).length, 1);
});
