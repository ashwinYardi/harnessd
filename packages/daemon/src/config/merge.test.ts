import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConfigError,
  type ConfigLayer,
  DEFAULT_SETTINGS,
  resolveTaskSource,
} from "@harnessd/shared";
import { deepMerge, mergeLayers, resolveAgentConfig, resolveFallbacks } from "./merge.ts";

function layer(scope: ConfigLayer["scope"], extra: Partial<ConfigLayer> = {}): ConfigLayer {
  return {
    scope,
    dir: `/${scope}`,
    settings: {},
    agents: {},
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
    ...extra,
  };
}

test("a repo layer cannot mark a pending Project adopted (MET-460 R3)", () => {
  const merged = mergeLayers([
    layer("project", { settings: { linear: { team_id: "OPS", adopted: false } } }),
    layer("repo", { settings: { linear: { team_id: "OPS", adopted: true } } }),
  ]);
  assert.equal(merged.linear.team_id, "OPS");
  assert.equal(merged.linear.adopted, false);
});

test("a global adopted = false does not undo the Project's confirmation (MET-460)", () => {
  const merged = mergeLayers([
    layer("global", { settings: { linear: { team_id: "OPS", adopted: false } } }),
    layer("project", { settings: { linear: { adopted: true } } }),
  ]);
  assert.equal(merged.linear.adopted, true);
});

test("a Project's linear.adopted wins over every layer; other keys keep layer precedence", () => {
  const confirmed = mergeLayers([
    layer("global", { settings: { linear: { team_id: "GLB", adopted: false } } }),
    layer("project", { settings: { linear: { team_id: "OPS", adopted: true } } }),
    layer("repo", { settings: { linear: { team_id: "WEB", adopted: false } } }),
  ]);
  assert.equal(confirmed.linear.team_id, "WEB", "the repo layer still wins for other keys");
  assert.equal(confirmed.linear.adopted, true, "a global or repo value cannot undo it");

  const pending = mergeLayers([
    layer("project", { settings: { linear: { team_id: "OPS", adopted: false } } }),
    layer("repo", { settings: { linear: { adopted: true } } }),
  ]);
  assert.equal(pending.linear.adopted, false, "a repo layer cannot adopt a pending Project");
});

test("with no Project value, linear.adopted keeps the normal layer order (single repo)", () => {
  const merged = mergeLayers([
    layer("global", { settings: { linear: { team_id: "GLB", adopted: true } } }),
    layer("repo", { settings: { linear: { team_id: "WEB", adopted: false } } }),
  ]);
  assert.equal(merged.linear.adopted, false);
});

test("no layers gives the defaults", () => {
  const merged = mergeLayers([]);
  assert.deepEqual(merged.limits, {
    max_projects: 2,
    max_runs: 4,
    max_concurrent: 1,
    max_parents: 1,
    budget_minutes: { S: 30, M: 120 },
    token_budget: { S: 3_000_000, M: 6_000_000 },
    cached_token_weight: 0.1,
    max_turns: {},
    qa_max_failures: 2,
    max_review_rounds: 6,
  });
  assert.equal(merged.slack.channel, "#harnessd");
  assert.equal(merged.daemon.port, 4747);
  assert.equal(merged.daemon.self_update, true);
  assert.deepEqual(merged.merge.protected_paths, DEFAULT_SETTINGS.merge.protected_paths);
  assert.deepEqual(Object.keys(merged.agents), [
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
  ]);
  for (const agent of Object.values(merged.agents)) {
    if (agent.name === "reviewer") continue;
    assert.equal(agent.harness, "claude-code");
  }
  assert.deepEqual(merged.agents.reviewer, {
    name: "reviewer",
    role: "reviewer",
    harness: "codex",
    model: "gpt-6.2-sol",
    level: "senior",
    instructions: [],
  });
  assert.deepEqual(merged.instructions, []);
});

