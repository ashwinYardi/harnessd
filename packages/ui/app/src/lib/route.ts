// The app's views live in the hash, so the daemon serves one page and Back works.
// One routes table (routes.tsx) names the views: this module types it, reads it, and keeps
// the settings sub-pages, whose routing stays here (MET-301).

import type {
  CoordinatorStateView,
  HarnessLimit,
  LoopView,
  ProjectSummary,
  RunView,
} from "@harnessd/shared";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { useHarnessd } from "../api.ts";
import type { Loop } from "../hooks/useLoop.ts";
import type { Status } from "../hooks/useStatus.ts";
import type { TaskSourceState } from "../hooks/useTaskSource.ts";
import type { ViewCommand } from "./commands.ts";
import type { PauseView } from "./pause.ts";

export type { View } from "./views.ts";

import type { View } from "./views.ts";
import { ROUTE_ALIASES } from "./views.ts";

export type SettingsPage = "harnesses" | "connections" | "team";
/**
 * Settings' Global scope (MET-1037, D-091). It is a Settings-only flag in the hash,
 * "#/settings/<page>?scope=global", so it never moves the selected Project. No flag is the
 * selected Project's scope, or the repo's in the legacy loop.
 */
export type SettingsScopeFlag = "global";
export type Route =
  | { view: Exclude<View, "settings"> }
  | { view: "settings"; page: SettingsPage; scope?: SettingsScopeFlag };

export const SETTINGS_PAGES: readonly SettingsPage[] = ["harnesses", "connections", "team"];

/**
 * The page a settings link opens when it names none (MET-28). Connections is in every
 * scope, so a bare link opens the default scope: the selected Project, or the repo
 * (MET-1037). Harnesses is Global's alone, so a link to it opens Global.
 */
const DEFAULT_SETTINGS_PAGE: SettingsPage = "connections";

/** The view an empty or unknown hash shows: Studio, the home view (MET-326, D-075). */
const DEFAULT_VIEW: Exclude<View, "settings"> = "studio";

/**
 * What the outlet hands the active view (MET-301): the objects App builds once, and each
 * view reads only what it needs.
 */
export interface ShellContext {
  /** The reads, their retries and the live state (useHarnessd). */
  api: ReturnType<typeof useHarnessd>;
  /** The loop state and Start (useLoop). */
  loop: Loop;
  /** The status checks (useStatus). */
  status: Status;
  /** The task source (useTaskSource, MET-393). */
  taskSource?: TaskSourceState | undefined;
  /** The hash route. */
  route: Route;
  /** Runs observed ending during this app session, keyed by agent name. */
  recentRuns: ReadonlyMap<string, readonly RunView[]>;
  /** The kill switch's view (usePause). */
  pause: PauseView;
  /** Harness holds in force (MET-70). */
  holds: readonly HarnessLimit[];
  /** The coordinator's live state (MET-315). Undefined until the first read lands. */
  coordinator: CoordinatorStateView | undefined;
  /**
   * The Projects (MET-410): their names in name order and the selected one. Empty names and
   * no selection for the legacy loop. The whole rows feed the All projects view (MET-411).
   */
  projects?:
    | {
        names: readonly string[];
        selected: string | undefined;
        summaries: readonly ProjectSummary[];
      }
    | undefined;
  /**
   * Sets the header and rail's needs-you count while a view shows more than this Project,
   * such as All projects (MET-411); undefined gives the count back to this Project's board.
   */
  setNeedsYou?: (count: number | undefined) => void;
  /** Puts the active view's own commands in the palette, such as Studio's Need you keys. */
  setViewCommands?: (commands: readonly ViewCommand[]) => void;
}

/** One row of the routes table (routes.tsx): adding a view is one entry. */
export interface RouteEntry {
  /** The view's id, such as "board". The table's own type narrows it to the View union. */
  id: string;
  label: string;
  icon: LucideIcon;
  /** The hash path, such as "/board". */
  path: string;
  /** The second key of the "G then X" chord. */
  go: string;
  component: ComponentType<ShellContext>;
}

/** The Project prefix of a hash (MET-410): "#/p/<name>", then a "/", a "?" or the end. */
const PROJECT_PREFIX = /^#\/p\/([^/?]+)(?=[/?]|$)/;

