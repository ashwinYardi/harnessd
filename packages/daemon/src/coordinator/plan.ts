// The split plan: which backend and frontend parts an issue needs (SPEC "The team", D-014).
// See docs/LOOP.md.
import {
  type AgentLevel,
  BACKEND_ROLE_AREAS,
  type Call,
  ESCALATION_TRIGGERS,
  FRONTEND_ROLE_AREAS,
  type HarnessAdapter,
  type Issue,
  isRecord,
  listRoleNames,
  owningRoleForPart,
  type ResolvedAgentConfig,
  type Role,
  type RoleMap,
  type RoleName,
  resolveRoles,
  roleHasUiArea,
  type Size,
  type Task,
  type TokenUsage,
} from "@harnessd/shared";
import type { ProjectRepo } from "../project/loops.ts";
import { COORDINATOR_MAX_TURNS } from "./dispatch.ts";
import { coordinatorTask, extractJson, type RunReply, runForReply } from "./grill.ts";
import { type OwnerGate, parseOwnerGate } from "./owner-gate.ts";
import { decisionIndex, type GrillContext, inlineDecisionRecords } from "./prompt.ts";
import { loadRepoTools, type RepoTools, unknownRunners } from "./repo-tools.ts";
import { isNoCodePart, readRoleLabel } from "./scope-labels.ts";

/** The preset roles used when a caller passes no merged roles. */
const DEFAULT_ROLES: RoleMap = resolveRoles();

function rolesOf(roles?: RoleMap): RoleMap {
  return roles ?? DEFAULT_ROLES;
}

function roleOf(name: RoleName, roles?: RoleMap): Role | undefined {
  return roles?.[name] ?? DEFAULT_ROLES[name];
}

/** The builder-kind roles a part may name, in role order. */
function builderRoles(roles?: RoleMap): Role[] {
  const map = rolesOf(roles);
  return listRoleNames(map)
    .map((name) => map[name])
    .filter((role): role is Role => role !== undefined && role.kind === "builder");
}

