// Commits the task folder to the harnessd-owned branch refs/heads/harnessd/tasks (D-088).
// It uses git plumbing and a temp index, so HEAD, the owner's index and the working branch
// never change. The branch is never pushed.
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const TASKS_REF = "refs/heads/harnessd/tasks";
/** The task folder, relative to the repo. */
export const TASKS_DIR = ".harnessd/tasks";
const EXCLUDE_LINE = ".harnessd/tasks/";
const NO_OBJECT = "0".repeat(40);

export class TaskGitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskGitError";
  }
}

interface GitOptions {
  /** Extra environment, for example GIT_INDEX_FILE. */
  env?: Record<string, string>;
  /** A non-zero exit is not an error: the result carries the code. */
  allowFail?: boolean;
}

export interface TaskGit {
  /** Adds the task folder to .git/info/exclude, once. */
  ensureExcluded(): Promise<void>;
  /** The commit at the tip of harnessd/tasks, or undefined when the branch does not exist. */
  tip(): Promise<string | undefined>;
  /** Snapshots the whole task folder as a commit on harnessd/tasks. False when nothing changed. */
  commit(message: string): Promise<boolean>;
}

export function createTaskGit(repoDir: string): TaskGit {
  let excluded: Promise<void> | undefined;

  function git(
    args: string[],
    options: GitOptions & { allowFail: true },
  ): Promise<{ code: number; out: string }>;
  function git(args: string[], options?: GitOptions): Promise<string>;
  function git(
    args: string[],
    options: GitOptions = {},
  ): Promise<string | { code: number; out: string }> {
    return new Promise((done, fail) => {
      execFile(
        "git",
        args,
        { cwd: repoDir, env: { ...process.env, ...options.env }, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const out = String(stdout).trim();
          if (options.allowFail) {
            const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
            done({ code, out });
          } else if (error) {
            const detail = String(stderr).trim().split("\n")[0] ?? error.message;
            fail(new TaskGitError(`git ${args[0]} failed: ${detail}`));
          } else done(out);
        },
      );
    });
  }

  async function tip(): Promise<string | undefined> {
    const r = await git(["rev-parse", "--verify", "--quiet", TASKS_REF], { allowFail: true });
    return r.code === 0 && r.out !== "" ? r.out : undefined;
  }

  async function exclude(): Promise<void> {
    const raw = await git(["rev-parse", "--git-path", "info/exclude"]);
    const path = isAbsolute(raw) ? raw : resolve(repoDir, raw);
    const current = await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return "";
      throw e;
    });
    if (current.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_LINE)) return;
    await mkdir(dirname(path), { recursive: true });
    await appendFile(
      path,
      `${current === "" || current.endsWith("\n") ? "" : "\n"}${EXCLUDE_LINE}\n`,
    );
  }

  return {
    ensureExcluded() {
      excluded ??= exclude().catch((e) => {
        excluded = undefined;
        throw e instanceof TaskGitError
          ? e
          : new TaskGitError(`exclude failed: ${(e as Error).message}`);
      });
      return excluded;
    },

    tip,

    async commit(message) {
      await mkdir(join(repoDir, TASKS_DIR), { recursive: true });
      const scratch = await mkdtemp(join(tmpdir(), "harnessd-tasks-index-"));
      try {
        const env = {
          GIT_INDEX_FILE: join(scratch, "index"),
          GIT_AUTHOR_NAME: "harnessd",
          GIT_AUTHOR_EMAIL: "harnessd@localhost",
          GIT_COMMITTER_NAME: "harnessd",
          GIT_COMMITTER_EMAIL: "harnessd@localhost",
        };
        await git(["add", "-f", "-A", "--", TASKS_DIR], { env });
        const tree = await git(["write-tree"], { env });
        const parent = await tip();
        if (parent !== undefined) {
          const same = await git(["rev-parse", `${parent}^{tree}`]);
          if (same === tree) return false;
        }
        const commit = await git(
          ["commit-tree", tree, ...(parent === undefined ? [] : ["-p", parent]), "-m", message],
          { env },
        );
        await git(["update-ref", TASKS_REF, commit, parent ?? NO_OBJECT]);
        return true;
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}
