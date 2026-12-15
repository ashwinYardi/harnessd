import assert from "node:assert/strict";
import { test } from "node:test";
import { validateTokenBudget } from "./limits.ts";
import { OPENCODE_PROVIDER, opencodeProvider, validateModelId, validateTeam } from "./team.ts";

const ok = { name: "backend", role: "backend", harness: "claude-code", model: "" };
const coordinator = { name: "coordinator", role: "coordinator", harness: "claude-code" };

test("validateTeam accepts a team and returns no errors", () => {
  assert.deepEqual(
    validateTeam([coordinator, ok, { ...ok, name: "qa-2", role: "qa", model: "opus" }]),
    {},
  );
});

test("validateTeam names each bad field by row and key", () => {
  const errors = validateTeam([
    { ...ok, name: "" },
    { ...ok, name: "Bad Name" },
    { ...ok, role: "boss" },
    { ...ok, harness: "vim" },
    { ...ok, name: "y", model: "a\nb" },
    coordinator,
  ]);
  assert.deepEqual(errors, {
    "0.name": "Enter a name.",
    "1.name": "Use lowercase letters, digits, - and _, starting with a letter.",
    "2.role": "Pick a role: coordinator, backend, frontend, qa, reviewer.",
    "3.name": "Another agent has this name.",
    "3.harness": "Pick a harness: claude-code, codex, antigravity, opencode, cursor, grok.",
    "4.model": "Use one line of at most 100 characters.",
  });
});

test("validateTeam needs exactly one coordinator", () => {
  assert.deepEqual(validateTeam([ok]), { team: "The team needs exactly one coordinator." });
  assert.deepEqual(validateTeam([coordinator, { ...coordinator, name: "c2" }]), {
    team: "The team needs exactly one coordinator.",
  });
});

test("opencodeProvider reads the provider of a valid OpenCode model id only", () => {
  assert.equal(opencodeProvider("deepseek/deepseek-chat"), "deepseek");
  assert.equal(opencodeProvider("openrouter/qwen/qwen3-coder:free"), "openrouter");
  assert.equal(opencodeProvider("opencode-go/kimi-k2.5"), "opencode-go");
  for (const bad of [
    "deepseek",
    "/x",
    "Deep/x",
    "a/",
    "a b/c",
    "a/b c",
    "a/-x",
    `a/${"x".repeat(100)}`,
  ]) {
    assert.equal(opencodeProvider(bad), undefined, bad);
  }
});

test("OPENCODE_PROVIDER takes plain lowercase ids of at most 64 characters", () => {
  for (const good of ["deepseek", "opencode-go", "amazon-bedrock", "x.ai", "a"]) {
    assert.ok(OPENCODE_PROVIDER.test(good), good);
  }
  for (const bad of ["", "-x", "Deep", "a/b", "a b", "--help", "x".repeat(65), "a\n"]) {
    assert.ok(!OPENCODE_PROVIDER.test(bad), JSON.stringify(bad));
  }
});

test("validateTeam wants <provider>/<model> with an optional #variant for an opencode row", () => {
  const row = (model?: string) => ({
    name: "backend",
    role: "backend",
    harness: "opencode",
    ...(model === undefined ? {} : { model }),
  });
  for (const model of [
    undefined,
    "",
    "opencode-go/deepseek-v4.1-flash",
    "opencode-go/deepseek-v4.1-flash#high",
    "opencode-go/glm-5.3-flash",
    "openrouter/deepseek/deepseek-chat",
  ]) {
    assert.deepEqual(validateTeam([coordinator, row(model)]), {}, String(model));
  }
  for (const model of ["deepseek", "/model", "provider/", "a/b#", "a/b#hi gh", "a b/c"]) {
    assert.deepEqual(
      validateTeam([coordinator, row(model)]),
      {
        "1.model":
          "Use <provider>/<model>, with an optional #variant, such as opencode-go/glm-5.3-flash#high.",
      },
      model,
    );
  }
  // Other harnesses keep their own model names.
  assert.deepEqual(validateTeam([coordinator, { ...ok, model: "opus" }]), {});
});

