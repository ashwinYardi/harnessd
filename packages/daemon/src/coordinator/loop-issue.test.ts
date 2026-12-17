import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { mergeLayers } from "../config/merge.ts";
import { parseDoneWhen } from "../linear/parse.ts";
import { createEventBus } from "../server/events.ts";
import { openThreadStore } from "./chat-store.ts";
import {
  BODY,
  cleanupRoots,
  codeTriageReply,
  fakeAdapter,
  grilled,
  nextRun,
  plan,
  setup,
  verdict,
} from "./loop-fakes.test-util.ts";
import type { PlanPart } from "./plan.ts";
import { resetQaAppFailures } from "./qa.ts";
import { createQuestionFeed } from "./questions.ts";
import { resetReviewNotJudged } from "./review.ts";
import {
  formatSelfDescription,
  ISSUE_AS_FILED,
  originalDescription,
  partMarker,
  SELF_PLAN_LINE,
} from "./split.ts";

import type { LoopState } from "./state.ts";

const AT = "2026-11-23T10:00:00.000Z";

after(cleanupRoots);
beforeEach(() => {
  resetQaAppFailures();
  resetReviewNotJudged();
});

/** Every triaged case gets this class, with the extra reply fields (D-068). */
function allAs(cls: string, extra: Record<string, unknown> = {}) {
  return (prompt: string) => {
    const reply = JSON.parse(codeTriageReply(prompt)) as {
      cases: Array<{ id: string; class: string; evidence: string }>;
    };
    for (const c of reply.cases) c.class = cls;
    return JSON.stringify({ ...reply, ...extra });
  };
}

/** A real question feed over a temp thread, so a tick can close an answer card. */
async function questionFeed() {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-loop-issue-"));
  const thread = openThreadStore({ home: dir, repoDir: "/repo", repoName: "harnessd" });
  const feed = createQuestionFeed({
    thread,
    bus: createEventBus({ instanceId: "test" }),
    log: () => {},
  });
  return { feed, dispose: () => rm(dir, { recursive: true, force: true }) };
}

/** An issue built on itself with a shipped PR #7 and an approved reviewer at sha7 (D-110). */
function selfFixture(t: ReturnType<typeof setup>, state = "In Review", role = "backend") {
  const issue = t.linear.add({ title: "P", state, description: BODY("M") });
  const part: PlanPart = {
    role,
    title: "P",
    size: "M",
    level: "senior",
    goal: "Ship it.",
    doneWhen: [1, 2],
    files: ["src/backend.ts"],
    signatures: [],
    steps: ["Do it."],
    tests: ["src/backend.test.ts: works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "Other work.",
    doNotTouch: ["Other work."],
    scopeReason: "Code with a review and repo QA.",
  };
  const doneWhen = ["Works", "Has tests"];
  issue.description = formatSelfDescription({
    issue: { description: BODY("M") },
    part,
    doneWhen,
  });
  const loopState = t.memory.state as LoopState;
  loopState.splits = {
    ...(loopState.splits ?? {}),
    [issue.id]: {
      key: issue.key,
      parts: [issue.id],
      self: true,
      files: ["src/backend.ts"],
      at: AT,
    },
  };
  loopState.partPlans = {
    ...(loopState.partPlans ?? {}),
    [issue.id]: {
      parentId: issue.id,
      parentKey: issue.key,
      key: issue.key,
      index: 0,
      plan: part,
      doneWhen,
      calls: [],
      version: 1,
      at: AT,
    },
  };
  loopState.shipped = {
    ...(loopState.shipped ?? {}),
    [issue.id]: {
      key: issue.key,
      branch: issue.key.toLowerCase(),
      prUrl: "https://github.test/o/r/pull/7",
      at: AT,
    },
  };
  loopState.reviewerHeads = {
    ...(loopState.reviewerHeads ?? {}),
    [issue.id]: { sha: "sha7", verdict: "approved", findings: [], at: AT },
  };
  t.gh.open(issue.key, 7);
  return { issue, part };
}

test("a one-part plan builds on the issue and the next tick dispatches the builder (D-110)", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter, extra: { legacySplit: false } });
  const issue = t.linear.add({ title: "P", description: BODY("S") });

  await t.loop.tick();

  assert.deepEqual(t.linear.created, []);
  assert.ok(issue.description.startsWith("harnessd part: backend"));
  assert.ok(issue.description.includes(SELF_PLAN_LINE));
  const split = t.memory.state.splits?.[issue.id];
  assert.equal(split?.self, true);
  assert.deepEqual(split?.parts, [issue.id]);
  assert.ok(t.memory.state.partPlans?.[issue.id]);
  const planComments = t.linear.comments.filter((c) => c.body.startsWith("**harnessd plan**"));
  assert.equal(planComments.length, 1);

  await t.loop.tick();
  const builder = t.adapter.runs().find((run) => run.title.startsWith(issue.key));
  assert.ok(builder, "the builder runs on the issue");
  assert.equal(issue.state, "In Progress");
});

