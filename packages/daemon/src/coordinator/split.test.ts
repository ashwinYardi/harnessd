import assert from "node:assert/strict";
import { test } from "node:test";
import { type Issue, type LinkedIssue, resolveRoles } from "@harnessd/shared";
import type { CreateSubIssueInput } from "../linear/client.ts";
import { parseDoneWhen, parseSize } from "../linear/parse.ts";
import { checkPlan, type PlanPart } from "./plan.ts";
import { briefFiles } from "./scope.ts";
import {
  extractSection,
  formatPartDescription,
  formatSelfDescription,
  formatSelfPlanComment,
  formatSiblingDescription,
  formatSplitComment,
  ISSUE_AS_FILED,
  isEpic,
  isSelfDescription,
  NO_LIVE_QA_NOTE,
  noLiveQaWarning,
  originalDescription,
  partIds,
  partMarker,
  qaSize,
  readPartLevel,
  readPartMarker,
  readPartRepo,
  SELF_PLAN_LINE,
  type SplitLinear,
  selfPart,
  splitIssue,
} from "./split.ts";

const parent: Issue = {
  id: "parent",
  key: "MET-40",
  title: "Agents show avatars",
  description:
    "## Why\nPeople tell agents apart.\nAt a glance.\n\n## Done when\n- [ ] Avatars show\n- [x] Config has avatar\n\n**Size**: M",
  priority: 2,
  state: "Ready",
  labels: ["ui", "p1", "coordinator"],
  size: "M",
  doneWhen: [
    { text: "Avatars show", checked: false },
    { text: "Config has avatar", checked: true },
  ],
  url: "https://linear.test/MET-40",
  blockedBy: [],
};

const plan: PlanPart[] = [
  {
    role: "backend",
    title: "Serve avatars",
    size: "S",
    goal: "Serve the avatar field from the API.",
    doneWhen: [1],
    files: ["packages/daemon/src/api.ts"],
    steps: ["Add the avatar field.", "Return it in the issue payload."],
    verify: [{ run: "pnpm test", expect: "the API tests pass" }],
    outOfScope: "The board UI.",
    scopeReason: "Daemon code: review and repo QA.",
  },
  {
    role: "frontend",
    title: "Show avatars",
    size: "M",
    goal: "Render the avatar on each agent card.",
    doneWhen: [2],
    files: ["packages/ui/src/board.tsx"],
    steps: ["Render the avatar."],
    verify: [{ run: "pnpm test", expect: "the UI tests pass" }],
    outOfScope: "The API field.",
    scopeReason: "UI part: review and repo QA.",
  },
];

/** Records creates and relations; children are what Linear already has. */
function fakeLinear(children: LinkedIssue[] = []) {
  const creates: CreateSubIssueInput[] = [];
  const relations: Array<[string, string]> = [];
  let n = 50;
  const linear: SplitLinear = {
    async listChildren() {
      return children;
    },
    async createSubIssue(_parentId, input) {
      creates.push(input);
      n++;
      return child(`MET-${n}`, input.description, input.title);
    },
    async createBlocksRelation(blocker, blocked) {
      relations.push([blocker, blocked]);
    },
  };
  return { linear, creates, relations };
}

function child(
  key: string,
  description: string,
  title = key,
  blockers: string[] = [],
): LinkedIssue {
  return {
    id: `id-${key}`,
    key,
    title,
    description,
    priority: 2,
    state: "Ready",
    labels: [],
    size: /\*\*Size\*\*: (S|M)/.exec(description)?.[1] as "S" | "M" | undefined,
    doneWhen: [],
    url: `https://linear.test/${key}`,
    blockedBy: [],
    parentId: "parent",
    parentKey: "MET-40",
    blockers: blockers.map((b) => ({ id: `id-${b}`, key: b, state: "Ready" })),
  };
}

test("markers round-trip and number repeated roles", () => {
  assert.equal(partMarker("backend-2"), "harnessd part: backend-2");
  assert.deepEqual(readPartMarker("x\nharnessd part: backend-2\n"), {
    id: "backend-2",
    role: "backend",
  });
  assert.deepEqual(readPartMarker("harnessd part: qa"), { id: "qa", role: "qa" });
  assert.equal(readPartMarker("harnessd part: design"), undefined);
  assert.equal(readPartMarker("no marker"), undefined);
  assert.deepEqual(partIds([plan[0], plan[1], plan[0], plan[0]] as PlanPart[]), [
    "backend",
    "frontend",
    "backend-2",
    "backend-3",
  ]);
});

test("readPartMarker accepts a custom role only when the configured roles include it (D-101)", () => {
  const roles = resolveRoles({ roles: { design: { kind: "builder" } } });
  assert.equal(readPartMarker("harnessd part: design"), undefined);
  assert.deepEqual(readPartMarker("harnessd part: design", roles), {
    id: "design",
    role: "design",
  });
  assert.deepEqual(readPartMarker("harnessd part: design-2", roles), {
    id: "design-2",
    role: "design",
  });
  assert.equal(readPartMarker("harnessd part: ghost", roles), undefined);
});

