import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type HarnessAdapter,
  type Issue,
  type ResolvedAgentConfig,
  type RunResult,
  resolveRoles,
  type Task,
  type TokenUsage,
} from "@harnessd/shared";
import {
  buildPlanPrompt,
  checkPlan,
  fileArea,
  MAX_PLAN_PARTS,
  PLAN_RULE_FIXES,
  PLAN_RULES,
  type PlanPart,
  parsePlanReply,
  planIssue,
} from "./plan.ts";
import { loadRepoTools } from "./repo-tools.ts";

/** The error text of a plan check, for assertions that predate the rule ids (MET-253). */
function text(errors: readonly { text: string }[]): string {
  return errors.map((error) => error.text).join("\n");
}

function issue(fields: Partial<Issue> = {}): Issue {
  return {
    id: "id-1",
    key: "MET-40",
    title: "Agents show avatars",
    description:
      "**Why**\nPeople tell agents apart.\n\n**Done when**\n- [ ] Avatars show\n\n**Size**: M",
    priority: 2,
    state: "Ready",
    labels: ["coordinator"],
    size: "M",
    doneWhen: [{ text: "Avatars show", checked: false }],
    url: "https://linear.test/MET-40",
    blockedBy: [],
    ...fields,
  };
}

const agent: ResolvedAgentConfig = {
  name: "coordinator",
  role: "coordinator",
  harness: "claude-code",
  instructions: "Keep parts small.",
  rules: [],
  skills: [],
};

/** A part in the fixed brief shape the plan reply must use (MET-160). */
function brief(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "backend",
    title: "backend work",
    size: "S",
    goal: "Add the avatar field to the API.",
    doneWhen: [1],
    files: ["packages/daemon/src/api.ts"],
    signatures: [],
    steps: ["Add the field."],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "The UI.",
    doNotTouch: ["Other parts."],
    scopeReason: "Daemon code: review and repo QA.",
    ...fields,
  };
}

function reply(parts: unknown[], reason: unknown = "The work fits one part."): string {
  return JSON.stringify({ parts, reason });
}

type Reply = string | { status: RunResult["status"]; error?: string; reason?: RunResult["reason"] };

const RUN_TOKENS: TokenUsage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 };

/**
 * Answers each plan run with the next reply and repeats the last one. The first run gets
 * the first reply, the retry the second. Every run reports the same token use, so a plan
 * that retries shows the summed use.
 */
