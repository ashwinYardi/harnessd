// Triage: the coordinator classifies each failure and acts (fast loop F3, MET-287, D-068).
// A QA verdict that requests changes goes to one read-only coordinator run, as a blocking
// review does (D-062). The run sees the failing cases, the PR's CI at that head and the same
// commands rerun on a fresh checkout of that head, and gives each case a class. The rules below then pick one
// action per part. A failed run (stall, timeout, harness error) is triaged from its result.
//
// Only the reviewer and QA pass a PR. Triage never records an approval and never turns a
// fail into a pass: a class that is not `code` re-runs QA, it does not skip it.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Envelope,
  ESCALATION_TRIGGER_LABELS,
  ESCALATION_TRIGGERS,
  type EscalationTrigger,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type Issue,
  isEscalationTrigger,
  isRecord,
  type LinkedIssue,
  type MergedConfig,
  type ResolvedAgentConfig,
  type RunResult,
  type Task,
  type TokenUsage,
  TRIAGE_CLASSES,
  type TriageBody,
  type TriageClass,
} from "@harnessd/shared";
import { resolveAgentConfig } from "../config/merge.ts";
import type { GitHub, PullRequest } from "../github/client.ts";
import { isNetworkError } from "../net-error.ts";
import type { Worktree } from "../worktrees/index.ts";
import { agentForKind, agentPromptHeader, COORDINATOR_MAX_TURNS } from "./dispatch.ts";
import { coordinatorTask, runForReply } from "./grill.ts";
import { switchWhy } from "./limits.ts";
import { ciVerdict } from "./merge.ts";
import {
  type EscalationRecord,
  type MoveToNeedsInput,
  NEXT_STEP,
  needsInputRecorder,
  qaParentReason,
  upperFirst,
} from "./needs-input.ts";
import type { Notifier } from "./notifier.ts";
import {
  type CommandRunner,
  describeCi,
  type PrReview,
  type QaRunResult,
  runShellCommand,
} from "./qa.ts";
import type { FlakyRerun, LoopState, QaCase, TriageBackoff } from "./state.ts";

export type { TriageClass };

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTriageClass(value: unknown): value is TriageClass {
  return typeof value === "string" && (TRIAGE_CLASSES as readonly string[]).includes(value);
}

// --- the facts the coordinator sees -------------------------------------------

/** One command of a case, run again on a fresh checkout of the PR head. */
export interface CaseCheck {
  command: string;
  passed: boolean;
  /** `exit 0`, `exit 1`, `timed out` or `could not run (…)`. */
  detail: string;
}

/** What triage knows besides the cases: CI at the judged head and the fresh reruns there. */
export interface TriageFacts {
  /** CI at the head QA judged: `pass` only when every check passed (D-013). */
  ci: { state: "pass" | "fail" | "pending" | "unknown"; lines: string };
  /**
   * The case's commands rerun on a fresh checkout of the same head, by case id. They run only
   * when CI passed at that head; a case with no command has none.
   */
  rerun: Record<string, CaseCheck[]>;
}

/**
 * The commands a case names, which a fresh checkout of the head can run again. The daemon's own
 * case (T1) is its command; an agent case gives each backticked command of its repro. A
 * functional step such as "open the page" has none.
 */
