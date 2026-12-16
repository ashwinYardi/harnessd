import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, ConfigLayer, LinkedIssue, ResolvedAgentConfig } from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import {
  agentForKind,
  agentForRole,
  agentsForKind,
  agentsForRole,
  briefDoneWhen,
  budgetMs,
  buildPartPrompt,
  buildResumePrompt,
  DOCS_RULE,
  maxTurns,
  partBrief,
  pickAgentForPart,
  planningAgentName,
} from "./dispatch.ts";
import type { QaFeedback } from "./state.ts";

const limits = mergeLayers([]).limits;

const agent: ResolvedAgentConfig = {
  name: "backend",
  role: "backend",
  harness: "claude-code",
  instructions: "Global rules.\n\nBackend rules.",
  rules: [],
  skills: [],
};

const issue: LinkedIssue = {
  id: "id-41",
  key: "MET-41",
  title: 'Serve "avatars"',
  description: "harnessd part: backend\n**Brief**\nAdd it.",
  priority: 2,
  state: "In Progress",
  labels: [],
  size: "S",
  doneWhen: [],
  url: "https://linear.test/MET-41",
  blockedBy: [],
  parentId: "id-40",
  parentKey: "MET-40",
  blockers: [],
};

const briefIssue: LinkedIssue = {
  ...issue,
  description: [
    "harnessd part: backend",
    "Part of [MET-40](https://linear.test/MET-40): Agents show avatars. Role: backend.",
    "",
    "**Goal**",
    "Serve the avatar field from the API.",
    "",
    "**Done when**",
    "- [ ] Avatars show",
    "",
    "**Files**",
    "- packages/daemon/src/api.ts",
    "",
    "**Steps**",
    "1. Add the avatar field.",
    "",
    "**Verify**",
    "- `pnpm test` → the API tests pass",
    "",
    "**Out of scope**",
    "The board UI.",
    "",
    "**Decisions**",
    "- D-014: Sets the part sizes.",
    "",
    "**Why**",
    "People tell agents apart.",
    "",
    "**Size**: S",
  ].join("\n"),
};

test("budgets are S 30 minutes and M 2 hours; a missing size is M; L has none", () => {
  assert.equal(budgetMs("S", limits), 30 * 60_000);
  assert.equal(budgetMs("M", limits), 120 * 60_000);
  assert.equal(budgetMs(undefined, limits), 120 * 60_000);
  assert.equal(budgetMs("L", limits), undefined);
});

test("turn caps are per size for builders, QA and the reviewer, and fixed for the coordinator", () => {
  // Builders have no cap unless the config sets one for the size (D-070).
  assert.equal(maxTurns("backend", "S", limits), undefined);
  assert.equal(maxTurns("frontend", "M", limits), undefined);
  assert.equal(maxTurns("backend", undefined, limits), undefined);
  assert.equal(maxTurns("backend", "L", limits), undefined);
  assert.equal(maxTurns("qa", "S", limits), 40);
  assert.equal(maxTurns("qa", "M", limits), 80);
  assert.equal(maxTurns("qa", undefined, limits), 80);
  assert.equal(maxTurns("reviewer", "S", limits), 30);
  assert.equal(maxTurns("reviewer", "M", limits), 60);
  assert.equal(maxTurns("reviewer", undefined, limits), 60);
  assert.equal(maxTurns("reviewer", "L", limits), 60);
  assert.equal(maxTurns("coordinator", undefined, limits), 50);
  // The config key is read per size.
  const lower = { ...limits, max_turns: { S: 20, M: 30 } };
  assert.equal(maxTurns("backend", "S", lower), 20);
  assert.equal(maxTurns("backend", "M", lower), 30);
  // A missing or unknown size counts as M.
  assert.equal(maxTurns("backend", undefined, lower), 30);
  assert.equal(maxTurns("backend", "L", lower), 30);
  // A size with no value stays uncapped.
  const onlyS = { ...limits, max_turns: { S: 20 } };
  assert.equal(maxTurns("backend", "S", onlyS), 20);
  assert.equal(maxTurns("backend", "M", onlyS), undefined);
});