test("validateTeam checks effort against the harness's effort list (MET-343)", () => {
  assert.deepEqual(
    validateTeam([
      coordinator,
      { ...ok, effort: "high" },
      { ...ok, name: "rev", role: "reviewer", harness: "codex", effort: "ultra" },
      // An empty effort removes the key: the harness default.
      { ...ok, name: "b2", effort: "" },
    ]),
    {},
  );
  assert.deepEqual(
    validateTeam([
      coordinator,
      { ...ok, effort: "ultra" },
      { ...ok, name: "oc", harness: "opencode", model: "deepseek/deepseek-chat", effort: "high" },
    ]),
    {
      "1.effort": "Pick an effort: low, medium, high, xhigh, max.",
      "2.effort": "opencode has no effort levels. Add a #variant to the model instead.",
    },
  );
});

test("validateTeam checks skill names against the installed pack (MET-343)", () => {
  const context = { skills: ["tdd", "codebase-design"] };
  assert.deepEqual(validateTeam([coordinator, { ...ok, skills: ["tdd"] }], context), {});
  assert.deepEqual(validateTeam([coordinator, { ...ok, skills: [] }], context), {});
  assert.deepEqual(validateTeam([coordinator, { ...ok, skills: ["tdd", "nope"] }], context), {
    "1.skills": "No installed skill is named nope. Installed: codebase-design, tdd.",
  });
  // Without a pack to check against, only the name shape is checked.
  assert.deepEqual(validateTeam([coordinator, { ...ok, skills: ["Bad name"] }]), {
    "1.skills": "Use skill names: letters, digits, -, _ and .",
  });
});

test("validateTeam takes multi-line instructions, but no other control character (MET-343)", () => {
  assert.deepEqual(
    validateTeam([coordinator, { ...ok, instructions: "Line one.\n\tLine two.\n" }]),
    {},
  );
  assert.deepEqual(validateTeam([coordinator, { ...ok, instructions: "bad\u0000" }]), {
    "1.instructions": "Use plain text of at most 20000 characters.",
  });
});

test("validateTeam accepts junior or senior level and refuses any other (MET-1073)", () => {
  assert.deepEqual(validateTeam([coordinator, { ...ok, level: "junior" }]), {});
  assert.deepEqual(validateTeam([coordinator, { ...ok, level: "senior" }]), {});
  assert.deepEqual(validateTeam([coordinator, { ...ok, level: "mid" }]), {
    "1.level": "Pick a level: junior, senior.",
  });
});

test("validateTokenBudget takes positive whole numbers and needs S or M (D-089)", () => {
  assert.deepEqual(validateTokenBudget({ S: 1, M: 6_000_000 }), {});
  assert.deepEqual(validateTokenBudget({ M: 5 }), {});
  assert.deepEqual(Object.keys(validateTokenBudget({})), ["token_budget"]);
  for (const bad of [0, -1, 1.5, "7", null, Number.NaN, 2 ** 60]) {
    assert.deepEqual(Object.keys(validateTokenBudget({ S: bad })), ["S"], String(bad));
  }
});

test("validateModelId refuses an id that starts with -, so it never reads as a flag (MET-1040)", () => {
  assert.equal(validateModelId("claude-code", "claude-opus-5-5"), undefined);
  assert.equal(validateModelId("codex", "gpt-6.2-sol"), undefined);
  assert.equal(validateModelId("claude-code", "--help"), "A model id cannot start with -.");
  assert.match(validateModelId("codex", "a\nb") ?? "", /one line/);
  assert.match(validateModelId("opencode", "no-provider") ?? "", /<provider>\/<model>/);
  const errors = validateTeam([
    { name: "c", role: "coordinator", harness: "claude-code", model: "-x" },
  ]);
  assert.equal(errors["0.model"], "A model id cannot start with -.");
});
