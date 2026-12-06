import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { EventBus } from "../server/events.ts";
import { createChatNoticeSink, noticeKey } from "./chat-notices.ts";
import { openThreadStore, type ThreadStore } from "./chat-store.ts";
import type { Notice } from "./notifier.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-chat-notices-"));
  roots.push(dir);
  return dir;
}

function bus(): { events: unknown[]; bus: EventBus } {
  const events: unknown[] = [];
  return {
    events,
    bus: { publish: (event: unknown) => events.push(event) } as unknown as EventBus,
  };
}

async function fixture(options: { questionCards?: boolean; now?: () => Date } = {}) {
  const dir = await home();
  const thread = openThreadStore({
    home: dir,
    repoDir: "/repo",
    repoName: "harnessd",
    now: options.now ?? (() => new Date("2026-12-06T10:00:00.000Z")),
  });
  await thread.load();
  const logs: string[] = [];
  const { events, bus: eventBus } = bus();
  const sink = createChatNoticeSink({
    thread,
    bus: eventBus,
    log: (line) => logs.push(line),
    ...(options.now ? { now: options.now } : {}),
    ...(options.questionCards === undefined ? {} : { questionCards: options.questionCards }),
  });
  return { thread, sink, logs, events };
}

function notice(over: Partial<Notice> = {}): Notice {
  return {
    kind: "needs_input",
    issue: { key: "MET-1", url: "https://linear.test/MET-1", id: "uuid-1" },
    prs: [],
    reason: "run failed",
    ...over,
  };
}

const paths: Array<{ name: string; notice: Notice; nextStep: string }> = [
  {
    name: "grill escalation",
    notice: notice({ reason: "secret_or_account", detail: "Which workspace?" }),
    nextStep: "Answer the question card",
  },
  {
    name: "budget stop (D-043)",
    notice: notice({ reason: "token budget reached" }),
    nextStep: "Raise limits.token_budget or move the parent to Ready",
  },
  {
    name: "QA failed twice (D-014)",
    notice: notice({ reason: "QA failed twice" }),
    nextStep: "Move it to Ready to retry",
  },
  {
    name: "QA not judged twice (D-052)",
    notice: notice({ reason: "QA not judged twice" }),
    nextStep: "Move it to Ready to retry",
  },
  {
    name: "review round cap (D-062)",
    notice: notice({ reason: "review round cap reached" }),
    nextStep: "Move it to Ready to retry",
  },
  {
    name: "not-judged review after the doubled cap (D-094)",
    notice: notice({
      reason: "review not judged twice",
      prs: [{ number: 7, url: "https://github.test/pull/7" }],
    }),
    nextStep: "Move it to Ready to retry",
  },
  {
    name: "babysit 3 times (D-069)",
    notice: notice({ reason: "babysit fixed MET-2 3 times" }),
    nextStep: "Move it to Ready to retry",
  },
  {
    name: "QA external 6 times",
    notice: notice({ reason: "QA external 6 times at abc1234" }),
    nextStep: "Move it to Ready to retry",
  },
  {
    name: "intake pause (D-068)",
    notice: notice({ kind: "notice", reason: "intake paused" }),
    nextStep: "Fix the outside service; harnessd resumes intake when a call succeeds",
  },
  {
    name: "protected PR needs a human (D-013)",
    notice: notice({
      kind: "needs_human",
      reason: "touches a protected path",
      prs: [{ number: 12, url: "https://github.test/pull/12" }],
    }),
    nextStep: "Merge PR #12 by hand (protected path)",
  },
  {
    name: "plan rejected twice (D-049)",
    notice: notice({ reason: "split" }),
    nextStep: "Read the comment on MET-1 and move it to Ready when fixed",
  },
  {
    name: "owner gate (D-081)",
    notice: notice({ reason: "owner answer required", detail: "Pick the shape" }),
    nextStep: "Answer the question card",
  },
  {
    name: "no-change report (D-081)",
    notice: notice({ reason: "builder reports no changes" }),
    nextStep: "Read the comment on MET-1 and move it to Ready when fixed",
  },
  {
    name: "self-update blocked (D-033)",
    notice: notice({ reason: "self-update blocked" }),
    nextStep: "Fix the update, then run harnessd resume",
  },
];

