// The adopt route's work (MET-460, D-096): check the owner's confirmed mapping against a
// fresh survey, create the states the owner chose to create, and write only the Project
// config.toml `[linear]` table. Every Linear call goes through the same request path, so it
// waits on the shared limit gate (D-094). See docs/API.md and docs/CONFIG.md.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_LINEAR_STATES,
  LINEAR_STATE_KEYS,
  type LinearAdoption,
  type LinearAdoptRequest,
  type LinearConfig,
  type LinearStateKey,
  type LinearStateMap,
  type LinearSurvey,
  type LinearSurveyTeam,
  type TaskSourceId,
} from "@harnessd/shared";
import { applyRootKey, applyTableKey, applyTableValue, withFileLock } from "../config/edit.ts";
import { parseConfigText } from "../config/load.ts";
import { HttpError } from "../server/router.ts";
import type { LinearClient, WorkflowStateType } from "./client.ts";

/** The Linear type each harnessd state is created as when the owner picks "let harnessd create it". */
export const STATE_CREATE_TYPES: Record<LinearStateKey, WorkflowStateType> = {
  backlog: "backlog",
  ready: "unstarted",
  in_progress: "started",
  in_review: "started",
  done: "completed",
  needs_input: "started",
  canceled: "canceled",
};

/** The owner's confirmed mapping, checked against a fresh survey. */
export interface LinearAdoptionPlan {
  /** The canonical team key the Ready and board filters use. */
  teamId: string;
  team: LinearSurveyTeam;
  /** The canonical project name; "" means none. */
  project: string;
  projectId?: string;
  /** The canonical milestone name; "" means none. */
  milestone: string;
  /** Every harnessd state, whether the body named it or today's name applies. */
  states: Record<LinearStateKey, string>;
  /** The confirmed area labels; [] means none. */
  areaLabels: string[];
  titlePattern: string;
  bodyTemplate: string;
  /** The states to create, checked against the survey. */
  createStates: LinearStateKey[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string, fields?: Record<string, string>): HttpError {
  return new HttpError(
    400,
    "invalid_body",
    fields === undefined ? message : `${message}: ${Object.values(fields).join(" ")}`,
    fields,
  );
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const BODY_KEYS = new Set([
  "team_id",
  "project",
  "milestone",
  "states",
  "area_labels",
  "createStates",
  "title_pattern",
  "body_template",
]);

/**
 * The POST /api/projects/<name>/linear/adopt body, checked for shape only. Unknown keys,
 * an unknown state key and a non-string value are 400 invalid_body.
 */
export function parseLinearAdoptBody(body: unknown): LinearAdoptRequest {
  if (!isPlainObject(body)) throw invalid("the body must be an object");
  for (const key of Object.keys(body)) {
    if (!BODY_KEYS.has(key)) throw invalid(`unknown key "${key}"`, { [key]: "Unknown key." });
  }
  const team_id = nonEmpty(body.team_id);
  if (team_id === undefined) {
    throw invalid('team_id is required, e.g. "MET"', { team_id: "Enter a team key or id." });
  }
  const out: LinearAdoptRequest = { team_id };
  // An empty or null project or milestone means none (MET-460 R5): the chat omits them,
  // and an old client that sent "" still saves the explicit "none" the adoption writes.
  if (body.project !== undefined && body.project !== null && typeof body.project !== "string") {
    throw invalid("project must be a string", { project: "Enter a project name or id." });
  }
  const project = nonEmpty(body.project);
  if (project !== undefined) out.project = project;
  if (
    body.milestone !== undefined &&
    body.milestone !== null &&
    typeof body.milestone !== "string"
  ) {
    throw invalid("milestone must be a string", { milestone: "Enter a milestone name or id." });
  }
  const milestone = nonEmpty(body.milestone);
  if (milestone !== undefined) out.milestone = milestone;
  if (body.states !== undefined) {
    if (!isPlainObject(body.states)) {
      throw invalid("states must be an object", { states: "Map each harnessd state to a name." });
    }
    const states: LinearStateMap = {};
    for (const [key, value] of Object.entries(body.states)) {
      if (!(LINEAR_STATE_KEYS as readonly string[]).includes(key)) {
        throw invalid(`unknown harnessd state "${key}"`, { [`states.${key}`]: "Unknown state." });
      }
      const name = nonEmpty(value);
      if (name === undefined) {
        throw invalid(`states.${key} must be a non-empty string`, {
          [`states.${key}`]: "Enter a workspace state name.",
        });
      }
      states[key as LinearStateKey] = name;
    }
    out.states = states;
  }
  if (body.area_labels !== undefined) {
    if (
      !Array.isArray(body.area_labels) ||
      body.area_labels.some((label) => nonEmpty(label) === undefined)
    ) {
      throw invalid("area_labels must be a list of non-empty names", {
        area_labels: "List the workspace labels that name an area.",
      });
    }
    out.area_labels = [...new Set(body.area_labels.map((label) => (label as string).trim()))];
  }
  for (const key of ["title_pattern", "body_template"] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== "string") {
        throw invalid(`${key} must be a string`, { [key]: "Enter text, or an empty string." });
      }
      out[key] = body[key] as string;
    }
  }
  if (body.createStates !== undefined) {
    if (
      !Array.isArray(body.createStates) ||
      body.createStates.some(
        (key) => !(LINEAR_STATE_KEYS as readonly string[]).includes(String(key)),
      )
    ) {
      throw invalid("createStates must list harnessd states", {
        createStates: `Use ${LINEAR_STATE_KEYS.join(", ")}.`,
      });
    }
    out.createStates = [...new Set(body.createStates as LinearStateKey[])];
  }
  return out;
}

