// Loop-level tests for triage (fast loop F3, MET-287, D-068).

import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { mergeLayers } from "../config/merge.ts";
import {
  cleanupRoots,
  codeTriageReply,
  fakeAdapter,
  nextRun,
  type PendingRun,
  qaFixture,
  setup,
  verdict,
} from "./loop-fakes.test-util.ts";
import { resetQaAppFailures } from "./qa.ts";
import { partMarker } from "./split.ts";

after(cleanupRoots);
// The D-052 not-judged count is in memory; each test starts clean.
beforeEach(resetQaAppFailures);

function manualClock(start = "2026-11-29T10:00:00.000Z") {
  let now = Date.parse(start);
  return {
    clock: { now: () => new Date(now), setInterval: () => 0, clearInterval: () => {} },
    advance(ms: number) {
      now += ms;
    },
  };
}

/** Every listed case gets this class. */
function allAs(cls: string, extra: Record<string, unknown> = {}) {
  return (prompt: string) => {
    const reply = JSON.parse(codeTriageReply(prompt)) as {
      cases: Array<{ id: string; class: string; evidence: string }>;
    };
    for (const c of reply.cases) c.class = cls;
    return JSON.stringify({ ...reply, ...extra });
  };
}

/** The intake pause, read fresh (an earlier assert must not narrow it away). */
function pauseOf(t: ReturnType<typeof setup>) {
  return t.memory.state.triage?.intakePause;
}

function triageComments(t: ReturnType<typeof setup>, key: string): string[] {
  return t.linear.comments
    .filter((c) => c.key === key && c.body.startsWith("**harnessd triage**"))
    .map((c) => c.body);
}

/** `pnpm test` fails in the QA checkout and passes on the fresh triage checkout of the head. */
const failsOnlyInQa = async (command: string, cwd: string) =>
  command === "pnpm test" && !cwd.includes("-triage-")
    ? { exitCode: 1, timedOut: false, output: "Error: listen EADDRINUSE :::5173" }
    : { exitCode: 0, timedOut: false, output: "ok" };

test("a changes_requested QA verdict goes to one read-only coordinator triage run (MET-287)", async () => {
  const t = setup({ extra: { runCommand: failsOnlyInQa } });
  const { backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();

  const triage = t.adapter.tasks.filter((task) => task.id.startsWith("triage-"));
  assert.equal(triage.length, 1);
  assert.equal(triage[0]?.readOnly, true);
  const prompt = triage[0]?.prompt ?? "";
  // The failing cases with their evidence, CI at that head and the fresh rerun at that head.
  assert.match(
    prompt,
    /- T1 \(Tests\)\n {2}repro: pnpm test\n {2}expected: exit 0\n {2}actual: exited with code 1/,
  );
  assert.match(prompt, /- C1 \(item 2\)/);
  assert.match(prompt, /## CI at sha7\n\nState: pass\n- CI \/ test: success/);
  assert.match(
    prompt,
    /## Fresh rerun at sha7\n\n- T1: `pnpm test` passed \(exit 0\)\n- C1: no command to run/,
  );
  assert.ok(t.wt.checkouts.some((c) => c.suffix === "triage" && c.sha === "sha7"));
  assert.ok(!t.wt.checkouts.some((c) => c.sha === "origin/main"), "no base-branch checkout");
});

test("a case that fails in QA but passes on a fresh checkout of the head is setup: QA reruns once (D-068)", async () => {
  const t = setup({ extra: { runCommand: failsOnlyInQa } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  // The QA agent itself saw nothing wrong; only the daemon's own test run failed.
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, true));
  await t.loop.idle();

  assert.deepEqual(t.memory.state.qaFailures, {}, "no QA failure counted");
  assert.equal(backend.state, "In Review", "nothing goes to the builder");
  assert.equal(qa.state, "Ready", "QA runs again on a fresh worktree");
  assert.deepEqual(t.memory.state.qaFeedback, {});
  assert.equal(t.memory.state.reviewedHeads?.[backend.id], undefined, "the round is not judged");
  const [comment] = triageComments(t, backend.key);
  assert.match(comment ?? "", /is `setup`\./);
  assert.match(
    comment ?? "",
    /CI passed at the head and `pnpm test` passed on a fresh checkout of the head/,
  );
  assert.ok(
    t.logs.some((line) => /QA not judged \(triaged as setup/.test(line)),
    t.logs.join("\n"),
  );
  assert.equal(parent.state, "In Progress");

  assert.equal(t.pings.length, 0);

  // At most once per head: a second setup verdict on the same head is code.
  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter, 2)).finish("ok", undefined, verdict(true, true));
  await t.loop.idle();
  assert.equal(backend.state, "Ready", "now the builder gets a fix");
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.match(triageComments(t, backend.key)[1] ?? "", /is `code`\./);
  assert.ok(
    t.logs.includes(
      `${backend.key}: setup case T1 (Tests) failed again at sha7 after a fresh rerun, treated as code`,
    ),
    t.logs.join("\n"),
  );
  assert.equal(t.pings.length, 0);
});

test("code sends the builder a fix with only the open code cases; QA keeps every case (D-068)", async () => {
  const adapter = fakeAdapter({
    triageReply: JSON.stringify({
      cases: [
        { id: "C1", class: "code", evidence: "Save has no handler" },
        { id: "C2", class: "flaky", evidence: "passed once" },
      ],
    }),
  });
  const t = setup({ adapter });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(false, false));
  await t.loop.idle();

  assert.equal(backend.state, "Ready");
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.deepEqual(
    t.memory.state.qaFeedback[backend.id]?.cases?.map((c) => c.id),
    ["C1"],
  );
  assert.deepEqual(
    t.memory.state.reviewedHeads?.[backend.id]?.cases?.map((c) => c.id),
    ["C1", "C2"],
    "the re-QA checks every case again",
  );
  assert.match(triageComments(t, backend.key)[0] ?? "", /is `code`\.[\s\S]*fix with 1 code case/);
  assert.equal(qa.state, "Ready");
});

