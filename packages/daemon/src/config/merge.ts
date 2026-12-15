import {
  AGENT_FIELDS,
  type Agent,
  type AgentLayerEntry,
  type AgentLevel,
  ConfigError,
  type ConfigLayer,
  type ConfigValueSource,
  checkEffort,
  DEFAULT_AGENTS,
  DEFAULT_SETTINGS,
  type DeepPartial,
  type FallbackStep,
  HARNESSES,
  type HarnessId,
  type InstructionBlock,
  LINEAR_STATE_KEYS,
  listRoleNames,
  type McpServerConfig,
  type MergedConfig,
  type ResolvedAgentConfig,
  type RoleName,
  type RoleSettings,
  type RoleSource,
  type Rule,
  resolveRoles,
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

interface AgentDraft extends Omit<Agent, "role" | "level"> {
  role?: RoleName;
  level?: AgentLevel;
  label?: string;
  keyPrefix?: string;
  /** Where the effort was set, for the error when the merged harness does not take it. */
  effortFrom?: { label: string; key: string };
}

const keyOf = (prefix: string, key: string) => (prefix === "" ? key : `${prefix}.${key}`);

/** The result of one merge pass: the config and where each dotted key's value came from. */
export interface MergedConfigWithSources {
  config: MergedConfig;
  sources: Record<string, ConfigValueSource>;
}

/** Dotted paths of the scalar and array leaves a settings table sets. */
function collectSourcePaths(value: unknown, prefix: string, out: string[]): void {
  if (value === undefined) return;
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) collectSourcePaths(child, keyOf(prefix, key), out);
    }
    return;
  }
  if (prefix !== "") out.push(prefix);
}

const AGENT_SOURCE_FIELDS = [...AGENT_FIELDS, "instructions"] as const;

/** Every known config path; one no layer sets answers `default` (MET-1037). */
function knownConfigPaths(agentNames: readonly string[]): string[] {
  const keys: string[] = [
    "task_source",
    "repos",
    "limits.max_projects",
    "limits.max_runs",
    "limits.max_concurrent",
    "limits.max_parents",
    "limits.budget_minutes.S",
    "limits.budget_minutes.M",
    "limits.token_budget.S",
    "limits.token_budget.M",
    "limits.cached_token_weight",
    "limits.max_turns.S",
    "limits.max_turns.M",
    "limits.qa_max_failures",
    "limits.max_review_rounds",
    "linear.team_id",
    "linear.project",
    "linear.milestone",
    "linear.area_labels",
    "linear.title_pattern",
    "linear.body_template",
    "linear.adopted",
    "linear.adopted_at",
    ...LINEAR_STATE_KEYS.map((key) => `linear.states.${key}`),
    "slack.channel",
    "slack.summary_time",
    "slack.time_zone",
    "merge.protected_paths",
    "merge.label",
    "merge.method",
    "qa.setup_command",
    "qa.test_command",
    "qa.kind",
    "qa.start",
    "qa.url",
    "qa.health",
    "qa.seed",
    "qa.build",
    "qa.env",
    "daemon.port",
    "daemon.self_update",
  ];
  for (const harness of HARNESSES) {
    keys.push(
      `harnesses.${harness}.bin`,
      `harnesses.${harness}.model`,
      `harnesses.${harness}.effort`,
    );
  }
  for (const name of agentNames) {
    for (const field of AGENT_SOURCE_FIELDS) keys.push(`agents.${name}.${field}`);
  }
  return keys;
}

/** The D-098 adopted Linear mapping keys: Project-owned whenever a Project is set. */
const LINEAR_MAPPING_PATHS = [
  "linear.team_id",
  "linear.project",
  "linear.milestone",
  "linear.area_labels",
  "linear.title_pattern",
  "linear.body_template",
  "linear.adopted",
  "linear.adopted_at",
  ...LINEAR_STATE_KEYS.map((key) => `linear.states.${key}`),
];

