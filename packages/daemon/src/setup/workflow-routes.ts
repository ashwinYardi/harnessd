// Workflow routes (D-103, MET-1077): GET/POST /api/workflow, GET /api/workflow/history and
// POST /api/workflow/undo. The same routes are served under /api/projects/<name>/ by app.ts.
import {
  ConfigError,
  type RoleMap,
  type WorkflowChangeView,
  type WorkflowHistoryView,
  type WorkflowView,
} from "@harnessd/shared";
import { findProjectForRepo, loadConfigForRepo } from "../config/project.ts";
import {
  createWorkflowStore,
  type WorkflowStore,
  WorkflowStoreError,
  type WorkflowStoreOptions,
} from "../coordinator/workflow-store.ts";
import { HttpError, JsonResult, type Route } from "../server/router.ts";

export interface WorkflowRoutesOptions {
  repoDir: string;
  globalDir: string;
  /** The Project the URL binds to; unset uses the Project that lists the repo now. */
  project?: { name: string; dir: string };
  /** The effective roles the validator checks; default reads the merged config. */
  roles?: () => RoleMap | Promise<RoleMap>;
  /** Default Date.now. */
  now?: () => Date;
  /** The author recorded on a saved version. */
  by?: string;
  /** Test seam for the workflow store itself. */
  store?: (projectDir: string | undefined) => WorkflowStore;
}

function workflowError(error: WorkflowStoreError): JsonResult {
  if (error.code === "invalid_workflow") {
    return new JsonResult(400, {
      error: error.code,
      message: error.message,
      ...(error.field === undefined ? {} : { field: error.field }),
      ...(error.field === undefined ? {} : { fields: { [error.field]: error.message } }),
    });
  }
  if (error.code === "weakens_gate") {
    return new JsonResult(409, {
      error: error.code,
      message: error.message,
      ...(error.stages === undefined ? {} : { stages: error.stages }),
    });
  }
  if (error.code === "stale_workflow") {
    return new JsonResult(409, {
      error: error.code,
      message: error.message,
      ...(error.current === undefined ? {} : { current: error.current }),
    });
  }
  return new JsonResult(409, { error: error.code, message: error.message });
}

function revisionOf(value: unknown, fields: Record<string, string>): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fields.revision = "Must be a whole version number, 1 or more.";
    return 0;
  }
  return value;
}

function ownerConfirmedOf(value: unknown, fields: Record<string, string>): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    fields.ownerConfirmed = "Must be true or false.";
    return undefined;
  }
  return value;
}

function objectBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      body: "Must be a JSON object.",
    });
  }
  const raw = body as Record<string, unknown>;
  const fields: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) fields[key] = "Unknown field.";
  }
  if (Object.keys(fields).length > 0) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", fields);
  }
  return raw;
}

function parseSetBody(body: unknown): {
  stages: unknown;
  revision: number;
  ownerConfirmed: boolean | undefined;
} {
  const raw = objectBody(body, ["stages", "revision", "ownerConfirmed"]);
  const fields: Record<string, string> = {};
  const revision = revisionOf(raw.revision, fields);
  const ownerConfirmed = ownerConfirmedOf(raw.ownerConfirmed, fields);
  if (Object.keys(fields).length > 0) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", fields);
  }
  return { stages: raw.stages, revision, ownerConfirmed };
}

function parseUndoBody(body: unknown): {
  revision: number;
  ownerConfirmed: boolean | undefined;
} {
  const raw = objectBody(body, ["revision", "ownerConfirmed"]);
  const fields: Record<string, string> = {};
  const revision = revisionOf(raw.revision, fields);
  const ownerConfirmed = ownerConfirmedOf(raw.ownerConfirmed, fields);
  if (Object.keys(fields).length > 0) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", fields);
  }
  return { revision, ownerConfirmed };
}

/** The four workflow routes for one repo or Project. */
export function workflowRoutes(options: WorkflowRoutesOptions): Route[] {
  const by = options.by ?? "coordinator";
  const roles =
    options.roles ??
    (async (): Promise<RoleMap> => {
      const config = await loadConfigForRepo({
        globalDir: options.globalDir,
        repoDir: options.repoDir,
      });
      return config.roles;
    });

  async function storeFor(): Promise<WorkflowStore> {
    let projectDir = options.project?.dir;
    if (projectDir === undefined) {
      const found = await findProjectForRepo(options.globalDir, options.repoDir).catch((error) => {
        if (error instanceof ConfigError) {
          throw new HttpError(400, "invalid_config", error.message);
        }
        throw error;
      });
      projectDir = found?.dir;
    }
    if (options.store !== undefined) return options.store(projectDir);
    const storeOptions: WorkflowStoreOptions = {
      ...(projectDir === undefined ? {} : { projectDir }),
      roles,
      ...(options.now === undefined ? {} : { now: options.now }),
    };
    return createWorkflowStore(options.repoDir, storeOptions);
  }

  function withStoreError<T>(task: () => Promise<T>): Promise<T | JsonResult> {
    return task().catch((error: unknown) => {
      if (error instanceof WorkflowStoreError) return workflowError(error);
      if (error instanceof ConfigError) {
        throw new HttpError(400, "invalid_config", error.message);
      }
      throw error;
    });
  }

  return [
    {
      method: "GET",
      path: "/api/workflow",
      handler: async (): Promise<WorkflowView> => {
        const store = await storeFor();
        return store.current();
      },
    },
    {
      method: "POST",
      path: "/api/workflow",
      handler: ({ body }): Promise<WorkflowChangeView | JsonResult> => {
        const parsed = parseSetBody(body);
        return withStoreError(async () => {
          const store = await storeFor();
          return store.set(parsed.stages, parsed.revision, parsed.ownerConfirmed, by);
        });
      },
    },
    {
      method: "GET",
      path: "/api/workflow/history",
      handler: async (): Promise<WorkflowHistoryView> => {
        const store = await storeFor();
        const [current, versions] = await Promise.all([store.current(), store.history()]);
        return { current: current.version, versions };
      },
    },
    {
      method: "POST",
      path: "/api/workflow/undo",
      handler: ({ body }): Promise<WorkflowChangeView | JsonResult> => {
        const parsed = parseUndoBody(body);
        return withStoreError(async () => {
          const store = await storeFor();
          return store.undo(parsed.revision, parsed.ownerConfirmed, by);
        });
      },
    },
  ];
}
