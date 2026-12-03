// The native files an agent run sees (MET-55, docs/LOOP.md "What an agent run sees"). Before
// a part or QA agent starts, the loop runs `harnessd sync` into its worktree: the global
// layer, then the main repo's `.harnessd/`. Sync never changes, deletes or flags a file the
// worktree tracks (MET-286), so QA checks exactly the PR's code. It writes only untracked
// files, and a per-run excludes file passed in the run's env keeps them out of the agent's
// commits. The shared `.git/info/exclude` and the repo config are never touched. The run's
// own harness config goes to the untracked `.harnessd-run/`, which each adapter reads. A skill
// the run's role leaves out is turned off in each harness's own config; a committed folder
// stays (D-040, D-064).
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ResolvedAgentConfig } from "@harnessd/shared";
import { findProjectForRepo } from "../config/project.ts";
import { globalStateDir } from "../control/files.ts";
import { RUN_DIR, SKILL_ROOTS, SYNC_OUTPUT_PATHS } from "../sync/generate.ts";
import { assertWorkspaceLayer, type SyncOptions, syncRepo } from "../sync/sync.ts";
import { excludesEnv } from "../worktrees/excludes.ts";

const run = promisify(execFile);

/** A git call that hangs fails the run instead of stalling the daemon forever. */
export const SYNC_GIT_TIMEOUT_MS = 60_000;

export interface WorktreeSyncInput {
  /** The main repo: its `.harnessd/` is the workspace layer and holds the workspace vault. */
  repoDir: string;
  /** The Project whose config and state this run uses. */
  projectDir?: string;
  /** The global folder (`~/.harnessd` or `$HARNESSD_HOME`). The excludes file goes under its state/. */
  globalDir: string;
  /** Where the files are written. */
  worktree: string;
  /** Names the excludes file, e.g. the task id. */
  runId: string;
  /** The agent assigned to this run. */
  agent?: Pick<ResolvedAgentConfig, "opencode_permission" | "role" | "skill_names">;
  /** The daemon's environment. Default process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface WorktreeSyncResult {
  /** Paths sync wrote this time, relative to the worktree. Never a tracked file (MET-286). */
  changed: string[];
  /**
   * Untracked skill folders this run removed, relative to the worktree: a withheld skill an
   * earlier run in the same worktree generated (D-040). A tracked folder is never removed.
   */
  removed: string[];
  /** The run's excludes file. */
  excludesFile: string;
  /**
   * Merge into the run's env: points `core.excludesFile` at `excludesFile`, and sets each
   * withheld skill's own off switch (`WITHHELD_SKILL_ENV`).
   */
  env: Record<string, string>;
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, "--literal-pathspecs", ...args], {
    env,
    maxBuffer: 16 * 1024 * 1024,
    timeout: SYNC_GIT_TIMEOUT_MS,
  });
  return stdout;
}

function expandHome(path: string, env: NodeJS.ProcessEnv): string {
  if (path === "~" || path.startsWith("~/")) return join(env.HOME ?? homedir(), path.slice(1));
  return path;
}

