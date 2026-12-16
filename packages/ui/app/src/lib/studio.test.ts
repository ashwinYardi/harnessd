import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AgentView,
  BoardIssue,
  CoordinatorItem,
  StudioLane,
  StudioMerge,
  StudioSnapshot,
} from "@harnessd/shared";
import {
  carryMotion,
  cleanDaySentence,
  emptyStudio,
  holdText,
  laneMotion,
  laneStopIndex,
  mergeNeedYouRows,
  mergesToday,
  needYouRows,
  newTopFinished,
  newTopMerge,
  oldestWait,
  openQuestions,
  questionFor,
  readyParents,
  STUDIO_FINISHED_ROWS,
  STUDIO_STOPS,
  segmentTimes,
  slotWait,
  studioFailed,
  studioLive,
  studioRead,
  tagNeedYouRows,
  teamWorking,
  waitLine,
  waitWord,
} from "./studio.ts";

const issue = (over: Partial<BoardIssue>): BoardIssue => ({
  id: "id-1",
  key: "MET-1",
  title: "One",
  state: "In Progress",
  priority: 3,
  labels: [],
  url: "https://linear.app/x/issue/MET-1",
  blockedBy: [],
  updatedAt: "2026-11-30T10:00:00.000Z",
  ...over,
});

const agent = (name: string, role: AgentView["role"], runs: AgentView["runs"] = []): AgentView => ({
  name,
  role,
  harness: "claude-code",
  runs,
});

const AGENTS = [
  agent("coordinator", "coordinator"),
  agent("backend", "backend"),
  agent("frontend", "frontend"),
  agent("reviewer", "reviewer"),
];

const lane = (over: Partial<StudioLane>): StudioLane => ({
  key: "MET-10",
  title: "Lane",
  stop: "build",
  needsInput: false,
  blocked: false,
  stops: {},
  admittedAt: "2026-11-30T09:00:00.000Z",
  ...over,
});

const merge = (pr: number, mergedAt: string, author = "backend"): StudioMerge => ({
  pr,
  key: `MET-${pr}`,
  title: `PR ${pr}`,
  mergedAt,
  author,
  roles: ["coordinator", "backend"],
});

test("the five stops run Plan, Build, Review, QA, Merged", () => {
  assert.deepEqual(
    STUDIO_STOPS.map((s) => s.label),
    ["Plan", "Build", "Review", "QA", "Merged"],
  );
  assert.equal(laneStopIndex("plan"), 0);
  assert.equal(laneStopIndex("merged"), 4);
});

test("needYouRows lists Needs input and Blocked issues, parents and parts, oldest first", () => {
  const rows = needYouRows(
    [
      issue({ key: "MET-5", state: "Ready" }),
      issue({
        key: "MET-52",
        parentKey: "MET-50",
        state: "In Review",
        blocked: "touches protected paths",
        updatedAt: "2026-11-30T10:05:00.000Z",
      }),
      issue({ key: "MET-16", state: "Needs input", updatedAt: "2026-11-30T09:40:00.000Z" }),
    ],
    AGENTS,
    [],
  );
  assert.deepEqual(
    rows.map((r) => [r.issue.key, r.kind, r.reason, r.teammate.name]),
    [
      ["MET-16", "needs_input", "Needs input", "coordinator"],
      ["MET-52", "blocked", "Blocked: touches protected paths", "reviewer"],
    ],
  );
});

test("a Needs input row reads its reason from the block or the open question", () => {
  const q = openQuestions([
    question("q1", "MET-16", "Which channel gets failure pings?"),
  ] as CoordinatorItem[]);
  const [row] = needYouRows([issue({ key: "MET-16", state: "Needs input" })], AGENTS, q);
  assert.equal(row?.reason, "Needs input: Which channel gets failure pings?");
  assert.equal(row?.questionId, "q1");
  const [blockedReason] = needYouRows(
    [issue({ key: "MET-16", state: "Needs input", blocked: "pick a channel" })],
    AGENTS,
    [],
  );
  assert.equal(blockedReason?.reason, "Needs input: pick a channel");
});

