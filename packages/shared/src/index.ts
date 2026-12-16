/** Version of the harnessd packages, kept in step across the monorepo. */
export const VERSION = "0.0.0";

/** Harness CLIs harnessd can drive (D-002). v0.1 ships Claude Code; the rest follow. */
export const HARNESSES = [
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "cursor",
  "grok",
] as const;

export type HarnessId = (typeof HARNESSES)[number];

export function isHarnessId(value: string): value is HarnessId {
  return (HARNESSES as readonly string[]).includes(value);
}

/** The levels `claude --effort <level>` takes, from the CLI help of Claude Code 2.1.329 (MET-343). */
export const CLAUDE_CODE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * The full Claude Code model ids the model menu lists after the `--help` aliases (MET-1040).
 * Checked 2026-12-14 on Claude Code 2.1.346: the CLI has no command that lists models, ships
 * no settings schema with a model list, and its docs need an HTTP fetch (D-002). So this
 * list is the documented fallback. A newer id still works as a typed custom model id.
 */
export const CLAUDE_CODE_KNOWN_MODELS = [
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
] as const;

/**
 * The levels `grok --reasoning-effort <level>` takes, from the CLI help/docs of Grok Build
 * 1.0.112 (MET-1089). The CLI accepts these canonical tiers; a model accepts the ones its
 * menu advertises.
 */
export const GROK_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The model ids `grok models` lists by default on Grok Build 1.0.112 (MET-1089), as the
 * documented fallback in the shape of CLAUDE_CODE_KNOWN_MODELS. The live route uses the CLI
 * listing when it is available, and a typed custom model id still works.
 */
export const GROK_KNOWN_MODELS = ["grok-4.6", "grok-4.5"] as const;

/**
 * The levels `codex -c model_reasoning_effort=<level>` takes on Codex 0.171.0 (MET-343). A
 * model's own list from `model/list` wins over this one in a menu.
 */
export const CODEX_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

/**
 * Each harness's effort list (glossary "Effort list"). A harness that is not here has no
 * separate effort; OpenCode picks it with the model's `#variant` suffix (D-036).
 */
export const HARNESS_EFFORTS: Readonly<Partial<Record<HarnessId, readonly string[]>>> = {
  "claude-code": CLAUDE_CODE_EFFORTS,
  codex: CODEX_EFFORTS,
  antigravity: ["none", "low", "medium", "high", "xhigh", "max"],
  grok: GROK_EFFORTS,
};

/** The effort levels a harness takes; empty when it has no separate effort. */
export function effortsOf(harness: HarnessId): readonly string[] {
  return HARNESS_EFFORTS[harness] ?? [];
}

export * from "./adapter.ts";
export * from "./api.ts";
export { CHARACTERS, pickCharacter } from "./characters.ts";
export * from "./config.ts";
export * from "./coordinator.ts";
export * from "./docs.ts";
export * from "./events.ts";
export * from "./limits.ts";
export * from "./linear.ts";
export * from "./protocol.ts";
export * from "./record.ts";
export * from "./roles.ts";
export * from "./secrets.ts";
export * from "./team.ts";
export * from "./ui.ts";
export * from "./workflow.ts";
