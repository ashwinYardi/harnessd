// QA: every part's PR is checked against that part's own "Done when" items and Verify
// section before merge (SPEC "Autonomy loop" step 5, D-013, D-014, D-049). See docs/LOOP.md
// "QA".
//
// For each part: find its PR (the part key is in the title), check the PR head out in a
// worktree of its own, run the repo's tests in harnessd, then run the QA agent for a
// strict JSON verdict. A part marked `**QA**: tests` instead runs its Verify commands and
// builds the verdict itself, with no app, browser or agent (MET-200, D-053). When the repo
// declares a product in `[qa]`, harnessd starts it first and, for a web app, a headless
// browser, then stops their trees afterwards (MET-178, MET-179, D-051). harnessd approves
// only when every item passes and the tests pass, whatever the model says; anything else
// requests changes.
// `settleQa` then moves the sub-issues, and the second failed round goes to the human instead
// of looping.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  emptyTokenUsage,
  type HarnessAdapter,
  type Issue,
  isLiveQa,
  isRecord,
  type LinkedIssue,
  type QaConfig,
  type QaKind,
  type ResolvedAgentConfig,
  ROLE_PRESETS,
  type RoleMap,
  roleHasUiArea,
  type StageOnFail,
  type Task,
  type TokenUsage,
} from "@harnessd/shared";
import { killProcessTree } from "../adapters/process.ts";
import type {
  GitHub,
  PullRequest,
  PullRequestCheck,
  PullRequestFile,
  ReviewEvent,
} from "../github/client.ts";
import { isNetworkError } from "../net-error.ts";
import type { TaskSource } from "../tasks/source.ts";
import type { TaskWorktrees } from "../worktrees/index.ts";
import { agentPromptHeader, briefDoneWhen } from "./dispatch.ts";
import { extractJson, runForReply } from "./grill.ts";
import { NEXT_STEP, needsInputRecorder } from "./needs-input.ts";
import type { Notifier } from "./notifier.ts";
import type { PartQa } from "./plan.ts";

import {
  freePort,
  type ProjectQaContext,
  type ProjectQaRepo,
  type QaApp,
  type QaAppInput,
  type QaAppStart,
  type QaAppStep,
  qaUrlEnv,
  qaUrlName,
  startQaApp,
} from "./qa-app.ts";
import { readPartQa } from "./scope-labels.ts";
import {
  extractSection,
  readPartMarker,
  readPartRepo,
  sectionList,
  withoutSections,
} from "./split.ts";
import type { LoopState, NotJudgedCount, QaCase, ReviewedHead } from "./state.ts";

// The review parser reuses the QA parse steps (MET-223, D-041, D-052).
export { extractJson };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Collapses whitespace outside code spans to one space and keeps it inside them as written,
 * so a Verify command with two spaces, a tab or a newline survives (MET-200, owner exception
 * 2026-11-26). A run of N backticks opens a span and the next run of exactly N closes it; an
 * unclosed run is plain text (D-054, C2).
 */
function evidenceLine(text: string): string {
  let out = "";
  let plain = "";
  const flush = () => {
    out += plain.replace(/\s+/g, " ");
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      plain += text[i];
      i += 1;
      continue;
    }
    let n = 0;
    while (text[i + n] === "`") n += 1;
    let close = -1;
    let j = i + n;
    while (j < text.length) {
      if (text[j] !== "`") {
        j += 1;
        continue;
      }
      let m = 0;
      while (text[j + m] === "`") m += 1;
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close === -1) {
      // An unclosed run is plain text.
      plain += text.slice(i, i + n);
      i += n;
      continue;
    }
    flush();
    out += `${"`".repeat(n)}${text.slice(i + n, close)}${"`".repeat(n)}`;
    i = close + n;
  }
  flush();
  return out.trim();
}

// --- the deterministic check: the repo's tests ----------------------------

export interface CommandResult {
  /** Null when the process died from a signal or never started. */
  exitCode: number | null;
  timedOut: boolean;
  /** stdout and stderr interleaved, at most MAX_COMMAND_OUTPUT characters (the tail). */
  output: string;
  /** Why the command could not start. */
  error?: string;
}

/**
 * Runs one shell command in `cwd`. Injectable so tests need no real toolchain. Aborting
 * `signal` (a pause) stops the command. `env` replaces the daemon's environment; the QA app's
 * commands get only its own small one (MET-178).
 */
export type CommandRunner = (
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) => Promise<CommandResult>;

export const MAX_COMMAND_OUTPUT = 64 * 1024;

/** The failing test tail the review comment and the resume prompt share (MET-156). */
export const MAX_TEST_TAIL = 3000;

/**
 * The folder holding the `qa-browser` bin: a PATH entry that already has it, the nearest
 * `node_modules/.bin`, then the built folder beside this module (MET-179). Only a QA run
 * gets this folder first on its PATH.
 */
export function qaBrowserBinDir(
  env: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
): string {
  const has = (dir: string) =>
    existsSync(join(dir, "qa-browser")) || existsSync(join(dir, "qa-browser.cmd"));
  const dirs: string[] = [];
  const moduleDir = dirname(fileURLToPath(moduleUrl));
  for (let dir = moduleDir; ; dir = dirname(dir)) {
    dirs.push(join(dir, "node_modules", ".bin"));
    if (dirname(dir) === dir) break;
  }
  // pnpm links a dependency's bin beside the CLI entry, not only in an ancestor folder.
  const entry = process.argv[1];
  if (entry !== undefined) dirs.push(join(dirname(entry), "..", "node_modules", ".bin"));
  for (const dir of (env.PATH ?? "").split(delimiter)) if (dir !== "") dirs.push(dir);
  for (const dir of dirs) if (has(dir)) return dir;
  // Not installed yet: the folder the build writes qa-browser.js to.
  return fileURLToPath(new URL("../qa-browser", moduleUrl));
}

/** The extra environment only a QA run gets: qa-browser first on PATH, and its run id. */
export function qaBrowserEnvironment(
  runId: string,
  browser: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const bin = qaBrowserBinDir(env);
  return {
    HARNESSD_QA_RUN: runId,
    PATH: [bin, env.PATH ?? ""].filter((part) => part !== "").join(delimiter),
    ...(browser === undefined ? {} : { HARNESSD_QA_BROWSER: browser }),
  };
}

/**
 * `sh -c <command>` in its own process group with CI=1; the group is killed on timeout or
 * abort. With `env`, the child gets exactly that environment, not the daemon's (MET-178).
 */
export const runShellCommand: CommandRunner = (command, cwd, timeoutMs, signal, env) =>
  new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", terminate);
      const result: CommandResult = { exitCode, timedOut, output };
      if (error !== undefined) result.error = error;
      resolve(result);
    };
    let pid: number | undefined;
    function terminate() {
      // The test command may start a run of its own in another process group (D-048).
      if (pid !== undefined) void killProcessTree(pid, 5_000);
    }
    if (signal?.aborted) {
      finish(null, "cancelled");
      return;
    }
    signal?.addEventListener("abort", terminate, { once: true });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("sh", ["-c", command], {
        cwd,
        detached: true,
        env: env === undefined ? { ...process.env, CI: "1" } : env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(null, message(error));
      return;
    }
    pid = child.pid;
    const append = (chunk: string) => {
      output = (output + chunk).slice(-MAX_COMMAND_OUTPUT);
    };
    child.stdout?.setEncoding("utf8").on("data", append);
    child.stderr?.setEncoding("utf8").on("data", append);
    timer = setTimeout(
      () => {
        timedOut = true;
        terminate();
      },
      Math.max(timeoutMs, 1),
    );
    child.on("error", (error) => {
      if (child.pid === undefined) finish(null, error.message);
    });
    child.on("close", (code) => finish(code));
  });

/** The outcome of `qa.setup_command` then `qa.test_command`. */
export interface TestRun {
  passed: boolean;
  /** The command that decided: the failing one, else the test command. */
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  error?: string;
}

