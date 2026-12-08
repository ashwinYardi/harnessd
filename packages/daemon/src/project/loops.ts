// One loop per Project (MET-406, D-091, D-092): which loops one daemon runs, which status
// checks belong to one Project, the shared-source check, and the loop group the CLI drives.
// The app builds each loop; this file holds the rules, so they test without a daemon.
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { MergedConfig } from "@harnessd/shared";
import { listProjects, type Project } from "../config/project.ts";
import type { CoordinatorLoop, TickReport } from "../coordinator/loop.ts";
import { type Exec, execFile } from "../status/detect.ts";
import { linearScope } from "../tasks/registry.ts";

/**
 * One repo of a Project, as the plan and split name it (MET-454, D-097). The name is the
 * repo folder's base name; two repos with the same base name get -2, -3 in `repos` order.
 */
export interface ProjectRepo {
  name: string;
  /** Absolute repo path. */
  path: string;
  /** The `owner/name` of the repo's `origin`, when it has a GitHub remote. */
  origin?: string;
}

/** The name of each repo: its folder base name, disambiguated with -2, -3 (MET-454). */
export function repoNames(paths: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return paths.map((path) => {
    const base = basename(path);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
}

const GITHUB_ORIGIN =
  /^(?:https?:\/\/(?:[^/@\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+)\/?$/i;

/** `owner/name` from a GitHub remote url, or undefined for any other remote. */
export function originSlug(remote: string): string | undefined {
  const match = GITHUB_ORIGIN.exec(remote.trim());
  return match?.[1] === undefined
    ? undefined
    : `${match[1]}/${match[2]?.replace(/\.git$/i, "")}`.toLowerCase();
}

/** Every Project repo with its name, absolute path and origin slug (MET-454, D-097). */
export async function projectRepos(
  paths: readonly string[],
  exec: Exec = execFile,
): Promise<ProjectRepo[]> {
  const names = repoNames(paths);
  const repos: ProjectRepo[] = [];
  for (const [index, path] of paths.entries()) {
    const resolved = resolve(path);
    const origin = await exec("git", ["config", "--get", "remote.origin.url"], {
      cwd: resolved,
      timeoutMs: 2_000,
    }).catch(() => undefined);
    const slug = origin === undefined ? undefined : originSlug(origin.stdout);
    const repo: ProjectRepo = { name: names[index] ?? basename(resolved), path: resolved };
    if (slug !== undefined) repo.origin = slug;
    repos.push(repo);
  }
  return repos;
}

/** One loop the daemon runs: a Project, or the old single-repo loop when no Project exists. */
export interface ProjectLoopSpec {
  /** The Project name; for the legacy loop, the repo folder name. */
  name: string;
  /** The working repo: the first entry of the Project's `repos`. */
  repoDir: string;
  /** The Project folder; undefined for the legacy loop. */
  projectDir?: string;
  /** Every repo the Project lists; undefined for the legacy loop (MET-407). */
  repos?: string[];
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
 * The loop spec of one Project: it works in the first of its repos. A Project with no repo
 * runs no loop, so it has no spec. `harnessd run` and a live add (MET-409) both use it.
 */
export function projectLoopSpec(
  project: Project,
  log: (line: string) => void,
): ProjectLoopSpec | undefined {
  const [working] = project.repos;
  if (working === undefined) {
    log(`${project.name}: lists no repo, so it runs no loop`);
    return undefined;
  }
  return {
    name: project.name,
    repoDir: resolve(working),
    projectDir: project.dir,
    repos: [...project.repos],
  };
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
    const spec = projectLoopSpec(project, log);
    if (spec !== undefined) specs.push(spec);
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
 * The tasks.source.shared check (D-087): for each Project kept in setup, the Project that
 * owns the queue it would read. Owners are chosen as the queue claims are made: running
 * loops first, whatever their names, then each eligible Project in name order claims its
 * queue unless a claimer already holds one it may share. A Project that is refused, or not
 * eligible (its own checks fail), claims nothing, so it is never another Project's owner.
 * A source with no queue (markdown) never collides. `same` says when two keys may name one
 * queue; it need not be transitive. Default plain equality.
 */
export function sharedSourceOwners<K>(
  entries: ReadonlyArray<{
    name: string;
    key: K | undefined;
    active?: boolean;
    eligible?: boolean;
  }>,
  same: (a: K, b: K) => boolean = (a, b) => a === b,
): Map<string, string> {
  const claimers: Array<{ name: string; key: K }> = [];
  for (const entry of entries) {
    if (entry.active === true && entry.key !== undefined) {
      claimers.push({ name: entry.name, key: entry.key });
    }
  }
  const owners = new Map<string, string>();
  const waiting = entries
    .filter((entry) => entry.active !== true)
    .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  for (const entry of waiting) {
    const key = entry.key;
    if (key === undefined) continue;
    const owner = claimers
      .filter((claimer) => same(key, claimer.key))
      .map((claimer) => claimer.name)
      .sort()[0];
    if (owner !== undefined) owners.set(entry.name, owner);
    else if (entry.eligible !== false) claimers.push({ name: entry.name, key });
  }
  return owners;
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
  /** True when a check has found the team by this key or id. */
  known(teamId: string): boolean;
  /** Learns a Linear project's id and name, so a claim by either form is one (MET-460 R1). */
  learnProject(project: { id: string; name: string }): void;
  /** One name per project filter: its id when the name or id is known, else the filter. */
  canonicalProject(filter: string): string;
  /** True when a survey has found the project by this name or id. */
  knownProject(filter: string): boolean;
}

export function createTeamAliases(): TeamAliases {
  const ids = new Map<string, string>();
  const projects = new Map<string, string>();
  return {
    learnProject({ id, name }) {
      projects.set(name.trim().toLowerCase(), id.trim().toLowerCase());
      projects.set(id.trim().toLowerCase(), id.trim().toLowerCase());
    },
    canonicalProject(filter) {
      const name = filter.trim().toLowerCase();
      return projects.get(name) ?? name;
    },
    knownProject(filter) {
      return projects.has(filter.trim().toLowerCase());
    },
    known(teamId) {
      return ids.has(teamId.trim().toLowerCase());
    },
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

/** The Linear Ready queue one loop polls: its team as configured, and its project filter. */
export interface QueueScope {
  /** The configured team key or id, lower case. */
  team: string;
  /** The project id or name filter, lower case; empty for the whole team. */
  filter: string;
}

/**
 * The queue a source and config read name, or undefined when the source has no shared remote
 * (markdown: each repo is in one Project, so its task folder is its own).
 */
export function queueScope(source: string, config: MergedConfig): QueueScope | undefined {
  if (source !== "linear") return undefined;
  const scope = linearScope(config);
  if (scope === undefined) return undefined;
  return {
    team: scope.teamId.trim().toLowerCase(),
    filter: (scope.projectId ?? scope.projectName ?? "").trim().toLowerCase(),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True when two project filters may name one Linear project (MET-460 R1). The same rule as
 * teams: two names, or two ids, that differ are two projects. A name and an id are one when a
 * survey found them as one. When none found either, harnessd treats them as one queue.
 */
function sameProjectFilter(a: string, b: string, aliases: TeamAliases): boolean {
  if (a === b) return true;
  // The whole team ("") and one project are separate filters, as before.
  if (a === "" || b === "") return false;
  if (aliases.canonicalProject(a) === aliases.canonicalProject(b)) return true;
  if (UUID.test(a) === UUID.test(b)) return false;
  return !aliases.knownProject(a) && !aliases.knownProject(b);
}

/**
 * True when two scopes may poll one Ready queue (D-087). Team keys are unique, and so are team
 * ids: two keys, or two ids, that differ name two teams. A key and an id name one team when
 * the checks found them as one. When no check has found either of them, harnessd cannot tell,
 * so it treats them as one queue: a wrong refusal can be fixed, a doubled queue cannot.
 */
export function sameQueue(a: QueueScope, b: QueueScope, aliases: TeamAliases): boolean {
  if (!sameProjectFilter(a.filter, b.filter, aliases)) return false;
  if (aliases.canonical(a.team) === aliases.canonical(b.team)) return true;
  if (UUID.test(a.team) === UUID.test(b.team)) return false;
  // A key and an id. A found one names its other form, which is not the other side.
  return !aliases.known(a.team) && !aliases.known(b.team);
}

/**
 * A queue an adoption means to switch to, held without replacing the Project's current claim
 * (MET-460 R2). The live loop keeps polling its old queue until the source switch commits
 * this reservation; releasing it then changes no claim.
 */
export interface QueueReservation {
  readonly name: string;
  /** Identifies this reservation, so a stale release cannot drop a later one. */
  readonly token: number;
  readonly scope: QueueScope | undefined;
}

/**
 * Which Project owns each Linear Ready queue (D-087). One owner per queue: `claim` checks and
 * records in one synchronous step, so two Starts cannot both claim one queue. A loop's claim
 * stays until `release`, when the loop stops. An adoption reserves the queue it will switch
 * to, so the old claim keeps guarding the queue the live loop still polls.
 */
export interface QueueClaims {
  /** The Project, other than `name`, that owns a queue `scope` may poll, or undefined. */
  owner(name: string, scope: QueueScope | undefined): string | undefined;
  /** Claims `scope` for `name`: undefined when it is claimed, else the owner that refuses it. */
  claim(name: string, scope: QueueScope | undefined): string | undefined;
  /** The scope `name` currently claims, or undefined. */
  current(name: string): QueueScope | undefined;
  /** Releases `name`'s claim, when the loop stops. A reservation stays until it settles. */
  release(name: string): void;
  /**
   * Reserves `scope` for `name` without replacing its current claim. Another Project's claim
   * or reservation answers its name; `busy` means this Project already has a reservation.
   */
  reserve(
    name: string,
    scope: QueueScope | undefined,
  ): { owner?: string; busy?: true; reservation?: QueueReservation };
  /** Replaces `name`'s claim with the reservation's scope; undefined on success. */
  commit(reservation: QueueReservation): string | undefined;
  /** Releases only this reservation; a later one for the same Project stays. */
  releaseReservation(reservation: QueueReservation): void;
}

export function createQueueClaims(aliases: TeamAliases): QueueClaims {
  const claims = new Map<string, QueueScope>();
  const reservations = new Map<string, QueueReservation>();
  let nextToken = 0;
  const owner = (name: string, scope: QueueScope | undefined): string | undefined => {
    if (scope === undefined) return undefined;
    const claimed = [...claims]
      .filter(([other, claimed]) => other !== name && sameQueue(scope, claimed, aliases))
      .map(([other]) => other)
      .sort()[0];
    if (claimed !== undefined) return claimed;
    return [...reservations.values()]
      .filter(
        (reservation) =>
          reservation.name !== name &&
          reservation.scope !== undefined &&
          sameQueue(scope, reservation.scope, aliases),
      )
      .map((reservation) => reservation.name)
      .sort()[0];
  };
  return {
    owner,
    claim(name, scope) {
      const taken = owner(name, scope);
      if (taken !== undefined) return taken;
      if (scope === undefined) claims.delete(name);
      else claims.set(name, scope);
      return undefined;
    },
    current(name) {
      return claims.get(name);
    },
    release(name) {
      claims.delete(name);
    },
    reserve(name, scope) {
      if (reservations.has(name)) return { busy: true };
      const taken = owner(name, scope);
      if (taken !== undefined) return { owner: taken };
      const reservation = { name, token: ++nextToken, scope };
      reservations.set(name, reservation);
      return { reservation };
    },
    commit(reservation) {
      if (reservations.get(reservation.name)?.token !== reservation.token) return undefined;
      const taken = owner(reservation.name, reservation.scope);
      if (taken !== undefined) return taken;
      reservations.delete(reservation.name);
      if (reservation.scope === undefined) claims.delete(reservation.name);
      else claims.set(reservation.name, reservation.scope);
      return undefined;
    },
    releaseReservation(reservation) {
      if (reservations.get(reservation.name)?.token === reservation.token) {
        reservations.delete(reservation.name);
      }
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
