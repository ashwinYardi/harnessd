import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createFileLoopStore,
  emptyLoopState,
  type LoopState,
  loopStatePath,
  parseHolds,
  parseLoopState,
  reviewPassed,
} from "./state.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harnessd-state-"));
  roots.push(dir);
  return dir;
}

const state: LoopState = {
  version: 1,
  lastPollAt: "2026-11-19T10:00:00.000Z",
  inFlight: [
    {
      issueId: "id-1",
      issueKey: "MET-41",
      role: "backend",
      agent: "backend",
      worktree: "/wt/met-41",
      branch: "met-41-api",
      startedAt: "2026-11-19T10:00:00.000Z",
      pid: 7,
    },
  ],
  interrupted: [
    {
      issueId: "id-2",
      issueKey: "MET-42",
      role: "frontend",
      agent: "frontend",
      worktree: "/wt/met-42",
      branch: "met-42-ui",
      interruptedAt: "2026-11-19T10:01:00.000Z",
      reason: "paused",
    },
  ],
  attempts: { "id-1": 1 },
  qaFailures: { "parent-1": 1 },
  reviewFailures: { "id-1": 1 },
  reviewRunFailures: { "id-1": 1 },
  qaFeedback: { "id-1": { prUrl: "https://github.test/pull/7", failing: ["Works: no test"] } },
  merges: [
    {
      qaId: "qa-1",
      qaKey: "MET-43",
      parentId: "parent-1",
      parentKey: "MET-40",
      parentUrl: "https://linear.test/MET-40",
      approvedAt: "2026-11-19T10:02:00.000Z",
      prs: [
        {
          partId: "id-1",
          partKey: "MET-41",
          number: 7,
          url: "https://github.test/pull/7",
          sha: "abc123",
          repo: "/w/api",
          needsHuman: "protected paths",
          labeled: true,
        },
      ],
    },
  ],
  gateFailures: { "parent-1": 1 },
  humanPings: { "https://github.test/pull/7": "2026-11-19T10:03:00.000Z" },
  selfUpdateNotices: { def456: "2026-11-19T10:04:00.000Z" },
  selfUpdate: {
    from: "abc1234",
    to: "def456",
    at: "2026-11-19T10:04:00.000Z",
    state: "failed",
    error: "build: tsc exited 2",
    trigger: { id: "parent-1", key: "MET-40", url: "https://linear.test/MET-40" },
  },
  limits: {
    "claude-code": {
      until: "2026-11-19T12:00:00.000Z",
      since: "2026-11-19T10:04:00.000Z",
      backoffMs: 900_000,
    },
  },
  splits: {
    "parent-1": {
      key: "MET-40",
      parts: ["id-1"],
      qa: "qa-1",
      files: ["packages/daemon/src/coordinator/loop.ts", "docs/LOOP.md"],
      at: "2026-11-19T10:02:00.000Z",
    },
  },
  overlapHolds: {
    "parent-2": {
      with: "MET-40",
      files: ["packages/daemon/src/coordinator/loop.ts"],
      at: "2026-11-19T10:03:00.000Z",
    },
  },
  sessions: {
    "id-1": {
      harness: "claude-code",
      sessionId: "sess-1",
      worktree: "/wt/met-41",
      branch: "met-41-api",
      at: "2026-11-19T10:05:00.000Z",
    },
  },
  pendingQa: {
    "qa-1": {
      parentId: "parent-1",
      qaKey: "MET-43",
      reviews: [
        {
          partId: "id-1",
          partKey: "MET-41",
          decision: "approve",
          failing: [],
          prNumber: 7,
          prUrl: "https://github.test/pull/7",
          head: "abc123",
          event: "APPROVE",
          body: "**harnessd QA** (MET-43): approved.",
          done: false,
        },
      ],
      done: [],
    },
  },
};

test("a missing file loads as the empty state", async () => {
  assert.deepEqual(await createFileLoopStore(await repo()).load(), emptyLoopState());
});

test("save writes loop.json atomically with a .gitignore, and load reads it back", async () => {
  const dir = await repo();
  const store = createFileLoopStore(dir);
  await store.save(state);
  await store.save({ ...state, lastPollAt: "2026-11-19T10:00:30.000Z" });
  assert.equal(loopStatePath(dir), join(dir, ".harnessd", "state", "loop.json"));
  const loaded = await store.load();
  assert.equal(loaded.lastPollAt, "2026-11-19T10:00:30.000Z");
  assert.deepEqual(loaded.inFlight, state.inFlight);
  assert.deepEqual(loaded.qaFailures, state.qaFailures);
  assert.deepEqual(loaded.qaFeedback, state.qaFeedback);
  assert.deepEqual(loaded.interrupted, state.interrupted);
  assert.deepEqual(loaded.merges, state.merges);
  assert.deepEqual(loaded.gateFailures, state.gateFailures);
  assert.deepEqual(loaded.humanPings, state.humanPings);
  assert.deepEqual(loaded.selfUpdateNotices, state.selfUpdateNotices);
  assert.deepEqual(loaded.selfUpdate, state.selfUpdate);
  assert.deepEqual(loaded.limits, state.limits, "a harness hold survives a reload");
  assert.deepEqual(loaded.splits, state.splits, "a split record survives a reload");
  assert.deepEqual(loaded.overlapHolds, state.overlapHolds, "an overlap hold survives a reload");
  assert.deepEqual(loaded.sessions, state.sessions, "a part session survives a reload");
  assert.deepEqual(loaded.pendingQa, state.pendingQa, "a pending QA verdict survives a reload");
  const files = (await readdir(join(dir, ".harnessd", "state"))).sort();
  assert.deepEqual(files, [".gitignore", "loop.json"], "no tmp files left behind");
  assert.equal(await readFile(join(dir, ".harnessd", "state", ".gitignore"), "utf8"), "*\n");
});

test("a corrupt file is moved aside and the loop starts empty", async () => {
  const dir = await repo();
  const store = createFileLoopStore(dir);
  await store.save(state);
  await writeFile(loopStatePath(dir), "{not json");
  assert.deepEqual(await store.load(), emptyLoopState());
  const files = await readdir(join(dir, ".harnessd", "state"));
  assert.ok(files.some((f) => f.startsWith("loop.json.corrupt-")));
  assert.equal(files.includes("loop.json"), false);
});

