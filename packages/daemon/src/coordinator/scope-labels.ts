// The review and QA scope of a part: the plan's choice, the parent's override labels, the
// docs-only skip and the protected-path floor (D-084, D-102). See docs/LOOP.md "Split".
import {
  kindOf,
  listRoleNames,
  type RoleKind,
  type RoleMap,
  type RoleName,
  type StageWhen,
} from "@harnessd/shared";
import { protectedFiles } from "./merge.ts";
import { type PartQa, type PartReview, type PlanProject, projectQaAllowed } from "./plan.ts";

const REVIEW_LABELS: Record<string, PartReview> = { "review:yes": "yes", "review:no": "no" };
const QA_LABELS: Record<string, PartQa> = {
  "qa:none": "none",
  "qa:verify": "verify",
  "qa:repo": "repo",
  "qa:project": "project",
};

/** The override labels of a parent. A group whose labels disagree is listed in `conflicts`. */
export interface ScopeLabels {
  review?: PartReview;
  qa?: PartQa;
  conflicts: Array<"review" | "qa">;
}

/**
 * Reads the six override labels, ignoring case and surrounding whitespace. Two labels of one
 * group that disagree cancel each other: the group is unset and named in `conflicts`.
 */
export function readScopeLabels(labels: readonly string[]): ScopeLabels {
  const review = new Set<PartReview>();
  const qa = new Set<PartQa>();
  for (const label of labels) {
    const name = label.trim().toLowerCase();
    const r = REVIEW_LABELS[name];
    if (r !== undefined) review.add(r);
    const q = QA_LABELS[name];
    if (q !== undefined) qa.add(q);
  }
  const out: ScopeLabels = { conflicts: [] };
  const [onlyReview] = [...review];
  const [onlyQa] = [...qa];
  if (review.size === 1 && onlyReview !== undefined) out.review = onlyReview;
  else if (review.size > 1) out.conflicts.push("review");
  if (qa.size === 1 && onlyQa !== undefined) out.qa = onlyQa;
  else if (qa.size > 1) out.conflicts.push("qa");
  return out;
}

/** Why a parent's `role:<name>` label cannot be applied (D-101). */
export type RoleLabelError =
  | { kind: "unknown"; label: string; role: string }
  | { kind: "not_builder"; label: string; role: string; roleKind: RoleKind }
  | { kind: "conflict"; labels: string[]; roles: string[] };

/** The read of a parent's `role:<name>` labels. */
export interface RoleLabelRead {
  /** The valid builder role the label names. */
  role?: RoleName;
  /** The label text that named it. */
  label?: string;
  /** Every builder role in role order, for an error comment. */
  builders: RoleName[];
  /** Why the label is invalid, when it is. */
  error?: RoleLabelError;
}

/**
 * Reads the parent's `role:<name>` labels, ignoring case and surrounding whitespace (D-084,
 * D-101). Unknown roles, roles that are not kind builder and two labels naming different roles
 * are errors; the same label twice is fine.
 */
export function readRoleLabel(labels: readonly string[], roles?: RoleMap): RoleLabelRead {
  const builders = listRoleNames(roles).filter((name) => kindOf(name, roles) === "builder");
  const found = labels
    .map((label) => label.trim())
    .filter((label) => /^role:/i.test(label))
    .map((label) => ({
      label,
      role: label.slice("role:".length).trim().toLowerCase(),
    }));
  if (found.length === 0) return { builders };
  const names = [...new Set(found.map((entry) => entry.role))];
  if (names.length > 1) {
    return {
      builders,
      error: {
        kind: "conflict",
        labels: found.map((entry) => entry.label),
        roles: names,
      },
    };
  }
  const first = found[0];
  if (first === undefined) return { builders };
  const role = names[0] ?? first.role;
  if (!builders.includes(role)) {
    const roleKind = kindOf(role, roles);
    return {
      builders,
      error:
        roleKind === undefined
          ? { kind: "unknown", label: first.label, role }
          : { kind: "not_builder", label: first.label, role, roleKind },
    };
  }
  return { role, label: first.label, builders };
}

