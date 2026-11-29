import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  type HarnessAdapter,
  type LinkedIssue,
  type ResolvedAgentConfig,
  type RunResult,
  type Task,
  validateMessage,
} from "@harnessd/shared";
import type { QaCase } from "./state.ts";
import {
  buildTriagePrompt,
  type CaseTriage,
  caseCommands,
  classifyRunFailure,
  decideTriage,
  errorSignature,
  formatTriageComment,
  passesOnRerun,
  recentlyPaused,
  runHeadChecks,
  TRIAGE_ENV_KEYS,
  type TriageFacts,
  triageMessage,
  triagePart,
  triageQaReviews,
} from "./triage.ts";

const agent: ResolvedAgentConfig = {
  name: "coordinator",
  role: "coordinator",
  harness: "claude-code",
  instructions: "Triage each failure.",
  rules: [],
  skills: [],
};

const part: LinkedIssue = {
  id: "id-287",
  key: "MET-287",
  title: "Triage QA",
  description: "**Goal**\nTriage.\n\n**Done when**\n- [ ] Works\n- [ ] Has tests",
  priority: 2,
  state: "In Review",
  labels: [],
  size: "S",
  doneWhen: [
    { text: "Works", checked: false },
    { text: "Has tests", checked: false },
  ],
  url: "https://linear.test/MET-287",
  blockedBy: [],
  parentId: "id-200",
  parentKey: "MET-200",
  blockers: [],
};

const tests: QaCase = {
  id: "T1",
  item: "Tests",
  repro: "pnpm test",
  expected: "exit 0",
  actual: "exited with code 1\nEADDRINUSE",
};
const agentCase: QaCase = {
  id: "C1",
  item: "Works",
  repro: "1. run `pnpm --filter x test`\n2. open the page",
  expected: "the page shows the list",
  actual: "the page is empty",
};
const functional: QaCase = {
  id: "C2",
  item: "Has tests",
  repro: "open the page and click Save",
  expected: "saved",
  actual: "nothing happens",
};

const green: TriageFacts = {
  ci: { state: "pass", lines: "- CI / test: success" },
  rerun: { T1: [{ command: "pnpm test", passed: true, detail: "exit 0" }] },
};

function decided(...entries: Array<[string, CaseTriage["class"]]>): CaseTriage[] {
  return entries.map(([id, cls]) => ({ id, class: cls, evidence: `${id} is ${cls}` }));
}

test("caseCommands takes the daemon case's repro and each backticked command of an agent case", () => {
  assert.deepEqual(caseCommands(tests), ["pnpm test"]);
  assert.deepEqual(caseCommands(agentCase), ["pnpm --filter x test"]);
  assert.deepEqual(caseCommands(functional), []);
});

test("a case passes on rerun only when CI is green at the head and each command passes on a fresh head checkout", () => {
  assert.equal(passesOnRerun(tests, green), true);
  assert.equal(passesOnRerun(tests, { ...green, ci: { state: "fail", lines: "" } }), false);
  assert.equal(passesOnRerun(tests, { ...green, ci: { state: "pending", lines: "" } }), false);
  assert.equal(
    passesOnRerun(tests, {
      ...green,
      rerun: { T1: [{ command: "pnpm test", passed: false, detail: "exit 1" }] },
    }),
    false,
  );
  // A case with no command cannot be rerun, so the rule never applies to it.
  assert.equal(passesOnRerun(functional, green), false);
});

test("triage: a case that fails in QA but passes on a fresh checkout of the same head is setup", () => {
  const out = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [tests],
    decided: decided(["T1", "code"]),
    facts: green,
  });
  assert.equal(out.class, "setup");
  assert.deepEqual(out.fixCases, []);
  assert.match(
    out.evidence,
    /CI passed at the head and `pnpm test` passed on a fresh checkout of the head/,
  );
  assert.match(out.action, /fresh worktree/);
  assert.deepEqual(out.setup, { head: "abc1234567", items: ["Tests"] });
  assert.ok(
    out.logs.some((line) => /MET-287: T1 fails in QA but passes on a fresh checkout/.test(line)),
  );
});

