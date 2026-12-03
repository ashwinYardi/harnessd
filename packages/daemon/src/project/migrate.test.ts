import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import type { MergedConfig } from "@harnessd/shared";
import { applyTableKey } from "../config/edit.ts";
import { loadConfig } from "../config/load.ts";
import { resolveFallbacks } from "../config/merge.ts";
import { findProjectForRepo, loadConfigForRepo, projectDir } from "../config/project.ts";
import { coordinatorThreadDir, legacyCoordinatorThreadDir } from "../coordinator/chat-store.ts";
import { createFileLoopStore, emptyLoopState, loopStatePath } from "../coordinator/state.ts";
import { vaultDirsForRepo } from "../memory/vault.ts";
import { frontmatterHead, migrateRepoToProject, migrationProjectName } from "./migrate.ts";

const git = promisify(execFileCb);
const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const REPO_CONFIG = `# harnessd builds harnessd. Secrets stay in the environment, never here.
task_source = "linear"

[linear]
team_id = "MET"
project = "harnessd"

[limits]
# Owner: one ticket at a time.
max_concurrent = 1

[limits.token_budget]
S = 2000000

# QA runs harnessd itself.
[qa]
kind = "web"
build = "pnpm build"
start = "scripts/qa/start.sh"
url = "http://127.0.0.1:{port}"
health = "/api/status"

[merge]
# Keep the gate on the release config.
protected_paths = [
  "release/**", # the release config
]

# Models per agent.
[agents.coordinator]
role = "coordinator"
harness = "claude-code"
model = "claude-opus-5-5"

[agents.backend]
role = "backend"
harness = "opencode"
model = "opencode-go/glm-5.3"
# Owner: Codex only as a fallback on a limit.
fallback_harness = "codex"
fallback_model = "gpt-6.2-sol"
instructions = """
Write tests first.
# Not a comment: a line of the instructions.
"""
`;

const GLOBAL_CONFIG = `[agents.reviewer]
model = "claude-sonnet-5-5"

[agents.backend]
effort = "high"
`;

const LOOP_JSON = `${JSON.stringify({ ...emptyLoopState(), attempts: { "issue-7": 1 }, lastPollAt: "2026-12-02T08:00:00.000Z" }, null, 2)}\n`;