/** One sentence saying why a role label is an error, naming the label (D-101). */
export function roleLabelErrorText(error: RoleLabelError): string {
  if (error.kind === "unknown") {
    return `The role label "${error.label}" names an unknown role "${error.role}".`;
  }
  if (error.kind === "not_builder") {
    return `The role label "${error.label}" names role "${error.role}", which is kind ${error.roleKind}, not builder.`;
  }
  const labels = error.labels.map((label) => `"${label}"`).join(" and ");
  return `The role labels ${labels} name different roles (${error.roles.join(", ")}); a role cannot be half-applied.`;
}

const QA_LINE = /^\s*\*\*QA\*\*\s*:\s*(none|verify|repo|project|tests|agent)\s*$/im;
const REVIEW_LINE = /^\s*\*\*Review\*\*\s*:\s*(yes|no)\s*$/im;

/**
 * The QA scope a part body names. `tests` reads as verify, `project` stays project, and
 * `agent` or a missing line reads as repo (D-084, D-097).
 */
export function readPartQa(body: string): PartQa {
  const word = QA_LINE.exec(body)?.[1]?.toLowerCase();
  if (word === "none" || word === "verify" || word === "project") return word;
  if (word === "tests") return "verify";
  return "repo";
}

/** The review a part body names. A missing line reads as yes. */
export function readPartReview(body: string): PartReview {
  return REVIEW_LINE.exec(body)?.[1]?.toLowerCase() === "no" ? "no" : "yes";
}

/** The repo paths under a part body's `**Files**` header. */
export function readPartFiles(body: string): string[] {
  const out: string[] = [];
  let inFiles = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*\*\*Files\*\*\s*:?\s*$/i.test(line)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^\s*(?:#{1,6}\s|\*\*[^*]+\*\*)/.test(line)) break;
    if (!inFiles) continue;
    const match = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) out.push(match[1].replace(/^`|`$/g, ""));
  }
  return out;
}

/** True when the part lists a Frontend role in its first lines. */
function isFrontendBody(body: string): boolean {
  return /\bRole:\s*frontend\b/i.test(body.split(/\r?\n/).slice(0, 3).join("\n"));
}

/** A part has no code when every file it lists is .md or .mdx and none is a protected path. */
export function isNoCodePart(files: readonly string[], protectedPaths: readonly string[]): boolean {
  if (files.length === 0) return false;
  if (!files.every((file) => /\.mdx?$/i.test(file.trim()))) return false;
  return protectedFiles([...files], [...protectedPaths]).length === 0;
}

/**
 * True when every file a PR changed is markdown or under `docs/`, and none matches a protected
 * path (D-102). No known files is not docs-only, so the review runs (fail closed).
 */
export function isDocsOnlyChange(
  files: readonly string[],
  protectedPaths: readonly string[],
): boolean {
  if (files.length === 0) return false;
  if (!files.every((file) => /\.mdx?$/i.test(file.trim()) || file.trim().startsWith("docs/"))) {
    return false;
  }
  return protectedFiles([...files], [...protectedPaths]).length === 0;
}

/** The scope the loop runs for one part, and where each choice came from. */
export interface EffectiveScope {
  review: PartReview;
  qa: PartQa;
  /** The plan's choice, read from the body. */
  planReview: PartReview;
  planQa: PartQa;
  /** The label that set the review or QA scope, when one did. */
  reviewLabel?: string;
  qaLabel?: string;
  /** Log lines (without the issue key) for the caller to log once. */
  notes: string[];
}

/** The stage policy of a parent's pinned workflow, as the scope rules read it (MET-1078). */
export interface ScopeWorkflow {
  hasReview: boolean;
  reviewWhen: StageWhen;
  hasQa: boolean;
  qaWhen: StageWhen;
}

