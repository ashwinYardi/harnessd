// The words for a harness usage limit (MET-70) and the weighted token budget (D-043).
// The loop log, the daily summary and the app use these, so the text matches everywhere.
import type { HarnessId } from "./index.ts";
import type { TokenSum } from "./ui.ts";

/** Tokens one run or parent used by kind, weighted for the budget (D-043). */
export function weightedTokens(sum: TokenSum, weight: number): number {
  return sum.input + sum.output + Math.round(sum.cached * weight);
}

const HARNESS_NAMES: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  cursor: "Cursor",
  grok: "Grok",
};

/** The display name of a harness, such as "Claude Code". */
export function harnessName(id: HarnessId): string {
  return HARNESS_NAMES[id];
}

/** HH:MM in the local time of the process that formats it. */
function localClock(time: Date | string): string {
  const at = typeof time === "string" ? new Date(time) : time;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** "Claude Code limited until 18:37", with " (backoff)" when the harness gave no reset time. */
export function limitHoldLine(id: HarnessId, until: Date | string, backoff = false): string {
  return `${harnessName(id)} limited until ${localClock(until)}${backoff ? " (backoff)" : ""}`;
}

/** "Claude Code available again". */
export function limitAvailableLine(id: HarnessId): string {
  return `${harnessName(id)} available again`;
}

/** "Codex limit has room again, hold ended": a limit read ended the hold early (MET-353). */
export function limitRoomLine(id: HarnessId): string {
  return `${harnessName(id)} limit has room again, hold ended`;
}

/** A limit window's length from its minutes: "5 h", "7 d", "45 min" (MET-353). */
export function windowLength(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440} d`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} h`;
  return `${minutes} min`;
}

/** The token budget sizes a save can set (D-043). */
export const TOKEN_BUDGET_SIZES = ["S", "M"] as const;

/**
 * Checks a token budget save body (D-089): at least one of S and M, each a positive integer.
 * Returns errors keyed by size, empty when valid.
 */
export function validateTokenBudget(body: { S?: unknown; M?: unknown }): Record<string, string> {
  const errors: Record<string, string> = {};
  let given = 0;
  for (const size of TOKEN_BUDGET_SIZES) {
    const value = body[size];
    if (value === undefined) continue;
    given++;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      errors[size] = `${size} must be a positive whole number of tokens.`;
    }
  }
  if (given === 0) errors.token_budget = "Send S, M or both.";
  return errors;
}