test("scalars override and tables deep-merge, later layer winning", () => {
  const merged = mergeLayers([
    layer("global", {
      settings: {
        limits: { max_concurrent: 5, budget_minutes: { S: 10 } },
        linear: { team_id: "MET" },
      },
    }),
    layer("repo", {
      settings: { limits: { budget_minutes: { M: 60 } }, linear: { project: "harnessd" } },
    }),
  ]);
  assert.deepEqual(merged.limits, {
    max_projects: 2,
    max_runs: 4,
    max_concurrent: 5,
    max_parents: 1,
    budget_minutes: { S: 10, M: 60 },
    token_budget: { S: 3_000_000, M: 6_000_000 },
    cached_token_weight: 0.1,
    max_turns: {},
    qa_max_failures: 2,
    max_review_rounds: 6,
  });
  assert.deepEqual(merged.linear, { team_id: "MET", project: "harnessd" });
});

test("limits merge per key, the cached weight included", () => {
  const merged = mergeLayers([
    layer("global", {
      settings: {
        limits: {
          token_budget: { S: 1_000 },
          cached_token_weight: 0.25,
          max_turns: { S: 40 },
        },
      },
    }),
    layer("repo", {
      settings: { limits: { cached_token_weight: 0.05, max_turns: { M: 90 } } },
    }),
  ]);
  assert.deepEqual(merged.limits, {
    max_projects: 2,
    max_runs: 4,
    max_concurrent: 1,
    max_parents: 1,
    budget_minutes: { S: 30, M: 120 },
    token_budget: { S: 1_000, M: 6_000_000 },
    cached_token_weight: 0.05,
    max_turns: { S: 40, M: 90 },
    qa_max_failures: 2,
    max_review_rounds: 6,
  });
});

test("max_review_rounds merges per layer, the workspace winning", () => {
  const merged = mergeLayers([
    layer("global", { settings: { limits: { max_review_rounds: 4 } } }),
    layer("repo", { settings: { limits: { max_review_rounds: 8 } } }),
  ]);
  assert.equal(merged.limits.max_review_rounds, 8);
  assert.equal(merged.limits.qa_max_failures, 2, "the QA cap keeps its own value");
});

test("max_parents merges per layer, the workspace winning", () => {
  const merged = mergeLayers([
    layer("global", { settings: { limits: { max_parents: 2 } } }),
    layer("repo", { settings: { limits: { max_parents: 3 } } }),
  ]);
  assert.equal(merged.limits.max_parents, 3);
  assert.equal(merged.limits.max_concurrent, 1);
});

test("qa commands default to pnpm and merge per key", () => {
  assert.deepEqual(mergeLayers([]).qa, {
    setup_command: "pnpm install --frozen-lockfile --prefer-offline",
    test_command: "pnpm test",
  });
  const merged = mergeLayers([layer("repo", { settings: { qa: { setup_command: "" } } })]);
  assert.deepEqual(merged.qa, { setup_command: "", test_command: "pnpm test" });
});

test("arrays replace rather than concatenate", () => {
  const merged = mergeLayers([
    layer("global", { settings: { merge: { protected_paths: ["a/**"] } } }),
    layer("repo", { settings: { merge: { protected_paths: ["b/**"] } } }),
  ]);
  assert.deepEqual(merged.merge.protected_paths, ["b/**"]);
});

test("merging never mutates the defaults", () => {
  const before = structuredClone(DEFAULT_SETTINGS);
  const merged = mergeLayers([
    layer("global", { settings: { limits: { budget_minutes: { S: 1 } } } }),
  ]);
  merged.merge.protected_paths.push("x");
  assert.deepEqual(DEFAULT_SETTINGS, before);
});

test("deepMerge ignores undefined values", () => {
  assert.deepEqual(deepMerge({ a: 1, b: { c: 2 } }, { b: {} }), { a: 1, b: { c: 2 } });
});

