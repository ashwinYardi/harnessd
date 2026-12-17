// The Settings routes (docs/API.md, "Settings routes", MET-28). The wire types are the
// shared ones (MET-301); this module keeps the narrowing and the route calls.
import type {
  Check,
  ConfigSourcesAnswer,
  HarnessAction,
  HarnessCard,
  HarnessId,
  HarnessLimits,
  HarnessModels,
  HoldEndAnswer,
  Job,
  JobView,
  LoopView,
  ModelCheckAnswer,
  ProjectSecretAnswer,
  RecheckAnswer,
  Role,
  SetupHarnessId,
  TeamAgent,
  TeamLimits,
  TeamSkill,
  TokenBudgetAnswer,
  TokenBudgetBody,
} from "@harnessd/shared";
import { SETUP_HARNESSES } from "@harnessd/shared";
import { post, request } from "./api.ts";
import type { EventsClient } from "./lib/events.ts";
import { jobKey } from "./lib/opencode.ts";
import { projectPath, scopedPath } from "./lib/projects.ts";
import type { SecretId, SecretState } from "./lib/secrets.ts";
import { mergeJob } from "./lib/signin.ts";

/**
 * A `job` event's view narrowed to the setup harnesses (MET-293). The setup routes run only
 * these three (docs/API.md), so a job of any other harness has no card and is dropped.
 */
export const setupJob = (view: JobView): Job | undefined =>
  (SETUP_HARNESSES as readonly string[]).includes(view.harness) ? (view as Job) : undefined;

export const readHarnesses = () => request<{ harnesses: HarnessCard[] }>("/api/harnesses");

export const jobsFromHarnesses = (harnesses: HarnessCard[]): Record<string, Job> =>
  Object.fromEntries(
    harnesses.flatMap((h) => {
      const job = h.job === null ? undefined : setupJob(h.job);
      return job ? [[jobKey(job), job] as const] : [];
    }),
  );

/** Reconcile setup state after a replay gap while preserving job updates received during the read. */
export function registerHarnessRefill(
  events: Pick<EventsClient, "addRefetch">,
  currentJobs: () => Record<string, Job>,
  apply: (
    harnesses: HarnessCard[],
    reconcileJobs: (current: Record<string, Job>) => Record<string, Job>,
  ) => void,
): () => void {
  let revision = 0;
  const unsubscribe = events.addRefetch(async () => {
    const requested = ++revision;
    const before = currentJobs();
    const { harnesses } = await readHarnesses();
    if (requested !== revision) return;
    apply(harnesses, (current) => {
      const jobs = jobsFromHarnesses(harnesses);
      for (const [key, job] of Object.entries(current)) {
        if (job !== before[key]) jobs[key] = mergeJob(jobs[key], job);
      }
      return jobs;
    });
  });
  return () => {
    revision += 1;
    unsubscribe();
  };
}

export const runHarnessAction = (id: SetupHarnessId, action: HarnessAction) =>
  post<Job>(`/api/harnesses/${id}/${action}`, {});
export const setHarnessPath = (id: SetupHarnessId, path: string | null) =>
  post<{ bin: string | null }>(`/api/harnesses/${id}/path`, { path });
/** An OpenCode provider: signed in or not, and whether an opencode agent's model names it. */
export interface OpencodeProvider {
  id: string;
  signedIn: boolean;
  required: boolean;
  /** The sign-in command as text, for a person to run by hand. */
  command: string;
}

export interface OpencodeProviders {
  providers: OpencodeProvider[];
  /** Why the signed-in list could not be read, such as a missing CLI. */
  reason?: string;
}

export interface OpencodeModels {
  /** The `<provider>/<model>` ids that `opencode models` lists. */
  models: string[];
  reason?: string;
}

export const readOpencodeProviders = () =>
  request<OpencodeProviders>("/api/setup/opencode/providers");
export const readOpencodeModels = () => request<OpencodeModels>("/api/setup/opencode/models");
/** The path value must be a provider the daemon listed; the body is always `{}`. */
export const signinOpencodeProvider = (provider: string) =>
  post<Job>(`/api/setup/opencode/providers/${encodeURIComponent(provider)}/signin`, {});
