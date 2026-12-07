// Ships an ok part run (MET-109): the daemon commits the worktree, pushes the branch and
// opens or updates the PR. The agent gets no git write and no GitHub login, so this works
// for every harness sandbox. See docs/LOOP.md.
import { spawn } from "node:child_process";
import type { GitHub } from "../github/client.ts";
import { outOfScope, scopeNote, unexplained } from "./scope.ts";

/** Every git and gh call in the ship step stops after this (D-002, MET-109). */
export const SHIP_TIMEOUT_MS = 60_000;

/** The agent's last message is cut to this many characters in the commit body. */
export const MAX_COMMIT_BODY = 2_000;

export interface ShipInput {
  /** The run's worktree. */
  worktree: string;
  /** The branch the run is on. */
  branch: string;
  issueKey: string;
  title: string;
  /** The Linear issue URL, one line at the end of the PR body. */
  issueUrl?: string;
  /** The agent's last message: the commit body and the PR body. */
  finalText?: string;
  /**
   * The run env from worktree sync: it points `core.excludesFile` at the run's excludes
   * file, so generated native files never enter the commit.
   */
  env?: Record<string, string>;
  /**
   * The part's Files list. When set, edits outside it are flagged: for each file no `Scope:`
   * line of the report names, the commit and PR bodies carry the note (MET-289). A flag never
   * fails the run.
   */
  allowedFiles?: readonly string[];
  /** The files the part's last scope note named; a send-back with the same set posts none. */
  lastScopeNote?: readonly string[];
  /** The Evidence section of the part's last ship; the same section is not posted again. */
  lastEvidence?: string;
  /**
   * The part's Done-when items. When set, the report's Evidence section is checked for one
   * numbered entry per item, and the result says which items it misses (D-066).
   */
  doneWhen?: readonly string[];
  github: GitHub;
  /** One line when the report has no Self-review section (D-095). */
  log?: (line: string) => void;
  timeoutMs?: number;
}

/** What the ship step found in the report's Evidence section (D-066). */
export interface EvidenceCheck {
  /** The section's text, without its heading; undefined when the report has none. */
  section?: string;
  /** The Done-when items with no numbered entry, in brief order. */
  missing: string[];
}

/** Files a run edited outside its Files list, and those its report gives no reason for. */
export interface ScopeFlag {
  files: string[];
  unexplained: string[];
}

export interface Shipped {
  ok: true;
  /** True when the daemon made a commit; false when the agent had already committed. */
  committed: boolean;
  prUrl: string;
  /** False when an open PR already uses the run branch: the push updated it. */
  created: boolean;
  /** Set when the run edited files outside its Files list (MET-289). */
  outOfScope?: ScopeFlag;
  /** The files the PR changes against its branch point, for the overlap gate (D-096). */
  changedFiles?: string[];
  /** Set when the input named Done-when items (D-066). */
  evidence?: EvidenceCheck;
}

export interface ShipFailed {
  ok: false;
  /** One line that explains why the daemon could not ship the run. */
  error: string;
}

export type ShipResult = Shipped | ShipFailed;