test("a two-part plan files sibling issues in Backlog and narrows the issue Done when (D-110)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["backend", "S", "Docs"]) },
  });
  const t = setup({ adapter, extra: { legacySplit: false } });
  const issue = t.linear.add({ title: "P", description: BODY("S") });

  await t.loop.tick();

  assert.equal(t.linear.created.length, 1);
  const sibling = t.linear.byKey(t.linear.created[0] as string);
  assert.equal(sibling.state, "Backlog");
  assert.ok(sibling.description.includes(`Split from [${issue.key}](`));
  assert.equal(t.linear.related.length, 1);
  assert.deepEqual(t.memory.state.splits?.[issue.id]?.siblings, [sibling.key]);
  assert.deepEqual(
    parseDoneWhen(issue.description).map((item) => item.text),
    ["Works"],
  );
});

test("a failed sibling create writes no body that tick and finishes on the next tick (D-110)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["backend", "S", "Docs"]) },
  });
  const t = setup({ adapter, extra: { legacySplit: false } });
  const issue = t.linear.add({ title: "P", description: BODY("S") });
  const create = t.linear.createIssue.bind(t.linear);
  let fail = true;
  t.linear.createIssue = async (input) => {
    if (fail) {
      fail = false;
      throw new Error("Linear said no");
    }
    return create(input);
  };

  await t.loop.tick();
  assert.equal(
    t.linear.descriptions.filter((entry) => entry.key === issue.key).length,
    0,
    "no body write that tick",
  );
  assert.equal(t.memory.state.splits?.[issue.id]?.pendingSiblings?.length, 1);
  assert.ok(
    t.logs.some((line) => line.includes("could not file a sibling issue, retrying next tick")),
  );

  await t.loop.tick();
  assert.equal(t.memory.state.splits?.[issue.id]?.pendingSiblings, undefined);
  assert.equal(t.memory.state.splits?.[issue.id]?.siblings?.length, 1);
  assert.ok(issue.description.startsWith("harnessd part: backend"));
});

test("an epic is never grilled and logs one line over two ticks (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const epic = t.linear.add({ title: "Epic", state: "Ready", description: BODY("M") });
  t.linear.add({ title: "Child", state: "Backlog", parentId: epic.id, description: "**Why**\nx" });

  await t.loop.tick();
  await t.loop.tick();

  assert.deepEqual(grilled(t), []);
  assert.equal(t.logs.filter((line) => line.includes("is an epic")).length, 1);
});

test("QA as a stage runs on the issue and records one merge entry (D-110)", async () => {
  const adapter = fakeAdapter();
  const t = setup({ adapter, extra: { legacySplit: false } });
  const { issue } = selfFixture(t);

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [issue.key]);
  const run = t.adapter.tasks.find((task) => task.id.startsWith(issue.key));
  assert.ok(run, "QA starts with the issue key");
  assert.ok(run.title.includes(issue.key));

  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, true, true, true));
  await t.loop.idle();

  assert.deepEqual(
    t.linear.moves.filter(
      (move) => move.key === issue.key && (move.state === "In Progress" || move.state === "Ready"),
    ),
    [],
    "the issue is never moved to In Progress or Ready",
  );
  assert.equal(t.memory.state.merges?.length, 1);
  const entry = t.memory.state.merges?.[0];
  assert.equal(entry?.qaId, issue.id);
  assert.equal(entry?.parentId, issue.id);
});