test("parseLoopState keeps only well-formed runs and attempts", () => {
  const parsed = parseLoopState(
    JSON.stringify({
      lastPollAt: 5,
      inFlight: [state.inFlight[0], { issueId: "x" }, { ...state.inFlight[0], pausedAt: 3 }],
      interrupted: [state.interrupted[0], { ...state.interrupted[0], reason: "crash" }],
      attempts: { a: 1, b: 0, c: "2", d: 1.5 },
      qaFailures: { p: 1, q: -1 },
      qaFeedback: { a: { failing: ["x", 3], reviewUrl: "u" }, b: { failing: "x" }, c: null },
      merges: [
        state.merges[0],
        { ...state.merges[0], prs: [{ number: 7 }] },
        { ...state.merges[0], prs: [{ ...state.merges[0]?.prs[0], sha: "" }] },
        { qaId: "x" },
      ],
      gateFailures: { p: 2, q: 0 },
      humanPings: { u: "t", v: 1 },
      limits: {
        "claude-code": state.limits["claude-code"],
        codex: { until: "2026-11-19T12:00:00.000Z", since: 3 },
        nope: { until: "x", since: "y" },
        cursor: { until: "a", since: "b", backoffMs: "1", endedAt: "c" },
      },
    }),
  );
  assert.deepEqual(parsed, {
    version: 1,
    lastPollAt: null,
    inFlight: state.inFlight,
    interrupted: state.interrupted,
    attempts: { a: 1 },
    qaFailures: { p: 1 },
    reviewFailures: {},
    reviewRunFailures: {},
    qaFeedback: { a: { failing: ["x"], reviewUrl: "u" } },
    merges: state.merges,
    gateFailures: { p: 2 },
    humanPings: { u: "t" },
    selfUpdateNotices: {},
    limits: {
      "claude-code": state.limits["claude-code"],
      cursor: { until: "a", since: "b", endedAt: "c" },
    },
  });
  assert.deepEqual(
    parseLoopState('{"inFlight":[]}'),
    emptyLoopState(),
    "a file from before QA still loads",
  );
  assert.deepEqual(parseLoopState('{"inFlight":[]}').interrupted, [], "MET-12 files still load");
  assert.throws(() => parseLoopState("[]"), /no inFlight array/);
});

test("shipped and sessions round-trip the part repo, and a malformed repo drops only that key (MET-454, D-097)", () => {
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      shipped: {
        a: { key: "MET-1", branch: "met-1-api", prUrl: "u", at: "t", repo: "/w/api" },
        b: { key: "MET-2", branch: "met-2-web", prUrl: "u", at: "t", repo: 7 },
      },
      sessions: {
        a: {
          harness: "claude-code",
          sessionId: "s1",
          worktree: "/wt/a",
          branch: "met-1-api",
          at: "t",
          repo: "/w/api",
        },
        b: {
          harness: "claude-code",
          sessionId: "s2",
          worktree: "/wt/b",
          branch: "met-2-web",
          at: "t",
          repo: { path: "/w/web" },
        },
      },
    }),
  );
  assert.equal(parsed.shipped?.a?.repo, "/w/api");
  assert.equal(parsed.shipped?.b?.repo, undefined);
  assert.equal(parsed.sessions?.a?.repo, "/w/api");
  assert.equal(parsed.sessions?.b?.repo, undefined);
  assert.equal(parsed.shipped?.b?.key, "MET-2", "the rest of the entry stays");
  assert.equal(parsed.sessions?.b?.sessionId, "s2", "the rest of the entry stays");
});

test("sessions are optional, and a malformed one is dropped", () => {
  assert.equal(parseLoopState('{"inFlight":[]}').sessions, undefined, "old files still load");
  const good = state.sessions?.["id-1"];
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      sessions: {
        a: good,
        b: { ...good, harness: "nope" },
        c: { ...good, sessionId: "" },
        d: { ...good, worktree: "" },
      },
      qaFeedback: { a: { failing: ["x"], testTail: "not ok" } },
    }),
  );
  assert.deepEqual(parsed.sessions, { a: good });
  assert.equal(parsed.qaFeedback.a?.testTail, "not ok");
});

test("a session agent is optional, and a malformed value drops only that key (MET-1075)", () => {
  const good = state.sessions?.["id-1"];
  assert.ok(good);
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      sessions: {
        a: { ...good, agent: "backend-2" },
        b: { ...good, agent: 7 },
        c: { ...good, agent: "" },
        old: good,
      },
    }),
  );
  assert.equal(parsed.sessions?.a?.agent, "backend-2");
  assert.equal(parsed.sessions?.b?.agent, undefined);
  assert.equal(parsed.sessions?.b?.sessionId, "sess-1", "the rest of the entry stays");
  assert.equal(parsed.sessions?.c?.agent, undefined);
  assert.equal(parsed.sessions?.old?.agent, undefined, "an old file loads unchanged");
  assert.deepEqual(parsed.sessions?.old, good);
});

test("pendingQa is optional, and a malformed entry is dropped (MET-213)", () => {
  assert.equal(parseLoopState('{"inFlight":[]}').pendingQa, undefined, "old files still load");
  const good = state.pendingQa?.["qa-1"];
  assert.ok(good);
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingQa: {
        "qa-1": good,
        "qa-2": { ...good, reviews: [{ ...good.reviews[0], decision: "maybe" }] },
        "qa-3": { ...good, parentId: "" },
        "qa-4": { ...good, done: "comment" },
        "qa-5": { ...good, reviews: [{ ...good.reviews[0], head: undefined }] },
      },
    }),
  );
  assert.deepEqual(parsed.pendingQa, { "qa-1": good }, "the well-formed record stays");
});

test("pendingQa keeps a stale verdict across a reload and drops a non-boolean stale (MET-232)", async () => {
  const good = state.pendingQa?.["qa-1"];
  assert.ok(good);
  const stale = { ...good.reviews[0], decision: "error", stale: true };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingQa: {
        "qa-1": { ...good, reviews: [stale] },
        "qa-2": { ...good, reviews: [{ ...stale, stale: "yes" }] },
        "qa-3": { ...good, reviews: [{ ...stale, stale: null }] },
      },
    }),
  );
  assert.equal(parsed.pendingQa?.["qa-1"]?.reviews[0]?.stale, true, "the stale flag is kept");
  assert.deepEqual(
    Object.keys(parsed.pendingQa ?? {}),
    ["qa-1"],
    "a non-boolean stale drops the record",
  );

  const store = createFileLoopStore(await repo());
  const next = emptyLoopState();
  next.pendingQa = parsed.pendingQa ?? {};
  await store.save(next);
  assert.equal((await store.load()).pendingQa?.["qa-1"]?.reviews[0]?.stale, true);
});