/** Runs the setup command (unless empty) and then the tests, within `timeoutMs` in total. */
export async function runQaTests(
  commands: QaConfig,
  cwd: string,
  timeoutMs: number,
  run: CommandRunner = runShellCommand,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<TestRun> {
  const deadline = now() + timeoutMs;
  const steps = [commands.setup_command.trim(), commands.test_command.trim()].filter(Boolean);
  let last: TestRun | undefined;
  for (const command of steps) {
    const left = deadline - now();
    if (left <= 0) {
      // The shared budget is spent: the step does not start with a fresh allowance (D-014).
      return { passed: false, command, exitCode: null, timedOut: true, output: "" };
    }
    const result = await run(command, cwd, left, signal);
    last = {
      passed: result.exitCode === 0 && !result.timedOut && result.error === undefined,
      command,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      output: result.output,
    };
    if (result.error !== undefined) last.error = result.error;
    if (!last.passed || signal?.aborted) return last;
  }
  return last ?? { passed: false, command: "", exitCode: null, timedOut: false, output: "" };
}

/** One Verify command of a `QA: tests` part and its result. */
export interface VerifyRun {
  check: VerifyCheck;
  result: CommandResult;
}

function commandPassed(result: CommandResult): boolean {
  return result.exitCode === 0 && !result.timedOut && result.error === undefined;
}

/**
 * Runs a `QA: tests` part's Verify commands in order, stopping at the first failure or when
 * the round's budget runs out; a command that never starts because the budget is spent is a
 * timeout, which is a failing command. No QA agent runs and no app starts (D-014, D-053).
 */
export async function runVerifyChecks(
  checks: readonly VerifyCheck[],
  cwd: string,
  timeoutMs: number,
  run: CommandRunner = runShellCommand,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<VerifyRun[]> {
  const deadline = now() + timeoutMs;
  const out: VerifyRun[] = [];
  for (const check of checks) {
    if (signal?.aborted) break;
    const left = deadline - now();
    if (left <= 0) {
      // The shared budget is spent: the command does not start with a fresh allowance.
      out.push({ check, result: { exitCode: null, timedOut: true, output: "" } });
      break;
    }
    const result = await run(check.run, cwd, left, signal);
    out.push({ check, result });
    if (!commandPassed(result) || signal?.aborted) break;
  }
  return out;
}

function verifyEvidence(result: CommandResult): string {
  if (result.error !== undefined) return `could not run (${oneLine(result.error)})`;
  if (result.timedOut) return "timed out";
  return `exited with code ${result.exitCode ?? "null (killed)"}`;
}

/**
 * One Verify command's evidence: the command and its exit code, plus what its output should
 * show when it passed. A failing command keeps the exact `Verify: <cmd> exited with code <n>`
 * send-back line, so its expected text is left out (D-046, D-053).
 */
function verifyRunEvidence(entry: VerifyRun): string {
  const line = `\`${entry.check.run}\` ${verifyEvidence(entry.result)}`;
  if (!commandPassed(entry.result) || entry.check.expect === "") return line;
  return `${line} (expected: ${entry.check.expect})`;
}

function describeTests(tests: TestRun): string {
  if (tests.passed) return `\`${tests.command}\` passed`;
  if (tests.timedOut) return `\`${tests.command}\` timed out`;
  if (tests.error !== undefined)
    return `\`${tests.command}\` could not run (${oneLine(tests.error)})`;
  return `\`${tests.command}\` exited with code ${tests.exitCode ?? "null (killed)"}`;
}

function tail(text: string, chars: number): string {
  const t = text.trimEnd();
  return t.length <= chars ? t : `…${t.slice(-chars)}`;
}

/** The actual side of a daemon-built case: the exit status and the command's test tail. */
function caseActual(run: {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  error?: string;
}): string {
  const status =
    run.error !== undefined
      ? `could not run (${oneLine(run.error)})`
      : run.timedOut
        ? "timed out"
        : `exited with code ${run.exitCode ?? "null (killed)"}`;
  const body = tail(run.output, MAX_TEST_TAIL);
  return body === "" ? status : `${status}\n${body}`;
}

/** The case the daemon builds for its own failing test or Verify command (D-054). */
function daemonCase(
  item: "Tests" | "Verify",
  command: string,
  run: { exitCode: number | null; timedOut: boolean; output: string; error?: string },
): QaCase {
  return { id: "T1", item, repro: command, expected: "exit 0", actual: caseActual(run) };
}

/**
 * The cases of a review: the daemon's own T1 for a failing test or Verify command, then the
 * agent's cases in reply order (D-054).
 */
function reviewCases(
  verdict: ParsedQaVerdict,
  tests: TestRun,
  verifyFailed: VerifyRun | undefined,
): QaCase[] {
  const out: QaCase[] = [];
  if (!tests.passed && tests.command.trim() !== "") {
    out.push(daemonCase("Tests", tests.command, tests));
  }
  if (verifyFailed !== undefined) {
    out.push(daemonCase("Verify", verifyFailed.check.run, verifyFailed.result));
  }
  if (verdict.ok) out.push(...verdict.verdict.cases);
  return out;
}

/** The saved cases a round re-checks, or undefined for a full round (D-054). */
function reQaCasesFor(reviewed: ReviewedHead | undefined, head: string): QaCase[] | undefined {
  if (reviewed?.verdict !== "changes_requested") return undefined;
  if (reviewed.cases === undefined || reviewed.cases.length === 0) return undefined;
  // The same head is not a new round: run the full check instead (D-040).
  if (reviewed.sha === head) return undefined;
  return reviewed.cases;
}

/** The re-QA verdict as the existing review pipeline's items, with its Verify result last. */
function reQaAsVerdict(verdict: ReQaVerdict, tests: TestRun): QaVerdict {
  return {
    items: [
      ...verdict.cases.map((c) => ({ text: c.id, pass: c.pass, evidence: c.evidence })),
      { text: "Verify", pass: verdict.verify.pass, evidence: verdict.verify.evidence },
    ],
    testsPassed: tests.passed,
    cases: [],
  };
}

// --- the verdict ------------------------------------------------------------

export interface QaVerdictItem {
  text: string;
  pass: boolean;
  evidence: string;
}

export interface QaVerdict {
  items: QaVerdictItem[];
  testsPassed: boolean;
  /** One case per failing item; empty when every item passes (D-054). */
  cases: QaCase[];
}

export type ParsedQaVerdict =
  | { ok: true; verdict: QaVerdict }
  | {
      ok: false;
      error: string;
      /** Set when the reply was not valid JSON, even after the backslash repair (D-052). */
      kind?: "not_json";
    };

/** The characters JSON allows right after a backslash inside a string. */
const JSON_ESCAPES = '"\\/bfnrtu';

/**
 * Repairs a stray backslash inside a JSON string (MET-196, D-052): a backslash before a
 * character JSON does not allow after it becomes `\\` plus that character. A valid pair,
 * such as `\\` or `\"`, is kept as it is, and `\u` is left for JSON.parse to judge.
 */
export function repairJsonBackslashes(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    if (next !== undefined && JSON_ESCAPES.includes(next)) {
      out += ch + next;
      i += 1;
      continue;
    }
    out += "\\\\";
    if (next !== undefined) {
      out += next;
      i += 1;
    }
  }
  return out;
}

/** Every line-start "{" candidate that runs to the last "}", newest first. */
export function trailingJsonObjects(text: string): string[] {
  const end = text.lastIndexOf("}");
  if (end === -1) return [];
  const candidates: string[] = [];
  let start = text.lastIndexOf("\n{", end);
  while (start > 0) {
    candidates.push(text.slice(start + 1, end + 1));
    start = text.lastIndexOf("\n{", start - 1);
  }
  return candidates;
}

/**
 * Parses the reply's JSON, repairing stray backslashes only after the first parse fails
 * (MET-196). The repair runs on the extracted text and on each trailing-object candidate,
 * so a verdict in prose is still found. The review verdict reuses this (MET-223).
 */
export function parseStrictJson(text: string): { value: unknown } | { error: Error } {
  const extracted = extractJson(text);
  let first: Error | undefined;
  try {
    return { value: JSON.parse(extracted) };
  } catch (error) {
    first = error as Error;
  }
  for (const candidate of [extracted, ...trailingJsonObjects(text.trim())]) {
    try {
      return { value: JSON.parse(repairJsonBackslashes(candidate)) };
    } catch {
      // Try the next candidate; the first error stays for the message.
    }
  }
  return { error: first as Error };
}

/** The JSON shape the QA agent must end with. */
export const QA_VERDICT_SHAPE = `{
  "items": [{ "text": "string", "pass": true | false, "evidence": "string" }],
  "testsPassed": true | false,
  "cases": [{ "id": "C1", "item": "string", "repro": "string", "expected": "string", "actual": "string" }]
}`;

const ITEM_KEYS = ["text", "pass", "evidence"];
const CASE_KEYS = ["id", "item", "repro", "expected", "actual"];

/** A case names a failing verdict item's exact text, or the `Verify` item (D-054). */
function caseNamesFailingItem(item: string, items: readonly QaVerdictItem[]): boolean {
  return item === "Verify" || items.some((entry) => !entry.pass && entry.text === item);
}

/**
 * Strictly validates a verdict: known keys only, booleans for `pass` and `testsPassed`,
 * non-empty `text` and `evidence`, exactly one item per checked item, the last of which is
 * `Verify` (MET-162), and one well-formed case per failing item (D-054).
 */
export function parseQaVerdict(text: string, expectedItems: number): ParsedQaVerdict {
  const parsed = parseStrictJson(text);
  if ("error" in parsed) {
    return { ok: false, error: `not JSON: ${parsed.error.message}`, kind: "not_json" };
  }
  const value = parsed.value;
  if (!isRecord(value)) return { ok: false, error: "expected a JSON object" };
  for (const key of Object.keys(value)) {
    if (key !== "items" && key !== "testsPassed" && key !== "cases") {
      return { ok: false, error: `unknown key "${key}"` };
    }
  }
  if (!Array.isArray(value.items)) return { ok: false, error: "items: expected an array" };
  if (typeof value.testsPassed !== "boolean") {
    return { ok: false, error: "testsPassed: expected true or false" };
  }
  if (value.items.length !== expectedItems) {
    return {
      ok: false,
      error: `items: expected ${expectedItems}, one per item plus "Verify", got ${value.items.length}`,
    };
  }
  const items: QaVerdictItem[] = [];
  for (const [i, raw] of value.items.entries()) {
    const path = `items[${i}]`;
    if (!isRecord(raw)) return { ok: false, error: `${path}: expected an object` };
    for (const key of Object.keys(raw)) {
      if (!ITEM_KEYS.includes(key)) return { ok: false, error: `${path}: unknown key "${key}"` };
    }
    if (typeof raw.pass !== "boolean") {
      return { ok: false, error: `${path}.pass: expected true or false` };
    }
    for (const key of ["text", "evidence"]) {
      const v = raw[key];
      if (typeof v !== "string" || v.trim() === "") {
        return { ok: false, error: `${path}.${key}: expected a non-empty string` };
      }
    }
    items.push({
      text: (raw.text as string).trim(),
      pass: raw.pass,
      evidence: (raw.evidence as string).trim(),
    });
  }
  if (!Array.isArray(value.cases)) return { ok: false, error: "cases: expected an array" };
  const cases: QaCase[] = [];
  for (const [i, raw] of value.cases.entries()) {
    const path = `cases[${i}]`;
    if (!isRecord(raw)) return { ok: false, error: `${path}: expected an object` };
    for (const key of Object.keys(raw)) {
      if (!CASE_KEYS.includes(key)) return { ok: false, error: `${path}: unknown key "${key}"` };
    }
    for (const key of CASE_KEYS) {
      const v = raw[key];
      if (typeof v !== "string" || v.trim() === "") {
        return { ok: false, error: `${path}.${key}: expected a non-empty string` };
      }
    }
    const id = (raw.id as string).trim();
    const expectedId = `C${i + 1}`;
    if (id !== expectedId) {
      return { ok: false, error: `${path}.id: expected "${expectedId}"` };
    }
    const item = (raw.item as string).trim();
    if (!caseNamesFailingItem(item, items)) {
      return { ok: false, error: `${path}.item: expected the text of a failing item or "Verify"` };
    }
    cases.push({
      id,
      item,
      repro: (raw.repro as string).trim(),
      expected: (raw.expected as string).trim(),
      actual: (raw.actual as string).trim(),
    });
  }
  return { ok: true, verdict: { items, testsPassed: value.testsPassed, cases } };
}

/** One saved case's result in a re-QA verdict (D-054). */
export interface ReQaCaseVerdict {
  id: string;
  pass: boolean;
  evidence: string;
}

/** A re-QA verdict: each saved case's result and the Verify commands' result (D-054). */
export interface ReQaVerdict {
  cases: ReQaCaseVerdict[];
  verify: { pass: boolean; evidence: string };
}

export type ParsedReQaVerdict =
  | { ok: true; verdict: ReQaVerdict }
  | {
      ok: false;
      error: string;
      /** Set when the reply was not valid JSON, even after the backslash repair (D-052). */
      kind?: "not_json";
    };

/** The JSON shape a re-QA agent must end with (D-054). */
export const RE_QA_VERDICT_SHAPE = `{
  "cases": [{ "id": "C1", "pass": true | false, "evidence": "string" }],
  "verify": { "pass": true | false, "evidence": "string" }
}`;

const RE_QA_CASE_KEYS = ["id", "pass", "evidence"];
const RE_QA_VERIFY_KEYS = ["pass", "evidence"];

/**
 * Strictly validates a re-QA verdict: known keys only, exactly one entry per saved case id,
 * booleans for every `pass`, and non-empty evidence (D-054). A missing, duplicate or unknown
 * id, an unknown key or empty evidence is a schema error. Invalid JSON after the backslash
 * repair stays `not_json` (D-052).
 */
export function parseReQaVerdict(
  text: string,
  saved: readonly string[] | readonly QaCase[],
): ParsedReQaVerdict {
  const savedIds = saved.map((entry) => (typeof entry === "string" ? entry : entry.id));
  const parsed = parseStrictJson(text);
  if ("error" in parsed) {
    return { ok: false, error: `not JSON: ${parsed.error.message}`, kind: "not_json" };
  }
  const value = parsed.value;
  if (!isRecord(value)) return { ok: false, error: "expected a JSON object" };
  for (const key of Object.keys(value)) {
    if (key !== "cases" && key !== "verify") {
      return { ok: false, error: `unknown key "${key}"` };
    }
  }
  if (!Array.isArray(value.cases)) return { ok: false, error: "cases: expected an array" };
  if (!isRecord(value.verify)) return { ok: false, error: "verify: expected an object" };
  for (const key of Object.keys(value.verify)) {
    if (!RE_QA_VERIFY_KEYS.includes(key)) {
      return { ok: false, error: `verify: unknown key "${key}"` };
    }
  }
  if (typeof value.verify.pass !== "boolean") {
    return { ok: false, error: "verify.pass: expected true or false" };
  }
  const verifyEvidence = value.verify.evidence;
  if (typeof verifyEvidence !== "string" || verifyEvidence.trim() === "") {
    return { ok: false, error: "verify.evidence: expected a non-empty string" };
  }

  const savedSet = new Set(savedIds);
  const seen = new Set<string>();
  const found: ReQaCaseVerdict[] = [];
  for (const [i, raw] of value.cases.entries()) {
    const path = `cases[${i}]`;
    if (!isRecord(raw)) return { ok: false, error: `${path}: expected an object` };
    for (const key of Object.keys(raw)) {
      if (!RE_QA_CASE_KEYS.includes(key)) {
        return { ok: false, error: `${path}: unknown key "${key}"` };
      }
    }
    if (typeof raw.pass !== "boolean") {
      return { ok: false, error: `${path}.pass: expected true or false` };
    }
    if (typeof raw.id !== "string" || raw.id.trim() === "") {
      return { ok: false, error: `${path}.id: expected a non-empty string` };
    }
    const id = raw.id.trim();
    if (typeof raw.evidence !== "string" || raw.evidence.trim() === "") {
      return { ok: false, error: `${path}.evidence: expected a non-empty string` };
    }
    if (!savedSet.has(id)) return { ok: false, error: `${path}.id: not a saved case "${id}"` };
    if (seen.has(id)) return { ok: false, error: `${path}.id: duplicate "${id}"` };
    seen.add(id);
    found.push({ id, pass: raw.pass, evidence: raw.evidence.trim() });
  }
  for (const id of savedIds) {
    if (!seen.has(id)) return { ok: false, error: `cases: missing saved case "${id}"` };
  }
  // Keep the saved order, so a later send-back lists the cases as they were recorded.
  const cases: ReQaCaseVerdict[] = [];
  for (const id of savedIds) {
    const entry = found.find((c) => c.id === id);
    if (entry !== undefined) cases.push(entry);
  }
  return {
    ok: true,
    verdict: {
      cases,
      verify: { pass: value.verify.pass, evidence: verifyEvidence.trim() },
    },
  };
}

// --- a Project QA round's several apps (D-097) --------------------------------

/** One app a `project` QA round starts. */
export interface ProjectQaApp {
  /** The repo name, which names the app in the prompt and its url env key. */
  name: string;
  /** The repo layer's `[qa]` table. */
  qa: QaConfig;
  /** The checkout the app runs in: the PR head for the part's repo, else a scratch checkout. */
  cwd: string;
  area: "backend" | "frontend";
}

/** One started app as the QA prompt names it. */
export interface ProjectQaAppPrompt {
  repo: string;
  kind: QaKind;
  url?: string;
  command?: string;
}

export interface StartedProjectApps {
  /** Every started app, in the order they started. */
  apps: QaApp[];
  /** The same apps as the prompt lists them. */
  prompt: ProjectQaAppPrompt[];
  /** `HARNESSD_QA_URL_<NAME>` values every app got. */
  urls: Record<string, string>;
  /** Stops every app's process tree. */
  stop(): Promise<void>;
}

export type ProjectAppsStart =
  | { ok: true; started: StartedProjectApps }
  | {
      ok: false;
      /** The repo whose app failed, for the D-051 setup log line. */
      repo: string;
      step: QaAppStep;
      detail: string;
      error?: string;
    };

/**
 * Starts every app of a `project` QA round (D-097). Ports are picked before the first start,
 * so every app gets `HARNESSD_QA_URL_<NAME>` for every started app, its own url included.
 * A failure stops the apps already started and names the repo; the caller makes it a D-051
 * setup error and removes the scratch checkouts.
 */
export async function startProjectApps(options: {
  apps: readonly ProjectQaApp[];
  budgetMs: number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  signal?: AbortSignal;
  /** Test hooks. */
  startApp?: (input: QaAppInput) => Promise<QaAppStart>;
  run?: QaAppInput["run"];
  pickPort?: () => Promise<number>;
  now?: () => number;
}): Promise<ProjectAppsStart> {
  const startApp = options.startApp ?? startQaApp;
  const pickPort = options.pickPort ?? freePort;
  const now = options.now ?? Date.now;
  const deadline = now() + Math.max(options.budgetMs, 1);
  const live = options.apps.filter((app) => app.qa.kind !== undefined);
  const ports = new Map<ProjectQaApp, number>();
  for (const app of live) {
    if (app.qa.kind === "cli") continue;
    try {
      let port = await pickPort();
      // A closed probe socket may hand the same port back: every app gets its own.
      for (let i = 0; i < 20 && [...ports.values()].includes(port); i++) {
        port = await pickPort();
      }
      ports.set(app, port);
    } catch (error) {
      return { ok: false, repo: app.name, step: "start", detail: message(error) };
    }
  }
  const urlOf = (app: ProjectQaApp): string | undefined => {
    const template = app.qa.url?.trim() ?? "";
    const port = ports.get(app);
    if (template === "" || port === undefined) return undefined;
    return template.replaceAll("{port}", String(port));
  };
  const urls = qaUrlEnv(live.map((app) => ({ name: app.name, url: urlOf(app) })));
  const apps: QaApp[] = [];
  const prompt: ProjectQaAppPrompt[] = [];
  const stopAll = async (): Promise<void> => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app === undefined) continue;
      await app.stop().catch((error) => {
        options.log?.(`could not stop ${app.kind ?? "the"} app: ${message(error)}`);
      });
    }
  };
  for (const spec of live) {
    const port = ports.get(spec);
    const input: QaAppInput = {
      qa: spec.qa,
      cwd: spec.cwd,
      area: spec.area,
      budgetMs: Math.max(deadline - now(), 1),
      extraEnv: urls,
      ...(port === undefined ? {} : { port }),
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    const result = await startApp(input);
    if (!result.ok) {
      await stopAll();
      return {
        ok: false,
        repo: spec.name,
        step: result.step,
        detail: result.detail,
        ...(result.error === undefined ? {} : { error: result.error }),
      };
    }
    apps.push(result.app);
    const kind = result.app.kind ?? spec.qa.kind;
    if (kind !== undefined) {
      const url = result.app.url;
      const command = spec.qa.start?.trim();
      prompt.push({
        repo: spec.name,
        kind,
        ...(url === undefined ? {} : { url }),
        ...(url === undefined && command ? { command } : {}),
      });
    }
  }
  return { ok: true, started: { apps, prompt, urls, stop: stopAll } };
}

