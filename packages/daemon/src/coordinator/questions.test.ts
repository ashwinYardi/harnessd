// The question feed and the answer flow (MET-315): a fake BoardWriter and Linear record
// every write, so the tests check the three writes' order, the item and event each side
// publishes, and the error contract of the answer route. The resumable-retry cases run
// against the real BoardWriter and its idempotency map (review R2).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardIssue, CoordinatorQuestionItem, ServerEvent } from "@harnessd/shared";
import type { LinearClient } from "../linear/client.ts";
import { type BoardWriter, createBoardWriter } from "../server/board-writer.ts";
import { createEventBus } from "../server/events.ts";
import { HttpError } from "../server/router.ts";
import type { BoardReader } from "../server/ui.ts";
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

test("an adoption card answers in setup with no board write and sends the owner's choice (MET-460)", async () => {
  const h = await harness();
  const question = await h.feed.record({
    source: "grill",
    trigger: "taste_no_precedent",
    question: "Confirm this mapping?",
    options: ["Confirm", "Change", "Not now"],
    recommendation: "Confirm",
    issueKey: "project:app",
    issueId: "project:app",
    movedIssueIds: [],
  });
  const answers: string[] = [];
  const route = answerer(h, {
    ready: () => false,
    onAdoptionAnswer: (_card, answer) => {
      answers.push(answer);
    },
  });
  const item = await route.answer(question.id, {
    option: "Confirm",
    idempotencyKey: "key-adopt-answer",
  });
  assert.equal(item.answer, "Confirm");
  assert.deepEqual(answers, ["Confirm"]);
  assert.deepEqual(h.fake.writes, []);
  assert.equal(
    h.events.some((event) => event.type === "coordinator.answer"),
    true,
  );
});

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

test("a new owner answer stays above the next description section", () => {
  assert.equal(
    withOwnerAnswer(
      "### Owner answers\n- Prior reply\n\n### Done when\n- Existing criterion",
      "Ship it?",
      "Yes",
    ),
    "### Owner answers\n- Prior reply\n- Ship it? → Yes\n\n### Done when\n- Existing criterion",
  );
});

test("an answer lands after a fenced shell example, never inside it (PR review R1)", () => {
  const example = "```sh\n# Setup\npnpm install\n```";
  const description = `### Owner answers\n\n- Prior reply\n\n${example}\n\n### Done when\n- Existing criterion`;
  const result = withOwnerAnswer(description, "Ship it?", "Yes");
  // The fenced example survives byte for byte: its `# Setup` comment stays a comment.
  assert.equal(result.includes(example), true);
  // The answer follows the closing fence, outside any code block, above the next section.
  assert.equal(
    result,
    `### Owner answers\n\n- Prior reply\n\n${example}\n- Ship it? → Yes\n\n### Done when\n- Existing criterion`,
  );
});

test("a tilde fence holds the section open past a `#` comment (PR review R1)", () => {
  const example = "~~~bash\n# Setup\npnpm install\n~~~";
  const description = `### Owner answers\n\n${example}\n\n### Done when\n- Existing criterion`;
  assert.equal(
    withOwnerAnswer(description, "Ship it?", "Yes"),
    `### Owner answers\n\n${example}\n- Ship it? → Yes\n\n### Done when\n- Existing criterion`,
  );
});

test("a fenced example at the section's end keeps the answer outside the block (PR review R1)", () => {
  const example = "```sh\n# Setup\npnpm install\n```";
  const description = `### Owner answers\n\n- Prior reply\n\n${example}`;
  assert.equal(
    withOwnerAnswer(description, "Ship it?", "Yes"),
    `### Owner answers\n\n- Prior reply\n\n${example}\n- Ship it? → Yes\n`,
  );
});

test("an Owner answers heading inside a fenced example is not the section (PR review R1)", () => {
  const example = "```md\n### Owner answers\n- example → example\n```";
  const result = withOwnerAnswer(`The brief.\n\n${example}\n`, "Ship it?", "Yes");
  // The example stands untouched and the answer starts a real section after it.
  assert.equal(result.includes(example), true);
  assert.equal(result.endsWith("### Owner answers\n\n- Ship it? → Yes\n"), true);
});

