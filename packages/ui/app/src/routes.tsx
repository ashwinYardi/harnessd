// The app's one routes table (MET-301): the sidebar, the command palette's go commands, the
// g-chord and the outlet all read it, so adding a view is one entry here.
import { BotIcon, KanbanIcon, ScrollTextIcon, SettingsIcon } from "lucide-react";
import type { RouteEntry } from "./lib/route.ts";
import { Agents } from "./views/Agents.tsx";
import { Board } from "./views/Board.tsx";
import { Logs } from "./views/Logs.tsx";
import { Settings } from "./views/settings/Settings.tsx";

export const ROUTES = [
  {
    id: "board",
    label: "Board",
    icon: KanbanIcon,
    path: "/board",
    go: "b",
    component: Board,
  },
  {
    id: "agents",
    label: "Agents",
    icon: BotIcon,
    path: "/agents",
    go: "a",
    component: Agents,
  },
  {
    id: "logs",
    label: "Logs",
    icon: ScrollTextIcon,
    path: "/logs",
    go: "l",
    component: Logs,
  },
  {
    id: "settings",
    label: "Settings",
    icon: SettingsIcon,
    path: "/settings",
    go: "s",
    component: Settings,
  },
] as const satisfies readonly RouteEntry[];

export type View = (typeof ROUTES)[number]["id"];

/** The "G then X" chord, from the table's go keys. */
export const GO_CHORD: Record<string, View> = Object.fromEntries(ROUTES.map((r) => [r.go, r.id]));
