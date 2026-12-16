// The app's one routes table (MET-301): the sidebar, the command palette's go commands, the
// g-chord and the outlet all read it, so adding a view is one entry here. The plain columns
// come from lib/views.ts; this table adds the icon and the component (MET-303).
import {
  BookOpenIcon,
  BotIcon,
  DramaIcon,
  KanbanIcon,
  ScrollTextIcon,
  SettingsIcon,
  UsersIcon,
  WorkflowIcon,
} from "lucide-react";
import type { RouteEntry } from "./lib/route.ts";
import { VIEWS, type View } from "./lib/views.ts";
import { Board } from "./views/Board.tsx";
import { Coordinator } from "./views/Coordinator.tsx";
import { Docs } from "./views/Docs.tsx";
import { Logs } from "./views/Logs.tsx";
import { Studio } from "./views/Studio.tsx";
import { Settings } from "./views/settings/Settings.tsx";
import { Team } from "./views/Team.tsx";
import { Workflow } from "./views/Workflow.tsx";

/** Each view's icon and component, keyed by its id in lib/views.ts. */
const WIRING = {
  studio: { icon: DramaIcon, component: Studio },
  coordinator: { icon: BotIcon, component: Coordinator },
  board: { icon: KanbanIcon, component: Board },
  team: { icon: UsersIcon, component: Team },
  workflow: { icon: WorkflowIcon, component: Workflow },
  docs: { icon: BookOpenIcon, component: Docs },
  logs: { icon: ScrollTextIcon, component: Logs },
  settings: { icon: SettingsIcon, component: Settings },
} as const;

export const ROUTES: readonly (RouteEntry & { id: View })[] = VIEWS.map((view) => ({
  ...view,
  ...WIRING[view.id],
}));

/** The "G then X" chord, from the table's go keys. */
export const GO_CHORD: Record<string, View> = Object.fromEntries(ROUTES.map((r) => [r.go, r.id]));
