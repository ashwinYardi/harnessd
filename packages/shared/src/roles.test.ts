import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BACKEND_ROLE_AREAS,
  FRONTEND_ROLE_AREAS,
  kindOf,
  listRoleNames,
  matchesRoleArea,
  PACK_SKILL_NAMES,
  PRESET_ROLE_NAMES,
  resolveRoles,
  roleAllowedSkills,
  roleHasUiArea,
  rolePresetLook,
  withheldSkillsFor,
} from "./index.ts";

test("the five presets have fixed kinds, planned areas and skill sets (D-101)", () => {
  const roles = resolveRoles();
  assert.deepEqual(Object.keys(roles), [...PRESET_ROLE_NAMES]);
  assert.equal(roles.coordinator?.kind, "coordinator");
  assert.equal(roles.backend?.kind, "builder");
  assert.equal(roles.frontend?.kind, "builder");
  assert.equal(roles.qa?.kind, "qa");
  assert.equal(roles.reviewer?.kind, "reviewer");
  for (const role of Object.values(roles)) {
    assert.equal(role.preset, true);
    assert.equal(role.source, "preset");
    assert.equal(role.instructions, "");
  }
  assert.deepEqual(roles.backend?.areas, [...BACKEND_ROLE_AREAS]);
  assert.deepEqual(roles.frontend?.areas, [...FRONTEND_ROLE_AREAS]);
  assert.deepEqual(roles.coordinator?.areas, []);
  assert.equal(roles.coordinator?.skills.includes("impeccable"), false);
  assert.equal(roles.coordinator?.skills.includes("code-review"), false);
  assert.equal(roles.coordinator?.skills.includes("implement"), true);
  assert.equal(roles.backend?.skills.includes("impeccable"), false);
  assert.equal(roles.backend?.skills.includes("code-review"), false);
  assert.equal(roles.backend?.skills.includes("tdd"), true);
  assert.equal(roles.frontend?.skills.includes("impeccable"), true);
  assert.equal(roles.frontend?.skills.includes("code-review"), false);
  assert.equal(roles.qa?.skills.includes("impeccable"), false);
  assert.deepEqual(roles.qa?.skills, roles.backend?.skills);
  assert.equal(roles.reviewer?.skills.includes("impeccable"), false);
  assert.equal(roles.reviewer?.skills.includes("code-review"), true);
  // Every skill is a pack skill, in pack order.
  for (const role of Object.values(roles)) {
    assert.deepEqual(
      role.skills,
      PACK_SKILL_NAMES.filter((name) => role.skills.includes(name)),
    );
  }
});

test("resolveRoles adds a role and overrides a preset field by field (D-101)", () => {
  const roles = resolveRoles(
    {
      roles: {
        docs: { kind: "builder", areas: ["docs/**"], instructions: "Write in STE." },
        frontend: {
          kind: "builder",
          instructions: "Use the design system.",
          areas: ["packages/ui/**"],
        },
        qa: { kind: "qa", skills: ["tdd"] },
      },
    },
    { docs: "project", frontend: "repo", qa: "global" },
  );
  assert.deepEqual(Object.keys(roles), [
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
    "docs",
  ]);
  const docs = roles.docs;
  assert.equal(docs?.preset, false);
  assert.equal(docs?.source, "project");
  assert.equal(docs?.kind, "builder");
  assert.deepEqual(docs?.areas, ["docs/**"]);
  assert.equal(docs?.instructions, "Write in STE.");
  // A new role with no skills gets the backend skill set.
  assert.deepEqual(docs?.skills, resolveRoles().backend?.skills);
  const front = roles.frontend;
  assert.equal(front?.preset, true);
  assert.equal(front?.source, "repo");
  assert.deepEqual(front?.areas, ["packages/ui/**"]);
  assert.equal(front?.instructions, "Use the design system.");
  assert.equal(front?.skills.includes("impeccable"), true);
  assert.deepEqual(roles.qa?.skills, ["tdd"]);
});

