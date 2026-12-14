import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { loadConfigSources } from "./sources.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** Creates global, Project and repo folders from relative paths under one temp root. */
async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-sources-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  const home = join(root, "home");
  const globalDir = join(home, ".harnessd");
  return {
    root,
    home,
    globalDir,
    projectDir: join(globalDir, "projects", "app"),
    workspaceDir: join(root, "repo", ".harnessd"),
  };
}

test("every layer and agents/<name>.md report their source, and unset keys are default", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": [
      'task_source = "markdown"',
      "[limits]",
      "max_concurrent = 2",
      "[limits.token_budget]",
      "S = 1000000",
      "[linear]",
      'team_id = "GLOBAL"',
      "[linear.states]",
      'backlog = "Global Backlog"',
      "[harnesses.codex]",
      'model = "global-codex"',
      "[agents.backend]",
      'model = "global-backend"',
    ].join("\n"),
    "home/.harnessd/projects/app/config.toml": [
      'repos = ["/work/repo"]',
      'task_source = "linear"',
      "[linear]",
      'team_id = "OPS"',
      'project = "Atlas"',
      "adopted = true",
      "[linear.states]",
      'ready = "Todo"',
      "[limits.token_budget]",
      "M = 9000000",
      "[harnesses.codex]",
      'model = "project-codex"',
      "[agents.backend]",
      'model = "project-backend"',
    ].join("\n"),
    "home/.harnessd/projects/app/agents/reviewer.md":
      "---\nmodel: agent-reviewer\n---\nReview carefully.\n",
    "repo/.harnessd/config.toml": [
      "[limits]",
      "max_concurrent = 5",
      "[linear]",
      'team_id = "REPO"',
      "[agents.backend]",
      'model = "repo-backend"',
    ].join("\n"),
    "repo/.harnessd/agents/qa.md": "---\neffort: high\n---\nCheck everything.\n",
  });

  const sources = await loadConfigSources({
    globalDir: f.globalDir,
    projectDir: f.projectDir,
    workspaceDir: f.workspaceDir,
    home: f.home,
  });

  assert.equal(sources.task_source, "project");
  assert.equal(sources["limits.max_concurrent"], "repo");
  assert.equal(sources["limits.token_budget.S"], "global");
  assert.equal(sources["limits.token_budget.M"], "project");
  assert.equal(sources["harnesses.codex.model"], "project");
  assert.equal(sources["agents.backend.model"], "repo");
  assert.equal(sources["agents.backend.role"], "default");
  assert.equal(sources["agents.reviewer.model"], "agent");
  assert.equal(sources["agents.qa.effort"], "agent");

  // D-098: the adopted Linear mapping is Project-owned whenever a Project is set.
  assert.equal(sources["linear.team_id"], "project");
  assert.equal(sources["linear.project"], "project");
  assert.equal(sources["linear.adopted"], "project");
  assert.equal(sources["linear.states.ready"], "project");
  assert.equal(sources["linear.states.backlog"], "project");

  // A known key no layer sets answers default.
  assert.equal(sources["limits.max_runs"], "default");
  assert.equal(sources["linear.states.done"], "default");
  assert.equal(sources["harnesses.claude-code.bin"], "default");
  assert.equal(sources["agents.frontend.model"], "default");
});

test("with no Project the layers are global, repo and agent; project never appears", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": [
      'task_source = "markdown"',
      "[linear]",
      'team_id = "GLOBAL"',
      "[agents.backend]",
      'model = "global-backend"',
    ].join("\n"),
    "home/.harnessd/agents/qa.md": "---\nmodel: global-qa\n---\n",
    "repo/.harnessd/config.toml": [
      'task_source = "linear"',
      "[linear]",
      'team_id = "REPO"',
      "[agents.backend]",
      'model = "repo-backend"',
    ].join("\n"),
  });
  const sources = await loadConfigSources({
    globalDir: f.globalDir,
    workspaceDir: f.workspaceDir,
    home: f.home,
  });
  assert.equal(sources.task_source, "repo");
  assert.equal(sources["linear.team_id"], "repo");
  assert.equal(sources["agents.backend.model"], "repo");
  assert.equal(sources["agents.qa.model"], "agent");
  assert.equal(sources["limits.max_runs"], "default");
  assert.equal(Object.values(sources).includes("project"), false);
});

test("global scope reports only the global layer and defaults", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": [
      'task_source = "markdown"',
      "[linear]",
      'team_id = "GLOBAL"',
      "[agents.backend]",
      'model = "global-backend"',
    ].join("\n"),
    "home/.harnessd/agents/qa.md": "---\nmodel: global-qa\n---\n",
    "repo/.harnessd/config.toml": [
      'task_source = "linear"',
      "[agents.backend]",
      'model = "repo-backend"',
    ].join("\n"),
  });
  const sources = await loadConfigSources({ globalDir: f.globalDir, home: f.home });
  assert.equal(sources.task_source, "global");
  assert.equal(sources["linear.team_id"], "global");
  assert.equal(sources["agents.backend.model"], "global");
  assert.equal(sources["agents.qa.model"], "agent");
  assert.equal(sources["limits.max_runs"], "default");
  assert.equal(Object.values(sources).includes("repo"), false);
  assert.equal(Object.values(sources).includes("project"), false);
});

test("a Project with agents leaves out global agent tables, matching the merge (D-091)", async () => {
  const f = await fixture({
    "home/.harnessd/config.toml": '[agents.backend]\nmodel = "global-backend"\n',
    "home/.harnessd/projects/app/config.toml": [
      'repos = ["/work/repo"]',
      "[agents.qa]",
      'model = "project-qa"',
    ].join("\n"),
  });
  const sources = await loadConfigSources({
    globalDir: f.globalDir,
    projectDir: f.projectDir,
    home: f.home,
  });
  assert.equal(sources["agents.qa.model"], "project");
  assert.equal(sources["agents.backend.model"], "default");
});
