// `pnpm screenshots` (MET-303): builds the UI, starts the demo server, and writes a light and
// a dark PNG of each main view to assets/readme/ and docs/screenshots/app/. It drives the
// browser the same way QA does (packages/daemon/src/coordinator/qa-app.ts): an installed
// Google Chrome first, then an installed Playwright Chromium. It downloads nothing.
//
// The daemon resolves to its dist output (review R1), which a fresh checkout does not have,
// so it and the screenshot helpers load inside main, only after the build below. views.ts
// is in-repo source with no imports, so it may load statically.
//
// Usage: pnpm screenshots   (from the repo root)

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator } from "playwright-core";
import { VIEWS } from "../app/src/lib/views.ts";

/** How long the demo server may take to answer. */
const DEMO_TIMEOUT_MS = 2 * 60_000;
/** How often the demo url is polled. */
const DEMO_POLL_MS = 500;
/** The viewport of every shot (QA's desktop size), at device scale 2. */
const WIDTH = 1280;
const HEIGHT = 800;
/** Time between SIGTERM and SIGKILL for the demo server's tree. */
const KILL_GRACE_MS = 5_000;

const fail = (step: string, why: unknown): void => {
  console.error(`pnpm screenshots: ${step} failed: ${why}`);
  process.exitCode = 1;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until the locator matches nothing, or throws when the deadline passes. */
async function waitNone(locator: Locator, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await locator.count()) > 0) {
    if (Date.now() > deadline) throw new Error(`still on the page: ${locator}`);
    await sleep(100);
  }
}

/** Polls until the locator matches at least n elements, or throws when the deadline passes. */
async function waitAtLeast(locator: Locator, n: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await locator.count()) < n) {
    if (Date.now() > deadline) throw new Error(`never rendered: ${locator}`);
    await sleep(100);
  }
}

/** Listens on 127.0.0.1 port 0 and returns the port it got. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

interface Demo {
  url: string;
  exited: () => boolean;
  output: () => string;
  stop: () => Promise<void>;
  kill: (signal: NodeJS.Signals) => void;
}

/** Starts the demo server in its own process group, so every exit path can stop its tree. */
function startDemo(root: string, port: number): Demo {
  const child = spawn(process.execPath, ["packages/ui/scripts/demo.ts", "--port", String(port)], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let spawnFailed = false;
  const append = (chunk: Buffer | string) => {
    output = (output + String(chunk)).slice(-4000);
  };
  child.once("error", (error) => {
    spawnFailed = true;
    append(error.message);
  });
  child.stdout?.setEncoding("utf8").on("data", append);
  child.stderr?.setEncoding("utf8").on("data", append);
  const kill = (signal: NodeJS.Signals): void => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    }
  };
  const stop = async (): Promise<void> => {
    kill("SIGTERM");
    if (!spawnFailed && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, KILL_GRACE_MS);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    kill("SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  return {
    url: `http://127.0.0.1:${port}`,
    exited: () => spawnFailed || child.exitCode !== null || child.signalCode !== null,
    output: () => output,
    stop,
    kill,
  };
}

async function waitUntilAnswers(url: string, demo: Demo): Promise<void> {
  const deadline = Date.now() + DEMO_TIMEOUT_MS;
  for (;;) {
    if (demo.exited()) {
      throw new Error(`the demo server exited early: ${demo.output() || "no output"}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
    } catch {
      // Not up yet: keep polling until the deadline.
    }
    if (Date.now() > deadline) {
      throw new Error(`the demo server did not answer at ${url} within ${DEMO_TIMEOUT_MS / 1000}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, DEMO_POLL_MS));
  }
}