test("kindOf, listRoleNames and roleAllowedSkills answer for presets and custom roles", () => {
  const roles = resolveRoles({
    roles: { docs: { kind: "builder" }, guide: { kind: "advisor" }, review: { kind: "reviewer" } },
  });
  assert.equal(kindOf("backend", roles), "builder");
  assert.equal(kindOf("docs", roles), "builder");
  assert.equal(kindOf("guide", roles), "advisor");
  assert.equal(kindOf("review", roles), "reviewer");
  assert.equal(kindOf("ghost", roles), undefined);
  assert.equal(kindOf("qa"), "qa");
  assert.equal(kindOf(undefined), undefined);
  assert.deepEqual(listRoleNames(roles), [
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
    "docs",
    "guide",
    "review",
  ]);
  assert.deepEqual(roleAllowedSkills("frontend", roles), roles.frontend?.skills);
  assert.deepEqual(roleAllowedSkills("docs", roles), roles.backend?.skills);
  assert.deepEqual(roleAllowedSkills("ghost", roles), roles.backend?.skills);
  assert.deepEqual(roleAllowedSkills(undefined, roles), roles.backend?.skills);
});

test("role areas match UI and backend files, exclusions in order (D-071, D-101)", () => {
  assert.equal(matchesRoleArea("packages/ui/app/src/App.tsx", FRONTEND_ROLE_AREAS), true);
  assert.equal(matchesRoleArea("packages/ui/app/src/App.tsx", BACKEND_ROLE_AREAS), false);
  assert.equal(matchesRoleArea("packages/ui/README.md", FRONTEND_ROLE_AREAS), false);
  assert.equal(matchesRoleArea("packages/ui/README.md", BACKEND_ROLE_AREAS), true);
  assert.equal(matchesRoleArea("packages/ui/docs/guide.md", BACKEND_ROLE_AREAS), true);
  assert.equal(matchesRoleArea("packages/daemon/src/app.ts", BACKEND_ROLE_AREAS), true);
  assert.equal(matchesRoleArea("packages/daemon/src/app.ts", FRONTEND_ROLE_AREAS), false);
  assert.equal(matchesRoleArea("./docs/a.md", ["docs/**"]), true);
  assert.equal(matchesRoleArea("docs/a.md", ["**", "!docs/**", "docs/keep.md"]), false);
  assert.equal(matchesRoleArea("docs/keep.md", ["**", "!docs/**", "docs/keep.md"]), true);
  assert.equal(roleHasUiArea(resolveRoles().frontend), true);
  assert.equal(roleHasUiArea(resolveRoles().backend), false);
  assert.equal(roleHasUiArea({ areas: ["docs/**"] }), false);
  assert.equal(roleHasUiArea({ areas: ["packages/ui/**"] }), true);
  assert.equal(roleHasUiArea({ areas: ["packages/ui/app/src/views/**"] }), true);
  assert.equal(roleHasUiArea({ areas: ["packages/ui/app/src/views/Team.tsx"] }), true);
  assert.equal(roleHasUiArea({ areas: ["packages/ui/**/*.md"] }), false);
  assert.equal(roleHasUiArea({ areas: ["**", "!packages/ui/**"] }), false);
  assert.equal(roleHasUiArea(undefined), false);
});

test("withheldSkillsFor lists the pack skills a role leaves out in pack order", () => {
  const allowed = resolveRoles().frontend?.skills ?? [];
  assert.deepEqual(withheldSkillsFor(allowed), [
    "grilling",
    "research",
    "prototype",
    "grill-with-docs",
    "code-review",
  ]);
  assert.deepEqual(withheldSkillsFor([]), [...PACK_SKILL_NAMES]);
  assert.deepEqual(withheldSkillsFor([...PACK_SKILL_NAMES]), []);
});

test("a role that is not a preset wears its kind's preset look (D-079, D-101)", () => {
  assert.equal(rolePresetLook("frontend", "builder"), "frontend");
  assert.equal(rolePresetLook("docs", "builder"), "backend");
  assert.equal(rolePresetLook("lead", "coordinator"), "coordinator");
  assert.equal(rolePresetLook("auditor", "reviewer"), "reviewer");
  assert.equal(rolePresetLook("tester", "qa"), "qa");
  assert.equal(rolePresetLook("adviser", "advisor"), "reviewer");
  assert.equal(rolePresetLook("docs"), "backend");
  // An Object key is not a preset name.
  assert.equal(rolePresetLook("constructor", "qa"), "qa");
});