export function caseCommands(c: QaCase): string[] {
  if (c.id === "T1") return c.repro.trim() === "" ? [] : [c.repro.trim()];
  const out: string[] = [];
  for (const match of c.repro.matchAll(/`([^`\n]+)`/g)) {
    const command = (match[1] ?? "").trim();
    if (command !== "" && !out.includes(command)) out.push(command);
  }
  return out;
}

/**
 * True when the case fails in QA but CI is green at the same head and every one of its
 * commands passed when rerun on a fresh checkout of that head. Only such a case is setup;
 * a pass on the base branch proves nothing, since the PR may have caused the failure (D-068).
 */
export function passesOnRerun(c: QaCase, facts: TriageFacts): boolean {
  if (facts.ci.state !== "pass") return false;
  const commands = caseCommands(c);
  if (commands.length === 0) return false;
  const rerun = facts.rerun[c.id] ?? [];
  return commands.every((command) => rerun.some((b) => b.command === command && b.passed));
}

/**
 * The only variables a triage rerun passes on: no token reaches an agent's repro command.
 * HOME is a new empty temp folder per rerun, never the daemon's.
 */
export const TRIAGE_ENV_KEYS = ["PATH", "LANG"] as const;

/** The minimal env of a triage rerun: PATH and LANG when set, and CI=1. */
export function triageEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of TRIAGE_ENV_KEYS) {
    const value = from[key];
    if (value !== undefined) env[key] = value;
  }
  env.CI = "1";
  return env;
}

export interface HeadCheckDeps {
  worktrees: {
    checkout(input: {
      issueKey: string;
      title: string;
      suffix?: string;
      branch: string;
      sha: string;
    }): Promise<Worktree>;
    remove(path: string, options?: { force?: boolean }): Promise<unknown>;
  };
  runCommand: CommandRunner;
  /** `qa.setup_command`, run once before the case commands. Empty skips it. */
  setupCommand?: string;
  /** Wall-clock budget of all the reruns; each command gets what is left. Default 10 minutes. */
  budgetMs?: number;
  /** The env the reruns start from; only TRIAGE_ENV_KEYS pass, and HOME is a temp folder. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (line: string) => void;
}

export const DEFAULT_HEAD_CHECK_BUDGET_MS = 10 * 60_000;

function detailOf(result: { exitCode: number | null; timedOut: boolean; error?: string }): string {
  if (result.error !== undefined) return `could not run (${oneLine(result.error)})`;
  if (result.timedOut) return "timed out";
  return `exit ${result.exitCode ?? "null"}`;
}

/**
 * Reruns each case's commands on a fresh checkout of the PR head QA judged, then removes the
 * checkout. The commands come from an agent's repro, so they run only there, with a minimal
 * env (TRIAGE_ENV_KEYS and CI=1, no token) and within the budget. A case with no command is
 * left out. A checkout error logs one line and gives no result, so no case can be setup.
 * Never throws. The caller runs it only when CI passed at that head (D-068).
 */
export async function runHeadChecks(
  input: { partKey: string; branch: string; head: string; cases: readonly QaCase[] },
  deps: HeadCheckDeps,
): Promise<Record<string, CaseCheck[]>> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const env = triageEnv(deps.env);
  const wanted = input.cases
    .map((c) => ({ id: c.id, commands: caseCommands(c) }))
    .filter((c) => c.commands.length > 0);
  if (wanted.length === 0 || input.head.trim() === "") return {};
  let path: string;
  try {
    path = (
      await deps.worktrees.checkout({
        issueKey: input.partKey,
        title: "triage rerun",
        suffix: "triage",
        branch: input.branch,
        sha: input.head,
      })
    ).path;
  } catch (error) {
    log(
      `${input.partKey}: could not check out ${input.head.slice(0, 7)} for triage: ${oneLine(message(error))}`,
    );
    return {};
  }
  const out: Record<string, CaseCheck[]> = {};
  const deadline = now() + (deps.budgetMs ?? DEFAULT_HEAD_CHECK_BUDGET_MS);
  const ran = new Map<string, CaseCheck>();
  let home: string | undefined;
  try {
    // A new empty HOME: a repro command sees no daemon credentials or config.
    home = await mkdtemp(join(tmpdir(), "harnessd-triage-home-"));
    env.HOME = home;
    const setup = deps.setupCommand?.trim() ?? "";
    let setupOk = true;
    if (setup !== "") {
      const result = await deps.runCommand(
        setup,
        path,
        Math.max(1, deadline - now()),
        undefined,
        env,
      );
      setupOk = result.exitCode === 0 && !result.timedOut && result.error === undefined;
      if (!setupOk) log(`${input.partKey}: triage setup failed (${detailOf(result)})`);
    }
    for (const c of wanted) {
      const checks: CaseCheck[] = [];
      for (const command of c.commands) {
        let check = ran.get(command);
        if (check === undefined) {
          const left = deadline - now();
          if (!setupOk || left <= 0) {
            check = { command, passed: false, detail: setupOk ? "timed out" : "setup failed" };
          } else {
            try {
              const result = await deps.runCommand(command, path, left, undefined, env);
              const passed =
                result.exitCode === 0 && !result.timedOut && result.error === undefined;
              check = { command, passed, detail: detailOf(result) };
            } catch (error) {
              check = {
                command,
                passed: false,
                detail: `could not run (${oneLine(message(error))})`,
              };
            }
          }
          ran.set(command, check);
        }
        checks.push(check);
      }
      out[c.id] = checks;
    }
  } catch (error) {
    log(`${input.partKey}: triage rerun failed: ${oneLine(message(error))}`);
  } finally {
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true }).catch((error) => {
        log(`${input.partKey}: could not remove the triage HOME: ${message(error)}`);
      });
    }
    await deps.worktrees.remove(path, { force: true }).catch((error) => {
      log(`${input.partKey}: could not remove the triage checkout: ${message(error)}`);
    });
  }
  return out;
}

// --- the coordinator's reply --------------------------------------------------

/** One case's class, as the coordinator gave it. */
export interface CaseTriage {
  id: string;
  class: TriageClass;
  evidence: string;
}

/** The one D-011 question a `d011` class asks the owner. */
export interface TriageEscalation {
  trigger: EscalationTrigger;
  question: string;
  options: string[];
  recommendation: string;
}

export type ParsedTriage =
  | {
      ok: true;
      cases: CaseTriage[];
      /** True when an `external` error will not pass with time (an auth error, a plan limit). */
      permanent?: boolean;
      escalation?: TriageEscalation;
    }
  | { ok: false; error: string };

export const TRIAGE_REPLY_SHAPE = `{
  "cases": [{ "id": "C1", "class": ${TRIAGE_CLASSES.map((c) => `"${c}"`).join(" | ")}, "evidence": "string" }],
  "permanent": false,
  "escalation": null | {
    "trigger": ${ESCALATION_TRIGGERS.map((t) => `"${t}"`).join(" | ")},
    "question": "string",
    "options": ["string"],
    "recommendation": "string"
  }
}`;

function parseEscalation(raw: unknown): TriageEscalation | undefined {
  if (!isRecord(raw)) return undefined;
  const trigger = nonEmpty(raw.trigger) ? raw.trigger.trim() : "";
  if (!isEscalationTrigger(trigger)) return undefined;
  if (!nonEmpty(raw.question) || !nonEmpty(raw.recommendation)) return undefined;
  if (!Array.isArray(raw.options) || raw.options.length === 0) return undefined;
  if (!raw.options.every(nonEmpty)) return undefined;
  return {
    trigger,
    question: raw.question.trim(),
    options: raw.options.map((o: string) => o.trim()),
    recommendation: raw.recommendation.trim(),
  };
}

/**
 * Strictly checks a triage reply: exactly one entry per case id, a known class and non-empty
 * evidence each. The whole message is the reply, with no prose. A `d011` class with no valid
 * escalation keeps its class here; `triagePart` then treats it as code.
 */
export function parseTriageReply(text: string, caseIds: readonly string[]): ParsedTriage {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${message(error)}` };
  }
  if (!isRecord(value)) return { ok: false, error: "expected a JSON object" };
  for (const key of Object.keys(value)) {
    if (key !== "cases" && key !== "permanent" && key !== "escalation") {
      return { ok: false, error: `unknown key "${key}"` };
    }
  }
  if (!Array.isArray(value.cases)) return { ok: false, error: "cases: expected an array" };
  const open = new Set(caseIds);
  const seen = new Set<string>();
  const cases: CaseTriage[] = [];
  for (const [i, entry] of value.cases.entries()) {
    const at = `cases[${i}]`;
    if (!isRecord(entry)) return { ok: false, error: `${at}: expected an object` };
    for (const key of Object.keys(entry)) {
      if (key !== "id" && key !== "class" && key !== "evidence") {
        return { ok: false, error: `${at}: unknown key "${key}"` };
      }
    }
    if (!nonEmpty(entry.id)) return { ok: false, error: `${at}.id: expected a non-empty string` };
    const id = entry.id.trim();
    if (!open.has(id)) return { ok: false, error: `${at}.id: not a failing case "${id}"` };
    if (seen.has(id)) return { ok: false, error: `${at}.id: duplicate "${id}"` };
    if (!isTriageClass(entry.class)) {
      return { ok: false, error: `${at}.class: expected one of ${TRIAGE_CLASSES.join(", ")}` };
    }
    if (!nonEmpty(entry.evidence)) {
      return { ok: false, error: `${at}.evidence: expected a non-empty string` };
    }
    seen.add(id);
    cases.push({ id, class: entry.class, evidence: entry.evidence.trim() });
  }
  for (const id of caseIds) {
    if (!seen.has(id)) return { ok: false, error: `cases: missing case "${id}"` };
  }
  if (value.permanent !== undefined && typeof value.permanent !== "boolean") {
    return { ok: false, error: "permanent: expected a boolean" };
  }
  const escalation =
    value.escalation === undefined || value.escalation === null
      ? undefined
      : parseEscalation(value.escalation);
  return {
    ok: true,
    cases,
    ...(value.permanent === true ? { permanent: true } : {}),
    ...(escalation === undefined ? {} : { escalation }),
  };
}