test("the Repo line is the first brief line before Goal; no line means the working repo (MET-454, D-097)", async () => {
  const repos = [
    { name: "api", path: "/w/api", origin: "acme/api" },
    { name: "web", path: "/w/web" },
  ];
  const parts = [plan[0] as PlanPart, { ...(plan[1] as PlanPart), repo: "web" }];
  const { linear } = fakeLinear();
  const result = await splitIssue(parent, parts, linear, undefined, [], { repos });
  const [first, second] = result.parts;
  assert.ok(first !== undefined && second !== undefined);
  assert.match(first.description, /\*\*Repo\*\*: api \(acme\/api\)/);
  assert.match(second.description, /\*\*Repo\*\*: web\n/);
  assert.ok(first.description.indexOf("**Repo**") < first.description.indexOf("**Goal**"));
  assert.equal(readPartRepo(first.description), "api");
  assert.equal(readPartRepo(second.description), "web");
  assert.equal(
    readPartRepo(formatPartDescription(parent, plan[0] as PlanPart, "backend")),
    undefined,
    "an older body has no Repo line",
  );
  const note = formatSplitComment(result, "Two repos.", undefined, {
    plan: parts,
    workingRepo: "api",
  });
  assert.match(note, /on api:/);
  assert.match(note, /on web:/);
});

test("extractSection reads bold and heading sections up to the next one", () => {
  assert.equal(
    extractSection(parent.description, "Why"),
    "People tell agents apart.\nAt a glance.",
  );
  assert.equal(extractSection("**Why**\nBecause.\n**Size**: S", "why"), "Because.");
  assert.equal(extractSection("nothing here", "Why"), "");
});

test("qaSize is S for an S parent and M otherwise", () => {
  assert.equal(qaSize({ ...parent, size: "S" }), "S");
  assert.equal(qaSize(parent), "M");
  assert.equal(qaSize({ ...parent, size: "L" }), "M");
  assert.equal(qaSize({ ...parent, size: undefined }), "M");
});

test("a role:<name> label overrides the plan role at split, with one log line (D-101)", async () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  const labelled: Issue = {
    ...parent,
    labels: [...parent.labels, "  ROLE:Docs "],
  };
  const logs: string[] = [];
  const { linear, creates } = fakeLinear();
  const result = await splitIssue(
    labelled,
    [{ ...(plan[0] as PlanPart), files: ["docs/LOOP.md"] }],
    linear,
    undefined,
    [],
    { roles, log: (line) => logs.push(line) },
  );
  const body = creates[0]?.description ?? "";
  assert.match(body, /^harnessd part: docs\n/);
  assert.match(body, /Role: docs\./);
  assert.deepEqual(
    result.parts.map((part) => part.key),
    ["MET-51"],
  );
  assert.equal(logs.length, 1, logs.join("\n"));
  assert.match(logs[0] ?? "", /MET-51: role label .*ROLE:Docs.* overrides plan role backend/);
  assert.deepEqual(creates[0]?.labels, ["ui", "coordinator"], "the role label is not copied");
});

test("a role label applies to every part and leaves level and the protected-path floor alone (D-101)", async () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  const labelled: Issue = { ...parent, labels: [...parent.labels, "role:docs"] };
  const parts: PlanPart[] = [
    { ...(plan[0] as PlanPart), files: ["packages/daemon/src/api.ts"], level: "junior" },
    {
      ...(plan[1] as PlanPart),
      files: ["packages/ui/src/board.tsx", "auth/login.ts"],
      level: "junior",
    },
  ];
  const logs: string[] = [];
  const { linear, creates } = fakeLinear();
  await splitIssue(labelled, parts, linear, undefined, [], {
    roles,
    protectedPaths: ["**/auth/**"],
    log: (line) => logs.push(line),
  });
  assert.deepEqual(
    creates
      .slice(0, 2)
      .map((create) => /^harnessd part: ([a-z0-9-]+)/.exec(create.description ?? "")?.[1]),
    ["docs", "docs-2"],
  );
  assert.match(creates[1]?.description ?? "", /\*\*Level\*\*: senior/);
  assert.ok(
    logs.some((line) => /protected path auth\/login\.ts, level senior/.test(line)),
    logs.join("\n"),
  );
  assert.ok(
    logs.some((line) => /role label role:docs overrides plan role backend/.test(line)),
    logs.join("\n"),
  );
  assert.ok(
    logs.some((line) => /role label role:docs overrides plan role frontend/.test(line)),
    logs.join("\n"),
  );
});

