import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRoles } from "@harnessd/shared";
import {
  effectiveScope,
  isDocsOnlyChange,
  isNoCodePart,
  readPartFiles,
  readPartQa,
  readPartReview,
  readRoleLabel,
  readScopeLabels,
  roleLabelErrorText,
} from "./scope-labels.ts";

const PROTECTED = ["docs/decisions/**", ".github/workflows/**"];

function body(lines: { qa?: string; review?: string; files?: string[]; role?: string }): string {
  return [
    "harnessd part: backend",
    `Part of [MET-1](https://x): T. Role: ${lines.role ?? "backend"}.`,
    "",
    "**Files**",
    ...(lines.files ?? ["packages/daemon/src/a.ts"]).map((f) => `- ${f}`),
    "",
    "**Verify**",
    "- `pnpm test` → passes",
    "",
    ...(lines.qa === undefined ? [] : [`**QA**: ${lines.qa}`]),
    ...(lines.review === undefined ? [] : [`**Review**: ${lines.review}`]),
    "",
    "**Out of scope**",
    "Nothing.",
  ].join("\n");
}

test("each of the six labels is read, ignoring case and whitespace", () => {
  assert.deepEqual(readScopeLabels(["review:yes"]), { review: "yes", conflicts: [] });
  assert.deepEqual(readScopeLabels([" Review:No "]), { review: "no", conflicts: [] });
  assert.deepEqual(readScopeLabels(["qa:none"]), { qa: "none", conflicts: [] });
  assert.deepEqual(readScopeLabels(["QA:Verify"]), { qa: "verify", conflicts: [] });
  assert.deepEqual(readScopeLabels(["  qa:repo\t"]), { qa: "repo", conflicts: [] });
  assert.deepEqual(readScopeLabels(["qa:project"]), { qa: "project", conflicts: [] });
  assert.deepEqual(readScopeLabels(["ui", "p1", "qa: repo", "review"]), { conflicts: [] });
});

test("two labels of one group that disagree cancel; the same label twice does not", () => {
  assert.deepEqual(readScopeLabels(["qa:none", "qa:repo"]), { conflicts: ["qa"] });
  assert.deepEqual(readScopeLabels(["review:yes", "review:no"]), { conflicts: ["review"] });
  assert.deepEqual(readScopeLabels(["qa:none", "QA:NONE"]), { qa: "none", conflicts: [] });
  assert.deepEqual(readScopeLabels(["qa:none", "qa:repo", "review:no"]), {
    review: "no",
    conflicts: ["qa"],
  });
});

test("the body readers map tests and agent, and default a missing line", () => {
  assert.equal(readPartQa("**QA**: none"), "none");
  assert.equal(readPartQa("**QA**: verify"), "verify");
  assert.equal(readPartQa("**QA**: repo"), "repo");
  assert.equal(readPartQa("**QA**: project"), "project");
  assert.equal(readPartQa("**QA**: tests"), "verify");
  assert.equal(readPartQa("**QA**: agent"), "repo");
  assert.equal(readPartQa("no line"), "repo");
  assert.equal(readPartReview("**Review**: no"), "no");
  assert.equal(readPartReview("**Review**: yes"), "yes");
  assert.equal(readPartReview("no line"), "yes");
  assert.deepEqual(readPartFiles(body({ files: ["a.md", "`b.ts`"] })), ["a.md", "b.ts"]);
});

test("isNoCodePart: only .md and .mdx files that match no protected path", () => {
  assert.equal(isNoCodePart(["docs/a.md", "docs/b.mdx"], PROTECTED), true);
  assert.equal(isNoCodePart(["docs/a.md", "src/a.ts"], PROTECTED), false);
  assert.equal(isNoCodePart(["docs/decisions/D-1.md"], PROTECTED), false);
  assert.equal(isNoCodePart([], PROTECTED), false);
});

