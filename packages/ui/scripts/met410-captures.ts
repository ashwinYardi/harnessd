// Regenerates the tracked MET-410 comparison captures (docs/screenshots/met-410/, see its
// README): the demo's views under its two Projects, at 1280x800 and 390x844, in the dark
// default theme the Studio prototypes show. Run from the repo root after a UI build:
//   node packages/ui/scripts/met410-captures.ts <demo-url>
// The demo server must run with --projects 2. The task source's loading and error states
// intercept the scoped read, so they need no demo support.
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const URL = process.argv[2] ?? "http://127.0.0.1:4177";
const OUT = "docs/screenshots/met-410";

const fail = (why: unknown): never => {
  console.error(`met410-captures: failed: ${why instanceof Error ? why.stack : why}`);
  return process.exit(1) as never;
};

/** Waits for the view's main pane, the fresh marker and the connections page's real content. */
const settle = async (
  page: import("playwright-core").Page,
  main: string,
  hash: string,
): Promise<void> => {
  await page.getByRole("main", { name: main, exact: true }).waitFor({ timeout: 20_000 });
  await page.locator("[data-app-fresh]").waitFor({ state: "attached", timeout: 20_000 });
  if (hash.includes("connections")) {
    await page
      .locator('[data-slot="connections-project"]')
      .waitFor({ state: "visible", timeout: 20_000 });
  }
  await page.evaluate("document.fonts.ready");
};

const shoot = async (
  page: import("playwright-core").Page,
  hash: string,
  main: string,
  file: string,
  extra?: (page: import("playwright-core").Page) => Promise<void>,
): Promise<void> => {
  await page.goto(`${URL}/${hash}`, { waitUntil: "load" });
  await settle(page, main, hash);
  if (extra) await extra(page);
  const path = `${OUT}/${file}.png`;
  await page.screenshot({ path });
  console.log(`wrote ${path}`);
};

/**
 * Five frames side by side, one cell per moment: the before shot, three during the act, and
 * the settled end. Each cell scales the 1280x800 frame into its 390x270 slot, label on top,
 * like the filmstrips the README's motion table links.
 */
async function filmstrip(
  file: string,
  browser: import("playwright-core").Browser,
  page: import("playwright-core").Page,
  act: () => Promise<void>,
): Promise<void> {
  const before = await page.screenshot();
  const pending = act().catch(() => {});
  const first = await page.screenshot();
  const middle = await page.screenshot();
  const last = await page.screenshot();
  await pending;
  await page.waitForTimeout(1200);
  const settled = await page.screenshot();
  const frames = [
    { label: "before", shot: before },
    { label: "first", shot: first },
    { label: "middle", shot: middle },
    { label: "last", shot: last },
    { label: "settled", shot: settled },
  ];
  const strip = await browser
    .newContext({ viewport: { width: 390 * frames.length, height: 270 } })
    .then((context) => context.newPage());
  const cells = frames
    .map(
      (f) =>
        `<div style="position:relative;flex:none;width:390px;height:270px"><img src="data:image/png;base64,${f.shot.toString("base64")}" style="position:absolute;inset:0;width:390px;height:270px;object-fit:fill"><span style="position:absolute;top:2px;left:6px;color:#fff;font:12px/1.6 system-ui">${f.label}</span></div>`,
    )
    .join("");
  await strip.setContent(
    `<div style="display:flex;margin:0;width:max-content;background:#141110">${cells}</div>`,
  );
  await strip.waitForTimeout(400);
  await strip.screenshot({ path: `${OUT}/${file}`, fullPage: true });
  console.log(`wrote ${OUT}/${file}`);
  await strip.context().close();
}