test("a role label added after the split does not change existing parts (D-101)", async () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  const first = await splitIssue(
    parent,
    [plan[0] as PlanPart],
    fakeLinear().linear,
    undefined,
    [],
    {
      roles,
    },
  );
  const existing = first.parts[0];
  assert.ok(existing);
  assert.match(existing.description, /^harnessd part: backend\n/);
  const later: Issue = { ...parent, labels: [...parent.labels, "role:docs"] };
  const again = await splitIssue(later, [], fakeLinear([existing]).linear, undefined, [], {
    roles,
  });
  assert.equal(again.parts[0]?.description, existing.description);
  assert.match(again.parts[0]?.description ?? "", /^harnessd part: backend\n/);
});

test("splitIssue creates the parts and a QA sub-issue that every part blocks", async () => {
  const { linear, creates, relations } = fakeLinear();
  const result = await splitIssue(parent, plan, linear);

  assert.deepEqual(result.created, ["MET-51", "MET-52", "MET-53"]);
  assert.equal(result.related, 3);
  assert.deepEqual(relations, [
    ["id-MET-51", "id-MET-53"],
    ["id-MET-52", "id-MET-53"],
    ["id-MET-51", "id-MET-52"],
  ]);
  assert.deepEqual(
    creates.map((c) => [c.title, c.state, c.labels]),
    [
      ["Serve avatars", "Ready", ["ui", "coordinator"]],
      ["Show avatars", "Ready", ["ui", "coordinator"]],
      ["QA: Agents show avatars", "Ready", ["ui", "coordinator"]],
    ],
  );
  const [backend, , qa] = creates as [
    CreateSubIssueInput,
    CreateSubIssueInput,
    CreateSubIssueInput,
  ];
  assert.ok(backend.description.startsWith("harnessd part: backend\n"));
  for (const text of [
    "Part of [MET-40](https://linear.test/MET-40): Agents show avatars. Role: backend.",
    "**Goal**\nServe the avatar field from the API.",
    "**Done when**\n- [ ] Avatars show",
    "**Files**\n- packages/daemon/src/api.ts",
    "**Steps**\n1. Add the avatar field.\n2. Return it in the issue payload.",
    "**Verify**\n- `pnpm test` → the API tests pass",
    "**Out of scope**\nThe board UI.",
    "**Why**\nPeople tell agents apart.\nAt a glance.",
    "**Spec links**\n- MET-40",
    "**Size**: S",
  ]) {
    assert.ok(backend.description.includes(text), text);
  }
  assert.doesNotMatch(backend.description, /\*\*Brief\*\*/);
  assert.doesNotMatch(
    backend.description,
    /Config has avatar/,
    "the part lists only the parent items it covers",
  );
  const order = [
    "**Goal**",
    "**Done when**",
    "**Files**",
    "**Steps**",
    "**Verify**",
    "**QA**",
    "**Out of scope**",
    "**Why**",
    "**Spec links**",
    "**Size**",
  ].map((section) => backend.description.indexOf(section));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    backend.description,
  );

  assert.ok(qa.description.startsWith("harnessd part: qa\n"));
  assert.ok(qa.description.includes("Blocked by MET-51, MET-52."));
  assert.ok(qa.description.includes("- [ ] Avatars show (verified)"));
  assert.ok(
    qa.description.indexOf("- [ ] Avatars show") <
      qa.description.indexOf("- [ ] Config has avatar"),
  );
  assert.ok(qa.description.includes("**Size**: M"));

  assert.equal(
    formatSplitComment(result, "The UI needs the API first.", undefined, { plan }),
    "**Coordinator split**: 3 sub-issues.\n\n" +
      "- MET-51 backend (S): Serve the avatar field from the API.\n" +
      "  Files: packages/daemon/src/api.ts\n" +
      "  Scope: review: yes, QA: repo — Daemon code: review and repo QA.\n" +
      "- MET-52 frontend (M): Render the avatar on each agent card.\n" +
      "  Files: packages/ui/src/board.tsx\n" +
      "  Scope: review: yes, QA: repo — UI part: review and repo QA.\n" +
      "- MET-53 qa (M): blocked by MET-51, MET-52\n" +
      "\nReason: The UI needs the API first.\n",
  );
});

test("a one-part split note lists its goal and files and ends with the reason (MET-162)", () => {
  const one = child("MET-51", formatPartDescription(parent, plan[0] as PlanPart, "backend"));
  const note = formatSplitComment(
    {
      parts: [one],
      scopes: [],
      qa: child("MET-53", `${partMarker("qa")}`, "QA"),
      qaParts: [one],
      created: [],
      related: 0,
    },
    "One area fits one part.",
  );
  assert.ok(
    note.includes(
      "- MET-51 backend (S): Serve the avatar field from the API.\n  Files: packages/daemon/src/api.ts",
    ),
    note,
  );
  assert.ok(note.endsWith("\nReason: One area fits one part.\n"), note);
  assert.ok(!note.includes("Reason for more than one part"), note);
});