test("a block that is no gate block names the agent of the issue's last run", () => {
  const [row] = needYouRows(
    [issue({ key: "MET-7", blocked: "CI failed three times", agent: "backend" })],
    AGENTS,
    [],
  );
  assert.equal(row?.teammate.name, "backend");
  assert.equal(row?.teammate.role, "backend");
});

function question(id: string, issueKey: string, text: string, moved: string[] = []) {
  return {
    seq: 1,
    v: 1,
    id,
    at: "2026-11-30T09:00:00.000Z",
    type: "question",
    issueKey,
    issueId: `${issueKey}-id`,
    trigger: "money",
    question: text,
    source: "grill",
    movedIssueIds: moved,
  };
}

test("openQuestions drops answered cards, and questionFor matches the key or a moved part", () => {
  const items = [
    question("q1", "MET-16", "A?"),
    question("q2", "MET-50", "B?", ["part-51"]),
    question("q3", "MET-44", "C?"),
    { seq: 4, v: 1, id: "a1", at: "", type: "answer", questionId: "q3", answer: "yes" },
  ] as CoordinatorItem[];
  const open = openQuestions(items);
  assert.deepEqual(
    open.map((q) => q.id),
    ["q1", "q2"],
  );
  assert.equal(questionFor(open, issue({ key: "MET-16" }))?.id, "q1");
  assert.equal(questionFor(open, issue({ key: "MET-51", id: "part-51" }))?.id, "q2");
  assert.equal(questionFor(open, issue({ key: "MET-44" })), undefined);
});

test("oldestWait reads how long the oldest row has waited", () => {
  const now = new Date("2026-11-30T10:21:00.000Z");
  const rows = needYouRows(
    [issue({ key: "MET-16", state: "Needs input", updatedAt: "2026-11-30T10:00:00.000Z" })],
    AGENTS,
    [],
  );
  assert.equal(oldestWait(rows, now), "21m");
  assert.equal(oldestWait([], now), undefined);
});

test("the clean-day sentence is true for every count, with correct plurals", () => {
  assert.equal(
    cleanDaySentence(4, 5),
    "The team merged 4 pull requests today, and 5 issues are moving without you.",
  );
  assert.equal(
    cleanDaySentence(1, 1),
    "The team merged 1 pull request today, and 1 issue is moving without you.",
  );
  assert.equal(
    cleanDaySentence(0, 2),
    "Nothing merged yet today, and 2 issues are moving without you.",
  );
  assert.equal(
    cleanDaySentence(3, 0),
    "The team merged 3 pull requests today, and nothing is in flight.",
  );
  assert.equal(cleanDaySentence(0, 0), "Nothing merged yet today, and nothing is in flight.");
});

test("mergesToday keeps the browser's local day, newest first", () => {
  const now = new Date(2026, 10, 30, 12, 0);
  const local = (h: number, d = 30) => new Date(2026, 10, d, h, 0).toISOString();
  const kept = mergesToday([merge(1, local(9)), merge(2, local(23, 29)), merge(3, local(11))], now);
  assert.deepEqual(
    kept.map((m) => m.pr),
    [3, 1],
  );
});

test("segmentTimes gives each done stop the time to the next stop's entry, and none without one", () => {
  const times = segmentTimes(
    lane({
      stop: "qa",
      stops: {
        plan: "2026-11-30T09:00:00.000Z",
        build: "2026-11-30T09:04:00.000Z",
        qa: "2026-11-30T11:00:00.000Z",
      },
    }),
  );
  assert.deepEqual(times, ["4m", undefined, undefined, undefined, undefined]);
  const merged = segmentTimes(
    lane({
      stop: "merged",
      stops: {
        plan: "2026-11-30T09:00:00.000Z",
        build: "2026-11-30T09:05:00.000Z",
        review: "2026-11-30T10:53:00.000Z",
        qa: "2026-11-30T11:05:00.000Z",
        merged: "2026-11-30T11:12:00.000Z",
      },
    }),
  );
  assert.deepEqual(merged, ["5m", "1h 48m", "12m", "7m", undefined]);
});

