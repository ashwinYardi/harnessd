// The Studio tokens (D-075) live in index.css, dark values on :root and .dark, light values
// on :root:not(.dark). These tests read index.css and keep the pairs the design names at
// WCAG AA in both themes (D-025): lamp-ink on lamp, white on cue-fill, gel-ink on every role
// gel, and fg, fg-2 and fg-3 on surface. The accent is the lamp (D-029): one --lamp line per
// theme, and the ink on it is --lamp-ink.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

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

test("the current page hairline keeps 3:1 against the rail and raised fill in both themes", () => {
  for (const { name, decls } of THEMES) {
    const indicator = luminance(...oklch(decls, "rail-current-line"));
    for (const surface of ["rail", "rail-raised"]) {
      const ratio = contrast(indicator, luminance(...oklch(decls, surface)));
      assert.ok(ratio >= 3, `${name} ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
});