test("the split note warns once that the repo runs no live app (MET-180)", () => {
  const one = child("MET-51", formatPartDescription(parent, plan[0] as PlanPart, "backend"));
  const result = {
    parts: [one],
    scopes: [],
    qa: child("MET-53", partMarker("qa"), "QA"),
    qaParts: [one],
    created: [],
    related: 0,
  };
  const first = noLiveQaWarning({}, undefined, "2026-11-24T10:00:00.000Z");
  assert.deepEqual(first, {
    line: NO_LIVE_QA_NOTE,
    warnedAt: "2026-11-24T10:00:00.000Z",
  });
  const note = formatSplitComment(result, "One area fits one part.", first?.line);
  assert.ok(note.includes(`${NO_LIVE_QA_NOTE}\nReason: One area fits one part.\n`), note);

  // The warning is once per repo: the recorded time, or a set kind, drops it.
  assert.equal(noLiveQaWarning({}, first?.warnedAt, "2026-11-24T11:00:00.000Z"), undefined);
  assert.equal(noLiveQaWarning({ kind: "web" }, undefined, "2026-11-24T11:00:00.000Z"), undefined);
  assert.ok(
    !formatSplitComment(result, "One area fits one part.").includes(NO_LIVE_QA_NOTE),
    "a note without the warning leaves it out",
  );
});

test("parts that share a file are chained, and the backend part blocks the frontend part (MET-161)", async () => {
  const shared = "docs/LOOP.md";
  const parts: PlanPart[] = [
    { ...(plan[0] as PlanPart), files: ["packages/daemon/src/api.ts", shared] },
    { ...(plan[1] as PlanPart), files: ["packages/ui/app/src/board.tsx", shared] },
  ];
  const { linear, relations } = fakeLinear();
  const result = await splitIssue(parent, parts, linear);

  assert.deepEqual(
    relations,
    [
      ["id-MET-51", "id-MET-53"],
      ["id-MET-52", "id-MET-53"],
      ["id-MET-51", "id-MET-52"],
    ],
    "the backend part blocks the frontend part that lists the same file",
  );
  assert.deepEqual(
    result.parts.map((part) => part.key),
    ["MET-51", "MET-52"],
    "the backend part comes first",
  );
});

test("a part with no parsed parent item says 'as written'", () => {
  const body = formatPartDescription({ ...parent, doneWhen: [] }, plan[0] as PlanPart, "backend");
  assert.match(body, /\*\*Done when\*\*\n- \[ \] Matches MET-40 as written/);
});

test("the part body carries its QA line right after the Verify section", () => {
  const backend = plan[0] as PlanPart;
  const expected =
    "**Verify**\n- `pnpm test` → the API tests pass\n\n" +
    "**QA**: verify\n**Review**: yes\n**Level**: senior\n\n**Out of scope**\nThe board UI.";

  const tests = formatPartDescription(parent, { ...backend, qa: "verify" }, "backend");
  assert.ok(tests.includes(expected), tests);

  const agent = formatPartDescription(parent, { ...backend, qa: "repo" }, "backend");
  assert.ok(agent.includes("**QA**: repo"), agent);

  // A part from a plan before the field existed, or from a hand-made plan, gets agent QA.
  const missing = formatPartDescription(parent, backend, "backend");
  assert.ok(missing.includes("**QA**: repo"), missing);

  for (const body of [tests, agent, missing]) {
    assert.ok(body.indexOf("**Verify**") < body.indexOf("**QA**"), body);
    assert.ok(body.indexOf("**QA**") < body.indexOf("**Out of scope**"), body);
  }
});

test("splitIssue reuses children by marker and only adds what is missing", async () => {
  const backend = child("MET-41", `${partMarker("backend")}\n**Size**: S`);
  const qa = child("MET-42", `${partMarker("qa")}\n**Size**: M`, "QA", ["MET-41"]);
  const { linear, creates, relations } = fakeLinear([backend, qa]);

  const result = await splitIssue(parent, plan, linear);
  assert.deepEqual(result.created, ["MET-51"]);
  assert.deepEqual(
    creates.map((c) => c.title),
    ["Show avatars"],
  );
  assert.deepEqual(
    relations,
    [
      ["id-MET-51", "id-MET-42"],
      ["id-MET-41", "id-MET-51"],
    ],
    "MET-41 already blocks QA; the new part is serial after it",
  );
  assert.equal(result.qa?.key, "MET-42");

  const again = fakeLinear([backend, qa, child("MET-51", `${partMarker("frontend")}`, "x", [])]);
  const second = await splitIssue(parent, [], again.linear);
  assert.deepEqual(second.created, []);
  assert.deepEqual(
    second.parts.map((p) => p.key),
    ["MET-41", "MET-51"],
  );
  assert.deepEqual(again.relations, [
    ["id-MET-51", "id-MET-42"],
    ["id-MET-41", "id-MET-51"],
  ]);
});

