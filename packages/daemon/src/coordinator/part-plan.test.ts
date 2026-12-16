import assert from "node:assert/strict";
import { test } from "node:test";
import type { Call, Issue, LinkedIssue } from "@harnessd/shared";
import {
  BLOCKED_MARKER,
  blockedReason,
  formatPlanMarkdown,
  MAX_REPLANS,
  PLAN_FILE,
  PLAN_WRONG_MARKER,
  partPlansAtSplit,
  planWrongReason,
} from "./part-plan.ts";
import type { PlanPart } from "./plan.ts";

const parent: Issue = {
  id: "parent-1",
  key: "MET-40",
  title: "Agents show avatars",
  description:
    "**Why**\nPeople tell agents apart.\n\n**Done when**\n- [ ] Avatars show\n- [ ] Config has avatar\n\n**Size**: M",
  priority: 2,
  state: "Ready",
  labels: [],
  size: "M",
  doneWhen: [
    { text: "Avatars show", checked: false },
    { text: "Config has avatar", checked: false },
  ],
  url: "https://linear.test/MET-40",
  blockedBy: [],
};

const part: PlanPart = {
  role: "backend",
  title: "Serve avatars",
  size: "S",
  goal: "Serve the avatar field.",
  doneWhen: [2],
  files: ["src/api.ts"],
  signatures: ["export function avatar(id: string): string in src/api.ts"],
  steps: ["Add the field."],
  tests: ["src/api.test.ts: avatar: returns the field"],
  verify: [{ run: "pnpm test", expect: "passes" }],
  outOfScope: "The UI.",
  doNotTouch: ["src/other.ts"],
  calls: [1],
};

const calls: Call[] = [
  { question: "Where does it live?", answer: "In the API.", basis: "spec" },
  { question: "Another?", answer: "No.", basis: "code" },
];

function child(id: string, key: string, description: string): LinkedIssue {
  return {
    ...parent,
    id,
    key,
    description,
    parentId: parent.id,
    parentKey: parent.key,
    blockers: [],
  };
}

test("planWrongReason reads case and leading spaces, any line, and rejects an empty reason or other text (D-109)", () => {
  assert.equal(planWrongReason("plan wrong: the API does not exist"), "the API does not exist");
  assert.equal(planWrongReason("  PLAN WRONG:   nothing here  "), "nothing here");
  assert.equal(
    planWrongReason("I tried the build.\nplan wrong: the API does not exist"),
    "the API does not exist",
  );
  assert.equal(planWrongReason("plan wrong:"), undefined);
  assert.equal(planWrongReason("plan wrong:   "), undefined);
  assert.equal(planWrongReason("not plan wrong: x"), undefined);
  assert.equal(planWrongReason("I think the plan wrong: x"), undefined);
  assert.equal(planWrongReason(undefined), undefined);
  assert.equal(PLAN_WRONG_MARKER, "plan wrong:");
  assert.equal(MAX_REPLANS, 2);
  assert.equal(PLAN_FILE, ".harnessd/plan.md");
});

test("blockedReason reads the blocked marker at the start of any line, and both parsers keep their own marker (D-109)", () => {
  assert.equal(blockedReason("blocked: install fails"), "install fails");
  assert.equal(
    blockedReason("Some text\n  BLOCKED:   a test fails on main  "),
    "a test fails on main",
  );
  assert.equal(blockedReason("blocked:"), undefined);
  assert.equal(blockedReason("blocked:   "), undefined);
  assert.equal(blockedReason("this is blocked: nope"), undefined);
  assert.equal(blockedReason("I think blocked: x"), undefined);
  assert.equal(blockedReason(undefined), undefined);
  assert.equal(BLOCKED_MARKER, "blocked:");
  const both = "blocked: no network\nplan wrong: the API moved";
  assert.equal(planWrongReason(both), "the API moved");
  assert.equal(blockedReason(both), "no network");
});

test("partPlansAtSplit stores each part with its index, doneWhen text, role override and level (D-109)", () => {
  const parts = [
    child("p-a", "MET-41", "harnessd part: backend\n**Level**: junior\n**Size**: S"),
    child("p-b", "MET-42", "harnessd part: frontend\n**Size**: S"),
  ];
  const records = partPlansAtSplit({
    parent,
    plan: [part, { ...part, role: "frontend", files: ["src/ui.tsx"], doneWhen: [1] }],
    parts,
    calls,
    at: "2026-12-16T10:00:00.000Z",
    roleOverride: "frontend",
  });
  assert.deepEqual(Object.keys(records), ["p-a", "p-b"]);
  const first = records["p-a"];
  assert.equal(first?.parentId, "parent-1");
  assert.equal(first?.parentKey, "MET-40");
  assert.equal(first?.key, "MET-41");
  assert.equal(first?.index, 0);
  assert.equal(first?.plan.role, "frontend");
  assert.equal(first?.plan.level, "junior");
  assert.deepEqual(first?.doneWhen, ["Config has avatar"]);
  assert.deepEqual(first?.calls, [calls[0]]);
  assert.equal(first?.version, 1);
  assert.equal(first?.at, "2026-12-16T10:00:00.000Z");
  assert.equal(records["p-b"]?.index, 1);
  assert.equal(records["p-b"]?.plan.level, "senior");
});

test("formatPlanMarkdown writes every section, (none) for empty lists, and the D-109 rules (D-109)", () => {
  const records = partPlansAtSplit({
    parent,
    plan: [{ ...part, decisions: [{ id: "D-044", line: "Read only the brief." }] }],
    parts: [child("p-a", "MET-41", "harnessd part: backend\n**Level**: junior\n**Size**: S")],
    calls,
    at: "2026-12-16T10:00:00.000Z",
  });
  const text = formatPlanMarkdown(records["p-a"] as NonNullable<(typeof records)[string]>);
  assert.ok(text.endsWith("\n"));
  assert.match(
    text,
    /^# Build plan: MET-41 \(plan v1\)\nPart of MET-40\. Role: backend\. Level: junior\. Size: S\./,
  );
  for (const heading of [
    "## Goal",
    "## Done when",
    "## Files",
    "## Signatures",
    "## Steps",
    "## Tests first",
    "## Verify",
    "## Out of scope",
    "## Do not touch",
    "## Decisions",
    "## Rules (D-109)",
  ]) {
    assert.ok(text.includes(heading), heading);
  }
  assert.match(text, /- \[ \] Config has avatar/);
  assert.match(text, /- `pnpm test` → passes/);
  assert.match(text, /- D-044: Read only the brief\./);
  assert.match(text, /- Follow the plan exactly\./);
  assert.match(text, /plan wrong: <what is wrong/);
  const empty = partPlansAtSplit({
    parent,
    plan: [{ ...part, signatures: [], tests: [], doNotTouch: [] }],
    parts: [child("p-a", "MET-41", "harnessd part: backend\n**Size**: S")],
    calls: [],
    at: "2026-12-16T10:00:00.000Z",
  });
  const minimal = formatPlanMarkdown(empty["p-a"] as NonNullable<(typeof empty)[string]>);
  assert.equal((minimal.match(/\(none\)/g) ?? []).length, 3);
  assert.doesNotMatch(minimal, /## Decisions/);
});