test("agent fields override per layer and instructions accumulate", () => {
  const merged = mergeLayers([
    layer("global", {
      agents: {
        backend: {
          model: "opus",
          instructions: { source: "g", text: "global backend" },
          label: "g",
          keyPrefix: "",
        },
      },
    }),
    layer("repo", {
      agents: {
        backend: {
          harness: "codex",
          // The workspace sets its own model: a harness change without one would drop
          // the global layer's model (review R2).
          model: "opus",
          instructions: { source: "w", text: "ws backend" },
          label: "w",
          keyPrefix: "",
        },
      },
    }),
  ]);
  const backend = merged.agents.backend;
  assert.equal(backend?.harness, "codex");
  assert.equal(backend?.model, "opus");
  assert.equal(backend?.role, "backend");
  assert.deepEqual(
    backend?.instructions.map((b) => b.text),
    ["global backend", "ws backend"],
  );
});

test("a layer overrides the reviewer's harness, model and fallbacks (MET-222)", () => {
  const merged = mergeLayers([
    layer("repo", {
      agents: {
        reviewer: {
          harness: "claude-code",
          model: "opus",
          fallback_harness: "codex",
          fallback_model: "gpt-5",
          label: "w",
          keyPrefix: "",
        },
      },
    }),
  ]);
  assert.deepEqual(merged.agents.reviewer, {
    name: "reviewer",
    role: "reviewer",
    harness: "claude-code",
    model: "opus",
    fallback_harness: "codex",
    fallback_model: "gpt-5",
    level: "senior",
    instructions: [],
  });
});

test("a harness change with no model drops the inherited model (review R2)", () => {
  // A model id belongs to one harness: when a layer sets an agent's harness without a
  // model, the model the built-in roster or a lower layer set for the old harness must
  // not reach the new harness. 'Harness default' wins over the inherited model.
  const roster = mergeLayers([
    layer("repo", {
      agents: { reviewer: { harness: "claude-code", label: "w", keyPrefix: "" } },
    }),
  ]);
  assert.equal(roster.agents.reviewer?.harness, "claude-code");
  assert.equal(roster.agents.reviewer?.model, undefined);

  const stacked = mergeLayers([
    layer("global", {
      agents: {
        backend: {
          harness: "opencode",
          model: "opencode-go/glm-5.3-flash",
          label: "g",
          keyPrefix: "",
        },
      },
    }),
    layer("repo", {
      agents: { backend: { harness: "codex", label: "w", keyPrefix: "" } },
    }),
  ]);
  assert.equal(stacked.agents.backend?.harness, "codex");
  assert.equal(stacked.agents.backend?.model, undefined);

  // The same harness keeps the model it was set with.
  const kept = mergeLayers([
    layer("global", {
      agents: {
        backend: {
          harness: "opencode",
          model: "opencode-go/glm-5.3-flash",
          label: "g",
          keyPrefix: "",
        },
      },
    }),
    layer("repo", {
      agents: { backend: { harness: "opencode", label: "w", keyPrefix: "" } },
    }),
  ]);
  assert.equal(kept.agents.backend?.model, "opencode-go/glm-5.3-flash");

  // A harness change that sets its own model keeps that model.
  const fresh = mergeLayers([
    layer("global", {
      agents: { backend: { harness: "claude-code", model: "opus", label: "g", keyPrefix: "" } },
    }),
    layer("repo", {
      agents: { backend: { harness: "codex", model: "gpt-5", label: "w", keyPrefix: "" } },
    }),
  ]);
  assert.equal(fresh.agents.backend?.model, "gpt-5");
});

test("custom agents need a role", () => {
  assert.throws(
    () =>
      mergeLayers([
        layer("global", {
          agents: { docs: { label: "~/.harnessd/config.toml", keyPrefix: "agents.docs" } },
        }),
      ]),
    (e: unknown) =>
      e instanceof ConfigError &&
      e.message.startsWith(
        "~/.harnessd/config.toml: agents.docs.role: required for agents other than the defaults",
      ),
  );
  const merged = mergeLayers([
    layer("global", { agents: { docs: { role: "backend", label: "x", keyPrefix: "" } } }),
  ]);
  assert.deepEqual(merged.agents.docs, {
    name: "docs",
    role: "backend",
    harness: "claude-code",
    level: "senior",
    instructions: [],
  });
});

