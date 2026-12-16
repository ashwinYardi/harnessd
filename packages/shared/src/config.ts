// Typed schema for the harnessd parent config (D-004). See docs/CONFIG.md.
//
// Field names mirror the TOML keys (snake_case) so that a validation error path
// is exactly the key the user typed.
//
// Note: index.ts re-exports this module and this module imports from index.ts.
// Only touch imported values inside functions, never at module top level.

import { effortsOf, HARNESSES, type HarnessId, isHarnessId } from "./index.ts";
import {
  isRoleKind,
  ROLE_KINDS,
  ROLE_NAME,
  ROLE_PRESET_NAMES,
  type Role,
  type RoleKind,
  type RoleName,
  type RoleSettings,
} from "./roles.ts";
import { isSecretReference } from "./secrets.ts";

/** Task sizes that get a budget. L has none: it must be split (D-014). */
export const BUDGET_SIZES = ["S", "M"] as const;
export type BudgetSize = (typeof BUDGET_SIZES)[number];

export interface LimitsConfig {
  /**
   * Projects building at once in the daemon (D-092). Global layer only. A Project is
   * building while it has an admitted parent in flight (D-050, D-057).
   */
  max_projects: number;
  /**
   * Agent runs at once across every Project in the daemon (D-092). Global layer only. The
   * coordinator chat, a tests-only QA round, the QA app and limit reads take no slot.
   */
  max_runs: number;
  /** Agent runs at once in one Project. The D-014 cap of 3 bounds it (D-092). */
  max_concurrent: number;
  /**
   * Parents in flight at once, from a parent's grill until it is Done, Canceled or
   * Needs input (D-050). Does not replace max_concurrent.
   */
  max_parents: number;
  budget_minutes: Record<BudgetSize, number>;
  /** Weighted tokens one parent may spend across its grill, plan, part and QA runs (D-043). */
  token_budget: Record<BudgetSize, number>;
  /** Rate of a cached token against a new input token in the token budget, 0 to 1 (D-043). */
  cached_token_weight: number;
  /**
   * Model turns one builder part run may take, keyed by size (D-045). No default: a size
   * with no value has no turn cap (D-070).
   */
  max_turns: Partial<Record<BudgetSize, number>>;
  qa_max_failures: number;
  /**
   * Deprecated and ignored (D-102): a part gets one review pass, so no round cap applies.
   * The key still parses so existing configs keep loading. Default 6.
   */
  max_review_rounds: number;
}

/** The limits only the global config.toml may set: they cap the whole daemon (D-092). */
export const GLOBAL_ONLY_LIMITS = ["max_projects", "max_runs"] as const;

/** The task sources a config can select (D-087). */
export const TASK_SOURCES = ["linear", "markdown"] as const;
export type TaskSourceId = (typeof TASK_SOURCES)[number];

export function isTaskSourceId(value: string): value is TaskSourceId {
  return (TASK_SOURCES as readonly string[]).includes(value);
}

/** The harnessd states a Project can map to a Linear workspace state (D-096). */
export const LINEAR_STATE_KEYS = [
  "backlog",
  "ready",
  "in_progress",
  "in_review",
  "done",
  "needs_input",
  "canceled",
] as const;

export type LinearStateKey = (typeof LINEAR_STATE_KEYS)[number];

/** The workspace state name each harnessd state uses when `[linear.states]` sets none. */
export const DEFAULT_LINEAR_STATES: Record<LinearStateKey, string> = {
  backlog: "Backlog",
  ready: "Ready",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  needs_input: "Needs input",
  canceled: "Canceled",
};

/** A `[linear.states]` map: a harnessd state key to the workspace's state name (D-096). */
export type LinearStateMap = Partial<Record<LinearStateKey, string>>;

/** The key for a harnessd state's display name, or undefined for any other name. */
export function linearStateKeyOf(name: string): LinearStateKey | undefined {
  switch (name.trim().toLowerCase()) {
    case "backlog":
      return "backlog";
    case "ready":
      return "ready";
    case "in progress":
      return "in_progress";
    case "in review":
      return "in_review";
    case "done":
      return "done";
    case "needs input":
      return "needs_input";
    case "canceled":
    case "cancelled":
      return "canceled";
    default:
      return undefined;
  }
}

/**
 * The workspace name for a harnessd state: the `[linear.states]` value when it sets one,
 * else today's name (D-096). A name that is not a harnessd state is returned unchanged.
 */
export function resolveLinearStateName(states: LinearStateMap | undefined, name: string): string {
  const key = linearStateKeyOf(name);
  if (key === undefined) return name;
  return states?.[key] ?? DEFAULT_LINEAR_STATES[key];
}

/** A lowercased Linear state name to harnessd's own state name (D-096). */
export type LinearStateInverse = ReadonlyMap<string, string>;

/**
 * The inverse of `[linear.states]`: every workspace state name, mapped or today's, to its
 * harnessd name. A Linear read is mapped through this once, so no caller sees a raw name
 * (D-096).
 */
export function linearStateInverse(states: LinearStateMap | undefined): LinearStateInverse {
  const out = new Map<string, string>();
  for (const key of LINEAR_STATE_KEYS) {
    const name = states?.[key] ?? DEFAULT_LINEAR_STATES[key];
    out.set(name.trim().toLowerCase(), DEFAULT_LINEAR_STATES[key]);
  }
  return out;
}

export interface LinearConfig {
  team_id?: string;
  project?: string;
  /** A Linear project milestone name for new issues and the loop's scope (D-096). */
  milestone?: string;
  /** The workspace state each harnessd state uses; a missing key keeps today's name (D-096). */
  states?: LinearStateMap;
  /** The labels that name an area in this workspace (D-096). */
  area_labels?: string[];
  /** The confirmed issue title pattern; "" means none (MET-460, D-096). */
  title_pattern?: string;
  /** The confirmed issue body template; "" means none (MET-460, D-096). */
  body_template?: string;
  /**
   * False on a newly connected Project until the owner confirms the proposal (MET-460 R3).
   * True after an adoption; absent on a config that predates the marker (the legacy path).
   */
  adopted?: boolean;
  /** ISO time the owner confirmed the coordinator's workspace proposal (D-096). */
  adopted_at?: string;
}