test("splitIssue never reuses a canceled or done child, even when it is in the reuse set (MET-216)", async () => {
  const canceled = { ...child("MET-41", partMarker("backend")), state: "Canceled" };
  const done = { ...child("MET-42", partMarker("frontend")), state: "Done" };
  const { linear, creates, relations } = fakeLinear([canceled, done]);

  const result = await splitIssue(parent, plan, linear, [canceled, done]);

  assert.deepEqual(
    creates.map((c) => c.title),
    ["Serve avatars", "Show avatars", "QA: Agents show avatars"],
    "a closed child is not reused",
  );
  assert.deepEqual(
    result.parts.map((part) => part.key),
    ["MET-51", "MET-52"],
  );
  assert.equal(result.qa?.key, "MET-53");
  assert.ok(
    result.parts.every((part) => part.id !== canceled.id && part.id !== done.id),
    "the closed children stay out of the split",
  );
  assert.deepEqual(
    relations,
    [
      ["id-MET-51", "id-MET-53"],
      ["id-MET-52", "id-MET-53"],
      ["id-MET-51", "id-MET-52"],
    ],
    "only the new parts block the new QA and each other",
  );
});

test("splitIssue does not reuse an old QA child outside the reuse set; it creates a new one (MET-216)", async () => {
  const oldQa = child("MET-42", partMarker("qa"), "QA", ["MET-41"]);
  const late = child("MET-41", partMarker("backend"));
  const { linear, creates } = fakeLinear([oldQa, late]);

  // The no-record path passes only this tick's planned children, so an old QA is not in it.
  const result = await splitIssue(parent, plan, linear, [late]);

  assert.deepEqual(
    creates.map((c) => c.title),
    ["Show avatars", "QA: Agents show avatars"],
    "only the missing part and the new QA are created",
  );
  assert.deepEqual(
    result.parts.map((part) => part.key),
    ["MET-41", "MET-51"],
    "the planned child in the reuse set is kept",
  );
  assert.equal(result.qa?.key, "MET-52", "a new QA sub-issue is created");
  assert.notEqual(result.qa?.id, oldQa.id, "the old QA child is left alone");
});

test("a part body lists its decision IDs and the grill calls it follows (D-044)", async () => {
  const calls = [
    { question: "Where?", answer: "daemon", basis: "SPEC" },
    { question: "How?", answer: "one part", basis: "D-040" },
  ];
  const parts: PlanPart[] = [
    {
      ...(plan[0] as PlanPart),
      decisions: [{ id: "D-014", line: "Sets the part sizes." }],
      calls: [1, "How?"],
    },
  ];
  const { linear, creates } = fakeLinear();
  await splitIssue(parent, parts, linear, undefined, calls);
  const body = creates[0]?.description ?? "";
  assert.ok(
    body.includes(
      "**Out of scope**\nThe board UI.\n\n**Decisions**\n- D-014: Sets the part sizes.\n\n" +
        "**Grill calls**\n- Where? → daemon\n- How? → one part\n\n**Why**\nPeople tell agents apart.",
    ),
    body,
  );
  assert.ok(body.indexOf("**Decisions**") < body.indexOf("**Why**"));
  assert.ok(body.indexOf("**Grill calls**") < body.indexOf("**Why**"));
});

test("splitIssue refuses an empty plan when nothing exists yet", async () => {
  await assert.rejects(splitIssue(parent, [], fakeLinear().linear), /nothing to split/);
});

test("the part body stores its owner gate before Out of scope", () => {
  const part = plan[0] as PlanPart;
  const body = formatPartDescription(
    parent,
    {
      ...part,
      ownerGate: {
        question: "Which mark?",
        trigger: "taste_no_precedent",
        options: ["Round", "Square"],
        recommendation: "Round",
      },
    },
    "backend",
  );
  assert.match(
    body,
    /\*\*Owner gate\*\*[\s\S]+Which mark\?[\s\S]+taste_no_precedent[\s\S]+Round[\s\S]+Square[\s\S]+Round[\s\S]+\*\*Out of scope\*\*/,
  );
  assert.doesNotMatch(formatPartDescription(parent, part, "backend"), /\*\*Owner gate\*\*/);
});

// --- review and QA scope per part (D-084) -----------------------------------------------

const scoped = (fields: Partial<PlanPart>[]): PlanPart[] =>
  fields.map((f, i) => ({ ...(plan[i % 2] as PlanPart), ...f }));

test("the part body carries Review and QA lines after Verify and before Out of scope", () => {
  const backend = plan[0] as PlanPart;
  const body = formatPartDescription(parent, { ...backend, qa: "none", review: "no" }, "backend");
  assert.ok(
    body.includes(
      "**Verify**\n- `pnpm test` → the API tests pass\n\n**QA**: none\n**Review**: no\n**Level**: senior\n\n**Out of scope**",
    ),
    body,
  );
  const defaults = formatPartDescription(parent, backend, "backend");
  assert.ok(defaults.includes("**QA**: repo\n**Review**: yes\n**Level**: senior"), defaults);
});