async function fixture(options: { name?: string } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harnessd-migrate-")));
  roots.push(root);
  const globalDir = join(root, "home");
  const repo = join(root, "repos", options.name ?? "harnessd");
  const files: Record<string, string> = {
    [join(globalDir, "config.toml")]: GLOBAL_CONFIG,
    [join(repo, ".harnessd", "config.toml")]: REPO_CONFIG,
    [join(repo, ".harnessd", "AGENTS.md")]: "# Repo rules\n",
    [join(repo, ".harnessd", "agents", "frontend.md")]:
      "---\nharness: opencode\n---\nKeep the Studio bar.\n",
    [join(repo, ".harnessd", "state", "loop.json")]: LOOP_JSON,
    [join(repo, ".harnessd", "state", "metrics.json")]: '{"tickets":{}}\n',
    [join(repo, ".harnessd", "state", "summary.json")]: '{"holds":[]}\n',
    [join(repo, ".harnessd", "vault", "decisions", "MET-1-start.md")]: "Start small.\n",
    [join(repo, ".harnessd", "tasks", "MET-9.md")]: "a task file\n",
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  await git("git", ["init", "-q"], { cwd: repo });
  const thread = legacyCoordinatorThreadDir({ home: globalDir, repoDir: repo });
  await mkdir(thread, { recursive: true });
  await writeFile(join(thread, "thread.jsonl"), '{"seq":1,"type":"user","text":"hi"}\n');
  await writeFile(
    join(thread, "thread.json"),
    `${JSON.stringify({ threadId: "t-1", cwd: repo, nextSeq: 2 })}\n`,
  );
  const lines: string[] = [];
  return { root, globalDir, repo, thread, lines, log: (line: string) => lines.push(line) };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function backups(globalDir: string): Promise<string[]> {
  return readdir(join(globalDir, "backups")).catch(() => []);
}

/** What the loop and the prompts read from a merged config. */
function view(config: MergedConfig) {
  const agents = Object.fromEntries(
    Object.values(config.agents).map((a) => [
      a.name,
      {
        role: a.role,
        harness: a.harness,
        model: a.model,
        effort: a.effort,
        fallbacks: resolveFallbacks(a).steps,
        skills: a.skills,
        character: a.character,
        opencode_permission: a.opencode_permission,
        instructions: a.instructions.map((b) => b.text.trim()).join("\n\n"),
      },
    ]),
  );
  return {
    agents,
    linear: config.linear,
    limits: config.limits,
    task_source: config.task_source,
    qa: config.qa,
    merge: config.merge,
    instructions: config.instructions,
  };
}

test("migrationProjectName normalizes the repo folder's base name", () => {
  assert.equal(migrationProjectName("/src/harnessd"), "harnessd");
  assert.equal(migrationProjectName("/src/My Repo!"), "my-repo-");
  assert.equal(migrationProjectName("/src/_x"), "x");
  assert.equal(migrationProjectName("/src/---"), undefined);
});

test("the first start backs up, then moves state, thread, team and vault into Project harnessd", async () => {
  const f = await fixture();
  const before = await loadConfig({
    globalDir: f.globalDir,
    workspaceDir: join(f.repo, ".harnessd"),
  });
  const loopBefore = await createFileLoopStore(f.repo).load();
  assert.deepEqual(loopBefore.attempts, { "issue-7": 1 });

  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
    now: () => new Date("2026-12-03T09:00:00.000Z"),
  });
  assert.equal(result.kind, "migrated");
  const dir = projectDir(f.globalDir, "harnessd");

  // The Project lists the repo (realpath), and the lookup finds it.
  const project = await findProjectForRepo(f.globalDir, f.repo);
  assert.equal(project?.name, "harnessd");
  assert.deepEqual(project?.repos, [f.repo]);

  // Step 1: the backup holds every source as it was.
  assert.deepEqual(await backups(f.globalDir), ["2026-12-03T09-00-00.000Z-migrate-harnessd"]);
  const backup = join(f.globalDir, "backups", "2026-12-03T09-00-00.000Z-migrate-harnessd");
  assert.equal(await readFile(join(backup, "repo", "config.toml"), "utf8"), REPO_CONFIG);
  assert.equal(await readFile(join(backup, "repo", "state", "loop.json"), "utf8"), LOOP_JSON);
  assert.ok(await exists(join(backup, "repo", "vault", "decisions", "MET-1-start.md")));
  assert.ok(await exists(join(backup, "repo", "agents", "frontend.md")));
  assert.ok(await exists(join(backup, "coordinator", basename(f.thread), "thread.jsonl")));

  // The moved files live in the Project folder, and the sources are gone.
  assert.equal(await readFile(loopStatePath(f.repo, dir), "utf8"), LOOP_JSON);
  assert.ok(await exists(join(dir, "state", "metrics.json")));
  assert.ok(await exists(join(dir, "state", "summary.json")));
  assert.ok(await exists(join(dir, "vault", "decisions", "MET-1-start.md")));
  assert.ok(await exists(join(dir, "agents", "frontend.md")));
  const threadDir = coordinatorThreadDir({ home: f.globalDir, repoDir: f.repo, projectDir: dir });
  assert.equal(threadDir, join(dir, "coordinator"));
  const meta = JSON.parse(await readFile(join(threadDir, "thread.json"), "utf8"));
  assert.equal(meta.cwd, f.repo, "thread.json keeps the repo cwd (D-074)");
  assert.ok(await exists(join(threadDir, "thread.jsonl")));
  for (const gone of ["state", "vault", "agents"]) {
    assert.equal(await exists(join(f.repo, ".harnessd", gone)), false, gone);
  }
  assert.equal(await exists(f.thread), false);
  // Task files stay in the repo (D-088), and so does the repo AGENTS.md.
  assert.ok(await exists(join(f.repo, ".harnessd", "tasks", "MET-9.md")));
  assert.ok(await exists(join(f.repo, ".harnessd", "AGENTS.md")));

  // The repo config keeps every comment, [qa] and [merge]; the moved tables are gone.
  const repoText = await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8");
  const comments = REPO_CONFIG.split("\n").filter(
    (l) => l.trim().startsWith("#") && !l.includes("Not a comment"),
  );
  assert.equal(comments.length, 6);
  for (const line of comments) {
    assert.ok(repoText.includes(line), `kept: ${line}`);
  }
  assert.match(repoText, /\[qa\]\nkind = "web"/);
  assert.match(repoText, /\[merge\]\n# Keep the gate on the release config.\nprotected_paths = \[/);
  assert.doesNotMatch(
    repoText,
    /\[agents\.|\[linear\]|\[limits|task_source|max_concurrent|Not a comment/,
  );

  // The merged config equals the old one, and the loop loads the same loop.json content.
  const afterConfig = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repo });
  assert.deepEqual(view(afterConfig), view(before));
  assert.deepEqual(await createFileLoopStore(f.repo, dir).load(), loopBefore);
  // The memory MCP 'project' scope reads the Project vault.
  assert.equal((await vaultDirsForRepo(f.globalDir, f.repo)).workspace, join(dir, "vault"));
  assert.ok(f.lines.some((l) => l.includes('moved this repo into Project "harnessd"')));
});

test("a second start moves nothing and writes no second backup", async () => {
  const f = await fixture();
  const first = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(first.kind, "migrated");
  const dir = projectDir(f.globalDir, "harnessd");
  const config = await readFile(join(dir, "config.toml"), "utf8");
  const repoText = await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8");

  f.lines.length = 0;
  const second = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(second.kind, "listed");
  assert.equal((await backups(f.globalDir)).length, 1);
  assert.equal(await readFile(join(dir, "config.toml"), "utf8"), config);
  assert.equal(await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8"), repoText);
  assert.deepEqual(f.lines, [], "nothing is left behind, so nothing is logged");

  // A crash that left a source behind is logged once and ignored.
  await mkdir(join(f.repo, ".harnessd", "state"), { recursive: true });
  await writeFile(join(f.repo, ".harnessd", "state", "loop.json"), "{}\n");
  const third = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(third.kind, "listed");
  assert.equal(f.lines.length, 1);
  assert.match(
    f.lines[0] ?? "",
    /old sources are left in .*\.harnessd\/state; harnessd ignores the folders$/,
  );
  assert.equal(await readFile(join(dir, "state", "loop.json"), "utf8"), LOOP_JSON);
  assert.equal((await backups(f.globalDir)).length, 1);
});

test("a failed backup moves nothing, and the old layout runs", async () => {
  const f = await fixture();
  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
    copy: async () => {
      throw new Error("disk full");
    },
  });
  assert.equal(result.kind, "skipped");
  assert.match(f.lines.join("\n"), /backup .* failed \(disk full\); moving nothing/);
  assert.equal(await exists(projectDir(f.globalDir, "harnessd")), false);
  assert.equal(await findProjectForRepo(f.globalDir, f.repo), undefined);
  assert.equal(await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8"), REPO_CONFIG);
  assert.equal(await readFile(loopStatePath(f.repo), "utf8"), LOOP_JSON);
  assert.ok(await exists(f.thread));
  // The loop reads the old paths.
  assert.equal(
    (await vaultDirsForRepo(f.globalDir, f.repo)).workspace,
    join(f.repo, ".harnessd", "vault"),
  );
});

test("a Project with the same name that does not list the repo moves nothing", async () => {
  const f = await fixture();
  const other = projectDir(f.globalDir, "harnessd");
  await mkdir(other, { recursive: true });
  const otherConfig = 'repos = ["/elsewhere/harnessd"]\n';
  await writeFile(join(other, "config.toml"), otherConfig);

  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(result.kind, "skipped");
  assert.equal(f.lines.length, 1);
  assert.match(f.lines[0] ?? "", /Project "harnessd" exists and does not list .*; moving nothing/);
  assert.equal(await readFile(join(other, "config.toml"), "utf8"), otherConfig);
  assert.deepEqual(await backups(f.globalDir), []);
  assert.equal(await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8"), REPO_CONFIG);
  assert.ok(await exists(join(f.repo, ".harnessd", "state", "loop.json")));
});

test("a repo with no team gets the roster copy, and the merged team stays the same", async () => {
  const f = await fixture({ name: "Side_Repo" });
  const plain = `# Only the merge gate here.\n[merge]\nlabel = "ship"\n`;
  await writeFile(join(f.repo, ".harnessd", "config.toml"), plain);
  await rm(join(f.repo, ".harnessd", "agents"), { recursive: true });
  const before = await loadConfig({
    globalDir: f.globalDir,
    workspaceDir: join(f.repo, ".harnessd"),
  });

  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    log: f.log,
  });
  assert.equal(result.kind, "migrated");
  assert.equal(result.kind === "migrated" ? result.project.name : "", "side_repo");
  const text = await readFile(join(projectDir(f.globalDir, "side_repo"), "config.toml"), "utf8");
  assert.match(text, /\[agents\.reviewer\]\nrole = "reviewer"/);
  assert.equal(await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8"), plain);
  const after = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repo });
  assert.deepEqual(view(after).agents, view(before).agents);
});

