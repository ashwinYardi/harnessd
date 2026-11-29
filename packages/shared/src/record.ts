// A named function expression, not a declaration, so the emitted .d.ts types the guard as a
// const instead of a second `function isRecord`. The source stays the one place a guard is
// declared (MET-284).
/** True for a plain object: not null, not an array. JSON parsed objects pass. */
export const isRecord = function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};
