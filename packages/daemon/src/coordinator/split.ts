// Turns a split plan into Linear sub-issues, idempotently. See docs/LOOP.md.
import {
  type AgentLevel,
  type BudgetSize,
  type Call,
  type Issue,
  isAreaLabel,
  isPresetRoleName,
  kindOf,
  type LinkedIssue,
  type QaConfig,
  type RoleMap,
  type RoleName,
} from "@harnessd/shared";
import { parseDoneWhen, replaceDoneWhen } from "../linear/parse.ts";
import type { ProjectRepo } from "../project/loops.ts";
import type { TaskSource } from "../tasks/source.ts";
import { protectedFiles } from "./merge.ts";
import { formatOwnerGate } from "./owner-gate.ts";
import type { PartQa, PartReview, PlanPart, PlanProject } from "./plan.ts";
import {
  type EffectiveScope,
  effectiveScope,
  readRoleLabel,
  type ScopeWorkflow,
} from "./scope-labels.ts";

/** The role of a sub-issue: a planned part, or the QA part harnessd adds. */
export type SubIssueRole = RoleName;

/** Every sub-issue harnessd creates starts with this, so the loop can find its own. */
export const PART_MARKER_PREFIX = "harnessd part: ";

/** `<role>` or `<role>-<n>` for any role name (D-101). */
const MARKER = /^harnessd part: ([a-z][a-z0-9-]{0,31}?)(?:-(\d+))?[ \t]*$/m;

