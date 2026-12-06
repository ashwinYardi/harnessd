import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { mergeLayers } from "../config/merge.ts";
import { agentsView } from "../server/ui.ts";
import { createGitWorktrees, type TaskWorktrees } from "../worktrees/index.ts";
import {
  BODY,
  cleanupRoots,
  FakeLinear,
  fakeAdapter,
  git,
  memoryStore,
  nextRun,
  ONE_AT_A_TIME,
  qaFixture,
  reviewFixture,
  roots,
  setup,
  TEST_GIT_TIMEOUT_MS,
  verdict,
} from "./loop-fakes.test-util.ts";
import type { ReviewFinding } from "./review.ts";
import { partMarker } from "./split.ts";
import { createFileLoopStore, emptyLoopState, parseLoopState } from "./state.ts";

after(cleanupRoots);

test("a shipped part in In Review gets one review before QA, at its PR head (MET-224)", async () => {
  const fx = reviewFixture();
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, [fx.part.key], "the review starts before QA");
  const run = t.adapter.runs()[0];
  assert.equal(run?.id, `${fx.part.key}-review-pr7`);
  assert.equal(run?.readOnly, true, "the reviewer edits nothing");
  assert.equal(run?.role, "reviewer");
  assert.equal(run?.maxTurns, 30, "the reviewer turn cap for an S part");
  assert.equal(run?.budgetMs, 30 * 60_000, "the part's size budget");
  assert.match(run?.prompt ?? "", /diff --git a\/src\/x\.ts/);
  assert.match(run?.prompt ?? "", /The loop needs it\./, "the parent issue");
  assert.match(run?.prompt ?? "", /\*\*Goal\*\*\nShip the API\./, "the part brief");
  assert.match(run?.prompt ?? "", /Edit nothing/);
  assert.deepEqual(t.wt.checkouts, [
    {
      issueKey: fx.part.key,
      title: "pr 7",
      branch: fx.part.key.toLowerCase(),
      sha: "sha7",
    },
  ]);
  assert.equal(t.adapter.pending[0]?.cwd, `/wt/${fx.part.key}-sha7`);
  assert.equal(fx.qa?.state, "Ready", "QA does not start while the review holds the slot");
  assert.equal(t.gh.reviews.length, 0);

  const nit: ReviewFinding = {
    file: "src/api.ts",
    line: 9,
    severity: "nit",
    kind: "design",
    text: "The name hides the seam.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [nit] }),
    undefined,
    { input: 10, cacheRead: 5, cacheWrite: 2, output: 3 },
    4,
  );
  await t.loop.idle();

  assert.equal(t.gh.reviews.length, 1);
  assert.equal(t.gh.reviews[0]?.event, "COMMENT");
  assert.equal(t.gh.reviews[0]?.commitId, "sha7");
  assert.match(
    t.gh.reviews[0]?.body ?? "",
    /- src\/api\.ts:9 \(nit, design\): The name hides the seam\./,
  );
  const head = store.state.reviewerHeads?.[fx.part.id];
  assert.equal(head?.sha, "sha7");
  assert.equal(head?.verdict, "approved");
  assert.deepEqual(head?.findings, [nit]);
  assert.match(head?.at ?? "", /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    store.state.usage?.[fx.parent.id],
    { input: 10, cached: 7, output: 3 },
    "review tokens count in the parent's sum",
  );
  assert.deepEqual(t.wt.removed, [`/wt/${fx.part.key}-sha7`], "the review checkout is never kept");

  const next = await t.loop.tick();
  assert.deepEqual(next.dispatched, [fx.qa?.key], "QA starts on the next tick");
  assert.equal(
    t.adapter.runs().filter((task) => task.role === "reviewer").length,
    1,
    "the approved head is not reviewed twice",
  );
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

test("the review prompt carries the shipped Evidence and the PR's CI (D-067)", async () => {
  const fx = reviewFixture();
  const shipped = fx.state.shipped?.[fx.part.id];
  assert.ok(shipped);
  shipped.evidence = "1. Works: `pnpm test` → 4 passed";
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  const prompt = t.adapter.runs()[0]?.prompt ?? "";
  assert.match(prompt, /## Builder evidence\n1\. Works: `pnpm test` → 4 passed/);
  assert.match(prompt, /## CI\n/);
  assert.doesNotMatch(prompt, /could not read the checks/, "the round reads the PR's CI");
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();
});

test("a part of a parent with no split record still gets the review QA waits for (MET-226)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const parent = t.linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = t.linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.linear.relations.push({ blocker: part.id, blocked: qa.id });
  t.gh.open(part.key, 7);

  assert.deepEqual(
    (await t.loop.tick()).dispatched,
    [part.key],
    "the QA wait starts the review no other path would",
  );
  assert.equal(qa.state, "Ready");
  assert.equal(
    t.logs.filter((line) => line === `${qa.key} waits, ${part.key} review pending`).length,
    1,
  );

  (await nextRun(t.adapter)).finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key], "QA runs on the approved head");
});

test("a part missing from shipped still gets the review its QA round waits for (MET-226)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const { parent, backend, qa } = qaFixture(t);
  t.memory.state.splits = {
    [parent.id]: { key: parent.key, parts: [backend.id], qa: qa.id, at: "2026-11-23T10:00:00Z" },
  };
  t.memory.state.reviewerHeads = {};
  delete t.memory.state.shipped;
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key], "the review is backfilled");
  assert.equal(t.wt.checkouts.at(-1)?.sha, "sha7");
  assert.equal(qa.state, "Ready");

  (await nextRun(t.adapter)).finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();
  assert.equal(t.memory.state.reviewerHeads?.[backend.id]?.sha, "sha7");
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key], "QA starts after the approval");
});

test("a backfill part at Done clears its capped-retry marker (D-094)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const { parent, backend, qa } = qaFixture(t);
  t.memory.state.splits = {
    [parent.id]: { key: parent.key, parts: [backend.id], qa: qa.id, at: "2026-11-23T10:00:00Z" },
  };
  t.memory.state.reviewerHeads = {};
  delete t.memory.state.shipped;
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key], "the review is backfilled");
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 30, "the base cap");
  t.adapter.pending
    .at(-1)
    ?.finish(
      "error",
      "turn cap (30 turns)",
      undefined,
      undefined,
      undefined,
      30,
      undefined,
      "turn_cap",
    );
  await t.loop.idle();
  assert.equal(backend.state, "In Review", "the same head is re-queued");

  backend.state = "Done";
  qa.state = "Needs input";
  await t.loop.tick();
  backend.state = "In Review";
  qa.state = "Ready";

  assert.deepEqual((await t.loop.tick()).dispatched, [backend.key], "the part is reviewed again");
  assert.equal(
    t.adapter.runs().at(-1)?.maxTurns,
    30,
    "Done cleared the doubled-cap marker, so the head starts at the base cap",
  );
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a capped backfill part with no shipped or split record clears its marker at Done (D-094)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const parent = t.linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = t.linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.linear.relations.push({ blocker: part.id, blocked: qa.id });
  t.gh.open(part.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key], "the review is backfilled");
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 30, "the base cap");
  t.adapter.pending
    .at(-1)
    ?.finish(
      "error",
      "turn cap (30 turns)",
      undefined,
      undefined,
      undefined,
      30,
      undefined,
      "turn_cap",
    );
  await t.loop.idle();
  assert.equal(part.state, "In Review", "the same head is re-queued");

  part.state = "Done";
  await t.loop.tick();
  part.state = "In Review";

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key], "the part is reviewed again");
  assert.equal(
    t.adapter.runs().at(-1)?.maxTurns,
    30,
    "Done cleared the marker with no shipped or split record, so the head starts at the base cap",
  );
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a part QA already approved still gets the review it never had (MET-233)", async () => {
  const t = setup({ config: ONE_AT_A_TIME });
  const parent = t.linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = t.linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  const qa = t.linear.add({
    title: "QA: P",
    parentId: parent.id,
    description: `${partMarker("qa")}\n**Size**: M`,
  });
  t.linear.relations.push({ blocker: part.id, blocked: qa.id });
  // An old part: QA approved this head, but no reviewer ever judged it, and the daemon holds
  // no shipped or split record for it (MET-233, D-060).
  t.memory.state.reviewedHeads = { [part.id]: { sha: "sha7", verdict: "approved" } };
  t.gh.open(part.key, 7);

  const first = await t.loop.tick();
  assert.deepEqual(first.dispatched, [part.key], "the review runs where the skip used to be");
  assert.equal(
    t.adapter.runs().filter((run) => run.role === "reviewer").length,
    1,
    "one review run",
  );
  assert.equal(
    t.adapter.runs().filter((run) => run.role === "qa").length,
    0,
    "no QA run before the review",
  );
  assert.equal(qa.state, "Ready");

  (await nextRun(t.adapter)).finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();
  assert.equal(t.memory.state.reviewerHeads?.[part.id]?.sha, "sha7");

  assert.deepEqual((await t.loop.tick()).dispatched, [], "both approved this head: no QA run");
  assert.equal(
    t.adapter.runs().filter((run) => run.role === "qa").length,
    0,
    "the QA approval at this head stands",
  );
  assert.equal(qa.state, "Ready");
});

test("an approved head is skipped and a new head gets a review (MET-224)", async () => {
  const fx = reviewFixture({ withQa: false });
  const state = fx.state;
  state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "approved",
      findings: [],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(state) });
  const pr = t.gh.open(fx.part.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, []);
  assert.equal(t.adapter.runs().length, 0);
  pr.headRefOid = "new-head";
  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  assert.equal(t.wt.checkouts.at(-1)?.sha, "new-head");
  for (let i = 0; i < 100 && t.adapter.pending[0] === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  t.adapter.pending.at(-1)?.finish(
    "ok",
    undefined,
    JSON.stringify({
      decision: "approve",
      findings: [],
    }),
  );
  await t.loop.idle();
  assert.equal(t.gh.reviews.at(-1)?.commitId, "new-head");
});

