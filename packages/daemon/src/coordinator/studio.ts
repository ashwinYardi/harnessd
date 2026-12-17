import {
  type BoardIssue,
  type HarnessId,
  type HarnessLimit,
  kindOf,
  type RoleMap,
  type RoleName,
  type StudioFinished,
  type StudioLane,
  type StudioMerge,
  type StudioSnapshot,
  type StudioStop,
  type StudioWait,
} from "@harnessd/shared";
import type { StudioMetrics } from "./metrics.ts";
import type { ParentWait } from "./parent-slots.ts";
import { isCanceledState } from "./split.ts";
import { type LoopState, reviewPassed } from "./state.ts";
import { waiting } from "./triage.ts";

export interface StudioRun {
  issueId?: string;
  issueKey: string;
  role: RoleName;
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
  /** The merged roles, so a run asks its kind (D-101). */
  roles?: RoleMap;
  /** Why each split parent holds no slot now, by parent id (MET-1083). */
  parentWaits?: ReadonlyMap<string, ParentWait>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const STUDIO_MERGE_KEEP_MS = 2 * DAY_MS;
/** Recently finished shows at most this many parents (MET-1058). A code constant, no config. */
export const STUDIO_FINISHED_MAX = 5;

/**
 * True for an issue the loop runs as a part or QA of a parent (MET-1080). A split record that
 * lists it decides, and so does a Linear parent that the loop itself admitted: one with a
 * split record or a metrics ticket. A Linear parent the loop never admitted, such as an epic
 * that groups parents, does not make its sub-issues parts.
 */
function isPart(
  issue: Pick<BoardIssue, "id" | "parentKey">,
  board: ReadonlyMap<string, BoardIssue>,
  state: StudioSignals["state"],
  metrics: StudioMetrics,
): boolean {
  const splits = Object.values(state.splits ?? {});
  if (
    splits.some(
      (split) => split.self !== true && (split.parts.includes(issue.id) || split.qa === issue.id),
    )
  )
    return true;
  if (issue.parentKey === undefined) return false;
  const parentId = [...board.values()].find((row) => row.key === issue.parentKey)?.id;
  const ticketKeys = Object.entries(metrics.tickets);
  return (
    splits.some((split) => split.key === issue.parentKey) ||
    ticketKeys.some(([id, ticket]) => id === parentId || ticket.key === issue.parentKey)
  );
}

/**
 * The newest Done or canceled parents, newest first with the key as the tie-break. A part
 * never counts: its merge shows in Merged today. The title comes from the board row, then
 * from a stored merge of the parent, else it is the key.
 */
function finishedParents(
  board: ReadonlyMap<string, BoardIssue>,
  state: StudioSignals["state"],
  metrics: StudioMetrics,
): StudioFinished[] {
  const items: StudioFinished[] = [];
  for (const [id, ticket] of Object.entries(metrics.tickets)) {
    const row = board.get(id);
    if (row !== undefined && isPart(row, board, state, metrics)) continue;
    const { doneAt, canceledAt } = ticket;
    const canceled =
      canceledAt !== undefined &&
      (doneAt === undefined || Date.parse(canceledAt) >= Date.parse(doneAt));
    const at = canceled ? canceledAt : doneAt;
    if (at === undefined) continue;
    const key = row?.key ?? ticket.key ?? id;
    const title =
      row?.title ?? metrics.merges?.find((merge) => merge.parentId === id)?.title ?? key;
    items.push({ key, title, state: canceled ? "canceled" : "done", at });
  }
  return items
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key))
    .slice(0, STUDIO_FINISHED_MAX);
}

export function deriveStudio(input: StudioSignals): StudioSnapshot {
  const { state, issues, metrics, runs, heads, now, roles } = input;
  const board = new Map(issues.map((issue) => [issue.id, issue]));
  const recent = (metrics.merges ?? []).filter(
    (merge) => Date.parse(merge.mergedAt) >= now.getTime() - STUDIO_MERGE_KEEP_MS,
  );
  const lanes: StudioLane[] = [];

  for (const parent of issues) {
    if (isPart(parent, board, state, metrics) || isCanceledState(parent.state)) continue;
    const status = parent.state.toLowerCase();
    const ticket = metrics.tickets[parent.id];
    const split = state.splits?.[parent.id];
    const planRun = runs.find(
      (run) =>
        (kindOf(run.role, roles) === "coordinator" || kindOf(run.role, roles) === "architect") &&
        run.issueKey === parent.key,
    );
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
    const qaId = split?.self === true ? parent.id : split?.qa;
    const qaRun =
      qaId === undefined
        ? undefined
        : runs.find(
            (run) =>
              run.issueId === qaId && (split?.self !== true || kindOf(run.role, roles) === "qa"),
          );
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
    // A finished parent leaves In flight: it shows only in Recently finished (MET-1058).
    if (status === "done") continue;
    if (split === undefined) {
      if (planRun === undefined && ticket?.stops?.plan === undefined) continue;
      // A split parent whose terminal state was already observed may still be on a stale board.
      if (ticket?.doneAt !== undefined || ticket?.canceledAt !== undefined) continue;
      stop = "plan";
      agent = planRun?.agent;
    } else {
      const inReview = part?.state.toLowerCase() === "in review";
      const shipped =
        partId !== undefined && (state.shipped?.[partId] !== undefined || head !== undefined);
      const partKind = partRun === undefined ? undefined : kindOf(partRun.role, roles);
      if (partRun && partKind !== "reviewer" && partKind !== "qa") {
        stop = "build";
        agent = partRun.agent;
      } else if (
        qaRun ||
        (inReview && shipped && head !== undefined && reviewPassed(reviewer, head))
      ) {
        // The QA stop also covers the approved head waiting at the merge gate.
        stop = "qa";
        agent = qaRun?.agent;
      } else if (partKind === "reviewer" || (inReview && shipped)) {
        stop = "review";
        agent = partRun?.agent;
      } else if (partId === undefined) {
        stop = "qa";
      } else {
        stop = "build";
      }
    }

    const target = stop === "plan" ? parent.id : stop === "qa" ? qaId : partId;
    let hold: StudioLane["hold"];
    if (agent === undefined && target !== undefined) {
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

    let wait: StudioWait | undefined;
    if (agent === undefined && hold === undefined && !needsInput && !blocked) {
      const raw = input.parentWaits?.get(parent.id);
      if (raw?.kind === "overlap") {
        wait = { kind: "overlap", with: raw.with, file: [...raw.files].sort()[0] ?? "" };
      } else if (raw?.kind === "slot") {
        wait = { kind: "slot", holders: raw.holders };
      }
    }

    if (agent === undefined && (needsInput || blocked)) {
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
      ...(wait === undefined ? {} : { wait }),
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
    finished: finishedParents(board, state, metrics),
  };
}
