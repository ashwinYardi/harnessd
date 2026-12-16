// In flight (MET-326, MET-1067, D-106): the running order. Each parent in flight is one dense
// row: a status mark (one colour and one glyph per state), its title and status word, its
// current stage in words, the time in that stage and the teammate's small avatar. The row is
// a button; Space peeks at the agent's last action in place, without leaving the page. Only
// the Studio read model sets a stop. The motion marks (grow, advance, land) come from the
// view's diff of two snapshots, never from a timer.
import type { AgentView, BoardIssue, StudioLane } from "@harnessd/shared";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleSlashIcon,
  ClockIcon,
  GitMergeIcon,
  PauseIcon,
  PlayIcon,
} from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { tokens } from "../../lib/format.ts";
import { selectedProject } from "../../lib/projects.ts";
import { projectHref } from "../../lib/route.ts";
import {
  holdText,
  type LaneMotion,
  laneStopIndex,
  STUDIO_STOPS,
  span,
  teammateOf,
  waitWord,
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

type LaneStatus = "needs_you" | "blocked" | "limited" | "working" | "waiting" | "merged";

/** The lane's one status: its mark, word and avatar face all read from this. */
function laneStatus(lane: StudioLane): LaneStatus {
  if (lane.needsInput) return "needs_you";
  if (lane.blocked) return "blocked";
  if (lane.hold) return "limited";
  if (lane.stop === "merged") return "merged";
  return lane.agent === undefined ? "waiting" : "working";
}

/** One colour and one glyph per state: cue red stays only for needs you and blocked. */
const STATUS_MARK: Record<LaneStatus, { Icon: typeof CheckIcon; className: string }> = {
  needs_you: { Icon: CircleAlertIcon, className: "bg-(--cue-fill) text-white" },
  blocked: { Icon: CircleSlashIcon, className: "bg-(--cue-fill) text-white" },
  limited: {
    Icon: PauseIcon,
    className: "border-2 border-warning bg-transparent text-warning-foreground",
  },
  working: { Icon: PlayIcon, className: "bg-success text-(--gel-ink)" },
  waiting: {
    Icon: ClockIcon,
    className: "border-2 border-placeholder bg-transparent text-muted-foreground",
  },
  merged: { Icon: CheckIcon, className: "bg-success text-(--gel-ink)" },
};

/** A lane's state words: the meta line under its title, always a state word. */
type LaneWord = { tone: "cue" | "hold" | "go" | "muted"; text: string };

function laneWord(lane: StudioLane, status: LaneStatus, issues: readonly BoardIssue[]): LaneWord {
  // The part that holds the lane names it, so the lane and its Need you row match.
  const part = issues.find(
    (i) => i.parentKey === lane.key && (i.blocked !== undefined || isNeedsInput(i)),
  );
  const which = part ? ` · ${part.key}` : "";
  switch (status) {
    case "needs_you":
      return { tone: "cue", text: `Needs you${which}` };
    case "blocked":
      return { tone: "cue", text: `Blocked${which}` };
    case "limited":
      return { tone: "hold", text: lane.hold ? holdText(lane.hold) : "Held" };
    case "merged":
      return { tone: "go", text: "Merged" };
    case "waiting":
      return {
        tone: "muted",
        text: lane.wait
          ? waitWord(lane.wait)
          : lane.stop === "qa"
            ? "Waiting to merge"
            : "Waiting for a run",
      };
    case "working":
      return { tone: "go", text: "Working" };
  }
}

const WORD_TONE: Record<LaneWord["tone"], string> = {
  cue: "font-semibold text-error-foreground",
  hold: "text-warning-foreground",
  go: "text-success-foreground",
  muted: "text-muted-foreground",
};

/** The teammate's face for this lane: the blocked face for Needs you or Blocked. */
function actorState(status: LaneStatus): AgentAvatarState {
  if (status === "needs_you" || status === "blocked") return "blocked";
  if (status === "limited") return "limited";
  if (status === "merged") return "won";
  return "working";
}

/** The agent's live run, the same source the Team card and lane tokens read. */
function runOf(lane: StudioLane, agents: readonly AgentView[]) {
  return lane.agent === undefined ? undefined : agents.find((a) => a.name === lane.agent)?.runs[0];
}

/** Time in the current stage: from the first recorded entry at or before this stop. */
function stageTime(lane: StudioLane, now: Date): string {
  const at = laneStopIndex(lane.stop);
  for (let i = at; i >= 0; i--) {
    const id = STUDIO_STOPS[i]?.id;
    const since = id === undefined ? undefined : lane.stops[id];
    if (since !== undefined) return span(now.getTime() - Date.parse(since));
  }
  return span(now.getTime() - Date.parse(lane.admittedAt));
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
        <span className="ml-auto flex items-center gap-3">
          <span
            aria-hidden="true"
            className="pointer-coarse:hidden flex items-center gap-1 text-meta text-muted-foreground max-md:hidden"
          >
            <KeyHint keys={["Space"]} />
            peeks last action
          </span>
          <a
            className="inline-flex h-7 items-center gap-2 rounded-md px-2 font-medium text-meta text-muted-foreground outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            href={projectHref("#/board", selectedProject())}
          >
            Open board
            <KeyHint keys={["G", "B"]} />
          </a>
        </span>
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
 * The running order's own body: the dense lane rows, the empty line and the skeleton. The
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
          <ol aria-label="Running order" className="grid">
            {lanes.map((lane) => (
              <Lane
                advance={motion.advanced.has(lane.key)}
                agents={agents}
                grow={motion.grown.has(lane.key)}
                issues={issues}
                key={lane.key}
                landedFrom={motion.from.get(lane.key)}
                lane={lane}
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
  const [peek, setPeek] = useState(false);
  const peekId = useId();
  const status = laneStatus(lane);
  const { Icon: StatusIcon, className: markClass } = STATUS_MARK[status];
  const word = laneWord(lane, status, issues);
  const at = laneStopIndex(lane.stop);
  const merged = lane.stop === "merged";
  const stageLabel = STUDIO_STOPS[at]?.label ?? "Plan";
  const run = runOf(lane, agents);
  const lastAction = run?.lastAction;
  // The small avatar keeps the role mark: 28 px is the first size in the ramp that carries it.
  const mate =
    lane.agent === undefined ? undefined : teammateOf(agents, lane.agent, STOP_ROLE[lane.stop]);
  return (
    <li
      className="studio-lane grid grid-rows-[1fr] [&+&]:border-t"
      data-advance={advance ? "" : undefined}
      data-grow={grow ? "" : undefined}
      data-landing={merged && landedFrom !== undefined ? "" : undefined}
      data-lane={lane.key}
      data-slot="studio-lane"
      data-status={status}
      data-stop={lane.stop}
    >
      <div>
        <button
          aria-controls={peekId}
          aria-expanded={peek}
          className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-muted focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:px-3 md:grid-cols-[auto_minmax(0,1fr)_auto_auto] md:gap-y-0"
          data-slot="studio-lane-row"
          onClick={() => setPeek((open) => !open)}
          onKeyDown={(e) => {
            // Space toggles here; preventing the keydown stops the native click on keyup
            // from toggling a second time. Enter still activates the button.
            if (e.key === " " || e.key === "Spacebar") {
              e.preventDefault();
              if (!e.repeat) setPeek((open) => !open);
            }
          }}
          type="button"
        >
          <span
            aria-hidden="true"
            className={cn(
              "col-start-1 row-start-1 grid size-6 shrink-0 place-items-center self-center rounded-full",
              markClass,
            )}
            data-slot="studio-status-mark"
            data-state={status}
          >
            <StatusIcon className="size-3.5" />
          </span>
          <span className="col-start-2 row-start-1 grid min-w-0 gap-0.5">
            <span
              className="truncate font-[550] leading-[1.3] [text-wrap:pretty]"
              data-slot="studio-lane-title"
            >
              {lane.title}
            </span>
            <span className="flex min-w-0 items-center gap-x-2 text-meta">
              <span className="font-mono text-placeholder">{lane.key}</span>
              <span
                className={cn("inline-flex min-w-0 items-center", WORD_TONE[word.tone])}
                data-slot="studio-lane-word"
              >
                <span className="truncate">{word.text}</span>
              </span>
            </span>
          </span>
          <span className="col-start-2 row-start-2 flex min-w-0 flex-wrap items-center gap-x-2 text-meta text-muted-foreground md:col-start-3 md:row-start-1 md:flex-nowrap md:gap-x-3">
            <span className="whitespace-nowrap" data-slot="studio-lane-stage" title="Current stage">
              {stageLabel}
            </span>
            <span className="whitespace-nowrap font-mono tabular-nums" data-slot="studio-lane-time">
              {stageTime(lane, now)}
            </span>
            {run !== undefined && (
              <span
                className="whitespace-nowrap font-mono tabular-nums"
                data-slot="studio-lane-tokens"
              >
                {tokens(run.tokens)} tok
              </span>
            )}
          </span>
          <span
            className="col-start-3 row-span-2 row-start-1 self-center justify-self-end md:col-start-4 md:row-span-1"
            data-slot="studio-avatar-slot"
          >
            {mate ? (
              <AgentAvatar
                agentRole={mate.role}
                kind={mate.kind}
                character={mate.character}
                name={mate.name}
                ringEnter={false}
                size={28}
                state={actorState(status)}
              />
            ) : (
              <Pending merge={lane.stop === "qa"} />
            )}
          </span>
        </button>
        <span aria-hidden="true" className="relative block h-0.5" data-slot="studio-lane-track">
          <span className="absolute inset-x-0 top-px border-t border-input" />
          <span
            className="studio-fill absolute top-0 left-0 h-0.5 bg-primary"
            data-slot="studio-lane-fill"
            style={{ width: `${Math.min(at, 4) * 25}%` }}
          />
        </span>
        {peek && (
          <div
            className="grid gap-0.5 border-t bg-muted px-4 py-2 max-md:px-3"
            data-slot="studio-lane-peek"
            id={peekId}
          >
            <span className="text-meta text-muted-foreground">Last action</span>
            <span className="break-words font-mono text-meta" data-slot="studio-lane-last-action">
              {lastAction ?? "No action recorded yet."}
            </span>
          </div>
        )}
      </div>
    </li>
  );
}

/** No run holds the stop: a dashed go ring, with the merge mark while it waits to merge. */
function Pending({ merge }: { merge: boolean }) {
  const Icon = merge ? GitMergeIcon : ClockIcon;
  return (
    <span
      className="grid size-7 place-items-center rounded-full border-2 border-success border-dashed bg-card text-success-foreground"
      data-slot="studio-pending"
    >
      <Icon aria-hidden="true" className="size-3.5" />
    </span>
  );
}

function FlightSkeleton() {
  return (
    <Panel aria-hidden="true" className="grid gap-0 overflow-hidden" data-slot="flight-skeleton">
      {[0, 1, 2].map((i) => (
        <div
          className="flex items-center gap-3 border-t px-4 py-3 first:border-t-0 max-md:px-3"
          key={i}
        >
          <Skeleton className="size-6" shape="pill" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-4 w-3/5" />
            <Skeleton className="h-3 w-2/5" />
          </div>
          <Skeleton className="h-3 w-10" />
          <Skeleton className="size-7" shape="pill" />
        </div>
      ))}
    </Panel>
  );
}
