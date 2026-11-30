// The question feed and the answer flow (MET-315): a fake BoardWriter and Linear record
// every write, so the tests check the three writes' order, the item and event each side
// publishes, and the error contract of the answer route.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoordinatorQuestionItem, ServerEvent } from "@harnessd/shared";
import type { BoardWriter } from "../server/board-writer.ts";
import { createEventBus } from "../server/events.ts";
import { HttpError } from "../server/router.ts";
import { openThreadStore } from "./chat-store.ts";
import {
  commentBody,
  createQuestionAnswerer,
  createQuestionFeed,
  sweepResolvedOutside,
  withOwnerAnswer,
} from "./questions.ts";

const at = () => new Date("2026-11-30T10:00:00.000Z");

/** One Linear write the fake recorded, in order. */
export interface FakeWrite {
  kind: "comment" | "description" | "move";
  key: string;
  body?: string;
  description?: string;
  state?: string;
}

export interface FakeBoardWriter {
  setFailure(step: "comment" | "edit" | "move" | null, error?: Error): void;
  writes: FakeWrite[];
  record: { state: string; description: string };
  commentRef(
    key: string,
    input: { body: string; idempotencyKey: string },
  ): Promise<{ issue: { url: string; state: string }; commentId: string }>;
  edit(
    key: string,
    input: { description?: string; idempotencyKey: string },
  ): Promise<{ url: string; state: string }>;
  move(
    key: string,
    input: { state: string; idempotencyKey: string },
  ): Promise<{ url: string; state: string }>;
  detail(key: string): Promise<{
    issue: { key: string; url: string; state: string };
    description: string;
    doneWhen: [];
    parts: [];
  }>;
}

function fakeWriter(initial: {
  state: string;
  description?: string;
  url?: string;
}): FakeBoardWriter {
  const record = {
    state: initial.state,
    description: initial.description ?? "",
  };
  const writes: FakeWrite[] = [];
  let fail: { at: "comment" | "edit" | "move"; error: Error } | undefined;
  return {
    setFailure(step, error) {
      fail = step === null ? undefined : { at: step, error: error ?? new Error("failed") };
    },
    writes,
    record,
    async commentRef(key, input) {
      if (fail?.at === "comment") throw fail.error;
      writes.push({ kind: "comment", key, body: input.body });
      return {
        issue: { url: initial.url ?? `https://linear.app/t/issue/${key}/x`, state: record.state },
        commentId: "comment-1",
      };
    },
    async edit(key, input) {
      if (fail?.at === "edit") throw fail.error;
      writes.push({
        kind: "description",
        key,
        ...(input.description === undefined ? {} : { description: input.description }),
      });
      if (input.description !== undefined) record.description = input.description;
      return { url: `https://linear.app/t/issue/${key}/x`, state: record.state };
    },
    async move(key, input) {
      if (fail?.at === "move") throw fail.error;
      writes.push({ kind: "move", key, state: input.state });
      record.state = input.state;
      return { url: `https://linear.app/t/issue/${key}/x`, state: record.state };
    },
    async detail(key) {
      return {
        issue: { key, url: `https://linear.app/t/issue/${key}/x`, state: record.state },
        description: record.description,
        doneWhen: [],
        parts: [],
      };
    },
  };
}

function fakeLinear(issues: Record<string, { key: string; state: string }>) {
  return {
    issues,
    async getIssue(id: string) {
      const issue = issues[id];
      if (issue === undefined) throw new Error(`unknown issue ${id}`);
      return issue;
    },
  };
}

interface Harness {
  feed: ReturnType<typeof createQuestionFeed>;
  writer: BoardWriter;
  /** The fake underneath, for the failure switch and the recorded writes. */
  fake: FakeBoardWriter;
  linear: ReturnType<typeof fakeLinear>;
  events: { type: string; data: unknown }[];
  store: ReturnType<typeof openThreadStore>;
}