test("agentForRole prefers the agent named after the role", () => {
  const config = mergeLayers([]);
  assert.equal(agentForRole(config, "qa"), "qa");
  config.agents = {
    zed: { name: "zed", role: "qa", harness: "claude-code", level: "senior", instructions: [] },
    ada: { name: "ada", role: "qa", harness: "codex", level: "senior", instructions: [] },
  };
  assert.equal(agentForRole(config, "qa"), "ada");
  assert.equal(agentForRole(config, "backend"), undefined);
});

test("agents are picked by role, level and name order, with no busy state (D-108)", () => {
  const config = mergeLayers([]);
  const row = (name: string, role: string, level: "junior" | "senior" = "senior"): Agent => ({
    name,
    role,
    harness: "claude-code",
    level,
    instructions: [],
  });
  config.agents = {
    zed: row("zed", "backend"),
    backend: row("backend", "backend", "junior"),
    junior2: row("junior2", "backend", "junior"),
    senior2: row("senior2", "backend"),
    qa: row("qa", "qa"),
    "qa-2": row("qa-2", "qa"),
  };
  assert.deepEqual(agentsForRole(config, "backend"), ["backend", "junior2", "senior2", "zed"]);
  assert.deepEqual(agentsForKind(config, "qa"), ["qa", "qa-2"]);
  assert.deepEqual(pickAgentForPart(config, "backend", "junior"), {
    agent: "backend",
    juniorOnSenior: false,
  });
  assert.deepEqual(pickAgentForPart(config, "backend", "senior"), {
    agent: "senior2",
    juniorOnSenior: false,
  });
  config.agents = {
    senior2: row("senior2", "backend"),
    zed: row("zed", "backend"),
  };
  assert.deepEqual(pickAgentForPart(config, "backend", "junior"), {
    agent: "senior2",
    juniorOnSenior: true,
  });
  config.agents = { junior2: row("junior2", "backend", "junior") };
  assert.equal(
    pickAgentForPart(config, "backend", "senior"),
    undefined,
    "a senior part never takes a junior agent",
  );
});

test("agentForKind finds a coordinator-kind, reviewer-kind or qa-kind agent on a custom role (MET-1064)", () => {
  const layer: ConfigLayer = {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: {},
    agents: {},
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
    roles: {
      lead: { kind: "coordinator" },
      checker: { kind: "reviewer" },
      tester: { kind: "qa" },
      docs: { kind: "builder" },
    },
  };
  const config = mergeLayers([layer]);
  const agentRow = (name: string, role: string) => ({
    name,
    role,
    harness: "claude-code" as const,
    level: "senior" as const,
    instructions: [],
  });
  config.agents = {
    lead: agentRow("lead", "lead"),
    reviewer2: agentRow("reviewer2", "checker"),
    tester2: agentRow("tester2", "tester"),
    docs: agentRow("docs", "docs"),
  };
  assert.equal(agentForKind(config, "coordinator"), "lead");
  assert.equal(agentForKind(config, "reviewer"), "reviewer2");
  assert.equal(agentForKind(config, "qa"), "tester2");
  assert.equal(agentForKind(config, "builder"), "docs");
  // An agent named after the kind wins, keeping the preset behaviour.
  config.agents.qa = agentRow("qa", "tester");
  assert.equal(agentForKind(config, "qa"), "qa");
  config.agents.tester = agentRow("tester", "tester");
  assert.equal(agentForKind(config, "qa"), "qa");
  const empty = mergeLayers([]);
  empty.agents = {};
  assert.equal(agentForKind(empty, "coordinator"), undefined);
});