test("with no label the plan's choice stands", () => {
  const scope = effectiveScope({
    body: body({ qa: "verify", review: "no", files: ["docs/a.md"] }),
    labels: [],
    protectedPaths: PROTECTED,
  });
  assert.equal(scope.qa, "verify");
  assert.equal(scope.review, "no");
  assert.deepEqual(scope.notes, []);
});

test("each label wins over the plan", () => {
  const input = (labels: string[]) =>
    effectiveScope({
      body: body({ qa: "repo", review: "yes" }),
      labels,
      protectedPaths: PROTECTED,
    });
  assert.equal(input(["qa:none"]).qa, "none");
  assert.equal(input(["qa:verify"]).qa, "verify");
  assert.equal(input(["qa:verify"]).qaLabel, "qa:verify");
  assert.equal(input(["qa:verify"]).planQa, "repo");
  assert.equal(input(["review:no"]).review, "no");
  assert.equal(input(["review:no"]).planReview, "yes");
  assert.equal(
    effectiveScope({
      body: body({ qa: "none", review: "no" }),
      labels: ["review:yes", "qa:repo"],
      protectedPaths: PROTECTED,
    }).review,
    "yes",
  );
});

test("qa:project wins over the plan when the Project has two live repos (D-097)", () => {
  const project = {
    repos: [
      { name: "app", qa: { kind: "web" } },
      { name: "api", qa: { kind: "api" } },
    ],
  };
  const scope = effectiveScope({
    body: body({ qa: "repo" }),
    labels: ["qa:project"],
    protectedPaths: PROTECTED,
    project,
  });
  assert.equal(scope.qa, "project");
  assert.equal(scope.qaLabel, "qa:project");
  assert.equal(scope.planQa, "repo");
  assert.deepEqual(scope.notes, []);

  const fromPlan = effectiveScope({
    body: body({ qa: "project" }),
    labels: [],
    protectedPaths: PROTECTED,
    project,
  });
  assert.equal(fromPlan.qa, "project");
});

test("qa:project falls back to repo with one note where project is not valid (D-097)", () => {
  const one = { repos: [{ name: "app", qa: { kind: "web" } }] };
  const labelled = effectiveScope({
    body: body({ qa: "repo" }),
    labels: ["qa:project"],
    protectedPaths: PROTECTED,
    project: one,
  });
  assert.equal(labelled.qa, "repo");
  assert.equal(labelled.qaLabel, "qa:project");
  assert.deepEqual(labelled.notes, [
    "qa:project: project QA needs two Project repos with [qa] kind, using repo",
  ]);

  const planned = effectiveScope({
    body: body({ qa: "project" }),
    labels: [],
    protectedPaths: PROTECTED,
    project: one,
  });
  assert.equal(planned.qa, "repo");
  assert.deepEqual(planned.notes, [
    "plan: project QA needs two Project repos with [qa] kind, using repo",
  ]);

  // A missing Project is never enough to allow project.
  const missing = effectiveScope({
    body: body({ qa: "project" }),
    labels: [],
    protectedPaths: PROTECTED,
  });
  assert.equal(missing.qa, "repo");
  assert.deepEqual(missing.notes, [
    "plan: project QA needs two Project repos with [qa] kind, using repo",
  ]);

  // A conflicting qa label cancels the project label before the fallback runs.
  const cancelled = effectiveScope({
    body: body({ qa: "repo" }),
    labels: ["qa:project", "qa:none"],
    protectedPaths: PROTECTED,
    project: one,
  });
  assert.equal(cancelled.qa, "repo");
  assert.equal(cancelled.qaLabel, undefined);
  assert.deepEqual(cancelled.notes, ["conflicting qa labels, plan choice kept"]);
});

test("a conflicting pair keeps the plan choice and notes it", () => {
  const scope = effectiveScope({
    body: body({ qa: "repo" }),
    labels: ["qa:none", "qa:verify", "review:yes", "review:no"],
    protectedPaths: PROTECTED,
  });
  assert.equal(scope.qa, "repo");
  assert.equal(scope.review, "yes");
  assert.deepEqual(scope.notes, [
    "conflicting review labels, plan choice kept",
    "conflicting qa labels, plan choice kept",
  ]);
});