test("pendingRequeue is optional, survives a reload, and drops a malformed entry (MET-267)", async () => {
  assert.equal(parseLoopState('{"inFlight":[]}').pendingRequeue, undefined, "old files still load");
  const good = { key: "MET-41", at: "2026-11-28T10:00:00.000Z" };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingRequeue: {
        "id-1": good,
        "id-2": { key: "", at: "2026-11-28T10:00:00.000Z" },
        "id-3": { key: "MET-43" },
        "id-4": "not a record",
      },
    }),
  );
  assert.deepEqual(parsed.pendingRequeue, { "id-1": good }, "the well-formed record stays");
  assert.equal(
    parseLoopState(JSON.stringify({ inFlight: [], pendingRequeue: {} })).pendingRequeue,
    undefined,
    "an empty record deletes the key",
  );

  const store = createFileLoopStore(await repo());
  await store.save(emptyLoopState());
  assert.equal((await store.load()).pendingRequeue, undefined, "a file without the key stays so");
  const next = emptyLoopState();
  next.pendingRequeue = parsed.pendingRequeue;
  await store.save(next);
  assert.deepEqual((await store.load()).pendingRequeue, { "id-1": good });
});

test("qaFeedback cases are optional, and a malformed case drops only the array (D-054)", async () => {
  const good = {
    id: "C1",
    item: "It has tests",
    repro: "pnpm test -- avatars",
    expected: "the avatar test passes",
    actual: "not ok 3 - avatars",
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      qaFeedback: {
        a: { failing: ["x"], cases: [good] },
        b: { failing: ["y"], cases: [{ ...good, repro: " " }] },
        c: { failing: ["z"] },
      },
    }),
  );
  assert.deepEqual(parsed.qaFeedback.a, { failing: ["x"], cases: [good] });
  assert.deepEqual(parsed.qaFeedback.b, { failing: ["y"] }, "the entry stays without its cases");
  assert.deepEqual(parsed.qaFeedback.c, { failing: ["z"] }, "an old entry still loads");

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.qaFeedback["id-1"] = { failing: ["x"], cases: [good] };
  await store.save(state);
  assert.deepEqual((await store.load()).qaFeedback["id-1"]?.cases, [good]);
});

test("reviewedHeads cases are optional, and a malformed one drops only the cases (D-054)", async () => {
  const good = {
    id: "C1",
    item: "It has tests",
    repro: "pnpm test -- avatars",
    expected: "the avatar test passes",
    actual: "not ok 3 - avatars",
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewedHeads: {
        a: { sha: "sha7", verdict: "changes_requested", cases: [good] },
        b: {
          sha: "sha8",
          verdict: "changes_requested",
          cases: [{ ...good, actual: " " }],
        },
        c: { sha: "sha9", verdict: "changes_requested" },
        d: { sha: "sha10", verdict: "approved", cases: [good] },
      },
    }),
  );
  assert.deepEqual(parsed.reviewedHeads?.a, {
    sha: "sha7",
    verdict: "changes_requested",
    cases: [good],
  });
  assert.deepEqual(
    parsed.reviewedHeads?.b,
    { sha: "sha8", verdict: "changes_requested" },
    "the head stays without its cases",
  );
  assert.deepEqual(parsed.reviewedHeads?.c, {
    sha: "sha9",
    verdict: "changes_requested",
  });
  assert.deepEqual(
    parsed.reviewedHeads?.d,
    { sha: "sha10", verdict: "approved", cases: [good] },
    "an approved head keeps what it was given",
  );

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.reviewedHeads = {
    "part-1": { sha: "sha7", verdict: "changes_requested", cases: [good] },
  };
  await store.save(state);
  assert.deepEqual((await store.load()).reviewedHeads?.["part-1"]?.cases, [good]);
});

test("qaLiveWarned is optional and survives a restart (MET-180)", async () => {
  assert.equal(parseLoopState('{"inFlight":[]}').qaLiveWarned, undefined, "old files still load");
  assert.equal(
    parseLoopState(JSON.stringify({ inFlight: [], qaLiveWarned: 7 })).qaLiveWarned,
    undefined,
    "a non-string is dropped",
  );
  assert.equal(
    parseLoopState(JSON.stringify({ inFlight: [], qaLiveWarned: "" })).qaLiveWarned,
    undefined,
    "an empty string is dropped",
  );
  const time = "2026-11-24T10:00:00.000Z";
  assert.equal(
    parseLoopState(JSON.stringify({ inFlight: [], qaLiveWarned: time })).qaLiveWarned,
    time,
  );

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.qaLiveWarned = time;
  await store.save(state);
  assert.equal((await store.load()).qaLiveWarned, time);
});

test("harnessSwitch is optional and drops a malformed entry (D-048)", () => {
  assert.equal(parseLoopState('{"inFlight":[]}').harnessSwitch, undefined, "old files still load");
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      harnessSwitch: {
        a: { from: "claude-code", reason: "timed out", at: "2026-11-23T09:00:00.000Z" },
        b: { from: "nope", reason: "timed out", at: "2026-11-23T09:00:00.000Z" },
        c: { from: "codex", reason: "", at: "2026-11-23T09:00:00.000Z" },
        d: { from: "codex", reason: "stalled" },
      },
    }),
  );
  assert.deepEqual(parsed.harnessSwitch, {
    a: { from: "claude-code", reason: "timed out", at: "2026-11-23T09:00:00.000Z" },
  });
});

test("harnessSwitch survives a save and a load (D-048)", async () => {
  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.harnessSwitch = {
    "id-1": { from: "opencode", reason: "stalled", at: "2026-11-23T09:00:00.000Z" },
  };
  await store.save(state);
  assert.deepEqual((await store.load()).harnessSwitch, state.harnessSwitch);
});

test("an interrupted run from before the keep reasons loads as paused", () => {
  const old = {
    issueId: "id-2",
    issueKey: "MET-42",
    role: "frontend",
    agent: "frontend",
    worktree: "/wt/met-42",
    branch: "met-42-ui",
    interruptedAt: "2026-11-19T10:01:00.000Z",
  };
  const parsed = parseLoopState(JSON.stringify({ inFlight: [], interrupted: [old] }));
  assert.deepEqual(parsed.interrupted, [{ ...old, reason: "paused" }]);
  const kept = parseLoopState(
    JSON.stringify({
      inFlight: [],
      interrupted: [{ ...old, reason: "uncommitted changes" }],
    }),
  );
  assert.equal(kept.interrupted[0]?.reason, "uncommitted changes");
});

test("parseLoopState drops a malformed self-update record and keeps a valid one", () => {
  const base = { inFlight: [] };
  assert.equal(
    parseLoopState(JSON.stringify({ ...base, selfUpdate: { from: "a" } })).selfUpdate,
    undefined,
  );
  assert.equal(
    parseLoopState(
      JSON.stringify({ ...base, selfUpdate: { from: "a", to: "b", at: "t", state: "odd" } }),
    ).selfUpdate,
    undefined,
  );
  assert.deepEqual(
    parseLoopState(
      JSON.stringify({
        ...base,
        selfUpdate: { from: "a", to: "b", at: "t", state: "applying", trigger: 3 },
      }),
    ).selfUpdate,
    { from: "a", to: "b", at: "t", state: "applying" },
  );
  assert.deepEqual(parseLoopState(JSON.stringify(base)).selfUpdateNotices, {});
});

