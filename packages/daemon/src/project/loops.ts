// One loop per Project (MET-406, D-091, D-092): which loops one daemon runs, which status
// checks belong to one Project, the shared-source check, and the loop group the CLI drives.
// The app builds each loop; this file holds the rules, so they test without a daemon.
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { listProjects } from "../config/project.ts";
import type { CoordinatorLoop, TickReport } from "../coordinator/loop.ts";

/** One loop the daemon runs: a Project, or the old single-repo loop when no Project exists. */
export interface ProjectLoopSpec {
  /** The Project name; for the legacy loop, the repo folder name. */
  name: string;
  /** The working repo: the first entry of the Project's `repos`. */
  repoDir: string;
  /** The Project folder; undefined for the legacy loop. */
  projectDir?: string;
}

async function realOrResolve(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** True when two paths name the same folder after realpath. */
export async function samePath(a: string, b: string): Promise<boolean> {
  return (await realOrResolve(a)) === (await realOrResolve(b));
}

/**
 * The loops `harnessd run` builds: one per Project from `listProjects`, in name order. A
 * Project with no repo runs no loop. With no Project, the old single-repo loop for `repoDir`
 * runs alone; `harnessd run` logs `legacyLoopLine` for it. A legacy loop never runs next to
 * Project loops.
 */
export async function planProjectLoops(options: {
  globalDir: string;
  repoDir: string;
  log: (line: string) => void;
}): Promise<ProjectLoopSpec[]> {
  const { log } = options;
  const projects = await listProjects(options.globalDir, (name, error) =>
    log(`${name}: could not read the working repo: ${String(error)}`),
  );
  const specs: ProjectLoopSpec[] = [];
  for (const project of projects) {
    const [working, ...others] = project.repos;
    if (working === undefined) {
      log(`${project.name}: lists no repo, so it runs no loop`);
      continue;
    }
    if (others.length > 0) log(`${project.name}: works in ${working}, other repos not used yet`);
    specs.push({ name: project.name, repoDir: resolve(working), projectDir: project.dir });
  }
  if (specs.length > 0) return specs;
  return [{ name: basename(options.repoDir), repoDir: options.repoDir }];
}

/** The one line `harnessd run` logs when no Project exists after the migration. */
export function legacyLoopLine(repoDir: string): string {
  return `projects: no Project found, so the single-repo loop runs for ${repoDir}`;
}

/**
 * The status checks that belong to one Project (D-026, D-087): the config, the Linear key,
 * team and states, and every tasks.* check. A failed one keeps only that Project in setup.
 * Every other blocking check (a harness CLI, a sign-in, the port) keeps every Project there.
 */
export function isProjectCheck(id: string): boolean {
  return id === "config" || id.startsWith("linear.") || id.startsWith("tasks.");
}

/** The check id of the shared-source check, next to tasks.source (D-087). */
export const SHARED_SOURCE_CHECK = "tasks.source.shared";

/**
 * The tasks.source.shared check: the Project that keeps the source `name` would read, or
 * undefined. A running Project with the same key keeps it, whatever its name: its loop
 * already owns that Ready queue. Else the first Project by name keeps it; every later one
 * with the same key stays in setup. A source with no key (markdown) never collides.
 */
export function sharedSourceOwner(
  name: string,
  key: string | undefined,
  others: ReadonlyArray<{ name: string; key: string | undefined; active?: boolean }>,
): string | undefined {
  if (key === undefined) return undefined;
  const same = others.filter((other) => other.name !== name && other.key === key);
  const running = same.filter((other) => other.active === true);
  return (running.length > 0 ? running : same.filter((other) => other.name < name))
    .map((other) => other.name)
    .sort()[0];
}

/**
 * What the daemon knows about Linear team names: a team key and its id name one team. The
 * linear.team check teaches it each team it finds. These are facts about Linear, not about
 * one config read, so a config edit cannot pair a team with the wrong id (D-087).
 */
export interface TeamAliases {
  learn(team: { id: string; key: string }): void;
  /** One name per team: its id when the key or id is known, else the configured value. */
  canonical(teamId: string): string;
}

export function createTeamAliases(): TeamAliases {
  const ids = new Map<string, string>();
  return {
    learn({ id, key }) {
      ids.set(key.trim().toLowerCase(), id.trim().toLowerCase());
      ids.set(id.trim().toLowerCase(), id.trim().toLowerCase());
    },
    canonical(teamId) {
      const name = teamId.trim().toLowerCase();
      return ids.get(name) ?? name;
    },
  };
}

/** The tasks.source.shared detail: it names the Project that keeps the source. */
export function sharedSourceMessage(owner: string): string {
  return `Project "${owner}" already reads the same Linear team and project filter. Set another [linear] team_id or project for this Project.`;
}

/** The text before each Slack notice: `<project>: ` with two or more Projects, else none. */
export function projectPrefix(name: string, projectCount: number): string | undefined {
  return projectCount >= 2 ? name : undefined;
}

/** Every running Project loop, driven as one by `harnessd run` (MET-406). */
export interface LoopGroup {
  /** The running loops, in Project name order. */
  list(): CoordinatorLoop[];
  /** One tick of every running loop, in order; the reports add up. */
  tick(): Promise<TickReport>;
  /** Starts every running loop, and each loop that starts later. */
  start(): void;
  /** Stops every loop's timer. Runs in flight keep going. */
  stop(): void;
  /** Resolves once every loop is idle. */
  idle(): Promise<void>;
  /** Keys running in every loop. */
  running(): string[];
}

/**
 * The group over the loops `list` returns. `started` tells the app whether a loop that leaves
 * setup later must start polling at once.
 */
export function createLoopGroup(list: () => CoordinatorLoop[]): LoopGroup & {
  polling(): boolean;
} {
  let polling = false;
  return {
    list,
    async tick() {
      const total: TickReport = {
        paused: false,
        requeued: [],
        split: [],
        escalated: [],
        dispatched: [],
        merged: [],
      };
      for (const loop of list()) {
        const report = await loop.tick();
        total.paused ||= report.paused;
        total.requeued.push(...report.requeued);
        total.split.push(...report.split);
        total.escalated.push(...report.escalated);
        total.dispatched.push(...report.dispatched);
        total.merged.push(...report.merged);
      }
      return total;
    },
    start() {
      polling = true;
      for (const loop of list()) loop.start();
    },
    stop() {
      polling = false;
      for (const loop of list()) loop.stop();
    },
    async idle() {
      await Promise.all(list().map((loop) => loop.idle()));
    },
    running: () => list().flatMap((loop) => loop.running()),
    polling: () => polling,
  };
}