function expectedRoleText(names: readonly string[]): string {
  if (names.length === 0) return "a builder role";
  if (names.length === 1) return names[0] as string;
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

function joinOr(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

function joinAnd(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function sameAreas(areas: readonly string[], expected: readonly string[]): boolean {
  return areas.length === expected.length && areas.every((area, i) => area === expected[i]);
}

/** A role's description for the plan prompt: preset prose, or its configured file areas. */
function roleDescription(role: Role): string {
  if (sameAreas(role.areas, BACKEND_ROLE_AREAS)) {
    return "daemon, CLI, adapters, integrations, shared types, docs";
  }
  if (sameAreas(role.areas, FRONTEND_ROLE_AREAS)) return "the UI in packages/ui/";
  return role.areas.length > 0 ? `areas: ${role.areas.join(", ")}` : "no file areas";
}

function roleChoice(role: Role): string {
  return `"${role.name}" (${roleDescription(role)})`;
}

function roleTitle(role: Role): string {
  return `${role.name.charAt(0).toUpperCase()}${role.name.slice(1)}`;
}

/**
 * The QA scope of a part (D-053, D-084): `none` runs no QA, `verify` runs the part's Verify
 * commands, `repo` runs the QA agent with its repo's live app, and `project` runs it with the
 * part's repo app plus every other Project repo app (D-097).
 */
export const PART_QA = ["none", "verify", "repo", "project"] as const;
export type PartQa = (typeof PART_QA)[number];

/** Whether a reviewer judges the part's PR (D-060, D-084). */
export const PART_REVIEW = ["yes", "no"] as const;
export type PartReview = (typeof PART_REVIEW)[number];

/** The level a part plans as (D-101, MET-1073). Missing means senior. */
export const PART_LEVELS = ["junior", "senior"] as const;
export type PartLevel = (typeof PART_LEVELS)[number];

/** One agent as the `no_agent` plan rule reads it (D-101). */
export interface PlanAgent {
  role: RoleName;
  /** Missing means senior, like a merged config agent (D-101). */
  level?: AgentLevel;
}

/** One Project repo as the plan's QA rule reads it (D-091, D-097). */
export interface PlanProjectRepo {
  /** The repo folder's base name, the name the plan uses. */
  name: string;
  /** The repo layer's `[qa]` table; `kind` makes it a live app. */
  qa?: { kind?: string };
}

/** The Project repos a plan's QA rule sees (D-091, D-097). */
export interface PlanProject {
  repos: readonly PlanProjectRepo[];
}

/**
 * True when the Project can run a `project` QA round (D-084, D-097): it lists at least two
 * repos and at least two of them have a `[qa]` kind. A missing Project is refused, so an
 * unknown repo list can never allow `project`.
 */
export function projectQaAllowed(project: PlanProject | undefined): boolean {
  if (project === undefined) return false;
  if (project.repos.length < 2) return false;
  return project.repos.filter((repo) => (repo.qa?.kind ?? "").trim() !== "").length >= 2;
}

/** The names D-053 gave the QA mark; a plan reply or an old body may still use them. */
const QA_ALIASES: Record<string, PartQa> = { tests: "verify", agent: "repo" };

const SIZES: readonly Size[] = ["S", "M", "L"];

/**
 * At most this many parts per issue; more means the issue itself is wrong. A part has no
 * Done-when or file cap: the coordinator decides the split, and size M bounds a part (D-071).
 * Part 1 builds on the issue; the others become sibling issues (D-110).
 */
export const MAX_PLAN_PARTS = 6;

/** The plan rules a rejection names (MET-253). */
export const PLAN_RULES = [
  "shape",
  "empty_field",
  "area_role",
  "no_agent",
  "daemon_verify",
  "part_order",
  "docs_only_part",
  "done_when_range",
  "uncovered_item",
  "qa_mode",
  "qa_project",
  "review_mode",
  "unknown_runner",
  "brief_pointer",
] as const;
export type PlanRule = (typeof PLAN_RULES)[number];

/** One plan-check error: the rule it broke and the text the retry prompt shows. */
export interface PlanCheckError {
  rule: PlanRule;
  text: string;
  /** The text, so code that joins the errors reads as it did before the rule ids (MET-253). */
  toString(): string;
}

/** The decision record each rule cites in an escalation (MET-253). */
export const PLAN_RULE_DECISIONS: Record<PlanRule, string> = {
  shape: "D-049",
  empty_field: "D-049",
  area_role: "D-101",
  no_agent: "D-101",
  daemon_verify: "D-071",
  part_order: "D-049",
  docs_only_part: "D-049",
  done_when_range: "D-049",
  uncovered_item: "D-049",
  qa_mode: "D-053",
  qa_project: "D-084",
  review_mode: "D-084",
  unknown_runner: "D-049",
  brief_pointer: "D-049",
};

/** The coordinator's fixed fix line per rule (MET-253). */
export const PLAN_RULE_FIXES: Record<PlanRule, string> = {
  shape: "reply with strict JSON in the plan shape",
  empty_field:
    "fill every brief field: goal, files, signatures, steps, tests, verify, outOfScope and doNotTouch, and give the part a parent Done-when number when the parent has items",
  area_role: "set each part's role to the role that owns most of its files",
  no_agent: "add an agent for the part's role and level, or plan the part on a role that has one",
  daemon_verify:
    "a UI part that changes the daemon adds a Verify command that runs the daemon tests",
  part_order: "plan the backend part before the frontend part",
  docs_only_part: "keep a docs-only ticket as one part",
  done_when_range: "use Done-when numbers from the parent list",
  uncovered_item: "cover every parent Done-when item in a part",
  qa_mode: "set qa to repo",
  qa_project: "set qa to repo",
  review_mode: "review is yes for code and for a protected path",
  unknown_runner:
    "take each Verify command from the repo's package.json scripts, and use the test runner it names",
  brief_pointer: "copy the required text into Goal and Steps; put a link only in Spec links",
};

/**
 * Verbs and phrases that send the reader somewhere else for the text. Case is ignored. Kept
 * narrow on purpose: a missed pointer is cheap, a false positive sends a parent to Needs input.
 */
const POINTER_VERB = "(?:see|per|read|according to|(?:as\\s+)?(?:described|stated|noted)\\s+in)";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Phrases that send the builder to a tracker comment or another issue for required text
 * (MET-289). A builder reads only its brief, so the text must be copied in. Each pattern is a
 * pointer verb, then a tracker reference:
 * - "the comment above/below", "<TEAM-n>'s comment" or "the owner's comment", each at the end
 *   of its clause, so "the reviewer's comment format" is no pointer;
 * - "the comment on <TEAM-n>";
 * - the issue "<TEAM-n>" itself.
 * Only the parent's own team key counts, so D-049, ISO-8601 or UTF-8 is no pointer. A task
 * about a comment ("add a Linear comment", "update the comment above loadState") is none.
 */
function briefPointers(teamKey: string): RegExp[] {
  const key = `${escapeRegex(teamKey)}-\\d+\\b`;
  // The key keeps its case; everything else ignores case.
  const ci = (pattern: string): string =>
    pattern.replace(/\\.|[a-z]/g, (c) => (c.length > 1 ? c : `[${c}${c.toUpperCase()}]`));
  const verb = `\\b${ci(POINTER_VERB)}\\s+`;
  const comment = ci("comments?");
  const the = `(?:${ci("the")}\\s+)?`;
  // The reference ends its clause: "see the comment above." or "... above for the shape".
  const clauseEnd = `(?=\\s*(?:$|[.,;:!?)]|\\s${ci("for")}\\b))`;
  return [
    new RegExp(`${verb}${ci("the")}\\s+${comment}\\s+${ci("(?:above|below)")}${clauseEnd}`),
    new RegExp(`${verb}${the}${comment}\\s+${ci("on")}\\s+${the}(?:${ci("issue")}\\s+)?${key}`),
    new RegExp(`${verb}${key}'s\\s+${comment}${clauseEnd}`),
    new RegExp(
      `${verb}${ci("the")}\\s+${ci("(?:owner|coordinator|human|reviewer|parent)")}'s\\s+${comment}${clauseEnd}`,
    ),
    new RegExp(`${verb}${the}(?:${ci("issue")}\\s+|${ci("ticket")}\\s+)?${key}`),
  ];
}

/** The first phrase in the text that points away from the brief, if any (MET-289). */
export function briefPointer(text: string, teamKey: string): string | undefined {
  for (const pattern of briefPointers(teamKey)) {
    const match = pattern.exec(text);
    if (match !== null) return match[0];
  }
  return undefined;
}

/** Paths of the frontend area: the whole UI package (MET-161, D-071). */
export const FRONTEND_AREA_PREFIX = "packages/ui/";

/** Paths of the backend area: daemon, shared types and CLI (MET-161). */
export const BACKEND_AREA_PREFIXES = [
  "packages/daemon/",
  "packages/shared/",
  "packages/cli/",
] as const;

/** Paths of the daemon; a UI part that changes one runs the daemon tests (D-071). */
export const DAEMON_AREA_PREFIX = "packages/daemon/";

/** A whole-repo test run: `pnpm test`, `pnpm -r test` or `pnpm turbo test` (D-071). */
const WHOLE_REPO_TEST = /^pnpm\s+(?:-r\s+|turbo\s+)?(?:run\s+)?test(?:\s|$)/;

/**
 * True when a Verify command runs the daemon tests: it says `test` and names the daemon
 * package or path, or it runs the whole repo's tests (D-071). A grep is not a test.
 */
export function runsDaemonTests(run: string): boolean {
  const command = run.trim();
  if (WHOLE_REPO_TEST.test(command)) return true;
  return /\btest\b/.test(command) && /@harnessd\/daemon|packages\/daemon/.test(command);
}

/** The area a repo path belongs to. Docs may sit in a part of either area (MET-161). */
export type FileArea = "frontend" | "backend" | "docs" | "other";

/** A repo-relative path: trimmed, with a leading `./` or `/` removed. One normalizer (D-096). */
export function repoPath(file: string): string {
  return file.trim().replace(/^(?:\.\/|\/)+/, "");
}

/** A path's area, from its prefix. A `.md` file or a `docs/` path is docs (MET-161). */
export function fileArea(file: string): FileArea {
  const path = repoPath(file);
  if (path.endsWith(".md") || path.startsWith("docs/")) return "docs";
  if (path.startsWith(FRONTEND_AREA_PREFIX)) return "frontend";
  if (BACKEND_AREA_PREFIXES.some((prefix) => path.startsWith(prefix))) return "backend";
  return "other";
}

/** One command a part runs to prove it works, and what the output must show. */
export interface PlanVerify {
  run: string;
  expect: string;
}

/** A decision record a part depends on, named in its brief (D-044). */
export interface PlanDecision {
  /** `D-NNN`, a file in `docs/decisions/`. */
  id: string;
  /** One sentence on why it applies to this part. */
  line: string;
}

/** The fixed brief of one part (MET-160). */
export interface PlanPart {
  role: RoleName;
  title: string;
  /** S or M. L is parsed so the loop can refuse it (D-014). */
  size: Size;
  /** The builder level; absent means senior (D-101, MET-1073). */
  level?: AgentLevel;
  /** One sentence on what the part achieves. */
  goal: string;
  /** 1-based numbers into the parent's parsed Done-when list. */
  doneWhen: number[];
  /** Repo-relative paths the part changes. */
  files: string[];
  /** The Project repo this part runs in (MET-454, D-097); missing means the working repo. */
  repo?: string;
  /** Ordered steps, one action each. */
  steps: string[];
  /** The commands that prove the part, and what each must show. */
  verify: PlanVerify[];
  /** The QA scope; absent means repo (D-053, D-084). */
  qa?: PartQa;
  /** Whether a reviewer judges the part; absent means yes (D-084). */
  review?: PartReview;
  /** One line that explains the review and QA choices (D-084). Blank fails the plan check. */
  scopeReason?: string;
  ownerGate?: OwnerGate;
  /** What this part leaves to another part or to a later ticket. */
  outOfScope: string;
  /** Every exported function, type and constant the part adds or changes, with its full signature (D-109). */
  signatures?: string[];
  /** Each test to write first: file, test name and the cases (D-109). */
  tests?: string[];
  /** Files, functions and behaviour the builder must not change (D-109). */
  doNotTouch?: string[];
  /** The records this part reads; the builder reads only these and its brief (D-044). */
  decisions?: PlanDecision[];
  /** Grill call numbers (1-based) or question texts that apply to this part (D-044). */
  calls?: (number | string)[];
}

export interface SplitPlan {
  parts: PlanPart[];
  /**
   * `bad` when both plan runs were unusable: there are no parts and the parent needs a
   * human (MET-160). `limited` when the harness hit a usage limit: there are no parts and
   * the issue is not split (MET-70). `harness` when the harness run itself failed: the next
   * tick uses the next harness (D-048).
   */
  source: "model" | "limited" | "harness" | "bad";
  /** Why the issue is one part or why it splits. Every model plan has one (MET-160). */
  reason?: string;
  /** The errors of the last rejected plan, joined on one line. */
  error?: string;
  /** Every error that rejected the second plan, one per entry (MET-160). */
  errors?: string[];
  /** The same errors with the plan rule each broke (MET-253). */
  checks?: PlanCheckError[];
  /** Why the next plan run must use the next harness (D-048). */
  switchReason?: string;
  /** Tokens the plan runs used (D-040, D-043). */
  tokens?: TokenUsage;
  /** Turns the plan runs took, when the harness reports them. */
  turns?: number;
  /** True when every plan reply had unknown usage, so `tokens` counts nothing (MET-188). */
  usageUnknown?: true;
}

export type ParsedPlanReply =
  | { ok: true; parts: PlanPart[]; reason: string }
  | { ok: false; error: string; rule: "shape" };

/** A reply that is not a plan: the only rule a parse error breaks is the shape (MET-253). */
function shapeError(error: string): { ok: false; error: string; rule: "shape" } {
  return { ok: false, error, rule: "shape" };
}

/** The JSON shape the coordinator must reply with, for the configured builder roles. */
export function planReplyShape(builders: readonly Role[]): string {
  const roles =
    builders.length === 0 ? '"builder"' : builders.map((role) => `"${role.name}"`).join(" | ");
  return `{
  "parts": [{
    "role": ${roles},
    "title": "string",
    "size": "S" | "M",
    "level": "junior" | "senior",
    "goal": "one sentence",
    "doneWhen": [1, 2],
    "files": ["repo/relative/path.ts"],
    "repo": "a repo name from the Project repos list",
    "signatures": ["export function name(arg: Type): Result in path/file.ts"],
    "steps": ["one action"],
    "tests": ["path/file.test.ts: test name: inputs → expected value or error"],
    "verify": [{ "run": "command", "expect": "what its output must show" }],
    "qa": "none" | "verify" | "repo" | "project",
    "review": "yes" | "no",
    "scopeReason": "one line that explains the review and QA choices",
    "ownerGate": { "question": "string", "trigger": "${ESCALATION_TRIGGERS.join(" | ")}", "options": ["string"], "recommendation": "string" },
    "outOfScope": "what this part leaves to another part",
    "doNotTouch": ["a file, function or behaviour to leave unchanged"],
    "decisions": [{ "id": "D-NNN", "line": "why it applies to this part" }],
    "calls": [1, "a grill question this part follows"]
  }],
  "reason": "why the issue stayed one part, or why it split"
}`;
}

/** A decision id: D- and three digits, as in a `docs/decisions/` file name. */
export const DECISION_ID = /^D-\d{3}$/;

/** Ids of the records that exist, from the grill context. */
export function knownDecisionIds(context: GrillContext): Set<string> {
  const ids = new Set<string>();
  for (const decision of context.decisions) {
    const match = /^(D-\d{3})(?:-|$)/.exec(decision.name);
    if (match?.[1]) ids.add(match[1]);
  }
  return ids;
}

const PART_KEYS = [
  "role",
  "title",
  "size",
  "level",
  "goal",
  "doneWhen",
  "files",
  "repo",
  "steps",
  "verify",
  "qa",
  "review",
  "scopeReason",
  "ownerGate",
  "outOfScope",
  "signatures",
  "tests",
  "doNotTouch",
  "decisions",
  "calls",
] as const;

export interface ParsePlanOptions {
  /**
   * The ids that have a record file. A well-formed id outside this set is dropped
   * with one log line (D-044). When absent, every well-formed id is kept.
   */
  knownIds?: ReadonlySet<string>;
  /** Receives one line per dropped decision id. */
  log?: (line: string) => void;
  /** The merged roles; unset means the five presets. */
  roles?: RoleMap;
}

/**
 * Strictly validates a plan reply: known keys only, every brief field, 1 to 6 parts and a
 * reason. It checks the shape only; {@link checkPlan} checks the content and the caps. A
 * failure names the `shape` rule (MET-253).
 */
export function parsePlanReply(text: string, options: ParsePlanOptions = {}): ParsedPlanReply {
  let value: unknown;
  try {
    value = JSON.parse(extractJson(text));
  } catch (error) {
    return shapeError(`not JSON: ${(error as Error).message}`);
  }
  if (!isRecord(value)) return shapeError("expected a JSON object");
  for (const key of Object.keys(value)) {
    if (key !== "parts" && key !== "reason") return shapeError(`unknown key "${key}"`);
  }
  if (!Array.isArray(value.parts)) return shapeError("parts: expected an array");
  if (value.parts.length === 0) return shapeError("parts: expected at least one part");
  if (value.parts.length > MAX_PLAN_PARTS) {
    return shapeError(`parts: expected at most ${MAX_PLAN_PARTS} parts`);
  }
  // Every plan says why the issue is one part or why it splits (MET-160).
  if (typeof value.reason !== "string" || value.reason.trim() === "") {
    return shapeError(
      "reason: expected a non-empty string that says why the issue is one part or splits",
    );
  }
  const reason = value.reason.trim();
  const parts: PlanPart[] = [];
  for (const [i, raw] of value.parts.entries()) {
    const path = `parts[${i}]`;
    if (!isRecord(raw)) return shapeError(`${path}: expected an object`);
    for (const key of Object.keys(raw)) {
      if (!(PART_KEYS as readonly string[]).includes(key)) {
        return shapeError(`${path}: unknown key "${key}"`);
      }
    }
    for (const key of ["role", "title", "size", "goal", "outOfScope"] as const) {
      const v = raw[key];
      if (typeof v !== "string" || v.trim() === "") {
        return shapeError(`${path}.${key}: expected a non-empty string`);
      }
    }
    const role = (raw.role as string).trim();
    const builders = builderRoles(options.roles).map((entry) => entry.name);
    if (!builders.includes(role)) {
      return shapeError(`${path}.role: expected ${expectedRoleText(builders)}, got "${role}"`);
    }
    const size = (raw.size as string).trim().toUpperCase();
    if (!(SIZES as readonly string[]).includes(size)) {
      return shapeError(`${path}.size: expected S or M, got "${raw.size as string}"`);
    }
    const doneWhen = parseDoneWhen(raw.doneWhen, `${path}.doneWhen`);
    if ("error" in doneWhen) return shapeError(doneWhen.error);
    const files = parseStringArray(raw.files, `${path}.files`);
    if ("error" in files) return shapeError(files.error);
    if (raw.repo !== undefined && (typeof raw.repo !== "string" || raw.repo.trim() === "")) {
      return shapeError(`${path}.repo: expected a repo name from the Project repos list`);
    }
    const signsRaw = raw.signatures;
    const signatures =
      signsRaw === undefined ? undefined : parseStringArray(signsRaw, `${path}.signatures`);
    if (signatures !== undefined && "error" in signatures) return shapeError(signatures.error);
    const steps = parseStringArray(raw.steps, `${path}.steps`);
    if ("error" in steps) return shapeError(steps.error);
    const testsRaw = raw.tests;
    const tests = testsRaw === undefined ? undefined : parseStringArray(testsRaw, `${path}.tests`);
    if (tests !== undefined && "error" in tests) return shapeError(tests.error);
    const verify = parseVerify(raw.verify, `${path}.verify`);
    if ("error" in verify) return shapeError(verify.error);
    const qa = parsePartQa(raw.qa, `${path}.qa`);
    if ("error" in qa) return shapeError(qa.error);
    const review = parsePartReview(raw.review, `${path}.review`);
    if ("error" in review) return shapeError(review.error);
    const level = parsePartLevel(raw.level, `${path}.level`);
    if ("error" in level) return shapeError(level.error);
    if (raw.scopeReason !== undefined && typeof raw.scopeReason !== "string") {
      return shapeError(`${path}.scopeReason: expected a string`);
    }
    const decisions = parseDecisions(raw.decisions, `${path}.decisions`, options);
    if ("error" in decisions) return shapeError(decisions.error);
    const doNotTouchRaw = raw.doNotTouch;
    const doNotTouch =
      doNotTouchRaw === undefined
        ? undefined
        : parseStringArray(doNotTouchRaw, `${path}.doNotTouch`);
    if (doNotTouch !== undefined && "error" in doNotTouch) return shapeError(doNotTouch.error);
    const calls = parsePartCalls(raw.calls, `${path}.calls`);
    if ("error" in calls) return shapeError(calls.error);
    const part: PlanPart = {
      role,
      title: (raw.title as string).trim(),
      size: size as Size,
      goal: (raw.goal as string).trim(),
      doneWhen: doneWhen.value,
      files: files.value,
      steps: steps.value,
      verify: verify.value,
      outOfScope: (raw.outOfScope as string).trim(),
      qa: qa.value,
      review: review.value,
      scopeReason: typeof raw.scopeReason === "string" ? oneLineText(raw.scopeReason) : "",
    };
    if (typeof raw.repo === "string") part.repo = raw.repo.trim();
    if (signatures !== undefined && !("error" in signatures)) part.signatures = signatures.value;
    if (tests !== undefined && !("error" in tests)) part.tests = tests.value;
    if (doNotTouch !== undefined && !("error" in doNotTouch)) {
      part.doNotTouch = doNotTouch.value;
    }
    if (level.value !== undefined) part.level = level.value;
    if (decisions.value.length > 0) part.decisions = decisions.value;
    if (calls.value.length > 0) part.calls = calls.value;
    if (raw.ownerGate !== undefined) {
      const gate = parseOwnerGate(raw.ownerGate);
      if (gate === undefined)
        return shapeError(
          `${path}.ownerGate: expected a question, valid trigger and non-empty optional options and recommendation`,
        );
      part.ownerGate = gate;
    }
    parts.push(part);
  }
  return { ok: true, parts, reason };
}

/** A part's `doneWhen`: 1-based numbers into the parent's list. */
function parseDoneWhen(raw: unknown, path: string): { value: number[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: `${path}: expected an array` };
  const value: number[] = [];
  for (const [i, entry] of raw.entries()) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) {
      return { error: `${path}[${i}]: expected a positive Done-when number` };
    }
    value.push(entry);
  }
  return { value };
}

/** A list of strings: files or steps. A blank entry is caught by {@link checkPlan}. */
function parseStringArray(raw: unknown, path: string): { value: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: `${path}: expected an array` };
  const value: string[] = [];
  for (const [i, entry] of raw.entries()) {
    if (typeof entry !== "string") return { error: `${path}[${i}]: expected a string` };
    value.push(entry.trim());
  }
  return { value };
}

