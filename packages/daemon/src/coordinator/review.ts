// The review run: a senior-dev code review of a part's PR before QA (MET-165, MET-223).
// The reviewer reads the diff, the parent issue and the part brief in a read-only PR-head
// checkout, then returns a strict JSON verdict. A blocking finding sends the PR back; a nit
// does not. See D-060.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ESCALATION_TRIGGER_LABELS,
  type EscalationTrigger,
  emptyTokenUsage,
  type HarnessAdapter,
  type HarnessId,
  type Issue,
  isRecord,
  type LinkedIssue,
  type ResolvedAgentConfig,
  type Task,
  type TokenUsage,
} from "@harnessd/shared";
import type { GitHub, PullRequest, PullRequestCheck } from "../github/client.ts";
import { isNetworkError } from "../net-error.ts";
import type { TaskSource } from "../tasks/source.ts";
import type { TaskWorktrees } from "../worktrees/index.ts";
import { agentPromptHeader, partBrief } from "./dispatch.ts";
import { runForReply } from "./grill.ts";
import { NEXT_STEP, needsInputRecorder, upperFirst } from "./needs-input.ts";
import {
  autoResolvedTurnCap,
  clearAutoResolved,
  resolveReviewTurnCap,
} from "./notice-resolvers.ts";
import type { Notifier } from "./notifier.ts";
import { type AgentMemory, memorySection } from "./prompt.ts";
import { cutDiff, describeCi, MAX_PROMPT_DIFF, parseStrictJson, partItems } from "./qa.ts";
import type { ReviewDecision, ReviewFixHint } from "./review-decision.ts";
import { briefFiles, outOfScope } from "./scope.ts";
import { extractSection } from "./split.ts";
import type { LoopState, QaFeedback } from "./state.ts";

const runGit = promisify(execFile);

/** One finding of a review verdict. */
/** The only reasons a first or delta review may block on (D-067). */
export const REVIEW_BLOCK_REASONS = ["correctness", "security", "scope", "done_when"] as const;
export type ReviewBlockReason = (typeof REVIEW_BLOCK_REASONS)[number];

function blockReason(value: unknown): ReviewBlockReason | undefined {
  return REVIEW_BLOCK_REASONS.find((reason) => reason === value);
}

export interface ReviewFinding {
  /** Path from the repo root. */
  file: string;
  /** 1-based line the finding points at. */
  line: number;
  /** `blocking` sends the PR back; `nit` does not. */
  severity: "blocking" | "nit";
  /** `code` for the implementation, `design` for the shape of the change. */
  kind: "code" | "design";
  text: string;
  /** The part Done-when item a new blocking finding breaks (a re-review only, D-061). */
  item?: string;
  /** The new evidence that a carried saved finding is still not fixed (D-061). */
  evidence?: string;
  /** Why a blocking finding blocks; one without it still blocks and is logged (D-067). */
  why?: ReviewBlockReason;
}

/** One saved finding's result in a re-review verdict (D-061). */
export interface ReReviewSavedResult {
  /** `R1`…`Rn`, in `reviewFindingList` order. */
  id: string;
  fixed: boolean;
  evidence: string;
}

export interface ReviewVerdict {
  decision: "approve" | "changes_requested";
  findings: ReviewFinding[];
  /** The saved finding results of a re-review, for the PR comment (D-061). */
  saved?: ReReviewSavedResult[];
}

/** A re-review verdict always carries one result per saved finding. */
export interface ReReviewVerdict extends ReviewVerdict {
  saved: ReReviewSavedResult[];
}

export type ParsedReviewVerdict =
  | { ok: true; verdict: ReviewVerdict }
  | {
      ok: false;
      error: string;
      /** Set when the reply was not valid JSON, even after the backslash repair (D-052). */
      kind?: "not_json";
    };

/** The JSON shape the reviewer must end with. */
export const REVIEW_VERDICT_SHAPE = `{
  "decision": "approve" | "changes_requested",
  "findings": [
    { "file": "string", "line": 1, "severity": "blocking" | "nit", "kind": "code" | "design", "why": "correctness" | "security" | "scope" | "done_when", "text": "string" }
  ]
}`;

/** The JSON shape a re-review agent must end with (D-061). */
export const RE_REVIEW_VERDICT_SHAPE = `{
  "decision": "approve" | "changes_requested",
  "saved": [{ "id": "R1", "fixed": true | false, "evidence": "string" }],
  "findings": [
    { "file": "string", "line": 1, "severity": "blocking" | "nit", "kind": "code" | "design", "text": "string", "item": "a Done-when item" }
  ]
}`;

/** The paths of `diff --git` headers, quoted or not, and never a line of hunk content. */
export function diffFiles(diff: string): Set<string> {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    if (!line.startsWith("diff --git ")) continue;
    const rest = line.slice("diff --git ".length);
    const path = rest.startsWith('"') ? quotedGitPath(rest) : lastGitPath(rest);
    if (path !== undefined) files.add(path);
  }
  return files;
}

/** The `b/` path from an unquoted `a/… b/…` header, taking the last ` b/`. */
function lastGitPath(rest: string): string | undefined {
  const at = rest.lastIndexOf(" b/");
  if (at === -1) return undefined;
  return rest.slice(at + 3);
}

/** The `b/` path from a Git-quoted `"a/…" "b/…"` header. */
function quotedGitPath(rest: string): string | undefined {
  const first = quotedToken(rest);
  if (first === undefined) return undefined;
  const after = rest.slice(first.end).trimStart();
  if (!after.startsWith('"')) return after.startsWith("b/") ? after.slice(2) : undefined;
  const second = quotedToken(after);
  if (second === undefined) return undefined;
  return unquoteGitPath(second.value);
}

/** One quoted token and where it ends in `text`. */
function quotedToken(text: string): { value: string; end: number } | undefined {
  if (!text.startsWith('"')) return undefined;
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === '"') return { value: text.slice(0, i + 1), end: i + 1 };
  }
  return undefined;
}

/** Removes the `b/` prefix and Git's C-style quoting from a header path. */
function unquoteGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) {
    return value.startsWith("b/") ? value.slice(2) : value;
  }
  const body = value.slice(1, -1);
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const char = body[i] as string;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) break;
    const simple: Record<string, string> = {
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "\\": "\\",
      '"': '"',
    };
    if (simple[next] !== undefined) {
      out += simple[next];
      i += 1;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1));
    if (octal !== null) {
      out += String.fromCharCode(Number.parseInt(octal[0], 8));
      i += octal[0].length;
      continue;
    }
    out += next;
    i += 1;
  }
  return out.startsWith("b/") ? out.slice(2) : out;
}

const FINDING_KEYS = ["file", "line", "severity", "kind", "why", "text"];

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Strictly validates a review verdict: known keys only, `decision` one of two values, a
 * non-empty file and text, an integer line >= 1, and `blocking`/`nit` plus `code`/`design`.
 * An approve with a blocking finding, or changes_requested with no blocking finding, is a
 * schema error. Invalid JSON after the backslash repair stays `not_json` (D-052).
 *
 * Then the one-pass check (D-067): a blocking finding with no allowed `why` stays blocking
 * and gets one log line. The parser never changes a severity or the decision: only the
 * reviewer passes a PR.
 */