test("global instructions and a repo agents/<name>.md body become one Project source, in order (review R1)", async () => {
  const f = await fixture();
  // The fixture's repo frontend.md has a body; the global layer adds its own block.
  await writeFile(
    join(f.globalDir, "config.toml"),
    `${GLOBAL_CONFIG}\n[agents.frontend]\ninstructions = "Global frontend rule."\n`,
  );
  const before = await loadConfig({
    globalDir: f.globalDir,
    workspaceDir: join(f.repo, ".harnessd"),
  });
  assert.deepEqual(
    before.agents.frontend?.instructions.map((b) => b.text),
    ["Global frontend rule.", "Keep the Studio bar."],
  );

  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(result.kind, "migrated", f.lines.join("\n"));
  const dir = projectDir(f.globalDir, "harnessd");
  assert.equal(
    await exists(join(f.repo, ".harnessd", "state")),
    false,
    "no fallback to the old layout",
  );

  // One source: the Project agents/frontend.md holds both blocks, and config.toml none.
  const md = await readFile(join(dir, "agents", "frontend.md"), "utf8");
  assert.equal(md, "---\nharness: opencode\n---\nGlobal frontend rule.\n\nKeep the Studio bar.\n");
  const config = await readFile(join(dir, "config.toml"), "utf8");
  const frontend = config.slice(config.indexOf("[agents.frontend]")).split("\n\n")[0] ?? "";
  assert.doesNotMatch(frontend, /instructions|harness/);

  const after = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repo });
  assert.deepEqual(
    after.agents.frontend?.instructions.map((b) => b.text),
    ["Global frontend rule.\n\nKeep the Studio bar."],
  );
  assert.deepEqual(view(after), view(before));
});

