// The loop's question cards (MET-315): each D-011 escalation that carries a question
// appends one question item to the coordinator thread and publishes the durable event;
// a stop that asks no question records nothing; each tick closes the open questions whose
// issue left Needs input without a chat answer.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { ServerEvent } from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import { createEventBus } from "../server/events.ts";
import { openThreadStore } from "./chat-store.ts";
import {
  BODY,
  cleanupRoots,
  codeTriageReply,
  docsBody,
  fakeAdapter,
  memoryStore,
  nextRun,
  qaFixture,
  reviewFixture,
  setup,
  verdict,
} from "./loop-fakes.test-util.ts";
import { resetQaAppFailures } from "./qa.ts";
import { createQuestionFeed } from "./questions.ts";
import { resetReviewNotJudged } from "./review.ts";
import { partMarker } from "./split.ts";
import { emptyLoopState } from "./state.ts";

after(cleanupRoots);
beforeEach(() => {
  resetQaAppFailures();
  resetReviewNotJudged();
});

interface QuestionsHarness {
  feed: ReturnType<typeof createQuestionFeed>;
  store: ReturnType<typeof openThreadStore>;
  events: { type: string; data: unknown }[];
  reload: () => QuestionsHarness["feed"];
  dispose: () => Promise<void>;
}

/** A real feed over a temp thread, on a bus whose events the test keeps. */
async function questions(): Promise<QuestionsHarness> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-loop-questions-"));
  const store = openThreadStore({ home: dir, repoDir: "/repo", repoName: "harnessd" });
  const bus = createEventBus({ instanceId: "test" });
  const events: { type: string; data: unknown }[] = [];
  const realPublish = bus.publish.bind(bus);
  (bus as unknown as { publish: (event: ServerEvent) => void }).publish = (event) => {
    events.push(event);
    realPublish(event);
  };
  const feed = createQuestionFeed({ thread: store, bus, log: () => {} });
  return {
    feed,
    store,
    events,
    reload: () =>
      createQuestionFeed({
        thread: openThreadStore({ home: dir, repoDir: "/repo", repoName: "harnessd" }),
        bus,
        log: () => {},
      }),
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}

/** The thread's question items, read back through the store. */
function questionItems(h: QuestionsHarness) {
  return h.feed.openQuestions();
}

const grillEscalation = (options?: string[]) =>
  JSON.stringify({
    calls: [],
    escalation: {
      trigger: "money",
      question: "Spend on the paid API?",
      why: "It costs money.",
      ...(options === undefined ? {} : { options }),
    },
  });

test("a grill escalation appends a question item and publishes the durable event", async () => {
  const qs = await questions();
  const adapter = fakeAdapter({ grillReply: grillEscalation(["Yes", "No"]) });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(["One", "Two", "Three", "Four", "Five"]),
  });

  await t.loop.tick();

  const [question] = questionItems(qs);
  assert.ok(question, "the grill's question is in the thread");
  assert.equal(question.issueKey, parent.key);
  assert.equal(question.issueId, parent.id);
  assert.equal(question.trigger, "money");
  assert.deepEqual(question.options, ["Yes", "No"]);
  assert.equal(question.source, "grill");
  assert.deepEqual(question.movedIssueIds, [parent.id]);
  assert.deepEqual(
    qs.events.map((event) => event.type),
    ["coordinator.question"],
  );
  await qs.dispose();
});

test("a grill escalation without options opens a card with the free-text reply only", async () => {
  const qs = await questions();
  const adapter = fakeAdapter({ grillReply: grillEscalation() });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(["One", "Two", "Three", "Four", "Five"]),
  });

  await t.loop.tick();

  const [question] = questionItems(qs);
  assert.ok(question, "the question is recorded without options too");
  assert.equal(question.issueKey, parent.key);
  assert.equal(question.options, undefined);
  assert.equal(question.recommendation, undefined);
  await qs.dispose();
});