/**
 * Merges layers in order (global, Project, repo) over the defaults, and reports each
 * merged value's source in the same pass (MET-1037).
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
export function mergeLayersWithSources(layers: readonly ConfigLayer[]): MergedConfigWithSources {
  const sources: Record<string, ConfigValueSource> = {};
  let settings: Settings = structuredClone(DEFAULT_SETTINGS);
  for (const layer of layers) {
    settings = deepMerge<Settings>(settings, layer.settings);
    const paths: string[] = [];
    collectSourcePaths(layer.settings, "", paths);
    for (const path of paths) sources[path] = layer.scope;
    if (layer.repos !== undefined) sources.repos = layer.scope;
    for (const [name, server] of Object.entries(layer.mcp)) {
      for (const key of ["command", "args", "env"]) delete sources[`mcp.${name}.${key}`];
      for (const key of Object.keys(server)) sources[`mcp.${name}.${key}`] = layer.scope;
    }
    for (const [name, entry] of Object.entries(layer.skillSettings)) {
      for (const key of Object.keys(entry)) {
        sources[`skills.${name}.${key}`] = layer.scope;
      }
    }
  }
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
    sources["linear.adopted"] = "project";
  }

  // D-101: presets are the base layer under every config layer. A Project with agents
  // ignores global roles, like the D-091 roster rule. Each table merges by role name.
  const projectHasAgents = layers.some(
    (layer) => layer.scope === "project" && Object.keys(layer.agents).length > 0,
  );
  const roleSettings: Record<string, Partial<RoleSettings>> = {};
  const roleSources: Record<string, RoleSource> = {};
  for (const layer of layers) {
    if (projectHasAgents && layer.scope === "global") continue;
    for (const [name, entry] of Object.entries(layer.roles ?? {})) {
      const previous = roleSettings[name] ?? {};
      roleSettings[name] = {
        ...previous,
        kind: entry.kind,
        ...(entry.skills === undefined ? {} : { skills: [...entry.skills] }),
        ...(entry.instructions === undefined ? {} : { instructions: entry.instructions }),
        ...(entry.areas === undefined ? {} : { areas: [...entry.areas] }),
      };
      roleSources[name] = layer.scope;
    }
  }
  const roles = resolveRoles({ roles: roleSettings }, roleSources);

  const agentKey = (name: string, field: string) => `agents.${name}.${field}`;
  const entrySource = (
    layer: ConfigLayer,
    entry: AgentLayerEntry,
    field: string,
  ): ConfigValueSource => (entry.agentFields?.includes(field) ? "agent" : layer.scope);
  const drafts = new Map<string, AgentDraft>();
  for (const [name, def] of Object.entries(DEFAULT_AGENTS)) {
    drafts.set(name, { name, ...def, instructions: [] });
  }
  for (const layer of layers) {
    if (projectHasAgents && layer.scope === "global") continue;
    for (const [name, entry] of Object.entries(layer.agents)) {
      let draft = drafts.get(name);
      if (draft === undefined) {
        draft = { name, harness: "claude-code", instructions: [] };
        drafts.set(name, draft);
      }
      const setSource = (field: string) => {
        sources[agentKey(name, field)] = entrySource(layer, entry, field);
      };
      if (entry.role !== undefined) {
        draft.role = entry.role;
        setSource("role");
      }
      if (entry.harness !== undefined) {
        // A model id belongs to one harness (review R2): when a layer changes the
        // harness without a model, the model the built-in roster or a lower layer set
        // for the old harness must not reach the new one. 'Harness default' wins.
        if (entry.harness !== draft.harness && entry.model === undefined) {
          delete draft.model;
          delete sources[agentKey(name, "model")];
        }
        // The same for effort: a level belongs to one harness's effort list (MET-343).
        if (entry.harness !== draft.harness && entry.effort === undefined) {
          delete draft.effort;
          delete sources[agentKey(name, "effort")];
        }
        draft.harness = entry.harness;
        setSource("harness");
      }
      if (entry.model !== undefined) {
        // An empty model is the harness default: it clears the model a lower layer or
        // the roster set, so the dispatch passes no model flag (review R2).
        if (entry.model === "") delete draft.model;
        else draft.model = entry.model;
        setSource("model");
      }
      if (entry.level !== undefined) {
        draft.level = entry.level;
        setSource("level");
      }
      // D-085: the highest layer that sets either form wins as a whole; lists never concatenate.
      if (entry.fallbacks !== undefined) {
        draft.fallbacks = entry.fallbacks.map((step) => ({ ...step }));
        delete draft.fallback_harness;
        delete draft.fallback_model;
        delete sources[agentKey(name, "fallback_harness")];
        delete sources[agentKey(name, "fallback_model")];
        setSource("fallbacks");
      } else if (entry.fallback_harness !== undefined || entry.fallback_model !== undefined) {
        delete draft.fallbacks;
        delete sources[agentKey(name, "fallbacks")];
        if (entry.fallback_harness !== undefined) {
          draft.fallback_harness = entry.fallback_harness;
          delete draft.fallback_model;
          delete sources[agentKey(name, "fallback_model")];
          setSource("fallback_harness");
        }
        if (entry.fallback_model !== undefined) {
          draft.fallback_model = entry.fallback_model;
          setSource("fallback_model");
        }
      }
      if (entry.opencode_permission !== undefined) {
        draft.opencode_permission = deepMerge(
          draft.opencode_permission ?? {},
          entry.opencode_permission,
        );
        setSource("opencode_permission");
      }
      if (entry.character !== undefined) {
        draft.character = entry.character;
        setSource("character");
      }
      if (entry.avatar !== undefined) {
        draft.avatar = entry.avatar;
        setSource("avatar");
      }
      if (entry.effort !== undefined) {
        // An empty effort is the harness default, as an empty model is.
        if (entry.effort === "") delete draft.effort;
        else {
          draft.effort = entry.effort;
          draft.effortFrom = { label: entry.label, key: keyOf(entry.keyPrefix, "effort") };
        }
        setSource("effort");
      }
      if (entry.skills !== undefined) {
        draft.skills = [...entry.skills];
        setSource("skills");
      }
      if (entry.instructions !== undefined) {
        draft.instructions.push(entry.instructions);
        setSource("instructions");
      }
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
    const key = keyPrefix ? `${keyPrefix}.role` : "role";
    if (role === undefined) {
      throw new ConfigError(
        label ?? rest.name,
        key,
        `required for agents other than the defaults, expected one of ${listRoleNames(roles).join(", ")}`,
      );
    }
    if (roles[role] === undefined) {
      throw new ConfigError(
        label ?? rest.name,
        key,
        `Pick a role: ${listRoleNames(roles).join(", ")}.`,
      );
    }
    agents[rest.name] = { ...rest, role, level: rest.level ?? "senior" };
  }

  const mcpByName = new Map<string, McpServerConfig>();
  for (const layer of layers) {
    for (const [name, server] of Object.entries(layer.mcp)) mcpByName.set(name, server);
  }
  const mcp = Object.fromEntries([...mcpByName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  const config: MergedConfig = {
    ...settings,
    agents,
    roles,
    mcp,
    rules: byName<Rule>(layers.map((l) => l.rules)),
    skills: enabledSkills(layers),
    instructions: layers
      .map((l) => l.instructions)
      .filter((b): b is InstructionBlock => b !== undefined),
  };

  // D-098: when a Project is set, the adopted Linear mapping is reported as Project-owned.
  const hasProject = layers.some((layer) => layer.scope === "project");
  if (hasProject) {
    for (const path of LINEAR_MAPPING_PATHS) {
      if (sources[path] !== undefined) sources[path] = "project";
    }
  }
  // Every known key exists in the answer; one no layer sets answers `default`.
  const known = knownConfigPaths(
    [...new Set([...Object.keys(DEFAULT_AGENTS), ...Object.keys(agents), ...drafts.keys()])].sort(),
  );
  for (const path of known) {
    if (sources[path] === undefined) sources[path] = "default";
  }
  for (const name of Object.keys(mcp)) {
    for (const key of ["command", "args", "env"]) {
      const path = `mcp.${name}.${key}`;
      if (sources[path] === undefined) sources[path] = "default";
    }
  }
  return { config, sources };
}

/**
 * Merges layers in order (global, Project, repo) over the defaults.
 * Scalars override, tables deep-merge, rules, skills and MCP servers merge by
 * name with the later layer winning (a server is replaced whole, not deep-merged),
 * and instruction text accumulates in layer order.
 */
export function mergeLayers(layers: readonly ConfigLayer[]): MergedConfig {
  return mergeLayersWithSources(layers).config;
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
  const role = merged.roles?.[agent.role];
  const roleInstructions = role?.instructions.trim() ?? "";
  const resolved: ResolvedAgentConfig = {
    name: agent.name,
    role: agent.role,
    ...(role === undefined ? {} : { kind: role.kind, role_skills: [...role.skills] }),
    harness: agent.harness,
    level: agent.level ?? "senior",
    // D-101: global AGENTS.md, Project AGENTS.md, repo AGENTS.md, role instructions, agent.
    instructions: [
      ...merged.instructions.map((b) => b.text.trim()),
      ...(roleInstructions === "" ? [] : [roleInstructions]),
      ...agent.instructions.map((b) => b.text.trim()),
    ]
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
