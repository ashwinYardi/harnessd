// The reduced-motion check each view's DOM test runs (MET-1069). Under
// prefers-reduced-motion: reduce, index.css ends every animation and transition at once, so
// the end state shows in the first frame (motion.md). Each class in the view must take its
// duration and curve from the motion tokens, so the one rule covers it: no raw millisecond
// duration and no raw curve. Test-only: no view imports it.
import { readFileSync } from "node:fs";
import { expect } from "vitest";

/** index.css, read from the package root, as the test runner starts there. */
export const appCss = (): string => readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");

/** Asserts the reduced-motion rule and that every motion class under `root` uses tokens. */
export function expectReducedMotion(root: Element | null | undefined, minClasses = 5): void {
  const css = appCss();
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(block).toContain("animation-duration: 0.01ms !important");
  expect(block).toContain("animation-iteration-count: 1 !important");
  expect(block).toContain("transition-duration: 0.01ms !important");
  expect(block).toContain("transition-delay: 0s !important");
  expect(root).toBeTruthy();
  const classes = [...(root?.querySelectorAll<HTMLElement>("[class]") ?? [])].map(
    (el) => el.getAttribute("class") ?? "",
  );
  expect(classes.length).toBeGreaterThanOrEqual(minClasses);
  // A spin is only the busy spinner's, and only when motion is allowed (motion.md).
  for (const el of root?.querySelectorAll<HTMLElement>("[class*='animate-spin']") ?? []) {
    expect(el.getAttribute("data-slot")).toBe("spinner");
    expect(el.getAttribute("class")).toMatch(/(^|\s)motion-safe:animate-spin(\s|$)/);
  }
  for (const cls of classes) {
    // A raw duration, such as duration-200 or duration-[250ms], bypasses the tokens.
    expect(cls).not.toMatch(/(^|\s|:)duration-(\d|\[)/);
    // A raw curve, such as ease-in-out or ease-linear, bypasses --ease-out and its kin.
    expect(cls).not.toMatch(/(^|\s|:)ease-(in|out|in-out|linear)(\s|$)/);
    // No ambient loop: only the working ring loops, and it lives in the avatar. The busy
    // spinner (motion.md) turns only while its job runs, so it is checked on its own below.
    expect(cls).not.toMatch(/(^|\s|:)animate-(pulse|ping|bounce)(\s|$)/);
    // The press scale is not a transition, so the global rule does not stop it: each press
    // scale needs motion-safe, or a motion-reduce reset to scale-100 (motion.md Press row).
    for (const press of cls.split(/\s+/).filter((c) => /active.*:scale-/.test(c))) {
      if (press.startsWith("motion-reduce:")) continue;
      const reset = /(^|\s)motion-reduce:[^\s]*active[^\s]*:scale-100(\s|$)/.test(cls);
      expect(
        press.startsWith("motion-safe:") || reset,
        `${press} scales under reduced motion`,
      ).toBe(true);
    }
  }
}
