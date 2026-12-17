// The Settings scope (MET-1037, D-091): Global, a Project, or the legacy loop's repo. Each
// scope has its own pages and its own checks. These rules are pure, so the picker, the
// sub-nav, the banner and the palette all read the same answer.
import type { Check } from "@harnessd/shared";
import type { SettingsPage, SettingsScopeFlag } from "../../lib/route.ts";

export type SettingsScope =
  | { kind: "global" }
  | { kind: "project"; name: string }
  /** The legacy loop's only scope below Global: its repo holds the task source. */
  | { kind: "repo"; name: string };

/** Settings' two views (MET-1093): Global holds daemon-wide pages; Project holds a Project's. */
export type SettingsView = "global" | "project";

/** The view a scope belongs to: Global, or the Project view (a Project or the legacy repo). */
export function scopeView(scope: SettingsScope): SettingsView {
  return scope.kind === "global" ? "global" : "project";
}

/** The Project view's switcher: Projects in name order, or the repo alone in the legacy loop. */
export function projectChoices(
  projects: readonly string[],
  repo: string,
): { options: SettingsScope[]; disabled: boolean } {
  if (projects.length === 0) {
    return { options: [{ kind: "repo", name: repo }], disabled: true };
  }
  return {
    options: [...projects].sort().map((name) => ({ kind: "project" as const, name })),
    disabled: false,
  };
}

/**
 * The scope a view segment lands on: Global, or the selected Project when it exists, else
 * the first Project in name order, else the legacy repo.
 */
export function viewTarget(
  view: SettingsView,
  projects: readonly string[],
  selected: string | undefined,
  repo: string,
): SettingsScope {
  if (view === "global") return { kind: "global" };
  if (selected !== undefined && projects.includes(selected)) {
    return { kind: "project", name: selected };
  }
  return projectChoices(projects, repo).options[0] ?? { kind: "repo", name: repo };
}

/** The pages a scope shows, in sub-nav order. A page outside them is hidden, not disabled. */
export function scopePages(scope: SettingsScope): readonly SettingsPage[] {
  return scope.kind === "global" ? ["harnesses", "connections"] : ["connections", "team"];
}

/**
 * The scope a settings route shows. The Global flag picks Global. Harnesses lives only in
 * Global, so a link to it with no flag (such as first launch) also opens Global. Otherwise
 * the selected Project, or the repo in the legacy loop.
 */
export function resolveScope(
  flag: SettingsScopeFlag | undefined,
  page: SettingsPage,
  project: string | undefined,
  repo: string,
): SettingsScope {
  if (flag === "global" || page === "harnesses") return { kind: "global" };
  return project === undefined ? { kind: "repo", name: repo } : { kind: "project", name: project };
}

/** The page a scope shows for a route: the route's own, or the scope's first page. */
export function scopePage(scope: SettingsScope, page: SettingsPage): SettingsPage {
  const pages = scopePages(scope);
  return pages.includes(page) ? page : (pages[0] ?? "connections");
}

/** The picker's list: Global, then each Project in name order, or the repo with none. */
export function scopeOptions(projects: readonly string[], repo: string): SettingsScope[] {
  if (projects.length === 0) return [{ kind: "global" }, { kind: "repo", name: repo }];
  return [
    { kind: "global" },
    ...[...projects].sort().map((name) => ({ kind: "project" as const, name })),
  ];
}

/** The picker's value for a scope. Global's value never collides with a Project name. */
export function scopeKey(scope: SettingsScope): string {
  return scope.kind === "global" ? ":global" : `${scope.kind}:${scope.name}`;
}

/** The name a scope shows in the picker and the palette. */
export function scopeName(scope: SettingsScope): string {
  return scope.kind === "global" ? "Global" : scope.name;
}

/**
 * The daemon-wide checks: the harness CLIs, node, the gh CLI and sign-in, the Slack
 * webhook, the port and the skill pack. Every other check, such as the task source, the
 * Linear key chain and team, push rights, CI, git and config, is the Project's or the repo's.
 */
export function isGlobalCheck(id: string): boolean {
  return (
    id.startsWith("harness.") ||
    id === "node" ||
    id === "github.cli" ||
    id === "github.auth" ||
    id.startsWith("slack.") ||
    id.startsWith("daemon.port") ||
    id.startsWith("skills.")
  );
}

/** The checks a scope owns, out of a list that may hold both kinds. */
export function scopeChecks(scope: SettingsScope, checks: readonly Check[]): Check[] {
  return checks.filter((c) => (scope.kind === "global") === isGlobalCheck(c.id));
}

/** The loop's blocking ids a scope owns, and whether another scope blocks too. */
export function splitBlocking(
  scope: SettingsScope,
  blocking: readonly string[],
): { mine: string[]; elsewhere: boolean } {
  const mine = blocking.filter((id) => (scope.kind === "global") === isGlobalCheck(id));
  return { mine, elsewhere: mine.length < blocking.length };
}
