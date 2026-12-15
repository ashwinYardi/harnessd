// The workflow store (D-103, MET-1077): `<project>/state/workflow.json`, or
// `<repo>/.harnessd/state/workflow.json` in the legacy layout. Version 1 is built into code;
// the file is written only when an edit is saved, and versions are never deleted.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  changedStages,
  DEFAULT_WORKFLOW,
  DEFAULT_WORKFLOW_VERSION,
  type RoleMap,
  type RoleName,
  resolveRoles,
  STAGE_ORDER,
  validateWorkflow,
  type WorkflowStage,
  type WorkflowStageId,
  weakenedStages,
} from "@harnessd/shared";
import { withFileLock } from "../config/edit.ts";
import { writeJsonAtomic } from "../control/files.ts";
import { loopStateDir, parseWorkflowPins } from "./state.ts";

/** The stored record of one workflow version. */
export interface WorkflowVersion {
  version: number;
  at: string;
  by: string;
  basedOn: number;
  ownerConfirmed?: boolean;
  stages: WorkflowStage[];
}

/** The shape of `state/workflow.json`. */
export interface WorkflowFile {
  current: number;
  versions: WorkflowVersion[];
}

/** One version with the stage ids changed from the version before it. */
export interface WorkflowHistoryVersion extends WorkflowVersion {
  changedStages: WorkflowStageId[];
  changed: WorkflowStageId[];
}

/** The answer of a saved edit or an undo. */
export interface WorkflowChange extends WorkflowVersion {
  changedStages: WorkflowStageId[];
  changed: WorkflowStageId[];
}

export type WorkflowErrorCode =
  | "invalid_workflow"
  | "stale_workflow"
  | "weakens_gate"
  | "nothing_to_undo";

/** A refused workflow operation: the route maps its code and status to the API answer. */
export class WorkflowStoreError extends Error {
  readonly status: 400 | 409;
  readonly code: WorkflowErrorCode;
  readonly field: string | undefined;
  readonly stages: WorkflowStageId[] | undefined;
  readonly current: number | undefined;

  constructor(
    status: 400 | 409,
    code: WorkflowErrorCode,
    message: string,
    details: {
      field?: string;
      stages?: WorkflowStageId[];
      current?: number;
    } = {},
  ) {
    super(message);
    this.name = "WorkflowStoreError";
    this.status = status;
    this.code = code;
    this.field = details.field;
    this.stages = details.stages;
    this.current = details.current;
  }
}

export type WorkflowRoles = RoleMap | (() => RoleMap | Promise<RoleMap>) | undefined;

export interface WorkflowStoreOptions {
  /** The Project folder when a Project lists the repo (D-091). */
  projectDir?: string;
  /** The effective roles the validator checks role names against. */
  roles?: WorkflowRoles;
  /** Default Date.now. */
  now?: () => Date;
  /** Explicit file path, for tests; otherwise derived from repoDir and projectDir. */
  file?: string;
}

export interface WorkflowStore {
  readonly file: string;
  current(): Promise<WorkflowVersion>;
  /** Alias of current, for callers that read one version. */
  getCurrent(): Promise<WorkflowVersion>;
  getVersion(version: number): Promise<WorkflowVersion | undefined>;
  history(): Promise<WorkflowHistoryVersion[]>;
  set(
    stages: unknown,
    revision: number,
    ownerConfirmed: boolean | undefined,
    by: string,
  ): Promise<WorkflowChange>;
  undo(revision: number, ownerConfirmed: boolean | undefined, by: string): Promise<WorkflowChange>;
}

/** The file path for one Project or the legacy layout (D-091, D-103). */
export function workflowStorePath(repoDir: string, projectDir?: string): string {
  return join(loopStateDir(repoDir, projectDir), "workflow.json");
}

/** Version 1 from code, used when no file exists yet. */
export const BUILTIN_WORKFLOW_AT = new Date(0).toISOString();
export const BUILTIN_WORKFLOW_BY = "harnessd";

export function defaultWorkflowVersion(): WorkflowVersion {
  return {
    version: DEFAULT_WORKFLOW_VERSION,
    at: BUILTIN_WORKFLOW_AT,
    by: BUILTIN_WORKFLOW_BY,
    basedOn: 0,
    stages: DEFAULT_WORKFLOW.map((stage) => ({ ...stage })),
  };
}

function cloneVersion(version: WorkflowVersion): WorkflowVersion {
  return {
    ...version,
    stages: version.stages.map((stage) => ({ ...stage })),
  };
}