test("triage: setup needs a passing rerun on the same head; a regression that fails there is code", () => {
  // The command fails again on a fresh checkout of the PR head: a regression, not setup,
  // even when the coordinator says setup (a pass on the base branch proves nothing).
  const regression = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [tests],
    decided: decided(["T1", "setup"]),
    facts: {
      ci: { state: "pass", lines: "" },
      rerun: { T1: [{ command: "pnpm test", passed: false, detail: "exit 1" }] },
    },
  });
  assert.equal(regression.class, "code");
  assert.deepEqual(
    regression.fixCases.map((c) => c.id),
    ["T1"],
  );
  // No rerun (CI did not pass, or no command): setup cannot be shown, so it is code.
  for (const facts of [
    { ci: { state: "fail" as const, lines: "" }, rerun: {} },
    { ci: { state: "pass" as const, lines: "" }, rerun: {} },
  ]) {
    assert.equal(
      triagePart({
        partKey: part.key,
        head: "abc1234567",
        cases: [functional],
        decided: decided(["C2", "setup"]),
        facts,
      }).class,
      "code",
    );
  }
});

test("triage: a second setup verdict for a case at the same head is code", () => {
  const again = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [tests],
    decided: decided(["T1", "setup"]),
    facts: green,
    setup: { head: "abc1234567", items: ["Tests"] },
  });
  assert.equal(again.class, "code");
  assert.ok(
    again.logs.includes(
      "MET-287: setup case T1 (Tests) failed again at abc1234 after a fresh rerun, treated as code",
    ),
    again.logs.join("\n"),
  );
  const newHead = triagePart({
    partKey: part.key,
    head: "def7654321",
    cases: [tests],
    decided: decided(["T1", "setup"]),
    facts: green,
    setup: { head: "abc1234567", items: ["Tests"] },
  });
  assert.equal(newHead.class, "setup");
});

test("triage: the flaky record is per case, so flaky twice is code when classes mix", () => {
  // Round 1: T1 is setup and C2 flaky; setup decides the part, but C2 is still recorded.
  const first = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [tests, functional],
    decided: decided(["T1", "setup"], ["C2", "flaky"]),
    facts: green,
  });
  assert.equal(first.class, "setup");
  assert.deepEqual(first.flaky, { head: "abc1234567", items: ["Has tests"] });
  // Round 2 at the same head: C2 flaky again is code.
  const again = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [functional],
    decided: decided(["C2", "flaky"]),
    facts: green,
    ...(first.flaky === undefined ? {} : { flaky: first.flaky }),
  });
  assert.equal(again.class, "code");
});

test("triage: code sends only the open code cases to the builder", () => {
  const out = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [tests, functional],
    decided: decided(["T1", "setup"], ["C2", "code"]),
    facts: green,
  });
  assert.equal(out.class, "code");
  assert.deepEqual(
    out.fixCases.map((c) => c.id),
    ["C2"],
  );
  assert.match(out.action, /fix with 1 code case/);
});

test("triage: flaky reruns once; the same case failing again at the same head is code", () => {
  const first = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [functional],
    decided: decided(["C2", "flaky"]),
    facts: { ci: { state: "pass", lines: "" }, rerun: {} },
  });
  assert.equal(first.class, "flaky");
  assert.deepEqual(first.flaky, { head: "abc1234567", items: ["Has tests"] });

  const again = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [functional],
    decided: decided(["C2", "flaky"]),
    facts: { ci: { state: "pass", lines: "" }, rerun: {} },
    flaky: { head: "abc1234567", items: ["Has tests"] },
  });
  assert.equal(again.class, "code");
  assert.deepEqual(
    again.fixCases.map((c) => c.id),
    ["C2"],
  );
  assert.ok(
    again.logs.includes(
      "MET-287: flaky case C2 (Has tests) failed again at abc1234, treated as code; nothing filed",
    ),
  );

  // A new head is a new rerun.
  const newHead = triagePart({
    partKey: part.key,
    head: "def7654321",
    cases: [functional],
    decided: decided(["C2", "flaky"]),
    facts: { ci: { state: "pass", lines: "" }, rerun: {} },
    flaky: { head: "abc1234567", items: ["Has tests"] },
  });
  assert.equal(newHead.class, "flaky");
});

