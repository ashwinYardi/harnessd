// The app's views as plain data (MET-303): the routes table in routes.tsx attaches each
// view's icon and component, and node-only readers (lib/screenshots.ts and its test) take
// the ids, labels, paths and go keys from here without loading React.
// Studio is the first row and the home view (MET-326, D-075). Settings takes the comma key
// (G then ,), as in the prototype nav, so Studio can take S.
export const VIEWS = [
  { id: "studio", label: "Studio", path: "/studio", go: "s" },
  { id: "coordinator", label: "Coordinator", path: "/coordinator", go: "c" },
  { id: "board", label: "Board", path: "/board", go: "b" },
  { id: "team", label: "Team", path: "/team", go: "t" },
  // The workflow's stages, history and undo (MET-1081, D-103).
  { id: "workflow", label: "Workflow", path: "/workflow", go: "w" },
  { id: "docs", label: "Docs", path: "/docs", go: "d" },
  { id: "logs", label: "Logs", path: "/logs", go: "l" },
  { id: "settings", label: "Settings", path: "/settings", go: "," },
] as const satisfies ReadonlyArray<{ id: string; label: string; path: string; go: string }>;

export type View = (typeof VIEWS)[number]["id"];

/**
 * Old hashes that resolve to a renamed view (MET-303): the Agents view is now Team, so
 * #/agents keeps working. An alias never appears in a link; hrefFor names the live path.
 */
export const ROUTE_ALIASES: Readonly<Record<string, View>> = { "/agents": "team" };