test("a review uses the part size's cap and budget (MET-224, D-014)", async () => {
  const fx = reviewFixture({ partSize: "M", withQa: false });
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(fx.state) });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  const run = t.adapter.runs()[0];
  assert.equal(run?.maxTurns, 60);
  assert.equal(run?.budgetMs, 120 * 60_000);
  t.adapter.pending[0]?.finish("cancelled");
  await t.loop.idle();
});

test("a failed review post is kept in pendingReview and retried with no failure (MET-224, D-058)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  const post = t.gh.github.postReview.bind(t.gh.github);
  let down = true;
  let postsWithSavedVerdict = 0;
  t.gh.github.postReview = async (number, review) => {
    assert.equal(store.state.reviewerHeads?.[fx.part.id]?.sha, "sha7");
    assert.equal(store.state.pendingReview?.[fx.part.id]?.head, "sha7");
    postsWithSavedVerdict += 1;
    if (down) {
      down = false;
      throw new Error("fetch failed");
    }
    return post(number, review);
  };

  await t.loop.tick();
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(postsWithSavedVerdict, 1, "the verdict was already saved when posting");
  assert.equal(t.gh.reviews.length, 0, "the post failed");
  assert.equal(store.state.reviewerHeads?.[fx.part.id]?.verdict, "changes_requested");
  const pending = store.state.pendingReview?.[fx.part.id];
  assert.equal(pending?.prNumber, 7);
  assert.equal(pending?.head, "sha7");
  assert.match(pending?.body ?? "", /- src\/api\.ts:12 \(blocking, code\)/);
  assert.deepEqual(store.state.attempts, {}, "no failure is counted");
  assert.ok(
    t.logs.some((line) => line.includes("could not post the review on PR #7")),
    t.logs.join("\n"),
  );

  await t.loop.tick();

  assert.equal(t.gh.reviews.length, 1, "the retry posts the kept review");
  assert.equal(t.gh.reviews[0]?.event, "COMMENT");
  assert.equal(t.gh.reviews[0]?.commitId, "sha7");
  assert.equal(store.state.pendingReview?.[fx.part.id], undefined);
  assert.equal(
    t.adapter.runs().filter((task) => task.role === "reviewer").length,
    1,
    "the retry posts the verdict; it does not review again",
  );
  assert.equal(store.state.qaFeedback[fx.part.id]?.source, "review", "the retried settle runs");
  assert.deepEqual(store.state.qaFeedback[fx.part.id]?.failing, [
    "R1 (src/api.ts:12) The loop reads the file on every tick.",
  ]);
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1);
});

test("a network error while a review settles keeps the record and retries its unfinished writes (MET-230, D-058)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let down = true;
  fx.linear.moveTo = async (id, state) => {
    if (down && id === fx.part.id && state === "Ready") {
      down = false;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  await t.loop.tick();
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  const pending = store.state.pendingReview?.[fx.part.id];
  assert.ok(pending, "the unsettled record stays");
  assert.equal(fx.part.state, "In Review", "the part is not sent back yet");
  assert.equal(
    store.state.qaFeedback[fx.part.id],
    undefined,
    "no feedback until the move succeeds",
  );
  assert.equal(store.state.reviewFailures?.[fx.part.id], undefined, "no round is counted yet");
  assert.deepEqual(
    store.state.pendingReviewSettle?.[fx.part.id]?.done,
    [`comment on ${fx.part.key}`],
    "the done comment is kept; the failed move is not",
  );
  assert.equal(
    t.linear.comments.filter((comment) => comment.key === fx.part.key).length,
    1,
    "the comment went out once",
  );

  await t.loop.tick();

  assert.equal(
    store.state.pendingReview?.[fx.part.id],
    undefined,
    "the record goes once every step is done",
  );
  assert.ok(
    t.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the part is sent back",
  );
  assert.deepEqual(store.state.qaFeedback[fx.part.id]?.failing, [
    "R1 (src/api.ts:12) The loop reads the file on every tick.",
  ]);
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1);
  assert.equal(
    t.linear.comments.filter((comment) => comment.key === fx.part.key).length,
    1,
    "the done comment is not posted again",
  );
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a part whose Ready move landed before a timeout waits for its review settlement (MET-230)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.part.description += "\n\n**Verify**\n- `pnpm test` → exit 0";
  fx.state.sessions = {
    [fx.part.id]: {
      harness: "claude-code",
      sessionId: "sess-1",
      worktree: `/wt/${fx.part.key}`,
      branch: fx.part.key.toLowerCase(),
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  const adapter = fakeAdapter({ canResume: true });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let timeouts = 2;
  fx.linear.moveTo = async (id, state) => {
    if (id === fx.part.id && state === "Ready" && timeouts > 0) {
      timeouts -= 1;
      await moveTo(id, state);
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "the move landed before the timeout");
  assert.ok(store.state.pendingReview?.[fx.part.id], "the settlement stays pending");
  assert.equal(store.state.qaFeedback[fx.part.id], undefined, "the findings are not saved yet");
  assert.deepEqual(store.state.pendingReviewSettle?.[fx.part.id]?.done, [
    `comment on ${fx.part.key}`,
  ]);

  const blocked = await t.loop.tick();
  assert.deepEqual(blocked.dispatched, [], "the builder waits for the settlement");
  assert.equal(
    t.adapter
      .runs()
      .filter((run) => run.role !== "reviewer" && !run.id.includes("-review-decision-")).length,
    0,
    "no builder run starts without the findings",
  );
  assert.ok(
    store.state.pendingReview?.[fx.part.id],
    "the second timeout keeps the settlement pending",
  );

  const report = await t.loop.tick();
  assert.deepEqual(report.dispatched, [fx.part.key], "the builder runs after the settle");
  const run = t.adapter.runs().at(-1);
  assert.equal(run?.resumeSessionId, "sess-1", "the builder resumes with the findings");
  assert.match(run?.prompt ?? "", /R1 \(src\/api\.ts:12\)/);
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("a pending review written without a verdict recovers it from reviewerHeads (MET-230)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      body: "**harnessd review**: changes requested.",
      posted: true,
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  assert.equal(store.state.pendingReview, undefined);
  assert.ok(
    t.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the recovered verdict sends the part back",
  );
  assert.deepEqual(store.state.qaFeedback[fx.part.id]?.failing, [
    "R1 (src/api.ts:12) The loop reads the file on every tick.",
  ]);
  assert.equal(
    store.state.reviewFailures?.[fx.part.id],
    1,
    "the send-back counts one review round",
  );
  assert.ok(
    !t.logs.some((line) => line.includes("review failed")),
    "a recovered verdict is never a run failure",
  );
  assert.match(
    t.linear.comments.find((comment) => comment.key === fx.part.key)?.body ?? "",
    /R1 \(src\/api\.ts:12\)/,
  );
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a pending review with no matching recorded head is dropped with one line (MET-230)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha6",
      body: "**harnessd review**: changes requested.",
      posted: true,
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  assert.equal(store.state.pendingReview, undefined, "the record is dropped");
  assert.equal(fx.part.state, "In Review", "nothing is settled from a missing verdict");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined, "no failure is counted");
  assert.equal(
    t.logs.filter((line) => line.includes("dropped the pending review")).length,
    1,
    "one log line",
  );
  t.adapter.pending[0]?.finish("cancelled");
  await t.loop.idle();
});

test("an unposted legacy review is validated before its comment is posted (MET-230)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha6",
      body: "**harnessd review**: changes requested.",
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  assert.equal(t.gh.reviews.length, 0, "the stale verdict is never published");
  assert.equal(store.state.pendingReview, undefined, "the unmatched record is dropped");
  assert.equal(fx.part.state, "In Review", "nothing is settled from it");
  assert.equal(
    t.logs.filter((line) => line.includes("dropped the pending review")).length,
    1,
    "one log line",
  );
});

test("a timed-out part move in a not-judged escalation is retried to Needs input (MET-230)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  t.adapter.pending[0]?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();
  assert.equal(fx.part.state, "In Review", "the first timeout re-queues the same head");

  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let down = true;
  fx.linear.moveTo = async (id, state) => {
    if (down && id === fx.part.id && state === "Needs input") {
      down = false;
      // The response times out before the move takes effect.
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the same head reviews again");
  t.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.part.state, "In Review", "the part move did not land");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined, "no review failure counted");
  const pending = store.state.pendingReviewSettle?.[fx.part.id];
  assert.ok(pending, "the unfinished escalation is saved");
  assert.deepEqual(pending?.done, [
    `comment on ${fx.parent.key}`,
    `move ${fx.parent.key} to Needs input`,
  ]);
  assert.equal(
    t.pings.filter((ping) => ping.includes("review not judged twice")).length,
    0,
    "the notice waits for the part move",
  );

  await t.loop.tick();

  assert.equal(fx.part.state, "Needs input", "the next tick finishes the part move");
  assert.equal(
    store.state.pendingReviewSettle?.[fx.part.id],
    undefined,
    "the record goes once every step is done",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("review not judged twice")).length,
    1,
    "the notice goes out after the retried move",
  );
});