test("triage: harness, external and d011 keep their class; d011 without an escalation is code", () => {
  const facts: TriageFacts = { ci: { state: "unknown", lines: "" }, rerun: {} };
  for (const cls of ["harness", "external"] as const) {
    const out = triagePart({
      partKey: part.key,
      head: "h",
      cases: [functional],
      decided: decided(["C2", cls]),
      facts,
    });
    assert.equal(out.class, cls);
    assert.deepEqual(out.fixCases, []);
  }
  const escalation = {
    trigger: "money" as const,
    question: "Buy it?",
    options: ["yes", "no"],
    recommendation: "no",
  };
  const d011 = triagePart({
    partKey: part.key,
    head: "h",
    cases: [functional],
    decided: decided(["C2", "d011"]),
    facts,
    escalation,
  });
  assert.equal(d011.class, "d011");
  assert.deepEqual(d011.escalation, escalation);
  const noEscalation = triagePart({
    partKey: part.key,
    head: "h",
    cases: [functional],
    decided: decided(["C2", "d011"]),
    facts,
  });
  assert.equal(noEscalation.class, "code");
});

test("the triage comment renders the protocol message as readable text", () => {
  const message = triageMessage({
    id: "t1",
    issue: "MET-200",
    part: "MET-287",
    round: 1,
    body: { class: "setup", evidence: "CI passed", action: "Rerun QA on a fresh worktree" },
  });
  assert.deepEqual(validateMessage(message), { ok: true, message });
  const text = formatTriageComment(message);
  assert.match(text, /^\*\*harnessd triage\*\*: MET-287 round 1 is `setup`\./);
  assert.match(text, /Evidence: CI passed/);
  assert.match(text, /Action: Rerun QA on a fresh worktree/);
});

test("buildTriagePrompt carries each failing case, the CI result and the base result", () => {
  const prompt = buildTriagePrompt({
    agent,
    part,
    head: "abc1234567",
    cases: [tests, functional],
    facts: green,
  });
  assert.match(prompt, /- T1 \(Tests\)/);
  assert.match(prompt, /actual: exited with code 1/);
  assert.match(prompt, /## CI at abc1234\n\nState: pass\n- CI \/ test: success/);
  assert.match(
    prompt,
    /## Fresh rerun at abc1234\n\n- T1: `pnpm test` passed \(exit 0\)\n- C2: no command to run/,
  );
  for (const cls of ["code", "setup", "flaky", "harness", "external", "d011"]) {
    assert.match(prompt, new RegExp(`\`${cls}\``));
  }
  assert.match(prompt, /read-only/);
});

function adapterReplying(reply: string | Pick<RunResult, "status" | "error">) {
  const tasks: Task[] = [];
  const adapter: HarnessAdapter = {
    id: "claude-code",
    start(task) {
      tasks.push(task);
      const result: RunResult = {
        status: typeof reply === "string" ? "ok" : reply.status,
        exitCode: 0,
        durationMs: 1,
        tokens: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 },
      };
      if (typeof reply === "string") result.finalText = reply;
      else if (reply.error !== undefined) result.error = reply.error;
      return {
        events: (async function* () {
          yield { type: "end" as const, result };
        })(),
        result: Promise.resolve(result),
        cancel: async () => {},
      };
    },
  };
  return { adapter, tasks };
}

test("decideTriage runs one read-only coordinator task and returns the checked classes", async () => {
  const { adapter, tasks } = adapterReplying(
    JSON.stringify({ cases: [{ id: "C2", class: "code", evidence: "no handler" }] }),
  );
  const out = await decideTriage(
    { part, head: "abc1234567", cases: [functional], facts: green },
    { adapter, agent, cwd: "/repo" },
  );
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.readOnly, true);
  assert.match(tasks[0]?.id ?? "", /^triage-MET-287-/);
  assert.deepEqual(out.cases, [{ id: "C2", class: "code", evidence: "no handler" }]);
  assert.equal(out.tokens.input, 5);
});

test("an unusable triage reply or a failed run falls back to code for every case", async () => {
  for (const reply of ["nope", { status: "error" as const, error: "stalled" }]) {
    const logs: string[] = [];
    const { adapter } = adapterReplying(reply);
    const out = await decideTriage(
      { part, head: "abc1234567", cases: [functional], facts: green },
      { adapter, agent, cwd: "/repo", log: (line) => logs.push(line) },
    );
    assert.deepEqual(
      out.cases.map((c) => c.class),
      ["code"],
    );
    assert.ok(out.error !== undefined);
    assert.match(logs[0] ?? "", /^MET-287: triage failed \(.+\), every case is code$/);
  }
});