export function parseReviewVerdict(
  text: string,
  options: { log?: (line: string) => void } = {},
): ParsedReviewVerdict {
  const parsed = parseStrictJson(text);
  if ("error" in parsed) {
    return { ok: false, error: `not JSON: ${parsed.error.message}`, kind: "not_json" };
  }
  const value = parsed.value;
  if (!isRecord(value)) return { ok: false, error: "expected a JSON object" };
  for (const key of Object.keys(value)) {
    if (key !== "decision" && key !== "findings") {
      return { ok: false, error: `unknown key "${key}"` };
    }
  }
  if (value.decision !== "approve" && value.decision !== "changes_requested") {
    return { ok: false, error: 'decision: expected "approve" or "changes_requested"' };
  }
  if (!Array.isArray(value.findings)) return { ok: false, error: "findings: expected an array" };

  const findings: ReviewFinding[] = [];
  for (const [i, raw] of value.findings.entries()) {
    const path = `findings[${i}]`;
    if (!isRecord(raw)) return { ok: false, error: `${path}: expected an object` };
    for (const key of Object.keys(raw)) {
      if (!FINDING_KEYS.includes(key)) return { ok: false, error: `${path}: unknown key "${key}"` };
    }
    if (!nonEmpty(raw.file)) {
      return { ok: false, error: `${path}.file: expected a non-empty string` };
    }
    if (typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1) {
      return { ok: false, error: `${path}.line: expected an integer of at least 1` };
    }
    if (raw.severity !== "blocking" && raw.severity !== "nit") {
      return { ok: false, error: `${path}.severity: expected "blocking" or "nit"` };
    }
    if (raw.kind !== "code" && raw.kind !== "design") {
      return { ok: false, error: `${path}.kind: expected "code" or "design"` };
    }
    if (!nonEmpty(raw.text)) {
      return { ok: false, error: `${path}.text: expected a non-empty string` };
    }
    const why = blockReason(raw.why);
    findings.push({
      file: raw.file.trim(),
      line: raw.line,
      severity: raw.severity,
      kind: raw.kind,
      ...(why === undefined ? {} : { why }),
      text: raw.text.trim(),
    });
  }

  const blocking = findings.filter((finding) => finding.severity === "blocking");
  if (value.decision === "approve" && blocking.length > 0) {
    return { ok: false, error: "decision: approve had a blocking finding" };
  }
  if (value.decision === "changes_requested" && blocking.length === 0) {
    return {
      ok: false,
      error: "decision: changes_requested needs at least one blocking finding",
    };
  }
  // Fail closed (D-067): only the reviewer passes a PR, so no rule changes a severity or
  // the decision. A rule breach is logged once per finding.
  const log = options.log ?? (() => {});
  for (const finding of blocking) {
    const where = `${finding.file}:${finding.line}`;
    if (finding.why === undefined) {
      log(`blocking finding ${where} has no allowed why, kept blocking`);
    }
  }
  const decision = value.decision;
  return { ok: true, verdict: { decision, findings } };
}

export type ParsedReReviewVerdict =
  | { ok: true; verdict: ReReviewVerdict }
  | {
      ok: false;
      error: string;
      /** Set when the reply was not valid JSON, even after the backslash repair (D-052). */
      kind?: "not_json";
    };

const RE_REVIEW_SAVED_KEYS = ["id", "fixed", "evidence"];
const RE_REVIEW_FINDING_KEYS = [...FINDING_KEYS, "item"];

/**
 * Strictly validates a re-review verdict (D-061). It has exactly one `saved` entry per saved
 * finding id, and a new blocking finding survives only when its `file` is in the delta and
 * its `item` is an exact part Done-when item; any other new blocking finding becomes a nit.
 * A saved finding marked not fixed is carried forward as a blocking finding. An approve is
 * a schema error unless every saved finding is fixed and no blocking finding is left.
 */
export function parseReReviewVerdict(
  text: string,
  saved: readonly ReviewFinding[],
  doneWhen: readonly string[] | LinkedIssue,
  delta: ReadonlySet<string> | string,
  log?: (line: string) => void,
): ParsedReReviewVerdict {
  const items = Array.isArray(doneWhen) ? doneWhen : partItems(doneWhen as LinkedIssue);
  const files = typeof delta === "string" ? diffFiles(delta) : delta;
  const savedBlocking = saved.filter((finding) => finding.severity === "blocking");
  const savedIds = savedBlocking.map((_, i) => `R${i + 1}`);
  const parsed = parseStrictJson(text);
  if ("error" in parsed) {
    return { ok: false, error: `not JSON: ${parsed.error.message}`, kind: "not_json" };
  }
  const value = parsed.value;
  if (!isRecord(value)) return { ok: false, error: "expected a JSON object" };
  for (const key of Object.keys(value)) {
    if (key !== "decision" && key !== "saved" && key !== "findings") {
      return { ok: false, error: `unknown key "${key}"` };
    }
  }
  if (value.decision !== "approve" && value.decision !== "changes_requested") {
    return { ok: false, error: 'decision: expected "approve" or "changes_requested"' };
  }
  if (!Array.isArray(value.saved)) return { ok: false, error: "saved: expected an array" };
  if (!Array.isArray(value.findings)) return { ok: false, error: "findings: expected an array" };

  const savedSet = new Set(savedIds);
  const seen = new Set<string>();
  const results: ReReviewSavedResult[] = [];
  for (const [i, raw] of value.saved.entries()) {
    const path = `saved[${i}]`;
    if (!isRecord(raw)) return { ok: false, error: `${path}: expected an object` };
    for (const key of Object.keys(raw)) {
      if (!RE_REVIEW_SAVED_KEYS.includes(key)) {
        return { ok: false, error: `${path}: unknown key "${key}"` };
      }
    }
    if (!nonEmpty(raw.id)) {
      return { ok: false, error: `${path}.id: expected a non-empty string` };
    }
    const id = raw.id.trim();
    if (!savedSet.has(id)) return { ok: false, error: `${path}.id: not a saved finding "${id}"` };
    if (seen.has(id)) return { ok: false, error: `${path}.id: duplicate "${id}"` };
    seen.add(id);
    if (typeof raw.fixed !== "boolean") {
      return { ok: false, error: `${path}.fixed: expected true or false` };
    }
    if (!nonEmpty(raw.evidence)) {
      return { ok: false, error: `${path}.evidence: expected a non-empty string` };
    }
    results.push({ id, fixed: raw.fixed, evidence: raw.evidence.trim() });
  }
  for (const id of savedIds) {
    if (!seen.has(id)) return { ok: false, error: `saved: missing saved finding "${id}"` };
  }

  const newFindings: ReviewFinding[] = [];
  for (const [i, raw] of value.findings.entries()) {
    const path = `findings[${i}]`;
    if (!isRecord(raw)) return { ok: false, error: `${path}: expected an object` };
    for (const key of Object.keys(raw)) {
      if (!RE_REVIEW_FINDING_KEYS.includes(key)) {
        return { ok: false, error: `${path}: unknown key "${key}"` };
      }
    }
    if (!nonEmpty(raw.file)) {
      return { ok: false, error: `${path}.file: expected a non-empty string` };
    }
    if (typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1) {
      return { ok: false, error: `${path}.line: expected an integer of at least 1` };
    }
    if (raw.severity !== "blocking" && raw.severity !== "nit") {
      return { ok: false, error: `${path}.severity: expected "blocking" or "nit"` };
    }
    if (raw.kind !== "code" && raw.kind !== "design") {
      return { ok: false, error: `${path}.kind: expected "code" or "design"` };
    }
    if (!nonEmpty(raw.text)) {
      return { ok: false, error: `${path}.text: expected a non-empty string` };
    }
    let item: string | undefined;
    if (raw.item !== undefined) {
      if (!nonEmpty(raw.item)) {
        return { ok: false, error: `${path}.item: expected a non-empty string` };
      }
      item = raw.item.trim();
    }
    const file = raw.file;
    const text = raw.text.trim();
    if (raw.severity === "nit") {
      if (item !== undefined) {
        return { ok: false, error: `${path}.item: only a new blocking finding names an item` };
      }
      newFindings.push({ file, line: raw.line, severity: "nit", kind: raw.kind, text });
      continue;
    }
    const inDelta = files.has(file);
    const matched =
      item === undefined ? undefined : items.find((known) => oneLine(known) === oneLine(item));
    if (matched === undefined || !inDelta) {
      const why =
        item === undefined
          ? "names no Done-when item"
          : matched === undefined
            ? "names no part Done-when item"
            : "is not in the delta";
      log?.(`new blocking finding at ${file}:${raw.line} ${why}, changed to a nit`);
      newFindings.push({ file, line: raw.line, severity: "nit", kind: raw.kind, text });
      continue;
    }
    const finding: ReviewFinding = {
      file,
      line: raw.line,
      severity: "blocking",
      kind: raw.kind,
      text,
    };
    if (item !== undefined) finding.item = item;
    const why = blockReason(raw.why);
    if (why !== undefined) finding.why = why;
    newFindings.push(finding);
  }

  const byId = new Map(results.map((result) => [result.id, result]));
  const carried: ReviewFinding[] = [];
  for (const [i, finding] of savedBlocking.entries()) {
    const result = byId.get(`R${i + 1}`);
    if (result?.fixed !== false) continue;
    carried.push({ ...finding, severity: "blocking", evidence: result.evidence });
  }
  const findings = [...carried, ...newFindings];
  const blocking = findings.filter((finding) => finding.severity === "blocking");
  if (value.decision === "approve" && blocking.length > 0) {
    return { ok: false, error: "decision: approve had a blocking finding" };
  }
  if (value.decision === "changes_requested" && blocking.length === 0) {
    return {
      ok: false,
      error: "decision: changes_requested needs at least one blocking finding",
    };
  }
  return { ok: true, verdict: { decision: value.decision, saved: results, findings } };
}