/** A part's `verify` entries: a command and what its output must show. */
function parseVerify(raw: unknown, path: string): { value: PlanVerify[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: `${path}: expected an array` };
  const value: PlanVerify[] = [];
  for (const [i, entry] of raw.entries()) {
    const at = `${path}[${i}]`;
    if (!isRecord(entry)) return { error: `${at}: expected an object` };
    for (const key of Object.keys(entry)) {
      if (key !== "run" && key !== "expect") return { error: `${at}: unknown key "${key}"` };
    }
    if (typeof entry.run !== "string" || typeof entry.expect !== "string") {
      return { error: `${at}: expected run and expect strings` };
    }
    value.push({ run: entry.run.trim(), expect: entry.expect.trim() });
  }
  return { value };
}

function oneLineText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The QA scope of a part. A missing value means repo; tests and agent are aliases (D-084). */
function parsePartQa(raw: unknown, path: string): { value: PartQa } | { error: string } {
  if (raw === undefined) return { value: "repo" };
  const qa = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const value = QA_ALIASES[qa] ?? ((PART_QA as readonly string[]).includes(qa) ? qa : undefined);
  if (value === undefined) {
    return {
      error: `${path}: expected none, verify, repo or project, got ${JSON.stringify(raw)}`,
    };
  }
  return { value: value as PartQa };
}