const sameName = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** A repo layer `task_source` that would win over the adopted `[linear]` table (MET-460 R4). */
export interface TaskSourceConflict {
  file: string;
  source: string;
}

interface RepoLayerConfig {
  file: string;
  taskSource?: TaskSourceId;
  linear?: LinearConfig;
}

/** The repo layer's config, when the repo has one (MET-460 R1, R4). */
async function readRepoLayerConfig(repoDir: string): Promise<RepoLayerConfig | undefined> {
  const file = join(repoDir, ".harnessd", "config.toml");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = parseConfigText(text, file, "repo");
  return {
    file,
    ...(parsed.task_source === undefined ? {} : { taskSource: parsed.task_source }),
    ...(parsed.linear === undefined ? {} : { linear: parsed.linear }),
  };
}

/**
 * The repo layer merges after the Project layer, so its explicit `task_source` would still
 * select Markdown after a restart, while the live source switches to Linear. The adopt route
 * checks this before any write, so the saved config and the running loop never disagree.
 */
export async function repoTaskSourceConflict(
  repoDir: string,
): Promise<TaskSourceConflict | undefined> {
  const repo = await readRepoLayerConfig(repoDir);
  if (repo?.taskSource === undefined || repo.taskSource === "linear") return undefined;
  return { file: repo.file, source: repo.taskSource };
}

/** The repo layer's `[linear]` table, which merges over the Project's confirmed mapping (R1). */
export async function repoLinearConfig(repoDir: string): Promise<LinearConfig | undefined> {
  return (await readRepoLayerConfig(repoDir))?.linear;
}

/**
 * Why a repo `[linear]` override cannot sit under the confirmed mapping (MET-460 R1). The repo
 * layer wins the merge, so a different team, project or milestone would poll another queue
 * than the one the adoption checked and reserved. The route refuses before any write.
 */