// --- the prompt ---------------------------------------------------------------

const CLASS_MEANING: Record<TriageClass, string> = {
  code: "the PR's code is wrong; the builder must fix it",
  setup:
    "the QA checkout or environment broke (install, port, browser, a stale build), not the code; only a case whose commands pass on a fresh checkout of this head can be setup",
  flaky: "the check fails some of the time with no change; a rerun may pass",
  harness: "the QA agent's harness or tool failed (a crash, a stall, a broken CLI)",
  external: "a service outside the repo failed: Linear, GitHub, a usage limit or the network",
  d011: "the fix needs a decision only the owner can make, under a D-011 trigger",
};

function caseBlock(c: QaCase): string {
  return [
    `- ${c.id} (${c.item})`,
    `  repro: ${oneLine(c.repro)}`,
    `  expected: ${oneLine(c.expected)}`,
    `  actual: ${c.actual.trim().split("\n").slice(0, 20).join("\n    ")}`,
  ].join("\n");
}

function rerunLine(c: QaCase, facts: TriageFacts): string {
  const checks = facts.rerun[c.id];
  if (checks === undefined || checks.length === 0) {
    if (caseCommands(c).length === 0) return `- ${c.id}: no command to run`;
    return facts.ci.state === "pass"
      ? `- ${c.id}: not rerun`
      : `- ${c.id}: not rerun (CI did not pass at this head)`;
  }
  return `- ${c.id}: ${checks
    .map((b) => `\`${b.command}\` ${b.passed ? "passed" : "failed"} (${b.detail})`)
    .join("; ")}`;
}

export interface TriagePromptInput {
  agent: ResolvedAgentConfig;
  part: LinkedIssue;
  /** The PR head QA judged. */
  head: string;
  /** The failing cases, in verdict order. */
  cases: readonly QaCase[];
  facts: TriageFacts;
}

/** The coordinator's prompt for one failed QA verdict (D-068). */
export function buildTriagePrompt(input: TriagePromptInput): string {
  const { agent, part, head, cases, facts } = input;
  const out = agentPromptHeader(agent, part, "");
  out.push(
    `## Part

${part.key}: ${part.title} (${part.url})
Parent: ${part.parentKey ?? "(none)"}`,
    `## Failing cases (${cases.length})

${cases.map(caseBlock).join("\n")}`,
    `## CI at ${head.slice(0, 7)}

State: ${facts.ci.state}
${facts.ci.lines.trim() || "(no checks)"}`,
    `## Fresh rerun at ${head.slice(0, 7)}

${cases.map((c) => rerunLine(c, facts)).join("\n")}`,
    `## Classes

${TRIAGE_CLASSES.map((c) => `- \`${c}\`: ${CLASS_MEANING[c]}`).join("\n")}

A case is \`setup\` only when CI passed at this head and its commands passed on a fresh checkout of this head. A command that fails there is \`code\`, whatever the base branch does. harnessd applies that rule itself.`,
    `## D-011 escalation triggers

Use \`d011\` only when the fix needs one of these, and fill \`escalation\`:
${ESCALATION_TRIGGERS.map((t) => `- \`${t}\` — ${ESCALATION_TRIGGER_LABELS[t]}`).join("\n")}`,
    `## How to decide

- Read the case evidence, the CI result and the fresh rerun. Open files in this checkout read-only when you need them.
- Edit nothing: do not edit files, commit, push or comment. This run is read-only.
- Never pass a case. You only say why it failed; QA judges it again.
- Set \`permanent\` to true only for an \`external\` error that will not pass with time, such as a revoked token or a plan limit.`,
    `## Reply

Your final message is strict JSON only, no prose and no code fence:

\`\`\`json
${TRIAGE_REPLY_SHAPE}
\`\`\`

Give exactly one entry per case id (${cases.map((c) => c.id).join(", ")}).`,
  );
  return `${out.join("\n\n")}\n`;
}

// --- the run ------------------------------------------------------------------

export const DEFAULT_TRIAGE_BUDGET_MS = 10 * 60_000;

export interface TriageDecisionDeps {
  adapter: HarnessAdapter;
  agent: ResolvedAgentConfig;
  /** The owner's checkout; the run reads files there. */
  cwd: string;
  budgetMs?: number;
  maxTurns?: number;
  log?: (line: string) => void;
}

export interface TriageDecisionResult {
  cases: CaseTriage[];
  permanent?: boolean;
  escalation?: TriageEscalation;
  tokens: TokenUsage;
  turns?: number;
  usageUnknown?: true;
  /** Why the next coordinator run uses the next harness (D-048). */
  switchReason?: string;
  /** Why every case fell back to code. */
  error?: string;
}

/**
 * Asks the coordinator to classify the failing cases of one part (D-068). The task is
 * read-only. An unusable reply or a failed run makes every case `code`, which is the send-back
 * QA asked for, and logs one line. It never writes state.
 */
export async function decideTriage(
  input: { part: LinkedIssue; head: string; cases: readonly QaCase[]; facts: TriageFacts },
  deps: TriageDecisionDeps,
): Promise<TriageDecisionResult> {
  const log = deps.log ?? (() => {});
  const { part, head, cases } = input;
  const fallback = (reason: string): CaseTriage[] => {
    log(`${part.key}: triage failed (${oneLine(reason) || "no reason"}), every case is code`);
    return cases.map((c) => ({ id: c.id, class: "code", evidence: "triage gave no class" }));
  };
  const task: Task = {
    id: `triage-${part.key}-${head.slice(0, 7)}`,
    title: `Triage ${part.key} at ${head.slice(0, 7)}`,
    prompt: buildTriagePrompt({ agent: deps.agent, ...input }),
    budgetMs: deps.budgetMs ?? DEFAULT_TRIAGE_BUDGET_MS,
    maxTurns: deps.maxTurns ?? COORDINATOR_MAX_TURNS,
  };
  if (deps.agent.model) task.model = deps.agent.model;
  if (deps.agent.effort) task.effort = deps.agent.effort;
  let reply: Awaited<ReturnType<typeof runForReply>>;
  try {
    reply = await runForReply(deps.adapter, coordinatorTask(task), deps.cwd);
  } catch (error) {
    return { cases: fallback(message(error)), tokens: emptyTokenUsage(), error: message(error) };
  }
  const usage = {
    tokens: reply.tokens,
    ...(reply.turns === undefined ? {} : { turns: reply.turns }),
    ...(reply.usageUnknown === undefined ? {} : { usageUnknown: reply.usageUnknown }),
  };
  if (!reply.ok) {
    return {
      cases: fallback(reply.error),
      ...usage,
      ...(reply.switchReason === undefined ? {} : { switchReason: reply.switchReason }),
      error: reply.error,
    };
  }
  const parsed = parseTriageReply(
    reply.text,
    cases.map((c) => c.id),
  );
  if (!parsed.ok) return { cases: fallback(parsed.error), ...usage, error: parsed.error };
  return {
    cases: parsed.cases,
    ...(parsed.permanent === true ? { permanent: true } : {}),
    ...(parsed.escalation === undefined ? {} : { escalation: parsed.escalation }),
    ...usage,
  };
}