test("a review-decision escalate appends a question for the parent and the part", async () => {
  const qs = await questions();
  const fx = reviewFixture({ withQa: false });
  const adapter = fakeAdapter({
    reviewDecision: JSON.stringify({
      decision: "escalate",
      trigger: "public_api_data_model_or_protected_path",
      question: "May the part change the public API?",
      options: ["Change the public API", "Keep it internal"],
      recommendation: "Keep it internal.",
    }),
  });
  const t = setup({
    config: mergeLayers([
      {
        scope: "repo",
        dir: "/repo/.harnessd",
        settings: { limits: { max_concurrent: 1 } },
        agents: {},
        rules: [],
        skills: [],
        mcp: {},
        skillSettings: {},
      },
    ]),
    adapter,
    linear: fx.linear,
    store: memoryStore(fx.state),
    extra: { questions: qs.feed },
  });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({
      decision: "changes_requested",
      findings: [
        {
          file: "src/shape.ts",
          line: 4,
          severity: "blocking",
          why: "correctness",
          kind: "design",
          text: "This belongs in the review module.",
        },
      ],
    }),
  );
  await t.loop.idle();

  assert.equal(fx.parent.state, "Needs input");
  const [question] = questionItems(qs);
  assert.ok(question, "the review escalation's question is in the thread");
  assert.equal(question.source, "review");
  assert.equal(question.trigger, "public_api_data_model_or_protected_path");
  assert.deepEqual(question.options, ["Change the public API", "Keep it internal"]);
  assert.equal(question.recommendation, "Keep it internal.");
  assert.deepEqual(question.movedIssueIds, [fx.parent.id, fx.part.id]);
  assert.ok(qs.events.some((event) => event.type === "coordinator.question"));
  await qs.dispose();
});