test("waitWord names the overlapping parent or the slot holders (D-108)", () => {
  assert.equal(
    waitWord({ kind: "overlap", with: "MET-2", file: "src/a.ts" }),
    "Waits on MET-2 · src/a.ts",
  );
  assert.equal(
    waitWord({ kind: "slot", holders: ["MET-2", "MET-3"] }),
    "Waits for a slot · MET-2, MET-3",
  );
});

test("holdText shows the local reset time, or a backoff with no until", () => {
  const until = new Date(2026, 10, 30, 9, 50).toISOString();
  assert.equal(holdText({ kind: "harness", until }), "Held until 09:50");
  assert.equal(holdText({ kind: "backoff" }), "Held, backoff");
  assert.equal(holdText({ kind: "backoff", until }), "Held until 09:50");
});

test("laneMotion: a new parent grows in, a higher stop advances, a reached Merged lands", () => {
  const prev = [lane({ key: "A", stop: "build" }), lane({ key: "B", stop: "qa" })];
  const next = [
    lane({ key: "A", stop: "review" }),
    lane({ key: "B", stop: "merged" }),
    lane({ key: "C", stop: "build" }),
  ];
  const m = laneMotion(prev, next);
  assert.deepEqual([...m.grown], ["C"]);
  assert.deepEqual([...m.advanced], ["A", "B"]);
  assert.deepEqual([...m.landed], ["B"]);
  assert.equal(m.from.get("B")?.stop, "qa");
  const none = laneMotion(undefined, next);
  assert.equal(none.grown.size + none.advanced.size + none.landed.size, 0);
  const back = laneMotion([lane({ key: "A", stop: "qa" })], [lane({ key: "A", stop: "build" })]);
  assert.equal(back.advanced.size, 0);
});

test("carryMotion keeps a mark while its lane holds the same stop, and the new diff wins", () => {
  const first = [lane({ key: "A", stop: "build" }), lane({ key: "B", stop: "qa" })];
  const second = [
    lane({ key: "A", stop: "review" }),
    lane({ key: "B", stop: "merged" }),
    lane({ key: "C", stop: "build" }),
  ];
  const marks = laneMotion(first, second);
  // A later snapshot changes only lane C's agent: every running mark stays.
  const third = [second[0], second[1], lane({ key: "C", stop: "build", agent: "backend" })].map(
    (l) => l as StudioLane,
  );
  const kept = carryMotion(marks, second, third, laneMotion(second, third));
  assert.deepEqual([...kept.advanced].sort(), ["A", "B"]);
  assert.deepEqual([...kept.grown], ["C"]);
  assert.deepEqual([...kept.landed], ["B"]);
  assert.equal(kept.from.get("B")?.stop, "qa");
  // A lane sent back drops its advance at once; a lane that left drops every mark.
  const fourth = [lane({ key: "A", stop: "build" }), lane({ key: "C", stop: "build" })];
  const after = carryMotion(kept, third, fourth, laneMotion(third, fourth));
  assert.deepEqual([...after.advanced], []);
  assert.deepEqual([...after.landed], []);
  assert.deepEqual([...after.grown], ["C"]);
});

test("newTopMerge names a merge that tops the list and was not there before", () => {
  const a = merge(1, "2026-11-30T09:00:00.000Z");
  const b = merge(2, "2026-11-30T10:00:00.000Z");
  assert.equal(newTopMerge([a], [b, a]), 2);
  assert.equal(newTopMerge([b, a], [b, a]), undefined);
  assert.equal(newTopMerge(undefined, [b, a]), undefined);
});

