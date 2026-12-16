// The workflow as Project data: a fixed stage set in a fixed order, with validation and
// weakening checks (D-101, D-103). The stage ids and their kinds live in code because each
// kind needs loop logic; the loop reads a pinned version of these stages.
import { isRecord } from "./record.ts";
import { kindOf, type RoleKind, type RoleMap, type RoleName, resolveRoles } from "./roles.ts";

/** The fixed stage ids, in their fixed order (D-101, D-103). */
export const WORKFLOW_STAGE_IDS = [
  "grill",
  "plan",
  "build",
  "review",
  "qa",
  "babysit",
  "merge_gate",
] as const;
export type WorkflowStageId = (typeof WORKFLOW_STAGE_IDS)[number];
/** Short alias for the fixed stage id. */
export type StageId = WorkflowStageId;
/** The fixed order of every stage id. */
export const STAGE_ORDER: readonly WorkflowStageId[] = WORKFLOW_STAGE_IDS;

/** The fixed kind for each stage id: no stage id maps to advisor yet (D-101, D-103). */
export const STAGE_KINDS: Readonly<Record<WorkflowStageId, RoleKind>> = {
  grill: "coordinator",
  plan: "coordinator",
  build: "builder",
  review: "reviewer",
  qa: "qa",
  babysit: "coordinator",
  merge_gate: "coordinator",
};

/** The role kinds a stage role may have: grill and plan also take an architect (D-109). */
export function stageRoleKinds(id: WorkflowStageId): readonly RoleKind[] {
  return id === "grill" || id === "plan" ? ["architect", "coordinator"] : [STAGE_KINDS[id]];
}

/** The stages every workflow must hold. Only review and qa are optional (D-103). */
export const REQUIRED_STAGES: readonly WorkflowStageId[] = [
  "grill",
  "plan",
  "build",
  "babysit",
  "merge_gate",
];

/** The fixed pass value each stage id takes, except merge_gate's two choices. */
export const STAGE_PASS: Readonly<Record<WorkflowStageId, readonly string[]>> = {
  grill: ["no_escalation"],
  plan: ["plan_check"],
  build: ["shipped"],
  review: ["approve"],
  qa: ["all_items"],
  babysit: ["merge_ready"],
  merge_gate: ["auto", "human"],
};

/** `scope` uses the D-084 per-part choice: only review and qa take it. */
export const STAGE_WHEN = ["always", "scope"] as const;
export type StageWhen = (typeof STAGE_WHEN)[number];

export const STAGE_ON_FAIL = ["coordinator", "needs_input"] as const;
export type StageOnFail = (typeof STAGE_ON_FAIL)[number];

/** One workflow stage (D-103). */
export interface WorkflowStage {
  id: WorkflowStageId;
  kind: RoleKind;
  /** An effective role whose kind equals this stage's kind. Absent keeps the preset. */
  role?: RoleName;
  when: StageWhen;
  pass: string;
  /** Optional; absent keeps today's value for the stage. */
  maxRounds?: number;
  onFail: StageOnFail;
}
/** Short alias for one workflow stage. */
export type Stage = WorkflowStage;

/** Version 1 of the workflow, built into code (D-103): all seven stages in fixed order. */
export const DEFAULT_WORKFLOW: readonly WorkflowStage[] = [
  {
    id: "grill",
    kind: "coordinator",
    when: "always",
    pass: "no_escalation",
    onFail: "needs_input",
  },
  {
    id: "plan",
    kind: "coordinator",
    when: "always",
    pass: "plan_check",
    onFail: "needs_input",
  },
  {
    id: "build",
    kind: "builder",
    when: "always",
    pass: "shipped",
    onFail: "needs_input",
  },
  {
    id: "review",
    kind: "reviewer",
    when: "scope",
    pass: "approve",
    onFail: "coordinator",
  },
  {
    id: "qa",
    kind: "qa",
    when: "scope",
    pass: "all_items",
    onFail: "coordinator",
  },
  {
    id: "babysit",
    kind: "coordinator",
    when: "always",
    pass: "merge_ready",
    onFail: "needs_input",
  },
  {
    id: "merge_gate",
    kind: "coordinator",
    when: "always",
    pass: "auto",
    onFail: "needs_input",
  },
];

/** The version number of the workflow built into code. */
export const DEFAULT_WORKFLOW_VERSION = 1;

/** The fixed stage ids as a set, for quick membership checks. */
export function isWorkflowStageId(value: string): value is WorkflowStageId {
  return (WORKFLOW_STAGE_IDS as readonly string[]).includes(value);
}

export type WorkflowValidation = { ok: true } | { ok: false; field: string; message: string };

function fail(field: string, message: string): WorkflowValidation {
  return { ok: false, field, message };
}

function allowedText(allowed: readonly string[]): string {
  return allowed.map((value) => `"${value}"`).join(" or ");
}

/** The maxRounds rule for one stage id: a range for build, qa and babysit, else one value. */
const MAX_ROUNDS: Readonly<Record<WorkflowStageId, { min: number; max: number }>> = {
  grill: { min: 1, max: 1 },
  plan: { min: 2, max: 2 },
  build: { min: 1, max: 5 },
  review: { min: 1, max: 1 },
  qa: { min: 1, max: 5 },
  babysit: { min: 1, max: 5 },
  merge_gate: { min: 1, max: 1 },
};

/**
 * Validates a workflow stage list (D-103). The field path uses the config validator's style,
 * such as `stages[2].role`. `roles` is the effective role map from GET /api/roles; unset
 * uses the five preset roles.
 */