test("a CRLF description keeps its line endings around the answer (PR review R1)", () => {
  const description =
    "### Owner answers\r\n- Prior reply\r\n\r\n### Done when\r\n- Existing criterion";
  assert.equal(
    withOwnerAnswer(description, "Ship it?", "Yes"),
    "### Owner answers\r\n- Prior reply\r\n- Ship it? → Yes\r\n\r\n### Done when\r\n- Existing criterion",
  );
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

// --- the answer is resumable by stage, with the real BoardWriter (review R2) ------

interface DemoIssue {
  id: string;
  key: string;
  description: string;
  state: string;
}

/**
 * A fake Linear that satisfies the BoardWriter's own calls, with a failure switch on the
 * Ready move of one issue id, so the retry path runs against the writer's real
 * idempotency behavior instead of a stubbed writer.
 */
function writerLinear(issues: Record<string, DemoIssue>) {
  const calls = { comments: [] as string[], updates: [] as Array<Record<string, unknown>> };
  let failMoveOf: string | undefined;
  const toBoard = (issue: DemoIssue) => ({
    id: issue.id,
    key: issue.key,
    title: `Title ${issue.key}`,
    state: issue.state,
    priority: 3,
    labels: [],
    blockedBy: [],
    updatedAt: new Date().toISOString(),
    url: `https://linear.app/t/issue/${issue.key}/x`,
  });
  const linear = {
    calls,
    setFailedMove(issueId: string | undefined): void {
      failMoveOf = issueId;
    },
    async readIssue(key: string) {
      const issue = Object.values(issues).find((i) => i.key === key);
      if (issue === undefined) throw new Error(`unknown issue ${key}`);
      return {
        issue: { id: issue.id, description: issue.description, key: issue.key },
        team: { id: "team-1", key: "MET" },
        project: null,
        board: toBoard(issue),
      };
    },
    async comment(issueId: string, body: string) {
      const issue = issues[issueId];
      if (issue === undefined) throw new Error(`unknown issue ${issueId}`);
      calls.comments.push(body);
      return `comment-${calls.comments.length}`;
    },
    async updateIssue(issueId: string, input: Record<string, unknown>) {
      const issue = issues[issueId];
      if (issue === undefined) throw new Error(`unknown issue ${issueId}`);
      if (input.stateId !== undefined && issueId === failMoveOf) {
        throw new Error("Linear refused the move");
      }
      if (input.stateId !== undefined) issue.state = "Ready";
      if (typeof input.description === "string") issue.description = input.description;
      calls.updates.push({ issueId, ...input });
      return toBoard(issue);
    },
    async findState(_teamId: string, state: string) {
      return state === "Ready" ? "state-ready" : `state-${state}`;
    },
    async listBoardChildren() {
      return [];
    },
    async getIssue(issueId: string) {
      const issue = issues[issueId];
      if (issue === undefined) throw new Error(`unknown issue ${issueId}`);
      return { key: issue.key, state: issue.state, url: toBoard(issue).url };
    },
  };
  return linear;
}

/** A board the real writer can upsert into, with the loop's empty snapshot. */
function writerBoard(): BoardReader {
  let issues: BoardIssue[] = [];
  const snapshot = () => ({
    fetchedAt: new Date().toISOString(),
    issues: [...issues],
  });
  return {
    async read() {
      return snapshot();
    },
    upsert(issue) {
      issues = issues.filter((i) => i.id !== issue.id).concat(issue);
    },
    cached: () => snapshot(),
  };
}

interface WriterHarness {
  feed: ReturnType<typeof createQuestionFeed>;
  route: ReturnType<typeof createQuestionAnswerer>;
  linear: ReturnType<typeof writerLinear>;
  issues: Record<string, DemoIssue>;
  store: ReturnType<typeof openThreadStore>;
  reload: () => Promise<ReturnType<typeof openThreadStore>>;
}

async function writerHarness(movedIssueIds: string[]): Promise<WriterHarness> {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "harnessd-questions-writer-"));
  const reload = async () => {
    const thread = openThreadStore({ home: dir, repoDir: "/repo", repoName: "harnessd", now: at });
    await thread.load();
    return thread;
  };
  const store = await reload();
  const bus = createEventBus({ instanceId: "test" });
  const feed = createQuestionFeed({ thread: store, bus, log: () => {} });
  const issues: Record<string, DemoIssue> = {
    "issue-12": {
      id: "issue-12",
      key: "MET-12",
      description: "The brief.",
      state: "Needs input",
    },
    "issue-13": {
      id: "issue-13",
      key: "MET-13",
      description: "The part.",
      state: "Needs input",
    },
  };
  const linear = writerLinear(issues);
  const writer = createBoardWriter({
    linear: () => linear as unknown as LinearClient,
    team: () => ({ teamId: "MET" }),
    board: writerBoard(),
    loop: () => ({ lastPollAt: null, runs: [], blocked: [], limits: [], usage: {} }),
    shipped: () => ({}),
    bus,
    log: () => {},
    now: at,
  });
  const question = await feed.record({
    source: "review",
    trigger: "money",
    question: "Spend on the paid API?",
    options: ["Yes", "No"],
    recommendation: "Yes",
    issueKey: "MET-12",
    issueId: "issue-12",
    movedIssueIds,
  });
  void question;
  const route = createQuestionAnswerer({
    feed,
    writer: writer as unknown as Parameters<typeof createQuestionAnswerer>[0]["writer"],
    linear: () => linear,
    ready: () => true,
    log: () => {},
    now: at,
  });
  return { feed, route, linear, issues, store, reload };
}