async function main(): Promise<void> {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  let step = "build";
  try {
    const build = spawn("pnpm", ["exec", "turbo", "run", "build", "--filter=@harnessd/ui..."], {
      cwd: root,
      stdio: "inherit",
    });
    await new Promise<void>((resolve, reject) => {
      build.once("error", reject);
      build.once("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`turbo exited with ${signal ?? code}`));
      });
    });

    step = "load modules";
    // Only after the build (review R1): @harnessd/daemon resolves to dist/index.js, which is
    // missing until the step above, and lib/screenshots.ts reads the daemon's fix line.
    const daemon = await import("@harnessd/daemon");
    const helpers = await import("../app/src/lib/screenshots.ts");

    step = "browser lookup";
    const browserPath = helpers.browserLookup(await daemon.findBrowserExecutable());
    if (!browserPath.ok) {
      fail(step, browserPath.message);
      process.exitCode = browserPath.exitCode;
      return;
    }

    step = "demo server";
    const demo = startDemo(root, await freePort());
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    // Also cover an interrupted command while Playwright is in flight.
    const interrupt = (signal: NodeJS.Signals) => {
      demo.kill("SIGKILL");
      fail(step, `interrupted by ${signal}`);
      process.exit(1);
    };
    for (const signal of signals) process.once(signal, interrupt);

    try {
      await waitUntilAnswers(demo.url, demo);
      step = "prepare output folders";
      for (const folder of helpers.SCREENSHOT_FOLDERS) {
        await mkdir(join(root, folder), { recursive: true });
      }

      step = "launch browser";
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch({
        executablePath: browserPath.executable,
        headless: true,
      });
      // The activity captures (MET-380): the real keys drive them. The live one sends a
      // message the demo answers with a paced turn that holds every row type, opens every
      // step with Ctrl+O, shoots, then ends the turn with Esc. The finished one opens the
      // seeded turn the same way.
      const captureActivity = async (
        page: import("playwright-core").Page,
        view: string,
        theme: "light" | "dark",
        mobile: boolean,
      ) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(`${demo.url}/#/coordinator`, { waitUntil: "load" });
        await page.locator("[data-app-fresh]").waitFor({ state: "attached" });
        const base = helpers.viewReady("coordinator");
        for (const selector of base.none) {
          await waitNone(page.locator(selector), helpers.SETTLE_TIMEOUT_MS);
        }
        if (base.atLeastOne !== undefined) {
          await waitAtLeast(page.locator(base.atLeastOne), 1, helpers.SETTLE_TIMEOUT_MS);
        }
        const live = view === "coordinator-activity-live";
        if (live) {
          const input = page.locator('[data-slot="coordinator-input"]');
          await input.fill("Show the activity of a long turn.");
          await input.press("Enter");
        }
        // Finished activity bodies mount on expansion, so their plan can only be found
        // after the keyboard shortcut opens the fold.
        if (!live) await page.keyboard.press("Control+o");
        await page
          .locator(helpers.detailReady(view))
          .first()
          .waitFor({ timeout: helpers.SETTLE_TIMEOUT_MS });
        if (live) await page.keyboard.press("Control+o");
        const fold = live
          ? page.locator('[data-slot="coordinator-thinking"][data-running]').last()
          : page
              .locator('[data-slot="coordinator-thinking"]:has([data-slot="activity-plan"])')
              .first();
        await fold
          .locator('button[aria-expanded="true"]')
          .first()
          .waitFor({ timeout: helpers.SETTLE_TIMEOUT_MS });
        // Both folds scroll to their own top, so the status line shows.
        await fold.evaluate((el) => {
          const list = el.closest('[data-slot="coordinator-thread-list"]');
          if (list === null) return;
          list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top;
        });
        await page.evaluate("document.fonts.ready");
        const png = await page.screenshot();
        for (const path of helpers.screenshotPaths(view, theme, mobile)) {
          await writeFile(join(root, path), png);
        }
        if (live) {
          // Esc ends the turn from the composer, so the next capture finds the chat idle.
          await page.locator('[data-slot="coordinator-input"]').focus();
          await page.keyboard.press("Escape");
          await page
            .locator('[data-slot="coordinator-thinking"][data-running]')
            .waitFor({ state: "detached", timeout: helpers.SETTLE_TIMEOUT_MS });
        }
      };
      /** One view at one viewport: the waits every capture shares (review R1), then the
       *  PNG written to both folders. The phone pass (D-075) reuses it at 390x844. */
      const shoot = async (
        page: import("playwright-core").Page,
        view: { id: string; path: string; label: string },
        theme: (typeof helpers.SCREENSHOT_THEMES)[number],
        mobile: boolean,
      ): Promise<void> => {
        step = `capture ${helpers.screenshotName(view.id, theme, mobile)}`;
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(`${demo.url}/#${helpers.captureHash(view.id, view.path, mobile)}`, {
          waitUntil: "load",
        });
        const main = page.getByRole("main", { name: view.label, exact: true });
        await main.waitFor();
        await page.locator("[data-app-fresh]").waitFor({ state: "attached" });
        // The view settles before the shot (review R1): no busy marker, no Skeleton
        // placeholder, and for Settings at least one rendered harness card. Each
        // wait is bounded; a timeout throws and the capture exits non-zero.
        const ready = helpers.viewReady(
          view.id === "docs" && !mobile ? helpers.DOCS_READER_VIEW : view.id,
        );
        for (const selector of ready.none) {
          await waitNone(page.locator(selector), helpers.SETTLE_TIMEOUT_MS);
        }
        if (ready.atLeastOne !== undefined) {
          await waitAtLeast(page.locator(ready.atLeastOne), 1, helpers.SETTLE_TIMEOUT_MS);
        }
        await page.evaluate("document.fonts.ready");
        const png = await page.screenshot();
        for (const path of helpers.screenshotPaths(view.id, theme, mobile)) {
          await writeFile(join(root, path), png);
        }
        await page.close();
      };
      try {
        for (const theme of helpers.SCREENSHOT_THEMES) {
          const context = await browser.newContext({
            deviceScaleFactor: 2,
            reducedMotion: "reduce",
            viewport: { width: WIDTH, height: HEIGHT },
          });
          try {
            // Prevent any saved appearance from masking the emulated system preference.
            await context.addInitScript(() => localStorage.clear());
            for (const view of VIEWS) {
              const page = await context.newPage();
              await shoot(page, view, theme, false);
            }
            // The extra captures: each opens its own view, then waits for its content
            // (review R1). board-detail clicks one card open; board-coordinator-panel
            // opens the chat from the header button (MET-313); the question-card
            // captures open their own view, whose fixtures the demo seeds (MET-315).
            for (const extra of helpers.DETAIL_VIEWS) {
              step = `capture ${helpers.screenshotName(extra, theme)}`;
              const page = await context.newPage();
              if (helpers.ACTIVITY_VIEWS.includes(extra)) {
                await captureActivity(page, extra, theme, false);
                await page.close();
                continue;
              }
              await page.emulateMedia({ colorScheme: theme });
              const path =
                extra === "coordinator-questions"
                  ? "coordinator"
                  : extra === "team-waiting"
                    ? "team"
                    : "board";
              await page.goto(`${demo.url}/#/${path}`, { waitUntil: "load" });
              await page.locator("[data-app-fresh]").waitFor({ state: "attached" });
              // The extra waits for its base view to settle too (MET-330): the team
              // capture once each model list has loaded, so no picker shows disabled.
              const base = helpers.viewReady(path);
              for (const selector of base.none) {
                await waitNone(page.locator(selector), helpers.SETTLE_TIMEOUT_MS);
              }
              if (base.atLeastOne !== undefined) {
                await waitAtLeast(page.locator(base.atLeastOne), 1, helpers.SETTLE_TIMEOUT_MS);
              }
              if (extra === "board-coordinator-panel") {
                await page
                  .locator("main button[data-coordinator-opener]")
                  .click({ timeout: helpers.SETTLE_TIMEOUT_MS });
              } else if (extra === "board-detail") {
                const card = page.locator('main [data-opener="MET-50"]');
                await card.waitFor({ timeout: helpers.SETTLE_TIMEOUT_MS });
                await card.click();
              }
              await page
                .locator(helpers.detailReady(extra))
                .first()
                .waitFor({ timeout: helpers.SETTLE_TIMEOUT_MS });
              // The thread pins its newest turn (a plan and a merge, MET-332): the question
              // capture scrolls the open question card into view.
              if (extra === "coordinator-questions") {
                await page
                  .locator('main [data-question-card]:not(:has([data-slot="question-answered"]))')
                  .first()
                  .evaluate((card) => card.scrollIntoView({ block: "center" }));
              }
              await page.evaluate("document.fonts.ready");
              const png = await page.screenshot();
              for (const path2 of helpers.screenshotPaths(extra, theme)) {
                await writeFile(join(root, path2), png);
              }
              await page.close();
            }
          } finally {
            await context.close();
          }
          // The phone pass (D-075): the same views at 390x844, where the shell is the
          // 64 px icon rail — the captures that sit beside the prototype's mobile screens.
          const mobile = await browser.newContext({
            deviceScaleFactor: 2,
            reducedMotion: "reduce",
            viewport: { width: helpers.MOBILE_WIDTH, height: helpers.MOBILE_HEIGHT },
          });
          try {
            await mobile.addInitScript(() => localStorage.clear());
            for (const view of VIEWS) {
              const page = await mobile.newPage();
              await shoot(page, view, theme, true);
            }
            // The Docs reader pane with its back control: one pane at a time on a phone.
            const docs = VIEWS.find((v) => v.id === "docs");
            if (docs !== undefined) {
              const page = await mobile.newPage();
              await shoot(page, { ...docs, id: helpers.DOCS_READER_VIEW }, theme, true);
            }
            for (const extra of helpers.ACTIVITY_VIEWS) {
              step = `capture ${helpers.screenshotName(extra, theme, true)}`;
              const page = await mobile.newPage();
              await captureActivity(page, extra, theme, true);
              await page.close();
            }
          } finally {
            await mobile.close();
          }
        }
      } finally {
        await browser.close();
      }
    } finally {
      await demo.stop();
      for (const signal of signals) process.removeListener(signal, interrupt);
    }

    const count =
      (helpers.SCREENSHOT_VIEWS.length * 2 +
        helpers.DETAIL_VIEWS.length +
        helpers.ACTIVITY_VIEWS.length) *
      helpers.SCREENSHOT_THEMES.length;
    console.log(`pnpm screenshots: wrote ${count} PNGs to each folder`);
    for (const folder of helpers.SCREENSHOT_FOLDERS) console.log(`  ${folder}/`);
  } catch (error) {
    fail(step, error instanceof Error ? error.message : String(error));
  }
}

await main();