export interface ReviewPromptInput {
  agent: ResolvedAgentConfig;
  /** The part under review. */
  part: LinkedIssue;
  /** The parent issue whose body and decisions the part implements. */
  parent: Issue;
  pr: PullRequest;
  /** The PR's unified diff. Ignored when `delta` is set. */
  diff?: string;
  /** The diff since the last review, after a send-back. */
  delta?: string;
  /** The blocking findings of an earlier review round. */
  earlierFindings?: readonly ReviewFinding[];
  /** The vaults, when the loop synced the harness files into the checkout (MET-55). */
  memory?: AgentMemory;
  /** The PR head's CI checks, when `gh pr view` answered (D-067). */
  ci?: PullRequestCheck[];
  /** The builder's Evidence section from the last ship (D-066, D-067). */
  evidence?: string;
}

/** The CI and the builder's Evidence, the reviewer's proof of each Done-when item (D-067). */
function proofSections(ci: PullRequestCheck[] | undefined, evidence: string | undefined): string[] {
  const text = evidence?.trim() ?? "";
  return [
    `## CI\n${describeCi(ci)}`,
    `## Builder evidence\n${text === "" ? "(the PR body has no Evidence section)" : text}`,
  ];
}

/**
 * The one-pass rule of a first or delta review (D-067, D-095): a later round may not raise a
 * new blocking finding on code this review already saw, so this pass reports every finding.
 */
export const ONE_PASS_REVIEW_RULE =
  "Report every blocking finding you can see in this pass, because a later round may not raise a new blocking finding on code this review saw.";

/** The re-review rule of D-061 as D-095 amends it: only open saved findings and the delta block. */
export const RE_REVIEW_NO_NEW_FINDINGS_RULE =
  "You may block only on a saved finding that is still open, or on a defect the delta causes; you may not raise a new blocking finding on code the first review already saw.";

/** What a review may block on; everything else is a nit (D-067). */
const BLOCK_RULES = [
  "- Block only on correctness, security, scope, or a Done-when item that the change misses or the Evidence does not prove.",
  "- Set `why` on each blocking finding: `correctness`, `security`, `scope` or `done_when`. A blocking finding with no allowed `why` still blocks, and harnessd logs it.",
  "- Everything else is a nit: style, naming, structure, the rubric's polish points. A nit never blocks. harnessd posts every nit in one comment.",
];

/** The part's fixed brief plus the Decisions and Grill calls sections (D-044, D-049). */
function reviewBrief(part: LinkedIssue): string {
  const brief = partBrief(part.description);
  if (brief === undefined) return part.description.trim() || "(none)";
  const extra: string[] = [];
  for (const name of ["Decisions", "Grill calls"]) {
    const text = extractSection(part.description, name);
    if (text !== "") extra.push(`**${name}**\n${text}`);
  }
  return [brief, ...extra].join("\n\n");
}

/**
 * The reviewer's scope (MET-452): code only. UI look and behaviour in the browser belong to QA
 * (D-060, D-067, D-095), so the reviewer opens no image and runs no app.
 */
export const REVIEW_SCOPE_RULE =
  "Scope: read the diff and the code it touches; run tests or type checks only when needed; never open images, screenshots or run the app. UI look and behaviour in the browser belong to QA.";

const IMAGE_OR_BINARY_FILE =
  /\.(png|jpe?g|gif|webp|avif|bmp|ico|icns|svg|pdf|mp4|mov|webm|woff2?|ttf|otf|zip|gz|bin)$/i;

/**
 * Drops the blocks of image and binary files from a unified diff and returns their names
 * (MET-452). The reviewer sees the names only, never an inlined image or SVG body.
 */
function stripBinaryBlocks(diff: string): { text: string; names: string[] } {
  const keep: string[] = [];
  const names: string[] = [];
  const lines = diff.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!line.startsWith("diff --git ")) {
      keep.push(line);
      i++;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !(lines[end] as string).startsWith("diff --git ")) end++;
    const block = lines.slice(i, end);
    const path = [...diffFiles(line)][0];
    const binary = block.some(
      (l) => /^Binary files .* differ$/.test(l) || l === "GIT binary patch",
    );
    if (binary || (path !== undefined && IMAGE_OR_BINARY_FILE.test(path))) {
      if (path !== undefined) names.push(path);
    } else {
      keep.push(...block);
    }
    i = end;
  }
  return { text: keep.join("\n"), names };
}

function diffSection(diff: string | undefined, delta: string | undefined): string {
  const raw = delta ?? diff;
  if (raw === undefined) {
    return "## Diff\n(the daemon could not read it; review the files this PR changes in this checkout.)";
  }
  const { text, names } = stripBinaryBlocks(raw);
  const cut = cutDiff(text);
  const title = delta === undefined ? "## Diff" : "## Delta since the last review";
  const listed =
    names.length === 0
      ? ""
      : `\nBinary or image files (not shown): ${names.map((n) => `\`${n}\``).join(", ")}.`;
  const body = `\`\`\`diff\n${cut.text || "(empty)"}\n\`\`\`${listed}`;
  if (cut.omitted === 0) return `${title}\n${body}`;
  return (
    `${title}\n${body}\nThe diff was cut after ${MAX_PROMPT_DIFF} characters; ` +
    `${cut.omitted} were left out.`
  );
}

function findingLine(finding: ReviewFinding): string {
  return `- ${finding.file}:${finding.line} (${finding.severity}, ${finding.kind}): ${finding.text}`;
}

/** The senior-dev rubric: what a strong reviewer checks beyond the tests (MET-223). */
const RUBRIC = [
  "## Senior-dev rubric",
  "Judge the change as a senior developer on a strong model, against the code around the diff.",
  [
    "### Architecture and layering",
    "- Does the change sit in the right module, and are the seams in the right place?",
    "- Does it deepen a module or leak its details across a boundary?",
    "- Is a dependency added in the wrong layer, or does the change duplicate an existing path?",
  ].join("\n"),
  [
    "### Scalability",
    "- Hot paths: does the change add work to a path that runs per request, per tick or per token?",
    "- Repeated I/O: does it re-read a file, re-run a command or re-query a service in a loop that could be hoisted or batched?",
    "- Unbounded growth: does it keep a map, list, cache or log that can grow without a limit?",
    "- Blocking calls: does it block the event loop or a critical path where an async call belongs?",
  ].join("\n"),
  [
    "### Trade-offs",
    "- What does the change choose, and is the cost worth it?",
    "- Name the alternative it rejects, and say whether the reason holds for this repo.",
  ].join("\n"),
  [
    "### Best practices",
    "- Error handling: are failures surfaced, typed and handled at the right level?",
    "- Duplication: is there a second copy of logic, a prompt block or a parser that should be shared?",
    "- Dead code: does the change leave unused exports, parameters, branches or comments behind?",
  ].join("\n"),
].join("\n\n");

/**
 * The scope check for the reviewer (MET-289): files the whole PR diff edits outside the part's
 * Files list, also on a re-review. The flag never fails the run; the reviewer judges each edit.
 */
function scopeSection(part: LinkedIssue, diff: string | undefined): string[] {
  if (diff === undefined) return [];
  const files = outOfScope([...diffFiles(diff)], briefFiles(part.description));
  if (files.length === 0) return [];
  return [
    [
      "## Files outside the part's Files list (MET-289)",
      ...files.map((file) => `- \`${file}\``),
      "",
      "The builder's report in the PR body may give a reason on a `Scope:` line. " +
        "Judge whether each edit belongs to this part. An edit that hides a problem, such as a loosened lint or test setup, is a blocking finding.",
    ].join("\n"),
  ];
}