/** Whether a reviewer judges the part. A missing value means yes (D-084). */
function parsePartReview(raw: unknown, path: string): { value: PartReview } | { error: string } {
  if (raw === undefined) return { value: "yes" };
  const review = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!(PART_REVIEW as readonly string[]).includes(review)) {
    return { error: `${path}: expected yes or no, got ${JSON.stringify(raw)}` };
  }
  return { value: review as PartReview };
}

/** A part's level. A missing value stays unset and reads as senior (MET-1073). */
function parsePartLevel(
  raw: unknown,
  path: string,
): { value: PartLevel | undefined } | { error: string } {
  if (raw === undefined) return { value: undefined };
  const level = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!(PART_LEVELS as readonly string[]).includes(level)) {
    return { error: `${path}: expected junior or senior, got ${JSON.stringify(raw)}` };
  }
  return { value: level as PartLevel };
}

/**
 * A part's optional `decisions`. A malformed entry makes the plan invalid. A well-formed
 * id with no record file is dropped with one log line (D-044).
 */
function parseDecisions(
  raw: unknown,
  path: string,
  options: ParsePlanOptions,
): { value: PlanDecision[] } | { error: string } {
  const value: PlanDecision[] = [];
  if (raw === undefined) return { value };
  if (!Array.isArray(raw)) return { error: `${path}: expected an array` };
  for (const [i, entry] of raw.entries()) {
    const at = `${path}[${i}]`;
    if (!isRecord(entry)) return { error: `${at}: expected an object` };
    for (const key of Object.keys(entry)) {
      if (key !== "id" && key !== "line") return { error: `${at}: unknown key "${key}"` };
    }
    if (
      typeof entry.id !== "string" ||
      entry.id.trim() === "" ||
      typeof entry.line !== "string" ||
      entry.line.trim() === ""
    ) {
      return { error: `${at}: expected id and line strings` };
    }
    const id = entry.id.trim();
    if (!DECISION_ID.test(id)) {
      return { error: `${at}.id: expected D-NNN, got "${id}"` };
    }
    if (options.knownIds !== undefined && !options.knownIds.has(id)) {
      options.log?.(`plan: dropped decision ${id}: no record in docs/decisions/`);
      continue;
    }
    value.push({ id, line: entry.line.trim() });
  }
  return { value };
}

/** A part's optional `calls`: 1-based call numbers or the call's question text. */
function parsePartCalls(
  raw: unknown,
  path: string,
): { value: (number | string)[] } | { error: string } {
  const value: (number | string)[] = [];
  if (raw === undefined) return { value };
  if (!Array.isArray(raw)) return { error: `${path}: expected an array` };
  for (const [i, entry] of raw.entries()) {
    if (typeof entry === "number") {
      if (!Number.isInteger(entry) || entry < 1) {
        return { error: `${path}[${i}]: expected a positive call number or a question string` };
      }
      value.push(entry);
    } else if (typeof entry === "string" && entry.trim() !== "") {
      value.push(entry.trim());
    } else {
      return { error: `${path}[${i}]: expected a positive call number or a question string` };
    }
  }
  return { value };
}

/**
 * The content checks that follow a successful parse (MET-160, MET-161). Returns every
 * error with the plan rule it broke, not only the first, so one retry can fix them all:
 * - every brief field is non-empty, and the arrays hold at least one entry;
 * - a part that lists a UI file has the frontend role, so its QA area, QA mode and skills
 *   follow the UI work (D-071); a frontend part may still list daemon files;
 * - a frontend part that changes the daemon runs the daemon tests in Verify, because its QA
 *   browses only the demo app (D-071);
 * - no docs-only part joins a multi-part plan;
 * - no frontend part comes before a backend part;
 * - every Done-when number points into the parent's parsed list;
 * - every parent Done-when item is in at least one part. The check is skipped when the
 *   parent has no parsed items: the part body then says "as written", like QA does;
 * - a `project` part needs a reason and a Project with two repos that have `[qa]` kind
 *   (D-084, D-097);
 * - no Verify command names a test runner or binary the repo does not provide, when the
 *   caller passes the repo tools (MET-270).
 * A part has no Done-when or file cap, and a frontend part may list backend and UI files:
 * the coordinator decides the split and states its reason (D-071).
 */