test("a start after an exit between the Project going live and the cleanup resumes the cleanup (review R2)", async () => {
  const f = await fixture();
  const repoFile = join(f.repo, ".harnessd", "config.toml");
  const first = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
    afterPublish: async () => {
      throw new Error("the process exited");
    },
  });
  // The exit: the Project is live, the sources and the repo config are as they were.
  assert.equal(first.kind, "skipped");
  const dir = projectDir(f.globalDir, "harnessd");
  assert.equal((await findProjectForRepo(f.globalDir, f.repo))?.name, "harnessd");
  assert.equal(await readFile(repoFile, "utf8"), REPO_CONFIG);
  assert.ok(await exists(join(f.repo, ".harnessd", "state", "loop.json")));
  const [backupName] = await backups(f.globalDir);
  const markerPath = join(f.globalDir, "backups", backupName ?? "", "migration.json");
  assert.equal(JSON.parse(await readFile(markerPath, "utf8")).state, "pending");
  // A repo-only override that differs from the backup, as an owner edit in the gap.
  await writeFile(repoFile, REPO_CONFIG.replace("max_concurrent = 1", "max_concurrent = 3"));

  f.lines.length = 0;
  const second = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(second.kind, "listed");
  assert.equal((await backups(f.globalDir)).length, 1, "no second backup");
  assert.match(
    f.lines.join("\n"),
    /finished the move into Project "harnessd"; took agents, linear, task_source out of .*config\.toml/,
  );
  assert.equal(JSON.parse(await readFile(markerPath, "utf8")).state, "done");
  const repoText = await readFile(repoFile, "utf8");
  assert.doesNotMatch(repoText, /\[agents\.|\[linear\]|task_source/);
  assert.match(repoText, /\[limits\]\n# Owner: one ticket at a time\.\nmax_concurrent = 3/);
  assert.match(repoText, /\[qa\]\nkind = "web"/);
  assert.match(repoText, /\[merge\]/);
  assert.equal(await exists(join(f.repo, ".harnessd", "state")), false);
  assert.equal(await exists(f.thread), false);

  // The override still wins, and a later Project team save changes the effective value.
  const merged = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repo });
  assert.equal(merged.limits.max_concurrent, 3);
  assert.equal(merged.agents.backend?.model, "opencode-go/glm-5.3");
  const projectFile = join(dir, "config.toml");
  await writeFile(
    projectFile,
    applyTableKey(await readFile(projectFile, "utf8"), "agents.backend", "model", "gpt-6.2-sol"),
  );
  const saved = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repo });
  assert.equal(saved.agents.backend?.model, "gpt-6.2-sol");

  // A third start resumes nothing: the cleanup is idempotent.
  f.lines.length = 0;
  const third = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(third.kind, "listed");
  assert.equal(await readFile(repoFile, "utf8"), repoText);
  assert.deepEqual(f.lines, []);
  assert.equal((await backups(f.globalDir)).length, 1);
});