// --- the prompt ---------------------------------------------------------------

/** The part's own "Done when" items; empty for a body from before MET-162. */
export function partItems(part: LinkedIssue): string[] {
  // The same list the builder numbered its Evidence by (D-066, D-067).
  return briefDoneWhen(part.description);
}

/**
 * The lines of the part's own Verify section, trimmed at the ends only: a command keeps the
 * spaces inside its quotes, so the daemon runs it exactly as written (MET-200).
 */
export function partVerify(part: LinkedIssue): string[] {
  return sectionList(extractSection(part.description, "Verify")).map((line) => line.trim());
}

/**
 * The QA scope the part body names: its Verify commands, the QA agent or none (D-053, D-084).
 * The label override is applied by the loop, which passes the effective scope in `scope`.
 */
export function partQaMode(part: LinkedIssue): PartQa {
  return readPartQa(part.description);
}

/** One Verify line split into its command and what its output must show. */
export interface VerifyCheck {
  run: string;
  expect: string;
}

/**
 * The part's Verify commands, in order, taken from the backticked text before the arrow. A
 * line without that form is skipped: the part has no runnable command there (D-053).
 */
export function partVerifyChecks(part: LinkedIssue): VerifyCheck[] {
  const out: VerifyCheck[] = [];
  for (const line of partVerify(part)) {
    const match = /^`([^`]+)`\s*(?:→|->)\s*(.*)$/.exec(line);
    if (match?.[1] === undefined || match[1].trim() === "") continue;
    out.push({ run: match[1].trim(), expect: (match[2] ?? "").trim() });
  }
  return out;
}

/** True when every Verify line named a backticked command for the daemon to run. */
function partVerifyComplete(part: LinkedIssue): boolean {
  const lines = partVerify(part);
  return lines.length > 0 && partVerifyChecks(part).length === lines.length;
}

/**
 * True when QA of this part starts a QA agent run. A `verify` part with a backticked command
 * on every Verify line runs tests only, with no agent (D-053), so it takes no run slot (D-092).
 */
export function qaNeedsAgent(part: LinkedIssue, scope: PartQa | undefined): boolean {
  const mode = scope ?? partQaMode(part);
  return !(mode === "verify" && partVerifyComplete(part));
}

/**
 * What QA checks for one part (MET-162): the part's own "Done when" items, plus one last
 * item "Verify". A body without those sections falls back to the parent's checklist.
 */
export const PLAN_ITEM = "Plan";

/** True when the part body carries a Do not touch section (D-109). */
export function partHasPlan(part: LinkedIssue): boolean {
  return extractSection(part.description, "Do not touch") !== "";
}

export function qaChecklist(parent: Issue, part?: LinkedIssue): string[] {
  if (part !== undefined && partHasItems(part)) {
    return [...partItems(part), ...(partHasPlan(part) ? [PLAN_ITEM] : []), "Verify"];
  }
  return parentChecklist(parent);
}

/** True when the part body has both its Done-when items and its Verify section. */
function partHasItems(part: LinkedIssue): boolean {
  return partItems(part).length > 0 && partVerify(part).length > 0;
}

/** The parent's "Done when" items; an issue without any is checked "as written". */
function parentChecklist(parent: Issue): string[] {
  if (parent.doneWhen.length === 0) return [`Matches ${parent.key} as written`];
  return parent.doneWhen.map((d) => oneLine(d.text));
}

/** Files listed after the cut diff; at most this many (D-040). */
const MAX_PROMPT_FILES = 200;

/** The diff is cut here; the file list follows the cut (D-040). */
export const MAX_PROMPT_DIFF = 24_000;

export interface QaPromptInput {
  agent: ResolvedAgentConfig;
  qa: LinkedIssue;
  parent: Issue;
  part: LinkedIssue;
  pr: PullRequest;
  /** The PR's unified diff, when `gh pr diff` answered. */
  diff?: string;
  /** The PR head's CI checks, when `gh pr view` answered. */
  ci?: PullRequestCheck[];
  /** Undefined when `gh` could not list them. */
  files: PullRequestFile[] | undefined;
  checklist: string[];
  /** The part's Verify commands, each with what it must show (MET-162). */
  verify?: string[];
  tests: TestRun;
  /** The running app, when the repo declares one (MET-177, D-051). */
  app?: { kind: QaKind; url?: string; command?: string };
  /** Every running app of a `project` round (D-097); replaces `app` when set. */
  apps?: ProjectQaAppPrompt[];
  /** The builder's Evidence section from the last ship (D-066, D-067). */
  evidence?: string;
}

/** The diff, cut to `MAX_PROMPT_DIFF`, and how much was left out. */
export function cutDiff(diff: string): { text: string; omitted: number } {
  if (diff.length <= MAX_PROMPT_DIFF) return { text: diff, omitted: 0 };
  return { text: diff.slice(0, MAX_PROMPT_DIFF), omitted: diff.length - MAX_PROMPT_DIFF };
}

/** The CI checks as one line each, for the QA and review prompts (D-067). */
export function describeCi(checks: PullRequestCheck[] | undefined): string {
  if (checks === undefined) return "(could not read the checks; run `gh pr checks`)";
  if (checks.length === 0) return "(no checks yet)";
  return checks.map((c) => `- ${c.name}: ${c.detail.toLowerCase()}`).join("\n");
}

/** How QA tests an item against each kind of product (MET-180). */
const LIVE_CHECK: Record<QaKind, string> = {
  web: "Use qa-browser: `open` the url at 390x844 and again at 1280x800, click and type as an item needs, and screenshot what you checked.",
  api: "Call the api with curl (or another HTTP client) and quote the status and the body.",
  cli: "Run the product's commands with the inputs an item names and quote their output.",
};

/** The App section: where the product runs and what kind it is (MET-180). */
function appSection(app: NonNullable<QaPromptInput["app"]>): string {
  if (app.url !== undefined) {
    return `## App\nThe product is running at ${app.url} (kind ${app.kind}). Check each item against it.`;
  }
  const command = app.command === undefined ? "`qa.start`" : `\`${app.command}\``;
  return (
    `## App\nThe product is a ${app.kind} (kind ${app.kind}). ` +
    `Run it with ${command}; harnessd starts no server.`
  );
}

/** The Apps section of a `project` round: each repo and its url (D-097). */
function appsSection(apps: readonly ProjectQaAppPrompt[]): string {
  const lines = [
    "## Apps",
    "The Project's apps are running. Check each item against every app it names.",
  ];
  for (const app of apps) {
    if (app.url !== undefined) {
      lines.push(`- ${app.repo}: ${app.url} (kind ${app.kind})`);
      continue;
    }
    const command = app.command === undefined ? "`qa.start`" : `\`${app.command}\``;
    lines.push(`- ${app.repo}: a ${app.kind}; run it with ${command}.`);
  }
  const names = apps
    .filter((app) => app.url !== undefined)
    .map((app) => `HARNESSD_QA_URL_${qaUrlName(app.repo)}`);
  if (names.length > 0) {
    lines.push(`Each app gets ${names.join(", ")} in its environment.`);
  }
  return lines.join("\n");
}

/** The live-check instruction for every kind a round starts (D-097). */
function liveCheck(apps: readonly ProjectQaAppPrompt[]): string {
  return [...new Set(apps.map((app) => app.kind))].map((kind) => LIVE_CHECK[kind]).join(" ");
}