test("a merge PR's repo is optional and round-trips without a shipped record (MET-454, R2)", () => {
  const base = {
    qaId: "qa-1",
    qaKey: "MET-43",
    parentId: "parent-1",
    parentKey: "MET-40",
    parentUrl: "https://linear.test/MET-40",
    approvedAt: "t",
  };
  const pr = {
    partId: "id-1",
    partKey: "MET-41",
    number: 7,
    url: "https://github.test/pull/7",
    sha: "abc123",
  };
  const old = parseLoopState(JSON.stringify({ inFlight: [], merges: [{ ...base, prs: [pr] }] }));
  assert.equal(old.merges?.[0]?.prs[0]?.repo, undefined, "an old merge entry loads");
  const next = parseLoopState(
    JSON.stringify({ inFlight: [], merges: [{ ...base, prs: [{ ...pr, repo: "/w/api" }] }] }),
  );
  assert.equal(next.merges?.[0]?.prs[0]?.repo, "/w/api");
});

test("reviewed heads and usage load additively, and an old file still loads", () => {
  const old = parseLoopState(JSON.stringify({ inFlight: [] }));
  assert.equal(old.reviewedHeads, undefined);
  assert.equal(old.usage, undefined);
  assert.equal(old.usageBaseline, undefined);
  assert.equal(old.shipped, undefined);
  assert.equal(old.splits, undefined);
  assert.equal(old.overlapHolds, undefined);

  const next = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewedHeads: {
        "part-1": { sha: "sha7", verdict: "approved" },
        "part-2": { sha: "sha8", verdict: "changes_requested" },
      },
      usage: { "parent-1": { input: 100, cached: 35, output: 20 } },
      usageBaseline: { "parent-1": { input: 50, cached: 0, output: 5, at: "t" } },
      shipped: {
        "part-1": {
          key: "MET-41",
          branch: "met-41-ship-it",
          prUrl: "https://github.test/pull/7",
          at: "t",
          files: ["src/a.ts"],
        },
        "part-2": { key: "", branch: "met-42", prUrl: "", at: "t" },
        "part-3": { key: "MET-43", branch: "", prUrl: "", at: "t" },
      },
      splits: {
        "parent-1": {
          key: "MET-40",
          parts: ["part-1", "part-2"],
          qa: "qa-1",
          files: ["src/a.ts", "docs/"],
          at: "t",
        },
        "parent-2": { key: "", parts: ["part-3"], qa: "", at: "t" },
        "parent-3": { key: "MET-44", parts: [], qa: "qa-3", at: "t" },
        "parent-4": {
          key: "MET-45",
          parts: ["part-4"],
          at: "t",
          files: "src/a.ts",
        },
      },
      overlapHolds: {
        "parent-2": {
          with: "MET-40",
          files: ["src/a.ts"],
          at: "t",
        },
        "parent-3": { with: "", files: ["src/a.ts"], at: "t" },
        "parent-4": { with: "MET-40", files: [3], at: "t" },
      },
    }),
  );
  assert.deepEqual(next.reviewedHeads?.["part-1"], { sha: "sha7", verdict: "approved" });
  assert.deepEqual(next.reviewedHeads?.["part-2"], {
    sha: "sha8",
    verdict: "changes_requested",
  });
  assert.deepEqual(next.usage?.["parent-1"], { input: 100, cached: 35, output: 20 });
  assert.deepEqual(next.usageBaseline?.["parent-1"], {
    input: 50,
    cached: 0,
    output: 5,
    at: "t",
  });
  assert.deepEqual(next.shipped, {
    "part-1": {
      key: "MET-41",
      branch: "met-41-ship-it",
      prUrl: "https://github.test/pull/7",
      at: "t",
      files: ["src/a.ts"],
    },
  });
  assert.deepEqual(next.splits, {
    "parent-1": {
      key: "MET-40",
      parts: ["part-1", "part-2"],
      qa: "qa-1",
      files: ["src/a.ts", "docs/"],
      at: "t",
    },
    "parent-4": { key: "MET-45", parts: ["part-4"], at: "t" },
  });
  assert.deepEqual(next.overlapHolds, {
    "parent-2": { with: "MET-40", files: ["src/a.ts"], at: "t" },
  });
});

test("a self split record round-trips siblings and pendingSiblings, and malformed ones lose only that field", () => {
  const self = {
    key: "MET-40",
    parts: ["id-40"],
    files: ["src/a.ts"],
    at: "t",
    self: true,
    siblings: ["MET-41", "MET-42"],
    pendingSiblings: [{ title: "Docs", description: "Split from MET-40" }],
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      splits: {
        "id-40": self,
        "id-41": { ...self, parts: ["other"] },
        "id-42": {
          ...self,
          parts: ["id-42"],
          pendingSiblings: [
            { title: "", description: "x" },
            { title: "ok", description: 7 },
          ],
        },
        "id-43": { key: "MET-43", parts: ["id-43"], at: "t" },
      },
    }),
  );
  assert.deepEqual(parsed.splits?.["id-40"], self);
  assert.equal(parsed.splits?.["id-41"], undefined, "a self record must name only itself");
  assert.deepEqual(parsed.splits?.["id-42"]?.pendingSiblings, undefined);
  assert.deepEqual(parsed.splits?.["id-42"]?.siblings, ["MET-41", "MET-42"]);
  assert.equal(parsed.splits?.["id-42"]?.self, true, "other fields stay");
  assert.deepEqual(parsed.splits?.["id-43"], {
    key: "MET-43",
    parts: ["id-43"],
    at: "t",
  });
});

test("reviewerHeads is optional, keeps a valid entry and drops a malformed one (MET-224)", async () => {
  assert.equal(parseLoopState('{"inFlight":[]}').reviewerHeads, undefined, "old files still load");
  const finding = {
    file: "src/a.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  const nit = {
    file: "src/b.ts",
    line: 3,
    severity: "nit",
    kind: "design",
    text: "The name hides the seam.",
  };
  const at = "2026-11-27T10:00:00.000Z";
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewerHeads: {
        a: { sha: "sha7", verdict: "changes_requested", findings: [finding, nit], at },
        b: { sha: "sha8", verdict: "approved", findings: [], at },
        c: { sha: "sha9", verdict: "approved", findings: [{ ...finding, line: 0 }], at },
        d: { sha: "", verdict: "approved", findings: [], at },
        e: { sha: "sha10", verdict: "perhaps", findings: [], at },
        f: { sha: "sha11", verdict: "approved", findings: [] },
      },
    }),
  );
  assert.deepEqual(parsed.reviewerHeads, {
    a: { sha: "sha7", verdict: "changes_requested", findings: [finding, nit], at },
    b: { sha: "sha8", verdict: "approved", findings: [], at },
  });

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.reviewerHeads = parsed.reviewerHeads ?? {};
  await store.save(state);
  assert.deepEqual((await store.load()).reviewerHeads, state.reviewerHeads);
});