test("the part prompt layers the instructions and the brief; the daemon ships the work", () => {
  const prompt = buildPartPrompt({ agent, issue, branch: "met-41-serve-avatars" });
  for (const text of [
    "You are backend, the harnessd backend agent.",
    "## Your instructions\nGlobal rules.\n\nBackend rules.",
    '## Task MET-41: Serve "avatars"\nURL: https://linear.test/MET-41\nParent: MET-40\nSize: S',
    "**Brief**\nAdd it.",
    "on branch `met-41-serve-avatars`",
    "Edit and test only in this worktree.",
    "Do not run `git commit`, `git push` or `gh pr create`",
    "harnessd pushes the branch and opens the PR after your run.",
    "End with a last message: a summary of the change, and one line on how you checked it.",
    "Do not merge.",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.ok(!prompt.includes("Commit your changes"));
  assert.ok(!prompt.includes("gh pr create --title"));
});

test("a part body with the fixed brief starts with that brief and keeps the rest after (MET-162)", () => {
  const prompt = buildPartPrompt({ agent, issue: briefIssue, branch: "met-41-serve-avatars" });
  assert.ok(prompt.startsWith("**Goal**\nServe the avatar field from the API."), prompt);
  const order = [
    "**Goal**",
    "**Done when**",
    "**Files**",
    "**Steps**",
    "**Verify**",
    "**Out of scope**",
    "## Your instructions",
    "## Task MET-41",
    "**Decisions**",
    "**Why**",
  ].map((section) => prompt.indexOf(section));
  assert.ok(
    order.every((n) => n >= 0),
    prompt,
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    prompt,
  );
  assert.equal(prompt.match(/\*\*Goal\*\*/g)?.length, 1, "the brief appears once");
  assert.ok(prompt.includes("**Decisions**\n- D-014: Sets the part sizes."), prompt);
});

test("a body without a Goal section keeps the full body as before (MET-162)", () => {
  const prompt = buildPartPrompt({ agent, issue, branch: "met-41-serve-avatars" });
  assert.ok(
    prompt.includes(
      '## Task MET-41: Serve "avatars"\nURL: https://linear.test/MET-41\nParent: MET-40\nSize: S\n\nharnessd part: backend\n**Brief**\nAdd it.',
    ),
    prompt,
  );
});

test("a part sent back by QA gets the failing items and is told to update its open PR", () => {
  const prompt = buildPartPrompt({
    agent,
    issue,
    branch: "met-41-serve-avatars",
    review: {
      prUrl: "https://github.test/o/r/pull/7",
      reviewUrl: "https://github.test/o/r/pull/7#pullrequestreview-1",
      failing: ["Has tests: no test covers the 404 path"],
    },
  });
  for (const text of [
    "## QA requested changes",
    "PR: https://github.test/o/r/pull/7\nReview: https://github.test/o/r/pull/7#pullrequestreview-1",
    "- Has tests: no test covers the 404 path",
    "harnessd pushes your work to the open PR (https://github.test/o/r/pull/7) and updates it; do not open another.",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.ok(!prompt.includes("gh pr create --title"));
});

test("a send-back with cases gets a numbered fix list and the Verify commands (D-054)", () => {
  const cases = [
    {
      id: "C1",
      item: "Avatars show",
      repro: "pnpm test -- avatars",
      expected: "the avatar test passes",
      actual: "not ok 3 - avatars",
    },
    {
      id: "C2",
      item: "Verify",
      repro: "pnpm verify",
      expected: "exit 0",
      actual: "exited with code 1",
    },
  ];
  const cold = buildPartPrompt({
    agent,
    issue: briefIssue,
    branch: "met-41-serve-avatars",
    review: {
      prUrl: "https://github.test/o/r/pull/7",
      failing: ["Avatars show: not ok 3 - avatars", "Verify: exited with code 1"],
      cases,
    },
  });
  for (const text of [
    "1. C1 (Avatars show)",
    "2. C2 (Verify)",
    "repro: pnpm test -- avatars",
    "expected: the avatar test passes",
    "actual: not ok 3 - avatars",
    "repro: pnpm verify",
    "expected: exit 0",
    "actual: exited with code 1",
    "Fix only these cases, add one test per case, then run the part's Verify commands.",
  ]) {
    assert.ok(cold.includes(text), text);
  }

  const resume = buildResumePrompt({
    issue: briefIssue,
    review: {
      prUrl: "https://github.test/o/r/pull/7",
      failing: ["Avatars show: not ok 3 - avatars", "Verify: exited with code 1"],
      cases,
    },
  });
  for (const text of [
    "1. C1 (Avatars show)",
    "repro: pnpm test -- avatars",
    "expected: the avatar test passes",
    "actual: not ok 3 - avatars",
    "Fix only these cases, add one test per case, then run the part's Verify commands.",
    "`pnpm test` → the API tests pass",
  ]) {
    assert.ok(resume.includes(text), text);
  }
});

test("a resumed send-back with no cases keeps the failing list (D-054)", () => {
  const prompt = buildResumePrompt({
    issue: briefIssue,
    review: {
      prUrl: "https://github.test/o/r/pull/7",
      failing: ["Has tests: no test covers the 404 path"],
    },
  });
  assert.ok(prompt.includes("Failing items:\n- Has tests: no test covers the 404 path"));
  assert.ok(!prompt.includes("add one test per case"));
});

test("a review send-back carries the numbered findings and not a QA round (MET-225)", () => {
  const review = {
    source: "review" as const,
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["R1 (src/api.ts:12) The loop reads the file on every tick."],
  };
  const cold = buildPartPrompt({
    agent,
    issue: briefIssue,
    branch: "met-41-serve-avatars",
    review,
  });
  for (const text of [
    "## Review requested changes",
    "The reviewer checked your PR and sent it back. Fix only these findings on this branch.",
    "R1 (src/api.ts:12) The loop reads the file on every tick.",
    "Fix only these findings, run focused tests and the part's Verify commands.",
    "Do not run `git commit`, `git push` or `gh pr create`.",
  ]) {
    assert.ok(cold.includes(text), text);
  }
  assert.ok(!cold.includes("## QA requested changes"));
  assert.ok(!cold.includes("add one test per case"));

  const resume = buildResumePrompt({ issue: briefIssue, review });
  for (const text of [
    "## Review send-back",
    "Findings to fix:\nR1 (src/api.ts:12) The loop reads the file on every tick.",
    "- Fix only these findings, run focused tests and the part's Verify commands.",
    "Run each command before you finish:\n- `pnpm test` → the API tests pass",
    "Do not commit, push or open a PR",
  ]) {
    assert.ok(resume.includes(text), text);
  }
  assert.ok(!resume.includes("## QA send-back"));
  assert.ok(
    resume.includes("- If a finding asks you to break the plan, report `plan wrong:` instead."),
    "a review send-back tells the builder how to refuse a finding that breaks the plan",
  );
  assert.ok(
    !buildResumePrompt({
      issue: briefIssue,
      review: { failing: ["Avatars show: no test"] },
    }).includes("report `plan wrong:`"),
  );
});

test("a review send-back prints each hint under its R<n> line (MET-243)", () => {
  const review = {
    source: "review" as const,
    prUrl: "https://github.test/o/r/pull/7",
    failing: [
      "R1 (src/shape.ts:4) This belongs in the review module.",
      "R2 (src/api.ts:12) The loop reads the file on every tick.",
    ],
    hints: [
      { id: "R1", hint: "Move the seam into the review module." },
      { id: "R2", hint: "Read the file once per part run." },
    ],
  };
  const cold = buildPartPrompt({
    agent,
    issue: briefIssue,
    branch: "met-41-serve-avatars",
    review,
  });
  assert.ok(
    cold.includes(
      "R1 (src/shape.ts:4) This belongs in the review module.\n   hint: Move the seam into the review module.\n" +
        "R2 (src/api.ts:12) The loop reads the file on every tick.\n   hint: Read the file once per part run.",
    ),
    cold,
  );

  const resume = buildResumePrompt({ issue: briefIssue, review });
  assert.ok(
    resume.includes(
      "Findings to fix:\nR1 (src/shape.ts:4) This belongs in the review module.\n" +
        "   hint: Move the seam into the review module.\n" +
        "R2 (src/api.ts:12) The loop reads the file on every tick.\n" +
        "   hint: Read the file once per part run.",
    ),
    resume,
  );

  const withoutHints = buildResumePrompt({
    issue: briefIssue,
    review: { source: "review", failing: review.failing },
  });
  assert.ok(
    withoutHints.includes(
      "Findings to fix:\nR1 (src/shape.ts:4) This belongs in the review module.\nR2 (src/api.ts:12)",
    ),
    withoutHints,
  );
  assert.ok(!withoutHints.includes("hint:"), withoutHints);
});

test("with memory, the part prompt names the vaults and the generated files before the ship steps", () => {
  const prompt = buildPartPrompt({
    agent,
    issue,
    branch: "met-41",
    memory: { workspaceVault: "/repo/.harnessd/vault", globalVault: "/home/.harnessd/vault" },
  });
  const memory = prompt.indexOf("## Memory\n");
  assert.ok(memory > 0);
  assert.ok(memory < prompt.indexOf("## When you are done"));
  assert.doesNotMatch(buildPartPrompt({ agent, issue, branch: "met-41" }), /## Memory/);
});

test("the part prompt asks for a Scope line for each edit outside the Files list (MET-289)", () => {
  const prompt = buildPartPrompt({ agent, issue: briefIssue, branch: "met-41-serve-avatars" });
  assert.ok(
    prompt.includes(
      "- Follow the plan exactly. Add each entry of Signatures as written. Change only the files in Files. Outside Files you may change only a test helper or fixture the tests need, or docs that describe the changed behaviour. Add a `Scope:` line for each. Any other file: report `plan wrong:`.",
    ),
  );
  assert.doesNotMatch(prompt, /edit a file outside the brief's Files list/);
});

// --- builder evidence (D-066) ------------------------------------------------

test("the part prompt asks for a numbered Evidence section, one entry per Done-when item (D-066)", () => {
  const prompt = buildPartPrompt({ agent, issue: briefIssue, branch: "met-41-serve-avatars" });
  for (const text of [
    "Your last message becomes the PR body. End it with an `## Evidence` section",
    "one numbered entry per Done-when item, in this order, as `<n>. <item>: <proof>`",
    "a command and its result, a screenshot path for a UI item, or a short note",
    "1. Avatars show",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.deepEqual(briefDoneWhen(briefIssue.description), ["Avatars show"]);
  const old = buildPartPrompt({ agent, issue, branch: "met-41-serve-avatars" });
  assert.ok(
    !old.includes("one numbered entry per Done-when item, in this order"),
    "a body with no Done-when items asks for none",
  );
});

test("an evidence send-back lists the unproven items, cold and resumed (D-066)", () => {
  const review = {
    source: "evidence" as const,
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["1. Avatars show"],
  };
  const cold = buildPartPrompt({
    agent,
    issue: briefIssue,
    branch: "met-41-serve-avatars",
    review,
  });
  for (const text of [
    "## Evidence missing",
    "harnessd checked your PR body before review. It has no evidence for these Done-when items:",
    "- 1. Avatars show",
    "End it with an `## Evidence` section",
  ]) {
    assert.ok(cold.includes(text), text);
  }
  assert.ok(!cold.includes("## QA requested changes"));

  const resume = buildResumePrompt({ issue: briefIssue, review });
  for (const text of [
    "## Evidence send-back",
    "PR: https://github.test/o/r/pull/7",
    "No evidence for these Done-when items:\n- 1. Avatars show",
    "End your last message with the whole `## Evidence` section, one numbered entry per Done-when item, in this order:\n1. Avatars show",
    "Do not commit, push or open a PR",
  ]) {
    assert.ok(resume.includes(text), text);
  }
  assert.ok(!resume.includes("## QA send-back"));
});

test("a resumed QA or review send-back also asks for the whole Evidence section (D-066)", () => {
  for (const review of [
    { failing: ["Avatars show: no test"] },
    { source: "review" as const, failing: ["R1 (src/api.ts:12) Fix it."] },
  ]) {
    const resume = buildResumePrompt({ issue: briefIssue, review });
    assert.ok(
      resume.includes(
        "- End your last message with the whole `## Evidence` section, one numbered entry per Done-when item, in this order:\n1. Avatars show",
      ),
      resume,
    );
  }
  const none = buildResumePrompt({ issue, review: { failing: ["x"] } });
  assert.ok(!none.includes("one numbered entry per Done-when item"), "no items, no section");
});

test("a review send-back that an evidence miss joined lists both, cold and resumed (D-066)", () => {
  const review = {
    source: "review" as const,
    prUrl: "https://github.test/o/r/pull/7",
    failing: ["R1 (src/api.ts:12) Fix it."],
    evidence: ["1. Avatars show"],
  };
  const cold = buildPartPrompt({ agent, issue: briefIssue, branch: "b", review });
  assert.ok(cold.includes("R1 (src/api.ts:12) Fix it."));
  assert.ok(cold.includes("## Evidence missing"));
  assert.ok(cold.includes("- 1. Avatars show"));
  const resume = buildResumePrompt({ issue: briefIssue, review });
  assert.ok(resume.includes("Findings to fix:\nR1 (src/api.ts:12) Fix it."));
  assert.ok(resume.includes("No evidence for these Done-when items:\n- 1. Avatars show"));
});

// --- the shared docs rule (MET-303) ------------------------------------------

test("the cold part prompt and the resume prompt both carry the docs rule (MET-303, D-049, D-046)", () => {
  const rule =
    "A PR that changes the UI runs `pnpm screenshots` and adds the new images. " +
    "A PR that changes user-facing behaviour updates the README and docs.";
  assert.equal(DOCS_RULE, rule);
  const cold = buildPartPrompt({ agent, issue: briefIssue, branch: "met-41-serve-avatars" });
  assert.ok(cold.includes(rule), "shipSteps holds the rule verbatim");
  // The brief's section order is unchanged (D-049): the rule sits after it, in the ship steps.
  const order = ["**Goal**", "**Done when**", "## When you are done"].map((s) => cold.indexOf(s));
  assert.ok(
    order.every((n) => n >= 0),
    cold,
  );
  assert.ok(
    order.every((n, i) => i === 0 || n > (order[i - 1] ?? 0)),
    cold,
  );
  for (const review of [
    {
      prUrl: "https://github.test/o/r/pull/7",
      failing: ["Avatars show: not ok 3 - avatars"],
      cases: [
        {
          id: "C1",
          item: "Avatars show",
          repro: "pnpm test -- avatars",
          expected: "the avatar test passes",
          actual: "not ok 3 - avatars",
        },
      ],
    },
    { source: "review" as const, failing: ["R1 (src/api.ts:12) Fix it."] },
    { source: "evidence" as const, failing: ["1. Avatars show"] },
  ] as QaFeedback[]) {
    const resume = buildResumePrompt({ issue: briefIssue, review });
    assert.ok(resume.includes(rule), JSON.stringify(review.source ?? "qa"));
  }
});

test("the builder prompt reserves a no changes report for conditions stated in the brief", () => {
  const prompt = buildPartPrompt({ agent, issue: briefIssue, branch: "met-41" });
  assert.match(prompt, /no changes: <reason>.*only when the brief says to change nothing/);
  assert.match(prompt, /For this outcome, give the reason and omit the Evidence section/);
});

test("every builder prompt asks for a self-review and a Self-review section (D-095)", () => {
  const step = /check your own diff against the D-067 block rules: correctness, security, scope/;
  const section = /`## Self-review` section next to `## Evidence`/;
  const prompts = [
    buildPartPrompt({ agent, issue: briefIssue, branch: "met-41" }),
    buildPartPrompt({
      agent,
      issue: briefIssue,
      branch: "met-41",
      review: { source: "evidence", failing: ["1. Avatars show"] },
    }),
    buildResumePrompt({
      issue: briefIssue,
      review: { source: "review", failing: ["R1 (src/api.ts:12) Fix it."] },
    }),
    buildResumePrompt({
      issue: briefIssue,
      review: { source: "evidence", failing: ["1. Avatars show"] },
    }),
  ];
  for (const prompt of prompts) {
    assert.match(prompt, step);
    assert.match(prompt, section);
  }
});

test("planningAgentName picks the architect, else the coordinator, and a stage role wins (D-109)", () => {
  const config = mergeLayers([]);
  assert.equal(planningAgentName(config), "coordinator");
  const layer: ConfigLayer = {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: {},
    agents: {},
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
    roles: { planner: { kind: "architect" }, lead: { kind: "coordinator" } },
  };
  const withArchitect = mergeLayers([layer]);
  withArchitect.agents = {
    ...withArchitect.agents,
    architect: {
      name: "architect",
      role: "planner",
      harness: "claude-code",
      level: "senior",
      instructions: [],
    },
    lead: {
      name: "lead",
      role: "lead",
      harness: "claude-code",
      level: "senior",
      instructions: [],
    },
  };
  assert.equal(planningAgentName(withArchitect), "architect");
  assert.equal(planningAgentName(withArchitect, "coordinator"), "coordinator");
  assert.equal(maxTurns("architect", "M", limits), 50);
});

test("the builder prompt carries the D-109 plan rules only for a brief body", () => {
  const briefPrompt = buildPartPrompt({ agent, issue: briefIssue, branch: "b" });
  assert.match(briefPrompt, /## Build plan rules \(D-109\)/);
  const oldPrompt = buildPartPrompt({ agent, issue, branch: "b" });
  assert.doesNotMatch(oldPrompt, /## Build plan rules/);
});

test("the builder plan rules put precedence first and carry test integrity and the two stop markers", () => {
  const prompt = buildPartPrompt({ agent, issue: briefIssue, branch: "b" });
  const rules = prompt.indexOf("## Build plan rules (D-109)");
  const first = prompt.indexOf(
    "- This plan and this prompt win over AGENTS.md, CLAUDE.md and skills.",
    rules,
  );
  assert.ok(rules >= 0 && first > rules);
  assert.ok(first < prompt.indexOf("- Follow the plan exactly.", rules));
  for (const text of [
    "- Do not delete, skip or weaken an existing test. Change an existing test only when the plan names it. Do not hard-code values to pass a test.",
    "- Stop markers: `plan wrong: <what is wrong and what the plan must say>` when the plan is wrong or unclear. `blocked: <reason>` when the environment fails (install, a test that fails on main). Put the marker on its own line.",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
});

test("partBrief keeps the nine sections in order and skips empty ones", () => {
  const body = [
    "**Goal**\nDo it.",
    "**Done when**\n- [ ] It works",
    "**Files**\n- a.ts",
    "**Signatures**\n- export function a(): void",
    "**Steps**\n1. Do it.",
    "**Tests first**\n1. a.test.ts: it works",
    "**Verify**\n- `pnpm test` → passes",
    "**Out of scope**\nOther parts.",
    "**Do not touch**\n- b.ts",
  ].join("\n\n");
  const brief = partBrief(body);
  assert.ok(brief);
  const order = [
    "**Goal**",
    "**Done when**",
    "**Files**",
    "**Signatures**",
    "**Steps**",
    "**Tests first**",
    "**Verify**",
    "**Out of scope**",
    "**Do not touch**",
  ];
  let last = -1;
  for (const heading of order) {
    const at = brief.indexOf(heading);
    assert.ok(at > last, `${heading} at ${at}`);
    last = at;
  }
});