/**
 * Slack #harnessd (D-015, D-021). The webhook url is a secret: it comes only from
 * HARNESSD_SLACK_WEBHOOK_URL, never from a config file.
 */
export interface SlackConfig {
  /** A label for the start line; the webhook fixes the real channel. */
  channel: string;
  /** When the daily summary goes out, "HH:MM" in `time_zone`. */
  summary_time: string;
  /** An IANA time zone. */
  time_zone: string;
}

/** How QA runs the product (MET-177). `cli` runs a command, not a server. */
export const QA_KINDS = ["web", "api", "cli"] as const;
export type QaKind = (typeof QA_KINDS)[number];

export function isQaKind(value: string): value is QaKind {
  return (QA_KINDS as readonly string[]).includes(value);
}

/** An environment variable name `qa.env` may pass through to the product. */
export const QA_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** How harnessd itself checks a PR before QA approves it (D-013), and how QA runs it. */
export interface QaConfig {
  /** Run first in the fresh QA worktree, e.g. to install dependencies. Empty skips it. */
  setup_command: string;
  /** The repo's tests. QA never approves when it fails, whatever the model says. */
  test_command: string;
  /**
   * How QA runs the product: web, api or cli. Unset means no live QA: QA judges the
   * tests and the diff only (MET-177).
   */
  kind?: QaKind;
  /**
   * The command that starts the product, with `{port}` where the app should listen.
   * For cli it is the command QA calls; harnessd does not run it as a server.
   */
  start?: string;
  /** Where the product answers, with `{port}` standing for a free port. Web and api only. */
  url?: string;
  /** A path or command that succeeds once the product is ready. Optional for cli. */
  health?: string;
  /** An optional command run once after build, before health checks. */
  seed?: string;
  /** An optional command run before start, e.g. to build the product. */
  build?: string;
  /** Variable names passed from the daemon's environment to the product's commands. */
  env?: string[];
}

/** Live QA is on only when the repo declares how to run its product (MET-177). */
export function isLiveQa(qa: Pick<QaConfig, "kind">): boolean {
  return qa.kind !== undefined;
}

export interface DaemonConfig {
  /** Port of the local HTTP API on 127.0.0.1. 0 picks a free port. */
  port: number;
  /**
   * When the repo is harnessd's own install, rebuild and restart after a merge to the
   * default branch (MET-63, docs/LOOP.md "Self-update"). Default true.
   */
  self_update: boolean;
}

/** How the merge gate merges a PR (`gh pr merge --squash` and so on). */
export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export function isMergeMethod(value: string): value is MergeMethod {
  return (MERGE_METHODS as readonly string[]).includes(value);
}

/** The merge gate (D-013, docs/LOOP.md "Merge"). */
export interface MergeConfig {
  /**
   * Globs matched against each changed file's repo path, case-insensitively. A glob
   * without a `/` matches the file name at any depth. A PR touching any of them waits
   * for a human (D-013).
   */
  protected_paths: string[];
  /** The label a protected PR gets. */
  label: string;
  /** How a PR that passes the gate is merged. */
  method: MergeMethod;
}

type OpenCodePermissionAction = "allow" | "deny";
export type OpenCodePermission = Record<
  string,
  OpenCodePermissionAction | Record<string, OpenCodePermissionAction>
>;

/** One step of an agent's `fallbacks` list (D-085). `model` is empty or missing for the harness default. */
export interface FallbackStep {
  harness: HarnessId;
  model?: string;
}

/** An agent's level (D-101). Missing means senior. */
export const AGENT_LEVELS = ["junior", "senior"] as const;
export type AgentLevel = (typeof AGENT_LEVELS)[number];

export function isAgentLevel(value: string): value is AgentLevel {
  return (AGENT_LEVELS as readonly string[]).includes(value);
}

/** One `[agents.<name>]` table in config.toml. */
export interface AgentSettings {
  role?: RoleName;
  harness?: HarnessId;
  model?: string;
  /** The agent's level: junior or senior (D-101). Missing means senior. */
  level?: AgentLevel;
  /** The harness the agent runs on while a usage limit holds `harness` (MET-81). */
  fallback_harness?: HarnessId;
  /** The model passed to the fallback harness. */
  fallback_model?: string;
  /** The ordered fallback list; it replaces the role order (D-085). */
  fallbacks?: FallbackStep[];
  opencode_permission?: OpenCodePermission;
  /** Image path (relative to the `.harnessd/` folder) or URL shown for the agent. */
  avatar?: string;
  character?: string;
  instructions?: string;
  /** The effort level, from the harness's effort list (MET-343). Empty: the harness default. */
  effort?: string;
  /** Skill names that narrow the role skill set (D-044). It never widens it. */
  skills?: string[];
}

/**
 * One `[mcp.<name>]` table: a stdio MCP server every harness gets on `harnessd sync`.
 * Servers merge by name; a later layer replaces the whole entry.
 */
export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * One `[skills.<name>]` table. The global file records each default skill's pin;
 * any layer can turn a skill off. See docs/CONFIG.md "Skills".
 */
export interface SkillSettings {
  /** false drops the skill from this layer on, so sync does not write it. */
  enabled?: boolean;
  /** The upstream repo, as `owner/name` on GitHub. */
  upstream?: string;
  /** The upstream commit the installed folder holds. init installs only this commit. */
  commit?: string;
  /** The upstream release, when it has one. Informational. */
  version?: string;
}

/** One `[harnesses.<id>]` table: where a harness CLI lives on this machine (MET-28). */
export interface HarnessSettings {
  /** Absolute path to the CLI. When set, the status engine and the loop use it, not PATH. */
  bin?: string;
  /** The harness default model: an agent on this harness with no model runs it (MET-343). */
  model?: string;
  /** The harness default effort, from the harness's effort list (MET-343). */
  effort?: string;
}

