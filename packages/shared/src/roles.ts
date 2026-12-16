// Roles as Project data on fixed kinds (D-101). The five current roles are presets; a
// config role adds a role or overrides a preset by name. This is the only source file that
// names a preset role string.

/** What the loop does with a run. A kind is code; a new kind is a harnessd issue (D-101). */
export const ROLE_KINDS = [
  "builder",
  "reviewer",
  "qa",
  "advisor",
  "architect",
  "coordinator",
] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

/** The kinds in role order: coordinator, architect, builders, QA, reviewer, then advisors (D-010, D-109). */
export const ROLE_KIND_ORDER: readonly RoleKind[] = [
  "coordinator",
  "architect",
  "builder",
  "qa",
  "reviewer",
  "advisor",
];

export function isRoleKind(value: string): value is RoleKind {
  return (ROLE_KINDS as readonly string[]).includes(value);
}

/** A role name in config and on the wire. */
export type RoleName = string;

/** Role names become TOML keys, so they stay plain lower-case names (D-101). */
export const ROLE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** The preset names, in role order (D-101). */
export const PRESET_ROLE_NAMES = ["coordinator", "backend", "frontend", "qa", "reviewer"] as const;
export type PresetRoleName = (typeof PRESET_ROLE_NAMES)[number];

/** An agent's role: any role name the merged roles hold (D-101). */
export type AgentRole = RoleName;

/** The preset names as an object, so other modules never write a preset role string. */
export const ROLE_PRESET_NAMES: Readonly<Record<PresetRoleName, PresetRoleName>> = {
  coordinator: "coordinator",
  backend: "backend",
  frontend: "frontend",
  qa: "qa",
  reviewer: "reviewer",
};

/**
 * The default skill pack (D-016), in the order the old withheld lists used, then the rest.
 * A role's `skills` is the allowed set; every pack skill outside it is withheld.
 */
export const PACK_SKILL_NAMES = [
  "impeccable",
  "grilling",
  "research",
  "prototype",
  "grill-with-docs",
  "code-review",
  "codebase-design",
  "diagnosing-bugs",
  "domain-modeling",
  "implement",
  "improve-codebase-architecture",
  "tdd",
  "to-spec",
  "to-tickets",
] as const;

/** A role table as config sets it: `[roles.<name>]`. `kind` is required. */
export interface RoleSettings {
  kind: RoleKind;
  /** Allowed pack skill names. */
  skills?: string[];
  instructions?: string;
  /** Repo-relative globs; a leading `!` excludes. */
  areas?: string[];
}

/** Where an effective role came from. */
export type RoleSource = "preset" | "global" | "project" | "repo";

/** One effective role after presets and every config layer merged. */
export interface Role {
  name: string;
  kind: RoleKind;
  /** The allowed pack skill names. */
  skills: string[];
  instructions: string;
  /** Repo-relative globs; a leading `!` excludes. */
  areas: string[];
  /** True when the name is one of the five presets. */
  preset: boolean;
  source: RoleSource;
}

export type RoleMap = Readonly<Record<string, Role>>;

/** A role's areas: the UI file area is every path under packages/ui/ except `.md` docs. */
export const FRONTEND_ROLE_AREAS = ["packages/ui/**", "!**/*.md"] as const;
/** The backend role owns everything outside the UI file area. */
export const BACKEND_ROLE_AREAS = ["**", "!packages/ui/**", "packages/ui/**/*.md"] as const;

const withoutSkills = (...withheld: string[]): string[] =>
  PACK_SKILL_NAMES.filter((name) => !withheld.includes(name));

const BACKEND_SKILLS = withoutSkills(
  "impeccable",
  "grilling",
  "research",
  "prototype",
  "grill-with-docs",
  "code-review",
);

function makePreset(name: PresetRoleName, kind: RoleKind, skills: string[], areas: string[]): Role {
  return {
    name,
    kind,
    skills,
    instructions: "",
    areas,
    preset: true,
    source: "preset",
  };
}

