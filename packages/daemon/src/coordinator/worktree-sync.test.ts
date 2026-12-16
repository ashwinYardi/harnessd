import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RUN_FILES } from "../sync/generate.ts";
import { excludeLine, syncWorktree, withheldSkills } from "./worktree-sync.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

/**
 * A main repo with a `.harnessd/` layer, a worktree of it that tracks AGENTS.md, a
 * global folder with one skill, and an owner's global excludes file.
 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-wtsync-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await writeFile(join(repo, ".harnessd", "AGENTS.md"), "Workspace rules.\n");
  await writeFile(join(repo, "AGENTS.md"), "Committed by hand.\n");
  await writeFile(join(repo, ".gitignore"), ".harnessd/\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "AGENTS.md", ".gitignore"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  await mkdir(join(globalDir, "skills", "tdd"), { recursive: true });
  await writeFile(
    join(globalDir, "skills", "tdd", "SKILL.md"),
    "---\nname: tdd\n---\nRed first.\n",
  );
  const worktree = join(root, "wt");
  git(repo, ["worktree", "add", "-q", "-b", "met-1", worktree]);
  const ownerIgnore = join(root, "owner-ignore");
  await writeFile(ownerIgnore, "*.swp\n");
  git(worktree, ["config", "core.excludesFile", ownerIgnore]);
  return { root, repo, globalDir, worktree, ownerIgnore };
}

test("sync writes the pack into the worktree and git status stays clean", async () => {
  const f = await fixture();
  const { env, changed, excludesFile } = await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "MET-1-1",
    // Use the fixture repo's excludes even when a builder run sets its own.
    env: { ...process.env, GIT_CONFIG_COUNT: "0" },
  });
  assert.ok(changed.includes(".claude/skills/tdd/SKILL.md"));
  // MET-286: the worktree tracks AGENTS.md, so sync leaves the committed file as it is.
  assert.ok(!changed.includes("AGENTS.md"));
  assert.equal(await readFile(join(f.worktree, "AGENTS.md"), "utf8"), "Committed by hand.\n");
  // Outside the worktree, under the global state folder.
  assert.ok(excludesFile.startsWith(join(f.globalDir, "state")));
  assert.equal(git(f.worktree, ["status", "--porcelain", "--untracked-files=all"], env), "");
  // The owner's own excludes still apply.
  await writeFile(join(f.worktree, "x.swp"), "");
  assert.equal(git(f.worktree, ["status", "--porcelain", "--untracked-files=all"], env), "");
  // A real change still shows.
  await writeFile(join(f.worktree, "src.ts"), "x\n");
  assert.equal(git(f.worktree, ["status", "--porcelain"], env), "?? src.ts\n");
  // `git add -A` does not pick the generated files up.
  git(f.worktree, ["add", "-A"], env);
  assert.equal(git(f.worktree, ["diff", "--cached", "--name-only"], env), "src.ts\n");
});

test("nothing shared changes: not .git/info/exclude, not the repo config", async () => {
  const f = await fixture();
  const commonDir = git(f.repo, ["rev-parse", "--git-common-dir"]).trim();
  const exclude = join(f.repo, commonDir, "info", "exclude");
  const before = await readFile(exclude, "utf8").catch(() => "");
  const config = await readFile(join(f.repo, commonDir, "config"), "utf8");
  await syncWorktree({ repoDir: f.repo, globalDir: f.globalDir, worktree: f.worktree, runId: "r" });
  assert.equal(await readFile(exclude, "utf8").catch(() => ""), before);
  assert.equal(await readFile(join(f.repo, commonDir, "config"), "utf8"), config);
  // The main checkout still sees its own AGENTS.md as tracked and unflagged.
  assert.equal(git(f.repo, ["ls-files", "-v", "AGENTS.md"]), "H AGENTS.md\n");
  assert.equal(git(f.worktree, ["ls-files", "-v", "AGENTS.md"]), "H AGENTS.md\n");
});

test("a second sync of a resumed worktree still lists every generated path", async () => {
  const f = await fixture();
  const input = { repoDir: f.repo, globalDir: f.globalDir, worktree: f.worktree, runId: "a" };
  await syncWorktree(input);
  const again = await syncWorktree({ ...input, runId: "b" });
  assert.deepEqual(again.changed, []);
  assert.equal(git(f.worktree, ["status", "--porcelain", "--untracked-files=all"], again.env), "");
});

test("the env sets core.excludesFile after any git config the daemon already has", async () => {
  const f = await fixture();
  const { env, excludesFile } = await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "r",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "color.ui",
      GIT_CONFIG_VALUE_0: "never",
    },
  });
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_1: "core.excludesFile",
    GIT_CONFIG_VALUE_1: excludesFile,
    // No role withholds every optional skill, impeccable included (MET-286).
    IMPECCABLE_HOOK_DISABLED: "1",
  });
});

test("a sync error throws before anything is written", async () => {
  const f = await fixture();
  await rm(join(f.repo, ".harnessd"), { recursive: true });
  await assert.rejects(
    syncWorktree({ repoDir: f.repo, globalDir: f.globalDir, worktree: f.worktree, runId: "r" }),
    /no \.harnessd\/ folder/,
  );
  assert.equal(await readFile(join(f.worktree, "AGENTS.md"), "utf8"), "Committed by hand.\n");
});

test("excludeLine anchors a path and escapes gitignore syntax", () => {
  assert.equal(excludeLine(".mcp.json"), "/.mcp.json");
  assert.equal(excludeLine(".claude/skills/a*b/#x!.md"), "/.claude/skills/a\\*b/\\#x\\!.md");
  assert.equal(excludeLine("a/b "), "/a/b\\ ");
});

test("an OpenCode run in a repo with no harness files gets AGENTS.md, the skills and the memory server", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-wtsync-bare-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await writeFile(join(repo, ".harnessd", "AGENTS.md"), "Workspace rules.\n");
  await writeFile(join(repo, "README.md"), "# app\n");
  await writeFile(join(repo, ".gitignore"), ".harnessd/\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "README.md", ".gitignore"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  await mkdir(join(globalDir, "skills", "tdd"), { recursive: true });
  await writeFile(
    join(globalDir, "skills", "tdd", "SKILL.md"),
    "---\nname: tdd\n---\nRed first.\n",
  );
  const worktree = join(root, "wt");
  git(repo, ["worktree", "add", "-q", "-b", "met-2", worktree]);

  const { env } = await syncWorktree({ repoDir: repo, globalDir, worktree, runId: "MET-2-1" });
  assert.match(await readFile(join(worktree, "AGENTS.md"), "utf8"), /Workspace rules/);
  // OpenCode 2.x reads skills from .claude/skills/ and .agents/skills/.
  for (const dir of [".claude/skills", ".agents/skills"]) {
    assert.match(await readFile(join(worktree, dir, "tdd", "SKILL.md"), "utf8"), /Red first/);
  }
  const opencode = JSON.parse(await readFile(join(worktree, "opencode.json"), "utf8"));
  assert.equal(opencode.$schema, "https://opencode.ai/config.json");
  assert.deepEqual(opencode.mcp["harnessd-memory"], {
    type: "local",
    command: ["harnessd", "mcp", "memory", "--workspace", repo],
    enabled: true,
  });
  assert.equal(git(worktree, ["status", "--porcelain", "--untracked-files=all"], env), "");
});

test("a worktree run gets its role's skill set and only the memory MCP server", async () => {
  const f = await fixture();
  await mkdir(join(f.globalDir, "skills", "impeccable"), { recursive: true });
  await writeFile(
    join(f.globalDir, "skills", "impeccable", "SKILL.md"),
    "---\nname: impeccable\n---\nDesign well.\n",
  );
  await writeFile(
    join(f.repo, ".harnessd", "config.toml"),
    '[mcp.docs]\ncommand = "npx"\nargs = ["-y", "docs-mcp"]\n',
  );

  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "backend-run",
    agent: { role: "backend" },
  });
  const skill = (name: string) => join(f.worktree, ".claude", "skills", name, "SKILL.md");
  const exists = (path: string) =>
    readFile(path, "utf8").then(
      () => true,
      () => false,
    );
  assert.equal(await exists(skill("tdd")), true);
  assert.equal(await exists(skill("impeccable")), false, "a backend run has no impeccable");
  const mcp = JSON.parse(await readFile(join(f.worktree, ".mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(mcp.mcpServers), ["harnessd-memory"]);

  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "frontend-run",
    agent: { role: "frontend" },
  });
  assert.equal(await exists(skill("impeccable")), true, "the UI run gets the full pack");
});

/** The hook a repo commits: it runs a script in a tracked skill folder, as impeccable's does. */
const HOOK = ".claude/skills/impeccable/scripts/impeccable hook";

