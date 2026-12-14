import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  loadRepoTools,
  parseWorkspacePackages,
  providesBin,
  shellSegments,
  testRunner,
  unknownRunner,
  unknownRunners,
} from "./repo-tools.ts";

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

/**
 * A fixture monorepo: a root with a test script and only a declared turbo, and two
 * packages. The daemon has a `node --test` script and an installed tsc. The legacy package
 * is not installed and declares eslint only.
 */
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "harnessd-repo-tools-"));
  await writeJson(join(root, "package.json"), {
    name: "fixture-monorepo",
    scripts: { test: "turbo run test", build: "turbo run build" },
    devDependencies: { turbo: "2.11.13" },
  });
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  await writeJson(join(root, "packages", "daemon", "package.json"), {
    name: "@fixture/daemon",
    scripts: { test: "node --test 'src/**/*.test.ts'", build: "tsc" },
    dependencies: { "@fixture/shared": "workspace:*" },
    devDependencies: { typescript: "^5" },
  });
  await mkdir(join(root, "packages", "daemon", "node_modules", ".bin"), { recursive: true });
  await writeFile(join(root, "packages", "daemon", "node_modules", ".bin", "tsc"), "");
  await writeJson(join(root, "packages", "legacy", "package.json"), {
    name: "@fixture/legacy",
    scripts: { test: "node --test" },
    devDependencies: { eslint: "^9" },
  });
  await writeJson(join(root, "packages", "ui", "package.json"), {
    name: "@fixture/ui",
    scripts: { test: "vitest" },
  });
  await mkdir(join(root, "packages", "ui", "node_modules"), { recursive: true });
  // A directory without a package.json is not a package.
  await mkdir(join(root, "packages", "empty"), { recursive: true });
  return root;
}

