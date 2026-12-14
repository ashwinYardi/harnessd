import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  coordinatorRepoId,
  coordinatorThreadDir,
  legacyCoordinatorThreadDir,
  META_FILE,
  openThreadStore,
  THREAD_FILE,
} from "./chat-store.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-chat-store-"));
  roots.push(dir);
  return dir;
}

const at = () => new Date("2026-11-30T10:00:00.000Z");

test("the store appends items in seq order and survives a reload", async () => {
  const home = await temp();
  const first = openThreadStore({
    home,
    repoDir: "/repo",
    repoName: "harnessd",
    now: at,
  });
  await first.load();
  const user = await first.append({ type: "user", turnId: "t1", text: "hello" });
  const turn = await first.append({ type: "turn", turnId: "t1", state: "started" });
  assert.equal(user.seq, 1);
  assert.equal(turn.seq, 2);
  assert.equal(user.v, 1);
  assert.equal((await readFile(first.metaPath, "utf8")).includes('"nextSeq": 3'), true);

  const again = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await again.load();
  assert.deepEqual(
    again.items.map((item) => [item.seq, item.type]),
    [
      [1, "user"],
      [2, "turn"],
    ],
  );
  assert.equal(again.meta.nextSeq, 3);
  assert.equal(again.meta.threadId, first.meta.threadId);
});

test("a malformed line is skipped with one log line", async () => {
  const home = await temp();
  const store = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await store.load();
  await store.append({ type: "user", turnId: "t1", text: "kept" });
  await appendFile(store.threadPath, "{not json}\n");
  // A later valid line proves the reader keeps going after a bad one.
  await appendFile(
    store.threadPath,
    `${JSON.stringify({
      seq: 3,
      v: 1,
      type: "turn",
      id: "turn-3",
      at: at().toISOString(),
      turnId: "t2",
      state: "started",
    })}\n`,
  );

  const logs: string[] = [];
  const reloaded = openThreadStore({
    home,
    repoDir: "/repo",
    repoName: "harnessd",
    now: at,
    log: (line) => logs.push(line),
  });
  await reloaded.load();
  assert.deepEqual(
    reloaded.items.map((item) => item.seq),
    [1, 3],
  );
  assert.deepEqual(logs, ["coordinator chat: skipped malformed thread line 2"]);
});

test("a torn tail drops only the incomplete line", async () => {
  const home = await temp();
  const store = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await store.load();
  await store.append({ type: "user", turnId: "t1", text: "one" });
  const valid = JSON.stringify({
    seq: 2,
    v: 1,
    type: "user",
    id: "u2",
    at: at().toISOString(),
    turnId: "t1",
    text: "two",
  });
  await appendFile(store.threadPath, `${valid}\n{"seq":3`);
  const logs: string[] = [];
  const reloaded = openThreadStore({
    home,
    repoDir: "/repo",
    repoName: "harnessd",
    now: at,
    log: (line) => logs.push(line),
  });
  await reloaded.load();
  assert.equal(reloaded.items.length, 2);
  assert.deepEqual(logs, ["coordinator chat: dropped a torn last thread line"]);
});

test("the store appends and replays question and answer items (MET-315)", async () => {
  const home = await temp();
  const store = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await store.load();
  const question = await store.append({
    type: "question",
    id: "q-1",
    issueKey: "MET-12",
    issueId: "issue-12",
    trigger: "money",
    question: "Spend on the paid API?",
    options: ["Yes", "No"],
    recommendation: "Yes",
    source: "grill",
    movedIssueIds: ["issue-12"],
  });
  const answer = await store.append({
    type: "answer",
    id: "a-1",
    questionId: "q-1",
    answer: "Yes",
    option: "Yes",
    commentUrl: "https://linear.app/t/issue/MET-12/x#comment-c1",
  });
  assert.equal(question.seq, 1);
  assert.equal(answer.seq, 2);
  const reloaded = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await reloaded.load();
  assert.deepEqual(
    reloaded.items.map((item) => item.type),
    ["question", "answer"],
  );
  const read = reloaded.items[0];
  assert.ok(read?.type === "question");
  assert.deepEqual(read.options, ["Yes", "No"]);
  assert.deepEqual(read.movedIssueIds, ["issue-12"]);
  // A question item carries no turnId: it belongs to no chat turn.
  assert.equal("turnId" in read, false);
});