test("reviewFailures keeps the judged round counts and drops a malformed one (MET-225, D-062)", async () => {
  assert.deepEqual(parseLoopState('{"inFlight":[]}').reviewFailures, {}, "old files still load");
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewFailures: { a: 1, b: 2, c: 0, d: -1, e: 1.5, f: "2" },
      reviewRunFailures: {},
    }),
  );
  assert.deepEqual(parsed.reviewFailures, { a: 1, b: 2 });

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.reviewFailures = parsed.reviewFailures;
  await store.save(state);
  assert.deepEqual((await store.load()).reviewFailures, state.reviewFailures);
});

test("a pre-split file drops its mixed reviewFailures count (MET-244, D-062)", () => {
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewFailures: { a: 1, b: 5 },
    }),
  );
  assert.deepEqual(parsed.reviewFailures, {}, "a mixed legacy count is not a round count");
  assert.deepEqual(parsed.reviewRunFailures, {}, "a legacy count is not a failed-run count either");
});

test("a pre-split file keeps the re-review trigger for a confirmed send-back (MET-244, D-062)", () => {
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewFailures: { "part-1": 3, "part-2": 2 },
      reviewerHeads: {
        "part-1": {
          sha: "sha7",
          verdict: "changes_requested",
          findings: [
            {
              file: "api.ts",
              line: 1,
              severity: "blocking",
              why: "correctness",
              kind: "code",
              text: "The cache grows without a limit.",
            },
          ],
          at: "2026-11-27T10:00:00.000Z",
        },
        "part-2": {
          sha: "sha8",
          verdict: "approved",
          findings: [],
          at: "2026-11-27T10:00:00.000Z",
        },
      },
    }),
  );
  assert.equal(parsed.reviewFailures["part-1"], 1, "a saved blocking finding keeps one round");
  assert.equal(parsed.reviewFailures["part-2"], undefined, "an approved head keeps no round");
});

test("a failed-run-only legacy count with a pending blocking head seeds no round (MET-244, D-062)", () => {
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewFailures: { "part-1": 2 },
      reviewerHeads: {
        "part-1": {
          sha: "sha7",
          verdict: "changes_requested",
          findings: [
            {
              file: "api.ts",
              line: 1,
              severity: "blocking",
              why: "correctness",
              kind: "code",
              text: "The cache grows without a limit.",
            },
          ],
          at: "2026-11-27T10:00:00.000Z",
        },
      },
      pendingReviewSettle: {
        "part-1": {
          partId: "part-1",
          partKey: "MET-41",
          parentId: "parent-1",
          prNumber: 7,
          prUrl: "https://github.test/o/r/pull/7",
          head: "sha7",
          verdict: "changes_requested",
          findings: [
            {
              file: "api.ts",
              line: 1,
              severity: "blocking",
              why: "correctness",
              kind: "code",
              text: "The cache grows without a limit.",
            },
          ],
          done: [],
        },
      },
    }),
  );
  assert.equal(parsed.reviewFailures["part-1"], undefined, "a pending send-back keeps no round");
});

test("reviewRunFailures defaults empty and keeps positive counts apart from rounds (MET-244, D-062)", async () => {
  assert.deepEqual(parseLoopState('{"inFlight":[]}').reviewRunFailures, {}, "old files still load");
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewFailures: { a: 5 },
      reviewRunFailures: { a: 1, b: 2, c: 0, d: -1, e: 1.5, f: "2" },
    }),
  );
  assert.deepEqual(parsed.reviewRunFailures, { a: 1, b: 2 });
  assert.deepEqual(parsed.reviewFailures, { a: 5 }, "judged rounds keep their own count");

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.reviewRunFailures = parsed.reviewRunFailures;
  await store.save(state);
  assert.deepEqual((await store.load()).reviewRunFailures, state.reviewRunFailures);
});

test("qaFeedback keeps the review send-back source and drops an unknown one (MET-225)", async () => {
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      qaFeedback: {
        a: { source: "review", failing: ["R1 (src/a.ts:1) Fix it."] },
        b: { source: "qa", failing: ["Works: no test"] },
        c: { source: "other", failing: ["Works: no test"] },
      },
    }),
  );
  assert.deepEqual(parsed.qaFeedback, {
    a: { source: "review", failing: ["R1 (src/a.ts:1) Fix it."] },
    b: { source: "qa", failing: ["Works: no test"] },
    c: { failing: ["Works: no test"] },
  });
});

test("qaFeedback keeps the evidence send-back source (D-066)", () => {
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      qaFeedback: { a: { source: "evidence", prUrl: "https://pr", failing: ["2. Has tests"] } },
    }),
  );
  assert.deepEqual(parsed.qaFeedback, {
    a: { source: "evidence", prUrl: "https://pr", failing: ["2. Has tests"] },
  });
});

test("pendingReview is optional, keeps a valid entry and drops a malformed one (MET-224, D-058)", async () => {
  assert.equal(parseLoopState('{"inFlight":[]}').pendingReview, undefined, "old files still load");
  const valid = {
    partId: "part-1",
    partKey: "MET-41",
    parentId: "parent-1",
    prNumber: 7,
    prUrl: "https://github.test/pull/7",
    head: "sha7",
    body: "**harnessd review**: approved.",
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingReview: {
        a: valid,
        b: { ...valid, partId: "" },
        c: { ...valid, prNumber: 0 },
        d: { ...valid, head: "" },
        e: { ...valid, body: 3 },
        f: { ...valid, reviewUrl: "https://github.test/pull/7#review-1" },
        g: { ...valid, done: ["comment on MET-41", "re-queue MET-41"] },
        h: { ...valid, done: ["comment on MET-41", 3] },
      },
    }),
  );
  assert.deepEqual(parsed.pendingReview, {
    a: valid,
    f: { ...valid, reviewUrl: "https://github.test/pull/7#review-1" },
    g: { ...valid, done: ["comment on MET-41", "re-queue MET-41"] },
  });

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.pendingReview = parsed.pendingReview ?? {};
  await store.save(state);
  assert.deepEqual((await store.load()).pendingReview, state.pendingReview);
});