test("a reloaded chat retries a saved answer with a new key and finishes both Ready moves", async () => {
  const h = await writerHarness(["issue-12", "issue-13"]);
  const question = h.feed.openQuestions()[0];
  assert.ok(question, "the seeded question is open");
  // The part's Ready move fails: the comment, the description and the parent move stand.
  h.linear.setFailedMove("issue-13");
  await assert.rejects(
    h.route.answer(question.id, { option: "Yes", idempotencyKey: "key-resume-1" }),
    /Linear refused the move/,
  );
  assert.equal(h.issues["issue-12"]?.state, "Ready", "the parent move landed");
  assert.equal(h.issues["issue-13"]?.state, "Needs input", "the part move failed");
  assert.equal(h.store.items.filter((item) => item.type === "answer").length, 0);

  // A sweep runs before the reload. The saved progress keeps the card open even
  // though the parent has left Needs input.
  h.linear.setFailedMove(undefined);
  await sweepResolvedOutside({ feed: h.feed, linear: h.linear, log: () => {} });
  assert.deepEqual(
    h.feed.openQuestions().map((q) => q.id),
    [question.id],
    "a sweep between the failure and the retry cannot close the card",
  );
  const reloaded = await h.reload();
  const checkpoint = reloaded.items.findLast((item) => item.type === "answer_progress");
  assert.equal(checkpoint?.answer, "Yes", "a fresh client can read the original answer");
  assert.deepEqual(checkpoint?.movedIssueIds, ["issue-12"]);
  assert.equal(h.feed.isAnswerInFlight(question.id), false, "the saved answer owns the card");
  const answered = await h.route.answer(question.id, { idempotencyKey: "fresh-client-key" });
  assert.equal(h.feed.isAnswerInFlight(question.id), false, "the retry releases the claim");
  assert.equal(answered.option, "Yes");
  assert.deepEqual(
    await h.route.answer(question.id, { option: "Yes", idempotencyKey: "key-resume-1" }),
    answered,
    "the original client can replay its request",
  );
  assert.equal(answered.resolvedOutside, undefined, "the retry's answer, not a sweep's");
  assert.equal(h.linear.calls.comments.length, 1, "the comment posted once");
  const parent = h.issues["issue-12"];
  assert.ok(parent, "the parent issue is in the fake Linear");
  assert.equal(
    [...parent.description.matchAll(/### Owner answers/g)].length,
    1,
    "one answer line in the description",
  );
  assert.match(parent.description, /- Spend on the paid API\? → Yes\n$/);
  assert.equal(parent.state, "Ready");
  assert.equal(h.issues["issue-13"]?.state, "Ready");
  assert.deepEqual(h.feed.openQuestions(), [], "the card is answered");
  assert.ok(h.feed.answerOf(question.id), "the answer item landed");
});

test("a retry whose parent already moved does not fail the Needs input precondition (review R2)", async () => {
  const h = await writerHarness(["issue-12", "issue-13"]);
  const question = h.feed.openQuestions()[0];
  assert.ok(question);
  // The parent move succeeds and the part move fails: on the retry the parent is in
  // Ready, so the first-attempt precondition would answer 409 resolved without the
  // recorded progress.
  h.linear.setFailedMove("issue-13");
  await assert.rejects(
    h.route.answer(question.id, { option: "Yes", idempotencyKey: "key-resume-2" }),
    /Linear refused the move/,
  );
  assert.equal(h.issues["issue-12"]?.state, "Ready");
  h.linear.setFailedMove(undefined);
  const answered = await h.route.answer(question.id, {
    option: "Yes",
    idempotencyKey: "key-resume-2",
  });
  assert.equal(answered.option, "Yes");
  assert.equal(h.issues["issue-13"]?.state, "Ready");
  assert.equal(h.linear.calls.comments.length, 1);
});

test("the sweep leaves a card alone while its answer is in flight (review R1)", async () => {
  const h = await writerHarness(["issue-12"]);
  const open = h.feed.openQuestions()[0];
  assert.ok(open);
  // The answer route claimed the question and moved the parent: a tick's sweep in that
  // window must not close the card as resolved outside.
  const parent = h.issues["issue-12"];
  assert.ok(parent, "the parent issue is in the fake Linear");
  h.feed.beginAnswer(open.id);
  parent.state = "Ready";
  await sweepResolvedOutside({ feed: h.feed, linear: h.linear, log: () => {} });
  assert.deepEqual(
    h.feed.openQuestions().map((q) => q.id),
    [open.id],
    "the claim holds the card open",
  );
  // The claim released, the sweep closes it.
  h.feed.endAnswer(open.id);
  await sweepResolvedOutside({ feed: h.feed, linear: h.linear, log: () => {} });
  assert.deepEqual(h.feed.openQuestions(), [], "the card closed once the claim lifted");
  const answer = h.feed.answerOf(open.id);
  assert.equal(answer?.resolvedOutside, true);
});

test("a plan answer writes the gated part before returning it to Ready", async () => {
  const h = await harness({
    "issue-12": { key: "MET-12", state: "In Progress" },
    "part-13": { key: "MET-13", state: "Needs input" },
  });
  const question = await h.feed.record({
    source: "plan",
    trigger: "taste_no_precedent",
    question: "Which mark?",
    issueKey: "MET-12",
    issueId: "issue-12",
    movedIssueIds: ["part-13"],
  });
  const detail = h.fake.detail.bind(h.fake);
  h.fake.detail = async (key) => {
    const record = await detail(key);
    if (key === "MET-13") return { ...record, description: "Part brief" };
    return { ...record, issue: { ...record.issue, state: "In Progress" } };
  };
  const route = answerer(h);
  await assert.rejects(route.answer(question.id, { answer: "Round", idempotencyKey: "pick" }), {
    code: "gate_pending",
  });
  assert.equal(h.fake.writes.length, 0);
  await h.feed.savePlanGateStage(question.id, "moved");
  const item = await route.answer(question.id, { answer: "\n Round \n", idempotencyKey: "pick" });
  assert.equal(item.answer, "Round");
  assert.deepEqual(
    h.fake.writes.map(({ kind, key }) => [kind, key]),
    [
      ["comment", "MET-12"],
      ["description", "MET-12"],
      ["description", "MET-13"],
      ["move", "MET-13"],
    ],
  );
  assert.match(h.fake.writes[2]?.description ?? "", /### Owner answers\n\n- Which mark\? → Round/);
});
