// The workflow reads and the one write the Workflow view makes (D-101, D-103, MET-1081):
// GET workflow, GET workflow/history and POST workflow/undo. The view never edits stages;
// the coordinator does that from chat or ctl. A selected Project reads its own routes under
// /api/projects/<name>/; the legacy loop reads the unscoped ones.
import {
  changedStages,
  presetRolesOfKind,
  STAGE_ORDER,
  type WorkflowChangeView,
  type WorkflowHistoryView,
  type WorkflowStage,
  type WorkflowStageId,
  type WorkflowVersionView,
  type WorkflowView,
} from "@harnessd/shared";
import { ApiError, request } from "../api.ts";
import { scopedPath } from "./projects.ts";

/** The route for the Project, or the unscoped route in the legacy layout. */
export function workflowPath(
  project: string | undefined,
  rest: "" | "/history" | "/undo" = "",
): string {
  return scopedPath(`/api/workflow${rest}`, project);
}

export const readWorkflow = (project: string | undefined): Promise<WorkflowView> =>
  request<WorkflowView>(workflowPath(project));

export const readWorkflowHistory = (project: string | undefined): Promise<WorkflowHistoryView> =>
  request<WorkflowHistoryView>(workflowPath(project, "/history"));

/** An undo's answer. A network or 5xx error throws; the view shows its error state. */
export type UndoAnswer =
  | { kind: "saved"; change: WorkflowChangeView }
  | { kind: "weakens_gate"; stages: WorkflowStageId[]; message: string }
  | { kind: "stale_workflow"; current: number | undefined }
  | { kind: "nothing_to_undo" };

/**
 * POST workflow/undo with the version the owner saw. `ownerConfirmed` is sent only for the
 * owner's own confirm after a weakens_gate answer. It never retries.
 */
export async function undoWorkflow(
  project: string | undefined,
  revision: number,
  ownerConfirmed = false,
): Promise<UndoAnswer> {
  let res: Response;
  try {
    res = await fetch(workflowPath(project, "/undo"), {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ revision, ...(ownerConfirmed ? { ownerConfirmed: true } : {}) }),
    });
  } catch {
    throw new Error("The daemon is not reachable. Check that harnessd run is running.");
  }
  const body = (await res.json().catch(() => undefined)) as
    | (Partial<WorkflowChangeView> & {
        error?: string;
        message?: string;
        stages?: unknown;
        current?: unknown;
      })
    | undefined;
  if (res.ok) return { kind: "saved", change: body as WorkflowChangeView };
  if (res.status === 409) {
    if (body?.error === "weakens_gate") {
      const stages = Array.isArray(body.stages)
        ? (body.stages.filter((s) => typeof s === "string") as WorkflowStageId[])
        : [];
      return { kind: "weakens_gate", stages, message: body.message ?? "" };
    }
    if (body?.error === "stale_workflow") {
      return {
        kind: "stale_workflow",
        current: typeof body.current === "number" ? body.current : undefined,
      };
    }
    if (body?.error === "nothing_to_undo") return { kind: "nothing_to_undo" };
  }
  throw new ApiError(res.status, body?.message ?? `HTTP ${res.status}`, body?.error);
}

/** Each stage's name in the product's words. */
export const STAGE_LABEL: Readonly<Record<WorkflowStageId, string>> = {
  grill: "Grill",
  plan: "Plan",
  build: "Build",
  review: "Review",
  qa: "QA",
  babysit: "Babysit",
  merge_gate: "Merge gate",
};

/** One row of the stage list: a stage, or the fixed slot of a removed review or QA stage. */
export type StageRow = { id: WorkflowStageId; stage: WorkflowStage | undefined };

/**
 * The stage list in the fixed order. Only review and QA can be removed (D-103); each keeps
 * its slot as a row with no stage, so the order reads the same across versions.
 */
export function stageRows(stages: readonly WorkflowStage[]): StageRow[] {
  const byId = new Map(stages.map((s) => [s.id, s]));
  return STAGE_ORDER.flatMap((id): StageRow[] => {
    const stage = byId.get(id);
    if (stage !== undefined) return [{ id, stage }];
    return id === "review" || id === "qa" ? [{ id, stage: undefined }] : [];
  });
}

/** The stage's role: its own, else the preset role of its kind (D-101, D-109). */
export function stageRole(stage: WorkflowStage): string {
  if (stage.role !== undefined) return stage.role;
  if (stage.id === "grill" || stage.id === "plan") return "architect, else coordinator";
  return presetRolesOfKind(stage.kind).join(" or ");
}

export const WHEN_TEXT = { always: "Always", scope: "By part scope" } as const;
export const ON_FAIL_TEXT = { coordinator: "Back to the coordinator", needs_input: "Needs input" };
/** A pass value in words: "all_items" reads "all items". */
export const passText = (pass: string): string => pass.replaceAll("_", " ");

/** True for version 1, the workflow built into code. */
export const isBuiltIn = (version: { version: number }): boolean => version.version === 1;

/** The stage ids a version changed, from either field an older daemon sends. */
export const changedOf = (entry: WorkflowVersionView): WorkflowStageId[] =>
  entry.changedStages ?? entry.changed ?? [];

/**
 * The version an undo entry restored, or undefined for an edit. An undo records the
 * restored version's own basedOn (D-103), so the entry's basedOn skips back past the version
 * before it; the restored version is the basedOn of that version before it.
 */
export function restoredBy(
  entry: WorkflowVersionView,
  versions: readonly WorkflowVersionView[],
): number | undefined {
  if (entry.version <= 1 || entry.basedOn === entry.version - 1) return undefined;
  return versions.find((v) => v.version === entry.version - 1)?.basedOn;
}

/** What an undo of the current version would do: the version it makes and the stages it changes. */
export interface UndoPlan {
  creates: number;
  restores: number;
  stages: WorkflowStageId[];
}

/** The undo of `current`, or undefined when there is nothing to undo (version 1). */
export function undoPlan(
  current: WorkflowView,
  versions: readonly WorkflowVersionView[],
): UndoPlan | undefined {
  if (isBuiltIn(current) || current.basedOn < 1) return undefined;
  const target = versions.find((v) => v.version === current.basedOn);
  if (target === undefined) return undefined;
  return {
    creates: current.version + 1,
    restores: target.version,
    stages: changedStages(current.stages, target.stages),
  };
}

/** The history newest first. */
export const newestFirst = (versions: readonly WorkflowVersionView[]): WorkflowVersionView[] =>
  [...versions].sort((a, b) => b.version - a.version);