export function checkPlan(
  parts: readonly PlanPart[],
  parent: Issue,
  repo?: RepoTools,
  protectedPaths: readonly string[] = [],
  repos?: readonly ProjectRepo[],
  repoTools?: ReadonlyMap<string, RepoTools>,
  project?: PlanProject,
  roles?: RoleMap,
  agents?: Readonly<Record<string, PlanAgent>>,
  roleOverride?: RoleName,
): PlanCheckError[] {
  const errors: PlanCheckError[] = [];
  const roleLabel = readRoleLabel(parent.labels, roles);
  const fail = (rule: PlanRule, text: string): void => {
    errors.push({
      rule,
      text,
      toString() {
        return text;
      },
    });
  };
  const total = parent.doneWhen.length;
  const covered = new Set<number>();
  const teamKey = parent.key.replace(/-\d+$/, "");
  for (const [i, part] of parts.entries()) {
    const path = `parts[${i}]`;
    // A part's repo must be one of the Project's repos; a name outside the list is a shape
    // error and takes the D-049 one-retry rule (MET-454, D-097).
    if (part.repo !== undefined && repos !== undefined) {
      const names = repos.map((entry) => entry.name);
      if (!names.includes(part.repo)) {
        fail(
          "shape",
          `${path}.repo: "${part.repo}" is not a Project repo; use one of: ${names.join(", ")}`,
        );
      }
    }
    if (part.goal.trim() === "") {
      fail("empty_field", `${path}.goal: expected a one-sentence goal`);
    }
    if (part.files.length === 0) {
      fail("empty_field", `${path}.files: expected at least one file`);
    }
    const areas = part.files.map(fileArea);
    for (const [j, file] of part.files.entries()) {
      if (file.trim() === "") {
        fail("empty_field", `${path}.files[${j}]: expected a repo-relative path`);
      }
    }
    // A valid `role:<name>` label on the parent, or the pinned build stage role, wins over
    // the plan role and area_role (D-101, MET-1078).
    const roleName = roleOverride ?? roleLabel.role ?? part.role;
    const role = roleOf(roleName, roles);
    const uiRole = roleHasUiArea(role);
    // A part takes the builder role that owns most of its files; a UI-area file keeps the
    // part on a role whose areas match it (D-101, D-071).
    // A valid role label or stage role wins over area_role: it picks every part's role.
    if (
      roleOverride === undefined &&
      roleLabel.role === undefined &&
      part.files.some((file) => file.trim() !== "")
    ) {
      const owner = owningRoleForPart(part.files, rolesOf(roles));
      if (owner === undefined) {
        fail(
          "area_role",
          `${path}.role: no builder role owns the part's files; use a role whose areas cover them (D-101)`,
        );
      } else if (roleName !== owner) {
        fail(
          "area_role",
          `${path}.role: the part's files belong to the ${owner} role; take the ${owner} role (D-101)`,
        );
      }
    }
    // A part needs an agent on its role, and a senior part needs a senior agent there (D-101).
    if (agents !== undefined) {
      const level: AgentLevel = part.level ?? "senior";
      const onRole = Object.values(agents).filter((entry) => entry.role === roleName);
      if (onRole.length === 0) {
        fail("no_agent", `${path}.role: no agent has role ${roleName} at level ${level} (D-101)`);
      } else if (
        level === "senior" &&
        !onRole.some((entry) => (entry.level ?? "senior") === "senior")
      ) {
        fail(
          "no_agent",
          `${path}.level: role ${roleName} has no senior agent at level senior (D-101)`,
        );
      }
    }
    // QA of a UI part browses the demo app, so tests prove its daemon side (D-071).
    const daemonFile = part.files.find((file) => repoPath(file).startsWith(DAEMON_AREA_PREFIX));
    if (
      uiRole &&
      daemonFile !== undefined &&
      !part.verify.some((check) => runsDaemonTests(check.run))
    ) {
      fail(
        "daemon_verify",
        `${path}.verify: a UI part that changes "${daemonFile}" adds a Verify command that runs the daemon tests (pnpm --filter @harnessd/daemon test) (D-071)`,
      );
    }
    // Docs changes go in the part whose code they describe, never in a docs part.
    if (parts.length > 1 && part.files.length > 0 && areas.every((area) => area === "docs")) {
      fail(
        "docs_only_part",
        `${path}.files: a part in a multi-part plan needs code; docs go in the part whose code they describe (MET-161)`,
      );
    }
    if (part.steps.length === 0) {
      fail("empty_field", `${path}.steps: expected at least one step`);
    }
    for (const [j, step] of part.steps.entries()) {
      if (step.trim() === "") fail("empty_field", `${path}.steps[${j}]: expected one action`);
    }
    const docsOnly = part.files.length > 0 && areas.every((a) => a === "docs");
    if (part.signatures === undefined) {
      fail(
        "empty_field",
        `${path}.signatures: expected the functions and types the part adds or changes (an empty list only when it changes none)`,
      );
    } else {
      for (const [j, signature] of part.signatures.entries()) {
        if (signature.trim() === "") {
          fail("empty_field", `${path}.signatures[${j}]: expected one signature`);
        }
      }
    }
    if (part.tests === undefined || (part.tests.length === 0 && !docsOnly)) {
      fail("empty_field", `${path}.tests: expected at least one test to write first`);
    } else {
      for (const [j, test] of part.tests.entries()) {
        if (test.trim() === "") {
          fail("empty_field", `${path}.tests[${j}]: expected a test file, name and cases`);
        }
      }
    }
    if (part.doNotTouch === undefined || part.doNotTouch.length === 0) {
      fail("empty_field", `${path}.doNotTouch: expected what the builder must not change`);
    } else {
      for (const [j, entry] of part.doNotTouch.entries()) {
        if (entry.trim() === "") {
          fail("empty_field", `${path}.doNotTouch[${j}]: expected one file, function or behaviour`);
        }
      }
    }
    if (part.verify.length === 0) {
      fail("empty_field", `${path}.verify: expected at least one check`);
    }
    for (const [j, check] of part.verify.entries()) {
      if (check.run.trim() === "" || check.expect.trim() === "") {
        fail("empty_field", `${path}.verify[${j}]: expected run and expect`);
      }
    }
    // A Verify command must name a tool the part's own repo provides (MET-270, MET-454).
    // A part with no repo runs in the working repo, whose tools are `repo`. A named repo
    // uses its own tools; an unknown name is already the shape error above.
    const partTools = part.repo === undefined ? repo : repoTools?.get(part.repo);
    if (partTools !== undefined) {
      for (const [j, check] of part.verify.entries()) {
        for (const unknown of unknownRunners(partTools, check.run)) {
          const hint =
            unknown.runner === undefined
              ? ""
              : `; the repo runs tests with \`${unknown.runner.runner}\` (${unknown.runner.package} package.json "test")`;
          fail(
            "unknown_runner",
            `${path}.verify[${j}]: \`${unknown.command}\` runs ${unknown.bin}, which the repo does not provide${hint}`,
          );
        }
      }
    }
    // A builder reads only its brief: required text is copied in, not pointed to (MET-289).
    // Only the text the coordinator writes is checked; the parent's Done when is the human's.
    const pointed: Array<[string, string]> = [
      [`${path}.goal`, part.goal],
      ...part.steps.map((step, j): [string, string] => [`${path}.steps[${j}]`, step]),
    ];
    for (const [where, value] of pointed) {
      const phrase = briefPointer(value, teamKey);
      if (phrase === undefined) continue;
      fail(
        "brief_pointer",
        `${where}: "${phrase}" points the builder elsewhere; copy the text into the brief (MET-289)`,
      );
    }
    // QA from tests needs a runnable proof and no UI or live-app check (D-053).
    if (part.qa === "none" && uiRole) {
      fail("qa_mode", `${path}.qa: a ${roleName} part needs QA of the running product (repo)`);
    }
    if (part.qa === "verify") {
      if (uiRole) {
        fail("qa_mode", `${path}.qa: a ${roleName} part needs repo QA`);
      }
      if (!part.verify.some((check) => check.run.trim() !== "")) {
        fail("qa_mode", `${path}.qa: a part with no Verify command needs repo QA`);
      }
    }
    // `project` QA starts several Project apps, so it needs at least two repos with a live
    // app and a reason why one repo's app is not enough (D-084, D-097).
    if (part.qa === "project") {
      if ((part.scopeReason ?? "").trim() === "") {
        fail(
          "qa_project",
          `${path}.scopeReason: project QA needs one line that says why one repo's app is not enough`,
        );
      }
      if (!projectQaAllowed(project)) {
        fail(
          "qa_project",
          `${path}.qa: project needs at least two Project repos with [qa] kind; use repo`,
        );
      }
    } else if ((part.scopeReason ?? "").trim() === "") {
      fail(
        "empty_field",
        `${path}.scopeReason: expected one line that explains the review and QA choices`,
      );
    }
    if (part.review === "no" && !isNoCodePart(part.files, protectedPaths)) {
      fail("review_mode", `${path}.review: review is yes for code and for a protected path`);
    }
    if (part.outOfScope.trim() === "") {
      fail("empty_field", `${path}.outOfScope: expected what the part leaves out`);
    }
    if (total > 0 && part.doneWhen.length === 0) {
      fail("empty_field", `${path}.doneWhen: expected at least one Done-when number`);
    }
    for (const [j, n] of part.doneWhen.entries()) {
      if (total > 0 && (n < 1 || n > total)) {
        fail(
          "done_when_range",
          `${path}.doneWhen[${j}]: expected a number from 1 to ${total}, got ${n}`,
        );
      }
      covered.add(n);
    }
  }
  // A role with no UI area comes before a role with a UI area; the loop does not reorder
  // the parts (MET-161, D-071, D-101).
  let uiAt = -1;
  let uiRoleName = "";
  for (const [i, part] of parts.entries()) {
    const partRole = roleLabel.role ?? part.role;
    const hasUi = roleHasUiArea(roleOf(partRole, roles));
    if (hasUi && uiAt === -1) {
      uiAt = i;
      uiRoleName = partRole;
    } else if (!hasUi && uiAt !== -1) {
      fail(
        "part_order",
        `parts[${i}]: a ${partRole} part comes after the ${uiRoleName} part at parts[${uiAt}]; plan the ${partRole} part first (MET-161)`,
      );
    }
  }
  if (total > 0) {
    for (let n = 1; n <= total; n++) {
      if (covered.has(n)) continue;
      const item = parent.doneWhen[n - 1];
      fail("uncovered_item", `Done when item ${n} is in no part: "${item?.text ?? ""}"`);
    }
  }
  return errors;
}