test("the studio state keeps the last good snapshot on a failure, and only a settled live snapshot animates", () => {
  const snap: StudioSnapshot = { lanes: [lane({})], merges: [], at: "2026-11-30T10:00:00.000Z" };
  let s = studioFailed(emptyStudio, "down");
  assert.equal(s.status, "error");
  assert.equal(s.snapshot, undefined);
  s = studioRead(s, snap, "2026-11-30T10:00:01.000Z");
  assert.equal(s.status, "ready");
  assert.equal(s.animate, false);
  assert.equal(s.error, undefined);
  assert.deepEqual(s.snapshot, { ...snap, finished: [] });
  assert.deepEqual(studioRead(s, {} as StudioSnapshot, "x").snapshot, {
    lanes: [],
    merges: [],
    finished: [],
    at: "x",
  });
  s = studioFailed(s, "The daemon is not reachable.");
  assert.deepEqual(s.snapshot, { ...snap, finished: [] });
  assert.equal(s.error, "The daemon is not reachable.");
  assert.equal(s.lastGoodAt, "2026-11-30T10:00:01.000Z");
  const live = studioLive(s, snap, "2026-11-30T10:01:00.000Z", true);
  assert.equal(live.animate, true);
  assert.equal(live.error, undefined);
  assert.equal(studioLive(s, snap, "2026-11-30T10:01:00.000Z", false).animate, false);
  assert.equal(studioLive(emptyStudio, snap, "2026-11-30T10:01:00.000Z", true).animate, false);
});

test("teamWorking counts the working teammates", () => {
  assert.equal(teamWorking(["working", "idle", "working", "limited"]), 2);
});

// --- All projects (MET-411, D-075) --------------------------------------------

test("tagNeedYouRows tags each row with its Project's name", () => {
  const rows = needYouRows([issue({ key: "MET-16", state: "Needs input" })], AGENTS, []);
  const tagged = tagNeedYouRows("web", rows);
  assert.deepEqual(
    tagged.map((r) => r.project),
    ["web"],
  );
  assert.equal(tagged[0]?.issue.key, "MET-16");
});

test("mergeNeedYouRows is one list across Projects, oldest wait first", () => {
  const early = tagNeedYouRows(
    "web",
    needYouRows(
      [issue({ key: "MET-3", state: "Needs input", updatedAt: "2026-11-30T09:00:00.000Z" })],
      AGENTS,
      [],
    ),
  );
  const late = tagNeedYouRows(
    "docs",
    needYouRows(
      [
        issue({
          key: "MET-9",
          state: "In Progress",
          blocked: "gate",
          updatedAt: "2026-11-30T11:00:00.000Z",
        }),
      ],
      AGENTS,
      [],
    ),
  );
  const merged = mergeNeedYouRows([late, early]);
  assert.deepEqual(
    merged.map((r) => `${r.project}:${r.issue.key}`),
    ["web:MET-3", "docs:MET-9"],
  );
});

test("waitLine mirrors the scheduler's wording for one and two builders", () => {
  assert.equal(waitLine("web", ["api"]), "web waits, api is building");
  assert.equal(waitLine("web", ["api", "docs"]), "web waits, api, docs are building");
});

test("slotWait: no slotWait in the snapshot, no line, even with another Project in flight", () => {
  assert.equal(slotWait({ name: "c", state: "running", studio: { lanes: [] } }), undefined);
});

test("slotWait: the snapshot's live holders name the wait, with no log line at all", () => {
  assert.equal(
    slotWait({
      name: "c",
      state: "running",
      studio: { lanes: [], slotWait: { holders: ["a", "b"] } },
    }),
    "c waits, a, b are building",
  );
  assert.equal(
    slotWait({ name: "c", state: "running", studio: { lanes: [], slotWait: { holders: ["a"] } } }),
    "c waits, a is building",
  );
});