test("a label beats the qa_mode rule for a frontend part, with one note", () => {
  const scope = effectiveScope({
    body: body({ qa: "repo", role: "frontend", files: ["packages/ui/app/src/x.tsx"] }),
    labels: ["qa:verify"],
    protectedPaths: PROTECTED,
  });
  assert.equal(scope.qa, "verify");
  assert.deepEqual(scope.notes, ["label qa:verify overrides the frontend QA rule"]);
});

test("review:no beats the code floor but never the protected-path floor", () => {
  const code = effectiveScope({
    body: body({ review: "yes", files: ["packages/daemon/src/a.ts"] }),
    labels: ["review:no"],
    protectedPaths: PROTECTED,
  });
  assert.equal(code.review, "no");
  const guarded = effectiveScope({
    body: body({ review: "yes", files: ["docs/decisions/D-084-x.md"] }),
    labels: ["review:no"],
    protectedPaths: PROTECTED,
  });
  assert.equal(guarded.review, "yes");
  assert.deepEqual(guarded.notes, [
    "label review:no ignored: touches a protected path, review kept",
  ]);
  // A body that says review no on a protected path is held to the floor too.
  const body2 = effectiveScope({
    body: body({ review: "no", files: [".github/workflows/ci.yml"] }),
    labels: [],
    protectedPaths: PROTECTED,
  });
  assert.equal(body2.review, "yes");
});

test("isDocsOnlyChange: every changed file is markdown or under docs/ (D-102)", () => {
  assert.equal(isDocsOnlyChange(["README.md", "docs/guide.mdx", "docs/img/flow.svg"], []), true);
  assert.equal(isDocsOnlyChange(["docs/a.md", "src/x.ts"], []), false);
  assert.equal(isDocsOnlyChange([], []), false, "no known files is not docs-only");
  assert.equal(isDocsOnlyChange(["docs-old/x.ts"], []), false);
  assert.equal(isDocsOnlyChange(["docs/decisions/D-1.md"], PROTECTED), false, "protected floor");
});

test("a docs-only change skips the review unless review:yes is set (D-102)", () => {
  const plan = body({ review: "yes", files: ["docs/a.md"] });
  const docs = ["docs/a.md", "README.md"];
  const skipped = effectiveScope({
    body: plan,
    labels: [],
    protectedPaths: PROTECTED,
    changedFiles: docs,
  });
  assert.equal(skipped.review, "no");
  assert.deepEqual(skipped.notes, ["docs-only change, review skipped"]);
  const kept = effectiveScope({
    body: plan,
    labels: ["review:yes"],
    protectedPaths: PROTECTED,
    changedFiles: docs,
  });
  assert.equal(kept.review, "yes", "the review:yes label keeps the review");
  const code = effectiveScope({
    body: plan,
    labels: [],
    protectedPaths: PROTECTED,
    changedFiles: ["docs/a.md", "src/x.ts"],
  });
  assert.equal(code.review, "yes");
  const unknown = effectiveScope({ body: plan, labels: [], protectedPaths: PROTECTED });
  assert.equal(unknown.review, "yes", "no changed files known keeps the review");
});

test("role labels ignore case and surrounding whitespace, and read a configured builder role", () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  assert.deepEqual(readRoleLabel(["role:docs"], roles), {
    role: "docs",
    label: "role:docs",
    builders: ["backend", "frontend", "docs"],
  });
  assert.equal(readRoleLabel(["  ROLE:Docs  "], roles).role, "docs");
  assert.equal(readRoleLabel(["role:docs", "ROLE:DOCS"], roles).role, "docs");
  assert.equal(readRoleLabel(["ui", "p1"], roles).role, undefined);
  assert.deepEqual(readRoleLabel(["role:backend"]).builders, ["backend", "frontend"]);
});

