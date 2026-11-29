// The scope check at the end of a builder run (MET-289): edits to files outside the part's
// Files list are flagged for the reviewer. A flag never fails the run. See docs/LOOP.md.
import { extractSection, sectionList } from "./split.ts";

/** The repo paths a part body's Files section lists. An entry ending in `/` is a folder. */
export function briefFiles(description: string): string[] {
  return sectionList(extractSection(description, "Files"))
    .map((entry) => entry.replace(/^`|`$/g, "").trim())
    .filter((entry) => entry !== "");
}

/**
 * The edited files the Files list does not hold, in edit order. A file under a listed
 * folder is in scope. An empty Files list flags nothing: the body has no brief.
 */
export function outOfScope(changed: readonly string[], allowed: readonly string[]): string[] {
  if (allowed.length === 0) return [];
  const listed = (file: string): boolean =>
    allowed.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));
  return changed.filter((file) => !listed(file));
}

/** The reason lines in the builder's report: `Scope: <file>: <why>`, one per file. */
export function scopeReasons(report: string | undefined): string[] {
  if (report === undefined) return [];
  const out: string[] = [];
  for (const line of report.split(/\r?\n/)) {
    const match = /^\s*(?:[-*]\s+)?(?:\*\*)?Scope(?:\*\*)?\s*:\s*(?:\*\*\s*)?(\S.*?)\s*$/i.exec(
      line,
    );
    if (match?.[1] !== undefined) out.push(match[1]);
  }
  return out;
}

/** The flagged files no reason line names: these go to the PR and the reviewer. */
export function unexplained(files: readonly string[], report: string | undefined): string[] {
  const reasons = scopeReasons(report);
  return files.filter((file) => !reasons.some((reason) => reason.includes(file)));
}

/** The note the commit and PR bodies carry for files edited with no reason. */
export function scopeNote(files: readonly string[]): string {
  return [
    "**Scope check** (MET-289): this run edited files outside the part's Files list, and its report gives no reason:",
    ...files.map((file) => `- \`${file}\``),
    "The reviewer judges whether each edit belongs to this part.",
  ].join("\n");
}
