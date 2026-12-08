// The file overlap gate for parents (D-096). Two planned entries overlap when they name the
// same path, when one is a folder that holds the other, or when one is a glob that matches
// the other. See docs/LOOP.md "Dispatch".
import { globToRegExp } from "./merge.ts";
import { repoPath } from "./plan.ts";

/** True when an entry names a glob rather than one path. */
function isGlob(entry: string): boolean {
  return /[*?[{]/.test(entry);
}

/** True when `folder` is a folder entry that holds `file` (D-096). */
function holds(folder: string, file: string): boolean {
  if (folder.endsWith("/")) return file.startsWith(folder);
  return file.startsWith(`${folder}/`);
}

/** True when two normalized planned entries overlap (D-096). */
function entryOverlaps(a: string, b: string): boolean {
  if (a === b) return true;
  if (holds(a, b) || holds(b, a)) return true;
  if (isGlob(a) && globToRegExp(a).test(b)) return true;
  if (isGlob(b) && globToRegExp(b).test(a)) return true;
  return false;
}

/**
 * The entries in `planned` that overlap an entry in `other`, after normalization. A folder
 * entry (`docs/` or a path that holds another) and a glob both count as an area (D-096).
 */
export function overlapEntries(planned: readonly string[], other: readonly string[]): string[] {
  const entries = other.map(repoPath).filter((entry) => entry !== "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of planned) {
    const entry = repoPath(raw);
    if (entry === "" || seen.has(entry)) continue;
    if (entries.some((otherEntry) => entryOverlaps(entry, otherEntry))) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}