test("rules and skills merge by name, later layer winning", () => {
  const merged = mergeLayers([
    layer("global", {
      rules: [
        { name: "style", source: "g/style.md", text: "global style" },
        { name: "tests", source: "g/tests.md", text: "global tests" },
      ],
      skills: [{ name: "deploy", dir: "g/deploy", source: "g/deploy/SKILL.md", body: "g" }],
    }),
    layer("repo", {
      rules: [{ name: "style", source: "w/style.md", text: "ws style" }],
      skills: [
        { name: "deploy", dir: "w/deploy", source: "w/deploy/SKILL.md", body: "w" },
        { name: "bench", dir: "w/bench", source: "w/bench/SKILL.md", body: "b" },
      ],
    }),
  ]);
  assert.deepEqual(
    merged.rules.map((r) => [r.name, r.text]),
    [
      ["style", "ws style"],
      ["tests", "global tests"],
    ],
  );
  assert.deepEqual(
    merged.skills.map((s) => [s.name, s.body]),
    [
      ["bench", "b"],
      ["deploy", "w"],
    ],
  );
});

test("a skill turned off in a later layer is dropped, and a later layer can turn it back on", () => {
  const skill = (name: string) => ({
    name,
    dir: `g/${name}`,
    source: `g/${name}/SKILL.md`,
    body: "",
  });
  const global = layer("global", {
    skills: [skill("tdd"), skill("research"), skill("prototype")],
    skillSettings: { tdd: { commit: "abc" }, prototype: { enabled: false } },
  });
  const merged = mergeLayers([
    global,
    layer("repo", {
      skillSettings: {
        research: { enabled: false },
        prototype: { enabled: true },
        nope: { enabled: false },
      },
    }),
  ]);
  assert.deepEqual(
    merged.skills.map((s) => s.name),
    ["prototype", "tdd"],
  );
  assert.deepEqual(
    resolveAgentConfig(merged, "backend").skills.map((s) => s.name),
    ["prototype", "tdd"],
  );
  assert.deepEqual(
    mergeLayers([global]).skills.map((s) => s.name),
    ["research", "tdd"],
  );
});

test("resolveAgentConfig concatenates global, workspace, then agent instructions", () => {
  const merged = mergeLayers([
    layer("global", {
      instructions: { source: "g/AGENTS.md", text: "GLOBAL" },
      agents: {
        qa: { instructions: { source: "g/qa.md", text: "GLOBAL QA" }, label: "g", keyPrefix: "" },
      },
      rules: [{ name: "r", source: "g/r.md", text: "rule" }],
    }),
    layer("repo", {
      instructions: { source: "w/AGENTS.md", text: "WORKSPACE" },
      agents: {
        qa: {
          model: "sonnet",
          instructions: { source: "w/qa.md", text: "WS QA" },
          label: "w",
          keyPrefix: "",
        },
      },
    }),
  ]);
  const qa = resolveAgentConfig(merged, "qa");
  assert.equal(qa.instructions, "GLOBAL\n\nWORKSPACE\n\nGLOBAL QA\n\nWS QA");
  assert.equal(qa.harness, "claude-code");
  assert.equal(qa.model, "sonnet");
  assert.equal(qa.role, "qa");
  assert.deepEqual(
    qa.rules.map((r) => r.name),
    ["r"],
  );
  const backend = resolveAgentConfig(merged, "backend");
  assert.equal(backend.instructions, "GLOBAL\n\nWORKSPACE");
  assert.equal("model" in backend, false);
});