for (const path of paths) {
  test(`no Slack webhook: ${path.name} posts exactly one chat item with the reason and next step`, async () => {
    const { thread, sink, events } = await fixture();
    await sink.notify(path.notice);
    const items = thread.items.filter((item) => item.type === "notice");
    assert.equal(items.length, 1, "one chat item");
    assert.equal(items[0]?.type === "notice" ? items[0].reason : undefined, path.notice.reason);
    assert.equal(items[0]?.type === "notice" ? items[0].nextStep : undefined, path.nextStep);
    assert.equal(
      events.filter((e) => (e as { type?: string }).type === "coordinator.notice").length,
      1,
    );
  });
}

test("a merged notice posts nothing", async () => {
  const { thread, sink } = await fixture();
  await sink.notify({
    kind: "merged",
    issue: { key: "MET-1", id: "uuid-1" },
    part: "MET-2",
    prs: [{ number: 7, url: "https://github.test/pull/7" }],
  });
  assert.equal(thread.items.length, 0, "no chat item");
});

test("a replayed notice posts once: the key lives in the thread metadata", async () => {
  const { thread, sink } = await fixture();
  const repeated = notice({
    prs: [{ number: 7, url: "https://github.test/pull/7" }],
    reason: "QA failed twice",
  });
  await sink.notify(repeated);
  await sink.notify(repeated);
  assert.equal(thread.items.filter((item) => item.type === "notice").length, 1);
  const key = noticeKey(repeated, new Date("2026-12-06T10:00:00.000Z"));
  assert.ok(thread.meta.noticeKeys?.[key], "the key is kept in thread.json metadata");
});

test("a later head of the same PR posts its own notice", async () => {
  const { thread, sink } = await fixture();
  const atHead = (headSha: string): Notice =>
    notice({
      reason: "QA failed twice",
      prs: [{ number: 7, url: "https://github.test/pull/7" }],
      headSha,
    });
  await sink.notify(atHead("sha1"));
  await sink.notify(atHead("sha1"));
  await sink.notify(atHead("sha2"));
  const items = thread.items.filter((item) => item.type === "notice");
  assert.equal(items.length, 2, "one item per head, and none repeated for a replayed head");
  assert.deepEqual(
    items.map((item) => (item.type === "notice" ? item.headSha : undefined)),
    ["sha1", "sha2"],
  );
});

test("a notice with a question card adds no second item", async () => {
  const { thread, sink } = await fixture({ questionCards: true });
  await thread.append({
    type: "question",
    issueKey: "MET-1",
    issueId: "uuid-1",
    trigger: "secret_or_account",
    question: "Which workspace?",
    source: "grill",
    movedIssueIds: ["uuid-1"],
  });
  await sink.notify(notice({ reason: "secret_or_account", detail: "Which workspace?" }));
  assert.equal(thread.items.filter((item) => item.type === "question").length, 1);
  assert.equal(thread.items.filter((item) => item.type === "notice").length, 0);
});

test("a failed chat append logs one line and never throws into the loop", async () => {
  const logs: string[] = [];
  const thread = {
    async load() {},
    meta: {},
    items: [],
    async append() {
      throw new Error("disk full");
    },
    async updateMeta() {
      throw new Error("disk full");
    },
  } as unknown as ThreadStore;
  const { bus: eventBus } = bus();
  const sink = createChatNoticeSink({
    thread,
    bus: eventBus,
    log: (line) => logs.push(line),
  });
  await sink.notify(notice());
  assert.deepEqual(logs, ["chat notice failed: disk full"]);
});