const PRESET_ROLES: Record<PresetRoleName, Role> = {
  coordinator: makePreset(
    ROLE_PRESET_NAMES.coordinator,
    "coordinator",
    withoutSkills("impeccable", "code-review"),
    [],
  ),
  backend: makePreset(ROLE_PRESET_NAMES.backend, "builder", BACKEND_SKILLS, [
    ...BACKEND_ROLE_AREAS,
  ]),
  frontend: makePreset(
    ROLE_PRESET_NAMES.frontend,
    "builder",
    withoutSkills("grilling", "research", "prototype", "grill-with-docs", "code-review"),
    [...FRONTEND_ROLE_AREAS],
  ),
  qa: makePreset(ROLE_PRESET_NAMES.qa, "qa", BACKEND_SKILLS, []),
  reviewer: makePreset(
    ROLE_PRESET_NAMES.reviewer,
    "reviewer",
    withoutSkills("impeccable", "grilling", "research", "prototype", "grill-with-docs"),
    [],
  ),
};

/** The five preset roles by name, cloned so callers cannot change the base. */
export function presetRoles(): Record<string, Role> {
  const out: Record<string, Role> = {};
  for (const name of PRESET_ROLE_NAMES) out[name] = cloneRole(PRESET_ROLES[name]);
  return out;
}

/** The default preset roles, read-only. */
export const ROLE_PRESETS: RoleMap = PRESET_ROLES;

function cloneRole(role: Role): Role {
  return { ...role, skills: [...role.skills], areas: [...role.areas] };
}

/** A config passed to resolveRoles: its `[roles.<name>]` tables, already layer-merged. */
export interface RolesConfig {
  roles?: Record<string, Partial<RoleSettings>>;
}

/**
 * Resolves the effective roles: the five presets as the base layer, then every config role
 * adds a role or overrides a preset by name (D-101). A role with no `skills` key gets the
 * backend preset's skill set. The result lists presets in role order, then other roles by
 * name.
 */
export function resolveRoles(
  config: RolesConfig = {},
  sources?: Readonly<Record<string, RoleSource>>,
): Record<string, Role> {
  const roles = new Map<string, Role>();
  for (const name of PRESET_ROLE_NAMES) roles.set(name, cloneRole(PRESET_ROLES[name]));
  for (const [name, settings] of Object.entries(config.roles ?? {})) {
    const base = roles.get(name);
    const preset = (PRESET_ROLE_NAMES as readonly string[]).includes(name);
    const kind = settings.kind ?? base?.kind;
    if (kind === undefined) throw new Error(`role ${name} has no kind`);
    roles.set(name, {
      name,
      kind,
      skills:
        settings.skills !== undefined
          ? [...settings.skills]
          : base !== undefined
            ? [...base.skills]
            : [...BACKEND_SKILLS],
      instructions:
        settings.instructions !== undefined ? settings.instructions : (base?.instructions ?? ""),
      areas:
        settings.areas !== undefined
          ? [...settings.areas]
          : base !== undefined
            ? [...base.areas]
            : [],
      preset,
      source: sources?.[name] ?? (preset ? "preset" : "global"),
    });
  }
  const out: Record<string, Role> = {};
  for (const name of PRESET_ROLE_NAMES) {
    const role = roles.get(name);
    if (role !== undefined) out[name] = role;
  }
  for (const name of [...roles.keys()].filter((n) => !(n in PRESET_ROLES)).sort()) {
    const role = roles.get(name);
    if (role !== undefined) out[name] = role;
  }
  return out;
}

/** The kind of a role in the merged roles; presets answer when no map is passed. */
export function kindOf(role: string | undefined, roles?: RoleMap): RoleKind | undefined {
  if (role === undefined) return undefined;
  const found =
    roles?.[role] ?? (role in PRESET_ROLES ? PRESET_ROLES[role as PresetRoleName] : undefined);
  return found?.kind;
}