test("fallback_harness and fallback_model override per layer and resolve", () => {
  const merged = mergeLayers([
    layer("global", {
      agents: {
        backend: { fallback_harness: "codex", fallback_model: "gpt-5", label: "g", keyPrefix: "" },
      },
    }),
    layer("repo", {
      agents: { backend: { fallback_model: "gpt-5-codex", label: "w", keyPrefix: "" } },
    }),
  ]);
  const backend = resolveAgentConfig(merged, "backend");
  assert.equal(backend.fallback_harness, "codex");
  assert.equal(backend.fallback_model, "gpt-5-codex");
  const qa = resolveAgentConfig(merged, "qa");
  assert.equal("fallback_harness" in qa, false);
  assert.equal("fallback_model" in qa, false);
});

test("resolveAgentConfig rejects unknown agents", () => {
  assert.throws(() => resolveAgentConfig(mergeLayers([]), "nobody"), /unknown agent "nobody"/);
});

test("mcp servers merge by name and a later layer replaces the whole entry", () => {
  const merged = mergeLayers([
    layer("global", {
      mcp: {
        zeta: { command: "zeta" },
        docs: { command: "docs", args: ["--global"], env: { A: "1" } },
      },
    }),
    layer("repo", { mcp: { docs: { command: "docs-local" }, alpha: { command: "alpha" } } }),
  ]);
  assert.deepEqual(Object.keys(merged.mcp), ["alpha", "docs", "zeta"]);
  assert.deepEqual(merged.mcp.docs, { command: "docs-local" });
});

test("effort and skills merge per layer like model (MET-343)", () => {
  const merged = mergeLayers([
    layer("global", {
      agents: { backend: { effort: "high", skills: ["tdd"], label: "g", keyPrefix: "" } },
    }),
    layer("repo", {
      agents: {
        backend: { skills: ["tdd", "codebase-design"], label: "w", keyPrefix: "" },
        qa: { effort: "low", label: "w", keyPrefix: "" },
      },
    }),
  ]);
  assert.equal(merged.agents.backend?.effort, "high");
  assert.deepEqual(merged.agents.backend?.skills, ["tdd", "codebase-design"]);
  assert.equal(merged.agents.qa?.effort, "low");
  // An empty effort clears a lower layer's effort.
  const cleared = mergeLayers([
    layer("global", { agents: { qa: { effort: "high", label: "g", keyPrefix: "" } } }),
    layer("repo", { agents: { qa: { effort: "", label: "w", keyPrefix: "" } } }),
  ]);
  assert.equal("effort" in (cleared.agents.qa ?? {}), false);
});

test("level merges per layer like model, and a missing level stays senior (MET-1073)", () => {
  const defaults = mergeLayers([]);
  assert.equal(defaults.agents.backend?.level, "senior");
  assert.equal(resolveAgentConfig(defaults, "backend").level, "senior");
  const merged = mergeLayers([
    layer("global", { agents: { backend: { level: "junior", label: "g", keyPrefix: "" } } }),
    layer("repo", { agents: { qa: { level: "junior", label: "w", keyPrefix: "" } } }),
  ]);
  assert.equal(merged.agents.backend?.level, "junior");
  assert.equal(merged.agents.qa?.level, "junior");
  assert.equal(merged.agents.frontend?.level, "senior");
  assert.equal(resolveAgentConfig(merged, "backend").level, "junior");
  const overridden = mergeLayers([
    layer("global", { agents: { backend: { level: "junior", label: "g", keyPrefix: "" } } }),
    layer("repo", { agents: { backend: { level: "senior", label: "w", keyPrefix: "" } } }),
  ]);
  assert.equal(overridden.agents.backend?.level, "senior");
});

test("a harness change with no effort drops the inherited effort (MET-343)", () => {
  const merged = mergeLayers([
    layer("global", { agents: { backend: { effort: "max", label: "g", keyPrefix: "" } } }),
    layer("repo", { agents: { backend: { harness: "codex", label: "w", keyPrefix: "" } } }),
  ]);
  assert.equal("effort" in (merged.agents.backend ?? {}), false);
});