/** The reviewer's prompt for one PR. */
export function buildReviewPrompt(input: ReviewPromptInput): string {
  const { agent, part, parent, pr, diff, delta, earlierFindings, memory, ci, evidence } = input;
  const out = agentPromptHeader(agent, part, "");
  const earlierBlocking = (earlierFindings ?? []).filter(
    (finding) => finding.severity === "blocking",
  );
  out.push(
    `## PR under review\nPart ${part.key}: ${part.title} (${part.url})\n` +
      `PR #${pr.number}: ${pr.title}\n${pr.url}\n` +
      `Branch \`${pr.headRefName}\` at \`${pr.headRefOid}\`, into \`${pr.baseRefName}\`.`,
    diffSection(diff, delta),
    `## Parent issue ${parent.key}: ${parent.title}\n${parent.url}\n\n` +
      `${parent.description.trim() || "(none)"}`,
    `## Part brief\n${reviewBrief(part)}`,
    ...proofSections(ci, evidence),
    ...scopeSection(part, diff ?? delta),
    ...(earlierBlocking.length > 0
      ? [
          `## Earlier blocking findings (${earlierBlocking.length})\n` +
            `${earlierBlocking.map(findingLine).join("\n")}\n\n` +
            "Say for each whether the new diff fixes it.",
        ]
      : []),
    [
      "## How to review",
      "- Read the diff, the parent issue and the part brief with its Decisions and Grill calls sections. Open the code around the diff that you need, GLOSSARY.md, the workspace glossary and any decision record the brief or the code names.",
      "- Do not read all of docs/SPEC.md. Read only the section the brief or a finding needs.",
      "- Edit nothing: do not edit files, commit, push, comment or review. This worktree is a detached checkout of the PR head, and harnessd posts the review from your verdict.",
      "- Judge the change, not the tests alone: a green test run does not excuse a design fault or a hot-path regression.",
      "- A finding names the file and the line closest to the fault. A design finding points at the line where the design breaks.",
      "- Mark a finding `blocking` only when it must be fixed before merge. A `nit` is polish that does not block.",
      `- ${REVIEW_SCOPE_RULE}`,
      `- ${ONE_PASS_REVIEW_RULE}`,
      ...BLOCK_RULES,
      ...(delta === undefined
        ? []
        : [
            "- This is a delta review. Focus on the delta since the last reviewed head.",
            "- Block on any defect the delta causes, wherever it shows, for example a broken caller in a file the delta does not touch.",
          ]),
      "- Approve only when there is no blocking finding.",
    ].join("\n"),
    RUBRIC,
    `## Verdict\nYour final message is strict JSON only, no prose and no code fence:\n${REVIEW_VERDICT_SHAPE}\n` +
      "`decision` is `approve` only when there is no blocking finding. `changes_requested` needs at least one blocking finding. " +
      "Every finding names a `file` and a `line` of at least 1, and is marked `blocking` or `nit` and `code` or `design`.",
  );
  if (memory) out.push(memorySection(memory));
  return `${out.join("\n\n")}\n`;
}

export interface ReReviewPromptInput {
  agent: ResolvedAgentConfig;
  /** The part under re-review. */
  part: LinkedIssue;
  pr: PullRequest;
  /** The diff since the last review. */
  delta: string;
  /** The whole PR diff, for the scope check (MET-289). The prompt shows only the delta. */
  diff?: string;
  /** The blocking findings of the earlier review round, in `reviewFindingList` order. */
  savedFindings?: readonly ReviewFinding[];
  /** Alias for `savedFindings`, matching `ReviewPromptInput` (D-061). */
  earlierFindings?: readonly ReviewFinding[];
  /** Alias for `savedFindings` (D-061). */
  findings?: readonly ReviewFinding[];
  /** The vaults, when the loop synced the harness files into the checkout (MET-55). */
  memory?: AgentMemory;
  /** The PR head's CI checks (D-067). */
  ci?: PullRequestCheck[];
  /** The builder's Evidence section from the last ship (D-066, D-067). */
  evidence?: string;
}

/** The part's Goal, Done when and Verify: the only brief a re-review judges against (D-061). */
function reReviewBrief(part: LinkedIssue): string {
  const blocks: string[] = [];
  for (const name of ["Goal", "Done when", "Verify"]) {
    const text = extractSection(part.description, name);
    if (text !== "") blocks.push(`**${name}**\n${text}`);
  }
  return blocks.join("\n\n") || part.description.trim() || "(none)";
}

/**
 * The reviewer's prompt for a re-review after a send-back (D-061). It holds the saved
 * findings, the delta, the part Goal, Done when and Verify, and the delta-only rules. It
 * leaves out the full diff, the parent body and the senior-dev rubric, so the run cannot
 * turn into a full new review.
 */
export function buildReReviewPrompt(input: ReReviewPromptInput): string {
  const { agent, part, pr, delta, diff, memory, ci, evidence } = input;
  const savedFindings = (
    input.savedFindings ??
    input.earlierFindings ??
    input.findings ??
    []
  ).filter((finding) => finding.severity === "blocking");
  const out = agentPromptHeader(agent, part, "");
  out.push(
    `## PR under review\nPart ${part.key}: ${part.title} (${part.url})\n` +
      `PR #${pr.number}: ${pr.title}\n${pr.url}\n` +
      `Branch \`${pr.headRefName}\` at \`${pr.headRefOid}\`, into \`${pr.baseRefName}\`.`,
    diffSection(undefined, delta),
    `## Saved findings (${savedFindings.length})\n` +
      `${reviewFindingList(savedFindings)
        .map((line) => `- ${line}`)
        .join("\n")}`,
    `## Part brief\n${reReviewBrief(part)}`,
    ...proofSections(ci, evidence),
    ...scopeSection(part, diff ?? delta),
    [
      "## How to re-review",
      "- This is a re-review after a send-back. Judge only the saved findings above and the delta since the last review.",
      "- Say for each saved finding whether it is fixed or not fixed, with the evidence from this checkout.",
      `- ${REVIEW_SCOPE_RULE}`,
      `- ${RE_REVIEW_NO_NEW_FINDINGS_RULE}`,
      "- Raise a new blocking finding only for code in the delta that breaks a named Done-when item. Name that item exactly in `item`.",
      "- Mark any other new finding as a nit. It must not block.",
      "- Edit nothing: do not edit files, commit, push, comment or review. This worktree is a detached checkout of the PR head, and harnessd posts the review from your verdict.",
    ].join("\n"),
    `## Verdict\nYour final message is strict JSON only, no prose and no code fence:\n${RE_REVIEW_VERDICT_SHAPE}\n` +
      `\`saved\` has exactly one entry for each saved id (${savedFindings.map((_, i) => `R${i + 1}`).join(", ")}), ` +
      "each with `fixed` true or false and non-empty `evidence`. `item` is allowed only on a new blocking finding, and must be the exact text of one of the part's Done-when items. " +
      "`decision` is `approve` only when every saved finding is fixed and there is no blocking finding.",
  );
  if (memory) out.push(memorySection(memory));
  return `${out.join("\n\n")}\n`;
}

export interface ReviewTaskInput {
  id: string;
  title: string;
  prompt: string;
  budgetMs: number;
  maxTurns?: number;
  model?: string;
  /** The effort level (MET-343). */
  effort?: string;
}

/**
 * Builds the reviewer's task: read-only on every harness, with the reviewer role so Claude
 * Code keeps the Agent tool for the code-review sub-agents (MET-223, D-059).
 */