async function harness(
  issues: Record<string, { key: string; state: string }> = {
    "issue-12": { key: "MET-12", state: "Needs input" },
  },
): Promise<Harness> {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "harnessd-questions-"));
  const store = openThreadStore({ home: dir, repoDir: "/repo", repoName: "harnessd", now: at });
  const events: { type: string; data: unknown }[] = [];
  const bus = createEventBus({ instanceId: "test" });
  const realPublish = bus.publish.bind(bus);
  (bus as unknown as { publish: (e: ServerEvent) => void }).publish = (event) => {
    events.push(event);
    realPublish(event);
  };
  const feed = createQuestionFeed({ thread: store, bus, log: () => {} });
  const writer = fakeWriter({ state: "Needs input" });
  const linear = fakeLinear(issues);
  // The answerer reads only commentRef, edit, move and detail off the writer.
  return { feed, writer: writer as unknown as BoardWriter, linear, events, store, fake: writer };
}

const answerer = (
  h: Harness,
  overrides: Partial<Parameters<typeof createQuestionAnswerer>[0]> = {},
) =>
  createQuestionAnswerer({
    feed: h.feed,
    writer: h.writer,
    linear: () => h.linear,
    ready: () => true,
    log: () => {},
    ...overrides,
  });

async function seedGrillQuestion(h: Harness): Promise<CoordinatorQuestionItem> {
  return h.feed.record({
    source: "grill",
    trigger: "money",
    question: "Spend on the paid API?",
    options: ["Yes", "No"],
    recommendation: "Yes",
    issueKey: "MET-12",
    issueId: "issue-12",
    movedIssueIds: ["issue-12"],
  });
}

test("an answer posts the comment, appends to the description and moves to Ready, in order", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const route = answerer(h);
  const item = await route.answer(question.id, {
    answer: "Yes, use the paid tier",
    idempotencyKey: "key-answer-1",
  });
  // The three writes, in order.
  assert.deepEqual(
    h.fake.writes.map((write) => write.kind),
    ["comment", "description", "move"],
  );
  assert.equal(
    h.fake.writes[0]?.body,
    commentBody("Spend on the paid API?", "Yes, use the paid tier"),
  );
  assert.equal(
    h.fake.writes[1]?.description,
    withOwnerAnswer("", "Spend on the paid API?", "Yes, use the paid tier"),
  );
  assert.deepEqual(h.fake.writes[2], { kind: "move", key: "MET-12", state: "Ready" });
  // The answer item lands last, with the comment url.
  assert.equal(item.questionId, question.id);
  assert.equal(item.answer, "Yes, use the paid tier");
  assert.equal(item.commentUrl?.includes("#comment-comment-1"), true);
  // One durable question event and one durable answer event.
  assert.deepEqual(
    h.events.map((event) => event.type).filter((type) => type.startsWith("coordinator.")),
    ["coordinator.question", "coordinator.answer"],
  );
});

test("the answer appends under the Owner answers section the next grill reads", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  h.fake.record.description = "The brief.\n\n### Owner answers\n\n- Old question → old answer\n";
  const route = answerer(h);
  await route.answer(question.id, {
    option: "Yes",
    idempotencyKey: "key-answer-2",
  });
  const description = h.fake.writes.find((w) => w.kind === "description")?.description ?? "";
  // One heading, the old answer kept, the new line appended.
  assert.equal([...description.matchAll(/### Owner answers/g)].length, 1);
  assert.match(description, /- Old question → old answer/);
  assert.match(description, /- Spend on the paid API\? → Yes/);
});

test("an idempotent replay returns the saved answer with no second write", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const route = answerer(h);
  const first = await route.answer(question.id, {
    option: "Yes",
    idempotencyKey: "key-answer-3",
  });
  const again = await route.answer(question.id, {
    option: "Yes",
    idempotencyKey: "key-answer-3",
  });
  assert.equal(again, first);
  assert.equal(h.fake.writes.filter((w) => w.kind === "comment").length, 1);
  assert.equal(h.store.items.filter((item) => item.type === "answer").length, 1);
});

test("the same key with a different body is a conflict", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const route = answerer(h);
  await route.answer(question.id, { option: "Yes", idempotencyKey: "key-answer-4" });
  await assert.rejects(
    route.answer(question.id, { option: "No", idempotencyKey: "key-answer-4" }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "idempotency_conflict");
      return true;
    },
  );
});