// --- the rules ----------------------------------------------------------------

export interface PartTriageInput {
  partKey: string;
  head: string;
  cases: readonly QaCase[];
  /** The coordinator's classes; a missing case counts as code. */
  decided: readonly CaseTriage[];
  facts: TriageFacts;
  /** The cases this part already reran as flaky, and at which head. */
  flaky?: FlakyRerun;
  /** The cases this part already reran as setup, and at which head. */
  setup?: FlakyRerun;
  escalation?: TriageEscalation;
  permanent?: boolean;
}

export interface PartTriage {
  /** The class that decides the action. */
  class: TriageClass;
  /** Each case's final class. */
  cases: CaseTriage[];
  /** The open code cases the builder gets in its `fix`; empty unless the class is code. */
  fixCases: QaCase[];
  evidence: string;
  action: string;
  /** Every case classed flaky at this head, whatever the part's class: a second one is code. */
  flaky?: FlakyRerun;
  /** Every case classed setup at this head, whatever the part's class: a second one is code. */
  setup?: FlakyRerun;
  escalation?: TriageEscalation;
  permanent?: boolean;
  /** Lines the loop logs. */
  logs: string[];
}

/** The order in which a part's case classes decide its one action. */
const PRIORITY: readonly TriageClass[] = ["code", "d011", "setup", "flaky", "harness", "external"];

function actionFor(cls: TriageClass, fix: number, permanent: boolean): string {
  switch (cls) {
    case "code":
      return `Send the builder a fix with ${fix} code case${fix === 1 ? "" : "s"}; QA checks every case again on the new head`;
    case "setup":
      return "Rerun QA on a fresh worktree; no QA failure counted, the round is not judged";
    case "flaky":
      return "Rerun QA once; if the same case fails again the same way, it is code";
    case "harness":
      return "Rerun QA on the next harness (D-048); no QA failure counted";
    case "external":
      return permanent
        ? "Pause intake once and send one notice; no QA failure counted"
        : "Back off and rerun QA later; no QA failure counted";
    case "d011":
      return "Ask the owner (D-011)";
  }
}

/**
 * Applies the triage rules to one part's failing cases (D-068) and picks one action:
 * - a case is setup only when CI passed and its commands pass on a fresh checkout of the same
 *   head; then it is setup whatever the coordinator said, and a setup claim without that is code;
 * - a setup or flaky case that fails again at the same head is code, and nothing is filed;
 * - a d011 class with no valid escalation is code;
 * - any code case makes the part code, and the builder gets only the code cases;
 * - otherwise the first class in d011, setup, flaky, harness, external decides.
 */
