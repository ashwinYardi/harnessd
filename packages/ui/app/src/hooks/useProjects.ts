// The Projects (MET-410, D-091): GET /api/projects on load, the `projects` event after a live
// add, and the selected Project every view reads. The selection comes from the hash prefix,
// then the last pick in localStorage, then the first Project in name order. An unknown or
// removed name falls back to the first Project with one toast.
import type { ProjectSummary, ProjectsView } from "@harnessd/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Load, request } from "../api.ts";
import { toast } from "../components/ui/toast.tsx";
import {
  byName,
  fallbackToast,
  PROJECT_STORAGE_KEY,
  pickProject,
  projectPath,
  selectProject,
} from "../lib/projects.ts";

export { projectPath };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** GET /api/projects, in name order. An older daemon answers no list: the legacy loop. */
export const readProjects = (): Promise<ProjectSummary[]> =>
  request<Partial<ProjectsView>>("/api/projects").then((view) => byName(view.projects ?? []));

/** The Projects list, with Retry for a failed read and the live update after an add. */
export function useProjects() {
  const [projects, setProjects] = useState<Load<ProjectSummary[]>>({ status: "loading" });
  const live = useRef(true);
  const retry = useCallback(() => {
    setProjects((p) => (p.status === "ready" ? p : { status: "loading" }));
    readProjects().then(
      (list) => live.current && setProjects({ status: "ready", data: list }),
      (e: unknown) =>
        live.current &&
        setProjects((p) => (p.status === "ready" ? p : { status: "error", error: message(e) })),
    );
  }, []);
  useEffect(() => {
    live.current = true;
    retry();
    return () => {
      live.current = false;
    };
  }, [retry]);
  /** The `projects` event after a live add (MET-409): the same body as the read. */
  const apply = useCallback(
    (view: ProjectsView) => setProjects({ status: "ready", data: byName(view.projects) }),
    [],
  );
  /**
   * Adds one Project's row, or keeps the row the list already holds (MET-411). Start's
   * answer carries the row as it stood when the Project was added, so a row the `projects`
   * event has since sent (the Project now runs) must not be overwritten by it.
   */
  const upsert = useCallback((project: ProjectSummary) => {
    setProjects((now) => {
      const known = now.status === "ready" ? now.data : [];
      return {
        status: "ready",
        data: byName([
          ...known.filter((p) => p.name !== project.name),
          known.find((p) => p.name === project.name) ?? project,
        ]),
      };
    });
  }, []);
  return { projects, retry, apply, upsert };
}

function storedProject(): string | undefined {
  try {
    return localStorage.getItem(PROJECT_STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function storeProject(name: string): void {
  try {
    localStorage.setItem(PROJECT_STORAGE_KEY, name);
  } catch {
    // A private window may refuse storage; the hash still names the Project.
  }
}

/**
 * The selected Project. It is set for the scoped path helper as the page renders, so the
 * views of a new Project mount with their requests and their stream already scoped.
 * `goProject` writes the hash: a fallback or a hash with no Project is fixed in place.
 */
export function useSelectedProject(
  projects: Load<ProjectSummary[]>,
  fromHash: string | undefined,
  goProject: (name: string | undefined, replace?: boolean) => void,
): { name: string | undefined; settled: boolean } {
  const list = projects.status === "ready" ? projects.data : undefined;
  const pick =
    list === undefined
      ? // The list failed: keep the named Project, so its views still answer.
        { name: fromHash ?? storedProject(), missing: undefined }
      : pickProject(list, fromHash, storedProject());
  const settled =
    projects.status === "ready" || (projects.status === "error" && pick.name !== undefined);
  if (settled) selectProject(pick.name);
  const toasted = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!settled || list === undefined || pick.name === undefined) return;
    storeProject(pick.name);
    if (pick.missing === undefined) toasted.current = undefined;
    if (pick.missing !== undefined && toasted.current !== pick.missing) {
      toasted.current = pick.missing;
      toast.add({ type: "warning", ...fallbackToast(pick.missing, pick.name) });
    }
    if (fromHash !== pick.name) goProject(pick.name, true);
  }, [settled, list, pick.name, pick.missing, fromHash, goProject]);
  return { name: pick.name, settled };
}

/** The window event the Add Project entry sends. The add flow (the next part) listens. */
export const ADD_PROJECT_EVENT = "harnessd:add-project";

/**
 * Opens the add flow. Until a listener takes the event, one toast names the CLI command, so
 * the entry is never a dead end.
 */
export function requestAddProject(): void {
  const event = new CustomEvent(ADD_PROJECT_EVENT, { cancelable: true });
  if (dispatchEvent(event)) {
    toast.add({
      type: "info",
      title: "Add a Project from the terminal",
      description: "Run harnessd project add <name> --repo <path>. It shows here at once.",
    });
  }
}