test("an answered question answers 409 already_answered", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const route = answerer(h);
  await route.answer(question.id, { option: "Yes", idempotencyKey: "key-answer-5" });
  await assert.rejects(
    route.answer(question.id, { option: "No", idempotencyKey: "key-answer-6" }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "already_answered");
      return true;
    },
  );
});

test("a question whose issue left Needs input answers 409 resolved", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  h.fake.record.state = "Ready";
  const route = answerer(h);
  await assert.rejects(
    route.answer(question.id, { option: "Yes", idempotencyKey: "key-answer-7" }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "resolved");
      return true;
    },
  );
  assert.deepEqual(h.fake.writes, [], "a resolved question makes no write");
});

test("setup answers 409 setup_incomplete and an unknown id answers 404", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const inSetup = answerer(h, { ready: () => false });
  await assert.rejects(
    inSetup.answer(question.id, { option: "Yes", idempotencyKey: "key-answer-8" }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, "setup_incomplete");
      return true;
    },
  );
  const route = answerer(h);
  await assert.rejects(
    route.answer("00000000-0000-4000-8000-000000000000", {
      option: "Yes",
      idempotencyKey: "key-answer-9",
    }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 404);
      return true;
    },
  );
});

test("a partial failure saves no answer item and a retry with the same key succeeds", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const route = answerer(h);
  // The description write fails: the comment stands, no answer item lands.
  h.fake.setFailure("edit", new Error("Linear refused the edit"));
  await assert.rejects(
    route.answer(question.id, { option: "Yes", idempotencyKey: "key-answer-10" }),
    /Linear refused the edit/,
  );
  assert.deepEqual(
    h.fake.writes.map((write) => write.kind),
    ["comment"],
  );
  assert.equal(h.store.items.filter((item) => item.type === "answer").length, 0);
  // The retry runs the writes again with the same key and lands the item.
  h.fake.setFailure(null);
  await route.answer(question.id, { option: "Yes", idempotencyKey: "key-answer-10" });
  assert.equal(h.store.items.filter((item) => item.type === "answer").length, 1);
});

test("an option not on the question's card is a 400", async () => {
  const h = await harness();
  const question = await seedGrillQuestion(h);
  const route = answerer(h);
  await assert.rejects(
    route.answer(question.id, { option: "Maybe", idempotencyKey: "key-answer-11" }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 400);
      return true;
    },
  );
});

test("a Linear-side resolution appends a resolvedOutside answer", async () => {
  const h = await harness();
  await seedGrillQuestion(h);
  // The owner moved the issue back to Ready in Linear.
  h.linear.issues["issue-12"] = { key: "MET-12", state: "Ready" };
  await sweepResolvedOutside({ feed: h.feed, linear: h.linear, log: () => {} });
  const items = h.store.items.filter(
    (item): item is Extract<(typeof h.store.items)[number], { type: "answer" }> =>
      item.type === "answer",
  );
  assert.equal(items.length, 1);
  assert.equal(items[0]?.resolvedOutside, true);
  assert.equal(
    h.events.some((event) => event.type === "coordinator.answer"),
    true,
    "the sweep publishes the durable answer event",
  );
  // The question is no longer open: the card shows the outside answer.
  assert.deepEqual(h.feed.openQuestions(), []);
});

test("the feed's openQuestions skips an answered question and keeps the oldest first", async () => {
  const h = await harness();
  const first = await seedGrillQuestion(h);
  const second = await h.feed.record({
    source: "review",
    trigger: "taste_no_precedent",
    question: "Which wording?",
    issueKey: "MET-12",
    issueId: "issue-12",
    movedIssueIds: ["issue-12"],
  });
  assert.deepEqual(
    h.feed.openQuestions().map((question) => question.id),
    [first.id, second.id],
  );
  await h.feed.appendAnswer({ questionId: first.id, answer: "Yes" });
  assert.deepEqual(
    h.feed.openQuestions().map((question) => question.id),
    [second.id],
  );
});