/** The QA agent's prompt for one PR. */
export function buildQaPrompt(input: QaPromptInput): string {
  const {
    agent,
    qa,
    parent,
    part,
    pr,
    diff,
    ci,
    files,
    checklist,
    verify,
    tests,
    app,
    apps,
    evidence,
  } = input;
  const live = apps !== undefined && apps.length > 0 ? apps : undefined;
  const liveKinds: ProjectQaAppPrompt[] =
    live ?? (app === undefined ? [] : [{ repo: "", kind: app.kind }]);
  const hasLive = liveKinds.length > 0;
  const out = agentPromptHeader(agent, qa);
  const ownItems = partHasItems(part);
  const doneWhen = ownItems ? `${part.key}: ${part.title}` : `${parent.key}: ${parent.title}`;
  const brief = withoutSections(
    part.description,
    ownItems ? ["Grill calls", "Done when", "Verify"] : ["Grill calls"],
  );

  let fileList: string;
  if (files === undefined) fileList = "(could not list them; run `gh pr diff`)";
  else if (files.length === 0) fileList = "(none)";
  else {
    fileList = files
      .slice(0, MAX_PROMPT_FILES)
      .map((f) => `- ${f.path} (+${f.additions} -${f.deletions})`)
      .join("\n");
    if (files.length > MAX_PROMPT_FILES) {
      fileList += `\n- … ${files.length - MAX_PROMPT_FILES} more`;
    }
  }

  const cut = diff === undefined ? undefined : cutDiff(diff);
  const diffSection =
    cut === undefined
      ? "## Diff\n(could not read it; run `gh pr diff` in this worktree.)"
      : `## Diff\n\`\`\`diff\n${cut.text || "(empty)"}\n\`\`\`` +
        (cut.omitted > 0
          ? `\nThe diff was cut after ${MAX_PROMPT_DIFF} characters; ${cut.omitted} were left out. ` +
            `Run \`gh pr diff ${pr.number}\` for the rest.`
          : "");

  out.push(
    `## PR to verify\nPart ${part.key}: ${part.title} (${part.url})\n` +
      `PR #${pr.number}: ${pr.title}\n${pr.url}\n` +
      `Branch \`${pr.headRefName}\` at \`${pr.headRefOid}\`, into \`${pr.baseRefName}\`.`,
    diffSection,
    `## Changed files (${files?.length ?? "?"})\n${fileList}`,
    `## CI\n${describeCi(ci)}`,
    `## Tests\nharnessd ran the repo's tests in this worktree before you started: ${describeTests(tests)}.\n` +
      `\`\`\`text\n${tail(tests.output, MAX_TEST_TAIL) || "(no output)"}\n\`\`\``,
    ...(live === undefined ? (app === undefined ? [] : [appSection(app)]) : [appsSection(live)]),
    `## Part brief\n${brief || "(none)"}`,
    `## Done when (${doneWhen})\n${checklist.map((c, i) => `${i + 1}. ${c}`).join("\n")}`,
    `## Builder evidence\n${evidence?.trim() || "(the PR body has no Evidence section)"}`,
    ...(verify !== undefined && verify.length > 0
      ? [
          `## Verify\nRun each command in the part brief and quote its result as the evidence for the last item:\n${verify.map((v) => `- ${v}`).join("\n")}`,
        ]
      : []),
    [
      "## How to verify",
      "- Check each Done-when item once, against the builder's Evidence for it: run the Evidence command again in this clean worktree, or repeat its step against the running product, and quote what you saw.",
      "- When the Evidence does not reproduce, judge the item from its test or your own check and say so in its evidence. Fail it only when the behaviour is wrong, and give it one case.",
      "- An item with no matching Evidence is judged from its test or your own check. Missing Evidence alone never fails an item.",
      ownItems
        ? "- This list is the part's, the one the builder numbered: Evidence entry n is item n."
        : "- This list is the parent's, not the builder's: match each Evidence entry to an item by its text, not by its number.",
      "- Do not probe past the items: an edge case that no item names is not a failing item.",
      ...(!hasLive
        ? [
            "- Read this part's brief, the decision IDs it names in the part body, the part's \"Done when\" and Verify sections and the tests. Do not read docs/SPEC.md or every decision record.",
            "- Judge each item only from the test results: an item passes when a test that ran proves it. The CI result and the diff are context, not evidence.",
            "- An item is about behaviour: name the test or command output that proves it.",
            "- This worktree is a detached checkout of the PR head. Do not edit files, commit, push, comment or review: harnessd posts the review from your verdict.",
            ...(checklist.includes(PLAN_ITEM)
              ? [
                  "- The item `Plan` checks the build plan in the part brief (D-109). It passes only when the change edits only the Files (or a file with a `Scope:` line), adds each Signature as written, has each Tests-first test, and leaves each Do-not-touch entry unchanged. Quote the plan entry for each point in its evidence.",
                ]
              : []),
            "- The last item, `Verify`, passes only when each Verify command ran and its result is quoted.",
            "- `testsPassed` is false when any test or check you ran fails.",
          ]
        : [
            "- Read this part's brief, the decision IDs it names in the part body, the part's \"Done when\" and Verify sections, the diff, the CI result and the tests. Do not read docs/SPEC.md or every decision record.",
            `- Test each item against the running product. ${liveCheck(liveKinds)} Another method is allowed when an item needs it.`,
            "- When the running product cannot reach an item's behaviour (for example, the sandbox stays in setup because it has no secrets, so the loop never runs), judge the item from the tests. It passes when a test that ran proves it, and its evidence starts with `not reachable live: <reason>;` and then names the test.",
            "- Such an item fails only when no test proves it, and then the case's `actual` says which test is missing. A case never asks for a secret, an account or a different sandbox.",
            "- The diff shows what changed and where to look. It is not evidence: each item's evidence is the command you ran, the response you got, or the screenshot path. An item passes only with that evidence.",
            "- This worktree is a detached checkout of the PR head. Do not edit files, commit, push, comment or review: harnessd posts the review from your verdict.",
            ...(checklist.includes(PLAN_ITEM)
              ? [
                  "- The item `Plan` checks the build plan in the part brief (D-109). It passes only when the change edits only the Files (or a file with a `Scope:` line), adds each Signature as written, has each Tests-first test, and leaves each Do-not-touch entry unchanged. Quote the plan entry for each point in its evidence.",
                ]
              : []),
            "- The last item, `Verify`, passes only when each Verify command ran and its result is quoted.",
            "- `testsPassed` is false when any test or check you ran fails.",
          ]),
    ].join("\n"),
  );
  out.push(
    `## Verdict\nYour final message is strict JSON only, no prose and no code fence, with exactly ${checklist.length} ` +
      `item(s), one per item above in the order listed, \`text\` copied from the list. ` +
      `Add one case for each failing item: \`item\` is that item's exact \`text\` (or \`Verify\`), ` +
      `\`id\` is C1, C2, … in order, \`repro\` is the exact command or numbered steps that reproduce it, ` +
      `and \`expected\` and \`actual\` are what should have happened and what you saw. ` +
      `When every item passes, send \`cases: []\`:\n${QA_VERDICT_SHAPE}`,
  );
  return `${out.join("\n\n")}\n`;
}

export interface ReQaPromptInput {
  agent: ResolvedAgentConfig;
  qa: LinkedIssue;
  part: LinkedIssue;
  pr: PullRequest;
  /** The cases QA recorded on the reviewed head, with their original repro (D-054). */
  cases: readonly QaCase[];
  /** The part's Verify commands, each with what it must show. */
  verify: string[];
  tests: TestRun;
  /** The running app, when the repo declares one (D-051). */
  app?: { kind: QaKind; url?: string; command?: string };
  /** Every running app of a `project` round (D-097); replaces `app` when set. */
  apps?: ProjectQaAppPrompt[];
}

/**
 * The QA agent's prompt for a re-QA after a send-back: only the saved cases, the part's
 * Verify commands and the test command with its result (D-044, D-054). It carries no diff,
 * file list, brief, Done-when list, decisions or memory.
 */
export function buildReQaPrompt(input: ReQaPromptInput): string {
  const { agent, qa, part, pr, cases, verify, tests, app, apps } = input;
  const live = apps !== undefined && apps.length > 0 ? apps : undefined;
  const out = agentPromptHeader(agent, qa);
  const ids = cases.map((c) => c.id).join(", ");
  const caseList = cases
    .map(
      (c, i) =>
        `${i + 1}. ${c.id} (${c.item})\n   repro: ${c.repro}\n` +
        `   expected: ${c.expected}\n   actual: ${c.actual}`,
    )
    .join("\n\n");
  out.push(
    `## PR under re-QA\nPart ${part.key}: ${part.title} (${part.url})\n` +
      `PR #${pr.number}: ${pr.title}\n${pr.url}\n` +
      `Branch \`${pr.headRefName}\` at \`${pr.headRefOid}\`, into \`${pr.baseRefName}\`.`,
    `## Saved cases (${cases.length})\n${caseList || "(none)"}`,
    ...(verify.length > 0
      ? [
          `## Verify\nRun each command and quote its result as the evidence of its case or of \`verify\`:\n${verify.map((v) => `- ${v}`).join("\n")}`,
        ]
      : []),
    `## Tests\nharnessd ran the repo's tests in this worktree before you started: ${describeTests(tests)}.\n` +
      `\`\`\`text\n${tail(tests.output, MAX_TEST_TAIL) || "(no output)"}\n\`\`\``,
    ...(live === undefined ? (app === undefined ? [] : [appSection(app)]) : [appsSection(live)]),
    [
      "## How to verify",
      "- This is a re-QA after a send-back. Judge only the saved cases above, each from its own repro, and the Verify commands.",
      "- Run each case's repro and each Verify command against this PR head. The evidence is the command you ran, the response you got or the screenshot path.",
      "- Write no new probes and add no case. Do not check anything outside the saved cases and the Verify commands.",
      "- Do not read anything else: this round checks only the cases and the commands.",
      "- This worktree is a detached checkout of the PR head. Do not edit files, commit, push, comment or review: harnessd posts the review from your verdict.",
    ].join("\n"),
  );
  out.push(
    `## Verdict\nYour final message is strict JSON only, no prose and no code fence, with exactly one entry for each saved case id (${ids}), ` +
      `each with \`pass\` true or false and non-empty \`evidence\`, plus one \`verify\` result for the Verify commands. ` +
      `Do not add a case:\n${RE_QA_VERDICT_SHAPE}`,
  );
  return `${out.join("\n\n")}\n`;
}

// --- one PR -------------------------------------------------------------------

export type ReviewDecision = "approve" | "request_changes" | "error";

/** What QA concluded about one part. */
export interface PrReview {
  part: LinkedIssue;
  /** Undefined when no open PR carries the part's key. */
  pr?: PullRequest;
  /** `error` means QA itself could not judge; no review is posted. */
  decision: ReviewDecision;
  /**
   * True when QA could not set up the review (PR lookup, checkout, worktree sync, budget
   * before the agent). Such a round is re-queued without counting a QA failure (D-041).
   */
  setup?: boolean;
  /**
   * True when the PR head moved while QA ran: the verdict names a head the reviewer has not
   * seen, so it is dropped and the round re-queues with no failure (MET-226, D-040).
   */
  stale?: boolean;
  /**
   * Why the QA agent gave no usable verdict: turn cap, time limit, stall, a reply that is not
   * JSON even after the backslash repair, or a request-changes verdict with no failing case.
   * Such a round counts no QA failure, and two in a row on one PR head go to the human
   * (MET-196, D-052).
   */
  /** Why the round gave no verdict (D-052); `triage` is a not-code class from triage (D-068). */
  notJudged?: "turn_cap" | "timeout" | "stalled" | "not_json" | "no_cases" | "triage";
  /** One line per failing item: the item and its evidence. */
  failing: string[];
  /** Each failing item's case, or the daemon-built T1, for the send-back (D-054). */
  cases?: QaCase[];
  /**
   * The open code cases triage sends to the builder (D-068). `cases` keeps every case, so the
   * re-QA checks them all again; the fix carries only these.
   */
  fixCases?: QaCase[];
  /** The checked per-case verdict of a re-QA round (D-054). */
  reQa?: ReQaVerdict;
  /** The last lines of the tests when they failed, for the send-back prompt (MET-156). */
  testTail?: string;
  /** The posted review. */
  reviewUrl?: string;
  /** COMMENT when GitHub refused the real review event (e.g. on your own PR). */
  postedAs?: ReviewEvent;
  /**
   * A network error stopped the review post: the loop keeps the verdict and posts it on a
   * later tick (MET-213, D-058). The decision is still the real one.
   */
  pendingPost?: { event: ReviewEvent; body: string; head: string };
  /**
   * Why this review ran without a live app: the third consecutive app setup error on this
   * head (D-051). It counts no QA failure; a later prompt part shows it.
   */
  appSetup?: string;
  error?: string;
}

interface Decision {
  decision: ReviewDecision;
  failing: string[];
  passing: string[];
  note?: string;
  error?: string;
}

/** Approve only when every item passes and the tests pass in harnessd and for the agent. */
export function decideReview(
  checklist: string[],
  tests: TestRun,
  verdict: ParsedQaVerdict,
): Decision {
  const failing: string[] = [];
  const passing: string[] = [];
  if (!tests.passed) {
    const said =
      verdict.ok && verdict.verdict.testsPassed ? ", although the QA agent said they pass" : "";
    failing.push(`Tests: ${describeTests(tests)} when harnessd ran it${said}`);
  }
  if (!verdict.ok) {
    const error = `the QA verdict was unusable: ${verdict.error}`;
    if (failing.length === 0) return { decision: "error", failing, passing, error };
    return { decision: "request_changes", failing, passing, note: `Also, ${error}.` };
  }
  if (tests.passed && !verdict.verdict.testsPassed) {
    failing.push("Tests: the QA agent saw failing tests or checks (see the items' evidence)");
  }
  for (const [i, item] of verdict.verdict.items.entries()) {
    const line = `${checklist[i] ?? item.text}: ${evidenceLine(item.evidence)}`;
    (item.pass ? passing : failing).push(line);
  }
  return { decision: failing.length === 0 ? "approve" : "request_changes", failing, passing };
}

/**
 * The re-QA decision: approve only when every saved case passes, the Verify item passes and
 * the daemon's own test run passed (D-056). Every case gets a line with its saved id and item
 * and its new result, so the review shows each one even on approval.
 */
