import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHARACTERS, parseConfigFile } from "@harnessd/shared";
import { parse } from "smol-toml";
import { saveMissingCharacters } from "./characters.ts";
import { applyTokenBudget } from "./edit.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { loadConfig } from "./load.ts";
import { applyAgentBody, applyTeam, insertCharacters, TeamEditError } from "./team.ts";

const FILE = `# Workspace config for this repo.
[linear]
team_id = "MET" # the team key

# Backend runs on Codex for now.
[agents.backend]
role = "backend"
harness = "codex" # trial
model = "gpt-5"
instructions = """
role = "not a key"
"""

# Docs writer.
[agents.docs]
role = "frontend"
harness = "claude-code"

[slack]
summary_time = "21:00"
`;

test("applyTeam changes keys in place and keeps comments and other tables", () => {
  const out = applyTeam(FILE, {
    set: { backend: { role: "backend", harness: "claude-code", model: "opus" } },
    remove: [],
  });
  assert.match(out, /^# Workspace config for this repo\.$/m);
  assert.match(out, /team_id = "MET" # the team key/);
  assert.match(out, /# Backend runs on Codex for now\.\n\[agents\.backend\]/);
  assert.match(out, /^harness = "claude-code" # trial$/m);
  assert.match(out, /^model = "opus"$/m);
  assert.match(out, /^role = "not a key"$/m, "multi-line string body untouched");
  assert.match(out, /\[slack\]\nsummary_time = "21:00"/);
  assert.equal(out.match(/^role = "backend"$/gm)?.length, 1);
  parseConfigFile(parse(out), "config.toml");
});

test("applyTeam removes a model when it is cleared", () => {
  const out = applyTeam(FILE, {
    set: { backend: { role: "backend", harness: "codex" } },
    remove: [],
  });
  assert.doesNotMatch(out, /model = "gpt-5"/);
});

test("applyTeam writes an empty model key, so Harness default clears an inherited model (review R2)", () => {
  const out = applyTeam(FILE, {
    set: { backend: { role: "backend", harness: "codex", model: "" } },
    remove: [],
  });
  // The empty key replaces the inherited model: the merge reads it as the harness default.
  assert.match(out, /^model = ""$/m);
  assert.doesNotMatch(out, /model = "gpt-5"/);
  const parsed = parseConfigFile(parse(out), "config.toml");
  assert.equal(parsed.agents?.backend?.model, "");

  // A new table carries the explicit empty key too.
  const added = applyTeam("", {
    set: { qa: { role: "qa", harness: "codex", model: "" } },
    remove: [],
  });
  assert.equal(added, '[agents.qa]\nrole = "qa"\nharness = "codex"\nmodel = ""\n');
});

test("applyTeam removes a table with its leading comment and adds new tables after the last agent", () => {
  const out = applyTeam(FILE, {
    set: { reviewer: { role: "qa", harness: "claude-code", model: "sonnet" } },
    remove: ["docs"],
  });
  assert.doesNotMatch(out, /agents\.docs|Docs writer/);
  assert.match(
    out,
    /\[agents\.reviewer\]\nrole = "qa"\nharness = "claude-code"\nmodel = "sonnet"\n\n\[slack\]/,
  );
  const parsed = parseConfigFile(parse(out), "config.toml");
  assert.deepEqual(Object.keys(parsed.agents ?? {}), ["backend", "reviewer"]);
});

test("applyTeam writes a first agent table into a file without one, or into an empty file", () => {
  const out = applyTeam('[linear]\nteam_id = "MET"\n', {
    set: { qa: { role: "qa", harness: "codex" } },
    remove: [],
  });
  assert.equal(out, '[linear]\nteam_id = "MET"\n\n[agents.qa]\nrole = "qa"\nharness = "codex"\n');
  assert.equal(
    applyTeam("", { set: { qa: { role: "qa", harness: "codex" } }, remove: [] }),
    '[agents.qa]\nrole = "qa"\nharness = "codex"\n',
  );
});

test("applyTeam escapes values as TOML strings", () => {
  const out = applyTeam("", {
    set: { a: { role: "qa", harness: "codex", model: 'x"y\\z' } },
    remove: [],
  });
  assert.equal((parse(out) as { agents: { a: { model: string } } }).agents.a.model, 'x"y\\z');
});

test("applyTeam refuses agents written in a form it cannot edit safely", () => {
  assert.throws(
    () => applyTeam('[agents]\nbackend = { role = "backend" }\n', { set: {}, remove: ["backend"] }),
    TeamEditError,
  );
  assert.throws(
    () => applyTeam('agents.backend.role = "backend"\n', { set: {}, remove: [] }),
    TeamEditError,
  );
});

test("applyTeam keeps instructions, effort and skills that a change does not name (MET-343)", () => {
  const out = applyTeam(FILE, {
    set: { backend: { role: "backend", harness: "codex", model: "gpt-5" } },
    remove: [],
  });
  assert.equal(out, FILE);
});

test("applyTeam replaces multi-line instructions whole, and writes effort and skills (MET-343)", () => {
  const out = applyTeam(FILE, {
    set: {
      backend: {
        role: "backend",
        harness: "codex",
        model: "gpt-5",
        effort: "high",
        skills: ["tdd", "codebase-design"],
        instructions: 'Use "quotes", a \\ backslash and """ triple quotes.\nSecond line.\n',
      },
    },
    remove: [],
  });
  assert.doesNotMatch(out, /role = "not a key"/, "the old body is gone");
  assert.match(out, /^effort = "high"$/m);
  assert.match(out, /^skills = \["tdd", "codebase-design"\]$/m);
  assert.match(out, /^instructions = """$/m, "a TOML multi-line basic string");
  assert.match(out, /\[slack\]\nsummary_time = "21:00"/);
  const parsed = parseConfigFile(parse(out), "config.toml");
  assert.deepEqual(parsed.agents?.backend, {
    role: "backend",
    harness: "codex",
    model: "gpt-5",
    effort: "high",
    skills: ["tdd", "codebase-design"],
    instructions: 'Use "quotes", a \\ backslash and """ triple quotes.\nSecond line.\n',
  });
  assert.deepEqual(parsed.agents?.docs, { role: "frontend", harness: "claude-code" });
});

test("applyTeam removes instructions, effort and skills given as empty values (MET-343)", () => {
  const withKeys = applyTeam(FILE, {
    set: {
      backend: {
        role: "backend",
        harness: "codex",
        model: "gpt-5",
        effort: "low",
        skills: ["tdd"],
      },
    },
    remove: [],
  });
  const out = applyTeam(withKeys, {
    set: {
      backend: {
        role: "backend",
        harness: "codex",
        model: "gpt-5",
        effort: "",
        skills: [],
        instructions: "",
      },
    },
    remove: [],
  });
  assert.doesNotMatch(out, /effort|skills|instructions|not a key|"""/);
  const parsed = parseConfigFile(parse(out), "config.toml");
  assert.deepEqual(parsed.agents?.backend, { role: "backend", harness: "codex", model: "gpt-5" });
});

test("applyTeam writes a level only when named and keeps it otherwise (MET-1073)", () => {
  const out = applyTeam(FILE, {
    set: { backend: { role: "backend", harness: "codex", model: "gpt-5", level: "junior" } },
    remove: [],
  });
  assert.match(out, /^level = "junior"$/m);
  assert.equal(parseConfigFile(parse(out), "config.toml").agents?.backend?.level, "junior");
  const kept = applyTeam(out, {
    set: { backend: { role: "backend", harness: "codex", model: "gpt-5" } },
    remove: [],
  });
  assert.equal(kept, out);
});

test("applyTeam writes a new agent with instructions, effort and skills (MET-343)", () => {
  const out = applyTeam("", {
    set: {
      docs: {
        role: "frontend",
        harness: "claude-code",
        model: "",
        effort: "max",
        skills: ["impeccable"],
        instructions: "Write docs in STE.",
      },
    },
    remove: [],
  });
  assert.equal(
    out,
    '[agents.docs]\nrole = "frontend"\nharness = "claude-code"\nmodel = ""\neffort = "max"\nskills = ["impeccable"]\ninstructions = """\nWrite docs in STE."""\n',
  );
  assert.equal(parseConfigFile(parse(out), "c").agents?.docs?.instructions, "Write docs in STE.");
});

test("a new key in the last agent table stays above a new table (MET-343)", () => {
  const text = '[agents.docs]\nrole = "frontend"\nharness = "claude-code"\n';
  const out = applyTeam(text, {
    set: {
      docs: { role: "frontend", harness: "claude-code", model: "" },
      qa: { role: "qa", harness: "codex", model: "o3" },
    },
    remove: [],
  });
  assert.equal(
    out,
    '[agents.docs]\nrole = "frontend"\nharness = "claude-code"\nmodel = ""\n\n[agents.qa]\nrole = "qa"\nharness = "codex"\nmodel = "o3"\n',
  );
});

test("character-only edits preserve the original text and skip an existing pick", () => {
  const file =
    '[agents]\r\n# Roster\r\n[agents."backend"] # keep this\r\ncharacter = "peep-07" # saved\r\n\r\n[agents.qa]\n# QA notes\n';
  const updated = insertCharacters(
    file,
    new Map([
      ["backend", "peep-02"],
      ["qa", "peep-03"],
    ]),
  );
  assert.equal(updated, file.replace("[agents.qa]\n", '[agents.qa]\ncharacter = "peep-03"\n'));
  assert.equal(parseConfigFile(parse(updated), "config.toml").agents?.qa?.character, "peep-03");
});

for (const [form, declaration] of [
  ["dotted", 'agents.backend.model = "" # Keep the default'],
  ["inline", 'agents = { backend = { model = "" } } # Keep the default'],
] as const) {
  test(`startup backfills every default in a ${form} roster and never rewrites it on restart`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "harnessd-team-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const globalDir = join(root, "global");
    const workspaceDir = join(root, "workspace");
    await mkdir(globalDir);
    const path = join(globalDir, "config.toml");
    await writeFile(
      path,
      `# Roster\n${declaration}\n\n[linear]\nteam_id = "MET" # Keep this too\n`,
    );
    const load = () => loadConfig({ globalDir, workspaceDir });
    const saved = await saveMissingCharacters(globalDir, workspaceDir, await load(), () => 0);
    const ids = Object.values(saved.agents).map((agent) => agent.character);
    assert.equal(ids.length, 5);
    assert.equal(new Set(ids).size, 5);
    assert.ok(ids.every((id) => CHARACTERS.some((preset) => preset.id === id)));
    const text = await readFile(path, "utf8");
    for (const fragment of [
      "# Roster",
      'model = ""',
      "# Keep the default",
      '[linear]\nteam_id = "MET" # Keep this too',
    ]) {
      assert.ok(text.includes(fragment), fragment);
    }
    const before = await stat(path);
    const again = await saveMissingCharacters(globalDir, workspaceDir, await load(), () =>
      assert.fail("repicked"),
    );
    assert.deepEqual(again.agents, saved.agents);
    assert.equal((await stat(path)).ino, before.ino);
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  });
}

const ROW = { role: "backend" as const, harness: "codex" as const, model: "gpt-5" };

test("applyTeam writes fallbacks as an array of inline tables and drops the legacy keys (D-085)", () => {
  const text = `[agents.backend]
role = "backend"
harness = "codex"
fallback_harness = "claude-code" # old
fallback_model = "opus"
character = "ada"

[agents.docs]
role = "frontend"
harness = "claude-code"
`;
  const out = applyTeam(text, {
    set: {
      backend: {
        ...ROW,
        fallbacks: [
          { harness: "claude-code", model: "opus" },
          { harness: "opencode", model: "" },
        ],
      },
    },
    remove: [],
  });
  assert.equal(
    out,
    `[agents.backend]
role = "backend"
harness = "codex"
character = "ada"
model = "gpt-5"
fallbacks = [{ harness = "claude-code", model = "opus" }, { harness = "opencode" }]

[agents.docs]
role = "frontend"
harness = "claude-code"
`,
  );
  const agent = parseConfigFile(parse(out), "x").agents?.backend;
  assert.deepEqual(agent?.fallbacks, [
    { harness: "claude-code", model: "opus" },
    { harness: "opencode" },
  ]);
});

test("applyTeam replaces a multi-line fallbacks value, writes [] and removes all three keys on null (D-085)", () => {
  const text = `[agents.backend]
role = "backend"
harness = "codex"
fallbacks = [
  { harness = "claude-code" }, # first
  { harness = "opencode" },
]
character = "ada"
`;
  const empty = applyTeam(text, { set: { backend: { ...ROW, fallbacks: [] } }, remove: [] });
  assert.match(empty, /model = "gpt-5"\ncharacter = "ada"\nfallbacks = \[\]\n$|fallbacks = \[\]\n/);
  assert.doesNotMatch(empty, /first|opencode/);
  assert.equal(parseConfigFile(parse(empty), "x").agents?.backend?.fallbacks?.length, 0);

  const kept = applyTeam(text, { set: { backend: ROW }, remove: [] });
  assert.match(kept, /# first/, "a missing key keeps the list");

  const legacy = `[agents.backend]
role = "backend"
harness = "codex"
fallback_harness = "claude-code"
fallback_model = "opus"
`;
  const gone = applyTeam(legacy, { set: { backend: { ...ROW, fallbacks: null } }, remove: [] });
  assert.doesNotMatch(gone, /fallback/);
  assert.equal(parseConfigFile(parse(gone), "x").agents?.backend?.fallback_harness, undefined);
});

test("applyAgentBody rewrites the body and keeps the frontmatter byte for byte (MET-395)", () => {
  const text = "---\nrole: backend\n# note\nharness:   codex\n---\n\nOld body.\n";
  const out = applyAgentBody(text, "New body.\nTwo lines.\n");
  assert.ok(out.startsWith("---\nrole: backend\n# note\nharness:   codex\n---\n"));
  assert.equal(out, "---\nrole: backend\n# note\nharness:   codex\n---\n\nNew body.\nTwo lines.\n");
  assert.equal(applyAgentBody(text, ""), "---\nrole: backend\n# note\nharness:   codex\n---\n");
  assert.equal(applyAgentBody("Just text.\n", "Other"), "---\n---\nOther\n");
  assert.equal(applyAgentBody("", "Fresh"), "---\n---\nFresh\n");
  assert.equal(applyAgentBody("Just text.\n", ""), "");
  // A body that starts with a rule stays body, with or without frontmatter.
  for (const old of ["Plain.\n", "---\nrole: qa\n---\nOld.\n"]) {
    const out = applyAgentBody(old, "---\nRule above.\n");
    const parsed = parseFrontmatter(out, "x");
    assert.equal(parsed.body.trim(), "---\nRule above.");
    if (old.startsWith("---")) assert.deepEqual(parsed.data, { role: "qa" });
  }
});

test("applyTokenBudget writes S and M, keeps comments and other tables (D-089)", () => {
  const text = `# top
[limits]
max_parents = 2 # keep
token_budget = { S = 1000, M = 2000 } # budget

[secrets.linear]
api_key = "env:LINEAR"
`;
  const out = applyTokenBudget(text, { M: 5000 });
  assert.equal(
    out,
    text.replace("{ S = 1000, M = 2000 } # budget", "{ S = 1000, M = 5000 } # budget"),
  );
  assert.equal(applyTokenBudget("", { S: 7 }), "[limits]\ntoken_budget = { S = 7 }\n");
  assert.equal(
    applyTokenBudget("[limits]\nmax_parents = 2\n", { S: 7, M: 9 }),
    "[limits]\ntoken_budget = { S = 7, M = 9 }\nmax_parents = 2\n",
  );
  const sub = "[limits.token_budget]\nS = 1 # s\n";
  assert.equal(applyTokenBudget(sub, { S: 2, M: 3 }), "[limits.token_budget]\nM = 3\nS = 2 # s\n");
  assert.throws(() => applyTokenBudget("limits = { max_parents = 2 }\n", { S: 2 }), TeamEditError);
});

test("applyTokenBudget edits only the value spans in every accepted form (D-089)", () => {
  const multi = `[limits]


token_budget = { # sizes
  S = 1000, # small
  M = 2000, # medium
} # after the brace

[agents.x]
role = "qa"
`;
  assert.equal(
    applyTokenBudget(multi, { S: 5, M: 6 }),
    multi.replace("S = 1000", "S = 5").replace("M = 2000", "M = 6"),
  );
  const dotted = "[limits]\ntoken_budget.S = 10 # s\n\n\nmax_parents = 2\n";
  assert.equal(
    applyTokenBudget(dotted, { S: 11, M: 12 }),
    "[limits]\ntoken_budget.S = 11 # s\ntoken_budget.M = 12\n\n\nmax_parents = 2\n",
  );
  const table = "\n\n[limits.token_budget] # sizes\nM = 2 # m\n\n\n[other]\na = 1\n";
  assert.equal(applyTokenBudget(table, { M: 9 }), table.replace("M = 2 # m", "M = 9 # m"));
  // A missing key joins the inline table in place; an empty table is filled.
  assert.equal(
    applyTokenBudget("[limits]\ntoken_budget = { S = 1 } # c\n", { M: 3 }),
    "[limits]\ntoken_budget = { M = 3, S = 1 } # c\n",
  );
  assert.equal(
    applyTokenBudget("[limits]\ntoken_budget = {}\n", { S: 3 }),
    "[limits]\ntoken_budget = { S = 3 }\n",
  );
});

test("applyTokenBudget replaces any integer literal and survives a brace in a comment (D-089)", () => {
  const signed = "[limits.token_budget]\nS = +10 # keep\n";
  assert.equal(applyTokenBudget(signed, { S: 33 }), "[limits.token_budget]\nS = 33 # keep\n");
  const hex = "[limits]\ntoken_budget = { S = 0xA, M = 1_000 }\n";
  assert.equal(
    applyTokenBudget(hex, { S: 33 }),
    "[limits]\ntoken_budget = { S = 33, M = 1_000 }\n",
  );
  const dotted = "[limits]\ntoken_budget.S = 0b11\n";
  assert.equal(applyTokenBudget(dotted, { S: 33 }), "[limits]\ntoken_budget.S = 33\n");
  // A brace in the opening comment is not the end of the table.
  const braced = "[limits]\ntoken_budget = { # sizes } here\n  M = 5, # m\n} # end }\n";
  assert.equal(
    applyTokenBudget(braced, { S: 7 }),
    "[limits]\ntoken_budget = { S = 7, # sizes } here\n  M = 5, # m\n} # end }\n",
  );
  for (const out of [signed, hex, braced]) {
    const text = applyTokenBudget(out, { S: 33 });
    assert.equal(parseConfigFile(parse(text), "x").limits?.token_budget?.S, 33);
  }
});

test("applyTeam writes an explicit empty skills list for noSkills, and an empty list removes the key (MET-396)", () => {
  const withSkills = applyTeam(FILE, {
    set: { backend: { role: "backend", harness: "codex", model: "gpt-5", skills: ["tdd"] } },
    remove: [],
  });
  const none = applyTeam(withSkills, {
    set: {
      backend: { role: "backend", harness: "codex", model: "gpt-5", skills: [], noSkills: true },
    },
    remove: [],
  });
  assert.match(none, /^skills = \[\]$/m);
  assert.deepEqual(parseConfigFile(parse(none), "config.toml").agents?.backend?.skills, []);
  const all = applyTeam(none, {
    set: { backend: { role: "backend", harness: "codex", model: "gpt-5", skills: [] } },
    remove: [],
  });
  assert.doesNotMatch(all, /^skills = /m);
});