test("a legacy failed-review escalation with no verdict finishes its remaining writes (MET-244, D-062)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  fx.state.pendingReviewSettle = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      error: "no verdict",
      done: [`comment on ${fx.parent.key}`],
    },
  };
  // Reload the legacy record from loop.json: it has no verdict, only the saved comment step.
  const store = memoryStore(parseLoopState(JSON.stringify(fx.state)));
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  assert.equal(fx.parent.state, "Needs input", "the parent move finishes");
  assert.equal(fx.part.state, "Needs input", "the part move finishes");
  assert.equal(
    t.linear.moves.some((move) => move.state === "Ready"),
    false,
    "the part is never re-queued",
  );
  assert.equal(
    t.adapter.tasks.length,
    0,
    "no review and no coordinator run answer a started legacy escalation",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("needs input (review needs input after the upgrade)"))
      .length,
    1,
    "one notice",
  );
  assert.equal(store.state.reviewFailures[fx.part.id], undefined, "the round count is cleared");
  assert.equal(
    store.state.reviewRunFailures?.[fx.part.id],
    undefined,
    "the failed-run count is cleared",
  );
  assert.equal(store.state.pendingReviewSettle, undefined, "the pending settle is deleted");
});

test("a restart replays a saved review decision with no second coordinator run and one notice (MET-243)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-redecision-"));
  roots.push(root);
  const fx = reviewFixture({ withQa: false });
  const decision = {
    decision: "escalate" as const,
    trigger: "money" as const,
    question: "May the fix spend the paid seat?",
    options: ["Spend it", "Re-plan with the free seat"],
    recommendation: "Re-plan with the free seat.",
  };
  const store = createFileLoopStore(root);
  await store.save(fx.state);
  const started = setup({
    config: ONE_AT_A_TIME,
    adapter: fakeAdapter({ reviewDecision: JSON.stringify(decision) }),
    linear: fx.linear,
    store,
  });
  started.gh.open(fx.part.key, 7);
  await started.loop.tick();

  // The escalation's parent comment lands, then the parent move times out, so the record holds
  // the saved decision and one done step.
  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let down = true;
  fx.linear.moveTo = async (id, state) => {
    if (down && id === fx.parent.id && state === "Needs input") {
      down = false;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  started.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await started.loop.idle();

  const saved = await store.load();
  assert.deepEqual(saved.pendingReviewSettle?.[fx.part.id]?.decision, decision, "durable");
  assert.equal(fx.parent.state, "In Progress", "the parent move did not land");
  assert.equal(fx.part.state, "In Review", "the part stays In Review until the settle");

  // The daemon restarts: a new loop and a new adapter read loop.json.
  const next = fakeAdapter();
  const second = setup({ config: ONE_AT_A_TIME, adapter: next, linear: fx.linear, store });
  second.gh.open(fx.part.key, 7);
  await second.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    next.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "the saved decision is replayed with no second coordinator run",
  );
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).length,
    1,
    "the parent comment is posted once",
  );
  assert.equal(
    second.pings.filter((ping) => ping.includes("needs a human (money)")).length,
    1,
    "the notice is sent once",
  );
  assert.equal(
    (await store.load()).pendingReviewSettle,
    undefined,
    "the replayed record is dropped",
  );
  assert.equal((await store.load()).pendingReview, undefined, "the PR record is dropped");
});

test("a retried review decision waits for a free run slot (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  fx.state.pendingReviewSettle = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      done: [],
    },
  };
  // A run this process cannot retire still owns the only slot: its issue is gone, so the
  // re-queue move fails and the entry stays.
  fx.state.inFlight = [
    {
      issueId: "gone-1",
      issueKey: "MET-999",
      role: "backend",
      agent: "backend",
      worktree: "",
      branch: "met-999",
      startedAt: "2026-11-27T10:00:00.000Z",
      pid: 1,
    },
  ];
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
  const store = memoryStore(fx.state);
  const t = setup({ config, linear: fx.linear, store });

  await t.loop.tick();

  const waiting = store.state.pendingReviewSettle?.[fx.part.id];
  assert.ok(waiting, "the settlement stays pending");
  assert.equal(waiting?.decision, undefined, "no decision is saved without a slot");
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "no coordinator run starts while every slot is busy",
  );
  assert.deepEqual(t.linear.comments, [], "no write goes out");
  assert.deepEqual(t.linear.moves, [], "no issue moves");
  assert.ok(
    t.logs.some((line) => line.includes("no run slot for the review decision")),
    t.logs.join("\n"),
  );

  // A restart with the slot free runs the decision and settles the round.
  store.state.inFlight = [];
  const next = fakeAdapter();
  const second = setup({ config, adapter: next, linear: fx.linear, store });
  await second.loop.tick();

  assert.ok(
    second.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the freed slot lets the round settle",
  );
  assert.deepEqual(store.state.reviewFailures, { [fx.part.id]: 1 });
  assert.equal(
    next.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    1,
    "the coordinator runs once a slot is free",
  );
  next.pending.at(-1)?.finish("cancelled");
  await second.loop.idle();
});

test("no coordinator harness keeps the review round pending with no writes (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  fx.state.pendingReviewSettle = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      done: [],
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store, extra: { adapters: {} } });

  await t.loop.tick();

  assert.equal(fx.part.state, "In Review", "the round waits, nothing is sent back");
  assert.ok(store.state.pendingReviewSettle?.[fx.part.id], "the settlement stays pending");
  assert.equal(
    store.state.pendingReviewSettle?.[fx.part.id]?.decision,
    undefined,
    "no fallback decision is saved",
  );
  assert.deepEqual(t.linear.comments, [], "no comment goes out");
  assert.deepEqual(t.linear.moves, [], "no issue moves");
  assert.deepEqual(t.pings, [], "no notice goes out");

  // The next run has the harness back: the saved round is decided and settled once.
  const next = fakeAdapter();
  const secondSetup = setup({ config: ONE_AT_A_TIME, adapter: next, linear: fx.linear, store });
  await secondSetup.loop.tick();

  assert.ok(
    secondSetup.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the round settles once a coordinator can run",
  );
  assert.equal(
    store.state.pendingReviewSettle?.[fx.part.id],
    undefined,
    "the record goes when the settle finishes",
  );
  assert.match(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).at(-1)?.body ?? "",
    /: fix/,
  );
  next.pending.at(-1)?.finish("cancelled");
  await secondSetup.loop.idle();
});

test("an upgrade finishes a legacy escalation without posting its comment twice (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/shape.ts",
    line: 4,
    severity: "blocking",
    why: "correctness",
    kind: "design",
    text: "This belongs in the review module, not the loop.",
  };
  const legacyComment = "**harnessd review**: the review found 1 blocking design finding.";
  // The old daemon posted the escalation comment, then its parent move timed out.
  await fx.linear.comment(fx.parent.id, legacyComment);
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      body: "**harnessd review**: changes requested.",
      verdict: "changes_requested",
      findings: [blocking],
      posted: true,
      done: [`comment on ${fx.parent.key}`],
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });

  await t.loop.tick();

  assert.equal(fx.parent.state, "Needs input", "the legacy escalation finishes");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).length,
    1,
    "the parent comment is not posted twice",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("review needs input after the upgrade")).length,
    1,
    "the remaining notice is sent once",
  );
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "no coordinator runs for a legacy escalation",
  );
  assert.equal(store.state.pendingReview, undefined, "the legacy record is dropped");
  assert.equal(store.state.pendingReviewSettle, undefined, "the settle record is dropped");
});

test("an upgrade keeps a legacy send-back's completed steps and posts no comment twice (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  const legacyComment = "**harnessd review**: changes requested on PR #7.";
  // The old daemon posted the part comment, then its Ready move timed out.
  await fx.linear.comment(fx.part.id, legacyComment);
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      body: "**harnessd review**: changes requested.",
      verdict: "changes_requested",
      findings: [blocking],
      posted: true,
      done: [`comment on ${fx.part.key}`],
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });

  await t.loop.tick();

  assert.ok(
    t.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the send-back finishes",
  );
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.part.key).length,
    1,
    "the completed part comment is not posted again",
  );
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1, "the round counts once");
  assert.equal(store.state.qaFeedback[fx.part.id]?.source, "review");
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("an upgrade finishes a started legacy send-back as fix even at the round cap (MET-243, MET-244)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 5 };
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  await fx.linear.comment(fx.part.id, "**harnessd review**: changes requested on PR #7.");
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      body: "**harnessd review**: changes requested.",
      verdict: "changes_requested",
      findings: [blocking],
      posted: true,
      done: [`comment on ${fx.part.key}`],
    },
  };
  const adapter = fakeAdapter({
    reviewDecision: JSON.stringify({
      decision: "escalate",
      trigger: "money",
      question: "May it spend the paid seat?",
      options: ["Spend it", "Re-plan"],
      recommendation: "Re-plan.",
    }),
  });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });

  await t.loop.tick();

  assert.ok(
    t.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the promised Ready move still happens",
  );
  assert.ok(
    !t.linear.moves.some((move) => move.state === "Needs input"),
    "an escalate reply cannot move a started legacy send-back",
  );
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "no coordinator run answers a legacy send-back",
  );
  assert.match(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).at(-1)?.body ?? "",
    /: fix/,
    "the parent comment records a fix round",
  );
  assert.equal(
    store.state.reviewFailures?.[fx.part.id],
    6,
    "the started legacy send-back counts its round at the cap",
  );
  assert.equal(store.state.qaFeedback[fx.part.id]?.source, "review");
  assert.equal(store.state.pendingReview, undefined);
  assert.equal(store.state.pendingReviewSettle, undefined);
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("an upgrade finishes a legacy send-back's Ready move with no coordinator harness (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  await fx.linear.comment(fx.part.id, "**harnessd review**: changes requested on PR #7.");
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.pendingReview = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      body: "**harnessd review**: changes requested.",
      verdict: "changes_requested",
      findings: [blocking],
      posted: true,
      done: [`comment on ${fx.part.key}`],
    },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store, extra: { adapters: {} } });

  await t.loop.tick();

  assert.ok(
    t.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the Ready move finishes with no coordinator harness",
  );
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.part.key).length,
    1,
    "the completed part comment is not posted again",
  );
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1, "the round counts once");
  assert.equal(store.state.qaFeedback[fx.part.id]?.source, "review");
  assert.equal(store.state.pendingReview, undefined);
  assert.equal(store.state.pendingReviewSettle, undefined);
});

