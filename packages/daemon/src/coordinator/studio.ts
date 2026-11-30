import type {
  AgentRole,
  BoardIssue,
  HarnessId,
  HarnessLimit,
  StudioLane,
  StudioMerge,
  StudioSnapshot,
  StudioStop,
} from "@harnessd/shared";
import type { StudioMetrics } from "./metrics.ts";
import { isCanceledState } from "./split.ts";
import type { LoopState } from "./state.ts";
import { waiting } from "./triage.ts";

export interface StudioRun {
  issueId?: string;
  issueKey: string;
  role: AgentRole;
  agent: string;
  startedAt: string;
}

export interface StudioSignals {
  state: LoopState;
  issues: BoardIssue[];
  metrics: StudioMetrics;
  runs: StudioRun[];
  /** PR heads observed by the loop's GitHub reads, by part id. */
  heads: Record<string, string>;
  now: Date;
  coordinator?: string;
  limits?: readonly HarnessLimit[];
  /** Which harness would dispatch if usage holds were lifted. */
  heldHarness?: (id: string, stop: StudioStop) => HarnessId | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const STUDIO_MERGE_KEEP_MS = 2 * DAY_MS;

export function deriveStudio(input: StudioSignals): StudioSnapshot {
  const { state, issues, metrics, runs, heads, now } = input;
  const board = new Map(issues.map((issue) => [issue.id, issue]));
  const recent = (metrics.merges ?? []).filter(
    (merge) => Date.parse(merge.mergedAt) >= now.getTime() - STUDIO_MERGE_KEEP_MS,
  );
  const lanes: StudioLane[] = [];

  for (const parent of issues) {
    if (parent.parentKey !== undefined || isCanceledState(parent.state)) continue;
    const status = parent.state.toLowerCase();
    const ticket = metrics.tickets[parent.id];
    const split = state.splits?.[parent.id];
    const planRun = runs.find((run) => run.role === "coordinator" && run.issueKey === parent.key);
    const admittedAt = split?.at ?? ticket?.pickedAt ?? planRun?.startedAt;
    if (admittedAt === undefined) continue;

    const partId = split?.parts.find(
      (id) =>
        board.get(id)?.state.toLowerCase() !== "done" &&
        !recent.some((merge) => merge.parentId === parent.id && merge.partId === id) &&
        !state.merges.some((entry) =>
          entry.prs.some((pr) => pr.partId === id && pr.mergedAt !== undefined),
        ),
    );
    const part = partId === undefined ? undefined : board.get(partId);
    const partRun = partId === undefined ? undefined : runs.find((run) => run.issueId === partId);
    const qaRun = split === undefined ? undefined : runs.find((run) => run.issueId === split.qa);
    const pending = state.merges.flatMap(({ prs }) => prs).find((pr) => pr.partId === partId);
    const head = partId === undefined ? undefined : (heads[partId] ?? pending?.sha);
    const reviewer = partId === undefined ? undefined : state.reviewerHeads?.[partId];
    const needsInput = status === "needs input";
    const blocked =
      parent.blocked !== undefined ||
      part?.blocked !== undefined ||
      status === "blocked" ||
      part?.state.toLowerCase() === "blocked" ||
      pending?.needsHuman !== undefined;

    let stop: StudioStop;
    let agent: string | undefined;
    if (status === "done") {
      if (
        partId !== undefined ||
        (ticket?.stops?.merged === undefined &&
          (split === undefined || !recent.some((merge) => merge.parentId === parent.id)))
      )
        continue;
      stop = "merged";
    } else if (split === undefined) {
      if (planRun === undefined && ticket?.stops?.plan === undefined) continue;
      // A split parent whose terminal state was already observed may still be on a stale board.
      if (ticket?.doneAt !== undefined || ticket?.canceledAt !== undefined) continue;
      stop = "plan";
      agent = planRun?.agent;
    } else {
      const inReview = part?.state.toLowerCase() === "in review";
      const shipped =
        partId !== undefined && (state.shipped?.[partId] !== undefined || head !== undefined);
      if (partRun && partRun.role !== "reviewer") {
        stop = "build";
        agent = partRun.agent;
      } else if (
        qaRun ||
        (inReview &&
          shipped &&
          head !== undefined &&
          reviewer?.sha === head &&
          reviewer.verdict === "approved")
      ) {
        // The QA stop also covers the approved head waiting at the merge gate.
        stop = "qa";
        agent = qaRun?.agent;
      } else if (partRun?.role === "reviewer" || (inReview && shipped)) {
        stop = "review";
        agent = partRun?.agent;
      } else if (partId === undefined) {
        stop = "qa";
      } else {
        stop = "build";
      }
    }

    const target = stop === "plan" ? parent.id : stop === "qa" ? split?.qa : partId;
    let hold: StudioLane["hold"];
    if (stop !== "merged" && agent === undefined && target !== undefined) {
      const backoff = [target, partId, parent.id]
        .flatMap((id) => (id === undefined ? [] : [state.triage?.backoff?.[id]]))
        .find((entry) => waiting(entry, now));
      if (backoff !== undefined) {
        hold = { kind: "backoff", until: backoff.until };
      } else if (pending === undefined) {
        const harness = input.heldHarness?.(target, stop);
        const limit = input.limits?.find((entry) => entry.harness === harness);
        if (limit !== undefined) {
          hold = { kind: "harness", ...(limit.backoff ? {} : { until: limit.until }) };
        }
      }
    }

    if (agent === undefined && (needsInput || blocked) && stop !== "merged") {
      agent = ticket?.lastAgent ?? input.coordinator;
    }
    lanes.push({
      key: parent.key,
      title: parent.title,
      stop,
      needsInput,
      blocked,
      admittedAt,
      stops: { ...ticket?.stops },
      ...(agent === undefined ? {} : { agent }),
      ...(hold === undefined ? {} : { hold }),
    });
  }

  return {
    lanes: lanes.sort(
      (a, b) => Date.parse(a.admittedAt) - Date.parse(b.admittedAt) || a.key.localeCompare(b.key),
    ),
    merges: recent
      .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))
      .map(
        ({ pr, key, title, mergedAt, author, roles }): StudioMerge => ({
          pr,
          key,
          title,
          mergedAt,
          author,
          roles,
        }),
      ),
    at: now.toISOString(),
  };
}