export function linearOverrideConflict(
  survey: LinearSurvey,
  plan: LinearAdoptionPlan,
  override: LinearConfig | undefined,
): string | undefined {
  if (override === undefined) return undefined;
  const teamName = override.team_id?.trim();
  if (teamName !== undefined && teamName !== "") {
    const team = survey.teams.find(
      (candidate) =>
        candidate.id === teamName ||
        sameName(candidate.key, teamName) ||
        sameName(candidate.name, teamName),
    );
    if (team === undefined) {
      return `the repo [linear] team "${teamName}" is not in this workspace`;
    }
    if (team.id !== plan.team.id) {
      return `the repo [linear] team "${team.key}" is not the confirmed team "${plan.team.key}"`;
    }
  }
  const projectName = override.project?.trim();
  if (projectName !== undefined) {
    if (projectName === "") {
      if (plan.projectId !== undefined) {
        return `the repo [linear] sets no project, but the confirmed mapping uses "${plan.project}"`;
      }
    } else {
      const project = plan.team.projects.find(
        (candidate) => candidate.id === projectName || sameName(candidate.name, projectName),
      );
      if (project === undefined) {
        return `the repo [linear] project "${projectName}" is not in team "${plan.team.key}"`;
      }
      if (project.id !== plan.projectId) {
        return `the repo [linear] project "${project.name}" is not the confirmed project "${plan.project || "none"}"`;
      }
    }
  }
  const milestoneName = override.milestone?.trim();
  if (milestoneName !== undefined) {
    if (milestoneName === "") {
      if (plan.milestone !== "") {
        return `the repo [linear] sets no milestone, but the confirmed mapping uses "${plan.milestone}"`;
      }
    } else {
      const project = plan.team.projects.find((candidate) => candidate.id === plan.projectId);
      const milestone = project?.milestones.find(
        (candidate) => candidate.id === milestoneName || sameName(candidate.name, milestoneName),
      );
      if (milestone === undefined || milestone.name !== plan.milestone) {
        return `the repo [linear] milestone "${milestoneName}" is not the confirmed milestone "${plan.milestone || "none"}"`;
      }
    }
  }
  return undefined;
}

/**
 * Checks every team, project, milestone, state and label against the survey (MET-460). A name
 * the workspace lacks is 400 invalid_body and the fields name each one. A state the body asks
 * to create is allowed to be missing; every other named state must exist.
 */