function doneWhenList(issue: Issue): string {
  if (issue.doneWhen.length === 0) return "(none parsed from the body)";
  return issue.doneWhen.map((d) => `- [${d.checked ? "x" : " "}] ${d.text}`).join("\n");
}

/** A re-plan of one part after its builder reported a wrong plan (D-109). */
export interface ReplanInput {
  /** Every part's current plan, in plan order. */
  parts: readonly PlanPart[];
  /** 0-based index of the part to fix. */
  index: number;
  /** The builder's reason. */
  reason: string;
  /** The part's issue key; it names the task. */
  partKey: string;
}

export interface PlanPromptInput {
  issue: Issue;
  context: GrillContext;
  /** The coordinator's resolved instruction text. */
  instructions?: string;
  /** Calls the grill settled; the plan must follow them. */
  calls?: Call[];
  /** The errors that rejected the previous plan; set only on the retry (MET-160). */
  errors?: string[];
  /** The Project repos a part may name (MET-454, D-097). */
  repos?: readonly ProjectRepo[];
  /** The Project's merged roles; unset means the five presets. */
  roles?: RoleMap;
  /** A re-plan of one part after its builder reported a wrong plan (D-109). */
  replan?: ReplanInput;
}

/** Builds the split prompt for one issue that passed the grill. */
export function buildPlanPrompt({
  issue,
  context,
  instructions,
  calls,
  errors,
  repos,
  roles,
  replan,
}: PlanPromptInput): string {
  const index = decisionIndex(context.decisions) || "(none)";
  const inlined = inlineDecisionRecords(issue, context.decisions);
  const decisions =
    inlined.length === 0 ? "(none)" : inlined.map((d) => `### ${d.name}\n${d.text}`).join("\n\n");
  const builders = builderRoles(roles);
  const uiRoles = builders.filter((role) => roleHasUiArea(role));
  const nonUiRoles = builders.filter((role) => !roleHasUiArea(role));
  const uiRole = uiRoles[0];
  const firstNonUi = nonUiRoles[0];
  const customRoles = builders.some(
    (role) =>
      !sameAreas(role.areas, BACKEND_ROLE_AREAS) && !sameAreas(role.areas, FRONTEND_ROLE_AREAS),
  );
  const roleRule = [
    builders.length > 0
      ? `- A part has role ${joinOr(builders.map(roleChoice))}.`
      : "- A part has a role named in the Builder roles section.",
    " Each file has an owning builder role: among the builder roles whose areas match it, the role whose matching positive area glob has the longest literal prefix before its first wildcard; ties go to role order, then name. A part takes the role that owns most of its files, with ties in role order; a part with any UI-area file takes a role whose areas match that file. A part whose role is not its owning role is rejected (area_role).",
    uiRole === undefined
      ? ""
      : ` A part that lists any file under "packages/ui/" takes the ${uiRole.name} role; a ${uiRole.name} part may also change daemon, shared and CLI files. A ${uiRole.name} part that changes a file under "packages/daemon/" adds a Verify command that runs the daemon tests (pnpm --filter @harnessd/daemon test), because its QA browses only the demo app.`,
  ].join("");
  const splitParts = [
    firstNonUi !== undefined && uiRole !== undefined
      ? `- When you split by area, the ${firstNonUi.name} part (${sameAreas(firstNonUi.areas, BACKEND_ROLE_AREAS) ? "shared types, API, daemon" : roleDescription(firstNonUi)}) comes first, and the ${uiRole.name} part becomes a new issue that builds after it.`
      : "",
    ...nonUiRoles
      .filter((role) => role !== firstNonUi)
      .map(
        (role) =>
          ` The ${role.name} part (${roleDescription(role)}) also comes before the ${uiRole?.name ?? "UI"} part.`,
      ),
    ...uiRoles
      .filter((role) => role !== uiRole)
      .map(
        (role) =>
          ` The ${role.name} part (${roleDescription(role)}) builds after the ${firstNonUi?.name ?? "first"} part.`,
      ),
  ].join("");
  const docsRule = customRoles
    ? "- Docs changes go in the part whose code they describe, or in a part for a builder role whose areas cover the documentation files."
    : "- Docs changes go in the part whose code they describe, never in a separate docs part.";
  const noWorkRule = `- Only plan parts with real work. An issue with no UI work gets no ${joinOr(uiRoles.map((role) => role.name)) || "UI"} part; one with only UI work gets no ${joinOr(nonUiRoles.map((role) => role.name)) || "non-UI"} part.`;
  const qaRule = `- Set "qa" per part to the smallest scope that proves the part. "none": no QA (a part with no code, or a ${joinOr(nonUiRoles.map((role) => role.name)) || "non-UI"} part whose Verify commands and review are enough). "verify": the daemon runs the Verify commands and no QA agent runs; use it only when every Done-when item names a Verify command that proves it by exit code, and the part has no UI work and no item that needs a running app, a browser or a viewport. "repo": a QA agent checks the part, with the repo's live app when it has one. "project": QA starts the part repo's app and every other Project repo app that has [qa] kind; use it only when this Project lists at least two repos with [qa] kind and one repo's app cannot prove the items, and then its scopeReason says why one repo's app is not enough. A ${joinOr(uiRoles.map((role) => role.name)) || "UI"} part is always "repo" or "project".`;
  const parts = [
    `## Spec (docs/SPEC.md)\n${context.spec || "(missing)"}`,
    `## Decision index (docs/decisions/)\n${index}\nRead any other record by its path before you rely on it.`,
    `## Decision records (docs/decisions/)\n${decisions}`,
    `## Glossary (GLOSSARY.md)\n${context.glossary || "(none)"}`,
  ];
  if (context.vaultGlossary && context.vaultGlossary.length > 0) {
    parts.push(
      `## Workspace glossary (.harnessd/vault/glossary/)\n${context.vaultGlossary.join("\n\n")}`,
    );
  }
  parts.push(
    `## Issue ${issue.key}: ${issue.title}\nURL: ${issue.url}\nSize: ${issue.size ?? "unknown"}\n` +
      `Labels: ${issue.labels.join(", ") || "(none)"}\n\n` +
      `### Body\n${issue.description.trim() || "(empty)"}\n\n### Done when\n${doneWhenList(issue)}`,
  );
  if (calls && calls.length > 0) {
    parts.push(
      `## Calls from the grill\n${calls.map((c, i) => `${i + 1}. ${c.question} → ${c.answer}`).join("\n")}`,
    );
  }
  if (repos !== undefined && repos.length > 0) {
    const working = repos[0]?.name ?? "(unknown)";
    parts.push(
      `## Project repos\nThe working repo is ${working}; a part without a "repo" field runs there.\n` +
        repos
          .map(
            (repo) =>
              `- ${repo.name}: ${repo.path}${repo.origin === undefined ? "" : ` (${repo.origin})`}`,
          )
          .join("\n"),
    );
  }
  if (replan !== undefined) {
    const n = replan.index + 1;
    parts.push(
      `## Re-plan part ${n}\n` +
        `The builder of part ${n} (${replan.partKey}) stopped. It reports that its plan is wrong:\n` +
        `"${replan.reason}"\n` +
        "Every part's current plan, in plan order, as JSON:\n" +
        `${JSON.stringify(replan.parts, null, 2)}\n` +
        `Fix only part ${n}. Keep its role and its doneWhen numbers. Reply with the plan shape above, with exactly one part in "parts": the fixed part ${n}. "reason" says what you changed.`,
    );
  }
  if (instructions?.trim()) parts.push(`## Coordinator instructions\n${instructions.trim()}`);
  parts.push(
    [
      `Plan the parts of this Linear issue for the ${joinAnd(builders.map(roleTitle)) || "Builder"} agents.`,
      "Rules:",
      roleRule,
      "- One-outcome rule (D-110): plan ONE part by default. harnessd builds the first part on this issue, on one branch with one PR. Return more than one part only for a reason you state: the work will not fit one part of size M, it has independent outcomes, or it needs a second repo. harnessd then files each part after the first as a new Backlog issue. Every part is at most size M (D-071).",
      splitParts || "- When you split by area, order the parts by their roles' file areas.",
      "- A part lists the repo paths it changes.",
      '- Each part names one Project repo in its optional "repo" field, using one of the names in "Project repos" above. A missing field means the working repo. One part is one repo and one PR: a ticket that needs two repos gets one part per repo, the producer repo first; each part after the first becomes a new issue.',
      docsRule,
      "A docs-only ticket stays one part.",
      noWorkRule,
      "- Each part is size S (about 30 minutes) or M (about 2 hours). L is not allowed: split larger work into more parts (D-014).",
      '- "reason" must say why the issue stayed one part or why it split, also for a one-part plan. For a split, name why: the work does not fit size M, or it has independent chunks. A plan with no reason is invalid.',
      "- harnessd runs QA on the issue's own PR; you only choose the QA scope of each part.",
      '- Each part lists the decision records it depends on in "decisions": [{ "id": "D-NNN", "line": "why it applies" }]. The builder reads only its brief and these records (D-044).',
      '- Each part lists the grill calls that apply to it in "calls": the call numbers above, or their question texts.',
      '- Each part is an exact build plan for a builder that makes no design choices (D-109): "goal" (one sentence), "doneWhen" (the 1-based numbers of the parent "Done when" items it covers), "files" (every repo-relative path it changes), "signatures" (every exported function, type and constant it adds or changes, with the full signature and its file; [] only when it changes none), "steps" (ordered logic steps, one action each), "tests" (each test to write first: file, test name, the inputs and the expected value or error; [] only for a docs-only part), "verify" (each exact command and what its output must show), "outOfScope" and "doNotTouch" (the files, functions and behaviour it must leave unchanged).',
      'Set the optional "ownerGate" only when the part brief depends on an owner choice the grill could not settle. The loop will ask its non-empty "question" after the part’s blockers merge. Use one listed "trigger". Omit "options" and "recommendation" when absent. If supplied, options must list at least one non-empty choice and recommendation must be non-empty.',
      'Never write "if no pick, change nothing" or a similar instruction into a part brief.',
      "Take each Verify command from the repo's own package.json scripts and existing test files. Use the test runner they name; never name a tool the repo does not have.",
      qaRule,
      '- Set "review" to "no" only for a part with no code: every file it lists ends in .md or .mdx, and none is a protected path. Review is "yes" for code and for a protected path.',
      '- Set "level": use junior only for an S part with a narrow change and no protected path; use senior otherwise.',
      '- Set "scopeReason" to one line that explains both the review and the QA choice of the part.',
      'Never write "Read docs/SPEC.md and docs/decisions/" or tell the agent to read every record.',
      'Copy every required text into the brief. Never tell the builder to read a comment or another issue ("see the comment above", "as described in MET-12"); the builder cannot read them (MET-289).',
      "You may read files in this repo; do not edit anything.",
    ].join("\n"),
    [
      "## Builder roles",
      "Each part's role must be one of these builder roles. Each file's owning role is the builder role whose most specific matching positive area glob matches it (longer literal prefix before the first wildcard is more specific; ties go to role order, then name). A part takes the role that owns most of its files, with ties in role order; a part with any UI-area file takes a role whose areas match that file.",
      ...builders.map(
        (entry) =>
          `- ${entry.name}: ${entry.areas.length > 0 ? entry.areas.join(", ") : "(no areas)"}`,
      ),
    ].join("\n"),
  );
  if (errors !== undefined && errors.length > 0) {
    parts.push(
      `## Errors in your previous plan\nYour last reply was rejected. Fix every item and reply again with only the JSON object:\n${errors.map((e) => `- ${e}`).join("\n")}`,
    );
  }
  parts.push(
    `## Reply\nReply with strict JSON only, no prose and no code fence, in exactly this shape:\n${planReplyShape(builders)}`,
  );
  return `${parts.join("\n\n")}\n`;
}

