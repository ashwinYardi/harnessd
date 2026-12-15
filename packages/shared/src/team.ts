// The Team page's rules (MET-28). The UI shows these errors inline; the daemon runs the
// same check before it writes anything.

import { isAgentLevel } from "./config.ts";
import { effortsOf, HARNESSES, type HarnessId } from "./index.ts";
import { kindOf, listRoleNames, type RoleMap } from "./roles.ts";

/** One agent row as the Team page edits it. Fields are strings until validated. */
export interface TeamRow {
  name: string;
  role: string;
  harness: string;
  model?: string;
  /** Missing keeps the agent's level; junior or senior only when set (D-101). */
  level?: string;
  /** Missing keeps the agent's effort; "" removes it (MET-343). */
  effort?: string;
  /**
   * Missing keeps the agent's skills key; [] or null removes it, so the role skill set
   * applies. `null` is the explicit form (MET-396): it is a no-op only when no key is set.
   */
  skills?: string[] | null;
  /** True writes an explicit empty `skills = []`: no skill at all. It wins over `skills` (MET-396). */
  noSkills?: boolean;
  /** Missing keeps the agent's instructions; "" removes them. */
  instructions?: string;
  /**
   * Missing keeps the fallback list; an array writes it (`[]`: main only) and drops the
   * legacy keys; `null` removes the list and the legacy keys, so the role order applies (D-085).
   * `model` is "" or missing for the harness default.
   */
  fallbacks?: { harness: string; model?: string }[] | null;
}

/** What validateTeam checks against besides the rows themselves. */
export interface TeamContext {
  /** The installed skill pack's names. Unset: skill names are checked for shape only. */
  skills?: readonly string[];
  /** The merged roles. Unset: the five presets. */
  roles?: RoleMap;
}

/** Agent names become TOML keys and file names, so they stay plain. */
export const AGENT_NAME = /^[a-z][a-z0-9_-]*$/;
export const MAX_AGENT_NAME = 40;
export const MAX_MODEL = 100;
export const MAX_INSTRUCTIONS = 20_000;
/** A skill name, as a skill folder or its frontmatter names it. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when the text holds a control character, such as a newline or a NUL. */
export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const MODEL_DASH = "A model id cannot start with -.";

/**
 * One model id for one harness, as a team save and the model check (MET-1040) take it.
 * Undefined when valid. An id that starts with `-` is refused, so it never reads as a flag
 * when it goes into argv after `--model`. The empty id is the caller's own rule.
 */
export function validateModelId(harness: string, model: string): string | undefined {
  if (model.length > MAX_MODEL || hasControlChar(model)) {
    return `Use one line of at most ${MAX_MODEL} characters.`;
  }
  if (model.startsWith("-")) return MODEL_DASH;
  if (harness === "opencode" && !OPENCODE_MODEL.test(model)) {
    return "Use <provider>/<model>, with an optional #variant, such as opencode-go/glm-5.3-flash#high.";
  }
  return undefined;
}

/**
 * Errors keyed by `<row>.<field>`, plus `team` for the whole list. Empty when valid.
 * Messages say what to do, in one short sentence.
 */