/** The repo a part body names: `**Repo**: <name> (<origin slug>)` (MET-454, D-097). */
const REPO_LINE = /^\s*\*\*Repo\*\*:\s*([^\s(]+)/m;
/** The level a part body names: `**Level**: junior|senior` (MET-1073). */
const LEVEL_LINE = /^\s*\*\*Level\*\*\s*:\s*(junior|senior)\s*$/im;

/** The level a part body names. A body with no Level line reads as senior (MET-1073). */
export function readPartLevel(description: string): AgentLevel {
  return LEVEL_LINE.exec(description)?.[1]?.toLowerCase() === "junior" ? "junior" : "senior";
}

/**
 * The repo name a part body names. A body with no Repo line runs in the working repo, so an
 * older part still works (MET-454, D-097).
 */
export function readPartRepo(description: string): string | undefined {
  return REPO_LINE.exec(description)?.[1];
}

export interface PartMarker {
  /** The part id: `<role>` or `<role>-<n>`, or `qa`. */
  id: string;
  role: SubIssueRole;
}

/**
 * The first line of a sub-issue body, e.g. `harnessd part: backend`. Plain text rather than an
 * HTML comment, because Linear rewrites descriptions and may drop comments.
 */
export function partMarker(id: string): string {
  return `${PART_MARKER_PREFIX}${id}`;
}

export function readPartMarker(description: string, roles?: RoleMap): PartMarker | undefined {
  const match = MARKER.exec(description);
  if (!match?.[1]) return undefined;
  const role = match[1];
  if (roles === undefined ? !isPresetRoleName(role) : roles[role] === undefined) return undefined;
  const n = match[2];
  return { id: n === undefined ? role : `${role}-${n}`, role };
}

/** The role name a part marker line names, even when config has no such role (D-110). */
export function readPartMarkerRole(description: string): string | undefined {
  return MARKER.exec(description)?.[1];
}

/** Marker ids for a plan: the first part of a role is `<role>`, later ones `<role>-2`, ... */
export function partIds(parts: readonly PlanPart[]): string[] {
  const seen = new Map<RoleName, number>();
  return parts.map((part) => {
    const n = (seen.get(part.role) ?? 0) + 1;
    seen.set(part.role, n);
    return n === 1 ? part.role : `${part.role}-${n}`;
  });
}

const SECTION_HEADER = /^\s*(?:#{1,6}\s*)?\*{0,2}([A-Za-z][A-Za-z ]*?)\*{0,2}\s*:?\s*\*{0,2}\s*$/;
const SECTION_START = /^\s*(?:#{1,6}\s|\*\*[^*]+\*\*)/;

/** The text under a `**Why**` / `## Why` header, up to the next section. Empty when absent. */
export function extractSection(body: string, name: string): string {
  const lines = body.split(/\r?\n/);
  const wanted = name.toLowerCase();
  const start = lines.findIndex(
    (line) => SECTION_HEADER.exec(line)?.[1]?.trim().toLowerCase() === wanted,
  );
  if (start === -1) return "";
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (SECTION_START.test(line)) break;
    out.push(line);
  }
  return out.join("\n").trim();
}

/** The body without the named sections, their headers and their text. Other lines stay. */
export function withoutSections(body: string, names: readonly string[]): string {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const out: string[] = [];
  let skipping = false;
  for (const line of body.split(/\r?\n/)) {
    const header = SECTION_HEADER.exec(line)?.[1]?.trim().toLowerCase();
    if (header !== undefined && wanted.has(header)) {
      skipping = true;
      continue;
    }
    if (skipping && SECTION_START.test(line)) {
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").trim();
}

/** The items of a bullet-list section, as `- item` or `* item`. Empty when absent. */
export function sectionList(section: string): string[] {
  const out: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const match = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) out.push(match[1]);
  }
  return out;
}

/** The text of each checklist line in a `Done when` section, checked or not. */
export function sectionChecklist(section: string): string[] {
  const out: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const match = /^\s*[-*]\s*\[[ xX]\]\s*(.+?)\s*$/.exec(line);
    if (match?.[1]) out.push(match[1]);
  }
  return out;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function doneWhenChecklist(issue: Issue, suffix = ""): string {
  if (issue.doneWhen.length === 0) return `- [ ] Matches ${issue.key} as written${suffix}`;
  return issue.doneWhen.map((d) => `- [ ] ${d.text}${suffix}`).join("\n");
}

/** QA runs at the parent's size, capped at M: an L parent's QA is still one M task. */
export function qaSize(parent: Issue): BudgetSize {
  return parent.size === "S" ? "S" : "M";
}

/** The grill calls a part names, by 1-based number or question text (D-044). */
export function resolvePartCalls(part: PlanPart, calls: readonly Call[]): Call[] {
  const out: Call[] = [];
  for (const ref of part.calls ?? []) {
    const match =
      typeof ref === "number" ? calls[ref - 1] : calls.find((c) => c.question.trim() === ref);
    if (match !== undefined && !out.includes(match)) out.push(match);
  }
  return out;
}

/** The parent's Done-when items a part covers, copied as text (MET-160). */
export function partDoneWhen(parent: Issue, part: PlanPart): string[] {
  if (parent.doneWhen.length === 0) return [`Matches ${parent.key} as written`];
  const out: string[] = [];
  for (const n of part.doneWhen) {
    const item = parent.doneWhen[n - 1];
    if (item !== undefined) out.push(item.text);
  }
  // The plan check proves that the numbers are in range. A hand-made part may still be
  // empty: it then carries the issue as written, like QA does.
  return out.length === 0 ? [`Matches ${parent.key} as written`] : out;
}

/** Body of a builder sub-issue: the part's fixed brief (MET-160). */
export function formatPartDescription(
  parent: Issue,
  part: PlanPart,
  id: string,
  calls: readonly Call[] = [],
  repos: readonly ProjectRepo[] = [],
): string {
  const why = extractSection(parent.description, "Why") || `Part of ${parent.key}.`;
  const decisions = part.decisions ?? [];
  const partCalls = resolvePartCalls(part, calls);
  // A part from before these fields, or a hand-made plan, gets repo QA and a review (D-084).
  const qa: PartQa = part.qa ?? "repo";
  const review: PartReview = part.review ?? "yes";
  const level: AgentLevel = part.level ?? "senior";
  // The repo the part runs in: its plan field, else the working repo (MET-454, D-097).
  const repoName = part.repo ?? repos[0]?.name;
  const repo = repoName === undefined ? undefined : repos.find((entry) => entry.name === repoName);
  const lines = [
    partMarker(id),
    `Part of [${parent.key}](${parent.url}): ${parent.title}. Role: ${part.role}.`,
    "",
    ...(repoName === undefined
      ? []
      : [`**Repo**: ${repoName}${repo?.origin === undefined ? "" : ` (${repo.origin})`}`, ""]),
    "**Goal**",
    part.goal,
    "",
    "**Done when**",
    ...partDoneWhen(parent, part).map((text) => `- [ ] ${text}`),
    "",
    "**Files**",
    ...part.files.map((file) => `- ${file}`),
    "",
    ...((part.signatures ?? []).length > 0
      ? ["**Signatures**", ...(part.signatures ?? []).map((entry) => `- ${entry}`), ""]
      : []),
    "**Steps**",
    ...part.steps.map((step, i) => `${i + 1}. ${step}`),
    "",
    ...((part.tests ?? []).length > 0
      ? ["**Tests first**", ...(part.tests ?? []).map((entry, i) => `${i + 1}. ${entry}`), ""]
      : []),
    "**Verify**",
    ...part.verify.map((check) => `- \`${check.run}\` → ${check.expect}`),
    "",
    `**QA**: ${qa}`,
    `**Review**: ${review}`,
    `**Level**: ${level}`,
    "",
    ...(part.ownerGate === undefined ? [] : [formatOwnerGate(part.ownerGate), ""]),
    "**Out of scope**",
    part.outOfScope,
    "",
    ...((part.doNotTouch ?? []).length > 0
      ? ["**Do not touch**", ...(part.doNotTouch ?? []).map((entry) => `- ${entry}`), ""]
      : []),
  ];
  if (decisions.length > 0) {
    lines.push("**Decisions**");
    for (const decision of decisions) lines.push(`- ${decision.id}: ${decision.line}`);
    lines.push("");
  }
  if (partCalls.length > 0) {
    lines.push("**Grill calls**");
    for (const call of partCalls) lines.push(`- ${call.question} → ${call.answer}`);
    lines.push("");
  }
  lines.push(
    "**Why**",
    why,
    "",
    "**Spec links**",
    `- ${parent.key}`,
    "",
    `**Size**: ${part.size}`,
    "",
  );
  return lines.join("\n");
}

/** The line the self brief adds under the part marker (D-110). */
export const SELF_PLAN_LINE =
  "Built by harnessd on this issue: one builder, one branch, one PR (D-110).";

/** The header above the issue as filed in a self brief (D-110). */
export const ISSUE_AS_FILED = "**Issue as filed**";

/** The issue text as filed: after the `**Issue as filed**` line when present, else trimmed. */
export function originalDescription(description: string): string {
  const lines = description.split(/\r?\n/);
  const at = lines.findIndex((line) => line.trim() === ISSUE_AS_FILED);
  if (at === -1) return description.trim();
  return lines
    .slice(at + 1)
    .join("\n")
    .trim();
}

/** True when an issue body carries the held-plan self brief (D-110). */
export function isSelfDescription(description: string): boolean {
  return description.includes(SELF_PLAN_LINE);
}

/**
 * The body of an issue built on itself (D-110): the part brief above the issue as filed.
 * The brief is the plan's first part, with the Done-when items this issue covers.
 */
export function formatSelfDescription(input: {
  issue: Pick<Issue, "description">;
  /** The part as harnessd builds it: role and level are final. */
  part: PlanPart;
  /** The Done-when items this issue covers, as text. */
  doneWhen: readonly string[];
  /** The resolved grill calls of the part. */
  calls?: readonly Call[];
  repos?: readonly ProjectRepo[];
  /** True when siblings took items: the original's Done when becomes `doneWhen`. */
  narrow?: boolean;
}): string {
  const { part, doneWhen } = input;
  const decisions = part.decisions ?? [];
  const partCalls = resolvePartCalls(part, input.calls ?? []);
  const qa: PartQa = part.qa ?? "repo";
  const review: PartReview = part.review ?? "yes";
  const level: AgentLevel = part.level ?? "senior";
  const repos = input.repos ?? [];
  const repoName = part.repo ?? repos[0]?.name;
  const repo = repoName === undefined ? undefined : repos.find((entry) => entry.name === repoName);
  let original = originalDescription(input.issue.description);
  if (input.narrow === true && parseDoneWhen(original).length > 0) {
    original = replaceDoneWhen(original, [...doneWhen]);
  }
  const lines = [
    partMarker(part.role),
    `${SELF_PLAN_LINE} Role: ${part.role}.`,
    "",
    ...(repoName === undefined
      ? []
      : [`**Repo**: ${repoName}${repo?.origin === undefined ? "" : ` (${repo.origin})`}`, ""]),
    "**Goal**",
    part.goal,
    "",
    "**Done when**",
    ...doneWhen.map((item) => `- [ ] ${item}`),
    "",
    "**Files**",
    ...part.files.map((file) => `- ${file}`),
    "",
    ...((part.signatures ?? []).length > 0
      ? ["**Signatures**", ...(part.signatures ?? []).map((entry) => `- ${entry}`), ""]
      : []),
    "**Steps**",
    ...part.steps.map((step, i) => `${i + 1}. ${step}`),
    "",
    ...((part.tests ?? []).length > 0
      ? ["**Tests first**", ...(part.tests ?? []).map((entry, i) => `${i + 1}. ${entry}`), ""]
      : []),
    "**Verify**",
    ...part.verify.map((check) => `- \`${check.run}\` → ${check.expect}`),
    "",
    `**QA**: ${qa}`,
    `**Review**: ${review}`,
    `**Level**: ${level}`,
    "",
    ...(part.ownerGate === undefined ? [] : [formatOwnerGate(part.ownerGate), ""]),
    "**Out of scope**",
    part.outOfScope,
    "",
    ...((part.doNotTouch ?? []).length > 0
      ? ["**Do not touch**", ...(part.doNotTouch ?? []).map((entry) => `- ${entry}`), ""]
      : []),
  ];
  if (decisions.length > 0) {
    lines.push("**Decisions**");
    for (const decision of decisions) lines.push(`- ${decision.id}: ${decision.line}`);
    lines.push("");
  }
  if (partCalls.length > 0) {
    lines.push("**Grill calls**");
    for (const call of partCalls) lines.push(`- ${call.question} → ${call.answer}`);
    lines.push("");
  }
  lines.push(`**Size**: ${part.size}`, "", "---", "", ISSUE_AS_FILED, "", original);
  return `${lines.join("\n")}\n`;
}

/** The body of a sibling issue filed from an extra part of a plan (D-110). */
export function formatSiblingDescription(parent: Issue, part: PlanPart): string {
  const items = parent.doneWhen.length === 0 ? [oneLine(part.goal)] : partDoneWhen(parent, part);
  const lines = [
    "**Why**",
    extractSection(parent.description, "Why") || `Split from ${parent.key}.`,
    "",
    `Split from [${parent.key}](${parent.url}) by the architect: a separate outcome (D-110). harnessd grills and plans it on its own once it is Ready.`,
    "",
    `Outcome: ${oneLine(part.goal)}`,
    "",
    "**Done when**",
    ...items.map((item) => `- [ ] ${item}`),
    "",
    "**Spec links**",
    `- ${parent.key}`,
    "",
    `**Size**: ${part.size}`,
  ];
  return `${lines.join("\n")}\n`;
}

/** True when a child is a harnessd sub-issue of the old split path: marked, and not an issue built on itself. */
export function isHarnessdPart(child: { description: string }, roles?: RoleMap): boolean {
  return (
    readPartMarker(child.description, roles) !== undefined && !isSelfDescription(child.description)
  );
}

/** True when an issue groups other issues: it has a child that is not a harnessd part (D-110). */
export function isEpic(children: readonly { description: string }[], roles?: RoleMap): boolean {
  return children.some((child) => !isHarnessdPart(child, roles));
}

/**
 * The plan part for an issue built on itself (D-110): the role label or build stage role
 * wins, and a junior part with a protected file rises to senior.
 */
export async function selfPart(
  issue: Issue,
  part: PlanPart,
  options: SplitOptions = {},
): Promise<PlanPart> {
  const roleLabel = readRoleLabel(issue.labels, options.roles);
  const role: RoleName = options.roleOverride ?? roleLabel.role ?? part.role;
  if (
    options.roleOverride === undefined &&
    roleLabel.role !== undefined &&
    roleLabel.role !== part.role
  ) {
    const label = roleLabel.label ?? `role:${roleLabel.role}`;
    options.log?.(`${issue.key}: role label ${label} overrides plan role ${part.role}`);
  }
  const atSplit = await plannedLevel({ ...part, role }, options);
  if (atSplit.protectedFile !== undefined) {
    options.log?.(`${issue.key}: protected path ${atSplit.protectedFile}, level senior`);
  }
  return { ...part, role, level: atSplit.level };
}

/** The comment the loop posts when an issue is planned to build on itself (D-110). */
export function formatSelfPlanComment(input: {
  key: string;
  part: PlanPart;
  scope: EffectiveScope;
  siblings: readonly string[];
  workingRepo?: string;
  reason?: string;
  noLiveQa?: string;
}): string {
  const { key, part, scope } = input;
  const repo = part.repo ?? input.workingRepo;
  const lines = [
    `**harnessd plan**: one builder builds ${key} on this issue, on one branch with one PR (D-110).`,
    "",
    `- ${part.role} (${part.size})${repo === undefined ? "" : ` on ${repo}`}: ${oneLine(part.goal)}`,
    `  Files: ${part.files.join(", ") || "(none)"}`,
    `  Scope: ${formatScopeLine(scope, part.scopeReason)}`,
    ...(input.siblings.length > 0 ? [`- Siblings in Backlog: ${input.siblings.join(", ")}`] : []),
    "",
    ...(input.noLiveQa === undefined ? [] : [input.noLiveQa]),
    `Reason: ${input.reason?.trim() ? oneLine(input.reason) : "not given"}`,
  ];
  return `${lines.join("\n")}\n`;
}

/** Body of the QA sub-issue, which every part blocks. */
// D-110: the old split path. Only split records made before D-110 use it. Remove it with them.
export function formatQaDescription(parent: Issue, parts: readonly LinkedIssue[]): string {
  const keys = parts.map((p) => p.key).join(", ");
  return [
    partMarker("qa"),
    `QA for [${parent.key}](${parent.url}): ${parent.title}. Blocked by ${keys}.`,
    "",
    "**Why**",
    `Every "Done when" item of ${parent.key} is verified before merge (D-013).`,
    "",
    "**Done when**",
    doneWhenChecklist(parent, " (verified)"),
    "",
    "**Spec links**",
    `- ${parent.key}: ${parent.url}`,
    "",
    `**Size**: ${qaSize(parent)}`,
    "",
  ].join("\n");
}

/** Options of {@link splitIssue}. */
export interface SplitOptions {
  /** `merge.protected_paths`, for the review floor (D-011, D-084) and a part with no repo. */
  protectedPaths?: readonly string[];
  /**
   * The `merge.protected_paths` of one named Project repo, for the level floor (MET-1073).
   * Unset uses {@link protectedPaths}.
   */
  protectedPathsFor?: (repo: string) => readonly string[] | Promise<readonly string[]>;
  /** Receives one line per part raised to senior by a protected path (MET-1073). */
  log?: (line: string) => void;
  /** The Project repos a part names in its Repo line (MET-454, D-097). */
  repos?: readonly ProjectRepo[];
  /** The Project repos with their `[qa]` kind, for a `project` scope fallback (D-097). */
  project?: PlanProject;
  /** The Project's merged roles, to recognize custom part markers (D-101). */
  roles?: RoleMap;
  /** A build stage role that overrides the plan role (MET-1078). */
  roleOverride?: RoleName;
  /** The parent's pinned workflow scope policy (MET-1078). */
  workflow?: ScopeWorkflow;
}

/** The Linear calls a split makes. A TaskSource satisfies it. */
export type SplitLinear = Pick<
  TaskSource,
  "listChildren" | "createSubIssue" | "createBlocksRelation"
>;

export interface SplitResult {
  /** Backend and frontend sub-issues, in plan order (existing ones first when reused). */
  parts: LinkedIssue[];
  /** The effective review and QA scope of each part, in the order of `parts` (D-084). */
  scopes: EffectiveScope[];
  /** The QA sub-issue. Absent when every part has QA none (D-084). */
  qa?: LinkedIssue;
  /** The parts the QA sub-issue covers: the parts with a QA scope other than none. */
  qaParts: LinkedIssue[];
  /** Keys of the sub-issues this call created. */
  created: string[];
  /** Number of "blocks" relations this call created. */
  related: number;
}

/** True when the child is a work part (a builder role), not QA. */
export function isWorkPart(child: { description: string }, roles?: RoleMap): boolean {
  const marker = readPartMarker(child.description, roles);
  return marker !== undefined && kindOf(marker.role, roles) !== "qa";
}

/** True for Linear's Canceled state, whichever spelling the workflow uses. */
export function isCanceledState(state: string): boolean {
  const name = state.toLowerCase();
  return name === "canceled" || name === "cancelled";
}

/** True when a child is neither Done nor Canceled, so a split may reuse it (MET-216). */
export function isLiveChild(child: { state: string }): boolean {
  return child.state.toLowerCase() !== "done" && !isCanceledState(child.state);
}

/** The part's planned level, raised to senior when a junior part lists a protected path. */
export async function plannedLevel(
  part: PlanPart,
  options: SplitOptions,
): Promise<{ level: AgentLevel; protectedFile?: string }> {
  const planned: AgentLevel = part.level ?? "senior";
  if (planned !== "junior") return { level: planned };
  let protectedPaths = options.protectedPaths ?? [];
  if (part.repo !== undefined && options.protectedPathsFor !== undefined) {
    protectedPaths = await options.protectedPathsFor(part.repo);
  }
  const file = protectedFiles([...part.files], [...protectedPaths])[0];
  return file === undefined ? { level: "junior" } : { level: "senior", protectedFile: file };
}

/**
 * The old split path (D-110): creates one sub-issue per planned part and one QA sub-issue
 * that every part blocks.
 * Only split records made before D-110 use it. Remove it with them. */
// D-110: the old split path. Only split records made before D-110 use it. Remove it with them.
export async function splitIssue(
  parent: Issue,
  plan: readonly PlanPart[],
  linear: SplitLinear,
  children?: LinkedIssue[],
  calls: readonly Call[] = [],
  options: SplitOptions = {},
): Promise<SplitResult> {
  const existing = (children ?? (await linear.listChildren(parent.id))).filter(isLiveChild);
  const byMarker = new Map<string, LinkedIssue>();
  for (const child of existing) {
    const marker = readPartMarker(child.description, options.roles);
    if (marker && !byMarker.has(marker.id)) byMarker.set(marker.id, child);
  }
  const labels = parent.labels.filter(isAreaLabel);
  const created: string[] = [];

  // A valid `role:<name>` label on the parent wins over the plan role for every part of that
  // parent at split (D-101). It never changes a part's level or the protected-path floor.
  const roleLabel = readRoleLabel(parent.labels, options.roles);
  const roleOverride = options.roleOverride ?? roleLabel.role;
  const effectivePlan =
    roleOverride === undefined
      ? plan
      : plan.map((part) => (part.role === roleOverride ? part : { ...part, role: roleOverride }));
  const ids = partIds(effectivePlan);
  const parts: LinkedIssue[] = [];
  for (const [i, part] of effectivePlan.entries()) {
    const id = ids[i] ?? part.role;
    const reused = byMarker.get(id);
    if (reused !== undefined) {
      parts.push(reused);
      continue;
    }
    const atSplit = await plannedLevel(part, options);
    const child = await linear.createSubIssue(parent.id, {
      title: part.title,
      description: formatPartDescription(
        parent,
        { ...part, level: atSplit.level },
        id,
        calls,
        options.repos ?? [],
      ),
      state: "Ready",
      labels,
    });
    if (atSplit.protectedFile !== undefined) {
      options.log?.(`${child.key}: protected path ${atSplit.protectedFile}, level senior`);
    }
    const planRole = plan[i]?.role;
    if (roleLabel.role !== undefined && planRole !== undefined && planRole !== roleLabel.role) {
      const label = roleLabel.label ?? `role:${roleLabel.role}`;
      options.log?.(`${child.key}: role label ${label} overrides plan role ${planRole}`);
    }
    byMarker.set(id, child);
    parts.push(child);
    created.push(child.key);
  }
  // A recorded split passes no plan on the next tick: keep its live parts in the order the
  // caller gave, which is the record's plan order.
  if (plan.length === 0) {
    for (const child of existing) {
      if (isWorkPart(child, options.roles) && !parts.includes(child)) parts.push(child);
    }
  }
  if (parts.length === 0) throw new Error(`${parent.key}: nothing to split, the plan is empty`);

  const protectedPaths = options.protectedPaths ?? [];
  const scopes = parts.map((part) =>
    effectiveScope({
      body: part.description,
      labels: parent.labels,
      protectedPaths,
      ...(options.project === undefined ? {} : { project: options.project }),
      ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
    }),
  );
  const qaParts = parts.filter((_, i) => scopes[i]?.qa !== "none");
  // The QA sub-issue covers only the parts that have QA. With none of those, no QA sub-issue
  // is created; an existing one is kept (D-084).
  let qa = byMarker.get("qa");
  if (qa === undefined && qaParts.length > 0) {
    qa = await linear.createSubIssue(parent.id, {
      title: `QA: ${parent.title}`,
      description: formatQaDescription(parent, qaParts),
      state: "Ready",
      labels,
    });
    created.push(qa.key);
  }

  let related = 0;
  for (const part of qa === undefined ? [] : qaParts) {
    if (qa?.blockers.some((b) => b.id === part.id || b.key === part.key)) continue;
    if (qa === undefined) continue;
    await linear.createBlocksRelation(part.id, qa.id);
    related++;
  }
  // Parts of one parent run one after another: part n blocks part n+1. A split that was
  // interrupted gets the missing relations on the next tick (D-040).
  for (let i = 1; i < parts.length; i++) {
    const previous = parts[i - 1];
    const part = parts[i];
    if (previous === undefined || part === undefined) continue;
    if (part.blockers.some((b) => b.id === previous.id || b.key === previous.key)) continue;
    await linear.createBlocksRelation(previous.id, part.id);
    related++;
  }
  return { parts, scopes, ...(qa === undefined ? {} : { qa }), qaParts, created, related };
}

/**
 * The once-per-repo warning the first split note carries while the repo runs no live app
 * (MET-180). It points at the config key that turns live QA on.
 */
export const NO_LIVE_QA_NOTE =
  "QA runs no live app: .harnessd/config.toml has no [qa] kind (docs/CONFIG.md).";

/**
 * The line a split note adds when `qa.kind` is missing and the repo never warned, with the
 * time to record as `qaLiveWarned`. Undefined once kind is set or the warning went out.
 */
export function noLiveQaWarning(
  qa: Pick<QaConfig, "kind">,
  warnedAt: string | undefined,
  now: string,
): { line: string; warnedAt: string } | undefined {
  if (qa.kind !== undefined || warnedAt !== undefined) return undefined;
  return { line: NO_LIVE_QA_NOTE, warnedAt: now };
}

/** What the split note needs besides the result: the plan's reasons and the parent's labels. */
export interface SplitNoteScope {
  /** The planned parts in the order of `result.parts`; the reason of each is shown. */
  plan?: readonly PlanPart[];
  /** The name of the working repo, used for a part with no Repo line (MET-454). */
  workingRepo?: string;
  /** The Project's merged roles, to recognize custom part markers (D-101). */
  roles?: RoleMap;
}

/** One part's `review: <yes|no>, QA: <scope> — <reason>` text, with a label override shown. */
export function formatScopeLine(scope: EffectiveScope, reason?: string): string {
  const review =
    scope.reviewLabel === undefined || scope.review === scope.planReview
      ? scope.review
      : `${scope.review} (label ${scope.reviewLabel}; plan: ${scope.planReview})`;
  const qa =
    scope.qaLabel === undefined || scope.qa === scope.planQa
      ? scope.qa
      : `${scope.qa} (label ${scope.qaLabel}; plan: ${scope.planQa})`;
  const why = reason?.trim() ? ` — ${oneLine(reason)}` : "";
  return `review: ${review}, QA: ${qa}${why}`;
}

/**
 * The parent comment after a split that created something (MET-162). Each part names its
 * goal, files, and its review and QA choice with a reason (D-084); the QA line names the parts
 * it covers, or says there is no QA sub-issue. The note always ends with `Reason: <reason>`,
 * for a split and for a one-part plan. `noLiveQa` is the warning line that goes just before
 * the reason (MET-180).
 */
export function formatSplitComment(
  result: SplitResult,
  reason?: string,
  noLiveQa?: string,
  note: SplitNoteScope = {},
): string {
  const total = result.parts.length + (result.qa === undefined ? 0 : 1);
  const lines = [`**Coordinator split**: ${total} sub-issues.`, ""];
  for (const [i, part] of result.parts.entries()) {
    const role = readPartMarker(part.description, note.roles)?.role ?? "part";
    const goal = oneLine(extractSection(part.description, "Goal") || part.title);
    const files = sectionList(extractSection(part.description, "Files"));
    const repo = readPartRepo(part.description) ?? note.workingRepo;
    lines.push(
      `- ${part.key} ${role} (${part.size ?? "?"})${repo === undefined ? "" : ` on ${repo}`}: ${goal}`,
    );
    lines.push(`  Files: ${files.length > 0 ? files.join(", ") : "(none)"}`);
    const scope = result.scopes[i];
    if (scope !== undefined) {
      // A `project` choice that fell back to `repo` keeps no project reason (D-097).
      const fellBack =
        scope.qa !== "project" && (scope.planQa === "project" || scope.qaLabel === "qa:project");
      lines.push(
        `  Scope: ${formatScopeLine(scope, fellBack ? undefined : note.plan?.[i]?.scopeReason)}`,
      );
    }
  }
  lines.push(
    result.qa === undefined
      ? "- QA: none for every part, no QA sub-issue"
      : `- ${result.qa.key} qa (${result.qa.size ?? "?"}): blocked by ${result.qaParts.map((p) => p.key).join(", ")}`,
    "",
    ...(noLiveQa === undefined ? [] : [noLiveQa]),
    `Reason: ${reason?.trim() ? oneLine(reason) : "not given"}`,
  );
  return `${lines.join("\n")}\n`;
}
