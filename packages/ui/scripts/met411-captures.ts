// Regenerates the tracked MET-411 comparison captures (docs/screenshots/met-411/, see its
// README): the Add Project dialog's three steps and its states, and the Studio home's All
// projects view, at 1280x800 and 390x844, in the dark default theme the Studio prototypes
// show. Run from the repo root after a UI build:
//   node packages/ui/scripts/met411-captures.ts <demo-url>
// The demo server must run with --projects 4: web builds, landing waits for a Project slot
// and docs-site's running order fails to load. Each viewport adds its own Project through
// the dialog (mobile at 1280, mobile-app at 390), so the two runs never collide on a name.
import { mkdir } from "node:fs/promises";
import { chromium, type Page } from "playwright-core";

const URL = process.argv[2] ?? "http://127.0.0.1:4177";
const OUT = "docs/screenshots/met-411";

const fail = (why: unknown): never => {
  console.error(`met411-captures: failed: ${why instanceof Error ? why.stack : why}`);
  return process.exit(1) as never;
};

const shot = async (page: Page, file: string): Promise<void> => {
  const path = `${OUT}/${file}.png`;
  await page.screenshot({ path });
  console.log(`wrote ${path}`);
};

/** Waits for the Studio pane and the page's fresh marker, then for the fonts. */
const settle = async (page: Page): Promise<void> => {
  await page.getByRole("main", { name: "Studio", exact: true }).waitFor({ timeout: 20_000 });
  await page.locator("[data-app-fresh]").waitFor({ state: "attached", timeout: 20_000 });
  await page.evaluate("document.fonts.ready");
};

/**
 * Clicks an element's centre with the real mouse. A menu opens on mousedown and then
 * covers its own trigger, which a locator click keeps retrying.
 */