/** `[secrets.<service>]` tables of the global config.toml: one reference per secret. */
export interface SecretReferences {
  linear?: { api_key?: string };
  slack?: { webhook_url?: string };
}

const SECRET_KEYS = { linear: ["api_key"], slack: ["webhook_url"] } as const;

/** MCP server names: they become keys in .mcp.json and `[mcp_servers.<name>]` in Codex TOML. */
export const MCP_NAME = /^[A-Za-z0-9_-]+$/;

/** Fully defaulted settings, the part of config.toml other than agents. */
export interface Settings {
  /** The explicit `task_source`; read it through {@link resolveTaskSource} (D-087). */
  task_source?: TaskSourceId;
  limits: LimitsConfig;
  linear: LinearConfig;
  slack: SlackConfig;
  merge: MergeConfig;
  qa: QaConfig;
  daemon: DaemonConfig;
  harnesses: Partial<Record<HarnessId, HarnessSettings>>;
}

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** A validated config.toml. Everything is optional; defaults fill the gaps. */
export interface ConfigFile extends DeepPartial<Settings> {
  agents?: Record<string, AgentSettings>;
  roles?: Record<string, RoleSettings>;
  mcp?: Record<string, McpServerConfig>;
  skills?: Record<string, SkillSettings>;
  /** A Project config.toml only: absolute, resolved repo paths. */
  repos?: string[];
  /** Global file only; the loader refuses it in a repo layer (MET-33). */
  secrets?: SecretReferences;
}

/** A piece of instruction text and the file it came from. */
export interface InstructionBlock {
  source: string;
  text: string;
}

/** `rules/<name>.md`. */
export interface Rule {
  name: string;
  source: string;
  text: string;
}

/** One hook command, as Claude Code and Codex write it. Other keys stay as they are. */
export interface HookCommand {
  type: string;
  command: string;
  [key: string]: unknown;
}

/** A matcher group of hooks for one event. */
export interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
  [key: string]: unknown;
}

/** The `hooks` table of a harness settings file: event name to matcher groups. */
export type HookEvents = Record<string, HookGroup[]>;

/** A Claude Code subagent file that a skill ships, `.claude/agents/<name>.md`. */
export interface SkillAgent {
  name: string;
  text: string;
}

/**
 * Harness files a skill ships besides the skill folder, from its `.harnessd-native/`
 * folder: hooks for Claude Code and Codex, and Claude Code subagents. See docs/SYNC.md.
 */
export interface SkillNative {
  claudeHooks?: HookEvents;
  codexHooks?: HookEvents;
  claudeAgents?: SkillAgent[];
}

/** `skills/<folder>/SKILL.md`. The name is the frontmatter `name`, else the folder name. */
export interface Skill {
  name: string;
  description?: string;
  /** The skill folder. */
  dir: string;
  /** The SKILL.md file. */
  source: string;
  body: string;
  /** Frontmatter lines other than `name` and `description`, verbatim, in source order. */
  frontmatter?: string[];
  /** Every other file in the folder, relative and `/`-separated, sorted. Sync copies them. */
  files?: string[];
  /** Hooks and subagents from `.harnessd-native/`; sync merges them into the harness files. */
  native?: SkillNative;
}

/** One agent as defined by a single layer (config.toml table plus `agents/<name>.md`). */
export interface AgentLayerEntry {
  role?: RoleName;
  harness?: HarnessId;
  model?: string;
  level?: AgentLevel;
  fallback_harness?: HarnessId;
  fallback_model?: string;
  fallbacks?: FallbackStep[];
  opencode_permission?: OpenCodePermission;
  avatar?: string;
  character?: string;
  instructions?: InstructionBlock;
  effort?: string;
  skills?: string[];
  /** Fields set by this layer's agents/<name>.md, for the MET-1037 source map. */
  agentFields?: string[];
  /** File that defined the agent, as shown in errors, and the key prefix used in it. */
  label: string;
  keyPrefix: string;
}

/** The three config layers, plus the per-agent layer they each carry (D-004, D-091). */
export type ConfigScope = "global" | "project" | "repo";

/** Everything loaded from one `.harnessd/` folder or a Project folder. */
export interface ConfigLayer {
  scope: ConfigScope;
  dir: string;
  settings: DeepPartial<Settings>;
  agents: Record<string, AgentLayerEntry>;
  rules: Rule[];
  skills: Skill[];
  /** `[mcp.<name>]` tables from config.toml. */
  mcp: Record<string, McpServerConfig>;
  /** `[skills.<name>]` tables from config.toml. */
  skillSettings: Record<string, SkillSettings>;
  /** A Project layer's `repos` list, absolute and resolved. */
  repos?: string[];
  /** The `[roles.<name>]` tables from config.toml (D-101). */
  roles?: Record<string, RoleSettings>;
  /** The folder's AGENTS.md, if present and non-empty. */
  instructions?: InstructionBlock;
}

/** An agent after merging every layer. */
export interface Agent {
  name: string;
  role: RoleName;
  harness: HarnessId;
  model?: string;
  /** The agent's level: junior or senior (D-101). Default senior. */
  level: AgentLevel;
  /** The harness the agent runs on while a usage limit holds `harness`. */
  fallback_harness?: HarnessId;
  fallback_model?: string;
  /** The ordered fallback list (D-085). Never set together with the legacy pair. */
  fallbacks?: FallbackStep[];
  opencode_permission?: OpenCodePermission;
  /** Image path or URL; the UI shows the name's initial when unset. */
  avatar?: string;
  character?: string;
  /** Agent-specific instructions, global first. */
  instructions: InstructionBlock[];
  /** The effort level on `harness` (MET-343). */
  effort?: string;
  /** Skill names that narrow the role skill set (MET-343). */
  skills?: string[];
}

/** The result of merging global → Project → repo. */
export interface MergedConfig extends Settings {
  agents: Record<string, Agent>;
  /** Every effective role: the five presets and config roles (D-101). */
  roles: Record<string, Role>;
  /** Sorted by name. */
  rules: Rule[];
  /** Sorted by name. */
  skills: Skill[];
  /** MCP servers by name, sorted by name. */
  mcp: Record<string, McpServerConfig>;
  /** AGENTS.md text, global first. */
  instructions: InstructionBlock[];
}