export function decideReQa(
  saved: readonly QaCase[],
  tests: TestRun,
  verdict: ReQaVerdict,
): Decision {
  const failing: string[] = [];
  const passing: string[] = [];
  if (!tests.passed) {
    failing.push(`Tests: ${describeTests(tests)} when harnessd ran it`);
  }
  const results = new Map(verdict.cases.map((entry) => [entry.id, entry]));
  for (const savedCase of saved) {
    const result = results.get(savedCase.id);
    const pass = result?.pass === true;
    const line =
      `${savedCase.id} (${savedCase.item}): ${pass ? "pass" : "fail"}: ` +
      evidenceLine(result?.evidence ?? "no evidence");
    (pass ? passing : failing).push(line);
  }
  const verifyLine = `Verify: ${verdict.verify.pass ? "pass" : "fail"}: ${evidenceLine(
    verdict.verify.evidence,
  )}`;
  (verdict.verify.pass ? passing : failing).push(verifyLine);
  return { decision: failing.length === 0 ? "approve" : "request_changes", failing, passing };
}

/**
 * The cases a failed re-QA sends back: only the saved cases that still fail, each with its
 * new actual from the re-QA evidence (D-056). A failing test or Verify command keeps or adds
 * the daemon case `T1`; the re-QA adds no other case.
 */
function reQaSendBackCases(
  saved: readonly QaCase[],
  verdict: ReQaVerdict,
  tests: TestRun,
  verify: readonly string[],
): QaCase[] {
  const results = new Map(verdict.cases.map((entry) => [entry.id, entry]));
  const out: QaCase[] = [];
  for (const savedCase of saved) {
    const result = results.get(savedCase.id);
    if (result?.pass === true) continue;
    out.push({ ...savedCase, actual: result?.evidence ?? savedCase.actual });
  }
  let t1: QaCase | undefined;
  if (!tests.passed && tests.command.trim() !== "") {
    t1 = daemonCase("Tests", tests.command, tests);
  } else if (!verdict.verify.pass) {
    t1 = {
      id: "T1",
      item: "Verify",
      repro: verify.length > 0 ? verify.join("\n") : "Verify",
      expected: "exit 0",
      actual: verdict.verify.evidence,
    };
  }
  if (t1 !== undefined) {
    const at = out.findIndex((entry) => entry.id === "T1");
    if (at === -1) out.unshift(t1);
    else out[at] = t1;
  }
  return out;
}

/**
 * The verdict for a `QA: tests` part (D-053): every Done-when item and the last item,
 * `Verify`, passes only when at least one command ran and every command exited 0. A passing
 * item carries the commands with their exit codes. A failing command fails every item with
 * only its own line as evidence, so the send-back names the command that failed and not the
 * ones before it (D-046, MET-271). A repo test failure leaves Verify unrun, so every item
 * fails with `not run: the repo tests failed`.
 */
export function verdictFromVerify(
  checklist: string[],
  tests: TestRun,
  runs: readonly VerifyRun[],
): QaVerdict {
  const failed = runs.find((entry) => !commandPassed(entry.result));
  const verifyPass = runs.length > 0 && failed === undefined;
  const evidence =
    runs.length === 0 ? "not run: the repo tests failed" : runs.map(verifyRunEvidence).join("; ");
  const verifyEvidence = failed === undefined ? evidence : verifyRunEvidence(failed);
  return {
    items: checklist.map((text) => ({
      text,
      pass: verifyPass,
      evidence: verifyEvidence,
    })),
    testsPassed: tests.passed,
    // The daemon builds its own T1 case from the failing command in runQa (D-054).
    cases: [],
  };
}

export interface ReviewBodyInput {
  qa: LinkedIssue;
  parent: Issue;
  decision: Decision;
  tests: TestRun;
  round: number;
  maxRounds: number;
  /** The failing Verify command's output for a `QA: tests` part (D-053). */
  verifyTail?: { command: string; output: string };
  /** True for a re-QA: the review approves the saved cases, not the parent's items (D-056). */
  reQa?: boolean;
  /**
   * Why this verdict was made without the product: live QA is off, or the app failed three
   * times on this head. The body starts with `not run live: <reason>` (MET-180, D-013).
   */
  notLive?: string;
}

/** The PR review body. */
export function formatReviewBody(input: ReviewBodyInput): string {
  const { qa, parent, decision, tests, round, maxRounds, notLive, verifyTail, reQa } = input;
  const lines: string[] = [];
  if (notLive !== undefined) lines.push(`not run live: ${notLive}`, "");
  if (decision.decision === "approve") {
    const approved =
      reQa === true
        ? `Every saved case passes and ${describeTests(tests)}.`
        : `Every "Done when" item of ${parent.key} passes and ${describeTests(tests)}.`;
    lines.push(
      `**harnessd QA** (${qa.key}): approved. ${approved}`,
      "",
      ...decision.passing.map((p) => `- [x] ${p}`),
    );
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    `**harnessd QA** (${qa.key}): changes requested, round ${round} of ${maxRounds} (D-014).`,
    "",
    "Failing:",
    ...decision.failing.map((f) => `- [ ] ${f}`),
  );
  if (decision.passing.length > 0) {
    lines.push("", "Passing:", ...decision.passing.map((p) => `- [x] ${p}`));
  }
  if (decision.note) lines.push("", decision.note);
  if (!tests.passed) {
    lines.push(
      "",
      `Last lines of \`${tests.command}\`:`,
      "```text",
      tail(tests.output, MAX_TEST_TAIL),
      "```",
    );
  }
  if (verifyTail !== undefined) {
    lines.push(
      "",
      `Last lines of \`${verifyTail.command}\`:`,
      "```text",
      tail(verifyTail.output, MAX_TEST_TAIL),
      "```",
    );
  }
  return `${lines.join("\n")}\n`;
}

// --- a QA round ---------------------------------------------------------------

/** The third app setup error on one head runs the review with no live app (D-051). */
export const MAX_APP_SETUP_FAILURES = 3;

/** In-memory app setup errors per part, with the head they happened on (D-051). */
const appSetupFailures = new Map<string, { head: string; count: number }>();

/** Forgets every counted app setup error and not-judged run; tests start clean with it. */
export function resetQaAppFailures(): void {
  appSetupFailures.clear();
}

/** Counts one app setup error for this part and head; a new head starts at one. */
function countAppSetupFailure(partId: string, head: string): number {
  const previous = appSetupFailures.get(partId);
  const count = previous?.head === head ? previous.count + 1 : 1;
  appSetupFailures.set(partId, { head, count });
  return count;
}

/** The app started on this head, so its earlier setup errors no longer count. */
function clearAppSetupFailures(partId: string): void {
  appSetupFailures.delete(partId);
}

type NotJudgedState = Pick<LoopState, "qaNotJudged">;

/** The not-judged count this round would make for this part and head (D-052). */
function nextNotJudged(
  state: NotJudgedState,
  partId: string,
  head: string,
  reason: string,
): NotJudgedCount {
  const previous = state.qaNotJudged?.[partId];
  const sameHead = previous?.head === head;
  return {
    head,
    count: sameHead ? (previous?.count ?? 0) + 1 : 1,
    reasons: sameHead ? [...(previous?.reasons ?? []), reason] : [reason],
  };
}

/**
 * Counts one not-judged run in loop.json, so a restart keeps it (D-068); the settle commits
 * it only once its writes are done (MET-213).
 */
function commitNotJudged(state: NotJudgedState, partId: string, counted: NotJudgedCount): void {
  state.qaNotJudged = { ...state.qaNotJudged, [partId]: counted };
}

/** A judged verdict (or a new head) drops the earlier not-judged runs for this part. */
function clearNotJudged(state: NotJudgedState, partId: string): void {
  if (state.qaNotJudged === undefined) return;
  delete state.qaNotJudged[partId];
  if (Object.keys(state.qaNotJudged).length === 0) delete state.qaNotJudged;
}

/** The reason a not-judged review adds to the log line and the escalation (D-052). */
function notJudgedReason(r: PrReview): string {
  switch (r.notJudged) {
    case "timeout":
      return "timed out";
    case "stalled":
      return "stalled";
    case "turn_cap": {
      const cap = /turn cap \(\d+ turns\)/.exec(r.error ?? "");
      return cap?.[0] ?? "turn cap";
    }
    case "not_json": {
      const error = r.error ?? "unknown";
      const at = error.indexOf("not JSON: ");
      return `verdict not JSON: ${at === -1 ? oneLine(error) : error.slice(at + 10)}`;
    }
    case "no_cases":
      return "verdict has no failing case";
    default:
      return oneLine(r.error ?? "unknown");
  }
}

export interface QaRunInput {
  qa: LinkedIssue;
  parent: Issue;
  /** The parts that block the QA sub-issue. Done parts are skipped. */
  parts: LinkedIssue[];
  /** The reviewer-approved heads captured by the loop when it dispatched this round. */
  approvedHeads?: Readonly<Record<string, string>>;
  /** The effective QA scope per part id, with the parent's labels applied (D-084). */
  scopes?: Readonly<Record<string, PartQa>>;
  /** The last judged head per part, so a changed head after a send-back is a re-QA (D-054). */
  reviewedHeads?: LoopState["reviewedHeads"];
  /** D-014 budget of the whole round: checkouts, tests and agent runs. */
  budgetMs: number;
  /** Turn cap of each QA agent run (D-045). */
  maxTurns?: number;
  /** 1 for the first round; shown in the review. */
  round: number;
  /** The QA stage maxRounds, default `QA_MAX_ROUNDS` (D-108). */
  maxRounds: number;
  /** The builder's Evidence section per part id, from the last ship (D-066, D-067). */
  evidence?: Readonly<Record<string, string>>;
}

