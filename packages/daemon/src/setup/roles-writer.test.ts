import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "smol-toml";
import { applyRoles, RolesEditError } from "./roles-writer.ts";

test("applyRoles adds a role table and keeps every other line and comment", () => {
  const text = `# Top comment
[linear]
team_id = "MET"

# Keep this comment.
[agents.docs]
role = "frontend"
harness = "claude-code"
`;
  const next = applyRoles(text, {
    set: {
      docs: {
        kind: "builder",
        skills: ["tdd", "domain-modeling"],
        instructions: 'Write in STE.\n\nQuote "sources" and \\ paths.',
        areas: ["docs/**", "README.md"],
      },
    },
    remove: [],
  });
  assert.match(
    next,
    /^# Top comment\n\[linear\]\nteam_id = "MET"\n\n# Keep this comment\.\n\[agents\.docs\]/,
  );
  assert.match(
    next,
    /\[roles\.docs\]\nkind = "builder"\nskills = \["tdd", "domain-modeling"\]\ninstructions = """\n/,
  );
  const parsed = parse(next) as {
    roles: { docs: { kind: string; skills: string[]; instructions: string; areas: string[] } };
  };
  assert.deepEqual(
    { ...parsed.roles.docs },
    {
      kind: "builder",
      skills: ["tdd", "domain-modeling"],
      instructions: 'Write in STE.\n\nQuote "sources" and \\ paths.',
      areas: ["docs/**", "README.md"],
    },
  );
});

test("applyRoles updates fields in place and removes omitted optional keys", () => {
  const text = `[roles.docs]
# Which kind.
kind = "builder" # inline note
skills = ["tdd"]
instructions = """
Old.
"""
areas = ["docs/**"]

[agents.docs]
role = "docs"
harness = "claude-code"
`;
  const next = applyRoles(text, {
    set: { docs: { kind: "qa" } },
    remove: [],
  });
  const parsed = parse(next) as { roles: { docs: Record<string, unknown> } };
  assert.deepEqual({ ...parsed.roles.docs }, { kind: "qa" });
  assert.match(next, /# Which kind\.\nkind = "qa" # inline note/);
  assert.match(next, /\[agents\.docs\]\nrole = "docs"\nharness = "claude-code"\n$/);
});

test("applyRoles removes a role table with its comment, and keeps other tables", () => {
  const text = `[linear]
team_id = "MET"

# Docs writer.
[roles.docs]
kind = "builder"

[roles.guide]
kind = "advisor"

[agents.docs]
role = "docs"
harness = "claude-code"
`;
  const next = applyRoles(text, { set: {}, remove: ["docs"] });
  assert.doesNotMatch(next, /roles\.docs|Docs writer/);
  const parsed = parse(next) as {
    roles: Record<string, unknown>;
    agents: { docs: { role: string } };
  };
  assert.deepEqual(Object.keys(parsed.roles), ["guide"]);
  assert.equal(parsed.agents.docs.role, "docs");
  assert.match(next, /\[linear\]\nteam_id = "MET"\n\n\[roles\.guide\]/);
});

test("applyRoles removes the last role table cleanly", () => {
  const next = applyRoles(`[roles.docs]\nkind = "builder"\n`, {
    set: {},
    remove: ["docs"],
  });
  assert.equal(next, "");
});

test("applyRoles refuses role forms it does not rewrite", () => {
  for (const text of [
    `roles = { docs = { kind = "builder" } }\n`,
    `roles.docs.kind = "builder"\n`,
    `[roles]\ndocs = { kind = "builder" }\n`,
    `[roles.docs.sub]\nkind = "builder"\n`,
  ]) {
    assert.throws(
      () => applyRoles(text, { set: {}, remove: [] }),
      (error: unknown) => error instanceof RolesEditError,
      text,
    );
  }
});