test("a stage QA D-011 answer leaves the issue In Review and reruns QA (D-110)", async (ctx) => {
  const qs = await questionFeed();
  ctx.after(qs.dispose);
  const adapter = fakeAdapter({
    triageReply: allAs("d011", {
      escalation: {
        trigger: "money",
        question: "Buy the paid plan for the API?",
        options: ["yes", "no"],
        recommendation: "no",
      },
    }),
  });
  const t = setup({ adapter, extra: { legacySplit: false, questions: qs.feed } });
  const { issue } = selfFixture(t);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(false, true, true, true));
  await t.loop.idle();

  assert.equal(issue.state, "Needs input");
  const [question] = qs.feed.openQuestions();
  assert.ok(question, "the D-011 question is in the thread");
  assert.deepEqual(
    question.movedIssueIds,
    [],
    "a chat answer does not move the self issue to Ready",
  );
  assert.match(t.memory.state.needsInput?.[issue.id]?.next ?? "", /In Review to run QA again/);

  // The owner answers in Linear and moves the issue to In Review (the next step).
  issue.description += `\n\n### Owner answers\n\n- ${question.question} → yes\n`;
  issue.state = "In Review";
  const before = t.adapter.tasks.length;
  const report = await t.loop.tick();

  assert.equal(issue.state, "In Review");
  assert.deepEqual(report.dispatched, [issue.key]);
  assert.equal(qs.feed.openQuestions().length, 0, "the answer closes the card");
  const started = t.adapter.tasks.slice(before);
  assert.ok(
    started.some((task) => task.id.includes("-qa-")),
    "a new QA run starts",
  );
  assert.ok(!started.some((task) => task.id === `${issue.key}-1`), "no builder run starts");
});

test("a stage QA approval merges the issue and moves it to Done (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, true, true, true));
  await t.loop.idle();
  assert.equal(t.memory.state.merges?.length, 1);

  const report = await t.loop.tick();

  assert.deepEqual(report.merged, [issue.key]);
  assert.equal(issue.state, "Done");
  assert.deepEqual(
    t.gh.merges.map((merge) => merge.number),
    [7],
  );
  assert.deepEqual(t.memory.state.merges, []);
  const mergeComments = t.linear.comments.filter((c) => c.body.includes("**harnessd merge**"));
  assert.equal(mergeComments.length, 1);
  assert.match(mergeComments[0]?.body ?? "", /merged at `sha7`/);
  assert.ok(!mergeComments.some((c) => c.body.includes("every part is merged")));
  assert.ok(t.logs.includes(`${issue.key}: merged, Done`));
});

test("a stage QA send-back moves the issue to Ready and reruns its builder (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(false, true, true, true));
  await t.loop.idle();

  assert.equal(issue.state, "Ready");
  assert.equal(t.memory.state.qaFailures?.[issue.id], 1);
  assert.equal(
    t.linear.moves.filter((move) => move.key === issue.key && move.state === "Ready").length,
    1,
  );
  const comments = t.linear.comments.filter((c) => c.key === issue.key).map((c) => c.body);
  assert.ok(comments.some((body) => body.includes("changes requested")));
  assert.ok(!comments.some((body) => body.includes("did not pass")));

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [issue.key]);
  assert.equal(issue.state, "In Progress");
  assert.ok(t.adapter.tasks.some((task) => task.id === `${issue.key}-1`));
});

test("a 4th failed QA round on a self issue moves it to Needs input once and stops (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t);
  t.memory.state.qaFailures = { [issue.id]: 3 };
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(false, true, true, true));
  await t.loop.idle();

  assert.equal(issue.state, "Needs input");
  assert.deepEqual(
    t.linear.moves.filter((move) => move.key === issue.key && move.state === "Needs input"),
    [{ key: issue.key, state: "Needs input" }],
  );
  assert.deepEqual(
    t.linear.moves.filter((move) => move.key === issue.key && move.state === "Ready"),
    [],
  );
  assert.deepEqual(t.memory.state.qaFailures, {});
  const comments = t.linear.comments.filter((c) => c.key === issue.key).map((c) => c.body);
  assert.ok(
    comments.some((body) => body.includes("is in Needs input") && body.includes("4 times")),
  );
  assert.ok(!comments.some((body) => body.includes("did not pass")));
  assert.match(t.memory.state.needsInput?.[issue.id]?.next ?? "", /In Review to run QA again/);
  assert.equal(t.pings.length, 1);
  const tasks = t.adapter.tasks.length;
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(t.adapter.tasks.length, tasks);
});