export function validateLinearAdoption(
  survey: LinearSurvey,
  body: LinearAdoptRequest,
): LinearAdoptionPlan {
  const team = survey.teams.find(
    (candidate) =>
      candidate.id === body.team_id ||
      sameName(candidate.key, body.team_id) ||
      sameName(candidate.name, body.team_id),
  );
  if (team === undefined) {
    throw invalid(`Linear has no team "${body.team_id}"`, {
      team_id: `Unknown team "${body.team_id}".`,
    });
  }

  const createStates = body.createStates ?? [];
  const create = new Set(createStates);
  const fields: Record<string, string> = {};

  let project = "";
  let projectId: string | undefined;
  if (body.project !== undefined) {
    const found = team.projects.find(
      (candidate) => candidate.id === body.project || sameName(candidate.name, body.project ?? ""),
    );
    if (found === undefined) {
      fields.project = `Unknown project "${body.project}".`;
    } else {
      // D-096: save the name the source reads, whichever form the owner gave.
      project = found.name;
      projectId = found.id;
    }
  }

  let milestone = "";
  if (body.milestone !== undefined) {
    if (body.project === undefined || projectId === undefined) {
      fields.milestone = "A milestone needs a project this workspace has.";
    } else {
      const found = team.projects
        .find((candidate) => candidate.id === projectId)
        ?.milestones.find(
          (candidate) =>
            candidate.id === body.milestone || sameName(candidate.name, body.milestone ?? ""),
        );
      if (found === undefined) {
        fields.milestone = `Unknown milestone "${body.milestone}".`;
      } else {
        // Issue creation resolves a milestone by name, so save that form.
        milestone = found.name;
      }
    }
  }

  const states = {} as Record<LinearStateKey, string>;
  for (const key of LINEAR_STATE_KEYS) {
    const name = body.states?.[key] ?? DEFAULT_LINEAR_STATES[key];
    states[key] = name;
    const exists = team.states.some((state) => sameName(state.name, name));
    if (!exists && !create.has(key)) fields[`states.${key}`] = `Unknown state "${name}".`;
  }

  // linearStateInverse maps a Linear name back to one harnessd state. Two keys on one name
  // would make a read come back as whichever key is later, so refuse the ambiguity (D-096).
  for (const [index, key] of LINEAR_STATE_KEYS.entries()) {
    const clash = LINEAR_STATE_KEYS.slice(0, index).find((other) =>
      sameName(states[other], states[key]),
    );
    if (clash !== undefined) {
      const message = `"${clash}" and "${key}" both map to "${states[key]}".`;
      fields[`states.${key}`] = message;
      fields[`states.${clash}`] = message;
    }
  }

  let areaLabels: string[] = [];
  if (body.area_labels !== undefined) {
    const names: string[] = [];
    const unknown: string[] = [];
    for (const label of body.area_labels) {
      const found = team.labels.find((candidate) => sameName(candidate.name, label));
      if (found === undefined) {
        if (!unknown.includes(label)) unknown.push(label);
      } else if (!names.includes(found.name)) {
        names.push(found.name);
      }
    }
    if (unknown.length > 0) {
      fields.area_labels = `Unknown labels ${unknown.map((label) => `"${label}"`).join(", ")}.`;
    }
    areaLabels = names;
  }

  if (Object.keys(fields).length > 0) {
    throw invalid("Linear has no such name in this workspace", fields);
  }
  return {
    // The Ready and board filters read a non-UUID team id as a key.
    teamId: team.key,
    team,
    project,
    ...(projectId === undefined ? {} : { projectId }),
    milestone,
    states,
    areaLabels,
    titlePattern: body.title_pattern ?? "",
    bodyTemplate: body.body_template ?? "",
    createStates,
  };
}

/**
 * Creates each state the owner chose in `createStates`, through the Linear client and its
 * limit gate (MET-460, D-094). A mapped name the team already has is kept, not created twice.
 */
export async function createAdoptionStates(
  client: LinearClient,
  plan: LinearAdoptionPlan,
): Promise<Partial<Record<LinearStateKey, string>>> {
  const names = new Set(plan.team.states.map((state) => state.name.trim().toLowerCase()));
  const created: Partial<Record<LinearStateKey, string>> = {};
  for (const key of plan.createStates) {
    const name = plan.states[key];
    if (names.has(name.trim().toLowerCase())) continue;
    await client.createState(plan.team.id, name, STATE_CREATE_TYPES[key]);
    names.add(name.trim().toLowerCase());
    created[key] = name;
  }
  return created;
}

/** The `[linear]` values an adoption writes, all canonical and with explicit "none" values. */
export interface LinearAdoptionWrite {
  team_id: string;
  /** "" means no project filter; it clears an inherited global value. */
  project: string;
  /** "" means no milestone; it clears an inherited global value. */
  milestone: string;
  states: Record<LinearStateKey, string>;
  /** [] means no area labels; it clears an inherited global value. */
  area_labels: string[];
  title_pattern: string;
  body_template: string;
  adopted_at: string;
}