export interface QaRunDeps {
  github: GitHub;
  /** The GitHub client of one repo (MET-454, D-097). Default: `github`. */
  githubFor?: (repoDir: string) => GitHub;
  worktrees: Pick<TaskWorktrees, "checkout" | "remove">;
  /** The worktree client of one repo (MET-454, D-097). Default: `worktrees`. */
  worktreesFor?: (repoDir: string) => Pick<TaskWorktrees, "checkout" | "remove">;
  /** The absolute repo a part runs in (MET-454, D-097); undefined means the working repo. */
  repoFor?: (part: LinkedIssue) => string | undefined;
  /** The QA agent's harness. */
  adapter: HarnessAdapter;
  agent: ResolvedAgentConfig;
  commands: QaConfig;
  /** The repo's own `[qa]` config, when a part runs outside the working repo. */
  commandsFor?: (repoDir: string) => Promise<QaConfig> | QaConfig;
  /** The Project repos and their checkouts, for a `project` QA round (D-097). */
  project?: ProjectQaContext;
  /** The Project's merged roles, so the QA area follows the role's areas (D-101). */
  roles?: RoleMap;
  runCommand?: CommandRunner;
  /** Starts the product for a live review (MET-178); a test injects one. */
  startApp?: (input: QaAppInput) => Promise<QaAppStart>;
  now?: () => number;
  /** Told the worktree in use ("" once removed), so a crash can clean it up. */
  onWorktree?: (path: string) => void;
  /**
   * Runs after the tests and before the QA agent, in the checkout: the loop syncs the
   * harness files there (MET-55). Returns env for the agent run. A throw is an error review.
   */
  prepare?: (worktree: string, runId: string, repo?: string) => Promise<Record<string, string>>;
  /**
   * Aborted by a pause: the tests and the QA agent are stopped, no review is posted and
   * the worktree in use is kept for the loop to record. The result is then `cancelled`.
   */
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface QaRunResult {
  /** `changes_requested` when any part must change; `error` when QA could not judge some. */
  outcome: "approved" | "changes_requested" | "error";
  reviews: PrReview[];
  /** True when `signal` stopped the round early. Nothing was posted for the PR in progress. */
  cancelled?: boolean;
  /**
   * True when the QA agent's harness hit a usage limit (MET-70). The round stopped there:
   * nothing was posted for that PR and no later part ran. It is no QA failure.
   */
  limited?: boolean;
  /** Tokens the QA agent runs used (D-040). */
  tokens?: TokenUsage;
  /** Model turns the QA agent runs reported (D-043). */
  turns?: number;
  /** True when every QA agent reply had unknown usage, so `tokens` counts nothing (MET-188). */
  usageUnknown?: true;
}

/**
 * Posts one PR review, falling back to a comment review when GitHub refuses the event (the
 * norm on your own PR). A network error is thrown: the caller keeps the verdict and retries
 * it on a later tick (MET-213, D-058).
 */
export async function postQaReview(
  github: Pick<GitHub, "postReview">,
  qaKey: string,
  pr: { number: number; head: string },
  review: { event: ReviewEvent; body: string },
  log: (line: string) => void,
): Promise<{ url: string; postedAs: ReviewEvent }> {
  try {
    const url = await github.postReview(pr.number, {
      event: review.event,
      body: review.body,
      commitId: pr.head,
    });
    return { url, postedAs: review.event };
  } catch (error) {
    // A dead connection is not a refusal: retry it instead of posting a comment.
    if (isNetworkError(error)) throw error;
    log(
      `${qaKey}: ${review.event} on PR #${pr.number} refused (${message(error)}), posting a comment`,
    );
    const url = await github.postReview(pr.number, {
      event: "COMMENT",
      body: review.body,
      commitId: pr.head,
    });
    return { url, postedAs: "COMMENT" };
  }
}

/** Reviews every part's PR. Never throws: a broken step is an `error` review. */
export async function runQa(input: QaRunInput, deps: QaRunDeps): Promise<QaRunResult> {
  const { qa, parent } = input;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const deadline = now() + input.budgetMs;
  const cancelled = () => deps.signal?.aborted === true;
  let limited = false;
  let spent: TokenUsage = emptyTokenUsage();
  let spentTurns: number | undefined;
  /** Replies that did and did not report usage; a sum of only unknown replies is unknown. */
  let knownReplies = 0;
  let unknownReplies = 0;
  const usageUnknown = (): { usageUnknown?: true } =>
    unknownReplies > 0 && knownReplies === 0 ? { usageUnknown: true } : {};
  const stopped = (part: LinkedIssue, pr?: PullRequest): PrReview => ({
    part,
    ...(pr ? { pr } : {}),
    decision: "error",
    failing: [],
    error: "cancelled by harnessd pause",
  });

  async function post(
    github: Pick<GitHub, "postReview">,
    pr: PullRequest,
    event: ReviewEvent,
    body: string,
  ) {
    return postQaReview(
      github,
      qa.key,
      { number: pr.number, head: pr.headRefOid },
      { event, body },
      log,
    );
  }

  async function review(part: LinkedIssue): Promise<PrReview> {
    const repo = deps.repoFor?.(part);
    const github = repo === undefined ? deps.github : (deps.githubFor?.(repo) ?? deps.github);
    const worktrees =
      repo === undefined ? deps.worktrees : (deps.worktreesFor?.(repo) ?? deps.worktrees);
    let commands = deps.commands;
    if (repo !== undefined && deps.commandsFor !== undefined) {
      try {
        commands = await deps.commandsFor(repo);
      } catch (error) {
        log(
          `${qa.key}: could not read the ${repo} [qa] config, using the working repo's: ${message(error)}`,
        );
      }
    }
    const checklist = qaChecklist(parent, part);
    // A `QA: tests` part needs a backticked command on every Verify line; otherwise it
    // falls back to the QA agent (D-053).
    const qaMode = input.scopes?.[part.id] ?? partQaMode(part);
    const verifyChecks = partVerifyChecks(part);
    const testsMode = qaMode === "verify" && partVerifyComplete(part);
    if (testsMode) {
      log(`${qa.key}: QA from Verify commands on ${part.key}, ${verifyChecks.length} commands`);
    } else if (qaMode === "verify") {
      log(`${qa.key}: ${part.key} has a Verify line with no backticked command, using agent QA`);
    }
    let pr: PullRequest | undefined;
    try {
      pr = await github.findPrForIssue(part.key);
    } catch (error) {
      return {
        part,
        decision: "error",
        failing: [],
        setup: true,
        error: `could not look up the PR: ${message(error)}`,
      };
    }
    if (
      input.approvedHeads !== undefined &&
      (pr === undefined || pr.headRefOid !== input.approvedHeads[part.id])
    ) {
      return {
        part,
        decision: "error",
        failing: [],
        setup: true,
        error: "the reviewer-approved PR head changed before QA checkout",
      };
    }
    if (pr === undefined) {
      return {
        part,
        decision: "request_changes",
        failing: [`No open PR has ${part.key} in its title. Push the branch and open one.`],
      };
    }
    // A new head on a sent-back part with saved cases is a re-QA (D-054). A `QA: tests`
    // part reruns its Verify commands as today, so only the agent path branches.
    const reQaCases = testsMode
      ? undefined
      : reQaCasesFor(input.reviewedHeads?.[part.id], pr.headRefOid);
    if (reQaCases !== undefined) {
      log(
        `${qa.key}: re-QA of ${part.key} at ${pr.headRefOid.slice(0, 7)}, ${reQaCases.length} saved case(s)`,
      );
    }
    const checkout = {
      issueKey: qa.key,
      title: `pr ${pr.number}`,
      branch: pr.headRefName,
      sha: pr.headRefOid,
    };
    let path: string;
    try {
      path = (await worktrees.checkout(checkout)).path;
    } catch (error) {
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        setup: true,
        error: `could not check out PR #${pr.number}: ${message(error)}`,
      };
    }
    deps.onWorktree?.(path);
    if (cancelled()) return stopped(part, pr);

    let tests: TestRun;
    let verdict: ParsedQaVerdict;
    // The checked per-case verdict, when this round is a re-QA (D-054).
    let reQaVerdict: ReQaVerdict | undefined;
    // Why the agent gave no usable verdict; such a review counts no QA failure (D-052).
    let notJudged: PrReview["notJudged"];
    // A throw while this is true is a setup error: it counts no QA failure (D-041).
    let inSetup = true;
    let setupError = false;
    // The live apps for this review, stopped in the teardown whatever path leaves the round.
    let apps: QaApp[] = [];
    // The apps as a `project` prompt lists them; unset outside a project round.
    let appsInput: ProjectQaAppPrompt[] | undefined;
    // The scratch checkouts of a project round's other repos, removed in the teardown.
    let scratch: Array<{ path: string; repo: ProjectQaRepo }> = [];
    // Why this review runs without an app: the third setup error on this head (D-051).
    let appSetup: string | undefined;
    // What the review body puts after `not run live:`: no kind, or the app step (MET-180).
    let liveOff: string | undefined;
    // The tail of the failing Verify command, for the review body and the send-back (D-053).
    let verifyTail: { command: string; output: string } | undefined;
    // The failing Verify command itself, for the daemon-built T1 case (D-054).
    let verifyFailed: VerifyRun | undefined;
    /**
     * Counts one app setup error and returns the re-queued review, or undefined on the third
     * error, when the review runs with no live app (D-051). A project round names the repo.
     */
    const appSetupFailure = (
      appRepo: string | undefined,
      step: QaAppStep,
      detail: string,
    ): PrReview | undefined => {
      const where = appRepo === undefined ? "" : ` for ${appRepo}`;
      const reason = `app ${step} failed${where}: ${detail}`;
      const failures = countAppSetupFailure(part.id, pr.headRefOid);
      if (failures < MAX_APP_SETUP_FAILURES) {
        // D-041, D-051: no QA failure, no review; settleQa logs and re-queues.
        return { part, pr, decision: "error", failing: [], setup: true, error: reason };
      }
      // The same head failed three times: review it with no live app, keeping the reason.
      appSetup = reason;
      liveOff = `app ${step} failed${where}`;
      log(`${qa.key}: ${reason} on this head ${failures} times, running without it`);
      return undefined;
    };
    try {
      const files = await github.prFiles(pr.number).catch((error) => {
        log(`${qa.key}: could not list the files of PR #${pr.number}: ${message(error)}`);
        return undefined;
      });
      const diff = await github.prDiff(pr.number).catch((error) => {
        log(`${qa.key}: could not read the diff of PR #${pr.number}: ${message(error)}`);
        return undefined;
      });
      const status = await github.prStatus(pr.number).catch((error) => {
        log(`${qa.key}: could not read the checks of PR #${pr.number}: ${message(error)}`);
        return undefined;
      });
      tests = await runQaTests(commands, path, deadline - now(), deps.runCommand, now, deps.signal);
      if (cancelled()) {
        verdict = { ok: false, error: "cancelled by harnessd pause" };
      } else if (testsMode) {
        // No app and no agent: the part's Verify commands are the whole verdict (D-053).
        const runs = tests.passed
          ? await runVerifyChecks(
              verifyChecks,
              path,
              deadline - now(),
              deps.runCommand ?? runShellCommand,
              now,
              deps.signal,
            )
          : [];
        if (cancelled()) return stopped(part, pr);
        const failedRun = runs.find((entry) => !commandPassed(entry.result));
        if (failedRun !== undefined) {
          verifyFailed = failedRun;
          verifyTail = { command: failedRun.check.run, output: failedRun.result.output };
        }
        verdict = { ok: true, verdict: verdictFromVerify(checklist, tests, runs) };
      } else {
        // The app starts only once the tests pass: a build broken by the PR is a test result,
        // not a setup error (D-051).
        const project = qaMode === "project" ? deps.project : undefined;
        const projectLive =
          project !== undefined &&
          (commands.kind !== undefined ||
            project.repos.some((entry) => (entry.qa.kind ?? "").trim() !== ""));
        const live = project === undefined ? isLiveQa(commands) : projectLive;
        if (tests.passed && live) {
          const roleName = readPartMarker(part.description, deps.roles)?.role;
          const role =
            roleName === undefined ? undefined : (deps.roles?.[roleName] ?? ROLE_PRESETS[roleName]);
          const area = roleHasUiArea(role) ? "frontend" : "backend";
          if (project !== undefined) {
            // The part's repo runs at the PR head, as `repo` does. Every other Project repo
            // with a `[qa]` kind runs at its default-branch head in a QA scratch checkout
            // (D-040, D-097).
            const named = readPartRepo(part.description) ?? project.partRepo;
            const partRepo = project.repos.find(
              (entry) =>
                entry.name === named || entry.path === named || basename(entry.path) === named,
            );
            const partName = partRepo?.name ?? (named === "" ? "part" : basename(named));
            const specs: ProjectQaApp[] = [{ name: partName, qa: commands, cwd: path, area }];
            let gaveUp = false;
            for (const entry of project.repos) {
              if (entry === partRepo || entry.name === partName) continue;
              if ((entry.qa.kind ?? "").trim() === "") continue;
              let checkoutPath: string;
              try {
                checkoutPath = await project.checkout(entry, qa.key);
              } catch (error) {
                if (cancelled()) return stopped(part, pr);
                const failure = appSetupFailure(
                  entry.name,
                  "start",
                  `could not check out its default branch: ${message(error)}`,
                );
                if (failure !== undefined) return failure;
                // The third error on this head: run the review with no live apps at all.
                specs.length = 0;
                gaveUp = true;
                break;
              }
              if (cancelled()) return stopped(part, pr);
              scratch.push({ path: checkoutPath, repo: entry });
              specs.push({
                name: entry.name,
                qa: entry.qa,
                cwd: checkoutPath,
                area: entry.qa.kind === "web" ? "frontend" : "backend",
              });
            }
            const started = await startProjectApps({
              apps: specs,
              budgetMs: Math.max(deadline - now(), 1),
              ...(deps.signal === undefined ? {} : { signal: deps.signal }),
              ...(deps.startApp === undefined ? {} : { startApp: deps.startApp }),
              ...(deps.runCommand === undefined ? {} : { run: deps.runCommand }),
              log: (line) => log(`${qa.key}: ${line}`),
            });
            // Keep the apps the moment they exist, so the teardown still stops them.
            if (started.ok) {
              apps = started.started.apps;
              appsInput = started.started.prompt;
              if (!gaveUp) clearAppSetupFailures(part.id);
            }
            if (cancelled()) return stopped(part, pr);
            if (!started.ok) {
              const failure = appSetupFailure(started.repo, started.step, started.detail);
              if (failure !== undefined) return failure;
            }
          } else {
            const started = await (deps.startApp ?? startQaApp)({
              qa: commands,
              cwd: path,
              area,
              budgetMs: Math.max(deadline - now(), 1),
              ...(deps.runCommand === undefined ? {} : { run: deps.runCommand }),
              ...(deps.signal === undefined ? {} : { signal: deps.signal }),
              log: (line) => log(`${qa.key}: ${line}`),
            });
            // Keep the app the moment it exists: a pause that lands right after the health
            // probe must still stop it in the teardown (D-051).
            if (started.ok) apps = [started.app];
            if (cancelled()) return stopped(part, pr);
            if (!started.ok) {
              const failure = appSetupFailure(undefined, started.step, started.detail);
              if (failure !== undefined) return failure;
            } else {
              clearAppSetupFailures(part.id);
            }
          }
        }
        const left = deadline - now();
        if (left <= 0) {
          setupError = true;
          verdict = { ok: false, error: "the QA budget ran out before the agent ran" };
        } else {
          const id = `${qa.key}-qa-${input.round}-pr${pr.number}`;
          let env: Record<string, string> | undefined;
          if (deps.prepare) {
            try {
              env = await deps.prepare(path, id, repo);
            } catch (error) {
              throw new Error(`harnessd sync into the worktree failed: ${message(error)}`);
            }
          }
          // Only a QA run gets qa-browser: the bin first on PATH, and a live web review's
          // CDP endpoint. Builder and coordinator runs never go through this path (MET-179).
          const browser = apps.find((entry) => entry.browser !== undefined)?.browser;
          env = { ...(env ?? {}), ...qaBrowserEnvironment(id, browser) };
          const first = apps[0];
          const appInput: ReQaPromptInput["app"] =
            first === undefined
              ? undefined
              : {
                  kind: first.kind ?? commands.kind ?? "web",
                  ...(first.url === undefined ? {} : { url: first.url }),
                  ...(commands.start === undefined ? {} : { command: commands.start }),
                };
          const prompt =
            reQaCases === undefined
              ? buildQaPrompt({
                  agent: deps.agent,
                  qa,
                  parent,
                  part,
                  pr,
                  ...(diff === undefined ? {} : { diff }),
                  ...(status === undefined ? {} : { ci: status.checks }),
                  files,
                  checklist,
                  verify: partVerify(part),
                  tests,
                  ...(appsInput === undefined
                    ? appInput === undefined
                      ? {}
                      : { app: appInput }
                    : { apps: appsInput }),
                  ...(input.evidence?.[part.id] === undefined
                    ? {}
                    : { evidence: input.evidence[part.id] }),
                })
              : buildReQaPrompt({
                  agent: deps.agent,
                  qa,
                  part,
                  pr,
                  cases: reQaCases,
                  verify: partVerify(part),
                  tests,
                  ...(appsInput === undefined
                    ? appInput === undefined
                      ? {}
                      : { app: appInput }
                    : { apps: appsInput }),
                });
          const task: Task = {
            id,
            title: `QA ${part.key}: PR #${pr.number}`,
            prompt,
            budgetMs: left,
          };
          if (input.maxTurns !== undefined) task.maxTurns = input.maxTurns;
          if (deps.agent.model) task.model = deps.agent.model;
          if (deps.agent.effort) task.effort = deps.agent.effort;
          if (env !== undefined) task.env = env;
          inSetup = false;
          const reply = await runForReply(deps.adapter, task, path);
          if (reply.usageUnknown === true) unknownReplies += 1;
          else {
            knownReplies += 1;
            spent = {
              input: spent.input + reply.tokens.input,
              output: spent.output + reply.tokens.output,
              cacheRead: spent.cacheRead + reply.tokens.cacheRead,
              cacheWrite: spent.cacheWrite + reply.tokens.cacheWrite,
            };
          }
          if (reply.turns !== undefined) spentTurns = (spentTurns ?? 0) + reply.turns;
          if (!reply.ok && reply.limited) limited = true;
          if (!reply.ok) {
            notJudged =
              reply.timeout === true
                ? "timeout"
                : reply.reason === "stalled"
                  ? "stalled"
                  : reply.reason === "turn_cap"
                    ? "turn_cap"
                    : undefined;
          }
          if (reply.ok && reQaCases !== undefined) {
            const parsed = parseReQaVerdict(reply.text, reQaCases);
            if (parsed.ok) {
              reQaVerdict = parsed.verdict;
              verdict = { ok: true, verdict: reQaAsVerdict(parsed.verdict, tests) };
            } else {
              verdict = parsed;
              if (parsed.kind === "not_json") notJudged = "not_json";
            }
          } else {
            verdict = reply.ok ? parseQaVerdict(reply.text, checklist.length) : reply;
            if (!verdict.ok && verdict.kind === "not_json") notJudged = "not_json";
          }
        }
      }
    } catch (error) {
      if (cancelled()) return stopped(part, pr);
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        ...(inSetup ? { setup: true } : {}),
        error: message(error),
      };
    } finally {
      // Every app stops in every teardown: approve, request_changes, error, limited, setup
      // error, timeout and pause (D-051, D-048).
      for (const stoppedApp of apps) {
        await stoppedApp.stop().catch((error) => {
          log(`${qa.key}: could not stop the app: ${message(error)}`);
        });
      }
      apps = [];
      // A project round's scratch checkouts are never kept, even on a pause (D-041, D-097).
      for (const entry of scratch) {
        await deps.project?.remove(entry.path, entry.repo).catch((error) => {
          log(`${qa.key}: could not remove ${entry.path}: ${message(error)}`);
        });
      }
      scratch = [];
      // A pause keeps the worktree in use for inspection (MET-15); the loop records it.
      if (!cancelled()) {
        // A QA PR-head checkout is never kept, even when it has local changes (D-041).
        await worktrees.remove(path, { force: true }).catch((error) => {
          log(`${qa.key}: could not remove ${path}: ${message(error)}`);
        });
        deps.onWorktree?.("");
      }
    }
    if (cancelled()) return stopped(part, pr);
    if (limited)
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        error: verdict.ok ? "limited" : verdict.error,
      };

    // A re-QA decides on the saved cases, the Verify item and the daemon's test run (D-056).
    const decision =
      reQaCases !== undefined && reQaVerdict !== undefined
        ? decideReQa(reQaCases, tests, reQaVerdict)
        : decideReview(reQaCases === undefined ? checklist : [], tests, verdict);
    if (decision.decision === "error") {
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        ...(setupError ? { setup: true } : {}),
        ...(notJudged === undefined ? {} : { notJudged }),
        ...(appSetup === undefined ? {} : { appSetup }),
        error: decision.error ?? "unknown",
      };
    }
    // A push during the round makes this verdict stale: applying it could send the part back
    // or spend its QA budget on a head the reviewer has not seen (MET-226, D-040). Re-read
    // the head before anything is posted and re-queue with no counted failure.
    let current: PullRequest | undefined;
    try {
      current = await github.findPrForIssue(part.key);
    } catch (error) {
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        setup: true,
        error: `could not re-read the PR head: ${message(error)}`,
      };
    }
    if (current === undefined || current.headRefOid !== pr.headRefOid) {
      const moved =
        current === undefined
          ? "closed or unreadable"
          : `moved from ${pr.headRefOid.slice(0, 7)} to ${current.headRefOid.slice(0, 7)}`;
      log(`${qa.key}: ${part.key} head ${moved} during QA, re-queued`);
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        stale: true,
        error: `the PR head ${moved} during QA`,
      };
    }
    const cases =
      reQaCases === undefined
        ? reviewCases(verdict, tests, verifyFailed)
        : reQaVerdict === undefined
          ? []
          : reQaSendBackCases(reQaCases, reQaVerdict, tests, partVerify(part));
    // A request-changes verdict with no case is not judged, and feeds the D-052 count. A
    // schema error still counts a failure, and the no-case rule applies only to the agent.
    if (
      decision.decision === "request_changes" &&
      !testsMode &&
      reQaCases === undefined &&
      verdict.ok &&
      cases.length === 0
    ) {
      return {
        part,
        pr,
        decision: "error",
        failing: [],
        notJudged: "no_cases",
        error: "the QA verdict asked for changes with no failing case",
      };
    }
    const liveConfigured =
      qaMode === "project" && deps.project !== undefined
        ? commands.kind !== undefined ||
          deps.project.repos.some((entry) => (entry.qa.kind ?? "").trim() !== "")
        : isLiveQa(commands);
    const notLive = testsMode
      ? "QA from Verify commands"
      : liveConfigured
        ? liveOff
        : "no [qa] kind in .harnessd/config.toml";
    const body = formatReviewBody({
      qa,
      parent,
      decision,
      tests,
      round: input.round,
      maxRounds: input.maxRounds,
      ...(notLive === undefined ? {} : { notLive }),
      ...(verifyTail === undefined ? {} : { verifyTail }),
      ...(reQaVerdict === undefined ? {} : { reQa: true }),
    });
    const event: ReviewEvent = decision.decision === "approve" ? "APPROVE" : "REQUEST_CHANGES";
    const result: PrReview = {
      part,
      pr,
      decision: decision.decision,
      failing: decision.failing,
      ...(decision.decision === "request_changes" && cases.length > 0 ? { cases } : {}),
      ...(reQaVerdict === undefined ? {} : { reQa: reQaVerdict }),
      // MET-156: the send-back prompt shows only the tail of a failing test run.
      ...(tests.passed ? {} : { testTail: tail(tests.output, MAX_TEST_TAIL) }),
      ...(verifyTail === undefined ? {} : { testTail: tail(verifyTail.output, MAX_TEST_TAIL) }),
      ...(appSetup === undefined ? {} : { appSetup }),
    };
    try {
      const posted = await post(github, pr, event, body);
      result.reviewUrl = posted.url;
      result.postedAs = posted.postedAs;
    } catch (error) {
      log(`${qa.key}: could not post the review on PR #${pr.number}: ${message(error)}`);
      // A network error says nothing about the verdict: keep it and post it later (D-058).
      if (isNetworkError(error)) {
        result.pendingPost = { event, body, head: pr.headRefOid };
        return result;
      }
      // Without a posted approval nothing may merge; changes requested still go back.
      if (decision.decision === "approve") {
        return {
          part,
          pr,
          decision: "error",
          failing: [],
          error: `could not post the approval: ${message(error)}`,
        };
      }
    }
    return result;
  }

  const reviews: PrReview[] = [];
  for (const part of input.parts) {
    if (cancelled() || limited) break;
    if (part.state.toLowerCase() === "done") {
      log(`${qa.key}: ${part.key} is Done, not reviewed`);
      continue;
    }
    reviews.push(await review(part));
  }
  if (cancelled())
    return {
      outcome: "error",
      reviews,
      cancelled: true,
      tokens: spent,
      ...usageUnknown(),
      ...(spentTurns === undefined ? {} : { turns: spentTurns }),
    };
  if (limited)
    return {
      outcome: "error",
      reviews,
      limited: true,
      tokens: spent,
      ...usageUnknown(),
      ...(spentTurns === undefined ? {} : { turns: spentTurns }),
    };
  const outcome = reviews.some((r) => r.decision === "request_changes")
    ? "changes_requested"
    : reviews.some((r) => r.decision === "error")
      ? "error"
      : "approved";
  return {
    outcome,
    reviews,
    tokens: spent,
    ...usageUnknown(),
    ...(spentTurns === undefined ? {} : { turns: spentTurns }),
  };
}

