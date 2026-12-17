import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardIssue } from "@harnessd/shared";
import { emptyLoopState } from "./state.ts";
import { deriveStudio, type StudioSignals } from "./studio.ts";

const at = "2026-11-30T10:00:00.000Z";
const earlier = "2026-11-30T09:00:00.000Z";
const until = "2026-11-30T11:00:00.000Z";

function issue(id: string, state: string): BoardIssue {
  return {
    id,
    key: id,
    title: id,
    state,
    priority: 0,
    labels: [],
    url: "",
    blockedBy: [],
    updatedAt: at,
  };
}

function fixture(parentState = "In Progress", partState = "Ready"): StudioSignals {
  const state = emptyLoopState();
  state.splits = { parent: { key: "parent", parts: ["part", "next"], qa: "check", at } };
  return {
    state,
    issues: [issue("parent", parentState), issue("part", partState), issue("next", "Ready")],
    metrics: { tickets: {} },
    runs: [],
    heads: {},
    now: new Date(at),
  };
}

test("a waiting lane names its overlap or the slot holders (D-108)", () => {
  const input = fixture();
  input.parentWaits = new Map([
    ["parent", { kind: "overlap", with: "MET-2", files: ["src/b.ts", "src/a.ts"] }],
  ]);
  assert.deepEqual(deriveStudio(input).lanes[0]?.wait, {
    kind: "overlap",
    with: "MET-2",
    file: "src/a.ts",
  });
  input.parentWaits = new Map([["parent", { kind: "slot", holders: ["MET-2", "MET-3"] }]]);
  assert.deepEqual(deriveStudio(input).lanes[0]?.wait, {
    kind: "slot",
    holders: ["MET-2", "MET-3"],
  });

  // No wait word when the lane has an agent, a hold, Needs input or Blocked.
  input.runs = [
    { issueId: "part", issueKey: "part", agent: "builder", role: "backend", startedAt: at },
  ];
  assert.equal(deriveStudio(input).lanes[0]?.wait, undefined);
  input.runs = [];
  input.heldHarness = () => "codex";
  input.limits = [{ harness: "codex", until: "2026-11-30T11:00:00.000Z", backoff: false }];
  assert.equal(deriveStudio(input).lanes[0]?.wait, undefined);
  delete input.heldHarness;
  delete input.limits;
  const needsInput = fixture("Needs input");
  needsInput.parentWaits = input.parentWaits;
  assert.equal(deriveStudio(needsInput).lanes[0]?.wait, undefined);
  const blocked = fixture();
  blocked.parentWaits = input.parentWaits;
  const blockedIssue = blocked.issues[0];
  assert.ok(blockedIssue);
  blocked.issues[0] = { ...blockedIssue, blocked: "protected path" };
  assert.equal(deriveStudio(blocked).lanes[0]?.wait, undefined);
});

test("Plan begins with the grill and Ready parents without admission stay out", () => {
  const input = fixture("Ready");
  delete input.state.splits;
  input.issues.push(issue("queued", "Ready"));
  assert.deepEqual(deriveStudio(input).lanes, []);
  input.runs = [{ issueKey: "parent", agent: "planner", role: "coordinator", startedAt: earlier }];
  assert.deepEqual(deriveStudio(input).lanes, [
    {
      key: "parent",
      title: "parent",
      stop: "plan",
      agent: "planner",
      needsInput: false,
      blocked: false,
      stops: {},
      admittedAt: earlier,
    },
  ]);
});

test("Build waits with no agent and takes the first unmerged part", () => {
  const input = fixture("In Progress", "Done");
  input.runs = [
    { issueId: "next", issueKey: "next", agent: "builder", role: "backend", startedAt: at },
  ];
  assert.equal(deriveStudio(input).lanes[0]?.agent, "builder");
  input.runs = [];
  const lane = deriveStudio(input).lanes[0];
  assert.equal(lane?.stop, "build");
  assert.equal(lane?.agent, undefined);
  assert.deepEqual(lane?.stops, {});
});

