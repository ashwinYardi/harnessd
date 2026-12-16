import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type AdapterEvent,
  type AgentLayerEntry,
  DEFAULT_WORKFLOW,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type LimitRead,
  type LinearTickMetric,
  limitAvailableLine,
  limitHoldLine,
  limitRoomLine,
  type RunResult,
  type Task,
  type WorkflowStage,
  type WorkflowStateName,
  weightedTokens,
} from "@harnessd/shared";
import { createAntigravityAdapter } from "../adapters/antigravity.ts";
import { createClaudeCodeAdapter } from "../adapters/claude-code.ts";
import { createGrokAdapter } from "../adapters/grok.ts";
import { createLimitReader } from "../adapters/limit-read.ts";
import { loadConfig } from "../config/load.ts";
import { mergeLayers } from "../config/merge.ts";
import { createFilePauseStore, createPauseController } from "../control/pause.ts";
import type { GitHub } from "../github/client.ts";
import { LinearError } from "../linear/client.ts";
import type { SelfUpdateResult, SelfUpdateTarget } from "../selfupdate/index.ts";
import { createEventBus } from "../server/events.ts";
import type { ApiRequest } from "../server/router.ts";
import { createBoardSource } from "../server/ui.ts";
import { setupRoutes } from "../setup/routes.ts";
import { createGitWorktrees } from "../worktrees/index.ts";
import {
  createFileHoldStore,
  createMemoryHoldStore,
  holdsPath,
  importLegacyHolds,
  legacyHoldFiles,
} from "./holds.ts";
import { FIRST_BACKOFF_MS, type HoldEvent } from "./limits.ts";
import {
  type CoordinatorLoop,
  checkNormalizedDoneWhen,
  HoldImportPendingError,
  LIMIT_MESSAGE_MAX,
  type LoopSelfUpdate,
  type LoopSnapshot,
  limitMessageLine,
  RESUMED_RUN_NOTE,
  systemClock,
  tokenBudgetFor,
  tokenSumOf,
} from "./loop.ts";
import {
  BODY,
  briefPart,
  cleanupRoots,
  docsBody,
  type FakeIssue,
  FakeLinear,
  fakeAdapter,
  fakeGitHub,
  fakeWorktrees,
  git,
  grilled,
  memoryStore,
  nextRun,
  ONE_AT_A_TIME,
  plan,
  planWithFiles,
  planWithoutReason,
  qaFixture,
  reviewFixture,
  roleOf,
  roots,
  settle,
  setup,
  TEST_GIT_TIMEOUT_MS,
  trackShippedPart,
  verdict,
} from "./loop-fakes.test-util.ts";
import { createLinearTickMetrics, type LinearTickRecorder } from "./metrics.ts";
import {
  clearNeedsInput,
  NEXT_STEP,
  qaParentReason,
  recordNeedsInput,
  upperFirst,
} from "./needs-input.ts";
import type { PlanPart } from "./plan.ts";
import { resetReviewNotJudged } from "./review.ts";
import { createScheduler } from "./scheduler.ts";
import { type ShipInput, type ShipResult, type ShipRun, shipPart } from "./ship.ts";
import { partMarker, readPartLevel, readPartMarker } from "./split.ts";
import {
  createFileLoopStore,
  emptyLoopState,
  type LoopState,
  type LoopStore,
  parseLoopState,
} from "./state.ts";
import type { TickIssue } from "./tick-read.ts";
import type { WorkflowStore, WorkflowVersion } from "./workflow-store.ts";

after(cleanupRoots);

// --- tests -----------------------------------------------------------------

test("a run finishing after a source switch settles on the source that dispatched it (MET-460 R4)", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "P", labels: ["coordinator"], description: BODY("S") });

  await t.loop.tick();
  const backend = t.linear.children(parent).find((child) => roleOf(child) === "backend");
  assert.ok(backend, "the split made a backend part");

  // The Project adopts a new source while its Markdown build is still running.
  const next = new FakeLinear();
  t.loop.refreshSource(next);
  adapter.pending[0]?.finish("ok");
  await t.loop.idle();

  assert.deepEqual(
    t.linear.moves.filter((move) => move.key === backend.key).at(-1),
    { key: backend.key, state: "In Review" },
    "the completion move went to the source that dispatched the run",
  );
  assert.deepEqual(next.moves, [], "the new source never sees the old run");
});

test("a Ready issue splits into backend and frontend parts plus a QA part they block", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API for avatars"], ["frontend", "M", "Avatar UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator", "p1"] });
  parent.description = BODY("M");

  const report = await t.loop.tick();

  const children = t.linear.children(parent);
  assert.deepEqual(children.map(roleOf), ["backend", "frontend", "qa"]);
  const [backend, frontend, qa] = children as [FakeIssue, FakeIssue, FakeIssue];
  assert.equal(backend.title, "API for avatars");
  assert.equal(qa.title, "QA: Agents show avatars");
  for (const child of children) {
    assert.deepEqual(child.labels, ["coordinator"], "only the area label is copied");
    assert.match(child.description, /\*\*Why\*\*\n/);
    assert.match(child.description, /\*\*Done when\*\*\n- \[ \] /);
  }
  assert.match(backend.description, /- \[ \] Works/);
  assert.match(frontend.description, /- \[ \] Has tests/);
  assert.match(backend.description, /\*\*Why\*\*\nThe loop needs it\./);
  assert.match(qa.description, /- \[ \] Works \(verified\)/);
  assert.match(backend.description, /\*\*Size\*\*: S/);
  assert.match(frontend.description, /\*\*Size\*\*: M/);
  assert.deepEqual(t.linear.relations, [
    { blocker: backend.id, blocked: qa.id },
    { blocker: frontend.id, blocked: qa.id },
    { blocker: backend.id, blocked: frontend.id },
  ]);
  assert.equal(parent.state, "In Progress");
  assert.equal(report.split[0], parent.key);
  const splitComment = t.linear.comments.find((c) => c.body.startsWith("**Coordinator split**"));
  assert.match(splitComment?.body ?? "", new RegExp(`${qa.key} qa \\(M\\): blocked by`));
  assert.match(splitComment?.body ?? "", /Reason: The work does not fit/);

  // The grill ran first and its comment came before the split comment.
  assert.ok(t.adapter.tasks[0]?.id.startsWith("grill-"));
  assert.ok(t.adapter.tasks[1]?.id.startsWith("plan-"));
  assert.ok(t.linear.comments[0]?.body.startsWith("**Coordinator grill**"));
  assert.ok(
    !t.logs.some((line) => line.includes("old parts not reused")),
    "no old-parts line when the parent had no marked children",
  );

  // Serial parts: only part 1 runs; part 2 waits until part 1 is merged.
  assert.deepEqual(report.dispatched, [backend.key]);
  const runs = t.adapter.runs();
  assert.deepEqual(
    runs.map((r) => [r.id, r.budgetMs]),
    [[`${backend.key}-1`, 30 * 60_000]],
  );
  assert.match(runs[0]?.prompt ?? "", /You are backend, the harnessd backend agent\./);
  assert.match(runs[0]?.prompt ?? "", /Do not run `git commit`, `git push` or `gh pr create`/);
  assert.equal(t.adapter.pending[0]?.cwd, `/wt/${backend.key}`);
  assert.equal(backend.state, "In Progress");
  assert.equal(qa.state, "Ready");
  assert.deepEqual(t.loop.running(), [backend.key]);
  assert.equal(t.memory.state.inFlight.length, 1);
});

test("a 5-item docs ticket is normalized, commented and planned from the new list (MET-252)", async () => {
  const filed = [
    "Records the self-hosting run",
    "Names every break",
    "Sets the next step",
    "Lists the open questions",
    "Links the PR",
  ];
  const normalized = [
    "Records the self-hosting run and names every break",
    "Sets the next step",
    "Lists the open questions and links the PR",
  ];
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({ calls: [], escalation: null, normalizedDoneWhen: normalized }),
    plans: {
      "MET-100": JSON.stringify({
        parts: [
          {
            ...briefPart("backend", "S", "Record the run", [1, 2, 3]),
            files: ["docs/dogfood.md"],
          },
        ],
        reason: "One docs part.",
      }),
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Record the self-hosting run",
    labels: ["coordinator", "p1"],
    description: docsBody(filed),
  });

  const report = await t.loop.tick();

  assert.equal(t.linear.descriptions.length, 1, "one description update");
  assert.equal(t.linear.descriptions[0]?.key, parent.key);
  const description = t.linear.descriptions[0]?.description ?? "";
  assert.match(description, /- \[ \] Records the self-hosting run and names every break/);
  assert.match(description, /- \[ \] Lists the open questions and links the PR/);
  assert.doesNotMatch(description, /- \[ \] Links the PR/, "the old checklist is replaced");

  const comment = t.linear.comments.find((c) =>
    c.body.startsWith("**Coordinator**: normalized Done when"),
  );
  assert.ok(comment, "the old/new comment is posted");
  assert.match(
    comment.body,
    /^\*\*Coordinator\*\*: normalized Done when \(reversible ticket clarification, D-011\)\. Old:\n/,
  );
  for (const item of filed) assert.ok(comment.body.includes(`- [ ] ${item}`), item);
  assert.match(
    comment.body,
    /Old:\n(?:- \[ \] .+\n)+New:\n- \[ \] Records the self-hosting run and names every break/,
  );
  for (const item of normalized) assert.ok(comment.body.includes(`- [ ] ${item}`), item);

  const planRun = t.adapter.tasks.find((task) => task.id.startsWith("plan-"));
  assert.ok(planRun, "the plan ran");
  assert.match(planRun.prompt, /- \[ \] Lists the open questions and links the PR/);
  assert.doesNotMatch(planRun.prompt, /- \[ \] Links the PR/, "the plan reads the saved list");

  assert.deepEqual(report.split, [parent.key]);
  assert.deepEqual(report.escalated, [], "no human action");
  assert.equal(parent.state, "In Progress");
  assert.deepEqual(t.linear.children(parent).map(roleOf), ["backend", "qa"]);
});

test("a normalized list is ignored when the parent has no parsed Done when items", async () => {
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: null,
      normalizedDoneWhen: ["One", "Two"],
    }),
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Feature",
    labels: ["coordinator"],
    description: "**Why**\nNo list yet.\n\n**Size**: S",
  });

  const report = await t.loop.tick();

  assert.equal(t.linear.descriptions.length, 0, "nothing is written");
  assert.ok(
    t.logs.includes(`${parent.key}: normalized Done when ignored (no parsed Done when items)`),
    t.logs.join("\n"),
  );
  assert.deepEqual(report.split, [parent.key], "the filed list plans");
  assert.deepEqual(report.escalated, []);
});

test("an invalid or unchanged normalized list is ignored and the filed list plans", async () => {
  const filed = ["Works", "Has tests"];
  const cases: Array<{ name: string; normalized: string[]; why: string }> = [
    { name: "empty", normalized: [], why: "normalizedDoneWhen: expected a non-empty array" },
    {
      name: "blank",
      normalized: ["Works", " "],
      why: "normalizedDoneWhen[1]: expected a non-empty string",
    },
    {
      name: "too many",
      normalized: Array.from({ length: 19 }, (_, i) => `Item ${i + 1}`),
      why: "expected 1 to 18 items, got 19",
    },
    {
      name: "unchanged",
      normalized: [...filed],
      why: "it matches the filed list",
    },
  ];
  for (const entry of cases) {
    const adapter = fakeAdapter({
      grillReply: JSON.stringify({
        calls: [],
        escalation: null,
        normalizedDoneWhen: entry.normalized,
      }),
      plans: { "MET-100": plan(["backend", "S", "API"]) },
    });
    const t = setup({ adapter });
    const parent = t.linear.add({
      title: "Feature",
      labels: ["coordinator"],
      description: docsBody(filed),
    });

    const report = await t.loop.tick();

    assert.equal(t.linear.descriptions.length, 0, entry.name);
    assert.ok(
      t.logs.includes(`${parent.key}: normalized Done when ignored (${entry.why})`),
      `${entry.name}: ${t.logs.join("\n")}`,
    );
    assert.deepEqual(report.split, [parent.key], `${entry.name}: the filed list plans`);
    assert.deepEqual(report.escalated, [], entry.name);
  }
});

test("an escalated grill ignores its normalized list and goes to Needs input", async () => {
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: {
        trigger: "irreversible",
        question: "Which list should stand?",
        why: "The old one cannot be restored.",
      },
      normalizedDoneWhen: ["One", "Two", "Three"],
    }),
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(["One", "Two", "Three", "Four", "Five"]),
  });

  await t.loop.tick();

  assert.equal(t.linear.descriptions.length, 0, "nothing is written");
  assert.ok(
    t.logs.includes(`${parent.key}: normalized Done when ignored (the grill escalated)`),
    t.logs.join("\n"),
  );
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    0,
    "no plan runs",
  );
  assert.equal(parent.state, "Needs input");
  assert.equal(t.pings.length, 1);
});

test("an escalation survives an invalid normalized list", async () => {
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: {
        trigger: "irreversible",
        question: "Which list should stand?",
        why: "The old one cannot be restored.",
      },
      normalizedDoneWhen: [],
    }),
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(["One", "Two", "Three", "Four", "Five"]),
  });

  await t.loop.tick();

  assert.equal(t.linear.descriptions.length, 0, "nothing is written");
  assert.ok(
    t.logs.includes(
      `${parent.key}: normalized Done when ignored (normalizedDoneWhen: expected a non-empty array)`,
    ),
    t.logs.join("\n"),
  );
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    0,
    "no plan runs",
  );
  assert.equal(parent.state, "Needs input");
  assert.equal(t.pings.length, 1);
});

test("checkNormalizedDoneWhen rejects an empty, blank or unchanged list", () => {
  assert.deepEqual(checkNormalizedDoneWhen(["Works"], undefined, false), {});
  assert.deepEqual(checkNormalizedDoneWhen([], ["One"], false), {
    ignored: "no parsed Done when items",
    proposed: ["One"],
  });
  assert.deepEqual(checkNormalizedDoneWhen(["Works"], ["One"], true), {
    ignored: "the grill escalated",
    proposed: ["One"],
  });
  assert.deepEqual(checkNormalizedDoneWhen(["Works"], [], false), {
    ignored: "expected 1 to 18 items, got 0",
    proposed: [],
  });
  assert.deepEqual(
    checkNormalizedDoneWhen(
      ["Works"],
      Array.from({ length: 19 }, () => "Item"),
      false,
    ),
    {
      ignored: "expected 1 to 18 items, got 19",
      proposed: Array.from({ length: 19 }, () => "Item"),
    },
  );
  assert.deepEqual(checkNormalizedDoneWhen(["Works"], ["Works", " "], false), {
    ignored: "a blank item",
    proposed: ["Works", " "],
  });
  assert.deepEqual(checkNormalizedDoneWhen(["Works"], ["Works"], false), {
    ignored: "it matches the filed list",
    proposed: ["Works"],
  });
  assert.deepEqual(checkNormalizedDoneWhen(["Works"], ["Works", "Has tests"], false), {
    items: ["Works", "Has tests"],
  });
});

for (const checklistChanged of [false, true]) {
  test(`normalization checks the current description (checklist changed: ${checklistChanged})`, async () => {
    const filed = ["One", "Two", "Three", "Four", "Five"];
    const adapter = fakeAdapter({
      grillReply: JSON.stringify({
        calls: [],
        escalation: null,
        normalizedDoneWhen: ["One and two", "Three", "Four and five"],
      }),
      plans: {
        "MET-100": JSON.stringify({
          parts: [briefPart("backend", "S", "API", [1, 2, 3])],
          reason: "One part.",
        }),
      },
    });
    const t = setup({ adapter });
    const parent = t.linear.add({
      title: "Docs",
      labels: ["coordinator"],
      description: docsBody(filed),
    });
    const freshBody = docsBody(checklistChanged ? [...filed, "Six"] : filed).concat(
      "\n**Notes**\nEdited during the grill.\n",
    );
    const comment = t.linear.comment.bind(t.linear);
    t.linear.comment = async (id, body) => {
      if (t.linear.comments.length === 0) parent.description = freshBody;
      return comment(id, body);
    };

    const report = await t.loop.tick();

    if (checklistChanged) {
      assert.equal(parent.description, freshBody);
      assert.equal(parent.state, "Ready");
      assert.deepEqual(t.linear.descriptions, []);
      assert.equal(t.linear.comments.length, 1, "only the grill comment");
      assert.equal(
        t.adapter.tasks.some((task) => task.id.startsWith("plan-")),
        false,
      );
      assert.deepEqual(report.split, []);
      assert.ok(t.logs.some((line) => line.includes("checklist changed")));
    } else {
      assert.equal(t.linear.descriptions.length, 1);
      assert.equal(
        parent.description,
        freshBody.replace(
          "- [ ] One\n- [ ] Two\n- [ ] Three\n- [ ] Four\n- [ ] Five",
          "- [ ] One and two\n- [ ] Three\n- [ ] Four and five",
        ),
      );
      assert.deepEqual(report.split, [parent.key]);
    }
  });
}

test("a failed description update leaves the parent Ready with one line and no plan", async () => {
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: null,
      normalizedDoneWhen: ["One", "Two", "Three"],
    }),
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(["One", "Two", "Three", "Four", "Five"]),
  });
  t.linear.updateDescription = async () => {
    throw new Error("description down");
  };

  const report = await t.loop.tick();

  assert.equal(parent.state, "Ready");
  assert.deepEqual(report.split, []);
  assert.deepEqual(report.escalated, []);
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    0,
    "no plan runs",
  );
  assert.equal(t.memory.state.splits?.[parent.id], undefined, "no split is recorded");
  const lines = t.logs.filter((line) => line.includes("normalized Done when"));
  assert.equal(lines.length, 1, t.logs.join("\n"));
  assert.match(lines[0] ?? "", /stays Ready: description down/);
});

test("an old/new comment failure writes nothing and the next tick retries it", async () => {
  const filed = ["One", "Two", "Three", "Four", "Five"];
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: null,
      normalizedDoneWhen: ["One and two", "Three", "Four and five"],
    }),
    plans: {
      "MET-100": JSON.stringify({
        parts: [briefPart("backend", "S", "API", [1, 2, 3])],
        reason: "One part.",
      }),
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(filed),
  });
  const comment = t.linear.comment.bind(t.linear);
  let failed = false;
  t.linear.comment = async (id: string, body: string) => {
    if (!failed && body.startsWith("**Coordinator**: normalized Done when")) {
      failed = true;
      throw new Error("comments down");
    }
    return comment(id, body);
  };

  const report = await t.loop.tick();

  assert.equal(parent.state, "Ready");
  assert.deepEqual(report.split, []);
  assert.deepEqual(report.escalated, []);
  assert.equal(t.linear.descriptions.length, 0, "the filed checklist is untouched");
  assert.equal(parent.description, docsBody(filed));
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    0,
    "no plan runs without the old/new comment",
  );
  assert.equal(t.memory.state.splits?.[parent.id], undefined, "no split is recorded");
  const lines = t.logs.filter((line) => line.includes("normalized Done when"));
  assert.equal(lines.length, 1, t.logs.join("\n"));
  assert.match(lines[0] ?? "", /stays Ready: comments down/);

  // The next tick grills again, saves the list and posts the one old/new comment.
  const retry = await t.loop.tick();

  assert.deepEqual(retry.split, [parent.key]);
  assert.deepEqual(retry.escalated, []);
  assert.equal(t.linear.descriptions.length, 1, "the retry saves once");
  const comments = t.linear.comments.filter(({ body }) =>
    body.startsWith("**Coordinator**: normalized Done when"),
  );
  assert.equal(comments.length, 1);
  assert.match(comments[0]?.body ?? "", /Old:\n(?:- \[ \] .+\n){5}New:\n- \[ \] One and two/);
  const planRun = t.adapter.tasks.find((task) => task.id.startsWith("plan-"));
  assert.match(planRun?.prompt ?? "", /- \[ \] Four and five/);
});

test("a newer Done-when edit survives a failing old/new comment", async () => {
  const filed = ["One", "Two", "Three", "Four", "Five"];
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: null,
      normalizedDoneWhen: ["One and two", "Three", "Four and five"],
    }),
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(filed),
  });
  const edited = docsBody([...filed, "Six"]);
  t.linear.comment = async (_id: string, body: string) => {
    if (body.startsWith("**Coordinator**: normalized Done when")) {
      parent.description = edited;
      throw new Error("comments down");
    }
    return "comment-1";
  };

  const report = await t.loop.tick();

  assert.equal(parent.description, edited, "the newer edit is not deleted");
  assert.equal(t.linear.descriptions.length, 0, "the loop writes no description");
  assert.equal(parent.state, "Ready");
  assert.deepEqual(report.split, []);
  assert.deepEqual(report.escalated, []);
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    0,
    "no plan runs",
  );
  const lines = t.logs.filter((line) => line.includes("normalized Done when"));
  assert.equal(lines.length, 1, t.logs.join("\n"));
  assert.match(lines[0] ?? "", /stays Ready: comments down/);
});

test("a newer Done-when edit made while commenting is preserved", async () => {
  const filed = ["One", "Two", "Three", "Four", "Five"];
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: null,
      normalizedDoneWhen: ["One and two", "Three", "Four and five"],
    }),
    plans: {
      "MET-100": JSON.stringify({
        parts: [briefPart("backend", "S", "API", [1, 2, 3])],
        reason: "One part.",
      }),
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    labels: ["coordinator"],
    description: docsBody(filed),
  });
  const edited = docsBody([...filed, "Six"]);
  const comment = t.linear.comment.bind(t.linear);
  t.linear.comment = async (id: string, body: string) => {
    const saved = await comment(id, body);
    if (body.startsWith("**Coordinator**: normalized Done when")) parent.description = edited;
    return saved;
  };

  const report = await t.loop.tick();

  assert.equal(parent.description, edited, "the newer checklist is preserved");
  assert.equal(t.linear.descriptions.length, 0, "the loop does not overwrite the edit");
  assert.equal(parent.state, "Ready");
  assert.deepEqual(report.split, []);
  assert.deepEqual(report.escalated, []);
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    0,
    "no plan runs",
  );
  const lines = t.logs.filter((line) => line.includes("normalized Done when"));
  assert.equal(lines.length, 1, t.logs.join("\n"));
  assert.match(lines[0] ?? "", /changed while commenting/);
});

test("grill and plan runs are read-only; part and QA runs are not (D-059)", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "P", labels: ["coordinator"], description: BODY("S") });

  await t.loop.tick();
  const children = t.linear.children(parent);
  const backend = children.find((child) => roleOf(child) === "backend");
  const qa = children.find((child) => roleOf(child) === "qa");
  assert.ok(backend, "the split made a backend part");
  assert.ok(qa, "the split made a QA part");

  const [grill, planRun, partRun] = adapter.tasks;
  assert.match(grill?.id ?? "", /^grill-/);
  assert.equal(grill?.readOnly, true, "a grill run is read-only");
  assert.match(planRun?.id ?? "", /^plan-/);
  assert.equal(planRun?.readOnly, true, "a plan run is read-only");
  assert.equal(partRun?.id, `${backend.key}-1`);
  assert.notEqual(partRun?.readOnly, true, "a builder keeps full access");

  // The part reaches In Review, so the reviewer runs before QA (MET-224, MET-226). Neither
  // is a coordinator run. The reviewer is read-only; QA keeps full access.
  adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  t.gh.open(backend.key, 7);
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key], "the review starts before QA");
  const reviewRun = adapter.tasks.find((task) => task.role === "reviewer");
  assert.equal(reviewRun?.readOnly, true, "the reviewer is read-only");
  adapter.pending
    .find((pending) => pending.task.role === "reviewer")
    ?.finish("ok", undefined, JSON.stringify({ decision: "approve", findings: [] }));
  await t.loop.idle();
  assert.deepEqual(
    (await t.loop.tick()).dispatched,
    [qa.key],
    "QA starts only after the review approves the head",
  );
  const qaRun = adapter.tasks.at(-1);
  assert.match(qaRun?.id ?? "", /-qa-1-pr7$/);
  assert.notEqual(qaRun?.readOnly, true, "QA keeps full access");
  assert.equal(
    adapter.tasks.filter((task) => /^(grill|plan)-/.test(task.id)).length,
    2,
    "no coordinator run starts for a part or QA round",
  );

  adapter.pending
    .find((pending) => pending.task.id.endsWith("-qa-1-pr7"))
    ?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

test("a backend-only issue gets no frontend part", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "Only API"]) } });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Daemon health",
    labels: ["infra"],
    description: BODY("S"),
  });

  await t.loop.tick();

  assert.deepEqual(t.linear.children(parent).map(roleOf), ["backend", "qa"]);
  assert.equal(t.linear.relations.length, 1);
  assert.match(t.linear.byKey("MET-102").description, /\*\*Size\*\*: S/, "QA of an S issue is S");
});

test("a docs builder role owns a docs-only part, while code plus docs stays on backend (D-101)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {
        docs: {
          role: "docs",
          harness: "claude-code",
          level: "senior",
          label: "docs",
          keyPrefix: "agents.docs",
        },
      },
      roles: { docs: { kind: "builder", areas: ["docs/**"] } },
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["docs", "S", "Write the guide", ["docs/LOOP.md"]]),
      "MET-101": planWithFiles([
        "backend",
        "S",
        "Change the API and its docs",
        ["packages/daemon/src/a.ts", "docs/CONFIG.md"],
      ]),
    },
  });
  const t = setup({ config, adapter });
  const docs = t.linear.add({ title: "Docs", labels: ["coordinator"], description: BODY("S") });
  const code = t.linear.add({
    title: "Code and docs",
    labels: ["coordinator"],
    description: BODY("S"),
  });

  const report = await t.loop.tick();

  assert.deepEqual(report.split.sort(), [docs.key, code.key].sort());
  const roleIn = (issue: FakeIssue) =>
    t.linear.children(issue).map((child) => readPartMarker(child.description, config.roles)?.role);
  assert.deepEqual(roleIn(docs), ["docs", "qa"]);
  assert.deepEqual(roleIn(code), ["backend", "qa"]);
});

test("an unknown, non-builder or conflicting role label errors before any plan run (D-101)", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const cases: Array<{ labels: string[]; label: RegExp; text: RegExp }> = [
    {
      labels: ["role:ghost"],
      label: /role:ghost/,
      text: /unknown role "ghost"/,
    },
    {
      labels: ["role:qa"],
      label: /role:qa/,
      text: /kind qa, not builder/,
    },
    {
      labels: ["role:backend", "ROLE:FRONTEND"],
      label: /role:backend.*ROLE:FRONTEND|ROLE:FRONTEND.*role:backend/,
      text: /different roles/,
    },
  ];
  for (const entry of cases) {
    const t = setup({ adapter });
    const parent = t.linear.add({
      title: "P",
      labels: ["coordinator", ...entry.labels],
      description: BODY("S"),
    });
    const report = await t.loop.tick();
    assert.deepEqual(report.escalated, [parent.key], entry.labels.join(","));
    assert.equal(parent.state, "Needs input");
    assert.equal(t.adapter.tasks.length, 0, "no grill and no plan run");
    const comment = t.linear.comments.filter((c) => c.key === parent.key);
    assert.equal(comment.length, 1, "one comment");
    assert.match(comment[0]?.body ?? "", entry.label);
    assert.match(comment[0]?.body ?? "", entry.text);
    assert.match(comment[0]?.body ?? "", /Builder roles: backend, frontend/);
    assert.match(
      comment[0]?.body ?? "",
      new RegExp(`Fix the role label on ${parent.key} and move it to Ready`),
    );
    assert.equal(t.pings.length, 1, "one notice");
    assert.match(t.pings[0] ?? "", /needs input \(role label\)/);
    assert.equal(t.memory.state.needsInput?.[parent.id]?.next, NEXT_STEP.roleLabel(parent.key));
    assert.equal(t.memory.state.attempts[parent.id], undefined, "no attempt counted");
    assert.equal(t.memory.state.usage?.[parent.id], undefined, "no plan spent");
  }
});

test("a valid role:<name> label overrides the plan role at split with one log line (D-101)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3 } },
      agents: {
        docs: {
          role: "docs",
          harness: "claude-code",
          level: "senior",
          label: "docs",
          keyPrefix: "agents.docs",
        },
      },
      roles: { docs: { kind: "builder", areas: ["docs/**"] } },
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "API", ["packages/daemon/src/a.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const parent = t.linear.add({
    title: "P",
    labels: ["coordinator", "  ROLE:Docs "],
    description: BODY("S"),
  });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [parent.key]);
  const rolesInParent = t.linear
    .children(parent)
    .map((child) => readPartMarker(child.description, config.roles)?.role);
  assert.deepEqual(rolesInParent, ["docs", "qa"]);
  const part = t.linear
    .children(parent)
    .find((child) => readPartMarker(child.description, config.roles)?.role === "docs");
  assert.match(part?.description ?? "", /Role: docs\./);
  const roleLogs = t.logs.filter((line) => line.includes("role label"));
  assert.equal(roleLogs.length, 1, roleLogs.join("\n"));
  assert.match(roleLogs[0] ?? "", /role label .*ROLE:Docs.* overrides plan role backend/);
});

test("an unusable plan runs once more, then moves the issue to Needs input", async () => {
  // Two parents in flight, so both grill on the same tick (MET-174).
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const t = setup({ config });
  const ui = t.linear.add({ title: "Board shows agents", labels: ["ui"], description: BODY("S") });
  const api = t.linear.add({ title: "Board API", labels: ["infra"], description: BODY("M") });

  const report = await t.loop.tick();

  assert.deepEqual(report.escalated.sort(), [ui.key, api.key].sort());
  for (const issue of [ui, api]) {
    assert.equal(issue.state, "Needs input");
    assert.deepEqual(t.linear.children(issue), [], "no fallback part and no QA part");
    const comment = t.linear.comments.find((c) => c.key === issue.key && c.body.includes("split"));
    assert.match(comment?.body ?? "", /rejected twice/);
    assert.match(comment?.body ?? "", /- not JSON/);
  }
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    4,
    "one retry per issue",
  );
  assert.ok(
    t.adapter.tasks.some((task) => /## Errors in your previous plan/.test(task.prompt)),
    "the retry prompt lists the errors",
  );
  assert.equal(t.pings.length, 2, "one notice per issue");
});

test("a bad plan retries once with the errors, then splits", async () => {
  const adapter = fakeAdapter({
    planReplies: {
      "MET-100": ['{"parts":[]}', plan(["backend", "S", "API"], ["frontend", "S", "UI"])],
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [parent.key]);
  assert.deepEqual(t.linear.children(parent).map(roleOf), ["backend", "frontend", "qa"]);
  const plans = t.adapter.tasks.filter((task) => task.id.startsWith("plan-"));
  assert.equal(plans.length, 2, "the plan ran twice");
  assert.doesNotMatch(plans[0]?.prompt ?? "", /Errors in your previous plan/);
  assert.match(plans[1]?.prompt ?? "", /## Errors in your previous plan/);
  assert.match(plans[1]?.prompt ?? "", /- parts: expected at least one part/);
  assert.equal(t.pings.length, 0, "no human needed");
});

test("a turn-capped plan run counts as a bad plan and stays on the same harness", async () => {
  const adapter = fakeAdapter({
    planStatus: "error",
    planError: "turn cap (50 turns)",
    planReason: "turn_cap",
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });

  await t.loop.tick();

  const plans = t.adapter.tasks.filter((task) => task.id.startsWith("plan-"));
  assert.equal(plans.length, 2, "one retry");
  assert.match(plans[1]?.prompt ?? "", /- turn cap \(50 turns\)/);
  assert.equal(parent.state, "Needs input");
  assert.match(
    t.linear.comments.find((c) => c.key === parent.key && /split/.test(c.body))?.body ?? "",
    /- turn cap \(50 turns\)/,
  );
  assert.equal(t.pings.length, 1);
  assert.equal(t.memory.state.harnessSwitch?.[parent.id], undefined, "no switch on a turn cap");
});

test("a re-tick creates nothing new, and an interrupted split is finished without a re-grill", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });

  await t.loop.tick();
  const created = [...t.linear.created];
  const relations = t.linear.relations.length;
  const comments = t.linear.comments.length;

  await t.loop.tick();
  assert.deepEqual(t.linear.created, created);
  assert.equal(t.linear.relations.length, relations);
  assert.equal(t.linear.comments.length, comments);

  // As if the daemon died after creating the parts but before moving the parent and
  // relating QA: the parent is Ready again and the QA relations are gone.
  parent.state = "Ready";
  t.linear.relations = t.linear.relations.slice(0, 1);
  const coordinatorTasks = t.adapter.tasks.filter((task) => /^(grill|plan)-/.test(task.id)).length;
  const report = await t.loop.tick();
  assert.deepEqual(report.split, [parent.key]);
  assert.deepEqual(t.linear.created, created, "no duplicate sub-issues");
  assert.equal(t.linear.relations.length, 3, "the missing relations are added back");
  assert.equal(
    t.adapter.tasks.filter((task) => /^(grill|plan)-/.test(task.id)).length,
    coordinatorTasks,
    "no second grill or plan",
  );
  assert.equal(t.linear.comments.length, comments, "nothing new to report");
  assert.equal(parent.state, "In Progress");
});

class StaleBoardLinear extends FakeLinear {
  readonly missingFromTick = new Set<string>();
  staleParentId?: string;
  readonly childReads: number[] = [];

  override get readTick(): (() => Promise<TickIssue[]>) | undefined {
    const read = super.readTick;
    if (read === undefined) return undefined;
    return async () => {
      const rows = await read();
      const { staleParentId } = this;
      if (staleParentId !== undefined) this.childReads.push(0);
      return rows.filter(
        (row) =>
          !this.missingFromTick.has(row.issue.id) &&
          (staleParentId === undefined || row.parentId !== staleParentId),
      );
    };
  }

  override async listChildren(parentId: string) {
    const children = await super.listChildren(parentId);
    if (parentId === this.staleParentId) this.childReads.push(children.length);
    return children;
  }
}

test("a stale Linear read after a split skips the parent instead of grilling it again", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const linear = new StaleBoardLinear();
  const t = setup({ adapter, linear });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("S") });

  await t.loop.tick();
  const record = t.memory.state.splits?.[parent.id];
  assert.ok(record, "the split is recorded in loop.json");
  const tasks = t.adapter.tasks.length;
  const created = [...t.linear.created];

  // Linear lags a few seconds: the parent still looks Ready with no children.
  parent.state = "Ready";
  linear.staleParentId = parent.id;
  linear.listChildren = async () => [];

  const report = await t.loop.tick();
  assert.deepEqual(report.split, [], "the parent is not split again");
  assert.equal(t.adapter.tasks.length, tasks, "no second grill or plan");
  assert.deepEqual(t.linear.created, created, "no duplicate sub-issues");
  assert.ok(
    t.logs.includes(`${parent.key}: already split at ${record.at}, Linear read is stale; skipped`),
    "the stale read is logged",
  );
});

test("a part that appears in the children read after the grill is reused, not created again", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const linear = new StaleBoardLinear();
  const t = setup({ adapter, linear });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("S") });
  const late = t.linear.add({
    title: "API",
    state: "Backlog",
    parentId: parent.id,
    description: partMarker("backend"),
  });
  // The first read is stale and misses the part; the read after grill and plan sees it.
  linear.staleParentId = parent.id;

  await t.loop.tick();

  assert.deepEqual(
    linear.childReads.slice(0, 2),
    [0, 1],
    "the children are read again before the create",
  );
  assert.deepEqual(
    t.linear
      .children(parent)
      .filter((c) => roleOf(c) === "backend")
      .map((c) => c.id),
    [late.id],
    "the late part is reused",
  );
  assert.equal(t.linear.created.includes(late.key), false, "the late part is not created again");
  assert.equal(t.linear.children(parent).filter((c) => roleOf(c) === "qa").length, 1);
  assert.equal(parent.state, "In Progress");
});

test("a late reused predecessor blocks its new successor in the same split (MET-469 R1)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const linear = new StaleBoardLinear();
  const t = setup({ adapter, linear });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });
  const late = t.linear.add({
    title: "API",
    state: "Backlog",
    parentId: parent.id,
    description: partMarker("backend"),
  });
  // The tick read misses the parent's children, so the post-grill read finds the late part.
  linear.staleParentId = parent.id;

  const report = await t.loop.tick();

  const successor = t.linear.children(parent).find((child) => roleOf(child) === "frontend");
  assert.ok(successor, "the split creates the successor");
  assert.equal(t.linear.created.includes(late.key), false, "the late part is reused");
  assert.ok(
    t.linear.relations.some(
      (relation) => relation.blocker === late.id && relation.blocked === successor.id,
    ),
    "Linear accepts the predecessor relation",
  );
  assert.ok(
    !report.dispatched.includes(successor.key),
    "the second dispatch pass does not start the successor before its predecessor",
  );
  assert.equal(successor.state, "Ready", "the blocked successor stays Ready");
});

test("a parent whose recorded parts are all canceled is grilled again", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("S") });

  await t.loop.tick();
  const recorded = t.memory.state.splits?.[parent.id];
  assert.ok(recorded);
  const grills = t.adapter.tasks.filter((task) => task.id.startsWith("grill-")).length;

  // The owner canceled every part and moved the parent back to Ready on purpose.
  parent.state = "Ready";
  for (const child of t.linear.children(parent)) {
    if (roleOf(child) !== "qa") child.state = "Canceled";
  }

  await t.loop.tick();

  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("grill-")).length,
    grills + 1,
    "the grill runs again",
  );
  const next = t.memory.state.splits?.[parent.id];
  assert.ok(next, "the new split is recorded");
  assert.ok(
    next.parts.every((id) => !recorded.parts.includes(id)),
    "the canceled parts are gone from the record",
  );
  assert.notEqual(next.qa, recorded.qa, "the old QA child is not reused");
  assert.equal(parent.state, "In Progress");
});

test("a parent whose recorded parts are all Done or Canceled is grilled again and names them", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });

  await t.loop.tick();
  const recorded = t.memory.state.splits?.[parent.id];
  assert.ok(recorded);
  const oldChildren = t.linear.children(parent);
  const oldBackend = oldChildren.find((child) => roleOf(child) === "backend");
  const oldFrontend = oldChildren.find((child) => roleOf(child) === "frontend");
  const oldQa = oldChildren.find((child) => roleOf(child) === "qa");
  assert.ok(oldBackend && oldFrontend && oldQa);
  const grills = grilled(t).length;

  // One recorded part is Done, the other Canceled: no recorded work part is live.
  parent.state = "Ready";
  oldBackend.state = "Done";
  oldFrontend.state = "Canceled";

  await t.loop.tick();

  assert.equal(grilled(t).length, grills + 1, "the grill runs again");
  const oldLine = `${parent.key}: old parts not reused: ${oldBackend.key}, ${oldFrontend.key}, ${oldQa.key}`;
  assert.deepEqual(
    t.logs.filter((line) => line === oldLine),
    [oldLine],
    "one line names the old children in Linear order, QA included",
  );
  const next = t.memory.state.splits?.[parent.id];
  assert.ok(next, "the new split is recorded");
  assert.ok(
    next.parts.every((id) => !recorded.parts.includes(id)),
    "the Done and Canceled parts are not reused",
  );
  assert.notEqual(next.qa, recorded.qa, "the old QA child is not reused");
  assert.equal(oldBackend.state, "Done", "the old part is left alone");
  assert.equal(oldFrontend.state, "Canceled", "the old part is left alone");
  assert.equal(parent.state, "In Progress");
});

test("an interrupted split reuses its live recorded parts and adds the missing QA and serial relations (MET-216)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });

  await t.loop.tick();
  const record = t.memory.state.splits?.[parent.id];
  assert.ok(record, "the split is recorded");
  const created = [...t.linear.created];
  const grills = grilled(t).length;
  const parts = record.parts.map((id) => t.linear.issues.get(id));
  const qa = t.linear.issues.get(record.qa ?? "");
  assert.ok(parts[0] && parts[1] && qa);

  // As if the process stopped after creating the sub-issues: the parent is Ready again and
  // the QA and serial relations are missing.
  parent.state = "Ready";
  t.linear.relations = [];

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [parent.key]);
  assert.equal(grilled(t).length, grills, "there is no second grill");
  assert.deepEqual(t.linear.created, created, "no duplicate sub-issue is created");
  assert.deepEqual(
    record.parts.map((id) => t.linear.issues.get(id)?.id),
    parts.map((part) => part?.id),
    "the live recorded parts are reused",
  );
  assert.deepEqual(
    t.linear.relations.map((r) => [r.blocker, r.blocked]),
    [
      [parts[0].id, qa.id],
      [parts[1].id, qa.id],
      [parts[0].id, parts[1].id],
    ],
    "the missing QA and serial relations are added",
  );
  assert.equal(parent.state, "In Progress");
});

test("a split without a record does not reuse live children of an older plan (MET-216)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });
  const oldBackend = t.linear.add({
    title: "Old API",
    state: "Backlog",
    parentId: parent.id,
    description: partMarker("backend"),
  });
  const oldQa = t.linear.add({
    title: "Old QA",
    state: "Backlog",
    parentId: parent.id,
    description: partMarker("qa"),
  });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [parent.key], "the parent is grilled and split");
  assert.ok(
    t.logs.includes(`${parent.key}: old parts not reused: ${oldBackend.key}, ${oldQa.key}`),
    "one line names the old children before the grill, QA included",
  );
  const record = t.memory.state.splits?.[parent.id];
  assert.ok(record, "the new split is recorded");
  assert.ok(!record.parts.includes(oldBackend.id), "the old backend part is not reused");
  assert.notEqual(record.qa, oldQa.id, "the old QA child is not reused");
  assert.equal(oldBackend.state, "Backlog", "the old part is left alone");
  assert.equal(oldQa.state, "Backlog", "the old QA is left alone");
  assert.ok(
    t.linear.relations.every(
      (r) =>
        ![oldBackend.id, oldQa.id].includes(r.blocker) &&
        ![oldBackend.id, oldQa.id].includes(r.blocked),
    ),
    "no relation touches an old child",
  );

  // The owner moves the old part to Ready. The record does not list it, so dispatch leaves it
  // alone: no move and no comment (MET-217).
  oldBackend.state = "Ready";
  const moves = t.linear.moves.length;
  const comments = t.linear.comments.length;
  const dispatched = (await t.loop.tick()).dispatched;
  assert.ok(!dispatched.includes(oldBackend.key), "the old Ready child is not dispatched");
  assert.equal(oldBackend.state, "Ready", "the old child keeps its place");
  assert.equal(t.linear.moves.length, moves, "the old child is not moved");
  assert.equal(t.linear.comments.length, comments, "the old child gets no comment");
});

test("a part an interrupted split created but did not reuse never runs (MET-289, MET-275)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });
  // An earlier split created this part in Ready and stopped before it wrote its record. The
  // parent is still Ready, so its split never finished.
  const orphan = t.linear.add({
    title: "Orphan API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  const first = await t.loop.tick();
  assert.deepEqual(first.split, [parent.key], "the parent is grilled and split again");
  const record = t.memory.state.splits?.[parent.id];
  assert.ok(record, "the new split is recorded");
  assert.ok(!record.parts.includes(orphan.id), "the split does not reuse the orphan");
  assert.ok(!first.dispatched.includes(orphan.key), "the orphan does not run before the split");

  // A restart and a resume: the orphan is still Ready and the record still leaves it out.
  t.loop.resume();
  for (let i = 0; i < 3; i++) {
    const report = await t.loop.tick();
    assert.ok(!report.dispatched.includes(orphan.key), "the orphan never runs");
    for (const run of t.adapter.pending) run.finish("ok");
    await t.loop.idle();
  }
  assert.ok(
    t.adapter.runs().every((run) => !run.id.startsWith(orphan.key)),
    "no agent run ever names the orphan",
  );
  assert.equal(orphan.state, "Ready", "the orphan keeps its place");
});

test("a parent read error lets the part run, reads once per tick and logs once (MET-289)", async () => {
  class FailingParent extends FakeLinear {
    failId = "";
    reads = 0;
    override async getIssue(keyOrId: string) {
      if (keyOrId === this.failId) {
        this.reads++;
        throw new Error("network down");
      }
      return super.getIssue(keyOrId);
    }
  }
  const linear = new FailingParent();
  // This test counts direct parent reads and injects a failure into each one.
  linear.tickReadOff = true;
  const parent = linear.add({ title: "P", state: "In Progress" });
  const a = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const b = linear.add({
    title: "More API",
    parentId: parent.id,
    description: `${partMarker("backend-2")}\n**Size**: S`,
  });
  linear.failId = parent.id;
  const t = setup({ linear, config: backendRoster() });

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [a.key, b.key], "a read error fails open for dispatch");
  // Each run start reads the parent for its token budget; the split check adds one read for
  // both parts, not one per part.
  assert.equal(linear.reads, 1 + report.dispatched.length, "one check read per tick");
  for (const run of t.adapter.pending) run.finish("error");
  await t.loop.idle();
  await t.loop.tick();
  assert.deepEqual(
    t.logs.filter((line) => line.startsWith("could not read the parent ")),
    [`could not read the parent ${parent.key}: network down`],
    "the split check's read error logs once",
  );
});

test("a pause never moves a Canceled part back to Ready (MET-289, MET-275)", async () => {
  const t = setup();
  const part = onePart(t.linear);
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  // A human cancels the part while it runs.
  part.state = "Canceled";

  await t.loop.pause();

  assert.equal(part.state, "Canceled", "the pause leaves the Canceled part alone");
  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === part.key && m.state === "Ready"),
    [],
    "no Ready move",
  );
  assert.deepEqual(t.memory.state.inFlight, [], "the run is no longer in flight");
  t.loop.resume();
  const resumed = await t.loop.tick();
  assert.ok(!resumed.dispatched.includes(part.key), "the Canceled part does not run again");
  assert.equal(part.state, "Canceled");
});

test("a paused QA checkout of a Canceled issue is removed with force (MET-289)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const qa = linear.add({
    title: "QA: P",
    state: "Canceled",
    parentId: parent.id,
    description: partMarker("qa"),
  });
  const state = emptyLoopState();
  state.inFlight.push({
    issueId: qa.id,
    issueKey: qa.key,
    role: "qa",
    agent: "qa",
    worktree: "/wt/met-qa",
    branch: "met-qa",
    startedAt: "2026-11-29T00:00:00.000Z",
    pid: 1,
    pausedAt: "2026-11-29T00:00:01.000Z",
  });
  const removed: Array<{ path: string; force: boolean }> = [];
  const base = fakeWorktrees();
  const worktrees = {
    ...base.worktrees,
    async remove(path: string, options?: { force?: boolean }) {
      removed.push({ path, force: options?.force === true });
      return { removed: true };
    },
  };
  const store = memoryStore(state);
  const t = setup({ linear, store, worktrees });

  await t.loop.tick();

  assert.equal(qa.state, "Canceled");
  assert.deepEqual(removed, [{ path: "/wt/met-qa", force: true }]);
  assert.deepEqual(store.state.inFlight, []);
});

test("a paused startup re-queue never moves a Canceled part back to Ready (MET-289)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  part.state = "Canceled";
  const state = emptyLoopState();
  state.inFlight.push({
    issueId: part.id,
    issueKey: part.key,
    role: "backend",
    agent: "backend",
    worktree: "/wt/met-paused",
    branch: "met-paused",
    startedAt: "2026-11-29T00:00:00.000Z",
    pid: 1,
    pausedAt: "2026-11-29T00:00:01.000Z",
  });
  const store = memoryStore(state);
  const t = setup({ linear, store });

  await t.loop.tick();

  assert.equal(part.state, "Canceled");
  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === part.key && m.state === "Ready"),
    [],
    "no Ready move",
  );
  assert.deepEqual(store.state.inFlight, [], "the paused run is dropped");
});

test("a re-split keeps the record's first at and stays admitted ahead of a later parent", async () => {
  const time = manualClock("2026-11-26T10:00:00.000Z");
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
  const linear = new FakeLinear();
  const a = linear.add({ title: "A", labels: ["ui"], description: BODY("S") });
  const b = linear.add({ title: "B", state: "In Progress" });
  const bPart = linear.add({
    title: "B part",
    state: "Backlog",
    parentId: b.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const adapter = fakeAdapter({
    plans: { [a.key]: plan(["backend", "S", "A API"], ["frontend", "S", "A UI"]) },
  });
  // The loop loads its state once. This store hands back the loaded object, so the test can
  // add the later parent's split record between ticks, as a restart would have loaded it.
  const state = emptyLoopState();
  const store: LoopStore = {
    async load() {
      return state;
    },
    async save() {},
  };
  const t = setup({ config, linear, adapter, store, extra: { clock: time.clock } });

  await t.loop.tick();
  const first = state.splits?.[a.id];
  assert.ok(first, "A's split is recorded at the first time");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  const children = t.linear.children(a);
  const backend = children.find((child) => roleOf(child) === "backend");
  const frontend = children.find((child) => roleOf(child) === "frontend");
  const qa = children.find((child) => roleOf(child) === "qa");
  assert.ok(backend && frontend && qa);
  // The backend part is still live; only the frontend part was canceled. In Review keeps it
  // live for the re-split without looking like an orphan now that the sweep runs every tick.
  backend.state = "In Review";

  // The owner cancels one part and escalates A. B is a later parent already in flight.
  frontend.state = "Canceled";
  a.state = "Needs input";
  state.splits ??= {};
  state.splits[b.id] = {
    key: b.key,
    parts: [bPart.id],
    qa: "qa-b",
    at: time.at(10_000),
  };
  bPart.state = "Ready";

  time.advance(60_000);
  a.state = "Ready";
  const report = await t.loop.tick();

  const next = state.splits?.[a.id];
  assert.ok(next, "A keeps its split record");
  assert.equal(next.at, first.at, "the re-split keeps the record's first at time");
  assert.deepEqual(next.parts, [backend.id], "the record takes the new split's live parts");
  assert.equal(next.qa, qa.id, "the record takes the new split's QA");
  assert.deepEqual(report.dispatched, [], "A holds the only slot, so B's part does not start");
  assert.equal(bPart.state, "Ready", "B's part waits while A stays admitted ahead of B");
});

test("a re-split after every part was canceled deletes the record and writes a fresh at", async () => {
  const time = manualClock("2026-11-26T11:00:00.000Z");
  const linear = new FakeLinear();
  const parent = linear.add({ title: "Feature", labels: ["ui"], description: BODY("S") });
  const adapter = fakeAdapter({
    plans: { [parent.key]: plan(["backend", "S", "API"]) },
  });
  const t = setup({ linear, adapter, extra: { clock: time.clock } });

  await t.loop.tick();
  const first = t.memory.state.splits?.[parent.id];
  assert.ok(first, "the first split is recorded");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();

  // The owner canceled every part and moved the parent back to Ready on purpose.
  for (const child of t.linear.children(parent)) {
    if (roleOf(child) !== "qa") child.state = "Canceled";
  }
  time.advance(60_000);
  parent.state = "Ready";

  await t.loop.tick();

  const next = t.memory.state.splits?.[parent.id];
  assert.ok(next, "the regrill records a new split");
  assert.notDeepEqual(next.parts, first.parts, "the canceled parts are replaced");
  assert.notEqual(next.at, first.at, "the regrill does not keep the old at time");
  assert.equal(next.at, time.at(0), "the new record gets the current time");
});

test("the sweep drops a split record when the parent is Done", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("S") });

  await t.loop.tick();
  assert.ok(t.memory.state.splits?.[parent.id]);

  parent.state = "Done";
  await t.loop.tick();

  assert.equal(t.memory.state.splits?.[parent.id], undefined, "the record is dropped");
});

test("two Ready parents give one grill with the default max_parents", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "S", "API"]),
      "MET-101": plan(["backend", "S", "API too"]),
    },
  });
  const t = setup({ adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [first.key]);
  assert.deepEqual(grilled(t), [first.key], "only one grill");
  assert.equal(first.state, "In Progress");
  assert.equal(second.state, "Ready", "the other parent stays Ready");
  assert.deepEqual(t.linear.children(second), [], "and is not split");
});

test("the second parent grills after the first is Done and repairSplits drops its record", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "S", "API"]),
      "MET-101": plan(["backend", "S", "API too"]),
    },
  });
  const t = setup({ adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });
  await t.loop.tick();
  assert.deepEqual(grilled(t), [first.key]);

  first.state = "Done";
  const report = await t.loop.tick();

  assert.equal(t.memory.state.splits?.[first.id], undefined, "the Done parent's record is gone");
  assert.deepEqual(report.split, [second.key]);
  assert.deepEqual(grilled(t), [first.key, second.key], "the second parent grills now");
  assert.equal(second.state, "In Progress");
});

test("the first split note warns once that QA runs no live app (MET-180)", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "S", "API"]),
      "MET-101": plan(["backend", "S", "API too"]),
    },
  });
  const t = setup({ adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });

  await t.loop.tick();

  const note = (key: string) =>
    t.linear.comments.find((c) => c.key === key && c.body.startsWith("**Coordinator split**"))
      ?.body;
  assert.match(
    note(first.key) ?? "",
    /QA runs no live app: \.harnessd\/config\.toml has no \[qa\] kind \(docs\/CONFIG\.md\)\.\nReason:/,
  );
  assert.equal(typeof t.memory.state.qaLiveWarned, "string", "the warning time is recorded");

  first.state = "Done";
  await t.loop.tick();

  assert.ok(note(second.key), "the second parent splits");
  assert.doesNotMatch(note(second.key) ?? "", /QA runs no live app/, "the warning went out once");
  assert.match(note(second.key) ?? "", /Reason:/);
});

test("Linear's manual order wins over creation order", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "S", "API"]),
      "MET-101": plan(["backend", "S", "API too"]),
    },
  });
  const t = setup({ adapter });
  const older = t.linear.add({
    title: "Older",
    labels: ["ui"],
    description: BODY("S"),
    sortOrder: 2,
  });
  const newer = t.linear.add({
    title: "Newer",
    labels: ["ui"],
    description: BODY("S"),
    sortOrder: 1,
  });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [newer.key]);
  assert.deepEqual(grilled(t), [newer.key], "the newer issue with the lower sortOrder is first");
  assert.equal(older.state, "Ready", "the older issue waits");
});

test("an equal sortOrder falls back to priority", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "S", "API"]),
      "MET-101": plan(["backend", "S", "API too"]),
    },
  });
  const t = setup({ adapter });
  const older = t.linear.add({
    title: "Older, lower priority",
    labels: ["ui"],
    description: BODY("S"),
    priority: 2,
    sortOrder: 1,
  });
  const newer = t.linear.add({
    title: "Newer, urgent",
    labels: ["ui"],
    description: BODY("S"),
    priority: 1,
    sortOrder: 1,
  });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [newer.key]);
  assert.deepEqual(grilled(t), [newer.key], "priority breaks the sortOrder tie");
  assert.equal(older.state, "Ready");
});

test("a split parent in Needs input gives its slot back, then B grills and dispatches (D-108)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: {
        limits: { max_concurrent: 3, max_parents: 1, token_budget: { S: 100, M: 100 } },
      },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const a = linear.add({ title: "A", labels: ["ui"], description: BODY("S") });
  const b = linear.add({ title: "B", labels: ["ui"], description: BODY("S") });
  const adapter = fakeAdapter({
    plans: {
      [a.key]: planWithFiles(["backend", "S", "A API", ["src/a.ts"]]),
      [b.key]: planWithFiles(["backend", "S", "B API", ["src/b.ts"]]),
    },
  });
  // A is already at its token budget: the first part dispatch parks A after its split (D-043).
  const store = memoryStore({
    ...emptyLoopState(),
    usage: { [a.id]: { input: 100, cached: 0, output: 0 } },
  });
  const t = setup({ config, linear, adapter, store });

  await t.loop.tick();
  const part = t.linear.children(a).find((child) => roleOf(child) === "backend");
  const qa = t.linear.children(a).find((child) => roleOf(child) === "qa");
  assert.ok(part);
  assert.ok(qa);
  assert.equal(a.state, "Needs input", "the token budget parked A after its split");
  assert.deepEqual(grilled(t), [a.key]);
  assert.deepEqual(t.loop.snapshot().runs, [], "the part did not start");

  // The next tick releases A's slot, so B grills and dispatches.
  const second = await t.loop.tick();
  const bPart = t.linear.children(b).find((child) => roleOf(child) === "backend");
  assert.ok(bPart);
  assert.ok(
    t.logs.includes(`${a.key} gives back its parent slot: needs input`),
    "A releases its slot when it is in Needs input",
  );
  assert.deepEqual(grilled(t), [a.key, b.key], "B grills now that A holds no slot");
  assert.ok(second.dispatched.includes(bPart.key), "B's part starts");
  assert.equal(store.state.parentSlots?.[a.id], undefined);
  assert.equal(store.state.parentSlots?.[b.id]?.key, b.key);
  assert.equal(part.state, "Ready", "A's part keeps its place, with no move");
  assert.equal(qa.state, "Ready", "its QA keeps its place too");
  assert.ok(
    t.logs.includes(`${part.key} waits, ${a.key} needs input`),
    "A's part names the Needs-input wait",
  );

  // A is back: it waits for B's slot, and its part names the holder.
  a.state = "In Progress";
  const resumed = await t.loop.tick();
  assert.equal(resumed.dispatched.includes(part.key), false, "A holds no slot while B does");
  assert.ok(
    t.logs.includes(`${part.key} waits, ${b.key} is in flight`),
    "A's part names B as the holder",
  );
  assert.equal(store.state.parentSlots?.[b.id]?.key, b.key);
  assert.equal(store.state.parentSlots?.[a.id], undefined);
});

test("a split parent in Needs input holds no slot, and Done or Canceled records drop", async () => {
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
  const linear = new FakeLinear();
  const parked = linear.add({ title: "Parked", state: "Needs input" });
  const done = linear.add({ title: "Done parent", state: "Done" });
  const canceled = linear.add({ title: "Canceled parent", state: "Canceled" });
  const next = linear.add({ title: "Next", labels: ["ui"], description: BODY("S") });
  const state = emptyLoopState();
  state.splits = {
    [parked.id]: {
      key: parked.key,
      parts: [],
      qa: "qa-1",
      files: ["src/parked.ts"],
      at: "2026-11-24T10:00:00.000Z",
    },
    [done.id]: { key: done.key, parts: [], qa: "qa-2", at: "2026-11-23T10:00:00.000Z" },
    [canceled.id]: { key: canceled.key, parts: [], qa: "qa-3", at: "2026-11-22T10:00:00.000Z" },
  };
  const store = memoryStore(state);
  const adapter = fakeAdapter({ plans: { [next.key]: plan(["backend", "S", "Next API"]) } });
  const t = setup({ config, linear, adapter, store });

  const report = await t.loop.tick();

  assert.deepEqual(report.split, [next.key], "the Needs-input parent holds no slot");
  assert.deepEqual(grilled(t), [next.key]);
  assert.equal(next.state, "In Progress");
  assert.equal(store.state.splits?.[done.id], undefined, "a Done parent holds no slot");
  assert.equal(store.state.splits?.[canceled.id], undefined, "a Canceled parent holds no slot");
  assert.equal(store.state.parentSlots?.[parked.id], undefined);
  assert.equal(store.state.parentSlots?.[next.id]?.key, next.key);
});

test("a waiting parent logs one wait line, and again only when the in-flight set changes", async () => {
  const config = backendRoster(mergeLayers([]), 3, { max_concurrent: 3, max_parents: 2 });
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "API", ["src/a.ts"]]),
      "MET-101": planWithFiles(["backend", "S", "API too", ["src/b.ts"]]),
      "MET-102": planWithFiles(["backend", "S", "API three", ["src/c.ts"]]),
      "MET-103": planWithFiles(["backend", "S", "API four", ["src/d.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });
  const third = t.linear.add({ title: "Third", labels: ["ui"], description: BODY("S") });
  const fourth = t.linear.add({ title: "Fourth", labels: ["ui"], description: BODY("S") });
  const waitLines = () => t.logs.filter((line) => line.includes(" waits, "));

  await t.loop.tick();
  assert.deepEqual(waitLines(), [
    `${third.key} waits, ${first.key}, ${second.key} are in flight`,
    `${fourth.key} waits, ${first.key}, ${second.key} are in flight`,
  ]);

  await t.loop.tick();
  assert.equal(waitLines().length, 2, "no second line per tick");

  // The oldest parent finishes, so a slot frees for the third. The fourth still waits, and
  // its set changed from the first two to the second and third.
  first.state = "Done";
  await t.loop.tick();

  assert.deepEqual(grilled(t), [first.key, second.key, third.key]);
  assert.equal(third.state, "In Progress");
  assert.equal(fourth.state, "Ready");
  assert.deepEqual(waitLines().slice(2), [
    `${fourth.key} waits, ${second.key}, ${third.key} are in flight`,
  ]);
});

test("a Needs-input holder gives its slot back, and the next parent takes it (D-108)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "API", ["src/a.ts"]]),
      "MET-101": planWithFiles(["backend", "S", "API too", ["src/b.ts"]]),
      "MET-102": planWithFiles(["backend", "S", "API three", ["src/c.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });
  const third = t.linear.add({ title: "Third", labels: ["ui"], description: BODY("S") });
  // Only the waiting parent's lines; its split also leaves parts that log their own waits.
  const waitLines = () => t.logs.filter((line) => line.startsWith(`${third.key} waits, `));

  await t.loop.tick();
  assert.deepEqual(waitLines(), [`${third.key} waits, ${first.key}, ${second.key} are in flight`]);
  assert.equal(t.memory.state.parentSlots?.[first.id]?.key, first.key);
  assert.equal(t.memory.state.parentSlots?.[second.id]?.key, second.key);

  // One holder parks: it gives its slot back, so the third parent grills.
  second.state = "Needs input";
  const report = await t.loop.tick();
  assert.ok(t.logs.includes(`${second.key} gives back its parent slot: needs input`));
  assert.deepEqual(report.split, [third.key]);
  assert.equal(t.memory.state.parentSlots?.[second.id], undefined);
  assert.equal(t.memory.state.parentSlots?.[third.id]?.key, third.key);
  assert.equal(waitLines().length, 1, "the third parent no longer waits");
});

test("an old state with no parentSlots fills the slots by split time and saves them (D-108)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const first = linear.add({ title: "First", state: "In Progress" });
  const second = linear.add({ title: "Second", state: "In Progress" });
  const firstPart = linear.add({ title: "First part", parentId: first.id, state: "In Progress" });
  const secondPart = linear.add({
    title: "Second part",
    parentId: second.id,
    state: "In Progress",
  });
  const state = emptyLoopState();
  state.splits = {
    [first.id]: {
      key: first.key,
      parts: [firstPart.id],
      files: ["src/a.ts"],
      at: "2026-12-01T10:00:00.000Z",
    },
    [second.id]: {
      key: second.key,
      parts: [secondPart.id],
      files: ["src/b.ts"],
      at: "2026-12-01T11:00:00.000Z",
    },
  };
  const store = memoryStore(state);
  const t = setup({ config, linear, store });

  await t.loop.tick();

  assert.ok(t.logs.includes(`${first.key} takes a parent slot`));
  assert.ok(t.logs.includes(`${second.key} takes a parent slot`));
  const saved = store.state.parentSlots;
  assert.ok(saved !== undefined, "parentSlots is saved");
  assert.equal(saved[first.id]?.key, first.key);
  assert.equal(saved[second.id]?.key, second.key);
  assert.equal(typeof saved[first.id]?.at, "string");
  assert.equal(typeof saved[second.id]?.at, "string");
});

test("only the oldest split records are admitted; a part of the others logs the wait line", async () => {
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
  const linear = new FakeLinear();
  const older = linear.add({ title: "Older", state: "In Progress" });
  const newer = linear.add({ title: "Newer", state: "In Progress" });
  const olderPart = linear.add({
    title: "Older part",
    parentId: older.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const newerPart = linear.add({
    title: "Newer part",
    parentId: newer.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.splits = {
    [older.id]: {
      key: older.key,
      parts: [olderPart.id],
      qa: "qa-old",
      files: ["src/a.ts"],
      at: "2026-11-23T10:00:00.000Z",
    },
    [newer.id]: {
      key: newer.key,
      parts: [newerPart.id],
      qa: "qa-new",
      files: ["src/b.ts"],
      at: "2026-11-23T11:00:00.000Z",
    },
  };
  const t = setup({ config, linear, store: memoryStore(state) });

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, [olderPart.key], "only the oldest parent is admitted");
  assert.equal(olderPart.state, "In Progress");
  assert.equal(newerPart.state, "Ready");
  assert.ok(t.logs.includes(`${newerPart.key} waits, ${older.key} is in flight`));

  await t.loop.tick();
  assert.equal(
    t.logs.filter((line) => line === `${newerPart.key} waits, ${older.key} is in flight`).length,
    1,
    "the part logs its wait once",
  );
});

test("two parents with disjoint files both dispatch their parts (D-096)", async () => {
  const config = backendRoster(mergeLayers([]), 2, { max_concurrent: 3, max_parents: 2 });
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "A API", ["src/a.ts"]]),
      "MET-101": planWithFiles(["backend", "S", "B API", ["src/b.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });

  const report = await t.loop.tick();
  const partOf = (parent: FakeIssue) =>
    t.linear.children(parent).find((child) => roleOf(child) === "backend");

  assert.deepEqual(
    report.dispatched.sort(),
    [partOf(first)?.key, partOf(second)?.key].sort(),
    "both parents build",
  );
  assert.deepEqual(t.memory.state.splits?.[first.id]?.files, ["src/a.ts"]);
  assert.deepEqual(t.memory.state.splits?.[second.id]?.files, ["src/b.ts"]);
});

test("two parents that share a file do not both dispatch; a disjoint Ready parent grills next tick (D-096, D-108)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "A API", ["src/shared.ts"]]),
      "MET-101": planWithFiles(["backend", "S", "B API", ["src/shared.ts"]]),
      "MET-102": planWithFiles(["backend", "S", "C API", ["src/c.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });
  const third = t.linear.add({ title: "Third", labels: ["ui"], description: BODY("S") });

  const report = await t.loop.tick();
  const firstPart = t.linear.children(first).find((child) => roleOf(child) === "backend");
  const secondPart = t.linear.children(second).find((child) => roleOf(child) === "backend");
  assert.ok(firstPart && secondPart);
  assert.deepEqual(report.dispatched, [firstPart.key], "only the earlier parent builds");
  assert.equal(secondPart.state, "Ready", "the later parent's part waits");
  const line = `${second.key} waits, overlaps ${first.key} on src/shared.ts`;
  assert.ok(t.logs.includes(line), `waits with the overlap: ${line}`);
  assert.ok(
    t.logs.includes(
      `${secondPart.key} waits, ${second.key} overlaps ${first.key} on src/shared.ts`,
    ),
    "the part names the parent it overlaps",
  );
  assert.equal(third.state, "Ready", "the third parent waits for the next tick");

  await t.loop.tick();
  assert.equal(t.logs.filter((log) => log === line).length, 1, "the same overlap logs once");
  const thirdPart = t.linear.children(third).find((child) => roleOf(child) === "backend");
  assert.ok(thirdPart);
  assert.equal(third.state, "In Progress");
  assert.equal(thirdPart.state, "In Progress", "the third parent grills and dispatches");
});

test("a folder or glob entry that holds a path counts as an overlap (D-096)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "A API", ["src/"]]),
      "MET-101": planWithFiles(["backend", "S", "B API", ["src/b.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });

  const report = await t.loop.tick();
  const firstPart = t.linear.children(first).find((child) => roleOf(child) === "backend");
  const secondPart = t.linear.children(second).find((child) => roleOf(child) === "backend");
  assert.deepEqual(report.dispatched, [firstPart?.key], "only the first part builds");
  assert.equal(secondPart?.state, "Ready");
  assert.ok(
    t.logs.includes(`${second.key} waits, overlaps ${first.key} on src/b.ts`),
    "the folder entry holds the later file",
  );
});

test("a ship whose changed files hit the earlier parent holds the later parent until it is Done (D-096)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const a = linear.add({ title: "A", state: "In Progress" });
  const b = linear.add({ title: "B", state: "In Progress" });
  const aPart = linear.add({
    title: "A part",
    parentId: a.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Files**\n- src/a.ts\n\n**Size**: S`,
  });
  const bPart = linear.add({
    title: "B part",
    parentId: b.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Files**\n- src/b.ts\n\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.splits = {
    [a.id]: {
      key: a.key,
      parts: [aPart.id],
      at: "2026-12-01T10:00:00.000Z",
      files: ["src/a.ts"],
    },
    [b.id]: {
      key: b.key,
      parts: [bPart.id],
      at: "2026-12-01T11:00:00.000Z",
      files: ["src/b.ts"],
    },
  };
  // The loop reads this object across ticks, so the test can add the held parent's next part.
  const store: LoopStore = {
    async load() {
      return state;
    },
    async save() {},
  };
  const ship: ShipRun = async () => ({
    ok: true,
    committed: true,
    prUrl: "https://github.test/o/r/pull/9",
    created: true,
    changedFiles: ["src/a.ts"],
  });
  const t = setup({ config, linear, store, extra: { ship } });

  const first = await t.loop.tick();
  assert.deepEqual(first.dispatched, [bPart.key], "the later parent builds first");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();

  const hold = state.overlapHolds?.[b.id];
  assert.equal(hold?.with, a.key, "the build-time overlap holds the later parent");
  assert.deepEqual(hold?.files, ["src/a.ts"]);
  assert.equal(typeof hold?.at, "string");

  // The later parent has another part and a queued merge, both of which must wait.
  const bPart2 = linear.add({
    title: "B part 2",
    parentId: b.id,
    state: "Ready",
    description: `${partMarker("backend-2")}\n**Files**\n- src/c.ts\n\n**Size**: S`,
  });
  state.splits = {
    ...state.splits,
    [b.id]: {
      key: b.key,
      parts: [bPart.id, bPart2.id],
      at: "2026-12-01T11:00:00.000Z",
      files: ["src/b.ts", "src/c.ts"],
    },
  };
  b.labels.push("qa:none");
  t.gh.open(bPart.key, 7);
  state.reviewerHeads = {
    [bPart.id]: {
      sha: "sha7",
      verdict: "approved",
      findings: [],
      at: "2026-12-01T11:05:00.000Z",
    },
  };
  state.merges = [
    {
      qaId: "",
      qaKey: "",
      parentId: b.id,
      parentKey: b.key,
      parentUrl: `https://linear.test/${b.key}`,
      approvedAt: "2026-12-01T11:05:00.000Z",
      prs: [
        {
          partId: bPart.id,
          partKey: bPart.key,
          number: 7,
          url: "https://github.test/o/r/pull/7",
          sha: "sha7",
        },
      ],
    },
  ];

  const held = await t.loop.tick();
  assert.deepEqual(held.dispatched, [], "no part of the held parent starts");
  assert.deepEqual(held.merged, [], "no merge of the held parent starts");
  assert.deepEqual(t.gh.merges, []);
  assert.equal(bPart2.state, "Ready");
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-")).length,
    0,
    "no review of the held parent starts",
  );

  // The earlier parent Done ends the hold: the later parent's merge and next part go on.
  a.state = "Done";
  const resumed = await t.loop.tick();
  assert.equal(state.overlapHolds, undefined, "the hold is dropped with the earlier parent");
  assert.deepEqual(resumed.merged, [bPart.key]);
  assert.deepEqual(resumed.dispatched, [bPart2.key]);
});

test("an old split record with no files fails closed and blocks a second parent (D-096)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const a = linear.add({ title: "A", state: "In Progress" });
  const b = linear.add({ title: "B", state: "In Progress" });
  const aPart = linear.add({
    title: "A part",
    parentId: a.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Files**\n- src/a.ts\n\n**Size**: S`,
  });
  const bPart = linear.add({
    title: "B part",
    parentId: b.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Files**\n- src/b.ts\n\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.splits = {
    [a.id]: { key: a.key, parts: [aPart.id], at: "2026-12-01T10:00:00.000Z" },
    [b.id]: {
      key: b.key,
      parts: [bPart.id],
      at: "2026-12-01T11:00:00.000Z",
      files: ["src/b.ts"],
    },
  };
  const t = setup({ config, linear, store: memoryStore(state) });

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [], "the old record blocks the second parent");
  assert.equal(bPart.state, "Ready");
  assert.ok(
    t.logs.includes(`${b.key} waits, overlaps ${a.key} on src/b.ts`),
    "the old record overlaps everything",
  );
});

test("with max_parents 1 the overlap gate changes nothing (D-096)", async () => {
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
  const adapter = fakeAdapter({
    plans: {
      "MET-100": planWithFiles(["backend", "S", "A API", ["src/shared.ts"]]),
      "MET-101": planWithFiles(["backend", "S", "B API", ["src/shared.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });

  const report = await t.loop.tick();
  const firstPart = t.linear.children(first).find((child) => roleOf(child) === "backend");
  assert.deepEqual(report.split, [first.key], "only one parent splits, as before");
  assert.deepEqual(report.dispatched, [firstPart?.key]);
  assert.equal(second.state, "Ready");
  assert.deepEqual(t.linear.children(second), [], "the second parent is not split");
  assert.equal(
    t.logs.some((line) => line.includes(" overlaps ")),
    false,
    "the overlap gate does not run with max_parents 1",
  );
});

test("a part of a parent in Needs input does not dispatch", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "Parked", state: "Needs input" });
  const part = linear.add({
    title: "Part",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: "qa",
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  const t = setup({ linear, store: memoryStore(state) });

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, []);
  assert.equal(part.state, "Ready");
  assert.equal(t.adapter.runs().length, 0);
});

test("at most 3 agents run at once; a finished run frees a slot", async () => {
  const config = backendRoster(mergeLayers([]), 3, { max_concurrent: 3 });
  const t = setup({ config });
  const parent = t.linear.add({ title: "Big one", state: "In Progress" });
  for (let i = 1; i <= 5; i++) {
    t.linear.add({
      title: `Part ${i}`,
      parentId: parent.id,
      description: `${partMarker(`backend-${i}`)}\n**Size**: S`,
    });
  }

  const first = await t.loop.tick();
  assert.equal(first.dispatched.length, 3);
  assert.equal(t.loop.running().length, 3);
  assert.equal((await t.loop.tick()).dispatched.length, 0, "still full");

  t.adapter.pending[0]?.finish("ok");
  await settle();
  assert.equal(t.linear.byKey(first.dispatched[0] ?? "").state, "In Review");

  const next = await t.loop.tick();
  assert.equal(next.dispatched.length, 1);
  assert.equal(t.loop.running().length, 3);
  for (const run of t.adapter.pending) run.finish("ok");
  await t.loop.idle();
  const fifth = await t.loop.tick();
  assert.equal(fifth.dispatched.length, 1);
  for (const run of t.adapter.pending) run.finish("ok");
  await t.loop.idle();
  assert.equal(t.adapter.runs().length, 5);
});

test("max_concurrent and budget_minutes come from the config", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 1, budget_minutes: { S: 5, M: 50 } } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const t = setup({ config });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  t.linear.add({
    title: "a",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: M`,
  });
  t.linear.add({
    title: "b",
    parentId: parent.id,
    description: `${partMarker("frontend")}\n**Size**: S`,
  });

  assert.equal((await t.loop.tick()).dispatched.length, 1);
  assert.equal(t.adapter.runs()[0]?.budgetMs, 50 * 60_000);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  await t.loop.tick();
  assert.equal(t.adapter.runs()[1]?.budgetMs, 5 * 60_000);
});

test("an L issue is never run: L parts or a rejected plan go to Needs input", async () => {
  // Three parents in flight, so all three grill on the same tick (MET-174).
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 3 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "L", "Everything"]),
      "MET-102": plan(["backend", "M", "Half"], ["backend", "S", "Other half"]),
    },
  });
  const t = setup({ config, adapter });
  const stillL = t.linear.add({ title: "Huge", description: BODY("L") });
  const invalid = t.linear.add({ title: "Huge too", description: BODY("L") });
  const splits = t.linear.add({ title: "Huge but splits", description: BODY("L") });

  const report = await t.loop.tick();

  assert.deepEqual(report.escalated, [stillL.key, invalid.key]);
  for (const issue of [stillL, invalid]) {
    assert.equal(issue.state, "Needs input");
    assert.equal(t.linear.children(issue).length, 0);
  }
  const comment = (key: string) =>
    t.linear.comments.filter((c) => c.key === key).at(-1)?.body ?? "";
  assert.match(
    comment(stillL.key),
    /must be split into S or M parts .*D-014.* L parts: Everything/,
  );
  assert.match(comment(invalid.key), /plan for MET-101 was rejected twice/);
  assert.equal(t.pings.length, 2);
  assert.match(t.pings[0] ?? "", /^MET-100 needs input \(split\): /);

  assert.deepEqual(t.linear.children(splits).map(roleOf), ["backend", "backend-2", "qa"]);
  assert.equal(t.adapter.runs().length, 1, "only the first serial part runs");
  assert.ok(t.adapter.runs().every((r) => !r.id.startsWith(stillL.key)));
});

test("a hand-made L sub-issue is not run either", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Too big",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: L`,
  });
  const report = await t.loop.tick();
  assert.deepEqual(report.escalated, [part.key]);
  assert.equal(part.state, "Needs input");
  assert.equal(t.adapter.runs().length, 0);
});

test("a failed run goes back to Ready once; the second failure goes to Needs input", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Flaky",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish("error", "exit 1");
  await t.loop.idle();
  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.attempts[part.id], 1);
  assert.match(t.linear.comments.at(-1)?.body ?? "", /failed \(error: exit 1\)\. Back to Ready/);
  assert.deepEqual(t.wt.removed, [`/wt/${part.key}`]);

  await t.loop.tick();
  assert.equal(t.adapter.runs()[1]?.id, `${part.key}-2`);
  t.adapter.pending[1]?.finish("timeout", "over budget");
  await t.loop.idle();
  assert.equal(part.state, "Needs input");
  assert.match(t.linear.comments.at(-1)?.body ?? "", /failed twice \(timeout: over budget\)/);
  assert.deepEqual(t.pings, [
    `${part.key} needs input (run failed): the backend run failed twice (timeout: over budget) https://linear.test/${part.key}`,
  ]);
  assert.equal(t.memory.state.attempts[part.id], undefined);

  await t.loop.tick();
  assert.equal(t.adapter.runs().length, 2, "Needs input is not picked up again");
});

test("a turn-capped part counts one attempt and is not shipped", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Long build",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  assert.equal(t.adapter.runs()[0]?.maxTurns, undefined, "a builder has no default turn cap");
  t.adapter.pending[0]?.finish("error", "turn cap (80 turns)");
  await t.loop.idle();
  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.attempts[part.id], 1);
  assert.match(t.linear.comments.at(-1)?.body ?? "", /turn cap \(80 turns\)/);
  assert.deepEqual(t.wt.removed, [`/wt/${part.key}`]);
  assert.equal(t.memory.state.shipped?.[part.id], undefined);
});

test("limits.max_turns reaches the task for a size that sets it, and no cap for one that does not (D-070)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_turns: { S: 20 } } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const t = setup({ config });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  t.linear.add({
    title: "small",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  t.linear.add({
    title: "medium",
    parentId: parent.id,
    description: `${partMarker("frontend")}\n**Size**: M`,
  });

  await t.loop.tick();
  const runs = t.adapter.runs();
  assert.equal(runs.length, 2);
  const caps = runs.map((r) => r.maxTurns).sort();
  assert.deepEqual(caps, [20, undefined]);
  const small = runs.find((r) => /small/.test(r.title));
  assert.equal(small?.maxTurns, 20);
});

test("a limited run goes back to Ready and uses no attempt (MET-70)", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Limited",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "usage limit reached");
  await t.loop.idle();
  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.attempts[part.id], undefined);
  assert.equal(t.pings.length, 0);
  assert.ok(!t.linear.comments.some((c) => /failed/.test(c.body)), "no failure comment");
});

// --- usage limits (MET-70) ---------------------------------------------------

/** A clock the test moves by hand. */
function manualClock(start = "2026-11-20T17:37:00.000Z") {
  let now = Date.parse(start);
  return {
    clock: { now: () => new Date(now), setInterval: () => 0, clearInterval: () => {} },
    advance(ms: number) {
      now += ms;
    },
    at: (ms: number) => new Date(now + ms).toISOString(),
  };
}

/** The frontend agent runs on Codex; every other agent on Claude Code. */
const FRONTEND_ON_CODEX = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 3 } },
    agents: { frontend: { harness: "codex", label: "frontend", keyPrefix: "agents.frontend" } },
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);

const BACKEND_ON_OPENCODE = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 3 } },
    agents: { backend: { harness: "opencode", label: "backend", keyPrefix: "agents.backend" } },
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);

/** The backend agent runs on Codex; every other agent on Claude Code. */
const BACKEND_ON_CODEX = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 3 } },
    agents: { backend: { harness: "codex", label: "backend", keyPrefix: "agents.backend" } },
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);

const MINUTE = 60_000;

function part(t: ReturnType<typeof setup>, parentId: string, role: string, title: string) {
  return t.linear.add({ title, parentId, description: `${partMarker(role)}\n**Size**: S` });
}

function gate() {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test("a hold that starts during worktree creation prevents the next adapter start", async () => {
  const time = manualClock();
  const adapter = fakeAdapter();
  const wt = fakeWorktrees();
  const preparing = gate();
  const proceed = gate();
  const t = setup({
    adapter,
    extra: { clock: time.clock },
    worktrees: {
      ...wt.worktrees,
      async create(input) {
        if (input.title === "Second") {
          preparing.open();
          await proceed.promise;
        }
        return wt.worktrees.create(input);
      },
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const first = part(t, parent.id, "backend", "First");
  assert.deepEqual((await t.loop.tick()).dispatched, [first.key]);

  const second = part(t, parent.id, "frontend", "Second");
  const tick = t.loop.tick();
  await preparing.promise;
  adapter.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(MINUTE));
  await settle();
  proceed.open();
  assert.deepEqual((await tick).dispatched, []);
  assert.equal(adapter.runs().length, 1);
  assert.equal(second.state, "Ready");
  assert.deepEqual(t.memory.state.attempts, {});
  assert.ok(wt.removed.includes(`/wt/${second.key}`));
});

test("a limited run holds its harness; the next try skips it and counts no attempt (D-048)", async () => {
  const time = manualClock();
  const codex = fakeAdapter({ id: "codex" });
  const claude = fakeAdapter();
  const t = setup({
    adapter: claude,
    config: FRONTEND_ON_CODEX,
    extra: { clock: time.clock, adapters: { "claude-code": claude.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");
  const ui = part(t, parent.id, "frontend", "UI");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key, ui.key]);
  const resetAt = time.at(60 * MINUTE);
  claude.pending[0]?.finish("limited", "usage limit reached", undefined, resetAt);
  await settle();
  await settle();
  assert.equal(a.state, "Ready");
  assert.equal(t.memory.state.attempts[a.id], undefined, "no attempt used");
  assert.deepEqual(t.memory.state.limits["claude-code"], {
    until: resetAt,
    since: time.at(0),
  });
  assert.equal(t.memory.state.harnessSwitch?.[a.id]?.from, "claude-code");
  assert.deepEqual(
    t.logs.filter((l) => /limited until/.test(l)),
    [limitHoldLine("claude-code", resetAt)],
  );

  // The next tick skips the held harness: the backend runs on Codex, and the frontend joins it.
  codex.pending[0]?.finish("ok");
  const ui2 = part(t, parent.id, "frontend", "UI 2");
  time.advance(30 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key, ui2.key]);
  assert.equal(claude.runs().length, 1, "the held harness starts nothing");
  assert.equal(codex.runs().length, 3, "UI, A and UI 2 all ran on Codex");
  assert.ok(
    t.logs.includes(`${a.key}: Claude Code hit its usage limit, retrying on Codex`),
    t.logs.join("\n"),
  );
  assert.equal(
    t.logs.filter((l) => /limited until/.test(l)).length,
    1,
    "logged once, not per tick",
  );
  for (const run of [...codex.pending]) run.finish("ok");
  await t.loop.idle();
  assert.equal(a.state, "In Review");

  // The reset passes: the hold ends, once.
  time.advance(30 * MINUTE);
  await t.loop.tick();
  assert.deepEqual(t.memory.state.limits, {});
  assert.deepEqual(
    t.logs.filter((l) => /available again/.test(l)),
    [limitAvailableLine("claude-code")],
  );
});

test("a hold shows in the snapshot and reports its start and end once (MET-82)", async () => {
  const time = manualClock();
  const holds: HoldEvent[] = [];
  const t = setup({ extra: { clock: time.clock, onHold: (e) => holds.push(e) } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  part(t, parent.id, "backend", "B");
  assert.deepEqual(t.loop.snapshot().limits, []);

  await t.loop.tick();
  const resetAt = time.at(60 * MINUTE);
  for (const run of [...t.adapter.pending])
    run.finish("limited", "usage limit reached", undefined, resetAt);
  await t.loop.idle();
  assert.deepEqual(t.loop.snapshot().limits, [
    { harness: "claude-code", until: resetAt, backoff: false },
  ]);
  assert.deepEqual(
    holds,
    [{ harness: "claude-code", kind: "start", at: time.at(0) }],
    "one start for two runs",
  );

  time.advance(60 * MINUTE);
  assert.deepEqual(t.loop.snapshot().limits, [], "an expired hold is left out before release");
  time.advance(MINUTE);
  await t.loop.tick();
  assert.deepEqual(
    holds.at(-1),
    { harness: "claude-code", kind: "end", at: resetAt, since: time.at(-61 * MINUTE) },
    "ends at its reset time, with its own start",
  );
  assert.equal(holds.length, 2);
  for (const run of [...t.adapter.pending]) run.finish("ok");
  await t.loop.idle();
});

test("onChange fires when a hold starts and ends (MET-82)", async () => {
  const time = manualClock();
  let loop: CoordinatorLoop | undefined;
  const changes: LoopSnapshot[] = [];
  const t = setup({
    extra: {
      clock: time.clock,
      onChange: () => {
        if (loop !== undefined) changes.push(loop.snapshot());
      },
    },
  });
  loop = t.loop;
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  part(t, parent.id, "backend", "B");

  await t.loop.tick();
  const resetAt = time.at(60 * MINUTE);
  for (const run of [...t.adapter.pending])
    run.finish("limited", "usage limit reached", undefined, resetAt);
  await t.loop.idle();
  assert.ok(
    changes.some((snapshot) => snapshot.limits.length === 1),
    "a hold start publishes",
  );

  const beforeEnd = changes.length;
  time.advance(61 * MINUTE);
  await t.loop.tick();
  assert.ok(changes.length > beforeEnd, "a hold end publishes");
  assert.deepEqual(changes.at(-1)?.limits, [], "the end shows no hold");
  for (const run of [...t.adapter.pending]) run.finish("ok");
  await t.loop.idle();
});

test("a new limit after an expired hold that was not released yet ends the old hold first", async () => {
  const time = manualClock();
  const holds: HoldEvent[] = [];
  const t = setup({
    config: backendRoster(),
    extra: { clock: time.clock, onHold: (e) => holds.push(e) },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  part(t, parent.id, "backend", "B");
  await t.loop.tick();
  const [first, second] = [...t.adapter.pending];
  first?.finish("limited", "usage limit reached", undefined, time.at(10 * MINUTE));
  await settle();
  time.advance(20 * MINUTE);
  second?.finish("limited", "usage limit reached", undefined, time.at(60 * MINUTE));
  await t.loop.idle();
  assert.deepEqual(holds, [
    { harness: "claude-code", kind: "start", at: time.at(-20 * MINUTE) },
    {
      harness: "claude-code",
      kind: "end",
      at: time.at(-10 * MINUTE),
      since: time.at(-20 * MINUTE),
    },
    { harness: "claude-code", kind: "start", at: time.at(0) },
  ]);
});

test("no reset time: a 15 minute backoff that doubles, and an ok run clears it", async () => {
  const time = manualClock();
  const t = setup({ extra: { clock: time.clock } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "rate limit");
  await t.loop.idle();
  assert.equal(t.memory.state.limits["claude-code"]?.backoffMs, 15 * MINUTE);
  assert.ok(t.logs.includes(limitHoldLine("claude-code", time.at(15 * MINUTE), true)));

  time.advance(14 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  time.advance(1 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending.at(-1)?.finish("limited", "rate limit");
  await t.loop.idle();
  assert.equal(t.memory.state.limits["claude-code"]?.backoffMs, 30 * MINUTE, "doubled");
  assert.ok(t.logs.includes(limitHoldLine("claude-code", time.at(30 * MINUTE), true)));

  time.advance(30 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
  assert.deepEqual(t.memory.state.limits, {}, "an ok run clears the backoff");
  assert.equal(a.state, "In Review");
  assert.equal(t.memory.state.attempts[a.id], undefined);
});

test("an in-flight run that ends ok during a backoff hold leaves the hold as it is", async () => {
  const time = manualClock();
  const t = setup({ extra: { clock: time.clock } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  part(t, parent.id, "backend", "B");
  await t.loop.tick();
  const [first, second] = [...t.adapter.pending];
  first?.finish("limited", "rate limit");
  await settle();
  const hold = t.memory.state.limits["claude-code"];
  second?.finish("ok");
  await t.loop.idle();
  assert.deepEqual(t.memory.state.limits["claude-code"], hold);
  assert.deepEqual(t.loop.snapshot().limits, [
    { harness: "claude-code", until: time.at(15 * MINUTE), backoff: true },
  ]);
});

test("a hold that starts during QA checkout prevents the reviewer from starting", async () => {
  const time = manualClock();
  const wt = fakeWorktrees();
  const preparing = gate();
  const proceed = gate();
  const t = setup({
    extra: { clock: time.clock },
    worktrees: {
      ...wt.worktrees,
      async checkout(input) {
        preparing.open();
        await proceed.promise;
        return wt.worktrees.checkout(input);
      },
    },
  });
  const work = t.linear.add({ title: "Work", state: "In Progress" });
  const first = part(t, work.id, "backend", "First");
  const { backend, qa } = qaFixture(t, "In Progress");
  assert.deepEqual((await t.loop.tick()).dispatched, [first.key]);

  backend.state = "In Review";
  t.gh.open(backend.key, 7);
  await t.loop.tick();
  await preparing.promise;
  t.adapter.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(MINUTE));
  await settle();
  proceed.open();
  await t.loop.idle();

  assert.equal(t.adapter.runs().length, 1);
  assert.equal(qa.state, "Ready");
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.deepEqual(t.gh.reviews, []);
  assert.ok(wt.removed.includes(`/wt/${qa.key}-sha7`));
});

test("a limited QA run counts no QA failure and goes back to Ready", async () => {
  const time = manualClock();
  const t = setup({ extra: { clock: time.clock } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(MINUTE));
  await t.loop.idle();
  assert.equal(qa.state, "Ready");
  assert.equal(backend.state, "In Review", "the part is not sent back");
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.equal(t.gh.reviews.length, 0);
  assert.equal(t.linear.comments.length, 0);
  assert.deepEqual(t.wt.removed, [`/wt/${qa.key}-sha7`]);
  assert.equal(parent.state, "In Progress");
  assert.deepEqual((await t.loop.tick()).dispatched, [], "QA waits for the reset");

  time.advance(MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
});

test("a QA checkout error counts no failure, and the next tick runs QA again", async () => {
  const wt = fakeWorktrees();
  let fail = true;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const t = setup({
    worktrees: {
      ...wt.worktrees,
      async checkout(input) {
        if (fail) {
          fail = false;
          await wait;
          throw new Error("fetch failed");
        }
        return wt.worktrees.checkout(input);
      },
    },
  });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  release();
  await t.loop.idle();
  assert.equal(qa.state, "Ready");
  assert.notEqual(qa.state, "Needs input");
  assert.equal(backend.state, "In Review", "the part is not sent back");
  assert.equal(parent.state, "In Progress");
  assert.deepEqual(t.memory.state.qaFailures, {}, "no QA failure counted");
  assert.deepEqual(t.memory.state.reviewedHeads ?? {}, {});
  assert.equal(t.gh.reviews.length, 0);
  assert.equal(t.linear.comments.length, 0, "no comment is posted");
  assert.deepEqual(t.pings, []);
  assert.ok(
    t.logs.includes(
      `${qa.key}: QA not judged (could not check out PR #7: fetch failed), re-queued`,
    ),
  );

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key], "the next tick runs QA again");
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(t.gh.reviews.length, 1, "the retry really reviews the PR");
  assert.equal(backend.state, "In Review");
});

test("a Linear network error keeps the QA verdict and posts it after two failed ticks (MET-213)", async () => {
  const linear = new FakeLinear();
  let failComment = true;
  let failMove = true;
  const networkError = () => new LinearError("network", "Linear request failed: fetch failed");
  const comment = linear.comment.bind(linear);
  const moveTo = linear.moveTo.bind(linear);
  linear.comment = async (id, body) => {
    if (failComment) throw networkError();
    return comment(id, body);
  };
  linear.moveTo = async (id, state) => {
    if (failMove && state === "Ready") throw networkError();
    return moveTo(id, state);
  };
  const t = setup({ linear });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, true));
  await t.loop.idle();

  assert.equal(qa.state, "In Progress", "the QA ticket stays In Progress while the verdict waits");
  assert.equal(parent.state, "In Progress");
  assert.deepEqual(t.memory.state.qaFailures, {}, "no QA failure counted");
  assert.ok(t.memory.state.pendingQa?.[qa.id], "the verdict is kept");
  assert.equal(t.gh.reviews.length, 1, "the GitHub review posted");
  assert.equal(t.linear.comments.length, 0, "the Linear comment did not");

  failComment = false;
  await t.loop.tick();
  assert.ok(t.memory.state.pendingQa?.[qa.id], "the failed move keeps the verdict");
  assert.equal(qa.state, "In Progress");
  assert.equal(t.linear.comments.filter((c) => c.key === qa.key).length, 1);

  failMove = false;
  await t.loop.tick();
  assert.equal(t.memory.state.pendingQa, undefined, "the third tick finishes the writes");
  assert.equal(qa.state, "Done", "the merge gate takes the approval in the same tick");
  assert.equal(t.linear.comments.filter((c) => c.key === qa.key).length, 1);
  assert.equal(t.gh.reviews.length, 1);
  assert.equal(t.linear.moves.filter((m) => m.state === "Needs input").length, 0);
  assert.equal(parent.state, "Done");
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.deepEqual(
    t.gh.merges.map((m) => m.number),
    [7],
    "the approved PR merged once after the retry",
  );
  assert.ok(t.logs.includes(`${qa.key}: QA verdict posted after retry`));
});

test("a GitHub network error keeps the QA verdict and posts it on the next tick (MET-213)", async () => {
  const gh = fakeGitHub();
  let fail = true;
  const github: GitHub = {
    ...gh.github,
    async postReview(number, review) {
      if (fail) {
        fail = false;
        throw new Error("read ECONNRESET");
      }
      return gh.github.postReview(number, review);
    },
  };
  const t = setup({ extra: { github } });
  const { backend, qa } = qaFixture(t);
  gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, true));
  await t.loop.idle();

  assert.equal(gh.reviews.length, 0, "the review post failed");
  assert.equal(qa.state, "In Progress");
  assert.ok(t.memory.state.pendingQa?.[qa.id]);
  assert.deepEqual(t.memory.state.qaFailures, {}, "no QA failure counted");
  assert.deepEqual(t.memory.state.merges, []);

  await t.loop.tick();
  assert.equal(gh.reviews.length, 1);
  assert.equal(gh.reviews[0]?.event, "APPROVE");
  assert.equal(t.memory.state.pendingQa, undefined);
  assert.equal(qa.state, "Done", "the merge gate takes the approval in the same tick");
  assert.equal(gh.merges.length, 1, "the approval merged after the retry");
  assert.ok(t.logs.includes(`${qa.key}: QA verdict posted after retry`));
});

test("retrying a QA send-back keeps its cases and counts the verdict once", async () => {
  const t = setup();
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  let down = true;
  const comment = t.linear.comment.bind(t.linear);
  t.linear.comment = async (id, body) => {
    if (id === qa.id && down) throw new Error("fetch failed");
    return comment(id, body);
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(false, true));
  await t.loop.idle();

  assert.equal(backend.state, "Ready", "the part move succeeded before the outage");
  const cases = t.memory.state.pendingQa?.[qa.id]?.reviews[0]?.cases;
  assert.equal(cases?.length, 1);
  assert.deepEqual((await t.loop.tick()).dispatched, [], "the fix waits for its QA feedback");
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.deepEqual(t.pings, []);

  down = false;
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.equal(t.memory.state.pendingQa, undefined);
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.deepEqual(t.memory.state.qaFeedback[backend.id]?.cases, cases);
  // One triage comment (D-068) and one send-back comment, each posted once.
  assert.deepEqual(
    t.linear.comments
      .filter((c) => c.key === backend.key)
      .map((c) => (c.body.startsWith("**harnessd triage**") ? "triage" : "send-back")),
    ["triage", "send-back"],
  );
  assert.equal(t.gh.reviews.length, 1);
  assert.deepEqual(t.pings, []);
  (await nextRun(t.adapter, 2)).finish("ok");
  await t.loop.idle();
});

test("three failed Linear ticks in a row reset the connections once (MET-213)", async () => {
  let down = true;
  function failWhileDown() {
    if (down) throw new LinearError("network", "Linear request failed: fetch failed");
  }
  class UnreachableLinear extends FakeLinear {
    override get readTick(): (() => Promise<TickIssue[]>) | undefined {
      const read = super.readTick;
      if (read === undefined) return undefined;
      return async () => {
        failWhileDown();
        return read();
      };
    }

    override async listReadyContaining(text: string, needsInputText?: string) {
      failWhileDown();
      return super.listReadyContaining(text, needsInputText);
    }
  }
  const linear = new UnreachableLinear();
  let resets = 0;
  linear.resetConnections = () => {
    resets += 1;
  };
  const t = setup({ linear });
  const tick = () => t.loop.tick().catch(() => undefined);

  await tick();
  await tick();
  assert.equal(resets, 0, "two failed ticks are not enough");
  down = false;
  await tick();
  assert.equal(resets, 0, "a clean tick starts the count again");
  down = true;
  await tick();
  await tick();
  assert.equal(resets, 0);
  await tick();
  assert.equal(resets, 1, "the third failed tick in a row resets the pool");
  await tick();
  assert.equal(resets, 1, "the count starts again after a reset");
  assert.equal(
    t.logs.filter((line) => line === "Linear unreachable for 3 ticks, connections reset").length,
    1,
  );
});

test("a failing post-grill child read counts toward the connection reset (MET-469 R2)", async () => {
  class FailingFreshChildren extends FakeLinear {
    override async listChildren(_parentId: string): Promise<never> {
      throw new LinearError("network", "Linear request failed: fetch failed");
    }
  }
  const linear = new FailingFreshChildren();
  let resets = 0;
  linear.resetConnections = () => {
    resets += 1;
  };
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"]) },
  });
  const t = setup({ linear, adapter });
  t.linear.add({ title: "Feature", labels: ["ui"], description: BODY("S") });

  await t.loop.tick();
  await t.loop.tick();
  assert.equal(resets, 0, "two failed ticks are not enough");
  await t.loop.tick();
  assert.equal(resets, 1, "the third failed post-grill read resets the pool");
  assert.equal(
    t.logs.filter((line) => line === "Linear unreachable for 3 ticks, connections reset").length,
    1,
  );
});

// --- fallback harness (MET-81) ------------------------------------------------

/** The backend agent runs on Claude Code with opus, and on Codex with gpt-5 while Claude Code is held. */
const BACKEND_WITH_FALLBACK = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 3 } },
    agents: {
      backend: {
        model: "opus",
        fallback_harness: "codex",
        fallback_model: "gpt-5",
        label: "backend",
        keyPrefix: "agents.backend",
      },
    },
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);

function fallbackSetup(config = BACKEND_WITH_FALLBACK) {
  const time = manualClock();
  const codex = fakeAdapter({ id: "codex" });
  const claude = fakeAdapter();
  const t = setup({
    adapter: claude,
    config,
    extra: { clock: time.clock, adapters: { "claude-code": claude.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  return { t, time, codex, claude, parent };
}

test("while the main harness is held, the agent runs on its fallback harness and model, then on the main one after the reset", async () => {
  const { t, time, codex, claude, parent } = fallbackSetup();
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(claude.runs()[0]?.model, "opus");
  claude.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(60 * MINUTE));
  await t.loop.idle();
  assert.equal(a.state, "Ready");

  time.advance(5 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(claude.runs().length, 1, "the held harness starts nothing");
  assert.equal(codex.runs().length, 1);
  assert.equal(codex.runs()[0]?.model, "gpt-5");
  assert.ok(
    t.logs.includes(`${a.key}: Claude Code hit its usage limit, retrying on Codex`),
    t.logs.join("\n"),
  );
  codex.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(a.state, "In Review");
  assert.ok(t.memory.state.limits["claude-code"], "an ok fallback run does not end the main hold");

  time.advance(55 * MINUTE);
  const b = part(t, parent.id, "backend", "B");
  assert.deepEqual((await t.loop.tick()).dispatched, [b.key]);
  assert.equal(claude.runs().length, 2, "back on the main harness after the reset");
  assert.equal(claude.runs()[1]?.model, "opus");
  assert.equal(codex.runs().length, 1);
  claude.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("a held fallback harness is not used: the part waits in Ready", async () => {
  const { t, time, codex, claude, parent } = fallbackSetup();
  const a = part(t, parent.id, "backend", "A");

  await t.loop.tick();
  claude.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(60 * MINUTE));
  await t.loop.idle();
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  codex.pending[0]?.finish("limited", "rate limit", undefined, time.at(30 * MINUTE));
  await t.loop.idle();
  assert.equal(a.state, "Ready");
  assert.equal(t.memory.state.attempts[a.id], undefined);
  assert.ok(t.memory.state.limits.codex, "the fallback run's limit holds the fallback harness");

  time.advance(10 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [], "both harnesses are held");
  assert.equal(claude.runs().length + codex.runs().length, 2);

  time.advance(20 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key], "the fallback hold ended first");
  assert.equal(codex.runs().length, 2);
  codex.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("no fallback harness, or one with no adapter: a held agent waits as before", async () => {
  const time = manualClock();
  const claude = fakeAdapter();
  const t = setup({ adapter: claude, config: BACKEND_WITH_FALLBACK, extra: { clock: time.clock } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  await t.loop.tick();
  claude.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(60 * MINUTE));
  await t.loop.idle();
  assert.deepEqual((await t.loop.tick()).dispatched, [], "codex has no adapter");
  assert.ok(!t.logs.some((l) => / while /.test(l)));
  assert.equal(a.state, "Ready");
});

test("refreshAgents swaps the agent table, so the next dispatch runs on the new harness and model (MET-305)", async () => {
  const time = manualClock();
  const claude = fakeAdapter();
  const codex = fakeAdapter({ id: "codex" });
  const config = mergeLayers([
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
  ]);
  const t = setup({
    adapter: claude,
    config,
    extra: { clock: time.clock, adapters: { "claude-code": claude.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");
  const b = part(t, parent.id, "backend", "B");

  // The first dispatch uses the table the loop was built with: Claude Code, harness default.
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(claude.runs().length, 1);
  assert.equal(claude.runs()[0]?.model, undefined);
  claude.pending[0]?.finish("ok");
  await t.loop.idle();

  // The save refreshes the running loop's agent table; the run in flight is already gone.
  const backend = config.agents.backend;
  assert.ok(backend, "the default team has a backend agent");
  const agents: typeof config.agents = {
    ...config.agents,
    backend: { ...backend, harness: "codex", model: "gpt-5" },
  };
  t.loop.refreshAgents(agents);

  // The next dispatch resolves the new harness and model.
  assert.deepEqual((await t.loop.tick()).dispatched, [b.key]);
  assert.equal(claude.runs().length, 1, "the old harness starts nothing more");
  assert.equal(codex.runs()[0]?.model, "gpt-5");
  codex.pending[0]?.finish("ok");
  await t.loop.idle();

  // 'Harness default' (an empty model) clears the model: the next dispatch runs with no
  // model id at all, so the harness default applies (review R2).
  const c = part(t, parent.id, "backend", "C");
  const cleared: typeof config.agents = {
    ...config.agents,
    backend: { ...backend, harness: "codex", model: "" },
  };
  t.loop.refreshAgents(cleared);
  assert.deepEqual((await t.loop.tick()).dispatched, [c.key]);
  assert.equal(codex.runs()[1]?.model, undefined);
  codex.pending[1]?.finish("ok");
  await t.loop.idle();
});

/** The mid-grill team-save fixture (QA case C1): the grill starts on Claude Code, and the
 *  fake adapter's grill start refreshes the running loop's agent table to Codex with
 *  gpt-5, as POST /api/team does (MET-305). */
function midGrillFixture(codexOptions: Parameters<typeof fakeAdapter>[0] = {}) {
  const time = manualClock();
  let onGrillStart: ((task: Task) => void) | undefined;
  const claude = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API for avatars"]) },
    onStart: (task) => onGrillStart?.(task),
  });
  const codex = fakeAdapter({
    id: "codex",
    plans: { "MET-100": plan(["backend", "S", "API for avatars"]) },
    ...codexOptions,
  });
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const t = setup({
    adapter: claude,
    config,
    extra: { clock: time.clock, adapters: { "claude-code": claude.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator", "p1"] });
  parent.description = BODY("M");
  onGrillStart = (task) => {
    if (!task.id.startsWith("grill-")) return;
    const coordinator = config.agents.coordinator;
    assert.ok(coordinator);
    t.loop.refreshAgents({
      ...config.agents,
      coordinator: { ...coordinator, harness: "codex", model: "gpt-5" },
    });
  };
  return { t, parent, claude, codex };
}

test("a team save during the grill dispatches the plan on the new harness and model (QA case C1)", async () => {
  const { t, parent, claude, codex } = midGrillFixture();

  const report = await t.loop.tick();

  // The grill in flight kept Claude Code; the plan, the next coordinator run, went to
  // Codex with the saved model.
  const coordinatorTasks = (a: ReturnType<typeof fakeAdapter>) =>
    a.tasks.filter((task) => /^(grill|plan)-/.test(task.id));
  assert.deepEqual(
    coordinatorTasks(claude).map((task) => task.id),
    ["grill-MET-100-1"],
  );
  assert.deepEqual(
    coordinatorTasks(codex).map((task) => [task.id, task.model]),
    [["plan-MET-100", "gpt-5"]],
  );
  assert.deepEqual(report.split, [parent.key]);
  assert.equal(parent.state, "In Progress");
});

test("a mid-grill save's plan timeout records Codex as the failed harness, not Claude Code (review R1)", async () => {
  const { t, parent, claude, codex } = midGrillFixture({
    planStatus: "timeout",
    planError: "budget of 1800000ms exceeded",
  });

  const report = await t.loop.tick();

  // The grill stayed on Claude Code; the plan ran on Codex and timed out there.
  assert.deepEqual(
    claude.tasks.filter((task) => /^(grill|plan)-/.test(task.id)).map((task) => task.id),
    ["grill-MET-100-1"],
  );
  assert.deepEqual(
    codex.tasks.map((task) => task.id),
    ["plan-MET-100"],
  );
  // D-048 names the harness that failed: Codex, not the grill's Claude Code.
  assert.equal(t.memory.state.harnessSwitch?.[parent.id]?.from, "codex");
  assert.equal(t.memory.state.harnessSwitch?.[parent.id]?.reason, "timed out");
  assert.match(t.logs.join("\n"), /plan failed, retrying next tick/);
  assert.deepEqual(report.split, [], "the split waits for the next tick");
});

test("a plan sign-in failure marks Codex unavailable and the split completes on Claude Code (review R1)", async () => {
  const { t, parent, claude, codex } = midGrillFixture({
    planStatus: "error",
    planError: "not signed in",
    planReason: "auth",
  });

  const first = await t.loop.tick();
  // The switch record names the plan's own harness, so healthy Claude Code is not marked.
  assert.equal(t.memory.state.harnessSwitch?.[parent.id]?.from, "codex");
  assert.equal(t.memory.state.harnessSwitch?.[parent.id]?.reason, "is not signed in");
  assert.deepEqual(first.split, []);

  // The next tick: Codex is not signed in for this issue, so the grill and the plan run
  // on Claude Code, and the split completes there.
  const second = await t.loop.tick();
  assert.deepEqual(second.split, [parent.key]);
  assert.deepEqual(
    codex.tasks.map((task) => task.id),
    ["plan-MET-100"],
    "Codex runs nothing more",
  );
  assert.equal(
    claude.tasks.filter((task) => task.id.startsWith("grill-")).length,
    2,
    "the retry grilled on Claude Code",
  );
});

test("a timeout moves the next try to the next harness; it counts an attempt only once no other harness is left (D-048, D-068)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: { adapters: { opencode: opencode.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(opencode.runs().length, 1);
  opencode.pending[0]?.finish("timeout", "budget of 1800000ms exceeded");
  await t.loop.idle();
  assert.equal(a.state, "Ready");
  assert.equal(t.memory.state.attempts[a.id], undefined, "Codex can still retry it (D-068)");
  assert.equal(t.memory.state.harnessSwitch?.[a.id]?.from, "opencode");
  assert.match(
    t.linear.comments.find((c) => c.key === a.key)?.body ?? "",
    /^\*\*harnessd triage\*\*: MET-\d+ round 0 is `harness`\.\n\n- Evidence: the harness timed out\n- Action: Run again on the next harness \(D-048\); no attempt counted/,
  );

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(codex.runs().length, 1, "the retry runs on the next harness");
  assert.equal(opencode.runs().length, 1, "the timed-out harness does not retry");
  assert.ok(t.logs.includes(`${a.key}: OpenCode timed out, retrying on Codex`), t.logs.join("\n"));

  // Each usable harness failed once in a row: now the failure counts (D-014).
  codex.pending.at(-1)?.finish("timeout", "budget of 1800000ms exceeded");
  await t.loop.idle();
  assert.equal(t.memory.state.attempts[a.id], 1);
  assert.equal(a.state, "Ready");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  opencode.pending.at(-1)?.finish("timeout", "budget of 1800000ms exceeded");
  await t.loop.idle();
  assert.equal(a.state, "Needs input", "two counted failures still go to Needs input");
  assert.equal(t.memory.state.harnessSwitch?.[a.id], undefined);
  assert.equal(t.pings.length, 1);
});

test("a harness whose installed check failed is skipped (D-048)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: {
      adapters: { opencode: opencode.adapter, codex: codex.adapter },
      harnessChecks: () => [{ id: "harness.opencode.cli", state: "missing" as const }],
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(opencode.runs().length, 0, "the not-installed harness starts nothing");
  assert.equal(codex.runs().length, 1);
  assert.ok(
    t.logs.includes(`${a.key}: OpenCode is not installed, running on Codex`),
    t.logs.join("\n"),
  );
  codex.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("with no harness left the issue stays Ready and logs the line once (D-048)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: {
      harnessChecks: () => [
        { id: "harness.opencode.cli", state: "missing" as const },
        { id: "harness.codex.cli", state: "missing" as const },
        { id: "harness.claude-code.cli", state: "missing" as const },
      ],
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(a.state, "Ready");
  assert.equal(t.memory.state.attempts[a.id], undefined, "no attempt is counted");
  assert.deepEqual(t.linear.comments, [], "no comment is posted");
  assert.deepEqual(t.pings, [], "no notice is sent");
  const lines = t.logs.filter((l) => l.startsWith(`${a.key}: no harness left`));
  assert.equal(lines.length, 1, "logged once per set of reasons");
  assert.match(lines[0] ?? "", /OpenCode is not installed/);
  assert.match(lines[0] ?? "", /Codex has no adapter/);
});

test("a turn cap keeps the same harness and counts one attempt (D-048)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: { adapters: { opencode: opencode.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  await t.loop.tick();
  opencode.pending[0]?.finish(
    "error",
    "turn cap (80 turns)",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "turn_cap",
  );
  await t.loop.idle();
  assert.equal(t.memory.state.harnessSwitch?.[a.id], undefined, "no switch on a turn cap");
  assert.equal(t.memory.state.attempts[a.id], 1);

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(opencode.runs().length, 2, "the retry stays on the same harness");
  assert.equal(codex.runs().length, 0);
  opencode.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("a ship failure keeps the harness of the switched run (D-048)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const a = linear.add({
    title: "A",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const store = memoryStore();
  store.state.harnessSwitch = {
    [a.id]: { from: "opencode", reason: "timed out", at: "2026-11-23T09:00:00.000Z" },
  };
  const t = setup({
    linear,
    store,
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: {
      adapters: { opencode: opencode.adapter, codex: codex.adapter },
      ship: async () => ({ ok: false as const, error: "push failed: nope" }),
    },
  });

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(codex.runs().length, 1, "the switch picks the next harness");
  assert.equal(opencode.runs().length, 0);
  codex.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(a.state, "Ready");
  const failure = t.loop.snapshot().failed?.backend;
  assert.equal(failure?.issueKey, a.key);
  assert.ok(failure && Number.isFinite(Date.parse(failure.at)));
  assert.equal(Object.hasOwn(store.state, "failed"), false);
  assert.equal(store.state.attempts[a.id], 1);
  assert.equal(store.state.harnessSwitch?.[a.id]?.from, "opencode", "the record stays");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(t.loop.snapshot().failed?.backend, undefined);
  assert.equal(codex.runs().length, 2, "the retry stays on the same harness");
  assert.equal(opencode.runs().length, 0);
  codex.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("a grill timeout switches the coordinator harness (D-048)", async () => {
  const claude = fakeAdapter({ grillStatus: "timeout" });
  const codex = fakeAdapter({ id: "codex", plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({
    adapter: claude,
    extra: { adapters: { "claude-code": claude.adapter, codex: codex.adapter } },
  });
  const issue = t.linear.add({ title: "Work", description: BODY("M") });

  const first = await t.loop.tick();
  assert.deepEqual(first.split, []);
  assert.equal(issue.state, "Ready");
  assert.equal(t.memory.state.harnessSwitch?.[issue.id]?.from, "claude-code");
  assert.equal(claude.tasks.filter((task) => task.id.startsWith("grill-")).length, 2, "two tries");

  const next = await t.loop.tick();
  assert.deepEqual(next.split, [issue.key]);
  assert.ok(
    codex.tasks.some((task) => task.id.startsWith("grill-")),
    "the grill ran on Codex",
  );
  assert.ok(
    t.logs.includes(`${issue.key}: Claude Code timed out, retrying on Codex`),
    t.logs.join("\n"),
  );
  assert.equal(t.memory.state.harnessSwitch?.[issue.id], undefined, "the split ends the switch");
});

test("a limited grill or plan run does not escalate: the issue stays Ready, nothing is posted", async () => {
  for (const which of ["grill", "plan"] as const) {
    const time = manualClock();
    const adapter = fakeAdapter(
      which === "grill" ? { grillStatus: "limited" } : { planStatus: "limited" },
    );
    const t = setup({ adapter, extra: { clock: time.clock } });
    const issue = t.linear.add({ title: "Work", description: BODY("M") });

    const report = await t.loop.tick();
    assert.deepEqual(report.escalated, [], which);
    assert.deepEqual(report.split, [], which);
    assert.equal(issue.state, "Ready", which);
    assert.equal(t.linear.children(issue).length, 0, which);
    assert.deepEqual(t.pings, [], which);
    assert.ok(t.memory.state.limits["claude-code"], `${which}: the coordinator harness is held`);
    if (which === "grill") assert.deepEqual(t.linear.comments, []);
    const runs = t.adapter.tasks.length;
    await t.loop.tick();
    assert.equal(t.adapter.tasks.length, runs, `${which}: no run while held`);
  }
});

test("a hold in loop.json survives a restart", async () => {
  const time = manualClock();
  const state = emptyLoopState();
  state.limits["claude-code"] = { until: time.at(60 * MINUTE), since: time.at(0) };
  const store = memoryStore(state);
  const t = setup({ store, extra: { clock: time.clock } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  time.advance(60 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.deepEqual(store.state.limits, {});
});

test("QA reviews one part as soon as it reaches In Review, at its PR head", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const backend = t.linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const frontend = t.linear.add({
    title: "UI",
    parentId: parent.id,
    state: "In Progress",
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.linear.relations.push(
    { blocker: backend.id, blocked: qa.id },
    { blocker: frontend.id, blocked: qa.id },
  );
  t.gh.open(backend.key, 7);
  // MET-226: the reviewer approved this head, so QA may start.
  t.memory.state.reviewerHeads = {
    [backend.id]: {
      sha: "sha7",
      verdict: "approved",
      findings: [],
      at: "2026-11-23T10:00:00.000Z",
    },
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  assert.equal(qa.state, "In Progress");
  await settle();

  assert.deepEqual(t.wt.checkouts, [
    { issueKey: qa.key, title: "pr 7", branch: backend.key.toLowerCase(), sha: "sha7" },
  ]);
  const path = `/wt/${qa.key}-sha7`;
  assert.deepEqual(t.commands, [
    { command: "pnpm install --frozen-lockfile --prefer-offline", cwd: path },
    { command: "pnpm test", cwd: path },
  ]);
  const run = t.adapter.runs()[0];
  assert.equal(t.adapter.pending[0]?.cwd, path);
  assert.equal(run?.id, `${qa.key}-qa-1-pr7`);
  assert.ok((run?.budgetMs ?? 0) <= 120 * 60_000);
  assert.match(run?.prompt ?? "", /1\. Works\n2\. Has tests/);
  assert.match(run?.prompt ?? "", /`pnpm test` passed/);
  assert.match(run?.prompt ?? "", /diff --git a\/src\/x\.ts/);
  assert.match(run?.prompt ?? "", /## CI\n- CI \/ test: success/);
  assert.match(run?.prompt ?? "", /## Part brief\nharnessd part: backend/);
  assert.match(run?.prompt ?? "", /Judge each item only from the test results/);
  assert.doesNotMatch(run?.prompt ?? "", /code style|code quality|Open a file only/);
  assert.doesNotMatch(run?.prompt ?? "", /Read the diff and the code/);
  assert.equal(
    t.memory.state.inFlight[0]?.worktree,
    path,
    "the worktree is recorded for a restart",
  );

  t.adapter.pending[0]?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(t.gh.reviews.length, 1);
  assert.equal(t.gh.reviews[0]?.event, "APPROVE");
  assert.equal(t.gh.reviews[0]?.commitId, "sha7");
  assert.deepEqual(t.wt.removed, [path]);
  assert.equal(qa.state, "Ready", "QA waits Ready for the next part");
  assert.equal(backend.state, "In Review");
  assert.equal(frontend.state, "In Progress", "the other part is untouched");
  assert.match(t.linear.comments.at(-1)?.body ?? "", /approved.*\n\n.*PR #7.*review-1/s);
  assert.deepEqual(t.memory.state.inFlight, []);
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id], {
    sha: "sha7",
    verdict: "approved",
  });
  assert.equal(
    t.memory.state.reviewedHeads?.[backend.id]?.cases,
    undefined,
    "an approval stores no cases",
  );
  assert.deepEqual(
    t.memory.state.merges.map((m) => [m.qaKey, m.prs.map((p) => [p.number, p.sha])]),
    [[qa.key, [[7, "sha7"]]]],
    "one merge entry with one PR",
  );
});

for (const mode of ["agent", "tests"]) {
  test(`QA in ${mode} mode stays Ready until the reviewer approves the PR head (MET-226)`, async () => {
    const t = setup({ config: ONE_AT_A_TIME });
    const fx = qaFixture(t);
    const { backend, qa } = fx;
    trackShippedPart(t, fx);
    t.memory.state.reviewerHeads = {};
    if (mode === "tests") {
      backend.description += "\n\n**Verify**\n- `pnpm test` → exits 0\n\n**QA**: tests";
    }
    t.gh.open(backend.key, 7);

    assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
    assert.equal(qa.state, "Ready");
    assert.deepEqual(t.commands, [], "QA tests have not started");
    const line = `${qa.key} waits, ${backend.key} review pending`;
    assert.equal(t.logs.filter((entry) => entry === line).length, 1);

    assert.deepEqual((await t.loop.tick()).dispatched, [], "the same pending set waits quietly");
    assert.equal(t.logs.filter((entry) => entry === line).length, 1);

    (await nextRun(t.adapter)).finish(
      "ok",
      undefined,
      JSON.stringify({ decision: "approve", findings: [] }),
    );
    await t.loop.idle();
    assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
    if (mode === "agent")
      (await nextRun(t.adapter, 2)).finish("ok", undefined, verdict(true, true));
    await t.loop.idle();
    assert.equal(t.adapter.runs().length, mode === "tests" ? 1 : 2);
    assert.equal(t.memory.state.merges[0]?.prs[0]?.sha, "sha7");
  });
}

test("a head that moves during QA re-queues the round, and QA runs on the new head with no re-review (MET-226, D-102)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const fx = qaFixture(t);
  const { backend, qa } = fx;
  trackShippedPart(t, fx);
  t.gh.open(backend.key, 7);
  // Each read is a snapshot, as a fresh `gh pr view` is, so the round sees a push mid-run.
  const read = t.gh.github.findPrForIssue.bind(t.gh.github);
  t.gh.github.findPrForIssue = async (key) => {
    const found = await read(key);
    return found === undefined ? undefined : { ...found };
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  const pr = t.gh.prs[backend.key];
  assert.ok(pr);
  pr.headRefOid = "sha7-pushed";
  t.adapter.pending[0]?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();

  assert.equal(qa.state, "Ready", "the stale round is re-queued");
  assert.deepEqual(t.memory.state.qaFailures, {}, "a stale verdict counts no QA failure");
  assert.deepEqual(t.gh.reviews, [], "no verdict is posted for the head that moved");
  assert.deepEqual(t.memory.state.merges, []);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key], "QA runs on the new head");
  await nextRun(t.adapter, 2);
  assert.equal(t.wt.checkouts.at(-1)?.sha, "sha7-pushed");
  assert.equal(t.adapter.runs().filter((run) => run.role === "reviewer").length, 0);
});

test("a reloaded stale pending QA result re-queues QA and counts no failure (MET-232)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-stale-qa-"));
  roots.push(root);
  const fx = reviewFixture();
  assert.ok(fx.qa);
  const qa = fx.qa;
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.qaFailures = { [fx.parent.id]: 1 };
  fx.state.pendingQa = {
    [qa.id]: {
      parentId: fx.parent.id,
      qaKey: qa.key,
      reviews: [
        {
          partId: fx.part.id,
          partKey: fx.part.key,
          decision: "error",
          failing: [],
          prNumber: 7,
          prUrl: "https://github.test/o/r/pull/7",
          head: "sha7",
          event: "COMMENT",
          body: "**harnessd QA**: re-queued.",
          done: true,
          stale: true,
          error: "the PR head moved from sha7 to sha8 during QA",
        },
      ],
      done: [],
    },
  };
  const store = createFileLoopStore(root);
  await store.save(fx.state);
  assert.equal((await store.load()).pendingQa?.[qa.id]?.reviews[0]?.stale, true, "reloaded stale");

  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  assert.equal(qa.state, "Ready", "the stale round is re-queued");
  const after = await store.load();
  assert.deepEqual(after.qaFailures, { [fx.parent.id]: 1 }, "the count is unchanged");
  assert.deepEqual(t.pings, [], "no notice is sent");
  assert.equal(fx.parent.state, "In Progress", "no escalation");
  assert.equal(after.pendingQa, undefined, "the settled record is dropped");
  assert.deepEqual(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key),
    [],
    "no parent comment",
  );
});

/** A pending QA approval for the review fixture's part, saved at PR #7 sha7 (MET-233). */
function pendingQaApproval(fx: ReturnType<typeof reviewFixture>) {
  const qa = fx.qa;
  assert.ok(qa);
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "approved",
      findings: [],
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  fx.state.qaFailures = { [fx.parent.id]: 1 };
  // The live round records its approval before its pending post and settle finish; the retry
  // must clear it when it discards the verdict (MET-233).
  fx.state.reviewedHeads = { [fx.part.id]: { sha: "sha7", verdict: "approved" } };
  fx.state.pendingQa = {
    [qa.id]: {
      parentId: fx.parent.id,
      qaKey: qa.key,
      reviews: [
        {
          partId: fx.part.id,
          partKey: fx.part.key,
          decision: "approve",
          failing: [],
          prNumber: 7,
          prUrl: "https://github.test/o/r/pull/7",
          head: "sha7",
          event: "APPROVE",
          body: "**harnessd QA**: approved.",
          done: false,
        },
      ],
      done: [],
    },
  };
  return qa;
}

test("a pending QA retry drops a verdict whose PR head moved before it posts (MET-233)", async () => {
  const fx = reviewFixture();
  const qa = pendingQaApproval(fx);
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  const pr = t.gh.prs[fx.part.key];
  assert.ok(pr);
  pr.headRefOid = "sha8";
  qa.state = "In Progress";

  await t.loop.tick();

  assert.deepEqual(t.gh.reviews, [], "the stale verdict is never posted");
  assert.ok(
    t.linear.moves.some((move) => move.key === qa.key && move.state === "Ready"),
    "QA is re-queued; with one review pass it may start again on the new head (D-102)",
  );
  assert.deepEqual(store.state.qaFailures, { [fx.parent.id]: 1 }, "the count is unchanged");
  assert.equal(store.state.pendingQa, undefined, "the settled record is dropped");
  assert.deepEqual(store.state.merges, [], "nothing is pinned to the stale head");
  assert.equal(
    store.state.reviewedHeads?.[fx.part.id],
    undefined,
    "the discarded approval no longer marks the head as QA-approved",
  );
  assert.ok(
    t.logs.some((line) => line.includes("moved from sha7 to sha8")),
    "the moved head is logged",
  );
});

test("a pending QA retry never posts on a saved PR that closed (MET-233)", async () => {
  const fx = reviewFixture();
  const qa = pendingQaApproval(fx);
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  // PR #7 closed, and PR #8 now carries the issue at the same sha.
  t.gh.open(fx.part.key, 8);
  const pr = t.gh.prs[fx.part.key];
  assert.ok(pr);
  pr.headRefOid = "sha7";
  qa.state = "In Progress";

  await t.loop.tick();

  assert.deepEqual(t.gh.reviews, [], "the verdict never goes to the closed PR #7");
  assert.ok(
    t.linear.moves.some((move) => move.key === qa.key && move.state === "Ready"),
    "QA is re-queued before it runs again on the unchanged sha",
  );
  assert.equal(store.state.pendingQa, undefined, "the record is dropped");
  assert.ok(
    t.logs.some((line) => line.includes("PR #7 closed")),
    "the closed PR is logged",
  );
});

test("a stale pending verdict ignores its saved not-judged marker (MET-233)", async () => {
  const linear = new FakeLinear();
  let failComment = false;
  const comment = linear.comment.bind(linear);
  linear.comment = async (id, body) => {
    if (failComment) throw new Error("fetch failed");
    return comment(id, body);
  };
  const t = setup({ config: ONE_AT_A_TIME, linear });
  const { parent, backend, qa } = qaFixture(t);
  trackShippedPart(t, { parent, backend, qa });
  t.gh.open(backend.key, 7);

  // One not-judged QA run on sha7: the next one on the same head would escalate (D-052).
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();
  assert.equal(qa.state, "Ready", "the not-judged round re-queues");

  // The second run is not judged too, and its settle fails a Linear write, so the record
  // keeps the not-judged marker with no count committed.
  failComment = true;
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter, 2)).finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();
  assert.equal(
    t.memory.state.pendingQa?.[qa.id]?.reviews[0]?.notJudged,
    "timeout",
    "the marker is saved with the pending verdict",
  );

  // The head moves before the retry, so the saved verdict is stale, not a second timeout.
  failComment = false;
  const pr = t.gh.prs[backend.key];
  assert.ok(pr);
  pr.headRefOid = "sha8";

  await t.loop.tick();

  // With one review pass, the re-queued QA starts again on the new head at once (D-102).
  assert.notEqual(qa.state, "Needs input", "a stale verdict re-queues instead of escalating");
  assert.equal(parent.state, "In Progress", "the parent is not escalated");
  assert.deepEqual(t.pings, [], "no notice is sent");
  assert.equal(t.memory.state.pendingQa, undefined, "the record is dropped");
  assert.ok(
    t.logs.some((line) => line.includes("moved from sha7 to sha8")),
    "the moved head is logged",
  );
});

test("a network error on the pending QA head read keeps the record for the next tick (MET-233)", async () => {
  const fx = reviewFixture();
  const qa = pendingQaApproval(fx);
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  qa.state = "In Progress";
  const read = t.gh.github.findPrForIssue.bind(t.gh.github);
  let fail = true;
  t.gh.github.findPrForIssue = async (key) => {
    if (fail) {
      fail = false;
      throw new Error("read ECONNRESET");
    }
    return read(key);
  };

  await t.loop.tick();

  assert.deepEqual(t.gh.reviews, [], "nothing is posted while the head is unknown");
  assert.equal(qa.state, "In Progress", "the QA ticket waits");
  assert.deepEqual(store.state.qaFailures, { [fx.parent.id]: 1 }, "the count is unchanged");
  assert.ok(store.state.pendingQa?.[qa.id], "the record is kept for the next tick");

  await t.loop.tick();

  assert.equal(t.gh.reviews.length, 1, "the unchanged head posts on the retry");
  assert.equal(store.state.pendingQa, undefined, "the record is settled");
  assert.deepEqual(store.state.qaFailures, {}, "the approval clears the count");
});

test("a restart finishes a not-judged escalation saved before its writes (MET-232)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-resettle-"));
  roots.push(root);
  const fx = reviewFixture({ withQa: false });
  const store = createFileLoopStore(root);
  await store.save(fx.state);
  const first = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  first.gh.open(fx.part.key, 7);

  await first.loop.tick();
  first.adapter.pending[0]?.finish("timeout", "budget of 1000ms exceeded");
  await first.loop.idle();
  assert.equal(fx.part.state, "In Review", "the first timeout re-queues the same head");

  // The second not-judged run on the same head escalates. The parent comment lands, then the
  // parent move times out, so the saved record holds the decision and one done step.
  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let down = true;
  fx.linear.moveTo = async (id, state) => {
    if (down && id === fx.parent.id && state === "Needs input") {
      down = false;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  assert.deepEqual(
    (await first.loop.tick()).dispatched,
    [fx.part.key],
    "the same head reviews again",
  );
  first.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await first.loop.idle();

  const saved = await store.load();
  const pending = saved.pendingReviewSettle?.[fx.part.id];
  assert.ok(pending, "the unfinished escalation is saved");
  assert.deepEqual(pending.escalation, { reasons: ["timed out", "timed out"] });
  assert.deepEqual(
    pending.done,
    [`comment on ${fx.parent.key}`],
    "the comment is the only done step",
  );
  assert.equal(fx.parent.state, "In Progress", "the parent move did not land");
  assert.equal(fx.part.state, "In Review", "the part move did not run");

  // The daemon restarts: the in-memory count is empty and a new loop reads loop.json.
  resetReviewNotJudged();
  const second = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  await second.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).length,
    1,
    "the parent comment is posted once",
  );
  assert.equal(
    second.pings.filter((ping) => ping.includes("review not judged twice")).length,
    1,
    "the notice is sent once after the restart",
  );
  assert.equal((await store.load()).pendingReviewSettle, undefined, "the record goes when done");
});

test("a restart replays a saved not-judged escalation with no writes done (MET-232)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-resettle-"));
  roots.push(root);
  const fx = reviewFixture({ withQa: false });
  fx.state.pendingReviewSettle = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      notJudged: "timeout",
      escalation: { reasons: ["timed out", "timed out"] },
      done: [],
    },
  };
  const store = createFileLoopStore(root);
  await store.save(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).length,
    1,
    "the saved escalation posts the parent comment once",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("review not judged twice")).length,
    1,
    "the saved escalation sends one notice",
  );
  assert.equal(
    (await store.load()).pendingReviewSettle,
    undefined,
    "the replayed record is dropped",
  );
});

test("a failed save blocks the escalation writes and the retry decides again (MET-232)", async () => {
  const fx = reviewFixture({ withQa: false });
  const memory = memoryStore(fx.state);
  let failEscalationSave = false;
  const store: LoopStore = {
    load: () => memory.load(),
    async save(next) {
      if (failEscalationSave && next.pendingReviewSettle?.[fx.part.id]?.escalation !== undefined) {
        failEscalationSave = false;
        throw new Error("state write failed");
      }
      await memory.save(next);
    },
  };
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  t.adapter.pending[0]?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();
  assert.equal(fx.part.state, "In Review", "the first timeout re-queues the same head");

  failEscalationSave = true;
  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the same head reviews again");
  t.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.parent.state, "In Progress", "the failed save blocks the parent move");
  assert.equal(fx.part.state, "In Review", "the failed save blocks the part move");
  assert.equal(fx.linear.comments.length, 0, "no comment goes out before the decision is durable");
  assert.equal(t.pings.length, 0, "no notice goes out");
  const saved = await store.load();
  assert.equal(saved.pendingReviewSettle?.[fx.part.id]?.escalation, undefined, "not durable");
  assert.equal(saved.pendingReviewSettle?.[fx.part.id]?.notJudged, "timeout", "the record waits");

  await t.loop.tick();

  assert.equal(fx.parent.state, "Needs input", "the retry escalates after the save succeeds");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).length,
    1,
    "the parent comment is posted once",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("review not judged twice")).length,
    1,
    "the notice is sent once",
  );
  assert.equal((await store.load()).pendingReviewSettle, undefined, "the record goes when done");
});

test("per-part QA reviews only the split record's parts, not an older marked child (MET-217)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const backend = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const old = linear.add({
    title: "Old API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  linear.relations.push({ blocker: backend.id, blocked: qa.id });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [backend.id],
      qa: qa.id,
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.reviewerHeads = {
    [backend.id]: { sha: "sha7", verdict: "approved", findings: [], at: "2026-11-23T10:00:00Z" },
  };
  const t = setup({ linear, store: memoryStore(state) });
  t.gh.open(backend.key, 7);
  t.gh.open(old.key, 8);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();

  assert.deepEqual(
    t.wt.checkouts.map((c) => [c.title, c.branch]),
    [["pr 7", backend.key.toLowerCase()]],
    "only the record's part is checked out for review",
  );
});

test("a failed QA sends the part back; a stalled second failure escalates once (D-108)", async () => {
  const t = setup();
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  // Round 1: one item fails.
  await t.loop.tick();
  await settle();
  t.adapter.pending[0]?.finish("ok", undefined, verdict(true, false));
  await t.loop.idle();
  assert.equal(t.gh.reviews[0]?.event, "REQUEST_CHANGES");
  assert.match(t.gh.reviews[0]?.body ?? "", /- \[ \] Has tests: evidence 2/);
  assert.equal(backend.state, "Ready");
  assert.equal(qa.state, "Ready");
  assert.match(
    t.linear.comments.find((c) => c.key === backend.key && /changes requested/.test(c.body))
      ?.body ?? "",
    /changes requested on \[PR #7\].*review-1.*\n\n- Has tests: evidence 2/s,
  );
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id], {
    sha: "sha7",
    verdict: "changes_requested",
    cases: [
      {
        id: "C1",
        item: "item 2",
        repro: "pnpm test",
        expected: "it passes",
        actual: "evidence 2",
      },
    ],
  });

  // The part's agent runs again with the review in its prompt, while QA waits.
  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [backend.key]);
  const fix = t.adapter.runs().at(-1);
  assert.match(fix?.prompt ?? "", /## QA requested changes/);
  assert.match(
    fix?.prompt ?? "",
    /harnessd pushes your work to the open PR \(https:\/\/github\.test\/o\/r\/pull\/7\) and updates it/,
  );
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
  assert.equal(backend.state, "In Review");
  assert.deepEqual(t.memory.state.qaFeedback, {});
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id]?.cases, [
    {
      id: "C1",
      item: "item 2",
      repro: "pnpm test",
      expected: "it passes",
      actual: "evidence 2",
    },
  ]);

  // Round 2: still failing. QA and the parent go to Needs input; nothing goes back.
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  assert.match(t.adapter.runs().at(-1)?.id ?? "", /-qa-2-pr7$/);
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(false, true));
  await t.loop.idle();
  assert.equal(t.gh.reviews[1]?.event, "REQUEST_CHANGES");
  assert.match(t.gh.reviews[1]?.body ?? "", /round 2 of 4/);
  assert.equal(qa.state, "Needs input");
  assert.equal(parent.state, "Needs input");
  assert.equal(backend.state, "In Review", "not sent back a second time");
  assert.equal(t.linear.comments.filter((c) => c.key === parent.key).length, 1);
  assert.match(
    t.linear.comments.at(-1)?.body ?? "",
    /QA made no progress for MET-100: 1 failing cases after 1 the round before, so this needs a human \(D-108\)/,
  );
  assert.deepEqual(t.pings, [
    `${parent.key} needs input (QA stalled at 1 failing cases): ${qa.key} could not approve ${backend.key} PR #7 https://github.test/o/r/pull/7 https://linear.test/${parent.key}`,
  ]);

  const runs = t.adapter.runs().length;
  assert.deepEqual((await t.loop.tick()).dispatched, [], "no more loops");
  assert.equal(t.adapter.runs().length, runs);
  assert.equal(t.pings.length, 1);
});

test("a QA request_changes round sends the part back to its builder and starts no coordinator run", async () => {
  const t = setup();
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  // Round 1 fails: the part goes back to its builder, never to the coordinator.
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending[0]?.finish("ok", undefined, verdict(false, true));
  await t.loop.idle();
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.equal(backend.state, "Ready");

  const started = t.adapter.tasks.length;
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  const next = t.adapter.tasks.slice(started);
  assert.equal(next.length, 1, "only the part's builder starts");
  assert.equal(next[0]?.id, `${backend.key}-1`);
  assert.notEqual(next[0]?.readOnly, true, "the builder keeps full access");
  assert.match(next[0]?.prompt ?? "", /You are backend, the harnessd backend agent\./);
  assert.equal(
    next.filter((task) => /^(grill|plan)-/.test(task.id)).length,
    0,
    "no coordinator run starts on a send-back",
  );
  assert.equal(t.adapter.pending.at(-1)?.cwd, `/wt/${backend.key}`);
  await t.loop.pause();
});

test("a QA failure at the default cap starts no builder or coordinator run", async () => {
  const t = setup();
  const { parent, backend, qa } = qaFixture(t);
  // One more failure reaches the default cap of 4 (D-108).
  t.memory.state.qaFailures[parent.id] = 3;
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending[0]?.finish("ok", undefined, verdict(false, true));
  await t.loop.idle();

  assert.equal(qa.state, "Needs input");
  assert.equal(parent.state, "Needs input");
  assert.equal(backend.state, "In Review", "nothing is sent back at the limit");
  assert.deepEqual(t.memory.state.qaFailures, {}, "the count is cleared on escalation");
  assert.equal(t.adapter.tasks.filter((task) => /^(grill|plan)-/.test(task.id)).length, 0);

  const started = t.adapter.tasks.length;
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(t.adapter.tasks.length, started, "no builder or coordinator run starts");
});

test("a re-QA approves on the saved cases, writes no cases and goes to merges (D-056)", async () => {
  const t = setup();
  const { backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  t.memory.state.reviewedHeads = {
    [backend.id]: {
      sha: "sha6",
      verdict: "changes_requested",
      cases: [
        { id: "C1", item: "item 1", repro: "pnpm test", expected: "it passes", actual: "not ok 3" },
      ],
    },
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  assert.match(t.adapter.runs().at(-1)?.prompt ?? "", /## Saved cases \(1\)/);
  assert.doesNotMatch(t.adapter.runs().at(-1)?.prompt ?? "", /## Diff/);
  t.adapter.pending.at(-1)?.finish(
    "ok",
    undefined,
    JSON.stringify({
      cases: [{ id: "C1", pass: true, evidence: "pnpm test: ok 3" }],
      verify: { pass: true, evidence: "`pnpm test` exited with code 0" },
    }),
  );
  await t.loop.idle();

  assert.equal(t.gh.reviews.at(-1)?.event, "APPROVE");
  assert.match(
    t.gh.reviews.at(-1)?.body ?? "",
    /approved\. Every saved case passes.*\n\n- \[x\] C1 \(item 1\): pass: pnpm test: ok 3/s,
  );
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id], {
    sha: "sha7",
    verdict: "approved",
  });
  assert.deepEqual(
    t.memory.state.merges.map((m) => [m.qaKey, m.prs.map((p) => [p.number, p.sha])]),
    [[qa.key, [[7, "sha7"]]]],
  );
  assert.deepEqual(t.memory.state.qaFailures, {});
});

test("a re-QA send-back keeps only the failing case; the second failed re-QA clears the cases (D-056)", async () => {
  const t = setup();
  const fx = qaFixture(t);
  const { parent, backend, qa } = fx;
  trackShippedPart(t, fx);
  t.gh.open(backend.key, 7);
  const saved = [
    {
      id: "C1",
      item: "item 1",
      repro: "pnpm test -- one",
      expected: "one passes",
      actual: "not ok 1",
    },
    {
      id: "C2",
      item: "item 2",
      repro: "pnpm test -- two",
      expected: "two passes",
      actual: "not ok 2",
    },
  ];
  t.memory.state.reviewedHeads = {
    [backend.id]: { sha: "sha6", verdict: "changes_requested", cases: saved },
  };

  // Re-QA 1: C1 passes, C2 still fails. Only C2 goes back, with its new actual.
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending.at(-1)?.finish(
    "ok",
    undefined,
    JSON.stringify({
      cases: [
        { id: "C1", pass: true, evidence: "pnpm test -- one: ok 1" },
        { id: "C2", pass: false, evidence: "pnpm test -- two: still not ok 2" },
      ],
      verify: { pass: true, evidence: "`pnpm test` exited with code 0" },
    }),
  );
  await t.loop.idle();
  const stillFailing = {
    id: "C2",
    item: "item 2",
    repro: "pnpm test -- two",
    expected: "two passes",
    actual: "pnpm test -- two: still not ok 2",
  };
  assert.match(t.gh.reviews.at(-1)?.body ?? "", /- \[ \] C2 \(item 2\): fail: /);
  assert.equal(backend.state, "Ready");
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id], {
    sha: "sha7",
    verdict: "changes_requested",
    cases: [stillFailing],
  });
  assert.deepEqual(t.memory.state.qaFeedback[backend.id]?.cases, [stillFailing]);

  // The builder fixes C2 and pushes a new head; QA runs only in review again.
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
  assert.deepEqual(t.memory.state.qaFeedback, {});
  const reworked = t.gh.prs[backend.key];
  assert.ok(reworked);
  reworked.headRefOid = "sha7-fixed";

  // Re-QA 2 still fails: the second failure sends the parent to Needs input and clears the cases.
  // The part already had its one review, so QA runs on the new head with no re-review (D-102).
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending.at(-1)?.finish(
    "ok",
    undefined,
    JSON.stringify({
      cases: [{ id: "C2", pass: false, evidence: "pnpm test -- two: still not ok 2" }],
      verify: { pass: true, evidence: "`pnpm test` exited with code 0" },
    }),
  );
  await t.loop.idle();
  assert.equal(qa.state, "Needs input");
  assert.equal(parent.state, "Needs input");
  assert.equal(backend.state, "In Review", "not sent back a second time");
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.equal(t.memory.state.reviewedHeads?.[backend.id]?.cases, undefined);
  assert.deepEqual(t.memory.state.qaFeedback, {});
});

// --- a resumed send-back (MET-156) -------------------------------------------

/** A parent with one backend part in Ready, its QA part and a fresh empty state. */
function sendBackFixture() {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const backend = linear.add({
    title: "API",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  linear.relations.push({ blocker: backend.id, blocked: qa.id });
  const state = emptyLoopState();
  state.qaFeedback[backend.id] = {
    prUrl: "https://github.test/o/r/pull/7",
    reviewUrl: "https://github.test/o/r/pull/7#review-1",
    failing: ["Has tests: none"],
    testTail: "not ok 3 - avatars",
  };
  return { linear, backend, state };
}

function storedSession(backend: FakeIssue, harness: HarnessId = "claude-code") {
  return {
    harness,
    sessionId: "sess-a",
    worktree: `/wt/${backend.key}`,
    branch: backend.key.toLowerCase(),
    at: "2026-11-19T10:00:00.000Z",
  };
}

test("a part run stores its session, so a later send-back can resume it", async () => {
  const adapter = fakeAdapter({ canResume: true });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending[0]?.finish("ok", undefined, "done", undefined, undefined, 4, "sess-a");
  await t.loop.idle();

  const session = t.memory.state.sessions?.[a.id];
  assert.equal(session?.harness, "claude-code");
  assert.equal(session?.sessionId, "sess-a");
  assert.equal(session?.worktree, `/wt/${a.key}`);
  assert.equal(session?.branch, a.key.toLowerCase());
  assert.equal(typeof session?.at, "string");
});

test("a QA send-back resumes the builder's session with only the failures", async () => {
  const { linear, backend, state } = sendBackFixture();
  state.sessions = { [backend.id]: storedSession(backend) };
  const adapter = fakeAdapter({ canResume: true });
  const t = setup({ linear, adapter, store: memoryStore(state) });

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  const fix = t.adapter.runs().at(-1);
  assert.equal(fix?.resumeSessionId, "sess-a");
  assert.match(fix?.prompt ?? "", /## QA send-back/);
  assert.match(fix?.prompt ?? "", /Has tests: none/);
  assert.match(fix?.prompt ?? "", /not ok 3 - avatars/);
  assert.match(fix?.prompt ?? "", /Fix only these items\./);
  assert.match(fix?.prompt ?? "", /Run focused tests\./);
  assert.match(fix?.prompt ?? "", /Do not commit, push or open a PR/);
  assert.doesNotMatch(fix?.prompt ?? "", /## Your instructions/, "the session already holds them");
  assert.doesNotMatch(fix?.prompt ?? "", /## Task /);
  assert.doesNotMatch(fix?.prompt ?? "", /## When you are done/);
  assert.ok(t.logs.includes(`${backend.key}: resuming Claude Code session`));
  await t.loop.pause();
});

test("a send-back with no stored session starts cold and logs why", async () => {
  const { linear, backend, state } = sendBackFixture();
  const adapter = fakeAdapter({ canResume: true });
  const t = setup({ linear, adapter, store: memoryStore(state) });

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  const fix = t.adapter.runs().at(-1);
  assert.equal(fix?.resumeSessionId, undefined);
  assert.match(fix?.prompt ?? "", /## QA requested changes/, "the cold run reads the review");
  assert.match(fix?.prompt ?? "", /## Task /, "the cold run reads the brief again");
  assert.doesNotMatch(fix?.prompt ?? "", /## QA send-back/);
  assert.ok(t.logs.includes(`${backend.key}: cold run (no session)`));
  await t.loop.pause();
});

test("a send-back on another harness than the stored session starts cold and logs why", async () => {
  const { linear, backend, state } = sendBackFixture();
  state.sessions = { [backend.id]: storedSession(backend, "claude-code") };
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3 } },
      agents: { backend: { harness: "codex", label: "backend", keyPrefix: "agents.backend" } },
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const adapter = fakeAdapter({ id: "codex", canResume: true });
  const t = setup({ linear, adapter, store: memoryStore(state), config });

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.equal(t.adapter.runs().at(-1)?.resumeSessionId, undefined);
  assert.ok(t.logs.includes(`${backend.key}: cold run (session on Claude Code, run on Codex)`));
  await t.loop.pause();
});

test("a failed resume counts no attempt, drops the session and runs cold next", async () => {
  const { linear, backend, state } = sendBackFixture();
  state.sessions = { [backend.id]: storedSession(backend) };
  const adapter = fakeAdapter({ canResume: true });
  const t = setup({ linear, adapter, store: memoryStore(state) });

  await t.loop.tick();
  assert.equal(t.adapter.runs().at(-1)?.resumeSessionId, "sess-a");
  t.adapter.pending.at(-1)?.finish("error", "session not found");
  await t.loop.idle();

  assert.equal(backend.state, "Ready");
  assert.equal(t.memory.state.attempts[backend.id], undefined, "no attempt is counted");
  assert.equal(t.memory.state.sessions?.[backend.id], undefined, "the session is dropped");
  assert.ok(t.logs.includes(`${backend.key}: resume failed (session not found), cold next`));

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  const cold = t.adapter.runs().at(-1);
  assert.equal(cold?.resumeSessionId, undefined);
  assert.match(cold?.prompt ?? "", /## QA requested changes/);
  assert.ok(t.logs.includes(`${backend.key}: cold run (no session)`));
  await t.loop.pause();
});

// --- dispatch picks a free agent by role and level (MET-1075) --------------

/** Give concurrency fixtures independent agents with the same backend settings. */
function backendRoster(
  config = mergeLayers([]),
  count = 2,
  limits: Partial<typeof config.limits> = { max_concurrent: 2 },
) {
  const backend = config.agents.backend;
  assert.ok(backend);
  const agents = { ...config.agents };
  for (let i = 2; i <= count; i++) {
    const name = `backend-${i}`;
    agents[name] = { ...backend, name };
  }
  return { ...config, agents, limits: { ...config.limits, ...limits } };
}

function levelConfig(
  agents: Record<string, { role: string; level?: "junior" | "senior" }>,
  limits: { max_concurrent: number; max_parents?: number; max_runs?: number } = {
    max_concurrent: 2,
  },
) {
  const layerAgents: Record<string, AgentLayerEntry> = {};
  for (const [name, entry] of Object.entries(agents)) {
    layerAgents[name] = {
      role: entry.role,
      harness: "claude-code",
      level: entry.level ?? "senior",
      label: name,
      keyPrefix: `agents.${name}`,
    };
  }
  return mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits },
      agents: layerAgents,
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
}

function levelPart(
  t: ReturnType<typeof setup>,
  parentId: string,
  title: string,
  level?: "junior" | "senior",
) {
  const lines = [partMarker("backend")];
  if (level !== undefined) lines.push(`**Level**: ${level}`);
  lines.push("**Size**: S");
  return t.linear.add({ title, parentId, description: lines.join("\n") });
}

test("two backend agents run two backend parts of two parents at once (MET-1075)", async () => {
  const config = levelConfig(
    {
      backend: { role: "backend", level: "senior" },
      "backend-2": { role: "backend", level: "junior" },
    },
    { max_concurrent: 2, max_parents: 2, max_runs: 2 },
  );
  const adapter = fakeAdapter({
    plans: {
      "MET-100": JSON.stringify({
        parts: [
          { ...briefPart("backend", "S", "A API", [1, 2]), files: ["src/a.ts"], level: "junior" },
        ],
        reason: "One narrow change.",
      }),
      "MET-101": planWithFiles(["backend", "S", "B API", ["src/b.ts"]]),
    },
  });
  const t = setup({ config, adapter });
  const first = t.linear.add({ title: "First", labels: ["ui"], description: BODY("S") });
  const second = t.linear.add({ title: "Second", labels: ["ui"], description: BODY("S") });

  const report = await t.loop.tick();
  const firstPart = t.linear.children(first).find((child) => roleOf(child) === "backend");
  const secondPart = t.linear.children(second).find((child) => roleOf(child) === "backend");
  assert.ok(firstPart && secondPart);

  assert.deepEqual(
    [...report.dispatched].sort(),
    [firstPart.key, secondPart.key].sort(),
    "both backend parts start",
  );
  assert.equal(t.loop.running().length, 2, "both are in flight at once");
  for (const [part, level, agent] of [
    [firstPart, "junior", "backend-2"],
    [secondPart, "senior", "backend"],
  ] as const) {
    assert.equal(readPartLevel(part.description), level);
    assert.equal(t.memory.state.inFlight.find((entry) => entry.issueId === part.id)?.agent, agent);
  }
  assert.deepEqual(t.memory.state.splits?.[first.id]?.files, ["src/a.ts"]);
  assert.deepEqual(t.memory.state.splits?.[second.id]?.files, ["src/b.ts"]);
  await t.loop.pause();
});

test("a junior part picks a free junior agent on its role over the role-named senior (MET-1075)", async () => {
  const config = levelConfig({
    backend: { role: "backend", level: "senior" },
    "backend-junior": { role: "backend", level: "junior" },
  });
  const adapter = fakeAdapter();
  const t = setup({ config, adapter });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = levelPart(t, parent.id, "Small fix", "junior");

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.equal(t.memory.state.inFlight[0]?.agent, "backend-junior");
  assert.match(t.adapter.runs().at(-1)?.prompt ?? "", /You are backend-junior,/);
  assert.equal(
    t.logs.some((line) => /running junior part on senior agent/.test(line)),
    false,
  );
  await t.loop.pause();
});

test("a junior part falls back to a senior agent with one log line (D-108)", async () => {
  const config = levelConfig({ backend: { role: "backend", level: "senior" } });
  const adapter = fakeAdapter();
  const t = setup({ config, adapter });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = levelPart(t, parent.id, "Small fix", "junior");

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.equal(t.memory.state.inFlight[0]?.agent, "backend");
  const line = `${part.key}: no junior backend agent, running junior part on senior agent backend`;
  assert.equal(t.logs.filter((entry) => entry === line).length, 1);
  await t.loop.pause();
});

test("a senior part never runs on a junior agent and waits with one line (MET-1075)", async () => {
  const config = levelConfig({ backend: { role: "backend", level: "junior" } });
  const adapter = fakeAdapter();
  const t = setup({ config, adapter });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const listed = levelPart(t, parent.id, "Explicit senior", "senior");
  const unlisted = levelPart(t, parent.id, "Missing level line");
  const movesBefore = t.linear.moves.length;

  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(listed.state, "Ready");
  assert.equal(unlisted.state, "Ready");
  assert.equal(t.adapter.runs().length, 0);
  assert.equal(t.linear.moves.length, movesBefore, "no move");
  assert.equal(t.linear.comments.length, 0, "no comment");
  assert.deepEqual(t.memory.state.attempts, {}, "no attempt");
  for (const part of [listed, unlisted]) {
    const line = `${part.key} waits, no senior backend agent`;
    assert.equal(t.logs.filter((entry) => entry === line).length, 1, line);
  }
});

test("two parts of one role run at once on one agent (D-108)", async () => {
  const config = levelConfig(
    { backend: { role: "backend", level: "senior" } },
    { max_concurrent: 2 },
  );
  const adapter = fakeAdapter();
  const t = setup({ config, adapter });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const first = levelPart(t, parent.id, "First");
  const second = levelPart(t, parent.id, "Second");

  assert.deepEqual((await t.loop.tick()).dispatched, [first.key, second.key]);
  assert.equal(t.loop.running().length, 2);
  for (const part of [first, second]) {
    assert.equal(part.state, "In Progress");
    assert.equal(
      t.memory.state.inFlight.find((entry) => entry.issueId === part.id)?.agent,
      "backend",
    );
  }
  assert.equal(
    t.logs.some((line) => line.includes("waits, no ")),
    false,
    "no agent wait line",
  );
  await t.loop.pause();
});

test("a send-back resumes the same agent even when another is named after the role (MET-1075)", async () => {
  const { linear, backend, state } = sendBackFixture();
  state.sessions = { [backend.id]: { ...storedSession(backend), agent: "backend-2" } };
  const config = levelConfig({
    backend: { role: "backend", level: "senior" },
    "backend-2": { role: "backend", level: "senior" },
  });
  const adapter = fakeAdapter({ canResume: true });
  const store = memoryStore(state);
  const t = setup({ linear, adapter, store, config });

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.equal(store.state.inFlight[0]?.agent, "backend-2");
  assert.equal(t.adapter.runs().at(-1)?.resumeSessionId, "sess-a");
  assert.ok(t.logs.includes(`${backend.key}: resuming Claude Code session`));
  await t.loop.pause();
});

test("a send-back resumes its agent while that agent runs another part (D-108)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const busy = linear.add({
    title: "Other",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const sentBack = linear.add({
    title: "API",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.sessions = { [sentBack.id]: { ...storedSession(sentBack), agent: "backend" } };
  state.qaFeedback[sentBack.id] = {
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["Has tests: none"],
    testTail: "not ok 3 - avatars",
  };
  const config = levelConfig({
    backend: { role: "backend", level: "senior" },
    "backend-2": { role: "backend", level: "senior" },
  });
  const adapter = fakeAdapter({ canResume: true });
  const store = memoryStore(state);
  const t = setup({ linear, adapter, store, config });

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [busy.key, sentBack.key]);
  const inflight = store.state.inFlight;
  assert.equal(inflight.find((entry) => entry.issueKey === busy.key)?.agent, "backend");
  assert.equal(inflight.find((entry) => entry.issueKey === sentBack.key)?.agent, "backend");
  const fix = t.adapter.runs().at(-1);
  assert.equal(fix?.resumeSessionId, "sess-a");
  assert.match(fix?.prompt ?? "", /## QA send-back/);
  await t.loop.pause();
});

test("a junior part whose run fails counts an attempt and retries on a senior agent (MET-1075)", async () => {
  const config = levelConfig({
    backend: { role: "backend", level: "junior" },
    "backend-senior": { role: "backend", level: "senior" },
  });
  const adapter = fakeAdapter();
  const t = setup({ config, adapter });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = levelPart(t, parent.id, "Small fix", "junior");

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.equal(t.memory.state.inFlight[0]?.agent, "backend");
  t.adapter.pending[0]?.finish("error", "boom");
  await t.loop.idle();

  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.attempts[part.id], 1);
  const retryLine = `${part.key}: junior part failed, retry at senior`;
  assert.equal(t.logs.filter((entry) => entry === retryLine).length, 1);

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.equal(t.memory.state.inFlight[0]?.agent, "backend-senior");
  assert.equal(t.adapter.runs().at(-1)?.id, `${part.key}-2`);
  assert.match(t.adapter.runs().at(-1)?.prompt ?? "", /You are backend-senior,/);
  assert.equal(t.logs.filter((entry) => entry === retryLine).length, 1);
  await t.loop.pause();
});

test("a junior send-back stays junior until its run fails and counts an attempt (MET-1075)", async () => {
  const config = levelConfig({
    backend: { role: "backend", level: "junior" },
    "backend-senior": { role: "backend", level: "senior" },
  });
  const adapter = fakeAdapter();
  const { linear, backend, state } = sendBackFixture();
  backend.description = `${partMarker("backend")}\n**Level**: junior\n**Size**: S`;
  const store = memoryStore(state);
  const t = setup({ linear, adapter, store, config });

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.equal(store.state.inFlight[0]?.agent, "backend");
  assert.equal(
    t.logs.some((line) => /retry at senior/.test(line)),
    false,
  );
  t.adapter.pending.at(-1)?.finish("error", "boom");
  await t.loop.idle();

  assert.equal(store.state.attempts[backend.id], 1);
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.equal(store.state.inFlight[0]?.agent, "backend-senior");
  assert.match(t.adapter.runs().at(-1)?.prompt ?? "", /## QA requested changes/);
  await t.loop.pause();
});

test("two reviews run at once on the first reviewer agent (D-108)", async () => {
  const config = levelConfig(
    {
      reviewer: { role: "reviewer", level: "senior" },
      "reviewer-2": { role: "reviewer", level: "senior" },
    },
    { max_concurrent: 2, max_parents: 2, max_runs: 2 },
  );
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const other = linear.add({ title: "Q", state: "In Progress", description: BODY("M") });
  const first = linear.add({
    title: "A",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const second = linear.add({
    title: "B",
    parentId: other.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [first.id],
      files: ["src/a.ts"],
      at: "2026-11-23T10:00:00.000Z",
    },
    [other.id]: {
      key: other.key,
      parts: [second.id],
      files: ["src/b.ts"],
      at: "2026-11-23T10:00:01.000Z",
    },
  };
  state.shipped = {
    [first.id]: {
      key: first.key,
      branch: first.key.toLowerCase(),
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:01:00.000Z",
    },
    [second.id]: {
      key: second.key,
      branch: second.key.toLowerCase(),
      prUrl: "https://github.test/o/r/pull/8",
      at: "2026-11-23T10:01:00.000Z",
    },
  };
  const adapter = fakeAdapter();
  const store = memoryStore(state);
  const t = setup({ config, linear, adapter, store });
  t.gh.open(first.key, 7);
  t.gh.open(second.key, 8);

  const report = await t.loop.tick();
  assert.deepEqual(
    [...report.dispatched].sort(),
    [first.key, second.key].sort(),
    "both reviews start",
  );
  assert.equal(t.loop.running().length, 2);
  assert.deepEqual(store.state.inFlight.map((entry) => entry.agent).sort(), [
    "reviewer",
    "reviewer",
  ]);
  assert.equal(t.adapter.runs().filter((task) => task.role === "reviewer").length, 2);

  for (const run of t.adapter.pending) {
    run.finish("ok", undefined, JSON.stringify({ decision: "approve", findings: [] }));
  }
  await t.loop.idle();
});

test("two QA rounds run at once on the first QA agent (D-108)", async () => {
  const config = levelConfig(
    { qa: { role: "qa" }, "qa-2": { role: "qa", level: "junior" } },
    { max_concurrent: 2, max_parents: 2, max_runs: 2 },
  );
  const t = setup({ config });
  const first = qaFixture(t);
  const second = qaFixture(t);
  t.memory.state.splits = {
    [first.parent.id]: {
      key: first.parent.key,
      parts: [first.backend.id, first.qa.id],
      files: ["src/a.ts"],
      at: "2026-11-23T10:00:00.000Z",
    },
    [second.parent.id]: {
      key: second.parent.key,
      parts: [second.backend.id, second.qa.id],
      files: ["src/b.ts"],
      at: "2026-11-23T10:00:01.000Z",
    },
  };
  const secondApproval = t.memory.state.reviewerHeads?.[second.backend.id];
  assert.ok(secondApproval);
  secondApproval.sha = "sha8";
  t.gh.open(first.backend.key, 7);
  t.gh.open(second.backend.key, 8);

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [first.qa.key, second.qa.key]);
  assert.deepEqual(
    t.memory.state.inFlight.map((entry) => entry.agent),
    ["qa", "qa"],
  );
  await settle();
  for (const run of t.adapter.pending) run.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

// --- merge gate (MET-14) ----------------------------------------------------

/** A parent with one backend part whose PR #7 QA has approved at sha7. */
async function approved(t: ReturnType<typeof setup>, trackReview = false) {
  const fx = qaFixture(t);
  if (trackReview) trackShippedPart(t, fx);
  t.gh.open(fx.backend.key, 7);
  await t.loop.tick();
  await settle();
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(fx.qa.state, "Ready");
  assert.deepEqual(
    t.memory.state.merges.map((m) => [m.qaKey, m.prs.map((p) => [p.number, p.sha])]),
    [[fx.qa.key, [[7, "sha7"]]]],
    "the approval is recorded, pinned to the head QA reviewed",
  );
  return fx;
}

const humanPings = (t: ReturnType<typeof setup>) => t.pings.filter((p) => /needs a human/.test(p));

/**
 * A split parent with two parts where part 1's PR waits for a human: the parent is in Needs
 * input and the saved `merges` entry carries `needsHuman`, as a restart finds it.
 */
function humanMergeFixture(linear = new FakeLinear()) {
  const parent = linear.add({
    title: "Split parent",
    state: "Needs input",
    description: BODY("M"),
  });
  const first = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const second = linear.add({
    title: "UI",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  const qa = linear.add({
    title: "QA: Split parent",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  linear.relations.push({ blocker: first.id, blocked: second.id });
  linear.relations.push({ blocker: first.id, blocked: qa.id });
  linear.relations.push({ blocker: second.id, blocked: qa.id });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [first.id, second.id],
      qa: qa.id,
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.merges = [
    {
      qaId: qa.id,
      qaKey: qa.key,
      parentId: parent.id,
      parentKey: parent.key,
      parentUrl: `https://linear.test/${parent.key}`,
      approvedAt: "2026-11-23T10:00:00.000Z",
      prs: [
        {
          partId: first.id,
          partKey: first.key,
          number: 7,
          url: "https://github.test/o/r/pull/7",
          sha: "sha7",
          needsHuman: "touches protected paths",
        },
      ],
    },
  ];
  return { linear, parent, first, second, qa, state };
}

test("green CI, QA approved, nothing protected: squash-merged at the approved head, then Done", async () => {
  const t = setup();
  const { parent, backend, qa } = await approved(t);
  assert.deepEqual(t.gh.merges, [], "nothing merges in the QA tick itself");

  const report = await t.loop.tick();
  assert.deepEqual(report.merged, [backend.key]);
  assert.deepEqual(t.gh.merges, [{ number: 7, method: "squash", matchHeadCommit: "sha7" }]);
  assert.equal(backend.state, "Done");
  assert.equal(qa.state, "Done");
  assert.equal(parent.state, "Done");
  assert.match(t.linear.comments.at(-1)?.body ?? "", /every part is merged \(\[PR #7\]/);
  assert.deepEqual(t.pings, [
    `${backend.key} merged: PR #7 https://github.test/o/r/pull/7 (${parent.key} https://linear.test/${parent.key})`,
  ]);
  assert.deepEqual(t.memory.state.merges, []);
  assert.deepEqual(t.gh.labels, []);

  await t.loop.tick();
  assert.equal(t.gh.merges.length, 1, "merged once");
});

test("pending CI or no checks yet waits for a later tick", async () => {
  const t = setup();
  const { parent, backend, qa } = await approved(t);
  t.gh.statuses[7] = {
    checks: [
      { name: "CI / test", state: "pass", detail: "SUCCESS" },
      { name: "CI / lint", state: "pending", detail: "IN_PROGRESS" },
    ],
  };
  assert.deepEqual((await t.loop.tick()).merged, []);
  t.gh.statuses[7] = { checks: [] };
  assert.deepEqual((await t.loop.tick()).merged, []);
  t.gh.statuses[7] = { mergeable: "UNKNOWN" };
  assert.deepEqual((await t.loop.tick()).merged, []);
  assert.deepEqual(t.gh.merges, []);
  assert.equal(backend.state, "In Review");
  assert.equal(qa.state, "Ready");
  assert.equal(parent.state, "In Progress");
  assert.ok(t.logs.some((l) => /PR #7 waits \(CI \/ lint pending\)/.test(l)));
  assert.ok(t.logs.some((l) => /PR #7 waits \(no checks yet\)/.test(l)));

  delete t.gh.statuses[7];
  assert.deepEqual((await t.loop.tick()).merged, [backend.key]);
  assert.equal(parent.state, "Done");
});

test("failed CI sends the part back with the failing checks; a babysit fix counts no gate failure (D-069)", async () => {
  const t = setup();
  const { parent, backend, qa } = await approved(t, true);
  const failed = {
    checks: [
      {
        name: "CI / test",
        state: "fail" as const,
        detail: "FAILURE",
        url: "https://github.test/run/1",
      },
    ],
  };
  t.gh.statuses[7] = failed;

  // Sent back, and the part's agent starts again in the same tick.
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.deepEqual(t.gh.merges, []);
  assert.ok(t.linear.moves.some((m) => m.key === backend.key && m.state === "Ready"));
  assert.equal(qa.state, "Ready");
  assert.deepEqual(t.memory.state.gateFailures, {}, "a babysit fix is no gate failure");
  assert.deepEqual(t.memory.state.merges, []);
  assert.match(
    t.linear.comments.find((c) => c.key === backend.key)?.body ?? "",
    /cannot merge \(babysit fix 1 of 3, D-069\).*\n\n- CI: `CI \/ test` failure \(https:\/\/github\.test\/run\/1\)/s,
  );

  // The part's agent gets the failing check and pushes to its open PR.
  const fix = t.adapter.runs().at(-1);
  assert.match(fix?.prompt ?? "", /## QA requested changes/);
  assert.match(fix?.prompt ?? "", /CI: `CI \/ test` failure/);
  assert.match(fix?.prompt ?? "", /harnessd pushes your work to the open PR/);
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();

  // The rework pushed to the open PR: a new head, still failing CI.
  const reworked = t.gh.prs[backend.key];
  assert.ok(reworked);
  reworked.headRefOid = "sha7-fixed";
  t.gh.statuses[7] = { ...failed, headRefOid: "sha7-fixed" };

  // The part had its one review, so QA judges the new head with no re-review (D-102). QA
  // approves again (a QA approval does not reset the gate count), CI fails again.
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  (await nextRun(t.adapter, 3)).finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(qa.state, "Ready");
  await t.loop.tick();
  assert.notEqual(qa.state, "Needs input");
  assert.notEqual(parent.state, "Needs input");
  assert.ok(
    t.linear.moves.filter((m) => m.key === backend.key && m.state === "Ready").length >= 2,
    "sent back a second time, at the new head",
  );
  assert.deepEqual(t.memory.state.gateFailures, {});
  assert.deepEqual(t.pings, []);
  assert.deepEqual(t.gh.merges, []);
});

test("a protected PR gets the needs-human label and one ping, ever; a human merge finishes it", async () => {
  const t = setup();
  const { parent, backend, qa } = await approved(t);
  t.gh.statuses[7] = {
    files: [
      { path: "src/x.ts", additions: 1, deletions: 0 },
      { path: "packages/daemon/src/auth/token.ts", additions: 2, deletions: 0 },
    ],
  };

  await t.loop.tick();
  assert.deepEqual(t.gh.merges, [], "never merged by harnessd");
  assert.deepEqual(t.gh.labels, [{ number: 7, label: "needs-human" }]);
  assert.equal(parent.state, "Needs input");
  assert.equal(backend.state, "In Review");
  assert.equal(qa.state, "Ready");
  assert.match(
    t.linear.comments.find((c) => c.key === parent.key)?.body ?? "",
    /needs a human \(D-013\): touches protected paths.*\n\n- `packages\/daemon\/src\/auth\/token\.ts`/s,
  );
  assert.deepEqual(humanPings(t), [
    `${backend.key} needs a human (touches protected paths): PR #7 https://github.test/o/r/pull/7 (${parent.key} https://linear.test/${parent.key})`,
  ]);
  assert.ok(t.memory.state.humanPings["https://github.test/o/r/pull/7"]);

  await t.loop.tick();
  await t.loop.tick();
  assert.equal(humanPings(t).length, 1, "one ping");
  assert.equal(t.gh.labels.length, 1);
  assert.equal(t.linear.comments.filter((c) => c.key === parent.key).length, 1);

  // A human merges it on GitHub.
  t.gh.statuses[7] = { ...t.gh.statuses[7], state: "MERGED" };
  const report = await t.loop.tick();
  assert.deepEqual(report.merged, [], "harnessd did not merge it");
  assert.deepEqual(t.gh.merges, []);
  assert.equal(backend.state, "Done");
  assert.equal(qa.state, "Done");
  assert.equal(parent.state, "Done");
  assert.equal(humanPings(t).length, 1);
});

test("a human merge of a split part moves the parent on and starts the next part", async () => {
  const fx = humanMergeFixture();
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  t.gh.open(fx.first.key, 7);
  t.gh.statuses[7] = { state: "MERGED" };

  const report = await t.loop.tick();

  assert.equal(fx.first.state, "Done");
  assert.equal(fx.parent.state, "In Progress", "the parent leaves Needs input");
  assert.ok(report.dispatched.includes(fx.second.key), "the next part starts with no human move");
  assert.equal(fx.second.state, "In Progress");
  assert.deepEqual(t.gh.merges, [], "harnessd did not merge it");
  assert.deepEqual(store.state.merges, []);
  assert.ok(
    t.logs.includes(`${fx.parent.key}: ${fx.first.key} merged by a human, back to In Progress`),
    t.logs.join("\n"),
  );
  assert.equal(
    t.adapter.runs().filter((run) => run.id.startsWith(`${fx.second.key}-`)).length,
    1,
    "one builder run for the next part",
  );
});

test("the tick read releases a serial blocker when its merge settles", async () => {
  const fx = humanMergeFixture();
  const t = setup({ linear: fx.linear, store: memoryStore(fx.state) });
  t.gh.open(fx.first.key, 7);

  const waiting = await t.loop.tick();
  assert.ok(!waiting.dispatched.includes(fx.second.key));
  assert.equal(fx.second.state, "Ready");

  t.gh.statuses[7] = { state: "MERGED" };
  const settled = await t.loop.tick();
  assert.equal(fx.linear.tickReads, 2);
  assert.deepEqual(settled.dispatched, [fx.second.key]);
});

test("the human-merge move-on survives a restart from loop.json", async () => {
  const fx = humanMergeFixture();
  const store = memoryStore(fx.state);
  const before = setup({ linear: fx.linear, store });
  before.gh.open(fx.first.key, 7);
  // The first process sees the PR still open: the needs-human entry stays saved.
  await before.loop.tick();
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.merges.length, 1);
  assert.equal(store.state.merges[0]?.prs[0]?.needsHuman, "touches protected paths");

  const restarted = setup({ linear: fx.linear, store });
  restarted.gh.open(fx.first.key, 7);
  restarted.gh.statuses[7] = { state: "MERGED" };
  const report = await restarted.loop.tick();

  assert.equal(fx.first.state, "Done");
  assert.equal(fx.parent.state, "In Progress");
  assert.ok(report.dispatched.includes(fx.second.key));
  assert.deepEqual(store.state.merges, []);
});

test("a failed parent move keeps the entry and retries on the next tick", async () => {
  const fx = humanMergeFixture();
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  t.gh.open(fx.first.key, 7);
  t.gh.statuses[7] = { state: "MERGED" };
  const moveTo = t.linear.moveTo.bind(t.linear);
  let failed = false;
  t.linear.moveTo = async (id, state) => {
    if (id === fx.parent.id && state === "In Progress" && !failed) {
      failed = true;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  await t.loop.tick();

  assert.equal(fx.first.state, "Done");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.merges.length, 1, "the entry stays for the retry");
  assert.ok(
    t.logs.some((line) => line.includes("could not move the parent to In Progress")),
    t.logs.join("\n"),
  );
  const comments = t.linear.comments.filter((c) => c.key === fx.first.key).length;

  const report = await t.loop.tick();

  assert.equal(fx.parent.state, "In Progress");
  assert.equal(store.state.merges.length, 0);
  assert.ok(report.dispatched.includes(fx.second.key));
  assert.equal(
    t.linear.comments.filter((c) => c.key === fx.first.key).length,
    comments,
    "the part comment is not repeated",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("merged by a human")).length,
    1,
    "the resolved parent move is posted once",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes(" merged:")).length,
    1,
    "the merge notice is not repeated",
  );
});

test("a failed part Done move retries after a restart without repeating the comment or notice", async () => {
  const fx = humanMergeFixture();
  const store = memoryStore(fx.state);
  const first = setup({ linear: fx.linear, store });
  first.gh.open(fx.first.key, 7);
  first.gh.statuses[7] = { state: "MERGED" };
  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let failDone = true;
  fx.linear.moveTo = async (id, state) => {
    if (id === fx.first.id && state === "Done" && failDone) {
      failDone = false;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  await first.loop.tick();

  assert.equal(fx.first.state, "In Review");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.merges.length, 1, "the entry stays while the part is not Done");
  assert.equal(first.linear.comments.filter((c) => c.key === fx.first.key).length, 1);
  assert.equal(first.pings.length, 1);

  // A restart from loop.json: mergedAt is saved, the part is not Done.
  fx.linear.moveTo = moveTo;
  const restarted = setup({ linear: fx.linear, store });
  restarted.gh.open(fx.first.key, 7);
  restarted.gh.statuses[7] = { state: "MERGED" };
  const report = await restarted.loop.tick();

  assert.equal(fx.first.state, "Done");
  assert.equal(fx.parent.state, "In Progress");
  assert.ok(report.dispatched.includes(fx.second.key));
  assert.equal(store.state.merges.length, 0);
  assert.equal(
    restarted.linear.comments.filter((c) => c.key === fx.first.key).length,
    1,
    "the part comment is not repeated after the restart",
  );
  assert.deepEqual(
    restarted.pings.filter((ping) => ping.includes("merged by a human")).length,
    1,
    "one resolved parent move after the restart",
  );
  assert.equal(
    restarted.pings.filter((ping) => ping.includes(" merged:")).length,
    0,
    "the merge notice is not repeated",
  );
});

/**
 * A split parent whose parts a human merged before QA ran (MET-421): both parts Done, the QA
 * sub-issue still open, and the split record a daemon restart would find.
 */
function mergedBeforeQaFixture(linear = new FakeLinear()) {
  const parent = linear.add({
    title: "Split parent",
    state: "In Progress",
    description: BODY("M"),
  });
  const first = linear.add({
    title: "API",
    parentId: parent.id,
    state: "Done",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const second = linear.add({
    title: "UI",
    parentId: parent.id,
    state: "Done",
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  const qa = linear.add({
    title: "QA: Split parent",
    parentId: parent.id,
    state: "Ready",
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [first.id, second.id],
      qa: qa.id,
      at: "2026-12-04T10:00:00.000Z",
    },
  };
  return { linear, parent, first, second, qa, state };
}

test("a split parent whose parts were all merged before QA closes its QA and reaches Done", async () => {
  const fx = mergedBeforeQaFixture();
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });

  await t.loop.tick();

  assert.equal(fx.qa.state, "Done");
  assert.equal(fx.parent.state, "Done");
  assert.match(
    t.linear.comments.find((c) => c.key === fx.qa.key)?.body ?? "",
    /\*\*harnessd merge\*\*: all parts merged before QA; no QA round\./,
  );
  assert.match(
    t.linear.comments.find((c) => c.key === fx.parent.key)?.body ?? "",
    new RegExp(`every part merged before QA\\. ${fx.parent.key} is Done\\.`),
  );
  assert.equal(store.state.splits?.[fx.parent.id], undefined, "the split record is gone");
  assert.equal(t.adapter.tasks.length, 0, "no QA run starts");
  assert.ok(
    t.logs.includes(`${fx.parent.key}: every part merged before QA, ${fx.qa.key} closed, Done`),
    t.logs.join("\n"),
  );
  assert.ok(
    t.pings.some((ping) => ping.includes("merged before QA")),
    t.pings.join("\n"),
  );
});

test("a stale split record closes the parent on the first tick after a restart", async () => {
  const fx = mergedBeforeQaFixture();
  // Resolver 2 (D-095): a Needs-input parent whose parts are all Done or merged is closed
  // by the coordinator itself on the next tick, with one resolved message.
  fx.parent.state = "Needs input";
  const store = memoryStore(fx.state);
  const before = setup({ linear: fx.linear, store });
  await before.loop.tick();
  assert.equal(fx.parent.state, "Done");
  assert.equal(fx.qa.state, "Done");
  assert.equal(store.state.splits?.[fx.parent.id], undefined, "the record is gone");
  assert.ok(
    before.pings.some((ping) => ping.includes("merged before QA")),
    before.pings.join("\n"),
  );

  const again = mergedBeforeQaFixture();
  again.parent.state = "Needs input";
  await setup({ linear: again.linear, store: memoryStore(again.state) }).loop.tick();
  assert.equal(again.parent.state, "Done");
});

test("a QA sub-issue already Done finishes only the parent, with no second QA comment", async () => {
  const fx = mergedBeforeQaFixture();
  fx.qa.state = "Done";
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });

  await t.loop.tick();

  assert.equal(fx.parent.state, "Done");
  assert.equal(
    t.linear.comments.filter((c) => c.key === fx.qa.key).length,
    0,
    "the QA step is skipped",
  );
  assert.equal(t.linear.comments.filter((c) => c.key === fx.parent.key).length, 1);
  assert.equal(store.state.splits?.[fx.parent.id], undefined);
});

test("a part still In Review keeps the QA round and the parent open", async () => {
  const fx = mergedBeforeQaFixture();
  fx.second.state = "In Review";
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });

  await t.loop.tick();

  assert.notEqual(fx.parent.state, "Done", "the parent stays open");
  assert.notEqual(fx.qa.state, "Done", "the QA sub-issue keeps its round");
  assert.ok(store.state.splits?.[fx.parent.id], "the split record stays");
  assert.equal(
    t.linear.comments.filter((c) => c.key === fx.parent.key).length,
    0,
    "no close comment",
  );
});

test("a parent in Needs input whose parts were all merged is closed by the resolver (D-095)", async () => {
  const fx = mergedBeforeQaFixture();
  fx.parent.state = "Needs input";
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });

  await t.loop.tick();

  assert.equal(fx.parent.state, "Done");
  assert.equal(fx.qa.state, "Done");
  assert.ok(
    t.linear.comments.some((c) => /every part merged before QA/.test(c.body ?? "")),
    JSON.stringify(t.linear.comments),
  );
  assert.equal(store.state.splits?.[fx.parent.id], undefined, "the record is gone");
  assert.ok(
    t.pings.some((ping) => ping.includes("merged before QA")),
    t.pings.join("\n"),
  );
});

test("a parent whose parts are all Canceled is left alone", async () => {
  const fx = mergedBeforeQaFixture();
  fx.first.state = "Canceled";
  fx.second.state = "Canceled";
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });

  await t.loop.tick();

  assert.equal(fx.parent.state, "In Progress");
  assert.equal(fx.qa.state, "Ready");
  assert.deepEqual(t.linear.comments, []);
  assert.ok(store.state.splits?.[fx.parent.id], "the split record stays");
});

test("a Done parent leaves an older Ready child alone after its split record is dropped", async () => {
  const fx = mergedBeforeQaFixture();
  const older = fx.linear.add({
    title: "Old API",
    parentId: fx.parent.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  const olderRuns = () => t.adapter.runs().filter((run) => run.id.startsWith(`${older.key}-`));

  await t.loop.tick();

  assert.equal(fx.parent.state, "Done");
  assert.equal(store.state.splits?.[fx.parent.id], undefined, "the record is dropped");
  assert.equal(older.state, "Ready", "the older child is not moved");
  assert.equal(olderRuns().length, 0, "no builder starts for the older child");

  await t.loop.tick();

  assert.equal(older.state, "Ready");
  assert.equal(olderRuns().length, 0, "a later tick leaves it alone too");
});

test("a failed parent read after split cleanup still keeps an older Ready child out", async () => {
  const fx = mergedBeforeQaFixture();
  const older = fx.linear.add({
    title: "Old API",
    parentId: fx.parent.id,
    state: "Ready",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const getIssue = fx.linear.getIssue.bind(fx.linear);
  let doneReads = 0;
  fx.linear.getIssue = async (keyOrId) => {
    const issue = await getIssue(keyOrId);
    if (keyOrId === fx.parent.id && issue.state === "Done") {
      doneReads += 1;
      // The first Done read is repairSplits; a dispatch read after cleanup fails.
      if (doneReads > 1) throw new Error("fetch failed");
    }
    return issue;
  };
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  const olderRuns = () => t.adapter.runs().filter((run) => run.id.startsWith(`${older.key}-`));

  await t.loop.tick();

  assert.equal(fx.parent.state, "Done");
  assert.equal(store.state.splits?.[fx.parent.id], undefined, "the record is dropped");
  assert.equal(older.state, "Ready");
  assert.equal(olderRuns().length, 0, "the confirmed Done state keeps the older child out");
});

test("a recorded part missing from the board is read by id, so the parent still closes", async () => {
  const linear = new StaleBoardLinear();
  const fx = mergedBeforeQaFixture(linear);
  // The board omits older Done issues, but a direct read still finds the recorded part.
  linear.missingFromTick.add(fx.second.id);
  const getIssue = linear.getIssue.bind(linear);
  let partReads = 0;
  linear.getIssue = async (keyOrId) => {
    if (keyOrId === fx.second.id) partReads += 1;
    return getIssue(keyOrId);
  };
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });

  await t.loop.tick();

  assert.ok(partReads > 0, "the missing part was read by id");
  assert.equal(fx.parent.state, "Done");
  assert.equal(fx.qa.state, "Done");
  assert.match(
    t.linear.comments.find((c) => c.key === fx.qa.key)?.body ?? "",
    /all parts merged before QA; no QA round\./,
  );
  assert.equal(store.state.splits?.[fx.parent.id], undefined, "the record is dropped");
});

/** Two parallel QA-none parts of one parent, each with its own merge entry. */
function closedParallelFixture() {
  const linear = new FakeLinear();
  const parent = linear.add({
    title: "Parallel parent",
    state: "In Progress",
    labels: ["qa:none"],
    description: BODY("M"),
  });
  const first = linear.add({
    title: "Part A",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const second = linear.add({
    title: "Part B",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend-2")}\n**Size**: S`,
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [first.id, second.id],
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.merges = [first, second].map((part, i) => ({
    qaId: "",
    qaKey: "",
    parentId: parent.id,
    parentKey: parent.key,
    parentUrl: `https://linear.test/${parent.key}`,
    approvedAt: "2026-11-23T10:00:00.000Z",
    prs: [
      {
        partId: part.id,
        partKey: part.key,
        number: 7 + i,
        url: `https://github.test/o/r/pull/${7 + i}`,
        sha: `sha${7 + i}`,
        needsHuman: "touches protected paths",
      },
    ],
  }));
  return { linear, parent, first, second, state };
}

test("a closed parallel part keeps the parent in Needs input after a sibling human merge", async () => {
  const fx = closedParallelFixture();
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  t.gh.open(fx.first.key, 7);
  t.gh.open(fx.second.key, 8);
  t.gh.statuses[7] = { state: "CLOSED" };

  await t.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(
    store.state.merges.filter((entry) => entry.prs.some((pr) => pr.partId === fx.first.id)).length,
    1,
    "part A's closed PR stays as a hold",
  );

  // Part B's PR is merged by a human while part A's hold stands.
  t.gh.statuses[8] = { state: "MERGED" };
  await t.loop.tick();

  assert.equal(fx.second.state, "Done");
  assert.equal(fx.parent.state, "Needs input", "the sibling merge does not lift A's hold");
  assert.equal(
    store.state.merges.filter((entry) => entry.prs.some((pr) => pr.partId === fx.first.id)).length,
    1,
  );

  // The hold survives a restart from loop.json.
  const restarted = setup({ linear: fx.linear, store });
  restarted.gh.open(fx.first.key, 7);
  restarted.gh.statuses[7] = { state: "CLOSED" };
  await restarted.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.first.state, "In Review");
  assert.equal(
    store.state.merges.filter((entry) => entry.prs.some((pr) => pr.partId === fx.first.id)).length,
    1,
    "the restarted loop keeps the hold",
  );

  // A human moves the closed part out of In Review: the hold is released.
  fx.first.state = "Done";
  await restarted.loop.tick();
  assert.deepEqual(store.state.merges, [], "the hold is released once the part leaves In Review");
});

test("a failed Needs input move on a closed part keeps the hold through a restart", async () => {
  const fx = closedParallelFixture();
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  t.gh.open(fx.first.key, 7);
  t.gh.open(fx.second.key, 8);
  t.gh.statuses[7] = { state: "CLOSED" };
  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let failed = false;
  fx.linear.moveTo = async (id, state) => {
    if (id === fx.parent.id && state === "Needs input" && !failed) {
      failed = true;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  await t.loop.tick();

  assert.equal(fx.parent.state, "In Progress");
  const before = store.state.merges.find((entry) =>
    entry.prs.some((pr) => pr.partId === fx.first.id),
  );
  assert.equal(before?.prs[0]?.closedAt, undefined, "no hold is saved before Needs input");

  // A restart re-reads the closed PR and establishes Needs input before saving the hold.
  fx.linear.moveTo = moveTo;
  const restarted = setup({ linear: fx.linear, store });
  restarted.gh.open(fx.first.key, 7);
  restarted.gh.open(fx.second.key, 8);
  restarted.gh.statuses[7] = { state: "CLOSED" };
  await restarted.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  const saved = store.state.merges.find((entry) =>
    entry.prs.some((pr) => pr.partId === fx.first.id),
  );
  assert.notEqual(saved?.prs[0]?.closedAt, undefined, "the hold is saved after Needs input");

  // Part B's human merge still leaves the parent in Needs input.
  restarted.gh.statuses[8] = { state: "MERGED" };
  await restarted.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.ok(
    store.state.merges.some((entry) => entry.prs.some((pr) => pr.partId === fx.first.id)),
    "the hold survives the sibling merge and the restart",
  );
});

test("a failed Needs input move holds the parent for the rest of the pass", async () => {
  const fx = closedParallelFixture();
  // Part B waits for a human, so the parent is already in Needs input.
  fx.parent.state = "Needs input";
  // Part A's closed PR was never marked: its Needs input move is the one that fails.
  const prA = fx.state.merges[0]?.prs[0];
  assert.ok(prA);
  delete prA.needsHuman;
  const store = memoryStore(fx.state);
  const t = setup({ linear: fx.linear, store });
  t.gh.open(fx.first.key, 7);
  t.gh.open(fx.second.key, 8);
  t.gh.statuses[7] = { state: "CLOSED" };
  t.gh.statuses[8] = { state: "MERGED" };
  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let failed = false;
  fx.linear.moveTo = async (id, state) => {
    if (id === fx.parent.id && state === "Needs input" && !failed) {
      failed = true;
      throw new Error("rate limited");
    }
    return moveTo(id, state);
  };

  // A closes and its move fails, then B is merged by a human, in the same tick.
  await t.loop.tick();

  assert.equal(fx.second.state, "Done");
  assert.equal(
    fx.parent.state,
    "Needs input",
    "the sibling human merge does not move the parent on",
  );
  assert.deepEqual(
    fx.linear.moves.filter((move) => move.key === fx.parent.key && move.state === "In Progress"),
    [],
    "no In Progress move for the parent",
  );
  const savedA = store.state.merges.find((entry) =>
    entry.prs.some((pr) => pr.partId === fx.first.id),
  );
  assert.equal(savedA?.prs[0]?.closedAt, undefined, "no hold is saved before Needs input");
  assert.equal(savedA?.prs[0]?.needsHuman, undefined);
});

test("a ping already recorded in loop.json is not sent again after a restart", async () => {
  const t = setup();
  await approved(t);
  t.gh.statuses[7] = {
    files: [{ path: ".github/workflows/release.yml", additions: 1, deletions: 0 }],
  };
  await t.loop.tick();
  assert.equal(humanPings(t).length, 1);

  const restarted = setup({ linear: t.linear, store: t.memory });
  restarted.gh.open(t.linear.byKey("MET-101").key, 7);
  restarted.gh.statuses[7] = t.gh.statuses[7];
  // Lose the PR's needs-human mark, as if the process stopped right after the ping.
  for (const m of t.memory.state.merges) for (const p of m.prs) delete p.needsHuman;
  await restarted.loop.tick();
  assert.deepEqual(humanPings(restarted), [], "the ping went out once, before the restart");
  assert.deepEqual(restarted.gh.merges, []);
});

test("no merge while paused, even when the pause lands between the CI check and the merge", async () => {
  let paused = false;
  let pauseAfterView = false;
  const t = setup({ extra: { paused: () => paused || (pauseAfterView && t.gh.views.length > 0) } });
  const { backend } = await approved(t);
  // The QA run reads the PR's checks; from here the gate's own views are what matter.
  t.gh.views.length = 0;

  paused = true;
  assert.equal((await t.loop.tick()).paused, true);
  assert.deepEqual(t.gh.views, [], "the gate does not even look while paused");

  paused = false;
  pauseAfterView = true;
  const report = await t.loop.tick();
  assert.equal(report.paused, true);
  assert.deepEqual(t.gh.views, [7]);
  assert.deepEqual(t.gh.merges, []);
  assert.equal(backend.state, "In Review");
  assert.equal(t.memory.state.merges.length, 1, "the approval waits for resume");

  pauseAfterView = false;
  assert.deepEqual((await t.loop.tick()).merged, [backend.key]);
});

test("a head that moved after QA approved is never merged: QA runs again on the new head, with no re-review (D-102)", async () => {
  const t = setup();
  const { backend, qa } = await approved(t, true);
  t.gh.statuses[7] = { headRefOid: "sha7-pushed-later" };
  const pr = t.gh.prs[backend.key];
  assert.ok(pr);
  pr.headRefOid = "sha7-pushed-later";

  const report = await t.loop.tick();
  assert.deepEqual(t.gh.merges, []);
  assert.match(
    t.linear.comments.find((c) => c.key === qa.key && /moved from/.test(c.body))?.body ?? "",
    /moved from `sha7` to `sha7-pu` after QA approved it/,
  );
  assert.deepEqual(t.memory.state.qaFailures, {}, "no QA failure counted");
  if (report.dispatched.length === 0) {
    assert.deepEqual((await t.loop.tick()).dispatched, [qa.key], "QA runs on the new head");
  } else {
    assert.deepEqual(report.dispatched, [qa.key], "QA runs on the new head");
  }
  const run = await nextRun(t.adapter, 2);
  assert.match(run.task.id, new RegExp(qa.key));
  assert.equal(t.wt.checkouts.at(-1)?.sha, "sha7-pushed-later");
  assert.equal(t.adapter.runs().filter((task) => task.role === "reviewer").length, 0);
  run.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();

  assert.deepEqual((await t.loop.tick()).merged, [backend.key]);
  assert.deepEqual(t.gh.merges, [
    { number: 7, method: "squash", matchHeadCommit: "sha7-pushed-later" },
  ]);
});

test("a refused merge waits for a human; the merge method and label come from [merge]", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { merge: { method: "rebase", label: "hold" } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const t = setup({ config });
  const { parent, backend } = await approved(t);
  t.gh.github.mergePr = async (number, input) => {
    t.gh.merges.push({ number, ...input });
    throw new Error("gh pr merge exited with code 1: base branch policy prohibits the merge");
  };
  await t.loop.tick();
  assert.deepEqual(t.gh.merges, [{ number: 7, method: "rebase", matchHeadCommit: "sha7" }]);
  assert.deepEqual(t.gh.labels, [{ number: 7, label: "hold" }]);
  assert.equal(parent.state, "Needs input");
  assert.equal(backend.state, "In Review");
  assert.deepEqual(humanPings(t), [
    `${backend.key} needs a human (GitHub refused the merge): PR #7 https://github.test/o/r/pull/7 (${parent.key} https://linear.test/${parent.key})`,
  ]);
  await t.loop.tick();
  assert.equal(t.gh.merges.length, 1, "not retried");
});

test("an escalated grill skips the issue: no plan, no sub-issues", async () => {
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: { trigger: "money", question: "Which plan do we buy?", why: "It costs money." },
    }),
  });
  const t = setup({ adapter });
  const issue = t.linear.add({ title: "Buy a plan", description: BODY("S") });
  const report = await t.loop.tick();
  assert.deepEqual(report.escalated, [issue.key]);
  assert.equal(issue.state, "Needs input");
  assert.equal(t.linear.children(issue).length, 0);
  assert.deepEqual(
    t.adapter.tasks.map((x) => x.id.split("-")[0]),
    ["grill"],
  );
});

test("while paused nothing is grilled or dispatched", async () => {
  let paused = true;
  const t = setup({ extra: { paused: () => paused } });
  t.linear.add({ title: "Waiting", description: BODY("S") });
  const report = await t.loop.tick();
  assert.equal(report.paused, true);
  assert.equal(t.adapter.tasks.length, 0);
  paused = false;
  assert.equal((await t.loop.tick()).paused, false);
  assert.ok(t.adapter.tasks.length > 0);
});

test("start ticks now and on every interval; stop cancels the timer", async () => {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const clock = {
    now: () => new Date("2026-11-19T10:00:00.000Z"),
    setInterval(fn: () => void, ms: number) {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearInterval(handle: unknown) {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  const t = setup({ extra: { clock, intervalMs: 1000 } });
  t.loop.start();
  t.loop.start();
  assert.equal(timers.length, 1, "start is idempotent");
  assert.equal(timers[0]?.ms, 1000);
  await t.loop.idle();
  assert.equal(t.memory.state.lastPollAt, "2026-11-19T10:00:00.000Z");
  timers[0]?.fn();
  await t.loop.idle();
  t.loop.stop();
  assert.equal(timers[0]?.cleared, true);
});

// --- restart, with real git worktrees and the file store --------------------

test("a restart re-queues runs left in loop.json, cleans their worktrees and counts no attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-loop-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const part = linear.add({
    title: "Survives restarts",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  const first = setup({ linear, worktrees, store: createFileLoopStore(repo) });
  assert.deepEqual((await first.loop.tick()).dispatched, [part.key]);
  const wtPath = first.adapter.pending[0]?.cwd ?? "";
  assert.ok(existsSync(join(wtPath, "README.md")), "the run got a real worktree");
  const saved = JSON.parse(await readFile(join(repo, ".harnessd/state/loop.json"), "utf8"));
  assert.equal(saved.inFlight[0].issueKey, part.key);
  assert.equal(saved.inFlight[0].worktree, wtPath);
  assert.equal(await readFile(join(repo, ".harnessd/state/.gitignore"), "utf8"), "*\n");
  // A first failure was recorded earlier; a restart must not add to it.
  saved.attempts[part.id] = 1;
  await writeFile(join(repo, ".harnessd/state/loop.json"), JSON.stringify(saved));

  // The daemon dies; a new one starts from the same loop.json.
  const second = setup({ linear, worktrees, store: createFileLoopStore(repo) });
  const report = await second.loop.tick();
  assert.deepEqual(report.requeued, [part.key]);
  assert.deepEqual(
    linear.moves.filter((m) => m.key === part.key).map((m) => m.state),
    ["In Progress", "Ready", "In Progress"],
  );
  assert.deepEqual(report.dispatched, [part.key], "picked straight back up");
  assert.equal(second.adapter.runs()[0]?.id, `${part.key}-2`, "attempt count unchanged");
  assert.equal(second.adapter.pending[0]?.cwd, wtPath, "same branch and path");
  assert.equal(git(wtPath, "branch", "--show-current"), saved.inFlight[0].branch);

  second.adapter.pending[0]?.finish("ok");
  await second.loop.idle();
  assert.equal(part.state, "In Review");
  assert.equal(existsSync(wtPath), false, "worktree removed after the run");
  const final = JSON.parse(await readFile(join(repo, ".harnessd/state/loop.json"), "utf8"));
  assert.deepEqual(final.inFlight, []);
  assert.deepEqual(final.attempts, {});
});

test("a restart keeps a dirty worktree instead of removing it, then resumes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-requeue-keep-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const part = linear.add({
    title: "Crashes with work",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const first = setup({ linear, worktrees, store: createFileLoopStore(repo) });
  await first.loop.tick();
  const wtPath = first.adapter.pending[0]?.cwd ?? "";
  await writeFile(join(wtPath, "wip.txt"), "not shipped\n");

  // The daemon dies; a new one starts from the same loop.json.
  const second = setup({ linear, worktrees, store: createFileLoopStore(repo) });
  const report = await second.loop.tick();
  assert.deepEqual(report.requeued, [part.key]);
  assert.deepEqual(report.dispatched, [part.key]);
  assert.equal(second.adapter.pending[0]?.cwd, wtPath, "the same worktree is reused");
  assert.ok(existsSync(join(wtPath, "wip.txt")), "the uncommitted work survived");
  assert.ok(second.adapter.pending[0]?.task.prompt.endsWith(RESUMED_RUN_NOTE));
  assert.ok(
    linear.comments.some(
      (c) =>
        c.key === part.key &&
        c.body === `**harnessd**: worktree kept at ${wtPath}: uncommitted changes.`,
    ),
  );
});

test("a worktree with unshipped work is kept, commented on and recorded in interrupted", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-keep-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const part = linear.add({
    title: "Keeps shipped work",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const t = setup({ linear, worktrees, store: createFileLoopStore(repo) });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  const wtPath = t.adapter.pending[0]?.cwd ?? "";
  await writeFile(join(wtPath, "wip.txt"), "not shipped\n");

  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();

  assert.ok(existsSync(join(wtPath, "wip.txt")));
  assert.ok(
    t.linear.comments.some(
      (c) =>
        c.key === part.key &&
        c.body === `**harnessd**: worktree kept at ${wtPath}: uncommitted changes.`,
    ),
  );
  const saved = JSON.parse(await readFile(join(repo, ".harnessd/state/loop.json"), "utf8"));
  assert.deepEqual(
    saved.interrupted.map((e: { issueKey: string; reason: string }) => [e.issueKey, e.reason]),
    [[part.key, "uncommitted changes"]],
  );
});

test("a failed, cancelled or limited run keeps its worktree when it holds unshipped work", async () => {
  for (const status of ["error", "cancelled", "limited"] as const) {
    const root = await mkdtemp(join(tmpdir(), `harnessd-keep-${status}-`));
    roots.push(root);
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
    await writeFile(join(repo, "README.md"), "hi\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

    const linear = new FakeLinear();
    const parent = linear.add({ title: "P", state: "In Progress" });
    const part = linear.add({
      title: "Fails with work",
      parentId: parent.id,
      description: `${partMarker("backend")}\n**Size**: S`,
    });
    const t = setup({ linear, worktrees, store: createFileLoopStore(repo) });
    await t.loop.tick();
    const wtPath = t.adapter.pending[0]?.cwd ?? "";
    await writeFile(join(wtPath, "wip.txt"), "not shipped\n");

    t.adapter.pending[0]?.finish(status, "tests failed");
    await t.loop.idle();

    assert.ok(existsSync(join(wtPath, "wip.txt")), status);
    assert.equal(part.state, "Ready", `${status}: one retry`);
    const saved = JSON.parse(await readFile(join(repo, ".harnessd/state/loop.json"), "utf8"));
    assert.equal(saved.interrupted[0]?.reason, "uncommitted changes", status);
    assert.ok(
      t.linear.comments.some(
        (c) =>
          c.key === part.key &&
          c.body.includes("worktree kept at") &&
          c.body.includes("uncommitted changes"),
      ),
      status,
    );
  }
});

// --- pause (MET-15) ----------------------------------------------------------

function twoParts(linear: FakeLinear): [FakeIssue, FakeIssue] {
  const parent = linear.add({ title: "P", state: "In Progress" });
  const a = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const b = linear.add({
    title: "UI",
    parentId: parent.id,
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  return [a, b];
}

function fakeClock() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    timers,
    now: () => new Date("2026-11-19T10:00:00.000Z"),
    setInterval(fn: () => void, ms: number) {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearInterval(handle: unknown) {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
}

test("pause cancels every run, keeps the worktrees and counts no attempt; resume reuses them", async () => {
  const t = setup();
  const [a, b] = twoParts(t.linear);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key, b.key]);

  assert.deepEqual(await t.loop.pause(), [a.key, b.key]);
  assert.deepEqual(t.loop.running(), []);
  assert.deepEqual(t.wt.removed, [], "worktrees kept for inspection");
  for (const part of [a, b]) {
    assert.equal(part.state, "Ready");
    assert.ok(
      t.linear.comments.some(
        (c) =>
          c.key === part.key &&
          c.body === `**harnessd**: Paused by harnessd pause; worktree kept at /wt/${part.key}.`,
      ),
    );
  }
  assert.deepEqual(t.memory.state.inFlight, []);
  assert.deepEqual(t.memory.state.attempts, {});
  assert.deepEqual(
    t.memory.state.interrupted.map((e) => [e.issueKey, e.worktree, e.reason]),
    [
      [a.key, `/wt/${a.key}`, "paused"],
      [b.key, `/wt/${b.key}`, "paused"],
    ],
  );

  const paused = await t.loop.tick();
  assert.equal(paused.paused, true);
  assert.deepEqual(paused.dispatched, [], "nothing dispatched while paused");

  t.loop.resume();
  const resumed = await t.loop.tick();
  assert.equal(resumed.paused, false);
  assert.deepEqual(resumed.dispatched, [a.key, b.key]);
  const reruns = t.adapter.runs().slice(2);
  assert.deepEqual(
    reruns.map((r) => r.id),
    [`${a.key}-1`, `${b.key}-1`],
    "no attempt counted",
  );
  assert.ok(reruns.every((r) => r.prompt.endsWith(RESUMED_RUN_NOTE)));
  assert.deepEqual(t.wt.created, [a.key, b.key, a.key, b.key]);
  assert.deepEqual(t.memory.state.interrupted, []);
  for (const run of t.adapter.pending.slice(2)) run.finish("ok");
  await t.loop.idle();
  assert.equal(a.state, "In Review");
});

test("a run that finishes ok while the pause lands is not interrupted", async () => {
  const t = setup();
  const [a, b] = twoParts(t.linear);
  await t.loop.tick();
  const pausing = t.loop.pause();
  t.adapter.pending[0]?.finish("ok");
  await pausing;
  assert.equal(a.state, "In Review");
  assert.deepEqual(t.wt.removed, [`/wt/${a.key}`]);
  assert.equal(b.state, "Ready");
  assert.deepEqual(
    t.memory.state.interrupted.map((e) => e.issueKey),
    [b.key],
  );
});

test("a pause flag written with no daemon stops runs at the next watch check", async () => {
  let flag = false;
  const clock = fakeClock();
  const t = setup({ extra: { clock, paused: () => flag } });
  const [a, b] = twoParts(t.linear);
  await t.loop.tick();
  const watches = clock.timers.filter((x) => !x.cleared);
  assert.equal(watches.length, 1, "one watch while runs are in flight");
  const watch = watches[0];
  assert.ok(watch !== undefined && watch.ms <= 2_000, "re-read at least every 2 s");

  watch.fn();
  await settle();
  assert.equal(t.loop.running().length, 2, "still running while the flag is clear");

  flag = true;
  watch.fn();
  await t.loop.idle();
  assert.deepEqual(t.loop.running(), []);
  assert.equal(a.state, "Ready");
  assert.equal(b.state, "Ready");
  assert.deepEqual(t.wt.removed, []);
  assert.equal(t.memory.state.interrupted.length, 2);
  assert.equal(watch.cleared, true, "no watch once nothing runs");
  assert.equal((await t.loop.tick()).paused, true);
  assert.equal(t.adapter.runs().length, 2);
});

test("pausing during a QA run cancels it: no review, no QA failure, the worktree is kept", async () => {
  const t = setup();
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  const path = `/wt/${qa.key}-sha7`;
  assert.equal(t.adapter.pending.length, 1, "the QA agent is running");

  assert.deepEqual(await t.loop.pause(), [qa.key]);
  assert.deepEqual(t.loop.running(), []);
  assert.equal(t.gh.reviews.length, 0, "no review is posted");
  assert.deepEqual(t.memory.state.qaFailures, {}, "no QA failure counted");
  assert.deepEqual(t.memory.state.qaFeedback, {});
  assert.deepEqual(t.wt.removed, [], "the QA worktree is kept");
  assert.equal(qa.state, "Ready");
  assert.equal(backend.state, "In Review", "the part is not sent back");
  assert.equal(parent.state, "In Progress");
  assert.ok(
    t.linear.comments.some(
      (c) =>
        c.key === qa.key &&
        c.body === `**harnessd**: Paused by harnessd pause; worktree kept at ${path}.`,
    ),
  );
  assert.deepEqual(t.memory.state.inFlight, []);
  assert.deepEqual(
    t.memory.state.interrupted.map((e) => [e.issueKey, e.worktree, e.reason]),
    [[qa.key, path, "paused"]],
  );
  assert.equal((await t.loop.tick()).paused, true);
  assert.equal(t.adapter.runs().length, 1, "nothing dispatched while paused");

  // Resume: QA checks the PR out afresh in the same round and approves.
  t.loop.resume();
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  assert.deepEqual(t.wt.removed, [path], "the kept worktree is cleared before the new checkout");
  assert.deepEqual(t.memory.state.interrupted, []);
  assert.match(t.adapter.runs().at(-1)?.id ?? "", /-qa-1-pr7$/, "still round 1");
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(t.gh.reviews.length, 1);
  assert.equal(t.gh.reviews[0]?.event, "APPROVE");
  assert.equal(qa.state, "Ready");
});

test("pausing while QA runs the tests stops them and starts no QA agent", async () => {
  const signals: AbortSignal[] = [];
  const t = setup({
    extra: {
      runCommand: (_command, _cwd, _ms, signal) =>
        new Promise((resolve) => {
          if (signal !== undefined) signals.push(signal);
          signal?.addEventListener("abort", () =>
            resolve({ exitCode: null, timedOut: false, output: "killed" }),
          );
        }),
    },
  });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);
  await t.loop.tick();
  await settle();
  assert.equal(signals.length, 1, "the setup command is running");

  assert.deepEqual(await t.loop.pause(), [qa.key]);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals.length, 1, "the test command never starts");
  assert.equal(t.adapter.runs().length, 0, "no QA agent run");
  assert.equal(t.gh.reviews.length, 0);
  assert.equal(t.memory.state.qaFailures[parent.id], undefined);
  assert.equal(qa.state, "Ready");
  assert.equal(backend.state, "In Review");
  assert.deepEqual(
    t.memory.state.interrupted.map((e) => e.worktree),
    [`/wt/${qa.key}-sha7`],
  );
});

test("a part sent back by QA and then paused resumes with both the review and the resumed note", async () => {
  const state = emptyLoopState();
  const t0 = new FakeLinear();
  const [a] = twoParts(t0);
  state.qaFeedback[a.id] = {
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["Has tests: none"],
  };
  const t = setup({ linear: t0, store: memoryStore(state) });
  await t.loop.tick();
  await t.loop.pause();
  t.loop.resume();
  await t.loop.tick();
  const rerun = t.adapter.runs().find((r, i) => i >= 2 && r.id === `${a.key}-1`);
  assert.match(rerun?.prompt ?? "", /## QA requested changes/);
  assert.match(rerun?.prompt ?? "", /Has tests: none/);
  assert.ok(rerun?.prompt.endsWith(RESUMED_RUN_NOTE));
});

test("a tick that finds the flag set cancels what still runs", async () => {
  let flag = false;
  const t = setup({ extra: { paused: () => flag } });
  const [a] = twoParts(t.linear);
  await t.loop.tick();
  flag = true;
  const report = await t.loop.tick();
  assert.equal(report.paused, true);
  assert.deepEqual(t.loop.running(), []);
  assert.equal(a.state, "Ready");
  assert.deepEqual(t.wt.removed, []);
});

test("a pause cancels grill runs and skips the split", async () => {
  let paused = false;
  const grills: Array<() => void> = [];
  const adapter: HarnessAdapter = {
    id: "claude-code",
    start() {
      let resolve: (r: RunResult) => void = () => {};
      const result = new Promise<RunResult>((r) => {
        resolve = r;
      });
      const cancelled: RunResult = {
        status: "cancelled",
        exitCode: null,
        durationMs: 1,
        tokens: emptyTokenUsage(),
        error: "cancelled",
      };
      grills.push(() => resolve(cancelled));
      const events = (async function* (): AsyncGenerator<AdapterEvent> {
        yield { type: "end", result: await result };
      })();
      return {
        events,
        result,
        cancel: async () => {
          resolve(cancelled);
          await result;
        },
      };
    },
  };
  const t = setup({ extra: { adapters: { "claude-code": adapter }, paused: () => paused } });
  const issue = t.linear.add({ title: "Needs a grill", description: BODY("S") });
  const tick = t.loop.tick();
  while (grills.length === 0) await settle();
  paused = true;
  assert.deepEqual(await t.loop.pause(), []);
  const report = await tick;
  assert.equal(report.paused, true);
  assert.deepEqual(report.split, []);
  assert.equal(t.linear.children(issue).length, 0, "no split from a cancelled run");
  assert.equal(issue.state, "Ready");
});

test("a restart after a pause that was not yet recorded keeps the worktree", async () => {
  const linear = new FakeLinear();
  const [a] = twoParts(linear);
  a.state = "In Progress";
  const store = memoryStore({
    ...emptyLoopState(),
    inFlight: [
      {
        issueId: a.id,
        issueKey: a.key,
        role: "backend",
        agent: "backend",
        worktree: `/wt/${a.key}`,
        branch: a.key.toLowerCase(),
        startedAt: "2026-11-19T09:00:00.000Z",
        pid: 1,
        pausedAt: "2026-11-19T09:30:00.000Z",
      },
    ],
  });
  let paused = true;
  const t = setup({ linear, store, extra: { paused: () => paused } });
  const report = await t.loop.tick();
  assert.deepEqual(report.requeued, [a.key]);
  assert.deepEqual(t.wt.removed, []);
  assert.equal(a.state, "Ready");
  assert.deepEqual(
    store.state.interrupted.map((e) => [e.issueKey, e.interruptedAt]),
    [[a.key, "2026-11-19T09:30:00.000Z"]],
  );
  paused = false;
  assert.ok((await t.loop.tick()).dispatched.includes(a.key));
  assert.ok(t.adapter.runs()[0]?.prompt.endsWith(RESUMED_RUN_NOTE));
});

test("pause stops a real claude run within 10 s; the paused flag and the worktree survive a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-pause-"));
  roots.push(root);
  const repo = join(root, "repo");
  const home = join(root, "home");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const fake = join(import.meta.dirname, "../../test/fixtures/fake-claude.mjs");
  const record = join(root, "record.json");
  let mode = "hang-stubborn"; // ignores SIGTERM: only the SIGKILL after the grace stops it
  const prompts: string[] = [];
  const adapter: HarnessAdapter = {
    id: "claude-code",
    start(task, cwd) {
      prompts.push(task.prompt);
      return createClaudeCodeAdapter({
        bin: fake,
        killGraceMs: 500,
        env: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_RECORD: record },
      }).start(task, cwd);
    },
  };
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const part = linear.add({
    title: "Long job",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  const pauseStore = createFilePauseStore(home);
  const make = () =>
    setup({
      linear,
      worktrees,
      store: createFileLoopStore(repo),
      extra: {
        adapters: { "claude-code": adapter },
        paused: async () => (await createFilePauseStore(home).read()).paused,
      },
    });
  const first = make();
  const control = createPauseController({ store: pauseStore, loops: [first.loop] });
  assert.deepEqual((await first.loop.tick()).dispatched, [part.key]);
  while (!existsSync(record) || !(await readFile(record, "utf8")).includes("grandchildPid")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const started = Date.now();
  const result = await control.pause("deploy freeze");
  const took = Date.now() - started;
  assert.ok(took < 10_000, `took ${took}ms`);
  assert.equal(result.paused, true);
  assert.equal(result.reason, "deploy freeze");
  assert.equal(result.cancelled, 1);
  assert.deepEqual(first.loop.running(), []);
  const saved = JSON.parse(await readFile(join(repo, ".harnessd/state/loop.json"), "utf8"));
  assert.deepEqual(saved.inFlight, []);
  assert.deepEqual(saved.attempts, {});
  const wtPath: string = saved.interrupted[0].worktree;
  assert.ok(existsSync(join(wtPath, "README.md")), "worktree kept");
  assert.equal(part.state, "Ready");
  assert.match(linear.comments.at(-1)?.body ?? "", /Paused by harnessd pause; worktree kept at /);

  // The daemon stops and a new one starts: still paused, and recovery keeps the worktree.
  const second = make();
  const report = await second.loop.tick();
  assert.equal(report.paused, true);
  assert.deepEqual(report.dispatched, []);
  assert.deepEqual(report.requeued, []);
  assert.ok(existsSync(join(wtPath, "README.md")), "restart recovery kept the worktree");

  await pauseStore.resume();
  mode = "ok";
  assert.deepEqual((await second.loop.tick()).dispatched, [part.key]);
  assert.ok(prompts.at(-1)?.endsWith(RESUMED_RUN_NOTE), "the run picks up the kept worktree");
  await second.loop.idle();
  assert.equal(part.state, "In Review");
  assert.equal(existsSync(wtPath), false, "removed after the resumed run finished");
});

// --- snapshot (MET-18) -----------------------------------------------------

/** Wraps an adapter so each run first reports a tool call and token use. */
function chattyAdapter(inner: ReturnType<typeof fakeAdapter>, repeatTool = false) {
  const adapter: HarnessAdapter = {
    id: inner.adapter.id,
    start(task, cwd) {
      const run = inner.adapter.start(task, cwd);
      const events: AsyncIterable<AdapterEvent> = {
        async *[Symbol.asyncIterator]() {
          const tool = {
            type: "tool",
            id: "edit-1",
            name: "Edit",
            summary: "src/app.ts",
            input: { path: "src/app.ts" },
          } as const;
          yield { ...tool, status: "running" };
          if (repeatTool) {
            yield { ...tool, status: "running", summary: "updating" };
            yield { ...tool, status: "done", summary: "saved", result: "ok" };
          }
          yield {
            type: "usage",
            tokens: { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 0 },
          };
          yield* run.events;
        },
      };
      return { ...run, events };
    },
  };
  return { ...inner, adapter };
}

test("snapshot lists each run with its budget, tokens and latest action", async () => {
  const seen: string[] = [];
  const t = setup({
    adapter: chattyAdapter(fakeAdapter()),
    extra: {
      clock: fakeClock(),
      onAgentEvent: (run, event) => {
        if (event.type === "tool") seen.push(`${run.issueKey} ${run.agent}: ${event.summary}`);
      },
    },
  });
  const parent = t.linear.add({ title: "Board", state: "In Progress" });
  const part = t.linear.add({
    title: "Board API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual(t.loop.snapshot().runs, [], "nothing runs before the first tick");

  await t.loop.tick();
  await settle();
  const snap = t.loop.snapshot();
  assert.equal(snap.lastPollAt, "2026-11-19T10:00:00.000Z");
  assert.deepEqual(snap.runs, [
    {
      issueId: part.id,
      issueKey: part.key,
      title: "Board API",
      agent: "backend",
      role: "backend",
      harness: "claude-code",
      startedAt: "2026-11-19T10:00:00.000Z",
      budgetMs: 30 * 60_000,
      tokens: 1500,
      lastAction: "Edit src/app.ts",
      stopping: false,
    },
  ]);
  assert.deepEqual(seen, [`${part.key} backend: src/app.ts`]);

  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.deepEqual(t.loop.snapshot().runs, []);
});

test("onChange fires when a run starts, reports a lastAction and ends", async () => {
  let loop: CoordinatorLoop | undefined;
  const changes: LoopSnapshot[] = [];
  const t = setup({
    adapter: chattyAdapter(fakeAdapter()),
    extra: {
      clock: fakeClock(),
      onChange: () => {
        if (loop !== undefined) changes.push(loop.snapshot());
      },
    },
  });
  loop = t.loop;
  const parent = t.linear.add({ title: "Board", state: "In Progress" });
  t.linear.add({
    title: "Board API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.equal(changes.length, 0, "nothing changed before the first tick");

  await t.loop.tick();
  await settle();
  assert.ok(
    changes.some((snapshot) => snapshot.runs.length === 1),
    "a run start publishes",
  );
  assert.ok(
    changes.some((snapshot) => snapshot.runs[0]?.lastAction === "Edit src/app.ts"),
    "a lastAction publishes",
  );

  const beforeEnd = changes.length;
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.ok(changes.length > beforeEnd, "a run end publishes");
  assert.deepEqual(changes.at(-1)?.runs, []);
});

test("start publishes once when the loop leaves setup", async () => {
  let changes = 0;
  const t = setup({ extra: { clock: fakeClock(), onChange: () => changes++ } });
  assert.equal(changes, 0);
  t.loop.start();
  assert.equal(changes, 1, "the move out of setup publishes");
  t.loop.stop();
  await t.loop.idle();
});

test("the live log receives one tool event per call id", async () => {
  const logged: string[] = [];
  const t = setup({
    adapter: chattyAdapter(fakeAdapter(), true),
    extra: {
      onAgentEvent: (_run, event) => {
        if (event.type === "tool") logged.push(event.summary);
      },
    },
  });
  const parent = t.linear.add({ title: "Board", state: "In Progress" });
  t.linear.add({ title: "Board API", parentId: parent.id, description: partMarker("backend") });

  await t.loop.tick();
  await settle();
  assert.deepEqual(logged, ["src/app.ts"]);
  assert.equal(t.loop.snapshot().runs[0]?.lastAction, "Edit src/app.ts");

  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("snapshot lists the PRs that wait for a human at the merge gate", async () => {
  const t = setup();
  const { parent, backend } = await approved(t);
  assert.deepEqual(t.loop.snapshot().blocked, []);
  t.gh.statuses[7] = { files: [{ path: "src/auth/token.ts", additions: 1, deletions: 0 }] };
  await t.loop.tick();
  assert.deepEqual(t.loop.snapshot().blocked, [
    {
      issueKey: backend.key,
      parentKey: parent.key,
      prUrl: "https://github.test/o/r/pull/7",
      reason: "touches protected paths",
    },
  ]);
  t.gh.statuses[7] = { ...t.gh.statuses[7], state: "MERGED" };
  await t.loop.tick();
  assert.deepEqual(t.loop.snapshot().blocked, [], "a human merged it");
});

// --- what a run sees (MET-55) ----------------------------------------------

test("a run in a repo with no committed skills sees the pack, the memory vault and a clean git status", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-sees-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const home = join(root, "home");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], {
    timeout: TEST_GIT_TIMEOUT_MS,
  });
  execFileSync("git", ["clone", "-q", origin, repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "origin", "main");
  // The workspace layer lives only in the main checkout: nothing harnessd is committed.
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await writeFile(join(repo, ".harnessd", "AGENTS.md"), "Workspace rules.\n");
  await mkdir(join(home, "skills", "pack-skill"), { recursive: true });
  await writeFile(
    join(home, "skills", "pack-skill", "SKILL.md"),
    "---\nname: pack-skill\ndescription: From the pack.\n---\nDo it well.\n",
  );
  const worktrees = createGitWorktrees({
    repoDir: repo,
    root: join(root, "worktrees"),
    base: "origin/main",
  });

  const fake = join(import.meta.dirname, "../../test/fixtures/fake-claude.mjs");
  const record = join(root, "record.json");
  const adapter = createClaudeCodeAdapter({
    bin: fake,
    env: { FAKE_CLAUDE_MODE: "ok", FAKE_CLAUDE_RECORD: record, FAKE_CLAUDE_INSPECT: "1" },
  });
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress" });
  const part = linear.add({
    title: "Uses the pack",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const t = setup({
    linear,
    worktrees,
    extra: { adapters: { "claude-code": adapter }, repoDir: repo, globalDir: home },
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  await t.loop.idle();
  assert.equal(part.state, "In Review", t.logs.join("\n"));

  const seen = JSON.parse(await readFile(record, "utf8"));
  assert.deepEqual(seen.inspect.skills, ["pack-skill"], "the pack skill was there at run time");
  assert.deepEqual(seen.inspect.mcp.mcpServers["harnessd-memory"], {
    command: "harnessd",
    args: ["mcp", "memory", "--workspace", repo],
  });
  assert.equal(seen.inspect.gitStatus, "", "no generated path shows in git status");
  const prompt: string = seen.argv[seen.argv.indexOf("-p") + 1];
  assert.ok(prompt.includes(`${join(repo, ".harnessd", "vault")}/`), "the prompt names the vault");
  assert.ok(prompt.includes(`${join(home, "vault")}/`));
  // Nothing shared was changed to hide the files.
  assert.doesNotMatch(await readFile(join(repo, ".git", "config"), "utf8"), /excludesFile/i);
  assert.doesNotMatch(
    await readFile(join(repo, ".git", "info", "exclude"), "utf8").catch(() => ""),
    /harnessd|\.mcp\.json/,
  );
});

test("a sync failure fails the run before the agent starts: one retry, then Needs input", async () => {
  const home = await mkdtemp(join(tmpdir(), "harnessd-syncfail-"));
  roots.push(home);
  // "/repo" has no .harnessd/, so the sync into the worktree fails.
  const t = setup({ extra: { globalDir: home } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Sync breaks",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  // The tick dispatches twice, so the retry comes in the same tick.
  await t.loop.tick();
  await t.loop.idle();
  assert.deepEqual(t.adapter.runs(), [], "the agent never started");
  const bodies = t.linear.comments.filter((c) => c.key === part.key).map((c) => c.body);
  assert.equal(bodies.length, 2);
  assert.match(
    bodies[0] ?? "",
    /failed \(error: harnessd sync into the worktree failed: .*no \.harnessd\/ folder.*\)\. Back to Ready/,
  );
  assert.deepEqual(t.wt.removed, [`/wt/${part.key}`, `/wt/${part.key}`]);
  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === part.key).map((m) => m.state),
    ["In Progress", "Ready", "In Progress", "Needs input"],
  );
  assert.equal(part.state, "Needs input");
  assert.match(t.linear.comments.at(-1)?.body ?? "", /failed twice \(error: harnessd sync/);
});

// --- self-update (MET-63) -----------------------------------------------------

const FROM = "aaaaaaa1111";
const TO = "bbbbbbb2222";

/** A fake updater: `target` is what the next check finds, `result` what an apply returns. */
function fakeUpdater(result: SelfUpdateResult = { status: "applied" }, runningCommit = FROM) {
  const u = {
    target: undefined as SelfUpdateTarget | undefined,
    result,
    checks: 0,
    applied: [] as SelfUpdateTarget[],
    pauses: [] as string[],
    paused: false,
  };
  const selfUpdate: LoopSelfUpdate = {
    updater: {
      runningCommit,
      async checkForUpdate() {
        u.checks++;
        return u.target;
      },
      async applyUpdate(target) {
        u.applied.push(target);
        return u.result;
      },
    },
    async pause(reason) {
      u.paused = true;
      u.pauses.push(reason);
    },
  };
  return { u, extra: { selfUpdate, paused: () => u.paused } };
}

/** A clock the test moves; intervals are real. */
function testClock(start = Date.UTC(2026, 10, 21, 9)) {
  const clock = { at: start, ...systemClock, now: () => new Date(clock.at) };
  return clock;
}

const selfPings = (t: ReturnType<typeof setup>) => t.pings.filter((p) => /self-update/.test(p));

test("a merge with an update pending dispatches nothing until inFlight empties, then updates", async () => {
  const f = fakeUpdater();
  const t = setup({ extra: f.extra });
  const { parent } = await approved(t);
  assert.equal(f.u.checks, 1, "one check at start, no update then");
  assert.deepEqual(f.u.applied, []);

  // Another part runs while CI is still pending on PR #7.
  const other = t.linear.add({
    title: "Other",
    description: `${partMarker("backend-2")}\n**Size**: S`,
  });
  t.gh.statuses[7] = { checks: [{ name: "CI / test", state: "pending", detail: "IN_PROGRESS" }] };
  assert.deepEqual((await t.loop.tick()).dispatched, [other.key]);

  // PR #7 merges; the default branch now has a newer harnessd.
  delete t.gh.statuses[7];
  f.u.target = { from: FROM, to: TO };
  const third = t.linear.add({
    title: "Third",
    description: `${partMarker("backend-3")}\n**Size**: S`,
  });
  const ready = t.linear.add({ title: "New work", description: BODY("S") });
  const tasks = t.adapter.tasks.length;
  const merged = await t.loop.tick();
  assert.equal(merged.merged.length, 1);
  assert.deepEqual(merged.dispatched, []);
  assert.equal(f.u.checks, 3, "the merge tick checked the default branch");
  assert.equal(t.memory.state.selfUpdate?.state, "pending");
  assert.deepEqual(t.memory.state.selfUpdate?.trigger, {
    id: parent.id,
    key: parent.key,
    url: `https://linear.test/${parent.key}`,
  });
  assert.deepEqual(f.u.applied, [], "a run is still in flight");

  // Still waiting: nothing is dispatched, grilled or split.
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(t.adapter.tasks.length, tasks, "no grill, plan or part run");
  assert.equal(third.state, "Ready");
  assert.equal(ready.state, "Ready");
  assert.deepEqual(f.u.applied, []);

  // The run finishes normally; the next tick is the safe point.
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
  assert.equal(other.state, "In Review");
  const safe = await t.loop.tick();
  assert.deepEqual(safe.dispatched, []);
  assert.deepEqual(f.u.applied, [{ from: FROM, to: TO }]);
  assert.equal(t.memory.state.selfUpdate?.state, "applying");
  assert.ok(t.logs.some((l) => l === "self-update: aaaaaaa -> bbbbbbb: built, restarting"));

  // Until the restart lands, this process dispatches nothing.
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(f.u.applied.length, 1);
});

test("a default branch update outside the merge queue waits for the run to finish", async () => {
  const f = fakeUpdater();
  const t = setup({ extra: f.extra });
  const part = t.linear.add({
    title: "Work",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);

  f.u.target = { from: FROM, to: TO };
  const later = t.linear.add({
    title: "Later",
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(t.memory.state.selfUpdate?.state, "pending");
  assert.equal(t.memory.state.selfUpdate?.trigger, undefined);
  assert.equal(later.state, "Ready");
  assert.deepEqual(f.u.applied, []);

  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
  await t.loop.tick();
  assert.deepEqual(f.u.applied, [{ from: FROM, to: TO }]);
  assert.equal(later.state, "Ready");
});

/** A QA approval of PR #9 already in loop.json, so a test can merge it at will. */
function seededMerge(t: ReturnType<typeof setup>) {
  const fx = qaFixture(t);
  fx.qa.state = "In Review";
  t.memory.state.reviewerHeads ??= {};
  t.memory.state.reviewerHeads[fx.backend.id] = {
    sha: "sha9",
    verdict: "approved",
    findings: [],
    at: "2026-11-21T08:00:00.000Z",
  };
  t.memory.state.merges.push({
    qaId: fx.qa.id,
    qaKey: fx.qa.key,
    parentId: fx.parent.id,
    parentKey: fx.parent.key,
    parentUrl: `https://linear.test/${fx.parent.key}`,
    approvedAt: "2026-11-21T08:00:00.000Z",
    prs: [
      {
        partId: fx.backend.id,
        partKey: fx.backend.key,
        number: 9,
        url: "https://github.test/o/r/pull/9",
        sha: "sha9",
      },
    ],
  });
  t.gh.statuses[9] = { checks: [{ name: "CI / test", state: "pending", detail: "IN_PROGRESS" }] };
  return fx;
}

test("a run over its size budget while an update waits is stopped, kept and run again after the restart", async () => {
  const clock = testClock();
  const f = fakeUpdater();
  const t = setup({ extra: { ...f.extra, clock } });
  const fx = seededMerge(t);
  const slow = t.linear.add({
    title: "Slow",
    description: `${partMarker("backend-2")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [slow.key]);

  // A human merges PR #9 on GitHub; the default branch has a newer harnessd.
  f.u.target = { from: FROM, to: TO };
  t.gh.statuses[9] = { state: "MERGED" };
  clock.at += 10 * 60_000;
  await t.loop.tick();
  assert.equal(fx.backend.state, "Done");
  assert.equal(t.memory.state.selfUpdate?.state, "pending");
  assert.equal(t.memory.state.selfUpdate?.trigger?.key, fx.parent.key);
  assert.deepEqual(f.u.applied, [], "S budget is 30 min; 10 min in, it waits");
  assert.equal(slow.state, "In Progress");

  clock.at += 25 * 60_000;
  await t.loop.tick();
  assert.equal(slow.state, "Ready", "stopped and re-queued");
  assert.deepEqual(
    t.memory.state.interrupted.map((r) => [r.issueKey, r.reason, r.worktree]),
    [[slow.key, "self-update", `/wt/${slow.key}`]],
  );
  assert.match(
    t.linear.comments.at(-1)?.body ?? "",
    /Stopped over its budget while a self-update waited.*worktree kept/,
  );
  assert.deepEqual(f.u.applied, [{ from: FROM, to: TO }], "then the safe point");
  assert.deepEqual(t.memory.state.attempts, {}, "no attempt counted");

  // The restart: a new process reads the record, logs it and picks the run back up.
  const restarted = setup({
    store: t.memory,
    linear: t.linear,
    adapter: t.adapter,
    extra: { ...fakeUpdater({ status: "applied" }, TO).extra, clock },
  });
  const report = await restarted.loop.tick();
  assert.ok(restarted.logs.includes("self-update: aaaaaaa -> bbbbbbb"));
  assert.equal(t.memory.state.selfUpdate?.state, "done");
  assert.deepEqual(report.dispatched, [slow.key]);
  assert.match(t.adapter.runs().at(-1)?.prompt ?? "", /## Resumed/);
  assert.deepEqual(restarted.loop.snapshot().selfUpdate, {
    from: FROM,
    to: TO,
    at: clock.now().toISOString(),
    state: "done",
  });
});

test("an update waits when a stopped part cannot move back to Ready", async () => {
  const clock = testClock();
  const f = fakeUpdater();
  const t = setup({ extra: { ...f.extra, clock } });
  const slow = t.linear.add({
    title: "Slow",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  seededMerge(t);
  assert.deepEqual((await t.loop.tick()).dispatched, [slow.key]);
  f.u.target = { from: FROM, to: TO };
  t.gh.statuses[9] = { state: "MERGED" };
  const moveTo = t.linear.moveTo.bind(t.linear);
  t.linear.moveTo = async (id, state) => {
    if (id === slow.id && state === "Ready") throw new Error("Linear unavailable");
    await moveTo(id, state);
  };

  clock.at += 31 * 60_000;
  await t.loop.tick();
  assert.equal(slow.state, "In Progress");
  assert.deepEqual(f.u.applied, []);
  assert.deepEqual(
    t.memory.state.inFlight.map((run) => run.issueKey),
    [slow.key],
  );

  t.linear.moveTo = moveTo;
  const next = await t.loop.tick();
  assert.deepEqual(next.requeued, [slow.key]);
  assert.deepEqual(next.dispatched, []);
  assert.equal(slow.state, "Ready");
  assert.deepEqual(
    t.memory.state.interrupted.map((run) => run.issueKey),
    [slow.key],
  );
  assert.deepEqual(t.memory.state.inFlight, []);
  assert.deepEqual(f.u.applied, [{ from: FROM, to: TO }]);
});

test("a failed build keeps the old build, pauses, comments and moves the trigger to Needs input, once", async () => {
  const f = fakeUpdater({
    status: "failed",
    step: "build",
    error: "> tsc\n\nline 1\nline 2\nline 3\nline 4\nsrc/x.ts(1,1): error TS2322: bad\n",
  });
  const t = setup({ extra: f.extra });
  const fx = seededMerge(t);
  await t.loop.tick();
  f.u.target = { from: FROM, to: TO };
  t.gh.statuses[9] = { state: "MERGED" };
  await t.loop.tick();

  const detail = "build: line 1\nline 2\nline 3\nline 4\nsrc/x.ts(1,1): error TS2322: bad";
  assert.deepEqual(f.u.pauses, [`self-update failed: ${detail}`]);
  assert.equal(t.memory.state.selfUpdate?.state, "failed");
  assert.equal(t.memory.state.selfUpdate?.error, detail);
  assert.ok(t.memory.state.selfUpdateNotices[TO]);
  assert.equal(fx.parent.state, "Needs input");
  const comment = t.linear.comments.filter((c) => c.key === fx.parent.key).at(-1)?.body ?? "";
  assert.match(comment, /update from `aaaaaaa` to `bbbbbbb` failed at build/);
  assert.match(comment, /error TS2322: bad/);
  assert.match(comment, /harnessd resume/);
  assert.deepEqual(selfPings(t), [
    `${fx.parent.key} needs input (self-update failed): aaaaaaa -> bbbbbbb: ${detail.replace(/\n/g, " ")} https://linear.test/${fx.parent.key}`,
  ]);
  const ready = t.linear.add({ title: "Later", description: `${partMarker("x")}\n**Size**: S` });
  assert.equal((await t.loop.tick()).paused, true);
  assert.equal(ready.state, "Ready", "paused: nothing dispatched");

  // `harnessd resume`: the next tick checks again; the same target fails again, quietly.
  const comments = t.linear.comments.length;
  f.u.paused = false;
  await t.loop.tick();
  assert.equal(f.u.checks, 3);
  assert.equal(f.u.applied.length, 2);
  assert.equal(f.u.pauses.length, 2, "paused again");
  assert.equal(selfPings(t).length, 1, "no second notice for the same target");
  assert.equal(t.linear.comments.length, comments);
  assert.equal(ready.state, "Ready");
});

test("a stale target is checked again once and the new target is applied", async () => {
  const f = fakeUpdater();
  const NEW = "ccccccc3333";
  const results: SelfUpdateResult[] = [{ status: "stale", reason: "The origin commit changed." }];
  f.u.target = { from: FROM, to: TO };
  const t = setup({ extra: f.extra });
  const updater = f.extra.selfUpdate.updater;
  updater.applyUpdate = async (target) => {
    f.u.applied.push(target);
    return results.shift() ?? { status: "applied" };
  };
  const check = updater.checkForUpdate.bind(updater);
  updater.checkForUpdate = async () => {
    const found = await check();
    // After the stale answer, main has moved.
    if (f.u.applied.length > 0) return { from: FROM, to: NEW };
    return found;
  };
  await t.loop.tick();
  assert.deepEqual(f.u.applied, [
    { from: FROM, to: TO },
    { from: FROM, to: NEW },
  ]);
  assert.deepEqual(f.u.pauses, []);
  assert.equal(t.memory.state.selfUpdate?.to, NEW);
  assert.equal(t.memory.state.selfUpdate?.state, "applying");
});

test("a target that is stale twice keeps the old build, does not pause and tries again later", async () => {
  const f = fakeUpdater({ status: "stale", reason: "The origin commit changed." });
  f.u.target = { from: FROM, to: TO };
  const t = setup({ extra: f.extra });
  const report = await t.loop.tick();
  assert.equal(f.u.applied.length, 2);
  assert.deepEqual(f.u.pauses, []);
  assert.equal(report.paused, false);
  assert.equal(t.memory.state.selfUpdate, undefined);
  assert.deepEqual(selfPings(t), []);
  assert.ok(t.logs.some((l) => /again; the old build keeps running, no pause/.test(l)));
  // The next tick checks again.
  const before = f.u.checks;
  await t.loop.tick();
  assert.ok(f.u.checks > before);
});

test("a stale target whose second check finds nothing logs what happened, not stale again", async () => {
  const f = fakeUpdater({ status: "stale", reason: "The origin commit changed." });
  f.u.target = { from: FROM, to: TO };
  const t = setup({ extra: f.extra });
  const updater = f.extra.selfUpdate.updater;
  const check = updater.checkForUpdate.bind(updater);
  updater.checkForUpdate = async () => {
    const found = await check();
    // The first check finds the target; the check after the stale answer finds none.
    return f.u.applied.length > 0 ? undefined : found;
  };
  await t.loop.tick();
  assert.equal(f.u.applied.length, 1, "no second apply ran");
  const line = t.logs.find((l) => /update dropped/.test(l));
  assert.ok(line, "the drop is logged");
  assert.doesNotMatch(line, /changed\.? again/);
  assert.match(line, /no second apply ran/);
});

test("a target that is stale twice keeps the trigger for the next check", async () => {
  const f = fakeUpdater({ status: "stale", reason: "The origin commit changed." });
  f.u.target = { from: FROM, to: TO };
  const trigger = { id: "id-1", key: "MET-1" };
  const store = memoryStore({
    ...emptyLoopState(),
    selfUpdate: { from: FROM, to: TO, at: "2026-11-21T08:00:00.000Z", state: "pending", trigger },
  });
  const t = setup({ store, extra: f.extra });
  await t.loop.tick();
  assert.equal(t.memory.state.selfUpdate, undefined, "the update is dropped");
  // A blocked answer sends its notice to the issue that caused the update.
  f.u.result = { status: "blocked", reason: "dirty" };
  await t.loop.tick();
  assert.ok(
    t.logs.some((l) => /MET-1/.test(l) && /comment/.test(l)),
    t.logs.join("\n"),
  );
});

test("a failure at daemon start pauses and sends one notice, with no Linear call", async () => {
  const f = fakeUpdater({ status: "failed", step: "install", error: "ERR_PNPM_OUTDATED_LOCKFILE" });
  f.u.target = { from: FROM, to: TO };
  const t = setup({ extra: f.extra });
  const report = await t.loop.tick();
  assert.equal(report.paused, true);
  assert.deepEqual(f.u.pauses, ["self-update failed: install: ERR_PNPM_OUTDATED_LOCKFILE"]);
  assert.deepEqual(t.linear.comments, []);
  assert.deepEqual(t.linear.moves, []);
  assert.deepEqual(selfPings(t), [
    "harnessd needs input (self-update failed): aaaaaaa -> bbbbbbb: install: ERR_PNPM_OUTDATED_LOCKFILE",
  ]);
});

test("a dirty install clone blocks the update: paused with the reason, nothing discarded", async () => {
  const f = fakeUpdater({ status: "blocked", reason: "the install clone has local changes" });
  f.u.target = { from: FROM, to: TO };
  const t = setup({ extra: f.extra });
  await t.loop.tick();
  assert.deepEqual(f.u.pauses, ["self-update blocked: the install clone has local changes"]);
  assert.equal(t.memory.state.selfUpdate?.state, "blocked");
  assert.equal(t.memory.state.selfUpdate?.error, "the install clone has local changes");
  assert.deepEqual(selfPings(t), [
    "harnessd needs input (self-update blocked): aaaaaaa -> bbbbbbb: the install clone has local changes",
  ]);
  assert.deepEqual(t.loop.snapshot().selfUpdate?.state, "blocked");
});

test("with no selfUpdate option a pending record in loop.json holds nothing", async () => {
  const store = memoryStore({
    ...emptyLoopState(),
    selfUpdate: { from: FROM, to: TO, at: "2026-11-21T08:00:00.000Z", state: "pending" },
  });
  const t = setup({ store });
  const part = t.linear.add({
    title: "Work",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
});

test("a pending record with no update left is dropped at start, not applied", async () => {
  const f = fakeUpdater();
  const store = memoryStore({
    ...emptyLoopState(),
    selfUpdate: { from: FROM, to: TO, at: "2026-11-21T08:00:00.000Z", state: "pending" },
  });
  const t = setup({ store, extra: f.extra });
  const part = t.linear.add({
    title: "Work",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.deepEqual(f.u.applied, []);
  assert.equal(store.state.selfUpdate, undefined);
});

test("a failed pause write stops dispatch and raises Needs input until explicit resume", async () => {
  const f = fakeUpdater({ status: "failed", step: "build", error: "boom" });
  const t = setup({
    extra: {
      ...f.extra,
      selfUpdate: {
        ...f.extra.selfUpdate,
        async pause() {
          throw new Error("disk full");
        },
      },
    },
  });
  const fx = seededMerge(t);
  await t.loop.tick();
  f.u.target = { from: FROM, to: TO };
  t.gh.statuses[9] = { state: "MERGED" };
  assert.equal((await t.loop.tick()).paused, true);
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(selfPings(t).length, 1);

  const ready = t.linear.add({
    title: "Later",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const paused = await t.loop.tick();
  assert.equal(paused.paused, true);
  assert.deepEqual(paused.dispatched, []);
  assert.equal(ready.state, "Ready");
  assert.equal(f.u.applied.length, 1);

  f.u.target = undefined;
  t.loop.resume();
  assert.deepEqual((await t.loop.tick()).dispatched, [ready.key]);
  assert.equal(f.u.checks, 3);
});

test("a merge in a pass the pause flag stops is checked after resume, with its trigger", async () => {
  const f = fakeUpdater({ status: "blocked", reason: "the install clone has local changes" });
  const t = setup({ extra: f.extra });
  const fx = seededMerge(t);
  // A second approval, read after PR #9 in the same pass.
  const second = seededMerge(t);
  const entry = t.memory.state.merges.at(-1);
  if (entry?.prs[0]) {
    entry.prs[0].number = 10;
    entry.prs[0].url = "https://github.test/o/r/pull/10";
    entry.prs[0].sha = "sha10";
    const reviewer = t.memory.state.reviewerHeads?.[second.backend.id];
    if (reviewer !== undefined) reviewer.sha = "sha10";
  }
  t.gh.statuses[10] = t.gh.statuses[9] ?? {};
  await t.loop.tick();
  assert.equal(second.backend.state, "In Review");
  f.u.target = { from: FROM, to: TO };
  t.gh.statuses[9] = { state: "MERGED" };
  // The flag lands after PR #9 is recorded as merged, before PR #10 is read.
  const extra = t.gh.github.prStatus;
  t.gh.github.prStatus = async (n) => {
    const status = await extra(n);
    f.u.paused = true;
    return status;
  };
  await t.loop.tick();
  assert.equal(fx.backend.state, "Done");
  assert.deepEqual(f.u.applied, []);
  f.u.paused = false;
  await t.loop.tick();
  assert.deepEqual(f.u.applied, [{ from: FROM, to: TO }]);
  assert.equal(fx.parent.state, "Needs input");
});

// --- the ship step (MET-109) -------------------------------------------------

function remoteGit(remote: string, ...args: string[]): string {
  return execFileSync("git", ["--git-dir", remote, ...args], {
    encoding: "utf8",
    timeout: TEST_GIT_TIMEOUT_MS,
  }).trim();
}

/** A repo with a bare origin, its identity set, and a `.harnessd/` for the sync. */
async function shipRepo() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-loop-ship-"));
  roots.push(root);
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote], { timeout: TEST_GIT_TIMEOUT_MS });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  git(repo, "config", "user.name", "Test Owner");
  git(repo, "config", "user.email", "owner@example.test");
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const globalDir = join(root, "global");
  await mkdir(globalDir, { recursive: true });
  return {
    root,
    repo,
    remote,
    globalDir,
    worktrees: createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") }),
  };
}

function codexConfig() {
  const config = mergeLayers([]);
  const backend = config.agents.backend;
  assert.ok(backend);
  backend.harness = "codex";
  return config;
}

function onePart(linear: FakeLinear) {
  const parent = linear.add({ title: "P", state: "In Progress" });
  return linear.add({
    title: "Ship the run",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
}

/** A FakeLinear whose next move to In Review waits until the test releases it. */
class GatedLinear extends FakeLinear {
  gate: Promise<void> | undefined;
  /** Resolves once a held move to In Review is waiting. */
  held: Promise<void> = Promise.resolve();
  #release: () => void = () => {};
  #entered: () => void = () => {};

  holdNextInReview(): void {
    this.gate = new Promise((resolve) => {
      this.#release = resolve;
    });
    this.held = new Promise((resolve) => {
      this.#entered = resolve;
    });
  }

  releaseGate(): void {
    this.#release();
    this.gate = undefined;
  }

  override async moveTo(issueId: string, state: WorkflowStateName): Promise<void> {
    if (state === "In Review" && this.gate !== undefined) {
      this.#entered();
      await this.gate;
    }
    return super.moveTo(issueId, state);
  }
}

test("a Codex part run gets a commit, a push and a PR, then goes to In Review", async () => {
  const r = await shipRepo();
  const linear = new FakeLinear();
  const part = onePart(linear);
  const adapter = fakeAdapter({ id: "codex" });
  const t = setup({
    linear,
    adapter,
    config: codexConfig(),
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  const worktree = t.adapter.pending[0]?.cwd ?? "";
  await writeFile(join(worktree, "ship.ts"), "export const shipped = true;\n");
  const localHead = git(worktree, "rev-parse", "HEAD");
  t.adapter.pending[0]?.finish("ok", undefined, "Add the ship step.\n\nChecked with pnpm test.");
  await t.loop.idle();

  assert.equal(part.state, "In Review");
  assert.equal(t.gh.createdPrs.length, 1);
  const created = t.gh.createdPrs[0];
  assert.ok(created);
  assert.equal(created.title, `${part.key}: Ship the run`);
  assert.equal(created.base, "main");
  assert.match(created.body, /Add the ship step\./);
  assert.match(created.body, new RegExp(`Issue: https://linear.test/${part.key}`));
  assert.equal(
    remoteGit(r.remote, "log", "-1", "--format=%s", created.head),
    `${part.key}: Ship the run`,
  );
  assert.notEqual(
    remoteGit(r.remote, "rev-parse", created.head),
    localHead,
    "the daemon committed",
  );
});

test("a part Linear moved to In Progress after its PR opened goes back to In Review on the next tick", async () => {
  const t = setup();
  const part = onePart(t.linear);

  await t.loop.tick();
  t.gh.open(part.key, 7);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(part.state, "In Review");
  assert.equal(t.memory.state.shipped?.[part.id]?.key, part.key, "the part is recorded as shipped");

  // Linear's GitHub link moves the issue when the PR opens, a second after the ship step.
  part.state = "In Progress";
  await t.loop.tick();

  assert.equal(part.state, "In Review");
  const line = `${part.key}: Linear moved it to In Progress after its PR opened; back to In Review`;
  assert.deepEqual(
    t.logs.filter((l) => l === line),
    [line],
    "one line, once",
  );
  assert.ok(t.memory.state.shipped?.[part.id], "the record stays for the next check");
});

test("a part with an in-flight run is never moved back to In Review", async () => {
  const linear = new GatedLinear();
  const t = setup({ linear });
  const part = onePart(linear);

  await t.loop.tick();
  t.gh.open(part.key, 7);
  // The run's own move to In Review waits, so the run stays in flight.
  linear.holdNextInReview();
  t.adapter.pending[0]?.finish("ok");
  await linear.held;
  assert.deepEqual(t.loop.running(), [part.key]);
  assert.deepEqual(
    t.memory.state.inFlight.map((e) => e.issueKey),
    [part.key],
  );
  assert.equal(part.state, "In Progress");

  await t.loop.tick();
  assert.equal(part.state, "In Progress", "the run is not moved");
  assert.ok(!t.logs.some((l) => l.includes("after its PR opened")));

  linear.releaseGate();
  await t.loop.idle();
  assert.equal(part.state, "In Review");
});

test("a shipped part in In Progress whose PR is no longer open is not moved", async () => {
  const t = setup();
  const part = onePart(t.linear);
  await t.loop.tick();
  t.gh.open(part.key, 7);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(part.state, "In Review");

  // The PR is closed without a merge, and Linear moves the part to In Progress.
  delete t.gh.prs[part.key];
  part.state = "In Progress";
  await t.loop.tick();

  assert.equal(part.state, "In Progress", "no open PR, no move");
  assert.equal(t.memory.state.shipped?.[part.id], undefined, "the record is dropped");
  assert.ok(!t.logs.some((l) => l.includes("after its PR opened")));
});

test("a shipped part a human moved to Ready drops its record and is not moved", async () => {
  const t = setup();
  const part = onePart(t.linear);
  t.gh.open(part.key, 7);
  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(part.state, "In Review");

  // A human moves it back for a rerun; a blocker keeps dispatch off it this tick.
  part.state = "Ready";
  const blocker = t.linear.add({ title: "Blocker", state: "In Progress" });
  t.linear.relations.push({ blocker: blocker.id, blocked: part.id });
  const moves = t.linear.moves.length;
  await t.loop.tick();

  assert.equal(part.state, "Ready");
  assert.deepEqual(t.linear.moves.slice(moves), [], "the loop does not move it");
  assert.equal(t.memory.state.shipped?.[part.id], undefined, "the record is dropped");
  assert.ok(!t.logs.some((l) => l.includes("after its PR opened")));
});

// --- the per-tick orphan sweep (MET-214, MET-267) --------------------------

/** A split parent with its part and QA sub-issues, as a restart finds them in `loop.json`. */
function orphanFixture(linear: FakeLinear, states: { part?: string; qa?: string } = {}) {
  const parent = linear.add({ title: "Orphaned parent", state: "In Progress" });
  const part = linear.add({
    title: "The part",
    parentId: parent.id,
    state: states.part ?? "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = linear.add({
    title: `QA: ${parent.title}`,
    parentId: parent.id,
    state: states.qa ?? "In Progress",
  });
  linear.relations.push({ blocker: part.id, blocked: qa.id });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: { key: parent.key, parts: [part.id], qa: qa.id, at: "2026-11-23T00:00:00.000Z" },
  };
  return { parent, part, qa, state };
}

test("an orphaned QA ticket in In Progress goes back to Ready on the first tick (MET-214)", async () => {
  const linear = new FakeLinear();
  const { parent, part, qa, state } = orphanFixture(linear);
  const t = setup({ linear, store: memoryStore(state) });

  await t.loop.tick();

  assert.equal(qa.state, "Ready");
  assert.equal(part.state, "In Review", "the part is not touched");
  assert.equal(parent.state, "In Progress", "a split parent is never moved");
  const line = `${qa.key}: In Progress with no run, back to Ready`;
  assert.deepEqual(
    t.logs.filter((l) => l === line),
    [line],
    "one line, once",
  );
  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === qa.key),
    [{ key: qa.key, state: "Ready" }],
  );
});

test("an orphaned part ticket in In Progress goes back to Ready too (MET-214)", async () => {
  const linear = new FakeLinear();
  const { part, qa, state } = orphanFixture(linear, { part: "In Progress", qa: "In Review" });
  const blocker = linear.add({ title: "Other work", state: "In Progress" });
  linear.relations.push({ blocker: blocker.id, blocked: part.id });
  const t = setup({ linear, store: memoryStore(state) });

  await t.loop.tick();

  assert.equal(part.state, "Ready");
  assert.equal(qa.state, "In Review", "the QA ticket is not touched");
  const line = `${part.key}: In Progress with no run, back to Ready`;
  assert.deepEqual(
    t.logs.filter((l) => l === line),
    [line],
    "one line, once",
  );
});

test("a ticket with an in-flight entry or a pending QA verdict is not swept (MET-214)", async () => {
  const linear = new FakeLinear();
  const { qa, state } = orphanFixture(linear);
  state.inFlight.push({
    issueId: qa.id,
    issueKey: qa.key,
    role: "qa",
    agent: "qa",
    worktree: "",
    branch: "met-orphan-qa",
    startedAt: "2026-11-23T00:00:00.000Z",
    pid: 1,
  });
  const moveTo = linear.moveTo.bind(linear);
  let moves = 0;
  linear.moveTo = async (id, name) => {
    if (id === qa.id && name === "Ready") {
      moves += 1;
      throw new Error("fetch failed");
    }
    return moveTo(id, name);
  };
  const t = setup({ linear, store: memoryStore(state) });

  await t.loop.tick();

  assert.equal(qa.state, "In Progress", "the re-queue failed, and the sweep skips the run");
  assert.equal(moves, 1, "only the re-queue tried to move it");
  assert.ok(!t.logs.some((l) => l.includes("In Progress with no run")));

  // A verdict waiting in `pendingQa` keeps its QA ticket in place until it settles (D-058).
  const verdict = new FakeLinear();
  const pending = orphanFixture(verdict);
  pending.state.pendingQa = {
    [pending.qa.id]: {
      parentId: pending.parent.id,
      qaKey: pending.qa.key,
      reviews: [
        {
          partId: pending.part.id,
          partKey: pending.part.key,
          decision: "approve",
          failing: [],
          prNumber: 7,
          head: "sha7",
          event: "APPROVE",
          body: "Looks good.",
          done: false,
        },
      ],
      done: [],
    },
  };
  const gh = fakeGitHub();
  // The saved head is still the PR's head, so the retry tries the post and only the
  // network error keeps the record waiting (MET-233).
  gh.open(pending.part.key, 7);
  const down: GitHub = {
    ...gh.github,
    async postReview() {
      throw new Error("read ECONNRESET");
    },
  };
  const waitingStore = memoryStore(pending.state);
  const waiting = setup({
    linear: verdict,
    store: waitingStore,
    extra: { github: down },
  });

  await waiting.loop.tick();

  assert.equal(pending.qa.state, "In Progress", "the verdict is still waiting");
  assert.ok(waitingStore.state.pendingQa?.[pending.qa.id]);
  assert.ok(!waiting.logs.some((l) => l.includes("In Progress with no run")));
});

test("a part with a shipped record is not swept while the state repair cannot read its PR (MET-214)", async () => {
  const linear = new FakeLinear();
  const { part, qa, state } = orphanFixture(linear, { part: "In Progress", qa: "In Review" });
  state.shipped = {
    [part.id]: {
      key: part.key,
      branch: "met-orphan-the-part",
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T00:00:00.000Z",
    },
  };
  const gh = fakeGitHub();
  const github: GitHub = {
    ...gh.github,
    async findPrByHead() {
      throw new Error("fetch failed");
    },
  };
  const store = memoryStore(state);
  const t = setup({ linear, store, extra: { github } });

  await t.loop.tick();

  assert.equal(part.state, "In Progress", "the shipped record keeps it out of the sweep");
  assert.ok(store.state.shipped?.[part.id], "the record stays for the next state check");
  assert.equal(qa.state, "In Review");
  assert.ok(!t.logs.some((l) => l.includes("In Progress with no run")));
});

test("a failed orphan move is logged and retried on the next tick until it succeeds (MET-214)", async () => {
  const linear = new FakeLinear();
  const { qa, state } = orphanFixture(linear);
  const moveTo = linear.moveTo.bind(linear);
  let down = true;
  linear.moveTo = async (id, name) => {
    if (down && id === qa.id && name === "Ready") throw new Error("fetch failed");
    return moveTo(id, name);
  };
  const t = setup({ linear, store: memoryStore(state) });

  await t.loop.tick();

  assert.equal(qa.state, "In Progress");
  assert.ok(t.logs.includes(`could not move ${qa.key} to Ready: fetch failed`));
  assert.ok(!t.logs.some((l) => l.includes("In Progress with no run")));

  down = false;
  await t.loop.tick();

  assert.equal(qa.state, "Ready");
  const line = `${qa.key}: In Progress with no run, back to Ready`;
  assert.deepEqual(
    t.logs.filter((l) => l === line),
    [line],
    "logged once, when the move succeeds",
  );
});

test("a failed re-queue move is retried on a later tick and the part goes back to Ready (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const moveTo = linear.moveTo.bind(linear);
  let down = true;
  linear.moveTo = async (id, state) => {
    if (down && id === part.id && state === "Ready") {
      down = false;
      throw new LinearError("network", "Linear request failed: fetch failed");
    }
    return moveTo(id, state);
  };
  const t = setup({ linear });

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  (await nextRun(t.adapter)).finish("error", "the run stalled");
  await t.loop.idle();

  assert.equal(part.state, "In Progress", "the failed Ready move left it In Progress");
  assert.equal(
    t.memory.state.pendingRequeue?.[part.id]?.key,
    part.key,
    "the re-queue intent is saved",
  );
  assert.ok(t.logs.includes(`could not re-queue ${part.key}: Linear request failed: fetch failed`));

  // A blocker keeps dispatch off the part while the retry moves it, as a human would.
  const blocker = linear.add({ title: "Other work", state: "In Progress" });
  linear.relations.push({ blocker: blocker.id, blocked: part.id });
  await t.loop.tick();

  assert.equal(part.state, "Ready", "the same loop instance retried the move");
  assert.equal(t.memory.state.pendingRequeue, undefined, "the entry is cleared");
  const line = `${part.key}: re-queue retried, back to Ready`;
  assert.deepEqual(
    t.logs.filter((l) => l === line),
    [line],
    "one line, once",
  );
  assert.equal(
    t.linear.comments.filter((c) => c.key === part.key).length,
    1,
    "the retry posts no second comment",
  );
});

test("a successful re-queue saves the run's removal and its intent in one state (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const inner = memoryStore();
  const snapshots: LoopState[] = [];
  const store: LoopStore = {
    load: () => inner.load(),
    async save(next) {
      snapshots.push(structuredClone(next));
      return inner.save(next);
    },
  };
  const t = setup({ linear, store });

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  (await nextRun(t.adapter)).finish("error", "the run stalled");
  await t.loop.idle();

  assert.equal(part.state, "Ready");
  assert.deepEqual(inner.state.inFlight, [], "the run entry is gone");
  assert.equal(inner.state.pendingRequeue, undefined, "the intent is gone");

  // A save that keeps the run after clearing its intent would let startup re-queue take the
  // unconditional Ready path and overwrite a human move made before a restart.
  let intentSeen = false;
  for (const saved of snapshots) {
    const hasIntent = saved.pendingRequeue?.[part.id] !== undefined;
    if (hasIntent) intentSeen = true;
    const hasRun = saved.inFlight.some((e) => e.issueId === part.id);
    if (intentSeen && !hasIntent && hasRun) {
      assert.fail("a save kept the run after clearing its re-queue intent");
    }
  }
});

test("a split part left In Progress with no run goes back to Ready on a normal tick (MET-267)", async () => {
  const linear = new FakeLinear();
  const { part, state } = orphanFixture(linear, { part: "In Review", qa: "In Review" });
  const t = setup({ linear, store: memoryStore(state) });

  await t.loop.tick();
  assert.equal(part.state, "In Review", "nothing is moved on the first tick");

  // The part loses its run after the first tick, which used to leave it In Progress.
  const blocker = linear.add({ title: "Other work", state: "In Progress" });
  linear.relations.push({ blocker: blocker.id, blocked: part.id });
  part.state = "In Progress";
  await t.loop.tick();

  assert.equal(part.state, "Ready");
  const line = `${part.key}: In Progress with no run, back to Ready`;
  assert.deepEqual(
    t.logs.filter((l) => l === line),
    [line],
    "one line, once",
  );
});

test("a tick while a finish is blocked on the Ready write keeps the intent for a failed move (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const moveTo = linear.moveTo.bind(linear);
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let fail = true;
  linear.moveTo = async (id, state) => {
    if (id === part.id && state === "Ready") {
      entered();
      await gate;
      if (fail) throw new LinearError("network", "Linear request failed: fetch failed");
    }
    return moveTo(id, state);
  };
  const t = setup({ linear });

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  (await nextRun(t.adapter)).finish("error", "the run stalled");
  await held;

  // A tick lands while the finishing run still owns the intent.
  await t.loop.tick();
  assert.equal(part.state, "In Progress");
  assert.equal(t.memory.state.pendingRequeue?.[part.id]?.key, part.key, "the intent stays");

  release();
  await t.loop.idle();
  assert.equal(part.state, "In Progress", "the failed write left it In Progress");
  assert.equal(t.memory.state.pendingRequeue?.[part.id]?.key, part.key, "the intent still waits");

  // A human keeps the part out of dispatch while the retry moves it.
  const blocker = linear.add({ title: "Other work", state: "In Progress" });
  linear.relations.push({ blocker: blocker.id, blocked: part.id });
  fail = false;
  await t.loop.tick();

  assert.equal(part.state, "Ready", "a later tick moves it back");
  assert.equal(t.memory.state.pendingRequeue, undefined, "the entry is cleared");
});

test("a blocked Ready write that succeeds after a tick clears the entry without a throw (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const moveTo = linear.moveTo.bind(linear);
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  linear.moveTo = async (id, state) => {
    if (id === part.id && state === "Ready") {
      entered();
      await gate;
    }
    return moveTo(id, state);
  };
  const t = setup({ linear });

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  (await nextRun(t.adapter)).finish("error", "the run stalled");
  await held;

  await t.loop.tick();
  assert.equal(part.state, "In Progress", "the write is still blocked");

  release();
  await t.loop.idle();

  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.pendingRequeue, undefined, "the entry is cleared");
});

test("a startup re-queue with a saved intent reads Linear before writing Ready (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  // A human moved the part before the restart: the saved Ready intent must not undo that.
  part.state = "Needs input";
  const state = emptyLoopState();
  state.inFlight.push({
    issueId: part.id,
    issueKey: part.key,
    role: "backend",
    agent: "backend",
    worktree: "",
    branch: "",
    startedAt: "2026-11-28T00:00:00.000Z",
    pid: 1,
  });
  state.pendingRequeue = {
    [part.id]: { key: part.key, at: "2026-11-28T00:00:00.000Z" },
  };
  const store = memoryStore(state);
  const t = setup({ linear, store });

  await t.loop.tick();

  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === part.key && m.state === "Ready"),
    [],
    "the human move is not undone",
  );
  assert.equal(part.state, "Needs input");
  assert.deepEqual(store.state.inFlight, [], "the run is dropped");
  assert.equal(store.state.pendingRequeue, undefined, "the guarded retry clears the intent");
});

test("a re-queue intent whose save failed is saved before the retry writes Ready (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const inner = memoryStore();
  // The first two saves that carry the intent fail: the required save before the move and the
  // finish save after it. The retry then saves it again before it may write Ready.
  let intentSaves = 0;
  const store: LoopStore = {
    load: () => inner.load(),
    async save(next) {
      if (next.pendingRequeue !== undefined) {
        intentSaves += 1;
        if (intentSaves <= 2) throw new Error("disk full");
      }
      return inner.save(next);
    },
  };
  const t = setup({ linear, store });
  const moveTo = linear.moveTo.bind(linear);
  let persistedBeforeMove: boolean | undefined;
  linear.moveTo = async (id, state) => {
    if (id === part.id && state === "Ready") {
      // The intent must be durable before any Ready write (MET-267).
      persistedBeforeMove = inner.state.pendingRequeue?.[part.id] !== undefined;
    }
    return moveTo(id, state);
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  (await nextRun(t.adapter)).finish("error", "the run stalled");
  // finish's own save fails too, which leaves the chained `saving` promise rejected, so wait for
  // the two failed intent saves directly instead of calling idle().
  const deadline = Date.now() + 5_000;
  while ((t.loop.running().length > 0 || intentSaves < 2) && Date.now() < deadline) await settle();

  assert.equal(intentSaves, 2, "both saves of the first attempt failed");
  assert.equal(part.state, "In Progress", "no Ready write runs ahead of a save");
  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === part.key && m.state === "Ready"),
    [],
  );
  assert.equal(inner.state.pendingRequeue, undefined, "the failed save never persisted it");

  // The first tick after a save succeeds persists the intent, then writes Ready.
  const blocker = linear.add({ title: "Other work", state: "In Progress" });
  linear.relations.push({ blocker: blocker.id, blocked: part.id });
  await t.loop.tick();

  assert.equal(part.state, "Ready");
  assert.equal(persistedBeforeMove, true, "the retry saved the intent before writing Ready");
  assert.equal(inner.state.pendingRequeue, undefined);
});

test("a paused startup re-queue with a saved intent reads Linear before writing Ready (MET-267)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  // A human moved the part before the restart: the saved Ready intent must not undo that.
  part.state = "Needs input";
  const state = emptyLoopState();
  state.inFlight.push({
    issueId: part.id,
    issueKey: part.key,
    role: "backend",
    agent: "backend",
    worktree: "/wt/met-paused",
    branch: "met-paused",
    startedAt: "2026-11-29T00:00:00.000Z",
    pid: 1,
    pausedAt: "2026-11-29T00:00:01.000Z",
  });
  state.pendingRequeue = {
    [part.id]: { key: part.key, at: "2026-11-29T00:00:00.000Z" },
  };
  const store = memoryStore(state);
  const t = setup({ linear, store });

  await t.loop.tick();

  assert.deepEqual(
    t.linear.moves.filter((m) => m.key === part.key && m.state === "Ready"),
    [],
    "the paused path does not write Ready",
  );
  assert.equal(part.state, "Needs input");
  assert.deepEqual(store.state.inFlight, [], "the paused run is dropped");
  assert.equal(store.state.pendingRequeue, undefined, "the guarded retry clears the intent");
  assert.equal(
    store.state.interrupted?.[0]?.issueId,
    part.id,
    "the paused worktree is still kept for the next run",
  );
});

test("a tick does not delete a replacement intent created while it awaited a save (MET-267)", async () => {
  const linear = new FakeLinear();
  const moved = linear.add({ title: "Human-moved", state: "Needs input" });
  const first = onePart(linear);
  const second = onePart(linear);

  // The loop loads this state object and mutates it; save only gates one write.
  const live = emptyLoopState();
  let gateRelease: () => void = () => {};
  let saveEntered: () => void = () => {};
  let block: { predicate: (next: LoopState) => boolean; gate: Promise<void> } | undefined;
  const entered = new Promise<void>((resolve) => {
    saveEntered = resolve;
  });
  const store: LoopStore = {
    async load() {
      return live;
    },
    async save(next) {
      if (block?.predicate(next)) {
        const held = block;
        block = undefined;
        saveEntered();
        await held.gate;
      }
    },
  };

  const moveTo = linear.moveTo.bind(linear);
  let releaseFirst: () => void = () => {};
  let firstEntered: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstHeld = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  let secondFails = true;
  linear.moveTo = async (id, state) => {
    if (id === first.id && state === "Ready") {
      firstEntered();
      await firstGate;
    }
    if (id === second.id && state === "Ready" && secondFails) {
      throw new LinearError("network", "Linear request failed: fetch failed");
    }
    return moveTo(id, state);
  };

  const t = setup({ linear, store, config: backendRoster() });
  assert.deepEqual((await t.loop.tick()).dispatched.sort(), [first.key, second.key].sort());
  // Keep both parts out of dispatch after their Ready moves.
  for (const part of [first, second]) {
    const blocker = linear.add({ title: `Blocker ${part.key}`, state: "In Progress" });
    linear.relations.push({ blocker: blocker.id, blocked: part.id });
  }

  // A leftover intent, older than the finishing run's, so the retry drops it first.
  live.pendingRequeue = {
    [moved.id]: { key: moved.key, at: "2026-11-29T00:00:00.000Z" },
  };

  const firstRun = t.adapter.pending.find((run) => run.task.id.startsWith(`${first.key}-`));
  assert.ok(firstRun);
  firstRun.finish("error", "the run stalled");
  await firstHeld;

  // Block the tick's save once it has deleted the leftover entry: only the finishing run's
  // intent is left in the captured map.
  block = {
    predicate: (next) =>
      next.pendingRequeue !== undefined &&
      next.pendingRequeue[moved.id] === undefined &&
      next.pendingRequeue[first.id] !== undefined,
    gate: new Promise<void>((resolve) => {
      gateRelease = resolve;
    }),
  };
  const ticking = t.loop.tick();
  await entered;

  // The first finish lands its Ready move and clears the captured map.
  releaseFirst();
  const deadline = Date.now() + 5_000;
  while (live.pendingRequeue !== undefined && Date.now() < deadline) await settle();
  assert.equal(live.pendingRequeue, undefined, "the first map is cleared");

  // A second finish creates a replacement map while the tick still waits on its save.
  const secondRun = t.adapter.pending.find((run) => run.task.id.startsWith(`${second.key}-`));
  assert.ok(secondRun);
  secondRun.finish("error", "the run stalled");
  const intentFor = (id: string) => live.pendingRequeue?.[id];
  const secondDeadline = Date.now() + 5_000;
  while (intentFor(second.id) === undefined && Date.now() < secondDeadline) {
    await settle();
  }
  assert.equal(intentFor(second.id)?.key, second.key, "the replacement is created");

  gateRelease();
  await ticking;
  await t.loop.idle();

  assert.equal(
    intentFor(second.id)?.key,
    second.key,
    "the tick keeps the replacement map it does not own",
  );

  // A later tick finishes the saved intent.
  secondFails = false;
  await t.loop.tick();
  assert.equal(second.state, "Ready");
  assert.equal(live.pendingRequeue, undefined);
});

test("a run with no changes fails as no changes and does not go to In Review", async () => {
  const r = await shipRepo();
  const linear = new FakeLinear();
  const part = onePart(linear);
  const adapter = fakeAdapter({ id: "codex" });
  const t = setup({
    linear,
    adapter,
    config: codexConfig(),
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Nothing changed.");
  await t.loop.idle();

  assert.equal(part.state, "Ready");
  assert.ok(!t.linear.moves.some((m) => m.key === part.key && m.state === "In Review"));
  assert.equal(t.gh.createdPrs.length, 0);
  assert.match(t.linear.comments.at(-1)?.body ?? "", /no changes/);
  assert.equal(t.memory.state.attempts[part.id], 1);
});

test("a rejected push fails as push failed and does not go to In Review", async () => {
  const r = await shipRepo();
  const hook = join(r.remote, "hooks", "pre-receive");
  await mkdir(join(r.remote, "hooks"), { recursive: true });
  await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const linear = new FakeLinear();
  const part = onePart(linear);
  const adapter = fakeAdapter({ id: "codex" });
  const t = setup({
    linear,
    adapter,
    config: codexConfig(),
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });

  await t.loop.tick();
  const worktree = t.adapter.pending[0]?.cwd ?? "";
  await writeFile(join(worktree, "ship.ts"), "export const shipped = true;\n");
  t.adapter.pending[0]?.finish("ok", undefined, "Add it.");
  await t.loop.idle();

  assert.equal(part.state, "Ready");
  assert.equal(t.gh.createdPrs.length, 0);
  assert.match(t.linear.comments.at(-1)?.body ?? "", /push failed: /);
});

test("an open PR is pushed to and not created twice", async () => {
  const r = await shipRepo();
  const linear = new FakeLinear();
  const part = onePart(linear);
  const adapter = fakeAdapter({ id: "codex" });
  const t = setup({
    linear,
    adapter,
    config: codexConfig(),
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });
  const branch = `${part.key.toLowerCase()}-ship-the-run`;
  t.gh.open(part.key, 7, branch);

  await t.loop.tick();
  const worktree = t.adapter.pending[0]?.cwd ?? "";
  await writeFile(join(worktree, "ship.ts"), "export const shipped = true;\n");
  const localHead = git(worktree, "rev-parse", "HEAD");
  t.adapter.pending[0]?.finish("ok", undefined, "Add it.");
  await t.loop.idle();

  assert.equal(part.state, "In Review");
  assert.equal(t.gh.createdPrs.length, 0);
  assert.notEqual(remoteGit(r.remote, "rev-parse", branch), localHead);
});

test("a self-update waits for the ship step to finish", async () => {
  const f = fakeUpdater();
  let release: (result: ShipResult) => void = () => {};
  const held = new Promise<ShipResult>((resolve) => {
    release = resolve;
  });
  let enterShip: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    enterShip = resolve;
  });
  const ship: ShipRun = async () => {
    enterShip();
    return held;
  };
  const t = setup({ extra: { ...f.extra, ship } });
  await approved(t);

  const part = t.linear.add({
    title: "Ship the run",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  // Keep the approved PR from merging in the dispatch tick.
  t.gh.statuses[7] = { checks: [{ name: "CI / test", state: "pending", detail: "IN_PROGRESS" }] };
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);

  // A merge to the default branch now asks for an update while the part runs.
  f.u.target = { from: FROM, to: TO };
  t.gh.statuses[7] = { state: "MERGED" };
  await t.loop.tick();
  assert.equal(t.memory.state.selfUpdate?.state, "pending");
  assert.deepEqual(f.u.applied, [], "the part is in flight");

  t.adapter.pending.at(-1)?.finish("ok", undefined, "Add it.");
  await started; // the ship step is waiting on the push and the PR

  // A tick during the ship must not restart the daemon.
  await t.loop.tick();
  assert.deepEqual(f.u.applied, [], "the run is still shipping");
  assert.deepEqual(
    t.memory.state.inFlight.map((e) => e.issueKey),
    [part.key],
    "the run stays in flight until its work is recorded",
  );

  // The ship returns: the run is recorded, then the next tick is the safe point.
  release({ ok: true, committed: true, prUrl: "https://github.test/pr", created: true });
  await t.loop.idle();
  assert.equal(part.state, "In Review");
  assert.deepEqual(t.memory.state.inFlight, []);
  await t.loop.tick();
  assert.deepEqual(f.u.applied, [{ from: FROM, to: TO }]);
});

test("a synced file stays out of the daemon's commit", async () => {
  const r = await shipRepo();
  const linear = new FakeLinear();
  onePart(linear);
  const adapter = fakeAdapter({ id: "codex" });
  const t = setup({
    linear,
    adapter,
    config: codexConfig(),
    worktrees: r.worktrees,
    extra: { repoDir: r.repo, globalDir: r.globalDir, ship: shipPart },
  });

  await t.loop.tick();
  const worktree = t.adapter.pending[0]?.cwd ?? "";
  assert.ok(existsSync(join(worktree, "AGENTS.md")), "the sync wrote the generated file");
  await writeFile(join(worktree, "ship.ts"), "export const shipped = true;\n");
  t.adapter.pending[0]?.finish("ok", undefined, "Add it.");
  await t.loop.idle();

  const created = t.gh.createdPrs[0];
  assert.ok(created);
  const tree = remoteGit(r.remote, "ls-tree", "-r", "--name-only", created.head);
  assert.match(tree, /ship\.ts/);
  assert.doesNotMatch(tree, /AGENTS\.md/);
});

test("a part run ships with its Files list and logs an edit outside it, without failing (MET-289)", async () => {
  const shipped: ShipInput[] = [];
  const spy: ShipRun = async (input) => {
    shipped.push(input);
    return {
      ok: true,
      committed: true,
      prUrl: "https://github.test/pr",
      created: true,
      outOfScope: { files: ["biome.json"], unexplained: ["biome.json"] },
    };
  };
  const t = setup({ extra: { ship: spy } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Cap the queue",
    parentId: parent.id,
    description: `${partMarker("backend")}\n\n**Goal**\nCap it.\n\n**Files**\n- packages/daemon/src/a.ts\n\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  t.adapter.pending[0]?.finish("ok", undefined, "Capped it.");
  await t.loop.idle();

  assert.deepEqual(shipped[0]?.allowedFiles, ["packages/daemon/src/a.ts"]);
  assert.ok(
    t.logs.includes(
      `${part.key}: edited outside its Files list: biome.json (no reason for biome.json, flagged for review)`,
    ),
    t.logs.join("\n"),
  );
  assert.equal(part.state, "In Review", "the flag does not fail the run");
});

test("the loop keeps the last scope note per part and passes it to the next ship (MET-289)", async () => {
  const shipped: ShipInput[] = [];
  let clean = false;
  const spy: ShipRun = async (input) => {
    shipped.push(input);
    return {
      ok: true,
      committed: true,
      prUrl: "https://github.test/pr",
      created: shipped.length === 1,
      ...(clean ? {} : { outOfScope: { files: ["biome.json"], unexplained: ["biome.json"] } }),
    };
  };
  const t = setup({ extra: { ship: spy } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "Cap the queue",
    parentId: parent.id,
    description: `${partMarker("backend")}\n\n**Files**\n- packages/daemon/src/a.ts\n\n**Size**: S`,
  });
  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Capped it.");
  await t.loop.idle();
  assert.deepEqual(shipped[0]?.lastScopeNote, []);
  assert.deepEqual(t.memory.state.scopeNotes?.[part.id], ["biome.json"]);

  // A send-back runs the part again; its ship sees the noted set.
  part.state = "Ready";
  await t.loop.tick();
  t.adapter.pending.at(-1)?.finish("ok", undefined, "Fixed it.");
  await t.loop.idle();
  assert.deepEqual(shipped[1]?.lastScopeNote, ["biome.json"]);

  // A round that flags no files clears the entry.
  clean = true;
  part.state = "Ready";
  await t.loop.tick();
  t.adapter.pending.at(-1)?.finish("ok", undefined, "Done.");
  await t.loop.idle();
  assert.equal(t.memory.state.scopeNotes?.[part.id], undefined, "a clean round clears it");
});

test("a part's scope note drops with its session (MET-289)", async () => {
  const { linear, backend, state } = sendBackFixture();
  state.sessions = { [backend.id]: storedSession(backend) };
  state.scopeNotes = { [backend.id]: ["biome.json"] };
  const adapter = fakeAdapter({ canResume: true });
  const store = memoryStore(state);
  const t = setup({ linear, adapter, store });

  await t.loop.tick();
  assert.equal(t.adapter.runs().at(-1)?.resumeSessionId, "sess-a", "the run resumes");
  t.adapter.pending.at(-1)?.finish("error", "session not found");
  await t.loop.idle();

  assert.equal(store.state.sessions?.[backend.id], undefined, "the session is dropped");
  assert.equal(store.state.scopeNotes?.[backend.id], undefined, "the note drops with it");
  await t.loop.pause();
});

// --- builder evidence (D-066) ------------------------------------------------

const EVIDENCE_PART = (parentId: string) => ({
  title: "Cap the queue",
  parentId,
  description: `${partMarker("backend")}\n\n**Goal**\nCap it.\n\n**Done when**\n- [ ] Works\n- [ ] Has tests\n\n**Size**: S`,
});

function evidenceShip(missing: string[][]): { shipped: ShipInput[]; ship: ShipRun } {
  const shipped: ShipInput[] = [];
  const ship: ShipRun = async (input) => {
    shipped.push(input);
    return {
      ok: true,
      committed: true,
      prUrl: "https://github.test/o/r/pull/7",
      created: shipped.length === 1,
      evidence: { section: "1. Works: ok", missing: missing[shipped.length - 1] ?? [] },
    };
  };
  return { shipped, ship };
}

test("a PR body with no evidence for an item goes back to the builder once, before review (D-066)", async () => {
  const { shipped, ship } = evidenceShip([["Has tests"], []]);
  const t = setup({ extra: { ship } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add(EVIDENCE_PART(parent.id));

  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Capped it.");
  await t.loop.idle();

  assert.deepEqual(shipped[0]?.doneWhen, ["Works", "Has tests"], "the ship step checks the items");
  assert.equal(part.state, "Ready", "no review before the evidence fix");
  assert.deepEqual(t.memory.state.qaFeedback[part.id], {
    source: "evidence",
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["2. Has tests"],
    evidence: ["2. Has tests"],
  });
  assert.equal(
    t.memory.state.shipped?.[part.id]?.prUrl,
    "https://github.test/o/r/pull/7",
    "the shipped record stays, so a later review can still find the PR",
  );
  await t.loop.tick();
  assert.equal(part.state, "In Progress", "the state check keeps a Ready part with a fix due");
  assert.ok(
    t.logs.includes(`${part.key}: PR has no evidence for 1 Done-when item(s), back for one fix`),
    t.logs.join("\n"),
  );
  assert.ok(
    t.linear.comments.some((c) => c.key === part.key && c.body.includes("2. Has tests")),
    "the part comment names the item",
  );

  const fix = t.adapter.runs().at(-1);
  assert.match(fix?.prompt ?? "", /## Evidence missing/);
  assert.match(fix?.prompt ?? "", /- 2\. Has tests/);
  t.adapter.pending.at(-1)?.finish("ok", undefined, "Proved it.");
  await t.loop.idle();

  assert.equal(part.state, "In Review", "the fixed PR goes to review");
  assert.equal(t.memory.state.qaFeedback[part.id], undefined);
  assert.equal(t.memory.state.shipped?.[part.id]?.evidence, "1. Works: ok", "review reads it");
});

test("a report that still misses evidence after its one fix goes on to review (D-066)", async () => {
  const { ship } = evidenceShip([["Has tests"], ["Has tests"]]);
  const t = setup({ extra: { ship } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add(EVIDENCE_PART(parent.id));

  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Capped it.");
  await t.loop.idle();
  await t.loop.tick();
  t.adapter.pending.at(-1)?.finish("ok", undefined, "Still no proof.");
  await t.loop.idle();

  assert.equal(part.state, "In Review", "one fix only: the reviewer judges the gap");
  assert.ok(
    t.logs.includes(
      `${part.key}: evidence still misses 1 Done-when item(s) after one fix, on to review`,
    ),
    t.logs.join("\n"),
  );
});

test("the QA run gets the shipped part's Evidence section (D-067)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const fx = qaFixture(t);
  trackShippedPart(t, fx);
  const shipped = t.memory.state.shipped?.[fx.backend.id];
  assert.ok(shipped);
  shipped.evidence = "1. Works: `pnpm test` → ok";
  t.gh.open(fx.backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.qa.key]);
  const run = await nextRun(t.adapter);
  assert.match(run.task.prompt, /## Builder evidence\n1\. Works: `pnpm test` → ok/);
  run.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

test("a part moved before its evidence fix goes on to review; the loop never moves it back (D-069)", async () => {
  const { ship } = evidenceShip([["Has tests"]]);
  const t = setup({ extra: { ship } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add(EVIDENCE_PART(parent.id));
  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Capped it.");
  await t.loop.idle();
  assert.equal(part.state, "Ready");

  // Someone moves the part: a human, or Linear's GitHub automation. Neither is fought.
  part.state = "In Review";
  const moves = t.linear.moves.length;
  await t.loop.tick();
  assert.equal(part.state, "In Review");
  assert.deepEqual(
    t.linear.moves.slice(moves).filter((m) => m.key === part.key),
    [],
    "no move back to Ready",
  );
  assert.equal(t.memory.state.qaFeedback[part.id], undefined, "the fix is dropped");
  assert.ok(
    t.logs.includes(`${part.key}: moved to In Review before its evidence fix; on to review`),
    t.logs.join("\n"),
  );
  assert.equal(t.adapter.runs().length, 1, "no evidence fix run starts");
  await t.loop.pause();
});

test("a part moved to In Progress before its evidence fix goes to review, not back to Ready (D-069)", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({ ...EVIDENCE_PART(parent.id), state: "In Progress" });
  t.gh.open(part.key, 7);
  t.memory.state.shipped = {
    [part.id]: { key: part.key, branch: "b", prUrl: "https://github.test/o/r/pull/7", at: "t" },
  };
  t.memory.state.qaFeedback[part.id] = {
    source: "evidence",
    failing: ["2. Has tests"],
    evidence: ["2. Has tests"],
  };
  await t.loop.tick();
  assert.equal(t.memory.state.qaFeedback[part.id], undefined, "no stale evidence send-back");
  assert.notEqual(part.state, "Ready");
  assert.ok(
    t.logs.includes(`${part.key}: moved to In Progress before its evidence fix; on to review`),
    t.logs.join("\n"),
  );
  await t.loop.pause();
});

test("an evidence send-back after a review fix carries only the evidence items, not the shipped findings (D-069)", async () => {
  const { ship } = evidenceShip([["Has tests"]]);
  const t = setup({ extra: { ship } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add(EVIDENCE_PART(parent.id));
  const review = {
    source: "review" as const,
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["R1 (src/a.ts:1) Fix it."],
  };
  t.memory.state.qaFeedback[part.id] = review;
  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Fixed R1.");
  await t.loop.idle();

  // The run just shipped the fix for R1: only the missing evidence is new work.
  assert.deepEqual(t.memory.state.qaFeedback[part.id], {
    source: "evidence",
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["2. Has tests"],
    evidence: ["2. Has tests"],
  });
  assert.equal(part.state, "Ready");
});

test("QA, grill and plan runs never ship", async () => {
  const shipped: ShipInput[] = [];
  const spy: ShipRun = async (input) => {
    shipped.push(input);
    return { ok: true, committed: false, prUrl: "https://github.test/pr", created: false };
  };

  const splitAdapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const split = setup({ adapter: splitAdapter, extra: { ship: spy } });
  split.linear.add({ title: "Feature", labels: ["ui"], description: BODY("M") });
  await split.loop.tick();
  assert.deepEqual(shipped, [], "grill and plan runs do not ship");

  const qa = setup({ extra: { ship: spy } });
  const { backend, qa: qaIssue } = qaFixture(qa);
  qa.gh.open(backend.key, 7);
  assert.deepEqual((await qa.loop.tick()).dispatched, [qaIssue.key]);
  await settle();
  qa.adapter.pending[0]?.finish("ok", undefined, verdict(true, true));
  await qa.loop.idle();
  assert.deepEqual(shipped, [], "a QA run does not ship");
});

// --- token spend (D-040) ----------------------------------------------------

test("the default max_concurrent is 1", async () => {
  assert.equal(mergeLayers([]).limits.max_concurrent, 1);
  const t = setup({ config: mergeLayers([]) });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  for (const role of ["backend", "frontend"]) {
    t.linear.add({
      title: role,
      parentId: parent.id,
      description: `${partMarker(role)}\n**Size**: S`,
    });
  }
  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [t.linear.byKey("MET-101").key]);
  assert.equal(t.loop.running().length, 1);
});

test("a plan with no reason is rejected twice and goes to Needs input", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": planWithoutReason(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Big", labels: ["ui"], description: BODY("M") });

  const report = await t.loop.tick();

  assert.deepEqual(report.escalated, [parent.key]);
  assert.deepEqual(t.linear.children(parent), [], "no sub-issue");
  assert.equal(parent.state, "Needs input");
  const comment = t.linear.comments.find((c) => c.key === parent.key && /split/.test(c.body));
  assert.match(comment?.body ?? "", /- reason: expected a non-empty string/);
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.startsWith("plan-")).length,
    2,
    "the plan ran twice",
  );
  assert.equal(t.pings.length, 1);
});

test("a twice-rejected plan names the failing rule, its decision and the fix (MET-253)", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": JSON.stringify({
        parts: [
          {
            ...briefPart("backend", "S", "Docs", [1, 2, 3]),
            files: ["docs/LOOP.md"],
          },
        ],
        reason: "One docs part.",
      }),
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({
    title: "Docs",
    description: docsBody(["One", "Two", "Three", "Four"]),
  });

  await t.loop.tick();

  const comment =
    t.linear.comments.find((c) => c.key === parent.key && c.body.includes("rejected twice"))
      ?.body ?? "";
  assert.match(comment, /`uncovered_item` \(D-049\): cover every parent Done-when item in a part/);
  assert.equal(comment.match(/uncovered_item/g)?.length, 1, "the comment names the rule once");
  assert.match(
    t.pings[0] ?? "",
    /uncovered_item \(D-049\): cover every parent Done-when item in a part/,
  );
  assert.equal(parent.state, "Needs input");
  assert.equal(t.pings.length, 1);
});

test("a twice-rejected qa_mode plan cites D-053 (MET-253)", async () => {
  const adapter = fakeAdapter({
    plans: {
      "MET-100": JSON.stringify({
        parts: [
          {
            ...briefPart("frontend", "S", "UI", [1]),
            qa: "tests",
            files: ["packages/ui/app/src/x.tsx"],
          },
        ],
        reason: "One UI part.",
      }),
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "UI", description: BODY("S") });

  await t.loop.tick();

  const comment =
    t.linear.comments.find((c) => c.key === parent.key && c.body.includes("rejected twice"))
      ?.body ?? "";
  assert.match(comment, /`qa_mode` \(D-053\): /);
  assert.match(t.pings[0] ?? "", /qa_mode \(D-053\): /);
  assert.equal(parent.state, "Needs input");
});

test("a twice-rejected plan shows a saved or ignored normalized list and why (MET-253)", async () => {
  const filed = ["One", "Two", "Three", "Four", "Five"];
  const normalized = ["One and two", "Three", "Four and five"];
  const cases: Array<{
    name: string;
    proposed: string[];
    saved: boolean;
    why: RegExp;
  }> = [
    { name: "saved", proposed: normalized, saved: true, why: /Saved as a reversible/ },
    {
      name: "ignored",
      proposed: filed,
      saved: false,
      why: /Ignored \(it matches the filed list\)/,
    },
  ];
  for (const entry of cases) {
    const adapter = fakeAdapter({
      grillReply: JSON.stringify({
        calls: [],
        escalation: null,
        normalizedDoneWhen: entry.proposed,
      }),
      plans: {
        "MET-100": JSON.stringify({
          parts: [
            {
              ...briefPart("backend", "S", "Docs", [1, 2, 3]),
              files: ["docs/LOOP.md"],
              steps: [],
            },
          ],
          reason: "One docs part.",
        }),
      },
    });
    const t = setup({ adapter });
    const parent = t.linear.add({ title: "Docs", description: docsBody(filed) });

    await t.loop.tick();

    assert.equal(t.linear.descriptions.length, entry.saved ? 1 : 0, entry.name);
    const comment =
      t.linear.comments.find((c) => c.key === parent.key && c.body.includes("rejected twice"))
        ?.body ?? "";
    for (const item of entry.proposed) {
      assert.ok(comment.includes(`- [ ] ${item}`), `${entry.name}: ${item}`);
    }
    assert.match(comment, entry.why, entry.name);
    assert.equal(parent.state, "Needs input", entry.name);
  }
});

test("a twice-rejected plan shows a malformed normalized list, blanks and all (MET-253, R2)", async () => {
  const adapter = fakeAdapter({
    grillReply: JSON.stringify({
      calls: [],
      escalation: null,
      normalizedDoneWhen: ["One", ""],
    }),
    plans: {
      "MET-100": JSON.stringify({
        parts: [
          {
            ...briefPart("backend", "S", "Docs", [1]),
            files: ["docs/LOOP.md"],
            steps: [],
          },
        ],
        reason: "One docs part.",
      }),
    },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Docs", description: docsBody(["One"]) });

  await t.loop.tick();

  const comment =
    t.linear.comments.find((c) => c.key === parent.key && c.body.includes("rejected twice"))
      ?.body ?? "";
  assert.match(comment, /- \[ \] One/);
  assert.match(comment, /- \[ \] \(blank\)/);
  assert.match(comment, /Ignored \(normalizedDoneWhen\[1\]: expected a non-empty string\)/);
  assert.equal(parent.state, "Needs input");
});

test("part 2 waits while part 1 is In Review, and starts after part 1 is merged", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const first = t.linear.add({
    title: "First",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const second = t.linear.add({
    title: "Second",
    parentId: parent.id,
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  t.linear.relations.push({ blocker: first.id, blocked: second.id });

  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(second.state, "Ready");

  first.state = "Done";
  assert.deepEqual((await t.loop.tick()).dispatched, [second.key]);
  assert.equal(second.state, "In Progress");
});

test("an approved part with an unchanged head gets no second QA run; a new head runs QA once", async () => {
  const t = setup();
  const fx = qaFixture(t);
  const { parent, backend, qa } = fx;
  trackShippedPart(t, fx);
  t.gh.open(backend.key, 7);
  await t.loop.tick();
  await settle();
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id], {
    sha: "sha7",
    verdict: "approved",
  });

  // Keep the merge gate waiting so the part stays In Review.
  t.gh.statuses[7] = { checks: [{ name: "CI / test", state: "pending", detail: "IN_PROGRESS" }] };
  const qaRuns = () => t.adapter.runs().filter((r) => r.id.includes("-qa-")).length;
  assert.equal(qaRuns(), 1);
  await t.loop.tick();
  await t.loop.tick();
  assert.equal(qaRuns(), 1, "the approved head is not reviewed again");
  assert.equal(parent.state, "In Progress");

  // A new head gets QA exactly once, with no re-review (D-102).
  const pr = t.gh.prs[backend.key];
  assert.ok(pr);
  pr.headRefOid = "sha7-pushed-later";
  t.gh.statuses[7] = { headRefOid: "sha7-pushed-later", checks: [] };
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(qaRuns(), 2);
  assert.deepEqual(t.memory.state.reviewedHeads?.[backend.id], {
    sha: "sha7-pushed-later",
    verdict: "approved",
  });
  await t.loop.tick();
  assert.equal(qaRuns(), 2, "the new head is reviewed once");
});

test("a run's usage adds to the parent sum, logs a line and survives a reload", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  t.linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    "Done.",
    undefined,
    {
      input: 100,
      output: 20,
      cacheRead: 30,
      cacheWrite: 5,
    },
    4,
  );
  await t.loop.idle();

  assert.deepEqual(t.memory.state.usage?.[parent.id], { input: 100, cached: 35, output: 20 });
  assert.ok(
    t.logs.some((l) => l.includes("used 100 input, 35 cached, 20 output tokens in 4 turns")),
    t.logs.join("\n"),
  );

  const reloaded = parseLoopState(JSON.stringify(t.memory.state));
  assert.deepEqual(reloaded.usage?.[parent.id], { input: 100, cached: 35, output: 20 });
});

test("the run log line keeps its old form when the harness reports no turns", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  t.linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish("ok", undefined, "Done.");
  await t.loop.idle();

  const line = t.logs.find((l) => l.includes("used 0 input, 0 cached, 0 output tokens"));
  assert.ok(line, t.logs.join("\n"));
  assert.doesNotMatch(line ?? "", /turns/);
});

test("a run with unknown usage logs it and adds nothing to the parent sum", async () => {
  const t = setup();
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    "Done.",
    undefined,
    emptyTokenUsage(),
    8,
    undefined,
    undefined,
    true,
  );
  await t.loop.idle();

  assert.equal(t.memory.state.usage?.[parent.id], undefined, "unknown usage adds nothing");
  assert.ok(t.logs.includes(`${part.key}: backend usage unknown in 8 turns`), t.logs.join("\n"));
});

test("a Codex run with real usage logs it and grows the parent's weighted budget", async () => {
  const adapter = fakeAdapter({ id: "codex" });
  const t = setup({ adapter, config: BACKEND_ON_CODEX });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const part = t.linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    "Done.",
    undefined,
    { input: 11_591, output: 39, cacheRead: 27_904, cacheWrite: 0 },
    8,
  );
  await t.loop.idle();

  const sum = t.memory.state.usage?.[parent.id];
  assert.deepEqual(sum, { input: 11_591, cached: 27_904, output: 39 });
  assert.equal(weightedTokens(sum ?? { input: 0, cached: 0, output: 0 }, 0.1), 14_420);
  assert.ok(
    t.logs.includes(
      `${part.key}: backend used 11591 input, 27904 cached, 39 output tokens in 8 turns`,
    ),
    t.logs.join("\n"),
  );
});

test("at or over the token budget nothing starts and the parent goes to Needs input", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { token_budget: { S: 100, M: 100 } } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const store = memoryStore({
    ...emptyLoopState(),
    usage: { [parent.id]: { input: 100, cached: 0, output: 0 } },
  });
  const t = setup({ config, linear, store });

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, []);
  assert.equal(t.adapter.runs().length, 0, "no run starts");
  assert.equal(parent.state, "Needs input");
  assert.match(
    t.linear.comments.find((c) => c.key === parent.key)?.body ?? "",
    /used 100 of its 100 weighted tokens \(100 input \+ 0 cached × 0\.1 → 0 weighted \+ 0 output\)/,
  );
  assert.equal(t.pings.length, 1);
  assert.deepEqual(
    { ...store.state.usageBaseline?.[parent.id], at: "t" },
    { input: 100, cached: 0, output: 0, at: "t" },
  );

  // The parent is already Needs input: a later tick does not spam the human.
  await t.loop.tick();
  assert.equal(t.pings.length, 1);
});

test("a second budget escalation counts from its own point after the human moves it back", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { token_budget: { S: 100, M: 100 } } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = linear.add({
    title: "QA",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  const store = memoryStore({
    ...emptyLoopState(),
    usage: { [parent.id]: { input: 100, cached: 0, output: 0 } },
    // A parent the loop already split: a Ready move finishes its split without a grill.
    splits: {
      [parent.id]: { key: parent.key, parts: [part.id], qa: qa.id, at: "2026-11-20T10:00:00.000Z" },
    },
  });
  const t = setup({ config, linear, store });

  await t.loop.tick();
  assert.equal(parent.state, "Needs input");
  assert.deepEqual(
    { ...store.state.usageBaseline?.[parent.id], at: "t" },
    { input: 100, cached: 0, output: 0, at: "t" },
  );

  // A human moves it back, more rounds spend past the budget, and the daemon restarts.
  parent.state = "Ready";
  store.state.usage = { [parent.id]: { input: 210, cached: 0, output: 0 } };
  const t2 = setup({ config, linear, store });
  await t2.loop.tick();
  assert.equal(parent.state, "Needs input");
  assert.equal(t2.pings.length, 1);
  assert.match(
    t2.linear.comments.findLast((c) => c.key === parent.key)?.body ?? "",
    /used 110 of its 100 weighted tokens/,
  );
  // The baseline is the cumulative sum, so the count restarts from here.
  assert.deepEqual(
    { ...store.state.usageBaseline?.[parent.id], at: "t" },
    { input: 210, cached: 0, output: 0, at: "t" },
  );

  // A new Ready move starts a fresh count: the part runs instead of escalating again.
  parent.state = "Ready";
  const report = await t2.loop.tick();
  assert.deepEqual(report.dispatched, [part.key]);
  assert.equal(parent.state, "In Progress");
  assert.equal(t2.pings.length, 1);
});

test("the budget weighs cached tokens, so the parent escalates once at the weighted sum", async () => {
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
  const t = setup({ config, linear, store });

  await t.loop.tick();
  assert.equal(parent.state, "Needs input");
  assert.equal(t.adapter.runs().length, 0, "no run starts");
  assert.equal(t.pings.length, 1);
  const body = t.linear.comments.find((c) => c.key === parent.key)?.body ?? "";
  assert.match(body, /used 200 of its 200 weighted tokens/);
  assert.match(body, /50 input \+ 1000 cached × 0\.1 → 100 weighted \+ 50 output/);

  // A second tick does not escalate again.
  await t.loop.tick();
  assert.equal(t.pings.length, 1);
});

test("the MET-128 build, a rework, one QA round and grill plus plan stay under the M default", async () => {
  const { limits } = mergeLayers([]);
  // The recorded MET-128 run, on 2026-11-22.
  const build = { input: 186_944, output: 57_383, cacheRead: 12_257_280, cacheWrite: 0 };
  // A representative QA round: one PR diff plus a few file reads. The headroom below
  // (about 2.2M tokens) is what keeps this test about the small build, not this guess.
  const qa = { input: 300_000, output: 20_000, cacheRead: 150_000, cacheWrite: 0 };
  const buildSum = tokenSumOf(build);
  const qaSum = tokenSumOf(qa);
  // Raw input, cached and output of the grill and plan for the same ticket.
  const grillPlan = { input: 540_000, cached: 0, output: 0 };

  assert.equal(weightedTokens(buildSum, limits.cached_token_weight), 1_470_055);
  const total =
    weightedTokens(buildSum, limits.cached_token_weight) * 2 +
    weightedTokens(qaSum, limits.cached_token_weight) +
    weightedTokens(grillPlan, limits.cached_token_weight);
  assert.ok(total < tokenBudgetFor("M", limits), `${total} of ${limits.token_budget.M}`);
  // At the old full count, one build alone was over the M default.
  assert.ok(weightedTokens(buildSum, 1) > limits.token_budget.M);

  // A parent that already spent exactly that still starts its next part under the default.
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const raw = {
    input: build.input * 2 + qa.input + grillPlan.input,
    cached: buildSum.cached * 2 + qaSum.cached + grillPlan.cached,
    output: build.output * 2 + qa.output + grillPlan.output,
  };
  assert.equal(weightedTokens(raw, limits.cached_token_weight), total);
  const store = memoryStore({ ...emptyLoopState(), usage: { [parent.id]: raw } });
  const t = setup({ linear, store });

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  assert.equal(parent.state, "In Progress");
  assert.equal(t.adapter.runs().length, 1);
});

// --- MET-353, D-078: the live limit read drives the hold ------------------------

/** A Claude Code limit source the test answers; it counts its reads. */
function scriptedLimits(first: LimitRead) {
  let next = first;
  let reads = 0;
  const reader = createLimitReader({
    sources: {
      "claude-code": async () => {
        reads++;
        return next;
      },
    },
  });
  return {
    reader,
    reads: () => reads,
    answer(read: LimitRead) {
      next = read;
    },
  };
}

const ROOM: LimitRead = { windows: [{ usedPercent: 12, windowMinutes: 300 }] };
const FAILED: LimitRead = { reason: "claude /usage timed out after 5 s" };

test("a read after a limited run that shows room ends the hold at once (D-078)", async () => {
  const time = manualClock();
  const limits = scriptedLimits(ROOM);
  const holds: HoldEvent[] = [];
  const t = setup({
    extra: { clock: time.clock, limits: limits.reader, onHold: (e) => holds.push(e) },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "usage limit reached");
  await t.loop.idle();
  await settle();
  // The run started a backoff hold; the unthrottled read right after it ended it.
  assert.equal(limits.reads(), 1);
  assert.ok(t.logs.includes(limitRoomLine("claude-code")), t.logs.join("\n"));
  assert.ok(t.logs.includes("Claude Code limit has room again, hold ended"));
  assert.deepEqual(t.loop.snapshot().limits, []);
  assert.equal(t.loop.snapshot().failed, undefined);
  // The ended hold keeps its backoff for the next limit, and is saved to loop.json.
  assert.equal(t.memory.state.limits["claude-code"]?.endedAt, time.at(0));
  assert.deepEqual(
    holds.map((h) => h.kind),
    ["start", "end"],
  );
});

test("a read that shows the limit reached sets the hold to its reset time, no backoff (D-078)", async () => {
  const time = manualClock();
  const resetsAt = time.at(40 * MINUTE);
  const limits = scriptedLimits({
    windows: [
      { usedPercent: 100, windowMinutes: 300, resetsAt },
      { usedPercent: 30, windowMinutes: 10080, resetsAt: time.at(5 * 24 * 60 * MINUTE) },
    ],
  });
  const t = setup({ extra: { clock: time.clock, limits: limits.reader } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "usage limit reached");
  await t.loop.idle();
  await settle();
  assert.deepEqual(t.memory.state.limits["claude-code"], {
    until: resetsAt,
    since: time.at(0),
    backoffMs: 15 * MINUTE,
  });
  assert.deepEqual(t.loop.snapshot().limits, [
    { harness: "claude-code", until: resetsAt, backoff: false },
  ]);
  assert.ok(t.logs.includes(limitHoldLine("claude-code", resetsAt)), t.logs.join("\n"));
});

test("a failed read, or a reached window with no reset, keeps the D-034 backoff", async () => {
  for (const read of [FAILED, { windows: [{ usedPercent: 100, windowMinutes: 300 }] }]) {
    const time = manualClock();
    const limits = scriptedLimits(read);
    const t = setup({ extra: { clock: time.clock, limits: limits.reader } });
    const parent = t.linear.add({ title: "P", state: "In Progress" });
    part(t, parent.id, "backend", "A");
    await t.loop.tick();
    t.adapter.pending[0]?.finish("limited", "usage limit reached");
    await t.loop.idle();
    await settle();
    assert.equal(limits.reads(), 1);
    assert.deepEqual(t.memory.state.limits["claude-code"], {
      until: time.at(15 * MINUTE),
      since: time.at(0),
      backoffMs: 15 * MINUTE,
    });
    assert.ok(!t.logs.some((l) => /has room again/.test(l)));
  }
});

test("during a hold the loop reads at most once every 5 minutes, and never with no hold", async () => {
  const time = manualClock();
  const limits = scriptedLimits(FAILED);
  const t = setup({ extra: { clock: time.clock, limits: limits.reader } });
  // No hold: no read.
  await t.loop.tick();
  assert.equal(limits.reads(), 0);

  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "usage limit reached");
  await t.loop.idle();
  await settle();
  assert.equal(limits.reads(), 1, "the read right after the limited run");

  time.advance(4 * MINUTE);
  await t.loop.tick();
  assert.equal(limits.reads(), 1, "throttled: 4 minutes since the last read");
  time.advance(MINUTE);
  limits.answer(ROOM);
  await t.loop.tick();
  assert.equal(limits.reads(), 2, "5 minutes: the tick reads again");
  assert.ok(t.logs.includes(limitRoomLine("claude-code")));
  // The hold is over: the tick dispatches A again on Claude Code.
  assert.deepEqual(t.loop.snapshot().limits, []);
  for (const run of [...t.adapter.pending]) run.finish("ok");
  await t.loop.idle();
});

test("a second limited run within 5 minutes of a room read keeps its new hold (D-078)", async () => {
  const time = manualClock();
  const limits = scriptedLimits(ROOM);
  const t = setup({ extra: { clock: time.clock, limits: limits.reader } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "usage limit reached");
  await t.loop.idle();
  await settle();
  assert.deepEqual(t.loop.snapshot().limits, [], "the first read ended the hold");

  // The run goes again and is limited again. Its own read says room again, but the next
  // tick waits for the throttle, so the wasted runs stay one per 5 minutes.
  limits.answer(FAILED);
  time.advance(MINUTE);
  await t.loop.tick();
  t.adapter.pending.at(-1)?.finish("limited", "usage limit reached");
  await t.loop.idle();
  await settle();
  assert.equal(limits.reads(), 2);
  assert.equal(t.loop.snapshot().limits.length, 1, "the new hold stays");
  time.advance(3 * MINUTE);
  await t.loop.tick();
  assert.equal(limits.reads(), 2, "no read inside 5 minutes");
});

test("a read from Settings or the status check also ends a hold (D-078)", async () => {
  const time = manualClock();
  const limits = scriptedLimits(FAILED);
  const t = setup({ extra: { clock: time.clock, limits: limits.reader } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  part(t, parent.id, "backend", "A");
  await t.loop.tick();
  t.adapter.pending[0]?.finish("limited", "usage limit reached");
  await t.loop.idle();
  await settle();
  assert.equal(t.loop.snapshot().limits.length, 1);
  limits.answer(ROOM);
  await limits.reader.read("claude-code");
  assert.deepEqual(t.loop.snapshot().limits, []);
  assert.ok(t.logs.includes(limitRoomLine("claude-code")));
});

test("a limited run logs its raw limit message on one line, masked and cut to 300 (MET-353)", async () => {
  const time = manualClock();
  const t = setup({ extra: { clock: time.clock, env: { OPENAI_API_KEY: "sk-very-secret" } } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");
  await t.loop.tick();
  const raw = `You've hit your usage limit.\nkey sk-very-secret ${"x".repeat(400)}`;
  t.adapter.pending[0]?.finish(
    "limited",
    "usage limit reached",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "usage_limit",
    undefined,
    raw,
  );
  await t.loop.idle();
  const line = t.logs.find((l) => l.includes("limit message:"));
  assert.ok(line !== undefined, t.logs.join("\n"));
  const prefix = `${a.key}: Claude Code limit message: `;
  assert.ok(line.startsWith(`${prefix}You've hit your usage limit. key *** x`), line);
  assert.equal(line.length, prefix.length + LIMIT_MESSAGE_MAX);
  assert.ok(!line.includes("sk-very-secret"));
});

test("limitMessageLine joins lines with spaces and keeps a short message whole", () => {
  assert.equal(
    limitMessageLine("MET-1", "codex", "Rate limit\r\n  reached", {}),
    "MET-1: Codex limit message: Rate limit reached",
  );
});

test("a builder's no changes report parks the part without an attempt on each run", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const t = setup({
    linear,
    extra: {
      env: { TEST_TOKEN: "sample-secret-value" },
      ship: async () => ({ ok: false, error: "no changes" }),
    },
  });
  for (let run = 1; run <= 2; run++) {
    part.state = "Ready";
    await t.loop.tick();
    (await nextRun(t.adapter, run)).finish(
      "ok",
      undefined,
      `  NO CHANGES: Waiting for the pick. sample-secret-value ${"A".repeat(400)} end-marker`,
    );
    await t.loop.idle();
    assert.equal(part.state, "Needs input");
    assert.equal(t.memory.state.attempts[part.id], undefined);
    assert.equal(t.pings.length, run);
    assert.match(t.pings.at(-1) ?? "", /Waiting for the pick/);
    assert.equal(linear.comments.length, run);
    const comment = linear.comments.at(-1)?.body ?? "";
    const notice = t.pings.at(-1) ?? "";
    assert.match(comment, /Waiting for the pick\. \*\*\*/);
    assert.match(notice, /Waiting for the pick\. \*\*\*/);
    assert.doesNotMatch(comment + notice, /sample-secret-value|end-marker/);
    const log = t.logs.findLast((line) => line.includes("builder reports no changes")) ?? "";
    assert.equal(log.match(/no changes \((.*)\), Needs input/)?.[1]?.length, 300);
  }
  assert.equal(t.wt.removed.length, 2);
});

test("a no changes report cannot stop shipping work or excuse a blank reason", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  let shipped = false;
  const t = setup({
    linear,
    extra: {
      ship: async () =>
        shipped
          ? { ok: true, committed: true, created: true, prUrl: "https://github.test/o/r/pull/1" }
          : { ok: false, error: "no changes" },
    },
  });

  await t.loop.tick();
  (await nextRun(t.adapter)).finish("ok", undefined, "no changes: ");
  await t.loop.idle();
  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.attempts[part.id], 1);

  shipped = true;
  await t.loop.tick();
  (await nextRun(t.adapter, 2)).finish("ok", undefined, "no changes: A stale report.");
  await t.loop.idle();
  assert.equal(part.state, "In Review");
  assert.equal(t.memory.state.attempts[part.id], undefined);
  assert.deepEqual(t.pings, []);
});

// --- MET-387: start line with model and effort, and the per-issue model label ---------

const labelled = (t: ReturnType<typeof setup>, parentId: string, title: string, labels: string[]) =>
  t.linear.add({
    title,
    parentId,
    labels,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

test("the start line names the harness, model and effort the task passes, or default", async () => {
  const { t, claude, codex, parent } = fallbackSetup(backendRoster(BACKEND_WITH_FALLBACK));
  const a = labelled(t, parent.id, "A", ["model:codex/gpt-6.2-sol/high"]);
  const b = labelled(t, parent.id, "B", []);
  await t.loop.tick();
  assert.equal(codex.runs()[0]?.model, "gpt-6.2-sol");
  assert.equal(codex.runs()[0]?.effort, "high");
  assert.ok(
    t.logs.includes(`${a.key}: backend started on Codex, gpt-6.2-sol, high (S, 30 min)`),
    t.logs.join("\n"),
  );
  // The main agent sets a model but no effort: effort reads default.
  assert.equal(claude.runs()[0]?.effort, undefined);
  assert.ok(
    t.logs.includes(`${b.key}: backend started on Claude Code, opus, default (S, 30 min)`),
    t.logs.join("\n"),
  );
  codex.pending[0]?.finish("ok");
  claude.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("the start line reads default for a run with no model and no effort", async () => {
  const t = setup({});
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");
  await t.loop.tick();
  assert.ok(
    t.logs.includes(`${a.key}: backend started on Claude Code, default, default (S, 30 min)`),
    t.logs.join("\n"),
  );
  const run = t.loop.snapshot().runs[0];
  assert.equal(run?.model, undefined);
  assert.equal(run?.effort, undefined);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("a run in flight carries its model and effort in the snapshot", async () => {
  const { t, codex, parent } = fallbackSetup();
  labelled(t, parent.id, "A", ["model:codex/gpt-6.2-sol/high"]);
  await t.loop.tick();
  const run = t.loop.snapshot().runs[0];
  assert.equal(run?.harness, "codex");
  assert.equal(run?.model, "gpt-6.2-sol");
  assert.equal(run?.effort, "high");
  codex.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("a part label wins over the parent's label, and the parent's applies to a part with none", async () => {
  const { t, claude, codex } = fallbackSetup(backendRoster(BACKEND_WITH_FALLBACK));
  const parent = t.linear.add({
    title: "P2",
    state: "In Progress",
    labels: ["model:claude-code/sonnet/low"],
  });
  labelled(t, parent.id, "own", ["model:codex/gpt-x"]);
  labelled(t, parent.id, "inherits", []);
  await t.loop.tick();
  assert.equal(codex.runs()[0]?.model, "gpt-x");
  assert.equal(claude.runs()[0]?.model, "sonnet");
  assert.equal(claude.runs()[0]?.effort, "low");
  codex.pending[0]?.finish("ok");
  claude.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("an invalid or conflicting model label is logged once and the agent's config applies", async () => {
  const { t, claude, parent } = fallbackSetup(backendRoster(BACKEND_WITH_FALLBACK));
  const a = labelled(t, parent.id, "A", ["model:gemini/x"]);
  const b = labelled(t, parent.id, "B", ["model:codex/a", "model:claude-code/b"]);
  await t.loop.tick();
  await t.loop.tick();
  const ignored = t.logs.filter((l) => l.includes("model label"));
  assert.equal(ignored.length, 2, ignored.join("\n"));
  assert.ok(
    ignored.includes(`${a.key}: model label "model:gemini/x" ignored (unknown harness "gemini")`),
  );
  assert.ok(ignored.some((l) => l.startsWith(`${b.key}:`) && l.includes("conflicting")));
  assert.equal(claude.runs()[0]?.model, "opus");
  for (const p of claude.pending) p.finish("ok");
  await t.loop.idle();
});

test("a label reaches builder runs only: QA keeps its own agent", async () => {
  const { t, codex, parent } = fallbackSetup();
  labelled(t, parent.id, "A", ["model:codex/gpt-6.2-sol"]);
  await t.loop.tick();
  codex.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(codex.runs().length, 1);
});

test("after a label harness the fallback order still follows, on the step's own model", async () => {
  const { t, time, claude, codex, parent } = fallbackSetup();
  const a = labelled(t, parent.id, "A", ["model:codex/gpt-6.2-sol/high"]);
  await t.loop.tick();
  codex.pending[0]?.finish("limited", "usage limit reached", undefined, time.at(60 * MINUTE));
  await t.loop.idle();
  time.advance(5 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(claude.runs().length, 1);
  assert.notEqual(claude.runs()[0]?.model, "gpt-6.2-sol");
  assert.equal(claude.runs()[0]?.effort, undefined);
  claude.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("a send-back whose label changes the harness runs cold", async () => {
  const { linear, backend, state } = sendBackFixture();
  backend.labels = ["model:codex/gpt-6.2-sol"];
  state.sessions = { [backend.id]: storedSession(backend, "claude-code") };
  const claude = fakeAdapter({ canResume: true });
  const codex = fakeAdapter({ id: "codex", canResume: true });
  const t = setup({
    linear,
    adapter: claude,
    store: memoryStore(state),
    extra: { adapters: { "claude-code": claude.adapter, codex: codex.adapter } },
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key]);
  assert.equal(codex.runs().at(-1)?.resumeSessionId, undefined);
  assert.ok(t.logs.includes(`${backend.key}: cold run (session on Claude Code, run on Codex)`));
  await t.loop.pause();
});

test("refreshLimits gives the next budget check the new token budget without a restart (MET-395, D-040)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { token_budget: { S: 100, M: 100 } } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const store = memoryStore({
    ...emptyLoopState(),
    usage: { [parent.id]: { input: 100, cached: 0, output: 0 } },
  });
  const t = setup({ config, linear, store });
  assert.deepEqual((await t.loop.tick()).dispatched, [], "the old budget is spent");
  assert.equal(parent.state, "Needs input");

  await linear.moveTo(parent.id, "In Progress");
  t.loop.refreshLimits({ ...config.limits, token_budget: { S: 5000, M: 5000 } });
  assert.deepEqual((await t.loop.tick()).dispatched, [part.key], "the new budget applies");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
});

/** A repo, a global folder and a skill pack for the next-run test. */
async function teamSaveFixture() {
  const r = await shipRepo();
  await writeFile(join(r.repo, ".harnessd", "AGENTS.md"), "Repo rules.\n");
  await writeFile(join(r.globalDir, "AGENTS.md"), "Global rules.\n");
  for (const name of ["tdd", "codebase-design"]) {
    await mkdir(join(r.globalDir, "skills", name), { recursive: true });
    await writeFile(
      join(r.globalDir, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name}.\n---\nBody.\n`,
    );
  }
  await mkdir(join(r.globalDir, "agents"), { recursive: true });
  const front = "---\nharness: claude-code\n---\n";
  await writeFile(join(r.globalDir, "agents", "backend.md"), `${front}Global own v1.\n`);
  const bus = createEventBus({ instanceId: "test" });
  const routes = setupRoutes({
    repoDir: r.repo,
    globalDir: r.globalDir,
    env: {},
    bus,
    checks: async () => [],
    sync: async () => ({ changed: [], skipped: [], paths: [] }),
  }).routes;
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const route = routes.find((x) => x.method === method && x.path === path);
    assert.ok(route, path);
    return (await route.handler({ method, path, body } as ApiRequest)) as {
      agents: Array<{ name: string; role: string; harness: string; model: string }>;
      revision: string;
    };
  };
  /** Saves one backend change through the team route, as the member sheet does. */
  const save = async (layer: "repo" | "global", change: Record<string, unknown>) => {
    const read = await call("GET", "/api/team");
    const agents = read.agents.map(({ name, role, harness, model }) => ({
      name,
      role,
      harness,
      model,
      ...(name === "backend" ? change : {}),
    }));
    await call("POST", "/api/team", { agents, revision: read.revision, layer });
  };
  /** Dispatches one backend part on the saved config; returns what the fake Claude saw. */
  const run = async (n: number) => {
    const record = join(r.root, `record-${n}.json`);
    const adapter = createClaudeCodeAdapter({
      bin: join(import.meta.dirname, "../../test/fixtures/fake-claude.mjs"),
      env: { FAKE_CLAUDE_MODE: "ok", FAKE_CLAUDE_RECORD: record, FAKE_CLAUDE_INSPECT: "1" },
    });
    const linear = new FakeLinear();
    const part = onePart(linear);
    const config = await loadConfig({
      globalDir: r.globalDir,
      workspaceDir: join(r.repo, ".harnessd"),
    });
    const t = setup({
      linear,
      config,
      worktrees: r.worktrees,
      extra: { adapters: { "claude-code": adapter }, repoDir: r.repo, globalDir: r.globalDir },
    });
    assert.deepEqual((await t.loop.tick()).dispatched, [part.key], t.logs.join("\n"));
    await t.loop.idle();
    const seen = JSON.parse(await readFile(record, "utf8"));
    return {
      prompt: seen.argv[seen.argv.indexOf("-p") + 1] as string,
      skills: seen.inspect.skills as string[],
    };
  };
  return { ...r, front, save, run };
}

test("the next run uses the saved own instructions and the narrowed skills (MET-395)", async () => {
  const f = await teamSaveFixture();

  // Before any save: both skills, and the own block from the global agents/backend.md.
  const first = await f.run(1);
  assert.deepEqual(first.skills, ["codebase-design", "tdd"]);
  assert.ok(first.prompt.includes("Global own v1."));

  // A repo save: new own instructions and a narrowed skills list, through POST /api/team.
  await f.save("repo", { instructions: "Repo own v1.", skills: ["tdd"] });
  const second = await f.run(2);
  const at = (text: string) => second.prompt.indexOf(text);
  assert.ok(at("Global rules.") > 0, second.prompt);
  assert.ok(
    at("Global rules.") < at("Repo rules.") &&
      at("Repo rules.") < at("Global own v1.") &&
      at("Global own v1.") < at("Repo own v1."),
    "merge order: global AGENTS.md, repo AGENTS.md, own global, own repo",
  );
  assert.deepEqual(second.skills, ["tdd"], "the removed skill is withheld from the run");
  assert.ok(
    existsSync(join(f.globalDir, "skills", "codebase-design", "SKILL.md")),
    "the skill is turned off for the member, not deleted",
  );

  // The agents/<name>.md body save path: a global save rewrites the body only.
  await f.save("global", { instructions: "Global own v2." });
  assert.equal(
    await readFile(join(f.globalDir, "agents", "backend.md"), "utf8"),
    `${f.front}\nGlobal own v2.\n`,
  );
  assert.doesNotMatch(
    await readFile(join(f.globalDir, "config.toml"), "utf8").catch(() => ""),
    /instructions/,
  );
  const third = await f.run(3);
  assert.ok(third.prompt.includes("Global own v2.") && !third.prompt.includes("Global own v1."));
  assert.ok(third.prompt.includes("Repo own v1."), "the repo block stays");
  assert.deepEqual(third.skills, ["tdd"]);
});

// --- MET-399: the owner ends a hold, and a probe checks a harness with no limit read ----

/** The backend agent runs on OpenCode with Codex as its fallback. */
const BACKEND_ON_OPENCODE_WITH_FALLBACK = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 3 } },
    agents: {
      backend: {
        harness: "opencode",
        model: "opencode/main-model",
        fallback_harness: "codex",
        label: "backend",
        keyPrefix: "agents.backend",
      },
    },
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);

function openCodeHoldSetup(extra: Partial<Parameters<typeof setup>[0]> = {}) {
  const time = manualClock();
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const holds: HoldEvent[] = [];
  let changes = 0;
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE_WITH_FALLBACK,
    ...extra,
    extra: {
      clock: time.clock,
      adapters: { opencode: opencode.adapter, codex: codex.adapter },
      onHold: (e) => holds.push(e),
      onChange: () => {
        changes++;
      },
      ...extra.extra,
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  return { t, time, opencode, codex, parent, holds, changes: () => changes };
}

/** One backend part that runs on OpenCode and ends limited, with or without a reset time. */
async function limitedOnOpenCode(
  s: ReturnType<typeof openCodeHoldSetup>,
  resetAt?: string,
): Promise<FakeIssue> {
  const a = part(s.t, s.parent.id, "backend", "A");
  assert.deepEqual((await s.t.loop.tick()).dispatched, [a.key]);
  s.opencode.pending[0]?.finish("limited", "usage limit reached", undefined, resetAt);
  await s.t.loop.idle();
  assert.equal(a.state, "Ready");
  assert.equal(s.t.memory.state.harnessSwitch?.[a.id]?.reason, "hit its usage limit");
  return a;
}

test("an owner end releases the OpenCode hold and the next part runs on OpenCode, not on the fallback (MET-399)", async () => {
  const s = openCodeHoldSetup();
  const a = await limitedOnOpenCode(s, s.time.at(60 * MINUTE));
  assert.equal(s.t.loop.snapshot().limits.length, 1);

  const answer = await s.t.loop.endHold("opencode");
  assert.deepEqual(answer, {
    harness: "opencode",
    ended: true,
    hold: null,
    endedAt: s.time.at(0),
  });
  assert.deepEqual(s.t.loop.snapshot().limits, [], "the hold is gone before the call returns");
  assert.ok(s.t.logs.includes("OpenCode hold ended by the owner"), s.t.logs.join("\n"));
  assert.equal(
    s.t.memory.state.harnessSwitch?.[a.id],
    undefined,
    "the usage-limit switch is cleared",
  );
  assert.deepEqual(
    s.holds.map((h) => [h.kind, h.at]),
    [
      ["start", s.time.at(0)],
      ["end", s.time.at(0)],
    ],
  );

  s.time.advance(MINUTE);
  assert.deepEqual((await s.t.loop.tick()).dispatched, [a.key]);
  assert.equal(s.opencode.runs().length, 2, "the next run is on OpenCode");
  assert.equal(s.codex.runs().length, 0, "the fallback starts nothing");
  assert.equal(s.opencode.runs()[1]?.model, "opencode/main-model");
  s.opencode.pending.at(-1)?.finish("ok");
  await s.t.loop.idle();
});

test("an owner end on a harness with no hold is a no-op: no write, no log, no event (MET-399)", async () => {
  const s = openCodeHoldSetup();
  await s.t.loop.releaseExpiredHolds();
  const logs = s.t.logs.length;
  const changes = s.changes();
  const saved = JSON.stringify(s.t.memory.state);
  assert.deepEqual(await s.t.loop.endHold("opencode"), {
    harness: "opencode",
    ended: false,
    reason: "no_hold",
  });
  assert.equal(s.t.logs.length, logs);
  assert.equal(s.changes(), changes);
  assert.deepEqual(s.holds, []);
  assert.equal(JSON.stringify(s.t.memory.state), saved);
});

test("an owner end keeps the backoff, so the next limit doubles it and an ok run clears it (MET-399, D-034)", async () => {
  const s = openCodeHoldSetup();
  const a = await limitedOnOpenCode(s);
  assert.equal(s.t.memory.state.limits.opencode?.backoffMs, 15 * MINUTE);

  await s.t.loop.endHold("opencode");
  assert.deepEqual(s.t.memory.state.limits.opencode, {
    until: s.time.at(15 * MINUTE),
    since: s.time.at(0),
    backoffMs: 15 * MINUTE,
    endedAt: s.time.at(0),
  });
  assert.deepEqual(s.t.loop.snapshot().limits, []);

  s.time.advance(MINUTE);
  assert.deepEqual((await s.t.loop.tick()).dispatched, [a.key]);
  s.opencode.pending.at(-1)?.finish("limited", "usage limit reached");
  await s.t.loop.idle();
  assert.equal(s.t.memory.state.limits.opencode?.backoffMs, 30 * MINUTE, "the next limit doubles");
});

test("an owner end clears only the usage-limit switches from that harness (MET-399, D-048)", async () => {
  const at = "2026-11-20T17:00:00.000Z";
  const store = memoryStore();
  store.state.harnessSwitch = {
    timeout: { from: "opencode", reason: "timed out", at, tries: 1 },
    stall: { from: "opencode", reason: "stalled", at, tries: 1 },
    codexLimit: { from: "codex", reason: "hit its usage limit", at, tries: 1 },
  };
  const s = openCodeHoldSetup({ store });
  const a = part(s.t, s.parent.id, "backend", "A");
  await s.t.loop.tick();
  s.opencode.pending[0]?.finish(
    "limited",
    "usage limit reached",
    undefined,
    s.time.at(60 * MINUTE),
  );
  await s.t.loop.idle();
  assert.equal(store.state.harnessSwitch?.[a.id]?.reason, "hit its usage limit");

  await s.t.loop.endHold("opencode");
  assert.deepEqual(Object.keys(store.state.harnessSwitch ?? {}).sort(), [
    "codexLimit",
    "stall",
    "timeout",
  ]);
});

test("a limit read with room and an expired hold use the same release: the switch is cleared (MET-399)", async () => {
  const s = openCodeHoldSetup();
  const a = await limitedOnOpenCode(s, s.time.at(10 * MINUTE));
  s.time.advance(11 * MINUTE);
  await s.t.loop.releaseExpiredHolds();
  assert.ok(s.t.logs.includes(limitAvailableLine("opencode")));
  assert.equal(s.t.memory.state.harnessSwitch?.[a.id], undefined);
});

/** A held OpenCode with no limit-read source, ready for a probe. */
async function heldForProbe(resetAt?: string) {
  const s = openCodeHoldSetup();
  const a = await limitedOnOpenCode(s, resetAt ?? s.time.at(60 * MINUTE));
  return { ...s, a };
}

test("a probe on a held harness runs one read-only OpenCode run in an empty temp folder, and ok ends the hold (MET-399)", async () => {
  const s = await heldForProbe();
  const usageBefore = JSON.stringify(s.t.memory.state.usage ?? {});
  const attemptsBefore = JSON.stringify(s.t.memory.state.attempts);
  const probing = s.t.loop.probeHold("opencode");
  await settle();
  const run = s.opencode.pending.at(-1);
  assert.ok(run, "the probe started a run");
  assert.equal(run.task.prompt, "Reply with the single word ok.");
  assert.equal(run.task.budgetMs, 60_000);
  assert.equal(run.task.readOnly, true);
  assert.equal(run.task.resumeSessionId, undefined);
  assert.equal(run.task.model, "opencode/main-model", "the first opencode agent's model");
  assert.ok(existsSync(run.cwd), "the temp folder exists during the run");
  assert.notEqual(run.cwd, "/repo");
  run.finish("ok", undefined, "ok", undefined, {
    input: 10,
    output: 3,
    cacheRead: 2,
    cacheWrite: 0,
  });
  const outcome = await probing;
  assert.deepEqual(outcome, { kind: "ended", endedAt: s.time.at(0) });
  assert.equal(existsSync(run.cwd), false, "the temp folder is removed");
  assert.deepEqual(s.t.loop.snapshot().limits, []);
  assert.ok(s.t.logs.includes("OpenCode probe: used 10 input, 2 cached, 3 output tokens"));
  assert.ok(s.t.logs.includes("OpenCode probe passed, hold ended"), s.t.logs.join("\n"));
  assert.equal(s.t.memory.state.harnessSwitch?.[s.a.id], undefined);
  assert.equal(JSON.stringify(s.t.memory.state.usage ?? {}), usageBefore, "no parent usage");
  assert.equal(JSON.stringify(s.t.memory.state.attempts), attemptsBefore, "no attempt");
});

test("the probe model is [harnesses.opencode] model first (MET-399)", async () => {
  const config = {
    ...BACKEND_ON_OPENCODE_WITH_FALLBACK,
    harnesses: { opencode: { model: "opencode/harness-default" } },
  };
  const s = openCodeHoldSetup({ config });
  await limitedOnOpenCode(s, s.time.at(60 * MINUTE));
  const probing = s.t.loop.probeHold("opencode");
  await settle();
  assert.equal(s.opencode.pending.at(-1)?.task.model, "opencode/harness-default");
  s.opencode.pending.at(-1)?.finish("ok");
  await probing;
});

test("a limited probe moves the hold to its reset time, or keeps the end with no doubling (MET-399)", async () => {
  const s = await heldForProbe();
  const later = s.time.at(90 * MINUTE);
  let probing = s.t.loop.probeHold("opencode");
  await settle();
  s.opencode.pending.at(-1)?.finish("limited", "usage limit reached", undefined, later);
  assert.deepEqual(await probing, { kind: "held", until: later });
  assert.equal(s.t.memory.state.limits.opencode?.until, later);
  assert.ok(s.t.logs.includes(limitHoldLine("opencode", later)));

  const holdBefore = structuredClone(s.t.memory.state.limits.opencode);
  const lines = s.t.logs.length;
  probing = s.t.loop.probeHold("opencode");
  await settle();
  s.opencode.pending.at(-1)?.finish("limited", "usage limit reached");
  assert.deepEqual(await probing, { kind: "held", until: later });
  assert.deepEqual(s.t.memory.state.limits.opencode, holdBefore, "no extra doubling");
  assert.ok(s.t.logs.slice(lines).includes(limitHoldLine("opencode", later)));
  assert.equal(s.codex.runs().length, 0);
});

test("a probe that fails, times out or is not signed in leaves the hold as it is (MET-399)", async () => {
  for (const [status, error, reason, want] of [
    ["error", "model not found", undefined, "harness error"],
    ["timeout", "timed out after 60 s", undefined, "timeout"],
    ["error", "not signed in", "auth", "not signed in"],
    ["error", "usage limit reached", "usage_limit", "limit still reported"],
  ] as const) {
    const s = await heldForProbe();
    const hold = structuredClone(s.t.memory.state.limits.opencode);
    const probing = s.t.loop.probeHold("opencode");
    await settle();
    s.opencode.pending
      .at(-1)
      ?.finish(status, error, undefined, undefined, undefined, undefined, undefined, reason);
    const outcome = await probing;
    assert.deepEqual(outcome, { kind: "failed", reason: want });
    assert.deepEqual(s.t.memory.state.limits.opencode, hold);
    assert.equal(s.t.loop.snapshot().limits.length, 1);
  }
});

test("a probe failure never forwards provider text that can echo a secret (MET-399, R3)", async () => {
  const token = "sk-live-probe-9f3c2a";
  const s = await heldForProbe();
  const probing = s.t.loop.probeHold("opencode");
  await settle();
  s.opencode.pending.at(-1)?.finish("error", `401 invalid key ${token}`);
  const outcome = await probing;
  assert.deepEqual(outcome, { kind: "failed", reason: "harness error" });
  assert.doesNotMatch(JSON.stringify(outcome), new RegExp(token));

  // A provider that throws instead of answering is the same safe line.
  const thrown = await heldForProbe();
  const start = thrown.opencode.adapter.start;
  thrown.opencode.adapter.start = () => {
    throw new Error(`provider crashed with ${token}`);
  };
  try {
    assert.deepEqual(await thrown.t.loop.probeHold("opencode"), {
      kind: "failed",
      reason: "harness error",
    });
  } finally {
    thrown.opencode.adapter.start = start;
  }
});

test("a probe that returns after the owner ended its hold and a new limit hit keeps the new hold (MET-399, R1)", async () => {
  const s = openCodeHoldSetup({ config: backendRoster(BACKEND_ON_OPENCODE_WITH_FALLBACK) });
  const a = await limitedOnOpenCode(s, s.time.at(60 * MINUTE));
  const probing = s.t.loop.probeHold("opencode");
  await settle();
  const probeRun = s.opencode.pending.at(-1);
  assert.ok(probeRun, "the probe started");

  // The owner ends the hold the probe captured, then another run hits the limit.
  await s.t.loop.endHold("opencode");
  s.time.advance(MINUTE);
  const b = part(s.t, s.parent.id, "backend", "B");
  await s.t.loop.tick();
  const runs = s.opencode.pending.filter((run) => run !== probeRun);
  assert.ok(runs.length > 0, "the next part started");
  for (const run of runs) {
    run.finish("limited", "usage limit reached", undefined, s.time.at(120 * MINUTE));
  }
  await s.t.loop.idle();
  const newer = structuredClone(s.t.memory.state.limits.opencode);
  assert.equal(newer?.until, s.time.at(120 * MINUTE));
  assert.ok(!s.t.logs.includes("OpenCode probe passed, hold ended"));
  const holdsBefore = s.holds.length;

  // The old probe says ok: it must not end the newer hold.
  probeRun.finish("ok");
  assert.deepEqual(await probing, { kind: "not_held" });
  assert.deepEqual(s.t.memory.state.limits.opencode, newer);
  assert.equal(s.holds.length, holdsBefore, "the stale probe sends no end event");
  assert.equal(s.t.loop.snapshot().limits.length, 1);
  assert.ok(s.t.logs.includes("OpenCode hold ended by the owner"), s.t.logs.join("\n"));
  assert.equal(s.t.memory.state.harnessSwitch?.[a.id]?.reason, "hit its usage limit");
  assert.equal(s.t.memory.state.harnessSwitch?.[b.id]?.reason, "hit its usage limit");
});

test("the expiry sweep re-reads each hold after a save, so a new hold is not released (MET-399, R1)", async () => {
  const time = manualClock();
  const base = memoryStore();
  base.state.limits = {
    opencode: { until: time.at(-MINUTE), since: time.at(-10 * MINUTE) },
    codex: { until: time.at(-MINUTE), since: time.at(-10 * MINUTE) },
  };
  const load = base.load.bind(base);
  let live: LoopState | undefined;
  let replaced = false;
  const store: LoopStore = {
    async load() {
      // The loop keeps this exact object, so the save can model another path's state change.
      live = await load();
      return live;
    },
    async save(next) {
      await base.save(next);
      if (replaced) return;
      replaced = true;
      if (live === undefined) throw new Error("the loop did not load its state");
      // While the first release awaits its save, a limited run starts a new hold on Codex.
      live.limits.codex = { until: time.at(60 * MINUTE), since: time.at(0) };
    },
  };
  const s = openCodeHoldSetup({ store, extra: { clock: time.clock } });

  await s.t.loop.releaseExpiredHolds();

  assert.ok(!s.t.logs.includes(limitAvailableLine("codex")), "the new Codex hold was not released");
  assert.equal(s.t.logs.filter((line) => line === limitAvailableLine("opencode")).length, 1);
  assert.deepEqual(
    s.holds.filter((event) => event.harness === "codex"),
    [],
    "the stale snapshot sent no Codex end event",
  );
  assert.deepEqual(live?.limits.codex, {
    until: time.at(60 * MINUTE),
    since: time.at(0),
  });
});

test("a probe never runs on an unheld harness, and two probes share one run (MET-399)", async () => {
  const fresh = openCodeHoldSetup();
  const probes = (s: { opencode: { tasks: Task[] } }) =>
    s.opencode.tasks.filter((t) => t.id.startsWith("probe-")).length;
  assert.deepEqual(await fresh.t.loop.probeHold("opencode"), { kind: "not_held" });
  assert.equal(probes(fresh), 0);

  const s = await heldForProbe();
  const one = s.t.loop.probeHold("opencode");
  const two = s.t.loop.probeHold("opencode");
  await settle();
  assert.equal(probes(s), 1, "one run for two calls");
  s.opencode.pending.at(-1)?.finish("ok");
  assert.deepEqual(await one, await two);
});

// --- global run and Project slots, global holds (MET-405, D-092) ------------------------

test("a limited run in one Project's loop holds the harness for another Project (D-092)", async () => {
  const time = manualClock();
  const holds = createMemoryHoldStore();
  const one = setup({ extra: { clock: time.clock, holds } });
  const two = setup({ extra: { clock: time.clock, holds } });
  const p1 = one.linear.add({ title: "P", state: "In Progress" });
  const p2 = two.linear.add({ title: "P", state: "In Progress" });
  const a = part(one, p1.id, "backend", "A");
  const b = part(two, p2.id, "backend", "B");
  assert.deepEqual((await one.loop.tick()).dispatched, [a.key]);
  assert.deepEqual((await two.loop.tick()).dispatched, [b.key]);

  // Both runs hit the limit with no reset time: one hold, one backoff step, across Projects.
  one.adapter.pending[0]?.finish("limited", "usage limit reached");
  await settle();
  await settle();
  two.adapter.pending[0]?.finish("limited", "usage limit reached");
  await settle();
  await settle();
  const held = await holds.load();
  assert.deepEqual(held["claude-code"], {
    until: time.at(FIRST_BACKOFF_MS),
    since: time.at(0),
    backoffMs: FIRST_BACKOFF_MS,
  });
  assert.deepEqual(one.memory.state.limits, {}, "loop.json keeps no holds");
  assert.deepEqual(two.memory.state.limits, {}, "loop.json keeps no holds");
  assert.equal(two.memory.state.harnessSwitch?.[b.id]?.from, "claude-code");

  // A new part in the second Project waits for the hold the first one started.
  const c = part(two, p2.id, "backend", "C");
  assert.deepEqual((await two.loop.tick()).dispatched, []);
  assert.equal(c.state, "Ready");
  assert.deepEqual(
    two.loop.snapshot().limits.map((l) => l.harness),
    ["claude-code"],
  );

  // The first loop releases it; the second loop's usage-limit switch goes too.
  time.advance(FIRST_BACKOFF_MS);
  await one.loop.tick();
  await settle();
  assert.equal(two.memory.state.harnessSwitch?.[b.id], undefined);
  const after = (await holds.load())["claude-code"];
  assert.equal(after?.endedAt, time.at(0), "kept, marked ended, for its step");
  assert.ok((await two.loop.tick()).dispatched.length > 0);
  for (const t of [one, two]) {
    for (const run of [...t.adapter.pending]) run.finish("ok");
    await t.loop.idle();
  }
});

test("the first start moves loop.json holds into the global store (D-092)", async () => {
  const time = manualClock();
  const state = emptyLoopState();
  state.limits.codex = {
    until: time.at(30 * MINUTE),
    since: time.at(0),
    backoffMs: 60 * MINUTE,
  };
  state.limits["claude-code"] = { until: time.at(10 * MINUTE), since: time.at(0) };
  const holds = createMemoryHoldStore({
    codex: { until: time.at(90 * MINUTE), since: time.at(0), backoffMs: 15 * MINUTE },
  });
  const store = memoryStore(state);
  const t = setup({ store, extra: { clock: time.clock, holds } });
  await t.loop.tick();
  assert.deepEqual(await holds.load(), {
    codex: { until: time.at(90 * MINUTE), since: time.at(0), backoffMs: 60 * MINUTE },
    "claude-code": { until: time.at(10 * MINUTE), since: time.at(0) },
  });
  assert.deepEqual(store.state.limits, {}, "after the move, loop.json keeps no holds");
});

test("a loop starts no run while max_runs is full in the daemon (D-092)", async () => {
  const scheduler = createScheduler({ limits: () => ({ maxProjects: 2, maxRuns: 1 }) });
  const other = scheduler.project("other").acquire();
  assert.ok(other, "another Project takes the only run slot");
  const t = setup({ extra: { scheduler: scheduler.project("app") } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(a.state, "Ready");

  other.release();
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(scheduler.running(), 1, "the part run holds the slot");
  // max_concurrent is 3, but max_runs is 1: a second part waits.
  const b = part(t, parent.id, "backend", "B");
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(b.state, "Ready");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(scheduler.running(), 0, "the slot is free when the run ends");
});

test("a Project with no Project slot grills nothing and logs one wait line (D-092)", async () => {
  const scheduler = createScheduler({ limits: () => ({ maxProjects: 1, maxRuns: 4 }) });
  const other = scheduler.project("other");
  other.setBuilding("2026-11-01T00:00:00.000Z");
  const linear = new FakeLinear();
  const a = linear.add({ title: "A", labels: ["ui"], description: BODY("S") });
  const adapter = fakeAdapter({ plans: { [a.key]: plan(["backend", "S", "A API"]) } });
  const t = setup({ linear, adapter, extra: { scheduler: scheduler.project("app") } });
  for (let i = 0; i < 3; i++) await t.loop.tick();
  assert.deepEqual(grilled(t), [], "no grill while another Project builds");
  assert.equal(a.state, "Ready");
  assert.equal(t.logs.filter((l) => l === "app waits, other is building").length, 1);

  // The other Project finishes: the grill takes the free slot and the Project builds.
  other.setBuilding(undefined);
  await t.loop.tick();
  assert.deepEqual(grilled(t), [a.key]);
  assert.deepEqual(scheduler.holders(), ["app"]);
});

/** A part QA checks from its Verify commands alone, with no QA agent (D-053). */
const TESTS_ONLY_PART = [
  partMarker("backend"),
  "",
  "**Done when**",
  "- [ ] Works",
  "",
  "**Verify**",
  "- `pnpm test` → passes",
  "",
  "**QA**: tests",
  "",
  "**Size**: S",
].join("\n");

test("a tests-only QA round runs while max_runs is full: it takes no run slot (D-092)", async () => {
  const scheduler = createScheduler({ limits: () => ({ maxProjects: 2, maxRuns: 1 }) });
  const other = scheduler.project("other").acquire();
  assert.ok(other, "another Project takes the only run slot");
  const t = setup({ extra: { scheduler: scheduler.project("app") } });
  const { backend, qa } = qaFixture(t);
  backend.description = TESTS_ONLY_PART;
  t.gh.open(backend.key, 7);
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await t.loop.idle();
  assert.equal(t.adapter.runs().length, 0, "no QA agent ran");
  assert.equal(t.gh.reviews.length, 1, "the Verify commands judged the PR");
  assert.equal(scheduler.running(), 1, "only the other Project's run counts");
  other.release();
});

test("an agent QA keeps its run slot through a slow checkout, never above max_runs (D-092)", async () => {
  const scheduler = createScheduler({ limits: () => ({ maxProjects: 2, maxRuns: 1 }) });
  const wt = fakeWorktrees();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const t = setup({
    worktrees: {
      ...wt.worktrees,
      async checkout(input) {
        await wait;
        return wt.worktrees.checkout(input);
      },
    },
    extra: { scheduler: scheduler.project("app") },
  });
  const { backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  // No free slot: the agent QA round waits for a later tick.
  const held = scheduler.project("other").acquire();
  assert.ok(held);
  assert.deepEqual((await t.loop.tick()).dispatched, []);
  held.release();

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  // The tick is over and the checkout still runs: the round keeps its slot.
  assert.equal(scheduler.running(), 1);
  assert.equal(scheduler.project("other").acquire(), undefined, "max_runs stays full");
  release();
  const run = await nextRun(t.adapter);
  assert.equal(scheduler.running(), 1, "the QA agent start takes no second slot");
  run.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(scheduler.running(), 0, "the slot goes back when the round ends");
});

test("with max_concurrent 1 a tick that dispatches a builder starts no grill (D-092)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 1, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const scheduler = createScheduler({ limits: () => ({ maxProjects: 2, maxRuns: 4 }) });
  const linear = new FakeLinear();
  const next = linear.add({ title: "Next", labels: ["ui"], description: BODY("S") });
  const adapter = fakeAdapter({ plans: { [next.key]: plan(["backend", "S", "Next API"]) } });
  const t = setup({ config, linear, adapter, extra: { scheduler: scheduler.project("app") } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.deepEqual(grilled(t), [], "the builder holds the only max_concurrent slot");
  assert.equal(next.state, "Ready");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  await t.loop.tick();
  assert.deepEqual(grilled(t), [next.key], "the grill starts once the slot is free");
});

test("the loop imports every Project's loop.json holds before its first dispatch (D-092)", async () => {
  const time = manualClock();
  const dir = await mkdtemp(join(tmpdir(), "harnessd-legacy-holds-"));
  roots.push(dir);
  const write = async (name: string, hold: object) => {
    await mkdir(join(dir, "projects", name, "state"), { recursive: true });
    await writeFile(
      join(dir, "projects", name, "state", "loop.json"),
      JSON.stringify({ ...emptyLoopState(), limits: hold }),
    );
  };
  await write("app", {
    "claude-code": { until: time.at(30 * MINUTE), since: time.at(0), backoffMs: 60 * MINUTE },
  });
  await write("other", {
    "claude-code": { until: time.at(90 * MINUTE), since: time.at(0), backoffMs: 15 * MINUTE },
  });
  const holds = createMemoryHoldStore();
  // The first try fails, as a failed holds.json write would; the second one succeeds.
  let fail = true;
  const importHolds = async () => {
    if (fail) {
      fail = false;
      throw new Error("disk full");
    }
    await importLegacyHolds(holds, await legacyHoldFiles(dir));
  };
  // The daemon runs only the app Project's loop; its own loop.json holds nothing.
  const t = setup({ extra: { clock: time.clock, holds, importHolds } });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = part(t, parent.id, "backend", "A");

  assert.deepEqual((await t.loop.tick()).dispatched, [], "no dispatch before the import");
  assert.equal(t.adapter.runs().length, 0);
  assert.ok(
    t.logs.includes("could not import the loop.json holds, dispatching nothing: disk full"),
    t.logs.join("\n"),
  );

  time.advance(45 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [], "the other Project's hold is in force");
  assert.deepEqual((await holds.load())["claude-code"], {
    until: time.at(45 * MINUTE),
    since: time.at(-45 * MINUTE),
    backoffMs: 60 * MINUTE,
  });
  assert.equal(a.state, "Ready");
  assert.equal(t.adapter.runs().length, 0);

  time.advance(45 * MINUTE);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key], "the merged end has passed");
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("hold end waits for the legacy hold import and changes nothing while it fails (D-092)", async () => {
  const time = manualClock();
  const dir = await mkdtemp(join(tmpdir(), "harnessd-hold-end-import-"));
  roots.push(dir);
  const otherFile = join(dir, "projects", "other", "state", "loop.json");
  await mkdir(join(dir, "projects", "other", "state"), { recursive: true });
  await writeFile(
    otherFile,
    JSON.stringify({
      ...emptyLoopState(),
      limits: {
        "claude-code": { until: time.at(90 * MINUTE), since: time.at(0), backoffMs: 15 * MINUTE },
      },
    }),
  );
  // The app Project's own loop.json has an active hold of its own.
  const state = emptyLoopState();
  state.limits["claude-code"] = { until: time.at(30 * MINUTE), since: time.at(0) };
  const store = memoryStore(state);
  const holds = createFileHoldStore(dir);
  const events: HoldEvent[] = [];
  const t = setup({
    store,
    extra: {
      clock: time.clock,
      holds,
      importHolds: async () => importLegacyHolds(holds, await legacyHoldFiles(dir)),
      onHold: (event) => events.push(event),
    },
  });

  // The other Project's file cannot be read: the end fails and touches nothing.
  await chmod(otherFile, 0o000);
  try {
    await assert.rejects(t.loop.endHold("claude-code"), HoldImportPendingError);
    const probe = await t.loop.probeHold("claude-code");
    assert.equal(probe.kind, "failed");
    assert.deepEqual((await t.loop.tick()).dispatched, []);
  } finally {
    await chmod(otherFile, 0o644);
  }
  await assert.rejects(readFile(holdsPath(dir), "utf8"), { code: "ENOENT" }, "no holds.json");
  assert.deepEqual(store.state.limits, state.limits, "the app's own hold is not adopted");
  assert.equal(events.length, 0, "no hold is reported as ended");

  // The file reads again: the retry imports every hold, and the end succeeds.
  const answer = await t.loop.endHold("claude-code");
  assert.equal(answer.ended, true);
  assert.deepEqual(JSON.parse(await readFile(otherFile, "utf8")).limits, {});
  assert.deepEqual(store.state.limits, {});
  const kept = (await holds.load())["claude-code"];
  assert.equal(kept?.until, time.at(90 * MINUTE), "the other Project's later end came in");
  assert.equal(kept?.backoffMs, 15 * MINUTE);
  assert.ok(kept?.endedAt !== undefined, "kept for its backoff step, marked ended");
  assert.deepEqual(
    events.map((e) => e.kind),
    ["end"],
  );
});

// --- MET-423: one board read per tick, idle interval and the Linear budget ---

/** A fake Linear that counts the tick read and the board read, and its X-Complexity. */
class CountingLinear extends FakeLinear {
  tickRequests = 0;
  boardRequests = 0;
  otherReads = 0;
  complexity = 0;
  limitedUntil: string | undefined;
  #start = { requests: 0, complexity: 0 };

  override get readTick(): (() => Promise<TickIssue[]>) | undefined {
    const read = super.readTick;
    if (read === undefined) return undefined;
    return async () => {
      this.tickRequests += 1;
      this.complexity += 37;
      return read();
    };
  }

  async listBoard() {
    this.boardRequests += 1;
    return [...this.issues.values()].map((issue) => ({
      id: issue.id,
      key: issue.key,
      title: issue.title,
      state: issue.state,
      priority: issue.priority,
      labels: [...issue.labels],
      url: `https://linear.test/${issue.key}`,
      blockedBy: [],
      updatedAt: "2026-12-06T10:00:00.000Z",
    }));
  }

  limitState() {
    return this.limitedUntil === undefined ? undefined : { limitedUntil: this.limitedUntil };
  }

  beginTick() {
    this.#start = { requests: this.tickRequests + this.boardRequests, complexity: this.complexity };
  }

  endTick() {
    return {
      requests: this.tickRequests + this.boardRequests - this.#start.requests,
      complexity: this.complexity - this.#start.complexity,
    };
  }

  async getIssue(keyOrId: string) {
    this.otherReads += 1;
    return super.getIssue(keyOrId);
  }
  async listChildren(parentId: string) {
    this.otherReads += 1;
    return super.listChildren(parentId);
  }
  async listReady() {
    this.otherReads += 1;
    return super.listReady();
  }
}

/** A fake Linear whose tick counts a request, runs the pass, then fails it. */
class FailingTickLinear extends CountingLinear {
  readonly failure = new Error("tick failed after a request");
  lastCounts = { requests: 0, complexity: 0 };

  async runTick<T>(
    fn: () => Promise<T>,
  ): Promise<{ value: T; requests: number; complexity: number }> {
    const before = {
      requests: this.tickRequests + this.boardRequests,
      complexity: this.complexity,
    };
    this.tickRequests += 1;
    this.complexity += 37;
    try {
      await fn();
      throw this.failure;
    } finally {
      this.lastCounts = {
        requests: this.tickRequests + this.boardRequests - before.requests,
        complexity: this.complexity - before.complexity,
      };
    }
  }

  override endTick() {
    return this.lastCounts;
  }
}

function idleSetup(
  parents: number,
  options: { linear?: CountingLinear; linearMetrics?: LinearTickRecorder } = {},
) {
  const linear = options.linear ?? new CountingLinear();
  for (let i = 0; i < parents; i += 1) {
    linear.add({ title: `Waiting ${i}`, state: "Needs input", description: BODY("S") });
  }
  let now = Date.parse("2026-12-06T10:00:00.000Z");
  const clock = {
    now: () => new Date(now),
    setInterval: () => 0,
    clearInterval: () => {},
  };
  const linearMetrics = options.linearMetrics ?? createLinearTickMetrics();
  const board = createBoardSource({
    read: () => linear.listBoard(),
    loop: (): LoopSnapshot => ({
      lastPollAt: null,
      runs: [],
      blocked: [],
      limits: [],
      usage: {},
    }),
    now: () => new Date(now),
  });
  const t = setup({
    linear,
    extra: {
      clock,
      project: "alpha",
      linearMetrics,
      board,
      studioBoard: () => board.read(),
    },
  });
  return {
    ...t,
    linear,
    clock,
    board,
    linearMetrics,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("two idle hours stay under 20% of the Linear budget, at most 2 requests per idle tick", async () => {
  const t = idleSetup(1);
  // One connected stream client polls the board every 15 s; 120 s between idle ticks.
  for (let tick = 0; tick < 60; tick += 1) {
    const report = await t.loop.tick();
    assert.equal(report.dispatched.length, 0, "an idle tick dispatches nothing");
    for (let poll = 0; poll < 8; poll += 1) {
      t.advance(15_000);
      await t.board.read();
    }
  }
  const total = t.linear.tickRequests + t.linear.boardRequests + t.linear.otherReads;
  const perHour = total / 2;
  assert.ok(perHour < 1000, `one idle hour made ${perHour} requests, over 20% of 5,000`);
  assert.ok(
    t.linear.tickRequests / 60 <= 2,
    `an idle tick made ${t.linear.tickRequests / 60} loop requests`,
  );
  assert.equal(t.linear.otherReads, 0, "every step read the tick read");

  const view = t.linearMetrics.view("alpha");
  assert.equal(view.lastTick?.interval, "idle");
  assert.equal(view.lastTick?.requests, 1);
  assert.equal(view.lastTick?.complexity, 37);
  assert.ok(
    t.logs.some((line) => line.includes("alpha: Linear 1 requests, 37 complexity")),
    "each tick logs its Linear use",
  );
});

test("a failed tick records its metric and request line, then rejects with the same error", async () => {
  const inner = createLinearTickMetrics();
  const records: LinearTickMetric[] = [];
  const recorder: LinearTickRecorder = {
    record(metric) {
      records.push(metric);
      inner.record(metric);
    },
    view: (project, state, now) => inner.view(project, state, now),
  };
  const linear = new FailingTickLinear();
  const t = idleSetup(1, { linear, linearMetrics: recorder });

  await assert.rejects(
    t.loop.tick(),
    (error) => error === linear.failure,
    "the tick rejects with the pass's own error",
  );
  assert.ok(linear.lastCounts.requests >= 1, "the failed tick made at least one request");
  assert.equal(records.length, 1, "the failed tick records exactly one metric");
  assert.deepEqual(records[0], {
    project: "alpha",
    requests: linear.lastCounts.requests,
    complexity: linear.lastCounts.complexity,
    interval: "idle",
    at: "2026-12-06T10:00:00.000Z",
  });
  assert.ok(
    t.logs.some((line) =>
      line.includes(
        `alpha: Linear ${linear.lastCounts.requests} requests, ${linear.lastCounts.complexity} complexity`,
      ),
    ),
    "the failed tick logs its Linear use",
  );
});

test("idle requests per tick do not grow with the number of in-flight parents", async () => {
  const counts: number[] = [];
  for (const parents of [1, 20]) {
    const t = idleSetup(parents);
    await t.loop.tick();
    counts.push(t.linear.tickRequests);
  }
  assert.deepEqual(counts, [1, 1]);
});

test("a closed Linear gate skips every Linear step, logs the end, and resumes after the reset", async () => {
  const t = idleSetup(0);
  t.linear.add({ title: "Ready work", description: BODY("S") });
  const until = new Date(Date.parse("2026-12-06T11:00:00.000Z")).toISOString();
  t.linear.limitedUntil = until;

  const limited = await t.loop.tick();
  assert.deepEqual(limited.dispatched, [], "no dispatch while limited");
  assert.deepEqual(limited.split, [], "no grill or plan while limited");
  assert.equal(t.adapter.tasks.length, 0);
  assert.equal(t.linear.tickRequests, 0, "no board read while limited");
  assert.ok(
    t.logs.some((line) => line.includes("Linear limited until")),
    "the limit starts with one line",
  );

  t.linear.limitedUntil = undefined;
  const resumed = await t.loop.tick();
  assert.equal(resumed.paused, false);
  assert.ok(t.adapter.tasks.length > 0, "the grill starts again after the reset");
  assert.ok(t.logs.some((line) => line.includes("Linear limit over, resuming")));
});

test("canceled parts missing from the tick read fall back to a direct child read and regrill (R3)", async () => {
  const t = idleSetup(0);
  const parent = t.linear.add({ title: "Reopened", state: "Ready", description: BODY("S") });
  const part = t.linear.add({
    title: "Old part",
    parentId: parent.id,
    state: "Canceled",
    description: partMarker("backend"),
  });
  const qa = t.linear.add({
    title: "Old QA",
    parentId: parent.id,
    state: "Canceled",
    description: partMarker("qa"),
  });
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: qa.id,
      at: "2026-12-06T09:00:00.000Z",
    },
  };

  const report = await t.loop.tick();
  assert.ok(
    grilled(t).includes(parent.key),
    "the parent is grilled in this one tick, not stuck on a stale read",
  );
  assert.equal(t.memory.state.splits[parent.id], undefined, "the old split record is gone");
  assert.equal(
    t.logs.some((line) => line.includes("Linear read is stale")),
    false,
    "a canceled child does not look like a stale read",
  );
  assert.equal(report.paused, false);
});

// MET-434: the fake builds the tick read the daemon builds, so this suite would have caught
// MET-433: a QA sub-issue the part blocks through a relation must stay in readyContaining.
test("a QA sub-issue blocked by an approved In Review part starts its QA round (MET-434)", async () => {
  const t = setup();
  const fx = qaFixture(t);
  trackShippedPart(t, fx);
  t.gh.open(fx.backend.key, 7);

  const report = await t.loop.tick();

  assert.ok(t.linear.tickReads > 0, "the tick read ran");
  assert.deepEqual(report.dispatched, [fx.qa.key], "the QA round starts");
  assert.equal(fx.qa.state, "In Progress", "the QA issue moves on");
  assert.equal(fx.backend.state, "In Review", "the approved part stays In Review");
});

// MET-469 R3: on a source with no tick read, the interrupted split repair reads the children
// again immediately before it runs, so a child canceled by an earlier parent's grill mid-tick
// is not reused from the read taken before the Ready queue ran.
test("an interrupted split on a source without a tick read does not reuse a child canceled mid-tick (MET-469 R3)", async () => {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3, max_parents: 2 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  let laterPart: FakeIssue | undefined;
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "Earlier API"]) },
    onStart: (task) => {
      if (task.id.startsWith("grill-MET-100") && laterPart !== undefined) {
        laterPart.state = "Canceled";
      }
    },
  });
  const linear = new FakeLinear();
  // No shared tick read: the source behaves like the markdown source for this path (D-096).
  linear.tickReadOff = true;
  const t = setup({ adapter, linear, config });
  t.linear.add({ title: "Earlier", labels: ["ui"], description: BODY("S") });
  const later = t.linear.add({ title: "Later", labels: ["ui"], description: BODY("M") });
  const kept = t.linear.add({
    title: "API",
    parentId: later.id,
    state: "In Progress",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  laterPart = t.linear.add({
    title: "UI",
    parentId: later.id,
    state: "In Progress",
    description: `${partMarker("frontend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: Later",
    parentId: later.id,
    description: partMarker("qa"),
  });
  t.memory.state.splits = {
    [later.id]: {
      key: later.key,
      parts: [kept.id, laterPart.id],
      qa: qa.id,
      at: "2026-12-06T09:00:00.000Z",
    },
  };

  const report = await t.loop.tick();

  assert.equal(laterPart.state, "Canceled", "the earlier parent's grill canceled the child");
  assert.ok(report.split.includes(later.key), "the interrupted split is repaired this tick");
  const record = t.memory.state.splits?.[later.id];
  assert.ok(record, "the repaired split is recorded");
  assert.deepEqual(record.parts, [kept.id], "the canceled child is not reused");
  assert.equal(kept.state, "In Progress", "the live recorded part is reused");
});

// --- MET-440: the Needs input record ---------------------------------------------------

test("plan rejected twice records why, and the tick read clears it once the issue leaves Needs input (MET-440)", async () => {
  const linear = new CountingLinear();
  const t = setup({ linear });
  const issue = linear.add({ title: "Board API", labels: ["infra"], description: BODY("S") });
  const waiting = linear.add({
    title: "Owner decides",
    state: "Needs input",
    description: BODY("S"),
  });

  await t.loop.tick();

  assert.equal(issue.state, "Needs input");
  const records = (await t.memory.load()).needsInput ?? {};
  const record = records[issue.id];
  assert.match(record?.reason ?? "", /^Plan rejected twice: /);
  assert.doesNotMatch(record?.reason ?? "", /\n/, "one line");
  assert.ok((record?.reason.length ?? 0) <= 300, "cut to 300 characters");
  assert.equal(record?.next, "Edit the ticket's Done when or brief, then move it to Ready.");
  assert.ok(!Number.isNaN(Date.parse(record?.at ?? "")), "an ISO time");
  assert.equal(records[waiting.id], undefined, "a human move records nothing");

  // The owner moves it on: the next tick read shows another state and drops the record.
  issue.state = "Backlog";
  await t.loop.tick();
  assert.equal((await t.memory.load()).needsInput?.[issue.id], undefined);
});

test("a token budget escalation records the count and the fresh-count next step (MET-440)", () => {
  // The record's text comes from the escalation's reason and summary.
  const state: Pick<LoopState, "needsInput"> = {};
  recordNeedsInput(
    state,
    "id-1",
    {
      reason: `${upperFirst("token budget")}: 6200000 of 6000000 weighted tokens`,
      next: NEXT_STEP.tokenBudget,
    },
    new Date("2026-12-06T10:00:00.000Z"),
    { GH_TOKEN: "ghp_secretvalue123" },
  );
  assert.deepEqual(state.needsInput?.["id-1"], {
    reason: "Token budget: 6200000 of 6000000 weighted tokens",
    next: "Move it to Ready to continue with a fresh count.",
    at: "2026-12-06T10:00:00.000Z",
  });
  recordNeedsInput(
    state,
    "id-1",
    { reason: `run failed:\n token ghp_secretvalue123 ${"x".repeat(400)}`, next: "n" },
    new Date("2026-12-06T11:00:00.000Z"),
    { GH_TOKEN: "ghp_secretvalue123" },
  );
  const replaced = state.needsInput?.["id-1"];
  assert.equal(replaced?.at, "2026-12-06T11:00:00.000Z", "a new move replaces the record");
  assert.doesNotMatch(replaced?.reason ?? "", /ghp_secretvalue123|\n/);
  assert.equal(replaced?.reason.length, 300);
});

test("a board read older than a record never clears it (MET-440)", () => {
  const state: Pick<LoopState, "needsInput"> = {
    needsInput: { a: { reason: "r", next: "n", at: "2026-12-06T10:00:05.000Z" } },
  };
  assert.equal(
    clearNeedsInput(state, [{ id: "a", state: "Ready" }], "2026-12-06T10:00:00.000Z"),
    false,
  );
  assert.ok(state.needsInput?.a, "a cached board from before the move keeps the record");
  assert.equal(
    clearNeedsInput(state, [{ id: "a", state: "Ready" }], "2026-12-06T10:00:09.000Z"),
    true,
  );
  assert.equal(state.needsInput, undefined);
});

test("the QA parent reason keeps the QA key when the text is cut (MET-440 R3)", () => {
  const state: Pick<LoopState, "needsInput"> = {};
  recordNeedsInput(
    state,
    "p",
    { reason: qaParentReason("MET-9", "x".repeat(500)), next: NEXT_STEP.qa("MET-9", "MET-8") },
    new Date("2026-12-06T10:00:00.000Z"),
  );
  assert.ok(state.needsInput?.p?.reason.startsWith("QA MET-9 needs input: "));
  assert.equal(state.needsInput?.p?.reason.length, 300);
  assert.equal(
    state.needsInput?.p?.next,
    "Fix or answer, then move MET-9 to Ready and MET-8 to In Progress.",
  );
});

// --- workflow versions (MET-1078) -----------------------------------------

function testWorkflow(
  initial: { version: number; stages: readonly WorkflowStage[] },
  ...more: Array<{ version: number; stages: readonly WorkflowStage[] }>
) {
  const versions = new Map<number, WorkflowVersion>();
  if (initial.version !== 1) {
    versions.set(1, {
      version: 1,
      at: "1970-01-01T00:00:00.000Z",
      by: "harnessd",
      basedOn: 0,
      stages: DEFAULT_WORKFLOW.map((stage) => ({ ...stage })),
    });
  }
  for (const entry of [initial, ...more]) {
    versions.set(entry.version, {
      version: entry.version,
      at: "2026-12-15T10:00:00.000Z",
      by: "harnessd",
      basedOn: entry.version - 1,
      stages: entry.stages.map((stage) => ({ ...stage })),
    });
  }
  let current = initial.version;
  const clone = (version: WorkflowVersion): WorkflowVersion => ({
    ...version,
    stages: version.stages.map((stage) => ({ ...stage })),
  });
  const of = (version: number): WorkflowVersion => {
    const found = versions.get(version);
    assert.ok(found, `no workflow version ${version}`);
    return found;
  };
  const store: WorkflowStore = {
    file: "/repo/.harnessd/state/workflow.json",
    async current() {
      return clone(of(current));
    },
    async getCurrent() {
      return clone(of(current));
    },
    async getVersion(version) {
      const found = versions.get(version);
      return found === undefined ? undefined : clone(found);
    },
    async history() {
      return [...versions.values()].map((version) => ({
        ...clone(version),
        changedStages: [],
        changed: [],
      }));
    },
    async set(stages, revision, ownerConfirmed, by) {
      assert.equal(revision, current);
      const next = Math.max(...versions.keys()) + 1;
      const record: WorkflowVersion = {
        version: next,
        at: "2026-12-15T10:01:00.000Z",
        by,
        basedOn: current,
        ...(ownerConfirmed === true ? { ownerConfirmed: true } : {}),
        stages: (stages as WorkflowStage[]).map((stage) => ({ ...stage })),
      };
      versions.set(next, record);
      current = next;
      return { ...clone(record), changedStages: [], changed: [] };
    },
    async undo() {
      throw new Error("undo is not used in this test");
    },
  };
  const publish = (stages: readonly WorkflowStage[]): number => {
    const next = Math.max(...versions.keys()) + 1;
    versions.set(next, {
      version: next,
      at: "2026-12-15T10:01:00.000Z",
      by: "coordinator",
      basedOn: current,
      stages: stages.map((stage) => ({ ...stage })),
    });
    current = next;
    return next;
  };
  return { store, publish };
}

async function waitForPending(
  adapter: ReturnType<typeof fakeAdapter>,
  match: (id: string) => boolean,
) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = adapter.pending.findLast((run) => match(run.task.id));
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error("the expected run did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a no-review workflow takes a parent from build to QA to the merge gate", async () => {
  const noReview = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review");
  const wf = testWorkflow({ version: 2, stages: noReview });
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter, extra: { workflow: wf.store } });
  const parent = t.linear.add({ title: "P", description: BODY("S") });

  await t.loop.tick();
  const part = t.linear.children(parent).find((child) => roleOf(child) === "backend");
  const qa = t.linear.children(parent).find((child) => roleOf(child) === "qa");
  assert.ok(part && qa, "the split made a part and its QA sub-issue");
  assert.equal(t.memory.state.workflowPins?.[parent.id]?.version, 2);
  if (t.adapter.pending.length === 0) {
    assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  }
  t.gh.open(part.key, 7);
  (await nextRun(t.adapter)).finish("ok");
  await t.loop.idle();
  assert.equal(part.state, "In Review");

  const qaTick = await t.loop.tick();
  assert.deepEqual(qaTick.dispatched, [qa.key], "build goes straight to QA");
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-")).length,
    0,
    "no review run starts",
  );
  const qaRun = await waitForPending(t.adapter, (id) => id.includes("-qa-"));
  qaRun.finish("ok", undefined, verdict(true, true, true, true));
  await t.loop.idle();

  const mergeTick = await t.loop.tick();
  assert.deepEqual(mergeTick.merged, [part.key], "QA approval goes to the merge gate");
  assert.deepEqual(
    t.gh.merges.map((merge) => merge.number),
    [7],
  );
  assert.equal(parent.state, "Done");
});

test("a parent in progress finishes on its pinned version after an edit; the next Ready parent pins the new version", async () => {
  const noReview = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review");
  const wf = testWorkflow({ version: 2, stages: noReview });
  const adapter = fakeAdapter({
    plans: {
      "MET-100": plan(["backend", "S", "API A"]),
      "MET-101": plan(["backend", "S", "API B"]),
    },
  });
  const t = setup({ adapter, extra: { workflow: wf.store } });
  const first = t.linear.add({ title: "First", description: BODY("S") });
  const second = t.linear.add({ title: "Second", description: BODY("S") });

  await t.loop.tick();
  const firstPart = t.linear.children(first).find((child) => roleOf(child) === "backend");
  const firstQa = t.linear.children(first).find((child) => roleOf(child) === "qa");
  assert.ok(firstPart && firstQa);
  assert.equal(t.memory.state.workflowPins?.[first.id]?.version, 2);
  if (t.adapter.pending.length === 0) await t.loop.tick();

  // The coordinator edits the workflow to version 3 (review restored) while First is in progress.
  const edited = wf.publish(DEFAULT_WORKFLOW);
  assert.equal(edited, 3);
  t.gh.open(firstPart.key, 7);
  (await nextRun(t.adapter)).finish("ok");
  await t.loop.idle();

  await t.loop.tick();
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-")).length,
    0,
    "First still runs version 2, with no review",
  );
  const firstQaRun = await waitForPending(t.adapter, (id) => id.includes("-qa-"));
  firstQaRun.finish("ok", undefined, verdict(true, true, true, true));
  await t.loop.idle();
  await t.loop.tick();
  assert.equal(first.state, "Done");
  assert.equal(t.memory.state.workflowPins?.[first.id]?.version, 2, "kept through merge");

  // The next Ready parent picks the new version and uses its review stage.
  await t.loop.tick();
  const secondPart = t.linear.children(second).find((child) => roleOf(child) === "backend");
  assert.ok(secondPart);
  assert.equal(t.memory.state.workflowPins?.[second.id]?.version, 3);
  assert.equal(t.memory.state.workflowPins?.[first.id], undefined, "the Done parent's pin clears");
  if (t.adapter.pending.at(-1)?.task.id !== `${secondPart.key}-1`) await t.loop.tick();
  t.gh.open(secondPart.key, 8);
  (await waitForPending(t.adapter, (id) => id === `${secondPart.key}-1`)).finish("ok");
  await t.loop.idle();
  const reviewTick = await t.loop.tick();
  await waitForPending(t.adapter, (id) => id === `${secondPart.key}-review-pr8`);
  assert.ok(
    t.adapter.tasks.some((task) => task.id === `${secondPart.key}-review-pr8`),
    `Second runs version 3, with a review: ${t.adapter.tasks.map((task) => task.id).join(", ")}`,
  );
  assert.deepEqual(reviewTick.dispatched, [secondPart.key]);
  await t.loop.pause();
});

test("the pin is set at the grill start, kept through Needs input and a restart", async () => {
  const wf = testWorkflow({ version: 2, stages: DEFAULT_WORKFLOW });
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter, extra: { workflow: wf.store } });
  const parent = t.linear.add({ title: "P", description: BODY("S") });

  await t.loop.tick();
  const pin = t.memory.state.workflowPins?.[parent.id];
  assert.equal(pin?.version, 2);
  assert.equal(typeof pin?.at, "string");

  parent.state = "Needs input";
  await t.loop.tick();
  assert.equal(t.memory.state.workflowPins?.[parent.id]?.version, 2, "kept in Needs input");

  const restartStore = memoryStore(t.memory.state);
  const restarted = setup({
    linear: t.linear,
    store: restartStore,
    extra: { workflow: wf.store },
  });
  await restarted.loop.tick();
  assert.equal(restartStore.state.workflowPins?.[parent.id]?.version, 2, "kept across a restart");
  await restarted.loop.pause();
});

test("the pin clears at Done, Canceled and Backlog, and an unpinned parent stays unpinned", async () => {
  const linear = new FakeLinear();
  const done = linear.add({ title: "Done", state: "Done" });
  const canceled = linear.add({ title: "Canceled", state: "Canceled" });
  const backlog = linear.add({ title: "Backlog", state: "Backlog" });
  const active = linear.add({ title: "Active", state: "In Progress" });
  const state = emptyLoopState();
  const at = "2026-12-15T10:00:00.000Z";
  state.workflowPins = {
    [done.id]: { version: 1, at },
    [canceled.id]: { version: 2, at },
    [backlog.id]: { version: 3, at },
    [active.id]: { version: 2, at },
  };
  const pinStore = memoryStore(state);
  const t = setup({ linear, store: pinStore });
  await t.loop.tick();
  assert.deepEqual(pinStore.state.workflowPins, { [active.id]: { version: 2, at } });
  await t.loop.pause();

  // A parent with no pin reads as version 1 (with its review stage) and is not repinned.
  const wf = testWorkflow({
    version: 2,
    stages: DEFAULT_WORKFLOW.filter((s) => s.id !== "review"),
  });
  const linear2 = new FakeLinear();
  const oldParent = linear2.add({ title: "Old", state: "In Progress", description: BODY("S") });
  const part = linear2.add({
    title: "API",
    parentId: oldParent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const oldState = emptyLoopState();
  oldState.splits = {
    [oldParent.id]: { key: oldParent.key, parts: [part.id], at },
  };
  oldState.shipped = {
    [part.id]: { key: part.key, branch: part.key.toLowerCase(), prUrl: "u", at },
  };
  const gh = fakeGitHub();
  gh.open(part.key, 7);
  const oldStore = memoryStore(oldState);
  const oldLoop = setup({
    linear: linear2,
    store: oldStore,
    extra: { workflow: wf.store, github: gh.github },
  });
  await oldLoop.loop.tick();
  await waitForPending(oldLoop.adapter, (id) => id === `${part.key}-review-pr7`);
  assert.equal(oldStore.state.workflowPins, undefined, "no pin is written for an old parent");
  assert.ok(
    oldLoop.adapter.tasks.some((task) => task.id === `${part.key}-review-pr7`),
    "the unpinned parent runs version 1, whose review stage is on",
  );
  await oldLoop.loop.pause();
});

test("a pinned build stage maxRounds sets the build attempts before Needs input", async () => {
  const stages = DEFAULT_WORKFLOW.map((stage) =>
    stage.id === "build" ? { ...stage, maxRounds: 3 } : stage,
  );
  const wf = testWorkflow({ version: 2, stages });
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter, extra: { workflow: wf.store } });
  const parent = t.linear.add({ title: "P", description: BODY("S") });
  await t.loop.tick();
  const part = t.linear.children(parent).find((child) => roleOf(child) === "backend");
  assert.ok(part);
  if (t.adapter.pending.length === 0) await t.loop.tick();

  for (let attempt = 1; attempt <= 2; attempt++) {
    (await waitForPending(t.adapter, (id) => id === `${part.key}-${attempt}`)).finish(
      "error",
      "boom",
    );
    await t.loop.idle();
    assert.equal(part.state, "Ready");
    assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  }
  (await waitForPending(t.adapter, (id) => id === `${part.key}-3`)).finish("error", "boom");
  await t.loop.idle();
  assert.equal(part.state, "Needs input");
  assert.ok(t.linear.comments.some((comment) => /failed 3 times/.test(comment.body)));
  await t.loop.pause();
});

test("a pinned qa stage maxRounds lets the first QA failure escalate over the config key", async () => {
  const stages = DEFAULT_WORKFLOW.map((stage) =>
    stage.id === "qa" ? { ...stage, maxRounds: 1 } : stage,
  );
  const wf = testWorkflow({ version: 2, stages });
  const t = setup({ extra: { workflow: wf.store } });
  const { parent, backend, qa } = qaFixture(t);
  t.memory.state.workflowPins = { [parent.id]: { version: 2, at: "2026-12-15T10:00:00.000Z" } };
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  await settle();
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(false, true));
  await t.loop.idle();
  assert.equal(qa.state, "Needs input");
  assert.equal(parent.state, "Needs input");
  assert.ok(t.linear.comments.some((comment) => /QA failed once/.test(comment.body)));
  await t.loop.pause();
});

test("review onFail needs_input sends a changes_requested verdict straight to Needs input", async () => {
  const stages = DEFAULT_WORKFLOW.map((stage) =>
    stage.id === "review" ? { ...stage, onFail: "needs_input" as const } : stage,
  );
  const wf = testWorkflow({ version: 2, stages });
  const fx = reviewFixture();
  fx.state.workflowPins = { [fx.parent.id]: { version: 2, at: "2026-12-15T10:00:00.000Z" } };
  const store = memoryStore(fx.state);
  const t = setup({
    config: ONE_AT_A_TIME,
    linear: fx.linear,
    store,
    extra: { workflow: wf.store },
  });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  (await nextRun(t.adapter)).finish(
    "ok",
    undefined,
    JSON.stringify({
      decision: "changes_requested",
      findings: [
        {
          file: "src/x.ts",
          line: 1,
          severity: "blocking",
          kind: "code",
          why: "correctness",
          text: "wrong",
        },
      ],
    }),
  );
  await t.loop.idle();
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    t.adapter.tasks.some((task) => task.id.includes("-review-decision-r")),
    false,
    "the coordinator decision is skipped",
  );
  assert.equal(fx.part.state, "Needs input", "the part is not sent back to the builder");
  await t.loop.pause();
});

test("qa onFail needs_input sends a QA request_changes straight to Needs input with no triage", async () => {
  const stages = DEFAULT_WORKFLOW.map((stage) =>
    stage.id === "qa" ? { ...stage, onFail: "needs_input" as const } : stage,
  );
  const wf = testWorkflow({ version: 2, stages });
  const t = setup({ config: ONE_AT_A_TIME, extra: { workflow: wf.store } });
  const { parent, backend, qa } = qaFixture(t);
  t.memory.state.workflowPins = { [parent.id]: { version: 2, at: "2026-12-15T10:00:00.000Z" } };
  t.gh.open(backend.key, 7);

  await t.loop.tick();
  await settle();
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(false, true));
  await t.loop.idle();
  assert.equal(qa.state, "Needs input");
  assert.equal(parent.state, "Needs input");
  assert.equal(
    t.adapter.tasks.some((task) => task.id.startsWith("triage-")),
    false,
    "the D-068 triage is skipped",
  );
  assert.equal(backend.state, "In Review", "nothing is sent back to the builder");
  await t.loop.pause();
});

test("a merge gate with pass human waits for the owner instead of merging", async () => {
  const stages = DEFAULT_WORKFLOW.filter((stage) => stage.id !== "review" && stage.id !== "qa").map(
    (stage) => (stage.id === "merge_gate" ? { ...stage, pass: "human" } : stage),
  );
  const wf = testWorkflow({ version: 2, stages });
  const fx = reviewFixture({ withQa: false });
  fx.state.workflowPins = { [fx.parent.id]: { version: 2, at: "2026-12-15T10:00:00.000Z" } };
  fx.state.splits = {
    [fx.parent.id]: { key: fx.parent.key, parts: [fx.part.id], at: "2026-12-15T10:00:00.000Z" },
  };
  fx.state.merges = [
    {
      qaId: "",
      qaKey: "",
      parentId: fx.parent.id,
      parentKey: fx.parent.key,
      parentUrl: `https://linear.test/${fx.parent.key}`,
      approvedAt: "2026-12-15T10:00:00.000Z",
      prs: [
        {
          partId: fx.part.id,
          partKey: fx.part.key,
          number: 7,
          url: "https://github.test/o/r/pull/7",
          sha: "sha7",
        },
      ],
    },
  ];
  const t = setup({
    config: ONE_AT_A_TIME,
    linear: fx.linear,
    store: memoryStore(fx.state),
    extra: { workflow: wf.store },
  });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();
  assert.deepEqual(t.gh.merges, [], "the gate merges nothing");
  assert.equal(fx.parent.state, "Needs input", "the parent waits for the owner");
  assert.ok(
    t.gh.labels.some((label) => label.number === 7),
    "the PR carries the needs-human label",
  );
  await t.loop.pause();
});

function architectConfig() {
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 3 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
      roles: { architect: { kind: "architect" } },
    },
  ]);
  config.agents.architect = {
    name: "architect",
    role: "architect",
    harness: "claude-code",
    model: "opus",
    effort: "high",
    level: "senior",
    instructions: [],
  };
  return config;
}

function storedPlan(over: Partial<PlanPart> = {}): PlanPart {
  return {
    role: "backend",
    title: "API",
    size: "S",
    goal: "Add the API.",
    doneWhen: [1, 2],
    files: ["src/backend.ts"],
    signatures: [],
    steps: ["Add the API."],
    tests: ["src/backend.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "Other parts.",
    doNotTouch: ["Other parts."],
    scopeReason: "Code with review and QA.",
    ...over,
  };
}

test("grill and plan run on the architect when the config has one (D-109)", async () => {
  const adapter = fakeAdapter({ plans: { "MET-100": plan(["backend", "S", "API"]) } });
  const t = setup({ adapter, config: architectConfig() });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator"] });
  parent.description = BODY("S");

  await t.loop.tick();

  const planning = t.adapter.tasks.filter((task) => /^(grill|plan)-/.test(task.id));
  assert.ok(
    planning.some((task) => task.id.startsWith("grill-")),
    t.logs.join("\n"),
  );
  assert.ok(
    planning.some((task) => task.id.startsWith("plan-")),
    t.logs.join("\n"),
  );
  for (const task of planning) {
    assert.equal(task.model, "opus", task.id);
    assert.equal(task.effort, "high", task.id);
  }
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("a split stores one part plan with version 1 for each part (D-109)", async () => {
  const adapter = fakeAdapter({
    plans: { "MET-100": plan(["backend", "S", "API"], ["frontend", "S", "UI"]) },
  });
  const t = setup({ adapter });
  const parent = t.linear.add({ title: "Agents show avatars", labels: ["coordinator"] });
  parent.description = BODY("M");

  await t.loop.tick();

  const parts = t.linear.children(parent).filter((child) => roleOf(child) !== "qa");
  assert.equal(parts.length, 2);
  const records = t.memory.state.partPlans ?? {};
  assert.deepEqual(Object.keys(records).sort(), parts.map((part) => part.id).sort());
  for (const [i, part] of parts.entries()) {
    const record = records[part.id];
    assert.ok(record);
    assert.equal(record.parentId, parent.id);
    assert.equal(record.parentKey, parent.key);
    assert.equal(record.key, part.key);
    assert.equal(record.index, i);
    assert.equal(record.version, 1);
    assert.equal(record.plan.role, i === 0 ? "backend" : "frontend");
  }
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("a builder plan-wrong report re-plans the part on the next tick (D-109)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const adapter = fakeAdapter({ plans: { [part.key]: plan(["backend", "S", "Updated API"]) } });
  const t = setup({ linear, adapter });
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      files: ["src/backend.ts"],
      at: "2026-12-16T10:00:00.000Z",
    },
  };
  t.memory.state.partPlans = {
    [part.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: part.key,
      index: 0,
      plan: storedPlan(),
      doneWhen: ["Works", "Has tests"],
      calls: [],
      version: 1,
      at: "2026-12-16T10:00:00.000Z",
      replans: 0,
    },
  };

  await t.loop.tick();
  const run = await nextRun(t.adapter);
  run.finish("ok", undefined, "plan wrong: the API does not exist");
  await t.loop.idle();

  assert.equal(part.state, "Ready");
  assert.equal(t.gh.createdPrs.length, 0, "nothing ships");
  assert.equal(t.memory.state.attempts[part.id], undefined, "no attempt counted");
  assert.ok(t.wt.removed.length >= 1, "the worktree is removed");
  const pendingRecord = t.memory.state.partPlans?.[part.id];
  assert.equal(pendingRecord?.pending?.reason, "the API does not exist");
  assert.equal(pendingRecord?.version, 1);
  assert.ok(
    linear.comments.some(
      (comment) => comment.key === part.key && /re-plan 1 of 2/.test(comment.body),
    ),
    linear.comments.map((comment) => comment.body).join("\n"),
  );

  await t.loop.tick();

  assert.ok(
    t.adapter.tasks.some((task) => task.id === `plan-${part.key}`),
    "the next tick runs the re-plan",
  );
  const replanned = t.memory.state.partPlans?.[part.id];
  assert.equal(replanned?.pending, undefined);
  assert.equal(replanned?.version, 2);
  assert.equal(replanned?.replans, 1);
  assert.ok(linear.descriptions.some((entry) => entry.key === part.key));
  assert.match(part.description, /Updated API/);
});

test("a plan-wrong report after two re-plans moves the part to Needs input (D-109)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const adapter = fakeAdapter();
  const t = setup({ linear, adapter });
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      files: ["src/backend.ts"],
      at: "2026-12-16T10:00:00.000Z",
    },
  };
  t.memory.state.partPlans = {
    [part.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: part.key,
      index: 0,
      plan: storedPlan(),
      doneWhen: ["Works", "Has tests"],
      calls: [],
      version: 3,
      at: "2026-12-16T10:00:00.000Z",
      replans: 2,
    },
  };

  await t.loop.tick();
  const run = await nextRun(t.adapter);
  run.finish("ok", undefined, "plan wrong: still wrong");
  await t.loop.idle();

  assert.equal(part.state, "Needs input");
  assert.ok(
    linear.comments.some(
      (comment) => comment.key === part.key && /after 2 re-plans/.test(comment.body),
    ),
  );
  assert.ok(t.logs.some((line) => line.includes(`${part.key}: plan wrong after 2 re-plans`)));
  assert.equal(
    t.adapter.tasks.some((task) => task.id === `plan-${part.key}`),
    false,
  );
});

test("a plan-wrong report on a part with no stored plan moves it to Needs input (D-109)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const t = setup({ linear });
  await t.loop.tick();
  const run = await nextRun(t.adapter);
  run.finish("ok", undefined, "plan wrong: the API does not exist");
  await t.loop.idle();
  assert.equal(part.state, "Needs input");
  assert.ok(
    linear.comments.some(
      (comment) => comment.key === part.key && /has no stored plan/.test(comment.body),
    ),
  );
  assert.ok(t.logs.some((line) => line.includes("no stored plan, Needs input")));
});

test("a builder blocked report fails the run without a re-plan and logs the reason (D-109)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const t = setup({ linear });
  await t.loop.tick();
  const run = await nextRun(t.adapter);
  run.finish(
    "ok",
    undefined,
    "I cannot install the packages.\nblocked: install fails with no network",
  );
  await t.loop.idle();
  assert.equal(part.state, "Ready");
  assert.equal(t.memory.state.attempts[part.id], 1, "a blocked report counts as a failed run");
  assert.ok(
    t.logs.some((line) =>
      line.includes(`${part.key}: builder blocked: install fails with no network`),
    ),
  );
  assert.match(
    t.linear.comments.at(-1)?.body ?? "",
    /run failed \(error: builder blocked: install fails/,
  );
  assert.equal(t.memory.state.partPlans?.[part.id]?.pending, undefined);
  assert.equal(
    t.adapter.tasks.some((task) => task.id.startsWith(`plan-${part.key}`)),
    false,
    "no re-plan runs",
  );
});

test("plan wrong wins when a builder report has both stop markers (D-109)", async () => {
  const linear = new FakeLinear();
  const part = onePart(linear);
  const t = setup({ linear });
  await t.loop.tick();
  const run = await nextRun(t.adapter);
  run.finish("ok", undefined, "blocked: no network\nplan wrong: the API does not exist");
  await t.loop.idle();
  assert.equal(part.state, "Needs input");
  assert.ok(
    linear.comments.some(
      (comment) =>
        comment.key === part.key && /builder reports the plan is wrong/.test(comment.body),
    ),
    linear.comments.map((comment) => comment.body).join("\n"),
  );
  assert.equal(
    t.logs.some((line) => line.includes("builder blocked:")),
    false,
  );
});

test("a plan-wrong reason is stored up to 2000 chars, not cut at 300 (D-109)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const t = setup({ linear });
  const at = "2026-12-16T10:00:00.000Z";
  t.memory.state.splits = {
    [parent.id]: { key: parent.key, parts: [part.id], files: ["src/backend.ts"], at },
  };
  t.memory.state.partPlans = {
    [part.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: part.key,
      index: 0,
      plan: storedPlan(),
      doneWhen: ["Works", "Has tests"],
      calls: [],
      version: 1,
      at,
      replans: 0,
    },
  };
  const reason = `the API moved ${"x".repeat(500)} end-marker`;
  await t.loop.tick();
  (await nextRun(t.adapter)).finish("ok", undefined, `plan wrong: ${reason}`);
  await t.loop.idle();
  assert.equal(t.memory.state.partPlans?.[part.id]?.pending?.reason, reason);
});

test("a re-plan sees only the current split's parts and stale part plans are pruned (D-109)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const kept = linear.add({
    title: "Kept API",
    state: "Backlog",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const target = linear.add({
    title: "Target API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const adapter = fakeAdapter({ plans: { [target.key]: plan(["backend", "S", "Fixed API"]) } });
  const t = setup({ linear, adapter });
  const at = "2026-12-16T10:00:00.000Z";
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [kept.id, target.id],
      files: ["src/backend.ts"],
      at,
    },
  };
  t.memory.state.partPlans = {
    "old-part-id": {
      parentId: parent.id,
      parentKey: parent.key,
      key: "MET-090",
      index: 0,
      plan: storedPlan({ title: "Old API" }),
      doneWhen: ["Works"],
      calls: [],
      version: 1,
      at,
    },
    [kept.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: kept.key,
      index: 0,
      plan: storedPlan({ title: "Kept API", doneWhen: [1] }),
      doneWhen: ["Works"],
      calls: [],
      version: 1,
      at,
    },
    [target.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: target.key,
      index: 1,
      plan: storedPlan({ title: "Target API", doneWhen: [2] }),
      doneWhen: ["Has tests"],
      calls: [],
      version: 1,
      at,
      pending: { reason: "the endpoint moved", at },
    },
  };

  await t.loop.tick();

  const task = t.adapter.tasks.find((entry) => entry.id === `plan-${target.key}`);
  assert.ok(task, "the next tick runs the re-plan");
  assert.match(task.prompt, /## Re-plan part 2/);
  assert.doesNotMatch(task.prompt, /Old API/);
  assert.equal(t.memory.state.partPlans?.["old-part-id"], undefined, "the stale record is pruned");
  assert.equal(t.memory.state.partPlans?.[target.id]?.pending, undefined);
  assert.equal(t.memory.state.partPlans?.[target.id]?.version, 2);
});

test("a plan-wrong report clears old QA feedback before the re-plan (D-109)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const t = setup({ linear });
  const at = "2026-12-16T10:00:00.000Z";
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      files: ["src/backend.ts"],
      at,
    },
  };
  t.memory.state.partPlans = {
    [part.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: part.key,
      index: 0,
      plan: storedPlan(),
      doneWhen: ["Works", "Has tests"],
      calls: [],
      version: 1,
      at,
    },
  };
  t.memory.state.qaFeedback[part.id] = {
    failing: ["Old QA finding"],
    cases: [],
  };

  await t.loop.tick();
  const run = await nextRun(t.adapter);
  run.finish("ok", undefined, "plan wrong: the API does not exist");
  await t.loop.idle();

  assert.equal(t.memory.state.qaFeedback[part.id], undefined);
  assert.equal(t.memory.state.partPlans?.[part.id]?.pending?.reason, "the API does not exist");
});

test("a re-plan with an L part moves the part to Needs input (D-109)", async () => {
  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const adapter = fakeAdapter({ plans: { [part.key]: plan(["backend", "L", "Too big"]) } });
  const t = setup({ linear, adapter });
  const at = "2026-12-16T10:00:00.000Z";
  t.memory.state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      files: ["src/backend.ts"],
      at,
    },
  };
  t.memory.state.partPlans = {
    [part.id]: {
      parentId: parent.id,
      parentKey: parent.key,
      key: part.key,
      index: 0,
      plan: storedPlan(),
      doneWhen: ["Works", "Has tests"],
      calls: [],
      version: 1,
      at,
      pending: { reason: "the plan is too big", at },
    },
  };

  await t.loop.tick();

  assert.equal(part.state, "Needs input");
  assert.equal(t.memory.state.partPlans?.[part.id]?.pending, undefined);
  assert.ok(
    linear.comments.some(
      (comment) => comment.key === part.key && /L parts: Too big/.test(comment.body),
    ),
    linear.comments.map((comment) => comment.body).join("\n"),
  );
});

test("an agy part ships its worktree changes and records usage", async () => {
  const r = await shipRepo();
  const bin = join(r.root, "agy");
  const fixture = join(import.meta.dirname, "../../test/fixtures/antigravity/success.jsonl");
  await writeFile(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync("built.txt", "built by the fake CLI\\n");
process.stdout.write(fs.readFileSync(process.env.AGY_TEST_FIXTURE));
`,
    { mode: 0o755 },
  );
  const config = codexConfig();
  const backend = config.agents.backend;
  assert.ok(backend);
  backend.harness = "antigravity";
  const t = setup({
    config,
    worktrees: r.worktrees,
    extra: {
      repoDir: r.repo,
      globalDir: r.globalDir,
      ship: shipPart,
      adapters: {
        antigravity: createAntigravityAdapter({
          bin,
          home: join(r.globalDir, "agy-home"),
          env: { AGY_TEST_FIXTURE: fixture },
        }),
      },
    },
  });
  const issue = onePart(t.linear);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  await t.loop.idle();
  assert.equal(issue.state, "In Review", t.logs.join("\n"));
  const pr = t.gh.createdPrs[0];
  assert.ok(pr);
  assert.match(remoteGit(r.remote, "show", `${pr.head}:built.txt`), /built by the fake CLI/);
  assert.ok(issue.parentId);
  assert.deepEqual(t.memory.state.usage?.[issue.parentId], { input: 20, output: 4, cached: 8 });
});

test("an agy quota error holds the harness and dispatches the part on Codex", async () => {
  const r = await shipRepo();
  const bin = join(r.root, "agy");
  await writeFile(
    bin,
    '#!/usr/bin/env node\nprocess.stdout.write(require("node:fs").readFileSync(process.env.AGY_TEST_FIXTURE));\n',
    { mode: 0o755 },
  );
  const config = codexConfig();
  const backend = config.agents.backend;
  assert.ok(backend);
  backend.harness = "antigravity";
  backend.fallbacks = [{ harness: "codex" }];
  const fallback = fakeAdapter({ id: "codex" });
  const t = setup({
    config,
    worktrees: r.worktrees,
    extra: {
      repoDir: r.repo,
      globalDir: r.globalDir,
      clock: manualClock().clock,
      adapters: {
        codex: fallback.adapter,
        antigravity: createAntigravityAdapter({
          bin,
          home: join(r.globalDir, "agy-home"),
          env: {
            AGY_TEST_FIXTURE: join(
              import.meta.dirname,
              "../../test/fixtures/antigravity/usage-limit.jsonl",
            ),
          },
        }),
      },
    },
  });
  const issue = onePart(t.linear);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  await t.loop.idle();
  assert.ok(
    t.loop
      .snapshot()
      .limits.some(
        (hold) => hold.harness === "antigravity" && hold.until === "2026-12-17T12:00:00.000Z",
      ),
  );
  assert.equal(issue.state, "Ready");
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  assert.equal(fallback.tasks.length, 1);
  fallback.pending[0]?.finish("ok", undefined, "Built on fallback.");
  await t.loop.idle();
  assert.equal(issue.state, "In Review");
});

test("a grok part run ships its worktree changes and logs its usage line", async () => {
  const r = await shipRepo();
  const fake = join(import.meta.dirname, "../adapters/fixtures/fake-grok.mjs");
  const fixture = join(import.meta.dirname, "../adapters/fixtures/grok/success.jsonl");
  const config = codexConfig();
  const backend = config.agents.backend;
  assert.ok(backend);
  backend.harness = "grok";
  const t = setup({
    config,
    worktrees: r.worktrees,
    extra: {
      repoDir: r.repo,
      globalDir: r.globalDir,
      ship: shipPart,
      adapters: {
        grok: createGrokAdapter({
          bin: fake,
          home: join(r.globalDir, "grok-owner-home"),
          sessionsDir: join(r.globalDir, "grok-sessions"),
          env: { FAKE_GROK_FIXTURE: fixture, FAKE_GROK_BUILD: "built.txt" },
        }),
      },
    },
  });
  const issue = onePart(t.linear);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  await t.loop.idle();
  assert.equal(issue.state, "In Review", t.logs.join("\n"));
  const pr = t.gh.createdPrs[0];
  assert.ok(pr);
  assert.match(remoteGit(r.remote, "show", `${pr.head}:built.txt`), /built by the fake grok CLI/);
  assert.ok(issue.parentId);
  assert.deepEqual(t.memory.state.usage?.[issue.parentId], { input: 812, output: 45, cached: 16 });
  assert.ok(
    t.logs.some((line) =>
      line.includes(`${issue.key}: backend used 812 input, 16 cached, 45 output tokens in 1 turns`),
    ),
    t.logs.join("\n"),
  );
});

test("a grok usage limit holds the harness and dispatches the part on its fallback", async () => {
  const r = await shipRepo();
  const fake = join(import.meta.dirname, "../adapters/fixtures/fake-grok.mjs");
  const config = codexConfig();
  const backend = config.agents.backend;
  assert.ok(backend);
  backend.harness = "grok";
  backend.fallbacks = [{ harness: "codex" }];
  const fallback = fakeAdapter({ id: "codex" });
  const t = setup({
    config,
    worktrees: r.worktrees,
    extra: {
      repoDir: r.repo,
      globalDir: r.globalDir,
      clock: manualClock().clock,
      adapters: {
        codex: fallback.adapter,
        grok: createGrokAdapter({
          bin: fake,
          home: join(r.globalDir, "grok-owner-home"),
          env: {
            FAKE_GROK_FIXTURE: join(
              import.meta.dirname,
              "../adapters/fixtures/grok/usage-limit.jsonl",
            ),
            FAKE_GROK_EXIT: "1",
          },
        }),
      },
    },
  });
  const issue = onePart(t.linear);
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  await t.loop.idle();
  assert.ok(
    t.loop
      .snapshot()
      .limits.some((hold) => hold.harness === "grok" && hold.until === "2026-12-17T12:00:00.000Z"),
    JSON.stringify(t.loop.snapshot().limits),
  );
  assert.equal(issue.state, "Ready");
  assert.deepEqual((await t.loop.tick()).dispatched, [issue.key]);
  assert.equal(fallback.tasks.length, 1);
  fallback.pending[0]?.finish("ok", undefined, "Built on fallback.");
  await t.loop.idle();
  assert.equal(issue.state, "In Review");
});