test("a triage d011 escalation appends a question for the parent and the QA issue", async () => {
  const qs = await questions();
  const adapter = fakeAdapter({
    triageReply: (prompt) => {
      const reply = JSON.parse(codeTriageReply(prompt)) as {
        cases: Array<{ id: string; class: string; evidence: string }>;
      };
      for (const c of reply.cases) c.class = "d011";
      return JSON.stringify({
        ...reply,
        escalation: {
          trigger: "money",
          question: "Buy the paid plan for the API?",
          options: ["yes", "no"],
          recommendation: "no",
        },
      });
    },
  });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  const moveTo = t.linear.moveTo.bind(t.linear);
  t.linear.moveTo = async (issueId, state) => {
    if (state === "Needs input") {
      assert.deepEqual(questionItems(qs), [], "the card is unavailable before the move");
    }
    return moveTo(issueId, state);
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();

  assert.equal(parent.state, "Needs input");
  assert.equal(qa.state, "Needs input");
  const [question] = questionItems(qs);
  assert.ok(question, "the triage d011 question is in the thread");
  assert.equal(question.source, "triage");
  assert.equal(question.trigger, "money");
  assert.deepEqual(question.options, ["yes", "no"]);
  assert.equal(question.recommendation, "no");
  assert.deepEqual(question.movedIssueIds, [parent.id, qa.id]);
  assert.ok(qs.events.some((event) => event.type === "coordinator.question"));
  // The card is recorded only after both issues sit in Needs input (review R3): the QA
  // issue's move lands before the parent's.
  const moves = t.linear.moves.map((move) => `${move.key}:${move.state}`);
  const qaMoved = moves.indexOf(`${qa.key}:Needs input`);
  const parentMoved = moves.indexOf(`${parent.key}:Needs input`);
  assert.ok(qaMoved !== -1 && parentMoved !== -1, moves.join(", "));
  assert.ok(qaMoved < parentMoved, "the QA issue moved first");
  await qs.dispose();
});

test("a triage d011 parent record starts with the QA key, kept when a long question is cut (MET-440 R3)", async () => {
  const qs = await questions();
  const long = `Buy the paid plan for the API? ${"Context. ".repeat(60)}`;
  const adapter = fakeAdapter({
    triageReply: (prompt) => {
      const reply = JSON.parse(codeTriageReply(prompt)) as {
        cases: Array<{ id: string; class: string; evidence: string }>;
      };
      for (const c of reply.cases) c.class = "d011";
      return JSON.stringify({
        ...reply,
        escalation: {
          trigger: "money",
          question: long,
          options: ["yes", "no"],
          recommendation: "no",
        },
      });
    },
  });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();

  const records = (await t.memory.load()).needsInput ?? {};
  const reason = records[parent.id]?.reason ?? "";
  assert.ok(
    reason.startsWith(`QA ${qa.key} needs input: ${backend.key} needs an owner decision`),
    reason,
  );
  assert.equal(reason.length, 300, "the long question is cut, the QA key stays");
  assert.ok(records[qa.id]?.reason.startsWith(`${backend.key} needs an owner decision (money)`));
  await qs.dispose();
});

test("a triage d011 records no card when the parent's move to Needs input fails (review R2)", async () => {
  const qs = await questions();
  const adapter = fakeAdapter({
    triageReply: (prompt) => {
      const reply = JSON.parse(codeTriageReply(prompt)) as {
        cases: Array<{ id: string; class: string; evidence: string }>;
      };
      for (const c of reply.cases) c.class = "d011";
      return JSON.stringify({
        ...reply,
        escalation: {
          trigger: "money",
          question: "Buy the paid plan for the API?",
          options: ["yes", "no"],
          recommendation: "no",
        },
      });
    },
  });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  // The QA issue moves, but the parent's move fails: the card would be unanswerable
  // (its parent never reached Needs input), so no card is published.
  const originalMoveTo = t.linear.moveTo.bind(t.linear);
  t.linear.moveTo = async (issueId, state) => {
    if (issueId === parent.id && state === "Needs input") {
      throw new Error("Linear refused the parent move");
    }
    return originalMoveTo(issueId, state);
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();

  assert.equal(qa.state, "Needs input", "the QA move landed first");
  assert.equal(parent.state, "In Progress", "the parent never reached Needs input");
  assert.deepEqual(questionItems(qs), [], "no card when the parent move fails");
  assert.deepEqual(
    qs.events.filter((event) => event.type === "coordinator.question"),
    [],
    "no question event",
  );
  await qs.dispose();
});

test("a triage d011 records no card when the QA move to Needs input fails", async () => {
  const qs = await questions();
  const adapter = fakeAdapter({
    triageReply: (prompt) => {
      const reply = JSON.parse(codeTriageReply(prompt)) as {
        cases: Array<{ id: string; class: string; evidence: string }>;
      };
      for (const c of reply.cases) c.class = "d011";
      return JSON.stringify({
        ...reply,
        escalation: {
          trigger: "money",
          question: "Buy the paid plan for the API?",
          options: ["yes", "no"],
          recommendation: "no",
        },
      });
    },
  });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  // The QA issue's move to Needs input fails: no escalation and no card, so an answer
  // can never move the QA issue back while the triage still owes it Needs input.
  const originalMoveTo = t.linear.moveTo.bind(t.linear);
  t.linear.moveTo = async (issueId, state) => {
    if (issueId === qa.id && state === "Needs input") {
      throw new Error("Linear refused the QA move");
    }
    return originalMoveTo(issueId, state);
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();

  assert.deepEqual(questionItems(qs), [], "no card when the QA move fails");
  assert.deepEqual(
    qs.events.filter((event) => event.type === "coordinator.question"),
    [],
    "no question event",
  );
  assert.equal(parent.state, "In Progress", "the parent escalation never ran");
  assert.equal(t.pings.length, 0, "no notice");
  await qs.dispose();
});

test("a token-budget stop asks no question and records nothing", async () => {
  const qs = await questions();
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { token_budget: { S: 200, M: 200 } } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const { FakeLinear } = await import("./loop-fakes.test-util.ts");
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  // 50 input + 50 output + 1000 cached × 0.1 = 200 weighted: exactly the budget.
  const store = memoryStore({
    ...emptyLoopState(),
    usage: { [parent.id]: { input: 50, cached: 1000, output: 50 } },
  });
  const t = setup({ config, linear, store, adapter: fakeAdapter(), extra: { questions: qs.feed } });

  await t.loop.tick();

  assert.equal(parent.state, "Needs input");
  assert.deepEqual(questionItems(qs), [], "a budget stop records no question card");
  assert.deepEqual(
    qs.events.filter((event) => event.type === "coordinator.question"),
    [],
  );
  await qs.dispose();
});

test("each tick closes an open question whose issue left Needs input without a chat answer", async () => {
  const qs = await questions();
  const adapter = fakeAdapter({ grillReply: grillEscalation() });
  const t = setup({ adapter, extra: { questions: qs.feed } });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(["One", "Two", "Three", "Four", "Five"]),
  });

  await t.loop.tick();
  const [question] = questionItems(qs);
  assert.ok(question, "the grill's question is in the thread");
  const questionId = question.id;
  assert.equal(questionItems(qs).length, 1);

  // The owner moved the issue to Done in Linear; the next tick closes the card and no
  // grill runs again on a Done parent.
  parent.state = "Done";
  await t.loop.tick();

  assert.deepEqual(questionItems(qs), [], "the card is closed");
  const [answer] = qs.store.items.filter(
    (item): item is Extract<(typeof qs.store.items)[number], { type: "answer" }> =>
      item.type === "answer",
  );
  assert.ok(answer, "a resolvedOutside answer was appended");
  assert.equal(answer.resolvedOutside, true);
  assert.equal(answer.questionId, questionId);
  assert.ok(qs.events.some((event) => event.type === "coordinator.answer"));
  await qs.dispose();
});

test("a planned gate asks once after its blocker merges and a manual Ready move preserves the card", async (testContext) => {
  const qs = await questions();
  testContext.after(qs.dispose);
  const t = setup({ extra: { questions: qs.feed } });
  const parent = t.linear.add({ title: "Parent", state: "In Progress" });
  const blocker = t.linear.add({ title: "Sheet", state: "In Progress", parentId: parent.id });
  const part = t.linear.add({
    title: "Ship the mark",
    parentId: parent.id,
    description:
      partMarker("backend") +
      '\n**Owner gate**\n\nQuestion: "Which mark?"\nTrigger: taste_no_precedent\nOptions: ["Round","Square"]\nRecommendation: "Round"\n\n**Out of scope**\nThe sheet.',
  });
  await t.linear.createBlocksRelation(blocker.id, part.id);
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(part.state, "Ready");
  assert.equal(t.linear.comments.length, 0);
  blocker.state = "Done";
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(part.state, "Needs input");
  assert.equal(parent.state, "In Progress");
  const [question] = questionItems(qs);
  assert.equal(question?.source, "plan");
  assert.deepEqual(question?.movedIssueIds, [part.id]);
  assert.deepEqual(question?.options, ["Round", "Square"]);
  assert.equal(t.linear.comments.length, 1);
  assert.match(t.linear.comments[0]?.body ?? "", /Which mark\?/);
  assert.equal(t.pings.length, 1);

  part.state = "Ready";
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(part.state, "Ready");
  assert.equal(questionItems(qs).length, 1);
  assert.equal(t.logs.filter((line) => line === `${part.key} waits for an owner answer`).length, 1);

  const restarted = setup({ linear: t.linear, extra: { questions: qs.reload() } });
  assert.deepEqual((await restarted.loop.tick()).dispatched, []);
  assert.equal(questionItems(qs).length, 1);
  assert.equal(t.linear.comments.length, 1);
  assert.equal(restarted.pings.length, 0);

  parent.description += "\n\n### Owner answers\n\n- Which mark? → Round\n";
  part.state = "Needs input";
  const afterAnswer = setup({ linear: t.linear, extra: { questions: qs.reload() } });
  assert.deepEqual((await afterAnswer.loop.tick()).dispatched, [part.key]);
  assert.match(part.description, /### Owner answers\n\n- Which mark\? → Round/);
  assert.match(afterAnswer.adapter.runs()[0]?.prompt ?? "", /Which mark\? → Round/);
  (await nextRun(afterAnswer.adapter)).finish("ok");
  await afterAnswer.loop.idle();

  part.description = part.description.split("### Owner answers")[0] ?? "";
  parent.description = "";
  part.state = "Ready";
  const afterClosed = setup({ linear: t.linear, extra: { questions: qs.reload() } });
  assert.deepEqual((await afterClosed.loop.tick()).dispatched, []);
  assert.equal(part.state, "Ready");
  assert.equal(t.linear.comments.length, 2);
  assert.equal(t.linear.comments[1]?.key, parent.key);
  assert.match(t.linear.comments[1]?.body ?? "", /Owner answer to.*Which mark\?: Round/);
  assert.equal(afterClosed.pings.length, 0);
});

test("a builder no-change stop sends no chat question", async (testContext) => {
  const qs = await questions();
  testContext.after(qs.dispose);
  const t = setup({
    extra: { questions: qs.feed, ship: async () => ({ ok: false, error: "no changes" }) },
  });
  const parent = t.linear.add({ title: "Parent", state: "In Progress" });
  const part = t.linear.add({
    title: "Part",
    parentId: parent.id,
    description: partMarker("backend"),
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, "No changes: The brief condition holds.");
  await t.loop.idle();
  assert.equal(part.state, "Needs input");
  assert.equal(t.pings.length, 1);
  assert.deepEqual(qs.store.items, []);
});

const gateBody = `${partMarker("backend")}\n**Owner gate**\n\nQuestion: "Which mark?"\nTrigger: taste_no_precedent`;

test("a gate retries a failed question append and asks once", async (ctx) => {
  const qs = await questions();
  ctx.after(qs.dispose);
  const record = qs.feed.record.bind(qs.feed);
  let failed = false;
  qs.feed.record = async (input) => {
    if (!failed) {
      failed = true;
      throw new Error("question append failed");
    }
    return record(input);
  };
  const t = setup({ extra: { questions: qs.feed } });
  const part = t.linear.add({ title: "Part", description: gateBody });
  await t.loop.tick();
  await t.loop.tick();
  assert.equal(part.state, "Needs input");
  assert.equal(questionItems(qs).length, 1);
  assert.equal(t.linear.comments.length, 1);
  assert.equal(t.pings.length, 1);
});

test("a reload recovers a part moved to Needs input before its card was recorded", async (ctx) => {
  const qs = await questions();
  ctx.after(qs.dispose);
  const t = setup();
  const part = t.linear.add({ title: "Part", description: gateBody, state: "Needs input" });
  const feed = qs.reload();
  const restarted = setup({ linear: t.linear, extra: { questions: feed } });
  await restarted.loop.tick();
  await restarted.loop.tick();
  assert.equal(feed.openQuestions().length, 1);
  assert.equal(t.linear.comments.length, 1);
  assert.equal(restarted.pings.length, 1);
  assert.equal(part.state, "Needs input");
  assert.deepEqual(t.linear.moves, []);
});

for (const moveLanded of [false, true]) {
  test(`a reload finishes a recorded gate when the Needs input move ${moveLanded ? "landed" : "failed"}`, async (ctx) => {
    const qs = await questions();
    ctx.after(qs.dispose);
    const t = setup({ extra: { questions: qs.feed } });
    const part = t.linear.add({ title: "Part", description: gateBody });
    const moveTo = t.linear.moveTo.bind(t.linear);
    t.linear.moveTo = async (id, state) => {
      if (moveLanded) await moveTo(id, state);
      throw new Error("connection lost during move");
    };
    await t.loop.tick();
    assert.equal(part.state, moveLanded ? "Needs input" : "Ready");
    assert.equal(questionItems(qs).length, 1);
    assert.equal(t.linear.comments.length, 1);
    assert.deepEqual(t.pings, []);

    t.linear.moveTo = moveTo;
    const feed = qs.reload();
    const restarted = setup({ linear: t.linear, extra: { questions: feed } });
    await restarted.loop.tick();
    await restarted.loop.tick();
    assert.equal(part.state, "Needs input");
    assert.equal(feed.openQuestions().length, 1);
    assert.equal(t.linear.comments.length, 1);
    assert.equal(restarted.pings.length, 1);
    assert.equal(t.linear.moves.filter(({ state }) => state === "Needs input").length, 1);
  });
}

test("a blank or unrelated Linear answer leaves the gate and its card open", async (ctx) => {
  const qs = await questions();
  ctx.after(qs.dispose);
  const t = setup({ extra: { questions: qs.feed } });
  const part = t.linear.add({ title: "Part", description: gateBody });
  await t.loop.tick();
  for (const entry of [
    "",
    "- Which mark? →   ",
    "- Which color? → Blue",
    "- Which mark? →\n\n```markdown\n- Which color? → Blue\n```",
  ]) {
    part.description = `${gateBody}\n\n### Owner answers\n\n${entry}`;
    assert.deepEqual((await t.loop.tick()).dispatched, []);
    assert.equal(questionItems(qs).length, 1);
    assert.equal(part.state, "Needs input");
  }
  part.description += "\n\n- Which mark? → Round";
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.equal(questionItems(qs).length, 0);
  const answer = qs.store.items.find((item) => item.type === "answer");
  assert.equal(answer?.answer, "Round");
  (await nextRun(t.adapter)).finish("ok");
  await t.loop.idle();
});

test("a gated child waits for its split parent to leave Needs input", async (ctx) => {
  const qs = await questions();
  ctx.after(qs.dispose);
  const state = emptyLoopState();
  const { FakeLinear } = await import("./loop-fakes.test-util.ts");
  const linear = new FakeLinear();
  const parent = linear.add({ title: "Parent", state: "Needs input" });
  const blocker = linear.add({ title: "Blocker", state: "Done", parentId: parent.id });
  const part = linear.add({ title: "Part", parentId: parent.id, description: gateBody });
  const qa = linear.add({ title: "QA", parentId: parent.id, description: partMarker("qa") });
  await linear.createBlocksRelation(blocker.id, part.id);
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [blocker.id, part.id],
      qa: qa.id,
      at: "2026-12-01T00:00:00Z",
    },
  };
  const t = setup({ linear, store: memoryStore(state), extra: { questions: qs.feed } });
  await t.loop.tick();
  assert.equal(part.state, "Ready");
  assert.equal(linear.comments.length, 0);
  assert.deepEqual(questionItems(qs), []);
  assert.deepEqual(t.pings, []);
  parent.state = "In Progress";
  await t.loop.tick();
  await t.loop.tick();
  assert.equal(part.state, "Needs input");
  assert.equal(questionItems(qs).length, 1);
  assert.equal(linear.comments.length, 1);
  assert.equal(t.pings.length, 1);
});
