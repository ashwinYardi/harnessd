// The compact Harness card's pure rules (MET-1093): its one main action and its state
// word. The grid card, its tests and the detail pane all read the same answers.
import type { Check, HarnessCard, SetupHarnessId } from "@harnessd/shared";
import { resetClock } from "../../lib/limits.ts";
import { harnessSummary } from "../../lib/setup.ts";

/** Harnesses with no app install: their card copies the installer command instead (D-026, D-037). */
export const MANUAL_INSTALL: ReadonlySet<SetupHarnessId> = new Set(["opencode", "antigravity"]);

export type HarnessPrimary = "install" | "copy-installer" | "signin" | "update" | "recheck";

/** The card's one main action: what helps most right now. */
export function harnessPrimary(card: HarnessCard): HarnessPrimary {
  const s = harnessSummary(card.id, card.checks);
  if (!s.found) return MANUAL_INSTALL.has(card.id) ? "copy-installer" : "install";
  // OpenCode signs in per provider, so its card's action is a Recheck (MET-93).
  if (!s.signedIn && card.id !== "opencode") return "signin";
  if (s.warning) return "update";
  return "recheck";
}

/** The card's state word, tone and whether a hold is in force. */
export function harnessStatus(
  card: HarnessCard,
  hold: { until: string } | undefined,
  now: Date,
): { word: string; state: Check["state"]; limited: boolean } {
  const s = harnessSummary(card.id, card.checks);
  // Red only for a harness an agent uses: an unused one blocks nothing, so it shows amber.
  const tone = !card.required && (s.state === "fail" || s.state === "missing") ? "warn" : s.state;
  if (!s.found) return { word: "Not found", state: tone, limited: false };
  if (!s.signedIn) return { word: "Not signed in", state: tone, limited: false };
  if (s.worktreeWrite) return { word: "Cannot write worktrees", state: tone, limited: false };
  if (s.warning) return { word: "Known bad version", state: tone, limited: false };
  if (hold !== undefined) {
    return { word: `Limited until ${resetClock(hold.until, now)}`, state: "warn", limited: true };
  }
  return { word: "Ready", state: "ok", limited: false };
}