test("a blocking code finding sends the part back and the next run resumes the builder (MET-225, D-046)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.part.description += "\n\n**Verify**\n- `pnpm test` → exit 0";
  const state = fx.state;
  state.sessions = {
    [fx.part.id]: {
      harness: "claude-code",
      sessionId: "sess-1",
      worktree: `/wt/${fx.part.key}`,
      branch: fx.part.key.toLowerCase(),
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  const adapter = fakeAdapter({ canResume: true });
  const store = memoryStore(state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "a blocking code finding sends the part back");
  assert.deepEqual(store.state.reviewFailures, { [fx.part.id]: 1 });
  assert.deepEqual(store.state.qaFeedback[fx.part.id], {
    source: "review",
    prUrl: "https://github.test/o/r/pull/7",
    reviewUrl: "https://github.test/o/r/pull/7#review-1",
    failing: ["R1 (src/api.ts:12) The loop reads the file on every tick."],
    hints: [{ id: "R1", hint: "Fix R1." }],
  });
  assert.match(
    t.linear.comments.at(-1)?.body ?? "",
    /- R1 \(src\/api\.ts:12\) The loop reads the file on every tick\./,
  );

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the builder runs next");
  const run = t.adapter.runs().at(-1);
  assert.equal(run?.id, `${fx.part.key}-1`);
  assert.equal(run?.resumeSessionId, "sess-1", "the builder's own session resumes");
  assert.match(run?.prompt ?? "", /R1 \(src\/api\.ts:12\)/);
  assert.match(run?.prompt ?? "", /Fix only these findings/);
  assert.match(run?.prompt ?? "", /Run each command before you finish:\n- `pnpm test` → exit 0/);
  assert.match(run?.prompt ?? "", /Do not commit, push or open a PR/);
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("a re-review checks only the saved findings and sends back only the open one (MET-234, D-061)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-rereview-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const branch = "met-234-api";
  git(repo, "checkout", "-q", "-b", branch);
  await writeFile(join(repo, "api.ts"), "export const cache = [];\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 1");
  const sha7 = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "api.ts"), "export const cache = new Map();\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 2");
  const sha8 = git(repo, "rev-parse", "HEAD");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: [
      partMarker("backend"),
      "",
      "**Goal**",
      "Ship the API.",
      "",
      "**Done when**",
      "- [ ] Works",
      "",
      "**Size**: S",
    ].join("\n"),
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: "qa-1",
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.shipped = {
    [part.id]: {
      key: part.key,
      branch,
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:01:00.000Z",
    },
  };
  const blocking: ReviewFinding = {
    file: "api.ts",
    line: 1,
    severity: "blocking",
    why: "security", // keeps the D-062 path (D-095)
    kind: "code",
    text: "The cache grows without a limit.",
  };
  state.reviewerHeads = {
    [part.id]: {
      sha: sha7,
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  state.reviewFailures = { [part.id]: 1 };
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 1, qa_max_failures: 3 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const store = memoryStore(state);
  const t = setup({ config, linear, worktrees, store });
  const opened = t.gh.open(part.key, 7, branch);
  opened.headRefOid = sha8;

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  let pending = t.adapter.pending[0];
  for (let i = 0; i < 200 && pending === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    pending = t.adapter.pending[0];
  }
  assert.ok(pending, "the re-review run started");
  const run = pending.task;
  assert.match(run.prompt, /## Delta since the last review/, "the re-review prompt");
  assert.match(run.prompt, /R1 \(api\.ts:1\) The cache grows without a limit\./);
  assert.match(
    run.prompt,
    /Raise a new blocking finding only for code in the delta that breaks a named Done-when item/,
  );
  assert.doesNotMatch(run.prompt, /src\/x\.ts/, "the full PR diff is left out");
  assert.doesNotMatch(run.prompt, /## Senior-dev rubric/, "the rubric is left out");

  pending.finish(
    "ok",
    undefined,
    JSON.stringify({
      decision: "changes_requested",
      saved: [{ id: "R1", fixed: false, evidence: "The cache is still unbounded." }],
      findings: [],
    }),
  );
  await t.loop.idle();

  assert.equal(part.state, "Ready", "the part is sent back");
  assert.equal(store.state.reviewFailures?.[part.id], 2, "the re-review counts one round");
  assert.deepEqual(store.state.qaFeedback[part.id]?.failing, [
    "R1 (api.ts:1) The cache grows without a limit. (not fixed: The cache is still unbounded.)",
  ]);
  assert.equal(store.state.reviewerHeads?.[part.id]?.sha, sha8, "the new head is saved");
  assert.deepEqual(store.state.reviewerHeads?.[part.id]?.findings, [
    { ...blocking, evidence: "The cache is still unbounded." },
  ]);
  assert.match(
    t.gh.reviews.at(-1)?.body ?? "",
    /R1 \(api\.ts:1\): not fixed: The cache is still unbounded\./,
  );
});

test("a re-review with no readable delta falls back to the full review (MET-234, D-061)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(fx.state) });
  const opened = t.gh.open(fx.part.key, 7);
  opened.headRefOid = "sha8";

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  const pending = await nextRun(t.adapter);
  assert.match(pending.task.prompt, /## Diff/, "the full review keeps the full diff");
  assert.match(pending.task.prompt, /## Earlier blocking findings \(1\)/);
  assert.match(pending.task.prompt, /src\/api\.ts:12/, "the earlier finding is listed");
  assert.ok(
    t.logs.includes(`${fx.part.key}: no review delta, full review`),
    "the fallback is logged once",
  );

  pending.finish("ok", undefined, JSON.stringify({ decision: "approve", findings: [] }));
  await t.loop.idle();
  assert.equal(t.gh.reviews.at(-1)?.commitId, "sha8");
});

test("an escalated review's moved head gets a full first review, not a delta (MET-234, D-061)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-rereview-escalated-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const branch = "met-234-escalated";
  git(repo, "checkout", "-q", "-b", branch);
  await writeFile(join(repo, "api.ts"), "export const cache = [];\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 1");
  const sha7 = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "api.ts"), "export const cache = new Map();\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 2");
  const sha8 = git(repo, "rev-parse", "HEAD");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: [
      partMarker("backend"),
      "",
      "**Goal**",
      "Ship the API.",
      "",
      "**Done when**",
      "- [ ] Works",
      "",
      "**Size**: S",
    ].join("\n"),
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: "qa-1",
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.shipped = {
    [part.id]: {
      key: part.key,
      branch,
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:01:00.000Z",
    },
  };
  const blocking: ReviewFinding = {
    file: "api.ts",
    line: 1,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The cache grows without a limit.",
  };
  state.reviewerHeads = {
    [part.id]: {
      sha: sha7,
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  // The escalation deleted the failure count; a human moved the part back to In Review.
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
  const t = setup({ config, linear, worktrees, store: memoryStore(state) });
  const opened = t.gh.open(part.key, 7, branch);
  opened.headRefOid = sha8;

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  let pending = t.adapter.pending[0];
  for (let i = 0; i < 200 && pending === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    pending = t.adapter.pending[0];
  }
  assert.ok(pending, "the review run started");
  assert.match(pending.task.prompt, /## Diff/, "the full diff is used");
  assert.match(pending.task.prompt, /src\/x\.ts/, "the full PR diff, not the old delta");
  assert.doesNotMatch(pending.task.prompt, /## Delta since the last review/);
  assert.doesNotMatch(
    pending.task.prompt,
    /## Earlier blocking findings/,
    "the escalated head is not passed as since",
  );

  pending.finish("ok", undefined, JSON.stringify({ decision: "approve", findings: [] }));
  await t.loop.idle();
});

test("the review after a fix round is still a re-review (MET-243, D-061)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-rereview-fix-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const branch = "met-243-api";
  git(repo, "checkout", "-q", "-b", branch);
  await writeFile(join(repo, "api.ts"), "export const cache = [];\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 1");
  const sha7 = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "api.ts"), "export const cache = new Map();\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 2");
  const sha8 = git(repo, "rev-parse", "HEAD");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: [
      partMarker("backend"),
      "",
      "**Goal**",
      "Ship the API.",
      "",
      "**Done when**",
      "- [ ] Works",
      "",
      "**Size**: S",
    ].join("\n"),
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: "qa-1",
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.shipped = {
    [part.id]: {
      key: part.key,
      branch,
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:01:00.000Z",
    },
  };
  const blocking: ReviewFinding = {
    file: "api.ts",
    line: 1,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The cache grows without a limit.",
  };
  // What a fix send-back leaves: the saved finding at the old head, one counted failure and
  // the builder's new head (MET-243).
  state.reviewerHeads = {
    [part.id]: {
      sha: sha7,
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  state.reviewFailures = { [part.id]: 1 };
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
  const t = setup({ config, linear, worktrees, store: memoryStore(state) });
  const opened = t.gh.open(part.key, 7, branch);
  opened.headRefOid = sha8;

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  let pending = t.adapter.pending[0];
  for (let i = 0; i < 200 && pending === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    pending = t.adapter.pending[0];
  }
  assert.ok(pending, "the review run started");
  assert.match(pending.task.prompt, /## Delta since the last review/, "still a re-review");
  assert.match(pending.task.prompt, /## Saved findings \(1\)/);
  assert.match(pending.task.prompt, /R1 \(api\.ts:1\) The cache grows without a limit\./);
  assert.doesNotMatch(pending.task.prompt, /## Senior-dev rubric/);

  pending.finish("cancelled");
  await t.loop.idle();
});

test("a legacy confirmed send-back still gets a re-review on its next head (MET-244, D-062)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-legacy-rereview-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const branch = "met-244-api";
  git(repo, "checkout", "-q", "-b", branch);
  await writeFile(join(repo, "api.ts"), "export const cache = [];\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 1");
  const savedHead = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "api.ts"), "export const cache = new Map();\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "round 2");
  const nextHead = git(repo, "rev-parse", "HEAD");
  const worktrees = createGitWorktrees({ repoDir: repo, root: join(root, "worktrees") });

  const linear = new FakeLinear();
  const parent = linear.add({ title: "P", state: "In Progress", description: BODY("M") });
  const part = linear.add({
    title: "API",
    parentId: parent.id,
    state: "In Review",
    description: [
      partMarker("backend"),
      "",
      "**Goal**",
      "Ship the API.",
      "",
      "**Done when**",
      "- [ ] Works",
      "",
      "**Size**: S",
    ].join("\n"),
  });
  const state = emptyLoopState();
  state.splits = {
    [parent.id]: {
      key: parent.key,
      parts: [part.id],
      qa: "qa-1",
      at: "2026-11-23T10:00:00.000Z",
    },
  };
  state.shipped = {
    [part.id]: {
      key: part.key,
      branch,
      prUrl: "https://github.test/o/r/pull/7",
      at: "2026-11-23T10:01:00.000Z",
    },
  };
  const blocking: ReviewFinding = {
    file: "api.ts",
    line: 1,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The cache grows without a limit.",
  };
  state.reviewerHeads = {
    [part.id]: {
      sha: savedHead,
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  // A pre-split file: mixed reviewFailures, no reviewRunFailures key.
  state.reviewFailures = { [part.id]: 3 };
  state.qaFeedback = {
    [part.id]: { source: "review", failing: ["R1 (api.ts:1) The cache grows without a limit."] },
  };
  const raw = JSON.parse(JSON.stringify(state));
  delete raw.reviewRunFailures;
  const legacy = parseLoopState(JSON.stringify(raw));
  assert.equal(legacy.reviewFailures[part.id], 1, "a confirmed legacy send-back keeps one round");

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
  const t = setup({ config, linear, worktrees, store: memoryStore(legacy) });
  const opened = t.gh.open(part.key, 7, branch);
  opened.headRefOid = nextHead;

  assert.deepEqual((await t.loop.tick()).dispatched, [part.key]);
  let pending = t.adapter.pending[0];
  for (let i = 0; i < 200 && pending === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    pending = t.adapter.pending[0];
  }
  assert.ok(pending, "the re-review run started");
  assert.match(
    pending.task.prompt,
    /## Delta since the last review/,
    "the next head is a re-review",
  );
  assert.match(pending.task.prompt, /export const cache = new Map\(\);/);
  assert.match(pending.task.prompt, /## Saved findings \(1\)/);
  assert.match(pending.task.prompt, /R1 \(api\.ts:1\) The cache grows without a limit\./);

  pending.finish("cancelled");
  await t.loop.idle();
});

test("a nit never sends a part back (MET-225)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const nit: ReviewFinding = {
    file: "src/api.ts",
    line: 9,
    severity: "nit",
    kind: "design",
    text: "The name hides the seam.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [nit] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "an approve with a nit leaves the part alone");
  assert.equal(store.state.qaFeedback[fx.part.id], undefined);
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined);
  assert.equal(store.state.reviewFailures[fx.part.id], undefined);
  assert.deepEqual((await t.loop.tick()).dispatched, [], "no builder run starts");
});

test("a blocking design finding is sent back as a fix with the coordinator's hint (MET-243, D-059)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.part.description += "\n\n**Verify**\n- `pnpm test` → exit 0";
  fx.state.sessions = {
    [fx.part.id]: {
      harness: "claude-code",
      sessionId: "sess-1",
      worktree: `/wt/${fx.part.key}`,
      branch: fx.part.key.toLowerCase(),
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  const adapter = fakeAdapter({
    canResume: true,
    reviewDecision: JSON.stringify({
      decision: "fix",
      findings: [{ id: "R1", hint: "Move the design into the review module." }],
    }),
  });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const design: ReviewFinding = {
    file: "src/shape.ts",
    line: 4,
    severity: "blocking",
    why: "correctness",
    kind: "design",
    text: "This belongs in the review module, not the loop.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [design] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "the coordinator's fix sends the part back");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1);
  assert.deepEqual(store.state.qaFeedback[fx.part.id], {
    source: "review",
    prUrl: "https://github.test/o/r/pull/7",
    reviewUrl: "https://github.test/o/r/pull/7#review-1",
    failing: ["R1 (src/shape.ts:4) This belongs in the review module, not the loop."],
    hints: [{ id: "R1", hint: "Move the design into the review module." }],
  });
  const parentComment = t.linear.comments.filter((c) => c.key === fx.parent.key).at(-1)?.body ?? "";
  assert.match(parentComment, /round 1 of 6 on .* PR #7: fix/);
  assert.match(parentComment, /R1 \(src\/shape\.ts:4\) This belongs in the review module/);
  assert.match(parentComment, /hint: Move the design into the review module\./);

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the builder resumes next");
  const run = t.adapter.runs().at(-1);
  assert.equal(run?.resumeSessionId, "sess-1", "the builder's own session resumes");
  assert.match(run?.prompt ?? "", /R1 \(src\/shape\.ts:4\)/);
  assert.match(run?.prompt ?? "", /hint: Move the design into the review module\./);
  t.adapter.pending.at(-1)?.finish("ok");
  await t.loop.idle();
});

test("a round-2 non-security finding files follow-ups and the part goes on to QA (D-095)", async () => {
  const fx = reviewFixture();
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const findings: ReviewFinding[] = [
    {
      file: "src/api.ts",
      line: 12,
      severity: "blocking",
      why: "correctness",
      kind: "code",
      text: "The loop reads the file on every tick.",
    },
    {
      file: "src/shape.ts",
      line: 4,
      severity: "blocking",
      why: "scope",
      kind: "design",
      text: "This belongs in the review module.",
    },
  ];
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "the part stays In Review for QA");
  assert.equal(fx.parent.state, "In Progress", "the parent does not move");
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "no coordinator run starts",
  );
  assert.equal(fx.linear.created.length, 2, "one Backlog follow-up per finding");
  assert.deepEqual(
    fx.linear.created.map((key) => fx.linear.byKey(key).state),
    ["Backlog", "Backlog"],
  );
  const first = fx.linear.byKey(fx.linear.created[0] as string);
  assert.equal(first.title, `${fx.parent.key} review follow-up: src/api.ts:12`);
  assert.match(first.description, /\*\*Why\*\*\nThe loop reads the file on every tick\./);
  assert.match(first.description, /Why: correctness/);
  assert.match(
    first.description,
    /\*\*Done when\*\*\n- \[ \] The finding is fixed at src\/api\.ts:12\./,
  );
  assert.match(first.description, new RegExp(`\\*\\*Spec links\\*\\*\\n- ${fx.parent.key}: `));
  assert.match(first.description, /- PR: https:\/\/github\.test\/o\/r\/pull\/7/);
  assert.match(first.description, /\*\*Size\*\*: S/);
  assert.equal(first.parentId, undefined, "not a sub-issue");

  const head = store.state.reviewerHeads?.[fx.part.id];
  assert.equal(head?.verdict, "approved", "the reviewer head is approved");
  assert.equal(head?.sha, "sha7");
  assert.deepEqual(head?.followUps, fx.linear.created);
  assert.deepEqual(head?.findings, [], "only nits stay on the head");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1, "no review failure is counted");

  const note = t.gh.prComments.at(-1);
  assert.equal(note?.number, 7);
  assert.match(
    note?.body ?? "",
    new RegExp(`${fx.linear.created[0]}: src/api\\.ts:12 \\(correctness\\) The loop reads`),
  );
  assert.match(
    note?.body ?? "",
    new RegExp(`${fx.linear.created[1]}: src/shape\\.ts:4 \\(scope\\)`),
  );
  assert.match(note?.body ?? "", /goes on to QA with these findings filed as follow-ups/);
  assert.ok(
    t.logs.includes(
      `${fx.part.key}: review round 2 left 2 finding(s), filed as follow-ups, on to QA`,
    ),
    t.logs.join("\n"),
  );

  assert.deepEqual(
    (await t.loop.tick()).dispatched,
    [fx.qa?.key],
    "QA starts on the approved head",
  );
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

test("a round-2 security finding keeps the coordinator path and files nothing (D-095)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/auth.ts",
    line: 9,
    severity: "blocking",
    why: "security",
    kind: "code",
    text: "The token is logged.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "the coordinator's fix sends the part back");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 2, "the round is counted");
  assert.equal(fx.linear.created.length, 0, "no follow-up is filed");
  assert.equal(t.gh.prComments.length, 0, "no follow-up note is posted");
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    1,
    "the coordinator decides the security finding",
  );
  assert.equal(store.state.reviewerHeads?.[fx.part.id]?.verdict, "changes_requested");
  assert.equal(store.state.reviewerHeads?.[fx.part.id]?.followUps, undefined);
});

test("a replayed follow-up settle files no duplicate issue after a restart (D-095)", async () => {
  // No QA sub-issue, so idle does not wait on the QA run the settle unblocks.
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "done_when",
    kind: "code",
    text: "The Done-when item has no test.",
  };
  // The issue is filed, then the PR note fails in transport: the settle stays pending.
  t.gh.setCommentError(new Error("fetch failed"));
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.linear.created.length, 1, "the issue is filed before the note");
  assert.equal(store.state.pendingReviewSettle?.[fx.part.id]?.followUp, true);
  assert.equal(store.state.reviewerHeads?.[fx.part.id]?.verdict, "changes_requested");

  // A restart replays the saved follow-up decision: the done step skips the issue.
  t.gh.setCommentError(undefined);
  await t.loop.tick();
  await t.loop.idle();

  assert.equal(fx.linear.created.length, 1, "no duplicate issue is filed");
  assert.equal(t.gh.prComments.length, 1, "the note posts once");
  assert.equal(store.state.reviewerHeads?.[fx.part.id]?.verdict, "approved");
  assert.equal(store.state.pendingReviewSettle?.[fx.part.id], undefined, "the settle finishes");
});

test("review round 6 at limits.max_review_rounds escalates with no coordinator run (MET-244, D-062)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 5 };
  fx.state.qaFeedback = {
    [fx.part.id]: { source: "review", failing: ["R1 (src/old.ts:1) Still open."] },
  };
  const adapter = fakeAdapter({
    reviewDecision: JSON.stringify({
      decision: "fix",
      findings: [{ id: "R1", hint: "This must not run at the cap." }],
    }),
  });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "security", // keeps the D-062 path (D-095)
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.reviewFailures[fx.part.id], undefined, "the round count is cleared");
  assert.equal(
    store.state.reviewRunFailures?.[fx.part.id],
    undefined,
    "the failed-run count is clear",
  );
  assert.equal(store.state.qaFeedback[fx.part.id], undefined, "the review feedback is cleared");
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "no coordinator run starts at the round cap",
  );
  const parentComment = t.linear.comments.filter((c) => c.key === fx.parent.key).at(-1)?.body ?? "";
  assert.match(
    parentComment,
    /round 6 of 6 on .* \[PR #7\]\(https:\/\/github\.test\/o\/r\/pull\/7\): review round cap reached/,
  );
  assert.match(parentComment, /`limits\.max_review_rounds` \(6\)/);
  assert.match(parentComment, /R1 \(src\/api\.ts:12\) The loop reads the file on every tick\./);
  assert.equal(
    t.pings.filter((ping) => ping.includes("needs input (review round cap reached)")).length,
    1,
    "one notice with the cap reason",
  );
});

test("a cap escalation whose parent move fails retries with the cap reason (MET-244, D-062)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 5 };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const moveTo = fx.linear.moveTo.bind(fx.linear);
  let down = true;
  fx.linear.moveTo = async (id, state) => {
    if (down && id === fx.parent.id && state === "Needs input") {
      down = false;
      throw new Error("fetch failed");
    }
    return moveTo(id, state);
  };
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "security", // keeps the D-062 path (D-095)
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  const saved = store.state.pendingReviewSettle?.[fx.part.id];
  assert.equal(saved?.roundCap, true, "the cap decision is saved before the first write");
  assert.deepEqual(saved?.done, [`comment on ${fx.parent.key}`], "the comment is the done step");
  assert.equal(fx.parent.state, "In Progress", "the parent move did not land");
  assert.equal(fx.part.state, "In Review", "the part move waits");
  assert.equal(t.pings.length, 0, "no notice before the moves finish");

  await t.loop.tick();

  assert.equal(fx.parent.state, "Needs input");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(
    fx.linear.comments.filter((comment) => comment.key === fx.parent.key).length,
    1,
    "the parent comment is posted once",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("needs input (review round cap reached)")).length,
    1,
    "the retry sends the cap reason",
  );
  assert.equal(
    t.pings.filter((ping) => ping.includes("after the upgrade")).length,
    0,
    "a saved cap decision is never read as a legacy escalation",
  );
  assert.equal((await store.load()).pendingReviewSettle, undefined, "the record goes when done");
  // The retried move records the cap for both issues (MET-440).
  const records = (await store.load()).needsInput ?? {};
  for (const id of [fx.parent.id, fx.part.id]) {
    assert.match(
      records[id]?.reason ?? "",
      new RegExp(`^Review round cap reached on ${fx.part.key}: the review sent it back`),
    );
    assert.equal(
      records[id]?.next,
      `Move ${fx.part.key} to In Review and ${fx.parent.key} to In Progress to retry.`,
    );
    assert.ok(!Number.isNaN(Date.parse(records[id]?.at ?? "")), "an ISO time");
  }
});

test("a saved fix replays as a send-back after the cap is lowered (MET-244, D-062)", async () => {
  const fx = reviewFixture({ withQa: false });
  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  fx.state.reviewFailures = { [fx.part.id]: 5 };
  fx.state.pendingReviewSettle = {
    [fx.part.id]: {
      partId: fx.part.id,
      partKey: fx.part.key,
      parentId: fx.parent.id,
      prNumber: 7,
      prUrl: "https://github.test/o/r/pull/7",
      head: "sha7",
      verdict: "changes_requested",
      findings: [blocking],
      decision: { decision: "fix", hints: [{ id: "R1", hint: "Fix it." }] },
      done: [],
    },
  };
  const config = mergeLayers([
    {
      scope: "repo",
      dir: "/repo/.harnessd",
      settings: { limits: { max_concurrent: 1, max_review_rounds: 3 } },
      agents: {},
      rules: [],
      skills: [],
      mcp: {},
      skillSettings: {},
    },
  ]);
  const store = memoryStore(fx.state);
  const t = setup({ config, linear: fx.linear, store });

  await t.loop.tick();

  assert.ok(
    t.linear.moves.some((move) => move.key === fx.part.key && move.state === "Ready"),
    "the saved fix keeps its send-back route",
  );
  assert.equal(
    t.linear.moves.some((move) => move.state === "Needs input"),
    false,
    "no escalation overrides the saved fix",
  );
  assert.equal(fx.parent.state, "In Progress", "the parent is left alone");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 6, "the replayed round is counted");
  assert.deepEqual(store.state.qaFeedback[fx.part.id]?.hints, [{ id: "R1", hint: "Fix it." }]);
  assert.equal(
    t.adapter.tasks.filter((task) => task.id.includes("-review-decision-r")).length,
    0,
    "no second coordinator run",
  );
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a D-011 trigger escalates with the question, options and recommendation on the parent (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const adapter = fakeAdapter({
    reviewDecision: JSON.stringify({
      decision: "escalate",
      trigger: "public_api_data_model_or_protected_path",
      question: "May the part change the public API of the review module?",
      options: ["Change the public API", "Keep it internal and re-plan"],
      recommendation: "Keep it internal and re-plan the part.",
    }),
  });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const design: ReviewFinding = {
    file: "src/shape.ts",
    line: 4,
    severity: "blocking",
    why: "correctness",
    kind: "design",
    text: "This belongs in the review module, not the loop.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [design] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.qaFeedback[fx.part.id], undefined, "nothing goes to the builder");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined, "the escalation clears it");
  assert.equal(store.state.reviewFailures[fx.part.id], undefined, "the round count is cleared");
  const comments = t.linear.comments.filter((c) => c.key === fx.parent.key);
  assert.equal(comments.length, 1, "one parent comment");
  const body = comments[0]?.body ?? "";
  assert.match(body, /escalate \(`public_api_data_model_or_protected_path`\)/);
  assert.match(body, /Trigger: changes a public API, the data model or a protected path/);
  assert.match(body, /Question: May the part change the public API of the review module\?/);
  assert.match(body, /- Change the public API\n- Keep it internal and re-plan/);
  assert.match(body, /Recommendation: Keep it internal and re-plan the part\./);
  assert.equal(
    t.pings.filter((ping) =>
      ping.includes("needs a human (public_api_data_model_or_protected_path)"),
    ).length,
    1,
    "one notice",
  );
});

test("a design finding that needs a data model change escalates under D-011 (MET-244, D-062)", async () => {
  const fx = reviewFixture({ withQa: false });
  const adapter = fakeAdapter({
    reviewDecision: JSON.stringify({
      decision: "escalate",
      trigger: "public_api_data_model_or_protected_path",
      question: "May the fix add a field to the persisted loop state?",
      options: ["Change the data model", "Keep the model and re-plan"],
      recommendation: "Keep the model and re-plan the part.",
    }),
  });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const design: ReviewFinding = {
    file: "src/state.ts",
    line: 42,
    severity: "blocking",
    why: "correctness",
    kind: "design",
    text: "The fix needs a new persisted field on LoopState.",
  };
  const reviewRun = t.adapter.pending[0];
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [design] }),
  );
  await t.loop.idle();

  const decisionTask = t.adapter.tasks.find((task) => task.id.includes("-review-decision-r"));
  assert.ok(decisionTask, "the coordinator decided the design finding");
  assert.match(decisionTask.prompt, /The fix needs a new persisted field on LoopState\./);
  assert.match(decisionTask.prompt, /D-011 escalation triggers/);

  assert.equal(reviewRun?.task.readOnly, true, "the reviewer edits nothing");
  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.qaFeedback[fx.part.id], undefined, "nothing goes to the builder");
  const body = t.linear.comments.filter((c) => c.key === fx.parent.key).at(-1)?.body ?? "";
  assert.match(body, /escalate \(`public_api_data_model_or_protected_path`\)/);
  assert.match(body, /Trigger: changes a public API, the data model or a protected path/);
  assert.match(body, /Question: May the fix add a field to the persisted loop state\?/);
  assert.match(body, /- Change the data model\n- Keep the model and re-plan/);
  assert.match(body, /Recommendation: Keep the model and re-plan the part\./);
  assert.equal(
    t.pings.filter((ping) =>
      ping.includes("needs a human (public_api_data_model_or_protected_path)"),
    ).length,
    1,
    "one notice",
  );
});

