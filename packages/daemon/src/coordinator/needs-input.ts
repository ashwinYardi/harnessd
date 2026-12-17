// The Needs input record (MET-440): every move to Needs input goes through one recorder. It
// moves the issue, and only when the move lands it writes a one-line reason, a fixed next step
// and the time to loop.json. The app and ctl read the record; the Linear comment and the Slack
// notice keep their own text.

import { maskEnvSecrets } from "../status/status.ts";
import type { LoopState, NeedsInputRecord } from "./state.ts";

/** The longest reason or next step the record keeps (D-081). */
export const NEEDS_INPUT_TEXT_MAX = 300;

/** Why an issue goes to Needs input, and what the owner does next. Both are fixed text. */
export interface NeedsInputWhy {
  reason: string;
  next: string;
}

/**
 * What a loop escalation records: the fixed next step, and a reason when "<Reason>: <summary>"
 * does not read as one.
 */
export interface EscalationRecord {
  next: string;
  reason?: string;
}

/** Moves one issue to Needs input, then records why. Throws when the move fails. */
export type MoveToNeedsInput = (
  target: { id: string; key: string },
  why: NeedsInputWhy,
) => Promise<void>;

/** One line, env secret values masked as check output is, cut to 300 characters (D-081). */
export function needsInputText(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return maskEnvSecrets(text, env).replace(/\s+/g, " ").trim().slice(0, NEEDS_INPUT_TEXT_MAX);
}

/** The text with its first letter in upper case, so a log line reads as a reason. */
export function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The parent's reason when a path also moves its QA sub-issue: the QA key comes first, so the
 * 300-character cut never drops it (MET-440 R3).
 */
export function qaParentReason(qaKey: string, reason: string): string {
  return `QA ${qaKey} needs input: ${reason}`;
}

/** Writes or replaces an issue's record. */
export function recordNeedsInput(
  state: Pick<LoopState, "needsInput">,
  issueId: string,
  why: NeedsInputWhy,
  at: Date,
  env: NodeJS.ProcessEnv = process.env,
): NeedsInputRecord {
  const record = {
    reason: needsInputText(why.reason, env),
    next: needsInputText(why.next, env),
    at: at.toISOString(),
  };
  state.needsInput = { ...state.needsInput, [issueId]: record };
  return record;
}

/**
 * Reconciles the records with a board read (MET-440): drops the record of every issue the read
 * shows outside Needs input. Issues the read does not show keep their record. With `readAt`,
 * a record written after the read keeps its place, so a cached board from before the move never
 * clears it. Returns true when a record was dropped.
 */
export function clearNeedsInput(
  state: Pick<LoopState, "needsInput">,
  seen: Iterable<{ id: string; state: string }>,
  readAt?: string,
): boolean {
  const records = state.needsInput;
  if (records === undefined) return false;
  const readTime = readAt === undefined ? undefined : Date.parse(readAt);
  let changed = false;
  for (const issue of seen) {
    const record = records[issue.id];
    if (record === undefined) continue;
    if (issue.state.toLowerCase() === "needs input") continue;
    if (readTime !== undefined && Date.parse(record.at) > readTime) continue;
    delete records[issue.id];
    changed = true;
  }
  if (Object.keys(records).length === 0) delete state.needsInput;
  return changed;
}

/**
 * The recorder. `state` is read at call time; when it gives no state the move still happens
 * and nothing is recorded. A failed move throws and records nothing.
 */
export function needsInputRecorder(deps: {
  moveTo(id: string, state: "Needs input"): Promise<unknown>;
  state: () => Pick<LoopState, "needsInput"> | undefined;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}): MoveToNeedsInput {
  return async (target, why) => {
    await deps.moveTo(target.id, "Needs input");
    const state = deps.state();
    if (state === undefined) return;
    recordNeedsInput(state, target.id, why, (deps.now ?? (() => new Date()))(), deps.env);
  };
}

/** The fixed next steps, so each path names the same owner action (MET-440). */
export const NEXT_STEP = {
  /**
   * A child of a split parent waits while the parent is in Needs input (review-round.ts and
   * the loop's dispatch skip it), so the step names both issues and both states (MET-440 R1).
   */
  reviewRetry: (partKey: string, parentKey: string) =>
    `Move ${partKey} to In Review and ${parentKey} to In Progress to retry.`,
  qa: (qaKey: string, parentKey: string) =>
    `Fix or answer, then move ${qaKey} to Ready and ${parentKey} to In Progress.`,
  /** A QA stop on an issue built on itself (D-110). */
  issueQa: (key: string) =>
    `Fix or answer, then move ${key} to In Review to run QA again, or to Ready to build again.`,
  plan: "Edit the ticket's Done when or brief, then move it to Ready.",
  roleLabel: (key: string) => `Fix the role label on ${key} and move it to Ready`,
  answer: "Answer the question in the chat, then move it to Ready.",
  tokenBudget: "Move it to Ready to continue with a fresh count.",
  readComment: "Read the comment, then move it to Ready.",
  mergeGate: (prOrKey: string) => `Fix ${prOrKey} so it can merge, then move it to Ready.`,
  pr: (pr: string) => `Merge or close ${pr}, then move it to Ready.`,
  external: (qaKey: string, parentKey: string) =>
    `Check the outside service, then move ${qaKey} to Ready and ${parentKey} to In Progress.`,
  selfUpdate: "Fix the self-update in the comment, then run harnessd resume.",
} as const;
