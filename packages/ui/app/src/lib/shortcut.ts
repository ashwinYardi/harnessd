// Keyboard shortcuts, as plain checks on a key event, so they test without a DOM.
// The chord's key-to-view map comes from the routes table's go keys (MET-301).
import type { View } from "./route.ts";

interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Cmd+K on a Mac, Ctrl+K elsewhere. */
export function isPaletteShortcut(e: KeyLike): boolean {
  return e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

/**
 * The second key of a "G then X" sequence. `prev` is the key pressed just before, and
 * `chord` maps that second key to a view — the routes table's go keys, lowercased.
 */
export function goToView(
  e: KeyLike,
  prev: string | undefined,
  chord: Readonly<Record<string, View>>,
): View | undefined {
  if (prev !== "g" || e.metaKey || e.ctrlKey || e.altKey) return undefined;
  return chord[e.key.toLowerCase()];
}

/** True when the key goes into a text field, so single-key shortcuts stay out of the way. */
export function isTypingTarget(
  el: { tagName: string; isContentEditable: boolean } | null,
): boolean {
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

/** Ctrl+O on every platform, as in Claude Code: expand or fold every step of the chat (MET-380). */
export function isExpandAllShortcut(e: KeyLike): boolean {
  return e.key.toLowerCase() === "o" && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

/**
 * The keys that stop the running turn (MET-380): Esc, and Cmd or Ctrl plus period as the
 * alias. Esc stops only while a turn runs and nothing else owns it: `overlayOpen` is true
 * when a dialog, popover, menu or palette is open, or the event was already handled.
 */
export function isStopShortcut(
  e: KeyLike & { defaultPrevented?: boolean },
  state: { running: boolean; overlayOpen: boolean },
): boolean {
  if (!state.running) return false;
  if (e.key === "." && (e.metaKey || e.ctrlKey) && !e.altKey) return true;
  if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  return !state.overlayOpen && e.defaultPrevented !== true;
}