/** The Project a hash names with its "#/p/<name>" prefix, or undefined when it names none. */
export function hashProject(hash: string): string | undefined {
  const name = PROJECT_PREFIX.exec(hash)?.[1];
  if (name === undefined) return undefined;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** The hash without its Project prefix: "#/p/web/board" is "#/board". */
export function viewHash(hash: string): string {
  const prefix = PROJECT_PREFIX.exec(hash)?.[0];
  if (prefix === undefined) return hash;
  const rest = hash.slice(prefix.length);
  return rest.startsWith("/") ? `#${rest}` : `#/${rest}`;
}

/** The same view under another Project: the prefix wraps the view hash. */
export function projectHref(hash: string, project: string | undefined): string {
  const view = viewHash(hash);
  const path = view.startsWith("#/") ? view.slice(1) : "/";
  return project === undefined ? `#${path}` : `#/p/${encodeURIComponent(project)}${path}`;
}

/** The path a hash names: without the Project prefix, the "#/", a query string and trailing slashes. */
function hashPath(hash: string): string {
  const view = viewHash(hash);
  const raw = view.startsWith("#/") ? (view.slice(2).split("?")[0] ?? "") : "";
  return `/${raw}`.replace(/\/+$/, "");
}

/** The Global flag of a settings hash: "?scope=global" after the path (MET-1037). */
function hashScope(hash: string): { scope?: SettingsScopeFlag } {
  const query = viewHash(hash).split("?")[1];
  return new URLSearchParams(query ?? "").get("scope") === "global" ? { scope: "global" } : {};
}

/**
 * The views the hash can name: a row's whole path, or the settings row's path followed by
 * "/" and one of its pages (MET-28). An exact table path always wins, so a row like
 * "/settings/agents" is its own view. A hash no row names falls back to the table's first
 * row, the app's default view.
 */
export function parseRoute(
  hash: string,
  routes: ReadonlyArray<Pick<RouteEntry, "id" | "path">>,
): Route {
  const path = hashPath(hash);
  const exact = routes.find((r) => r.path === path);
  if (exact) {
    if (exact.id === "settings") {
      return { view: "settings", page: DEFAULT_SETTINGS_PAGE, ...hashScope(hash) };
    }
    return { view: exact.id as Exclude<View, "settings"> };
  }
  // An old hash a renamed view left behind keeps working (MET-303).
  const alias = ROUTE_ALIASES[path];
  if (alias) {
    return { view: alias as Exclude<View, "settings"> };
  }
  // The Docs view keeps the open doc after its path: /docs/<root>/<path> (MET-1045).
  const docs = routes.find((r) => r.id === "docs");
  if (docs && path.startsWith(`${docs.path}/`)) {
    return { view: "docs" };
  }
  // The settings view owns sub-pages (MET-28): its row's path may be followed by "/" and a
  // page. A missing or unknown page reads as the first page, as before.
  const settings = routes.find((r) => r.id === "settings");
  if (settings) {
    const rest = path.startsWith(`${settings.path}/`)
      ? (path.slice(settings.path.length + 1).split("/")[0] ?? "")
      : undefined;
    if (rest !== undefined) {
      return {
        view: "settings",
        page: SETTINGS_PAGES.find((p) => p === rest) ?? DEFAULT_SETTINGS_PAGE,
        ...hashScope(hash),
      };
    }
  }
  const row = routes.find((r) => r.id === DEFAULT_VIEW) ?? routes.find((r) => r.id !== "settings");
  if (row) {
    return { view: row.id as Exclude<View, "settings"> };
  }
  return { view: DEFAULT_VIEW };
}
/**
 * The link to a view. With a Project it carries the "#/p/<name>" prefix (MET-410), so a
 * link opens the right Project; the routes table stays the one view list.
 */
export function hrefFor(
  route: Route | { view: View },
  routes: ReadonlyArray<Pick<RouteEntry, "id" | "path">>,
  project?: string | undefined,
): string {
  const row = routes.find((r) => r.id === route.view);
  // The settings view's link names its page after the row's path, and the Global scope's
  // flag after the page (MET-1037).
  const path = !row
    ? "/"
    : row.id === "settings"
      ? `${row.path}/${"page" in route ? route.page : DEFAULT_SETTINGS_PAGE}${
          "scope" in route && route.scope === "global" ? "?scope=global" : ""
        }`
      : row.path;
  return projectHref(`#${path}`, project);
}

/**
 * On first launch, a blocking check opens Settings → Harnesses (MET-28). A view the owner
 * chose in the URL stays.
 */
export function firstRoute(hash: string, loop: LoopView): Route | undefined {
  const view = viewHash(hash);
  if (view !== "" && view !== "#" && view !== "#/") return undefined;
  if (loop.state !== "setup" || loop.blocking.length === 0) return undefined;
  return { view: "settings", page: "harnesses" };
}
