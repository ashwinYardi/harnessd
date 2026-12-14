import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ACTIVITY_VIEWS,
  browserLookup,
  captureHash,
  DETAIL_VIEWS,
  DOCS_READER_VIEW,
  detailReady,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
  SCREENSHOT_THEMES,
  SCREENSHOT_VIEWS,
  SETTLE_TIMEOUT_MS,
  screenshotName,
  screenshotPaths,
  viewReady,
} from "./screenshots.ts";
import { VIEWS } from "./views.ts";

test("the screenshot views are the routes table's ids, in order", () => {
  assert.deepEqual(
    SCREENSHOT_VIEWS,
    VIEWS.map((v) => v.id),
  );
  assert.deepEqual(
    [...SCREENSHOT_VIEWS],
    ["studio", "coordinator", "board", "team", "docs", "logs", "settings"],
  );
});

test("each view and theme has one PNG per viewport in each folder", () => {
  for (const view of SCREENSHOT_VIEWS) {
    for (const theme of SCREENSHOT_THEMES) {
      assert.deepEqual(screenshotPaths(view, theme), [
        `assets/readme/${view}-${theme}.png`,
        `docs/screenshots/app/${view}-${theme}.png`,
      ]);
      // The phone pass (D-075): the icon rail at 390x844, beside the prototype's own
      // mobile screens.
      assert.deepEqual(screenshotPaths(view, theme, true), [
        `assets/readme/${view}-${theme}-mobile.png`,
        `docs/screenshots/app/${view}-${theme}-mobile.png`,
      ]);
    }
  }
  // The names the README's Board hero picture element keeps (MET-303).
  assert.equal(screenshotName("board", "light"), "board-light.png");
  assert.equal(screenshotName("board", "dark"), "board-dark.png");
  assert.equal(screenshotName("team", "dark", true), "team-dark-mobile.png");
});

test("the phone pass captures the prototype's mobile width", () => {
  assert.equal(MOBILE_WIDTH, 390);
  assert.equal(MOBILE_HEIGHT, 844);
});

test("a missing browser gives exit 1 with the fix line", () => {
  const result = browserLookup(undefined);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.message, /^no browser found/);
  assert.match(result.message, /install Google Chrome/);
  assert.match(result.message, /pnpm exec playwright install chromium/);
});

test("every capture waits out the placeholders, and only Settings waits for a card (review R1)", () => {
  for (const view of SCREENSHOT_VIEWS) {
    const ready = viewReady(view);
    // No busy marker and no Skeleton placeholder may survive into a shot; every Skeleton
    // renders the data-slot marker, so the views need no new aria-busy of their own.
    assert.deepEqual(ready.none, ['main [aria-busy="true"]', 'main [data-slot="skeleton"]']);
    // Settings fetches its harness cards apart from the loop read: its capture waits for a
    // rendered card — the harness card's own Recheck button — before the shot. The Team view
    // reads its agents snapshot apart from the loop too: its capture waits for a teammate
    // card (MET-305). The Docs view waits for its tree rows (MET-1045).
    assert.equal(
      ready.atLeastOne,
      view === "settings"
        ? 'main [data-slot="card"]:has(button:has-text("Recheck"))'
        : view === "team"
          ? 'main:has(button[aria-label="Model of backend"]:enabled):has(button[aria-label="Model of qa"]:enabled) button[aria-label="Model of frontend"]:enabled'
          : view === "coordinator"
            ? 'main:has([data-slot="coordinator-thread-list"]) button[aria-label="Effort of coordinator"]:enabled'
            : view === "docs"
              ? 'main [data-slot="docs-tree"] [role="treeitem"]'
              : undefined,
    );
  }
  // A shot never waits forever.
  assert.ok(SETTLE_TIMEOUT_MS > 0);
});