export function triagePart(input: PartTriageInput): PartTriage {
  const logs: string[] = [];
  const head7 = input.head.slice(0, 7);
  const byId = new Map(input.decided.map((c) => [c.id, c]));
  const cases: CaseTriage[] = [];
  for (const c of input.cases) {
    const given = byId.get(c.id) ?? { id: c.id, class: "code" as const, evidence: "no class" };
    let cls = given.class;
    let evidence = given.evidence;
    const again = (record: FlakyRerun | undefined) =>
      record !== undefined && record.head === input.head && record.items.includes(c.item);
    if (passesOnRerun(c, input.facts)) {
      if (cls !== "setup") {
        logs.push(
          `${input.partKey}: ${c.id} fails in QA but passes on a fresh checkout of ${head7}, setup (not ${cls})`,
        );
      }
      cls = "setup";
      evidence = `CI passed at the head and ${caseCommands(c)
        .map((command) => `\`${command}\``)
        .join(", ")} passed on a fresh checkout of the head`;
    } else if (cls === "setup") {
      cls = "code";
      evidence = `${given.evidence}; it did not pass on a fresh checkout of ${head7}`;
      logs.push(`${input.partKey}: ${c.id} setup not shown on a fresh checkout of ${head7}, code`);
    }
    if (cls === "setup" && again(input.setup)) {
      cls = "code";
      evidence = `${evidence}; it failed in QA again at ${head7} after a fresh rerun`;
      logs.push(
        `${input.partKey}: setup case ${c.id} (${c.item}) failed again at ${head7} after a fresh rerun, treated as code`,
      );
    } else if (cls === "flaky" && again(input.flaky)) {
      cls = "code";
      evidence = `${given.evidence}; it failed again after a rerun at ${head7}`;
      logs.push(
        `${input.partKey}: flaky case ${c.id} (${c.item}) failed again at ${head7}, treated as code; nothing filed`,
      );
    } else if (cls === "d011" && input.escalation === undefined) {
      cls = "code";
      logs.push(`${input.partKey}: ${c.id} d011 without a D-011 escalation, treated as code`);
    }
    cases.push({ id: c.id, class: cls, evidence });
  }
  const present = new Set(cases.map((c) => c.class));
  const cls = PRIORITY.find((p) => present.has(p)) ?? "code";
  const fixIds = new Set(cases.filter((c) => c.class === "code").map((c) => c.id));
  const fixCases = cls === "code" ? input.cases.filter((c) => fixIds.has(c.id)) : [];
  const evidence = cases
    .filter((c) => c.class === cls)
    .map((c) => `${c.id}: ${oneLine(c.evidence)}`)
    .join("; ");
  const out: PartTriage = {
    class: cls,
    cases,
    fixCases,
    evidence,
    action: actionFor(cls, fixCases.length, input.permanent === true),
    logs,
  };
  // The records are per case: a case's second flaky or setup verdict at this head is code,
  // even when another class decided the part this time.
  const record = (kind: TriageClass, previous: FlakyRerun | undefined) => {
    const items = input.cases
      .filter((c) => cases.find((t) => t.id === c.id)?.class === kind)
      .map((c) => c.item);
    if (items.length === 0) return undefined;
    const kept = previous?.head === input.head ? previous.items : [];
    return { head: input.head, items: [...new Set([...kept, ...items])] };
  };
  const flaky = record("flaky", input.flaky);
  if (flaky !== undefined) out.flaky = flaky;
  const setup = record("setup", input.setup);
  if (setup !== undefined) out.setup = setup;
  if (cls === "d011" && input.escalation !== undefined) out.escalation = input.escalation;
  if (cls === "external" && input.permanent === true) out.permanent = true;
  return out;
}

// --- run failures -------------------------------------------------------------

/** Text of an error that will not pass with time: auth, a forbidden call, a plan limit. */
const PERMANENT = [
  /\bHTTP\s+40[13]\b/i,
  /\b40[13]\b.*(unauthori[sz]ed|forbidden|credentials)/i,
  /bad credentials/i,
  /\bunauthori[sz]ed\b/i,
  /\bforbidden\b/i,
  /\b(issue|plan) limit\b/i,
];

/** Text of an outside error that passes with time: a rate limit, a 429, or a closed gate. */
const TRANSIENT = [/rate limit/i, /\blimited until\b/i, /\bHTTP\s+429\b/i, /\b429\b.*too many/i];

function externalKind(text: string): "permanent" | "transient" | undefined {
  if (text === "") return undefined;
  if (PERMANENT.some((p) => p.test(text))) return "permanent";
  if (TRANSIENT.some((p) => p.test(text)) || isNetworkError(new Error(text))) return "transient";
  return undefined;
}

/**
 * A short name for an outside error, `<service>:<error>`, such as `linear:401`. One signature
 * pauses intake once and sends one notice, until a call succeeds (D-068).
 */
export function errorSignature(text: string): string {
  const service = /linear/i.test(text)
    ? "linear"
    : /github|\bgh\b|\bpush\b|\bgit\b/i.test(text)
      ? "github"
      : "other";
  const code = /\b401\b|unauthori[sz]ed|bad credentials|authentication|revoked/i.test(text)
    ? "401"
    : /\b403\b|forbidden/i.test(text)
      ? "403"
      : /\b429\b|rate limit/i.test(text)
        ? "429"
        : /\blimit\b/i.test(text)
          ? "limit"
          : "error";
  return `${service}:${code}`;
}

export interface RunTriage {
  class: Extract<TriageClass, "code" | "harness" | "external">;
  evidence: string;
  permanent?: boolean;
}

/**
 * Classifies one failed run (D-068). `adapter` is the harness's own result and `outcome` the
 * result after the ship step, which can turn an ok run into an error. A Linear, GitHub or
 * network error is external; a stall, timeout, sign-in or harness error is harness (D-048);
 * anything else, such as a turn cap or an unqualified no-change ship result, is code.
 * The loop settles accepted `no changes:` reports before failure triage (D-081).
 */
export function classifyRunFailure(adapter: RunResult, outcome: RunResult = adapter): RunTriage {
  const text = oneLine(outcome.error ?? "");
  const external = externalKind(text);
  if (external !== undefined) {
    return { class: "external", evidence: text, permanent: external === "permanent" };
  }
  const why = switchWhy(adapter);
  if (adapter.status !== "ok" && why !== undefined) {
    return { class: "harness", evidence: `the harness ${why}` };
  }
  return { class: "code", evidence: text || outcome.status };
}

// --- the message --------------------------------------------------------------

/** One `triage` message (docs/PROTOCOL.md, D-065): it stays inside the coordinator. */
export function triageMessage(input: {
  id: string;
  issue: string;
  part: string | null;
  round: number;
  replyTo?: string;
  body: TriageBody;
}): Envelope<"triage"> {
  return {
    id: input.id,
    type: "triage",
    from: "coordinator",
    to: "coordinator",
    issue: input.issue,
    part: input.part,
    round: input.round,
    reply_to: input.replyTo ?? null,
    body: {
      class: input.body.class,
      evidence: oneLine(input.body.evidence) || "(none)",
      action: oneLine(input.body.action),
    },
  };
}

/** The triage message as the one Linear comment on the part. */
export function formatTriageComment(message: Envelope<"triage">): string {
  const subject = message.part ?? message.issue;
  return [
    `**harnessd triage**: ${subject} round ${message.round} is \`${message.body.class}\`.`,
    "",
    `- Evidence: ${message.body.evidence}`,
    `- Action: ${message.body.action}`,
    "",
  ].join("\n");
}

// --- waits after an outside error ----------------------------------------------

/** The first wait after an outside error; each next one doubles, up to the cap (D-068). */
export const TRIAGE_BACKOFF_MS = 15 * 60_000;
export const TRIAGE_BACKOFF_MAX_MS = 2 * 60 * 60_000;
/** How long a permanent outside error pauses intake (D-068). Old files only. */
export const INTAKE_PAUSE_MS = 60 * 60_000;
/** How long an ended pause's signature is remembered: within it, the same error re-pauses quietly. */
export const PAUSE_MEMORY_MS = 24 * 60 * 60_000;

/** True when this signature ended a pause less than 24 hours ago (D-068). */
export function recentlyPaused(
  recent: Readonly<Record<string, string>> | undefined,
  signature: string,
  now: Date,
): boolean {
  const ended = recent?.[signature];
  return ended !== undefined && now.getTime() - Date.parse(ended) < PAUSE_MEMORY_MS;
}

/** QA `external` verdicts one head may get; the next one is the honest stop (D-068). */
export const MAX_EXTERNAL_TRIES = 6;

/** How often a paused intake probes the failing services with one cheap read (D-068). */
export const INTAKE_PROBE_MS = 10 * 60_000;

/** The services a signature names: `linear`, `github`, or both for `other`. */
export function probeServices(signatures: readonly string[]): Array<"linear" | "github"> {
  const out = new Set<"linear" | "github">();
  for (const signature of signatures) {
    const service = signature.split(":")[0];
    if (service === "linear" || service === "github") out.add(service);
    else {
      out.add("linear");
      out.add("github");
    }
  }
  return [...out];
}

/** The next backoff for an issue: 15 minutes, doubled after each one, at most 2 hours. */
export function nextBackoff(previous: TriageBackoff | undefined, now: Date): TriageBackoff {
  const ms =
    previous === undefined ? TRIAGE_BACKOFF_MS : Math.min(previous.ms * 2, TRIAGE_BACKOFF_MAX_MS);
  return { until: new Date(now.getTime() + ms).toISOString(), ms };
}

/** True while `until` is in the future. */
export function waiting(entry: { until: string } | undefined, now: Date): boolean {
  return entry !== undefined && Date.parse(entry.until) > now.getTime();
}

// --- a QA round ---------------------------------------------------------------

