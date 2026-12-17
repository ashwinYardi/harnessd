// The Studio tokens (D-075) live in index.css, dark values on :root and .dark, light values
// on :root:not(.dark). These tests read index.css and keep the pairs the design names at
// WCAG AA in both themes (D-025): lamp-ink on lamp, white on cue-fill, gel-ink on every role
// gel, and fg, fg-2 and fg-3 on surface. The accent is the lamp (D-029): one --lamp line per
// theme, and the ink on it is --lamp-ink.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HARNESSES } from "@harnessd/shared";
import { harnessService, hexLuminance, logoFill, SERVICES, TILE_LUMINANCE } from "./services.ts";

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");

/** WCAG 2.1 relative luminance of an oklch color, clipped to sRGB. */
function luminance(l: number, c: number, h: number): number {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (v: number) => Math.min(1, Math.max(0, v));
  const r = clip(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_);
  const g = clip(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_);
  const bl = clip(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_);
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

const contrast = (fg: number, bg: number) => (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
const AA = 4.5;

/** One declarations block of index.css, by its selector, with whitespace flattened. */
function block(selector: string): string {
  const flat = css.replaceAll(/\s+/g, " ");
  const at = flat.indexOf(`${selector} {`);
  assert.ok(at >= 0, `index.css has a "${selector}" block`);
  const open = flat.indexOf("{", at);
  return flat.slice(open + 1, flat.indexOf("}", open));
}

/** The base block holds the theme-independent tokens: the role gels. */
const BASE = block(":root");

/** Dark values sit on :root and .dark; light values on :root:not(.dark). */
const THEMES: Array<{ name: string; decls: string }> = [
  { name: "dark", decls: block(":root, .dark") },
  { name: "light", decls: block(":root:not(.dark)") },
];

/** The oklch value of a token in one declarations block. */
function oklch(decls: string, name: string): [number, number, number] {
  const m = new RegExp(`--${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\);`).exec(decls);
  assert.ok(m, `--${name} is an oklch color`);
  return m.slice(1, 4).map(Number) as [number, number, number];
}

test("the accent is the lamp, and the focus ring reads the focus token", () => {
  assert.equal([...css.matchAll(/--lamp:/g)].length, 2, "the lamp is set once per theme");
  assert.match(css, /--brand: var\(--lamp\);/);
  assert.match(css, /--primary: var\(--lamp\);/);
  // The Studio focus token (tokens.md) drives every control's visible focus, through the
  // shadcn --ring name: tungsten in dark, blue ink in light.
  assert.match(css, /--ring: var\(--focus\);/);
  assert.equal([...css.matchAll(/--focus:/g)].length, 2, "the focus token is set once per theme");
  assert.equal([...css.matchAll(/--primary:/g)].length, 1, "no theme overrides --primary");
  assert.match(css, /--brand-foreground: var\(--lamp-ink\);/);
  assert.match(css, /--primary-foreground: var\(--lamp-ink\);/);
  // The destructive fill primitives set white text themselves (button.tsx, badge.tsx); the
  // --destructive-foreground alias is the cue TEXT colour, for words on cue grounds and tints.
  assert.match(css, /--destructive-foreground: var\(--cue-text\);/);
  // The dark ground is warm serge, never pure black, and no light-dark() values remain.
  assert.doesNotMatch(css, /#000\b/);
  assert.doesNotMatch(css, /light-dark\(/);
});

test("the focus ring keeps 3:1 on the ground in both themes (non-text contrast)", () => {
  for (const { name, decls } of THEMES) {
    const ground = luminance(...oklch(decls, "ground"));
    const ratio = contrast(luminance(...oklch(decls, "focus")), ground);
    assert.ok(ratio >= 3, `${name}: ${ratio.toFixed(2)}:1`);
  }
});

test("lamp-ink on the lamp meets WCAG AA (4.5:1) in both themes", () => {
  for (const { name, decls } of THEMES) {
    const lamp = luminance(...oklch(decls, "lamp"));
    const ink = luminance(...oklch(decls, "lamp-ink"));
    const ratio = contrast(ink, lamp);
    assert.ok(ratio >= AA, `${name}: ${ratio.toFixed(2)}:1`);
  }
});

test("white text on cue-fill meets WCAG AA (4.5:1) in both themes", () => {
  for (const { name, decls } of THEMES) {
    const ratio = 1.05 / (luminance(...oklch(decls, "cue-fill")) + 0.05);
    assert.ok(ratio >= AA, `${name}: ${ratio.toFixed(2)}:1`);
  }
});

test("gel-ink on every role gel meets WCAG AA (4.5:1)", () => {
  const ink = luminance(...oklch(BASE, "gel-ink"));
  for (const role of ["coordinator", "backend", "frontend", "reviewer", "qa"]) {
    const ratio = contrast(ink, luminance(...oklch(BASE, `gel-${role}`)));
    assert.ok(ratio >= AA, `${role}: ${ratio.toFixed(2)}:1`);
  }
});

test("fg, fg-2 and fg-3 on surface meet WCAG AA (4.5:1) in both themes", () => {
  for (const { name, decls } of THEMES) {
    const surface = luminance(...oklch(decls, "surface"));
    for (const fg of ["fg", "fg-2", "fg-3"]) {
      const ratio = contrast(luminance(...oklch(decls, fg)), surface);
      assert.ok(ratio >= AA, `${name} ${fg}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("the scrollbar thumb reads fg-3 (fg-2 on hover) and keeps 3:1 on surface in both themes", () => {
  assert.match(css, /--app-scrollbar-thumb: var\(--fg-3\);/);
  assert.match(css, /--app-scrollbar-thumb-hover: var\(--fg-2\);/);
  for (const { name, decls } of THEMES) {
    const surface = luminance(...oklch(decls, "surface"));
    for (const [fg, token] of [
      ["fg-3", "thumb"],
      ["fg-2", "hover"],
    ] as const) {
      const ratio = contrast(luminance(...oklch(decls, fg)), surface);
      assert.ok(ratio >= 3, `${name} ${token}: ${ratio.toFixed(2)}:1`);
    }
  }
});

/**
 * A token's oklch value in one theme, with var() aliases resolved (MET-375): the theme block
 * first, then the base :root block, so an alias such as --rail-raised: var(--raised) reads
 * the theme's own --raised.
 */
function resolve(decls: string, name: string, seen: string[] = []): [number, number, number] {
  assert.ok(!seen.includes(name), `--${name} does not alias itself: ${seen.join(" -> ")}`);
  for (const source of [decls, BASE]) {
    const alias = new RegExp(`--${name}: var\\(--([\\w-]+)\\);`).exec(source);
    if (alias?.[1]) return resolve(decls, alias[1], [...seen, name]);
    if (new RegExp(`--${name}: oklch\\(`).test(source)) return oklch(source, name);
  }
  assert.fail(`--${name} resolves to an oklch color`);
}

// The rail shares the ground (MET-375, D-082): the ground's hue and chroma one step darker,
// the normal fg, hover and raised tokens, and a 2 px --lamp bar on the active row. No
// rail-only text colour or current-row hairline token remains.
test("the rail takes the ground's hue and chroma, one step darker, in both themes", () => {
  for (const { name, decls } of THEMES) {
    const [rl, rc, rh] = oklch(decls, "rail");
    const [gl, gc, gh] = oklch(decls, "ground");
    assert.equal(rh, gh, `${name}: rail hue ${rh} is the ground hue ${gh}`);
    assert.equal(rc, gc, `${name}: rail chroma ${rc} is the ground chroma ${gc}`);
    assert.ok(rl < gl, `${name}: rail lightness ${rl} sits below the ground ${gl}`);
    for (const state of ["hover", "raised"]) {
      const [sl] = resolve(decls, state);
      assert.notEqual(sl, rl, `${name}: --${state} differs from the rail in lightness`);
    }
  }
});

test("the rail's own states alias the page tokens, and no rail-only text colour remains", () => {
  assert.match(css, /--rail-raised: var\(--raised\);/);
  assert.match(css, /--rail-hover: var\(--hover\);/);
  assert.match(css, /--rail-line: var\(--line\);/);
  assert.match(css, /--sidebar-muted-foreground: var\(--fg-2\);/);
  assert.match(css, /--color-sidebar-faint-foreground: var\(--fg-3\);/);
  assert.doesNotMatch(css, /--rail-(fg|current)/);
  for (const { name, decls } of THEMES) {
    for (const token of ["rail-raised", "rail-hover", "rail-line"]) {
      assert.doesNotMatch(
        decls,
        new RegExp(`--${token}:`),
        `${name} sets no --${token} of its own`,
      );
    }
  }
});

test("fg, fg-2 and fg-3 meet WCAG AA (4.5:1) on the rail, hover and raised in both themes", () => {
  for (const { name, decls } of THEMES) {
    for (const surface of ["rail", "rail-hover", "rail-raised"]) {
      const bg = luminance(...resolve(decls, surface));
      for (const fg of ["sidebar-foreground", "sidebar-muted-foreground", "fg-3"]) {
        const ratio = contrast(luminance(...resolve(decls, fg)), bg);
        assert.ok(ratio >= AA, `${name} ${fg} on ${surface}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
});

test("the active row's lamp bar keeps 3:1 against the rail and raised fill in both themes", () => {
  for (const { name, decls } of THEMES) {
    const bar = luminance(...resolve(decls, "lamp"));
    for (const surface of ["rail", "rail-raised"]) {
      const ratio = contrast(bar, luminance(...resolve(decls, surface)));
      assert.ok(ratio >= 3, `${name} ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
});

// D-111: a Harnesses logo tile is --raised, and its mark uses the brand hex when that hex
// has 3:1 against the tile in the theme, else --fg.
test("TILE_LUMINANCE matches --raised, and every harness logo fill keeps 3:1 on it", () => {
  const expected = { light: TILE_LUMINANCE.light, dark: TILE_LUMINANCE.dark };
  for (const { name, decls } of THEMES) {
    const raised = luminance(...oklch(decls, "raised"));
    const tile = expected[name as keyof typeof expected];
    assert.ok(
      Math.abs(raised - tile) <= 0.002,
      `${name}: --raised luminance ${raised.toFixed(4)} matches TILE_LUMINANCE ${tile}`,
    );
    for (const harness of HARNESSES) {
      const service = harnessService(harness);
      if (service === undefined) continue;
      const s = SERVICES[service];
      const fill =
        logoFill(s.hex, tile) === "brand" ? hexLuminance(s.hex) : luminance(...oklch(decls, "fg"));
      const ratio = contrast(fill, raised);
      assert.ok(ratio >= 3, `${name} ${harness}: ${ratio.toFixed(2)}:1`);
    }
  }
});