test("the extra captures name what their aside must show before the shot (MET-313)", () => {
  // The board detail waits for the issue's Done-when list; the coordinator panel waits
  // for the seeded thread's cards (MET-311, MET-313); the question-card captures wait
  // for their own cards (MET-315).
  assert.deepEqual(DETAIL_VIEWS, [
    "board-detail",
    "board-coordinator-panel",
    "coordinator-questions",
    "team-waiting",
    "coordinator-activity-live",
    "coordinator-activity-done",
  ]);
  // The two activity captures also run at the phone size (MET-380).
  assert.deepEqual(ACTIVITY_VIEWS, ["coordinator-activity-live", "coordinator-activity-done"]);
  assert.ok(ACTIVITY_VIEWS.every((view) => DETAIL_VIEWS.includes(view)));
  assert.match(detailReady("coordinator-activity-live"), /data-running.*activity-headline/);
  assert.match(detailReady("coordinator-activity-done"), /not\(\[data-running\]\).*activity-plan/);
  assert.deepEqual(screenshotPaths("coordinator-activity-live", "light", true), [
    "assets/readme/coordinator-activity-live-light-mobile.png",
    "docs/screenshots/app/coordinator-activity-live-light-mobile.png",
  ]);
  assert.equal(
    detailReady("board-detail"),
    'aside [data-slot="issue-detail"] [data-slot="done-when"]',
  );
  assert.equal(
    detailReady("board-coordinator-panel"),
    'aside [data-slot="coordinator-thread-list"] [data-slot="coordinator-thinking"]',
  );
  assert.equal(
    detailReady("coordinator-questions"),
    'main [data-slot="coordinator-thread-list"] [data-question-card]',
  );
  assert.equal(
    detailReady("team-waiting"),
    'main [data-agent-card] [data-slot="coordinator-waiting-link"]',
  );
  // Every extra capture gets one PNG per theme in each folder, named like a view.
  for (const extra of DETAIL_VIEWS) {
    assert.deepEqual(screenshotPaths(extra, "dark"), [
      `assets/readme/${extra}-dark.png`,
      `docs/screenshots/app/${extra}-dark.png`,
    ]);
  }
});

test("this module stays free of the daemon package, so these tests run without a build (review R1)", () => {
  const source = readFileSync(new URL("./screenshots.ts", import.meta.url), "utf8");
  // No import of the daemon in any form — static or dynamic — so the module loads before
  // the runner's build has produced the daemon's dist. The daemon's BROWSER_FIX is copied
  // here on purpose; both sides' tests assert the line, so a drift shows in review.
  assert.doesNotMatch(source, /from\s+["']@harnessd\/daemon["']/);
  assert.doesNotMatch(source, /import\(["']@harnessd\/daemon["']\)/);
});

test("the runner builds before it loads the daemon's dist or the helpers (review R1)", () => {
  const source = readFileSync(new URL("../../../scripts/screenshots.ts", import.meta.url), "utf8");
  // No static top-level import may touch the daemon's dist output: a fresh checkout has
  // none, and a static import resolves before any code — even the build — can run.
  assert.doesNotMatch(source, /^import\s[^\n]*@harnessd\/daemon/m);
  const build = source.indexOf('"--filter=@harnessd/ui..."');
  const daemon = source.indexOf('await import("@harnessd/daemon")');
  const helpers = source.indexOf('await import("../app/src/lib/screenshots.ts")');
  assert.ok(build !== -1, "the script's build step is missing");
  assert.ok(daemon > build, "the daemon must load only after the build");
  assert.ok(helpers > build, "the screenshot helpers must load only after the build");
});

test("the wide Docs capture opens the local doc; the phone keeps the tree and adds a reader shot", () => {
  assert.equal(captureHash("docs", "/docs", false), "/docs/harnessd/docs/research/docs-view.md");
  assert.equal(captureHash("docs", "/docs", true), "/docs");
  assert.equal(
    captureHash(DOCS_READER_VIEW, "/docs", true),
    "/docs/harnessd/docs/research/docs-view.md",
  );
  assert.equal(captureHash("board", "/board", false), "/board");
  assert.match(viewReady(DOCS_READER_VIEW).atLeastOne ?? "", /docs-reader/);
});