/** The owner's own excludes: `core.excludesFile`, else git's default `<XDG>/git/ignore`. */
async function ownerExcludes(worktree: string, env: NodeJS.ProcessEnv): Promise<string> {
  let path = (
    await git(worktree, ["config", "--path", "--get", "core.excludesFile"], env).catch(() => "")
  ).trim();
  if (path === "") {
    const xdg = env.XDG_CONFIG_HOME?.trim() || join(env.HOME ?? homedir(), ".config");
    path = join(xdg, "git", "ignore");
  }
  const text = await readFile(expandHome(path, env), "utf8").catch(() => "");
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

/** One excludes line that matches exactly `path`, from the worktree root. */
export function excludeLine(path: string): string {
  return `/${path.replace(/[\\*?[\]!# ]/g, (c) => `\\${c}`)}`;
}

/** Where a run's excludes file lives. It needs no sync, so the loop can save it first. */
export function excludesFileFor(globalDir: string, runId: string, projectDir?: string): string {
  return join(
    projectDir === undefined ? globalStateDir(globalDir) : join(projectDir, "state"),
    "excludes",
    `${runId.replace(/[^A-Za-z0-9._-]/g, "_")}.gitignore`,
  );
}

/** Skill names a non-UI worktree run leaves out of the pack. The UI agent gets the full pack. */
export const SKILLS_WITHHELD_FROM_NON_UI_RUNS = ["impeccable"] as const;

/**
 * Skills only the coordinator uses (D-043). Builder, QA and reviewer runs never grill,
 * research or prototype, so their turn does not carry those bodies. Domain modeling is
 * no longer coordinator-only (MET-222).
 */
export const SKILLS_WITHHELD_FROM_NON_COORDINATOR_RUNS = [
  "grilling",
  "research",
  "prototype",
] as const;

/** Builder, QA and reviewer runs do not grill; the coordinator does (D-044). */
export const SKILLS_WITHHELD_FROM_NON_COORDINATOR_READING = ["grill-with-docs"] as const;

/** The reviewer reviews; every other role drops code-review (D-044, MET-222). */
export const SKILLS_WITHHELD_FROM_NON_REVIEWER_RUNS = ["code-review"] as const;

/** Every skill a worktree run can leave out. Builder and QA runs leave out all of them. */
const RESTORABLE_SKILLS = [
  ...SKILLS_WITHHELD_FROM_NON_UI_RUNS,
  ...SKILLS_WITHHELD_FROM_NON_COORDINATOR_RUNS,
  ...SKILLS_WITHHELD_FROM_NON_COORDINATOR_READING,
  ...SKILLS_WITHHELD_FROM_NON_REVIEWER_RUNS,
];

/** The skills a run with this role omits (D-040, D-043, D-044). No config key: `enabled = false` still wins. */
export function withheldSkills(role: ResolvedAgentConfig["role"] | undefined): string[] {
  // D-040: only the frontend role does UI work. D-043: only the coordinator grills.
  // MET-222: only the reviewer carries code-review, and domain-modeling is not withheld.
  if (role === "frontend") {
    return [
      ...SKILLS_WITHHELD_FROM_NON_COORDINATOR_RUNS,
      ...SKILLS_WITHHELD_FROM_NON_COORDINATOR_READING,
      ...SKILLS_WITHHELD_FROM_NON_REVIEWER_RUNS,
    ];
  }
  if (role === "coordinator") {
    return [...SKILLS_WITHHELD_FROM_NON_UI_RUNS, ...SKILLS_WITHHELD_FROM_NON_REVIEWER_RUNS];
  }
  if (role === "reviewer") {
    return [
      ...SKILLS_WITHHELD_FROM_NON_UI_RUNS,
      ...SKILLS_WITHHELD_FROM_NON_COORDINATOR_RUNS,
      ...SKILLS_WITHHELD_FROM_NON_COORDINATOR_READING,
    ];
  }
  return [...RESTORABLE_SKILLS];
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Every path sync can write, as git pathspecs: the sync outputs and the run folder. */
const OWNED_PATHSPECS = [
  ...SYNC_OUTPUT_PATHS.map((p) => (p.endsWith("/") ? p.slice(0, -1) : p)),
  RUN_DIR,
];

/**
 * The env that turns off a withheld skill's hooks (MET-286). Claude Code adds hooks from every
 * settings source and can only turn off all of them, so a committed hook of a withheld skill
 * still runs. The skill's own switch stops it and leaves every other hook alone.
 */
export const WITHHELD_SKILL_ENV: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // reference/hooks.md in the impeccable skill: the env var overrides `hook.enabled`.
  impeccable: { IMPECCABLE_HOOK_DISABLED: "1" },
};

/** Every file the worktree tracks under the paths sync owns. */
async function trackedOwned(worktree: string, env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const listed = await git(worktree, ["ls-files", "-z", "--", ...OWNED_PATHSPECS], env);
  return new Set(listed.split("\0").filter(Boolean));
}

/**
 * Undoes what an older sync did (before MET-286): it marked the tracked files it generated or
 * withheld skip-worktree, then rewrote or deleted them. Only those `paths` are cleared, so a
 * flag the owner set elsewhere stays. Git never staged those edits, so putting the index copy
 * back loses nothing the agent could commit.
 */
async function unhideTracked(
  worktree: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (paths.length === 0) return;
  const listed = await git(worktree, ["ls-files", "-v", "-z", "--", ...paths], env);
  const hidden = listed
    .split("\0")
    .filter((entry) => entry.startsWith("S ") || entry.startsWith("s "))
    .map((entry) => entry.slice(2));
  if (hidden.length === 0) return;
  await git(worktree, ["update-index", "--no-skip-worktree", "--", ...hidden], env);
  await git(worktree, ["checkout-index", "-f", "--", ...hidden], env);
}

/**
 * Removes a withheld skill folder that holds no tracked file: an earlier run in this
 * worktree generated it (D-040). A committed folder stays; the harness config turns it off.
 */
async function withholdUntracked(
  worktree: string,
  folder: string,
  tracked: ReadonlySet<string>,
): Promise<string | undefined> {
  if (!(await exists(join(worktree, folder)))) return undefined;
  for (const path of tracked) if (path.startsWith(`${folder}/`)) return undefined;
  await rm(join(worktree, folder), { recursive: true, force: true });
  return folder;
}

/** Builder roles get the OpenCode compaction and tool-output cap (D-045). */
export function isBuilderRole(role: ResolvedAgentConfig["role"] | undefined): boolean {
  return role === "backend" || role === "frontend";
}

/**
 * Syncs the merged native files into `worktree` and hides them from git for this run.
 * Throws when sync fails; the caller fails the run before the agent starts.
 */
export async function syncWorktree(input: WorktreeSyncInput): Promise<WorktreeSyncResult> {
  const env = input.env ?? process.env;
  // Read before the run's env exists, so this is the owner's own setting.
  const owner = await ownerExcludes(input.worktree, env);
  const byRole = withheldSkills(input.agent?.role);
  const workspaceDir = join(input.repoDir, ".harnessd");
  // A missing layer is the error the owner can act on; report it before any git call.
  await assertWorkspaceLayer(workspaceDir);
  // MET-286: sync writes no tracked file, so git sees no change to the PR's code.
  const tracked = await trackedOwned(input.worktree, env);
  const projectDir =
    input.projectDir ?? (await findProjectForRepo(input.globalDir, input.repoDir))?.dir;
  const options: SyncOptions = {
    ...(projectDir === undefined ? {} : { projectDir }),
    repoDir: input.worktree,
    workspaceDir,
    globalDir: input.globalDir,
    omitSkills: byRole,
    // MET-343: the agent's skills key narrows the role set; it never widens it.
    ...(input.agent?.skill_names === undefined ? {} : { keepSkills: input.agent.skill_names }),
    skipPaths: tracked,
    runFiles: true,
    memoryMcpOnly: true,
    ...(isBuilderRole(input.agent?.role) ? { builderLimits: true } : {}),
    ...(input.agent?.opencode_permission === undefined
      ? {}
      : { opencodePermission: input.agent.opencode_permission }),
  };
  // The paths an older sync could have flagged: the tracked files it generated, and the
  // skill folders it withheld from any role.
  const plan = await syncRepo({ ...options, dryRun: true });
  const withheld = [...new Set([...byRole, ...(plan.omitted ?? [])])];
  const withheldFolders = [...new Set([...RESTORABLE_SKILLS, ...withheld])].flatMap((name) =>
    SKILL_ROOTS.map((root) => `${root}/${name}`),
  );
  await unhideTracked(input.worktree, [...(plan.held ?? []), ...withheldFolders], env);
  const { changed, paths } = await syncRepo(options);
  const removed: string[] = [];
  for (const name of withheld) {
    for (const root of SKILL_ROOTS) {
      const folder = await withholdUntracked(input.worktree, `${root}/${name}`, tracked);
      if (folder !== undefined) removed.push(folder);
    }
  }
  const untracked = paths.filter((p) => !tracked.has(p));

  const excludesFile = excludesFileFor(input.globalDir, input.runId, projectDir);
  await mkdir(dirname(excludesFile), { recursive: true });
  const lines = untracked.map(excludeLine);
  await writeFile(
    excludesFile,
    `${owner}# harnessd: files sync wrote into ${input.worktree}\n${lines.join("\n")}\n`,
  );
  const skillEnv = Object.assign({}, ...withheld.map((name) => WITHHELD_SKILL_ENV[name] ?? {}));
  return {
    changed,
    removed,
    excludesFile,
    env: {
      ...excludesEnv(excludesFile, env),
      ...(projectDir === undefined ? {} : { HARNESSD_HOME: input.globalDir }),
      ...skillEnv,
    },
  };
}