// --- after a round: Linear and the loop state ----------------------------------

/** The Linear calls settling a round makes. A TaskSource satisfies it. */
export type QaLinear = Pick<TaskSource, "comment" | "moveTo">;

export interface QaSettleDeps {
  linear: QaLinear;
  notifier: Notifier;
  /** Failed QA rounds before the human is asked: the stage maxRounds (D-108). */
  maxFailures: number;
  /** Where a QA failure goes (D-103, MET-1078). Default: the D-068 triage and send-back. */
  onFail?: StageOnFail;
  /** The Project's merged roles, to recognize custom part markers (D-101). */
  roles?: RoleMap;
  log?: (line: string) => void;
  /**
   * The steps a retry already finished, by the name the log gives them (MET-213, D-058).
   * A retry skips a done step and a network error leaves the rest for the next tick.
   */
  steps?: QaSettleSteps;
  /** The clock of the Needs input record (MET-440). Default: the wall clock. */
  now?: () => Date;
}

/** The settle writes a retry may skip, kept across ticks (MET-213, D-058). */
export interface QaSettleSteps {
  done: string[];
  mark(step: string): void | Promise<void>;
}

/** `pending`: a network error stopped a write; the loop retries the rest next tick. */
export type QaSettlement = "approved" | "sent_back" | "escalated" | "requeued" | "pending";

function reviewLines(reviews: PrReview[]): string[] {
  const lines: string[] = [];
  for (const r of reviews) {
    const pr = r.pr ? `[PR #${r.pr.number}](${r.pr.url})` : "no PR";
    const link = r.reviewUrl ? ` ([review](${r.reviewUrl}))` : "";
    const what =
      r.decision === "approve"
        ? "approved"
        : r.decision === "request_changes"
          ? "changes requested"
          : `not judged: ${oneLine(r.error ?? "unknown")}`;
    const comment = r.postedAs === "COMMENT" ? ", posted as a comment review" : "";
    lines.push(`- ${r.part.key} ${pr}: ${what}${link}${comment}`);
    for (const f of r.decision === "request_changes" ? r.failing : []) lines.push(`  - ${f}`);
  }
  return lines;
}

function times(n: number): string {
  return n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
}

const caseCount = (result: QaRunResult): number =>
  result.reviews
    .filter((review) => review.decision !== "approve")
    .reduce((sum, review) => sum + Math.max(1, review.failing.length), 0);

/** Deletes a parent's saved failing-case count, and the map when it is empty (MET-1083). */
function clearFailingCases(state: Pick<LoopState, "qaFailingCases">, parentId: string): void {
  if (state.qaFailingCases === undefined) return;
  delete state.qaFailingCases[parentId];
  if (Object.keys(state.qaFailingCases).length === 0) delete state.qaFailingCases;
}

/** Drops a part's saved cases from the reviewed head and the feedback, so the next QA after a
 * human move is a full round (D-052, D-056). The entry and its verdict stay.
 */
function clearSavedCases(
  state: Pick<LoopState, "qaFeedback"> & { reviewedHeads?: LoopState["reviewedHeads"] },
  partId: string,
): void {
  const reviewed = state.reviewedHeads?.[partId];
  if (reviewed !== undefined) delete reviewed.cases;
  const feedback = state.qaFeedback[partId];
  if (feedback !== undefined) delete feedback.cases;
}