export function buildReviewTask(input: ReviewTaskInput): Task {
  const task: Task = {
    id: input.id,
    title: input.title,
    prompt: input.prompt,
    budgetMs: input.budgetMs,
    readOnly: true,
    role: "reviewer",
  };
  if (input.maxTurns !== undefined) task.maxTurns = input.maxTurns;
  if (input.model !== undefined) task.model = input.model;
  if (input.effort !== undefined) task.effort = input.effort;
  return task;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Reads the delta `base..head` from the PR-head checkout; undefined when base is not its ancestor. */
async function gitDelta(worktree: string, base: string, head: string): Promise<string | undefined> {
  try {
    await runGit("git", ["-C", worktree, "merge-base", "--is-ancestor", base, head], {
      timeout: 30_000,
    });
  } catch {
    return undefined;
  }
  try {
    const { stdout } = await runGit("git", ["-C", worktree, "diff", `${base}..${head}`], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

/** The paths `base..head` changes, from Git's NUL-delimited name output (D-061). */
export async function gitDeltaFiles(
  worktree: string,
  base: string,
  head: string,
): Promise<Set<string> | undefined> {
  try {
    const { stdout } = await runGit(
      "git",
      ["-C", worktree, "diff", "--name-only", "-z", `${base}..${head}`],
      { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
    );
    return new Set(stdout.split("\0").filter((path) => path !== ""));
  } catch {
    return undefined;
  }
}

export interface ReviewCommentInput {
  part: LinkedIssue;
  parent: Issue;
  pr: PullRequest;
  verdict: ReviewVerdict;
  /** The saved findings of a re-review, in the order the verdict's `saved` uses (D-061). */
  saved?: readonly ReviewFinding[];
}

/**
 * The PR comment review (MET-224, D-060): every blocking finding and nit, each with its
 * file and line, and on a re-review each saved finding as fixed or not fixed (D-061). It is
 * always a COMMENT: the account opened the PR, so GitHub refuses an APPROVE, and the merge
 * decision belongs to the gate (D-013).
 */
export function formatReviewComment(input: ReviewCommentInput): string {
  const { part, parent, pr, verdict } = input;
  const savedResults = verdict.saved ?? [];
  const savedFindings = input.saved ?? [];
  const savedKeys = new Set(
    savedFindings.map((finding) => `${finding.file}:${finding.line}:${finding.text}`),
  );
  const blocking = verdict.findings.filter(
    (finding) =>
      finding.severity === "blocking" &&
      !savedKeys.has(`${finding.file}:${finding.line}:${finding.text}`),
  );
  const nits = verdict.findings.filter((finding) => finding.severity === "nit");
  const decision = verdict.decision === "approve" ? "approved" : "changes requested";
  const lines = [
    `**harnessd review** (reviewer): ${decision} at \`${pr.headRefOid}\` for ${part.key}, PR #${pr.number} (${parent.key}).`,
  ];
  if (savedResults.length > 0) {
    lines.push("", `Saved findings (${savedResults.length}):`);
    for (const result of savedResults) {
      const finding = savedFindings.find((_, i) => `R${i + 1}` === result.id);
      const where = finding === undefined ? "" : ` (${finding.file}:${finding.line})`;
      lines.push(
        `- ${result.id}${where}: ${result.fixed ? "fixed" : "not fixed"}: ${result.evidence}`,
      );
    }
  }
  if (blocking.length === 0) {
    if (savedResults.length === 0) lines.push("", "No blocking finding.");
  } else {
    lines.push("", `Blocking (${blocking.length}):`, ...blocking.map(findingLine));
  }
  if (nits.length > 0) {
    lines.push("", `Nits (${nits.length}):`, ...nits.map(findingLine));
  }
  return `${lines.join("\n")}\n`;
}

export interface ReviewRunInput {
  part: LinkedIssue;
  parent: Issue;
  pr: PullRequest;
  /** The part's size budget (D-014). */
  budgetMs: number;
  /** The reviewer turn cap for the part's size (D-045, D-047). */
  maxTurns?: number;
  /** The last judged head, so a new head gets a delta review (MET-225, D-060). */
  since?: { sha: string; findings: readonly ReviewFinding[] };
  /** True when this run checks only the saved findings and the delta (MET-234, D-061). */
  reReview?: boolean;
  /** The builder's Evidence section from the last ship (D-066, D-067). */
  evidence?: string;
}

export interface ReviewRunDeps {
  /** `prStatus` gives the reviewer the CI result; without it the prompt says so (D-067). */
  github: Pick<GitHub, "prDiff" | "findPrByHead"> & Partial<Pick<GitHub, "prStatus">>;
  worktrees: Pick<TaskWorktrees, "checkout" | "remove">;
  adapter: HarnessAdapter;
  agent: ResolvedAgentConfig;
  /** Syncs the harness files into the checkout, as QA does (MET-55). */
  prepare?: (worktree: string, runId: string) => Promise<Record<string, string>>;
  /** Told the checkout in use ("" once removed), so a crash can clean it up. */
  onWorktree?: (path: string) => void;
  /** Reads `base..head` from the checkout, or undefined when base is not an ancestor. */
  deltaDiff?: (worktree: string, base: string, head: string) => Promise<string | undefined>;
  /** Reads the paths `base..head` changes, or undefined when Git cannot list them. */
  deltaFiles?: (worktree: string, base: string, head: string) => Promise<Set<string> | undefined>;
  memory?: AgentMemory;
  /** Aborted by a pause: the reviewer is stopped and the checkout removed (D-041). */
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface ReviewRunResult {
  pr: PullRequest;
  verdict?: ReviewVerdict;
  /** The comment body, set with the verdict. */
  body?: string;
  tokens: TokenUsage;
  turns?: number;
  usageUnknown?: true;
  /** The reviewer's harness hit a usage limit: no verdict, no failure (MET-70). */
  limited?: boolean;
  /** `signal` stopped the run. Nothing is posted and no verdict is recorded. */
  cancelled?: boolean;
  /** A turn cap, timeout, stall or invalid JSON: not judged, so no review failure (MET-225). */
  notJudged?: "turn_cap" | "timeout" | "stalled" | "not_json";
  error?: string;
}

/**
 * One review of a part's PR at its head (MET-224, D-060). It checks the PR head out, puts
 * the diff in the prompt, runs the reviewer read-only, and returns the verdict and comment for the loop to settle.
 * The scratch checkout is never kept (D-041).
 */
export async function runReview(
  input: ReviewRunInput,
  deps: ReviewRunDeps,
): Promise<ReviewRunResult> {
  const { part, parent, pr } = input;
  const { agent } = deps;
  const log = deps.log ?? (() => {});
  const id = `${part.key}-review-pr${pr.number}`;
  let tokens: TokenUsage = emptyTokenUsage();
  let turns: number | undefined;
  let usageUnknown: true | undefined;
  let path: string | undefined;
  const cancelled = (): boolean => deps.signal?.aborted === true;
  try {
    const checkout = await deps.worktrees.checkout({
      issueKey: part.key,
      title: `pr ${pr.number}`,
      branch: pr.headRefName,
      sha: pr.headRefOid,
    });
    path = checkout.path;
    deps.onWorktree?.(path);
    if (cancelled()) return { pr, tokens, cancelled: true };
    let env: Record<string, string> | undefined;
    if (deps.prepare !== undefined) {
      try {
        env = await deps.prepare(path, id);
      } catch (error) {
        throw new Error(`harnessd sync into the worktree failed: ${message(error)}`);
      }
    }
    const diff = await deps.github.prDiff(pr.number);
    const current = await deps.github.findPrByHead(pr.headRefName);
    if (current?.number !== pr.number || current.headRefOid !== pr.headRefOid) {
      throw new Error(`PR #${pr.number} changed while reading its diff`);
    }
    let delta: string | undefined;
    const since = input.since;
    if (since !== undefined && since.sha !== pr.headRefOid) {
      const read = deps.deltaDiff ?? gitDelta;
      try {
        delta = await read(path, since.sha, pr.headRefOid);
      } catch (error) {
        log(`${part.key}: could not read the review delta: ${message(error)}`);
      }
    }
    const saved = (since?.findings ?? []).filter((finding) => finding.severity === "blocking");
    let reReview = input.reReview === true && delta !== undefined && since !== undefined;
    if (input.reReview === true && delta === undefined) {
      log(`${part.key}: no review delta, full review`);
    }
    let deltaFiles: ReadonlySet<string> = new Set();
    if (reReview && since !== undefined && delta !== undefined) {
      const readFiles = deps.deltaFiles ?? gitDeltaFiles;
      let files: Set<string> | undefined;
      try {
        files = await readFiles(path, since.sha, pr.headRefOid);
      } catch {
        files = undefined;
      }
      if (files === undefined) {
        // The change names are authoritative. Without them, a hunk-only fallback could let an
        // unchanged file's finding stay blocking, so the run reads the full review instead.
        reReview = false;
        delta = undefined;
        log(`${part.key}: no review delta, full review`);
      } else {
        deltaFiles = files;
      }
    }
    let ci: PullRequestCheck[] | undefined;
    if (deps.github.prStatus !== undefined) {
      try {
        ci = (await deps.github.prStatus(pr.number)).checks;
      } catch (error) {
        log(`${part.key}: could not read the CI for the review: ${message(error)}`);
      }
    }
    const proof = {
      ...(ci === undefined ? {} : { ci }),
      ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    };
    const prompt = reReview
      ? buildReReviewPrompt({
          agent,
          part,
          pr,
          delta: delta as string,
          diff,
          savedFindings: saved,
          ...proof,
          ...(deps.memory === undefined ? {} : { memory: deps.memory }),
        })
      : buildReviewPrompt({
          agent,
          part,
          parent,
          pr,
          diff,
          ...(delta === undefined ? {} : { delta }),
          ...(since === undefined ? {} : { earlierFindings: since.findings }),
          ...proof,
          ...(deps.memory === undefined ? {} : { memory: deps.memory }),
        });

    const task = buildReviewTask({
      id,
      title: `Review ${part.key}: PR #${pr.number}`,
      prompt,
      budgetMs: input.budgetMs,
      ...(input.maxTurns === undefined ? {} : { maxTurns: input.maxTurns }),
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
    });
    if (env !== undefined) task.env = env;
    if (cancelled()) return { pr, tokens, cancelled: true };

    const reply = await runForReply(deps.adapter, task, path);
    tokens = reply.tokens;
    turns = reply.turns;
    usageUnknown = reply.usageUnknown;
    if (cancelled())
      return { pr, tokens, cancelled: true, ...(turns === undefined ? {} : { turns }) };
    if (!reply.ok) {
      const notJudged =
        reply.reason === "turn_cap" || reply.reason === "stalled"
          ? reply.reason
          : reply.timeout === true
            ? "timeout"
            : undefined;
      return {
        pr,
        tokens,
        ...(turns === undefined ? {} : { turns }),
        ...(usageUnknown === undefined ? {} : { usageUnknown }),
        ...(reply.limited ? { limited: true } : {}),
        ...(notJudged === undefined ? {} : { notJudged }),
        error: reply.error,
      };
    }
    const parsed = reReview
      ? parseReReviewVerdict(reply.text, saved, part, deltaFiles, (line) =>
          log(`${part.key}: ${line}`),
        )
      : parseReviewVerdict(reply.text, { log: (line) => log(`${part.key}: ${line}`) });
    if (!parsed.ok) {
      return {
        pr,
        tokens,
        ...(turns === undefined ? {} : { turns }),
        ...(usageUnknown === undefined ? {} : { usageUnknown }),
        ...(parsed.kind === "not_json" ? { notJudged: "not_json" as const } : {}),
        error: `the review verdict was unusable: ${parsed.error}`,
      };
    }
    const body = formatReviewComment({
      part,
      parent,
      pr,
      verdict: parsed.verdict,
      ...(reReview ? { saved } : {}),
    });
    return {
      pr,
      verdict: parsed.verdict,
      body,
      tokens,
      ...(turns === undefined ? {} : { turns }),
      ...(usageUnknown === undefined ? {} : { usageUnknown }),
    };
  } catch (error) {
    return {
      pr,
      tokens,
      ...(turns === undefined ? {} : { turns }),
      ...(usageUnknown === undefined ? {} : { usageUnknown }),
      ...(cancelled() ? { cancelled: true } : { error: message(error) }),
    };
  } finally {
    // A review PR-head checkout is never kept, even when it has local changes (D-041).
    if (path !== undefined) {
      try {
        const result = await deps.worktrees.remove(path, { force: true });
        if (result.removed) deps.onWorktree?.("");
      } catch (error) {
        log(`${part.key}: could not remove ${path}: ${message(error)}`);
      }
    }
  }
}

// --- settling a review verdict (MET-225, D-014, D-046, D-052, D-059) ------------

/** A review that gave no usable verdict (MET-225, D-052). */
export type ReviewNotJudged = "turn_cap" | "timeout" | "stalled" | "not_json";

/** What a review settle did: send back, approve, ask a human, or retry. */
export type ReviewSettlement = "approved" | "sent_back" | "escalated" | "requeued" | "pending";

/** The Linear calls a review settle makes. A TaskSource satisfies it. */
export type ReviewLinear = Pick<TaskSource, "comment" | "moveTo">;

/**
 * A not-judged escalation a settle decided, with the reasons in order (MET-232, D-052). The
 * caller saves it before the first write, so a restart finishes the escalation instead of
 * counting the run again from an empty in-memory map.
 */
export interface ReviewEscalation {
  reasons: string[];
}

/** The settle writes a retry may skip, kept across ticks (D-058). */
export interface ReviewSettleSteps {
  done: string[];
  mark(step: string): void | Promise<void>;
  /**
   * Called with a not-judged escalation before its first comment or move (MET-232). The
   * caller saves the decision so a restart can finish it.
   */
  decide?(escalation: ReviewEscalation): void | Promise<void>;
}

export interface ReviewSettleInput {
  part: LinkedIssue;
  parent: Issue;
  pr: PullRequest;
  /** The judged verdict; unset when the run gave no verdict. */
  verdict?: ReviewVerdict;
  /**
   * The coordinator's decision on a changes_requested verdict (MET-243). The loop decides
   * before the settle and passes it in; a missing decision sends the findings back as a fix.
   */
  decision?: ReviewDecision;
  /** Why the run could not judge the head, when it could not (D-052). */
  notJudged?: ReviewNotJudged;
  /** A not-judged escalation a previous tick already decided (MET-232). */
  escalation?: ReviewEscalation;
  /**
   * The round cap this settlement already decided before the first write (MET-244, D-062).
   * A replay applies the cap escalation instead of asking the coordinator again.
   */
  roundCap?: boolean;
  /**
   * A settle from before MET-243 that had already escalated and stopped. The loop sets it so
   * only its remaining writes run; the parent comment is already in the done steps.
   */
  legacyEscalation?: boolean;
  /** The run's error, for the log line of a failed review. */
  error?: string;
  /** The GitHub review comment, when it was posted. */
  reviewUrl?: string;
  /** The reviewer harness this run used, so resolver 1 can pick the next one (D-048, D-095). */
  harness?: HarnessId;
}

export interface ReviewSettleDeps {
  linear: ReviewLinear;
  /** The clock of the Needs input record and resolver 1 (MET-440, D-095). Default: wall clock. */
  now?: () => Date;
  notifier: Notifier;
  /**
   * `limits.qa_max_failures`: failed review runs before a human is asked (D-014). It no
   * longer caps changes_requested rounds, which use `maxReviewRounds` (D-062).
   */
  maxFailures: number;
  /** `limits.max_review_rounds`: changes_requested rounds before the cap escalation (D-062). */
  maxReviewRounds: number;
  log?: (line: string) => void;
  /**
   * The steps a retry already finished, by the name the log gives them (D-058).
   * A retry skips a done step and a network error leaves the rest for the next tick.
   */
  steps?: ReviewSettleSteps;
  /**
   * Records the escalate decision's question as a card in the coordinator chat (MET-315).
   * Called once, after the escalation's writes; a retry whose record kept the step skips it.
   */
  onQuestion?: (input: {
    trigger: EscalationTrigger;
    question: string;
    options: string[];
    recommendation: string;
    parentKey: string;
    parentId: string;
    movedIssueIds: string[];
  }) => Promise<void>;
  /** Resolver 1's reviewer order; defaults to the fixed D-048 order (D-095). */
  reviewerOrder?: readonly HarnessId[];
}

/**
 * In-memory not-judged reviews per part, with the head they happened on and why (MET-225,
 * like D-052 for QA). A restart resets it, which costs at most one extra review run.
 */
const reviewNotJudgedRuns = new Map<string, { head: string; count: number; reasons: string[] }>();

/**
 * The one doubled-cap retry of a turn-capped review, per part and PR head (D-094). It lives
 * in memory like the not-judged count, so a restart costs at most one extra base-cap review.
 * `used` marks a retry that already ran: a later capped run on that head then counts as a
 * normal not-judged run.
 */
const reviewTurnCapRetries = new Map<string, { head: string; reason: string; used: boolean }>();

/** The retry marker for this part and head; a marker for another head is a new head, dropped. */
function turnCapRetryAt(
  partId: string,
  head: string,
): { head: string; reason: string; used: boolean } | undefined {
  const marker = reviewTurnCapRetries.get(partId);
  if (marker === undefined) return undefined;
  if (marker.head !== head) {
    reviewTurnCapRetries.delete(partId);
    return undefined;
  }
  return marker;
}

/** True when a review of this part at this head runs at double the reviewer cap (D-094). */
export function doubledReviewCap(partId: string, head: string): boolean {
  return turnCapRetryAt(partId, head) !== undefined;
}

/**
 * The parts with a capped-retry marker. The loop reads their state on each tick, so a part
 * that reaches Done clears the marker even without a shipped or split record (D-094).
 */
export function reviewTurnCapRetryParts(): string[] {
  return [...reviewTurnCapRetries.keys()];
}

/** Forgets the counted not-judged reviews and any capped retry; tests start clean with it. */
export function resetReviewNotJudged(): void {
  reviewNotJudgedRuns.clear();
  reviewTurnCapRetries.clear();
}

function nextNotJudged(
  partId: string,
  head: string,
  reason: string,
): { head: string; count: number; reasons: string[] } {
  const previous = reviewNotJudgedRuns.get(partId);
  const sameHead = previous?.head === head;
  return {
    head,
    count: sameHead ? (previous?.count ?? 0) + 1 : 1,
    reasons: sameHead ? [...(previous?.reasons ?? []), reason] : [reason],
  };
}

function clearNotJudged(partId: string): void {
  reviewNotJudgedRuns.delete(partId);
  reviewTurnCapRetries.delete(partId);
}

/** Forgets a part's in-memory review state: its not-judged count and its capped retry (D-094). */
export function clearReviewNotJudged(partId: string): void {
  clearNotJudged(partId);
}

function times(n: number): string {
  return n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
}

function notJudgedReason(notJudged: ReviewNotJudged, error: string | undefined): string {
  switch (notJudged) {
    case "timeout":
      return "timed out";
    case "stalled":
      return "stalled";
    case "turn_cap": {
      const cap = /turn cap \(\d+ turns\)/.exec(error ?? "");
      return cap?.[0] ?? "turn cap";
    }
    case "not_json": {
      const text = error ?? "unknown";
      const at = text.indexOf("not JSON: ");
      return `verdict not JSON: ${at === -1 ? oneLine(text) : text.slice(at + 10)}`;
    }
  }
}

/** One numbered blocking fix for the builder: `R1 (file:line) text` (MET-225). */
export function reviewFindingList(findings: readonly ReviewFinding[]): string[] {
  return findings
    .filter((finding) => finding.severity === "blocking")
    .map((finding, i) => {
      const line = `R${i + 1} (${finding.file}:${finding.line}) ${finding.text}`;
      return finding.evidence === undefined ? line : `${line} (not fixed: ${finding.evidence})`;
    });
}

/** The hint the coordinator's fix decision gives one `R<n>`, if it gives one (MET-243). */
function hintFor(decision: ReviewDecision | undefined, id: string): string | undefined {
  if (decision?.decision !== "fix") return undefined;
  return decision.hints.find((hint) => hint.id === id)?.hint;
}

/**
 * Applies one review (MET-243). A changes_requested verdict takes the coordinator's decision.
 * An `escalate` decision moves the part and parent to Needs input with one parent comment and
 * one notice. A `fix` decision sets `qaFeedback` with source `review`, the numbered findings
 * and each finding's hint, and moves the part to Ready, so its next run resumes the builder
 * with the hints (D-046). A missing decision is sent back as a fix with no hints. An approve
 * sends nothing back and leaves nits only in the PR comment. A failed run with no verdict, or
 * two not-judged reviews on one head, keep the earlier D-014 and D-052 rules. A review capped
 * at its base turns re-queues once at double the cap with no count; a second capped run goes
 * to Needs input with both caps, and no review failure is counted (D-094).
 *
 * A changes_requested round at or over `limits.max_review_rounds` escalates with no
 * coordinator run: one parent comment names the cap and the open findings, both issues move
 * to Needs input, one notice says `review round cap reached`, and both counts clear (D-062).
 *
 * A network error stops the writes and returns `pending` without changing any state; the
 * loop keeps the record for a retry and skips the steps already done (D-058).
 */
export async function settleReview(
  state: Pick<LoopState, "reviewFailures" | "reviewRunFailures" | "qaFeedback" | "needsInput"> & {
    harnessSwitch?: LoopState["harnessSwitch"];
    triage?: LoopState["triage"];
  },
  input: ReviewSettleInput,
  deps: ReviewSettleDeps,
): Promise<ReviewSettlement> {
  const { part, parent, pr } = input;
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
      // Only a persistent settlement has a record to retry. The direct callers have none,
      // so they keep the old write behavior and let the round go on (MET-230).
      if (retryNetwork && steps !== undefined && isNetworkError(error)) {
        stopped = true;
        return;
      }
      // A non-network failure is logged and the settle goes on.
    }
    await mark(what);
  };
  /** Every move to Needs input goes through the recorder (MET-440). */
  const toNeedsInput = needsInputRecorder({
    moveTo: (id, to) => deps.linear.moveTo(id, to),
    state: () => state,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  const escalate = async (
    reason: string,
    detail: string,
    comment: string,
    question?: {
      trigger: EscalationTrigger;
      question: string;
      options: string[];
      recommendation: string;
    },
  ): Promise<ReviewSettlement> => {
    await safely(`comment on ${parent.key}`, () =>
      deps.linear.comment(parent.id, `**harnessd review**: ${comment}\n`),
    );
    // The record names the part, so the parent's reason names its child (MET-440).
    const why = {
      reason: upperFirst(detail),
      next: question === undefined ? NEXT_STEP.reviewRetry(part.key, parent.key) : NEXT_STEP.answer,
    };
    await safely(`move ${parent.key} to Needs input`, () => toNeedsInput(parent, why));
    await safely(`move ${part.key} to Needs input`, () => toNeedsInput(part, why));
    if (stopped) return "pending";
    // The escalate decision's question becomes a card in the coordinator chat (MET-315,
    // D-062). It runs once per settle and before the notice, so the chat sink sees the card
    // and does not add a second item (D-095). A retry marks the step, so it never records two.
    if (question !== undefined && !done.has("record the question")) {
      try {
        await deps.onQuestion?.({
          trigger: question.trigger,
          question: question.question,
          options: [...question.options],
          recommendation: question.recommendation,
          parentKey: parent.key,
          parentId: parent.id,
          movedIssueIds: [parent.id, part.id],
        });
      } catch (error) {
        log(`could not record the question in the coordinator chat: ${message(error)}`);
      }
      await mark("record the question");
    }
    await safely("send the notice", () =>
      deps.notifier.notify({
        kind: "needs_input",
        issue: { key: parent.key, url: parent.url },
        prs: [{ number: pr.number, url: pr.url }],
        headSha: pr.headRefOid,
        reason,
        detail,
      }),
    );
    if (stopped) return "pending";
    delete state.reviewFailures[part.id];
    if (state.reviewRunFailures !== undefined) delete state.reviewRunFailures[part.id];
    delete state.qaFeedback[part.id];
    if (state.harnessSwitch !== undefined) {
      // Needs input ends any harness switch for the part and the parent (D-048).
      delete state.harnessSwitch[part.id];
      delete state.harnessSwitch[parent.id];
    }
    clearNotJudged(part.id);
    clearAutoResolved(state, part.id);
    log(`${part.key}: ${detail}, Needs input`);
    return "escalated";
  };

  const blocking = (input.verdict?.findings ?? []).filter(
    (finding) => finding.severity === "blocking",
  );

  /** The comment, detail and reason a not-judged escalation sends, from its saved reasons. */
  const notJudgedEscalation = (reasons: readonly string[]) => {
    const head = pr.headRefOid.slice(0, 7);
    const both = reasons.join("; ");
    return {
      reason: "review not judged twice",
      detail: `review was not judged twice on ${part.key} PR #${pr.number} at ${head}: ${both}. No review failure counted.`,
      comment: `the review was not judged twice on ${part.key} [PR #${pr.number}](${pr.url}) at \`${head}\`: ${both}. No review failure counted. A human decides (D-052).`,
    };
  };

  // A previous tick decided this not-judged escalation and saved it before its writes
  // (MET-232). Apply the saved reasons; a restart emptied the in-memory count, so counting
  // again would drop the escalation.
  if (input.escalation !== undefined) {
    const saved = notJudgedEscalation(input.escalation.reasons);
    return escalate(saved.reason, saved.detail, saved.comment);
  }

  // A settle from before MET-243 had already escalated: finish its remaining writes. The
  // parent comment is in the done steps, so this only moves the issues and sends the notice,
  // and no decision runs and no comment posts twice.
  if (input.legacyEscalation === true) {
    return escalate(
      "review needs input after the upgrade",
      `the review settle on ${part.key} escalated before the upgrade and its writes stopped`,
      `the review settle on ${part.key} [PR #${pr.number}](${pr.url}) escalated before the upgrade. Finishing it now (D-059).`,
    );
  }

  /**
   * Saves a not-judged escalation before its first write, then moves both issues to Needs
   * input (MET-232). A decide that cannot save keeps every write back.
   */
  const escalateNotJudged = async (reasons: readonly string[]): Promise<ReviewSettlement> => {
    // Resolver 1 (D-095): a turn-capped review is re-queued once per part and head on the
    // next reviewer harness at the doubled cap, instead of asking the owner. A later
    // not-judged run on the same head falls through to the D-052 escalation.
    const resolved = resolveReviewTurnCap({
      state,
      partId: part.id,
      partKey: part.key,
      head: pr.headRefOid,
      reasons,
      ...(input.harness === undefined ? {} : { currentHarness: input.harness }),
      ...(deps.reviewerOrder === undefined ? {} : { order: deps.reviewerOrder }),
      now: deps.now?.() ?? new Date(),
    });
    if (resolved !== undefined) {
      log(`${part.key}: ${resolved.action}`);
      await safely("send the resolved notice", () =>
        deps.notifier.notify({
          kind: "notice",
          issue: { key: parent.key, url: parent.url, id: parent.id },
          part: part.key,
          prs: [{ number: pr.number, url: pr.url }],
          headSha: pr.headRefOid,
          reason: "review not judged on a turn cap",
          detail: `${part.key}: ${resolved.action}`,
          resolved: { action: resolved.action },
          nextStep: "No action needed; the coordinator re-queued the review.",
        }),
      );
      return "requeued";
    }
    const escalation: ReviewEscalation = { reasons: [...reasons] };
    // Save the decision before the first write, so a restart replays it (MET-232).
    try {
      await steps?.decide?.(escalation);
    } catch (error) {
      // Without a saved decision a restart would lose the escalation: write nothing.
      log(`could not save the not-judged escalation: ${message(error)}`);
      return "pending";
    }
    const saved = notJudgedEscalation(escalation.reasons);
    return escalate(saved.reason, saved.detail, saved.comment);
  };

  if (input.notJudged !== undefined) {
    const reason = notJudgedReason(input.notJudged, input.error);
    const retry = turnCapRetryAt(part.id, pr.headRefOid);
    // Resolver 1 already re-queued this part and head once (D-095). A later not-judged result
    // on that same head goes to Needs input instead of starting another retry, even after a
    // restart: the persisted bound is the guard, not the in-memory retry marker.
    if (autoResolvedTurnCap(state, part.id, pr.headRefOid)) {
      const reasons = retry !== undefined && !retry.used ? [retry.reason, reason] : [reason];
      return await escalateNotJudged(reasons);
    }
    if (input.notJudged === "turn_cap") {
      if (retry === undefined) {
        // The base cap was hit: retry this head once at double the cap, with no count (D-094).
        // The doubled run starts a fresh D-052 count: an earlier not-judged run on this head
        // (for example a timeout) must not carry over into the retry's own result.
        reviewNotJudgedRuns.delete(part.id);
        reviewTurnCapRetries.set(part.id, { head: pr.headRefOid, reason, used: false });
        const turns = /turn cap \((\d+) turns\)/.exec(reason)?.[1];
        const doubled = turns === undefined ? "double the cap" : `${Number(turns) * 2} turns`;
        log(`${part.key}: review hit its ${reason}, retrying once at ${doubled}`);
        return "requeued";
      }
      if (!retry.used) {
        // The doubled-cap run was capped too: both caps go to Needs input (D-094).
        return await escalateNotJudged([retry.reason, reason]);
      }
      // After the retry, a capped run on this head counts as a normal not-judged run (D-094).
    } else if (retry !== undefined && !retry.used) {
      // The doubled-cap run failed another way: it is the first D-052 entry (D-094).
      retry.used = true;
    }
    const counted = nextNotJudged(part.id, pr.headRefOid, reason);
    if (counted.count >= 2) return await escalateNotJudged(counted.reasons);
    reviewNotJudgedRuns.set(part.id, counted);
    log(`${part.key}: review not judged (${reason}), re-queued`);
    return "requeued";
  }

  if (input.verdict === undefined) {
    // The doubled-cap retry already ran, so a later capped run on this head counts normally
    // (D-094). A limited or cancelled run returns before the settle and never reaches this.
    const retry = turnCapRetryAt(part.id, pr.headRefOid);
    if (retry !== undefined) retry.used = true;
    // A failed run is not a review round: it has its own count and its own cap (D-014, D-062).
    const failures = (state.reviewRunFailures?.[part.id] ?? 0) + 1;
    if (failures >= deps.maxFailures) {
      return escalate(
        `review failed ${times(failures)}`,
        `review failed ${times(failures)} on ${part.key}`,
        `the review failed ${times(failures)} on ${part.key} [PR #${pr.number}](${pr.url}), so this needs a human (D-014). ${part.key} and ${parent.key} are in Needs input.\n\n${oneLine(input.error ?? "no verdict")}`,
      );
    }
    state.reviewRunFailures ??= {};
    state.reviewRunFailures[part.id] = failures;
    log(`${part.key}: review failed (${oneLine(input.error ?? "no verdict")}), re-queued`);
    return "requeued";
  }

  // A judged verdict clears the not-judged count for this part (D-052) and any resolver bound.
  clearNotJudged(part.id);
  clearAutoResolved(state, part.id);

  if (input.verdict.decision === "approve") {
    // Keep both counts until the part is Done or escalated (MET-230): an approval does not
    // erase the failure rule or the round count set on earlier rounds (D-014, D-062).
    const feedback = state.qaFeedback[part.id];
    if (feedback?.source === "review") delete state.qaFeedback[part.id];
    log(`${part.key}: review approved, PR #${pr.number}`);
    return "approved";
  }

  // A changes_requested verdict counts one review round, apart from failed review runs (D-062).
  const rounds = (state.reviewFailures[part.id] ?? 0) + 1;
  const round = `round ${rounds} of ${deps.maxReviewRounds}`;

  // The cap applies only to a new settlement, or to a cap the loop already saved. A saved
  // coordinator decision, including the fix for a started legacy send-back, is honored on
  // replay even when the round count now sits at or over the cap (MET-244, D-062).
  if (input.roundCap === true || (input.decision === undefined && rounds >= deps.maxReviewRounds)) {
    const lines = reviewFindingList(blocking);
    return escalate(
      "review round cap reached",
      `review round cap reached on ${part.key}: the review sent it back ${times(rounds)}`,
      [
        `${round} on ${part.key} [PR #${pr.number}](${pr.url}): review round cap reached`,
        "",
        `The review sent ${part.key} back ${times(rounds)} and reached \`limits.max_review_rounds\` (${deps.maxReviewRounds}).`,
        "Open findings:",
        ...lines.map((line) => `- ${line}`),
      ].join("\n"),
    );
  }

  const decision = input.decision;

  // The coordinator asks the human only under a D-011 trigger (MET-243, D-059). The parent
  // comment carries the trigger, the question, the options and the recommendation.
  if (decision?.decision === "escalate") {
    return escalate(
      `review needs input on ${part.key}`,
      `review ${round} on ${part.key} needs a human (${decision.trigger})`,
      [
        `${round} on ${part.key} PR #${pr.number}: escalate (\`${decision.trigger}\`)`,
        "",
        `Trigger: ${ESCALATION_TRIGGER_LABELS[decision.trigger]}`,
        `Question: ${decision.question}`,
        "Options:",
        ...decision.options.map((option) => `- ${option}`),
        `Recommendation: ${decision.recommendation}`,
      ].join("\n"),
      {
        trigger: decision.trigger,
        question: decision.question,
        options: [...decision.options],
        recommendation: decision.recommendation,
      },
    );
  }

  const lines = reviewFindingList(blocking);
  const hints: ReviewFixHint[] = [];
  for (const [i] of blocking.entries()) {
    const id = `R${i + 1}`;
    const hint = hintFor(decision, id);
    if (hint !== undefined) hints.push({ id, hint });
  }
  const feedback: QaFeedback = {
    source: "review",
    prUrl: pr.url,
    failing: lines,
  };
  if (input.reviewUrl !== undefined) feedback.reviewUrl = input.reviewUrl;
  if (hints.length > 0) feedback.hints = hints;
  const body = [
    `**harnessd review**: changes requested on [PR #${pr.number}](${pr.url}) (${round}, D-014). Back to Ready so the builder fixes these findings.`,
    "",
    ...lines.map((line) => `- ${line}`),
  ].join("\n");
  await safely(`comment on ${part.key}`, () => deps.linear.comment(part.id, `${body}\n`));
  await safely(`re-queue ${part.key}`, () => deps.linear.moveTo(part.id, "Ready"));
  // One parent comment per round, with each finding and its hint, so the owner can follow
  // the loop without a chat session (MET-243).
  const parentBody = [
    `${round} on ${part.key} PR #${pr.number}: fix`,
    "",
    ...lines.map((line, i) => {
      const hint = hintFor(decision, `R${i + 1}`);
      return hint === undefined ? `- ${line}` : `- ${line}\n  hint: ${hint}`;
    }),
  ].join("\n");
  await safely(`comment on ${parent.key}`, () =>
    deps.linear.comment(parent.id, `**harnessd review**: ${parentBody}\n`),
  );
  if (stopped) return "pending";
  state.qaFeedback[part.id] = feedback;
  state.reviewFailures[part.id] = rounds;
  log(
    `${part.key}: review changes requested, sent back with ${blocking.length} finding${blocking.length === 1 ? "" : "s"}`,
  );
  return "sent_back";
}