test("flaky reruns QA once; the same case failing again the same way is code and is logged", async () => {
  const adapter = fakeAdapter({ triageReply: allAs("flaky") });
  const t = setup({ adapter });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.equal(backend.state, "In Review");
  assert.deepEqual(t.memory.state.triage?.flaky?.[backend.id], { head: "sha7", items: ["item 2"] });
  // A flaky round counts in the D-052 not-judged count, which lives in loop.json.
  assert.equal(t.memory.state.qaNotJudged?.[backend.id]?.count, 1);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter, 2)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();
  assert.ok(
    t.logs.includes(
      `${backend.key}: flaky case C1 (item 2) failed again at sha7, treated as code; nothing filed`,
    ),
    t.logs.join("\n"),
  );
  assert.equal(backend.state, "Ready", "now the builder fixes it");
  assert.equal(t.memory.state.qaFailures[parent.id], 1);
  assert.equal(t.memory.state.triage?.flaky?.[backend.id], undefined);
});

test("harness switches the QA run to the next harness and counts no QA failure", async () => {
  const adapter = fakeAdapter({ triageReply: allAs("harness") });
  const t = setup({ adapter });
  const { backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.equal(t.memory.state.harnessSwitch?.[qa.id]?.from, "claude-code");
  assert.equal(t.memory.state.qaNotJudged, undefined, "harness adds no D-052 round");
  assert.equal(qa.state, "Ready");
  assert.match(triageComments(t, backend.key)[0] ?? "", /is `harness`\./);
});

test("external backs off, counts no D-052 round, and stops after 6 tries at one head", async () => {
  const time = manualClock();
  const adapter = fakeAdapter({ triageReply: allAs("external") });
  const t = setup({ adapter, extra: { clock: time.clock } });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  const waits = [15, 30, 60, 120, 120, 120];
  for (let n = 1; n <= 6; n++) {
    assert.deepEqual((await t.loop.tick()).dispatched, [qa.key], `try ${n}`);
    (await nextRun(t.adapter, n)).finish("ok", undefined, verdict(true, false));
    await t.loop.idle();
    assert.deepEqual(t.memory.state.qaFailures, {});
    assert.equal(t.memory.state.qaNotJudged, undefined, "external adds no D-052 round");
    if (n < 6) {
      assert.equal(qa.state, "Ready", `try ${n} waits and runs again`);
      assert.equal(t.memory.state.triage?.backoff?.[qa.id]?.ms, (waits[n - 1] ?? 0) * 60_000);
      assert.deepEqual((await t.loop.tick()).dispatched, [], "QA waits out its backoff");
      time.advance(((waits[n - 1] ?? 0) + 1) * 60_000);
    }
  }
  // The sixth external verdict at one head is the honest stop: Needs input, one notice.
  assert.equal(qa.state, "Needs input");
  assert.equal(parent.state, "Needs input");
  assert.equal(t.pings.length, 1);
  assert.match(t.pings[0] ?? "", /QA external 6 times at sha7/);
  // The parent's record names the QA issue it moved first, and both moves (MET-440 R1, R3).
  const records = t.memory.state.needsInput ?? {};
  assert.equal(
    records[parent.id]?.reason,
    `QA ${qa.key} needs input: QA external 6 times at sha7 on ${backend.key}`,
  );
  assert.equal(records[qa.id]?.reason, `QA external 6 times at sha7 on ${backend.key}`);
  for (const id of [parent.id, qa.id]) {
    assert.equal(
      records[id]?.next,
      `Check the outside service, then move ${qa.key} to Ready and ${parent.key} to In Progress.`,
    );
  }
  assert.equal(t.memory.state.triage?.intakePause, undefined, "not permanent");
  await t.loop.pause();
});

test("a revoked token pauses intake once per error signature, until a call succeeds", async () => {
  const time = manualClock();
  let revoked = true;
  const t = setup({
    extra: {
      clock: time.clock,
      ship: async () =>
        revoked
          ? { ok: false as const, error: "Linear API error: HTTP 401 Unauthorized" }
          : {
              ok: true as const,
              committed: true,
              created: true,
              prUrl: "https://github.test/o/r/pull/7",
            },
    },
  });
  t.linear.viewerFails = true;
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = t.linear.add({
    title: "A",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(t.memory.state.attempts[a.id], undefined);
  assert.deepEqual(t.memory.state.triage?.intakePause?.signatures, ["linear:401"]);
  assert.equal(t.pings.filter((p) => / stopped \(intake paused\)/.test(p)).length, 1);

  // The pause does not expire while the error persists: no new parent is split.
  t.linear.add({ title: "New work", description: "**Done when**\n- [ ] x\n\n**Size**: S" });
  time.advance(61 * 60_000);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key], "only the part retries");
  assert.ok(!t.logs.includes("intake resumed"));
  assert.equal(t.adapter.tasks.filter((task) => task.id.startsWith("grill-")).length, 0);
  t.adapter.pending[1]?.finish("ok");
  await t.loop.idle();
  // The same signature again: no second pause and no second notice.
  assert.equal(t.pings.length, 1, t.pings.join("\n"));
  assert.deepEqual(t.memory.state.triage?.intakePause?.signatures, ["linear:401"]);

  // A call that succeeds ends the pause.
  revoked = false;
  t.linear.viewerFails = false;
  time.advance(31 * 60_000);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending[2]?.finish("ok");
  await t.loop.idle();
  assert.equal(t.memory.state.triage?.intakePause, undefined);
  // The probe or the ok run ends it, whichever comes first.
  assert.ok(
    t.logs.some((line) => line.startsWith("intake resumed")),
    t.logs.join("\n"),
  );
  await t.loop.pause();
});

test("a paused intake probes the failing service every 10 minutes and resumes when it answers", async () => {
  const time = manualClock();
  const t = setup({
    extra: {
      clock: time.clock,
      ship: async () => ({ ok: false as const, error: "Linear API error: HTTP 401 Unauthorized" }),
    },
  });
  t.linear.viewerFails = true;
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = t.linear.add({
    title: "A",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.deepEqual(t.memory.state.triage?.intakePause?.signatures, ["linear:401"]);
  assert.equal(t.pings.length, 1);

  // Not before 10 minutes.
  time.advance(5 * 60_000);
  await t.loop.tick();
  assert.equal(t.linear.viewerCalls, 0);

  // A failing probe keeps the pause and sends nothing new.
  time.advance(5 * 60_000);
  await t.loop.tick();
  assert.equal(t.linear.viewerCalls, 1);
  assert.ok(t.memory.state.triage?.intakePause !== undefined);
  assert.equal(t.pings.length, 1);
  await t.loop.tick();
  assert.equal(t.linear.viewerCalls, 1, "one probe per 10 minutes");

  // The service recovers: the next probe ends the pause with one line, and no human acts.
  t.linear.viewerFails = false;
  time.advance(10 * 60_000);
  await t.loop.tick();
  assert.equal(t.linear.viewerCalls, 2);
  assert.equal(t.memory.state.triage?.intakePause, undefined);
  assert.ok(t.logs.includes("intake resumed: linear answered"), t.logs.join("\n"));
  assert.equal(t.pings.length, 1);

  // The same signature within 24 hours pauses again with one line and no new notice.
  const run = t.adapter.pending.at(-1);
  assert.ok(run, "the part retried after its backoff");
  run.finish("ok");
  await t.loop.idle();
  assert.deepEqual(pauseOf(t)?.signatures, ["linear:401"]);
  assert.ok(
    t.logs.includes("intake paused again: linear:401 within 24 h of the last pause, no new notice"),
    t.logs.join("\n"),
  );
  assert.equal(t.pings.length, 1);
  await t.loop.pause();
});

test("the coordinator's triage run switches harness on its own key, never the part's", async () => {
  const adapter = fakeAdapter({ triageFail: { status: "timeout", error: "timed out" } });
  const t = setup({ adapter });
  const { backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();
  assert.equal(
    t.memory.state.harnessSwitch?.[backend.id],
    undefined,
    "the builder part is untouched",
  );
  assert.equal(t.memory.state.harnessSwitch?.[`${backend.id}:coordinator`]?.from, "claude-code");
});

test("d011 asks the owner once with the trigger, the question and the options", async () => {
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
  const t = setup({ adapter });
  const { parent, backend, qa } = qaFixture(t);
  t.gh.open(backend.key, 7);

  assert.deepEqual((await t.loop.tick()).dispatched, [qa.key]);
  (await nextRun(t.adapter)).finish("ok", undefined, verdict(true, false));
  await t.loop.idle();
  assert.equal(parent.state, "Needs input");
  assert.equal(qa.state, "Needs input");
  assert.deepEqual(t.memory.state.qaFailures, {});
  assert.match(
    t.linear.comments.find((c) => c.key === parent.key)?.body ?? "",
    /needs an owner decision \(D-011, `money`\)[\s\S]*Question: Buy the paid plan/,
  );
  assert.equal(t.pings.length, 1);
  assert.match(t.pings[0] ?? "", /needs input \(money\)/);
});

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

test("two stalls do not send a part to Needs input while the harness switch can retry (MET-283)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const claude = fakeAdapter({ id: "claude-code" });
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: {
      adapters: { opencode: opencode.adapter, codex: codex.adapter, "claude-code": claude.adapter },
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = t.linear.add({
    title: "A",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });

  const stall = (run: PendingRun | undefined) => {
    assert.ok(run, "the run started");
    run.finish(
      "error",
      "stalled (no output for 10 min)",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "stalled",
    );
  };

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  stall(opencode.pending[0]);
  await t.loop.idle();
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  stall(codex.pending[0]);
  await t.loop.idle();

  assert.equal(a.state, "Ready", "a third harness can still retry it");
  assert.equal(t.memory.state.attempts[a.id], undefined);
  assert.equal(t.pings.length, 0);
  assert.equal(triageComments(t, a.key).length, 2);
  assert.ok(t.logs.some((line) => line.startsWith(`${a.key}: harness failure (error: stalled`)));

  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(claude.runs().length, 1, "the third try runs on Claude Code");
  claude.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("a sign-in failure counts no attempt while another harness can still retry (D-068)", async () => {
  const opencode = fakeAdapter({ id: "opencode" });
  const codex = fakeAdapter({ id: "codex" });
  const t = setup({
    adapter: opencode,
    config: BACKEND_ON_OPENCODE,
    extra: { adapters: { opencode: opencode.adapter, codex: codex.adapter } },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = t.linear.add({
    title: "A",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  opencode.pending[0]?.finish(
    "error",
    "not signed in",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "auth",
  );
  await t.loop.idle();
  assert.equal(t.memory.state.attempts[a.id], undefined, "codex can still retry it");
  assert.equal(a.state, "Ready");
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  assert.equal(codex.runs().length, 1, "the retry runs on Codex");
  codex.pending[0]?.finish("ok");
  await t.loop.idle();
});

test("an outside error on a run counts no attempt and the part waits out its backoff", async () => {
  const time = manualClock();
  const t = setup({
    extra: {
      clock: time.clock,
      ship: async () => ({ ok: false as const, error: "push failed: fetch failed (ECONNRESET)" }),
    },
  });
  const parent = t.linear.add({ title: "P", state: "In Progress" });
  const a = t.linear.add({
    title: "A",
    parentId: parent.id,
    description: `${partMarker("backend")}\n**Size**: S`,
  });
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  t.adapter.pending[0]?.finish("ok");
  await t.loop.idle();
  assert.equal(a.state, "Ready");
  assert.equal(t.memory.state.attempts[a.id], undefined);
  assert.match(triageComments(t, a.key)[0] ?? "", /is `external`\./);
  assert.equal(t.memory.state.triage?.intakePause, undefined, "a network error is not permanent");

  assert.deepEqual((await t.loop.tick()).dispatched, [], "it waits");
  time.advance(16 * 60_000);
  assert.deepEqual((await t.loop.tick()).dispatched, [a.key]);
  await t.loop.pause();
});