test("runHeadChecks reruns each case command on a fresh checkout of the PR head, with a minimal env", async () => {
  const ran: Array<{ command: string; cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }> =
    [];
  const checkouts: Array<{ issueKey: string; suffix?: string; branch: string; sha: string }> = [];
  const removed: string[] = [];
  const rerun = await runHeadChecks(
    {
      partKey: part.key,
      branch: "met-287",
      head: "abc1234567",
      cases: [tests, agentCase, functional],
    },
    {
      worktrees: {
        async checkout(input) {
          checkouts.push({
            issueKey: input.issueKey,
            ...(input.suffix === undefined ? {} : { suffix: input.suffix }),
            branch: input.branch,
            sha: input.sha,
          });
          return { path: "/wt/head", branch: input.branch, resumed: false };
        },
        async remove(path) {
          removed.push(path);
          return { removed: true };
        },
      },
      setupCommand: "pnpm install",
      env: { PATH: "/bin", HOME: "/home/x", LANG: "C", GH_TOKEN: "secret", LINEAR_API_KEY: "k" },
      budgetMs: 60_000,
      runCommand: async (command, cwd, timeoutMs, _signal, env) => {
        ran.push({ command, cwd, timeoutMs, ...(env === undefined ? {} : { env: { ...env } }) });
        assert.ok(existsSync(env?.HOME ?? ""), "the temp HOME exists while commands run");
        return command === "pnpm --filter x test"
          ? { exitCode: 1, timedOut: false, output: "fail" }
          : { exitCode: 0, timedOut: false, output: "ok" };
      },
    },
  );
  assert.deepEqual(checkouts, [
    { issueKey: "MET-287", suffix: "triage", branch: "met-287", sha: "abc1234567" },
  ]);
  assert.deepEqual(
    ran.map((r) => r.command),
    ["pnpm install", "pnpm test", "pnpm --filter x test"],
  );
  const homes = new Set(ran.map((r) => r.env?.HOME));
  assert.equal(homes.size, 1, "one HOME for the whole rerun");
  const home = [...homes][0] ?? "";
  assert.notEqual(home, "/home/x", "never the daemon's HOME");
  assert.ok(home.startsWith(tmpdir()), home);
  assert.equal(existsSync(home), false, "the temp HOME is removed afterwards");
  for (const r of ran) {
    assert.equal(r.cwd, "/wt/head");
    assert.ok(r.timeoutMs > 0 && r.timeoutMs <= 60_000, "each command has a timeout");
    // No token and no daemon HOME reach a command from an agent's repro.
    assert.deepEqual(r.env, { PATH: "/bin", LANG: "C", HOME: home, CI: "1" });
  }
  assert.deepEqual([...TRIAGE_ENV_KEYS], ["PATH", "LANG"]);
  assert.deepEqual(removed, ["/wt/head"]);
  assert.deepEqual(rerun, {
    T1: [{ command: "pnpm test", passed: true, detail: "exit 0" }],
    C1: [{ command: "pnpm --filter x test", passed: false, detail: "exit 1" }],
  });
});

test("runHeadChecks with no command checks nothing out; a checkout error reports no result", async () => {
  let checked = 0;
  const worktrees = {
    async checkout() {
      checked += 1;
      throw new Error("no such ref");
    },
    async remove() {
      return { removed: true };
    },
  };
  const input = { partKey: part.key, branch: "met-287", head: "abc1234567" };
  const none = await runHeadChecks(
    { ...input, cases: [functional] },
    { worktrees, runCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }) },
  );
  assert.deepEqual(none, {});
  assert.equal(checked, 0);
  const logs: string[] = [];
  const failed = await runHeadChecks(
    { ...input, cases: [tests] },
    {
      worktrees,
      runCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
      log: (line) => logs.push(line),
    },
  );
  assert.deepEqual(failed, {});
  assert.match(logs[0] ?? "", /MET-287: could not check out abc1234 for triage: no such ref/);
});