test("an escalation without a D-011 trigger is sent back as fix (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const adapter = fakeAdapter({
    reviewDecision: JSON.stringify({ decision: "escalate" }),
  });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "no trigger means a fix send-back");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1);
  assert.ok(
    t.logs.some((line) => line.includes("escalation without a D-011 trigger, sent back as fix")),
    t.logs.join("\n"),
  );
});

test("an invalid coordinator reply is sent back as fix (MET-243)", async () => {
  const fx = reviewFixture({ withQa: false });
  const adapter = fakeAdapter({ reviewDecision: "not a decision" });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, adapter, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "an unusable reply is still a fix send-back");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 1);
  assert.equal(store.state.qaFeedback[fx.part.id]?.hints, undefined, "no hints");
  assert.ok(
    t.logs.some((line) => line.includes("review decision failed")),
    t.logs.join("\n"),
  );
});

test("a second failed review asks the coordinator again instead of Needs input (MET-243, D-014)", async () => {
  const fx = reviewFixture({ withQa: false });
  const state = fx.state;
  state.reviewFailures = { [fx.part.id]: 1 };
  const store = memoryStore(state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  const blocking: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "security", // keeps the D-062 path (D-095)
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "changes_requested", findings: [blocking] }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "Ready", "the second failure is sent back, not escalated");
  assert.equal(fx.parent.state, "In Progress");
  assert.equal(store.state.reviewFailures?.[fx.part.id], 2, "the round count goes up");
  assert.match(
    t.linear.comments.filter((c) => c.key === fx.parent.key).at(-1)?.body ?? "",
    /round 2 of 6 on .* PR #7: fix/,
  );
});

