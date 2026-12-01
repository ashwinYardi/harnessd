// The team as teammates (MET-305, D-072): one live card per agent, in the agents snapshot's
// order — coordinator, builders, reviewer, QA. Each card carries a generated avatar with the
// live state on it, the member's harness (with its logo) and model as menus, and opens the
// member's activity in the detail pane. Live changes apply in place; one pin group holds the
// grid's visual order for the card under the pointer or focus (MET-61). The harness, model
// and effort menus save through POST /api/team: the server's current roster, with only that
// member changed (review R1). The model menu lists the harness CLI's own ids and takes a
// typed id; the effort menu lists the harness's levels (MET-344).
//
// The Studio card (MET-330, D-075): the character at 72 px with its role chip and state
// lamp; the run slot with the newest run's key, title and elapsed time, the parent's token
// budget meter (D-043) and the issues the teammate helped merge today; then the pickers,
// with each harness's full name and logo (D-029). A state change moves the character
// (motion.md) from the live snapshot, never from a timer.
import type {
  AgentView,
  BoardIssue,
  CoordinatorStateView,
  HarnessCard,
  HarnessId,
  HarnessLimit,
  LogLine,
  RunView,
  StudioMerge,
  TeamAgent,
} from "@harnessd/shared";
import { HARNESSES } from "@harnessd/shared";
import { CheckIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api.ts";
import {
  AgentAvatar,
  type AgentAvatarState,
  AgentStateLamp,
  ROLE_LABEL,
  RoleChip,
} from "../components/agent-avatar.tsx";
import { IssueDetailPane } from "../components/board/IssueDetailPane.tsx";
import {
  EffortMenu,
  effortLevels,
  listFor,
  listsModels,
  type ModelList,
  ModelMenu,
  modelListFrom,
} from "../components/model-menus.tsx";
import { HarnessName } from "../components/service-logo.tsx";
import { Card } from "../components/ui/card.tsx";
import { ScrollArea } from "../components/ui/scroll-area.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { toast } from "../components/ui/toast.tsx";
import { usePin } from "../hooks/usePin.ts";
import { agentCardState, agentStateText } from "../lib/agentState.ts";
import { cn } from "../lib/cn.ts";
import {
  coordinatorAlsoText,
  coordinatorStateText,
  requestQuestionFocus,
} from "../lib/coordinator.ts";
import { clockTime, duration, tokens } from "../lib/format.ts";
import { agentLimit, limitParts, limitText } from "../lib/limits.ts";
import { hrefFor, type ShellContext } from "../lib/route.ts";
import { mergesToday } from "../lib/studio.ts";
import { ROUTES } from "../routes.tsx";
import {
  readHarnesses,
  readHarnessModels,
  readTeam,
  saveTeam,
  type TeamLayer,
} from "../setupApi.ts";
import { useDetailPane } from "../shell/DetailPane.tsx";
import { EmptyState, ErrorState, ViewToolbar } from "./common.tsx";
import type { FallbackStep } from "./settings/team.ts";
import { type ChainOverride, chainKey, TeamChain } from "./TeamChain.tsx";

/** The card grid: one column on a phone, two on a tablet, three from 1280 px (the comp).
 *  Each card spans three rows on a subgrid, so head, run and foot line up across a row. */
const GRID = "grid grid-cols-1 gap-4 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-3";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One card's save, as the route's answer or error reported it. */
type CardSave =
  | { kind: "saving" }
  | { kind: "saved"; syncError?: string }
  | { kind: "error"; text: string };

/** A member's pending pick, until the route's answer replaces it. */
interface Draft {
  harness: HarnessId;
  model: string;
  /** The effort level, or "" for the harness default. */
  effort: string;
}

/** An agent's opener button, found in the live DOM by its stable agent id (review R3):
 *  a live update can rebuild the card that held the button, so the pane looks the opener
 *  up when it closes instead of holding a node that may already be disconnected. */
function findOpener(name: string): HTMLElement | null {
  for (const button of document.querySelectorAll<HTMLElement>("[data-agent-opener]")) {
    if (button.getAttribute("data-agent-opener") === name) return button;
  }
  return null;
}

/** The avatar's state for the coordinator, from its live state (MET-315, D-075). */
function coordinatorAvatarState(coordinator: CoordinatorStateView | undefined): AgentAvatarState {
  switch (coordinator?.state) {
    // The coordinator's 'waiting' is waiting on the owner: the cue state, cue red.
    case "waiting":
      return "needs_you";
    case "working":
    case "chatting":
      return "working";
    default:
      return "idle";
  }
}

function StateLine({
  agent,
  className,
  holds,
  issues,
  paused,
  setup,
  coordinator,
}: {
  agent: AgentView;
  className: string;
  holds: readonly HarnessLimit[];
  /** The board snapshot: it carries the needs-you and blocked marks (D-075). */
  issues: readonly BoardIssue[];
  paused: boolean;
  setup: boolean;
  /** The coordinator's live state, shown on the coordinator's card only (MET-315). */
  coordinator: CoordinatorStateView | undefined;
}) {
  const state = agentCardState(agent, holds, { paused, setup }, issues);
  // The coordinator's own state line: what it is doing right now, in place of the
  // generic run count. Until the first state lands it keeps the generic line. 'waiting
  // on you' is a link to the open question card.
  if (
    agent.role === "coordinator" &&
    coordinator !== undefined &&
    (coordinator.state !== "idle" || agent.failed === undefined)
  ) {
    const waiting = coordinator?.state === "waiting" && coordinator.firstQuestionId !== undefined;
    const text = coordinatorStateText(coordinator);
    const also = coordinatorAlsoText(coordinator);
    return (
      <span
        className={cn(
          "flex min-w-0 flex-col items-start gap-0.5 text-muted-foreground text-xs",
          className,
        )}
        data-agent-state={coordinator.state}
      >
        <span className="flex min-w-0 items-center gap-2 text-meta">
          <span
            aria-hidden="true"
            className={cn(
              // The lamp crosses its colour like AgentStateLamp: 180 ms, never a pulse.
              "inline-block size-2.5 shrink-0 rounded-full transition-[background-color,box-shadow] duration-(--dur-base) ease-(--ease-out)",
              waiting
                ? "bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]"
                : "bg-success",
            )}
          />
          {waiting ? (
            <a
              className="min-w-0 break-words rounded-sm font-semibold text-error-foreground underline decoration-border underline-offset-2 outline-none transition-colors duration-100 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
              data-slot="coordinator-waiting-link"
              href={hrefFor({ view: "coordinator" }, ROUTES)}
              title={`${text} — open it in the Coordinator chat`}
              onClick={() => {
                const id = coordinator?.firstQuestionId;
                if (id !== undefined) requestQuestionFocus(id);
              }}
            >
              {text}
              <span className="sr-only"> — open it in the Coordinator chat</span>
            </a>
          ) : (
            <span className="min-w-0 break-words" data-slot="coordinator-state">
              {text}
            </span>
          )}
        </span>
        {also !== undefined && (
          <span className="min-w-0 break-words" data-slot="coordinator-also">
            {also}
          </span>
        )}
      </span>
    );
  }
  return (
    <AgentStateLamp
      className={className}
      state={state}
      // The run slot names the run's key, so the card says only "Working" (personas.md).
      {...(state === "working" ? {} : { text: agentStateText(agent, holds, state, issues) })}
    />
  );
}

interface CardPickProps {
  agent: AgentView;
  cards: Map<string, HarnessCard>;
  value: Draft;
  models: Record<string, ModelList>;
  onHarness: (harness: HarnessId) => void;
  /** `clearEffort` is true when the saved effort is not one the new model takes. */
  onModel: (model: string, clearEffort: boolean) => void;
  onEffort: (effort: string) => void;
  readOnlyOnly: boolean;
  teamReady: boolean;
}

/** The sibling menus of one card. A menu click never opens the pane (MET-305). */
function CardPicks({
  agent,
  cards,
  value,
  models,
  onHarness,
  onModel,
  onEffort,
  readOnlyOnly,
  teamReady,
}: CardPickProps) {
  const harness = value.harness;
  const cap = cards.get(harness)?.capabilities;
  // The menus turn on from the capabilities only, never from a harness id.
  const list = listFor(cap, models[harness]);
  const levels = effortLevels(list, value.model, cap);
  const menu = { "data-agent-menu": agent.name };

  // The model menu keeps room for "Harness default" (8.5rem); with less room beside the
  // harness it wraps to its own row instead of cutting the label (MET-330).
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Select
        disabled={!teamReady}
        onValueChange={(v) => {
          // A model id belongs to one harness: the pick resets it to the new default.
          onHarness(String(v) as HarnessId);
        }}
        value={harness}
      >
        <SelectTrigger
          aria-label={`Harness of ${agent.name}`}
          className="w-auto min-w-0! shrink-0 text-xs"
          size="sm"
        >
          {/* The full name never truncates (MET-330): the harness column sizes to it. */}
          <SelectValue>
            {(v: string) => <HarnessName className="[&>span]:overflow-visible" harness={v} />}
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="w-max max-w-[calc(100vw-2rem)] min-w-(--anchor-width)" {...menu}>
          {HARNESSES.map((id) => {
            const cardCap = cards.get(id)?.capabilities;
            // A harness is pickable only when its card says what it can do (MET-305); a
            // coordinator runs read-only, so it sees only the readOnly ones (D-059).
            if (readOnlyOnly && cardCap?.readOnly !== true) return null;
            const enabled = cardCap !== undefined;
            return (
              <SelectItem disabled={!enabled} key={id} value={id}>
                <HarnessName harness={id} />
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <ModelMenu
        describedBy={list?.state === "failed" ? modelsReasonId(agent.name) : undefined}
        disabled={!teamReady}
        label={`Model of ${agent.name}`}
        list={list}
        menuProps={menu}
        onModel={(model) =>
          // A saved effort the new model does not take drops to the harness default.
          onModel(
            model,
            value.effort !== "" && !effortLevels(list, model, cap).includes(value.effort),
          )
        }
        value={value.model}
      />
      <EffortMenu
        disabled={!teamReady || list === undefined || list.state === "loading"}
        label={`Effort of ${agent.name}`}
        levels={levels}
        menuProps={menu}
        onEffort={onEffort}
        value={value.effort}
      />
      {cap === undefined && (
        <span className="sr-only">{`${agent.name}'s harness reports no capabilities; its menus stay off.`}</span>
      )}
    </div>
  );
}

/**
 * What the run passes to its CLI: the harness, the model and the effort (MET-387). A missing
 * model or effort reads "default"; an older daemon sends neither.
 */
function RunSetup({ run, agentHarness }: { run: RunView; agentHarness: HarnessId }) {
  return (
    <>
      <HarnessName className="shrink-0 font-sans" harness={run.harness ?? agentHarness} />
      <span aria-hidden="true">·</span>
      <span className="truncate" data-slot="team-run-model" title={run.model}>
        {run.model || "default"}
      </span>
      <span aria-hidden="true">·</span>
      <span className="shrink-0" data-slot="team-run-effort">
        {run.effort || "default"}
      </span>
    </>
  );
}

const LAYERS: ReadonlyArray<{ id: TeamLayer; label: string; file: string }> = [
  { id: "repo", label: "This repo", file: ".harnessd/config.toml" },
  { id: "global", label: "All repos", file: "~/.harnessd/config.toml" },
];

/**
 * Which config file a Team save writes (MET-387, D-086). Two native radios, so the arrow
 * keys move the pick and a screen reader hears one group. The file path shows below.
 */
function LayerPick({
  layer,
  onLayer,
  disabled,
}: {
  layer: TeamLayer;
  onLayer: (layer: TeamLayer) => void;
  disabled: boolean;
}) {
  const file = LAYERS.find((l) => l.id === layer)?.file;
  return (
    <fieldset
      className="m-0 flex min-w-0 shrink-0 flex-col gap-0.5 border-0 p-0"
      data-slot="team-layer"
      disabled={disabled}
    >
      <legend className="sr-only">Save changes to</legend>
      <div className="inline-flex rounded-md bg-muted p-0.5 text-xs">
        {LAYERS.map((l) => (
          <label
            className={cn(
              "flex h-7 cursor-pointer items-center rounded-sm px-2.5 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring pointer-coarse:min-h-11",
              layer === l.id
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            key={l.id}
          >
            <input
              checked={layer === l.id}
              className="sr-only"
              name="team-layer"
              onChange={() => onLayer(l.id)}
              type="radio"
              value={l.id}
            />
            {l.label}
          </label>
        ))}
      </div>
      <span
        className="truncate font-mono text-meta text-muted-foreground"
        data-slot="team-layer-file"
      >
        {file}
      </span>
    </fieldset>
  );
}

/** One run of the selected agent, in the detail pane. */
function RunDetail({
  recent = false,
  now,
  run,
  agentHarness,
}: {
  now: Date;
  run: RunView;
  agentHarness: HarnessId;
  recent?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border p-3">
      <p className="flex items-baseline gap-2">
        <span className="shrink-0 font-mono text-muted-foreground text-xs">{run.issueKey}</span>
        <span className="min-w-0 break-words">{run.title}</span>
      </p>
      <p className="flex min-w-0 items-center gap-1.5 font-mono text-muted-foreground text-xs">
        <RunSetup agentHarness={agentHarness} run={run} />
        <span className="truncate tabular-nums">
          {recent ? "" : `${duration(now.getTime() - Date.parse(run.startedAt))} · `}
          {tokens(run.tokens)} tokens
        </span>
      </p>
      {run.lastAction && (
        <p className="break-words font-mono text-muted-foreground text-xs">{run.lastAction}</p>
      )}
    </div>
  );
}

/** The run's log lines: the last 20 this agent wrote on this issue, from the live log. */
function RunLog({ agentName, lines, run }: { agentName: string; lines: LogLine[]; run: RunView }) {
  const shown = lines
    .filter((l) => l.source === agentName && l.issueKey === run.issueKey)
    .slice(-20);
  if (shown.length === 0) {
    return <p className="text-muted-foreground text-xs">No log lines yet.</p>;
  }
  return (
    <ol className="flex flex-col gap-1" aria-label="Log lines">
      {shown.map((line) => (
        <li className="flex gap-2 font-mono text-muted-foreground text-xs" key={line.seq}>
          <span className="shrink-0 tabular-nums">{clockTime(line.at)}</span>
          <span className="min-w-0 break-words">{line.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** The detail pane's content for one agent: its current run with its log lines and token
 *  use, then its recent runs (MET-303, MET-305). No full transcript. */
function AgentDetail({ agentName, shell }: { agentName: string; shell: ShellContext }) {
  const snapshot = shell.api.agents.status === "ready" ? shell.api.agents.data : undefined;
  const agent = snapshot?.agents.find((a) => a.name === agentName);
  const now = shell.now;
  const logs = shell.api.logs.status === "ready" ? shell.api.logs.data : [];
  if (!agent) {
    return <p className="text-muted-foreground text-xs">The agent is no longer configured.</p>;
  }
  const hold = agentLimit(agent, shell.holds);
  const ended = shell.recentRuns.get(agentName) ?? [];
  return (
    <div className="flex flex-col gap-4">
      <p className="flex items-center gap-1 text-muted-foreground text-xs">
        {agent.role === agent.name ? "" : `${agent.role}, `}
        <HarnessName harness={agent.harness} />
      </p>
      <section aria-label="Current run" className="flex flex-col gap-2">
        <h3 className="font-medium text-muted-foreground text-xs">Current run</h3>
        {agent.runs.length === 0 && (
          <p className="text-muted-foreground text-xs">
            {hold ? limitText(hold) : "Idle. Nothing is running."}
          </p>
        )}
        {agent.runs.map((run) => (
          <div className="flex flex-col gap-2" key={run.issueKey}>
            <RunDetail agentHarness={agent.harness} now={now} run={run} />
            <RunLog agentName={agentName} lines={logs} run={run} />
          </div>
        ))}
      </section>
      <section aria-label="Recent runs" className="flex flex-col gap-2">
        <h3 className="font-medium text-muted-foreground text-xs">Recent runs</h3>
        {ended.length === 0 && <p className="text-muted-foreground text-xs">No recent runs.</p>}
        {ended.map((run) => (
          <RunDetail
            agentHarness={agent.harness}
            key={`${run.issueKey}/${run.startedAt}`}
            now={now}
            recent
            run={run}
          />
        ))}
      </section>
    </div>
  );
}

/** The run the card shows: the newest by startedAt. The detail pane lists every run. */
export function newestRun(runs: readonly RunView[]): RunView | undefined {
  let newest: RunView | undefined;
  for (const run of runs) {
    if (newest === undefined || Date.parse(run.startedAt) > Date.parse(newest.startedAt)) {
      newest = run;
    }
  }
  return newest;
}

/**
 * The merges a teammate helped land today, newest first, at most three: its own as the
 * author, or any merge whose roles name its role when no other teammate shares that role.
 */
export function winsFor(
  agent: AgentView,
  agents: readonly AgentView[],
  merges: readonly StudioMerge[],
): StudioMerge[] {
  const roleIsUnique = agents.filter((a) => a.role === agent.role).length === 1;
  return merges
    .filter((m) => m.author === agent.name || (roleIsUnique && m.roles.includes(agent.role)))
    .slice(0, 3);
}

/** The meter's warning line: at 90 percent or more the fill turns hold amber, never red. */
const METER_WARN = 0.9;

/** The parent's weighted tokens against its budget (D-043). The fill ends at the budget. */
function TokenMeter({ used, limit }: { used: number; limit: number }) {
  const ratio = limit > 0 ? used / limit : 1;
  const pct = Math.min(100, Math.round(ratio * 100));
  // Amber follows the percent the label shows, so "90%" is never grey.
  const label = `${tokens(used)} of ${tokens(limit)} tokens`;
  return (
    <div className="grid gap-1.5" data-slot="team-meter">
      {/* The meter below says the same for a screen reader, so this row is read once. */}
      <div
        aria-hidden="true"
        className="flex items-baseline justify-between gap-2 text-meta text-muted-foreground"
      >
        <span>{label}</span>
        <span className="font-mono tabular-nums">{pct}%</span>
      </div>
      {/* The native meter carries the value for assistive tech; the drawn bar is its face. */}
      <meter
        aria-label="Token budget used"
        aria-valuetext={`${label}, ${pct} percent`}
        className="sr-only"
        max={100}
        min={0}
        value={pct}
      >
        {pct}%
      </meter>
      <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full border bg-muted">
        <div
          className={cn(
            "h-full rounded-full",
            pct >= METER_WARN * 100 ? "bg-warning" : "bg-muted-foreground",
          )}
          data-slot="team-meter-fill"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/** The run slot's one line with no run: what happens next, never a repeat of the head. */
function noRunText(agent: AgentView, hold: HarnessLimit | undefined): string {
  // The coordinator takes no issue from Ready; its live state line says what it does.
  if (agent.role === "coordinator") return "No run in flight.";
  const next = `the loop gives ${agent.name} the next ${ROLE_LABEL[agent.role]} issue in Ready.`;
  if (hold) return `No run ${limitParts(hold).until}. Then ${next}`;
  return `No run. ${next.charAt(0).toUpperCase()}${next.slice(1)}`;
}

/** The run slot: the newest run, its budget and today's wins. It keeps its height. */
/**
 * The run slot's elapsed time at minute precision, like the reference ("14m", "1h 04m").
 * A card counter that ticks each second is a second ambient loop (motion.md allows one).
 */
function runElapsed(ms: number): string {
  return duration(Math.floor(Math.max(0, ms) / 60_000) * 60_000)
    .replace(/ 00s$/, "")
    .replace(/^0s$/, "0m");
}

function RunSlot({
  agent,
  hold,
  now,
  wins,
  issueUrl,
  onIssue,
}: {
  agent: AgentView;
  hold: HarnessLimit | undefined;
  now: Date;
  wins: readonly StudioMerge[];
  issueUrl: (key: string) => string | undefined;
  onIssue: (key: string) => void;
}) {
  const run = newestRun(agent.runs);
  return (
    <div className="grid content-start gap-2 border-t px-5 py-4 sm:min-h-36" data-slot="team-run">
      {run ? (
        <>
          <p className="flex items-baseline justify-between gap-2 font-mono text-data text-muted-foreground">
            <span data-slot="team-run-key">{run.issueKey}</span>
            <span className="tabular-nums" data-slot="team-run-elapsed">
              {runElapsed(now.getTime() - Date.parse(run.startedAt))}
            </span>
          </p>
          <p className="truncate font-[550]" title={run.title}>
            {run.title}
          </p>
          <p
            className="flex min-w-0 items-center gap-1.5 font-mono text-data text-muted-foreground"
            data-slot="team-run-setup"
          >
            <RunSetup agentHarness={agent.harness} run={run} />
          </p>
          {run.budget ? (
            <TokenMeter limit={run.budget.limit} used={run.budget.used} />
          ) : (
            // An older daemon sends no budget: the raw count, and no meter (D-024).
            <p className="text-meta text-muted-foreground">{tokens(run.tokens)} tokens</p>
          )}
        </>
      ) : (
        <p className="text-meta text-muted-foreground">{noRunText(agent, hold)}</p>
      )}
      {wins.length > 0 && (
        <ul
          aria-label={`Merged today with ${agent.name}`}
          className="flex flex-wrap gap-x-3 gap-y-1"
          data-slot="team-wins"
        >
          {wins.map((win) => {
            const url = issueUrl(win.key);
            const body = (
              <>
                <CheckIcon aria-hidden="true" className="size-3 text-success-foreground" />
                {win.key}
              </>
            );
            const style =
              "inline-flex items-center gap-1 rounded-sm font-medium font-mono text-data text-muted-foreground underline decoration-transparent underline-offset-2 outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:text-foreground hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring";
            return (
              <li key={win.pr}>
                {url ? (
                  <a
                    className={style}
                    data-slot="team-win"
                    href={url}
                    rel="noreferrer"
                    target="_blank"
                    title={`${win.key} ${win.title}, merged today. Open it in Linear.`}
                  >
                    {body}
                  </a>
                ) : (
                  <button
                    className={style}
                    data-issue-key={win.key}
                    data-slot="team-win"
                    onClick={() => onIssue(win.key)}
                    title={`${win.key} ${win.title}, merged today. Open the issue.`}
                    type="button"
                  >
                    {body}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** One card's skeleton, in the card's own three parts, so the grid keeps its final height. */
function CardSkeleton() {
  return (
    <Card className="gap-0 rounded-xl p-0 shadow-(--shadow-1)">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-4 px-5 pt-5 pb-4">
        <Skeleton className="size-18" shape="pill" />
        <div className="grid gap-2">
          <Skeleton className="h-6 w-28" />
          <Skeleton className="h-4 w-40" />
        </div>
      </div>
      <div className="grid content-start gap-2 border-t px-5 py-4 sm:min-h-36">
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-1.5 w-full" shape="pill" />
      </div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 border-t px-5 pt-3 pb-4">
        <Skeleton className="h-7 w-28" shape="card" />
        <Skeleton className="h-7" shape="card" />
      </div>
    </Card>
  );
}

/** The id of a card's failed-list line, which its model menu names (aria-describedby). */
const modelsReasonId = (name: string): string => `models-reason-${name}`;

export function Team({ api, holds, loop, pause, coordinator, now }: ShellContext) {
  const agents = api.agents;
  const retry = api.retry.agents;
  const snapshot = agents.status === "ready" ? agents.data : undefined;
  const paused = pause.shown.paused;
  const setup = (loop.loop?.state ?? "running") === "setup";
  // The board's marks drive the cue states (D-075): an issue the agent holds in Needs
  // input is needs you; one with a block reason is blocked.
  const issues = api.board.status === "ready" ? api.board.data.issues : [];

  // The team rows (GET /api/team) name each member's model; the agents event carries no
  // model. The list is read again after each save.
  const [team, setTeam] = useState<
    | { status: "loading" }
    | { status: "error"; error: string }
    | { status: "ready"; agents: TeamAgent[]; revision?: string }
  >({ status: "loading" });
  const loadTeam = useCallback(async () => {
    try {
      const { agents: rows, revision } = await readTeam();
      // An older daemon answers without a list; the cards then show what the snapshot has.
      setTeam({ status: "ready", agents: rows ?? [], ...(revision ? { revision } : {}) });
    } catch (e) {
      setTeam({ status: "error", error: message(e) });
    }
  }, []);
  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  // The harness cards carry each harness's capabilities; without a card, a menu stays off.
  const [cards, setCards] = useState<Map<string, HarnessCard>>(new Map());
  useEffect(() => {
    let live = true;
    void readHarnesses().then(
      ({ harnesses }) => {
        if (live) setCards(new Map(harnesses.map((h) => [h.id, h])));
      },
      // A failed read keeps every menu off; the cards' own retry path is the agents stream.
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  // Each harness's model list is read once, from its own route (MET-305).
  const [models, setModels] = useState<Record<string, ModelList>>({});
  const asked = useRef(new Set<string>());
  const askModels = useCallback((id: string) => {
    if (asked.current.has(id)) return;
    asked.current.add(id);
    setModels((m) => ({ ...m, [id]: { state: "loading" } }));
    readHarnessModels(id).then(
      (res) => setModels((m) => ({ ...m, [id]: modelListFrom(res) })),
      (e: unknown) => {
        // A failed read may be asked again, so a short daemon error does not stick.
        asked.current.delete(id);
        setModels((m) => ({
          ...m,
          [id]: { state: "failed", reason: message(e), effort: [] },
        }));
      },
    );
  }, []);
  const harnessesOf = useMemo(() => {
    const set = new Set<string>();
    for (const agent of snapshot?.agents ?? []) {
      set.add(agent.harness);
      // Each fallback step has a model menu, so its harness's list is read too.
      for (const step of agent.chain ?? []) set.add(step.harness);
    }
    if (team.status === "ready") {
      for (const agent of team.agents) set.add(agent.harness);
    }
    return set;
  }, [snapshot, team]);
  const wantedKey = [...harnessesOf].sort().join(",");
  useEffect(() => {
    for (const id of wantedKey.split(",")) {
      // Claude Code, Codex and OpenCode each list models through their own CLI (MET-343).
      if (id !== "" && listsModels(cards.get(id)?.capabilities)) askModels(id);
    }
  }, [wantedKey, cards, askModels]);

  // The card grid keeps the pin rule: the card under the pointer or focus keeps its place
  // until both leave (MET-61). One group over the whole grid (review R3): the cards pin
  // against the grid's order, so a live roster change never moves the pinned card, even
  // when a teammate is inserted before it — while every card still renders its latest
  // live state. An open menu counts as focus, so a save never moves a card.
  const groups = useMemo(() => snapshot && [{ id: "team", rows: snapshot.agents }], [snapshot]);
  const { shown, rowProps } = usePin<AgentView, { id: string; rows: AgentView[] }>(
    groups,
    (agent) => agent.name,
    // Order only (review R3): a held card renders its latest live state, so a run start
    // or finish above an open picker shows at once instead of waiting for the release.
  );
  const grid = shown?.[0]?.rows;

  const detail = useDetailPane();
  const openAgent = (name: string) => {
    detail.open({
      id: name,
      // Resolved at close time, by agent id (review R3): the opener button can be replaced
      // by a live update while the pane is open, so the pane never holds the node.
      trigger: () => findOpener(name),
      render: (shell) => <AgentDetail agentName={name} shell={shell} />,
      title: name,
    });
  };

  // A member's pending pick, cleared when the route's answer lands or a 400 rolls it back.
  const saving = useRef(false);
  const [savePending, setSavePending] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [latestSaveName, setLatestSaveName] = useState<string>();
  const [saves, setSaves] = useState<Record<string, CardSave>>({});
  // The config file a save writes. Not remembered across loads: the repo stays the default.
  const [layer, setLayer] = useState<TeamLayer>("repo");
  const layerRef = useRef(layer);
  layerRef.current = layer;
  // The fields the repo's config.toml still sets after a global save (MET-387).
  const [shadowNote, setShadowNote] = useState<string>();
  const noteShadowed = useCallback((shadowed: Record<string, string[]> | undefined) => {
    const all = Object.entries(shadowed ?? {});
    setShadowNote(
      all.length === 0
        ? undefined
        : `This repo's config.toml still sets ${all
            .map(([name, fields]) => `${fields.join(", ")} for ${name}`)
            .join("; ")}, so it wins here.`,
    );
  }, []);

  const rowOf = useCallback(
    (name: string): TeamAgent | undefined =>
      team.status === "ready" ? (team.agents ?? []).find((a) => a.name === name) : undefined,
    [team],
  );
  const memberDraft = useCallback(
    (agent: AgentView): Draft => {
      const draft = drafts[agent.name];
      if (draft) return draft;
      const row = rowOf(agent.name);
      return {
        harness: row?.harness ?? agent.harness,
        model: row?.model ?? "",
        effort: row?.effort ?? "",
      };
    },
    [drafts, rowOf],
  );

  // `sendEffort` is true only for an effort pick: a row that leaves effort out keeps the
  // saved level, and a harness change that leaves it out drops it (docs/API.md, "Team").
  const saveCard = useCallback(
    async (agent: AgentView, next: Draft, sendEffort = false) => {
      if (saving.current) return;
      saving.current = true;
      setSavePending(true);
      setLatestSaveName(agent.name);
      setDrafts((d) => ({ ...d, [agent.name]: next }));
      setSaves((s) => ({ ...s, [agent.name]: { kind: "saving" } }));
      try {
        // The picker applies its change to the server's current roster (review R1): the
        // rows cached at load or at the last save can be stale, and posting them would
        // drop a teammate another surface just added or overwrite their edit. The save
        // carries the revision the read returned; a 409 means another surface saved in
        // between, so the save reads and posts once more.
        for (let attempt = 0; ; attempt++) {
          let fresh: TeamAgent[];
          let revision: string | undefined;
          try {
            const read = await readTeam();
            fresh = read.agents ?? [];
            revision = read.revision;
          } catch (e) {
            throw new Error(`Could not read the team before saving. ${message(e)}`);
          }
          // An abort leaves the view as it was: only a save that goes out adopts the read.
          if (!fresh.some((row) => row.name === agent.name)) {
            throw new Error(`${agent.name} is no longer in the team. Reload the view first.`);
          }
          setTeam({ status: "ready", agents: fresh, ...(revision ? { revision } : {}) });
          // The whole fresh team goes out, with only this member's harness, model or
          // effort changed (MET-305, MET-344).
          const rows = fresh.map((row) =>
            row.name === agent.name
              ? {
                  name: row.name,
                  role: row.role,
                  harness: next.harness,
                  model: next.model,
                  ...(sendEffort ? { effort: next.effort } : {}),
                }
              : { name: row.name, role: row.role, harness: row.harness, model: row.model },
          );
          try {
            const res = await saveTeam(rows, revision, layerRef.current);
            setTeam({ status: "ready", agents: res.agents ?? [] });
            noteShadowed(res.shadowed);

            setSaves((s) => ({
              ...s,
              [agent.name]: {
                kind: "saved",
                ...(res.syncError ? { syncError: res.syncError } : {}),
              },
            }));
            // The saved rows remain usable if the follow-up read fails.
            await readTeam().then(
              (saved) =>
                setTeam({
                  status: "ready",
                  agents: saved.agents ?? [],
                  ...(saved.revision ? { revision: saved.revision } : {}),
                }),
              () => {},
            );
            return;
          } catch (e) {
            // One retry on a stale answer; a second one is the error the card shows.
            if (!(e instanceof ApiError && e.status === 409 && attempt === 0)) throw e;
          }
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 400) {
          // Roll the menus back to what the route had, and show the field error inline.
          const field = Object.entries(e.fields).find(
            ([key]) =>
              key.endsWith(".harness") || key.endsWith(".model") || key.endsWith(".effort"),
          );
          setSaves((s) => ({
            ...s,
            [agent.name]: { kind: "error", text: field?.[1] ?? e.message },
          }));
        } else {
          setSaves((s) => ({ ...s, [agent.name]: { kind: "error", text: message(e) } }));
        }
      } finally {
        setDrafts((d) => {
          const { [agent.name]: _drop, ...rest } = d;
          return rest;
        });
        saving.current = false;
        setSavePending(false);
      }
    },
    [noteShadowed],
  );

  // The fallback edits (MET-385): each one shows at once, then saves through the team route
  // with the revision of the last read. Edits go out one after another, so a quick run of
  // Alt+Arrow moves never posts a stale revision. A failure drops the shown edit; a 409
  // `stale_team` also reads the team again.
  const teamRef = useRef(team);
  teamRef.current = team;
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [chainEdits, setChainEdits] = useState<Record<string, ChainOverride>>({});
  const saveFallbacks = useCallback(
    (agent: AgentView, next: FallbackStep[] | null) => {
      if (next !== null) {
        setChainEdits((e) => ({ ...e, [agent.name]: { steps: next, base: chainKey(agent) } }));
      }
      const dropEdit = () =>
        setChainEdits((e) => {
          const { [agent.name]: _drop, ...rest } = e;
          return rest;
        });
      queue.current = queue.current.then(async () => {
        const current = teamRef.current;
        if (current.status !== "ready") {
          dropEdit();
          return;
        }
        setLatestSaveName(agent.name);
        setSaves((s) => ({ ...s, [agent.name]: { kind: "saving" } }));
        try {
          const rows = current.agents.map((row) => ({
            name: row.name,
            role: row.role,
            harness: row.harness,
            model: row.model,
            ...(row.name === agent.name ? { fallbacks: next } : {}),
          }));
          const res = await saveTeam(rows, current.revision, layerRef.current);
          noteShadowed(res.shadowed);
          const saved = await readTeam().catch(() => undefined);
          const agents = saved?.agents ?? res.agents ?? [];
          const ready = {
            status: "ready" as const,
            agents,
            ...(saved?.revision ? { revision: saved.revision } : {}),
          };
          teamRef.current = ready;
          setTeam(ready);
          setSaves((s) => ({
            ...s,
            [agent.name]: { kind: "saved", ...(res.syncError ? { syncError: res.syncError } : {}) },
          }));
        } catch (e) {
          dropEdit();
          setSaves((s) => {
            const { [agent.name]: _drop, ...rest } = s;
            return rest;
          });
          if (e instanceof ApiError && e.status === 409 && e.code === "stale_team") {
            toast.add({
              type: "error",
              title: "The team changed elsewhere",
              description: "The team was reloaded. Make the change again.",
            });
            await loadTeam();
          } else {
            toast.add({
              type: "error",
              title: `The fallbacks of ${agent.name} did not save`,
              description: message(e),
            });
          }
        }
      });
    },
    [loadTeam, noteShadowed],
  );

  // Each card's state, once per render: the character, the lamp and the toolbar count agree.
  const stateOf = (agent: AgentView): AgentAvatarState =>
    agent.role === "coordinator" && coordinator !== undefined
      ? coordinator.state === "idle" && agent.failed !== undefined
        ? agentCardState(agent, holds, { paused, setup }, issues)
        : coordinatorAvatarState(coordinator)
      : agentCardState(agent, holds, { paused, setup }, issues);
  const working = snapshot?.agents.filter((a) => stateOf(a) === "working").length ?? 0;

  // Today's merges from the Studio read model (GET /api/studio and the studio event). A
  // failed read hides only the wins row.
  const studio = api.studio;
  const merges =
    studio.error === undefined && studio.snapshot !== undefined
      ? mergesToday(studio.snapshot.merges, now)
      : [];
  const issueUrl = (key: string) => issues.find((issue) => issue.key === key)?.url;
  const openIssue = (key: string) => {
    // Focus goes back to the win that opened the pane, found again by key at close time.
    detail.open({
      id: `issue:${key}`,
      trigger: () =>
        document.querySelector<HTMLElement>(`[data-slot="team-win"][data-issue-key="${key}"]`),
      render: (shell) => <IssueDetailPane issueKey={key} key={key} shell={shell} />,
      title: key,
    });
  };

  // The save feedback reads in the toolbar's stable height, so a save never reflows the grid.
  const saveStatus = useMemo(() => {
    if (latestSaveName === undefined) return undefined;
    const name = latestSaveName;
    const save = saves[name];
    if (save === undefined) return undefined;
    if (save.kind === "saving") return { name, kind: "saving" as const };
    if (save.kind === "saved")
      return {
        name,
        kind: "saved" as const,
        ...(save.syncError ? { syncError: save.syncError } : {}),
      };
    return undefined;
  }, [latestSaveName, saves]);

  return (
    <section
      aria-busy={agents.status === "loading"}
      aria-label="Team"
      className="flex min-h-0 flex-1 flex-col"
    >
      <ViewToolbar className="flex-wrap">
        {snapshot && (
          <span className="tabular-nums" data-slot="team-working">
            {working} of {snapshot.agents.length} working
          </span>
        )}
        <LayerPick
          disabled={team.status !== "ready"}
          layer={layer}
          onLayer={(next) => {
            setLayer(next);
            setShadowNote(undefined);
          }}
        />
        <span
          aria-live="polite"
          className="min-w-0 break-words text-warning-foreground text-xs"
          data-slot="team-shadowed"
        >
          {shadowNote}
        </span>
        {saveStatus && (
          <span aria-live="polite" className="flex items-center gap-1.5 text-xs">
            {saveStatus.kind === "saving" && (
              <>
                <Spinner className="size-3" />
                <span className="text-muted-foreground">Saving {saveStatus.name}…</span>
              </>
            )}
            {saveStatus.kind === "saved" && saveStatus.syncError !== undefined && (
              <span className="text-warning-foreground">
                Saved {saveStatus.name}. Sync warning: {saveStatus.syncError}
              </span>
            )}
            {saveStatus.kind === "saved" && saveStatus.syncError === undefined && (
              <span className="text-success-foreground">
                Saved {saveStatus.name} to{" "}
                {layer === "global" ? "~/.harnessd/config.toml" : ".harnessd/config.toml"}
              </span>
            )}
          </span>
        )}
      </ViewToolbar>
      {agents.status === "loading" && !snapshot && (
        <div aria-hidden="true" className={GRID}>
          {[0, 1, 2].map((i) => (
            <CardSkeleton key={i} />
          ))}
        </div>
      )}
      {agents.status === "error" && !snapshot && (
        <ErrorState onRetry={retry} text={`Could not load the team. ${agents.error}`} />
      )}
      {snapshot && snapshot.agents.length === 0 && (
        <EmptyState>
          No agents are configured. Add one under [agents] in .harnessd/config.toml.
        </EmptyState>
      )}
      {team.status === "error" && (
        <div className="mx-4 mb-2 flex items-center gap-3 rounded-lg border p-2 text-muted-foreground text-xs">
          The team list could not be read, so the menus stay off. {team.error}
          <button
            className="rounded-sm underline outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => void loadTeam()}
            type="button"
          >
            Retry
          </button>
        </div>
      )}
      {snapshot && snapshot.agents.length > 0 && (
        <ScrollArea className="min-h-0 flex-1">
          <div className={GRID}>
            {grid?.map((agent) => {
              if (agent === undefined) return null;
              const save = saves[agent.name];
              const pin = rowProps(agent.name);
              const value = memberDraft(agent);
              const list = models[value.harness];
              return (
                <Card
                  className="row-span-3 grid min-w-0 grid-rows-subgrid gap-0 rounded-xl p-0 shadow-(--shadow-1) transition-[box-shadow,border-color] duration-(--dur-hover) ease-(--ease-out) hover:border-input hover:shadow-(--shadow-2)"
                  data-agent-card=""
                  data-agent-name={agent.name}
                  key={agent.name}
                  {...pin}
                  onBlur={(event) => {
                    const target = event.relatedTarget;
                    if (
                      target instanceof Element &&
                      target.closest("[data-agent-menu]")?.getAttribute("data-agent-menu") ===
                        agent.name
                    )
                      return;
                    pin.onBlur(event);
                  }}
                >
                  {/* The opener stretches over the whole head; the coordinator's waiting
                      link sits above it, so it stays its own valid link. */}
                  <div className="relative grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_1fr] items-start gap-x-4 gap-y-1.5 px-5 pt-5 pb-4">
                    <AgentAvatar
                      agentRole={agent.role}
                      className="row-span-2"
                      character={agent.character}
                      name={agent.name}
                      size={72}
                      state={stateOf(agent)}
                      stateMotion
                    />
                    <button
                      aria-expanded={detail.id === agent.name}
                      aria-label={`Show ${agent.name}'s activity`}
                      className="min-w-0 self-start pt-1.5 text-left outline-none after:absolute after:inset-0 after:rounded-t-xl after:transition-colors after:duration-(--dur-hover) after:ease-(--ease-out) hover:after:bg-accent/40 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                      data-agent-opener={agent.name}
                      onClick={() => openAgent(agent.name)}
                      type="button"
                    >
                      <span className="team-name block truncate" data-slot="team-name">
                        {agent.name}
                      </span>
                    </button>
                    <div
                      className="col-start-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 self-start"
                      data-slot="team-meta"
                    >
                      <RoleChip agentRole={agent.role} />
                      <StateLine
                        agent={agent}
                        className="min-w-0"
                        coordinator={agent.role === "coordinator" ? coordinator : undefined}
                        holds={holds}
                        issues={issues}
                        paused={paused}
                        setup={setup}
                      />
                    </div>
                  </div>
                  <RunSlot
                    agent={agent}
                    hold={agentLimit(agent, holds)}
                    issueUrl={issueUrl}
                    now={now}
                    onIssue={openIssue}
                    wins={winsFor(agent, snapshot.agents, merges)}
                  />
                  <div className="grid content-start gap-2 border-t px-5 pt-3 pb-4">
                    <CardPicks
                      agent={agent}
                      cards={cards}
                      models={models}
                      onEffort={(effort) =>
                        void saveCard(agent, { ...memberDraft(agent), effort }, true)
                      }
                      onHarness={(harness) =>
                        void saveCard(agent, { harness, model: "", effort: "" })
                      }
                      onModel={(model, clearEffort) =>
                        void saveCard(
                          agent,
                          { ...memberDraft(agent), model, ...(clearEffort ? { effort: "" } : {}) },
                          clearEffort,
                        )
                      }
                      readOnlyOnly={agent.role === "coordinator"}
                      teamReady={!savePending && rowOf(agent.name) !== undefined}
                      value={value}
                    />
                    <TeamChain
                      agent={agent}
                      cards={cards}
                      disabled={rowOf(agent.name) === undefined}
                      models={models}
                      now={now}
                      onSave={(next) => saveFallbacks(agent, next)}
                      override={
                        chainEdits[agent.name]?.base === chainKey(agent)
                          ? chainEdits[agent.name]
                          : undefined
                      }
                      sourceIsRole={(rowOf(agent.name)?.fallbacksSource ?? "role") === "role"}
                    />
                    {/* Only a failure grows the card; saving and saved read in the toolbar. */}
                    {save?.kind === "error" && (
                      <p className="wrap-anywhere text-destructive-foreground text-xs" role="alert">
                        {save.text}
                      </p>
                    )}
                    {list?.state === "failed" && (
                      <p
                        className="wrap-anywhere text-muted-foreground text-xs"
                        id={modelsReasonId(agent.name)}
                      >
                        {list.reason}
                      </p>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </section>
  );
}
