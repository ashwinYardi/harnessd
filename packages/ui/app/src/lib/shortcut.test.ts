import assert from "node:assert/strict";
import { test } from "node:test";
import type { View } from "./route.ts";
import { goToView, isPaletteShortcut, isTypingTarget } from "./shortcut.ts";

/** The app's chord, as the routes table's go keys build it (MET-303). */
const CHORD: Record<string, View> = {
  s: "studio",
  c: "coordinator",
  b: "board",
  t: "team",
  l: "logs",
  ",": "settings",
};

const key = (
  k: string,
  mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {},
) => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

test("Cmd+K and Ctrl+K open the command palette", () => {
  assert.equal(isPaletteShortcut(key("k", { metaKey: true })), true);
  assert.equal(isPaletteShortcut(key("K", { ctrlKey: true })), true);
});

test("K alone, or with Shift or Alt, does not", () => {
  assert.equal(isPaletteShortcut(key("k")), false);
  assert.equal(isPaletteShortcut(key("k", { metaKey: true, shiftKey: true })), false);
  assert.equal(isPaletteShortcut(key("k", { ctrlKey: true, altKey: true })), false);
  assert.equal(isPaletteShortcut(key("j", { metaKey: true })), false);
});

test("G then S, C, B, T, L or comma goes to a view; other keys and stale sequences do not", () => {
  const plain = (k: string) => key(k);
  assert.equal(goToView(plain("c"), "g", CHORD), "coordinator");
  assert.equal(goToView(plain("b"), "g", CHORD), "board");
  assert.equal(goToView(plain("t"), "g", CHORD), "team");
  assert.equal(goToView(plain("l"), "g", CHORD), "logs");
  assert.equal(goToView(plain("s"), "g", CHORD), "studio");
  assert.equal(goToView(plain(","), "g", CHORD), "settings");
  assert.equal(goToView(plain("x"), "g", CHORD), undefined);
  assert.equal(goToView(plain("b"), undefined, CHORD), undefined);
  assert.equal(goToView(key("b", { metaKey: true }), "g", CHORD), undefined);
});

test("typing in a field never starts a shortcut", () => {
  assert.equal(isTypingTarget({ tagName: "INPUT", isContentEditable: false }), true);
  assert.equal(isTypingTarget({ tagName: "TEXTAREA", isContentEditable: false }), true);
  assert.equal(isTypingTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: "BUTTON", isContentEditable: false }), false);
  assert.equal(isTypingTarget(null), false);
});
