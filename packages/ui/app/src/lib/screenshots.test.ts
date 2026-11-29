import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  browserLookup,
  SCREENSHOT_THEMES,
  SCREENSHOT_VIEWS,
  screenshotName,
  screenshotPaths,
} from "./screenshots.ts";
import { VIEWS } from "./views.ts";

test("the screenshot views are the routes table's ids, in order", () => {
  assert.deepEqual(
    SCREENSHOT_VIEWS,
    VIEWS.map((v) => v.id),
  );
  assert.deepEqual([...SCREENSHOT_VIEWS], ["coordinator", "board", "team", "logs", "settings"]);
});

test("each view and theme has one PNG in each folder", () => {
  for (const view of SCREENSHOT_VIEWS) {
    for (const theme of SCREENSHOT_THEMES) {
      assert.deepEqual(screenshotPaths(view, theme), [
        `assets/readme/${view}-${theme}.png`,
        `docs/screenshots/app/${view}-${theme}.png`,
      ]);
    }
  }
  // The names the README's Board hero picture element keeps (MET-303).
  assert.equal(screenshotName("board", "light"), "board-light.png");
  assert.equal(screenshotName("board", "dark"), "board-dark.png");
});

test("a missing browser gives exit 1 with the fix line", () => {
  const result = browserLookup(undefined);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.message, /^no browser found/);
  assert.match(result.message, /install Google Chrome/);
  assert.match(result.message, /pnpm exec playwright install chromium/);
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