test("triage reads CI for the judged head only, and reruns commands only when that CI passed", async () => {
  const pr = {
    number: 7,
    title: "t",
    url: "https://github.test/pull/7",
    headRefName: "met-287",
    headRefOid: "abc1234567",
    baseRefName: "main",
    isDraft: false,
  };
  async function round(ci: { state: "pass" | "fail"; lines: string; head?: string }) {
    const reruns: string[] = [];
    const seen: TriageFacts[] = [];
    const logs: string[] = [];
    await triageQaReviews(
      [{ part, pr, decision: "request_changes", failing: ["x"], cases: [tests] }],
      { issueKey: "MET-200", round: 1, flaky: {}, setup: {} },
      {
        readCi: async () => ci,
        runHead: async (_part, judged) => {
          reruns.push(judged.headRefOid);
          return green.rerun;
        },
        decide: async (input) => {
          seen.push(input.facts);
          return undefined;
        },
        comment: async () => {},
        log: (line) => logs.push(line),
      },
    );
    return { reruns, facts: seen[0], logs };
  }
  const ok = await round({ state: "pass", lines: "- CI / test: success", head: "abc1234567" });
  assert.deepEqual(ok.reruns, ["abc1234567"]);
  assert.equal(ok.facts?.ci.state, "pass");

  // CI read at another head is unknown, and no command runs.
  const moved = await round({ state: "pass", lines: "- CI / test: success", head: "fff0000000" });
  assert.deepEqual(moved.reruns, []);
  assert.equal(moved.facts?.ci.state, "unknown");
  assert.deepEqual(moved.facts?.rerun, {});

  const red = await round({ state: "fail", lines: "- CI / test: failure", head: "abc1234567" });
  assert.deepEqual(red.reruns, [], "no command from a repro runs unless CI passed");
});

test("errorSignature names the service and the error of an outside failure", () => {
  assert.equal(errorSignature("Linear API error: HTTP 401 Unauthorized"), "linear:401");
  assert.equal(errorSignature("linear: Authentication required, token revoked"), "linear:401");
  assert.equal(errorSignature("push failed: HTTP 403"), "github:403");
  assert.equal(errorSignature("gh: Bad credentials"), "github:401");
  assert.equal(errorSignature("Linear: issue limit reached"), "linear:limit");
});

function run(fields: Partial<RunResult>): RunResult {
  return {
    status: "error",
    exitCode: 1,
    durationMs: 1,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...fields,
  };
}

test("classifyRunFailure: a stall, timeout or adapter error is harness; a network error is external", () => {
  assert.equal(classifyRunFailure(run({ reason: "stalled", error: "stalled" })).class, "harness");
  assert.equal(classifyRunFailure(run({ status: "timeout" })).class, "harness");
  assert.equal(classifyRunFailure(run({ error: "exited with code 1" })).class, "harness");
  const net = classifyRunFailure(run({ error: "fetch failed: ECONNRESET" }));
  assert.equal(net.class, "external");
  assert.equal(net.permanent, false);
  // A ship failure ran on a working harness: the run was ok, the push failed.
  const ship = classifyRunFailure(run({ status: "ok" }), run({ error: "push failed: HTTP 403" }));
  assert.equal(ship.class, "external");
  assert.equal(ship.permanent, true);
  assert.equal(
    classifyRunFailure(run({ status: "ok" }), run({ error: "no changes" })).class,
    "code",
  );
  assert.equal(
    classifyRunFailure(run({ reason: "turn_cap", error: "turn cap (80 turns)" })).class,
    "code",
  );
});

test("recentlyPaused remembers an ended pause's signature for 24 hours", () => {
  const now = new Date("2026-11-29T12:00:00.000Z");
  const recent = {
    "linear:401": "2026-11-29T00:00:00.000Z",
    "github:403": "2026-11-28T11:00:00.000Z",
  };
  assert.equal(recentlyPaused(recent, "linear:401", now), true);
  assert.equal(recentlyPaused(recent, "github:403", now), false, "older than 24 hours");
  assert.equal(recentlyPaused(recent, "linear:403", now), false);
  assert.equal(recentlyPaused(undefined, "linear:401", now), false);
});