/** The effective config for one agent. */
export interface ResolvedAgentConfig {
  name: string;
  role: RoleName;
  /** The role's kind, so a run asks the kind without looking up roles again (D-101). */
  kind?: RoleKind;
  /** The role's allowed pack skills (D-101). */
  role_skills?: string[];
  harness: HarnessId;
  model?: string;
  /** The agent's level: junior or senior (D-101). Default senior. */
  level?: AgentLevel;
  fallback_harness?: HarnessId;
  fallback_model?: string;
  fallbacks?: FallbackStep[];
  opencode_permission?: OpenCodePermission;
  avatar?: string;
  character?: string;
  /** Global AGENTS.md, Project AGENTS.md, repo AGENTS.md, then the agent's own instructions. */
  instructions: string;
  rules: Rule[];
  /** The merged skills, narrowed by the agent's `skills` key when it has one. */
  skills: Skill[];
  /** The effort level on `harness`: the agent's own, else the harness default (MET-343). */
  effort?: string;
  /** The agent's `skills` key: worktree sync leaves out every other skill (MET-343). */
  skill_names?: string[];
  /** Each harness's default model and effort, for a run on another harness (MET-343). */
  harness_defaults?: Partial<Record<HarnessId, { model?: string; effort?: string }>>;
}

export const DEFAULT_SETTINGS: Settings = {
  limits: {
    max_projects: 2,
    max_runs: 4,
    max_concurrent: 1,
    max_parents: 1,
    budget_minutes: { S: 30, M: 120 },
    token_budget: { S: 3_000_000, M: 6_000_000 },
    cached_token_weight: 0.1,
    max_turns: {},
    qa_max_failures: 2,
    max_review_rounds: 6,
  },
  linear: {},
  slack: { channel: "#harnessd", summary_time: "21:00", time_zone: "Asia/Kolkata" },
  merge: {
    protected_paths: [
      // auth
      "**/auth/**",
      "**/auth.*",
      // payments
      "**/payments/**",
      "**/billing/**",
      // secrets
      "**/secrets/**",
      "**/*secret*",
      "**/.env",
      "**/.env.*",
      "**/*.pem",
      "**/*.key",
      // release config, and the CI workflows the gate trusts
      ".github/workflows/**",
      "docs/RELEASING.md",
      "**/.releaserc*",
      "**/release.config.*",
      // merge-gate config: the harnessd config holding [merge], code owners, branch rules
      ".harnessd/config.toml",
      "**/CODEOWNERS",
      ".github/settings.yml",
      ".github/rulesets/**",
    ],
    label: "needs-human",
    method: "squash",
  },
  qa: {
    setup_command: "pnpm install --frozen-lockfile --prefer-offline",
    test_command: "pnpm test",
  },
  daemon: { port: 4747, self_update: true },
  harnesses: {},
};

/**
 * The default team (D-010): every agent on Claude Code, except the reviewer on Codex
 * with `gpt-6.2-sol` (MET-222), so Claude quota stays with the coordinator.
 */
export const DEFAULT_AGENTS: Record<
  string,
  { role: RoleName; harness: HarnessId; model?: string }
> = {
  [ROLE_PRESET_NAMES.coordinator]: {
    role: ROLE_PRESET_NAMES.coordinator,
    harness: "claude-code",
  },
  [ROLE_PRESET_NAMES.backend]: { role: ROLE_PRESET_NAMES.backend, harness: "claude-code" },
  [ROLE_PRESET_NAMES.frontend]: { role: ROLE_PRESET_NAMES.frontend, harness: "claude-code" },
  [ROLE_PRESET_NAMES.qa]: { role: ROLE_PRESET_NAMES.qa, harness: "claude-code" },
  [ROLE_PRESET_NAMES.reviewer]: {
    role: ROLE_PRESET_NAMES.reviewer,
    harness: "codex",
    model: "gpt-6.2-sol",
  },
};

/** The architect a new Project gets (D-109): Claude Code, Opus, high effort. */
export const DEFAULT_ARCHITECT = {
  role: "architect",
  harness: "claude-code",
  model: "opus",
  effort: "high",
} as const;

/** A config problem, always naming the file and, when known, the key. */
export class ConfigError extends Error {
  readonly file: string;
  readonly key: string | undefined;

  constructor(file: string, key: string | undefined, detail: string) {
    super(key === undefined ? `${file}: ${detail}` : `${file}: ${key}: ${detail}`);
    this.name = "ConfigError";
    this.file = file;
    this.key = key;
  }
}

type Table = Record<string, unknown>;

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isDate(value);
}