test("a review run failure that is not a not-judged reason counts one review failure (MET-225, D-014)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  await t.loop.tick();

  // Approve with a blocking finding is a schema error, not one of D-052's not-judged cases.
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({
      decision: "approve",
      findings: [
        {
          file: "src/api.ts",
          line: 12,
          severity: "blocking",
          why: "correctness",
          kind: "code",
          text: "The loop reads the file on every tick.",
        },
      ],
    }),
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "the same head is re-queued");
  assert.equal(store.state.reviewerHeads?.[fx.part.id], undefined, "no verdict is recorded");
  assert.deepEqual(store.state.reviewRunFailures, { [fx.part.id]: 1 });
  assert.equal(store.state.reviewFailures?.[fx.part.id], undefined, "no round is counted");
  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the review runs again");
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a part at Done clears its review failures and rounds (MET-225, D-014, D-062)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  fx.state.reviewRunFailures = { [fx.part.id]: 1 };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  fx.part.state = "Done";

  await t.loop.tick();

  assert.equal(store.state.reviewFailures[fx.part.id], undefined);
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined);
  assert.equal(store.state.shipped?.[fx.part.id], undefined);
});

test("two not-judged reviews on one head go to Needs input with no review failure (MET-225, D-052)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  t.adapter.pending[0]?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "the first timeout re-queues the same head");
  assert.equal(store.state.reviewerHeads?.[fx.part.id], undefined);
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined, "no review failure counted");
  assert.ok(
    t.logs.includes(`${fx.part.key}: review not judged (timed out), re-queued`),
    t.logs.join("\n"),
  );

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the same head reviews again");
  t.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined);
  assert.equal(t.pings.filter((ping) => ping.includes("review not judged twice")).length, 1);
});