test("pendingReviewSettle is optional, keeps a valid entry and drops a malformed one (MET-230)", async () => {
  assert.equal(
    parseLoopState('{"inFlight":[]}').pendingReviewSettle,
    undefined,
    "old files still load",
  );
  const finding = {
    file: "src/a.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  const valid = {
    partId: "part-1",
    partKey: "MET-41",
    parentId: "parent-1",
    prNumber: 7,
    prUrl: "https://github.test/pull/7",
    head: "sha7",
    notJudged: "timeout",
    error: "timed out",
    done: ["comment on MET-165"],
  };
  const judged = {
    partId: "part-1",
    partKey: "MET-41",
    parentId: "parent-1",
    prNumber: 7,
    prUrl: "https://github.test/pull/7",
    head: "sha7",
    verdict: "changes_requested",
    findings: [finding],
    done: ["comment on MET-41", "re-queue MET-41"],
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingReviewSettle: {
        a: valid,
        b: { ...valid, partId: "" },
        c: { ...valid, prNumber: 0 },
        d: { ...valid, head: "" },
        e: { ...valid, notJudged: "perhaps" },
        f: { ...valid, done: ["comment on MET-165", 3] },
        g: judged,
      },
    }),
  );
  assert.deepEqual(parsed.pendingReviewSettle, { a: valid, g: judged });

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.pendingReviewSettle = parsed.pendingReviewSettle ?? {};
  await store.save(state);
  assert.deepEqual((await store.load()).pendingReviewSettle, state.pendingReviewSettle);
});

test("pendingReviewSettle keeps a saved not-judged escalation and drops a malformed one (MET-232)", async () => {
  const valid = {
    partId: "part-1",
    partKey: "MET-41",
    parentId: "parent-1",
    prNumber: 7,
    prUrl: "https://github.test/pull/7",
    head: "sha7",
    notJudged: "timeout",
    escalation: { reasons: ["timed out", "stalled"] },
    done: [`comment on MET-165`],
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingReviewSettle: {
        a: valid,
        b: { ...valid, escalation: { reasons: [] } },
        c: { ...valid, escalation: { reasons: ["timed out", 3] } },
        d: { ...valid, escalation: { reasons: ["timed out", ""] } },
        e: { ...valid, escalation: "timed out" },
        f: { ...valid, escalation: {} },
      },
    }),
  );
  assert.deepEqual(parsed.pendingReviewSettle, { a: valid }, "only the well-formed decision stays");

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.pendingReviewSettle = parsed.pendingReviewSettle ?? {};
  await store.save(state);
  assert.deepEqual(
    (await store.load()).pendingReviewSettle,
    state.pendingReviewSettle,
    "the escalation survives a reload",
  );
});

test("qaFeedback hints are optional, and a malformed hint drops only the field (MET-243)", async () => {
  const base = {
    source: "review",
    failing: ["R1 (src/a.ts:1) Fix it."],
  };
  const withHints = { ...base, hints: [{ id: "R1", hint: "Do the fix." }] };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      qaFeedback: {
        a: withHints,
        b: { ...base, hints: [] },
        c: { ...base, hints: [{ id: "R1", hint: " " }] },
        d: { ...base, hints: [{ id: "R1" }] },
        e: { ...base, hints: "R1" },
      },
    }),
  );
  assert.deepEqual(
    parsed.qaFeedback,
    { a: withHints, b: { ...base, hints: [] }, c: base, d: base, e: base },
    "an old file and a malformed field still load",
  );

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.qaFeedback = parsed.qaFeedback;
  await store.save(state);
  assert.deepEqual((await store.load()).qaFeedback, state.qaFeedback, "the hints survive a reload");
});

test("pendingReviewSettle keeps a saved review decision and drops only a malformed one (MET-243)", async () => {
  const fix = { decision: "fix", hints: [{ id: "R1", hint: "Fix it." }] };
  const escalate = {
    decision: "escalate",
    trigger: "money",
    question: "May it spend the paid seat?",
    options: ["Spend it", "Re-plan"],
    recommendation: "Re-plan.",
  };
  const valid = {
    partId: "part-1",
    partKey: "MET-41",
    parentId: "parent-1",
    prNumber: 7,
    prUrl: "https://github.test/pull/7",
    head: "sha7",
    verdict: "changes_requested",
    findings: [
      {
        file: "src/a.ts",
        line: 12,
        severity: "blocking",
        why: "correctness",
        kind: "design",
        text: "The seam sits in the wrong module.",
      },
    ],
    decision: fix,
    done: [`comment on MET-41`],
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      pendingReviewSettle: {
        a: valid,
        b: { ...valid, decision: { decision: "fix", hints: [{ id: "R1" }] } },
        c: { ...valid, decision: { decision: "escalate", trigger: "unknown" } },
        d: { ...valid, decision: { decision: "escalate", trigger: "money", options: [] } },
        e: { ...valid, decision: "fix" },
        f: { ...valid, decision: escalate },
        g: { ...valid, decision: undefined },
      },
    }),
  );
  const withoutDecision = { ...valid } as { decision?: unknown };
  delete withoutDecision.decision;
  assert.deepEqual(
    parsed.pendingReviewSettle,
    {
      a: valid,
      b: withoutDecision,
      c: withoutDecision,
      d: withoutDecision,
      e: withoutDecision,
      f: { ...valid, decision: escalate },
      g: withoutDecision,
    },
    "a malformed decision drops only that field",
  );

  const store = createFileLoopStore(await repo());
  const state = emptyLoopState();
  state.pendingReviewSettle = parsed.pendingReviewSettle ?? {};
  await store.save(state);
  assert.deepEqual(
    (await store.load()).pendingReviewSettle,
    state.pendingReviewSettle,
    "the decision survives a reload",
  );
});

test("a file with the old round cap and follow-up keys still loads and drops them (D-102)", () => {
  const at = "2026-12-06T10:00:00.000Z";
  const settle = {
    partId: "part-1",
    partKey: "MET-41",
    parentId: "parent-1",
    prNumber: 7,
    prUrl: "https://github.test/pull/7",
    head: "sha7",
    verdict: "changes_requested",
    findings: [],
    done: ["comment on MET-41"],
  };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewerHeads: {
        a: { sha: "sha7", verdict: "approved", findings: [], followUps: ["MET-500"], at },
      },
      pendingReviewSettle: {
        a: { ...settle, roundCap: true },
        b: { ...settle, followUp: true },
      },
    }),
  );
  assert.deepEqual(parsed.reviewerHeads, {
    a: { sha: "sha7", verdict: "approved", findings: [], at },
  });
  assert.deepEqual(parsed.pendingReviewSettle, { a: settle, b: settle });
  assert.equal(parseLoopState('{"inFlight":[]}').reviewerHeads, undefined, "old files still load");
  assert.equal(
    parseLoopState('{"inFlight":[]}').pendingReviewSettle,
    undefined,
    "old files still load",
  );
});

test("scopeNotes keeps each part's noted files and drops a malformed entry (MET-289)", () => {
  assert.equal(parseLoopState('{"inFlight":[]}').scopeNotes, undefined, "old files still load");
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      scopeNotes: { a: ["biome.json", 3, "x.ts"], b: "biome.json", c: [] },
    }),
  );
  assert.deepEqual(parsed.scopeNotes, { a: ["biome.json", "x.ts"], c: [] });
});

