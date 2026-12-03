import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type MergedConfig, pickCharacter } from "@harnessd/shared";
import { parseConfigText } from "./load.ts";
import { loadConfigForRepo } from "./project.ts";
import { insertCharacters } from "./team.ts";

export async function saveMissingCharacters(
  globalDir: string,
  workspaceDir: string,
  config: MergedConfig,
  random = Math.random,
  /** The repo, when `workspaceDir` is a Project folder rather than `<repo>/.harnessd`. */
  repoDir = dirname(workspaceDir),
): Promise<MergedConfig> {
  const agents = Object.values(config.agents);
  const missing = agents.filter((agent) => agent.character === undefined);
  if (missing.length === 0) return config;

  const workspace = await stat(workspaceDir, { throwIfNoEntry: false });
  const dir = workspace?.isDirectory() ? workspaceDir : globalDir;
  const path = join(dir, "config.toml");
  // A Project config.toml holds `repos`, which only the project scope reads (D-091).
  const scope = dir === workspaceDir && repoDir !== dirname(workspaceDir) ? "project" : "global";
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const local = parseConfigText(text, path, scope).agents ?? {};
  const used = agents.flatMap((agent) => (agent.character === undefined ? [] : [agent.character]));
  const picks = new Map<string, string>();
  for (const agent of missing) {
    const existing = local[agent.name]?.character;
    const id = existing ?? pickCharacter(used, random);
    if (existing === undefined) picks.set(agent.name, id);
    used.push(id);
  }

  if (picks.size > 0) {
    const updated = insertCharacters(text, picks);
    if (updated === text) return config;
    parseConfigText(updated, path, scope);
    if (dir === globalDir) await mkdir(dir, { recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, updated, { mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }
  return loadConfigForRepo({ globalDir, repoDir });
}
