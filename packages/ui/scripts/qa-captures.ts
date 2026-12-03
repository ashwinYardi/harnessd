// One-off evidence captures for the MET-410 evidence round: the Project switcher and the
// per-Project Connections page at 1280x800 and 390x844, against a demo server already
// started with --projects 2. Modeled on screenshots.ts; drives the same installed Chrome.
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const URL = process.argv[2] ?? "http://127.0.0.1:4177";
const OUT = ".impeccable/review";

const fail = (why: unknown): never => {
  console.error(`qa-captures: failed: ${why}`);
  return process.exit(1) as never;
};

const settle = async (page: import("playwright-core").Page, main: string): Promise<void> => {
  await page.getByRole("main", { name: main, exact: true }).waitFor({ timeout: 20_000 });
  await page.locator("[data-app-fresh]").waitFor({ state: "attached", timeout: 20_000 });
  // Connections renders its cards only after the status read lands; wait for the Project
  // preamble so no capture catches the skeleton state (finish-review recapture round).
  if (main === "Settings") {
    await page
      .locator('[data-slot="connections-project"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-slot="card"]').first().waitFor({ timeout: 20_000 });
  }
  await page.evaluate("document.fonts.ready");
};

const shoot = async (
  page: import("playwright-core").Page,
  hash: string,
  main: string,
  file: string,
): Promise<void> => {
  await page.goto(`${URL}/${hash}`, { waitUntil: "load" });
  await settle(page, main);
  await page.screenshot({ path: `${OUT}/${file}` });
  console.log(`wrote ${OUT}/${file}`);
};

try {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  for (const [width, height, tag] of [
    [1280, 800, "desktop"],
    [390, 844, "mobile"],
  ] as const) {
    const context = await browser.newContext({
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
      viewport: { width, height },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    // The board with the switcher in the sidebar: two Projects, docs-site in setup.
    await shoot(page, "#/p/harnessd/board", "Board", `switcher-${tag}.png`);
    // The switcher menu open: name, working repo and lamp per Project, then Add Project.
    // At 390 px the switcher sits in the sidebar drawer, which opens first.
    await page.goto(`${URL}/#/p/harnessd/board`, { waitUntil: "load" });
    await settle(page, "Board");
    if (tag === "mobile") {
      await page.locator('button[aria-label^="Open sidebar"]').click({ timeout: 10_000 });
      await page
        .locator('[data-slot="sidebar-drawer"] [data-slot="project-switcher"]')
        .waitFor({ timeout: 10_000 });
    }
    await page.locator('[data-slot="project-switcher"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="project-menu"]').waitFor({ timeout: 10_000 });
    await page.screenshot({ path: `${OUT}/switcher-menu-${tag}.png` });
    console.log(`wrote ${OUT}/switcher-menu-${tag}.png`);
    // Close the menu before the next capture, so it does not leak across views. The 390 px
    // drawer stays open behind the menu and closes with Escape too.
    await page.keyboard.press("Escape");
    await page
      .locator('[data-slot="project-menu"]')
      .waitFor({ state: "detached", timeout: 10_000 });
    if (tag === "mobile") {
      await page.keyboard.press("Escape");
      await page
        .locator('[data-slot="sidebar-drawer"]')
        .waitFor({ state: "detached", timeout: 10_000 })
        .catch(() => {});
    }
    // Connections under a Project: the plain lines and the Project's Linear key card.
    await shoot(
      page,
      "#/p/harnessd/settings/connections",
      "Settings",
      `connections-project-${tag}.png`,
    );
    await context.close();
  }
  // The icon rail (below 768 px): the letter-tile brand on the switcher and the Board
  // Needs you badge on the current row (finish review, material fix 2).
  {
    const context = await browser.newContext({
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
      viewport: { width: 720, height: 800 },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    await shoot(page, "#/p/harnessd/board", "Board", "icon-rail.png");
    await context.close();
  }
  // Logs under a selected Project: the Project's lines, the global lines and the one
  // "every Project" switch (finish review, material fix 4).
  {
    const context = await browser.newContext({
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    await shoot(page, "#/p/harnessd/logs", "Logs", "logs-project-desktop.png");
    await context.close();
  }
  // The task source's loading and error states (review R1): the scoped read is intercepted.
  for (const [mode, tag] of [
    ["loading", "task-source-loading"],
    ["error", "task-source-error"],
  ] as const) {
    for (const [width, height, size] of [
      [1280, 800, "desktop"],
      [390, 844, "mobile"],
    ] as const) {
      const context = await browser.newContext({
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
        viewport: { width, height },
      });
      await context.addInitScript(() => localStorage.clear());
      const page = await context.newPage();
      await page.route("**/api/projects/*/task-source", async (route) => {
        if (mode === "loading") {
          // Held past the capture, so the card shows its loading shape.
          await new Promise(() => {});
        }
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({
            error: "unknown_project",
            message: "the demo could not read this Project's task source",
          }),
        });
      });
      await page.goto(`${URL}/#/p/harnessd/settings/connections`, { waitUntil: "load" });
      await settle(page, "Settings");
      const wait =
        mode === "loading"
          ? page.locator('[data-slot="task-source-loading"]').waitFor({ timeout: 20_000 })
          : page.getByText("Could not read the task source.").waitFor({ timeout: 20_000 });
      await wait;
      await page.evaluate("document.fonts.ready");
      await page.screenshot({ path: `${OUT}/connections-${tag}-${size}.png` });
      console.log(`wrote ${OUT}/connections-${tag}-${size}.png`);
      await context.close();
    }
  }
  // The dark default theme: the switcher, its menu and Connections (finish review,
  // material fix 3).
  for (const [hash, main, file] of [
    ["#/p/harnessd/board", "Board", "switcher-dark.png"],
    ["#/p/harnessd/settings/connections", "Settings", "connections-project-dark.png"],
  ] as const) {
    const context = await browser.newContext({
      colorScheme: "dark",
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    await shoot(page, hash, main, file);
    await context.close();
  }
  {
    // The dark menu: open it in the same dark context.
    const context = await browser.newContext({
      colorScheme: "dark",
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    await page.goto(`${URL}/#/p/harnessd/board`, { waitUntil: "load" });
    await settle(page, "Board");
    await page.locator('[data-slot="project-switcher"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="project-menu"]').waitFor({ timeout: 10_000 });
    await page.screenshot({ path: `${OUT}/switcher-menu-dark.png` });
    console.log(`wrote ${OUT}/switcher-menu-dark.png`);
    await context.close();
  }
  await browser.close();
} catch (e) {
  fail(e);
}
