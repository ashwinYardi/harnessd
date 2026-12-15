import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildThreadBrief,
  openThreadIndex,
  threadAfterItem,
  threadSummary,
  threadTitle,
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

const row = {
  id: "f07c51a3-5c58-4ed4-9090-314323a674ca",
  name: "Thread 1",
  createdAt: "2026-12-01T00:00:00.000Z",
  lastActivityAt: "2026-12-01T00:00:00.000Z",
  archivedAt: null,
  nameSource: "default" as const,
};
const item = (type: string, extra: Record<string, unknown>) =>
  ({
    seq: 1,
    v: 1,
    id: "i",
    at: "2026-12-01T01:00:00.000Z",
    turnId: "t",
    type,
    ...extra,
  }) as import("@harnessd/shared").CoordinatorItem;

test("a title is the first sentence of the owner's message, cut at a word, plain text", () => {
  assert.equal(
    threadTitle("Fix the **flaky** QA browser. It fails twice a day."),
    "Fix the flaky QA browser",
  );
  assert.equal(threadTitle("  \n\n"), undefined);
  assert.equal(
    threadTitle("Write the release notes for v0.9 with every merged part and its owner named"),
    "Write the release notes for v0.9 with every merged…",
  );
  assert.equal(threadTitle("# Plan\n`pnpm test` fails on main"), "Plan");
});

test("a summary is the first sentence of the reply, at most 120 characters", () => {
  assert.equal(
    threadSummary("MET-48 is first in Ready. Backend picks it up next."),
    "MET-48 is first in Ready.",
  );
  assert.equal(threadSummary("```ts\ncode\n```"), undefined);
  assert.ok((threadSummary("word ".repeat(60)) ?? "").length <= 120);
});

test("the first ended turn names a default thread; an owner name and Main stay", () => {
  const first = () => "Review the release notes. Then tag.";
  const ended = item("turn", { state: "ended" });
  assert.equal(threadAfterItem(row, ended, first, false).name, "Review the release notes");
  assert.equal(threadAfterItem(row, ended, first, false).nameSource, "auto");
  const owner = { ...row, name: "Release", nameSource: "owner" as const };
  assert.equal(threadAfterItem(owner, ended, first, false).name, "Release");
  assert.equal(threadAfterItem({ ...row, name: "Main" }, ended, first, true).name, "Main");
  // An older row with no source still reads its "Thread N" name as the default.
  const { nameSource: _, ...legacy } = row;
  assert.equal(threadAfterItem(legacy, ended, first, false).name, "Review the release notes");
  assert.equal(
    threadAfterItem({ ...legacy, name: "Release" }, ended, first, false).name,
    "Release",
  );
  // A started turn names nothing yet.
  assert.equal(
    threadAfterItem(row, item("turn", { state: "started" }), first, false).name,
    "Thread 1",
  );
});

test("each reply sets the summary and every item moves the activity time", () => {
  const next = threadAfterItem(
    row,
    item("assistant", { text: "Merged. QA passed." }),
    () => undefined,
    false,
  );
  assert.equal(next.summary, "Merged.");
  assert.equal(next.lastActivityAt, "2026-12-01T01:00:00.000Z");
  assert.equal(threadAfterItem(next, item("tool", {}), () => undefined, false).summary, "Merged.");
});
