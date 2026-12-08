import {
  AGENT_ROLES,
  type Agent,
  type AgentRole,
  ConfigError,
  type ConfigLayer,
  checkEffort,
  DEFAULT_AGENTS,
  DEFAULT_SETTINGS,
  type DeepPartial,
  type FallbackStep,
  type HarnessId,
  type InstructionBlock,
  type McpServerConfig,
  type MergedConfig,
  type ResolvedAgentConfig,
  type Rule,
  type Settings,
  type Skill,
} from "@harnessd/shared";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Tables deep-merge; scalars and arrays from `over` replace `base`. */
export function deepMerge<T>(base: T, over: DeepPartial<T> | undefined): T {
  if (over === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(over)) return over as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value !== undefined) out[key] = deepMerge(base[key], value);
  }
  return out as T;
}

function byName<T extends { name: string }>(lists: T[][]): T[] {
  const map = new Map<string, T>();
  for (const list of lists) for (const item of list) map.set(item.name, item);
  return [...map.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

interface AgentDraft extends Omit<Agent, "role"> {
  role?: AgentRole;
  label?: string;
  keyPrefix?: string;
  /** Where the effort was set, for the error when the merged harness does not take it. */
  effortFrom?: { label: string; key: string };
}

const keyOf = (prefix: string, key: string) => (prefix === "" ? key : `${prefix}.${key}`);

/**
 * Merges layers in order (global, Project, repo) over the defaults.
 * Scalars override, tables deep-merge, rules, skills and MCP servers merge by
 * name with the later layer winning (a server is replaced whole, not deep-merged),
 * and instruction text accumulates in layer order. A layer that changes an agent's
 * harness without a model drops the model the roster or a lower layer set for the
 * old harness (review R2): a model id belongs to one harness.
 *
 * Once a Project layer defines any agent, the global agent tables stop joining the
 * team merge for that Project (D-091): the roster copy is independent of later global
 * agent edits. Global settings, rules, skills and AGENTS.md still merge.
 */
export function mergeLayers(layers: readonly ConfigLayer[]): MergedConfig {
  let settings: Settings = structuredClone(DEFAULT_SETTINGS);
  for (const layer of layers) settings = deepMerge<Settings>(settings, layer.settings);
  // `linear.adopted` is the Project's own confirmation record (D-096, MET-460). When a Project
  // layer sets it, that value wins: a repo layer cannot mark a pending Project adopted, and a
  // global value cannot undo a Project's confirmation. With no Project value (a single-repo
  // setup), the key keeps the normal layer order, like every other key.
  let projectAdopted: boolean | undefined;
  for (const layer of layers) {
    const own = layer.settings.linear?.adopted;
    if (layer.scope === "project" && own !== undefined) projectAdopted = own;
  }
  if (projectAdopted !== undefined) {
    settings = { ...settings, linear: { ...settings.linear, adopted: projectAdopted } };
  }

  const drafts = new Map<string, AgentDraft>();
  for (const [name, def] of Object.entries(DEFAULT_AGENTS)) {
    drafts.set(name, { name, ...def, instructions: [] });
  }
  const projectHasAgents = layers.some(
    (layer) => layer.scope === "project" && Object.keys(layer.agents).length > 0,
  );
  for (const layer of layers) {
    if (projectHasAgents && layer.scope === "global") continue;
    for (const [name, entry] of Object.entries(layer.agents)) {
      let draft = drafts.get(name);
      if (draft === undefined) {
        draft = { name, harness: "claude-code", instructions: [] };
        drafts.set(name, draft);
      }
      if (entry.role !== undefined) draft.role = entry.role;
      if (entry.harness !== undefined) {
        // A model id belongs to one harness (review R2): when a layer changes the
        // harness without a model, the model the built-in roster or a lower layer set
        // for the old harness must not reach the new one. 'Harness default' wins.
        if (entry.harness !== draft.harness && entry.model === undefined) delete draft.model;
        // The same for effort: a level belongs to one harness's effort list (MET-343).
        if (entry.harness !== draft.harness && entry.effort === undefined) delete draft.effort;
        draft.harness = entry.harness;
      }
      if (entry.model !== undefined) {
        // An empty model is the harness default: it clears the model a lower layer or
        // the roster set, so the dispatch passes no model flag (review R2).
        if (entry.model === "") delete draft.model;
        else draft.model = entry.model;
      }
      // D-085: the highest layer that sets either form wins as a whole; lists never concatenate.
      if (entry.fallbacks !== undefined) {
        draft.fallbacks = entry.fallbacks.map((step) => ({ ...step }));
        delete draft.fallback_harness;
        delete draft.fallback_model;
      } else if (entry.fallback_harness !== undefined || entry.fallback_model !== undefined) {
        delete draft.fallbacks;
        if (entry.fallback_harness !== undefined) {
          draft.fallback_harness = entry.fallback_harness;
          delete draft.fallback_model;
        }
        if (entry.fallback_model !== undefined) draft.fallback_model = entry.fallback_model;
      }
      if (entry.opencode_permission !== undefined) {
        draft.opencode_permission = deepMerge(
          draft.opencode_permission ?? {},
          entry.opencode_permission,
        );
      }
      if (entry.character !== undefined) draft.character = entry.character;
      if (entry.avatar !== undefined) draft.avatar = entry.avatar;
      if (entry.effort !== undefined) {
        // An empty effort is the harness default, as an empty model is.
        if (entry.effort === "") delete draft.effort;
        else {
          draft.effort = entry.effort;
          draft.effortFrom = { label: entry.label, key: keyOf(entry.keyPrefix, "effort") };
        }
      }
      if (entry.skills !== undefined) draft.skills = [...entry.skills];
      if (entry.instructions !== undefined) draft.instructions.push(entry.instructions);
      draft.label ??= entry.label;
      draft.keyPrefix ??= entry.keyPrefix;
    }
  }

  const agents: Record<string, Agent> = {};
  for (const { label, keyPrefix, role, effortFrom, ...rest } of drafts.values()) {
    // MET-343: the effort must be in the merged harness's effort list.
    if (rest.effort !== undefined) {
      checkEffort(
        rest.harness,
        rest.effort,
        effortFrom?.label ?? label ?? rest.name,
        effortFrom?.key ?? "effort",
      );
    }
    if (role === undefined) {
      const key = keyPrefix ? `${keyPrefix}.role` : "role";
      throw new ConfigError(
        label ?? rest.name,
        key,
        `required for agents other than the defaults, expected one of ${AGENT_ROLES.join(", ")}`,
      );
    }
    agents[rest.name] = { ...rest, role };
  }

  const mcpByName = new Map<string, McpServerConfig>();
  for (const layer of layers) {
    for (const [name, server] of Object.entries(layer.mcp)) mcpByName.set(name, server);
  }
  const mcp = Object.fromEntries([...mcpByName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  return {
    ...settings,
    agents,
    mcp,
    rules: byName<Rule>(layers.map((l) => l.rules)),
    skills: enabledSkills(layers),
    instructions: layers
      .map((l) => l.instructions)
      .filter((b): b is InstructionBlock => b !== undefined),
  };
}

/**
 * Skills merged by name, minus those turned off. Each layer's `[skills.<name>] enabled`
 * applies to the skills merged so far, so a workspace can turn off a global skill.
 */
function enabledSkills(layers: readonly ConfigLayer[]): Skill[] {
  const map = new Map<string, Skill>();
  const off = new Set<string>();
  for (const layer of layers) {
    for (const skill of layer.skills) map.set(skill.name, skill);
    for (const [name, s] of Object.entries(layer.skillSettings)) {
      if (s.enabled === false) off.add(name);
      else if (s.enabled === true) off.delete(name);
    }
  }
  return byName<Skill>([[...map.values()].filter((s) => !off.has(s.name))]);
}

/** Where an agent's fallback steps come from (D-085). */
export type FallbacksSource = "list" | "legacy" | "role";

/**
 * The configured fallback steps of an agent and their source (D-085). An explicit list
 * is `list`; the legacy pair is a one-item `legacy` list; neither is `[]` with `role`.
 * A step on the agent's own harness is dropped (D-035).
 */
export function resolveFallbacks(
  agent: Pick<ResolvedAgentConfig, "harness" | "fallbacks" | "fallback_harness" | "fallback_model">,
): { steps: FallbackStep[]; source: FallbacksSource } {
  if (agent.fallbacks !== undefined) {
    return {
      steps: agent.fallbacks.filter((s) => s.harness !== agent.harness),
      source: "list",
    };
  }
  if (agent.fallback_harness !== undefined) {
    const steps: FallbackStep[] =
      agent.fallback_harness === agent.harness
        ? []
        : [
            agent.fallback_model === undefined
              ? { harness: agent.fallback_harness }
              : { harness: agent.fallback_harness, model: agent.fallback_model },
          ];
    return { steps, source: "legacy" };
  }
  return { steps: [], source: "role" };
}

/** The effective config for one agent: global → Project → repo → agent. */
export function resolveAgentConfig(merged: MergedConfig, agentName: string): ResolvedAgentConfig {
  const agent = merged.agents[agentName];
  if (agent === undefined) {
    const known = Object.keys(merged.agents).join(", ");
    throw new Error(`unknown agent "${agentName}", expected one of ${known}`);
  }
  const resolved: ResolvedAgentConfig = {
    name: agent.name,
    role: agent.role,
    harness: agent.harness,
    instructions: [...merged.instructions, ...agent.instructions]
      .map((b) => b.text.trim())
      .filter((t) => t !== "")
      .join("\n\n"),
    rules: merged.rules,
    // MET-343: the agent's skills key narrows the set; it never adds a skill.
    skills:
      agent.skills === undefined
        ? merged.skills
        : merged.skills.filter((s) => agent.skills?.includes(s.name)),
  };
  // MET-343: an agent with no model or effort runs its harness's default (glossary).
  const own = merged.harnesses[agent.harness];
  const model = agent.model ?? own?.model;
  if (model !== undefined && model !== "") resolved.model = model;
  const effort = agent.effort ?? own?.effort;
  if (effort !== undefined && effort !== "") resolved.effort = effort;
  if (agent.skills !== undefined) resolved.skill_names = [...agent.skills];
  const defaults = harnessDefaults(merged);
  if (Object.keys(defaults).length > 0) resolved.harness_defaults = defaults;
  if (agent.fallback_harness !== undefined) resolved.fallback_harness = agent.fallback_harness;
  if (agent.fallback_model !== undefined) resolved.fallback_model = agent.fallback_model;
  if (agent.fallbacks !== undefined) resolved.fallbacks = agent.fallbacks.map((s) => ({ ...s }));
  if (agent.opencode_permission !== undefined)
    resolved.opencode_permission = agent.opencode_permission;
  if (agent.character !== undefined) resolved.character = agent.character;
  if (agent.avatar !== undefined) resolved.avatar = agent.avatar;
  return resolved;
}

/** Each harness's default model and effort, only where the config sets one (MET-343). */
function harnessDefaults(
  merged: MergedConfig,
): NonNullable<ResolvedAgentConfig["harness_defaults"]> {
  const out: NonNullable<ResolvedAgentConfig["harness_defaults"]> = {};
  for (const [id, h] of Object.entries(merged.harnesses) as Array<
    [HarnessId, { model?: string; effort?: string } | undefined]
  >) {
    const entry: { model?: string; effort?: string } = {};
    if (h?.model) entry.model = h.model;
    if (h?.effort) entry.effort = h.effort;
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return out;
}