export interface ScopeInput {
  /** The part's body. */
  body: string;
  /** The parent issue's labels. */
  labels: readonly string[];
  /** `merge.protected_paths`. */
  protectedPaths: readonly string[];
  /** The Project repos, so a `project` scope can fall back when it is not valid (D-097). */
  project?: PlanProject;
  /** The files the part's PR changed at its last ship, for the docs-only skip (D-102). */
  changedFiles?: readonly string[];
  /** The parent's pinned workflow stages, when the loop runs from one (MET-1078). */
  workflow?: ScopeWorkflow;
}

/**
 * The effective review and QA scope of a part: the body's choice, then the parent's labels,
 * then the protected-path floor. A label wins over the plan and over the qa_mode rules.
 * `review:no` beats the code floor but never the protected-path floor (D-011, D-084). A
 * docs-only change skips the review unless the parent has `review:yes` (D-102).
 */
export function effectiveScope({
  body,
  labels,
  protectedPaths,
  project,
  changedFiles,
  workflow,
}: ScopeInput): EffectiveScope {
  const planReview = readPartReview(body);
  const planQa = readPartQa(body);
  const found = readScopeLabels(labels);
  const notes: string[] = [];
  for (const group of found.conflicts) {
    notes.push(`conflicting ${group} labels, plan choice kept`);
  }
  let review = planReview;
  let qa = planQa;
  const out: EffectiveScope = { review, qa, planReview, planQa, notes };
  const qaAlways = workflow?.hasQa === true && workflow.qaWhen === "always";
  const reviewAlways = workflow?.hasReview === true && workflow.reviewWhen === "always";
  if (workflow !== undefined && !workflow.hasQa) {
    // No qa stage: every part is QA none (MET-1078).
    qa = "none";
  } else {
    let qaLabel: string | undefined;
    if (qaAlways && qa === "none") qa = "repo";
    if (found.qa !== undefined && !(qaAlways && found.qa === "none")) {
      qa = found.qa;
      qaLabel = `qa:${found.qa}`;
      if (isFrontendBody(body) && (qa === "none" || qa === "verify")) {
        notes.push(`label qa:${qa} overrides the frontend QA rule`);
      }
    }
    // A `project` scope needs two Project repos with a live app. Where it is not valid, or the
    // Project is not known, run the part's own repo app instead, with one line (D-097).
    if (qa === "project" && !projectQaAllowed(project)) {
      qa = "repo";
      notes.push(
        `${qaLabel ?? "plan"}: project QA needs two Project repos with [qa] kind, using repo`,
      );
    }
    if (qaLabel !== undefined) out.qaLabel = qaLabel;
  }
  if (workflow !== undefined && !workflow.hasReview) {
    // No review stage: every part is review no, except the protected-path floor and a
    // parent `review:yes` label, each with one log line (MET-1078).
    review = "no";
    if (found.review === "yes") {
      review = "yes";
      out.reviewLabel = "review:yes";
      notes.push("review:yes label, review forced");
    }
  } else if (reviewAlways) {
    // `when: always` ignores the D-084 plan choice and scope labels that turn review off.
    review = "yes";
    if (found.review === "yes") out.reviewLabel = "review:yes";
  } else {
    if (found.review !== undefined) {
      review = found.review;
      out.reviewLabel = `review:${found.review}`;
    } else if (
      review === "yes" &&
      changedFiles !== undefined &&
      isDocsOnlyChange(changedFiles, protectedPaths)
    ) {
      review = "no";
      notes.push("docs-only change, review skipped");
    }
  }
  if (review === "no" && protectedFiles(readPartFiles(body), [...protectedPaths]).length > 0) {
    review = "yes";
    notes.push(
      out.reviewLabel === undefined
        ? "touches a protected path, review kept"
        : `label ${out.reviewLabel} ignored: touches a protected path, review kept`,
    );
  }
  out.review = review;
  out.qa = qa;
  return out;
}