test("Review waits for the one review pass and QA owns the head after it (D-102)", () => {
  const input = fixture("In Progress", "In Review");
  input.state.shipped = { part: { key: "part", branch: "branch", prUrl: "", at } };
  input.heads = { part: "new" };
  assert.equal(deriveStudio(input).lanes[0]?.stop, "review", "no review yet");
  input.state.reviewerHeads = {
    part: { sha: "new", verdict: "changes_requested", findings: [], at },
  };
  assert.equal(deriveStudio(input).lanes[0]?.stop, "review", "the fix is not pushed yet");
  input.state.reviewerHeads.part = { sha: "old", verdict: "changes_requested", findings: [], at };
  assert.equal(deriveStudio(input).lanes[0]?.stop, "qa", "the fixed head goes to QA");
  input.state.reviewerHeads.part = { sha: "old", verdict: "approved", findings: [], at };
  assert.equal(deriveStudio(input).lanes[0]?.stop, "qa", "no re-review after an approval");
  input.state.reviewerHeads.part = { sha: "new", verdict: "approved", findings: [], at };
  input.runs = [
    { issueId: "check", issueKey: "check", agent: "tester", role: "qa", startedAt: at },
  ];
  assert.equal(deriveStudio(input).lanes[0]?.stop, "qa");
  assert.equal(deriveStudio(input).lanes[0]?.agent, "tester");
  input.runs = [];
  input.state.reviewedHeads = { part: { sha: "new", verdict: "approved" } };
  assert.equal(deriveStudio(input).lanes[0]?.stop, "qa");
  assert.equal(deriveStudio(input).lanes[0]?.agent, undefined);
});

test("Needs input retains the lane and its last teammate, in admission order", () => {
  const input = fixture("Needs input");
  input.issues.push(issue("first", "In Progress"), issue("first-part", "Ready"));
  input.state.splits = {
    ...input.state.splits,
    first: { key: "first", parts: ["first-part"], qa: "first-qa", at: earlier },
  };
  input.metrics.tickets.parent = { lastAgent: "builder", stops: { build: earlier } };
  const lanes = deriveStudio(input).lanes;
  assert.deepEqual(
    lanes.map(({ key }) => key),
    ["first", "parent"],
  );
  assert.equal(lanes[1]?.needsInput, true);
  assert.equal(lanes[1]?.agent, "builder");
  assert.deepEqual(lanes[1]?.stops, { build: earlier });
});

test("a harness hold carries its optional reset, and triage carries its own backoff", () => {
  const input = fixture();
  input.heldHarness = (id) => (id === "part" ? "codex" : undefined);
  input.limits = [{ harness: "codex", until, backoff: false }];
  assert.deepEqual(deriveStudio(input).lanes[0]?.hold, { kind: "harness", until });
  input.limits = [{ harness: "codex", until, backoff: true }];
  assert.deepEqual(deriveStudio(input).lanes[0]?.hold, { kind: "harness" });
  input.state.triage = { backoff: { part: { until, ms: 60_000 } } };
  assert.deepEqual(deriveStudio(input).lanes[0]?.hold, { kind: "backoff", until });
  input.now = new Date(until);
  assert.equal(deriveStudio(input).lanes[0]?.stop, "build");
});

test("a self issue shows a build lane while its builder runs (D-110)", () => {
  const state = emptyLoopState();
  state.splits = { self: { key: "self", parts: ["self"], self: true, at } };
  const input: StudioSignals = {
    state,
    issues: [issue("self", "In Progress")],
    metrics: { tickets: {} },
    runs: [{ issueId: "self", issueKey: "self", agent: "builder", role: "backend", startedAt: at }],
    heads: {},
    now: new Date(at),
  };
  const lane = deriveStudio(input).lanes[0];
  assert.equal(lane?.key, "self");
  assert.equal(lane?.stop, "build");
  assert.equal(lane?.agent, "builder");
});

test("a self issue In Review with a QA run has stop qa (D-110)", () => {
  const state = emptyLoopState();
  state.splits = { self: { key: "self", parts: ["self"], self: true, at } };
  const input: StudioSignals = {
    state,
    issues: [issue("self", "In Review")],
    metrics: { tickets: {} },
    runs: [{ issueId: "self", issueKey: "self", agent: "tester", role: "qa", startedAt: at }],
    heads: {},
    now: new Date(at),
  };
  const lane = deriveStudio(input).lanes[0];
  assert.equal(lane?.stop, "qa");
  assert.equal(lane?.agent, "tester");
});

test("a self issue In Review with a reviewer run has stop review (D-110)", () => {
  const state = emptyLoopState();
  state.splits = { self: { key: "self", parts: ["self"], self: true, at } };
  const input: StudioSignals = {
    state,
    issues: [issue("self", "In Review")],
    metrics: { tickets: {} },
    runs: [
      { issueId: "self", issueKey: "self", agent: "reviewer", role: "reviewer", startedAt: at },
    ],
    heads: {},
    now: new Date(at),
  };
  const lane = deriveStudio(input).lanes[0];
  assert.equal(lane?.stop, "review");
});

