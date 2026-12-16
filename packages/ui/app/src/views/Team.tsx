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
  Role,
  RunView,
  StudioMerge,
  TeamAgent,
} from "@harnessd/shared";
import { CheckIcon } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api.ts";
import {
  AgentAvatar,
  type AgentAvatarState,
  AgentStateLamp,
  RoleChip,
  roleLabel,
} from "../components/agent-avatar.tsx";
import { IssueDetailPane } from "../components/board/IssueDetailPane.tsx";
import { listsModels, type ModelList, modelListFrom } from "../components/model-menus.tsx";
import { HarnessName, harnessLabel } from "../components/service-logo.tsx";
import { Card } from "../components/ui/card.tsx";
import { ScrollArea } from "../components/ui/scroll-area.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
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
import { useNow } from "../lib/now.ts";
import { selectedProject } from "../lib/projects.ts";
import { agentKind, isCoordinator, roleOrder } from "../lib/roles.ts";
import { hrefFor, type ShellContext } from "../lib/route.ts";
import { mergesToday } from "../lib/studio.ts";
import { ROUTES } from "../routes.tsx";
import {
  readHarnesses,
  readHarnessModels,
  readRoles,
  readTeam,
  saveTeam,
  type TeamLayer,
} from "../setupApi.ts";
import { useDetailPane } from "../shell/DetailPane.tsx";
import { CardPicks, type Draft, modelsReasonId } from "./CardPicks.tsx";
import { ErrorState, ReadFault, StateNote, ViewToolbar } from "./common.tsx";
import { LayerPick, MemberSheet } from "./MemberSheet.tsx";

const PIN_STACKED = { stacked: true } as const;

/** The card grid: one column on a phone, two on a tablet, three from 1280 px (the comp).
 *  Each card spans three rows on a subgrid, so head, run and foot line up across a row. */
const GRID = "grid grid-cols-1 gap-4 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-3";

/**
 * The role groups flow in the card grid (MET-1081): each group spans as many columns as it
 * has cards, up to the row, so small groups sit side by side and one screen holds the team.
 * Below 640 px every group is one column of full-width cards.
 */
const GROUP_SPAN = {
  1: "col-span-1",
  2: "col-span-1 sm:col-span-2",
  3: "col-span-1 sm:col-span-2 xl:col-span-3",
} as const;

/**
 * A group's rows in the shared grid: its heading, then three per row of cards (head, run,
 * foot). The group is a row subgrid too, so the cards of groups side by side line up their
 * head, run and foot rows (the comp). One value per column count: 1, 2 and 3 columns.
 */
