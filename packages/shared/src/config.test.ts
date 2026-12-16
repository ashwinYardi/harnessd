import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CODEX_EFFORTS,
  ConfigError,
  DEFAULT_AGENTS,
  DEFAULT_ARCHITECT,
  DEFAULT_SETTINGS,
  effortsOf,
  HARNESSES,
  isLiveQa,
  parseAgentSettings,
  parseConfigFile,
  resolveLinearStateName,
  resolveRoles,
  resolveTaskSource,
} from "./index.ts";

const FILE = "~/.harnessd/config.toml";

function rejects(value: unknown, message: string, scope?: "global" | "project" | "repo") {
  assert.throws(
    () => parseConfigFile(value, FILE, scope),
    (e: unknown) => e instanceof ConfigError && e.message === message,
  );
}

test("parseConfigFile accepts a full config", () => {
  const input = {
    limits: {
      max_concurrent: 5,
      max_parents: 2,
      budget_minutes: { S: 20, M: 90 },
      token_budget: { S: 1_000_000, M: 2_000_000 },
      cached_token_weight: 0.25,
      max_turns: { S: 40, M: 90 },
      qa_max_failures: 1,
      max_review_rounds: 4,
    },
    linear: { team_id: "MET", project: "harnessd" },
    slack: { channel: "#ops", summary_time: "18:30", time_zone: "Europe/Berlin" },
    merge: { protected_paths: ["infra/**"], label: "hold", method: "rebase" },
    qa: { setup_command: "", test_command: "make test" },
    daemon: { port: 4800, self_update: false },
    agents: {
      backend: {
        role: "backend",
        harness: "codex",
        model: "gpt-5",
        avatar: "avatars/backend.png",
        character: "unknown-custom-id",
        instructions: "Hi",
      },
    },
    mcp: {
      docs: { command: "npx", args: ["-y", "docs-mcp"], env: { TOKEN: "", MODE: "ro" } },
      bare: { command: "bare-mcp" },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
});

test("parseConfigFile accepts an empty file", () => {
  assert.deepEqual(parseConfigFile({}, FILE), {});
});

test("reviewer is the fifth role, on Codex by default (MET-222)", () => {
  const roles = resolveRoles();
  assert.deepEqual(Object.keys(roles), ["coordinator", "backend", "frontend", "qa", "reviewer"]);
  assert.equal(roles.reviewer?.kind, "reviewer");
  assert.equal(roles.coordinator?.kind, "coordinator");
  assert.equal(roles.qa?.kind, "qa");
  assert.equal(roles.backend?.kind, "builder");
  assert.equal(roles.frontend?.kind, "builder");
  assert.equal(roles.frontend?.skills.includes("impeccable"), true);
  assert.equal(roles.backend?.skills.includes("impeccable"), false);
  assert.deepEqual(DEFAULT_AGENTS.reviewer, {
    role: "reviewer",
    harness: "codex",
    model: "gpt-6.2-sol",
  });
  assert.deepEqual(parseConfigFile({ agents: { reviewer: { role: "reviewer" } } }, FILE), {
    agents: { reviewer: { role: "reviewer" } },
  });
});

test("an unknown harness names the file and key", () => {
  rejects(
    { agents: { backend: { harness: "vim" } } },
    `${FILE}: agents.backend.harness: expected one of claude-code, codex, antigravity, opencode, cursor, grok, got "vim"`,
  );
});

test("an agent's model may be empty: the harness default (review R2)", () => {
  assert.deepEqual(parseConfigFile({ agents: { backend: { model: "" } } }, FILE), {
    agents: { backend: { model: "" } },
  });
  assert.deepEqual(parseAgentSettings({ model: "" }, "agents/qa.md", "", false), { model: "" });
});

test("fallback_harness and fallback_model parse on an agent", () => {
  const input = {
    agents: {
      backend: { harness: "claude-code", fallback_harness: "codex", fallback_model: "gpt-5" },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
  assert.deepEqual(
    parseAgentSettings(
      { fallback_harness: "codex", fallback_model: "gpt-5" },
      "agents/qa.md",
      "",
      false,
    ),
    { fallback_harness: "codex", fallback_model: "gpt-5" },
  );
});

test("an unknown fallback_harness names the file and key", () => {
  rejects(
    { agents: { backend: { fallback_harness: "vim" } } },
    `${FILE}: agents.backend.fallback_harness: expected one of claude-code, codex, antigravity, opencode, cursor, grok, got "vim"`,
  );
  rejects(
    { agents: { backend: { fallback_model: 5 } } },
    `${FILE}: agents.backend.fallback_model: expected a string, got 5`,
  );
});

test("unknown keys are rejected with their path", () => {
  rejects(
    { limits: { max_concurent: 2 } },
    `${FILE}: limits.max_concurent: unknown key, expected one of max_projects, max_runs, max_concurrent, max_parents, budget_minutes, token_budget, cached_token_weight, max_turns, qa_max_failures, max_review_rounds`,
  );
  rejects(
    { colour: "red" },
    `${FILE}: colour: unknown key, expected one of limits, linear, slack, merge, qa, daemon, harnesses, secrets, agents, roles, mcp, skills, task_source, repos`,
  );
  rejects(
    { limits: { budget_minutes: { L: 300 } } },
    `${FILE}: limits.budget_minutes.L: unknown key, expected one of S, M`,
  );
});

test("limits.token_budget accepts S and M and rejects another key", () => {
  assert.deepEqual(parseConfigFile({ limits: { token_budget: { S: 10, M: 20 } } }, FILE), {
    limits: { token_budget: { S: 10, M: 20 } },
  });
  rejects(
    { limits: { token_budget: { L: 300 } } },
    `${FILE}: limits.token_budget.L: unknown key, expected one of S, M`,
  );
});

test("limits.max_turns has no default, and rejects a bad value", () => {
  assert.deepEqual(DEFAULT_SETTINGS.limits.max_turns, {});
  assert.deepEqual(parseConfigFile({ limits: { max_turns: { S: 40, M: 90 } } }, FILE), {
    limits: { max_turns: { S: 40, M: 90 } },
  });
  rejects(
    { limits: { max_turns: { L: 300 } } },
    `${FILE}: limits.max_turns.L: unknown key, expected one of S, M`,
  );
  rejects(
    { limits: { max_turns: { M: 0 } } },
    `${FILE}: limits.max_turns.M: expected an integer >= 1, got 0`,
  );
  rejects(
    { limits: { max_turns: { S: -1 } } },
    `${FILE}: limits.max_turns.S: expected an integer >= 1, got -1`,
  );
  rejects(
    { limits: { max_turns: { M: 1.5 } } },
    `${FILE}: limits.max_turns.M: expected an integer >= 1, got 1.5`,
  );
});

test("limits.max_parents defaults to 1 and rejects a non-positive or fractional value", () => {
  assert.equal(DEFAULT_SETTINGS.limits.max_parents, 1);
  assert.deepEqual(parseConfigFile({ limits: { max_parents: 3 } }, FILE), {
    limits: { max_parents: 3 },
  });
  rejects(
    { limits: { max_parents: 0 } },
    `${FILE}: limits.max_parents: expected an integer >= 1, got 0`,
  );
  rejects(
    { limits: { max_parents: -1 } },
    `${FILE}: limits.max_parents: expected an integer >= 1, got -1`,
  );
  rejects(
    { limits: { max_parents: 1.5 } },
    `${FILE}: limits.max_parents: expected an integer >= 1, got 1.5`,
  );
});

test("limits.max_review_rounds defaults to 6 and rejects a non-positive or fractional value", () => {
  assert.equal(DEFAULT_SETTINGS.limits.max_review_rounds, 6);
  assert.deepEqual(parseConfigFile({ limits: { max_review_rounds: 3 } }, FILE), {
    limits: { max_review_rounds: 3 },
  });
  rejects(
    { limits: { max_review_rounds: 0 } },
    `${FILE}: limits.max_review_rounds: expected an integer >= 1, got 0`,
  );
  rejects(
    { limits: { max_review_rounds: -1 } },
    `${FILE}: limits.max_review_rounds: expected an integer >= 1, got -1`,
  );
  rejects(
    { limits: { max_review_rounds: 1.5 } },
    `${FILE}: limits.max_review_rounds: expected an integer >= 1, got 1.5`,
  );
});

test("limits.cached_token_weight defaults to 0.1 and takes 0 to 1", () => {
  assert.equal(DEFAULT_SETTINGS.limits.cached_token_weight, 0.1);
  assert.deepEqual(parseConfigFile({ limits: { cached_token_weight: 0 } }, FILE), {
    limits: { cached_token_weight: 0 },
  });
  assert.deepEqual(parseConfigFile({ limits: { cached_token_weight: 1 } }, FILE), {
    limits: { cached_token_weight: 1 },
  });
  rejects(
    { limits: { cached_token_weight: 1.1 } },
    `${FILE}: limits.cached_token_weight: expected a number from 0 to 1, got 1.1`,
  );
  rejects(
    { limits: { cached_token_weight: -0.1 } },
    `${FILE}: limits.cached_token_weight: expected a number from 0 to 1, got -0.1`,
  );
  rejects(
    { limits: { cached_token_weight: "0.1" } },
    `${FILE}: limits.cached_token_weight: expected a number from 0 to 1, got "0.1"`,
  );
});

test("the token budget defaults are weighted tokens for one M build", () => {
  assert.deepEqual(DEFAULT_SETTINGS.limits.token_budget, { S: 3_000_000, M: 6_000_000 });
});

test("wrong types are rejected with their path", () => {
  rejects(
    { limits: { max_concurrent: 0 } },
    `${FILE}: limits.max_concurrent: expected an integer >= 1, got 0`,
  );
  rejects(
    { limits: { budget_minutes: { S: 1.5 } } },
    `${FILE}: limits.budget_minutes.S: expected an integer >= 1, got 1.5`,
  );
  rejects(
    { limits: { token_budget: { M: 0 } } },
    `${FILE}: limits.token_budget.M: expected an integer >= 1, got 0`,
  );
  rejects(
    { daemon: { port: 70_000 } },
    `${FILE}: daemon.port: expected a port from 0 to 65535, got 70000`,
  );
  rejects(
    { daemon: { port: "80" } },
    `${FILE}: daemon.port: expected a port from 0 to 65535, got "80"`,
  );
  rejects(
    { daemon: { self_update: "no" } },
    `${FILE}: daemon.self_update: expected true or false, got "no"`,
  );
  rejects({ slack: "#x" }, `${FILE}: slack: expected a table, got "#x"`);
  rejects({ qa: { test_command: "" } }, `${FILE}: qa.test_command: expected a non-empty string`);
  rejects({ qa: { setup_command: 1 } }, `${FILE}: qa.setup_command: expected a string, got 1`);
  rejects(
    { qa: { command: "x" } },
    `${FILE}: qa.command: unknown key, expected one of setup_command, test_command, kind, start, url, health, seed, build, env`,
  );
  rejects({ slack: { channel: "" } }, `${FILE}: slack.channel: expected a non-empty string`);
  rejects(
    { slack: { summary_time: "9pm" } },
    `${FILE}: slack.summary_time: expected a 24-hour time "HH:MM", got "9pm"`,
  );
  rejects(
    { slack: { summary_time: "24:00" } },
    `${FILE}: slack.summary_time: expected a 24-hour time "HH:MM", got "24:00"`,
  );
  rejects(
    { slack: { time_zone: "Mars/Olympus" } },
    `${FILE}: slack.time_zone: expected an IANA time zone such as "Asia/Kolkata", got "Mars/Olympus"`,
  );
  rejects(
    { slack: { webhook_url: "https://hooks.slack.com/x" } },
    `${FILE}: slack.webhook_url: unknown key, expected one of channel, summary_time, time_zone`,
  );
  rejects(
    { merge: { protected_paths: ["a", 3] } },
    `${FILE}: merge.protected_paths[1]: expected a string, got 3`,
  );
  rejects({ merge: { label: "" } }, `${FILE}: merge.label: expected a non-empty string`);
  rejects(
    { merge: { method: "fast-forward" } },
    `${FILE}: merge.method: expected one of squash, merge, rebase, got "fast-forward"`,
  );
  rejects(
    { merge: { labels: ["x"] } },
    `${FILE}: merge.labels: unknown key, expected one of protected_paths, label, method`,
  );
  // A role name is checked against the merged roles, not a fixed list, after the merge.
  assert.deepEqual(parseConfigFile({ agents: { qa: { role: "tester" } } }, FILE), {
    agents: { qa: { role: "tester" } },
  });
  rejects(
    { agents: { qa: { role: "Bad Role" } } },
    `${FILE}: agents.qa.role: expected a role name matching ^[a-z][a-z0-9-]{0,31}$, got "Bad Role"`,
  );
  rejects({ agents: { qa: [] } }, `${FILE}: agents.qa: expected a table, got an array`);
});

test("[roles.<name>] accepts kind, skills, instructions and areas (D-101)", () => {
  const input = {
    roles: {
      docs: {
        kind: "builder",
        skills: ["tdd", "domain-modeling"],
        instructions: "Write in STE.",
        areas: ["docs/**", "**/*.md"],
      },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
  assert.deepEqual(parseConfigFile(input, FILE, "project"), input);
  assert.deepEqual(parseConfigFile(input, FILE, "repo"), input);
  // An unknown key, an unknown kind and a bad role name are config errors.
  rejects(
    { roles: { docs: { kind: "builder", extra: true } } },
    `${FILE}: roles.docs.extra: unknown key, expected one of kind, skills, instructions, areas`,
  );
  rejects(
    { roles: { docs: { kind: "writer" } } },
    `${FILE}: roles.docs.kind: expected one of builder, reviewer, qa, advisor, architect, coordinator, got "writer"`,
  );
  rejects(
    { roles: { "Docs Role": { kind: "builder" } } },
    `${FILE}: roles.Docs Role: expected a role name matching ^[a-z][a-z0-9-]{0,31}$, got "Docs Role"`,
  );
  rejects({ roles: { docs: { skills: ["tdd"] } } }, `${FILE}: roles.docs.kind: required`);
});

test("the merge gate defaults cover every D-013 protected area", () => {
  const { merge } = DEFAULT_SETTINGS;
  assert.equal(merge.label, "needs-human");
  assert.equal(merge.method, "squash");
  for (const glob of [
    "**/auth/**",
    "**/payments/**",
    "**/*secret*",
    "**/.env",
    ".github/workflows/**",
    "docs/RELEASING.md",
    ".harnessd/config.toml",
    "**/CODEOWNERS",
  ]) {
    assert.ok(merge.protected_paths.includes(glob), glob);
  }
});

test("an agent avatar must be a non-empty string", () => {
  rejects(
    { agents: { qa: { avatar: "" } } },
    `${FILE}: agents.qa.avatar: expected a non-empty string`,
  );
  rejects({ agents: { qa: { avatar: 3 } } }, `${FILE}: agents.qa.avatar: expected a string, got 3`);
  assert.deepEqual(parseAgentSettings({ avatar: "qa.png" }, "agents/qa.md", "", false), {
    avatar: "qa.png",
  });
});

test("parseAgentSettings without a prefix reports bare keys", () => {
  assert.throws(
    () => parseAgentSettings({ harness: "vim" }, "agents/qa.md", "", false),
    /^ConfigError: agents\/qa\.md: harness: expected one of/,
  );
  assert.throws(
    () => parseAgentSettings({ instructions: "x" }, "agents/qa.md", "", false),
    /agents\/qa\.md: instructions: unknown key/,
  );
});

test("mcp servers are validated with their path", () => {
  rejects({ mcp: { docs: {} } }, `${FILE}: mcp.docs.command: required`);
  rejects(
    { mcp: { docs: { command: "x", cwd: "/" } } },
    `${FILE}: mcp.docs.cwd: unknown key, expected one of command, args, env`,
  );
  rejects(
    { mcp: { docs: { command: "x", args: "a b" } } },
    `${FILE}: mcp.docs.args: expected an array of strings, got "a b"`,
  );
  rejects(
    { mcp: { docs: { command: "x", env: { PORT: 80 } } } },
    `${FILE}: mcp.docs.env.PORT: expected a string, got 80`,
  );
  rejects(
    { mcp: { "my docs": { command: "x" } } },
    `${FILE}: mcp.my docs: server names may only use letters, digits, _ and -`,
  );
  rejects({ mcp: [] }, `${FILE}: mcp: expected a table, got an array`);
});

test("skill tables take enabled, upstream, commit and version", () => {
  const skills = {
    tdd: { upstream: "mattpocock/skills", commit: "abeeaf95660ba9e8b7c753eb38f441ca707a8823" },
    impeccable: { upstream: "pbakaus/impeccable", commit: "b49177d", version: "4.10.0" },
    research: { enabled: false },
  };
  assert.deepEqual(parseConfigFile({ skills }, FILE), { skills });
  rejects(
    { skills: { tdd: { enabled: "no" } } },
    `${FILE}: skills.tdd.enabled: expected true or false, got "no"`,
  );
  rejects(
    { skills: { tdd: { pin: "x" } } },
    `${FILE}: skills.tdd.pin: unknown key, expected one of enabled, upstream, commit, version`,
  );
  rejects(
    { skills: { tdd: { commit: "" } } },
    `${FILE}: skills.tdd.commit: expected a non-empty string`,
  );
});

test("parseConfigFile reads [harnesses.<id>] bin, and only for known harnesses", () => {
  assert.deepEqual(
    parseConfigFile({ harnesses: { "claude-code": { bin: "/opt/bin/claude" } } }, FILE).harnesses,
    { "claude-code": { bin: "/opt/bin/claude" } },
  );
  rejects(
    { harnesses: { cursorx: { bin: "/x" } } },
    `${FILE}: harnesses.cursorx: unknown key, expected one of ${HARNESSES.join(", ")}`,
  );
  rejects(
    { harnesses: { codex: { bin: "codex" } } },
    `${FILE}: harnesses.codex.bin: expected an absolute path`,
  );
  assert.deepEqual(DEFAULT_SETTINGS.harnesses, {});
});

test("parseConfigFile reads [secrets.<service>] references, never a value (MET-33)", () => {
  assert.deepEqual(
    parseConfigFile(
      {
        secrets: {
          linear: { api_key: "op://Private/Linear/credential" },
          slack: { webhook_url: "env:MY_SLACK_HOOK" },
        },
      },
      FILE,
    ).secrets,
    {
      linear: { api_key: "op://Private/Linear/credential" },
      slack: { webhook_url: "env:MY_SLACK_HOOK" },
    },
  );
  assert.deepEqual(
    parseConfigFile({ secrets: { linear: { api_key: "op://v/item/section/field" } } }, FILE)
      .secrets,
    { linear: { api_key: "op://v/item/section/field" } },
  );
  rejects(
    { secrets: { github: { token: "env:GH" } } },
    `${FILE}: secrets.github: unknown key, expected one of linear, slack`,
  );
  rejects(
    { secrets: { linear: { token: "env:GH" } } },
    `${FILE}: secrets.linear.token: unknown key, expected one of api_key`,
  );
  // A value in config.toml is refused, and the error never repeats it.
  for (const value of ["lin_api_supersecret123", "op://only-vault", "env:1BAD", "env:A B"]) {
    assert.throws(
      () => parseConfigFile({ secrets: { linear: { api_key: value } } }, FILE),
      (e: unknown) =>
        e instanceof ConfigError &&
        !e.message.includes(value) &&
        e.message ===
          `${FILE}: secrets.linear.api_key: expected a reference such as "op://vault/item/field" or "env:NAME"; save a value in Settings, Connections`,
    );
  }
  assert.throws(
    () => parseConfigFile({ secrets: { linear: { api_key: 42 } } }, FILE),
    (e: unknown) => e instanceof ConfigError && /expected a reference/.test(e.message),
  );
});

test("qa parses a web, an api and a cli product (MET-177)", () => {
  const web = {
    setup_command: "",
    test_command: "pnpm test",
    kind: "web",
    start: "pnpm dev --port {port}",
    url: "http://127.0.0.1:{port}",
    health: "/api/health",
    build: "pnpm build",
    seed: "pnpm seed",
    env: ["DATABASE_URL", "NEXT_PUBLIC_MODE"],
  };
  const api = {
    kind: "api",
    start: "go run ./cmd/server -port {port}",
    url: "http://localhost:{port}/health",
    health: "/health",
  };
  const cli = { kind: "cli", start: "node dist/cli.js" };
  assert.deepEqual(parseConfigFile({ qa: web }, FILE), { qa: web });
  assert.deepEqual(parseConfigFile({ qa: api }, FILE), { qa: api });
  assert.deepEqual(parseConfigFile({ qa: cli }, FILE), { qa: cli });
  // A cli may also check health once after build and seed.
  const cliHealth = {
    kind: "cli",
    start: "node dist/cli.js",
    health: "node dist/cli.js --version",
  };
  assert.deepEqual(parseConfigFile({ qa: cliHealth }, FILE), { qa: cliHealth });
});

test("qa keeps the setup and test defaults, and off by default (MET-177)", () => {
  assert.deepEqual(DEFAULT_SETTINGS.qa, {
    setup_command: "pnpm install --frozen-lockfile --prefer-offline",
    test_command: "pnpm test",
  });
  assert.equal(isLiveQa(DEFAULT_SETTINGS.qa), false);
  assert.equal(isLiveQa({}), false);
  assert.equal(isLiveQa({ kind: "web" }), true);
  assert.deepEqual(parseConfigFile({ qa: { kind: "cli", start: "x" } }, FILE), {
    qa: { kind: "cli", start: "x" },
  });
});

test("a bad qa table is rejected with its key path (MET-177)", () => {
  const web = { kind: "web", start: "pnpm dev", url: "http://localhost:{port}", health: "/" };
  rejects(
    { qa: { ...web, kind: "desktop" } },
    `${FILE}: qa.kind: expected one of web, api, cli, got "desktop"`,
  );
  rejects({ qa: { ...web, kind: 1 } }, `${FILE}: qa.kind: expected one of web, api, cli, got 1`);
  // A web or api url needs the port placeholder.
  rejects(
    { qa: { ...web, url: "http://localhost:3000" } },
    `${FILE}: qa.url: expected a URL with a {port} placeholder, got "http://localhost:3000"`,
  );
  rejects(
    { qa: { kind: "api", start: "x", url: "http://localhost", health: "/" } },
    `${FILE}: qa.url: expected a URL with a {port} placeholder, got "http://localhost"`,
  );
  // cli forbids url and requires start.
  rejects(
    { qa: { kind: "cli", start: "x", url: "http://localhost:{port}" } },
    `${FILE}: qa.url: not allowed with kind cli`,
  );
  rejects({ qa: { kind: "cli" } }, `${FILE}: qa.start: required for kind cli`);
  // web and api require start, url and health.
  for (const kind of ["web", "api"]) {
    rejects({ qa: { kind } }, `${FILE}: qa.start: required for kind ${kind}`);
    rejects({ qa: { kind, start: "x" } }, `${FILE}: qa.url: required for kind ${kind}`);
    rejects(
      { qa: { kind, start: "x", url: "http://localhost:{port}" } },
      `${FILE}: qa.health: required for kind ${kind}`,
    );
  }
  // An empty string, a wrong type and an unknown key.
  rejects({ qa: { ...web, start: " " } }, `${FILE}: qa.start: expected a non-empty string`);
  rejects({ qa: { ...web, health: "" } }, `${FILE}: qa.health: expected a non-empty string`);
  rejects({ qa: { ...web, seed: "" } }, `${FILE}: qa.seed: expected a non-empty string`);
  rejects({ qa: { ...web, build: 3 } }, `${FILE}: qa.build: expected a string, got 3`);
  rejects({ qa: { ...web, url: 8 } }, `${FILE}: qa.url: expected a string, got 8`);
  rejects(
    { qa: { ...web, timeout: 5 } },
    `${FILE}: qa.timeout: unknown key, expected one of setup_command, test_command, kind, start, url, health, seed, build, env`,
  );
  // env is a list of variable names, not values.
  rejects(
    { qa: { ...web, env: "PORT" } },
    `${FILE}: qa.env: expected an array of strings, got "PORT"`,
  );
  rejects(
    { qa: { ...web, env: ["DATABASE_URL", "port"] } },
    `${FILE}: qa.env[1]: expected a variable name matching [A-Z_][A-Z0-9_]*, got "port"`,
  );
  rejects(
    { qa: { ...web, env: ["1BAD"] } },
    `${FILE}: qa.env[0]: expected a variable name matching [A-Z_][A-Z0-9_]*, got "1BAD"`,
  );
  // A run key without kind is an error, so QA never silently runs the product.
  for (const [key, value] of [
    ["start", "x"],
    ["url", "http://localhost:{port}"],
    ["health", "/"],
    ["seed", "x"],
    ["build", "x"],
    ["env", ["PORT"]],
  ] as const) {
    rejects({ qa: { [key]: value } }, `${FILE}: qa.${key}: requires qa.kind`);
  }
});

test("self-update defaults to on and requires a boolean", () => {
  assert.equal(DEFAULT_SETTINGS.daemon.self_update, true);
  rejects(
    { daemon: { self_update: "false" } },
    `${FILE}: daemon.self_update: expected true or false, got "false"`,
  );
});

test("an agent takes an optional effort and skills list (MET-343)", () => {
  const input = {
    agents: {
      backend: { harness: "claude-code", effort: "high", skills: ["tdd", "codebase-design"] },
      reviewer: { harness: "codex", effort: "xhigh" },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
  // An empty effort clears a lower layer's effort, like an empty model.
  assert.deepEqual(parseConfigFile({ agents: { qa: { effort: "" } } }, FILE), {
    agents: { qa: { effort: "" } },
  });
  assert.deepEqual(parseAgentSettings({ effort: "low", skills: [] }, "agents/qa.md", "", false), {
    effort: "low",
    skills: [],
  });
});

test("an agent takes an optional level, junior or senior only (MET-1073)", () => {
  const input = {
    agents: {
      backend: { harness: "claude-code", level: "junior" },
      reviewer: { harness: "codex", level: "senior" },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
  assert.deepEqual(parseAgentSettings({ level: "junior" }, "agents/qa.md", "", false), {
    level: "junior",
  });
  rejects(
    { agents: { backend: { level: "mid" } } },
    `${FILE}: agents.backend.level: expected one of junior, senior, got "mid"`,
  );
});

test("an effort outside the harness's effort list is a config error (MET-343)", () => {
  rejects(
    { agents: { backend: { harness: "claude-code", effort: "ultra" } } },
    `${FILE}: agents.backend.effort: expected one of low, medium, high, xhigh, max, got "ultra"`,
  );
  rejects(
    { agents: { backend: { harness: "opencode", effort: "high" } } },
    `${FILE}: agents.backend.effort: opencode has no effort levels; pick one with the model's #variant`,
  );
  rejects(
    { agents: { backend: { skills: "tdd" } } },
    `${FILE}: agents.backend.skills: expected an array of strings, got "tdd"`,
  );
});

test("[harnesses.<id>] takes a harness default model and effort (MET-343)", () => {
  const input = {
    harnesses: {
      "claude-code": { model: "opus", effort: "high" },
      codex: { bin: "/opt/bin/codex", model: "gpt-6.2-sol", effort: "ultra" },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
  rejects(
    { harnesses: { codex: { effort: "huge" } } },
    `${FILE}: harnesses.codex.effort: expected one of ${CODEX_EFFORTS.join(", ")}, got "huge"`,
  );
  rejects(
    { harnesses: { opencode: { effort: "high" } } },
    `${FILE}: harnesses.opencode.effort: opencode has no effort levels; pick one with the model's #variant`,
  );
});

test("an old config without effort, skills or harness defaults loads unchanged (MET-343)", () => {
  const old = {
    harnesses: { "claude-code": { bin: "/opt/bin/claude" } },
    agents: {
      backend: { harness: "claude-code", model: "opus", instructions: "Be brief." },
      reviewer: { harness: "codex", model: "gpt-6.2-sol" },
    },
  };
  assert.deepEqual(parseConfigFile(old, FILE), old);
});

test("each harness's effort list comes from its CLI's own levels (MET-343)", () => {
  assert.deepEqual(effortsOf("claude-code"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortsOf("codex"), [...CODEX_EFFORTS]);
  assert.deepEqual(effortsOf("opencode"), []);
});

test("fallbacks parses as an ordered list of steps (D-085)", () => {
  const input = {
    agents: {
      backend: {
        fallbacks: [{ harness: "codex", model: "gpt-6.2-sol" }, { harness: "claude-code" }],
      },
      qa: { fallbacks: [] },
    },
  };
  assert.deepEqual(parseConfigFile(input, FILE), input);
});

test("fallbacks errors name the file and key (D-085)", () => {
  rejects(
    { agents: { backend: { fallbacks: [{ harness: "codex" }], fallback_harness: "codex" } } },
    `${FILE}: agents.backend.fallbacks: set either fallbacks or fallback_harness and fallback_model, not both`,
  );
  rejects(
    { agents: { backend: { fallbacks: [{ harness: "codex" }, { harness: "codex" }] } } },
    `${FILE}: agents.backend.fallbacks[1].harness: codex is already in the list`,
  );
  rejects(
    { agents: { backend: { fallbacks: [{ harness: "codex", effort: "high" }] } } },
    `${FILE}: agents.backend.fallbacks[0].effort: unknown key, expected one of harness, model`,
  );
  rejects(
    { agents: { backend: { fallbacks: [{ model: "x" }] } } },
    `${FILE}: agents.backend.fallbacks[0].harness: required`,
  );
  rejects(
    { agents: { backend: { fallbacks: [{ harness: "vim" }] } } },
    `${FILE}: agents.backend.fallbacks[0].harness: expected one of claude-code, codex, antigravity, opencode, cursor, grok, got "vim"`,
  );
  rejects(
    { agents: { backend: { fallbacks: [{ harness: "codex", model: 5 }] } } },
    `${FILE}: agents.backend.fallbacks[0].model: expected a string, got 5`,
  );
});

test("task_source parses linear and markdown, and rejects any other value (D-087)", () => {
  assert.equal(parseConfigFile({ task_source: "linear" }, FILE).task_source, "linear");
  assert.equal(parseConfigFile({ task_source: "markdown" }, FILE).task_source, "markdown");
  assert.equal(parseConfigFile({}, FILE).task_source, undefined);
  rejects(
    { task_source: "jira" },
    `${FILE}: task_source: expected one of linear, markdown, got "jira"`,
  );
  rejects({ task_source: 3 }, `${FILE}: task_source: expected one of linear, markdown, got 3`);
});

test("repos is a Project-only list of absolute, resolved paths (D-091)", () => {
  assert.deepEqual(parseConfigFile({ repos: ["/work/app", "/work/api"] }, FILE, "project"), {
    repos: ["/work/app", "/work/api"],
  });
  for (const scope of ["global", "repo"] as const) {
    rejects({ repos: ["/work/app"] }, `${FILE}: repos: only valid in a Project config.toml`, scope);
  }
  rejects(
    { repos: ["work/app"] },
    `${FILE}: repos[0]: expected an absolute path, got "work/app"`,
    "project",
  );
  rejects(
    { repos: "work/app" },
    `${FILE}: repos: expected an array of strings, got "work/app"`,
    "project",
  );
  rejects({ repos: ["/work/app", 3] }, `${FILE}: repos[1]: expected a string, got 3`, "project");
});

test("a Project config.toml may not set secrets, qa or merge (D-030, D-013, D-091)", () => {
  rejects(
    { secrets: { linear: { api_key: "env:MY_KEY" } } },
    `${FILE}: secrets: not allowed in a Project config.toml; secrets stay global (D-030)`,
    "project",
  );
  rejects(
    { qa: { test_command: "pnpm test" } },
    `${FILE}: qa: not allowed in a Project config.toml; [qa] stays in the repo layer`,
    "project",
  );
  rejects(
    { merge: { method: "merge" } },
    `${FILE}: merge: not allowed in a Project config.toml; the merge gate stays in the repo layer`,
    "project",
  );
  // The same tables still parse in the global and repo layers.
  assert.deepEqual(parseConfigFile({ qa: { test_command: "pnpm test" } }, FILE, "repo"), {
    qa: { test_command: "pnpm test" },
  });
  assert.deepEqual(parseConfigFile({ merge: { method: "merge" } }, FILE, "global"), {
    merge: { method: "merge" },
  });
});

test("resolveTaskSource: explicit wins, else linear with a team_id or project, else markdown", () => {
  assert.equal(resolveTaskSource({ linear: {} }), "markdown");
  assert.equal(resolveTaskSource({ linear: { team_id: "MET" } }), "linear");
  assert.equal(resolveTaskSource({ linear: { project: "harnessd" } }), "linear");
  assert.equal(
    resolveTaskSource({ task_source: "markdown", linear: { team_id: "MET" } }),
    "markdown",
  );
  assert.equal(resolveTaskSource({ task_source: "linear", linear: {} }), "linear");
  assert.equal(resolveTaskSource(DEFAULT_SETTINGS), "markdown");
});

test("the [linear] mapping keys parse in a Project or repo layer, and an old config is unchanged", () => {
  const input = {
    linear: {
      team_id: "MET",
      project: "harnessd",
      milestone: "v1",
      states: {
        ready: "Todo",
        in_progress: "Doing",
        done: "Shipped",
        needs_input: "Blocked",
      },
      area_labels: ["area:api", "area:ui"],
      adopted: false,
      adopted_at: "2026-12-06T10:00:00.000Z",
    },
  };
  for (const scope of ["global", "project", "repo"] as const) {
    assert.deepEqual(parseConfigFile(input, FILE, scope), input, scope);
  }
  // None of the new keys: the parsed config is exactly as before.
  assert.deepEqual(parseConfigFile({ linear: { team_id: "MET" } }, FILE), {
    linear: { team_id: "MET" },
  });
});

test("the [linear] title pattern and body template parse, and none is an empty string (MET-460)", () => {
  assert.deepEqual(
    parseConfigFile(
      {
        linear: {
          title_pattern: "[Area] Title",
          body_template: "## Goal\n\n## Done when",
        },
      },
      FILE,
    ),
    {
      linear: {
        title_pattern: "[Area] Title",
        body_template: "## Goal\n\n## Done when",
      },
    },
  );
  // An adoption writes "" for a field the owner did not confirm, so it must parse.
  assert.deepEqual(parseConfigFile({ linear: { title_pattern: "", body_template: "" } }, FILE), {
    linear: { title_pattern: "", body_template: "" },
  });
});

test("an empty [linear] project or milestone is none, so it clears a global value (MET-460 R7)", () => {
  assert.deepEqual(parseConfigFile({ linear: { project: "", milestone: "" } }, FILE), {
    linear: { project: "", milestone: "" },
  });
});

test("the [linear] pending marker parses only as a boolean (MET-460 R3)", () => {
  assert.deepEqual(parseConfigFile({ linear: { adopted: false } }, FILE), {
    linear: { adopted: false },
  });
  rejects(
    { linear: { adopted: "no" } },
    `${FILE}: linear.adopted: expected true or false, got "no"`,
  );
});

test("an unknown [linear.states] key or a non-string value is a config error", () => {
  rejects(
    { linear: { states: { blocked: "Blocked" } } },
    `${FILE}: linear.states.blocked: unknown key, expected one of backlog, ready, in_progress, in_review, done, needs_input, canceled`,
  );
  rejects(
    { linear: { states: { ready: 3 } } },
    `${FILE}: linear.states.ready: expected a string, got 3`,
  );
  rejects(
    { linear: { states: { ready: "" } } },
    `${FILE}: linear.states.ready: expected a non-empty string`,
  );
  rejects(
    { linear: { adopted_at: "yesterday" } },
    `${FILE}: linear.adopted_at: expected an ISO time, got "yesterday"`,
  );
});

test("resolveLinearStateName keeps today's name for a missing key and passes another name through", () => {
  assert.equal(resolveLinearStateName(undefined, "Ready"), "Ready");
  assert.equal(resolveLinearStateName({ needs_input: "Blocked" }, "Needs input"), "Blocked");
  assert.equal(resolveLinearStateName({ needs_input: "Blocked" }, "Ready"), "Ready");
  assert.equal(resolveLinearStateName({ ready: "Todo" }, "Doing"), "Doing");
});

test("[roles.architect] kind architect parses and DEFAULT_ARCHITECT is the new Project default (D-109)", () => {
  const input = { roles: { architect: { kind: "architect", skills: ["tdd"] } } };
  assert.deepEqual(parseConfigFile(input, FILE), input);
  assert.deepEqual(DEFAULT_ARCHITECT, {
    role: "architect",
    harness: "claude-code",
    model: "opus",
    effort: "high",
  });
});
