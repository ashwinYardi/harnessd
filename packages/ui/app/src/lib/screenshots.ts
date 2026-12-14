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

/** The main views, in routes order: one PNG per theme for each — at the desktop size,
 *  and again at 390x844 for the icon rail (D-075). */
export const SCREENSHOT_VIEWS: readonly string[] = VIEWS.map((v) => v.id);

/**
 * The extra captures: the board with one card's detail pane open (MET-311) — the
 * description as markdown, the Done-when list, the parts and the actions — and the board
 * with the coordinator chat open in the detail pane (MET-313). One PNG per theme, named
 * like a view (`board-detail-<theme>.png`). The question-card captures (MET-315) are
 * full views: the Coordinator chat with the open and the answered card, and the Team
 * page with the 'waiting on you' state on the coordinator's card.
 */
export const DETAIL_VIEWS: readonly string[] = [
  "board-detail",
  "board-coordinator-panel",
  "coordinator-questions",
  "team-waiting",
  "coordinator-activity-live",
  "coordinator-activity-done",
];

/**
 * The activity captures (MET-380, D-083) also run at 390x844. The live one sends a message
 * that says "activity", so the demo paces a turn holding every row type and keeps it running;
 * the finished one opens the seeded turn. Both open every step with Ctrl+O before the shot,
 * and the live one ends with Esc, so the run exercises the keys.
 */
export const ACTIVITY_VIEWS: readonly string[] = [
  "coordinator-activity-live",
  "coordinator-activity-done",
];

export const SCREENSHOT_THEMES = ["light", "dark"] as const;
export type ScreenshotTheme = (typeof SCREENSHOT_THEMES)[number];

/** The folders that get the whole set, from the repo root. */
export const SCREENSHOT_FOLDERS: readonly string[] = ["assets/readme", "docs/screenshots/app"];

/** How long one capture may wait for its view to settle before the runner gives up. */
export const SETTLE_TIMEOUT_MS = 15_000;

/** The phone pass (D-075): 390x844, the width the prototype's own mobile screens use. */
export const MOBILE_WIDTH = 390;
export const MOBILE_HEIGHT = 844;

/** The demo's local doc (MET-1045): the wide Docs shot opens it, so the 'local' chip shows. */
const DOCS_LOCAL_DOC = "/docs/harnessd/docs/research/docs-view.md";

/** The phone-only Docs capture of the reader pane with its back control (MET-1045). */
export const DOCS_READER_VIEW = "docs-reader";

/** The hash path a capture opens: the view's own path, or the local doc for the Docs reader. */
export function captureHash(view: string, path: string, mobile: boolean): string {
  if (view === DOCS_READER_VIEW || (view === "docs" && !mobile)) return DOCS_LOCAL_DOC;
  return path;
}

/**
 * What a capture waits for before its shot (review R1): the main pane must show no busy
 * marker and no Skeleton placeholder, and a view that renders cards must have one. Settings
 * fetches its harness cards separately from the loop read, so the stream's Fresh fact says
 * nothing about them — a shot taken on the stream alone shows the card placeholders.
 */
export function viewReady(view: string): {
  /** Selectors that must match nothing in the main pane. */
  none: readonly string[];
  /** A selector that must match at least one element in the main pane, or undefined. */
  atLeastOne: string | undefined;
} {
  // Team and the chat wait for every model list (MET-344): each Claude Code, Codex and
  // OpenCode menu is on, so no capture shows a picker still loading.
  return {
    none: ['main [aria-busy="true"]', 'main [data-slot="skeleton"]'],
    atLeastOne:
      view === "settings"
        ? 'main [data-slot="card"]:has(button:has-text("Recheck"))'
        : view === "team"
          ? 'main:has(button[aria-label="Model of backend"]:enabled):has(button[aria-label="Model of qa"]:enabled) button[aria-label="Model of frontend"]:enabled'
          : view === "coordinator"
            ? 'main:has([data-slot="coordinator-thread-list"]) button[aria-label="Effort of coordinator"]:enabled'
            : view === "docs"
              ? 'main [data-slot="docs-tree"] [role="treeitem"]'
              : view === DOCS_READER_VIEW
                ? 'main [data-slot="docs-reader"] .md-doc'
                : undefined,
  };
}

/** `<view>-<light|dark>.png`, or `…-mobile.png` for the 390x844 pass — the names the
 *  README's and docs' picture elements keep. */
export function screenshotName(view: string, theme: ScreenshotTheme, mobile = false): string {
  return `${view}-${theme}${mobile ? "-mobile" : ""}.png`;
}

/** Repo-relative output paths for one capture. */
export function screenshotPaths(view: string, theme: ScreenshotTheme, mobile = false): string[] {
  return SCREENSHOT_FOLDERS.map((folder) => `${folder}/${screenshotName(view, theme, mobile)}`);
}

export function browserLookup(executable: string | undefined) {
  return executable
    ? { ok: true as const, executable }
    : { ok: false as const, exitCode: 1, message: `no browser found; ${BROWSER_FIX}` };
}

/**
 * What each extra capture waits for in the aside, beyond `viewReady`'s main-pane waits
 * (MET-313): the board detail waits for the issue's Done-when list; the coordinator panel
 * waits for the seeded thread's cards; the question-card captures wait for their cards
 * (MET-315).
 */
export function detailReady(view: string): string {
  if (view === "board-coordinator-panel") {
    return 'aside [data-slot="coordinator-thread-list"] [data-slot="coordinator-thinking"]';
  }
  if (view === "coordinator-questions") {
    return 'main [data-slot="coordinator-thread-list"] [data-question-card]';
  }
  if (view === "coordinator-activity-live") {
    // The status line shows the last running call's label, so every earlier step is in.
    return 'main [data-slot="coordinator-thinking"][data-running] [data-slot="activity-headline"]:has-text("pnpm --filter @harnessd/ui test")';
  }
  if (view === "coordinator-activity-done") {
    return 'main [data-slot="coordinator-thinking"]:not([data-running]) [data-slot="activity-plan"]';
  }
  if (view === "team-waiting") {
    return 'main [data-agent-card] [data-slot="coordinator-waiting-link"]';
  }
  return 'aside [data-slot="issue-detail"] [data-slot="done-when"]';
}
