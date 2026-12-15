// Role reads for the views (D-101): every order, colour and coordinator check asks a kind,
// never a role name. The kind comes from the row (GET /api/team, the agents snapshot), then
// from GET /api/roles, then from the presets for an older daemon.
import {
  kindOf,
  listRoleNames,
  ROLE_KIND_ORDER,
  type Role,
  type RoleKind,
  type RoleMap,
} from "@harnessd/shared";

/** The part of a GET /api/roles row a view needs. */
export type RoleRow = Pick<Role, "name" | "kind">;

/**
 * The roles by name, as validateTeam and kindOf take them. Those read only the names and
 * kinds, so a GET /api/roles row stands in for a full role. Undefined means the presets.
 */
export const roleMap = (roles: readonly RoleRow[] | undefined): RoleMap | undefined =>
  roles === undefined
    ? undefined
    : (Object.fromEntries(roles.map((r) => [r.name, r])) as unknown as RoleMap);

/** An agent's kind: its own, then the roles route's, then the presets'. */
export function agentKind(
  agent: { role: string; kind?: RoleKind | undefined },
  roles?: readonly RoleRow[],
): RoleKind | undefined {
  return agent.kind ?? kindOf(agent.role, roleMap(roles)) ?? kindOf(agent.role);
}

/** True for the coordinator, by kind (D-101). */
export function isCoordinator(
  agent: { role: string; kind?: RoleKind | undefined },
  roles?: readonly RoleRow[],
): boolean {
  return agentKind(agent, roles) === "coordinator";
}

/** The role names in role order: the roles route's own order, or the presets'. */
export function roleOrder(roles?: readonly RoleRow[]): string[] {
  return roles === undefined ? listRoleNames() : roles.map((r) => r.name);
}

/**
 * Rows in kind order (coordinator, builders, QA, reviewer, advisor, or the `kinds` given),
 * then in role order inside a kind (D-010, D-101). Stable: rows of one role keep the order they arrived in.
 */
export function byKindOrder<T extends { role: string; kind?: RoleKind | undefined }>(
  rows: readonly T[],
  roles?: readonly RoleRow[],
  kinds: readonly RoleKind[] = ROLE_KIND_ORDER,
): T[] {
  const order = roleOrder(roles);
  const kindRank = (row: T) => {
    const kind = agentKind(row, roles);
    const at = kind === undefined ? -1 : kinds.indexOf(kind);
    return at === -1 ? kinds.length : at;
  };
  const roleRank = (row: T) => {
    const at = order.indexOf(row.role);
    return at === -1 ? order.length : at;
  };
  return [...rows].sort((a, b) => kindRank(a) - kindRank(b) || roleRank(a) - roleRank(b));
}

/** The role picker's options: the Project's roles, plus a saved role the list lacks. */
export function roleOptions(roles: readonly RoleRow[] | undefined, current?: string): string[] {
  const names = roleOrder(roles);
  return current === undefined || current === "" || names.includes(current)
    ? names
    : [...names, current];
}