test("a turn-capped review re-queues once at double the cap with no counts (D-094)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  assert.equal(t.adapter.runs()[0]?.maxTurns, 30, "the S base cap");
  t.adapter.pending[0]?.finish(
    "error",
    "turn cap (30 turns)",
    undefined,
    undefined,
    undefined,
    30,
    undefined,
    "turn_cap",
  );
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "the same head is re-queued");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined, "no review run failure");
  assert.equal(store.state.reviewFailures?.[fx.part.id], undefined, "no review round");
  assert.ok(
    t.logs.includes(
      `${fx.part.key}: review hit its turn cap (30 turns), retrying once at 60 turns`,
    ),
    t.logs.join("\n"),
  );

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key], "the review runs again");
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 60, "the retry doubles the cap");
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a second capped review at the doubled cap is re-queued once by the resolver (D-095)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "error",
    "turn cap (30 turns)",
    undefined,
    undefined,
    undefined,
    30,
    undefined,
    "turn_cap",
  );
  await t.loop.idle();

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 60, "the retry doubles the cap");
  t.adapter.pending
    .at(-1)
    ?.finish(
      "error",
      "turn cap (60 turns)",
      undefined,
      undefined,
      undefined,
      60,
      undefined,
      "turn_cap",
    );
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "the coordinator re-queues it instead of escalating");
  assert.equal(fx.parent.state, "In Progress");
  assert.deepEqual(store.state.triage?.autoResolved?.[fx.part.id], {
    head: "sha7",
    kind: "review_turn_cap",
  });
  assert.ok(
    t.logs.some((line) =>
      line.includes("review not judged on a turn cap, coordinator re-queued it"),
    ),
    t.logs.join("\n"),
  );
  assert.ok(
    t.pings.some((ping) => ping.includes("review not judged on a turn cap")),
    t.pings.join("\n"),
  );

  // A later not-judged run on the same head goes to Needs input as D-052 says.
  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  t.adapter.pending
    .at(-1)
    ?.finish(
      "error",
      "turn cap (60 turns)",
      undefined,
      undefined,
      undefined,
      60,
      undefined,
      "turn_cap",
    );
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(t.pings.filter((ping) => ping.includes("review not judged twice")).length, 1);
  // Both issues carry the reason with both caps, and the part to move (MET-440).
  const records = (await store.load()).needsInput ?? {};
  for (const id of [fx.parent.id, fx.part.id]) {
    assert.match(
      records[id]?.reason ?? "",
      new RegExp(
        `^Review was not judged twice on ${fx.part.key} PR #7 at \\S*: turn cap \\(30 turns\\); turn cap \\(60 turns\\)`,
      ),
    );
    assert.equal(
      records[id]?.next,
      `Move ${fx.part.key} to In Review and ${fx.parent.key} to In Progress to retry.`,
    );
    assert.ok(!Number.isNaN(Date.parse(records[id]?.at ?? "")), "an ISO time");
  }
});

test("a resolver retry that times out on the same head goes to Needs input, not another re-queue (D-095)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "error",
    "turn cap (30 turns)",
    undefined,
    undefined,
    undefined,
    30,
    undefined,
    "turn_cap",
  );
  await t.loop.idle();

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  t.adapter.pending
    .at(-1)
    ?.finish(
      "error",
      "turn cap (60 turns)",
      undefined,
      undefined,
      undefined,
      60,
      undefined,
      "turn_cap",
    );
  await t.loop.idle();
  assert.equal(fx.part.state, "In Review", "the resolver re-queued it once");
  assert.deepEqual(store.state.triage?.autoResolved?.[fx.part.id], {
    head: "sha7",
    kind: "review_turn_cap",
  });

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  t.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(t.pings.filter((ping) => ping.includes("review not judged twice")).length, 1);
  assert.deepEqual((await t.loop.tick()).dispatched, [], "no second retry starts");
});

test("after a restart, a turn cap on a bound head goes to Needs input, not another retry (D-095)", async () => {
  const fx = reviewFixture({ withQa: false });
  fx.state.triage = {
    autoResolved: { [fx.part.id]: { head: "sha7", kind: "review_turn_cap" } },
  };
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 60, "the retry still runs at the doubled cap");
  t.adapter.pending
    .at(-1)
    ?.finish(
      "error",
      "turn cap (60 turns)",
      undefined,
      undefined,
      undefined,
      60,
      undefined,
      "turn_cap",
    );
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input");
  assert.equal(fx.parent.state, "Needs input");
  assert.equal(t.pings.filter((ping) => ping.includes("review not judged twice")).length, 1);
  assert.deepEqual((await t.loop.tick()).dispatched, [], "no second doubled-cap retry starts");
});

test("a doubled-cap review that times out is the first D-052 entry (D-094)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  t.adapter.pending[0]?.finish(
    "error",
    "turn cap (30 turns)",
    undefined,
    undefined,
    undefined,
    30,
    undefined,
    "turn_cap",
  );
  await t.loop.idle();

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 60);
  t.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.part.state, "In Review", "the doubled-cap timeout re-queues");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined);
  assert.ok(
    t.logs.includes(`${fx.part.key}: review not judged (timed out), re-queued`),
    t.logs.join("\n"),
  );

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  assert.equal(
    t.adapter.runs().at(-1)?.maxTurns,
    60,
    "after the retry, the head keeps the doubled cap",
  );
  t.adapter.pending.at(-1)?.finish("timeout", "budget of 1000ms exceeded");
  await t.loop.idle();

  assert.equal(fx.part.state, "Needs input", "the second not-judged run escalates");
  assert.equal(store.state.reviewRunFailures?.[fx.part.id], undefined);
});

test("a new PR head goes back to the base cap after a capped retry (D-094)", async () => {
  const fx = reviewFixture({ withQa: false });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();
  assert.equal(t.adapter.runs()[0]?.maxTurns, 30);
  t.adapter.pending[0]?.finish(
    "error",
    "turn cap (30 turns)",
    undefined,
    undefined,
    undefined,
    30,
    undefined,
    "turn_cap",
  );
  await t.loop.idle();

  const pr = t.gh.prs[fx.part.key];
  assert.ok(pr);
  pr.headRefOid = "sha8";

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  assert.equal(t.adapter.runs().at(-1)?.maxTurns, 30, "a new head starts at the base cap");
  t.adapter.pending.at(-1)?.finish("cancelled");
  await t.loop.idle();
});