test("the part body writes its level and the reader defaults a missing line to senior (MET-1073)", () => {
  const backend = plan[0] as PlanPart;
  const junior = formatPartDescription(parent, { ...backend, level: "junior" }, "backend");
  assert.ok(junior.includes("**Level**: junior\n"), junior);
  const senior = formatPartDescription(parent, { ...backend, level: "senior" }, "backend");
  assert.ok(senior.includes("**Level**: senior\n"), senior);
  assert.equal(readPartLevel("**Level**: junior"), "junior");
  assert.equal(readPartLevel("**Level**: senior"), "senior");
  assert.equal(readPartLevel("**Level**: junior\n**Level**: senior"), "junior");
  assert.equal(readPartLevel("no level line"), "senior");
  assert.equal(readPartLevel(junior), "junior");
});

test("split floors a junior part to senior on a protected path, logs one line, and never checks the plan (MET-1073)", async () => {
  const { linear, creates } = fakeLinear();
  const logs: string[] = [];
  const parts = scoped([
    {
      level: "junior",
      files: ["packages/daemon/src/a.ts", ".github/workflows/ci.yml"],
    },
    { level: "junior", files: ["packages/daemon/src/b.ts"] },
  ]);
  const result = await splitIssue(parent, parts, linear, undefined, [], {
    protectedPaths: [".github/workflows/**"],
    log: (line) => logs.push(line),
  });
  const firstKey = result.parts[0]?.key ?? "";
  assert.ok(creates[0]?.description.includes("**Level**: senior\n"), creates[0]?.description);
  assert.ok(creates[1]?.description.includes("**Level**: junior\n"), creates[1]?.description);
  assert.equal(readPartLevel(creates[0]?.description ?? ""), "senior");
  assert.equal(readPartLevel(creates[1]?.description ?? ""), "junior");
  assert.deepEqual(logs, [`${firstKey}: protected path .github/workflows/ci.yml, level senior`]);
  assert.deepEqual(
    checkPlan(parts, parent, undefined, [".github/workflows/**"]).filter((e) =>
      /level/i.test(e.text),
    ),
    [],
  );
});

test("the protected-path floor uses the part repo's own protected paths (MET-1073)", async () => {
  const { linear, creates } = fakeLinear();
  const logs: string[] = [];
  const parts = scoped([
    {
      level: "junior",
      repo: "api",
      files: ["protected/a.ts"],
      verify: [{ run: "pnpm test", expect: "passes" }],
    },
  ]);
  const result = await splitIssue(parent, parts, linear, undefined, [], {
    protectedPaths: ["docs/decisions/**"],
    protectedPathsFor: (repo) => (repo === "api" ? ["protected/**"] : []),
    log: (line) => logs.push(line),
  });
  assert.ok(creates[0]?.description.includes("**Level**: senior\n"), creates[0]?.description);
  assert.deepEqual(logs, [`${result.parts[0]?.key}: protected path protected/a.ts, level senior`]);
});

test("the split note shows each part's review and QA with its reason", async () => {
  const { linear } = fakeLinear();
  const parts = scoped([
    { qa: "verify", review: "yes", scopeReason: "Daemon code proved by its tests." },
    { qa: "repo", review: "yes", scopeReason: "UI needs the running app." },
  ]);
  const result = await splitIssue(parent, parts, linear);
  const note = formatSplitComment(result, "Two areas.", undefined, { plan: parts });
  assert.ok(
    note.includes("  Scope: review: yes, QA: verify — Daemon code proved by its tests.\n"),
    note,
  );
  assert.ok(note.includes("  Scope: review: yes, QA: repo — UI needs the running app.\n"), note);
  assert.ok(note.endsWith("Reason: Two areas.\n"), note);
});

test("a project part writes '**QA**: project' and the note shows its reason (D-097)", async () => {
  const { linear, creates } = fakeLinear();
  const parts = scoped([
    { qa: "project", review: "yes", scopeReason: "The API and the app must run together." },
    {
      qa: "repo",
      review: "yes",
      scopeReason: "The UI needs its own running app.",
      role: "frontend",
      files: ["packages/ui/app/src/x.tsx"],
    },
  ]);
  const project = {
    repos: [
      { name: "app", qa: { kind: "web" } },
      { name: "api", qa: { kind: "api" } },
    ],
  };
  const result = await splitIssue(parent, parts, linear, undefined, [], { project });
  assert.ok(
    creates[0]?.description.includes("**QA**: project\n**Review**: yes\n"),
    creates[0]?.description,
  );
  assert.equal(result.scopes[0]?.qa, "project");
  const note = formatSplitComment(result, "Two apps.", undefined, { plan: parts });
  assert.ok(
    note.includes("  Scope: review: yes, QA: project — The API and the app must run together.\n"),
    note,
  );
});