export interface PlanDeps {
  /** Runs the coordinator model. Its id must match `agent.harness`. */
  adapter: HarnessAdapter;
  agent: ResolvedAgentConfig;
  context: GrillContext;
  cwd: string;
  calls?: Call[];
  /** Receives one line per dropped decision id (D-044). */
  log?: (line: string) => void;
  /** Wall-clock budget of each planning run. Default 10 minutes. */
  budgetMs?: number;
  /** Turn cap of each planning run. Default `COORDINATOR_MAX_TURNS` (D-045). */
  maxTurns?: number;
  /** `merge.protected_paths`: a part that lists one of them keeps review (D-011, D-084). */
  protectedPaths?: readonly string[];
  /** The Project repos a part may name (MET-454, D-097). */
  repos?: readonly ProjectRepo[];
  /** The Project repos with their `[qa]` kind, for the `qa_project` rule (D-084, D-097). */
  project?: PlanProject;
  /** The Project's merged roles; unset means the five presets. */
  roles?: RoleMap;
  /** The Project's merged agents, for the no_agent rule (D-101). Unset skips the rule. */
  agents?: Readonly<Record<string, PlanAgent>>;
  /** A build stage role that overrides the plan role (MET-1078). */
  roleOverride?: RoleName;
  /** A re-plan of one part after its builder reported a wrong plan (D-109). */
  replan?: ReplanInput;
}

