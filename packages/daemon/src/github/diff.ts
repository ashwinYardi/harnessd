// The unified diff of a PR (`gh pr diff`), parsed for the UI (MET-472, D-002).
// No dependency: the daemon parses the text into files, hunks and numbered lines, so the
// view renders it without a parser of its own.
import type { DiffFile, DiffFileStatus, DiffHunk, DiffLine } from "@harnessd/shared";
import type { PullRequestFile } from "./client.ts";

/** A file the diff itself names, before GitHub's file list fills in its counts. */
export interface RawFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  /** True when the diff header said `new file`, `deleted file` or `rename`. */
  detected: boolean;
  binary: boolean;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

/** Strips the `a/` or `b/` prefix git puts on a diff path. */
function stripPrefix(path: string): string {
  return path.startsWith("a/") || path.startsWith("b/") ? path.slice(2) : path;
}

/**
 * A quoted diff path as git writes it. Git C-quotes a non-ASCII name as octal bytes, so
 * decode every escape into bytes and then UTF-8: `"caf\303\251.txt"` is `café.txt` (R8).
 */
function unquotePath(raw: string): string {
  const path = raw.trim();
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const body = path.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const char = body[i] ?? "";
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (next === "\\" || next === '"') {
      bytes.push(next.charCodeAt(0));
      i += 1;
      continue;
    }
    if (next === "t" || next === "n" || next === "r") {
      bytes.push(next === "t" ? 9 : next === "n" ? 10 : 13);
      i += 1;
      continue;
    }
    if (next >= "0" && next <= "7") {
      let octal = "";
      let at = i + 1;
      while (at < body.length && octal.length < 3) {
        const digit = body[at] ?? "";
        if (digit < "0" || digit > "7") break;
        octal += digit;
        at += 1;
      }
      bytes.push(Number.parseInt(octal, 8));
      i = at - 1;
      continue;
    }
    // An unknown escape still names one byte, so the next diff path stays aligned.
    bytes.push(next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function diffPaths(rest: string): [string, string] | undefined {
  const quoted = /^"(.+)" "(.+)"$/.exec(rest);
  if (quoted !== null) {
    return [
      stripPrefix(unquotePath(`"${quoted[1] ?? ""}"`)),
      stripPrefix(unquotePath(`"${quoted[2] ?? ""}"`)),
    ];
  }
  const plain = /^a\/(.+) b\/(.+)$/.exec(rest);
  if (plain !== null) return [stripPrefix(`a/${plain[1]}`), stripPrefix(`b/${plain[2]}`)];
  return undefined;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function emptyFile(path: string): RawFile {
  return {
    path,
    status: "modified",
    detected: false,
    binary: false,
    hunks: [],
    additions: 0,
    deletions: 0,
  };
}

/** Parses the files the diff names, with hunks and old/new line numbers. */
export function parseUnifiedDiff(text: string): RawFile[] {
  const files: RawFile[] = [];
  let current: RawFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of text.split("\n")) {
    const header = /^diff --git (.+)$/.exec(line);
    if (header !== null) {
      const paths = diffPaths(header[1] ?? "");
      const path = paths === undefined ? "" : paths[1];
      current = emptyFile(path);
      if (paths !== undefined && paths[0] !== paths[1]) current.oldPath = paths[0];
      files.push(current);
      hunk = undefined;
      continue;
    }
    if (current === undefined) continue;
    // The patch's final newline makes one empty split entry; it is not a context line (R7).
    if (line === "") {
      hunk = undefined;
      continue;
    }
    // The @@ counts are authoritative: the hunk is over when both sides are used up.
    if (hunk !== undefined && oldRemaining <= 0 && newRemaining <= 0) hunk = undefined;

    if (line.startsWith("new file mode")) {
      current.status = "added";
      current.detected = true;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      current.status = "removed";
      current.detected = true;
      continue;
    }
    if (line.startsWith("rename from ")) {
      current.oldPath = unquotePath(line.slice("rename from ".length));
      current.status = "renamed";
      current.detected = true;
      continue;
    }
    if (line.startsWith("rename to ")) {
      current.path = unquotePath(line.slice("rename to ".length));
      current.status = "renamed";
      current.detected = true;
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      current.binary = true;
      current.hunks = [];
      hunk = undefined;
      continue;
    }
    if (hunk === undefined && line.startsWith("--- ")) {
      const path = unquotePath(line.slice(4));
      if (path === "/dev/null") {
        current.status = "added";
        current.detected = true;
      } else if (current.path === "") {
        current.path = stripPrefix(path);
      }
      continue;
    }
    if (hunk === undefined && line.startsWith("+++ ")) {
      const path = unquotePath(line.slice(4));
      if (path === "/dev/null") {
        current.status = "removed";
        current.detected = true;
      } else {
        current.path = stripPrefix(path);
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = HUNK.exec(line);
      if (match === null) continue;
      oldLine = Number(match[1]);
      newLine = Number(match[3]);
      oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
      newRemaining = match[4] === undefined ? 1 : Number(match[4]);
      hunk = { header: line, lines: [] };
      current.hunks.push(hunk);
      continue;
    }
    if (hunk === undefined) continue;
    if (line.startsWith("\\ No newline at end of file")) continue;

    let diffLine: DiffLine;
    if (line.startsWith("+")) {
      if (newRemaining <= 0) {
        hunk = undefined;
        continue;
      }
      diffLine = { kind: "add", oldLine: null, newLine, text: line.slice(1) };
      newLine += 1;
      newRemaining -= 1;
      current.additions += 1;
    } else if (line.startsWith("-")) {
      if (oldRemaining <= 0) {
        hunk = undefined;
        continue;
      }
      diffLine = { kind: "del", oldLine, newLine: null, text: line.slice(1) };
      oldLine += 1;
      oldRemaining -= 1;
      current.deletions += 1;
    } else if (line.startsWith(" ")) {
      if (oldRemaining <= 0 || newRemaining <= 0) {
        hunk = undefined;
        continue;
      }
      diffLine = { kind: "ctx", oldLine, newLine, text: line.slice(1) };
      oldLine += 1;
      newLine += 1;
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      // A line without a diff prefix is not part of the hunk.
      continue;
    }
    hunk.lines.push(diffLine);
  }
  return files;
}

/**
 * The diff as the view serves it, with GitHub's counts and change kinds when its file list
 * has them (MET-472). A file the list names but the diff does not (a too-large diff or a
 * binary file with no text) still appears, with no hunks.
 */
export function parseDiff(text: string, files: readonly PullRequestFile[] = []): DiffFile[] {
  const raw = parseUnifiedDiff(text);
  const used = new Set<RawFile>();
  const out: DiffFile[] = [];

  for (const entry of files) {
    const match =
      raw.find((file) => file.path === entry.path && !used.has(file)) ??
      raw.find((file) => file.oldPath === entry.path && !used.has(file));
    if (match !== undefined) used.add(match);
    const status = match?.detected === true ? match.status : (entry.status ?? match?.status);
    const file: DiffFile = {
      path: entry.path,
      status: status ?? "modified",
      additions: entry.additions,
      deletions: entry.deletions,
      binary: match?.binary ?? false,
      hunks: match?.hunks ?? [],
    };
    if (match?.oldPath !== undefined) file.oldPath = match.oldPath;
    out.push(file);
  }

  for (const file of raw) {
    if (used.has(file)) continue;
    const entry: DiffFile = {
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      binary: file.binary,
      hunks: file.hunks,
    };
    if (file.oldPath !== undefined) entry.oldPath = file.oldPath;
    out.push(entry);
  }
  return out;
}

/** The file list without hunks, for a diff GitHub refused as too large (MET-472). */
export function diffFilesFromList(files: readonly PullRequestFile[]): DiffFile[] {
  return files.map((entry) => ({
    path: entry.path,
    status: entry.status ?? "modified",
    additions: entry.additions,
    deletions: entry.deletions,
    binary: false,
    hunks: [],
  }));
}

/** True when `gh pr diff` refused because the PR's diff is too large to download. */
export function isDiffTooLarge(message: string): boolean {
  return /diff[^\n]*(too (large|big)|exceed)|too (large|big)[^\n]*diff|HTTP 406/i.test(message);
}