/**
 * MET-286: a repo that commits its skill pack, a hook that runs a tracked skill script, its
 * Claude Code settings, its AGENTS.md and each harness's MCP file, each different from what
 * sync would write, and a worktree of it.
 */
async function committedPack() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-wtsync-committed-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await writeFile(join(repo, ".harnessd", "AGENTS.md"), "Workspace rules.\n");
  await writeFile(join(repo, "AGENTS.md"), "Committed rules.\n");
  await mkdir(join(repo, ".claude"), { recursive: true });
  // Not the format sync writes, and no enabledMcpjsonServers: a rewrite would show.
  const hook = { hooks: { Stop: [{ hooks: [{ type: "command", command: HOOK }] }] } };
  await writeFile(join(repo, ".claude", "settings.json"), `${JSON.stringify(hook)}\n`);
  const skill = "---\nname: x\n---\nBody.\n";
  for (const root of [".claude/skills", ".agents/skills"]) {
    for (const name of ["code-review", "impeccable", "grilling", "tdd"]) {
      await mkdir(join(repo, root, name), { recursive: true });
      await writeFile(join(repo, root, name, "SKILL.md"), skill);
    }
  }
  await mkdir(join(repo, ".claude", "skills", "impeccable", "scripts"));
  await writeFile(join(repo, ".claude", "skills", "impeccable", "scripts", "impeccable"), "");
  // Each harness's MCP file, committed with a server a worktree run must not get.
  const docs = { type: "local", command: ["docs"], enabled: true };
  await writeFile(
    join(repo, "opencode.json"),
    `${JSON.stringify({ permission: { skill: "allow" }, mcp: { docs } })}\n`,
  );
  await writeFile(join(repo, ".mcp.json"), '{"mcpServers": {"docs": {"command": "docs"}}}\n');
  await mkdir(join(repo, ".codex"));
  await writeFile(join(repo, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "docs"\n');
  await writeFile(join(repo, ".gitignore"), ".harnessd/\n");
  // Ignore the run's own excludes env: it can hide `.agents/` from `git add`.
  const cleanEnv = { ...process.env, GIT_CONFIG_COUNT: "0" };
  git(repo, ["init", "-q", "-b", "main"], cleanEnv);
  git(repo, ["add", "-A"], cleanEnv);
  git(repo, ["commit", "-q", "-m", "init"], cleanEnv);
  for (const name of ["tdd", "research"]) {
    await mkdir(join(globalDir, "skills", name), { recursive: true });
    await writeFile(join(globalDir, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nB.\n`);
  }
  return { root, repo, globalDir, cleanEnv };
}

/** Tracked files whose `git ls-files -v` tag is not plain `H`: skip-worktree or assume-unchanged. */
function flagged(worktree: string, env: Record<string, string>): string[] {
  return git(worktree, ["ls-files", "-v"], env)
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("H "));
}

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));

for (const role of ["backend", "frontend", "reviewer", "qa", "coordinator"] as const) {
  test(`a ${role} sync never changes, deletes or flags a tracked file (MET-286)`, async () => {
    const f = await committedPack();
    const worktree = join(f.root, `wt-${role}`);
    git(f.repo, ["worktree", "add", "-q", "-b", `met-${role}`, worktree], f.cleanEnv);
    const { env, removed } = await syncWorktree({
      repoDir: f.repo,
      globalDir: f.globalDir,
      worktree,
      runId: `${role}-run`,
      agent: { role },
    });
    // No tracked file changed or went missing, even without the run's excludes.
    assert.equal(git(worktree, ["status", "--porcelain", "--untracked-files=no"], f.cleanEnv), "");
    assert.equal(git(worktree, ["status", "--porcelain", "--untracked-files=all"], env), "");
    assert.deepEqual(flagged(worktree, f.cleanEnv), []);
    assert.deepEqual(removed, []);
    assert.equal(await readFile(join(worktree, "AGENTS.md"), "utf8"), "Committed rules.\n");
    const withheld = withheldSkills(role);
    // The withheld skills stay on disk; the harnesses are told not to load them.
    const claude = await readJson(join(worktree, RUN_FILES.claudeSettings));
    assert.deepEqual(claude.skillOverrides, Object.fromEntries(withheld.map((n) => [n, "off"])));
    const codex = await readFile(join(worktree, RUN_FILES.codex), "utf8");
    const opencode = await readJson(join(worktree, RUN_FILES.opencode));
    for (const name of withheld) {
      assert.match(codex, new RegExp(`name = "${name}"\nenabled = false`), name);
      assert.equal(opencode.permission.skill[name], "deny", name);
    }
    assert.equal(opencode.permission.skill["*"], "allow");
    // The run files give only the memory server, though the repo commits a docs server.
    const mcp = await readJson(join(worktree, RUN_FILES.mcp));
    assert.deepEqual(Object.keys(mcp.mcpServers), ["harnessd-memory"]);
    assert.doesNotMatch(codex, /mcp_servers\.docs/);
    assert.match(codex, /mcp_servers\.harnessd-memory/);
    assert.equal(opencode.mcp.docs.enabled, false);
    assert.equal(opencode.mcp["harnessd-memory"].enabled, true);
    // D-045: only a builder run gets compaction.
    const builder = role === "backend" || role === "frontend";
    assert.equal(opencode.compaction !== undefined, builder);
    // The committed impeccable hook runs only where the role keeps impeccable.
    assert.equal(env.IMPECCABLE_HOOK_DISABLED, withheld.includes("impeccable") ? "1" : undefined);
    // The untracked generated skill a role keeps is written; a withheld one is not.
    const research = join(worktree, ".claude", "skills", "research", "SKILL.md");
    const hasResearch = await readFile(research, "utf8").then(
      () => true,
      () => false,
    );
    assert.equal(hasResearch, !withheld.includes("research"));
  });
}

test("the withheld-skill denies win over an agent's opencode_permission.skill (MET-286)", async () => {
  const f = await committedPack();
  const worktree = join(f.root, "wt-perm");
  git(f.repo, ["worktree", "add", "-q", "-b", "met-perm", worktree], f.cleanEnv);
  for (const skill of ["allow", { "*": "allow", "code-review": "allow" }] as const) {
    await syncWorktree({
      repoDir: f.repo,
      globalDir: f.globalDir,
      worktree,
      runId: "qa-run",
      agent: { role: "qa", opencode_permission: { skill } },
    });
    const opencode = await readJson(join(worktree, RUN_FILES.opencode));
    assert.equal(opencode.permission.skill["code-review"], "deny");
    assert.equal(opencode.permission.skill["*"], "allow");
    // The deny comes after the catch-all, so OpenCode's last matching rule is the deny.
    const keys = Object.keys(opencode.permission.skill);
    assert.ok(keys.indexOf("code-review") > keys.indexOf("*"));
  }
});

test("a sync clears the flags and restores the files an older sync hid (MET-286)", async () => {
  const f = await committedPack();
  const worktree = join(f.root, "wt-old");
  git(f.repo, ["worktree", "add", "-q", "-b", "met-old", worktree], f.cleanEnv);
  // What the old sync did: rewrite a tracked file and delete a tracked folder, then hide both.
  const hidden = [".claude/settings.json", ".claude/skills/code-review/SKILL.md"];
  git(worktree, ["update-index", "--skip-worktree", "--", ...hidden], f.cleanEnv);
  await writeFile(join(worktree, ".claude", "settings.json"), "{}\n");
  await rm(join(worktree, ".claude", "skills", "code-review"), { recursive: true });
  // A flag the owner set on a path the old sync never generated or withheld stays.
  git(
    worktree,
    ["update-index", "--skip-worktree", "--", ".claude/skills/tdd/SKILL.md"],
    f.cleanEnv,
  );
  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree,
    runId: "qa-run",
    agent: { role: "qa" },
  });
  assert.deepEqual(flagged(worktree, f.cleanEnv), ["S .claude/skills/tdd/SKILL.md"]);
  assert.equal(git(worktree, ["status", "--porcelain", "--untracked-files=no"], f.cleanEnv), "");
  assert.match(
    await readFile(join(worktree, ".claude", "skills", "code-review", "SKILL.md"), "utf8"),
    /Body/,
  );
});

test("each role gets only the skills its work needs (D-040, D-043, D-044, MET-222)", () => {
  // The frontend run keeps impeccable and domain-modeling, and drops the grill, the
  // reading skill and the review.
  assert.deepEqual(withheldSkills("frontend"), [
    "grilling",
    "research",
    "prototype",
    "grill-with-docs",
    "code-review",
  ]);
  // The coordinator keeps domain-modeling and grill-with-docs, and drops the UI skill
  // and review.
  assert.deepEqual(withheldSkills("coordinator"), ["impeccable", "code-review"]);
  // A builder drops everything but keeps its own build skills and domain-modeling.
  assert.deepEqual(withheldSkills("backend"), [
    "impeccable",
    "grilling",
    "research",
    "prototype",
    "grill-with-docs",
    "code-review",
  ]);
  // QA no longer reviews; it drops code-review like a builder.
  assert.deepEqual(withheldSkills("qa"), [
    "impeccable",
    "grilling",
    "research",
    "prototype",
    "grill-with-docs",
    "code-review",
  ]);
  // The reviewer keeps code-review, codebase-design, tdd, diagnosing-bugs and
  // domain-modeling, and drops the UI, grill and reading skills.
  assert.deepEqual(withheldSkills("reviewer"), [
    "impeccable",
    "grilling",
    "research",
    "prototype",
    "grill-with-docs",
  ]);
  // MET-452: the reviewer reads code only, so no UI-craft skill asks it for screenshots.
  assert.equal(withheldSkills("reviewer").includes("impeccable"), true);
  assert.equal(withheldSkills("qa").includes("code-review"), true);
  assert.equal(withheldSkills("reviewer").includes("code-review"), false);
  assert.equal(withheldSkills("reviewer").includes("domain-modeling"), false);
  assert.equal(withheldSkills("coordinator").includes("grill-with-docs"), false);
});

test("worktree sync applies the run agent's OpenCode permissions", async () => {
  const f = await fixture();
  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "MET-1-1",
    agent: {
      role: "backend",
      opencode_permission: { websearch: "deny", bash: { "npm publish *": "deny" } },
    },
  });
  const config = JSON.parse(await readFile(join(f.worktree, "opencode.json"), "utf8"));
  assert.equal(config.permission.websearch, "deny");
  assert.equal(config.permission.edit, "allow");
  assert.deepEqual(config.permission.bash, {
    "*": "allow",
    "git push *": "deny",
    "npm publish *": "deny",
  });
  // D-045: a builder worktree run gets compaction and the tool-output cap.
  assert.deepEqual(config.compaction, { auto: true, keep: { tokens: 20_000 }, buffer: "50%" });
  assert.deepEqual(config.tool_output, { max_lines: 2_000, max_bytes: 20_000 });
});

test("QA and coordinator worktree syncs leave compaction and tool_output alone", async () => {
  const f = await fixture();
  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "MET-1-qa",
    agent: { role: "qa" },
  });
  const qa = JSON.parse(await readFile(join(f.worktree, "opencode.json"), "utf8"));
  assert.equal(qa.compaction, undefined);
  assert.equal(qa.tool_output, undefined);

  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "MET-1-coordinator",
    agent: { role: "coordinator" },
  });
  const coordinator = JSON.parse(await readFile(join(f.worktree, "opencode.json"), "utf8"));
  assert.equal(coordinator.compaction, undefined);
  assert.equal(coordinator.tool_output, undefined);
});

test("an agent's skills key narrows the role skill set and never widens it (MET-343)", async () => {
  const f = await fixture();
  for (const name of ["impeccable", "codebase-design"]) {
    await mkdir(join(f.globalDir, "skills", name), { recursive: true });
    await writeFile(
      join(f.globalDir, "skills", name, "SKILL.md"),
      `---\nname: ${name}\n---\nBody.\n`,
    );
  }
  const skill = (name: string) => join(f.worktree, ".claude", "skills", name, "SKILL.md");
  const exists = (path: string) =>
    readFile(path, "utf8").then(
      () => true,
      () => false,
    );
  // impeccable is in the list, but the backend role withholds it: the list never widens.
  const narrowed = await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "narrow-run",
    agent: { role: "backend", skill_names: ["tdd", "impeccable"] },
  });
  assert.equal(await exists(skill("tdd")), true);
  assert.equal(await exists(skill("codebase-design")), false, "the list leaves it out");
  assert.equal(await exists(skill("impeccable")), false, "the role still withholds it");
  assert.equal(narrowed.env.IMPECCABLE_HOOK_DISABLED, "1");

  // A later run of the same worktree with the whole role set gets the skill back.
  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "full-run",
    agent: { role: "backend" },
  });
  assert.equal(await exists(skill("codebase-design")), true);

  // A narrowed run removes the folder an earlier run generated.
  const again = await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "narrow-again",
    agent: { role: "backend", skill_names: ["tdd"] },
  });
  assert.equal(await exists(skill("codebase-design")), false);
  assert.ok(again.removed.includes(".claude/skills/codebase-design"));
});

test("enabled = false still turns a skill off for an agent that lists it (MET-343)", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, ".harnessd", "config.toml"), "[skills.tdd]\nenabled = false\n");
  await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "off-run",
    agent: { role: "backend", skill_names: ["tdd"] },
  });
  const tdd = join(f.worktree, ".claude", "skills", "tdd", "SKILL.md");
  assert.equal(
    await readFile(tdd, "utf8").then(
      () => true,
      () => false,
    ),
    false,
  );
});

test("planMarkdown writes .harnessd/plan.md, excludes it, and never overwrites a tracked one (D-109)", async () => {
  const f = await fixture();
  const plan = "# Build plan: MET-2 (plan v1)\n\n## Goal\nDo it.\n";
  const synced = await syncWorktree({
    repoDir: f.repo,
    globalDir: f.globalDir,
    worktree: f.worktree,
    runId: "plan-1",
    planMarkdown: plan,
  });
  assert.ok(synced.changed.includes(".harnessd/plan.md"));
  assert.equal(await readFile(join(f.worktree, ".harnessd", "plan.md"), "utf8"), plan);
  const excludes = await readFile(synced.excludesFile, "utf8");
  assert.match(excludes, /\/\.harnessd\/plan\.md/);
  assert.equal(git(f.worktree, ["status", "--porcelain", "--untracked-files=all"], synced.env), "");

  const root = await mkdtemp(join(tmpdir(), "harnessd-wtsync-tracked-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await writeFile(join(repo, ".harnessd", "AGENTS.md"), "Workspace rules.\n");
  await writeFile(join(repo, ".harnessd", "plan.md"), "Repo plan.\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-f", ".harnessd/AGENTS.md", ".harnessd/plan.md"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  const worktree = join(root, "wt");
  git(repo, ["worktree", "add", "-q", "-b", "met-3", worktree]);
  const tracked = await syncWorktree({
    repoDir: repo,
    globalDir,
    worktree,
    runId: "plan-2",
    planMarkdown: "New plan.\n",
  });
  assert.equal(await readFile(join(worktree, ".harnessd", "plan.md"), "utf8"), "Repo plan.\n");
  assert.ok(!tracked.changed.includes(".harnessd/plan.md"));
});