const clickAt = async (page: Page, selector: string): Promise<void> => {
  const box = await page.locator(selector).first().boundingBox({ timeout: 10_000 });
  if (box === null) throw new Error(`met411-captures: ${selector} has no box`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
};

/** Opens the switcher's menu: in the rail, or in the phone drawer's own switcher. */
const openSwitcherMenu = async (page: Page, size: string): Promise<void> => {
  if (size === "390x844") {
    // On a phone the switcher lives in the sidebar drawer, which opens first.
    await page.locator('button[aria-label^="Open sidebar"]').click({ timeout: 10_000 });
    await page
      .locator('[data-slot="sidebar-drawer"] [data-slot="project-switcher"]')
      .waitFor({ timeout: 10_000 });
    // The drawer slides in; the switcher takes a click once it stands still.
    await page.waitForTimeout(400);
    await clickAt(page, '[data-slot="sidebar-drawer"] [data-slot="project-switcher"]');
  } else {
    await clickAt(page, '[data-slot="project-switcher"]');
  }
  await page.locator('[data-slot="project-menu"]').waitFor({ timeout: 10_000 });
};

/** Opens the switcher menu and its Add Project entry, as the owner does. */
const openDialog = async (page: Page, size: string): Promise<void> => {
  await openSwitcherMenu(page, size);
  await page.locator('[data-slot="project-add"]').click({ timeout: 10_000 });
  await page.locator('[data-slot="add-dialog"]').waitFor({ timeout: 10_000 });
};

/** Closes the dialog and, on a phone, the drawer it was opened from. */
const closeDialog = async (page: Page, size: string): Promise<void> => {
  await page.keyboard.press("Escape");
  await page
    .locator('[data-slot="add-dialog"]')
    .waitFor({ state: "detached", timeout: 10_000 })
    .catch(() => undefined);
  if (size === "390x844") {
    await page.keyboard.press("Escape");
    await page
      .locator('[data-slot="sidebar-drawer"]')
      .waitFor({ state: "detached", timeout: 10_000 })
      .catch(() => undefined);
  }
};

const next = async (page: Page): Promise<void> => {
  await page.locator('[data-slot="add-next"]').click({ timeout: 10_000 });
};

/** Fills step 1 and step 2, then lands on step 3. */
const toStep3 = async (page: Page, name: string, repos: readonly string[]): Promise<void> => {
  await page.locator('[data-slot="add-name"]').fill(name);
  await next(page);
  await page.locator('[data-slot="add-repo"]').first().waitFor({ timeout: 10_000 });
  for (const [index, repo] of repos.entries()) {
    if (index > 0) await page.locator('[data-slot="add-repo-more"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-repo"]').nth(index).fill(repo);
  }
  await next(page);
  await page.locator('[data-slot="add-sources"]').waitFor({ timeout: 10_000 });
};

/** Fills the Linear fields of step 3. */
const linear = async (
  page: Page,
  key: string,
  team = "MET",
  project = "harnessd",
): Promise<void> => {
  await page.locator('[data-slot="add-key"]').fill(key);
  await page.locator('[data-slot="add-team"]').fill(team);
  await page.locator('[data-slot="add-linear-project"]').fill(project);
};

const submit = async (page: Page): Promise<void> => {
  await page.locator('[data-slot="add-next"]').click({ timeout: 10_000 });
};

try {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  for (const [width, height, size] of [
    [1280, 800, "1280x800"],
    [390, 844, "390x844"],
  ] as const) {
    const added = size === "1280x800" ? "mobile" : "mobile-app";
    const context = await browser.newContext({
      colorScheme: "dark",
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      viewport: { width, height },
    });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    const suffix = `-${size}`;

    // The Studio home of the selected Project, then the same home's All projects view.
    await page.goto(`${URL}/#/p/harnessd`, { waitUntil: "load" });
    await settle(page);
    await page.locator('[data-slot="studio-in-flight"]').waitFor({ timeout: 20_000 });
    await shot(page, `studio-home${suffix}`);

    await page.getByRole("tab", { name: "All projects" }).click({ timeout: 10_000 });
    await page.locator('[data-slot="all-projects"]').waitFor({ timeout: 20_000 });
    await page
      .locator('[data-slot="all-projects"][aria-busy="true"]')
      .waitFor({ state: "detached", timeout: 20_000 });
    // Every Project's lane is in: the reads are per Project, so they land one by one.
    await page.waitForFunction(
      `document.querySelectorAll('[data-slot="all-project"]').length >= 4`,
      undefined,
      { timeout: 20_000 },
    );
    await page.locator('[data-slot="all-wait"]').first().waitFor({ timeout: 20_000 });
    await shot(page, `all-projects${suffix}`);
    // The lanes: the last Project's lane is below the fold, so the pane scrolls to it.
    await page
      .locator('[data-slot="all-project"]')
      .last()
      .scrollIntoViewIfNeeded({ timeout: 10_000 });
    await page.waitForTimeout(300);
    await shot(page, `all-projects-lanes${suffix}`);
    await page.evaluate(
      `{ const pane = document.querySelector('[data-slot="studio"]'); if (pane) pane.scrollTop = 0; }`,
    );

    // The two ways in: the palette's command and the switcher's entry.
    await page.keyboard.press("Meta+k");
    await page.locator('[data-slot="command-dialog-content"]').waitFor({ timeout: 10_000 });
    await page.keyboard.type("Add Project");
    await page.waitForTimeout(200);
    await shot(page, `add-open-palette${suffix}`);
    await page.keyboard.press("Escape");
    await page
      .locator('[data-slot="command-dialog-content"]')
      .waitFor({ state: "detached", timeout: 10_000 });
    await openSwitcherMenu(page, size);
    await shot(page, `add-open-switcher${suffix}`);
    await page.locator('[data-slot="project-add"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-dialog"]').waitFor({ timeout: 10_000 });
    if (size === "390x844") {
      // The drawer closes behind the dialog, as it does when a row opens a pane.
      await page
        .locator('[data-slot="sidebar-drawer"]')
        .waitFor({ state: "detached", timeout: 10_000 })
        .catch(() => undefined);
    }

    // Step 1: the name, with the D-091 rule under it.
    await page.locator('[data-slot="add-name"]').fill(added);
    await shot(page, `add-step1${suffix}`);
    await next(page);
    // Step 2: two absolute repo paths, the second from Add another.
    await page.locator('[data-slot="add-repo"]').first().waitFor({ timeout: 10_000 });
    await page.locator('[data-slot="add-repo"]').first().fill(`/work/${added}`);
    await page.locator('[data-slot="add-repo-more"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-repo"]').nth(1).fill(`/work/${added}-api`);
    await shot(page, `add-step2${suffix}`);
    await next(page);
    // Step 3: Linear, with its write-only key.
    await page.locator('[data-slot="add-sources"]').waitFor({ timeout: 10_000 });
    await linear(page, "lin_api_demo_key_bad");
    await shot(page, `add-step3${suffix}`);

    // Checking: the add holds for a moment, so the in-flight state is on screen.
    let releaseAdd!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseAdd = resolve;
    });
    await page.route("**/api/projects", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await held;
      // The page may close the request first; a handled route needs nothing more.
      await route.continue().catch(() => undefined);
    });
    await submit(page);
    await page
      .locator('[data-slot="add-dialog"][data-phase="adding"]')
      .waitFor({ timeout: 10_000 });
    await shot(page, `add-checking${suffix}`);
    releaseAdd();
    // The key the secret store refuses: the Project stays, and the dialog says so.
    await page.locator('[data-slot="add-key-failed"]').waitFor({ timeout: 20_000 });
    await shot(page, `add-key-failed${suffix}`);
    await page.unroute("**/api/projects");
    // Start with the key missing: 409 setup_incomplete lists its blocker.
    await page.locator('[data-slot="add-start"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-blockers"]').waitFor({ timeout: 20_000 });
    await shot(page, `add-start-blocked${suffix}`);
    // The key again, and it saves: the saved state, with Start.
    await page.locator('[data-slot="add-key"]').fill("lin_api_demo_key");
    await page.locator('[data-slot="add-key-retry"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-saved"]').waitFor({ timeout: 20_000 });
    await shot(page, `add-saved${suffix}`);
    // Start runs the checks; the app selects the new Project.
    await page.locator('[data-slot="add-start"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-dialog"]').waitFor({ state: "detached", timeout: 20_000 });
    // The selected Project shows in the rail's switcher, or in the phone header's opener.
    await page
      .locator(
        size === "390x844"
          ? `button[aria-label^="Open sidebar · ${added}"]`
          : `[data-slot="project-switcher"][aria-label^="Project: ${added}"]`,
      )
      .first()
      .waitFor({ timeout: 20_000 });
    await settle(page);
    await shot(page, `add-started${suffix}`);

    // Each server refusal, inline on its own field. A name that exists: 409 project_exists.
    await openDialog(page, size);
    await toStep3(page, "harnessd", ["/work/shop"]);
    await linear(page, "lin_api_demo_key");
    await submit(page);
    await page.locator('[data-slot="add-error"][data-field="name"]').waitFor({ timeout: 20_000 });
    await shot(page, `add-error-project-exists${suffix}`);
    // A path that is no git work tree: 400 not_a_repo, on the repo field that holds it.
    await page.locator('[data-slot="add-name"]').fill("shop");
    await next(page);
    await page.locator('[data-slot="add-repo"]').first().fill("/work/not-a-repo");
    await next(page);
    await linear(page, "lin_api_demo_key");
    await submit(page);
    await page.locator('[data-slot="add-error"][data-field="repo-0"]').waitFor({ timeout: 20_000 });
    await shot(page, `add-error-not-a-repo${suffix}`);
    // A path another Project already holds: 409 repo_in_project, on the same field.
    await page.locator('[data-slot="add-repo"]').first().fill("/work/web");
    await next(page);
    await linear(page, "lin_api_demo_key");
    await submit(page);
    await page.locator('[data-slot="add-error"][data-field="repo-0"]').waitFor({ timeout: 20_000 });
    await shot(page, `add-error-repo-in-project${suffix}`);
    await closeDialog(page, size);

    // Step 3 with local tasks: the explanation, and nothing more to set.
    await openDialog(page, size);
    await toStep3(page, "notes", ["/work/notes"]);
    await page.locator('[data-slot="add-source-local"]').click({ timeout: 10_000 });
    await page.locator('[data-slot="add-local-note"]').waitFor({ timeout: 10_000 });
    await shot(page, `add-step3-local${suffix}`);
    await closeDialog(page, size);

    await context.close();
  }
  await browser.close();
} catch (why) {
  fail(why);
}