function isDate(value: unknown): boolean {
  return value instanceof Date;
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (isDate(value)) return "a date";
  if (typeof value === "object" && value !== null) return "a table";
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function keyPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`;
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

class Checker {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  fail(key: string | undefined, detail: string): never {
    throw new ConfigError(this.file, key === "" ? undefined : key, detail);
  }

  table(value: unknown, path: string, allowed?: readonly string[]): Table {
    if (!isTable(value)) this.fail(path, `expected a table, got ${describe(value)}`);
    if (allowed) {
      for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
          this.fail(keyPath(path, key), `unknown key, expected one of ${allowed.join(", ")}`);
        }
      }
    }
    return value;
  }

  /** A string that may be empty (an empty command means "skip"). */
  text(value: unknown, path: string): string {
    if (typeof value !== "string") this.fail(path, `expected a string, got ${describe(value)}`);
    return value;
  }

  string(value: unknown, path: string): string {
    if (typeof value !== "string") this.fail(path, `expected a string, got ${describe(value)}`);
    if (value.trim() === "") this.fail(path, "expected a non-empty string");
    return value;
  }

  /** "HH:MM", 24-hour. */
  clockTime(value: unknown, path: string): string {
    if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      this.fail(path, `expected a 24-hour time "HH:MM", got ${describe(value)}`);
    }
    return value;
  }

  timeZone(value: unknown, path: string): string {
    if (typeof value !== "string" || !isTimeZone(value)) {
      this.fail(path, `expected an IANA time zone such as "Asia/Kolkata", got ${describe(value)}`);
    }
    return value;
  }

  bool(value: unknown, path: string): boolean {
    if (typeof value !== "boolean")
      this.fail(path, `expected true or false, got ${describe(value)}`);
    return value;
  }

  positiveInt(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      this.fail(path, `expected an integer >= 1, got ${describe(value)}`);
    }
    return value;
  }

  /** A number from 0 to 1, both inclusive. */
  unitNumber(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      this.fail(path, `expected a number from 0 to 1, got ${describe(value)}`);
    }
    return value;
  }

  oneOf<T extends string>(
    value: unknown,
    path: string,
    options: readonly T[],
    guard: (v: string) => v is T,
  ): T {
    if (typeof value !== "string" || !guard(value)) {
      this.fail(path, `expected one of ${options.join(", ")}, got ${describe(value)}`);
    }
    return value;
  }

  stringArray(value: unknown, path: string): string[] {
    if (!Array.isArray(value))
      this.fail(path, `expected an array of strings, got ${describe(value)}`);
    return value.map((item, i) => this.string(item, `${path}[${i}]`));
  }

  /** A TCP port: an integer from 0 to 65535. */
  port(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 65_535) {
      this.fail(path, `expected a port from 0 to 65535, got ${describe(value)}`);
    }
    return value;
  }

  /** A table of strings; empty strings are allowed (env values). */
  stringTable(value: unknown, path: string): Record<string, string> {
    const t = this.table(value, path);
    const out: Record<string, string> = {};
    for (const [key, item] of Object.entries(t)) {
      if (typeof item !== "string") {
        this.fail(keyPath(path, key), `expected a string, got ${describe(item)}`);
      }
      out[key] = item;
    }
    return out;
  }
}

/** Validates one `[mcp.<name>]` table. */
export function parseMcpServer(value: unknown, file: string, path: string): McpServerConfig {
  const c = new Checker(file);
  const t = c.table(value, path, ["command", "args", "env"]);
  if (t.command === undefined) c.fail(keyPath(path, "command"), "required");
  const out: McpServerConfig = { command: c.string(t.command, keyPath(path, "command")) };
  if (t.args !== undefined) out.args = c.stringArray(t.args, keyPath(path, "args"));
  if (t.env !== undefined) out.env = c.stringTable(t.env, keyPath(path, "env"));
  return out;
}

/** The agent keys a config.toml table and an `agents/<name>.md` frontmatter share. */
export const AGENT_FIELDS = [
  "role",
  "harness",
  "model",
  "level",
  "fallback_harness",
  "fallback_model",
  "fallbacks",
  "opencode_permission",
  "avatar",
  "character",
  "effort",
  "skills",
] as const;

function parseOpenCodePermission(value: unknown, path: string, c: Checker): OpenCodePermission {
  const action = (value: unknown, path: string) =>
    c.oneOf(
      value,
      path,
      ["allow", "deny"],
      (v): v is OpenCodePermissionAction => v === "allow" || v === "deny",
    );
  return Object.fromEntries(
    Object.entries(c.table(value, path)).map(([key, rule]) => {
      const rulePath = keyPath(path, key);
      const parsed = isTable(rule)
        ? Object.fromEntries(
            Object.entries(rule).map(([pattern, value]) => [
              pattern,
              action(value, keyPath(rulePath, pattern)),
            ]),
          )
        : action(rule, rulePath);
      return [key, parsed];
    }),
  );
}

/** Validates a `fallbacks` list: known harnesses, string models, no harness twice (D-085). */
function parseFallbacks(value: unknown, path: string, c: Checker): FallbackStep[] {
  if (!Array.isArray(value)) c.fail(path, `expected an array of tables, got ${describe(value)}`);
  const seen = new Set<HarnessId>();
  return value.map((item, i) => {
    const at = `${path}[${i}]`;
    const t = c.table(item, at, ["harness", "model"]);
    if (t.harness === undefined) c.fail(keyPath(at, "harness"), "required");
    const harness = c.oneOf(t.harness, keyPath(at, "harness"), HARNESSES, isHarnessId);
    if (seen.has(harness)) c.fail(keyPath(at, "harness"), `${harness} is already in the list`);
    seen.add(harness);
    const step: FallbackStep = { harness };
    if (t.model !== undefined) step.model = c.text(t.model, keyPath(at, "model"));
    return step;
  });
}

/**
 * Validates one agent definition. `path` is the key prefix in the file
 * (`agents.backend` in config.toml, empty for `agents/<name>.md` frontmatter).
 */
export function parseAgentSettings(
  value: unknown,
  file: string,
  path: string,
  allowInstructions = true,
): AgentSettings {
  const c = new Checker(file);
  const keys = allowInstructions ? [...AGENT_FIELDS, "instructions"] : [...AGENT_FIELDS];
  const t = c.table(value, path, keys);
  const out: AgentSettings = {};
  if (t.role !== undefined) {
    const role = c.string(t.role, keyPath(path, "role"));
    if (!ROLE_NAME.test(role)) {
      c.fail(
        keyPath(path, "role"),
        `expected a role name matching ${ROLE_NAME.source}, got ${describe(role)}`,
      );
    }
    out.role = role;
  }
  if (t.harness !== undefined) {
    out.harness = c.oneOf(t.harness, keyPath(path, "harness"), HARNESSES, isHarnessId);
  }
  // An empty model is allowed: it is the harness default (review R2).
  if (t.model !== undefined) out.model = c.text(t.model, keyPath(path, "model"));
  if (t.level !== undefined) {
    out.level = c.oneOf(t.level, keyPath(path, "level"), AGENT_LEVELS, isAgentLevel);
  }
  if (t.fallback_harness !== undefined) {
    out.fallback_harness = c.oneOf(
      t.fallback_harness,
      keyPath(path, "fallback_harness"),
      HARNESSES,
      isHarnessId,
    );
  }
  if (t.fallback_model !== undefined) {
    out.fallback_model = c.string(t.fallback_model, keyPath(path, "fallback_model"));
  }
  if (t.fallbacks !== undefined) {
    if (t.fallback_harness !== undefined || t.fallback_model !== undefined) {
      c.fail(
        keyPath(path, "fallbacks"),
        "set either fallbacks or fallback_harness and fallback_model, not both",
      );
    }
    out.fallbacks = parseFallbacks(t.fallbacks, keyPath(path, "fallbacks"), c);
  }
  if (t.opencode_permission !== undefined) {
    out.opencode_permission = parseOpenCodePermission(
      t.opencode_permission,
      keyPath(path, "opencode_permission"),
      c,
    );
  }
  if (t.character !== undefined) out.character = c.string(t.character, keyPath(path, "character"));
  if (t.avatar !== undefined) out.avatar = c.string(t.avatar, keyPath(path, "avatar"));
  if (t.effort !== undefined) {
    const effort = c.text(t.effort, keyPath(path, "effort"));
    // The harness is known here only when the same table names it; the merge checks the rest.
    if (effort !== "" && out.harness !== undefined) {
      checkEffort(out.harness, effort, file, keyPath(path, "effort"));
    }
    out.effort = effort;
  }
  if (t.skills !== undefined) out.skills = c.stringArray(t.skills, keyPath(path, "skills"));
  if (t.instructions !== undefined) {
    out.instructions = c.string(t.instructions, keyPath(path, "instructions"));
  }
  return out;
}

/**
 * Throws when `effort` is not in the harness's effort list (MET-343). A harness with no list
 * takes no effort: OpenCode picks it with the model's `#variant` suffix (D-036).
 */
export function checkEffort(harness: HarnessId, effort: string, file: string, key: string): void {
  const levels = effortsOf(harness);
  if (levels.length === 0) {
    throw new ConfigError(
      file,
      key,
      `${harness} has no effort levels; pick one with the model's #variant`,
    );
  }
  if (!levels.includes(effort)) {
    throw new ConfigError(
      file,
      key,
      `expected one of ${levels.join(", ")}, got ${describe(effort)}`,
    );
  }
}

/** Validates one `[qa]` table (MET-177). */
function parseQaConfig(value: unknown, file: string): Partial<QaConfig> {
  const c = new Checker(file);
  const t = c.table(value, "qa", [
    "setup_command",
    "test_command",
    "kind",
    "start",
    "url",
    "health",
    "seed",
    "build",
    "env",
  ]);
  const qa: Partial<QaConfig> = {};
  if (t.setup_command !== undefined) qa.setup_command = c.text(t.setup_command, "qa.setup_command");
  if (t.test_command !== undefined) qa.test_command = c.string(t.test_command, "qa.test_command");
  if (t.kind !== undefined) qa.kind = c.oneOf(t.kind, "qa.kind", QA_KINDS, isQaKind);
  if (t.start !== undefined) qa.start = c.string(t.start, "qa.start");
  if (t.url !== undefined) qa.url = c.string(t.url, "qa.url");
  if (t.health !== undefined) qa.health = c.string(t.health, "qa.health");
  if (t.seed !== undefined) qa.seed = c.string(t.seed, "qa.seed");
  if (t.build !== undefined) qa.build = c.string(t.build, "qa.build");
  if (t.env !== undefined) {
    const names = c.stringArray(t.env, "qa.env");
    for (const [i, name] of names.entries()) {
      if (!QA_ENV_NAME.test(name)) {
        c.fail(
          `qa.env[${i}]`,
          `expected a variable name matching [A-Z_][A-Z0-9_]*, got ${describe(name)}`,
        );
      }
    }
    qa.env = names;
  }

  // The run keys only mean something with a kind, so they never turn live QA on by
  // accident. Each kind then has its own required keys.
  if (qa.kind === undefined) {
    for (const key of ["start", "url", "health", "seed", "build", "env"] as const) {
      if (t[key] !== undefined) c.fail(`qa.${key}`, "requires qa.kind");
    }
  } else if (qa.kind === "cli") {
    if (t.url !== undefined) c.fail("qa.url", "not allowed with kind cli");
    if (qa.start === undefined) c.fail("qa.start", "required for kind cli");
  } else {
    const { start, url, health } = qa;
    if (start === undefined) c.fail("qa.start", `required for kind ${qa.kind}`);
    if (url === undefined) {
      c.fail("qa.url", `required for kind ${qa.kind}`);
    } else if (!url.includes("{port}")) {
      c.fail("qa.url", `expected a URL with a {port} placeholder, got ${describe(url)}`);
    }
    if (health === undefined) c.fail("qa.health", `required for kind ${qa.kind}`);
  }

  return qa;
}

/**
 * The task source a merged config selects (D-087): an explicit `task_source` wins. Else
 * `linear` when the linear table holds a team_id or a project in any layer, else `markdown`.
 */
export function resolveTaskSource(config: {
  task_source?: TaskSourceId;
  linear: LinearConfig;
}): TaskSourceId {
  if (config.task_source !== undefined) return config.task_source;
  const { team_id, project } = config.linear;
  return team_id !== undefined || project !== undefined ? "linear" : "markdown";
}

/**
 * Validates a parsed config.toml. Unknown keys are errors, so typos never pass silently.
 * `scope` is the layer the file belongs to (D-004, D-091): `repos` is valid only in a
 * Project file, and a Project file may not set the keys that stay global or in the repo.
 */
export function parseConfigFile(
  value: unknown,
  file: string,
  scope: ConfigScope = "global",
): ConfigFile {
  const c = new Checker(file);
  const root = c.table(value, "", [
    "limits",
    "linear",
    "slack",
    "merge",
    "qa",
    "daemon",
    "harnesses",
    "secrets",
    "agents",
    "roles",
    "mcp",
    "skills",
    "task_source",
    "repos",
  ]);
  const out: ConfigFile = {};

  if (root.repos !== undefined) {
    if (scope !== "project") {
      c.fail("repos", "only valid in a Project config.toml");
    }
    const repos = c.stringArray(root.repos, "repos");
    for (const [i, path] of repos.entries()) {
      if (!path.startsWith("/")) {
        c.fail(`repos[${i}]`, `expected an absolute path, got ${describe(path)}`);
      }
    }
    out.repos = repos;
  }

  if (scope === "project") {
    for (const key of ["secrets", "qa", "merge"] as const) {
      if (root[key] === undefined) continue;
      const why =
        key === "secrets"
          ? "secrets stay global (D-030)"
          : key === "qa"
            ? "[qa] stays in the repo layer"
            : "the merge gate stays in the repo layer";
      c.fail(key, `not allowed in a Project config.toml; ${why}`);
    }
  }

  if (root.task_source !== undefined) {
    out.task_source = c.oneOf(root.task_source, "task_source", TASK_SOURCES, isTaskSourceId);
  }

  if (root.limits !== undefined) {
    const t = c.table(root.limits, "limits", [
      "max_projects",
      "max_runs",
      "max_concurrent",
      "max_parents",
      "budget_minutes",
      "token_budget",
      "cached_token_weight",
      "max_turns",
      "qa_max_failures",
      "max_review_rounds",
    ]);
    const limits: NonNullable<ConfigFile["limits"]> = {};
    // The daemon-wide caps belong to the global file only, as `repos` belongs to a Project (D-092).
    for (const key of GLOBAL_ONLY_LIMITS) {
      if (t[key] === undefined) continue;
      if (scope !== "global") c.fail(`limits.${key}`, "only valid in the global config.toml");
      limits[key] = c.positiveInt(t[key], `limits.${key}`);
    }
    if (t.max_concurrent !== undefined) {
      limits.max_concurrent = c.positiveInt(t.max_concurrent, "limits.max_concurrent");
    }
    if (t.max_parents !== undefined) {
      limits.max_parents = c.positiveInt(t.max_parents, "limits.max_parents");
    }
    if (t.budget_minutes !== undefined) {
      const b = c.table(t.budget_minutes, "limits.budget_minutes", BUDGET_SIZES);
      const budget: Partial<Record<BudgetSize, number>> = {};
      for (const size of BUDGET_SIZES) {
        if (b[size] !== undefined) {
          budget[size] = c.positiveInt(b[size], `limits.budget_minutes.${size}`);
        }
      }
      limits.budget_minutes = budget;
    }
    if (t.token_budget !== undefined) {
      const b = c.table(t.token_budget, "limits.token_budget", BUDGET_SIZES);
      const budget: Partial<Record<BudgetSize, number>> = {};
      for (const size of BUDGET_SIZES) {
        if (b[size] !== undefined) {
          budget[size] = c.positiveInt(b[size], `limits.token_budget.${size}`);
        }
      }
      limits.token_budget = budget;
    }
    if (t.cached_token_weight !== undefined) {
      limits.cached_token_weight = c.unitNumber(
        t.cached_token_weight,
        "limits.cached_token_weight",
      );
    }
    if (t.max_turns !== undefined) {
      const b = c.table(t.max_turns, "limits.max_turns", BUDGET_SIZES);
      const turns: Partial<Record<BudgetSize, number>> = {};
      for (const size of BUDGET_SIZES) {
        if (b[size] !== undefined) {
          turns[size] = c.positiveInt(b[size], `limits.max_turns.${size}`);
        }
      }
      limits.max_turns = turns;
    }
    if (t.qa_max_failures !== undefined) {
      limits.qa_max_failures = c.positiveInt(t.qa_max_failures, "limits.qa_max_failures");
    }
    if (t.max_review_rounds !== undefined) {
      limits.max_review_rounds = c.positiveInt(t.max_review_rounds, "limits.max_review_rounds");
    }
    out.limits = limits;
  }

  if (root.linear !== undefined) {
    const t = c.table(root.linear, "linear", [
      "team_id",
      "project",
      "milestone",
      "states",
      "area_labels",
      "title_pattern",
      "body_template",
      "adopted",
      "adopted_at",
    ]);
    const linear: LinearConfig = {};
    if (t.team_id !== undefined) linear.team_id = c.string(t.team_id, "linear.team_id");
    // An empty project or milestone is "none": it clears a global value the owner did not confirm.
    if (t.project !== undefined) linear.project = c.text(t.project, "linear.project");
    if (t.milestone !== undefined) linear.milestone = c.text(t.milestone, "linear.milestone");
    if (t.states !== undefined) {
      const s = c.table(t.states, "linear.states", LINEAR_STATE_KEYS);
      const states: LinearStateMap = {};
      for (const key of LINEAR_STATE_KEYS) {
        if (s[key] !== undefined) {
          states[key] = c.string(s[key], `linear.states.${key}`);
        }
      }
      linear.states = states;
    }
    if (t.area_labels !== undefined) {
      linear.area_labels = c.stringArray(t.area_labels, "linear.area_labels");
    }
    if (t.title_pattern !== undefined) {
      linear.title_pattern = c.text(t.title_pattern, "linear.title_pattern");
    }
    if (t.body_template !== undefined) {
      linear.body_template = c.text(t.body_template, "linear.body_template");
    }
    if (t.adopted !== undefined) {
      if (typeof t.adopted !== "boolean") {
        c.fail("linear.adopted", `expected true or false, got ${describe(t.adopted)}`);
      } else {
        linear.adopted = t.adopted;
      }
    }
    if (t.adopted_at !== undefined) {
      const adopted = c.string(t.adopted_at, "linear.adopted_at");
      if (Number.isNaN(Date.parse(adopted))) {
        c.fail("linear.adopted_at", `expected an ISO time, got ${describe(adopted)}`);
      }
      linear.adopted_at = adopted;
    }
    out.linear = linear;
  }

  if (root.slack !== undefined) {
    const t = c.table(root.slack, "slack", ["channel", "summary_time", "time_zone"]);
    const slack: Partial<SlackConfig> = {};
    if (t.channel !== undefined) slack.channel = c.string(t.channel, "slack.channel");
    if (t.summary_time !== undefined) {
      slack.summary_time = c.clockTime(t.summary_time, "slack.summary_time");
    }
    if (t.time_zone !== undefined) slack.time_zone = c.timeZone(t.time_zone, "slack.time_zone");
    out.slack = slack;
  }

  if (root.merge !== undefined) {
    const t = c.table(root.merge, "merge", ["protected_paths", "label", "method"]);
    const merge: Partial<MergeConfig> = {};
    if (t.protected_paths !== undefined) {
      merge.protected_paths = c.stringArray(t.protected_paths, "merge.protected_paths");
    }
    if (t.label !== undefined) merge.label = c.string(t.label, "merge.label");
    if (t.method !== undefined) {
      merge.method = c.oneOf(t.method, "merge.method", MERGE_METHODS, isMergeMethod);
    }
    out.merge = merge;
  }

  if (root.qa !== undefined) {
    out.qa = parseQaConfig(root.qa, file);
  }

  if (root.daemon !== undefined) {
    const t = c.table(root.daemon, "daemon", ["port", "self_update"]);
    const daemon: Partial<DaemonConfig> = {};
    if (t.port !== undefined) daemon.port = c.port(t.port, "daemon.port");
    if (t.self_update !== undefined) {
      daemon.self_update = c.bool(t.self_update, "daemon.self_update");
    }
    out.daemon = daemon;
  }

  if (root.harnesses !== undefined) {
    const t = c.table(root.harnesses, "harnesses", HARNESSES);
    const harnesses: Partial<Record<HarnessId, HarnessSettings>> = {};
    for (const id of HARNESSES) {
      if (t[id] === undefined) continue;
      const h = c.table(t[id], `harnesses.${id}`, ["bin", "model", "effort"]);
      const entry: HarnessSettings = {};
      if (h.bin !== undefined) {
        const bin = c.string(h.bin, `harnesses.${id}.bin`);
        if (!bin.startsWith("/")) c.fail(`harnesses.${id}.bin`, "expected an absolute path");
        if (id === "antigravity" && bin.split("/").at(-1) !== "agy") {
          c.fail(`harnesses.${id}.bin`, "expected a path to a file named agy");
        }
        entry.bin = bin;
      }
      if (h.model !== undefined) entry.model = c.text(h.model, `harnesses.${id}.model`);
      if (h.effort !== undefined) {
        const effort = c.text(h.effort, `harnesses.${id}.effort`);
        if (effort !== "") checkEffort(id, effort, file, `harnesses.${id}.effort`);
        entry.effort = effort;
      }
      harnesses[id] = entry;
    }
    out.harnesses = harnesses;
  }

  if (root.secrets !== undefined) {
    const t = c.table(root.secrets, "secrets", Object.keys(SECRET_KEYS));
    const secrets: SecretReferences = {};
    for (const service of ["linear", "slack"] as const) {
      if (t[service] === undefined) continue;
      const keys = SECRET_KEYS[service];
      const s = c.table(t[service], `secrets.${service}`, keys);
      const entry: Record<string, string> = {};
      for (const key of keys) {
        const value = s[key];
        if (value === undefined) continue;
        // The error never repeats the value: it may be a secret pasted in by mistake.
        if (typeof value === "string" && isSecretReference(value)) {
          entry[key] = value;
        } else {
          c.fail(
            `secrets.${service}.${key}`,
            'expected a reference such as "op://vault/item/field" or "env:NAME"; save a value in Settings, Connections',
          );
        }
      }
      secrets[service] = entry;
    }
    out.secrets = secrets;
  }

  if (root.roles !== undefined) {
    const t = c.table(root.roles, "roles");
    const roles: Record<string, RoleSettings> = {};
    for (const [name, def] of Object.entries(t)) {
      const path = `roles.${name}`;
      if (!ROLE_NAME.test(name)) {
        c.fail(path, `expected a role name matching ${ROLE_NAME.source}, got ${describe(name)}`);
      }
      const r = c.table(def, path, ["kind", "skills", "instructions", "areas"]);
      if (r.kind === undefined) c.fail(`${path}.kind`, "required");
      const role: RoleSettings = {
        kind: c.oneOf(r.kind, `${path}.kind`, ROLE_KINDS, isRoleKind),
      };
      if (r.skills !== undefined) role.skills = c.stringArray(r.skills, `${path}.skills`);
      if (r.instructions !== undefined) {
        role.instructions = c.string(r.instructions, `${path}.instructions`);
      }
      if (r.areas !== undefined) role.areas = c.stringArray(r.areas, `${path}.areas`);
      roles[name] = role;
    }
    out.roles = roles;
  }

  if (root.agents !== undefined) {
    const t = c.table(root.agents, "agents");
    const agents: Record<string, AgentSettings> = {};
    for (const [name, def] of Object.entries(t)) {
      agents[name] = parseAgentSettings(def, file, `agents.${name}`);
    }
    out.agents = agents;
  }

  if (root.mcp !== undefined) {
    const t = c.table(root.mcp, "mcp");
    const mcp: Record<string, McpServerConfig> = {};
    for (const [name, def] of Object.entries(t)) {
      if (!MCP_NAME.test(name)) {
        c.fail(`mcp.${name}`, "server names may only use letters, digits, _ and -");
      }
      mcp[name] = parseMcpServer(def, file, `mcp.${name}`);
    }
    out.mcp = mcp;
  }

  if (root.skills !== undefined) {
    const t = c.table(root.skills, "skills");
    const skills: Record<string, SkillSettings> = {};
    for (const [name, def] of Object.entries(t)) {
      const path = `skills.${name}`;
      const s = c.table(def, path, ["enabled", "upstream", "commit", "version"]);
      const entry: SkillSettings = {};
      if (s.enabled !== undefined) entry.enabled = c.bool(s.enabled, `${path}.enabled`);
      for (const key of ["upstream", "commit", "version"] as const) {
        if (s[key] !== undefined) entry[key] = c.string(s[key], `${path}.${key}`);
      }
      skills[name] = entry;
    }
    out.skills = skills;
  }

  return out;
}
