import assert from "node:assert/strict";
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