function groupRows(count: number, span: GroupSpan): CSSProperties {
  const rows = (cols: number) => 1 + 3 * Math.ceil(count / Math.min(span, cols));
  return {
    "--group-rows-1": rows(1),
    "--group-rows-2": rows(2),
    "--group-rows-3": rows(3),
  } as CSSProperties;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How many grid columns a role group spans at most: one per card, up to the row of three. */
type GroupSpan = 1 | 2 | 3;
const spanOf = (count: number): GroupSpan => Math.min(Math.max(count, 1), 3) as GroupSpan;

/** The groups' layout on screen: their order and each one's span. */
export interface GroupLayout {
  order: readonly string[];
  span: ReadonlyMap<string, GroupSpan>;
}

export const layoutOf = (groups: readonly { id: string; span: GroupSpan }[]): GroupLayout => ({
  order: groups.map((g) => g.id),
  span: new Map(groups.map((g) => [g.id, g.span])),
});

/**
 * The role groups to draw (MET-1081, review R2 and R3). With no card pinned, every group
 * with an agent, at the span its cards need. While a card is pinned, the layout from before
 * the pin holds, so nothing moves the pinned card: a group that was not on screen and sorts
 * before the pinned card's group waits until release, and each group keeps its span (new
 * cards wrap inside it, after the pinned card). On release the true layout returns.
 */
export function heldGroups<G extends { id: string; rows: readonly AgentView[] }>(
  shown: readonly G[],
  pinned: readonly string[],
  before: GroupLayout | undefined,
): Array<G & { span: GroupSpan }> {
  const live = shown.filter((g) => g.rows.length > 0);
  const at =
    before === undefined || pinned.length === 0
      ? -1
      : Math.max(...pinned.map((k) => live.findIndex((g) => g.rows.some((r) => r.name === k))));
  if (before === undefined || at < 0)
    return live.map((g) => ({ ...g, span: spanOf(g.rows.length) }));
  return live
    .filter((g, i) => i >= at || before.order.includes(g.id))
    .map((g) => ({ ...g, span: before.span.get(g.id) ?? spanOf(g.rows.length) }));
}

/** One role's cards (MET-1081): a group per role that has an agent. */
interface RoleGroup {
  id: string;
  rows: AgentView[];
}

/**
 * The agents grouped by role, in GET /api/roles order: the presets first, then the custom
 * roles by name (D-101). A role the list does not name follows, by name. A role with no
 * agent gets no group. Inside a group the snapshot's order holds.
 */
export function roleGroups(
  agents: readonly AgentView[],
  roles: readonly Pick<Role, "name" | "kind">[] | undefined,
): RoleGroup[] {
  const order = roleOrder(roles);
  const byRole = new Map<string, AgentView[]>();
  for (const agent of agents) {
    const rows = byRole.get(agent.role);
    if (rows) rows.push(agent);
    else byRole.set(agent.role, [agent]);
  }
  const rank = (role: string) => {
    const at = order.indexOf(role);
    return at === -1 ? order.length : at;
  };
  return [...byRole.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((id) => ({ id, rows: byRole.get(id) ?? [] }));
}

/** The level word on a card (D-101): one plain word; a missing level is senior. */
const levelWord = (level: string | undefined) => (level === "junior" ? "Junior" : "Senior");

/** A role group's heading: the role, its kind in words when it differs, and the count. */
function RoleGroupHead({
  role,
  kind,
  count,
}: {
  role: string;
  kind: string | undefined;
  count: number;
}) {
  return (
    <h2
      className="col-span-full flex min-w-0 items-baseline gap-x-2 self-end pt-2"
      data-slot="role-group-head"
      id={`role-group-${role}`}
    >
      {/* The spaces between the spans keep the words apart for a reader; the gap draws them. */}
      <span className="min-w-0 truncate font-semibold text-base">{role}</span>{" "}
      {kind !== undefined && kind !== role && (
        <span className="shrink-0 text-meta text-muted-foreground">{`· ${kind}`}</span>
      )}{" "}
      <span className="ml-auto shrink-0 text-meta text-muted-foreground tabular-nums">
        {count} {count === 1 ? "agent" : "agents"}
      </span>
    </h2>
  );
}

/** One card's save, as the route's answer or error reported it. */
type CardSave =
  | { kind: "saving" }
  | { kind: "saved"; file: string; syncError?: string }
  | { kind: "error"; text: string };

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

/**
 * The one short mark a card shows when a run uses a fallback (D-090): the harness in use.
 * The chain and its editor live in the member sheet.
 */
function FallbackMark({ agent }: { agent: AgentView }) {
  const harness = agent.runs.find(
    (r) => r.harness !== undefined && r.harness !== agent.harness,
  )?.harness;
  if (harness === undefined) return null;
  return (
    <span
      aria-label={`Running on fallback ${harnessLabel(harness)}`}
      className="inline-flex h-5 min-w-0 items-center gap-1 rounded-sm bg-warning-surface px-1.5 text-meta text-warning-foreground"
      data-slot="team-fallback-mark"
      role="img"
    >
      <span aria-hidden="true">Fallback:</span>
      <HarnessName harness={harness} />
    </span>
  );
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
    isCoordinator(agent) &&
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
              className="relative z-10 min-w-0 break-words rounded-sm font-semibold text-error-foreground underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
              data-slot="coordinator-waiting-link"
              href={hrefFor({ view: "coordinator" }, ROUTES, selectedProject())}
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
        {run.model || "default model"}
      </span>
      <span aria-hidden="true">·</span>
      <span className="shrink-0" data-slot="team-run-effort">
        {run.effort ? `${run.effort} effort` : "default effort"}
      </span>
    </>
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
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-muted-foreground text-xs">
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
          <span className="min-w-0 wrap-anywhere">{line.text}</span>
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
  const now = useNow();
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
  if (isCoordinator(agent)) return "No run in flight.";
  const next = `the loop gives ${agent.name} the next ${roleLabel(agent.role)} issue in Ready.`;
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
    <div
      className="grid content-start gap-2 border-t px-5 py-4"
      data-run={run ? "" : undefined}
      data-slot="team-run"
    >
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
        <Skeleton className="size-14" shape="pill" />
        <div className="grid gap-2">
          <Skeleton className="h-6 w-28" />
          <Skeleton className="h-4 w-40" />
        </div>
      </div>
      <div className="grid content-start gap-2 border-t px-5 py-4">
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

export function Team({ api, holds, loop, pause, coordinator }: ShellContext) {
  const now = useNow();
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
      // The read names the Project it runs for (review R1): the one selected at this call,
      // not the mutable one a switch moves while the read is in flight.
      const { agents: rows, revision } = await readTeam(selectedProject());
      // An older daemon answers without a list; the cards then show what the snapshot has.
      setTeam({ status: "ready", agents: rows ?? [], ...(revision ? { revision } : {}) });
    } catch (e) {
      setTeam({ status: "error", error: message(e) });
    }
  }, []);
  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  // The roles order the groups (MET-1081). A failed read or an older daemon: the presets.
  const [roles, setRoles] = useState<Role[]>();
  useEffect(() => {
    let live = true;
    void readRoles(selectedProject()).then(
      (answer) => {
        if (live && Array.isArray(answer?.roles) && answer.roles.length > 0) setRoles(answer.roles);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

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
  // until both leave (MET-61). The role groups stack in one list (MET-1081), so the groups
  // above a pinned card hold too: a live roster change never moves the pinned card, even
  // when a teammate joins a group above it, and an agent that changes role moves to its
  // new group only at release — while every card still renders its latest live state. An
  // open menu counts as focus, so a save never moves a card.
  const groups = useMemo(() => snapshot && roleGroups(snapshot.agents, roles), [snapshot, roles]);
  const { shown, rowProps, pinned } = usePin<AgentView, RoleGroup>(
    groups,
    (agent) => agent.name,
    // Order only (review R3): a held card renders its latest live state, so a run start
    // or finish above an open picker shows at once instead of waiting for the release.
    PIN_STACKED,
  );
  // The layout from the last render with no pin: while a card is pinned, the groups keep
  // their order and spans from it (review R2, R3).
  const unpinnedLayout = useRef<GroupLayout | undefined>(undefined);
  const drawn = heldGroups(shown ?? [], pinned, unpinnedLayout.current);
  if (pinned.length === 0) unpinnedLayout.current = layoutOf(drawn);
  const kindOfRole = (role: string, rows: readonly AgentView[]) =>
    roles?.find((r) => r.name === role)?.kind ??
    (rows[0] === undefined ? undefined : agentKind(rows[0], roles));

  const detail = useDetailPane();
  // Set by the open member sheet while an edit is unsaved; the pane asks before it closes.
  const sheetDirty = useRef(false);
  const openAgent = (name: string) => {
    detail.open({
      id: name,
      wide: true,
      confirmClose: () =>
        !sheetDirty.current ||
        window.confirm("This member has unsaved changes. Close the sheet and lose them?"),
      // Resolved at close time, by agent id (review R3): the opener button can be replaced
      // by a live update while the pane is open, so the pane never holds the node.
      trigger: () => findOpener(name),
      render: (shell) => (
        <MemberSheet
          activity={<AgentDetail agentName={name} shell={shell} />}
          agentName={name}
          dirtyRef={sheetDirty}
          key={name}
          onChanged={() => void loadTeam()}
          shell={shell}
        />
      ),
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
  // A save sends a layer only after the owner picks one; until then the daemon's default
  // applies: the Project when one lists the repo, else the repo (MET-403, D-091).
  const layerRef = useRef<TeamLayer | undefined>(undefined);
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
  // It resolves true once the route saved the change, and false when it failed or did not
  // run, so a typed model id keeps its field open (MET-1040).
  const saveCard = useCallback(
    async (agent: AgentView, next: Draft, sendEffort = false): Promise<boolean> => {
      if (saving.current) return false;
      saving.current = true;
      // The edit began in this Project (review R1): the read, the write and the retry all
      // stay here, even if a Project switch lands while the read is in flight.
      const at = selectedProject();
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
            const read = await readTeam(at);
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
            const res = await saveTeam(rows, revision, layerRef.current, at);
            setTeam({ status: "ready", agents: res.agents ?? [] });
            noteShadowed(res.shadowed);

            setSaves((s) => ({
              ...s,
              [agent.name]: {
                kind: "saved",
                // Named at save time (MET-1068): a later layer pick never renames it.
                file:
                  layerRef.current === "global"
                    ? "~/.harnessd/config.toml"
                    : ".harnessd/config.toml",
                ...(res.syncError ? { syncError: res.syncError } : {}),
              },
            }));
            // The saved rows remain usable if the follow-up read fails.
            await readTeam(at).then(
              (saved) =>
                setTeam({
                  status: "ready",
                  agents: saved.agents ?? [],
                  ...(saved.revision ? { revision: saved.revision } : {}),
                }),
              () => {},
            );
            return true;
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
        return false;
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

  // Each card's state, once per render: the character, the lamp and the toolbar count agree.
  const stateOf = (agent: AgentView): AgentAvatarState =>
    isCoordinator(agent) && coordinator !== undefined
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
        file: save.file,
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
        {snapshot && snapshot.agents.length > 0 && (
          <span className="tabular-nums" data-slot="team-working">
            {working} of {snapshot.agents.length} working
          </span>
        )}
        <LayerPick
          showFile={false}
          disabled={team.status !== "ready"}
          layer={layer}
          onLayer={(next) => {
            setLayer(next);
            layerRef.current = next;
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
                Saved {saveStatus.name} to {saveStatus.file}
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
        <ErrorState onRetry={retry} text={`Could not load the team: ${agents.error}`} />
      )}
      {snapshot && snapshot.agents.length === 0 && (
        <div
          className="m-4 grid justify-items-start gap-4 rounded-xl border bg-card p-6 shadow-(--shadow-1)"
          data-slot="team-empty"
        >
          <AgentAvatar agentRole="coordinator" name="coordinator" size={56} state="idle" />
          <StateNote word="No teammates yet">
            The loop has no one to give Ready issues to. Add a teammate under [agents] in the repo's
            harnessd config.
          </StateNote>
          <div className="grid gap-2">
            <p className="text-meta text-muted-foreground">Roles to staff</p>
            <ul aria-label="Roles to staff" className="flex flex-wrap gap-2">
              {roleOrder(roles).map((name) => (
                <li key={name}>
                  <RoleChip agentRole={name} kind={roles?.find((r) => r.name === name)?.kind} />
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {team.status === "error" && (
        <ReadFault
          className="mx-4 mt-0 mb-2"
          compact
          onRetry={() => void loadTeam()}
          text={`The team list could not be read, so the menus stay off. ${team.error}`}
          word="Menus off"
        />
      )}
      {snapshot && snapshot.agents.length > 0 && (
        <ScrollArea className="min-h-0 flex-1">
          <div className={GRID}>
            {drawn.map((group) =>
              group.rows.length === 0 ? null : (
                <section
                  aria-labelledby={`role-group-${group.id}`}
                  className={cn(
                    "grid min-w-0 grid-cols-subgrid grid-rows-subgrid row-span-(--group-rows-1) sm:row-span-(--group-rows-2) xl:row-span-(--group-rows-3)",
                    GROUP_SPAN[group.span],
                  )}
                  data-role-group={group.id}
                  data-span={group.span}
                  key={group.id}
                  style={groupRows(group.rows.length, group.span)}
                >
                  <RoleGroupHead
                    count={group.rows.length}
                    kind={kindOfRole(group.id, group.rows)}
                    role={group.id}
                  />
                  <div className="contents">
                    {group.rows.map((agent) => {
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
                              target
                                .closest("[data-agent-menu]")
                                ?.getAttribute("data-agent-menu") === agent.name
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
                              kind={agent.kind}
                              className="row-span-2"
                              character={agent.character}
                              name={agent.name}
                              size={56}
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
                              <RoleChip agentRole={agent.role} kind={agent.kind} />
                              <span
                                className="text-meta text-muted-foreground"
                                data-slot="team-level"
                              >
                                {levelWord(rowOf(agent.name)?.level)}
                              </span>
                              <FallbackMark agent={agent} />
                              <StateLine
                                agent={agent}
                                className="min-w-0"
                                coordinator={isCoordinator(agent) ? coordinator : undefined}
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
                              onHarness={(harness) =>
                                void saveCard(agent, { harness, model: "", effort: "" })
                              }
                              onModel={(model, clearEffort) =>
                                saveCard(
                                  agent,
                                  {
                                    ...memberDraft(agent),
                                    model,
                                    ...(clearEffort ? { effort: "" } : {}),
                                  },
                                  clearEffort,
                                )
                              }
                              readOnlyOnly={isCoordinator(agent)}
                              teamReady={!savePending && rowOf(agent.name) !== undefined}
                              value={value}
                            />
                            {/* Only a failure grows the card; saving and saved read in the toolbar. */}
                            {save?.kind === "error" && (
                              <p
                                className="wrap-anywhere text-destructive-foreground text-xs"
                                role="alert"
                              >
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
                </section>
              ),
            )}
          </div>
        </ScrollArea>
      )}
    </section>
  );
}