test("after a finished move, a repo key equal to the backup stays and the restart names config.toml (review R2)", async () => {
  const f = await fixture();
  const first = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(first.kind, "migrated");
  const repoFile = join(f.repo, ".harnessd", "config.toml");
  // The owner puts the old [linear] back on purpose: it equals the backup.
  const restored = `${await readFile(repoFile, "utf8")}\n[linear]\nteam_id = "MET"\nproject = "harnessd"\n`;
  await writeFile(repoFile, restored);

  f.lines.length = 0;
  await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(await readFile(repoFile, "utf8"), restored, "a finished move never edits it");
  assert.equal(f.lines.length, 1);
  assert.match(f.lines[0] ?? "", /old sources are left in .*config\.toml \(linear\)/);
});

test("a Project made by hand never edits the repo config (review R2)", async () => {
  const f = await fixture();
  const dir = projectDir(f.globalDir, "harnessd");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.toml"), `repos = [${JSON.stringify(f.repo)}]\n`);
  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(result.kind, "listed");
  assert.equal(await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8"), REPO_CONFIG);
  assert.deepEqual(await backups(f.globalDir), []);
});

test("a CRLF agents/<name>.md keeps no old body bytes when the blocks join (review R1)", async () => {
  const f = await fixture();
  await writeFile(
    join(f.globalDir, "config.toml"),
    `${GLOBAL_CONFIG}\n[agents.frontend]\ninstructions = "Global rule."\n`,
  );
  await writeFile(
    join(f.repo, ".harnessd", "agents", "frontend.md"),
    "---\r\nharness: opencode\r\n---\r\nLine one.\r\nLine two.\r\n",
  );
  assert.equal(
    frontmatterHead("---\r\nharness: opencode\r\n---\r\nLi"),
    "---\nharness: opencode\n---\n",
  );
  assert.equal(frontmatterHead("No frontmatter.\r\n"), "");
  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(result.kind, "migrated", f.lines.join("\n"));
  const dir = projectDir(f.globalDir, "harnessd");
  assert.equal(
    await readFile(join(dir, "agents", "frontend.md"), "utf8"),
    "---\nharness: opencode\n---\nGlobal rule.\n\nLine one.\nLine two.\n",
  );
  const after = await loadConfigForRepo({ globalDir: f.globalDir, repoDir: f.repo });
  assert.deepEqual(
    after.agents.frontend?.instructions.map((b) => b.text),
    ["Global rule.\n\nLine one.\nLine two."],
  );
  // A second start stays a no-op.
  f.lines.length = 0;
  assert.equal(
    (
      await migrateRepoToProject({
        globalDir: f.globalDir,
        repoDir: f.repo,
        repoName: "harnessd",
        log: f.log,
      })
    ).kind,
    "listed",
  );
  assert.deepEqual(f.lines, []);
  assert.equal((await backups(f.globalDir)).length, 1);
});

test("a pending marker with a Project the migration did not publish deletes nothing (review R1, third round)", async () => {
  const f = await fixture();
  // An exit leaves a pending marker. Then the owner makes a Project with the same name and
  // repo by hand: it never received the moved files and has no stamp.
  await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
    afterPublish: async () => {
      throw new Error("the process exited");
    },
  });
  const [backupName] = await backups(f.globalDir);
  const markerPath = join(f.globalDir, "backups", backupName ?? "", "migration.json");
  assert.equal(JSON.parse(await readFile(markerPath, "utf8")).state, "pending");
  const dir = projectDir(f.globalDir, "harnessd");
  assert.ok(await exists(join(dir, ".migrated-from.json")), "the rename published the stamp");
  await rm(dir, { recursive: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.toml"), `repos = [${JSON.stringify(f.repo)}]\n`);

  f.lines.length = 0;
  const result = await migrateRepoToProject({
    globalDir: f.globalDir,
    repoDir: f.repo,
    repoName: "harnessd",
    log: f.log,
  });
  assert.equal(result.kind, "listed");
  for (const kept of ["state", "vault", "agents"]) {
    assert.ok(await exists(join(f.repo, ".harnessd", kept)), `${kept} stays`);
  }
  assert.ok(await exists(f.thread), "the thread stays");
  assert.equal(await readFile(join(f.repo, ".harnessd", "config.toml"), "utf8"), REPO_CONFIG);
  assert.equal(JSON.parse(await readFile(markerPath, "utf8")).state, "pending");
  assert.doesNotMatch(f.lines.join("\n"), /finished the move/);
});