export function validateWorkflow(stages: unknown, roles?: RoleMap): WorkflowValidation {
  if (!Array.isArray(stages)) return fail("stages", "stages must be a list.");
  const roleMap = roles ?? resolveRoles({});
  const seen = new Set<WorkflowStageId>();
  let lastOrder = -1;
  for (let i = 0; i < stages.length; i++) {
    const raw: unknown = stages[i];
    const prefix = `stages[${i}]`;
    if (!isRecord(raw)) return fail(prefix, "A stage must be an object.");
    if (raw.kind === "advisor") {
      return fail(`${prefix}.kind`, "advisor has no stage logic yet");
    }
    const idValue = raw.id;
    if (typeof idValue !== "string" || !isWorkflowStageId(idValue)) {
      return fail(`${prefix}.id`, `Unknown stage id "${String(idValue)}".`);
    }
    const id = idValue;
    if (seen.has(id)) return fail(`${prefix}.id`, `Stage "${id}" is listed twice.`);
    seen.add(id);
    const expectedKind = STAGE_KINDS[id];
    if (raw.kind !== expectedKind) {
      return fail(`${prefix}.kind`, `Stage "${id}" must have kind "${expectedKind}".`);
    }
    const order = STAGE_ORDER.indexOf(id);
    if (order <= lastOrder) {
      return fail(`${prefix}.id`, `Stages must follow the fixed order: ${STAGE_ORDER.join(", ")}.`);
    }
    lastOrder = order;

    if (raw.role !== undefined) {
      if (typeof raw.role !== "string" || raw.role.trim() === "") {
        return fail(`${prefix}.role`, "role must name an effective role.");
      }
      const roleKind = kindOf(raw.role, roleMap);
      if (roleKind === undefined) {
        return fail(`${prefix}.role`, `No effective role is named "${raw.role}".`);
      }
      if (!stageRoleKinds(id).includes(roleKind)) {
        return fail(
          `${prefix}.role`,
          `Role "${raw.role}" has kind "${roleKind}", but stage "${id}" needs kind ${allowedText(stageRoleKinds(id))}.`,
        );
      }
    }

    if (raw.when !== "always" && raw.when !== "scope") {
      return fail(`${prefix}.when`, `when must be ${allowedText(STAGE_WHEN)}.`);
    }
    if (raw.when === "scope" && id !== "review" && id !== "qa") {
      return fail(`${prefix}.when`, `Only review and qa may use when "scope".`);
    }

    const allowedPass = STAGE_PASS[id];
    if (typeof raw.pass !== "string" || !allowedPass.includes(raw.pass)) {
      return fail(`${prefix}.pass`, `pass must be ${allowedText(allowedPass)} for "${id}".`);
    }

    if (raw.maxRounds !== undefined) {
      const range = MAX_ROUNDS[id];
      if (
        typeof raw.maxRounds !== "number" ||
        !Number.isInteger(raw.maxRounds) ||
        raw.maxRounds < range.min ||
        raw.maxRounds > range.max
      ) {
        const expected = range.min === range.max ? `${range.min}` : `${range.min} to ${range.max}`;
        return fail(`${prefix}.maxRounds`, `maxRounds must be ${expected} for "${id}".`);
      }
    }

    const allowedOnFail: readonly StageOnFail[] =
      id === "review" || id === "qa" ? ["coordinator", "needs_input"] : ["needs_input"];
    if (
      typeof raw.onFail !== "string" ||
      !(allowedOnFail as readonly string[]).includes(raw.onFail)
    ) {
      return fail(`${prefix}.onFail`, `onFail must be ${allowedText(allowedOnFail)} for "${id}".`);
    }
  }
  for (const id of REQUIRED_STAGES) {
    if (!seen.has(id)) return fail("stages", `Missing required stage "${id}".`);
  }
  return { ok: true };
}

function stagesById(stages: readonly WorkflowStage[]): Map<WorkflowStageId, WorkflowStage> {
  const map = new Map<WorkflowStageId, WorkflowStage>();
  for (const stage of stages) map.set(stage.id, stage);
  return map;
}

/**
 * The stages a change weakens (D-103): a removed review or qa stage, a review or qa `when`
 * that changes from always to scope, or a merge_gate `pass` that changes from human to
 * auto. Returns their ids in fixed stage order.
 */
export function weakenedStages(
  from: readonly WorkflowStage[],
  to: readonly WorkflowStage[],
): WorkflowStageId[] {
  const before = stagesById(from);
  const after = stagesById(to);
  const weak = new Set<WorkflowStageId>();
  for (const id of ["review", "qa"] as const) {
    const old = before.get(id);
    if (old === undefined) continue;
    const now = after.get(id);
    if (now === undefined) {
      weak.add(id);
      continue;
    }
    if (old.when === "always" && now.when === "scope") weak.add(id);
  }
  const oldGate = before.get("merge_gate");
  const newGate = after.get("merge_gate");
  if (oldGate?.pass === "human" && newGate?.pass === "auto") weak.add("merge_gate");
  return STAGE_ORDER.filter((id) => weak.has(id));
}

function normalizedStage(stage: WorkflowStage): Record<string, unknown> {
  return {
    id: stage.id,
    kind: stage.kind,
    role: stage.role ?? null,
    when: stage.when,
    pass: stage.pass,
    maxRounds: stage.maxRounds ?? null,
    onFail: stage.onFail,
  };
}

/**
 * The stage ids whose definition differs between two workflows, including added or removed
 * stages, in fixed stage order. Used for history and ctl answers.
 */
export function changedStages(
  from: readonly WorkflowStage[],
  to: readonly WorkflowStage[],
): WorkflowStageId[] {
  const before = stagesById(from);
  const after = stagesById(to);
  return STAGE_ORDER.filter((id) => {
    const old = before.get(id);
    const now = after.get(id);
    if (old === undefined || now === undefined) return old !== now;
    return JSON.stringify(normalizedStage(old)) !== JSON.stringify(normalizedStage(now));
  });
}
