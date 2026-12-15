// In flight (MET-326, calls 5, 6, 8 and 9): the running order. Each parent in flight sits
// on one ruled track with five stops: Plan, Build, Review, QA, Merged. The teammate who holds
// it stands on its stop; a stop with no run in flight shows the pending mark. Done stops
// show their time, a held lane shows when it resumes with the hold lamp and a word. Only
// the Studio read model sets a stop. The motion marks (grow, advance, land) come from the
// view's diff of two snapshots, never from a timer.
import type { AgentView, BoardIssue, StudioLane } from "@harnessd/shared";
import { CheckIcon, ClockIcon, GitMergeIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { tokens } from "../../lib/format.ts";
import { selectedProject } from "../../lib/projects.ts";
import { projectHref } from "../../lib/route.ts";
import {
  holdText,
  type LaneMotion,
  laneStopIndex,
  STUDIO_STOPS,
  segmentTimes,
  span,
  teammateOf,
} from "../../lib/studio.ts";
import { StateNote } from "../../views/common.tsx";
import type { AgentAvatarState } from "../agent-avatar.tsx";
import { AgentAvatar } from "../agent-avatar.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { KeyHint, Panel, PanelHead } from "./panel.tsx";

/** The fallback role of a teammate the roster does not name, by the stop it holds. */
const STOP_ROLE = {
  plan: "coordinator",
  build: "backend",
  review: "reviewer",
  qa: "qa",
  merged: "backend",
} as const;

const isNeedsInput = (issue: BoardIssue) => issue.state.toLowerCase() === "needs input";

/** A lane's state words: the meta line under its title, always a lamp and a word. */
type LaneWord = { tone: "cue" | "hold" | "go" | "plain" | "faint"; text: string };

function laneWord(
  lane: StudioLane,
  agents: readonly AgentView[],
  issues: readonly BoardIssue[],
  now: Date,
): LaneWord {
  // The part that holds the lane names it, so the lane and its Need you row match.
  const part = issues.find(
    (i) => i.parentKey === lane.key && (i.blocked !== undefined || isNeedsInput(i)),
  );
  const which = part ? ` · ${part.key}` : "";
  if (lane.needsInput) return { tone: "cue", text: `Needs you${which}` };
  if (lane.blocked) return { tone: "cue", text: `Blocked${which}` };
  if (lane.hold) return { tone: "hold", text: holdText(lane.hold) };
  if (lane.stop === "merged") return { tone: "go", text: "Merged" };
  const run =
    lane.agent === undefined ? undefined : agents.find((a) => a.name === lane.agent)?.runs[0];
  if (run) {
    return {
      tone: "plain",
      text: `${span(now.getTime() - Date.parse(run.startedAt))} · ${tokens(run.tokens)} tok`,
    };
  }
  if (lane.agent !== undefined) return { tone: "plain", text: "Working" };
  return { tone: "faint", text: lane.stop === "qa" ? "Waiting to merge" : "Waiting for a run" };
}

const WORD_TONE: Record<LaneWord["tone"], string> = {
  cue: "font-semibold text-error-foreground",
  hold: "text-warning-foreground",
  go: "text-success-foreground",
  plain: "text-muted-foreground",
  faint: "text-placeholder",
};

const WORD_LAMP: Record<LaneWord["tone"], string | undefined> = {
  cue: "bg-error",
  hold: "border-2 border-warning bg-transparent",
  go: "bg-success",
  plain: "bg-success",
  faint: "border-2 border-placeholder bg-transparent",
};

/** The teammate's state on the stop: the blocked face for Needs input or Blocked. */
function actorState(lane: StudioLane): AgentAvatarState {
  if (lane.needsInput || lane.blocked) return "blocked";
  if (lane.hold) return "limited";
  return "working";
}

export function InFlightPanel({
  lanes,
  agents,
  issues,
  now,
  motion,
  readyCount,
  fault,
}: {
  lanes: readonly StudioLane[] | undefined;
  agents: readonly AgentView[];
  /** The board's issues: a lane's blocked or asking part names it. */
  issues: readonly BoardIssue[];
  now: Date;
  motion: LaneMotion;
  readyCount: number | undefined;
  fault?: ReactNode;
}) {
  const working = workingOn(lanes);
  return (
    <section aria-labelledby="studio-flight-h" className="min-w-0" data-slot="studio-in-flight">
      <PanelHead
        className="mb-3"
        id="studio-flight-h"
        meta={
          lanes === undefined
            ? // The loading state's true line (MET-1067); a fault names itself instead.
              fault === undefined
              ? "Reading the running order"
              : undefined
            : `${lanes.length} ${lanes.length === 1 ? "issue" : "issues"} · ${working} ${
                working === 1 ? "teammate" : "teammates"
              } working`
        }
        title="In flight"
      >
        <a
          className="ml-auto inline-flex h-7 items-center gap-2 rounded-md px-2 font-medium text-meta text-muted-foreground outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          href={projectHref("#/board", selectedProject())}
        >
          Open board
          <KeyHint keys={["G", "B"]} />
        </a>
      </PanelHead>
      <FlightBody
        agents={agents}
        fault={fault}
        issues={issues}
        lanes={lanes}
        motion={motion}
        now={now}
        readyCount={readyCount}
      />
    </section>
  );
}

/** How many teammates a lane list keeps working, for the head's fact. */
export function workingOn(lanes: readonly StudioLane[] | undefined): number {
  return new Set(
    (lanes ?? []).flatMap((l) =>
      l.agent !== undefined && !l.needsInput && !l.blocked && !l.hold ? [l.agent] : [],
    ),
  ).size;
}

/**
 * The running order's own body: the lanes table, its empty line and its skeleton. The
 * All projects view draws one per Project, under its own Project name header (MET-411).
 */
export function FlightBody({
  lanes,
  agents,
  issues,
  now,
  motion,
  readyCount,
  fault,
}: {
  lanes: readonly StudioLane[] | undefined;
  agents: readonly AgentView[];
  issues: readonly BoardIssue[];
  now: Date;
  motion: LaneMotion;
  readyCount: number | undefined;
  fault?: ReactNode;
}) {
  return (
    <>
      {fault}
      {lanes === undefined ? (
        // A fault with no good read stands alone: a skeleton under it would claim a load.
        fault === undefined && <FlightSkeleton />
      ) : lanes.length === 0 ? (
        <Panel aria-label="Nothing in flight" className="px-5 py-4">
          <StateNote word="Nothing in flight">
            {readyCount === undefined
              ? "The loop admits the next Ready issue on its next poll."
              : readyCount === 0
                ? "Nothing is in Ready."
                : `${readyCount} ${readyCount === 1 ? "issue waits" : "issues wait"} in Ready.`}
          </StateNote>
        </Panel>
      ) : (
        <Panel className="studio-flight overflow-hidden" data-slot="studio-flight">
          <div
            aria-hidden="true"
            className="grid h-10 grid-cols-[minmax(240px,1.2fr)_minmax(0,1.5fr)] items-center gap-4 border-b px-4 max-md:h-8 max-md:grid-cols-1 max-md:px-3"
          >
            <span className="text-meta text-muted-foreground max-md:hidden">Issue</span>
            <div className="grid grid-cols-5">
              {STUDIO_STOPS.map((s) => (
                <span className="studio-station text-center text-muted-foreground" key={s.id}>
                  {s.label}
                </span>
              ))}
            </div>
          </div>
          <ol aria-label="Running order" className="grid">
            {lanes.map((lane) => (
              <Lane
                agents={agents}
                advance={motion.advanced.has(lane.key)}
                issues={issues}
                grow={motion.grown.has(lane.key)}
                key={lane.key}
                lane={lane}
                landedFrom={motion.from.get(lane.key)}
                now={now}
              />
            ))}
          </ol>
        </Panel>
      )}
    </>
  );
}

function Lane({
  lane,
  agents,
  issues,
  now,
  grow,
  advance,
  landedFrom,
}: {
  lane: StudioLane;
  agents: readonly AgentView[];
  issues: readonly BoardIssue[];
  now: Date;
  grow: boolean;
  advance: boolean;
  /** The lane as it stood before it reached Merged, while the merge lands. */
  landedFrom: StudioLane | undefined;
}) {
  const landing = landedFrom !== undefined;
  const at = laneStopIndex(lane.stop);
  const merged = lane.stop === "merged";
  const times = segmentTimes(lane);
  const word = laneWord(lane, agents, issues, now);
  const lamp = WORD_LAMP[word.tone];
  const mate =
    lane.agent === undefined ? undefined : teammateOf(agents, lane.agent, STOP_ROLE[lane.stop]);
  const stopLabel = STUDIO_STOPS[at]?.label ?? "Plan";
  const actorLeft: CSSProperties = { left: `calc(10% + ${at} * 20%)` };
  return (
    <li
      className="studio-lane grid grid-rows-[1fr] [&+&]:border-t"
      data-advance={advance ? "" : undefined}
      data-grow={grow ? "" : undefined}
      data-lane={lane.key}
      data-slot="studio-lane"
      data-stop={lane.stop}
    >
      <div
        className={cn(
          "grid min-h-16 grid-cols-[minmax(240px,1.2fr)_minmax(0,1.5fr)] items-center gap-4 px-4 py-2 transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-muted",
          "max-md:grid-cols-1 max-md:gap-1 max-md:px-3 max-md:pt-3 max-md:pb-2",
        )}
      >
        <div className="grid min-w-0">
          <p className="line-clamp-2 font-[550] leading-[1.3] [text-wrap:pretty]">{lane.title}</p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-meta">
            <span className="font-mono text-placeholder">{lane.key}</span>
            <span
              className={cn("inline-flex items-center gap-1.5", WORD_TONE[word.tone])}
              data-slot="studio-lane-word"
            >
              {lamp && (
                <span
                  aria-hidden="true"
                  className={cn("inline-block size-2 shrink-0 rounded-full", lamp)}
                />
              )}
              <span>{word.text}</span>
            </span>
          </p>
          <span className="sr-only">
            At {stopLabel}
            {mate ? `, held by ${mate.name}` : ""}.
          </span>
        </div>
        <div
          aria-hidden="true"
          className="relative grid h-16 grid-cols-5 items-center max-md:h-18"
          data-slot="studio-track"
        >
          <span className="absolute top-1/2 right-[10%] left-[10%] border-t border-input" />
          <span
            className="studio-fill absolute top-[calc(50%-1px)] left-[10%] h-0.5 origin-left bg-primary"
            style={{ width: `calc(${Math.min(at, 4)} * 20%)` }}
          />
          {STUDIO_STOPS.map((stop, i) => {
            const done = i < at;
            const isMerged = merged && i === 4;
            return (
              <div
                className="studio-stop relative z-[1] grid h-full place-items-center"
                data-landing={isMerged && landing ? "" : undefined}
                data-state={isMerged ? "merged" : done ? "done" : i === at ? "current" : "future"}
                data-stop={stop.id}
                key={stop.id}
              >
                {isMerged ? (
                  <span className="studio-dot grid size-5.5 place-items-center rounded-full bg-success text-(--gel-ink)">
                    <CheckIcon className="size-3.5 stroke-3" />
                  </span>
                ) : done ? (
                  <span className="studio-dot grid size-4.5 place-items-center rounded-full bg-primary text-primary-foreground">
                    <CheckIcon className="size-3 stroke-3" />
                  </span>
                ) : (
                  <span className="h-2.25 w-px bg-input" />
                )}
                {times[i] !== undefined && (
                  <span className="absolute top-[calc(50%+11px)] whitespace-nowrap font-mono text-meta text-placeholder tabular-nums">
                    {times[i]}
                  </span>
                )}
                {i === 4 && (
                  <span className="studio-ripple pointer-events-none absolute top-[calc(50%-11px)] left-[calc(50%-11px)] size-5.5 rounded-full border-2 border-success opacity-0" />
                )}
              </div>
            );
          })}
          {!merged && (
            <span
              className="studio-actor absolute top-1/2 z-[2] -translate-x-1/2 -translate-y-1/2"
              data-slot={mate ? "studio-actor" : "studio-pending"}
              style={actorLeft}
            >
              {mate ? (
                <AgentAvatar
                  agentRole={mate.role}
                  kind={mate.kind}
                  character={mate.character}
                  name={mate.name}
                  ringEnter={false}
                  size={32}
                  state={actorState(lane)}
                />
              ) : (
                <Pending merge={lane.stop === "qa"} />
              )}
            </span>
          )}
          {merged && landedFrom && <Leaving agents={agents} from={landedFrom} />}
        </div>
      </div>
    </li>
  );
}

/** What stood on the lane's last stop, shrinking and fading where it stood (motion.md). */
function Leaving({ from, agents }: { from: StudioLane; agents: readonly AgentView[] }) {
  const at = laneStopIndex(from.stop);
  const mate =
    from.agent === undefined ? undefined : teammateOf(agents, from.agent, STOP_ROLE[from.stop]);
  return (
    <span
      className="studio-leaving absolute top-1/2 z-[2] -translate-x-1/2 -translate-y-1/2"
      data-slot="studio-leaving"
      style={{ left: `calc(10% + ${at} * 20%)` }}
    >
      {mate ? (
        <AgentAvatar
          agentRole={mate.role}
          kind={mate.kind}
          character={mate.character}
          name={mate.name}
          ringEnter={false}
          size={32}
          state={actorState(from)}
        />
      ) : (
        <Pending merge={from.stop === "qa"} />
      )}
    </span>
  );
}

/** No run holds the stop: a dashed go ring, with the merge mark while it waits to merge. */
function Pending({ merge }: { merge: boolean }) {
  const Icon = merge ? GitMergeIcon : ClockIcon;
  return (
    <span className="grid size-7 place-items-center rounded-full border-2 border-success border-dashed bg-card text-success-foreground">
      <Icon className="size-3.5" />
    </span>
  );
}

function FlightSkeleton() {
  return (
    <Panel aria-hidden="true" className="grid gap-0 overflow-hidden" data-slot="flight-skeleton">
      <div className="h-10 border-b" />
      {[0, 1, 2].map((i) => (
        <div
          className="grid h-16 grid-cols-[minmax(240px,1.2fr)_minmax(0,1.5fr)] items-center gap-4 border-t px-4 first:border-t-0 max-md:grid-cols-1"
          key={i}
        >
          <div className="grid gap-1.5">
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-3 w-1/3" />
          </div>
          <Skeleton className="h-0.5 w-full max-md:hidden" />
        </div>
      ))}
    </Panel>
  );
}