test("a project scope that falls back to repo keeps no project reason in the note (D-097)", async () => {
  const { linear } = fakeLinear();
  const parts = scoped([
    { qa: "project", review: "yes", scopeReason: "The API and the app must run together." },
  ]);
  const one = { repos: [{ name: "app", qa: { kind: "web" } }] };
  const result = await splitIssue(
    { ...parent, labels: [...parent.labels, "qa:project"] },
    parts,
    linear,
    undefined,
    [],
    { project: one },
  );
  assert.equal(result.scopes[0]?.qa, "repo");
  assert.equal(result.scopes[0]?.qaLabel, "qa:project");
  const note = formatSplitComment(result, "One repo.", undefined, { plan: parts });
  assert.ok(
    note.includes("  Scope: review: yes, QA: repo (label qa:project; plan: project)\n"),
    note,
  );
  assert.doesNotMatch(note, /The API and the app must run together/);
});

test("a label override reads 'QA: verify (label qa:verify; plan: repo)' in the note", async () => {
  const { linear } = fakeLinear();
  const parts = scoped([
    { qa: "repo", review: "yes", scopeReason: "Why." },
    { qa: "repo", review: "yes", scopeReason: "Why." },
  ]);
  const result = await splitIssue(
    { ...parent, labels: [...parent.labels, "qa:verify", "review:no"] },
    parts,
    linear,
  );
  const note = formatSplitComment(result, "Two areas.", undefined, { plan: parts });
  assert.ok(
    note.includes(
      "review: no (label review:no; plan: yes), QA: verify (label qa:verify; plan: repo) — Why.",
    ),
    note,
  );
});

test("no QA sub-issue when every part has QA none, and the note says so", async () => {
  const { linear, creates } = fakeLinear();
  const parts = scoped([
    { qa: "none", review: "yes", scopeReason: "Docs." },
    { qa: "none", review: "yes", scopeReason: "Docs." },
  ]);
  const result = await splitIssue(parent, parts, linear);
  assert.equal(result.qa, undefined);
  assert.equal(creates.length, 2, "only the two parts are created");
  assert.ok(creates.every((c) => !c.title.startsWith("QA:")));
  assert.deepEqual(result.qaParts, []);
  const note = formatSplitComment(result, "r", undefined, { plan: parts });
  assert.ok(note.includes("- QA: none for every part, no QA sub-issue\n"), note);
  assert.ok(note.startsWith("**Coordinator split**: 2 sub-issues."), note);
});

test("the QA sub-issue is blocked by and lists only the parts that have QA", async () => {
  const { linear, creates, relations } = fakeLinear();
  const parts = scoped([
    { qa: "none", review: "yes", scopeReason: "Why." },
    { qa: "repo", review: "yes", scopeReason: "Why." },
  ]);
  const result = await splitIssue(parent, parts, linear);
  assert.ok(result.qa);
  assert.deepEqual(
    result.qaParts.map((p) => p.key),
    ["MET-52"],
  );
  const qaBody = creates.at(-1)?.description ?? "";
  assert.ok(qaBody.includes("Blocked by MET-52."), qaBody);
  assert.ok(!qaBody.includes("MET-51"), qaBody);
  const toQa = relations.filter(([, blocked]) => blocked === result.qa?.id);
  assert.deepEqual(toQa, [["id-MET-52", "id-MET-53"]]);
});

test("a qa:none label on the parent creates no QA sub-issue", async () => {
  const { linear, creates } = fakeLinear();
  const parts = scoped([
    { qa: "repo", review: "yes", scopeReason: "Why." },
    { qa: "verify", review: "yes", scopeReason: "Why." },
  ]);
  const result = await splitIssue(
    { ...parent, labels: [...parent.labels, "QA:None "] },
    parts,
    linear,
  );
  assert.equal(result.qa, undefined);
  assert.equal(creates.length, 2);
});

test("formatPartDescription writes Signatures, Tests first and Do not touch in place (D-109)", () => {
  const part: PlanPart = {
    ...(plan[0] as PlanPart),
    signatures: ["export function avatar(id: string): string in src/api.ts"],
    tests: ["src/api.test.ts: avatar: returns the field"],
    doNotTouch: ["src/other.ts"],
  };
  const body = formatPartDescription(parent, part, "backend");
  const order = [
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
    const at = body.indexOf(heading);
    assert.ok(at > last, heading);
    last = at;
  }
  assert.match(body, /\*\*Signatures\*\*\n- export function avatar/);
  assert.match(body, /\*\*Tests first\*\*\n1\. src\/api\.test\.ts/);
  assert.match(body, /\*\*Do not touch\*\*\n- src\/other\.ts/);
  const old = formatPartDescription(parent, plan[0] as PlanPart, "backend");
  assert.doesNotMatch(old, /\*\*Signatures\*\*/);
  assert.doesNotMatch(old, /\*\*Tests first\*\*/);
  assert.doesNotMatch(old, /\*\*Do not touch\*\*/);
});