test("a Done parent leaves In flight, and Merged today keeps its merges", () => {
  const input = fixture("Done", "Done");
  assert.deepEqual(deriveStudio(input).lanes, []);
  input.issues[2] = issue("next", "Done");
  input.metrics.merges = [
    {
      parentId: "parent",
      pr: 1,
      key: "part",
      title: "Part",
      author: "builder",
      roles: ["backend"],
      mergedAt: earlier,
    },
    {
      parentId: "parent",
      pr: 2,
      key: "next",
      title: "Next",
      author: "builder",
      roles: ["backend", "reviewer", "qa"],
      mergedAt: at,
    },
    {
      parentId: "other",
      pr: 3,
      key: "old",
      title: "Old",
      author: "builder",
      roles: [],
      mergedAt: "2026-11-27T10:00:00.000Z",
    },
  ];
  assert.deepEqual(deriveStudio(input).lanes, [], "no lane at the merged stop (MET-1058)");
  assert.deepEqual(
    deriveStudio(input).merges.map(({ pr }) => pr),
    [2, 1],
  );
  input.issues.shift();
  assert.deepEqual(deriveStudio(input).lanes, []);
  assert.equal(deriveStudio(input).merges.length, 2);
});

test("300 closed parents give no merged lane and only the 5 newest finished items", () => {
  const input = fixture();
  delete input.state.splits;
  input.issues = [];
  const base = Date.parse(earlier);
  for (let n = 0; n < 300; n += 1) {
    const id = `closed-${String(n).padStart(3, "0")}`;
    const canceled = n % 3 === 0;
    // Two parents share each minute, so the key breaks the tie.
    const when = new Date(base - Math.floor(n / 2) * 60_000).toISOString();
    if (!canceled) input.issues.push({ ...issue(id, "Done"), title: `Title ${id}` });
    input.state.splits ??= {};
    input.state.splits[id] = { key: id, parts: [], qa: `${id}-qa`, at: earlier };
    input.metrics.tickets[id] = {
      key: id,
      pickedAt: earlier,
      stops: { merged: when },
      ...(canceled ? { canceledAt: when } : { doneAt: when }),
    };
  }
  input.metrics.merges = [
    {
      parentId: "closed-000",
      pr: 1,
      key: "part",
      title: "Stored title",
      author: "builder",
      roles: [],
      mergedAt: earlier,
    },
  ];
  const snapshot = deriveStudio(input);
  assert.equal(
    snapshot.lanes.some((lane) => lane.stop === "merged"),
    false,
  );
  assert.deepEqual(snapshot.lanes, []);
  assert.deepEqual(snapshot.finished, [
    { key: "closed-000", title: "Stored title", state: "canceled", at: earlier },
    { key: "closed-001", title: "Title closed-001", state: "done", at: earlier },
    {
      key: "closed-002",
      title: "Title closed-002",
      state: "done",
      at: new Date(base - 60_000).toISOString(),
    },
    {
      key: "closed-003",
      title: "closed-003",
      state: "canceled",
      at: new Date(base - 60_000).toISOString(),
    },
    {
      key: "closed-004",
      title: "Title closed-004",
      state: "done",
      at: new Date(base - 120_000).toISOString(),
    },
  ]);
});

test("finished skips parts and open parents, and lanes in flight stay in full", () => {
  const input = fixture();
  input.issues.push({ ...issue("child", "Done"), parentKey: "parent" });
  input.metrics.tickets.child = { key: "child", doneAt: at };
  input.metrics.tickets.parent = { key: "parent", stops: { build: earlier } };
  const snapshot = deriveStudio(input);
  assert.deepEqual(snapshot.finished, []);
  assert.deepEqual(
    snapshot.lanes.map(({ key, stop }) => [key, stop]),
    [["parent", "build"]],
  );
});

test("a parent that is a sub-issue of an epic shows in flight, and its parts do not (MET-1080)", () => {
  const input = fixture();
  // The epic groups parents; the loop never admitted it, so it has no split and no ticket.
  input.issues.push(issue("epic", "Backlog"));
  input.issues = input.issues.map((row) =>
    row.id === "parent"
      ? { ...row, parentKey: "epic" }
      : row.id === "part" || row.id === "next"
        ? { ...row, parentKey: "parent" }
        : row,
  );
  input.issues.push({ ...issue("check", "Ready"), parentKey: "parent" });
  assert.deepEqual(
    deriveStudio(input).lanes.map(({ key }) => key),
    ["parent"],
  );
});

test("Recently finished keeps a Done sub-issue of an epic and skips a Done part (MET-1080)", () => {
  const input = fixture();
  delete input.state.splits;
  input.issues = [
    issue("epic", "Backlog"),
    { ...issue("done-parent", "Done"), parentKey: "epic" },
    { ...issue("done-part", "Done"), parentKey: "done-parent" },
  ];
  input.metrics.tickets["done-parent"] = { key: "done-parent", doneAt: at };
  input.metrics.tickets["done-part"] = { key: "done-part", doneAt: earlier };
  assert.deepEqual(
    (deriveStudio(input).finished ?? []).map(({ key }) => key),
    ["done-parent"],
  );
});
