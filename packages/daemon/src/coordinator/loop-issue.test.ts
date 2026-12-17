import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLayers } from "../config/merge.ts";
import { parseDoneWhen } from "../linear/parse.ts";
import {
  BODY,
  fakeAdapter,
  grilled,
  nextRun,
  plan,
  setup,
  verdict,
} from "./loop-fakes.test-util.ts";
import type { PlanPart } from "./plan.ts";
import {
  formatSelfDescription,
  ISSUE_AS_FILED,
  originalDescription,
  partMarker,
  SELF_PLAN_LINE,
} from "./split.ts";

import type { LoopState } from "./state.ts";

const AT = "2026-11-23T10:00:00.000Z";

/** An issue built on itself with a shipped PR #7 and an approved reviewer at sha7 (D-110). */
function selfFixture(t: ReturnType<typeof setup>, state = "In Review") {
  const issue = t.linear.add({ title: "P", state, description: BODY("M") });
  const part: PlanPart = {
    role: "backend",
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

test("a restart drops an interrupted stage QA entry and moves nothing to Ready (D-110)", async () => {
  const t = setup({ adapter: fakeAdapter(), extra: { legacySplit: false } });
  const { issue } = selfFixture(t, "In Progress");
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