export interface QaTriageDeps {
  /** CI at the PR's current head, and that head. A throw counts as `unknown`. */
  readCi(prNumber: number): Promise<TriageFacts["ci"] & { head?: string }>;
  /** The case commands rerun on a fresh checkout of the judged head. */
  runHead(
    part: LinkedIssue,
    pr: PullRequest,
    cases: readonly QaCase[],
  ): Promise<Record<string, CaseCheck[]>>;
  /** The coordinator's classes, or undefined when no coordinator harness can run. */
  decide(input: {
    part: LinkedIssue;
    head: string;
    cases: readonly QaCase[];
    facts: TriageFacts;
  }): Promise<TriageDecisionResult | undefined>;
  /** Posts the one triage comment on the part. A throw is logged. */
  comment(part: LinkedIssue, body: string): Promise<void>;
  log(line: string): void;
}

export interface QaTriageOutcome {
  part: LinkedIssue;
  pr: PullRequest;
  triage: PartTriage;
  /** Set when a bound is reached: the parent and QA go to Needs input with one notice. */
  stop?: string;
}

/**
 * Triages each review of a QA round that requests changes with cases (D-068). A `code`
 * review keeps its verdict and gets `fixCases`, the open code cases. Any other class turns
 * the review into a not-judged one (`notJudged: "triage"`), so the settle counts no QA failure,
 * QA runs again, and a second not-judged round at the same head goes to Needs input (D-052).
 * The caller applies the class's other action (the flaky and setup records, a harness switch,
 * a backoff, a D-011 question).
 */
export async function triageQaReviews(
  reviews: PrReview[],
  input: {
    issueKey: string;
    round: number;
    flaky: Readonly<Record<string, FlakyRerun>>;
    setup: Readonly<Record<string, FlakyRerun>>;
  },
  deps: QaTriageDeps,
): Promise<QaTriageOutcome[]> {
  const out: QaTriageOutcome[] = [];
  for (const r of reviews) {
    const pr = r.pr;
    const cases = r.cases ?? [];
    if (r.decision !== "request_changes" || pr === undefined || cases.length === 0) continue;
    let ci: TriageFacts["ci"];
    try {
      const read = await deps.readCi(pr.number);
      // CI counts only for the head QA judged; a newer push makes it unknown here.
      ci =
        read.head !== undefined && read.head !== pr.headRefOid
          ? {
              state: "unknown",
              lines: `(CI is for ${read.head.slice(0, 7)}, not the judged head ${pr.headRefOid.slice(0, 7)})`,
            }
          : { state: read.state, lines: read.lines };
    } catch (error) {
      deps.log(`${r.part.key}: could not read CI for triage: ${oneLine(message(error))}`);
      ci = { state: "unknown", lines: "(could not read the checks)" };
    }
    // Commands from a repro run only when CI passed at the judged head.
    const rerun = ci.state === "pass" ? await deps.runHead(r.part, pr, cases) : {};
    const facts: TriageFacts = { ci, rerun };
    const decided = await deps.decide({ part: r.part, head: pr.headRefOid, cases, facts });
    if (decided === undefined) {
      deps.log(`${r.part.key}: no coordinator harness for triage, every case is code`);
    }
    const flaky = input.flaky[r.part.id];
    const setup = input.setup[r.part.id];
    const triage = triagePart({
      partKey: r.part.key,
      head: pr.headRefOid,
      cases,
      decided: decided?.cases ?? [],
      facts,
      ...(flaky === undefined ? {} : { flaky }),
      ...(setup === undefined ? {} : { setup }),
      ...(decided?.escalation === undefined ? {} : { escalation: decided.escalation }),
      ...(decided?.permanent === true ? { permanent: true } : {}),
    });
    for (const line of triage.logs) deps.log(line);
    if (triage.class === "code") {
      if (triage.fixCases.length < cases.length) r.fixCases = triage.fixCases;
    } else {
      // Not judged and no QA failure: the settle re-queues QA. Setup and flaky count in the
      // D-052 not-judged count; harness is bounded by the D-048 switch and external by its own
      // tries per head, so neither adds a D-052 round.
      r.decision = "error";
      if (triage.class === "harness" || triage.class === "external") r.setup = true;
      else r.notJudged = "triage";
      r.error = `triaged as ${triage.class}: ${triage.evidence}`;
    }
    const msg = triageMessage({
      id: `triage-${r.part.key}-${pr.headRefOid.slice(0, 7)}`,
      issue: r.part.parentKey ?? input.issueKey,
      part: r.part.key,
      round: input.round,
      body: { class: triage.class, evidence: triage.evidence, action: triage.action },
    });
    try {
      await deps.comment(r.part, formatTriageComment(msg));
    } catch (error) {
      deps.log(`could not comment on ${r.part.key}: ${message(error)}`);
    }
    deps.log(`${r.part.key}: triage ${triage.class} at ${pr.headRefOid.slice(0, 7)}`);
    out.push({ part: r.part, pr, triage });
  }
  return out;
}

// --- the loop's triage steps ----------------------------------------------------

export interface LoopTriageDeps {
  config: MergedConfig;
  github: Pick<GitHub, "prStatus">;
  worktrees: HeadCheckDeps["worktrees"];
  linear: {
    comment(id: string, body: string): Promise<unknown>;
    moveTo(id: string, state: "Needs input"): Promise<unknown>;
  };
  notifier: Notifier;
  adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  clock: { now(): Date };
  repoDir: string;
  runCommand?: CommandRunner;
  log(line: string): void;
  /** One cheap read of a service (Linear: viewer; GitHub: repo view). It throws on failure. */
  probe(service: "linear" | "github"): Promise<unknown>;
  /** Runs a write and logs its error instead of throwing. */
  safely(what: string, fn: () => Promise<unknown>): Promise<boolean>;
  /**
   * Moves one issue to Needs input and records why (MET-440). Unset: a plain move with no
   * record.
   */
  needsInput?: MoveToNeedsInput;
  /**
   * How many harnesses could run this issue, not counting a sign-in failure on this issue
   * itself (D-048): a harness that just failed sign-in still counts toward the streak bound.
   */
  harnessCount(issueId: string, main: ResolvedAgentConfig): number;
  /** The next harness for this issue's run (D-048). */
  chooseForRun(
    s: LoopState,
    issueId: string,
    main: ResolvedAgentConfig,
  ): { agent: ResolvedAgentConfig | undefined };
  recordUsage(
    s: LoopState,
    parentId: string | undefined,
    key: string,
    agent: string,
    tokens: TokenUsage,
    turns?: number,
    usageUnknown?: boolean,
  ): void;
  recordSwitch(s: LoopState, issueId: string, from: HarnessId, reason: string): void;
  tracked(adapter: HarnessAdapter): HarnessAdapter;
  escalate(
    target: { id: string; key: string; url?: string },
    reason: string,
    summary: string,
    comment: string,
    /** The next step and reason the Needs input record keeps (MET-440). */
    record: EscalationRecord,
    /**
     * The D-011 question a d011 escalation asks (MET-315): the loop records it as a
     * question card after the escalation's writes. Other escalations leave it unset.
     */
    question?: {
      trigger: EscalationTrigger;
      options?: string[];
      recommendation?: string;
      movedIssueIds: string[];
    },
  ): Promise<void>;
  /** The round's outcome from its reviews' decisions. */
  outcomeFor(reviews: readonly PrReview[]): QaRunResult["outcome"];
}

