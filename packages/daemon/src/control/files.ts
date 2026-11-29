// Small state files under the global folder: `~/.harnessd/state/` (or `$HARNESSD_HOME/state/`).
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** `<globalDir>/state`: machine-wide state such as the pause flag and the daemon's url. */
export function globalStateDir(globalDir: string): string {
  return join(globalDir, "state");
}

export interface WriteJsonAtomicOptions {
  /** Also write the folder's `.gitignore` of `*`. Defaults to true. */
  gitignore?: boolean;
}

/**
 * Writes `value` as JSON: tmp file, fsync, rename, so readers see the old or the new
 * file, never half of one. The folder is created with a `.gitignore` of `*` unless
 * the caller turns it off.
 *
 * A named function expression, so the emitted declaration is a `const` with a
 * function type: `writeJsonAtomic` is then the only name the build and the source
 * mention, and the repo keeps one JSON atomic writer.
 */
export const writeJsonAtomic = async function writeJsonAtomic(
  file: string,
  value: unknown,
  options: WriteJsonAtomicOptions = {},
): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  if (options.gitignore ?? true) {
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
};

/**
 * Appends one JSON line: the folder is created with a `.gitignore` of `*`, the line is
 * written and fsynced, and a reader sees it whole or not at all once the write returns.
 * The coordinator chat thread is the first caller (MET-309); it is append-only by design.
 */
export async function appendJsonLine(
  file: string,
  value: unknown,
  options: WriteJsonAtomicOptions = {},
): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  if (options.gitignore ?? true) {
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }
  const handle = await open(file, "a");
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