test("the triage record and the harness streak load, and malformed entries drop (D-068)", () => {
  const state = parseLoopState(
    JSON.stringify({
      ...emptyLoopState(),
      harnessSwitch: {
        a: { from: "codex", reason: "stalled", at: "2026-11-29T10:00:00Z", tries: 2 },
      },
      triage: {
        flaky: { p1: { head: "sha7", items: ["item 2"] }, bad: { head: "", items: [] } },
        reruns: { p1: { head: "sha7", count: 1 }, bad: { head: "sha7", count: 0 } },
        backoff: { q1: { until: "2026-11-29T10:15:00Z", ms: 900000 }, bad: { until: "x", ms: 1 } },
        intakePause: {
          reason: "HTTP 403",
          at: "2026-11-29T10:00:00Z",
          until: "2026-11-29T11:00:00Z",
        },
      },
      pendingQa: {
        q: {
          parentId: "p",
          reviews: [
            {
              partId: "p1",
              partKey: "MET-1",
              decision: "error",
              failing: [],
              done: true,
              setup: true,
              fixCases: [{ id: "C1", item: "x", repro: "r", expected: "e", actual: "a" }],
            },
          ],
          done: [],
        },
      },
    }),
  );
  assert.equal(state.harnessSwitch?.a?.tries, 2);
  assert.deepEqual(state.triage, {
    flaky: { p1: { head: "sha7", items: ["item 2"] } },
    reruns: { p1: { head: "sha7", count: 1 } },
    backoff: { q1: { until: "2026-11-29T10:15:00Z", ms: 900000 } },
    intakePause: { reason: "HTTP 403", at: "2026-11-29T10:00:00Z", until: "2026-11-29T11:00:00Z" },
  });
  assert.equal(state.pendingQa?.q?.reviews[0]?.setup, true);
  assert.equal(state.pendingQa?.q?.reviews[0]?.fixCases?.[0]?.id, "C1");
  assert.equal(parseLoopState(JSON.stringify(emptyLoopState())).triage, undefined);
});

test("the babysit record loads, and malformed entries drop (D-069)", () => {
  const state = parseLoopState(
    JSON.stringify({
      ...emptyLoopState(),
      triage: {
        flakyChecks: { "CI / test": "2026-11-29T10:00:00.000Z", bad: "x" },
        ciReruns: {
          "https://github.test/pull/7": { head: "sha7", checks: ["CI / test"], runIds: ["42", 1] },
          bad: { head: "", checks: [] },
        },
        threads: { "https://github.test/pull/7": ["t1"], bad: [1] },
        babysitFixes: { p1: 3, bad: 0 },
      },
    }),
  );
  assert.deepEqual(state.triage, {
    flakyChecks: { "CI / test": "2026-11-29T10:00:00.000Z" },
    ciReruns: {
      "https://github.test/pull/7": { head: "sha7", checks: ["CI / test"], runIds: ["42"] },
    },
    threads: { "https://github.test/pull/7": ["t1"] },
    babysitFixes: { p1: 3 },
  });
});

test("the setup record and a pause with signatures and no end load (D-068)", () => {
  const state = parseLoopState(
    JSON.stringify({
      ...emptyLoopState(),
      triage: {
        setup: { p1: { head: "sha7", items: ["Tests"] }, bad: { head: "", items: [] } },
        intakePause: {
          reason: "HTTP 401",
          at: "2026-11-29T10:00:00Z",
          signatures: ["linear:401", 3],
          probedAt: "2026-11-29T10:10:00Z",
        },
        pausedSignatures: { "github:403": "2026-11-29T09:00:00Z", bad: "x" },
        externalTries: { p1: { head: "sha7", count: 2 }, bad: { head: "sha7", count: 0 } },
      },
      qaNotJudged: {
        p1: { head: "sha7", count: 1, reasons: ["timed out"] },
        bad: { head: "sha7", count: 0, reasons: [] },
      },
    }),
  );
  assert.deepEqual(state.triage, {
    setup: { p1: { head: "sha7", items: ["Tests"] } },
    intakePause: {
      reason: "HTTP 401",
      at: "2026-11-29T10:00:00Z",
      signatures: ["linear:401"],
      probedAt: "2026-11-29T10:10:00Z",
    },
    pausedSignatures: { "github:403": "2026-11-29T09:00:00Z" },
    externalTries: { p1: { head: "sha7", count: 2 } },
  });
  assert.deepEqual(state.qaNotJudged, { p1: { head: "sha7", count: 1, reasons: ["timed out"] } });
  assert.equal(parseLoopState(JSON.stringify(emptyLoopState())).qaNotJudged, undefined);
});

test("a hold a limit read ended survives a reload, and an old limits key still loads (MET-353)", async () => {
  const dir = await repo();
  const store = createFileLoopStore(dir);
  const ended = {
    until: "2026-12-01T07:28:00.000Z",
    since: "2026-12-01T05:28:00.000Z",
    backoffMs: 7_200_000,
    endedAt: "2026-12-01T05:40:00.000Z",
  };
  await store.save({ ...emptyLoopState(), limits: { codex: ended } });
  assert.deepEqual((await store.load()).limits, { codex: ended });
  // A loop.json from before MET-353: the same keys, no new one, so it loads as it was.
  const old = parseLoopState(
    JSON.stringify({
      inFlight: [],
      attempts: {},
      limits: {
        "claude-code": { until: "2026-11-21T10:00:00.000Z", since: "2026-11-21T09:00:00.000Z" },
      },
    }),
  );
  assert.deepEqual(old.limits, {
    "claude-code": { until: "2026-11-21T10:00:00.000Z", since: "2026-11-21T09:00:00.000Z" },
  });
});

test("with a Project, loop state lives in <project>/state (D-091); without one, in the repo", async () => {
  const dir = await repo();
  const project = join(dir, "home", "projects", "harnessd");
  assert.equal(loopStatePath(dir, project), join(project, "state", "loop.json"));
  assert.equal(loopStatePath(dir, undefined), join(dir, ".harnessd", "state", "loop.json"));
  const store = createFileLoopStore(dir, project);
  await store.save({ ...emptyLoopState(), lastPollAt: "2026-12-03T09:00:00.000Z" });
  assert.equal(
    (await createFileLoopStore(dir, project).load()).lastPollAt,
    "2026-12-03T09:00:00.000Z",
  );
  // The repo path holds nothing: the Project folder is the one store.
  assert.deepEqual(await createFileLoopStore(dir).load(), emptyLoopState());
  assert.ok((await readdir(join(project, "state"))).includes("loop.json"));
});