function adapterReplying(...replies: Reply[]) {
  const tasks: Task[] = [];
  const adapter: HarnessAdapter = {
    id: "claude-code",
    start(task) {
      tasks.push(task);
      const next = replies.length > 1 ? replies.shift() : replies[0];
      if (next === undefined) throw new Error("no reply");
      const result: RunResult = {
        status: typeof next === "string" ? "ok" : next.status,
        exitCode: 0,
        durationMs: 1,
        tokens: RUN_TOKENS,
      };
      if (typeof next === "string") result.finalText = next;
      else {
        if (next.error !== undefined) result.error = next.error;
        if (next.reason !== undefined) result.reason = next.reason;
      }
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

const planDeps = { agent, context: { spec: "", decisions: [] }, cwd: "/repo" };

/**
 * A fixture repo whose daemon package runs tests with `node --test` and has no vitest
 * installed or declared (MET-270).
 */
async function repoFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "harnessd-plan-repo-"));
  await mkdir(join(root, "packages", "daemon"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture-monorepo", scripts: { test: "turbo run test" } }),
  );
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  await writeFile(
    join(root, "packages", "daemon", "package.json"),
    JSON.stringify({
      name: "@harnessd/daemon",
      scripts: { test: "node --test 'src/**/*.test.ts'" },
    }),
  );
  return root;
}

test("parsePlanReply accepts a part with the fixed brief fields and a reason", () => {
  const parsed = parsePlanReply(
    reply([brief({ size: "m" })], "The UI and the API are separate parts."),
  );
  assert.deepEqual(parsed, {
    ok: true,
    parts: [
      {
        role: "backend",
        title: "backend work",
        size: "M",
        goal: "Add the avatar field to the API.",
        doneWhen: [1],
        files: ["packages/daemon/src/api.ts"],
        signatures: [],
        steps: ["Add the field."],
        tests: ["src/x.test.ts: it works: one case"],
        verify: [{ run: "pnpm test", expect: "passes" }],
        outOfScope: "The UI.",
        doNotTouch: ["Other parts."],
        qa: "repo",
        review: "yes",
        scopeReason: "Daemon code: review and repo QA.",
      },
    ],
    reason: "The UI and the API are separate parts.",
  });
  assert.equal(parsePlanReply(reply([brief()])).ok, true);
  assert.equal(parsePlanReply(`Here:\n\`\`\`json\n${reply([brief()])}\n\`\`\``).ok, true);
});

test("parsePlanReply parses qa, and a missing qa means repo", () => {
  for (const [qa, want] of [
    ["none", "none"],
    ["verify", "verify"],
    ["repo", "repo"],
    ["project", "project"],
    ["tests", "verify"],
    ["agent", "repo"],
  ] as const) {
    const parsed = parsePlanReply(reply([brief({ qa })]));
    assert.equal(parsed.ok, true, qa);
    if (parsed.ok) assert.equal(parsed.parts[0]?.qa, want);
  }
  const missing = parsePlanReply(reply([brief()]));
  assert.equal(missing.ok, true);
  if (missing.ok) assert.equal(missing.parts[0]?.qa, "repo");

  for (const qa of ["test", "human", "", 5, null, true]) {
    const parsed = parsePlanReply(reply([brief({ qa })]));
    assert.equal(parsed.ok, false, JSON.stringify(qa));
    if (!parsed.ok)
      assert.match(parsed.error, /parts\[0\]\.qa: expected none, verify, repo or project/);
  }
});

test("reason is required for every plan, one part or more", () => {
  for (const [value, why] of [
    [undefined, "missing"],
    ["", "blank"],
    ["  \t", "blank"],
    [5, "not a string"],
    [null, "null"],
  ] as const) {
    const raw = value === undefined ? { parts: [brief()] } : { parts: [brief()], reason: value };
    for (const parts of [[brief()], [brief(), brief({ role: "frontend" })]]) {
      const parsed = parsePlanReply(JSON.stringify({ ...raw, parts }));
      assert.equal(parsed.ok, false, `${why}, ${parts.length} part(s)`);
      if (!parsed.ok) assert.match(parsed.error, /reason: expected a non-empty string/);
    }
  }
});

test("parsePlanReply rejects an unknown key, including the old prompt key", () => {
  for (const extra of [{ prompt: "Do it." }, { extra: 1 }]) {
    const parsed = parsePlanReply(reply([brief(extra)]));
    assert.equal(parsed.ok, false, JSON.stringify(extra));
    if (!parsed.ok) assert.match(parsed.error, /unknown key/);
  }
});

test("parsePlanReply takes an optional level, junior or senior, and any other is a shape error (MET-1073)", () => {
  const junior = parsePlanReply(reply([brief({ level: "junior" })]));
  assert.equal(junior.ok, true);
  if (junior.ok) assert.equal(junior.parts[0]?.level, "junior");
  const senior = parsePlanReply(reply([brief({ level: "senior" })]));
  assert.equal(senior.ok, true);
  if (senior.ok) assert.equal(senior.parts[0]?.level, "senior");
  const missing = parsePlanReply(reply([brief()]));
  assert.equal(missing.ok, true);
  if (missing.ok) assert.equal(missing.parts[0]?.level, undefined, "a missing level stays unset");
  for (const level of ["mid", "lead", 3, null]) {
    const bad = parsePlanReply(reply([brief({ level })]));
    assert.equal(bad.ok, false, JSON.stringify(level));
    if (!bad.ok) {
      assert.equal(bad.rule, "shape");
      assert.match(bad.error, /level/);
    }
  }
});

test("the plan prompt asks for a level, with junior only for a small part and no protected path (MET-1073)", () => {
  const prompt = buildPlanPrompt({ issue: issue(), context: { spec: "", decisions: [] } });
  assert.match(prompt, /"level": "junior" \| "senior"/);
  assert.match(
    prompt,
    /use junior only for an S part with a narrow change and no protected path; use senior otherwise/,
  );
});

test("checkPlan never rejects a junior part for a protected path; the split floors it (MET-1073)", () => {
  const parsed = parsePlanReply(
    reply([brief({ level: "junior", files: [".github/workflows/ci.yml"] })]),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(
      checkPlan(parsed.parts, issue(), undefined, ["**/auth/**", ".github/workflows/**"]),
      [],
    );
  }
});

test("parsePlanReply rejects a part that misses a brief field", () => {
  for (const key of ["goal", "doneWhen", "files", "steps", "verify", "outOfScope"]) {
    const part = brief();
    delete part[key];
    const parsed = parsePlanReply(reply([part]));
    assert.equal(parsed.ok, false, key);
    if (!parsed.ok) assert.match(parsed.error, new RegExp(`parts\\[0\\]\\.${key}: expected`));
  }
});

test("parsePlanReply rejects off-shape brief fields", () => {
  const cases: Array<[unknown, RegExp]> = [
    [[], /expected a JSON object/],
    [{ parts: [], notes: "x", reason: "One part." }, /unknown key "notes"/],
    [{ parts: "x", reason: "One part." }, /parts: expected an array/],
    [{ parts: [], reason: "One part." }, /at least one part/],
    [
      { parts: Array.from({ length: MAX_PLAN_PARTS + 1 }, () => brief()), reason: "One part." },
      /at most 6/,
    ],
    [
      { parts: [{ ...brief(), title: " " }], reason: "One part." },
      /parts\[0\]\.title: expected a non-empty/,
    ],
    [
      { parts: [{ ...brief(), role: "qa" }], reason: "One part." },
      /role: expected backend or frontend, got "qa"/,
    ],
    [
      { parts: [{ ...brief(), size: "XL" }], reason: "One part." },
      /size: expected S or M, got "XL"/,
    ],
    [
      { parts: [{ ...brief(), goal: 5 }], reason: "One part." },
      /parts\[0\]\.goal: expected a non-empty string/,
    ],
    [
      { parts: [{ ...brief(), doneWhen: "1" }], reason: "One part." },
      /parts\[0\]\.doneWhen: expected an array/,
    ],
    [
      { parts: [{ ...brief(), doneWhen: [0] }], reason: "One part." },
      /doneWhen\[0\]: expected a positive Done-when number/,
    ],
    [
      { parts: [{ ...brief(), doneWhen: [1.5] }], reason: "One part." },
      /doneWhen\[0\]: expected a positive Done-when number/,
    ],
    [
      { parts: [{ ...brief(), files: "x.ts" }], reason: "One part." },
      /parts\[0\]\.files: expected an array/,
    ],
    [{ parts: [{ ...brief(), files: [1] }], reason: "One part." }, /files\[0\]: expected a string/],
    [
      { parts: [{ ...brief(), steps: [{}] }], reason: "One part." },
      /steps\[0\]: expected a string/,
    ],
    [
      { parts: [{ ...brief(), verify: "pnpm test" }], reason: "One part." },
      /parts\[0\]\.verify: expected an array/,
    ],
    [
      { parts: [{ ...brief(), verify: [["pnpm test"]] }], reason: "One part." },
      /verify\[0\]: expected an object/,
    ],
    [
      { parts: [{ ...brief(), verify: [{ run: "pnpm test" }] }], reason: "One part." },
      /verify\[0\]: expected run and expect strings/,
    ],
    [
      {
        parts: [{ ...brief(), verify: [{ run: "pnpm test", expect: "passes", why: "x" }] }],
        reason: "One part.",
      },
      /verify\[0\]: unknown key "why"/,
    ],
    [
      { parts: [{ ...brief(), outOfScope: 5 }], reason: "One part." },
      /parts\[0\]\.outOfScope: expected a non-empty/,
    ],
  ];
  for (const [value, error] of cases) {
    const parsed = parsePlanReply(JSON.stringify(value));
    assert.equal(parsed.ok, false, JSON.stringify(value));
    if (!parsed.ok) assert.match(parsed.error, error);
  }
  const prose = parsePlanReply("I think two parts.");
  assert.equal(prose.ok, false);
  if (!prose.ok) assert.match(prose.error, /^not JSON/);
});

test("parsePlanReply parses L so the loop can refuse it", () => {
  const parsed = parsePlanReply(reply([brief({ size: "L" })]));
  assert.equal(parsed.ok && parsed.parts[0]?.size, "L");
});

test("checkPlan rejects an empty or blank brief field", () => {
  const part = (fields: Partial<PlanPart>): PlanPart => ({
    role: "backend",
    title: "backend work",
    size: "S",
    goal: "Add the field.",
    doneWhen: [1],
    files: ["src/a.ts"],
    signatures: [],
    steps: ["Add the field."],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "The UI.",
    doNotTouch: ["Other parts."],
    ...fields,
  });
  const cases: Array<[Partial<PlanPart>, RegExp]> = [
    [{ goal: " " }, /parts\[0\]\.goal: expected a one-sentence goal/],
    [{ files: [] }, /parts\[0\]\.files: expected at least one file/],
    [{ files: [" "] }, /parts\[0\]\.files\[0\]: expected a repo-relative path/],
    [{ steps: [] }, /parts\[0\]\.steps: expected at least one step/],
    [{ steps: [""] }, /parts\[0\]\.steps\[0\]: expected one action/],
    [{ verify: [] }, /parts\[0\]\.verify: expected at least one check/],
    [{ verify: [{ run: "", expect: "passes" }] }, /verify\[0\]: expected run and expect/],
    [{ verify: [{ run: "pnpm test", expect: " " }] }, /verify\[0\]: expected run and expect/],
    [{ outOfScope: "" }, /parts\[0\]\.outOfScope: expected what the part leaves out/],
  ];
  for (const [fields, error] of cases) {
    assert.match(text(checkPlan([part(fields)], issue())), error);
  }
});

test("the empty_field fix names the Done-when number a part must carry (MET-253, R2)", () => {
  const parsed = parsePlanReply(reply([brief({ doneWhen: [] })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const errors = checkPlan(parsed.parts, issue());
    assert.ok(
      errors.some((error) => error.rule === "empty_field" && /Done-when number/.test(error.text)),
      text(errors),
    );
    assert.match(PLAN_RULE_FIXES.empty_field, /Done-when number/);
  }
});

test("checkPlan rejects qa verify on a frontend part or a part with no Verify command", () => {
  const frontend = parsePlanReply(
    reply([brief({ role: "frontend", qa: "verify", files: ["packages/ui/app/src/x.tsx"] })]),
  );
  assert.equal(frontend.ok, true);
  if (frontend.ok) {
    assert.match(
      text(checkPlan(frontend.parts, issue())),
      /parts\[0\]\.qa: a frontend part needs repo QA/,
    );
  }

  for (const verify of [[], [{ run: " ", expect: "passes" }]]) {
    const noVerify = parsePlanReply(reply([brief({ qa: "verify", verify })]));
    assert.equal(noVerify.ok, true);
    if (noVerify.ok) {
      assert.match(
        text(checkPlan(noVerify.parts, issue())),
        /parts\[0\]\.qa: a part with no Verify command needs repo QA/,
      );
    }
  }

  // Verify QA passes on a backend part whose Verify command proves it.
  const ok = parsePlanReply(reply([brief({ qa: "verify" })]));
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(checkPlan(ok.parts, issue()), []);
  // Repo QA is allowed on a frontend part and on a part with no Verify command.
  const repo = parsePlanReply(
    reply([
      brief({ role: "frontend", qa: "repo", files: ["packages/ui/app/src/x.tsx"] }),
      brief({ role: "backend", qa: "repo", verify: [], files: ["packages/daemon/src/a.ts"] }),
    ]),
  );
  assert.equal(repo.ok, true);
  if (repo.ok) {
    const errors = text(checkPlan(repo.parts, issue()));
    assert.doesNotMatch(errors, /\.qa:/);
  }
});

test("checkPlan requires repo QA for a custom builder role that owns a UI sub-area (MET-1064 case C1)", () => {
  const roles = resolveRoles({
    roles: { widgets: { kind: "builder", areas: ["packages/ui/app/src/views/**"] } },
  });
  const part: PlanPart = {
    role: "widgets",
    qa: "verify",
    review: "yes",
    title: "Update Team",
    size: "S",
    goal: "Update Team.",
    files: ["packages/ui/app/src/views/Team.tsx"],
    signatures: [],
    steps: ["Update Team."],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "pass" }],
    doneWhen: [],
    outOfScope: "API",
    doNotTouch: ["Other parts."],
    scopeReason: "UI",
  };
  const errors = checkPlan(
    [part],
    issue({ key: "MET-1047", doneWhen: [] }),
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    roles,
  );
  assert.ok(
    errors.some((error) => error.rule === "qa_mode"),
    text(errors),
  );
  assert.match(text(errors), /a widgets part needs repo QA/);
});

test("checkPlan rejects qa none on a frontend part and allows it on backend and docs parts (D-084)", () => {
  const frontend = parsePlanReply(
    reply([brief({ role: "frontend", qa: "none", files: ["packages/ui/app/src/x.tsx"] })]),
  );
  assert.equal(frontend.ok, true);
  if (frontend.ok) {
    const qa = checkPlan(frontend.parts, issue()).filter((error) => error.rule === "qa_mode");
    assert.equal(qa.length, 1, text(qa));
    assert.match(text(qa), /frontend part needs QA of the running product/);
  }
  for (const files of [["packages/daemon/src/a.ts"], ["docs/LOOP.md"]]) {
    const ok = parsePlanReply(reply([brief({ qa: "none", files })]));
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual(checkPlan(ok.parts, issue()), []);
  }
});

test("the qa_mode fix says to set qa to repo, even with a Verify command (MET-253, R1)", () => {
  const frontend = parsePlanReply(
    reply([
      brief({
        role: "frontend",
        qa: "verify",
        files: ["packages/ui/app/src/x.tsx"],
        verify: [{ run: "pnpm test", expect: "passes" }],
      }),
    ]),
  );
  assert.equal(frontend.ok, true);
  if (frontend.ok) {
    const qa = checkPlan(frontend.parts, issue()).filter((error) => error.rule === "qa_mode");
    assert.equal(qa.length, 1, text(qa));
    assert.match(PLAN_RULE_FIXES.qa_mode, /set qa to repo/);
    assert.doesNotMatch(PLAN_RULE_FIXES.qa_mode, /Verify command/);
  }
});

test("qa_project needs two Project repos with kind and a reason, else use repo (D-097)", () => {
  const parsed = (fields: Record<string, unknown> = {}) => {
    const plan = parsePlanReply(reply([brief({ qa: "project", ...fields })]));
    assert.equal(plan.ok, true);
    return plan.ok ? plan.parts : [];
  };
  const two = {
    repos: [
      { name: "app", qa: { kind: "web" } },
      { name: "api", qa: { kind: "api" } },
      { name: "docs" },
    ],
  };
  assert.deepEqual(checkPlan(parsed(), issue(), undefined, [], undefined, undefined, two), []);
  // A frontend part may use project, because it needs the running product (D-016).
  const frontend = parsed({ role: "frontend", files: ["packages/ui/app/src/x.tsx"] });
  assert.deepEqual(checkPlan(frontend, issue(), undefined, [], undefined, undefined, two), []);

  for (const [project, why] of [
    [{ repos: [{ name: "app", qa: { kind: "web" } }] }, "one repo"],
    [{ repos: [{ name: "app", qa: { kind: "web" } }, { name: "docs" }] }, "one live repo"],
    [undefined, "missing project"],
  ] as const) {
    const errors = checkPlan(
      parsed(),
      issue(),
      undefined,
      [],
      undefined,
      undefined,
      project,
    ).filter((error) => error.rule === "qa_project");
    assert.equal(errors.length, 1, why);
    assert.match(text(errors), /use repo/, why);
    assert.match(PLAN_RULE_FIXES.qa_project, /set qa to repo/, why);
  }

  const blank = checkPlan(
    parsed({ scopeReason: "  " }),
    issue(),
    undefined,
    [],
    undefined,
    undefined,
    two,
  ).filter((error) => error.rule === "qa_project");
  assert.equal(blank.length, 1);
  assert.match(text(blank), /why one repo's app is not enough/);
});

test("parsePlanReply parses review and qa, with their defaults and aliases (D-084)", () => {
  const parse = (fields: Record<string, unknown>) => {
    const parsed = parsePlanReply(reply([brief(fields)]));
    assert.equal(parsed.ok, true);
    return parsed.ok ? parsed.parts[0] : undefined;
  };
  for (const qa of ["none", "verify", "repo"]) assert.equal(parse({ qa })?.qa, qa);
  for (const review of ["yes", "no"]) assert.equal(parse({ review })?.review, review);
  assert.equal(parse({})?.qa, "repo");
  assert.equal(parse({})?.review, "yes");
  assert.equal(parse({ qa: "tests" })?.qa, "verify");
  assert.equal(parse({ qa: "agent" })?.qa, "repo");
  assert.equal(parse({})?.scopeReason, "Daemon code: review and repo QA.");
  for (const bad of [{ qa: "full" }, { review: "maybe" }, { review: true }, { scopeReason: 3 }]) {
    const parsed = parsePlanReply(reply([brief(bad)]));
    assert.equal(parsed.ok, false, JSON.stringify(bad));
    if (!parsed.ok) assert.equal(parsed.rule, "shape");
  }
});

test("checkPlan rejects a missing or blank scopeReason as an empty field (D-084)", () => {
  for (const scopeReason of [undefined, "", "   "]) {
    const parsed = parsePlanReply(reply([brief({ scopeReason })]));
    assert.equal(parsed.ok, true);
    if (!parsed.ok) continue;
    const errors = checkPlan(parsed.parts, issue());
    assert.ok(
      errors.some((e) => e.rule === "empty_field" && /scopeReason/.test(e.text)),
      text(errors),
    );
  }
});

test("review_mode: review no is only for a part with no code and no protected path (D-084)", () => {
  const protectedPaths = ["docs/decisions/**", ".github/workflows/**"];
  const check = (fields: Record<string, unknown>) => {
    const parsed = parsePlanReply(reply([brief({ review: "no", qa: "none", ...fields })]));
    assert.equal(parsed.ok, true);
    return parsed.ok ? checkPlan(parsed.parts, issue(), undefined, protectedPaths) : [];
  };
  assert.deepEqual(check({ files: ["docs/LOOP.md", "README.mdx"] }), []);
  for (const files of [
    ["packages/daemon/src/a.ts"],
    ["docs/LOOP.md", "packages/daemon/src/a.ts"],
    ["docs/decisions/D-001-x.md"],
  ]) {
    const errors = check({ files }).filter((e) => e.rule === "review_mode");
    assert.equal(errors.length, 1, files.join());
    assert.match(errors[0]?.text ?? "", /review is yes for code and for a protected path/);
  }
  assert.equal(PLAN_RULE_FIXES.review_mode, "review is yes for code and for a protected path");
  assert.equal(check({ review: "yes", files: ["packages/daemon/src/a.ts"] }).length, 0);
});

test("checkPlan sets no per-part Done-when or file cap (D-071)", () => {
  const many = issue({
    doneWhen: [
      { text: "One", checked: false },
      { text: "Two", checked: false },
      { text: "Three", checked: false },
      { text: "Four", checked: false },
    ],
  });
  const files = Array.from({ length: 12 }, (_, i) => `packages/daemon/src/f${i}.ts`);
  const parsed = parsePlanReply(reply([brief({ doneWhen: [1, 2, 3, 4], files })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(checkPlan(parsed.parts, many), []);
  for (const rule of ["max_done_when", "max_files", "wrong_area"]) {
    assert.ok(!(PLAN_RULES as readonly string[]).includes(rule), rule);
  }
  assert.ok((PLAN_RULES as readonly string[]).includes("area_role"));
  assert.ok((PLAN_RULES as readonly string[]).includes("no_agent"));
  assert.ok(!(PLAN_RULES as readonly string[]).includes("ui_part_role"));
  assert.ok((PLAN_RULES as readonly string[]).includes("daemon_verify"));
});

test("a 6-item backend-plus-UI ticket passes the plan check as one part (D-071)", () => {
  const six = issue({
    doneWhen: [
      { text: "API serves avatars", checked: false },
      { text: "Shared type carries the avatar", checked: false },
      { text: "CLI prints the avatar", checked: false },
      { text: "Board shows avatars", checked: false },
      { text: "Agent page shows avatars", checked: false },
      { text: "Docs match", checked: false },
    ],
  });
  const files = [
    "packages/daemon/src/api.ts",
    "packages/shared/src/types.ts",
    "packages/cli/src/agents.ts",
    "packages/ui/app/src/board.tsx",
    "packages/ui/app/src/agent.tsx",
    "docs/LOOP.md",
  ];
  const one = parsePlanReply(
    reply([brief({ role: "frontend", size: "M", doneWhen: [1, 2, 3, 4, 5, 6], files })]),
  );
  assert.equal(one.ok, true);
  if (one.ok) {
    assert.equal(one.parts.length, 1);
    assert.deepEqual(checkPlan(one.parts, six), []);
  }
});

test("a small one-area plan stays one part (MET-161)", () => {
  const small = issue({
    doneWhen: [
      { text: "API serves avatars", checked: false },
      { text: "API test passes", checked: false },
      { text: "Docs match", checked: false },
    ],
  });
  const one = parsePlanReply(
    reply([
      brief({
        doneWhen: [1, 2, 3],
        files: ["packages/daemon/src/api.ts", "packages/shared/src/types.ts", "docs/LOOP.md"],
      }),
    ]),
  );
  assert.equal(one.ok, true);
  if (one.ok) assert.deepEqual(checkPlan(one.parts, small), []);
});

test("a part may list backend and UI files; its role names where most work is (D-071)", () => {
  const part = (fields: Partial<PlanPart>): PlanPart => ({
    role: "backend",
    title: "work",
    size: "S",
    goal: "Do the work.",
    doneWhen: [1],
    files: ["packages/daemon/src/a.ts"],
    signatures: [],
    steps: ["Do it."],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "Other parts.",
    doNotTouch: ["Other parts."],
    scopeReason: "Code: review and repo QA.",
    ...fields,
  });
  const mixed = [
    "packages/daemon/src/a.ts",
    "packages/shared/src/a.ts",
    "packages/cli/src/a.ts",
    "packages/ui/src/serve.ts",
    "packages/ui/app/src/x.tsx",
    "docs/LOOP.md",
    "DESIGN.md",
  ];
  // A frontend part may change daemon, shared and CLI files too (D-071).
  assert.deepEqual(checkPlan([part({ role: "frontend", files: mixed })], issue()), []);
  // A backend part with no UI file passes.
  assert.deepEqual(
    checkPlan([part({ files: mixed.filter((f) => !f.startsWith("packages/ui/")) })], issue()),
    [],
  );
});

test("a part with UI files takes the role that owns them (area_role, D-071, D-101)", () => {
  const mixed = ["packages/daemon/src/a.ts", "packages/ui/app/src/x.tsx", "docs/LOOP.md"];
  const backend = parsePlanReply(reply([brief({ role: "backend", files: mixed })]));
  assert.equal(backend.ok, true);
  if (backend.ok) {
    const errors = checkPlan(backend.parts, issue());
    assert.deepEqual(
      errors.map((e) => e.rule),
      ["area_role"],
      text(errors),
    );
    assert.match(
      errors[0]?.text ?? "",
      /parts\[0\]\.role: the part's files belong to the frontend role; take the frontend role/,
    );
  }
  assert.match(PLAN_RULE_FIXES.area_role, /role that owns most of its files/);
  const frontend = parsePlanReply(reply([brief({ role: "frontend", files: mixed })]));
  assert.equal(frontend.ok, true);
  if (frontend.ok) {
    assert.equal(frontend.parts.length, 1);
    assert.deepEqual(checkPlan(frontend.parts, issue()), []);
  }
});

test("a configured docs role owns a docs-only part, and code plus docs stays on the code role (D-101)", () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  const check = (fields: Record<string, unknown>, parent: Issue = issue()) => {
    const parsed = parsePlanReply(reply([brief(fields)]), { roles });
    assert.equal(parsed.ok, true);
    return parsed.ok
      ? checkPlan(parsed.parts, parent, undefined, [], undefined, undefined, undefined, roles)
      : [];
  };
  // Every file lies in docs/: the part goes to docs.
  assert.deepEqual(
    check({ role: "docs", files: ["docs/LOOP.md", "docs/CONFIG.md"], scopeReason: "Docs." }),
    [],
  );
  // Code plus its docs file stays on the code role.
  assert.deepEqual(
    check({ role: "backend", files: ["packages/daemon/src/a.ts", "docs/LOOP.md"] }),
    [],
  );
  // A part whose role is not its owning role is rejected, and the fix names the role.
  const wrong = check({ role: "docs", files: ["packages/daemon/src/a.ts"] });
  assert.deepEqual(
    wrong.map((e) => e.rule),
    ["area_role"],
    text(wrong),
  );
  assert.match(wrong[0]?.text ?? "", /belong to the backend role; take the backend role/);
  const codeOnDocs = check({ role: "backend", files: ["docs/LOOP.md"] });
  assert.deepEqual(
    codeOnDocs.map((e) => e.rule),
    ["area_role"],
    text(codeOnDocs),
  );
  assert.match(codeOnDocs[0]?.text ?? "", /belong to the docs role; take the docs role/);
});

test("no_agent rejects a part whose role has no agent, or a senior part with no senior agent (D-101)", () => {
  const part = (fields: Record<string, unknown>) => {
    const parsed = parsePlanReply(reply([brief(fields)]));
    assert.equal(parsed.ok, true);
    return parsed.ok ? parsed.parts : [];
  };
  const check = (
    parts: PlanPart[],
    agents: Record<string, { role: string; level?: "junior" | "senior" }>,
  ) => checkPlan(parts, issue(), undefined, [], undefined, undefined, undefined, undefined, agents);
  const onlyJunior = {
    b: { role: "backend", level: "junior" as const },
    f: { role: "frontend", level: "senior" as const },
  };
  // A junior part on a role with a junior agent passes; a senior part with no senior agent does not.
  assert.deepEqual(check(part({ role: "backend", level: "junior" }), onlyJunior), []);
  const senior = check(part({ role: "backend", level: "senior" }), onlyJunior);
  assert.deepEqual(
    senior.map((e) => e.rule),
    ["no_agent"],
    text(senior),
  );
  assert.match(senior[0]?.text ?? "", /backend/);
  assert.match(senior[0]?.text ?? "", /senior/);
  // A part whose role has no agent at all is rejected, naming the role and the level.
  const none = check(part({ role: "backend", level: "junior" }), {
    f: { role: "frontend", level: "senior" },
  });
  assert.deepEqual(
    none.map((e) => e.rule),
    ["no_agent"],
    text(none),
  );
  assert.match(none[0]?.text ?? "", /backend/);
  assert.match(none[0]?.text ?? "", /junior/);
  const missingFrontend = check(
    part({ role: "frontend", qa: "repo", files: ["packages/ui/app/src/x.tsx"] }),
    { b: { role: "backend", level: "senior" } },
  );
  assert.ok(
    missingFrontend.some((e) => e.rule === "no_agent"),
    text(missingFrontend),
  );
  assert.match(text(missingFrontend), /no agent has role frontend at level senior/);
});

test("planIssue retries a no_agent rejection once, then returns bad (D-101, D-049)", async () => {
  const { adapter, tasks } = adapterReplying(
    reply([brief({ role: "frontend", qa: "repo", files: ["packages/ui/app/src/x.tsx"] })]),
  );
  const plan = await planIssue(issue(), {
    ...planDeps,
    adapter,
    agents: { backend: { role: "backend", level: "senior" } },
  });
  assert.equal(plan.source, "bad");
  assert.equal(tasks.length, 2, "one retry");
  assert.deepEqual(
    plan.checks?.map((check) => check.rule),
    ["no_agent"],
  );
});

test("a valid role label wins over area_role and no_agent at plan check (D-101)", () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  const parsed = parsePlanReply(
    reply([brief({ role: "backend", files: ["docs/LOOP.md"], scopeReason: "Docs." })]),
    { roles },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const agents = {
    b: { role: "backend", level: "senior" as const },
    d: { role: "docs", level: "senior" as const },
  };
  const parent = issue({ labels: ["coordinator", "role:docs"] });
  assert.deepEqual(
    checkPlan(parsed.parts, parent, undefined, [], undefined, undefined, undefined, roles, agents),
    [],
  );
  // The label wins over area_role even when it names another role than the files' owner.
  const labelledCode = parsePlanReply(
    reply([brief({ role: "backend", files: ["packages/daemon/src/a.ts"] })]),
    { roles },
  );
  assert.equal(labelledCode.ok, true);
  if (labelledCode.ok) {
    assert.deepEqual(
      checkPlan(
        labelledCode.parts,
        issue({ labels: ["coordinator", "role:docs"] }),
        undefined,
        [],
        undefined,
        undefined,
        undefined,
        roles,
        agents,
      ),
      [],
    );
  }
  // Invalid label leaves the plan role in charge.
  const invalid = checkPlan(
    parsed.parts,
    issue({ labels: ["coordinator", "role:ghost"] }),
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    roles,
    agents,
  );
  assert.deepEqual(
    invalid.map((e) => e.rule),
    ["area_role"],
  );
});

test("every path under packages/ui/ is a UI file, also with a leading slash (D-071)", () => {
  for (const file of [
    "packages/ui/vite.config.ts",
    "packages/ui/src/serve.ts",
    "/packages/ui/app/src/x.tsx",
    "./packages/ui/index.html",
  ]) {
    assert.equal(fileArea(file), "frontend", file);
  }
  assert.equal(fileArea("packages/ui/README.md"), "docs");
  assert.equal(fileArea("/packages/daemon/src/a.ts"), "backend");
  const backend = parsePlanReply(reply([brief({ files: ["packages/ui/vite.config.ts"] })]));
  assert.equal(backend.ok, true);
  if (backend.ok) {
    assert.deepEqual(
      checkPlan(backend.parts, issue()).map((e) => e.rule),
      ["area_role"],
    );
  }
});

test("a UI part that changes the daemon runs the daemon tests (daemon_verify, D-071)", () => {
  const files = ["packages/ui/app/src/x.tsx", "packages/daemon/src/api.ts"];
  const ui = (run: string) =>
    parsePlanReply(
      reply([brief({ role: "frontend", files, verify: [{ run, expect: "passes" }] })]),
    );
  const without = ui("pnpm --filter @harnessd/ui test");
  assert.equal(without.ok, true);
  if (without.ok) {
    const errors = checkPlan(without.parts, issue());
    assert.deepEqual(
      errors.map((e) => e.rule),
      ["daemon_verify"],
      text(errors),
    );
    assert.match(
      errors[0]?.text ?? "",
      /parts\[0\]\.verify: a UI part that changes "packages\/daemon\/src\/api\.ts"/,
    );
  }
  assert.equal(
    PLAN_RULE_FIXES.daemon_verify,
    "a UI part that changes the daemon adds a Verify command that runs the daemon tests",
  );
  const cases: Array<[string, boolean]> = [
    ["pnpm --filter @harnessd/daemon test", true],
    ['pnpm --filter "@harnessd/daemon" test', true],
    ["pnpm -F @harnessd/daemon test", true],
    ["pnpm --filter @harnessd/daemon exec node --test src/api.test.ts", true],
    ["node --test packages/daemon/src/api.test.ts", true],
    ["pnpm -r test", true],
    ["pnpm test", true],
    ["pnpm turbo test", true],
    ["pnpm --filter @harnessd/ui test", false],
    ["pnpm typecheck", false],
    ["pnpm lint", false],
    ["grep -n foo packages/daemon/src/api.ts", false],
  ];
  for (const [run, passes] of cases) {
    const plan = ui(run);
    assert.equal(plan.ok, true);
    if (!plan.ok) continue;
    const rules = checkPlan(plan.parts, issue()).map((e) => e.rule);
    assert.deepEqual(rules, passes ? [] : ["daemon_verify"], run);
  }
  // A UI part with no daemon file needs no daemon tests.
  const plain = parsePlanReply(
    reply([
      brief({
        role: "frontend",
        files: ["packages/ui/app/src/x.tsx", "packages/shared/src/a.ts"],
        verify: [{ run: "pnpm --filter @harnessd/ui test", expect: "passes" }],
      }),
    ]),
  );
  assert.equal(plain.ok, true);
  if (plain.ok) assert.deepEqual(checkPlan(plain.parts, issue()), []);
});

test("checkPlan rejects a frontend part that comes before a backend part (MET-161)", () => {
  const frontend = brief({ role: "frontend", files: ["packages/ui/app/src/x.tsx"] });
  const backend = brief({ role: "backend", files: ["packages/daemon/src/a.ts"] });
  const reversed = parsePlanReply(reply([frontend, backend]));
  assert.equal(reversed.ok, true);
  if (reversed.ok) {
    const errors = text(checkPlan(reversed.parts, issue()));
    assert.match(errors, /parts\[1\]: a backend part comes after the frontend part at parts\[0\]/);
    assert.match(errors, /plan the backend part first/);
  }
  const ordered = parsePlanReply(reply([backend, frontend]));
  assert.equal(ordered.ok, true);
  if (ordered.ok) assert.deepEqual(checkPlan(ordered.parts, issue()), []);
});

test("checkPlan rejects a docs-only part in a multi-part plan (MET-161)", () => {
  const two = parsePlanReply(
    reply([brief({ files: ["docs/LOOP.md"] }), brief({ files: ["packages/daemon/src/a.ts"] })]),
  );
  assert.equal(two.ok, true);
  if (two.ok) {
    const errors = checkPlan(two.parts, issue());
    assert.equal(errors.length, 1, text(errors));
    assert.match(
      errors[0]?.text ?? "",
      /parts\[0\]\.files: a part in a multi-part plan needs code/,
    );
    assert.match(errors[0]?.text ?? "", /docs go in the part whose code they describe/);
  }
  // A one-part docs-only ticket is still a valid plan.
  const one = parsePlanReply(reply([brief({ files: ["docs/LOOP.md", "DESIGN.md"] })]));
  assert.equal(one.ok, true);
  if (one.ok) assert.deepEqual(checkPlan(one.parts, issue()), []);
});

test("checkPlan rejects a Done-when number outside the parent list", () => {
  const parsed = parsePlanReply(reply([brief({ doneWhen: [2] })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.match(
      text(checkPlan(parsed.parts, issue())),
      /parts\[0\]\.doneWhen\[0\]: expected a number from 1 to 1, got 2/,
    );
  }
});

test("checkPlan rejects a plan that leaves a parent Done-when item in no part", () => {
  const two = issue({
    doneWhen: [
      { text: "API serves avatars", checked: false },
      { text: "Board shows avatars", checked: false },
    ],
  });
  const parsed = parsePlanReply(reply([brief({ doneWhen: [1] })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const errors = checkPlan(parsed.parts, two);
    assert.equal(errors.length, 1, text(errors));
    assert.match(errors[0]?.text ?? "", /Done when item 2 is in no part: "Board shows avatars"/);
  }
  // Two parts that name the same item cover everything: one item may sit in two parts.
  const both = parsePlanReply(
    reply([
      brief({ role: "backend" }),
      brief({ role: "frontend", doneWhen: [1, 2], files: ["packages/ui/app/src/board.tsx"] }),
    ]),
  );
  assert.equal(both.ok, true);
  if (both.ok) assert.deepEqual(checkPlan(both.parts, two), []);
});

test("checkPlan skips coverage when the parent has no parsed Done-when items", () => {
  const parsed = parsePlanReply(reply([brief({ doneWhen: [] })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(checkPlan(parsed.parts, issue({ doneWhen: [] })), []);
    assert.match(
      text(checkPlan(parsed.parts, issue())),
      /doneWhen: expected at least one Done-when number/,
    );
  }
});

test("checkPlan returns every error, not only the first", () => {
  const parsed = parsePlanReply(reply([brief({ files: [], steps: [], verify: [] })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const errors = checkPlan(parsed.parts, issue());
    assert.equal(errors.length, 3, text(errors));
  }
});

test("checkPlan gives every error a plan rule id (MET-253)", () => {
  const parts = (raw: unknown[]): PlanPart[] => {
    const parsed = parsePlanReply(reply(raw));
    assert.equal(parsed.ok, true);
    return parsed.ok ? parsed.parts : [];
  };
  const rules = (errors: readonly { rule: string }[]) => errors.map((error) => error.rule);
  const two = issue({
    doneWhen: [
      { text: "One", checked: false },
      { text: "Two", checked: false },
    ],
  });
  const front = "packages/ui/app/src/x.tsx";
  const base: PlanPart = {
    role: "backend",
    title: "backend work",
    size: "S",
    goal: "Do the work.",
    doneWhen: [1],
    files: ["src/a.ts"],
    signatures: [],
    steps: ["Do it."],
    tests: ["src/x.test.ts: it works: one case"],
    verify: [{ run: "pnpm test", expect: "passes" }],
    outOfScope: "The rest.",
    doNotTouch: ["Other parts."],
    qa: "repo",
    scopeReason: "Code that needs a QA agent.",
  };

  const cases: Array<[string, PlanPart[], Issue, string]> = [
    ["empty field", [{ ...base, goal: " " }], issue(), "empty_field"],
    [
      "part order",
      parts([brief({ role: "frontend", files: [front] }), brief({ role: "backend" })]),
      issue(),
      "part_order",
    ],
    [
      "docs-only part",
      parts([brief({ files: ["docs/LOOP.md"] }), brief({ files: ["packages/daemon/src/a.ts"] })]),
      issue(),
      "docs_only_part",
    ],
    ["area role", parts([brief({ files: [front] })]), issue(), "area_role"],
    ["Done-when range", parts([brief({ doneWhen: [2] })]), issue(), "done_when_range"],
    ["uncovered item", parts([brief({ doneWhen: [1] })]), two, "uncovered_item"],
    [
      "qa mode",
      parts([brief({ role: "frontend", qa: "tests", files: [front] })]),
      issue(),
      "qa_mode",
    ],
  ];
  for (const [name, plan, parent, rule] of cases) {
    const errors = checkPlan(plan, parent);
    assert.ok(rules(errors).includes(rule), `${name}: ${text(errors)}`);
  }

  const prose = parsePlanReply("I think two parts.");
  assert.equal(prose.ok, false);
  if (!prose.ok) assert.equal(prose.rule, "shape");
});

test("parsePlanReply keeps the decisions and drops an id with no record (D-044)", () => {
  const logs: string[] = [];
  const parsed = parsePlanReply(
    reply([
      brief({
        role: "backend",
        decisions: [
          { id: "D-014", line: "Kept." },
          { id: "D-999", line: "Missing." },
        ],
        calls: [1, "How?"],
      }),
    ]),
    { knownIds: new Set(["D-014"]), log: (line) => logs.push(line) },
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.parts[0]?.decisions, [{ id: "D-014", line: "Kept." }]);
    assert.deepEqual(parsed.parts[0]?.calls, [1, "How?"]);
  }
  assert.deepEqual(logs, ["plan: dropped decision D-999: no record in docs/decisions/"]);
});

test("a malformed decision or call entry makes the reply invalid (D-044)", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ decisions: "D-014" }, /decisions: expected an array/],
    [{ decisions: [{ id: "D-14", line: "x" }] }, /expected D-NNN, got "D-14"/],
    [{ decisions: [{ id: "D-014", line: "" }] }, /expected id and line strings/],
    [{ calls: [0] }, /expected a positive call number/],
    [{ calls: [true] }, /expected a positive call number/],
  ];
  for (const [extra, error] of cases) {
    const parsed = parsePlanReply(reply([brief(extra)]));
    assert.equal(parsed.ok, false, JSON.stringify(extra));
    if (!parsed.ok) assert.match(parsed.error, error);
  }
});

test("buildPlanPrompt carries the brief fields, the rules, the issue and the context", () => {
  const prompt = buildPlanPrompt({
    issue: issue({
      description: "Uses D-014.\n\n**Done when**\n- [ ] Avatars show\n\n**Size**: M",
    }),
    context: {
      spec: "THE SPEC",
      decisions: [{ name: "D-014-limits.md", text: "# D-014 Limits\n\nStatus: accepted. Sizes." }],
    },
    instructions: "Keep parts small.",
    calls: [{ question: "Where?", answer: "daemon", basis: "SPEC" }],
  });
  for (const text of [
    "Reply with strict JSON only",
    "One-outcome rule (D-110): plan ONE part by default.",
    '"reason" must say why the issue stayed one part or why it split',
    "L is not allowed",
    "harnessd runs QA on the issue's own PR",
    "## Coordinator instructions\nKeep parts small.",
    "## Issue MET-40: Agents show avatars",
    "- [ ] Avatars show",
    "1. Where? → daemon",
    "THE SPEC",
    "### D-014-limits.md\n# D-014 Limits\n\nStatus: accepted. Sizes.",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.ok(prompt.includes('"goal": "one sentence"'), prompt);
  assert.ok(prompt.includes('"doneWhen": [1, 2]'), prompt);
  assert.ok(prompt.includes('"verify": [{ "run"'), prompt);
  assert.ok(prompt.includes('"qa": "none" | "verify" | "repo"'), prompt);
  assert.ok(prompt.includes('"review": "yes" | "no"'), prompt);
  assert.ok(prompt.includes('"scopeReason"'), prompt);
  assert.ok(prompt.includes('"outOfScope"'), prompt);
});

test("a part names a Project repo, and a name outside the list is a shape error (MET-454, D-097)", () => {
  const repos = [
    { name: "api", path: "/w/api" },
    { name: "web", path: "/w/web", origin: "acme/web" },
  ];
  const parsed = parsePlanReply(reply([brief({ repo: "web" })]));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.parts[0]?.repo, "web");
  const missing = parsePlanReply(reply([brief()]));
  assert.equal(missing.ok, true);
  if (missing.ok) assert.equal(missing.parts[0]?.repo, undefined, "missing means the working repo");
  const bad = parsePlanReply(reply([brief({ repo: "nope" })]));
  assert.equal(bad.ok, true);
  if (bad.ok) {
    const errors = checkPlan(bad.parts, issue(), undefined, [], repos);
    assert.ok(
      errors.some((error) => error.rule === "shape" && /nope/.test(error.text)),
      text(errors),
    );
  }
  const good = parsePlanReply(reply([brief({ repo: "api" })]));
  assert.equal(good.ok, true);
  if (good.ok) assert.deepEqual(checkPlan(good.parts, issue(), undefined, [], repos), []);
});

test("the plan prompt lists each Project repo with its path and origin (MET-454)", () => {
  const prompt = buildPlanPrompt({
    issue: issue(),
    context: { spec: "", decisions: [] },
    repos: [
      { name: "api", path: "/w/api", origin: "acme/api" },
      { name: "web", path: "/w/web" },
    ],
  });
  assert.match(prompt, /The working repo is api/);
  assert.match(prompt, /- api: \/w\/api \(acme\/api\)/);
  assert.match(prompt, /- web: \/w\/web/);
  assert.match(prompt, /One part is one repo and one PR/);
});

test("the plan prompt makes one part the default and asks for a stated split reason (D-071)", () => {
  const prompt = buildPlanPrompt({ issue: issue(), context: { spec: "", decisions: [] } });
  assert.match(prompt, /One-outcome rule \(D-110\): plan ONE part by default/);
  assert.match(prompt, /harnessd builds the first part on this issue, on one branch with one PR/);
  assert.match(prompt, /each part after the first as a new Backlog issue/);
  assert.match(prompt, /will not fit one part of size M/);
  assert.match(prompt, /independent outcomes/);
  assert.match(prompt, /it needs a second repo/);
  assert.match(prompt, /becomes a new issue that builds after it/);
  assert.match(prompt, /a frontend part may also change daemon, shared and CLI files/);
  assert.match(
    prompt,
    /A frontend part that changes a file under "packages\/daemon\/" adds a Verify command that runs the daemon tests/,
  );
  assert.match(prompt, /A part that lists any file under "packages\/ui\/" takes the frontend role/);
  assert.match(prompt, /owning builder role: among the builder roles whose areas match it/);
  assert.match(prompt, /A part whose role is not its owning role is rejected \(area_role\)/);
  assert.match(prompt, /Every part is at most size M/);
  assert.match(prompt, /When you split by area, the backend part .* comes first/);
  assert.match(prompt, /Docs changes go in the part whose code they describe/);
  assert.match(prompt, /A docs-only ticket stays one part\./);
  assert.match(prompt, /also for a one-part plan/i);
  // The old size triggers are gone (D-071).
  assert.doesNotMatch(prompt, /about 3 Done-when items or fewer/);
  assert.doesNotMatch(prompt, /about 5 files or fewer/);
  assert.doesNotMatch(prompt, /at most 3 Done-when items/);
  assert.doesNotMatch(prompt, /at most 8 files/);
  assert.doesNotMatch(prompt, /backend and UI work go in separate parts/i);
  assert.doesNotMatch(prompt, /A backend part lists no file under/);
  assert.doesNotMatch(prompt, /A frontend part lists no file in/);
  assert.match(
    prompt,
    /"verify": the daemon runs the Verify commands and no QA agent runs; use it only when every Done-when item names a Verify command that proves it by exit code/,
  );
  assert.match(prompt, /no UI work and no item that needs a running app, a browser or a viewport/);
  assert.match(prompt, /A frontend part is always "repo"/);
});

test("the plan prompt offers a custom builder role in the reply shape and every role rule (MET-1064)", () => {
  const roles = resolveRoles({
    roles: { docs: { kind: "builder", areas: ["docs/**"], instructions: "Write in STE." } },
  });
  const prompt = buildPlanPrompt({
    issue: issue(),
    context: { spec: "", decisions: [] },
    roles,
  });
  assert.match(prompt, /"role": "backend" \| "frontend" \| "docs",/);
  assert.match(prompt, /A part has role .*"docs" \(areas: docs\/\*\*\)/);
  assert.match(prompt, /## Builder roles[\s\S]*- docs: docs\/\*\*/);
  assert.match(prompt, /The docs part \(areas: docs\/\*\*\) also comes before the frontend part/);
  assert.match(prompt, /A docs-only ticket stays one part\./);
  assert.match(prompt, /gets no backend or docs part/);
  assert.match(prompt, /a backend or docs part whose Verify commands and review are enough/);
  assert.doesNotMatch(prompt, /never in a separate docs part/);
});

test("the plan prompt asks for decision IDs and forbids the read-everything line (D-044)", () => {
  const prompt = buildPlanPrompt({
    issue: issue(),
    context: { spec: "THE SPEC", decisions: [{ name: "D-014", text: "Sizes." }] },
  });
  assert.match(prompt, /"decisions": \[\{ "id": "D-NNN", "line"/);
  assert.match(prompt, /"calls": \[1, "a grill question this part follows"\]/);
  assert.match(prompt, /Each part lists the decision records it depends on/);
  assert.match(prompt, /Each part lists the grill calls that apply to it/);
  assert.match(prompt, /Never write "Read docs\/SPEC\.md and docs\/decisions\/"/);
  assert.doesNotMatch(prompt, /"prompt": "string"/);
});

test("buildPlanPrompt lists the errors of a rejected plan in a retry prompt", () => {
  const prompt = buildPlanPrompt({
    issue: issue(),
    context: { spec: "", decisions: [] },
    errors: ["parts[0].goal: expected a one-sentence goal", "Done when item 1 is in no part"],
  });
  assert.match(prompt, /## Errors in your previous plan/);
  assert.match(prompt, /- parts\[0\]\.goal: expected a one-sentence goal/);
  assert.match(prompt, /- Done when item 1 is in no part/);
});

test("planIssue runs the coordinator harness and returns the model plan", async () => {
  const { adapter, tasks } = adapterReplying(reply([brief()]));
  const plan = await planIssue(issue(), {
    ...planDeps,
    adapter,
    agent: { ...agent, model: "opus" },
  });
  assert.equal(plan.source, "model");
  assert.equal(plan.parts.length, 1);
  assert.equal(plan.reason, "The work fits one part.");
  assert.equal(tasks[0]?.id, "plan-MET-40");
  assert.equal(tasks[0]?.budgetMs, 10 * 60_000);
  assert.equal(tasks[0]?.maxTurns, 50);
  assert.equal(tasks[0]?.model, "opus");
  assert.equal(tasks[0]?.readOnly, true, "a coordinator run is read-only (D-059)");
  assert.deepEqual(plan.tokens, RUN_TOKENS);
});

function replanInput() {
  const parsed = parsePlanReply(reply([brief(), brief({ title: "Second API", doneWhen: [1] })]));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error("could not parse the re-plan fixture");
  return {
    parts: parsed.parts,
    replan: {
      parts: parsed.parts,
      index: 1,
      reason: "the endpoint is gone",
      partKey: "MET-9",
    },
  };
}

test("planIssue re-plan names the task plan-<partKey>", async () => {
  const { replan } = replanInput();
  const { adapter, tasks } = adapterReplying(reply([brief()]));
  const result = await planIssue(issue(), { ...planDeps, adapter, replan });
  assert.equal(result.source, "model");
  assert.equal(tasks[0]?.id, "plan-MET-9");
});

test("planIssue re-plan prompt has the Re-plan part section for the part index", async () => {
  const { replan } = replanInput();
  const { adapter, tasks } = adapterReplying(reply([brief()]));
  const result = await planIssue(issue(), { ...planDeps, adapter, replan });
  assert.equal(result.source, "model");
  const prompt = tasks[0]?.prompt ?? "";
  assert.match(prompt, /## Re-plan part 2/);
  assert.match(prompt, /the endpoint is gone/);
  assert.match(prompt, /MET-9/);
});

test("planIssue re-plan retries a two-part reply with the shape error", async () => {
  const { replan } = replanInput();
  const { adapter, tasks } = adapterReplying(reply([brief(), brief()]), reply([brief()]));
  const result = await planIssue(issue(), { ...planDeps, adapter, replan });
  assert.equal(result.source, "model");
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1]?.id, "plan-MET-9-retry");
  assert.match(tasks[1]?.prompt ?? "", /a re-plan reply has exactly one part, got 2/);
});

test("planIssue re-plan keeps the stored role of the fixed part", async () => {
  const { replan } = replanInput();
  const { adapter } = adapterReplying(reply([brief({ role: "frontend" })]));
  const result = await planIssue(issue(), { ...planDeps, adapter, replan });
  assert.equal(result.source, "model");
  assert.equal(result.parts.length, 1);
  assert.equal(result.parts[0]?.role, "backend");
});

test("planIssue returns the turn count, and sums it over the retry", async () => {
  const tasks: Task[] = [];
  const adapter: HarnessAdapter = {
    id: "claude-code",
    start(task) {
      tasks.push(task);
      const result: RunResult = {
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        tokens: RUN_TOKENS,
        turns: 7,
        finalText: tasks.length === 1 ? "not json" : reply([brief()]),
      };
      return {
        events: (async function* () {
          yield { type: "end" as const, result };
        })(),
        result: Promise.resolve(result),
        cancel: async () => {},
      };
    },
  };
  const plan = await planIssue(issue(), { ...planDeps, adapter });
  assert.equal(plan.source, "model");
  assert.equal(plan.turns, 14);
});

test("planIssue retries a bad reply once with the errors in the prompt", async () => {
  const { adapter, tasks } = adapterReplying("not json", reply([brief()]));
  const plan = await planIssue(issue(), { ...planDeps, adapter });
  assert.equal(plan.source, "model");
  assert.equal(tasks.length, 2, "one retry");
  assert.doesNotMatch(tasks[0]?.prompt ?? "", /Errors in your previous plan/);
  assert.match(tasks[1]?.prompt ?? "", /## Errors in your previous plan/);
  assert.match(tasks[1]?.prompt ?? "", /not JSON/);
  assert.deepEqual(plan.tokens, { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 });
});

test("a plan with an uncovered Done-when item is retried, then rejected", async () => {
  const two = issue({
    doneWhen: [
      { text: "API serves avatars", checked: false },
      { text: "Board shows avatars", checked: false },
    ],
  });
  const { adapter, tasks } = adapterReplying(reply([brief({ doneWhen: [1] })]));
  const plan = await planIssue(two, { ...planDeps, adapter });
  assert.equal(plan.source, "bad");
  assert.equal(tasks.length, 2);
  assert.match(tasks[1]?.prompt ?? "", /Done when item 2 is in no part/);
  assert.deepEqual(plan.parts, []);
  assert.deepEqual(plan.errors, ['Done when item 2 is in no part: "Board shows avatars"']);
  assert.match(plan.error ?? "", /Done when item 2 is in no part/);
});

test("a second bad plan is source bad and carries every error", async () => {
  const { adapter, tasks } = adapterReplying(reply([brief({ files: [], steps: [] })]));
  const plan = await planIssue(issue(), { ...planDeps, adapter });
  assert.equal(plan.source, "bad");
  assert.equal(tasks.length, 2);
  assert.equal(plan.errors?.length, 2, JSON.stringify(plan.errors));
  assert.deepEqual(plan.parts, []);
});

test("a turn-capped plan run counts as a bad plan and gets the one retry", async () => {
  const capped: Reply = { status: "error", error: "turn cap (50 turns)", reason: "turn_cap" };
  const { adapter, tasks } = adapterReplying(capped, reply([brief()]));
  const plan = await planIssue(issue(), { ...planDeps, adapter });
  assert.equal(plan.source, "model");
  assert.equal(tasks.length, 2);
  assert.match(tasks[1]?.prompt ?? "", /- turn cap \(50 turns\)/);

  const twice = adapterReplying(capped);
  const bad = await planIssue(issue(), { ...planDeps, adapter: twice.adapter });
  assert.equal(bad.source, "bad");
  assert.deepEqual(bad.errors, ["turn cap (50 turns)"]);
  assert.equal(twice.tasks.length, 2);
});

test("a limited plan run keeps its hold path and gets no retry (D-034)", async () => {
  const { adapter, tasks } = adapterReplying({ status: "limited", error: "usage limit reached" });
  const plan = await planIssue(issue(), { ...planDeps, adapter });
  assert.equal(plan.source, "limited");
  assert.deepEqual(plan.parts, []);
  assert.match(plan.error ?? "", /usage limit reached/);
  assert.equal(tasks.length, 1);
});

test("a harness-failed plan run keeps its switch path and gets no retry (D-048)", async () => {
  const { adapter, tasks } = adapterReplying({ status: "timeout", error: "over budget" });
  const plan = await planIssue(issue(), { ...planDeps, adapter });
  assert.equal(plan.source, "harness");
  assert.match(plan.switchReason ?? "", /timed out/);
  assert.deepEqual(plan.parts, []);
  assert.equal(tasks.length, 1);
});

test("an adapter mismatch runs no plan and no retry", async () => {
  const { adapter, tasks } = adapterReplying(reply([brief()]));
  const plan = await planIssue(issue(), { ...planDeps, adapter: { ...adapter, id: "codex" } });
  assert.equal(plan.source, "harness");
  assert.match(plan.error ?? "", /does not match/);
  assert.equal(tasks.length, 0);
});

test("checkPlan rejects a Verify command whose runner the repo does not provide (MET-270)", async () => {
  const root = await repoFixture();
  try {
    const repo = await loadRepoTools(root);
    const bad = parsePlanReply(
      reply([
        brief({
          verify: [{ run: "pnpm --filter @harnessd/daemon exec vitest run x", expect: "passes" }],
        }),
      ]),
    );
    assert.equal(bad.ok, true);
    if (!bad.ok) return;
    const errors = checkPlan(bad.parts, issue(), repo);
    const unknown = errors.filter((error) => error.rule === "unknown_runner");
    assert.equal(unknown.length, 1, text(errors));
    assert.match(
      unknown[0]?.text ?? "",
      /parts\[0\]\.verify\[0\]: `pnpm --filter @harnessd\/daemon exec vitest run x` runs vitest, which the repo does not provide/,
    );
    assert.match(
      unknown[0]?.text ?? "",
      /the repo runs tests with `node --test` \(@harnessd\/daemon package\.json "test"\)/,
    );
    // Without the repo tools the new rule is skipped, so older callers are unchanged.
    assert.deepEqual(checkPlan(bad.parts, issue()), []);
    assert.match(
      PLAN_RULE_FIXES.unknown_runner,
      /take each Verify command from the repo's package\.json scripts/,
    );

    // Joined segments are checked one at a time, and -F is the filter form.
    const joined = parsePlanReply(
      reply([
        brief({
          verify: [
            { run: "npm run test && pnpm -F @harnessd/daemon exec vitest run x", expect: "passes" },
          ],
        }),
      ]),
    );
    assert.equal(joined.ok, true);
    if (joined.ok) {
      assert.equal(
        checkPlan(joined.parts, issue(), repo).filter((error) => error.rule === "unknown_runner")
          .length,
        1,
      );
    }

    // A separator inside quotes is not a command boundary, so the quoted vitest is
    // part of the unchecked echo, not a checked exec (MET-270).
    const quoted = parsePlanReply(
      reply([
        brief({
          verify: [
            { run: 'npm run test && echo "a && pnpm exec vitest"', expect: "passes" },
            { run: "node --test 'a && b.test.ts'", expect: "passes" },
          ],
        }),
      ]),
    );
    assert.equal(quoted.ok, true);
    if (quoted.ok) assert.deepEqual(checkPlan(quoted.parts, issue(), repo), []);

    // A node test run, the root npm script and a provided bin pass unchanged.
    for (const run of [
      "node --test packages/daemon/src/coordinator/plan.test.ts",
      "npm run test",
      "pnpm --filter @harnessd/daemon exec node --test x",
      "pnpm test",
    ]) {
      const ok = parsePlanReply(reply([brief({ verify: [{ run, expect: "passes" }] })]));
      assert.equal(ok.ok, true, run);
      if (ok.ok) assert.deepEqual(checkPlan(ok.parts, issue(), repo), [], run);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every part's Verify command is checked against its own repo (MET-454, R1)", async () => {
  const rootA = await mkdtemp(join(tmpdir(), "harnessd-plan-repo-a-"));
  const rootB = await mkdtemp(join(tmpdir(), "harnessd-plan-repo-b-"));
  try {
    await writeFile(
      join(rootA, "package.json"),
      JSON.stringify({ name: "api", scripts: { lint: "eslint ." } }),
    );
    await writeFile(
      join(rootB, "package.json"),
      JSON.stringify({ name: "web", scripts: { build: "vite build" } }),
    );
    const repos = [
      { name: "api", path: rootA },
      { name: "web", path: rootB },
    ];
    const good = reply(
      [
        brief({ repo: "api", verify: [{ run: "npm run lint", expect: "passes" }] }),
        brief({ repo: "web", verify: [{ run: "npm run build", expect: "passes" }] }),
      ],
      "The ticket spans two repos.",
    );
    const ok = adapterReplying(good);
    const planned = await planIssue(issue(), {
      ...planDeps,
      cwd: rootA,
      adapter: ok.adapter,
      repos,
    });
    assert.equal(planned.source, "model", planned.error);

    // Repo B has no lint script; the working repo does. The old check read the working
    // repo's scripts and let this pass.
    const bad = reply(
      [
        brief({ repo: "api", verify: [{ run: "npm run lint", expect: "passes" }] }),
        brief({ repo: "web", verify: [{ run: "npm run lint", expect: "passes" }] }),
      ],
      "The ticket spans two repos.",
    );
    const rejected = adapterReplying(bad);
    const no = await planIssue(issue(), {
      ...planDeps,
      cwd: rootA,
      adapter: rejected.adapter,
      repos,
    });
    assert.equal(no.source, "bad");
    assert.ok(
      no.errors?.some((error) => /parts\[1\]\.verify\[0\].*lint/.test(error)),
      no.errors?.join("\n"),
    );
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test("checkPlan rejects a line-continued Verify command (MET-270)", async () => {
  const root = await repoFixture();
  try {
    const repo = await loadRepoTools(root);
    const run = "pnpm \\\n    --filter @harnessd/daemon exec vitest run x";
    const parsed = parsePlanReply(reply([brief({ verify: [{ run, expect: "passes" }] })]));
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const unknown = checkPlan(parsed.parts, issue(), repo).filter(
      (error) => error.rule === "unknown_runner",
    );
    assert.equal(unknown.length, 1, text(unknown));
    assert.match(unknown[0]?.text ?? "", /--filter @harnessd\/daemon exec vitest run x/);
    assert.match(unknown[0]?.text ?? "", /runs vitest, which the repo does not provide/);
    assert.match(unknown[0]?.text ?? "", /the repo runs tests with `node --test`/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the plan prompt takes Verify commands from the repo's own scripts (MET-270)", () => {
  const prompt = buildPlanPrompt({ issue: issue(), context: { spec: "", decisions: [] } });
  assert.match(
    prompt,
    /Take each Verify command from the repo's own package\.json scripts and existing test files\./,
  );
  assert.match(prompt, /Use the test runner they name; never name a tool the repo does not have\./);
});

test("the plan retry carries the repo's runner hint (MET-270)", async () => {
  const root = await repoFixture();
  try {
    const bad = reply([
      brief({
        verify: [{ run: "pnpm --filter @harnessd/daemon exec vitest run x", expect: "passes" }],
      }),
    ]);
    const { adapter, tasks } = adapterReplying(bad, reply([brief()]));
    const plan = await planIssue(issue(), { ...planDeps, cwd: root, adapter });
    assert.equal(plan.source, "model");
    assert.equal(tasks.length, 2, "one retry");
    assert.match(tasks[1]?.prompt ?? "", /runs vitest, which the repo does not provide/);
    assert.match(
      tasks[1]?.prompt ?? "",
      /the repo runs tests with `node --test` \(@harnessd\/daemon package\.json "test"\)/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkPlan rejects a brief that points to a comment or another issue instead of copying it (MET-289)", () => {
  const pointers = [
    "See the comment above.",
    "see the comment above",
    "Read the comments below.",
    "Per the comment on MET-123, keep the cap.",
    "Apply the fix per the comment on MET-123.",
    "As described in MET-123",
    "Build the table as stated in MET-123.",
    "Read the owner's comment",
    "See the comment below for the API shape",
    "Per the comment above, keep the cap",
    "As described in MET-123, add the flag",
    "Read the owner's comment for the field names.",
    "See MET-123's comment for the cases.",
    "See MET-123 for the list.",
  ];
  for (const pointer of pointers) {
    for (const field of ["goal", "steps"] as const) {
      const value = field === "goal" ? pointer : [pointer];
      const parsed = parsePlanReply(reply([brief({ [field]: value })]));
      assert.equal(parsed.ok, true, pointer);
      if (!parsed.ok) continue;
      const errors = checkPlan(parsed.parts, issue()).filter((e) => e.rule === "brief_pointer");
      assert.equal(errors.length, 1, `${field}: ${pointer}`);
      assert.match(errors[0]?.text ?? "", new RegExp(`parts\\[0\\]\\.${field}`));
      assert.match(errors[0]?.text ?? "", /copy the text into the brief/);
    }
  }
  assert.match(PLAN_RULE_FIXES.brief_pointer, /copy the required text into Goal and Steps/);
  assert.doesNotMatch(PLAN_RULE_FIXES.brief_pointer, /Done when/);
});

test("checkPlan never checks the parent's Done-when text, which a human wrote (MET-289)", () => {
  const parsed = parsePlanReply(reply([brief()]));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const parent = issue({ doneWhen: [{ text: "Admission stays per MET-200", checked: false }] });
  assert.deepEqual(checkPlan(parsed.parts, parent), []);
});

test("checkPlan keeps a brief that names an issue, a decision or a code comment (MET-289)", () => {
  for (const goal of [
    "Add a comment above the helper that explains the cap.",
    "Update the comment above the helper.",
    "Port the MET-123 parser to the daemon.",
    "Strip the marker from the comment body.",
    "Keep the area split per D-049.",
    "Write the times as described in D-049.",
    "Format the time per ISO-8601.",
    "Hash the body per SHA-256.",
    "Read the file as UTF-8.",
    "See ISO-8601 for the format.",
    "Follow the doc comments in loop.ts.",
    "Follow the JSDoc comment style.",
    "Keep the inline comments short.",
    "Read the TODO comments in plan.ts.",
    "See OTHER-12 for the upstream bug.",
    "Add a Linear comment when the run fails.",
    "Post one Linear comment per split.",
    "Update the comment above loadState.",
    "Rewrite the comment above it.",
    "Fix the comments below `parse`.",
    "Port the comment thread view.",
    "Reuse the isRecord helper from MET-283",
    "Keep the format from the issue MET-210",
    "Check MET-288 metrics totals still pass",
    "Follow the reviewer's comment format in review.ts",
  ]) {
    const parsed = parsePlanReply(reply([brief({ goal, steps: [goal] })]));
    assert.equal(parsed.ok, true, goal);
    if (parsed.ok) assert.deepEqual(checkPlan(parsed.parts, issue()), [], goal);
  }
});

test("a plan parses an owner gate and rejects malformed gates as shape errors", () => {
  const ownerGate = {
    question: "Which mark?",
    trigger: "taste_no_precedent",
    options: ["Round", "Square"],
    recommendation: "Round",
  };
  const parsed = parsePlanReply(reply([brief({ ownerGate })]));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.parts[0]?.ownerGate, ownerGate);
  for (const invalid of [
    null,
    { ...ownerGate, question: " " },
    { ...ownerGate, trigger: "unknown" },
    { ...ownerGate, options: [] },
    { ...ownerGate, options: [" "] },
    { ...ownerGate, recommendation: "" },
  ]) {
    const rejected = parsePlanReply(reply([brief({ ownerGate: invalid })]));
    assert.ok(!rejected.ok);
    assert.equal(rejected.rule, "shape");
    assert.match(rejected.error, /ownerGate/);
  }
});

test("parsePlanReply keeps signatures, tests and doNotTouch, and rejects non-arrays (D-109)", () => {
  const parsed = parsePlanReply(
    reply([
      brief({
        signatures: ["export function x(): void in src/a.ts"],
        tests: ["src/a.test.ts: x: covers one case"],
        doNotTouch: ["src/b.ts"],
      }),
    ]),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.parts[0]?.signatures, ["export function x(): void in src/a.ts"]);
    assert.deepEqual(parsed.parts[0]?.tests, ["src/a.test.ts: x: covers one case"]);
    assert.deepEqual(parsed.parts[0]?.doNotTouch, ["src/b.ts"]);
  }
  for (const [key, bad] of [
    ["signatures", "nope"],
    ["tests", [3]],
    ["doNotTouch", {}],
  ] as const) {
    const result = parsePlanReply(reply([brief({ [key]: bad })]));
    assert.equal(result.ok, false, key);
    if (!result.ok) assert.match(result.error, new RegExp(`${key}`));
  }
});

test("checkPlan needs signatures, tests (except docs-only) and doNotTouch (D-109)", () => {
  const missing = (fields: Record<string, unknown>) => {
    const parsed = parsePlanReply(reply([brief(fields)]));
    assert.equal(parsed.ok, true);
    return parsed.ok ? checkPlan(parsed.parts, issue()) : [];
  };
  const without = (key: string) => {
    const raw = brief();
    delete raw[key];
    const parsed = parsePlanReply(reply([raw]));
    assert.equal(parsed.ok, true);
    return parsed.ok ? checkPlan(parsed.parts, issue()) : [];
  };
  assert.match(
    text(without("signatures")),
    /parts\[0\]\.signatures: expected the functions and types/,
  );
  assert.match(text(missing({ signatures: [" "] })), /signatures\[0\]: expected one signature/);
  assert.match(text(without("tests")), /parts\[0\]\.tests: expected at least one test/);
  assert.match(text(missing({ tests: [] })), /parts\[0\]\.tests: expected at least one test/);
  assert.match(text(missing({ tests: [" "] })), /tests\[0\]: expected a test file, name and cases/);
  assert.match(text(without("doNotTouch")), /parts\[0\]\.doNotTouch: expected what/);
  assert.match(text(missing({ doNotTouch: [] })), /parts\[0\]\.doNotTouch: expected what/);
  assert.match(
    text(missing({ doNotTouch: [" "] })),
    /doNotTouch\[0\]: expected one file, function or behaviour/,
  );
  assert.deepEqual(missing({ files: ["docs/LOOP.md"], tests: [] }), []);
  assert.match(PLAN_RULE_FIXES.empty_field, /signatures, steps, tests/);
  assert.match(PLAN_RULE_FIXES.empty_field, /doNotTouch/);
});

test("the plan prompt and reply shape name signatures, tests and doNotTouch (D-109)", () => {
  const prompt = buildPlanPrompt({
    issue: issue(),
    context: { spec: "", decisions: [] },
  });
  for (const key of ["signatures", "tests", "doNotTouch"]) {
    assert.match(prompt, new RegExp(`"${key}"`), key);
  }
  assert.match(prompt, /exact build plan for a builder that makes no design choices/);
  assert.match(prompt, /Do not touch|doNotTouch/);
});

test("the plan prompt asks each test entry for its inputs and expected value or error", () => {
  const prompt = buildPlanPrompt({ issue: issue(), context: { spec: "", decisions: [] } });
  assert.ok(
    prompt.includes('"tests": ["path/file.test.ts: test name: inputs → expected value or error"]'),
  );
  assert.match(
    prompt,
    /each test to write first: file, test name, the inputs and the expected value or error/,
  );
});

test("the plan prompt inlines named records and indexes the rest", () => {
  const records = [
    { name: "D-049-brief.md", text: "# D-049 Brief\n\nStatus: accepted. Amends D-040." },
    { name: "D-040-spend.md", text: "# D-040 Spend\n\nStatus: accepted." },
    { name: "D-999-other.md", text: "# D-999 Other\n\nStatus: accepted." },
  ];
  const prompt = buildPlanPrompt({
    issue: issue({
      description: "Uses D-049.\n\n**Done when**\n- [ ] Avatars show\n\n**Size**: M",
    }),
    context: { spec: "THE SPEC", decisions: records },
  });
  assert.ok(
    prompt.includes("### D-049-brief.md\n# D-049 Brief\n\nStatus: accepted. Amends D-040."),
  );
  assert.ok(prompt.includes("### D-040-spend.md\n# D-040 Spend\n\nStatus: accepted."));
  assert.doesNotMatch(prompt, /### D-999-other\.md\n/);
  assert.match(prompt, /D-999 Other — accepted — docs\/decisions\/D-999-other\.md/);
  assert.match(prompt, /Read any other record by its path before you rely on it\./);
});

test("the plan prompt puts data first, rules after, and the reply shape last", () => {
  const prompt = buildPlanPrompt({
    issue: issue(),
    context: {
      spec: "THE SPEC",
      decisions: [{ name: "D-014-limits.md", text: "# D-014 Limits\n\nStatus: accepted." }],
      glossary: "**Pin**: a commit.",
    },
    calls: [{ question: "Where?", answer: "daemon", basis: "SPEC" }],
    instructions: "THE INSTRUCTIONS",
  });
  assert.doesNotMatch(prompt, /You are the harnessd coordinator/);
  const order = [
    "## Spec (docs/SPEC.md)",
    "## Decision index (docs/decisions/)",
    "## Decision records (docs/decisions/)",
    "## Glossary (GLOSSARY.md)",
    "## Issue MET-40",
    "## Calls from the grill",
    "## Coordinator instructions",
    "Plan the parts of this Linear issue",
    "## Reply",
  ].map((section) => prompt.indexOf(section));
  assert.ok(
    order.every((at) => at >= 0),
    prompt,
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  assert.equal(prompt.trimEnd().endsWith("}"), true, "the reply shape is the last block");
});