try {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  for (const [width, height, size] of [
    [1280, 800, "1280x800"],
    [390, 844, "390x844"],
  ] as const) {
    const context = await browser.newContext({
      colorScheme: "dark",
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      viewport: { width, height },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    const suffix = `-${size}`;

    // The switcher menu open, above the Studio home. At 390 px it sits in the sidebar
    // drawer, which opens first — and closes again, so the next capture is not behind it.
    await shoot(page, "#/p/harnessd", "Studio", `switcher-open${suffix}`, async (p) => {
      if (size === "390x844") {
        await p.locator('button[aria-label^="Open sidebar"]').click({ timeout: 10_000 });
        await p
          .locator('[data-slot="sidebar-drawer"] [data-slot="project-switcher"]')
          .waitFor({ timeout: 10_000 });
      }
      await p.locator('[data-slot="project-switcher"]').click({ timeout: 10_000 });
      await p.locator('[data-slot="project-menu"]').waitFor({ timeout: 10_000 });
    });
    // Close the menu and the 390 px drawer, so neither leaks into the next capture.
    await page.keyboard.press("Escape");
    await page
      .locator('[data-slot="project-menu"]')
      .waitFor({ state: "detached", timeout: 10_000 });
    if (size === "390x844") {
      await page.keyboard.press("Escape");
      await page
        .locator('[data-slot="sidebar-drawer"]')
        .waitFor({ state: "detached", timeout: 10_000 })
        .catch(() => {});
    }
    await shoot(page, "#/p/harnessd", "Studio", `studio-harnessd${suffix}`);
    await shoot(page, "#/p/harnessd/board", "Board", `board-harnessd${suffix}`);
    // The Project in setup: its board, its team, its member sheet.
    await shoot(page, "#/p/docs-site/board", "Board", `board-docs-site-setup${suffix}`);
    await shoot(page, "#/p/docs-site/team", "Team", `team-docs-site${suffix}`);
    await shoot(
      page,
      "#/p/docs-site/team",
      "Team",
      `member-sheet-docs-site${suffix}`,
      async (p) => {
        // Focus the opener and press Enter: keyboard events reach the button no matter what
        // a stale portal's inert overlay swallows (review R1). The pane is up, the sheet's
        // own content is rendered, and the open motion has run.
        await p.locator('button[data-agent-opener="backend"]').focus({ timeout: 10_000 });
        await p.keyboard.press("Enter");
        // The pane is up (the floating panel at 1280, the dialog sheet at 390 — both carry
        // the pane title), and the sheet's own content is rendered.
        await p
          .locator('[aria-labelledby="detail-pane-title"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await p
          .locator('[aria-label="Instruction layers in merge order"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await p.waitForTimeout(500);
      },
    );
    await shoot(page, "#/p/harnessd/coordinator", "Coordinator", `coordinator-harnessd${suffix}`);
    await shoot(page, "#/p/harnessd/logs", "Logs", `logs-harnessd${suffix}`);
    await shoot(
      page,
      "#/p/harnessd/settings/harnesses",
      "Settings",
      `settings-harnesses-shared${suffix}`,
      async (p) => {
        // The loaded cards, not the loading skeletons: the Recheck-all button is the card
        // list's own gate, and no busy section or skeleton may be left (review R2).
        await p.getByRole("button", { name: "Recheck all" }).waitFor({ timeout: 20_000 });
        await p
          .locator('[data-slot="skeleton"]')
          .first()
          .waitFor({ state: "detached", timeout: 20_000 })
          .catch(() => {});
        await p
          .locator('[aria-busy="true"]')
          .first()
          .waitFor({ state: "detached", timeout: 20_000 })
          .catch(() => {});
      },
    );
    // Connections under a Project: loaded, then the task source's loading and error states
    // (review R1). The loaded shot waits for the card, so no skeleton lands in it.
    await shoot(
      page,
      "#/p/harnessd/settings/connections",
      "Settings",
      `settings-connections-harnessd${suffix}`,
      async (p) => {
        await p.locator('[data-slot="task-source"]').waitFor({ timeout: 20_000 });
      },
    );
    await shoot(
      page,
      "#/p/docs-site/settings/team",
      "Settings",
      `settings-team-docs-site${suffix}`,
    );
    for (const [mode, name] of [
      ["loading", "settings-connections-task-source-loading"],
      ["error", "settings-connections-task-source-error"],
    ] as const) {
      await page.route("**/api/projects/*/task-source", async (route) => {
        if (mode === "loading") {
          // Held past the capture, so the card shows its loading skeleton.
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
      // Through another view first: the same hash never reloads the document, and the last
      // capture's pending read must be behind the page.
      await page.goto(`${URL}/#/p/harnessd/board`, { waitUntil: "load" });
      await settle(page, "Board", "board");
      await page.goto(`${URL}/#/p/harnessd/settings/connections`, { waitUntil: "load" });
      await settle(page, "Settings", "connections");
      const wait =
        mode === "loading"
          ? page.locator('[data-slot="task-source-loading"]').waitFor({ timeout: 20_000 })
          : page.getByText("Could not read the task source.").waitFor({ timeout: 20_000 });
      await wait;
      await page.evaluate("document.fonts.ready");
      await page.screenshot({ path: `${OUT}/${name}${suffix}.png` });
      console.log(`wrote ${OUT}/${name}${suffix}.png`);
      await page.unroute("**/api/projects/*/task-source");
    }
    await context.close();
  }
  // The motion filmstrips (the README's motion table): five frames side by side, normal and
  // reduced, regenerated with the shipped UI so the lamps agree with it.
  for (const motion of ["normal", "reduced"] as const) {
    const context = await browser.newContext({
      colorScheme: "dark",
      deviceScaleFactor: 1,
      reducedMotion: motion === "reduced" ? "reduce" : "no-preference",
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    const frame = (label: string): Promise<{ label: string; shot: Buffer }> =>
      page.screenshot().then((shot) => ({ label, shot }));
    await page.goto(`${URL}/#/p/harnessd/board`, { waitUntil: "load" });
    await settle(page, "Board", "board");

    // Open: before, then the menu's own entrance, then settled.
    await filmstrip(`motion/menu-open-${motion}.png`, browser, page, async () => {
      await page.locator('[data-slot="project-switcher"]').click({ timeout: 10_000 });
      // Hold inside the act, so the three frames land during the menu's entrance.
      await page.waitForTimeout(250);
    });
    // Exit: the open menu, Escape, then the closed sidebar.
    await filmstrip(`motion/menu-exit-${motion}.png`, browser, page, async () => {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    });
    // Switch: the open menu, a pick of the Project in setup, then its board.
    await filmstrip(`motion/switch-${motion}.png`, browser, page, async () => {
      await page.locator('[data-slot="project-switcher"]').click({ timeout: 10_000 });
      await page.locator('[data-slot="project-menu"]').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(400);
      await page
        .locator('[data-slot="project-item"]')
        .filter({ hasText: "docs-site" })
        .evaluate((el) => (el as { click(): void }).click());
      await page.waitForTimeout(250);
    });
    await context.close();
  }
  await browser.close();
} catch (e) {
  fail(e);
}