test("a restart drops an interrupted stage QA entry and moves nothing to Ready (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t, "In Review");
  t.memory.state.inFlight = [
    {
      issueId: issue.id,
      issueKey: issue.key,
      role: "qa",
      agent: "qa",
      worktree: "",
      branch: "",
      startedAt: AT,
      pid: 4242,
    },
  ];

  await t.loop.tick();

  assert.deepEqual(
    t.linear.moves.filter((move) => move.key === issue.key && move.state === "Ready"),
    [],
  );
  assert.ok(t.memory.state.inFlight.every((entry) => entry.startedAt !== AT));
  assert.ok(t.logs.some((line) => line.includes("interrupted QA dropped")));
});

test("an old split record on a Ready parent still finishes on the old path (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const parent = t.linear.add({ title: "P", state: "Ready", description: BODY("M") });
  const part = t.linear.add({
    title: "API",
    state: "Ready",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    state: "Ready",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.linear.relations.push({ blocker: part.id, blocked: qa.id });
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: qa.id,
      files: ["src/backend.ts"],
      at: AT,
    },
  };

  await t.loop.tick();

  assert.equal(
    t.linear.descriptions.filter((entry) => entry.key === parent.key).length,
    0,
    "no body write on the parent",
  );
  assert.equal(parent.state, "In Progress");
});

test("a self issue that reports plan wrong gets one re-plan and keeps the issue as filed (D-110)", async () => {
  const adapter = fakeAdapter({
    planReplies: {
      "MET-100": [plan(["backend", "S", "API"]), plan(["backend", "S", "Re-plan API"])],
    },
  });
  const t = setup({ adapter, extra: { legacySplit: false } });
  const issue = t.linear.add({ title: "P", description: BODY("S") });
  await t.loop.tick();
  await t.loop.tick();
  const afterPlan = originalDescription(issue.description);
  assert.deepEqual(afterPlan, BODY("S").trim());

  const run = await nextRun(t.adapter);
  run.finish("ok", undefined, "plan wrong: x");
  await t.loop.idle();
  assert.equal(issue.state, "Ready");

  await t.loop.tick();

  assert.equal(t.adapter.tasks.filter((task) => task.id === `plan-${issue.key}`).length, 2);
  assert.ok(issue.description.startsWith("harnessd part: backend"));
  assert.equal(issue.description.split(ISSUE_AS_FILED)[1]?.trim(), afterPlan);
  assert.equal(originalDescription(issue.description), afterPlan);
});

test("two self issues with max_parents = 1 make the second builder wait (D-110)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 1 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const t = setup({ config, extra: { legacySplit: false } });
  const first = selfFixture(t, "Ready");
  const second = selfFixture(t, "Ready");
  const splits = t.memory.state.splits ?? {};
  const firstRecord = splits[first.issue.id];
  const secondRecord = splits[second.issue.id];
  assert.ok(firstRecord);
  assert.ok(secondRecord);
  splits[first.issue.id] = { ...firstRecord, at: "2026-11-23T09:00:00.000Z" };
  splits[second.issue.id] = { ...secondRecord, at: AT };

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, [first.issue.key]);
  assert.ok(t.logs.some((line) => line.startsWith(`${second.issue.key} waits`)));
});

test("a self issue whose marker names a role not in config moves to Needs input with no plan rewrite (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t, "Ready", "ghost");
  await t.loop.tick();
  await t.loop.tick();

  assert.equal(issue.state, "Needs input");
  assert.equal(t.linear.comments.filter((c) => c.body.startsWith("**harnessd plan**")).length, 0);
  assert.equal(t.linear.descriptions.filter((entry) => entry.key === issue.key).length, 0);
  const logLine = `${issue.key}: role ghost is not in config; moved to Needs input`;
  assert.equal(t.logs.filter((line) => line === logLine).length, 1, t.logs.join("\n"));
});

test("a Ready self issue without a split record rebuilds it from the stored plan and dispatches (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t, "Ready");
  delete t.memory.state.splits?.[issue.id];
  assert.ok(t.memory.state.partPlans?.[issue.id]);

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, [issue.key]);
  assert.equal(issue.state, "In Progress");
  const split = t.memory.state.splits?.[issue.id];
  assert.equal(split?.self, true);
  assert.deepEqual(split?.parts, [issue.id]);
  assert.deepEqual(split?.files, ["src/backend.ts"]);
  assert.ok(t.adapter.tasks.some((task) => task.id === `${issue.key}-1`));
});

