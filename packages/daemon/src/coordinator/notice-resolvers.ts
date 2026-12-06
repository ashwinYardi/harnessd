// Deterministic coordinator resolvers (D-068, D-059, D-095). They run before a notice reaches
// the owner: when a known stop has a safe answer in code, the coordinator acts read-only (it
// only re-queues, moves issues and comments through the task source) and posts what it did.
// No model run happens per notice. See docs/LOOP.md "Notices".
import type { HarnessId } from "@harnessd/shared";
import { HARNESS_ORDER } from "./limits.ts";
import type { Notice } from "./notifier.ts";
import type { LoopState } from "./state.ts";

/** The known stops a resolver may settle. */
export type NoticeResolverKind = "review_turn_cap" | "merged_before_qa" | "qa_nothing_to_check";

/** The bound that keeps an auto-resolution from repeating on the same head (D-095). */
export interface AutoResolved {
  head: string;
  kind: NoticeResolverKind;
}

export interface TurnCapResolution {
  /** The next reviewer harness in the D-048 order. */
  harness: HarnessId;
  /** What the coordinator did, for the chat item's `resolved.action`. */
  action: string;
}

/**
 * Resolver 1 (D-052, D-094, D-095): a review not judged twice where any reason is a turn cap
 * is re-queued once per part and PR head on the next reviewer harness, at the doubled cap.
 * A second not-judged run on the same head then goes to Needs input as D-052 says.
 */
export function resolveReviewTurnCap(input: {
  state: { triage?: LoopState["triage"]; harnessSwitch?: LoopState["harnessSwitch"] };
  partId: string;
  partKey: string;
  head: string;
  reasons: readonly string[];
  /** The current reviewer harness, when known. */
  currentHarness?: HarnessId;
  /** Default HARNESS_ORDER.reviewer. */
  order?: readonly HarnessId[];
  now: Date;
}): TurnCapResolution | undefined {
  const turnCap = input.reasons.some((reason) => /turn cap/i.test(reason));
  if (!turnCap) return undefined;
  const order = input.order ?? HARNESS_ORDER.reviewer;
  if (order.length === 0) return undefined;
  input.state.triage ??= {};
  input.state.triage.autoResolved ??= {};
  const autoResolved = input.state.triage.autoResolved;
  const previous = autoResolved[input.partId];
  if (previous?.head === input.head && previous.kind === "review_turn_cap") return undefined;
  const current = input.currentHarness ?? order[0];
  const at = order.indexOf(current as HarnessId);
  const harness = order[at === -1 ? 0 : (at + 1) % order.length] as HarnessId;
  autoResolved[input.partId] = { head: input.head, kind: "review_turn_cap" };
  input.state.harnessSwitch ??= {};
  input.state.harnessSwitch[input.partId] = {
    from: current as HarnessId,
    reason: "review not judged on a turn cap",
    at: input.now.toISOString(),
  };
  return {
    harness,
    action: `review not judged on a turn cap, coordinator re-queued it on ${harness}`,
  };
}

/** True when this part and head already had a resolver 1 re-queue (survives a restart). */
export function autoResolvedTurnCap(
  state: { triage?: LoopState["triage"] },
  partId: string,
  head: string,
): boolean {
  const entry = state.triage?.autoResolved?.[partId];
  return entry?.head === head && entry.kind === "review_turn_cap";
}

/** Forgets a part's auto-resolution bound: a new head, a judged verdict, Done or a Ready move. */
export function clearAutoResolved(state: { triage?: LoopState["triage"] }, partId: string): void {
  const records = state.triage?.autoResolved;
  if (records === undefined || records[partId] === undefined) return;
  delete records[partId];
  if (Object.keys(records).length === 0 && state.triage !== undefined) {
    delete state.triage.autoResolved;
  }
}

/** The resolved notice a merged-before-QA parent posts (resolver 2). */
export function mergedBeforeQaNotice(input: {
  parent: { id: string; key: string; url?: string };
  qaKey: string;
  closed?: boolean;
}): Notice {
  const what =
    input.closed === false ? "every part merged before QA" : "every part merged before QA";
  return {
    kind: "notice",
    issue: {
      key: input.parent.key,
      ...(input.parent.url === undefined ? {} : { url: input.parent.url }),
      id: input.parent.id,
    },
    prs: [],
    reason: "merged before QA",
    detail:
      input.closed === false
        ? `${input.parent.key}: ${what}.`
        : `${input.parent.key}: ${what}. Closed ${input.qaKey}, ${input.parent.key} is Done.`,
    resolved: {
      action:
        input.closed === false
          ? `Closed ${input.qaKey}; ${input.parent.key} stays open`
          : `Closed ${input.qaKey} and moved ${input.parent.key} to Done`,
    },
    nextStep: "No action needed; the coordinator closed the finished QA round.",
  };
}

/** The resolved notice a QA round with nothing to check posts (resolver 3). */
export function qaNothingToCheckNotice(input: {
  parent: { id: string; key: string; url?: string };
  qa: { id: string; key: string };
  why: string;
}): Notice {
  return {
    kind: "notice",
    issue: {
      key: input.parent.key,
      ...(input.parent.url === undefined ? {} : { url: input.parent.url }),
      id: input.parent.id,
    },
    prs: [],
    reason: "QA round has nothing to check",
    detail: `${input.qa.key}: ${input.why}.`,
    resolved: { action: `Closed ${input.qa.key}; nothing was left for QA to check` },
    nextStep: "No action needed; the coordinator closed the empty QA round.",
  };
}