/**
 * GET /api/team also answers with a revision: the picker save carries it (review R1).
 * `project` binds the route to the Project the edit began in (review R1, send-back): the
 * mutable selection moves when a Project switch lands while a read is in flight, so a save
 * that resolved it could read and write another Project's roster. Undefined is the legacy
 * loop, which keeps the unscoped route.
 */
export const readTeam = (project?: string | undefined) =>
  request<{
    agents: TeamAgent[];
    revision?: string;
    /** The workspace token budget (MET-395); an older daemon sends none. */
    limits?: TeamLimits;
    /** The installed, enabled skills and the roles that keep each (MET-396). */
    skills?: TeamSkill[];
  }>(scopedPath("/api/team", project));
/**
 * GET /api/roles (D-101): the merged roles in role order, presets first. `project` reads the
 * Project's own roles at /api/projects/<name>/roles; undefined is the legacy loop's route.
 */
export const readRoles = (project?: string | undefined) =>
  request<{ roles: Role[]; revision: string }>(scopedPath("/api/roles", project));
/** POST /api/limits/token-budget (D-089): a 409 `stale_limits` means the revision is old. */
export const saveTokenBudget = (body: TokenBudgetBody, project?: string | undefined) =>
  post<TokenBudgetAnswer>(scopedPath("/api/limits/token-budget", project), body);
/** A row's `fallbacks` is the new list, or null for the role default (D-085). */
export type TeamSaveRow = Omit<
  TeamAgent,
  "removable" | "fallbacks" | "fallbacksSource" | "skills"
> & {
  /** null removes the narrowing; noSkills writes an explicit empty list (MET-396). */
  skills?: string[] | null;
  noSkills?: boolean;
  fallbacks?: { harness: HarnessId; model: string }[] | null;
};
/** The config file a Team save writes: this repo's, or the global one for every repo (MET-387). */
export type TeamLayer = "repo" | "global";
/** `project` binds the save to the Project the edit began in (review R1, send-back). */
export const saveTeam = (
  agents: TeamSaveRow[],
  revision?: string,
  layer?: TeamLayer,
  project?: string | undefined,
) =>
  post<{
    agents: TeamAgent[];
    synced: string[];
    syncError?: string;
    /** On a global save: the fields the repo's config.toml still sets, by agent. */
    shadowed?: Record<string, string[]>;
  }>(scopedPath("/api/team", project), {
    agents,
    ...(layer ? { layer } : {}),
    // A save against a roster that changed since the read is rejected with a 409 (R1).
    ...(revision ? { revision } : {}),
  });
/**
 * One setup harness's own model ids and effort levels (MET-305, MET-343), read live from its
 * CLI. A `reason` with an empty list means the read failed; the menu still takes free text.
 * An older daemon answers without `effort`, so it reads as no levels.
 */
export const readHarnessModels = (id: string) =>
  request<HarnessModels>(`/api/harnesses/${id}/models`).then(
    (res): HarnessModels => ({ ...res, models: res.models ?? [], effort: res.effort ?? [] }),
  );
/**
 * MET-1040: one short test run with a typed model id before a menu saves it. The daemon
 * answers ok, unknown_model with the harness's message, or not_checked with a reason. A
 * model id the team save would refuse answers 400 invalid_body. `project` binds the check
 * to the Project whose repo and config the save uses.
 */
export const checkModel = (id: string, model: string, project?: string | undefined) =>
  post<ModelCheckAnswer>(
    // The check runs in the Project the picker saves to (review R5); none: the legacy loop.
    project === undefined
      ? `/api/harnesses/${id}/models/check`
      : `/api/projects/${encodeURIComponent(project)}/harnesses/${id}/models/check`,
    { model },
  );
/**
 * One harness's live limit read and the hold in force (MET-353). The daemon reads the CLI
 * with no model turn and shares a read in flight, so a Recheck starts one process.
 */
export const readHarnessLimits = (id: SetupHarnessId) =>
  request<HarnessLimits>(`/api/harnesses/${id}/limits`);
/**
 * The owner ends a hold (MET-399): a `no_hold` answer is a no-op, so the call stays
 * reversible and needs no confirm dialog.
 */