/** A TOML array of strings, as config.toml writes it. */
function tomlStrings(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

/**
 * Writes only the `[linear]` table of config.toml text (D-026, D-096): the team, project,
 * milestone, every `[linear.states]` entry, the area labels, the confirmed issue conventions
 * and `adopted_at`. `project` and `milestone` are always written, as "" for none, so a global
 * value the owner did not confirm cannot come back. Every other line and comment stays. The
 * root `task_source` is set to Linear too, so the saved config keeps the adopted source after
 * a restart (MET-460 R4).
 */
export function applyLinearAdoption(text: string, linear: LinearAdoptionWrite): string {
  let next = applyRootKey(text, "task_source", "linear");
  next = applyTableKey(next, "linear", "team_id", linear.team_id);
  next = applyTableKey(next, "linear", "project", linear.project);
  next = applyTableKey(next, "linear", "milestone", linear.milestone);
  next = applyTableValue(next, "linear", "area_labels", tomlStrings(linear.area_labels));
  next = applyTableKey(next, "linear", "title_pattern", linear.title_pattern);
  next = applyTableKey(next, "linear", "body_template", linear.body_template);
  // The confirmed mapping clears the pending marker a new Project starts with (MET-460 R3).
  next = applyTableValue(next, "linear", "adopted", "true");
  for (const key of LINEAR_STATE_KEYS) {
    next = applyTableKey(next, "linear.states", key, linear.states[key]);
  }
  return applyTableKey(next, "linear", "adopted_at", linear.adopted_at);
}

/**
 * Reads the Project config, applies the adoption and runs the config validator on the new
 * text. It returns the text without writing, so the caller can create the Linear states only
 * after the config is known to be valid (MET-460 R8).
 */
export async function prepareLinearAdoption(
  configPath: string,
  linear: LinearAdoptionWrite,
): Promise<string> {
  const text = await readFile(configPath, "utf8");
  const next = applyLinearAdoption(text, linear);
  parseConfigText(next, configPath, "project");
  return next;
}

/**
 * Re-reads the Project config under the same lock every config save uses, applies the
 * adoption to the fresh text, validates it and writes it. The adopt route calls this after
 * the remote state creation, so a config save that landed during that await survives
 * (MET-460 R5); {@link prepareLinearAdoption} only previews the edit before the remote call.
 */
export async function writeLinearAdoption(
  configPath: string,
  linear: LinearAdoptionWrite,
): Promise<void> {
  await withFileLock(configPath, async () => {
    const text = await readFile(configPath, "utf8");
    const next = applyLinearAdoption(text, linear);
    parseConfigText(next, configPath, "project");
    await writeFile(configPath, next);
  });
}

/**
 * True when the saved `[linear]` table counts as adopted (D-096, MET-460 R3): an explicit
 * `adopted = false` is the pending marker a new Project starts with, so it is not adopted
 * even with a team. `adopted = true` or an `adopted_at` is the owner's confirmation. A config
 * that predates the new keys has no marker and already counts as adopted, so an existing
 * Project never stops.
 */
export function isLinearAdopted(linear: LinearConfig | undefined): boolean {
  if (linear?.team_id?.trim() === undefined || linear.team_id.trim() === "") return false;
  if (linear.adopted === false) return false;
  if (linear.adopted === true || linear.adopted_at !== undefined) return true;
  return (
    linear.states === undefined &&
    linear.milestone === undefined &&
    linear.area_labels === undefined &&
    linear.title_pattern === undefined &&
    linear.body_template === undefined
  );
}

/** The saved `[linear]` mapping as GET /api/projects/<name>/linear/adoption answers it. */
export function linearAdoptionView(linear: LinearConfig): LinearAdoption {
  return {
    ...(linear.team_id === undefined ? {} : { team_id: linear.team_id }),
    ...(linear.project === undefined ? {} : { project: linear.project }),
    ...(linear.milestone === undefined ? {} : { milestone: linear.milestone }),
    ...(linear.states === undefined ? {} : { states: { ...linear.states } }),
    ...(linear.area_labels === undefined ? {} : { area_labels: [...linear.area_labels] }),
    ...(linear.title_pattern === undefined ? {} : { title_pattern: linear.title_pattern }),
    ...(linear.body_template === undefined ? {} : { body_template: linear.body_template }),
    ...(linear.adopted_at === undefined ? {} : { adopted_at: linear.adopted_at }),
    adopted: isLinearAdopted(linear),
  };
}