/** Commits, pushes and opens or updates the PR. The loop uses `shipPart`. */
export type ShipRun = (input: ShipInput) => Promise<ShipResult>;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}...`;
}

interface GitOptions {
  input?: string;
  timeoutMs?: number;
}

/** Runs git with no shell. Throws with the first line git wrote on failure. */
function git(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options: GitOptions = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? SHIP_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, "--literal-pathspecs", ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) =>
      done(new Error(`could not run git: ${error.message}`, { cause: error })),
    );
    child.on("close", (code) => {
      if (code === 0) return done();
      const detail = oneLine(stderr) || oneLine(stdout);
      done(
        new Error(
          `git ${args.slice(0, 2).join(" ")} exited with code ${code}${detail ? `: ${detail}` : ""}`,
        ),
      );
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

async function exists(worktree: string, ref: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return git(worktree, ["rev-parse", "--verify", "--quiet", ref], env).then(
    () => true,
    () => false,
  );
}

/** `main` or `master`, from `origin/HEAD`; `main` when the remote has no HEAD set. */
export async function defaultBranch(worktree: string, env: NodeJS.ProcessEnv): Promise<string> {
  const head = (
    await git(
      worktree,
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      env,
    ).catch(() => "")
  ).trim();
  if (head.startsWith("origin/")) return head.slice("origin/".length);
  for (const name of ["main", "master"]) {
    if (await exists(worktree, `refs/remotes/origin/${name}`, env)) return name;
  }
  return "main";
}

/** The ref the branch is compared with: the remote default branch when present. */
async function baseRef(worktree: string, base: string, env: NodeJS.ProcessEnv): Promise<string> {
  for (const ref of [`origin/${base}`, base]) {
    if (await exists(worktree, ref, env)) return ref;
  }
  throw new Error(`no ${base} branch to compare with`);
}

/** The agent's final text, then one line with the issue URL. Empty text leaves the line. */
export function prBody(finalText: string | undefined, issueUrl: string | undefined): string {
  const parts: string[] = [];
  const text = finalText?.trim() ?? "";
  if (text !== "") parts.push(text);
  if (issueUrl !== undefined && issueUrl.trim() !== "") parts.push(`Issue: ${issueUrl.trim()}`);
  return parts.join("\n\n");
}

function commitMessage(issueKey: string, title: string, finalText: string | undefined): string {
  const subject = shipTitle(issueKey, title);
  const body = finalText?.trim() ?? "";
  return body === "" ? subject : `${subject}\n\n${cut(body, MAX_COMMIT_BODY)}`;
}

/** The team key of an issue key, escaped for a regex: "MET" from "MET-128". */
function escapedTeamKey(issueKey: string): string {
  return issueKey.replace(/-\d+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The part title without leading copies of its team's issue keys: "[MET-123] cut spend" and
 * "MET-123: MET-120: cut spend" both become "cut spend". Only a prefix is cut, since a key
 * in the middle of a title carries meaning. A key that looks like a word ("UTF-8") is kept
 * unless it is this team's key.
 */
function stripKeyPrefix(issueKey: string, title: string): string {
  const prefix = new RegExp(`^\\[?${escapedTeamKey(issueKey)}-\\d+\\]?(?::[ \\t]*|[ \\t]+|$)`, "i");
  let rest = title.trim();
  while (rest !== "") {
    const match = prefix.exec(rest);
    if (match === null) break;
    rest = rest.slice(match[0].length).trim();
  }
  return rest;
}

/**
 * The commit subject and PR title: `<part key>: <part title>`, with any leading copy of a
 * key of the same team cut from the title, so the title names one issue (MET-128). A Linear
 * GitHub automation moves each issue named in a PR title, so a second key moves a second
 * issue. A title that is only a key becomes the part key, with no second key.
 */
export function shipTitle(issueKey: string, title: string): string {
  const rest = stripKeyPrefix(issueKey, title);
  return rest === "" ? issueKey : `${issueKey}: ${rest}`;
}

/** A `#` heading: its level and its text. */
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
/** An Evidence heading: `## Evidence`, `## Evidence (…)` or `## Evidence:`, any case. */
const EVIDENCE_HEADING = /^evidence\b/i;
/** A bold Evidence line: `**Evidence**`, `**Evidence:**` or `**Evidence**:`, any case. */
const EVIDENCE_BOLD = /^\s*\*\*\s*evidence\s*:?\s*\*\*\s*:?\s*$/i;
/** A Self-review heading: `## Self-review`, `## Self-review (…)` or `## Self-review:`, any case. */
const SELF_REVIEW_HEADING = /^self-review\b/i;
/** A bold Self-review line, in the D-066 Evidence forms. */
const SELF_REVIEW_BOLD = /^\s*\*\*\s*self-review\s*:?\s*\*\*\s*:?\s*$/i;
/** A code fence opens or closes. */
const FENCE = /^\s*(```|~~~)/;
/** A list entry: a bullet, `1.`, `1)` or a bold number `**1.**`, with its indent. */
const LIST_ENTRY = /^(\s*)(?:[-*+]\s+(?:\[[ xX]\]\s*)?|(\d+)[.)](?:\s+|$)|\*\*\s*(\d+)[.)]?)/;
/** A table row, and the row under a table header. */
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/**
 * The lines of the report's first section whose heading the level reader names, from its
 * heading to the next heading of the same or a higher level, outside code fences. A bold
 * heading line ends at a level 1 or 2 heading. Undefined when the report has no such section.
 */
function sectionLines(
  text: string | undefined,
  levelOf: (line: string) => number | undefined,
): string[] | undefined {
  const lines = (text ?? "").split(/\r?\n/);
  let level: number | undefined;
  let fenced = false;
  let start = -1;
  for (const [i, line] of lines.entries()) {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced) continue;
    const found = levelOf(line);
    if (found === undefined) continue;
    level = found;
    start = i;
    break;
  }
  if (start === -1 || level === undefined) return undefined;
  const out: string[] = [];
  fenced = false;
  for (const line of lines.slice(start + 1)) {
    if (FENCE.test(line)) fenced = !fenced;
    const heading = fenced ? null : HEADING.exec(line);
    if (heading?.[1] !== undefined && heading[1].length <= level) break;
    out.push(line);
  }
  return out;
}

/** The heading level of an Evidence or bold Evidence line, or undefined (D-066). */
function evidenceLevel(line: string): number | undefined {
  const heading = HEADING.exec(line);
  if (heading?.[1] !== undefined && EVIDENCE_HEADING.test(heading[2] ?? "")) {
    return heading[1].length;
  }
  if (EVIDENCE_BOLD.test(line)) return 2;
  return undefined;
}

/** The heading level of a Self-review or bold Self-review line, or undefined (D-095). */
function selfReviewLevel(line: string): number | undefined {
  const heading = HEADING.exec(line);
  if (heading?.[1] !== undefined && SELF_REVIEW_HEADING.test(heading[2] ?? "")) {
    return heading[1].length;
  }
  if (SELF_REVIEW_BOLD.test(line)) return 2;
  return undefined;
}

/** The lines of the report's first Evidence section (D-066). */
function evidenceLines(text: string | undefined): string[] | undefined {
  return sectionLines(text, evidenceLevel);
}

/** The text of the report's first Evidence section, trimmed (D-066). */
export function evidenceSection(text: string | undefined): string | undefined {
  const lines = evidenceLines(text);
  return lines === undefined ? undefined : lines.join("\n").trim();
}

/** The text of the report's first Self-review section, trimmed (D-095). */
export function selfReviewSection(text: string | undefined): string | undefined {
  const lines = sectionLines(text, selfReviewLevel);
  return lines === undefined ? undefined : lines.join("\n").trim();
}

/**
 * The section's top-level entries, in order, each with the number it names if any: list
 * items at the outer indent, sub-headings, and table rows under a header. Nested items and
 * fenced lines are not entries. A section with text but no entry counts each paragraph.
 */
function evidenceEntries(lines: readonly string[]): Array<number | undefined> {
  const entries: Array<{ indent: number; n: number | undefined }> = [];
  let fenced = false;
  let paragraphs = 0;
  let inParagraph = false;
  for (const [i, line] of lines.entries()) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (line.trim() === "") {
      inParagraph = false;
      continue;
    }
    if (!inParagraph) paragraphs += 1;
    inParagraph = true;
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const n = /^\**\s*(\d+)/.exec(heading[2] ?? "")?.[1];
      entries.push({ indent: 0, n: n === undefined ? undefined : Number(n) });
      continue;
    }
    if (TABLE_ROW.test(line)) {
      if (TABLE_RULE.test(line) || TABLE_RULE.test(lines[i + 1] ?? "")) continue;
      const n = /^\s*\|\s*(\d+)\s*\|/.exec(line)?.[1];
      entries.push({ indent: 0, n: n === undefined ? undefined : Number(n) });
      continue;
    }
    const match = LIST_ENTRY.exec(line);
    if (match === null) continue;
    const n = match[2] ?? match[3];
    entries.push({ indent: (match[1] ?? "").length, n: n === undefined ? undefined : Number(n) });
  }
  if (entries.length === 0) return Array.from({ length: paragraphs }, () => undefined);
  const outer = Math.min(...entries.map((entry) => entry.indent));
  return entries.filter((entry) => entry.indent <= outer + 1).map((entry) => entry.n);
}

/**
 * The Done-when items the report's Evidence section does not prove, in order. The check is
 * lenient (D-066): the k-th top-level entry proves item k, an entry's own number proves that
 * item, and an item whose text the section names counts too. A report with no section
 * misses every item.
 */
export function missingEvidence(text: string | undefined, doneWhen: readonly string[]): string[] {
  const lines = evidenceLines(text);
  if (lines === undefined) return [...doneWhen];
  const entries = evidenceEntries(lines);
  const proved = new Set<number>();
  for (const [i, n] of entries.entries()) {
    proved.add(i + 1);
    if (n !== undefined) proved.add(n);
  }
  const body = lines.join("\n").toLowerCase();
  return doneWhen.filter(
    (item, i) => !proved.has(i + 1) && !body.includes(item.trim().toLowerCase()),
  );
}

/** The evidence check of a report, when the part names Done-when items (D-066). */
function evidenceCheck(input: ShipInput): EvidenceCheck | undefined {
  if (input.doneWhen === undefined || input.doneWhen.length === 0) return undefined;
  const section = evidenceSection(input.finalText);
  return {
    ...(section === undefined ? {} : { section }),
    missing: missingEvidence(input.finalText, input.doneWhen),
  };
}

/** True when both lists hold the same files, in any order. */
function sameFiles(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((file, i) => file === right[i]);
}

/**
 * The staged tree's edits since the branch point, for the scope check and the overlap gate
 * (MET-289, D-096). The index holds the agent's commits and its staged work, so one diff
 * covers both. A git error leaves the list unknown.
 */
async function changedSinceFork(
  input: ShipInput,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string[] | undefined> {
  try {
    const base = await defaultBranch(input.worktree, env).catch(() => "main");
    const ref = await baseRef(input.worktree, base, env);
    // From the branch point, so commits main gained since then are not the run's edits.
    const fork = (
      await git(input.worktree, ["merge-base", "HEAD", ref], env, { timeoutMs })
    ).trim();
    const out = await git(input.worktree, ["diff", "--cached", "--name-only", "-z", fork], env, {
      timeoutMs,
    });
    return out.split("\0").filter((file) => file !== "");
  } catch {
    return undefined;
  }
}

/**
 * The files the diff leaves out of the Files list (MET-289). A git error skips the check: it
 * only informs the reviewer.
 */
function scopeFlag(changed: readonly string[], input: ShipInput): ScopeFlag | undefined {
  if (input.allowedFiles === undefined || input.allowedFiles.length === 0) return undefined;
  const files = outOfScope(changed, input.allowedFiles);
  if (files.length === 0) return undefined;
  return { files, unexplained: unexplained(files, input.finalText) };
}

/**
 * Commits the worktree with the run's excludes, pushes the branch with no force, then
 * opens a PR when the issue has none. A run with nothing ahead of base fails as
 * "no changes"; a failed push or PR fails with that reason. Never force-pushes.
 */
export async function shipPart(input: ShipInput): Promise<ShipResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...input.env,
    GIT_TERMINAL_PROMPT: "0",
  };
  const timeoutMs = input.timeoutMs ?? SHIP_TIMEOUT_MS;
  const asError = (error: unknown): string =>
    oneLine(error instanceof Error ? error.message : String(error));
  // The section is informational (D-095): a missing one never sends the part back or fails
  // the ship, so one log line is all the loop gets.
  if (selfReviewSection(input.finalText) === undefined) {
    input.log?.(`${input.issueKey}: report has no Self-review section`);
  }

  let committed = false;
  let flag: ScopeFlag | undefined;
  let changedFiles: string[] | undefined;
  let finalText = input.finalText;
  try {
    await git(input.worktree, ["add", "-A"], env, { timeoutMs });
    const staged = (
      await git(input.worktree, ["diff", "--cached", "--name-only"], env, { timeoutMs })
    ).trim();
    changedFiles = await changedSinceFork(input, env, timeoutMs);
    flag = changedFiles === undefined ? undefined : scopeFlag(changedFiles, input);
    if (flag !== undefined && flag.unexplained.length > 0) {
      const note = scopeNote(flag.unexplained);
      const text = input.finalText?.trim() ?? "";
      finalText = text === "" ? note : `${text}\n\n${note}`;
    }
    if (staged !== "") {
      await git(input.worktree, ["commit", "-F", "-"], env, {
        timeoutMs,
        input: commitMessage(input.issueKey, input.title, finalText),
      });
      committed = true;
    }
  } catch (error) {
    return { ok: false, error: `push failed: ${asError(error)}` };
  }

  const base = await defaultBranch(input.worktree, env).catch(() => "main");
  let ahead = 0;
  try {
    const ref = await baseRef(input.worktree, base, env);
    ahead = Number(
      (
        await git(input.worktree, ["rev-list", "--count", `${ref}..HEAD`], env, { timeoutMs })
      ).trim(),
    );
  } catch (error) {
    return { ok: false, error: `push failed: ${asError(error)}` };
  }
  if (!committed && ahead === 0) return { ok: false, error: "no changes" };

  try {
    await git(input.worktree, ["push", "-u", "origin", input.branch], env, { timeoutMs });
  } catch (error) {
    return { ok: false, error: `push failed: ${asError(error)}` };
  }

  const evidence = evidenceCheck(input);
  const scoped = {
    ...(flag === undefined ? {} : { outOfScope: flag }),
    ...(changedFiles === undefined ? {} : { changedFiles }),
    ...(evidence === undefined ? {} : { evidence }),
  };
  /**
   * An open PR keeps its body, so a send-back posts the scope note as a PR comment. A failed
   * comment never fails the ship: the commit body and the review prompt still carry the flag.
   */
  const commentScope = async (number: number): Promise<void> => {
    if (flag === undefined || flag.unexplained.length === 0) return;
    if (sameFiles(flag.unexplained, input.lastScopeNote ?? [])) return;
    await input.github.commentPr(number, scopeNote(flag.unexplained)).catch(() => undefined);
  };
  /**
   * An open PR keeps its body, so a send-back posts its Evidence section as a PR comment
   * (D-066): only when the check passed and the section changed since the last ship. A
   * failed comment never fails the ship: the loop keeps the section for review.
   */
  const commentEvidence = async (number: number): Promise<void> => {
    if (evidence?.section === undefined || evidence.section === "") return;
    if (evidence.missing.length > 0) return;
    if (evidence.section === input.lastEvidence?.trim()) return;
    await input.github.commentPr(number, `## Evidence\n${evidence.section}`).catch(() => undefined);
  };
  try {
    const open = await input.github.findPrByHead(input.branch);
    if (open !== undefined) {
      await commentScope(open.number);
      await commentEvidence(open.number);
      return { ok: true, committed, prUrl: open.url, created: false, ...scoped };
    }
    const issuePr = await input.github.findPrForIssue(input.issueKey);
    if (issuePr !== undefined) {
      // A PR on the same branch may have opened between the two lookups.
      if (issuePr.headRefName === input.branch) {
        if (issuePr.isCrossRepository) {
          return {
            ok: false,
            error: `pr failed: the open PR for ${input.issueKey} is from a fork`,
          };
        }
        await commentScope(issuePr.number);
        await commentEvidence(issuePr.number);
        return { ok: true, committed, prUrl: issuePr.url, created: false, ...scoped };
      }
      return {
        ok: false,
        error: `the open PR for ${input.issueKey} is on branch ${issuePr.headRefName}, not ${input.branch}`,
      };
    }
    const prUrl = await input.github.createPr({
      base,
      head: input.branch,
      title: shipTitle(input.issueKey, input.title),
      body: prBody(finalText, input.issueUrl),
    });
    return { ok: true, committed, prUrl, created: true, ...scoped };
  } catch (error) {
    return { ok: false, error: `pr failed: ${asError(error)}` };
  }
}