/**
 * Applies a QA round. Approved: QA moves back to Ready (MET-14 merges). A round where no
 * part was judged and every failed review is a setup error, or gave no usable verdict
 * (turn cap, time limit, stall or invalid JSON), is re-queued with no failure counted
 * (D-041, D-052). Two not-judged runs in a row on one PR head go to the human instead,
 * with the reason and no QA failure (D-052). Otherwise the round counts as a failure for
 * the parent: parts with requested changes go back to Ready with a comment pointing at
 * the review, and QA waits in Ready for them. The `maxFailures`-th failure moves QA and
 * the parent to Needs input with one comment and one ping, and nothing is sent back again
 * (D-014).
 *
 * A network error stops the writes and returns `pending` without changing any state; the
 * loop keeps the round for a retry and skips the steps already done (MET-213, D-058).
 */
export async function settleQa(
  state: Pick<
    LoopState,
    | "qaFailures"
    | "qaFailingCases"
    | "qaFeedback"
    | "sessions"
    | "reviewedHeads"
    | "qaNotJudged"
    | "needsInput"
  >,
  input: { qa: LinkedIssue; parent: Issue },
  result: QaRunResult,
  deps: QaSettleDeps,
): Promise<QaSettlement> {
  const { qa, parent } = input;
  /** QA as a stage (D-110): the QA issue is the part and the parent, so a QA write never moves it. */
  const stage = qa.id === parent.id;
  const log = deps.log ?? (() => {});
  const steps = deps.steps;
  const done = new Set(steps?.done ?? []);
  /** A network error stopped the writes: the rest waits for the next tick (D-058). */
  let stopped = false;
  const mark = async (step: string): Promise<void> => {
    if (done.has(step)) return;
    done.add(step);
    await steps?.mark(step);
  };
  /** Every move to Needs input goes through the recorder (MET-440). */
  const toNeedsInput = needsInputRecorder({
    moveTo: (id, to) => deps.linear.moveTo(id, to),
    state: () => state,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  const safely = async (
    what: string,
    fn: () => Promise<unknown>,
    retryNetwork = true,
  ): Promise<void> => {
    if (done.has(what) || stopped) return;
    try {
      await fn();
    } catch (error) {
      log(`could not ${what}: ${message(error)}`);
      if (retryNetwork && isNetworkError(error)) {
        stopped = true;
        return;
      }
      // A non-network failure is logged and the round goes on, as `safely` always did.
    }
    await mark(what);
  };
  const lines = reviewLines(result.reviews);

  if (result.outcome === "approved") {
    const body = [
      `**harnessd QA**: approved. Every "Done when" item of ${parent.key} passes and the tests pass.`,
      "",
      ...(lines.length > 0 ? lines : ["- Every part was already Done."]),
    ].join("\n");
    await safely(`comment on ${qa.key}`, () => deps.linear.comment(qa.id, `${body}\n`));
    // Per-part QA: the QA sub-issue stays Ready for the next part, and moves to Done after
    // the last part merges (D-040). QA as a stage never moves the issue (D-110).
    if (!stage) {
      await safely(`move ${qa.key} to Ready`, () => deps.linear.moveTo(qa.id, "Ready"));
    }
    if (stopped) return "pending";
    delete state.qaFailures[parent.id];
    clearFailingCases(state, parent.id);
    for (const r of result.reviews) clearNotJudged(state, r.part.id);
    return "approved";
  }

  const failures = (state.qaFailures[parent.id] ?? 0) + 1;
  // A judged verdict clears the not-judged count; a setup error leaves it as it is (D-052).
  const clears = result.reviews
    .filter((r) => r.decision === "approve" || r.decision === "request_changes")
    .map((r) => r.part.id);
  // Count every not-judged run, even when another part in the round asks for changes, so
  // that a second timeout on one head still reaches a human (D-052).
  const counted: Array<{
    part: LinkedIssue;
    pr?: PullRequest;
    counted: { head: string; count: number; reasons: string[] };
  }> = [];
  let twice:
    | {
        part: LinkedIssue;
        pr?: PullRequest;
        counted: { head: string; count: number; reasons: string[] };
      }
    | undefined;
  for (const r of result.reviews) {
    // A stale verdict is never settled, so its saved marker must not drive the count (MET-233).
    if (r.notJudged === undefined || r.stale === true) continue;
    const next = nextNotJudged(state, r.part.id, r.pr?.headRefOid ?? "", notJudgedReason(r));
    const entry = { part: r.part, ...(r.pr === undefined ? {} : { pr: r.pr }), counted: next };
    counted.push(entry);
    if (next.count >= 2) twice = entry;
  }
  /** Commits the not-judged counts once this round's writes are done (D-052). */
  const commitCounts = (): void => {
    for (const entry of counted) commitNotJudged(state, entry.part.id, entry.counted);
    for (const partId of clears) clearNotJudged(state, partId);
  };
  if (twice !== undefined) {
    // Two runs in a row gave no verdict: a human decides, and no QA failure is counted.
    const head = twice.counted.head.slice(0, 7);
    const where =
      twice.pr === undefined
        ? "no PR"
        : `PR #${twice.pr.number}${head === "" ? "" : ` at ${head}`}`;
    const detail =
      `QA was not judged twice on ${twice.part.key} ${where}: ` +
      `${twice.counted.reasons.join("; ")}. No QA failure counted.`;
    await safely(`comment on ${parent.key}`, () =>
      deps.linear.comment(parent.id, `**harnessd QA**: ${detail}\n`),
    );
    const why = {
      reason: `QA not judged twice on ${twice.part.key}: ${twice.counted.reasons.join("; ")}`,
      next: stage ? NEXT_STEP.issueQa(parent.key) : NEXT_STEP.qa(qa.key, parent.key),
    };
    await safely(`move ${parent.key} to Needs input`, () =>
      toNeedsInput(parent, { ...why, reason: stage ? why.reason : `${qa.key} ${why.reason}` }),
    );
    if (!stage) {
      await safely(`move ${qa.key} to Needs input`, () => toNeedsInput(qa, why));
    }
    await safely(
      "send the notice",
      () =>
        deps.notifier.notify({
          kind: "needs_input",
          issue: { key: parent.key, url: parent.url },
          prs: twice.pr === undefined ? [] : [{ number: twice.pr.number, url: twice.pr.url }],
          ...(twice.pr === undefined ? {} : { headSha: twice.pr.headRefOid }),
          reason: "QA not judged twice",
          detail,
        }),
      false,
    );
    if (stopped) return "pending";
    for (const entry of counted) clearNotJudged(state, entry.part.id);
    for (const partId of clears) clearNotJudged(state, partId);
    clearSavedCases(state, twice.part.id);
    return "escalated";
  }
  const notApproved = result.reviews.filter((r) => r.decision !== "approve");
  const noVerdictOnly =
    notApproved.length > 0 &&
    notApproved.every((r) => r.setup === true || r.stale === true || r.notJudged !== undefined) &&
    !result.reviews.some((r) => r.decision === "request_changes");
  if (noVerdictOnly) {
    const reasons = notApproved.map((r) =>
      r.notJudged === undefined ? oneLine(r.error ?? "unknown") : notJudgedReason(r),
    );
    log(`${qa.key}: QA not judged (${reasons.join("; ")}), ${stage ? "runs again" : "re-queued"}`);
    if (!stage) {
      await safely(`re-queue ${qa.key}`, () => deps.linear.moveTo(qa.id, "Ready"));
    }
    if (stopped) return "pending";
    commitCounts();
    return "requeued";
  }

  const cases = caseCount(result);
  const prev = state.qaFailingCases?.[parent.id];
  const stalled = failures >= 2 && prev !== undefined && cases >= prev;
  if (deps.onFail === "needs_input" || failures >= deps.maxFailures || stalled) {
    const failing = result.reviews.filter((r) => r.decision !== "approve");
    const keys = failing.map((r) => r.part.key);
    const firstPr = failing.find((r) => r.pr !== undefined)?.pr;
    const failedText =
      deps.onFail === "needs_input"
        ? `QA failed on ${keys.join(", ") || "the parts"} and the workflow sends every failure to Needs input (D-103)`
        : stalled
          ? `QA made no progress for ${parent.key}: ${cases} failing cases after ${prev} the round before, so this needs a human (D-108)`
          : `QA failed ${times(failures)} for ${parent.key}, so this needs a human (D-108)`;
    const body = [
      `**harnessd QA**: ${failedText}. ` +
        (stage
          ? `${parent.key} is in Needs input, and nothing is sent back again.`
          : `${qa.key} and ${parent.key} are in Needs input, and nothing is sent back again.`),
      "",
      "Last round:",
      ...lines,
    ].join("\n");
    await safely(`comment on ${parent.key}`, () => deps.linear.comment(parent.id, `${body}\n`));
    const reason =
      deps.onFail === "needs_input"
        ? `QA failed on ${keys.join(", ") || "the parts"}`
        : stalled
          ? `QA stalled at ${cases} failing cases`
          : `QA failed ${times(failures)}`;
    const why = {
      reason: `${reason}: ${qa.key} could not approve ${keys.join(", ") || "the parts"}`,
      next: stage ? NEXT_STEP.issueQa(parent.key) : NEXT_STEP.qa(qa.key, parent.key),
    };
    await safely(`move ${parent.key} to Needs input`, () => toNeedsInput(parent, why));
    if (!stage) {
      await safely(`move ${qa.key} to Needs input`, () => toNeedsInput(qa, why));
    }
    await safely(
      "send the notice",
      () =>
        deps.notifier.notify({
          kind: "needs_input",
          issue: { key: parent.key, url: parent.url },
          prs: failing.flatMap((r) => (r.pr ? [{ number: r.pr.number, url: r.pr.url }] : [])),
          ...(firstPr === undefined ? {} : { headSha: firstPr.headRefOid }),
          reason,
          detail: `${qa.key} could not approve ${keys.join(", ") || "the parts"}`,
        }),
      false,
    );
    if (stopped) return "pending";
    delete state.qaFailures[parent.id];
    clearFailingCases(state, parent.id);
    for (const r of result.reviews) {
      delete state.qaFeedback[r.part.id];
      clearSavedCases(state, r.part.id);
      if (state.sessions !== undefined) delete state.sessions[r.part.id];
      clearNotJudged(state, r.part.id);
    }
    return "escalated";
  }

  const feedbackEntries: Array<[(typeof state.qaFeedback)[string], PrReview]> = [];
  for (const r of result.reviews) {
    if (r.decision !== "request_changes") continue;
    const feedback: (typeof state.qaFeedback)[string] = { failing: r.failing };
    if (r.pr) feedback.prUrl = r.pr.url;
    if (r.reviewUrl) feedback.reviewUrl = r.reviewUrl;
    if (r.testTail !== undefined) feedback.testTail = r.testTail;
    // Triage sends only the open code cases; the reviewed head keeps them all (D-068).
    const fix = r.fixCases ?? r.cases;
    if (fix !== undefined) feedback.cases = fix;
    feedbackEntries.push([feedback, r]);
    const role = readPartMarker(r.part.description, deps.roles)?.role ?? "part";
    const where = r.pr
      ? `on [PR #${r.pr.number}](${r.pr.url})${r.reviewUrl ? ` ([review](${r.reviewUrl}))` : ""}`
      : "";
    const body = [
      `**harnessd QA**: changes requested ${where} (round ${failures} of ${deps.maxFailures}, D-014). ` +
        `Back to Ready so the ${role} agent fixes the PR.`,
      "",
      ...r.failing.map((f) => `- ${f}`),
    ].join("\n");
    await safely(`comment on ${r.part.key}`, () => deps.linear.comment(r.part.id, `${body}\n`));
    await safely(`re-queue ${r.part.key}`, () => deps.linear.moveTo(r.part.id, "Ready"));
  }
  const sentBack = result.reviews.some((r) => r.decision === "request_changes");
  const body = [
    `**harnessd QA**: round ${failures} of ${deps.maxFailures} did not pass. ` +
      (sentBack
        ? `${qa.key} runs again once every part is back in review.`
        : `QA could not judge every PR, so ${qa.key} runs again.`),
    "",
    ...lines,
  ].join("\n");
  if (!stage) {
    await safely(`comment on ${qa.key}`, () => deps.linear.comment(qa.id, `${body}\n`));
    await safely(`re-queue ${qa.key}`, () => deps.linear.moveTo(qa.id, "Ready"));
  }
  if (stopped) return "pending";
  state.qaFailures[parent.id] = failures;
  state.qaFailingCases ??= {};
  state.qaFailingCases[parent.id] = cases;
  log(
    `${qa.key}: QA round ${failures} failed with ${cases} failing (${prev === undefined ? "none" : prev} before), sent back`,
  );
  for (const [feedback, r] of feedbackEntries) state.qaFeedback[r.part.id] = feedback;
  commitCounts();
  return "sent_back";
}