export const endHarnessHold = (id: SetupHarnessId) =>
  post<HoldEndAnswer>(`/api/harnesses/${id}/hold/end`, {});
/**
 * Every fact of one harness, fresh (MET-399): the daemon streams one ephemeral `recheck`
 * event per fact as it finishes, then answers with all of them in RECHECK_FACTS order.
 */
export const recheckHarness = (id: SetupHarnessId) =>
  post<RecheckAnswer>(`/api/harnesses/${id}/recheck`, {});
export const readLoop = () => request<LoopView>(projectPath("/api/loop"));
export const startLoop = () => post<LoopView>(projectPath("/api/start"), {});

/** The answer to a secret save or remove: the new state and that connection's checks. */
export interface SecretSaved {
  secret: SecretState;
  checks: Check[];
}

export const readSecrets = () => request<{ secrets: SecretState[] }>("/api/secrets");
/** Write-only: the value goes in and never comes back. */
export const saveSecret = (id: SecretId, value: string) =>
  post<SecretSaved>(`/api/secrets/${id}`, { value });
export const removeSecret = (id: SecretId) => post<SecretSaved>(`/api/secrets/${id}/remove`, {});
/**
 * The selected Project's own settings reads (MET-410 review R1): the connection checks and
 * the task source bound to the Project's repo and key chain. The path names the Project, so
 * a switch while a read is in flight cannot move it.
 */
export const readProjectStatus = (project: string) =>
  request<{ checks: Check[] }>(`/api/projects/${encodeURIComponent(project)}/status`);
export const readProjectTaskSource = (project: string) =>
  request<{ source: "linear" | "markdown"; configured: "linear" | "markdown" | null }>(
    `/api/projects/${encodeURIComponent(project)}/task-source`,
  );
/**
 * Where each merged config value comes from (MET-1037, D-091). The Global scope reads the
 * global route, which never answers 409; a Project scope reads its own scoped route.
 */
export const readGlobalConfigSources = () => request<ConfigSourcesAnswer>("/api/config/sources");
export const readProjectConfigSources = (project: string) =>
  request<ConfigSourcesAnswer>(`/api/projects/${encodeURIComponent(project)}/config/sources`);
/**
 * A Project's own Linear key (MET-409): write-only, and bound to the Project the path names,
 * never the mutable selection, so a switch while a save is in flight cannot move it.
 */
export const saveProjectKey = (project: string, value: string) =>
  post<ProjectSecretAnswer>(`/api/projects/${encodeURIComponent(project)}/secrets/linear.api_key`, {
    value,
  });
export const removeProjectKey = (project: string) =>
  post<ProjectSecretAnswer>(
    `/api/projects/${encodeURIComponent(project)}/secrets/linear.api_key/remove`,
    {},
  );

/** The harnessd states a Project's `[linear.states]` map may name (MET-362). */
export type HarnessdState =
  | "backlog"
  | "ready"
  | "in_progress"
  | "in_review"
  | "done"
  | "needs_input"
  | "canceled";

/**
 * GET /api/projects/<name>/linear/adoption (MET-362): the Linear mapping the coordinator
 * proposed for the Project, and whether the owner adopted it in the chat.
 */
export interface LinearAdoption {
  team_id: string;
  project?: string;
  milestone?: string;
  states?: Partial<Record<HarnessdState, string>>;
  area_labels?: string[];
  adopted_at?: string;
  adopted: boolean;
  /** Why the workspace is not adopted yet, as the daemon names it. */
  reason?: string;
  /** True when no Linear key resolves, so no proposal can run yet (MET-1085). */
  keyMissing?: boolean;
}

export const readLinearAdoption = (project: string) =>
  request<LinearAdoption>(`/api/projects/${encodeURIComponent(project)}/linear/adoption`);
/**
 * POST /api/projects/<name>/linear/propose (MET-362): reruns the coordinator's survey turn.
 * It answers 202; a 409 `busy` means a chat turn runs.
 */
export const proposeLinearMapping = (project: string) =>
  post<unknown>(`/api/projects/${encodeURIComponent(project)}/linear/propose`, {});
