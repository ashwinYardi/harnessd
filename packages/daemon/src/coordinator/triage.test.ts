import assert from "node:assert/strict";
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
  formatTriageComment,
  parseTriageReply,
  passesElsewhere,
  runBaseChecks,
  type TriageFacts,
  triageMessage,
  triagePart,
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
  base: { T1: [{ command: "pnpm test", passed: true, detail: "exit 0" }] },
};

function decided(...entries: Array<[string, CaseTriage["class"]]>): CaseTriage[] {
  return entries.map(([id, cls]) => ({ id, class: cls, evidence: `${id} is ${cls}` }));
}

test("caseCommands takes the daemon case's repro and each backticked command of an agent case", () => {
  assert.deepEqual(caseCommands(tests), ["pnpm test"]);
  assert.deepEqual(caseCommands(agentCase), ["pnpm --filter x test"]);
  assert.deepEqual(caseCommands(functional), []);
});

test("a case passes elsewhere only when CI is green at the head and each command passes on base", () => {
  assert.equal(passesElsewhere(tests, green), true);
  assert.equal(passesElsewhere(tests, { ...green, ci: { state: "fail", lines: "" } }), false);
  assert.equal(passesElsewhere(tests, { ...green, ci: { state: "pending", lines: "" } }), false);
  assert.equal(
    passesElsewhere(tests, {
      ...green,
      base: { T1: [{ command: "pnpm test", passed: false, detail: "exit 1" }] },
    }),
    false,
  );
  // A case with no command cannot be run on base, so the rule never applies to it.
  assert.equal(passesElsewhere(functional, green), false);
});

test("parseTriageReply needs one entry per case with a known class and evidence", () => {
  const ok = parseTriageReply(
    JSON.stringify({
      cases: [
        { id: "T1", class: "setup", evidence: "CI passed" },
        { id: "C2", class: "code", evidence: "Save has no handler" },
      ],
    }),
    ["T1", "C2"],
  );
  assert.ok(ok.ok);
  assert.deepEqual(
    ok.cases.map((c) => c.class),
    ["setup", "code"],
  );

  for (const [reply, error] of [
    ["not json", /not JSON/],
    [JSON.stringify({ cases: [{ id: "T1", class: "setup", evidence: "x" }] }), /missing case "C2"/],
    [
      JSON.stringify({
        cases: [
          { id: "T1", class: "weird", evidence: "x" },
          { id: "C2", class: "code", evidence: "x" },
        ],
      }),
      /class/,
    ],
    [
      JSON.stringify({
        cases: [
          { id: "T1", class: "code", evidence: "" },
          { id: "C2", class: "code", evidence: "x" },
        ],
      }),
      /evidence/,
    ],
    [
      JSON.stringify({
        cases: [
          { id: "T1", class: "code", evidence: "x" },
          { id: "C2", class: "code", evidence: "x" },
        ],
        extra: 1,
      }),
      /unknown key/,
    ],
  ] as const) {
    const parsed = parseTriageReply(reply, ["T1", "C2"]);
    assert.equal(parsed.ok, false, reply);
    if (!parsed.ok) assert.match(parsed.error, error);
  }
});

test("a d011 class needs a full escalation with a D-011 trigger", () => {
  const withEscalation = parseTriageReply(
    JSON.stringify({
      cases: [{ id: "C2", class: "d011", evidence: "needs a new public API" }],
      escalation: {
        trigger: "public_api_data_model_or_protected_path",
        question: "Add the API?",
        options: ["yes", "no"],
        recommendation: "no",
      },
    }),
    ["C2"],
  );
  assert.ok(withEscalation.ok);
  assert.equal(withEscalation.escalation?.trigger, "public_api_data_model_or_protected_path");

  const noTrigger = parseTriageReply(
    JSON.stringify({ cases: [{ id: "C2", class: "d011", evidence: "x" }] }),
    ["C2"],
  );
  assert.ok(noTrigger.ok);
  assert.equal(noTrigger.escalation, undefined);
});

test("triage: a case that fails in QA but passes on CI and on base is setup, never code", () => {
  const out = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [tests],
    decided: decided(["T1", "code"]),
    facts: green,
  });
  assert.equal(out.class, "setup");
  assert.deepEqual(out.fixCases, []);
  assert.match(out.evidence, /CI passed at the head and `pnpm test` passed on the base branch/);
  assert.match(out.action, /fresh worktree/);
  assert.ok(
    out.logs.some((line) => /MET-287: T1 fails in QA but passes on CI and base/.test(line)),
  );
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
    facts: { ci: { state: "pass", lines: "" }, base: {} },
  });
  assert.equal(first.class, "flaky");
  assert.deepEqual(first.flaky, { head: "abc1234567", items: ["Has tests"] });

  const again = triagePart({
    partKey: part.key,
    head: "abc1234567",
    cases: [functional],
    decided: decided(["C2", "flaky"]),
    facts: { ci: { state: "pass", lines: "" }, base: {} },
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
    facts: { ci: { state: "pass", lines: "" }, base: {} },
    flaky: { head: "abc1234567", items: ["Has tests"] },
  });
  assert.equal(newHead.class, "flaky");
});

test("triage: harness, external and d011 keep their class; d011 without an escalation is code", () => {
  const facts: TriageFacts = { ci: { state: "unknown", lines: "" }, base: {} };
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
    /## Base branch\n\n- T1: `pnpm test` passed \(exit 0\)\n- C2: no command to run/,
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

test("runBaseChecks runs each case command on a base checkout and removes it", async () => {
  const ran: Array<{ command: string; cwd: string }> = [];
  const checkouts: Array<{ branch: string; sha: string }> = [];
  const removed: string[] = [];
  const base = await runBaseChecks(
    { partKey: part.key, base: "main", cases: [tests, agentCase, functional] },
    {
      worktrees: {
        async checkout(input) {
          checkouts.push({ branch: input.branch, sha: input.sha });
          return { path: "/wt/base", branch: input.branch, resumed: false };
        },
        async remove(path) {
          removed.push(path);
          return { removed: true };
        },
      },
      setupCommand: "pnpm install",
      runCommand: async (command, cwd) => {
        ran.push({ command, cwd });
        return command === "pnpm --filter x test"
          ? { exitCode: 1, timedOut: false, output: "fail" }
          : { exitCode: 0, timedOut: false, output: "ok" };
      },
    },
  );
  assert.deepEqual(checkouts, [{ branch: "main", sha: "origin/main" }]);
  assert.deepEqual(
    ran.map((r) => r.command),
    ["pnpm install", "pnpm test", "pnpm --filter x test"],
  );
  assert.deepEqual(removed, ["/wt/base"]);
  assert.deepEqual(base, {
    T1: [{ command: "pnpm test", passed: true, detail: "exit 0" }],
    C1: [{ command: "pnpm --filter x test", passed: false, detail: "exit 1" }],
  });
});

test("runBaseChecks with no command checks nothing out; a checkout error reports no base result", async () => {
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
  const none = await runBaseChecks(
    { partKey: part.key, base: "main", cases: [functional] },
    { worktrees, runCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }) },
  );
  assert.deepEqual(none, {});
  assert.equal(checked, 0);
  const logs: string[] = [];
  const failed = await runBaseChecks(
    { partKey: part.key, base: "main", cases: [tests] },
    {
      worktrees,
      runCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
      log: (line) => logs.push(line),
    },
  );
  assert.deepEqual(failed, {});
  assert.match(logs[0] ?? "", /MET-287: could not check out main for triage: no such ref/);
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