test("formatSelfDescription writes the brief above the issue as filed", () => {
  const part: PlanPart = {
    ...(plan[0] as PlanPart),
    signatures: ["export function avatar(id: string): string in src/api.ts"],
    tests: ["src/api.test.ts: avatar: returns the field"],
    doNotTouch: ["src/other.ts"],
  };
  const out = formatSelfDescription({
    issue: parent,
    part,
    doneWhen: ["Avatars show"],
  });
  assert.equal(out.split("\n")[0], "harnessd part: backend");
  assert.ok(out.includes(SELF_PLAN_LINE));
  assert.deepEqual(readPartMarker(out)?.role, "backend");
  assert.equal(readPartLevel(out), "senior");
  assert.deepEqual(
    parseDoneWhen(out).map((item) => item.text),
    ["Avatars show"],
  );
  assert.equal(parseSize(out), "S");
  assert.deepEqual(briefFiles(out), part.files);
  assert.equal(out.split(ISSUE_AS_FILED)[1]?.trim(), originalDescription(parent.description));
  assert.ok(out.endsWith("\n"));
});

test("formatSelfDescription on its own output keeps one brief block", () => {
  const first = formatSelfDescription({
    issue: parent,
    part: plan[0] as PlanPart,
    doneWhen: ["Avatars show"],
  });
  const issue = { ...parent, description: first };
  const second = formatSelfDescription({
    issue,
    part: { ...(plan[0] as PlanPart), goal: "Change it." },
    doneWhen: ["Avatars show"],
  });
  assert.equal(originalDescription(second), originalDescription(parent.description));
});

test("formatSelfDescription narrows the original Done when only when asked", () => {
  const wide: Issue = {
    ...parent,
    description:
      "## Why\nPeople tell agents apart.\n\n**Done when**\n- [ ] A\n- [ ] B\n- [ ] C\n\n**Size**: M",
  };
  const narrow = formatSelfDescription({
    issue: wide,
    part: plan[0] as PlanPart,
    doneWhen: ["A"],
    narrow: true,
  });
  assert.deepEqual(
    parseDoneWhen(originalDescription(narrow)).map((item) => item.text),
    ["A"],
  );
  const full = formatSelfDescription({
    issue: wide,
    part: plan[0] as PlanPart,
    doneWhen: ["A"],
    narrow: false,
  });
  assert.deepEqual(
    parseDoneWhen(originalDescription(full)).map((item) => item.text),
    ["A", "B", "C"],
  );
});

test("isSelfDescription and isEpic", () => {
  const self = formatSelfDescription({
    issue: parent,
    part: plan[0] as PlanPart,
    doneWhen: ["Avatars show"],
  });
  assert.equal(isSelfDescription(self), true);
  assert.equal(
    isSelfDescription(formatPartDescription(parent, plan[0] as PlanPart, "backend")),
    false,
  );
  assert.equal(isEpic([], undefined), false);
  assert.equal(
    isEpic([{ description: formatPartDescription(parent, plan[0] as PlanPart, "backend") }]),
    false,
  );
  assert.equal(isEpic([{ description: "**Why**\nx" }]), true);
  assert.equal(isEpic([{ description: self }]), true);
});

test("formatSiblingDescription writes a sibling issue with no part marker", () => {
  const part = plan[0] as PlanPart;
  const out = formatSiblingDescription(parent, part);
  assert.equal(readPartMarker(out), undefined);
  assert.ok(out.includes("Split from [MET-40]("));
  assert.deepEqual(
    parseDoneWhen(out).map((item) => item.text),
    ["Avatars show"],
  );
  assert.equal(parseSize(out), part.size);
});

test("selfPart applies a role label override and the protected path floor", async () => {
  const logs: string[] = [];
  const override = await selfPart({ ...parent, labels: ["role:frontend"] }, plan[0] as PlanPart, {
    roles: resolveRoles(),
    log: (line) => logs.push(line),
  });
  assert.equal(override.role, "frontend");
  assert.ok(
    logs.some((line) => line.includes("role label role:frontend overrides plan role backend")),
  );
  const logs2: string[] = [];
  const raised = await selfPart(
    parent,
    { ...(plan[0] as PlanPart), level: "junior", files: ["packages/daemon/src/auth.ts"] },
    {
      protectedPaths: ["**/auth.ts"],
      log: (line) => logs2.push(line),
    },
  );
  assert.equal(raised.level, "senior");
  assert.ok(logs2.some((line) => line.includes("protected path")));
});

test("formatSelfPlanComment writes the siblings line only when siblings exist", () => {
  const part = plan[0] as PlanPart;
  const scope = {
    review: "yes" as const,
    qa: "repo" as const,
    planReview: "yes" as const,
    planQa: "repo" as const,
    notes: [],
  };
  const withSiblings = formatSelfPlanComment({
    key: parent.key,
    part,
    scope,
    siblings: ["MET-9"],
    reason: "R",
  });
  assert.ok(withSiblings.includes("- Siblings in Backlog: MET-9"));
  assert.ok(withSiblings.endsWith("Reason: R\n"));
  const alone = formatSelfPlanComment({
    key: parent.key,
    part,
    scope,
    siblings: [],
    reason: "R",
  });
  assert.ok(!alone.includes("Siblings in Backlog"));
});