export const DEFAULT_PLAN_BUDGET_MS = 10 * 60_000;

/** The turn-cap text an adapter reports, or undefined (D-045). */
function turnCapOf(error: string): string | undefined {
  return /turn cap \([^)]*\)/.exec(error)?.[0];
}

function addTokens(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

/**
 * Asks the coordinator's harness for a split plan. A bad plan (a parse error, a plan-check
 * error or a turn cap) gets one more run in the same planning step, on the same harness,
 * with the errors in its prompt. After a second bad plan the result is `source: "bad"`:
 * the loop moves the parent to Needs input. Both runs count toward the token budget
 * (D-043). A usage limit (D-034) and a failed harness run (D-048) keep their own paths.
 */
export async function planIssue(issue: Issue, deps: PlanDeps): Promise<SplitPlan> {
  if (deps.adapter.id !== deps.agent.harness) {
    // A misconfigured harness is no plan and no retry: the issue stays Ready (D-048).
    return {
      parts: [],
      source: "harness",
      error: `adapter ${deps.adapter.id} does not match the ${deps.agent.name} harness ${deps.agent.harness}`,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  }
  const calls = deps.calls ?? [];
  const maxTurns = deps.maxTurns ?? COORDINATOR_MAX_TURNS;
  const budgetMs = deps.budgetMs ?? DEFAULT_PLAN_BUDGET_MS;
  // The checkout the plan runs in supplies the repo's scripts and bins (MET-270).
  const repo = await loadRepoTools(deps.cwd);
  // Each part's own repo supplies its scripts and bins (MET-454): load one tool set per
  // distinct Project repo, once, and reuse it across the retry.
  const repoTools = new Map<string, RepoTools>();
  let spent: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let turns: number | undefined;
  let errors: string[] = [];
  /** The rule each error broke; a parse or unusable reply is the shape rule (MET-253). */
  let checks: PlanCheckError[] = [];
  /** Replies that did and did not report usage; a sum of only unknown replies is unknown. */
  let knownReplies = 0;
  let unknownReplies = 0;
  const usage = () => ({
    tokens: spent,
    ...(turns === undefined ? {} : { turns }),
    ...(unknownReplies > 0 && knownReplies === 0 ? { usageUnknown: true as const } : {}),
  });

  for (let attempt = 1; attempt <= 2; attempt++) {
    const replan = deps.replan;
    const input: PlanPromptInput = {
      issue,
      context: deps.context,
      instructions: deps.agent.instructions,
      calls,
      ...(deps.repos === undefined ? {} : { repos: deps.repos }),
      ...(deps.roles === undefined ? {} : { roles: deps.roles }),
      ...(replan === undefined ? {} : { replan }),
    };
    if (attempt > 1) input.errors = errors;
    const taskKey = replan === undefined ? issue.key : replan.partKey;
    const task: Task = {
      id: attempt === 1 ? `plan-${taskKey}` : `plan-${taskKey}-retry`,
      title:
        replan === undefined
          ? `Plan ${issue.key}: ${issue.title}`
          : `Re-plan ${replan.partKey}: ${issue.title}`,
      prompt: buildPlanPrompt(input),
      budgetMs,
      maxTurns,
    };
    if (deps.agent.model) task.model = deps.agent.model;
    if (deps.agent.effort) task.effort = deps.agent.effort;

    const reply: RunReply = await runForReply(deps.adapter, coordinatorTask(task), deps.cwd);
    if (reply.usageUnknown === true) unknownReplies += 1;
    else {
      knownReplies += 1;
      spent = addTokens(spent, reply.tokens);
    }
    if (reply.turns !== undefined) turns = (turns ?? 0) + reply.turns;

    if (!reply.ok && reply.limited) {
      return { parts: [], source: "limited", error: reply.error, ...usage() };
    }
    if (!reply.ok && reply.switchReason !== undefined) {
      // The harness run itself failed (timeout, stall, crash): retry on the next harness (D-048).
      return {
        parts: [],
        source: "harness",
        error: reply.error,
        switchReason: reply.switchReason,
        ...usage(),
      };
    }
    if (!reply.ok) {
      const cap = turnCapOf(reply.error);
      // A cancelled run is no plan at all: the loop sees the pause and retries next tick.
      if (cap === undefined && /cancel/i.test(reply.error)) {
        return { parts: [], source: "harness", error: reply.error, ...usage() };
      }
      // A turn cap and an empty or unusable reply are a bad plan: retry once (D-045, MET-160).
      // A turn cap names no plan rule; an unusable reply is the shape rule (MET-253).
      errors = [cap ?? reply.error];
      checks = cap === undefined ? [{ rule: "shape", text: errors[0] ?? reply.error }] : [];
      continue;
    }

    const parsed = parsePlanReply(reply.text, {
      knownIds: knownDecisionIds(deps.context),
      ...(deps.log === undefined ? {} : { log: deps.log }),
      ...(deps.roles === undefined ? {} : { roles: deps.roles }),
    });
    if (!parsed.ok) {
      errors = [parsed.error];
      checks = [{ rule: parsed.rule, text: parsed.error }];
      continue;
    }
    let partsToReport = parsed.parts;
    let partsToCheck = parsed.parts;
    if (replan !== undefined) {
      const only = parsed.parts[0];
      if (parsed.parts.length !== 1 || only === undefined) {
        const error = `parts: a re-plan reply has exactly one part, got ${parsed.parts.length}`;
        errors = [error];
        checks = [{ rule: "shape", text: error }];
        continue;
      }
      const original = replan.parts[replan.index];
      const fixed = { ...only, role: original?.role ?? only.role };
      const full = replan.parts.map((planned, i) => (i === replan.index ? fixed : planned));
      partsToReport = [fixed];
      partsToCheck = full;
    }
    for (const part of replan === undefined ? parsed.parts : [partsToReport[0] as PlanPart]) {
      if (part.repo === undefined || repoTools.has(part.repo)) continue;
      const named = deps.repos?.find((entry) => entry.name === part.repo);
      if (named === undefined) continue;
      repoTools.set(part.repo, await loadRepoTools(named.path));
    }
    const problems = checkPlan(
      partsToCheck,
      issue,
      repo,
      deps.protectedPaths ?? [],
      deps.repos,
      repoTools,
      deps.project,
      deps.roles,
      deps.agents,
      deps.roleOverride,
    );
    if (problems.length === 0) {
      return {
        parts: partsToReport,
        source: "model",
        reason: parsed.reason,
        ...usage(),
      };
    }
    errors = problems.map((problem) => problem.text);
    checks = problems;
  }

  return {
    parts: [],
    source: "bad",
    error: errors.join("; "),
    errors,
    checks,
    ...usage(),
  };
}