test("the store appends and replays a notice item, and an old thread without one still loads (D-095)", async () => {
  const home = await temp();
  const store = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await store.load();
  await store.append({ type: "user", turnId: "t1", text: "old item" });
  const notice = await store.append({
    type: "notice",
    id: "n-1",
    issueKey: "MET-12",
    issueId: "issue-12",
    partKey: "MET-13",
    kind: "needs_input",
    reason: "QA failed twice",
    prLinks: ["https://github.test/pull/7"],
    nextStep: "Move it to Ready to retry",
    resolved: { action: "Re-queued the review" },
    source: "loop",
  });
  assert.equal(notice.seq, 2);
  const reloaded = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await reloaded.load();
  assert.deepEqual(
    reloaded.items.map((item) => item.type),
    ["user", "notice"],
  );
  const read = reloaded.items[1];
  assert.ok(read?.type === "notice");
  assert.equal("turnId" in read, false);
  assert.deepEqual(read.resolved, { action: "Re-queued the review" });
});

test("an unknown item type is skipped without a log line", async () => {
  const home = await temp();
  const store = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await store.load();
  await store.append({ type: "user", turnId: "t1", text: "kept" });
  // A well-formed envelope of a type this reader does not know: newer than this reader.
  const newer = JSON.stringify({
    seq: 2,
    v: 1,
    type: "poll",
    id: "p-1",
    at: at().toISOString(),
    text: "future",
  });
  await appendFile(store.threadPath, `${newer}\n`);
  const logs: string[] = [];
  const reloaded = openThreadStore({
    home,
    repoDir: "/repo",
    repoName: "harnessd",
    now: at,
    log: (line) => logs.push(line),
  });
  await reloaded.load();
  assert.deepEqual(
    reloaded.items.map((item) => item.seq),
    [1],
  );
  assert.deepEqual(logs, [], "an unknown type is skipped in silence");
});

test("a reload repairs a torn tail on disk so the next append keeps every message", async () => {
  const home = await temp();
  const first = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await first.load();
  await first.append({ type: "user", turnId: "t1", text: "one" });
  await appendFile(
    first.threadPath,
    `${JSON.stringify({
      seq: 2,
      v: 1,
      type: "assistant",
      id: "a2",
      at: at().toISOString(),
      turnId: "t1",
      text: "two",
    })}\n{"seq":3,"v":1,"type":"user"`,
  );

  const reloaded = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await reloaded.load();
  assert.deepEqual(
    reloaded.items.map((item) => item.seq),
    [1, 2],
  );
  await reloaded.append({ type: "user", turnId: "t2", text: "héllo" });

  const again = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await again.load();
  assert.deepEqual(
    again.items.map((item) => [item.seq, item.type]),
    [
      [1, "user"],
      [2, "assistant"],
      [3, "user"],
    ],
  );
  assert.equal((again.items[2] as { text: string }).text, "héllo");
  const raw = await readFile(again.threadPath, "utf8");
  assert.equal(raw.endsWith("\n"), true);
  assert.equal(raw.includes('"seq":3,"v":1'), true);
  assert.equal(raw.includes('{"seq":3,"v":1,"type":"user"'), false);
});

test("the torn-tail cut comes from the original bytes, not the decoded text", async () => {
  const home = await temp();
  const dir = join(home, "coordinator", coordinatorRepoId("/repo", "harnessd"));
  await mkdir(dir, { recursive: true });
  const line = (seq: number, text: string): string =>
    `${JSON.stringify({
      seq,
      v: 1,
      type: "user",
      id: `id-${seq}`,
      at: at().toISOString(),
      turnId: "t1",
      text,
    })}\n`;
  // The middle line holds an invalid UTF-8 byte. Decoding it expands to U+FFFD (three
  // bytes), which would move a re-encoded truncate offset forward into the torn tail.
  const malformed = Buffer.concat([Buffer.from('{"seq":2,"v":1,"text":"'), Buffer.from([0xff])]);
  const torn = Buffer.from('{"seq":4,"v":1,"type":"user"');
  await writeFile(
    join(dir, THREAD_FILE),
    Buffer.concat([
      Buffer.from(line(1, "one")),
      malformed,
      Buffer.from("\n"),
      Buffer.from(line(3, "three")),
      torn,
    ]),
  );

  const logs: string[] = [];
  const first = openThreadStore({
    home,
    repoDir: "/repo",
    repoName: "harnessd",
    now: at,
    log: (text) => logs.push(text),
  });
  await first.load();
  assert.deepEqual(
    first.items.map((item) => item.seq),
    [1, 3],
  );
  assert.deepEqual(logs, [
    "coordinator chat: dropped a torn last thread line",
    "coordinator chat: skipped malformed thread line 2",
  ]);

  await first.append({ type: "user", turnId: "t2", text: "four" });
  const again = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  await again.load();
  assert.deepEqual(
    again.items.map((item) => [item.seq, (item as { text?: string }).text]),
    [
      [1, "one"],
      [3, "three"],
      [4, "four"],
    ],
  );
  const raw = await readFile(again.threadPath);
  assert.equal(raw[raw.length - 1], 0x0a);
  assert.equal(raw.includes(torn), false);
});

