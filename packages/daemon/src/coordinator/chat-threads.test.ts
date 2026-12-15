import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildThreadBrief,
  isDefaultThreadName,
  openThreadIndex,
  threadTitleFrom,
} from "./chat-threads.ts";

test("an absent index is empty and a malformed row is logged and skipped", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-thread-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logs: string[] = [];
  const index = () => openThreadIndex(dir, (line) => logs.push(line));
  assert.deepEqual(await index().load(), []);
  const thread = {
    id: "f07c51a3-5c58-4ed4-9090-314323a674ca",
    name: "Release",
    createdAt: "2026-12-01T00:00:00.000Z",
    lastActivityAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
  };
  await writeFile(join(dir, "threads.json"), JSON.stringify([thread, { ...thread, id: "../bad" }]));
  assert.deepEqual(await index().load(), [thread]);
  assert.equal(logs.length, 1);
});

test("the brief keeps all section headings within 6,000 characters", async (t) => {
  const repoDir = await mkdtemp(join(tmpdir(), "harnessd-thread-brief-"));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  const brief = await buildThreadBrief({
    repoDir,
    questions: [`MET-1: ${"a".repeat(7000)}`],
    parents: ["MET-2: Needs input — pick a rollout"],
  });
  assert.ok(brief.length <= 6000);
  assert.match(brief, /MET-1/);
  assert.match(brief, /MET-2: Needs input — pick a rollout/);
  assert.match(brief, /Recent decisions\n\nNone/);
  assert.match(brief, /Owner preferences\n\nNone/);
});

test("the brief carries open questions, parent reasons, newest decisions and Project preferences", async (t) => {
  const repoDir = await mkdtemp(join(tmpdir(), "harnessd-thread-context-"));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  const decisions = join(repoDir, "docs", "decisions");
  const vaultDir = join(repoDir, "vault");
  await Promise.all([
    mkdir(decisions, { recursive: true }),
    mkdir(join(vaultDir, "preferences"), { recursive: true }),
  ]);
  for (let i = 90; i <= 100; i++) {
    const id = `D-${String(i).padStart(3, "0")}`;
    await writeFile(join(decisions, `${id}-choice.md`), `# ${id} Choice ${i}\n\nDecision body\n`);
  }
  await writeFile(join(vaultDir, "preferences", "review.md"), "Prefer small PRs.");
  await writeFile(join(vaultDir, "unrelated.md"), "Unrelated note.");
  const brief = await buildThreadBrief({
    repoDir,
    vaultDir,
    questions: ["MET-1: Which release?"],
    parents: ["MET-2: In Progress", "MET-3: Needs input — pick a rollout"],
  });
  for (const text of [
    "Which release?",
    "MET-2: In Progress",
    "pick a rollout",
    "D-100 Choice 100",
    "D-091 Choice 91",
    "Prefer small PRs.",
  ]) {
    assert.ok(brief.includes(text));
  }
  assert.doesNotMatch(brief, /D-090|Decision body|Unrelated note/);
});

// MET-1068 owner point 5: a new thread is named from its first owner message.
test("a thread title comes from the first owner message", () => {
  assert.equal(threadTitleFrom("Draft a release checklist"), "Draft a release checklist");
  assert.equal(threadTitleFrom("  \n## why did QA fail twice?\nmore"), "Why did QA fail twice");
  const long = threadTitleFrom(
    "Compare the retry budget across every harness and tell me which one burns the most tokens",
  );
  assert.equal(long, "Compare the retry budget across every harness…");
  assert.ok(long !== undefined && [...long].length <= 49);
  assert.equal(threadTitleFrom(" \n ... "), undefined);
  assert.ok(isDefaultThreadName("Thread 4"));
  assert.ok(!isDefaultThreadName("Release"));
});
