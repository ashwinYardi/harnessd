// The app's views live in the hash, so the daemon serves one page and Back works.
// One routes table (routes.tsx) names the views: this module types it, reads it, and keeps
// the settings sub-pages, whose routing stays here (MET-301).
import type { HarnessLimit, LoopView } from "@harnessd/shared";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { useHarnessd } from "../api.ts";
import type { Loop } from "../hooks/useLoop.ts";
import type { Status } from "../hooks/useStatus.ts";
import type { PauseView } from "./pause.ts";

export type { View } from "../routes.tsx";

import type { View } from "../routes.tsx";

export type SettingsPage = "harnesses" | "connections" | "team";
export type Route = { view: Exclude<View, "settings"> } | { view: "settings"; page: SettingsPage };

export const SETTINGS_PAGES: readonly SettingsPage[] = ["harnesses", "connections", "team"];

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
  /** The hash route. */
  route: Route;
  /** One clock for every elapsed time on the page. */
  now: Date;
  /** The kill switch's view (usePause). */
  pause: PauseView;
  /** Harness holds in force (MET-70). */
  holds: readonly HarnessLimit[];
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

/** The views the hash can name: a table entry's path, or a Settings sub-page. */
export function parseRoute(
  hash: string,
  routes: ReadonlyArray<Pick<RouteEntry, "id" | "path">>,
): Route {
  const [name, sub] = hash.startsWith("#/")
    ? (hash.slice(2).split(/[?]/)[0]?.split("/") ?? [])
    : [];
  if (name === "settings") {
    return { view: "settings", page: SETTINGS_PAGES.find((p) => p === sub) ?? "harnesses" };
  }
  const hit = routes.find((r) => r.id !== "settings" && r.path === `/${name}`);
  // A table entry other than Settings is a top-level view by construction.
  return hit ? { view: hit.id as Exclude<View, "settings"> } : { view: "board" };
}

export function hrefFor(
  route: Route | { view: View },
  routes: ReadonlyArray<Pick<RouteEntry, "id" | "path">>,
): string {
  if (route.view === "settings") {
    return `#/settings/${"page" in route ? route.page : "harnesses"}`;
  }
  return `#${routes.find((r) => r.id === route.view)?.path ?? `/${route.view}`}`;
}

/**
 * On first launch, a blocking check opens Settings → Harnesses (MET-28). A view the owner
 * chose in the URL stays.
 */
export function firstRoute(hash: string, loop: LoopView): Route | undefined {
  if (hash !== "" && hash !== "#" && hash !== "#/") return undefined;
  if (loop.state !== "setup" || loop.blocking.length === 0) return undefined;
  return { view: "settings", page: "harnesses" };
}
