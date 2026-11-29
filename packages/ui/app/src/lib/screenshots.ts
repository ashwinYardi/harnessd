// The pure parts of `pnpm screenshots` (MET-303): the view list, the PNG names and folders,
// and what a missing browser means. The runner that drives the real browser is
// packages/ui/scripts/screenshots.ts. Node-only readers import this module, so it stays
// free of React and of the routes table's icons and components — and of @harnessd/daemon,
// whose dist output does not exist until the runner's build (review R1). The daemon's
// BROWSER_FIX (packages/daemon/src/coordinator/qa-app.ts) is the same line; each side's
// test asserts its copy, so a drift shows in review.
import { VIEWS } from "./views.ts";

/** The fix named when no browser is found, the same line QA names (MET-179). */
const BROWSER_FIX =
  "install Google Chrome, or a Playwright Chromium with `pnpm exec playwright install chromium`";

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
