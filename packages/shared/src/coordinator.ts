// Grill contract between the coordinator and the rest of harnessd. See docs/COORDINATOR.md.

/** The only reasons the coordinator may ask the human (D-011). */
export const ESCALATION_TRIGGERS = [
  "irreversible",
  "money",
  "secret_or_account",
  "public_api_data_model_or_protected_path",
  "taste_no_precedent",
] as const;

export type EscalationTrigger = (typeof ESCALATION_TRIGGERS)[number];

/** D-011 wording of each trigger, used in prompts and comments. */
export const ESCALATION_TRIGGER_LABELS: Record<EscalationTrigger, string> = {
  irreversible: "irreversible or costly to undo",
  money: "needs money",
  secret_or_account: "needs a secret or an account",
  public_api_data_model_or_protected_path:
    "changes a public API, the data model or a protected path",
  taste_no_precedent: "a product or taste call with no precedent in the spec",
};

export function isEscalationTrigger(value: string): value is EscalationTrigger {
  return (ESCALATION_TRIGGERS as readonly string[]).includes(value);
}

import type { TokenUsage } from "./adapter.ts";

/** One question the coordinator settled itself, and why. */
export interface Call {
  question: string;
  answer: string;
  /** Where the answer comes from: spec section, decision record, code path or vault note. */
  basis: string;
}

/** A question only the human can answer. */
export interface Escalation {
  trigger: EscalationTrigger;
  question: string;
  why: string;
}

/** A new domain term the grill found. It goes to the workspace glossary, never GLOSSARY.md. */
export interface GlossaryTerm {
  term: string;
  /** One or two sentences: what the term is. */
  definition: string;
  /** Words to avoid for the same concept. */
  avoid: string[];
}

/** A call that sets new precedent. It becomes a draft decision record for a docs PR (D-017). */
export interface Precedent {
  title: string;
  decision: string;
  why: string;
}

/** `limited`: the harness hit a usage limit; nothing was written and the issue stays (MET-70). */
export type GrillOutcome = "proceed" | "needs_input" | "error" | "limited";

export interface GrillResult {
  calls: Call[];
  escalation: Escalation | null;
  outcome: GrillOutcome;
  /** New terms, written to the workspace glossary. Set when the grill ran. */
  terms?: GlossaryTerm[];
  /** Calls that set new precedent, written as draft decision records. Set when the grill ran. */
  precedents?: Precedent[];
  /**
   * A Done-when list that fits the plan rules, when the filed one cannot pass them (D-063).
   * The loop saves it on the parent before planning; it is not a D-011 trigger.
   */
  normalizedDoneWhen?: string[];
  /** Why the optional normalization was discarded while accepting the grill reply. */
  normalizedDoneWhenError?: string;
  /** The rejected proposal, kept so the escalation comment can show it (MET-253). */
  normalizedDoneWhenProposal?: string[];
  /** Short reason when the outcome is `error` or `limited`. */
  error?: string;
  /**
   * Why a harness failure moves the next grill or plan run to the next harness (D-048).
   * Unset for an unusable reply: that retries on the same harness.
   */
  switchReason?: string;
  /** Tokens the grill run used, when it ran (D-040). */
  tokens?: TokenUsage;
  /** Turns the grill runs took, when the harness reports them. */
  turns?: number;
  /** True when every grill reply had unknown usage, so `tokens` counts nothing (MET-188). */
  usageUnknown?: true;
}

/** A decision note as written to the vault (same shape as the memory vault's notes). */
export interface DecisionNote {
  /** Issue key, e.g. "MET-12". */
  issue: string;
  title: string;
  question: string;
  decision: string;
  basis: string;
}