test("a Ready self issue without a split record or stored plan moves to Needs input unchanged (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t, "Ready");
  delete t.memory.state.splits?.[issue.id];
  delete t.memory.state.partPlans?.[issue.id];
  const before = issue.description;

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, []);
  assert.equal(issue.state, "Needs input");
  assert.equal(issue.description, before, "the body is not stripped");
  assert.ok(
    t.logs.some(
      (line) =>
        line.includes(`${issue.key}:`) &&
        line.includes("no stored plan") &&
        line.includes("Needs input"),
    ),
    t.logs.join("\n"),
  );
  assert.equal(t.linear.descriptions.filter((entry) => entry.key === issue.key).length, 0);
  assert.ok(!t.adapter.tasks.some((task) => task.title.startsWith(issue.key)));
});

test("a failed plan comment is retried with the real reason before the body write (D-110)", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter, extra: { legacySplit: false } });
  const issue = t.linear.add({ title: "P", description: BODY("S") });
  const order: string[] = [];
  const comment = t.linear.comment.bind(t.linear);
  let fail = true;
  t.linear.comment = async (issueId, body) => {
    if (issueId === issue.id && body.startsWith("**harnessd plan**")) {
      if (fail) {
        fail = false;
        throw new Error("Linear refused the comment");
      }
      order.push("comment");
    }
    return comment(issueId, body);
  };
  const updateDescription = t.linear.updateDescription.bind(t.linear);
  t.linear.updateDescription = async (issueId, description) => {
    order.push("description");
    return updateDescription(issueId, description);
  };

  await t.loop.tick();
  assert.equal(t.linear.descriptions.filter((entry) => entry.key === issue.key).length, 0);
  assert.ok(t.logs.some((line) => line.includes("split failed, retrying next tick")));

  await t.loop.tick();
  const planComments = t.linear.comments.filter((c) => c.body.startsWith("**harnessd plan**"));
  assert.equal(planComments.length, 1);
  assert.match(planComments[0]?.body ?? "", /Reason: The work does not fit one M part\.\n$/);
  assert.deepEqual(order, ["comment", "description"]);
  assert.equal(t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length, 1);
});

test("a failed related relation is stored and retried once on the next tick (D-110)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["backend", "S", "Docs"]) },
  });
  const t = setup({ adapter, extra: { legacySplit: false } });
  const issue = t.linear.add({ title: "P", description: BODY("S") });
  const relate = t.linear.createRelatedRelation.bind(t.linear);
  let attempts = 0;
  t.linear.createRelatedRelation = async (issueId, relatedId) => {
    attempts += 1;
    if (attempts === 1) throw new Error("Linear refused the relation");
    return relate(issueId, relatedId);
  };

  await t.loop.tick();
  assert.equal(t.linear.related.length, 0);
  assert.equal(t.linear.created.length, 1);
  const sibling = t.linear.byKey(t.linear.created[0] as string);
  const record = t.memory.state.splits?.[issue.id] as
    | { pendingRelations?: Array<{ id: string; key: string }> }
    | undefined;
  assert.deepEqual(record?.pendingRelations, [{ id: sibling.id, key: sibling.key }]);

  await t.loop.tick();
  assert.equal(attempts, 2);
  assert.deepEqual(t.linear.related, [{ issue: issue.id, related: sibling.id }]);
  assert.equal(t.linear.created.length, 1, "the sibling is filed once");
  const after = t.memory.state.splits?.[issue.id] as
    | { pendingRelations?: Array<{ id: string; key: string }> }
    | undefined;
  assert.equal(after?.pendingRelations, undefined);
});

test("an old split parent whose parts are all canceled and has a human child is skipped as an epic (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const parent = t.linear.add({ title: "P", state: "Ready", description: BODY("M") });
  const part = t.linear.add({
    title: "API",
    state: "Canceled",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  t.linear.add({
    title: "Human",
    state: "Backlog",
    parentId: parent.id,
    description: "**Why**\nhuman child",
  });
  t.memory.state.splits = {
    [parent.id]: { key: parent.key, parts: [part.id], at: AT },
  };

  await t.loop.tick();
  await t.loop.tick();

  assert.deepEqual(grilled(t), []);
  assert.equal(t.logs.filter((line) => line.includes("is an epic")).length, 1);
  assert.equal(parent.state, "Ready");
});