test("a new head after a review reads only the sha..head delta (MET-225, D-060)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-review-delta-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "src.ts"), "export const first = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  const base = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "src.ts"), "export const first = 1;\nexport const delta = true;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "delta");
  const head = git(repo, "rev-parse", "HEAD");

  const fx = reviewFixture({ withQa: false });
  const earlier: ReviewFinding = {
    file: "src/cache.ts",
    line: 42,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The cache grows without a limit.",
  };
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: base,
      verdict: "approved",
      findings: [earlier],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  // An approved head that moved gets the delta review (D-060), not a re-review.
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  const worktrees: TaskWorktrees = {
    async create() {
      return { path: join(root, "builder"), branch: "b", resumed: false };
    },
    async checkout() {
      return { path: repo, branch: fx.part.key.toLowerCase(), resumed: false };
    },
    async remove() {
      return { removed: true };
    },
    async recover() {},
  };
  const t = setup({
    config: ONE_AT_A_TIME,
    linear: fx.linear,
    store: memoryStore(fx.state),
    worktrees,
  });
  const pr = t.gh.open(fx.part.key, 7);
  pr.headRefOid = head;

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  for (let i = 0; i < 100 && t.adapter.pending[0] === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const run = t.adapter.pending[0]?.task;
  assert.ok(run, "the review starts");
  assert.match(run.prompt, /## Delta since the last review/);
  assert.match(run.prompt, /export const delta = true;/);
  assert.doesNotMatch(run.prompt, /diff --git a\/src\/x\.ts/, "the full PR diff is left out");
  assert.match(run.prompt, /src\/cache\.ts:42/, "earlier blocking findings are listed");
  t.adapter.pending[0]?.finish("cancelled");
  await t.loop.idle();
});

test("a recorded sha that is not an ancestor falls back to the full PR diff (MET-225)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-review-fallback-"));
  roots.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { timeout: TEST_GIT_TIMEOUT_MS });
  await writeFile(join(repo, "src.ts"), "export const head = true;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "head");
  const head = git(repo, "rev-parse", "HEAD");

  const fx = reviewFixture({ withQa: false });
  const earlier: ReviewFinding = {
    file: "src/cache.ts",
    line: 42,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The cache grows without a limit.",
  };
  fx.state.reviewerHeads = {
    [fx.part.id]: {
      sha: "not-in-this-repo",
      verdict: "approved",
      findings: [earlier],
      at: "2026-11-27T10:00:00.000Z",
    },
  };
  // An approved head that moved still gets the delta attempt and its full-diff fallback.
  fx.state.reviewFailures = { [fx.part.id]: 1 };
  const worktrees: TaskWorktrees = {
    async create() {
      return { path: join(root, "builder"), branch: "b", resumed: false };
    },
    async checkout() {
      return { path: repo, branch: fx.part.key.toLowerCase(), resumed: false };
    },
    async remove() {
      return { removed: true };
    },
    async recover() {},
  };
  const t = setup({
    config: ONE_AT_A_TIME,
    linear: fx.linear,
    store: memoryStore(fx.state),
    worktrees,
  });
  const pr = t.gh.open(fx.part.key, 7);
  pr.headRefOid = head;

  assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
  for (let i = 0; i < 100 && t.adapter.pending[0] === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const run = t.adapter.pending[0]?.task;
  assert.ok(run, "the review starts");
  assert.match(run.prompt, /## Diff/);
  assert.doesNotMatch(run.prompt, /## Delta since the last review/);
  assert.match(run.prompt, /diff --git a\/src\/x\.ts/);
  assert.match(run.prompt, /src\/cache\.ts:42/, "earlier blocking findings are still listed");
  t.adapter.pending[0]?.finish("cancelled");
  await t.loop.idle();
});

for (const status of ["error", "timeout"] as const) {
  test(`a reviewer ${status} exposes the failed issue in the agents snapshot`, async () => {
    const fx = reviewFixture();
    const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(fx.state) });
    t.gh.open(fx.part.key, 7);
    assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
    t.adapter.pending[0]?.finish(status, "review harness failed");
    await t.loop.idle();

    const reviewer = agentsView(ONE_AT_A_TIME, t.loop.snapshot()).agents.find(
      (agent) => agent.role === "reviewer",
    );
    assert.deepEqual(reviewer?.runs, []);
    assert.equal(reviewer?.failed?.issueKey, fx.part.key);
    assert.ok(Number.isFinite(Date.parse(reviewer?.failed?.at ?? "")));

    assert.deepEqual((await t.loop.tick()).dispatched, [fx.part.key]);
    assert.equal(
      agentsView(ONE_AT_A_TIME, t.loop.snapshot()).agents.find((agent) => agent.role === "reviewer")
        ?.failed,
      undefined,
    );
    t.adapter.pending
      .at(-1)
      ?.finish("ok", undefined, JSON.stringify({ decision: "approve", findings: [] }));
    await t.loop.idle();
    assert.equal(t.loop.snapshot().failed?.reviewer, undefined);
  });
}

// --- review and QA scope per part (D-084) ----------------------------------------------

/** The review fixture with a part body that carries the plan's choice and files. */
function scopedFixture(scope: {
  review?: string;
  qa?: string;
  files?: string[];
  labels?: string[];
}) {
  const fx = reviewFixture();
  fx.part.description = [
    partMarker("backend"),
    "",
    "**Goal**",
    "Ship the API.",
    "",
    "**Done when**",
    "- [ ] Works",
    "",
    "**Files**",
    ...(scope.files ?? ["src/x.ts"]).map((f) => `- ${f}`),
    "",
    "**Verify**",
    "- `pnpm test` → passes",
    "",
    ...(scope.qa === undefined ? [] : [`**QA**: ${scope.qa}`]),
    ...(scope.review === undefined ? [] : [`**Review**: ${scope.review}`]),
    "",
    "**Size**: S",
  ].join("\n");
  fx.parent.labels = scope.labels ?? [];
  return fx;
}

test("a part with review no starts no reviewer run, posts no comment and records no head (D-084)", async () => {
  const fx = scopedFixture({ review: "no", qa: "repo" });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  const report = await t.loop.tick();

  assert.equal(
    t.adapter.runs().filter((task) => task.role === "reviewer").length,
    0,
    "no reviewer run",
  );
  assert.equal(t.gh.reviews.length, 0, "no reviewer comment");
  assert.equal(store.state.reviewerHeads?.[fx.part.id], undefined, "no reviewerHeads entry");
  assert.deepEqual(report.dispatched, [fx.qa?.key], "QA starts with no reviewer approval");
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

test("a review:no label on the parent skips the review, and a label added later applies (D-084)", async () => {
  const fx = scopedFixture({ review: "yes", qa: "repo" });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);
  fx.parent.labels = [" Review:No"];

  const report = await t.loop.tick();

  assert.equal(t.adapter.runs().filter((task) => task.role === "reviewer").length, 0);
  assert.deepEqual(report.dispatched, [fx.qa?.key]);
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});

test("review:no never skips the review of a part that touches a protected path (D-011, D-084)", async () => {
  const fx = scopedFixture({
    review: "yes",
    qa: "repo",
    files: [".github/workflows/release.yml"],
    labels: ["review:no"],
  });
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(fx.state) });
  t.gh.open(fx.part.key, 7);

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, [fx.part.key], "the reviewer still runs");
  assert.equal(t.adapter.runs()[0]?.role, "reviewer");
  assert.ok(
    t.logs.some((line) => line.includes("touches a protected path, review kept")),
    t.logs.join("\n"),
  );
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();
});

test("a part with QA none starts no QA run and goes to the merge gate once reviewed (D-084)", async () => {
  const fx = scopedFixture({ review: "yes", qa: "none" });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  const first = await t.loop.tick();
  assert.deepEqual(first.dispatched, [fx.part.key], "the review runs, QA does not");
  assert.equal(store.state.merges.length, 0, "review yes waits for the reviewer");
  t.adapter.pending[0]?.finish(
    "ok",
    undefined,
    JSON.stringify({ decision: "approve", findings: [] }),
  );
  await t.loop.idle();

  const next = await t.loop.tick();
  assert.deepEqual(next.dispatched, [], "no QA run");
  assert.equal(t.adapter.runs().filter((task) => task.role === "qa").length, 0, "no QA agent ran");
  const queued = store.state.merges.find((m) => m.prs.some((p) => p.partId === fx.part.id));
  const merged = t.gh.merges.length > 0;
  assert.ok(queued !== undefined || merged, "the part reached the merge gate");
  if (queued !== undefined) {
    assert.equal(queued.qaId, "", "an entry with no QA sub-issue");
    assert.equal(queued.prs[0]?.sha, "sha7");
  }
});

test("review no and QA none merge on green CI alone, with no review and no QA run (D-084)", async () => {
  const fx = scopedFixture({ review: "no", qa: "none", files: ["docs/a.md"] });
  const store = memoryStore(fx.state);
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store });
  t.gh.open(fx.part.key, 7);

  const report = await t.loop.tick();

  assert.deepEqual(report.dispatched, []);
  assert.equal(t.adapter.runs().length, 0, "no reviewer and no QA agent ran");
  assert.equal(t.gh.reviews.length, 0);
  assert.ok(
    t.gh.merges.length > 0 || store.state.merges.length > 0,
    "queued for the merge gate, which needs only green CI",
  );
});

test("a qa:none label added after the split cancels a QA sub-issue that covers no part (D-084)", async () => {
  const fx = scopedFixture({ review: "yes", qa: "repo", labels: ["qa:none"] });
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(fx.state) });
  t.gh.open(fx.part.key, 7);

  await t.loop.tick();

  assert.equal(fx.qa?.state, "Canceled");
  assert.equal(t.logs.filter((line) => line.includes("canceled, no part needs QA")).length, 1);
  assert.equal(t.adapter.runs().filter((task) => task.role === "qa").length, 0);
});

test("conflicting qa labels keep the plan choice and log once (D-084)", async () => {
  const fx = scopedFixture({ review: "no", qa: "repo", labels: ["qa:none", "qa:repo"] });
  const t = setup({ config: ONE_AT_A_TIME, linear: fx.linear, store: memoryStore(fx.state) });
  t.gh.open(fx.part.key, 7);

  const report = await t.loop.tick();
  await t.loop.tick();

  assert.deepEqual(report.dispatched, [fx.qa?.key], "the plan's repo QA runs");
  assert.equal(
    t.logs.filter((line) => line === `${fx.parent.key}: conflicting qa labels, plan choice kept`)
      .length,
    1,
    t.logs.join("\n"),
  );
  t.adapter.pending.at(-1)?.finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
});