export function validateTeam(
  rows: readonly TeamRow[],
  context: TeamContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const seen = new Set<string>();
  rows.forEach((row, i) => {
    const name = row.name.trim();
    if (name === "") errors[`${i}.name`] = "Enter a name.";
    else if (!AGENT_NAME.test(name) || name.length > MAX_AGENT_NAME) {
      errors[`${i}.name`] = "Use lowercase letters, digits, - and _, starting with a letter.";
    } else if (seen.has(name)) errors[`${i}.name`] = "Another agent has this name.";
    seen.add(name);
    const roleNames = listRoleNames(context.roles);
    if (!roleNames.includes(row.role)) {
      errors[`${i}.role`] = `Pick a role: ${roleNames.join(", ")}.`;
    }
    if (!(HARNESSES as readonly string[]).includes(row.harness)) {
      errors[`${i}.harness`] = `Pick a harness: ${HARNESSES.join(", ")}.`;
    }
    const model = row.model ?? "";
    const modelError = model === "" ? undefined : validateModelId(row.harness, model);
    if (modelError !== undefined) errors[`${i}.model`] = modelError;
    if (row.level !== undefined && !isAgentLevel(row.level)) {
      errors[`${i}.level`] = "Pick a level: junior, senior.";
    }
    const effort = row.effort ?? "";
    if (effort !== "" && (HARNESSES as readonly string[]).includes(row.harness)) {
      const levels = effortsOf(row.harness as HarnessId);
      if (levels.length === 0) {
        errors[`${i}.effort`] =
          `${row.harness} has no effort levels. Add a #variant to the model instead.`;
      } else if (!levels.includes(effort)) {
        errors[`${i}.effort`] = `Pick an effort: ${levels.join(", ")}.`;
      }
    }
    if (row.fallbacks) {
      const ids = new Set<string>();
      for (const step of row.fallbacks) {
        const stepModel = step.model ?? "";
        if (!(HARNESSES as readonly string[]).includes(step.harness)) {
          errors[`${i}.fallbacks`] = `Pick a harness: ${HARNESSES.join(", ")}.`;
        } else if (ids.has(step.harness)) {
          errors[`${i}.fallbacks`] = `${step.harness} is already in the fallback list.`;
        } else if (stepModel.length > MAX_MODEL || hasControlChar(stepModel)) {
          errors[`${i}.fallbacks`] = `Use one line of at most ${MAX_MODEL} characters.`;
        } else if (stepModel.startsWith("-")) {
          errors[`${i}.fallbacks`] = MODEL_DASH;
        } else if (
          step.harness === "opencode" &&
          stepModel !== "" &&
          !OPENCODE_MODEL.test(stepModel)
        ) {
          errors[`${i}.fallbacks`] = "Use <provider>/<model> for an opencode step.";
        }
        ids.add(step.harness);
      }
    }
    const skills = row.skills ?? []; // null and missing: no names to check
    const badShape = skills.find((s) => !SKILL_NAME.test(s) || s.length > MAX_AGENT_NAME * 2);
    if (badShape !== undefined) {
      errors[`${i}.skills`] = "Use skill names: letters, digits, -, _ and .";
    } else if (context.skills !== undefined) {
      const missing = skills.find((s) => !context.skills?.includes(s));
      if (missing !== undefined) {
        const installed = [...context.skills].sort().join(", ") || "none";
        errors[`${i}.skills`] = `No installed skill is named ${missing}. Installed: ${installed}.`;
      }
    }
    const instructions = row.instructions ?? "";
    if (
      instructions.length > MAX_INSTRUCTIONS ||
      hasControlChar(instructions.replace(/[\n\t]/g, ""))
    ) {
      errors[`${i}.instructions`] = `Use plain text of at most ${MAX_INSTRUCTIONS} characters.`;
    }
  });
  if (rows.filter((r) => kindOf(r.role, context.roles) === "coordinator").length !== 1) {
    errors.team = "The team needs exactly one coordinator.";
  }
  return errors;
}

/** An OpenCode provider id, such as `deepseek` or `opencode-go`. */
export const OPENCODE_PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * An OpenCode model id, `<provider>/<model>`, such as `deepseek/deepseek-chat` or
 * `openrouter/qwen/qwen3-coder`. The model part may hold `/`, `:`, `.`, `@` and `+`. An
 * optional `#variant`, such as `#high`, picks the reasoning effort (D-036).
 */
export const OPENCODE_MODEL =
  /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:@+/-]*(?:#[\w.-]+)?$/;

/** The provider of an OpenCode model id, or undefined when the id is not valid. */
export function opencodeProvider(model: string): string | undefined {
  if (model.length > MAX_MODEL || !OPENCODE_MODEL.test(model)) return undefined;
  return model.slice(0, model.indexOf("/"));
}