test("loadRepoTools reads the root and workspace scripts, deps and installed bins (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    assert.equal(tools.root.name, "fixture-monorepo");
    assert.deepEqual(tools.root.scripts, {
      test: "turbo run test",
      build: "turbo run build",
    });
    assert.deepEqual(tools.root.dependencies, {});
    assert.deepEqual(tools.root.devDependencies, { turbo: "2.11.13" });
    assert.equal(tools.root.installed, false);
    assert.deepEqual(tools.root.bins, []);

    assert.deepEqual(
      tools.packages.map((pkg) => pkg.name),
      ["@fixture/daemon", "@fixture/legacy", "@fixture/ui"],
    );
    const daemon = tools.packages.find((pkg) => pkg.name === "@fixture/daemon");
    assert.deepEqual(daemon?.scripts, {
      test: "node --test 'src/**/*.test.ts'",
      build: "tsc",
    });
    assert.deepEqual(daemon?.dependencies, { "@fixture/shared": "workspace:*" });
    assert.deepEqual(daemon?.devDependencies, { typescript: "^5" });
    assert.equal(daemon?.installed, true);
    assert.deepEqual(daemon?.bins, ["tsc"]);

    const ui = tools.packages.find((pkg) => pkg.name === "@fixture/ui");
    assert.equal(ui?.installed, true);
    assert.deepEqual(ui?.bins, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRepoTools falls back to packages/* and tolerates a bare repo (MET-270)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-repo-tools-bare-"));
  try {
    await writeJson(join(root, "package.json"), { name: "bare" });
    await writeJson(join(root, "packages", "a", "package.json"), { name: "a" });
    assert.deepEqual(
      (await loadRepoTools(root)).packages.map((pkg) => pkg.name),
      ["a"],
    );
    const missing = await loadRepoTools(join(root, "missing"));
    assert.equal(missing.root.name.endsWith("missing"), true);
    assert.deepEqual(missing.packages, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseWorkspacePackages reads a block or inline list (MET-270)", () => {
  assert.deepEqual(parseWorkspacePackages('packages:\n  - "packages/*"\n  - apps/*\n'), [
    "packages/*",
    "apps/*",
  ]);
  assert.deepEqual(parseWorkspacePackages('packages: ["packages/*", apps/*]\n'), [
    "packages/*",
    "apps/*",
  ]);
  assert.deepEqual(parseWorkspacePackages('packages: ["packages/{api,cli}", "apps/[ab]"]\n'), [
    "packages/{api,cli}",
    "apps/[ab]",
  ]);
  assert.deepEqual(parseWorkspacePackages("catalog:\n  react: ^19\n"), []);
});

test("testRunner takes the target package's test script, else the root's (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    assert.deepEqual(testRunner(tools, "@fixture/daemon"), {
      runner: "node --test",
      package: "@fixture/daemon",
    });
    assert.deepEqual(testRunner(tools), { runner: "turbo", package: "fixture-monorepo" });
    assert.deepEqual(testRunner(tools, "missing"), {
      runner: "turbo",
      package: "fixture-monorepo",
    });
    assert.equal(testRunner({ root: tools.root, packages: [] }, "missing")?.runner, "turbo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unknownRunner checks exec, filter, npx and npm run forms (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    const rejects = [
      "pnpm exec vitest run x",
      "pnpm --filter @fixture/daemon exec vitest run x",
      "pnpm -F @fixture/daemon exec vitest run x",
      "npx --yes vitest run x",
      "npx vitest",
    ];
    for (const command of rejects) {
      assert.equal(unknownRunner(tools, command)?.bin, "vitest", command);
    }
    const filtered = unknownRunner(tools, "pnpm --filter @fixture/daemon exec vitest run x");
    assert.deepEqual(filtered?.runner, { runner: "node --test", package: "@fixture/daemon" });

    const passes = [
      "node --test 'src/**/*.test.ts'",
      "pnpm test",
      "pnpm exec node --test x",
      "pnpm exec turbo run test",
      "pnpm --filter @fixture/daemon exec tsc --noEmit",
      "npx --yes turbo run test",
      "npm run test",
      "npm run build",
      "git status",
    ];
    for (const command of passes) {
      assert.equal(unknownRunner(tools, command), undefined, command);
    }
    assert.equal(unknownRunner(tools, "npm run missing")?.bin, "missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("providesBin falls back to declared deps only when node_modules is missing (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    const daemon = tools.packages.find((pkg) => pkg.name === "@fixture/daemon");
    const legacy = tools.packages.find((pkg) => pkg.name === "@fixture/legacy");
    assert.ok(daemon !== undefined && legacy !== undefined);
    assert.equal(providesBin(daemon, "tsc"), true);
    assert.equal(providesBin(daemon, "vitest"), false);
    assert.equal(providesBin(daemon, "node"), true);
    // eslint is declared but not installed: the fallback keeps it provided.
    assert.equal(providesBin(legacy, "eslint"), true);
    assert.equal(unknownRunner(tools, "pnpm --filter @fixture/legacy exec eslint ."), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shell quoting keeps words and quoted separators whole (MET-270)", () => {
  const segments = shellSegments("node --test 'a && b.test.ts' && npm run \"test\"");
  assert.equal(segments.length, 2, JSON.stringify(segments));
  assert.deepEqual(segments[0]?.words, ["node", "--test", "a && b.test.ts"]);
  assert.deepEqual(segments[1]?.words, ["npm", "run", "test"]);
  assert.equal(segments[1]?.text, 'npm run "test"');
  assert.deepEqual(shellSegments('pnpm --filter="@fixture/daemon" exec tsc')[0]?.words, [
    "pnpm",
    "--filter=@fixture/daemon",
    "exec",
    "tsc",
  ]);
  // Backslash escapes and the other operators also separate outside quotes only.
  assert.deepEqual(
    shellSegments("a\\ b; c || d | e\nf").map((segment) => segment.words),
    [["a b"], ["c"], ["d"], ["e"], ["f"]],
  );
});

test("unknownRunner resolves quoted script names and quoted filters (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    assert.equal(unknownRunner(tools, 'npm run "test"'), undefined);
    assert.equal(unknownRunner(tools, 'pnpm --filter "@fixture/daemon" exec tsc'), undefined);
    assert.equal(unknownRunner(tools, "pnpm --filter=@fixture/daemon exec tsc"), undefined);
    assert.deepEqual(unknownRunner(tools, 'pnpm --filter "@fixture/daemon" exec vitest'), {
      bin: "vitest",
      runner: { runner: "node --test", package: "@fixture/daemon" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inherited object keys are not scripts or dependencies (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    for (const command of [
      "npm run constructor",
      "npm run toString",
      "pnpm exec toString",
      "pnpm exec hasOwnProperty",
    ]) {
      assert.equal(unknownRunner(tools, command)?.bin, command.split(" ").at(-1), command);
    }
    // A script that is declared still passes.
    assert.equal(unknownRunner(tools, "npm run build"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("double quotes escape only the POSIX characters (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    // The backslash before s is literal, so this names the missing script te\st.
    assert.equal(unknownRunner(tools, 'npm run "te\\st"')?.bin, "te\\st");
    assert.deepEqual(shellSegments('npm run "te\\st"')[0]?.words, ["npm", "run", "te\\st"]);
    assert.equal(unknownRunner(tools, 'npm run "test"'), undefined);
    // Unquoted, the backslash escapes s: the word is test and the script exists.
    assert.deepEqual(shellSegments("npm run te\\st")[0]?.words, ["npm", "run", "test"]);
    assert.equal(unknownRunner(tools, "npm run te\\st"), undefined);
    assert.deepEqual(shellSegments('npm run "te\\"st"')[0]?.words, ["npm", "run", 'te"st']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a shell comment ends the command before a pipe (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    assert.deepEqual(
      unknownRunners(tools, "npm run test # compare with the old runner | npx vitest"),
      [],
    );
    assert.deepEqual(
      unknownRunners(tools, "npm run test | npx vitest").map((error) => error.bin),
      ["vitest"],
    );
    assert.deepEqual(
      shellSegments('node --test "a|b.test.ts"').map((segment) => segment.words),
      [["node", "--test", "a|b.test.ts"]],
    );
    assert.equal(unknownRunner(tools, 'node --test "a|b.test.ts"'), undefined);
    // A # inside a word is not a comment.
    assert.deepEqual(shellSegments("npm run test#not-a-comment")[0]?.words, [
      "npm",
      "run",
      "test#not-a-comment",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a backslash-newline continues a command without an empty word (MET-270)", async () => {
  const root = await fixture();
  try {
    const tools = await loadRepoTools(root);
    const command = "pnpm \\\n    --filter @fixture/daemon exec vitest run x";
    assert.deepEqual(shellSegments(command)[0]?.words, [
      "pnpm",
      "--filter",
      "@fixture/daemon",
      "exec",
      "vitest",
      "run",
      "x",
    ]);
    assert.deepEqual(unknownRunner(tools, command), {
      bin: "vitest",
      runner: { runner: "node --test", package: "@fixture/daemon" },
    });
    // The continuation inside a word joins the two halves.
    assert.deepEqual(shellSegments("pnpm\\\nexec tsc")[0]?.words, ["pnpmexec", "tsc"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace braces and classes resolve a package-local bin (MET-270)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-repo-tools-glob-"));
  try {
    await writeJson(join(root, "package.json"), { name: "glob-monorepo" });
    // The inline form also has to survive the comma inside the quoted braces.
    await writeFile(
      join(root, "pnpm-workspace.yaml"),
      'packages: ["packages/{api,cli}", "apps/[ab]"]\n',
    );
    await writeJson(join(root, "packages", "api", "package.json"), { name: "@glob/api" });
    await writeJson(join(root, "packages", "cli", "package.json"), { name: "@glob/cli" });
    await mkdir(join(root, "packages", "cli", "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, "packages", "cli", "node_modules", ".bin", "local-cli"), "");
    await writeJson(join(root, "apps", "a", "package.json"), { name: "@glob/a" });
    await mkdir(join(root, "apps", "a", "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, "apps", "a", "node_modules", ".bin", "local-a"), "");
    await writeJson(join(root, "apps", "b", "package.json"), { name: "@glob/b" });
    await writeJson(join(root, "apps", "c", "package.json"), { name: "@glob/c" });

    const tools = await loadRepoTools(root);
    assert.deepEqual(
      tools.packages.map((pkg) => pkg.name),
      ["@glob/a", "@glob/b", "@glob/api", "@glob/cli"],
    );
    assert.equal(unknownRunner(tools, "pnpm --filter @glob/cli exec local-cli"), undefined);
    assert.equal(unknownRunner(tools, "pnpm --filter @glob/a exec local-a"), undefined);
    assert.equal(unknownRunner(tools, "pnpm --filter @glob/c exec local-c")?.bin, "local-c");
    assert.equal(
      unknownRunner(tools, "pnpm --filter @glob/cli exec missing-cli")?.bin,
      "missing-cli",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("package.json workspaces supply the globs when pnpm-workspace.yaml is missing (MET-270)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-repo-tools-apps-"));
  try {
    await writeJson(join(root, "package.json"), { name: "apps-monorepo", workspaces: ["apps/*"] });
    await writeJson(join(root, "apps", "worker", "package.json"), { name: "@apps/worker" });
    await mkdir(join(root, "apps", "worker", "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, "apps", "worker", "node_modules", ".bin", "worker-cli"), "");
    const tools = await loadRepoTools(root);
    assert.deepEqual(
      tools.packages.map((pkg) => pkg.name),
      ["@apps/worker"],
    );
    assert.equal(unknownRunner(tools, "pnpm --filter @apps/worker exec worker-cli"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("this repo's design detector is a Verify command the plan check accepts (MET-1060)", async () => {
  const repoRoot = join(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "..");
  const tools = await loadRepoTools(repoRoot);
  assert.deepEqual(unknownRunners(tools, "pnpm design:detect"), []);
  assert.equal(
    unknownRunners(tools, "npx impeccable detect packages/ui/app/src")[0]?.bin,
    "impeccable",
  );
});
