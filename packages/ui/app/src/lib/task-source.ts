// The task source (MET-393, D-087): Linear or local markdown tasks. Reads and saves through
// GET and POST /api/task-source, and answers the questions the views ask about a source.
import type { Check } from "@harnessd/shared";
import { post, request } from "../api.ts";

export type TaskSource = "linear" | "markdown";

export const TASK_SOURCE_CHOICES: ReadonlyArray<{
  id: TaskSource;
  label: string;
  about: string;
}> = [
  { id: "linear", label: "Linear", about: "Issues come from your Linear team." },
  { id: "markdown", label: "Local tasks", about: "Tasks are markdown files in .harnessd/tasks." },
];

/** What a switch does, in one line (no migration; it applies when the loop next starts). */
export const SWITCH_NOTE =
  "Tasks are not copied between sources. A switch applies when the loop next starts.";

export interface TaskSourceView {
  source: TaskSource;
  /** The workspace file's own value, or null when it sets none. */
  configured: TaskSource | null;
}

const isSource = (v: unknown): v is TaskSource => v === "linear" || v === "markdown";

function narrow(body: unknown): TaskSourceView {
  const b = (body ?? {}) as { source?: unknown; configured?: unknown };
  return {
    source: isSource(b.source) ? b.source : "linear",
    configured: isSource(b.configured) ? b.configured : null,
  };
}

export const readTaskSource = async (): Promise<TaskSourceView> =>
  narrow(await request<unknown>("/api/task-source"));

export const saveTaskSource = async (source: TaskSource): Promise<TaskSourceView> =>
  narrow(await post<unknown>("/api/task-source", { source }));

/**
 * A markdown task's url is its repo-relative path, ".harnessd/tasks/<key>.md"; a Linear
 * issue's url is a web address.
 */
export const isLocalTask = (url: string): boolean => !/^https?:\/\//i.test(url);

/** The Linear checks do not apply to local tasks (D-087). */
export function checksFor(
  checks: readonly Check[] | undefined,
  source: TaskSource | undefined,
): Check[] | undefined {
  if (checks === undefined || source !== "markdown") return checks ? [...checks] : undefined;
  return checks.filter((c) => !c.id.startsWith("linear."));
}
