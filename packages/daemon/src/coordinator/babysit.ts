// Babysit: take each approved PR to merge-ready (fast loop F3, D-069). The merge gate calls
// `babysitStep` for each approved PR it reads. The order is fixed: merge conflicts first,
// then open review threads, then CI. Each step names one action; the gate runs it.
//
// The step never passes a PR. A rerun only gives a known-flaky check a second run; the gate
// still needs CI green, both approvals at the head and no protected path (D-013).

import type { PullRequestCheck, PullRequestStatus, ReviewThread } from "../github/client.ts";
import type { CiRerun } from "./state.ts";

/** What the gate does next for one approved PR. */
export type BabysitAction =
  /** Send the builder a fix with these lines (a gate send-back, D-014). */
  | {
      kind: "fix";
      why: "conflict" | "behind" | "threads" | "ci";
      failing: string[];
      threads?: string[];
    }
  /** The branch is behind its base and GitHub can update it. */
  | { kind: "update_branch" }
  /** Every failing check is known-flaky: rerun its failed jobs once at this head. */
  | { kind: "rerun"; runIds: string[]; checks: string[] }
  /** Nothing to babysit: the gate's own rules decide (wait, or merge). */
  | { kind: "ready" };

export interface BabysitInput {
  status: PullRequestStatus;
  /** The PR's open review threads: not resolved and not outdated. */
  threads: readonly ReviewThread[];
  /** Thread ids this PR already sent back; they do not block again. */
  sentThreads: readonly string[];
  /** Check names that failed and then passed on a rerun before, with when it was seen. */
  flakyChecks: Readonly<Record<string, string>>;
  /** The rerun harnessd already made for this PR, if any. */
  rerun?: CiRerun;
  /** True when the GitHub client can update a branch. */
  canUpdateBranch: boolean;
  /** The head at which GitHub refused `gh pr update-branch`; that head goes to the builder. */
  updateRefusedAt?: string;
  /** True when the GitHub client can rerun failed jobs. */
  canRerun: boolean;
}

/** Babysit fixes one part may get, across heads; then the parent goes to Needs input. */
export const BABYSIT_MAX_FIXES = 3;

export const BEHIND_LINE =
  "The PR branch is behind its base and GitHub refused to update it: merge the base into the branch and push.";

export const CONFLICT_LINE =
  "The PR conflicts with its base branch: merge or rebase the base into the branch and push.";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The GitHub Actions run id in a check's details url, if it has one. */
export function runIdOf(url: string | undefined): string | undefined {
  return url === undefined ? undefined : /\/actions\/runs\/(\d+)/.exec(url)?.[1];
}

export function describeCheck(c: PullRequestCheck): string {
  return `CI: \`${c.name}\` ${c.detail.toLowerCase()}${c.url ? ` (${c.url})` : ""}`;
}

/**
 * The one babysit action for an approved PR (D-069), in order:
 * 1. a conflict goes to the builder; a branch only behind its base is updated when GitHub can,
 *    and once GitHub refused the update at this head, the builder merges the base itself;
 * 2. an open review thread not sent back before goes to the builder;
 * 3. a CI failure goes through triage: when every failing check is known-flaky, has an Actions
 *    run that was never rerun, and was not rerun at this head yet, it gets one rerun; any other
 *    failure is code.
 */
export function babysitStep(input: BabysitInput): BabysitAction {
  const { status } = input;
  if (status.mergeable === "CONFLICTING") {
    return { kind: "fix", why: "conflict", failing: [CONFLICT_LINE] };
  }
  if (status.mergeState === "BEHIND") {
    if (input.updateRefusedAt === status.headRefOid) {
      return { kind: "fix", why: "behind", failing: [BEHIND_LINE] };
    }
    if (input.canUpdateBranch) return { kind: "update_branch" };
  }

  const sent = new Set(input.sentThreads);
  const open = input.threads.filter((t) => !sent.has(t.id));
  if (open.length > 0) {
    return {
      kind: "fix",
      why: "threads",
      failing: open.map(
        (t) =>
          `Review thread on ${t.path}${t.line === undefined ? "" : `:${t.line}`}: ${oneLine(t.body)}`,
      ),
      threads: open.map((t) => t.id),
    };
  }

  const failing = status.checks.filter((c) => c.state === "fail");
  if (failing.length === 0) return { kind: "ready" };
  const rerunHere = input.rerun?.head === status.headRefOid ? input.rerun.checks : [];
  // One rerun per Actions run: a run tried before, even refused, is never rerun again.
  const triedRuns = input.rerun?.runIds ?? [];
  const rerunnable = failing.every((c) => {
    const runId = runIdOf(c.url);
    return (
      input.flakyChecks[c.name] !== undefined &&
      runId !== undefined &&
      !triedRuns.includes(runId) &&
      !rerunHere.includes(c.name)
    );
  });
  if (input.canRerun && rerunnable) {
    const runIds = [...new Set(failing.map((c) => runIdOf(c.url) as string))];
    return { kind: "rerun", runIds, checks: failing.map((c) => c.name) };
  }
  return { kind: "fix", why: "ci", failing: failing.map(describeCheck) };
}
