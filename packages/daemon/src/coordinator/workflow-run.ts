// Resolves a parent's pinned workflow stages into the settings the loop uses (D-101, D-103,
// MET-1078). Version 1 is the built-in default and resolves to today's loop.
import {
  DEFAULT_WORKFLOW,
  DEFAULT_WORKFLOW_VERSION,
  type RoleName,
  type StageOnFail,
  type StageWhen,
  type WorkflowStage,
  type WorkflowStageId,
} from "@harnessd/shared";
import { BABYSIT_MAX_FIXES } from "./babysit.ts";

/** Default failed build attempts before Needs input (D-014, same as MAX_RUN_ATTEMPTS). */
export const DEFAULT_BUILD_MAX_ROUNDS = 2;
/** Default QA failures before Needs input when the config key is absent. */
export const DEFAULT_QA_MAX_FAILURES = 2;

/** Explicit stage roles, by stage. Undefined keeps the preset/kind pick. */
export interface WorkflowRoles {
  grill?: RoleName;
  plan?: RoleName;
  build?: RoleName;
  review?: RoleName;
  qa?: RoleName;
  babysit?: RoleName;
  mergeGate?: RoleName;
}

/** One parent's pinned workflow resolved for the loop. */
export interface ResolvedWorkflow {
  version: number;
  stages: readonly WorkflowStage[];
  hasReview: boolean;
  hasQa: boolean;
  reviewWhen: StageWhen;
  qaWhen: StageWhen;
  reviewOnFail: StageOnFail;
  qaOnFail: StageOnFail;
  mergeGatePass: "auto" | "human";
  roles: WorkflowRoles;
  /** Build run attempts before Needs input. */
  buildMaxRounds: number;
  /** QA failures before Needs input; the stage maxRounds wins over the config key. */
  qaMaxRounds: number;
  /** Babysit fixes per part before Needs input. */
  babysitMaxRounds: number;
}

export interface ResolveWorkflowOptions {
  /** The workflow version number; default 1. */
  version?: number;
  /** The config key `limits.qa_max_failures`, used when the qa stage sets no maxRounds. */
  qaMaxFailures?: number;
}

function stageOf(stages: readonly WorkflowStage[], id: WorkflowStageId): WorkflowStage | undefined {
  return stages.find((stage) => stage.id === id);
}

/** Resolves one stage list (a pinned workflow version) into the loop's effective settings. */
export function resolveWorkflow(
  stages: readonly WorkflowStage[],
  options: ResolveWorkflowOptions = {},
): ResolvedWorkflow {
  const version = options.version ?? DEFAULT_WORKFLOW_VERSION;
  const list = stages.length > 0 ? stages : DEFAULT_WORKFLOW;
  const grill = stageOf(list, "grill");
  const plan = stageOf(list, "plan");
  const build = stageOf(list, "build");
  const review = stageOf(list, "review");
  const qa = stageOf(list, "qa");
  const babysit = stageOf(list, "babysit");
  const mergeGate = stageOf(list, "merge_gate");
  const roles: WorkflowRoles = {};
  if (grill?.role !== undefined) roles.grill = grill.role;
  if (plan?.role !== undefined) roles.plan = plan.role;
  if (build?.role !== undefined) roles.build = build.role;
  if (review?.role !== undefined) roles.review = review.role;
  if (qa?.role !== undefined) roles.qa = qa.role;
  if (babysit?.role !== undefined) roles.babysit = babysit.role;
  if (mergeGate?.role !== undefined) roles.mergeGate = mergeGate.role;
  return {
    version,
    stages: list,
    hasReview: review !== undefined,
    hasQa: qa !== undefined,
    reviewWhen: review?.when ?? "scope",
    qaWhen: qa?.when ?? "scope",
    reviewOnFail: review?.onFail ?? "coordinator",
    qaOnFail: qa?.onFail ?? "coordinator",
    mergeGatePass: mergeGate?.pass === "human" ? "human" : "auto",
    roles,
    buildMaxRounds: build?.maxRounds ?? DEFAULT_BUILD_MAX_ROUNDS,
    qaMaxRounds: qa?.maxRounds ?? options.qaMaxFailures ?? DEFAULT_QA_MAX_FAILURES,
    babysitMaxRounds: babysit?.maxRounds ?? BABYSIT_MAX_FIXES,
  };
}