/** The merged role names in role order: presets first, then other roles by name. */
export function listRoleNames(roles?: RoleMap): string[] {
  const map = roles ?? PRESET_ROLES;
  const names: string[] = [];
  for (const name of PRESET_ROLE_NAMES) if (map[name] !== undefined) names.push(name);
  for (const name of Object.keys(map).sort()) {
    if (!(PRESET_ROLE_NAMES as readonly string[]).includes(name)) names.push(name);
  }
  return names;
}

/** The allowed pack skills of a role. An unknown or missing role gets the backend preset set. */
export function roleAllowedSkills(roleName: string | undefined, roles?: RoleMap): string[] {
  if (roleName === undefined) return [...BACKEND_SKILLS];
  const role =
    roles?.[roleName] ??
    (roleName in PRESET_ROLES ? PRESET_ROLES[roleName as PresetRoleName] : undefined);
  return role === undefined ? [...BACKEND_SKILLS] : [...role.skills];
}

/** A repo-relative path: trimmed, with a leading `./` or `/` removed. */
export function repoPath(file: string): string {
  return file.trim().replace(/^(?:\.\/|\/)+/, "");
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`${out}$`);
}

/** True when one repo-relative file matches a role's area globs; `!` excludes in order. */
export function matchesRoleArea(file: string, areas: readonly string[]): boolean {
  const path = repoPath(file);
  let matched = false;
  for (const pattern of areas) {
    const negative = pattern.startsWith("!");
    const glob = negative ? pattern.slice(1) : pattern;
    if (glob === "") continue;
    if (globToRegExp(glob).test(path)) matched = !negative;
  }
  return matched;
}

/** The builder roles in role order: presets first, then other roles by name (D-101). */
function builderRolesInOrder(roles?: RoleMap): Role[] {
  const map: RoleMap = roles ?? PRESET_ROLES;
  return listRoleNames(map)
    .map((name) => map[name])
    .filter((role): role is Role => role !== undefined && role.kind === "builder");
}

/** Length of a glob's literal prefix before its first wildcard (D-101). */
function literalPrefixLength(glob: string): number {
  const at = glob.search(/[*?]/);
  return at === -1 ? glob.length : at;
}

/** The most specific positive area glob of a role that matches the path, or -1 (D-101). */
function matchingSpecificity(path: string, role: Role): number {
  let best = -1;
  for (const pattern of role.areas) {
    if (pattern === "" || pattern.startsWith("!")) continue;
    if (!globToRegExp(pattern).test(path)) continue;
    best = Math.max(best, literalPrefixLength(pattern));
  }
  return best;
}

/**
 * The builder role that owns one repo-relative file (D-101): among the builder roles whose
 * areas match the file, the role whose matching positive glob is most specific, where
 * specificity is the length of the glob's literal prefix before its first wildcard. A tie goes
 * to role order, then name.
 */
export function owningRoleForFile(file: string, roles?: RoleMap): string | undefined {
  const path = repoPath(file);
  const builders = builderRolesInOrder(roles);
  let best: { name: string; specificity: number; order: number } | undefined;
  for (const [order, role] of builders.entries()) {
    if (!matchesRoleArea(path, role.areas)) continue;
    const specificity = matchingSpecificity(path, role);
    if (specificity < 0) continue;
    if (
      best === undefined ||
      specificity > best.specificity ||
      (specificity === best.specificity &&
        (order < best.order || (order === best.order && role.name < best.name)))
    ) {
      best = { name: role.name, specificity, order };
    }
  }
  return best?.name;
}

const UI_AREA_PREFIX = "packages/ui/";

