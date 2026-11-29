// Typed messages between the agents and the coordinator (D-065). See docs/PROTOCOL.md.

import { type EscalationTrigger, isEscalationTrigger } from "./coordinator.ts";
import { isRecord } from "./record.ts";

export const MESSAGE_TYPES = [
  "task",
  "report",
  "ask",
  "answer",
  "review",
  "verdict",
  "fix",
  "triage",
  "notice",
  "escalate",
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export const PROTOCOL_ROLES = ["coordinator", "builder", "reviewer", "qa", "owner"] as const;
export type ProtocolRole = (typeof PROTOCOL_ROLES)[number];

export const REPORT_STATUSES = ["done", "blocked", "failed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const ANSWER_SOURCES = ["docs", "decision", "memory", "user"] as const;
export type AnswerSource = (typeof ANSWER_SOURCES)[number];

export const TRIAGE_CLASSES = ["code", "setup", "flaky", "harness", "external", "d011"] as const;
export type TriageClass = (typeof TRIAGE_CLASSES)[number];

/** One failing check (MET-202). The same shape in `review`, `verdict` and `fix`. */
export interface ProtocolCase {
  id: string;
  item: string;
  repro: string;
  expected: string;
  actual: string;
}

export interface CheckResult {
  command: string;
  result: "pass" | "fail";
  detail?: string;
}

export interface TaskBody {
  brief: string;
  done_when: string[];
  verify: string[];
  files: string[];
  budget: { tokens?: number; minutes?: number };
}
export interface ReportBody {
  status: ReportStatus;
  pr: string | null;
  checks: CheckResult[];
  evidence: { item: string; evidence: string }[];
}
export interface AskBody {
  question: string;
  blocks: string;
  options: string[];
  pick: string;
}
export interface AnswerBody {
  answer: string;
  basis: string;
  source: AnswerSource;
}
export interface ReviewBody {
  result: "pass" | "cases";
  /** Cases that must be fixed. Empty when the result is `pass`. */
  blocking: ProtocolCase[];
  non_blocking: ProtocolCase[];
}
export interface VerdictBody {
  result: "pass" | "cases";
  cases: ProtocolCase[];
}
export interface FixBody {
  cases: ProtocolCase[];
}
export interface TriageBody {
  class: TriageClass;
  evidence: string;
  action: string;
}
export interface NoticeBody {
  stopped: string;
  why: string;
  next_step: string;
}
export interface EscalateBody {
  trigger: EscalationTrigger;
  question: string;
  options: string[];
  recommendation: string;
  waits: string;
}

export interface BodyByType {
  task: TaskBody;
  report: ReportBody;
  ask: AskBody;
  answer: AnswerBody;
  review: ReviewBody;
  verdict: VerdictBody;
  fix: FixBody;
  triage: TriageBody;
  notice: NoticeBody;
  escalate: EscalateBody;
}

export interface Envelope<T extends MessageType = MessageType> {
  id: string;
  type: T;
  from: ProtocolRole;
  to: ProtocolRole;
  issue: string;
  /** The sub-issue the message is about, or null for the parent. */
  part: string | null;
  /** Fix or review round, starting at 0. */
  round: number;
  /** The id of the message this one answers, or null. */
  reply_to: string | null;
  body: BodyByType[T];
}

export type ProtocolMessage = { [T in MessageType]: Envelope<T> }[MessageType];

const AGENTS: readonly ProtocolRole[] = ["builder", "reviewer", "qa"];

/** Who may send a type, and who may receive it. One side is always the coordinator. */
export const MESSAGE_ROUTES: Record<
  MessageType,
  { from: readonly ProtocolRole[]; to: readonly ProtocolRole[] }
> = {
  task: { from: ["coordinator"], to: AGENTS },
  report: { from: ["builder"], to: ["coordinator"] },
  ask: { from: AGENTS, to: ["coordinator"] },
  answer: { from: ["coordinator"], to: AGENTS },
  review: { from: ["reviewer"], to: ["coordinator"] },
  verdict: { from: ["qa"], to: ["coordinator"] },
  fix: { from: ["coordinator"], to: ["builder"] },
  triage: { from: ["coordinator"], to: ["coordinator"] },
  notice: { from: ["coordinator"], to: ["owner"] },
  escalate: { from: ["coordinator"], to: ["owner"] },
};

export type ValidationResult =
  | { ok: true; message: ProtocolMessage }
  | { ok: false; errors: string[] };

type Errors = string[];

function str(o: Record<string, unknown>, key: string, path: string, errors: Errors): void {
  if (typeof o[key] !== "string" || o[key] === "")
    errors.push(`${path}${key} must be a non-empty string`);
}

function strList(o: Record<string, unknown>, key: string, path: string, errors: Errors): void {
  const v = o[key];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    errors.push(`${path}${key} must be a list of strings`);
  }
}

function oneOf(
  o: Record<string, unknown>,
  key: string,
  allowed: readonly string[],
  path: string,
  errors: Errors,
): void {
  const v = o[key];
  if (typeof v !== "string" || !allowed.includes(v)) {
    errors.push(`${path}${key} must be one of ${allowed.join(", ")}`);
  }
}

function caseList(value: unknown, path: string, errors: Errors): value is ProtocolCase[] {
  if (!Array.isArray(value)) {
    errors.push(`${path} must be a list of cases`);
    return false;
  }
  let ok = true;
  value.forEach((c, i) => {
    const p = `${path}[${i}].`;
    if (!isRecord(c)) {
      errors.push(`${path}[${i}] must be an object`);
      ok = false;
      return;
    }
    const before = errors.length;
    for (const k of ["id", "item", "repro", "expected", "actual"]) str(c, k, p, errors);
    if (errors.length > before) ok = false;
  });
  return ok;
}

const BODY_CHECKS: { [T in MessageType]: (b: Record<string, unknown>, errors: Errors) => void } = {
  task(b, e) {
    str(b, "brief", "body.", e);
    strList(b, "done_when", "body.", e);
    strList(b, "verify", "body.", e);
    strList(b, "files", "body.", e);
    if (!isRecord(b.budget)) e.push("body.budget must be an object");
    else {
      for (const k of ["tokens", "minutes"]) {
        const v = b.budget[k];
        if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v <= 0)) {
          e.push(`body.budget.${k} must be a positive number`);
        }
      }
    }
  },
  report(b, e) {
    oneOf(b, "status", REPORT_STATUSES, "body.", e);
    if (b.pr !== null && typeof b.pr !== "string") e.push("body.pr must be a string or null");
    if (!Array.isArray(b.checks)) e.push("body.checks must be a list");
    else {
      b.checks.forEach((c, i) => {
        if (!isRecord(c)) {
          e.push(`body.checks[${i}] must be an object`);
          return;
        }
        str(c, "command", `body.checks[${i}].`, e);
        oneOf(c, "result", ["pass", "fail"], `body.checks[${i}].`, e);
      });
    }
    if (!Array.isArray(b.evidence)) e.push("body.evidence must be a list");
    else {
      b.evidence.forEach((c, i) => {
        if (!isRecord(c)) {
          e.push(`body.evidence[${i}] must be an object`);
          return;
        }
        str(c, "item", `body.evidence[${i}].`, e);
        str(c, "evidence", `body.evidence[${i}].`, e);
      });
    }
  },
  ask(b, e) {
    str(b, "question", "body.", e);
    str(b, "blocks", "body.", e);
    strList(b, "options", "body.", e);
    str(b, "pick", "body.", e);
  },
  answer(b, e) {
    str(b, "answer", "body.", e);
    str(b, "basis", "body.", e);
    oneOf(b, "source", ANSWER_SOURCES, "body.", e);
  },
  review(b, e) {
    oneOf(b, "result", ["pass", "cases"], "body.", e);
    const okBlocking = caseList(b.blocking, "body.blocking", e);
    caseList(b.non_blocking, "body.non_blocking", e);
    if (okBlocking) {
      const n = (b.blocking as unknown[]).length;
      if (b.result === "pass" && n > 0)
        e.push("body.blocking must be empty when the result is pass");
      if (b.result === "cases" && n === 0)
        e.push("body.blocking must not be empty when the result is cases");
    }
  },
  verdict(b, e) {
    oneOf(b, "result", ["pass", "cases"], "body.", e);
    if (caseList(b.cases, "body.cases", e)) {
      const n = (b.cases as unknown[]).length;
      if (b.result === "pass" && n > 0) e.push("body.cases must be empty when the result is pass");
      if (b.result === "cases" && n === 0)
        e.push("body.cases must not be empty when the result is cases");
    }
  },
  fix(b, e) {
    if (caseList(b.cases, "body.cases", e) && (b.cases as unknown[]).length === 0) {
      e.push("body.cases must not be empty");
    }
  },
  triage(b, e) {
    oneOf(b, "class", TRIAGE_CLASSES, "body.", e);
    str(b, "evidence", "body.", e);
    str(b, "action", "body.", e);
  },
  notice(b, e) {
    str(b, "stopped", "body.", e);
    str(b, "why", "body.", e);
    str(b, "next_step", "body.", e);
  },
  escalate(b, e) {
    if (typeof b.trigger !== "string" || !isEscalationTrigger(b.trigger)) {
      e.push("body.trigger must be a D-011 trigger");
    }
    str(b, "question", "body.", e);
    strList(b, "options", "body.", e);
    str(b, "recommendation", "body.", e);
    str(b, "waits", "body.", e);
  },
};