test("unknown role, non-builder role and two different role labels are errors (D-101)", () => {
  const roles = resolveRoles({ roles: { docs: { kind: "builder", areas: ["docs/**"] } } });
  const unknown = readRoleLabel(["role:ghost"], roles);
  assert.equal(unknown.role, undefined);
  assert.equal(unknown.error?.kind, "unknown");
  assert.ok(unknown.error !== undefined);
  assert.match(roleLabelErrorText(unknown.error), /"role:ghost".*unknown role "ghost"/);

  const qa = readRoleLabel(["role:qa"], roles);
  assert.equal(qa.role, undefined);
  assert.equal(qa.error?.kind, "not_builder");
  assert.ok(qa.error !== undefined);
  assert.match(roleLabelErrorText(qa.error), /"role:qa".*kind qa, not builder/);

  const conflict = readRoleLabel(["role:docs", "ROLE:backend"], roles);
  assert.equal(conflict.role, undefined);
  assert.equal(conflict.error?.kind, "conflict");
  if (conflict.error?.kind === "conflict") {
    assert.deepEqual(conflict.error.roles, ["docs", "backend"]);
    assert.equal(conflict.error.labels.length, 2);
  }
  assert.ok(conflict.error !== undefined);
  assert.match(roleLabelErrorText(conflict.error), /"role:docs".*"ROLE:backend".*different roles/);
});

test("no review stage makes every part review no, keeping the protected floor and review:yes", () => {
  const noReview = {
    hasReview: false,
    reviewWhen: "scope" as const,
    hasQa: true,
    qaWhen: "scope" as const,
  };
  const plain = effectiveScope({
    body: body({ review: "yes", files: ["packages/daemon/src/a.ts"] }),
    labels: [],
    protectedPaths: PROTECTED,
    workflow: noReview,
  });
  assert.equal(plain.review, "no");
  assert.deepEqual(plain.notes, []);
  const protectedPart = effectiveScope({
    body: body({ review: "yes", files: ["docs/decisions/D-084-x.md"] }),
    labels: [],
    protectedPaths: PROTECTED,
    workflow: noReview,
  });
  assert.equal(protectedPart.review, "yes");
  assert.deepEqual(protectedPart.notes, ["touches a protected path, review kept"]);
  const labelled = effectiveScope({
    body: body({ review: "no", files: ["packages/daemon/src/a.ts"] }),
    labels: ["review:yes"],
    protectedPaths: PROTECTED,
    workflow: noReview,
  });
  assert.equal(labelled.review, "yes");
  assert.deepEqual(labelled.notes, ["review:yes label, review forced"]);
});

test("no qa stage makes every part QA none", () => {
  const noQa = {
    hasReview: true,
    reviewWhen: "scope" as const,
    hasQa: false,
    qaWhen: "scope" as const,
  };
  const scope = effectiveScope({
    body: body({ qa: "repo" }),
    labels: ["qa:repo"],
    protectedPaths: PROTECTED,
    workflow: noQa,
  });
  assert.equal(scope.qa, "none");
});

test("when always ignores the D-084 plan choice and labels that turn the stage off", () => {
  const always = {
    hasReview: true,
    reviewWhen: "always" as const,
    hasQa: true,
    qaWhen: "always" as const,
  };
  const off = effectiveScope({
    body: body({ review: "no", qa: "none" }),
    labels: ["review:no", "qa:none"],
    protectedPaths: PROTECTED,
    workflow: always,
  });
  assert.equal(off.review, "yes");
  assert.equal(off.qa, "repo");
  const kept = effectiveScope({
    body: body({ review: "no", qa: "none" }),
    labels: ["review:no"],
    protectedPaths: PROTECTED,
    workflow: { ...always, qaWhen: "scope" },
  });
  assert.equal(kept.review, "yes");
  assert.equal(kept.qa, "none", "a scope qa stage still follows the plan");
});