/** Representative UI paths, plus a witness built from each positive area glob. */
const UI_AREA_SAMPLES = [
  "packages/ui/x.tsx",
  "packages/ui/app/x.tsx",
  "packages/ui/app/src/x.tsx",
  "packages/ui/app/src/views/x.tsx",
  "packages/ui/app/src/views/Team.tsx",
  "packages/ui/src/x.tsx",
];

function isUiAreaPath(path: string): boolean {
  const normalized = repoPath(path);
  return normalized.startsWith(UI_AREA_PREFIX) && !normalized.endsWith(".md");
}

/** A concrete path that matches one area glob, with wildcards replaced by plain text. */
function globWitness(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          out += "x/";
        } else out += "x";
      } else out += "x";
    } else if (ch === "?") out += "x";
    else out += ch;
  }
  return out;
}

/** True when a role's areas cover any file in the UI file area (D-071, D-101). */
export function roleHasUiArea(role: Pick<Role, "areas"> | undefined): boolean {
  if (role === undefined) return false;
  const candidates = [...UI_AREA_SAMPLES];
  for (const area of role.areas) {
    if (area.startsWith("!") || area === "") continue;
    candidates.push(globWitness(area));
  }
  return candidates.some((path) => isUiAreaPath(path) && matchesRoleArea(path, role.areas));
}

/**
 * The builder role that owns a part (D-101): the role that owns most of the part's files,
 * with ties in role order. A part with any UI-area file must take a role whose areas match
 * every UI-area file (D-071). Undefined when no builder role owns the files.
 */
export function owningRoleForPart(files: readonly string[], roles?: RoleMap): string | undefined {
  const paths = files.map(repoPath);
  const builders = builderRolesInOrder(roles);
  if (paths.length === 0 || builders.length === 0) return undefined;
  const owners = new Map<string, number>();
  for (const path of paths) {
    const owner = owningRoleForFile(path, roles);
    if (owner !== undefined) owners.set(owner, (owners.get(owner) ?? 0) + 1);
  }
  if (owners.size === 0) return undefined;
  const uiFiles = paths.filter(isUiAreaPath);
  const candidates =
    uiFiles.length === 0
      ? builders
      : builders.filter((role) => uiFiles.every((file) => matchesRoleArea(file, role.areas)));
  if (candidates.length === 0) return undefined;
  let best: string | undefined;
  let bestCount = -1;
  // Candidates keep role order, so a tie keeps the earlier role.
  for (const role of candidates) {
    const count = owners.get(role.name) ?? 0;
    if (count > bestCount) {
      best = role.name;
      bestCount = count;
    }
  }
  return best;
}

/** True when the name is one of the five preset role names. */
export function isPresetRoleName(value: string): value is PresetRoleName {
  return Object.hasOwn(PRESET_ROLES, value);
}

/** Every pack skill a role leaves out through the harness flags (D-064). */
export function withheldSkillsFor(allowed: readonly string[]): string[] {
  return PACK_SKILL_NAMES.filter((name) => !allowed.includes(name));
}

/** The preset whose look stands for each kind; an advisor wears the reviewer's, an architect the coordinator's (D-109). */
const KIND_LOOK: Readonly<Record<RoleKind, PresetRoleName>> = {
  coordinator: "coordinator",
  architect: "coordinator",
  builder: "backend",
  qa: "qa",
  reviewer: "reviewer",
  advisor: "reviewer",
};

/**
 * The preset whose gel and mark a role wears (D-079, D-101): a preset wears its own, any
 * other role the preset of its kind. A role with no known kind wears the backend look.
 */
export function rolePresetLook(role: string | undefined, kind?: RoleKind): PresetRoleName {
  if (role !== undefined && isPresetRoleName(role)) return role;
  return kind === undefined ? "backend" : KIND_LOOK[kind];
}

/** The preset names of one kind, in role order, such as backend and frontend for builder. */
export function presetRolesOfKind(kind: RoleKind): PresetRoleName[] {
  return PRESET_ROLE_NAMES.filter((name) => PRESET_ROLES[name].kind === kind);
}
