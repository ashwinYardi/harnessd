// The task-source registry (D-087): a map from a source id to a factory that builds a
// TaskSource and names that source's own status checks. This issue registers `linear` only;
// MET-26 registers `markdown`.
import type { MergedConfig } from "@harnessd/shared";
import { LinearClient, type ListReadyOptions } from "../linear/client.ts";
import type { TaskSource } from "./source.ts";

/** What a factory builds a source from. */
export interface TaskSourceDeps {
  config: MergedConfig;
  /** The saved Linear key, read on each request (D-030). Other sources may ignore it. */
  linearKey: () => Promise<string | undefined>;
}

export interface TaskSourceEntry {
  id: string;
  /** The ids of the status checks this source owns. They run only when it is selected. */
  checks: readonly string[];
  create(deps: TaskSourceDeps): TaskSource;
}

export type TaskSourceRegistry = ReadonlyMap<string, TaskSourceEntry>;

/** The Linear team and project of a merged config, as the client scopes its calls. */
export function linearScope(config: MergedConfig): ListReadyOptions | undefined {
  const teamId = config.linear.team_id?.trim();
  if (!teamId) return undefined;
  const scope: ListReadyOptions = { teamId };
  const project = config.linear.project?.trim();
  if (project) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project)) {
      scope.projectId = project;
    } else scope.projectName = project;
  }
  return scope;
}

export const linearEntry: TaskSourceEntry = {
  id: "linear",
  checks: ["linear.key", "linear.team", "linear.states"],
  create({ config, linearKey }) {
    const scope = linearScope(config);
    return new LinearClient({
      apiKey: async () => {
        const key = await linearKey();
        if (key === undefined) throw new Error("No Linear key. Save one in Settings, Connections.");
        return key;
      },
      ...(scope ? { scope } : {}),
    });
  },
};

/** The registry the daemon starts with: Linear only. */
export function defaultTaskSources(): Map<string, TaskSourceEntry> {
  return new Map([[linearEntry.id, linearEntry]]);
}