/** The triage steps the loop calls (D-068). They change `s` in memory; the loop saves it. */
export interface LoopTriage {
  /** True when a harness failure can still move to a harness this issue has not failed on. */
  canSwitchAgain(s: LoopState, issueId: string, agentName: string): boolean;
  /**
   * An outside error: a doubling backoff. A permanent one pauses intake and sends one notice
   * per error signature; the pause holds until a call succeeds (`resumeIntake`).
   */
  backOff(
    s: LoopState,
    target: { id: string; key: string; url?: string },
    evidence: string,
    permanent: boolean,
  ): Promise<void>;
  /** Triages a QA round's changes_requested verdicts before they are saved. */
  triageQa(
    s: LoopState,
    qaIssue: LinkedIssue,
    qa: { parent: Issue },
    result: QaRunResult,
    qaHarness: HarnessId,
  ): Promise<QaTriageOutcome[]>;
  /** Asks the owner the D-011 question of each `d011` outcome. */
  askOwner(
    qaIssue: LinkedIssue,
    parent: Issue,
    outcomes: readonly QaTriageOutcome[],
  ): Promise<void>;
  /** The one comment a triaged run failure posts on the part. */
  runFailureComment(key: string, round: number, triage: RunTriage): string;
  /** A call succeeded: a permanent-error intake pause ends. True when one ended. */
  resumeIntake(s: LoopState): boolean;
  /**
   * While a pause holds, probes its services at most every 10 minutes. True when every probe
   * answered and the pause ended; a failing probe changes nothing and sends nothing.
   */
  probeIntake(s: LoopState): Promise<boolean>;
}

/** The key the coordinator's own triage runs switch harness on: never the builder part's. */
export function coordinatorSwitchKey(partId: string): string {
  return `${partId}:coordinator`;
}

