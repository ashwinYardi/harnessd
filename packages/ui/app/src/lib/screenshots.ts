// The pure parts of `pnpm screenshots` (MET-303): the view list, the PNG names and folders,
// and what a missing browser means. The runner that drives the real browser is
// packages/ui/scripts/screenshots.ts. Node-only readers import this module, so it stays
// free of React and of the routes table's icons and components.
import { BROWSER_FIX } from "@harnessd/daemon";
import { VIEWS } from "./views.ts";

/** The main views, in routes order: one PNG per theme for each. */
export const SCREENSHOT_VIEWS: readonly string[] = VIEWS.map((v) => v.id);

export const SCREENSHOT_THEMES = ["light", "dark"] as const;
export type ScreenshotTheme = (typeof SCREENSHOT_THEMES)[number];

/** The folders that get the whole set, from the repo root. */
export const SCREENSHOT_FOLDERS: readonly string[] = ["assets/readme", "docs/screenshots/app"];

/** `<view>-<light|dark>.png` — the name the README's and docs' picture elements keep. */
export function screenshotName(view: string, theme: ScreenshotTheme): string {
  return `${view}-${theme}.png`;
}

/** Repo-relative output paths for one capture. */
export function screenshotPaths(view: string, theme: ScreenshotTheme): string[] {
  return SCREENSHOT_FOLDERS.map((folder) => `${folder}/${screenshotName(view, theme)}`);
}

export function browserLookup(executable: string | undefined) {
  return executable
    ? { ok: true as const, executable }
    : { ok: false as const, exitCode: 1, message: `no browser found; ${BROWSER_FIX}` };
}