test("slotWait: a later snapshot with no slotWait clears the line", () => {
  const before = { lanes: [], slotWait: { holders: ["a"] } };
  assert.equal(slotWait({ name: "c", state: "running", studio: before }), "c waits, a is building");
  assert.equal(slotWait({ name: "c", state: "running", studio: { lanes: [] } }), undefined);
});

test("slotWait: a building lane, a Project in setup or an unread snapshot shows no line", () => {
  const wait = { holders: ["a"] };
  assert.equal(
    slotWait({
      name: "c",
      state: "running",
      studio: { lanes: [lane({ stop: "build" })], slotWait: wait },
    }),
    undefined,
  );
  assert.equal(
    slotWait({ name: "c", state: "setup", studio: { lanes: [], slotWait: wait } }),
    undefined,
  );
  assert.equal(slotWait({ name: "c", state: "running", studio: undefined }), undefined);
  // A merged lane is not building: the wait still shows.
  assert.equal(
    slotWait({
      name: "c",
      state: "running",
      studio: { lanes: [lane({ stop: "merged" })], slotWait: wait },
    }),
    "c waits, a is building",
  );
});

test("a snapshot with no finished field reads as an empty Recently finished list", () => {
  const old = { lanes: [], merges: [], at: "2026-11-30T10:00:00.000Z" } as StudioSnapshot;
  assert.deepEqual(studioRead(emptyStudio, old, "x").snapshot?.finished, []);
  assert.deepEqual(studioLive(emptyStudio, old, "x", true).snapshot?.finished, []);
});

test("Recently finished keeps at most 5 rows, in the snapshot's order", () => {
  const finished = Array.from({ length: 8 }, (_, n) => ({
    key: `MET-${n}`,
    title: `Item ${n}`,
    state: n % 2 === 0 ? ("done" as const) : ("canceled" as const),
    at: `2026-11-30T0${9 - n}:00:00.000Z`,
  }));
  const snap: StudioSnapshot = { lanes: [], merges: [], at: "x", finished };
  const rows = studioRead(emptyStudio, snap, "x").snapshot?.finished ?? [];
  assert.equal(STUDIO_FINISHED_ROWS, 5);
  assert.deepEqual(
    rows.map((row) => row.key),
    ["MET-0", "MET-1", "MET-2", "MET-3", "MET-4"],
  );
});

test("readyParents lists every Ready parent in Linear's manual order, with no cap", () => {
  const ready = (key: string, over: Partial<BoardIssue> = {}) =>
    issue({ id: key, key, state: "Ready", ...over });
  const issues = [
    ready("MET-5", { sortOrder: 2 }),
    ready("MET-4", { sortOrder: 1, priority: 3 }),
    ready("MET-3", { sortOrder: 1, priority: 1 }),
    ready("MET-9", { priority: 2, updatedAt: "2026-11-30T09:00:00.000Z" }),
    ready("MET-8", { priority: 2, updatedAt: "2026-11-30T08:00:00.000Z" }),
    ready("MET-7", { parentKey: "MET-3" }),
    issue({ id: "MET-6", key: "MET-6", state: "In Progress" }),
    ...Array.from({ length: 40 }, (_, n) => ready(`MET-${100 + n}`, { sortOrder: 10 + n })),
  ];
  const keys = readyParents(issues).map((i) => i.key);
  assert.deepEqual(keys.slice(0, 5), ["MET-3", "MET-4", "MET-5", "MET-100", "MET-101"]);
  assert.deepEqual(keys.slice(-2), ["MET-8", "MET-9"]);
  assert.equal(keys.length, 45);
});

test("newTopFinished names a new item that tops Recently finished", () => {
  const item = (key: string) => ({ key, title: key, state: "done" as const, at: "x" });
  assert.equal(newTopFinished([item("A")], [item("B"), item("A")]), "B");
  assert.equal(newTopFinished([item("B")], [item("B")]), undefined);
  assert.equal(newTopFinished(undefined, [item("B")]), undefined);
});