test("parseHolds keeps well-formed holds only, for loop.json and holds.json (D-092)", () => {
  const hold = { until: "2026-12-01T10:00:00.000Z", since: "2026-12-01T09:00:00.000Z" };
  assert.deepEqual(
    parseHolds({
      codex: { ...hold, backoffMs: 900_000 },
      "claude-code": { until: 3 },
      vim: hold,
    }),
    { codex: { ...hold, backoffMs: 900_000 } },
  );
  assert.deepEqual(parseHolds(undefined), {});
  // An old loop.json with holds still loads; the loop moves them to the global store.
  const old = parseLoopState(JSON.stringify({ inFlight: [], limits: { codex: hold } }));
  assert.deepEqual(old.limits, { codex: hold });
});

test("needsInput round-trips, an old file loads without it, and a malformed entry is dropped (MET-440)", async () => {
  const dir = await repo();
  const store = createFileLoopStore(dir);
  const withRecord: LoopState = {
    ...emptyLoopState(),
    needsInput: {
      "id-1": {
        reason: "QA failed twice",
        next: "Fix or answer, then move MET-9 to Ready.",
        at: "2026-12-06T10:00:00.000Z",
      },
    },
  };
  await store.save(withRecord);
  assert.deepEqual(await store.load(), withRecord);

  await store.save(emptyLoopState());
  const plain = await store.load();
  assert.equal(plain.needsInput, undefined);
  assert.deepEqual(plain, emptyLoopState());

  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      needsInput: {
        good: { reason: "Plan rejected twice", next: "Edit it.", at: "2026-12-06T10:00:00.000Z" },
        noNext: { reason: "x", at: "2026-12-06T10:00:00.000Z" },
        badTime: { reason: "x", next: "y", at: "soon" },
        nothing: null,
      },
    }),
  );
  assert.deepEqual(Object.keys(parsed.needsInput ?? {}), ["good"]);
  assert.equal(parseLoopState('{"inFlight":[],"needsInput":[]}').needsInput, undefined);
});

test("workflowPins is optional, round-trips, and drops malformed entries (MET-1078)", () => {
  assert.equal(
    parseLoopState('{"inFlight":[]}').workflowPins,
    undefined,
    "old files load without workflowPins",
  );
  const good = { version: 2, at: "2026-12-15T10:00:00.000Z" };
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      workflowPins: {
        good,
        zero: { version: 0, at: good.at },
        fraction: { version: 1.5, at: good.at },
        stringVersion: { version: "2", at: good.at },
        missingAt: { version: 2 },
        emptyAt: { version: 2, at: "" },
        nothing: null,
      },
    }),
  );
  assert.deepEqual(parsed.workflowPins, { good });
  assert.equal(
    parseLoopState(JSON.stringify({ inFlight: [], workflowPins: { bad: { version: -1 } } }))
      .workflowPins !== undefined,
    true,
    "a present key with only malformed entries still parses",
  );
  assert.deepEqual(
    parseLoopState(JSON.stringify({ inFlight: [], workflowPins: { bad: { version: -1 } } }))
      .workflowPins,
    {},
  );
});

test("parentSlots and qaFailingCases load, drop malformed entries, and old files load without them", () => {
  const old = parseLoopState('{"inFlight":[]}');
  assert.equal(old.parentSlots, undefined);
  assert.equal(old.qaFailingCases, undefined);
  const parsed = parseLoopState(
    JSON.stringify({
      inFlight: [],
      parentSlots: {
        good: { key: "MET-1", at: "2026-12-16T10:00:00.000Z" },
        noKey: { at: "2026-12-16T10:00:00.000Z" },
        emptyKey: { key: "", at: "2026-12-16T10:00:00.000Z" },
        noAt: { key: "MET-2" },
        nothing: null,
      },
      qaFailingCases: { good: 3, zero: 0, bad: "2", fraction: 1.5 },
    }),
  );
  assert.deepEqual(parsed.parentSlots, {
    good: { key: "MET-1", at: "2026-12-16T10:00:00.000Z" },
  });
  assert.deepEqual(parsed.qaFailingCases, { good: 3 });
});

test("reviewPassed: an approval, or a send-back with a newer head, passes the one review (D-102)", () => {
  const at = "2026-12-14T10:00:00.000Z";
  assert.equal(reviewPassed(undefined, "sha7"), false, "no review yet");
  assert.equal(reviewPassed({ sha: "sha7", verdict: "approved", findings: [], at }, "sha7"), true);
  assert.equal(reviewPassed({ sha: "sha6", verdict: "approved", findings: [], at }, "sha7"), true);
  assert.equal(
    reviewPassed({ sha: "sha7", verdict: "changes_requested", findings: [], at }, "sha7"),
    false,
    "the builder has not pushed its fix",
  );
  assert.equal(
    reviewPassed({ sha: "sha6", verdict: "changes_requested", findings: [], at }, "sha7"),
    true,
    "the fixed head goes to QA with no re-review",
  );
});

test("partPlans loads, drops malformed entries, drops a bad pending only, and old files load (D-109)", () => {
  const old = parseLoopState(JSON.stringify({ version: 1, lastPollAt: null, inFlight: [] }));
  assert.equal(old.partPlans, undefined);
  const plan = {
    role: "backend",
    title: "API",
    size: "S",
    goal: "Add it.",
    doneWhen: [1],
    files: ["src/a.ts"],
    signatures: [],
    steps: ["Add it."],
    tests: ["src/a.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "UI.",
    doNotTouch: ["Other parts."],
  };
  const good = {
    parentId: "p1",
    parentKey: "MET-1",
    key: "MET-2",
    index: 0,
    plan,
    doneWhen: ["It works."],
    calls: [{ question: "Q?", answer: "A.", basis: "spec" }, { question: 3 }],
    version: 1,
    at: "2026-12-16T10:00:00.000Z",
    replans: 0,
    pending: { reason: "bad plan", at: "2026-12-16T10:01:00.000Z" },
  };
  const parsed = parseLoopState(
    JSON.stringify({
      version: 1,
      lastPollAt: null,
      inFlight: [],
      partPlans: {
        "part-1": { ...good, pending: { reason: "", at: "not-a-time" } },
        "part-2": { ...good, pending: "bad" },
        malformed: { ...good, version: 0 },
        badcalls: { ...good, calls: "nope" },
        badplan: { ...good, plan: { ...plan, files: [1] } },
        badsignatures: { ...good, plan: { ...plan, signatures: "x" } },
        badverify: { ...good, plan: { ...plan, verify: [null] } },
        badreplans: { ...good, replans: -1 },
      },
    }),
  );
  assert.deepEqual(Object.keys(parsed.partPlans ?? {}).sort(), ["part-1", "part-2"]);
  assert.equal(parsed.partPlans?.["part-1"]?.pending, undefined);
  assert.equal(parsed.partPlans?.["part-1"]?.calls.length, 1);
  assert.equal(parsed.partPlans?.["part-1"]?.key, "MET-2");
});