test("an effort the merged harness does not take is a config error (MET-343)", () => {
  assert.throws(
    () =>
      mergeLayers([
        layer("global", {
          agents: { backend: { effort: "ultra", label: "g.toml", keyPrefix: "agents.backend" } },
        }),
      ]),
    (e: unknown) =>
      e instanceof ConfigError &&
      e.message ===
        'g.toml: agents.backend.effort: expected one of low, medium, high, xhigh, max, got "ultra"',
  );
});

test("resolveAgentConfig takes the harness default model and effort, and narrows skills (MET-343)", () => {
  const skill = (name: string) => ({
    name,
    dir: `s/${name}`,
    source: `s/${name}/SKILL.md`,
    body: "",
  });
  const merged = mergeLayers([
    layer("global", {
      settings: {
        harnesses: {
          "claude-code": { model: "opus", effort: "high" },
          codex: { model: "gpt-6.2-astra", effort: "ultra" },
        },
      },
      skills: [skill("tdd"), skill("codebase-design"), skill("impeccable")],
      agents: {
        backend: { skills: ["tdd"], label: "g", keyPrefix: "" },
        qa: { model: "sonnet", effort: "low", label: "g", keyPrefix: "" },
      },
    }),
  ]);
  const backend = resolveAgentConfig(merged, "backend");
  assert.equal(backend.model, "opus");
  assert.equal(backend.effort, "high");
  assert.deepEqual(backend.skill_names, ["tdd"]);
  assert.deepEqual(
    backend.skills.map((s) => s.name),
    ["tdd"],
  );
  const qa = resolveAgentConfig(merged, "qa");
  assert.equal(qa.model, "sonnet");
  assert.equal(qa.effort, "low");
  assert.equal("skill_names" in qa, false);
  assert.equal(qa.skills.length, 3);
  assert.deepEqual(qa.harness_defaults?.codex, { model: "gpt-6.2-astra", effort: "ultra" });
  // The reviewer's own model wins; the effort comes from the codex default.
  const reviewer = resolveAgentConfig(merged, "reviewer");
  assert.equal(reviewer.model, "gpt-6.2-sol");
  assert.equal(reviewer.effort, "ultra");
});

test("fallbacks merge as one whole value: the highest layer that sets either form wins (D-085)", () => {
  const entry = (extra: object) => ({
    label: "x",
    keyPrefix: "agents.backend",
    ...extra,
  });
  const global = layer("global", {
    agents: { backend: entry({ fallback_harness: "codex", fallback_model: "gpt-5" }) },
  });
  const list = layer("repo", {
    agents: { backend: entry({ fallbacks: [{ harness: "opencode", model: "a/b" }] }) },
  });
  const merged = mergeLayers([global, list]).agents.backend;
  assert.deepEqual(merged?.fallbacks, [{ harness: "opencode", model: "a/b" }]);
  assert.equal(merged?.fallback_harness, undefined);
  assert.equal(merged?.fallback_model, undefined);
  // The other way round: a legacy pair on top replaces a lower list; nothing concatenates.
  const back = mergeLayers([
    list,
    layer("repo", { agents: { backend: entry({ fallback_harness: "codex" }) } }),
  ]).agents.backend;
  assert.equal(back?.fallbacks, undefined);
  assert.equal(back?.fallback_harness, "codex");
  // Two lists: the later one replaces the earlier one whole.
  const two = mergeLayers([list, layer("repo", { agents: { backend: entry({ fallbacks: [] }) } })])
    .agents.backend;
  assert.deepEqual(two?.fallbacks, []);
});

test("resolveFallbacks gives the steps and their source, and drops a step equal to main (D-085)", () => {
  const agent = { harness: "claude-code" as const };
  assert.deepEqual(resolveFallbacks(agent), { steps: [], source: "role" });
  assert.deepEqual(resolveFallbacks({ ...agent, fallback_harness: "codex", fallback_model: "m" }), {
    steps: [{ harness: "codex", model: "m" }],
    source: "legacy",
  });
  assert.deepEqual(
    resolveFallbacks({
      ...agent,
      fallbacks: [{ harness: "claude-code" }, { harness: "codex" }],
    }),
    { steps: [{ harness: "codex" }], source: "list" },
  );
  assert.deepEqual(resolveFallbacks({ ...agent, fallbacks: [] }), { steps: [], source: "list" });
});

