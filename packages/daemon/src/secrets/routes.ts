// Settings routes for secrets (MET-33, D-030). Write-only: no route returns a value. Each
// id has its own fixed route, so no request text names a file. Errors, log lines and the
// re-run checks never hold a value. A Project's own Linear key has its own fixed routes under
// /api/projects/<name>/secrets/ (MET-409); the name must name a Project the daemon runs.
import { ConfigError, PROJECT_SECRET_IDS, type ProjectSecretState } from "@harnessd/shared";
import { isProjectName } from "../config/project.ts";
import { HttpError, type Route } from "../server/router.ts";
import type { Check, StatusOptions } from "../status/status.ts";
import { SECRET_IDS, SecretError, type SecretId, type SecretStore } from "./store.ts";

export interface SecretRoutesOptions {
  store: SecretStore;
  /** The status engine, with options merged over the daemon's own. */
  checks: (options: Partial<StatusOptions>) => Promise<Check[]>;
  log?: (line: string) => void;
  /** The Projects the daemon runs, read on each request, with their working repo (MET-409). */
  projects?: () => ReadonlyArray<{ name: string; repoDir: string }>;
  /**
   * A Project's own Linear key was saved: the daemon posts the connect notice and starts the
   * survey turn (MET-460, D-095). A failure here never fails the save.
   */
  onProjectKeySaved?: (project: { name: string; repoDir: string }) => void | Promise<void>;
}

const CONNECTION: Record<SecretId, "linear" | "slack"> = {
  "linear.api_key": "linear",
  "slack.webhook_url": "slack",
};

const BODY_HINT = 'send { "value": "…" } with the secret, or an op:// or env: reference';

function bodyValue(body: unknown): string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", BODY_HINT);
  }
  const keys = Object.keys(body);
  const value = (body as { value?: unknown }).value;
  if (keys.length !== 1 || keys[0] !== "value" || typeof value !== "string") {
    throw new HttpError(400, "invalid_body", BODY_HINT);
  }
  return value;
}

function emptyBody(body: unknown): void {
  if (body === undefined || body === null) return;
  if (typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0) return;
  throw new HttpError(400, "invalid_body", "this action takes no options; send {}");
}

/** Masks every value the store knows, in case a check echoed one. */
function masked(checks: Check[], known: readonly string[]): Check[] {
  const hide = (text: string) => known.reduce((t, v) => t.replaceAll(v, "***"), text);
  return checks.map((c) => ({ ...c, detail: hide(c.detail), fix: hide(c.fix) }));
}

export function secretRoutes(options: SecretRoutesOptions): Route[] {
  const { store } = options;
  const log = options.log ?? (() => {});

  async function guard<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (e) {
      if (e instanceof SecretError) throw new HttpError(400, "invalid_body", e.message);
      if (e instanceof ConfigError) throw new HttpError(400, "invalid_config", e.message);
      throw e;
    }
  }

  async function after(id: SecretId, secret: Awaited<ReturnType<SecretStore["state"]>>) {
    // The global chain only: a Project's own key must not answer for the global one (R3).
    const checks = await options.checks({ connectionsOnly: [CONNECTION[id]], project: null });
    return { secret, checks: masked(checks, store.known()) };
  }

  /** The Project the path names; 404 unless it passes the D-091 pattern and the daemon runs it. */
  function projectOf(params: Record<string, string> | undefined): {
    name: string;
    repoDir: string;
  } {
    const name = params?.project ?? "";
    const found = isProjectName(name)
      ? options.projects?.().find((project) => project.name === name)
      : undefined;
    if (found === undefined) {
      throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
    }
    return found;
  }

  /** The Linear check again, in the Project's working repo, so its key is the one checked. */
  async function afterProject(
    { name: project, repoDir }: { name: string; repoDir: string },
    secret: ProjectSecretState,
  ) {
    const checks = await options.checks({ connectionsOnly: ["linear"], repoDir, project });
    return { secret, checks: masked(checks, store.known()) };
  }

  const routes: Route[] = [
    {
      method: "GET",
      path: "/api/secrets",
      handler: () =>
        guard(async () => ({
          secrets: await Promise.all(SECRET_IDS.map((id) => store.state(id))),
        })),
    },
  ];
  for (const id of SECRET_IDS) {
    routes.push(
      {
        method: "POST",
        path: `/api/secrets/${id}`,
        handler: ({ body }) =>
          guard(async () => {
            const secret = await store.save(id, bodyValue(body));
            log(`settings: saved ${id} (${secret.source})`);
            return after(id, secret);
          }),
      },
      {
        method: "POST",
        path: `/api/secrets/${id}/remove`,
        handler: ({ body }) =>
          guard(async () => {
            emptyBody(body);
            const secret = await store.remove(id);
            log(`settings: removed ${id}`);
            return after(id, secret);
          }),
      },
    );
  }
  for (const id of PROJECT_SECRET_IDS) {
    routes.push(
      {
        method: "POST",
        path: `/api/projects/:project/secrets/${id}`,
        handler: ({ body, params }) =>
          guard(async () => {
            const project = projectOf(params);
            const secret = await store.saveProject(project.name, id, bodyValue(body));
            log(`settings: saved ${id} for Project ${project.name}`);
            // MET-460: a saved key posts one notice and starts the survey turn. The notice and
            // turn are best effort, so the key save always answers as before.
            try {
              await options.onProjectKeySaved?.(project);
            } catch (error) {
              log(
                `settings: the Linear connect notice did not post: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
            return afterProject(project, secret);
          }),
      },
      {
        method: "POST",
        path: `/api/projects/:project/secrets/${id}/remove`,
        handler: ({ body, params }) =>
          guard(async () => {
            const project = projectOf(params);
            emptyBody(body);
            const secret = await store.removeProject(project.name, id);
            log(`settings: removed ${id} for Project ${project.name}`);
            return afterProject(project, secret);
          }),
      },
    );
  }
  return routes;
}
