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
  /**
   * The choices the owner may pick from, when the escalation carries any (MET-315). The
   * grill's escalation gains them through the reply contract's optional `options` key; a
   * reply without them stays valid. Review and triage escalations always carry some.
   */
  options?: string[];
  /** The choice the coordinator would pick, when the escalation names one (MET-315). */
  recommendation?: string;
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

/**
 * Where a question in the Coordinator chat came from (MET-315). A grill escalation, a
 * review-decision escalate (D-062) and a triage d011 (D-068) each ask the owner one.
 */
export type QuestionSource = "grill" | "review" | "triage" | "plan";

/**
 * A D-011 escalation as a thread item (MET-315, D-074). The loop appends it when the
 * escalation moves its issues to Needs input, so the chat shows the question card.
 */
export interface CoordinatorQuestionItem {
  seq: number;
  v: 1;
  id: string;
  /** ISO time the loop escalated. */
  at: string;
  type: "question";
  /** The parent issue the escalation comments on. */
  issueKey: string;
  issueId: string;
  trigger: EscalationTrigger;
  question: string;
  /** The choices the card shows as buttons, when the escalation carries any. */
  options?: string[];
  /** The choice the coordinator would pick, when the escalation names one. */
  recommendation?: string;
  source: QuestionSource;
  /** The issue ids the escalation moved to Needs input; the answer moves them back. */
  movedIssueIds: string[];
}

/**
 * The owner's reply to a question, as a thread item (MET-315, D-074). The chat route appends
 * it after its three board writes; the loop appends one with `resolvedOutside` when the
 * issue left Needs input with no chat answer, so the Linear path keeps working.
 */
export interface CoordinatorAnswerItem {
  seq: number;
  v: 1;
  id: string;
  at: string;
  type: "answer";
  /** The question item's id. */
  questionId: string;
  /** The free text when the owner typed it; the chosen option's line otherwise. */
  answer: string;
  /** The picked option, when the owner answered with a button. */
  option?: string;
  /** The Linear comment the answer posted, as the issue's url with the comment anchor. */
  commentUrl?: string;
  /** True when the owner answered in Linear instead of the chat. */
  resolvedOutside?: boolean;
}

/** A saved owner answer whose remaining Ready moves can be retried. */
export interface CoordinatorAnswerProgressItem {
  seq: number;
  v: 1;
  id: string;
  at: string;
  type: "answer_progress";
  questionId: string;
  answer: string;
  option?: string;
  commentUrl: string;
  idempotencyKey: string;
  movedIssueIds: string[];
}

/** A question or answer item of the coordinator thread. */
export type CoordinatorQuestionThreadItem =
  | CoordinatorQuestionItem
  | CoordinatorAnswerItem
  | CoordinatorAnswerProgressItem;

/** Why a notice item was posted (D-095). A merge posts no notice item. */
export type CoordinatorNoticeKind = "needs_input" | "needs_human" | "notice";

/** Where a notice item came from: a loop stop, or the idle watchdog. */
export type CoordinatorNoticeSource = "loop" | "idle";

/**
 * One stop as a thread item (D-095). The coordinator chat is the primary sink for every
 * needs-input and needs-a-human stop, so the owner sees it with or without Slack. The item
 * is additive: an old thread.jsonl with no notice items still loads.
 */
export interface CoordinatorNoticeItem {
  seq: number;
  v: 1;
  id: string;
  /** ISO time the notice was posted. */
  at: string;
  type: "notice";
  /** The parent issue the notice belongs to. */
  issueKey: string;
  issueId: string;
  /** The sub-issue the stop is about, when it differs from the parent. */
  partKey?: string;
  kind: CoordinatorNoticeKind;
  /** Why it stopped: "QA failed 2 times", a D-011 trigger, "intake paused", … */
  reason: string;
  /** The PR urls the stop links. */
  prLinks: string[];
  /** The PR head sha the stop is about, when it has one (D-095). Optional for old items. */
  headSha?: string;
  /** The fixed next line for the owner. */
  nextStep: string;
  /** What the coordinator did itself, when a resolver settled the stop (D-068, D-095). */
  resolved?: { action: string };
  /** `loop` for a loop stop; `idle` for the idle watchdog. */
  source?: CoordinatorNoticeSource;
}

/** How the coordinator's live work reads in one line (MET-315). */
export type CoordinatorStateKind = "idle" | "polling" | "working" | "chatting" | "waiting";

/** What a `working` coordinator is doing, with the issue it runs on. */
export type CoordinatorWorkingKind = "grilling" | "planning" | "deciding a review" | "triaging";

/** One state line: the winner, or the runner-up a `waiting` state keeps as `also`. */
export interface CoordinatorStateLine {
  state: Exclude<CoordinatorStateKind, "waiting">;
  kind?: CoordinatorWorkingKind;
  issueKey?: string;
}

/**
 * The coordinator's live state (MET-315): served from GET /api/coordinator/state and
 * published as the ephemeral `coordinator.state` event on each change. The winner order is
 * waiting, working, chatting, polling, idle. Under `waiting`, another state that also holds
 * goes into `also`, shown as a second line.
 */
export interface CoordinatorStateView {
  state: CoordinatorStateKind;
  kind?: CoordinatorWorkingKind;
  issueKey?: string;
  also?: CoordinatorStateLine;
  /** How many question cards are open. Zero unless the state is `waiting`. */
  openCount: number;
  /** The first open question's id, when the state is `waiting`. */
  firstQuestionId?: string;
}