export function createLoopTriage(deps: LoopTriageDeps): LoopTriage {
  const { config, log, safely } = deps;
  /** Every move to Needs input goes through the recorder (MET-440). */
  const toNeedsInput: MoveToNeedsInput =
    deps.needsInput ??
    needsInputRecorder({ moveTo: (id, to) => deps.linear.moveTo(id, to), state: () => undefined });

  async function backOff(
    s: LoopState,
    target: { id: string; key: string; url?: string },
    evidence: string,
    permanent: boolean,
  ): Promise<void> {
    const now = deps.clock.now();
    s.triage ??= {};
    s.triage.backoff ??= {};
    const next = nextBackoff(s.triage.backoff[target.id], now);
    s.triage.backoff[target.id] = next;
    log(`${target.key}: outside error, waits ${Math.round(next.ms / 60_000)} min`);
    if (!permanent) return;
    // One pause and one notice per error signature; the pause holds until a call succeeds.
    const signature = errorSignature(evidence);
    const pause = s.triage.intakePause;
    const seen = pause?.signatures ?? [];
    if (seen.includes(signature)) return;
    s.triage.intakePause = {
      reason: pause?.reason ?? evidence,
      at: pause?.at ?? now.toISOString(),
      signatures: [...seen, signature],
    };
    // The same error within 24 hours of its last pause re-pauses with one line, no notice.
    if (recentlyPaused(s.triage.pausedSignatures, signature, now)) {
      log(`intake paused again: ${signature} within 24 h of the last pause, no new notice`);
      return;
    }
    log(`intake paused: ${evidence} (${signature})`);
    const issue = target.url ? { key: target.key, url: target.url } : { key: target.key };
    await safely("send the notice", () =>
      deps.notifier.notify({
        kind: "notice",
        issue,
        prs: [],
        reason: "intake paused",
        detail: `${signature}: ${evidence}`,
      }),
    );
  }

  /** Ends the pause and remembers its signatures for 24 hours; older ones are dropped. */
  function endPause(s: LoopState, now: Date): void {
    const pause = s.triage?.intakePause;
    if (s.triage === undefined || pause === undefined) return;
    const kept: Record<string, string> = {};
    for (const [signature, at] of Object.entries(s.triage.pausedSignatures ?? {})) {
      if (recentlyPaused({ [signature]: at }, signature, now)) kept[signature] = at;
    }
    for (const signature of pause.signatures ?? []) kept[signature] = now.toISOString();
    delete s.triage.intakePause;
    if (Object.keys(kept).length > 0) s.triage.pausedSignatures = kept;
    else delete s.triage.pausedSignatures;
  }

  async function decideFor(
    s: LoopState,
    parent: Issue,
    input: Parameters<typeof decideTriage>[0],
  ): Promise<TriageDecisionResult | undefined> {
    const name = agentForKind(config, "coordinator");
    if (name === undefined) return undefined;
    const main = resolveAgentConfig(config, name);
    // The coordinator's run has its own switch key; the builder part's harness is not its.
    const key = coordinatorSwitchKey(input.part.id);
    const agent = deps.chooseForRun(s, key, main).agent;
    const adapter = agent === undefined ? undefined : deps.adapters[agent.harness];
    if (agent === undefined || adapter === undefined) return undefined;
    const result = await decideTriage(input, {
      adapter: deps.tracked(adapter),
      agent,
      cwd: deps.repoDir,
      log,
    });
    deps.recordUsage(
      s,
      parent.id,
      input.part.key,
      agent.name,
      result.tokens,
      result.turns,
      result.usageUnknown === true,
    );
    if (result.switchReason !== undefined) {
      deps.recordSwitch(s, key, agent.harness, result.switchReason);
    }
    return result;
  }

  return {
    canSwitchAgain(s, issueId, agentName) {
      const record = s.harnessSwitch?.[issueId];
      if (record === undefined) return false;
      const usable = deps.harnessCount(issueId, resolveAgentConfig(config, agentName));
      return (record.tries ?? 1) < usable;
    },
    backOff,
    async triageQa(s, qaIssue, qa, result, qaHarness) {
      const outcomes = await triageQaReviews(
        result.reviews,
        {
          issueKey: qa.parent.key,
          round: (s.qaFailures[qa.parent.id] ?? 0) + 1,
          flaky: s.triage?.flaky ?? {},
          setup: s.triage?.setup ?? {},
        },
        {
          readCi: async (number) => {
            const status = await deps.github.prStatus(number);
            return {
              state: ciVerdict(status.checks).state,
              lines: describeCi(status.checks),
              head: status.headRefOid,
            };
          },
          runHead: (part, pr, cases) =>
            runHeadChecks(
              { partKey: part.key, branch: pr.headRefName, head: pr.headRefOid, cases },
              {
                worktrees: deps.worktrees,
                runCommand: deps.runCommand ?? runShellCommand,
                setupCommand: config.qa.setup_command,
                log,
              },
            ),
          decide: (input) => decideFor(s, qa.parent, input),
          comment: async (part, body) => {
            await deps.linear.comment(part.id, body);
          },
          log,
        },
      );
      if (outcomes.length === 0) return outcomes;
      result.outcome = deps.outcomeFor(result.reviews);
      for (const o of outcomes) {
        const { part, triage } = o;
        s.triage ??= {};
        if (triage.class === "code" || triage.class === "d011") {
          // A judged verdict ends this head's records.
          if (s.triage.flaky?.[part.id] !== undefined) delete s.triage.flaky[part.id];
          if (s.triage.setup?.[part.id] !== undefined) delete s.triage.setup[part.id];
        } else {
          if (triage.flaky !== undefined) {
            s.triage.flaky = { ...s.triage.flaky, [part.id]: triage.flaky };
          }
          if (triage.setup !== undefined) {
            s.triage.setup = { ...s.triage.setup, [part.id]: triage.setup };
          }
        }
        if (triage.class === "harness")
          deps.recordSwitch(s, qaIssue.id, qaHarness, "failed (triage)");
        if (triage.class === "external") {
          await backOff(s, qaIssue, triage.evidence, triage.permanent === true);
          // At most MAX_EXTERNAL_TRIES external verdicts per head; then the honest stop.
          const previous = s.triage.externalTries?.[part.id];
          const count = previous?.head === o.pr.headRefOid ? previous.count + 1 : 1;
          s.triage.externalTries = {
            ...s.triage.externalTries,
            [part.id]: { head: o.pr.headRefOid, count },
          };
          if (count >= MAX_EXTERNAL_TRIES) {
            delete s.triage.externalTries[part.id];
            o.stop = `QA external ${count} times at ${o.pr.headRefOid.slice(0, 7)}`;
          }
        } else if (s.triage.externalTries?.[part.id] !== undefined) {
          delete s.triage.externalTries[part.id];
        }
      }
      return outcomes;
    },
    async askOwner(qaIssue, parent, outcomes) {
      const stage = qaIssue.id === parent.id;
      for (const o of outcomes) {
        if (o.stop !== undefined) {
          const reason = o.stop;
          await safely(`comment on ${parent.key}`, () =>
            deps.linear.comment(
              parent.id,
              `**harnessd triage**: ${reason} on ${o.part.key}, so this stops here (D-068). ${qaIssue.key} and ${parent.key} are in Needs input.\n\n- Evidence: ${o.triage.evidence}\n`,
            ),
          );
          const why = {
            reason: `${upperFirst(reason)} on ${o.part.key}`,
            next: stage
              ? NEXT_STEP.issueQa(parent.key)
              : NEXT_STEP.external(qaIssue.key, parent.key),
          };
          if (!stage) {
            await safely(`move ${qaIssue.key} to Needs input`, () => toNeedsInput(qaIssue, why));
          }
          await safely(`move ${parent.key} to Needs input`, () =>
            toNeedsInput(parent, { ...why, reason: qaParentReason(qaIssue.key, why.reason) }),
          );
          await safely("send the notice", () =>
            deps.notifier.notify({
              kind: "needs_input",
              issue: parent.url ? { key: parent.key, url: parent.url } : { key: parent.key },
              part: o.part.key,
              prs: [{ number: o.pr.number, url: o.pr.url }],
              headSha: o.pr.headRefOid,
              reason,
            }),
          );
          log(`${parent.key}: ${reason}, Needs input`);
          continue;
        }
        const e = o.triage.escalation;
        if (o.triage.class !== "d011" || e === undefined) continue;
        // The QA issue moves first (review R3): the card becomes answerable only once
        // both issues sit in Needs input, so an answer in that window cannot move QA
        // back to Ready and close the card while this write still owes it Needs input.
        // A failed move leaves no card and escalates nothing; the next tick asks again.
        const answer = {
          reason: `${o.part.key} needs an owner decision (${e.trigger}): ${e.question}`,
          next: stage ? NEXT_STEP.issueQa(parent.key) : NEXT_STEP.answer,
        };
        const qaMoved =
          stage ||
          (await safely(`move ${qaIssue.key} to Needs input`, () => toNeedsInput(qaIssue, answer)));
        if (!qaMoved) continue;
        await deps.escalate(
          parent,
          e.trigger,
          e.question,
          [
            `**harnessd triage**: ${o.part.key} needs an owner decision (D-011, \`${e.trigger}\`).`,
            "",
            `- Question: ${e.question}`,
            `- Options: ${e.options.join("; ")}`,
            `- Recommendation: ${e.recommendation}`,
            `- Evidence: ${o.triage.evidence}`,
            "",
          ].join("\n"),
          { ...answer, reason: qaParentReason(qaIssue.key, answer.reason) },
          // The escalation's question becomes a card in the coordinator chat (MET-315),
          // recorded only after both Linear moves succeeded.
          {
            trigger: e.trigger,
            options: [...e.options],
            recommendation: e.recommendation,
            movedIssueIds: stage ? [] : [parent.id, qaIssue.id],
          },
        );
      }
    },
    async probeIntake(s) {
      const pause = s.triage?.intakePause;
      if (pause === undefined) return false;
      const now = deps.clock.now();
      const last = Date.parse(pause.probedAt ?? pause.at);
      if (now.getTime() - last < INTAKE_PROBE_MS) return false;
      pause.probedAt = now.toISOString();
      const services = probeServices(pause.signatures ?? ["other"]);
      for (const service of services) {
        try {
          await deps.probe(service);
        } catch {
          return false;
        }
      }
      endPause(s, now);
      log(`intake resumed: ${services.join(", ")} answered`);
      return true;
    },
    resumeIntake(s) {
      if (s.triage?.intakePause === undefined) return false;
      endPause(s, deps.clock.now());
      log("intake resumed");
      return true;
    },
    runFailureComment(key, round, triage) {
      const action =
        triage.class === "external"
          ? `Back off and run again later${triage.permanent === true ? "; intake paused until a call succeeds" : ""}; no attempt counted`
          : "Run again on the next harness (D-048); no attempt counted";
      return formatTriageComment(
        triageMessage({
          id: `triage-${key}-run`,
          issue: key,
          part: key,
          round,
          body: { class: triage.class, evidence: triage.evidence, action },
        }),
      );
    },
  };
}
