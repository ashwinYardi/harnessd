// The vendored skill folders are tracked, but a synced agent worktree can mark them
// skip-worktree and omit them. The pack tests skip only in that case: a skill deleted from
// the repo is not skip-worktree, so the tests still fail.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PACK } from "./pack.ts";

export const REPO_ROOT = join(import.meta.dirname, "../../..");
export const VENDORED_DIR = ".claude/skills";
export const VENDORED = join(REPO_ROOT, VENDORED_DIR);

function omitted(path: string): boolean {
  try {
    const listing = execFileSync("git", ["ls-files", "-v", "--", path], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    return listing.split("\n").some((line) => line.startsWith("S "));
  } catch {
    return false;
  }
}

const MISSING = PACK.filter((skill) => !existsSync(join(VENDORED, skill.name)));

/** True when every missing skill folder is one this checkout marks skip-worktree. */
export const PACK_OMITTED =
  MISSING.length > 0 && MISSING.every((skill) => omitted(join(VENDORED_DIR, skill.name)));

/** The `test` options that skip a pack test in such a checkout. */
export const PACK_SKIP = PACK_OMITTED
  ? { skip: "this checkout omits the tracked skill folders" }
  : {};
