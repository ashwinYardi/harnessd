// The app's views as plain data (MET-303): the routes table in routes.tsx attaches each
// view's icon and component, and node-only readers (lib/screenshots.ts and its test) take
// the ids, labels, paths and go keys from here without loading React.
export const VIEWS = [
  { id: "coordinator", label: "Coordinator", path: "/coordinator", go: "c" },
  { id: "board", label: "Board", path: "/board", go: "b" },
  { id: "team", label: "Team", path: "/team", go: "t" },
  { id: "logs", label: "Logs", path: "/logs", go: "l" },
  { id: "settings", label: "Settings", path: "/settings", go: "s" },
] as const satisfies ReadonlyArray<{ id: string; label: string; path: string; go: string }>;

export type View = (typeof VIEWS)[number]["id"];

/**
 * Old hashes that resolve to a renamed view (MET-303): the Agents view is now Team, so
 * #/agents keeps working. An alias never appears in a link; hrefFor names the live path.
 */
export const ROUTE_ALIASES: Readonly<Record<string, View>> = { "/agents": "team" };