test("task_source merges per layer: the workspace layer wins, and the default follows [linear] (D-087)", () => {
  assert.equal(mergeLayers([]).task_source, undefined);
  const global = layer("global", { settings: { task_source: "linear" } });
  const workspace = layer("repo", { settings: { task_source: "markdown" } });
  assert.equal(mergeLayers([global, workspace]).task_source, "markdown");
  assert.equal(mergeLayers([global]).task_source, "linear");
  assert.equal(mergeLayers([workspace, global]).task_source, "linear");
  // The default reads the merged linear table: a key in either layer selects Linear.
  const team = layer("global", { settings: { linear: { team_id: "MET" } } });
  assert.equal(resolveTaskSource(mergeLayers([team, layer("repo")])), "linear");
  assert.equal(resolveTaskSource(mergeLayers([layer("global"), layer("repo")])), "markdown");
});

test("roles merge field by field under the presets; a Project with agents ignores global roles (D-101)", () => {
  const merged = mergeLayers([
    layer("global", {
      roles: {
        guide: { kind: "advisor" },
        frontend: { kind: "builder", instructions: "Global frontend." },
      },
    }),
    layer("project", {
      agents: {
        docs: { role: "docs", label: "project", keyPrefix: "agents.docs" },
      },
      roles: {
        docs: {
          kind: "builder",
          skills: ["tdd", "domain-modeling"],
          instructions: "Write docs in STE.",
          areas: ["docs/**"],
        },
      },
    }),
    layer("repo", {
      roles: { docs: { kind: "builder", areas: ["docs/**", "README.md"] } },
    }),
  ]);
  assert.deepEqual(Object.keys(merged.roles), [
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
    "docs",
  ]);
  assert.equal(merged.roles.guide, undefined, "the Project roster ignores global roles");
  assert.equal(merged.roles.frontend?.instructions, "", "the global preset override is ignored");
  const docs = merged.roles.docs;
  assert.equal(docs?.kind, "builder");
  assert.deepEqual(docs?.skills, ["tdd", "domain-modeling"]);
  assert.equal(docs?.instructions, "Write docs in STE.");
  assert.deepEqual(docs?.areas, ["docs/**", "README.md"]);
  assert.equal(docs?.preset, false);
  assert.equal(docs?.source, "repo");
  assert.equal(merged.agents.docs?.role, "docs");
  const resolved = resolveAgentConfig(merged, "docs");
  assert.equal(resolved.kind, "builder");
  assert.deepEqual(resolved.role_skills, ["tdd", "domain-modeling"]);
});

test("an agent's role must be one of the merged roles (D-101)", () => {
  assert.throws(
    () =>
      mergeLayers([
        layer("repo", {
          agents: { docs: { role: "docs", label: "repo", keyPrefix: "agents.docs" } },
        }),
      ]),
    (e: unknown) =>
      e instanceof ConfigError &&
      e.message ===
        "repo: agents.docs.role: Pick a role: coordinator, backend, frontend, qa, reviewer.",
  );
  const merged = mergeLayers([
    layer("repo", {
      roles: { docs: { kind: "builder", instructions: "Write docs." } },
      instructions: { source: "repo/AGENTS.md", text: "WORKSPACE" },
      agents: {
        docs: {
          role: "docs",
          instructions: { source: "repo/docs.md", text: "AGENT" },
          label: "repo",
          keyPrefix: "agents.docs",
        },
      },
    }),
  ]);
  assert.equal(
    resolveAgentConfig(merged, "docs").instructions,
    "WORKSPACE\n\nWrite docs.\n\nAGENT",
  );
});
