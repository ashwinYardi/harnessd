// Renders the brand PNGs from the SVGs that build.py writes. Needs Playwright with Chromium.
// Usage, from the repo root:
//   node assets/brand/src/render.mjs              the brand PNGs
//   node assets/brand/src/render.mjs directions   directions/sheet-light.png and sheet-dark.png
// An asset tool only: no package build runs it (D-027).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const dir = fileURLToPath(new URL("../", import.meta.url));

// Use playwright if it is installed, else the playwright-core that packages/ui already has.
function loadChromium() {
  try {
    return require("playwright").chromium;
  } catch {
    return createRequire(`${dir}../../packages/ui/package.json`)("playwright-core").chromium;
  }
}

// [output, source svg, width, height]
const jobs = [
  ["favicon-16.png", "src/favicon-tile.svg", 16, 16],
  ["favicon-32.png", "src/favicon-tile.svg", 32, 32],
  ["apple-touch-icon.png", "src/touch-icon.svg", 180, 180],
  ["favicon-512.png", "app-icon.svg", 512, 512],
  ["social-preview.png", "src/social-preview.svg", 1280, 640],
];

async function renderBrand(page) {
  for (const [out, src, w, h] of jobs) {
    const svg = readFileSync(dir + src, "utf8");
    await page.setViewportSize({ width: w, height: h });
    await page.setContent(
      `<body style="margin:0;background:transparent"><img style="display:block" width="${w}" height="${h}" src="data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}"></body>`,
    );
    await page.screenshot({ path: dir + out, omitBackground: true });
    console.log(`wrote ${out}`);
  }
}

// The sheet renders at 1x, so the 16 and 32 px cells show their real pixels.
async function renderDirections(page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(pathToFileURL(`${dir}directions/sheet.html`).href);
    await page.evaluate(() => document.fonts.ready);
    const out = `directions/sheet-${scheme}.png`;
    await page.screenshot({ path: dir + out, fullPage: true });
    console.log(`wrote ${out}`);
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { chrome: { type: "string" } },
});
const browser = await loadChromium().launch({ executablePath: values.chrome });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  if (positionals[0] === "directions") await renderDirections(page);
  else await renderBrand(page);
} finally {
  await browser.close();
}