function cloneStages(stages: readonly WorkflowStage[]): WorkflowStage[] {
  return stages.map((stage) => ({ ...stage }));
}

function isVersion(value: unknown): value is WorkflowVersion {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.version === "number" &&
    typeof record.at === "string" &&
    typeof record.by === "string" &&
    typeof record.basedOn === "number" &&
    Array.isArray(record.stages)
  );
}

function parseFile(text: string, file: string): WorkflowFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `workflow store ${file} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    typeof (raw as Record<string, unknown>).current !== "number" ||
    !Array.isArray((raw as Record<string, unknown>).versions) ||
    !(raw as WorkflowFile).versions.every(isVersion)
  ) {
    throw new Error(`workflow store ${file} has an invalid shape.`);
  }
  const state = raw as WorkflowFile;
  return {
    current: state.current,
    versions: state.versions.map(cloneVersion),
  };
}

async function resolveRolesValue(roles: WorkflowRoles): Promise<RoleMap> {
  if (roles === undefined) return resolveRoles({});
  return typeof roles === "function" ? await roles() : roles;
}

function changeView(version: WorkflowVersion, changed: readonly WorkflowStageId[]): WorkflowChange {
  const list = [...changed];
  return {
    ...cloneVersion(version),
    changedStages: list,
    changed: [...list],
  };
}

/**
 * Creates the workflow store for one repo or Project. With no file, reads answer version 1
 * from code and write nothing; the first edit writes version 1 and the new version together.
 */
export function createWorkflowStore(
  repoOrOptions:
    | string
    | {
        repoDir?: string;
        projectDir?: string;
        roles?: WorkflowRoles;
        now?: () => Date;
        file?: string;
      },
  projectOrOptions?: string | WorkflowStoreOptions,
): WorkflowStore {
  let file: string;
  let roles: WorkflowRoles;
  let now: () => Date;
  if (typeof repoOrOptions === "string") {
    const options: WorkflowStoreOptions =
      typeof projectOrOptions === "string"
        ? { projectDir: projectOrOptions }
        : (projectOrOptions ?? {});
    file = options.file ?? workflowStorePath(repoOrOptions, options.projectDir);
    roles = options.roles;
    now = options.now ?? (() => new Date());
  } else {
    if (repoOrOptions.file !== undefined) file = repoOrOptions.file;
    else if (repoOrOptions.repoDir !== undefined) {
      file = workflowStorePath(repoOrOptions.repoDir, repoOrOptions.projectDir);
    } else if (repoOrOptions.projectDir !== undefined) {
      file = join(repoOrOptions.projectDir, "state", "workflow.json");
    } else {
      throw new Error("createWorkflowStore needs a repoDir, projectDir or file.");
    }
    roles = repoOrOptions.roles;
    now = repoOrOptions.now ?? (() => new Date());
  }

  async function load(): Promise<{ state: WorkflowFile; exists: boolean }> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          state: { current: DEFAULT_WORKFLOW_VERSION, versions: [defaultWorkflowVersion()] },
          exists: false,
        };
      }
      throw error;
    }
    return { state: parseFile(text, file), exists: true };
  }

  function currentOf(state: WorkflowFile): WorkflowVersion {
    const found = state.versions.find((version) => version.version === state.current);
    if (found === undefined) {
      throw new Error(`workflow store ${file} has no version ${state.current}.`);
    }
    return found;
  }

  function historyOf(state: WorkflowFile): WorkflowHistoryVersion[] {
    const sorted = [...state.versions].sort((a, b) => a.version - b.version);
    return sorted.map((version, index) => {
      const previous = index === 0 ? undefined : sorted[index - 1];
      const changed = previous === undefined ? [] : changedStages(previous.stages, version.stages);
      return {
        ...cloneVersion(version),
        changedStages: changed,
        changed: [...changed],
      };
    });
  }

  async function snapshot(): Promise<WorkflowFile> {
    return (await load()).state;
  }

  return {
    file,
    async current() {
      const state = await snapshot();
      return cloneVersion(currentOf(state));
    },
    async getCurrent() {
      const state = await snapshot();
      return cloneVersion(currentOf(state));
    },
    async getVersion(version) {
      const state = await snapshot();
      const found = state.versions.find((entry) => entry.version === version);
      return found === undefined ? undefined : cloneVersion(found);
    },
    async history() {
      return historyOf(await snapshot());
    },
    async set(stages, revision, ownerConfirmed, by) {
      return withFileLock(file, async () => {
        const { state } = await load();
        if (revision !== state.current) {
          throw new WorkflowStoreError(
            409,
            "stale_workflow",
            `The workflow is at version ${state.current}, not ${revision}. Reload and edit again.`,
            { current: state.current },
          );
        }
        const validation = validateWorkflow(stages, await resolveRolesValue(roles));
        if (!validation.ok) {
          throw new WorkflowStoreError(400, "invalid_workflow", validation.message, {
            field: validation.field,
          });
        }
        const nextStages = cloneStages(stages as WorkflowStage[]);
        const previous = currentOf(state);
        const weak = weakenedStages(previous.stages, nextStages);
        if (weak.length > 0 && ownerConfirmed !== true) {
          throw new WorkflowStoreError(
            409,
            "weakens_gate",
            `This edit weakens the workflow (${weak.join(", ")}). Confirm it with the owner first.`,
            { stages: weak },
          );
        }
        const nextVersion = previous.version + 1;
        const record: WorkflowVersion = {
          version: nextVersion,
          at: now().toISOString(),
          by,
          basedOn: previous.version,
          ...(ownerConfirmed === true ? { ownerConfirmed: true } : {}),
          stages: nextStages,
        };
        const next: WorkflowFile = {
          current: nextVersion,
          versions: [...state.versions, record],
        };
        await writeJsonAtomic(file, next);
        return changeView(record, changedStages(previous.stages, nextStages));
      });
    },
    async undo(revision, ownerConfirmed, by) {
      return withFileLock(file, async () => {
        const { state } = await load();
        if (revision !== state.current) {
          throw new WorkflowStoreError(
            409,
            "stale_workflow",
            `The workflow is at version ${state.current}, not ${revision}. Reload and edit again.`,
            { current: state.current },
          );
        }
        const current = currentOf(state);
        const target =
          current.version === DEFAULT_WORKFLOW_VERSION || current.basedOn < 1
            ? undefined
            : state.versions.find((entry) => entry.version === current.basedOn);
        if (target === undefined) {
          throw new WorkflowStoreError(
            409,
            "nothing_to_undo",
            current.version === DEFAULT_WORKFLOW_VERSION
              ? "There is no earlier workflow version to undo."
              : "There is no workflow version before this one in the edit chain.",
          );
        }
        const staged = cloneStages(target.stages);
        const weak = weakenedStages(current.stages, staged);
        if (weak.length > 0 && ownerConfirmed !== true) {
          throw new WorkflowStoreError(
            409,
            "weakens_gate",
            `This undo weakens the workflow (${weak.join(", ")}). Confirm it with the owner first.`,
            { stages: weak },
          );
        }
        const nextVersion = current.version + 1;
        const record: WorkflowVersion = {
          version: nextVersion,
          at: now().toISOString(),
          by,
          basedOn: target.basedOn,
          ...(ownerConfirmed === true ? { ownerConfirmed: true } : {}),
          stages: staged,
        };
        const next: WorkflowFile = {
          current: nextVersion,
          versions: [...state.versions, record],
        };
        await writeJsonAtomic(file, next);
        return changeView(record, changedStages(current.stages, staged));
      });
    },
  };
}

/** Alias matching the file stores in this package, such as createFileLoopStore. */
export const createFileWorkflowStore = createWorkflowStore;

/** Every explicit role named by a stage list, in fixed stage order. */
export function stageRoleNames(stages: readonly WorkflowStage[]): RoleName[] {
  return STAGE_ORDER.flatMap((id) => {
    const stage = stages.find((entry) => entry.id === id);
    return stage?.role === undefined ? [] : [stage.role];
  });
}

/** Workflow versions pinned by parents in the loop.json beside the workflow store (MET-1078). */
async function pinnedWorkflowVersions(store: WorkflowStore): Promise<number[]> {
  const loopFile = join(dirname(store.file), "loop.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(loopFile, "utf8"));
  } catch {
    return [];
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const pins = parseWorkflowPins((raw as Record<string, unknown>).workflowPins);
  return [...new Set(Object.values(pins).map((pin) => pin.version))];
}

/**
 * Roles that the current workflow version or any pinned version names, for role removal
 * (D-103, MET-1078).
 */
export async function workflowRolesInUse(store: WorkflowStore): Promise<RoleName[]> {
  const roles = new Set<RoleName>();
  const current = await store.current();
  for (const role of stageRoleNames(current.stages)) roles.add(role);
  for (const version of await pinnedWorkflowVersions(store)) {
    if (version === current.version) continue;
    const record = await store.getVersion(version);
    if (record === undefined) continue;
    for (const role of stageRoleNames(record.stages)) roles.add(role);
  }
  return [...roles];
}