/** Check an unknown value against the envelope, the route of its type and its body (rules 1 and 3). */
export function validateMessage(value: unknown): ValidationResult {
  if (!isRecord(value)) return { ok: false, errors: ["message must be an object"] };
  const errors: Errors = [];
  str(value, "id", "", errors);
  str(value, "issue", "", errors);
  if (value.part !== null && typeof value.part !== "string")
    errors.push("part must be a string or null");
  if (value.reply_to !== null && typeof value.reply_to !== "string") {
    errors.push("reply_to must be a string or null");
  }
  if (!Number.isInteger(value.round) || (value.round as number) < 0) {
    errors.push("round must be a whole number of 0 or more");
  }
  const type = value.type;
  const knownType = typeof type === "string" && (MESSAGE_TYPES as readonly string[]).includes(type);
  if (!knownType) errors.push(`type must be one of ${MESSAGE_TYPES.join(", ")}`);
  oneOf(value, "from", PROTOCOL_ROLES, "", errors);
  oneOf(value, "to", PROTOCOL_ROLES, "", errors);
  if (value.from !== "coordinator" && value.to !== "coordinator") {
    errors.push("one of from and to must be coordinator");
  }
  if (knownType) {
    const route = MESSAGE_ROUTES[type as MessageType];
    if (!route.from.includes(value.from as ProtocolRole)) {
      errors.push(`${type} must come from ${route.from.join(" or ")}`);
    }
    if (!route.to.includes(value.to as ProtocolRole)) {
      errors.push(`${type} must go to ${route.to.join(" or ")}`);
    }
    if (!isRecord(value.body)) errors.push("body must be an object");
    else BODY_CHECKS[type as MessageType](value.body, errors);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, message: value as unknown as ProtocolMessage };
}