test("the repo id is stable and uses the repo name plus a short path hash", () => {
  const id = coordinatorRepoId("/work/harnessd", "harnessd");
  assert.equal(id, coordinatorRepoId("/work/harnessd", "harnessd"));
  assert.match(id, /^harnessd-[0-9a-f]{8}$/);
  assert.notEqual(id, coordinatorRepoId("/other/harnessd", "harnessd"));
});

test("the thread folder sits under <home>/coordinator/<repo id>", async () => {
  const home = await temp();
  const store = openThreadStore({ home, repoDir: "/repo", repoName: "harnessd", now: at });
  assert.equal(store.dir, join(home, "coordinator", coordinatorRepoId("/repo", "harnessd")));
  await store.load();
  await store.append({ type: "user", turnId: "t1", text: "hi" });
  assert.equal(store.threadPath, join(store.dir, THREAD_FILE));
  assert.equal(store.metaPath, join(store.dir, META_FILE));
  assert.equal(await readFile(join(store.dir, ".gitignore"), "utf8"), "*\n");
});

test("with a Project, the thread lives in <project>/coordinator and keeps the repo cwd (D-074)", async () => {
  const home = await temp();
  const projectDir = join(home, "projects", "harnessd");
  assert.equal(
    coordinatorThreadDir({ home, repoDir: "/repo", projectDir }),
    join(projectDir, "coordinator"),
  );
  assert.equal(
    coordinatorThreadDir({ home, repoDir: "/repo", repoName: "harnessd" }),
    legacyCoordinatorThreadDir({ home, repoDir: "/repo", repoName: "harnessd" }),
  );
  const store = openThreadStore({
    home,
    repoDir: "/repo",
    repoName: "harnessd",
    projectDir,
    now: at,
  });
  await store.load();
  await store.append({ type: "user", turnId: "t1", text: "hello" });
  assert.equal(store.threadPath, join(projectDir, "coordinator", THREAD_FILE));
  const meta = JSON.parse(await readFile(join(projectDir, "coordinator", META_FILE), "utf8"));
  assert.equal(meta.cwd, "/repo");
});

test("a named thread writes its own transcript and sidecar in either layout", async () => {
  const home = await temp();
  const threadId = "f07c51a3-5c58-4ed4-9090-314323a674ca";
  for (const projectDir of [undefined, join(home, "projects", "demo")]) {
    const options = { home, repoDir: "/repo", ...(projectDir ? { projectDir } : {}) };
    const main = openThreadStore(options);
    const topic = openThreadStore({ ...options, threadId });
    await main.append({ type: "user", turnId: "main", text: "Main message" });
    await topic.append({ type: "user", turnId: "topic", text: "Topic message" });
    assert.equal(topic.dir, join(main.dir, "threads", threadId));
    assert.equal(topic.meta.threadId, threadId);
    assert.match(await readFile(join(topic.dir, "thread.jsonl"), "utf8"), /Topic message/);
    assert.match(await readFile(join(topic.dir, "thread.json"), "utf8"), new RegExp(threadId));
    assert.match(await readFile(main.threadPath, "utf8"), /Main message/);
  }
});

test("concurrent first writes to a thread get distinct sequence numbers", async () => {
  const home = await temp();
  const store = openThreadStore({
    home,
    repoDir: "/repo",
    threadId: "f07c51a3-5c58-4ed4-9090-314323a674ca",
  });
  const items = await Promise.all([
    store.append({ type: "user", turnId: "first", text: "First message" }),
    store.append({ type: "user", turnId: "second", text: "Second message" }),
  ]);
  assert.deepEqual(
    items.map((item) => item.seq),
    [1, 2],
  );
});
