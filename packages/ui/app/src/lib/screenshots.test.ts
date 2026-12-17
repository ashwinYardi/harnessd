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
  FAULT_PASSES,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
  PROJECTS_CAPTURES,
  SCREENSHOT_THEMES,
  SCREENSHOT_VIEWS,
  SETTLE_TIMEOUT_MS,
  SETUP_PASS,
  SHEET_CAPTURES,
  STATE_CAPTURES,
  screenshotName,
  screenshotPaths,
  stateReady,
  stateScreenshotPath,
  VIEW_STATES,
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
    ["studio", "coordinator", "board", "team", "workflow", "docs", "logs", "settings"],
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
    // rendered card — a connection card with its state badge (MET-1067: Connections, the
    // default page since MET-1062, has no Recheck button) — before the shot. The Team view
    // reads its agents snapshot apart from the loop too: its capture waits for a teammate
    // card (MET-305). The Docs view waits for its tree rows (MET-1045).
    assert.equal(
      ready.atLeastOne,
      view === "settings"
        ? 'main [data-slot="card"]:has([data-slot="badge"])'
        : view === "team"
          ? 'main:has(button[aria-label="Model of backend"]:enabled):has(button[aria-label="Model of qa"]:enabled) button[aria-label="Model of frontend"]:enabled'
          : view === "coordinator"
            ? 'main:has([data-slot="coordinator-thread-list"]) button[aria-label="Effort of coordinator"]:enabled'
            : view === "workflow"
              ? "main [data-stage-row] ~ [data-stage-row]"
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

test("each view state has one capture per view, opened from one URL (MET-1067)", () => {
  const names = STATE_CAPTURES.map((c) => c.name);
  for (const state of VIEW_STATES) {
    assert.ok(names.includes(`studio-${state}`), `studio-${state}`);
    assert.ok(names.includes(`board-${state}`), `board-${state}`);
  }
  // The pane has no empty state: an issue always has a body (n/a in the state matrix).
  assert.ok(!names.includes("board-detail-empty"));
  for (const state of VIEW_STATES.filter((s) => s !== "empty")) {
    assert.ok(names.includes(`board-detail-${state}`), `board-detail-${state}`);
  }
  for (const capture of STATE_CAPTURES) {
    assert.match(
      capture.hash,
      /^\/p\/state-[a-z-]+\/(studio|board|team|workflow|coordinator|logs|docs)$/,
    );
    assert.ok(capture.ready.length > 0);
  }
  // A detail capture opens the state Project's one issue.
  assert.ok(
    STATE_CAPTURES.filter((c) => c.name.startsWith("board-detail")).every(
      (c) => c.open === "STA-1",
    ),
  );
  // The loading shot waits for its placeholder, never for it to go.
  const loading = STATE_CAPTURES.find((c) => c.name === "studio-loading");
  assert.match(loading?.ready ?? "", /skeleton/);
});

test("Team and the Coordinator chat have a capture for every view state (MET-1068)", () => {
  const names = STATE_CAPTURES.map((c) => c.name);
  for (const state of VIEW_STATES) {
    assert.ok(names.includes(`team-${state}`), `team-${state}`);
    assert.ok(names.includes(`coordinator-${state}`), `coordinator-${state}`);
  }
  const error = STATE_CAPTURES.find((c) => c.name === "team-error");
  assert.equal(error?.hash, "/p/state-error/team");
  assert.match(error?.ready ?? "", /read-fault/);
  const waiting = STATE_CAPTURES.find((c) => c.name === "coordinator-needs-you");
  assert.match(waiting?.ready ?? "", /data-question-card/);
});

test("the open member sheet and the phone thread sheet are captured (MET-1068)", () => {
  assert.deepEqual(SHEET_CAPTURES, ["team-sheet", "coordinator-sheet"]);
});

test("state captures go to their own folder, not to the README set (MET-1067)", () => {
  assert.equal(
    stateScreenshotPath("board-blocked", "dark"),
    "docs/screenshots/app/states/board-blocked-dark.png",
  );
  assert.equal(
    stateScreenshotPath("studio-empty", "light", true),
    "docs/screenshots/app/states/studio-empty-light-mobile.png",
  );
});

test("All projects and the phone detail pane are captured too (MET-1067)", () => {
  assert.deepEqual(PROJECTS_CAPTURES, ["studio-all", "board-detail"]);
});

test("a phone state shot waits for the pane in its sheet, not in the aside (MET-1067)", () => {
  const blocked = STATE_CAPTURES.find((c) => c.name === "board-detail-blocked");
  assert.ok(blocked !== undefined);
  assert.equal(stateReady(blocked, false), 'aside [data-slot="blocked-why"]');
  assert.equal(stateReady(blocked, true), '[role="dialog"] [data-slot="blocked-why"]');
  const board = STATE_CAPTURES.find((c) => c.name === "board-empty");
  assert.ok(board !== undefined);
  assert.equal(stateReady(board, true), board.ready);
});

test("the setup Settings captures follow the harness details pane selectors (MET-1093)", () => {
  const signin = SETUP_PASS.captures.find((c) => c.name === "setup-signin");
  const limited = SETUP_PASS.captures.find((c) => c.name === "setup-limited");
  assert.match(signin?.ready ?? "", /\[data-slot="harness-details"\]/);
  assert.match(signin?.scroll ?? "", /\[data-slot="harness-details"\]/);
  assert.match(limited?.click ?? "", /\[data-slot="harness-open"\]/);
  assert.match(limited?.ready ?? "", /\[data-slot="harness-details"\]/);
  assert.match(limited?.scroll ?? "", /\[data-slot="harness-details"\]/);
});

test("Logs, Docs, Settings and the setup flow have their state and setup shots (MET-1069)", () => {
  const names = STATE_CAPTURES.map((c) => c.name);
  for (const state of ["empty", "needs-you", "blocked", "limited"]) {
    assert.ok(names.includes(`logs-${state}`), `logs-${state}`);
  }
  for (const state of ["loading", "empty", "error"]) {
    assert.ok(names.includes(`docs-${state}`), `docs-${state}`);
  }
  // Docs has no run state: a doc is a file (n/a in the state matrix).
  assert.ok(!names.some((n) => /^docs-(needs-you|blocked|limited)$/.test(n)));
  // The global reads come from the fault passes, one URL each on a demo with --fault.
  const faults = FAULT_PASSES.flatMap((pass) => pass.captures.map((c) => c.name));
  assert.deepEqual(faults.sort(), [
    "logs-error",
    "logs-loading",
    "settings-error",
    "settings-loading",
  ]);
  for (const pass of FAULT_PASSES) assert.equal(pass.args[0], "--fault");
  // The setup flow runs on a demo in setup (D-026), into the main app folder.
  assert.ok(SETUP_PASS.args.includes("--setup"));
  assert.equal(SETUP_PASS.folder, "app");
  assert.deepEqual(
    SETUP_PASS.captures.map((c) => c.name),
    [
      "setup-settings",
      "setup-signin",
      "setup-limited",
      "setup-connections",
      "setup-add-project",
      "setup-linear-proposal",
    ],
  );
});
