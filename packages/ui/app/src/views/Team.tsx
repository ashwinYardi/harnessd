// The team: each agent's run — task, latest action, elapsed time, budget used and tokens
// (MET-18, MET-303 renames the view). Live changes apply in place; the row under the pointer
// or focus keeps its place (MET-61). The selected agent's runs open in the detail pane.
import type { AgentView, HarnessId, HarnessLimit, RunView } from "@harnessd/shared";
import { ChevronRightIcon } from "lucide-react";
import { useMemo } from "react";
import { HarnessName } from "../components/service-logo.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Card } from "../components/ui/card.tsx";
import { ScrollArea } from "../components/ui/scroll-area.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { type RowProps, usePin } from "../hooks/usePin.ts";
import { cn } from "../lib/cn.ts";
import { budgetText, budgetUsed, duration, tokens } from "../lib/format.ts";
import { agentLimit, limitText } from "../lib/limits.ts";
import type { ShellContext } from "../lib/route.ts";
import { useDetailPane } from "../shell/DetailPane.tsx";
import { EmptyState, ErrorState, ViewToolbar } from "./common.tsx";

/** Past this share of its budget a run is marked, so a timeout is no surprise. */
const BUDGET_WARN = 0.8;

function Budget({ run, now }: { run: RunView; now: Date }) {
  const used = budgetUsed(run.startedAt, run.budgetMs, now);
  const pct = Math.round(used * 100);
  const warn = used >= BUDGET_WARN;
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden="true" className="h-1.5 w-20 overflow-hidden rounded-full bg-accent">
        <span
          className={cn("block h-full rounded-full", warn ? "bg-warning" : "bg-primary")}
          style={{ width: `${Math.min(100, pct)}%` }}
        />
      </span>
      <span
        className={cn(
          "w-10 text-right tabular-nums",
          warn && "font-medium text-warning-foreground",
        )}
      >
        {pct}%
      </span>
      <span className="text-muted-foreground">of {budgetText(run.budgetMs)}</span>
    </span>
  );
}

/** One table row: a run, or the Idle row of an agent with no runs. */
interface AgentRow {
  key: string;
  run: RunView | null;
}

interface AgentGroup {
  id: string;
  agent: AgentView;
  rows: AgentRow[];
}

const rowKey = (row: AgentRow) => row.key;
/** The agents' rows stack in one table, so a change above a pinned row holds too. */
const STACKED = { stacked: true };

/** An agent's opener button, found in the live DOM by its stable agent id (review R3):
 *  a live update can rebuild the row that held the button, so the pane looks the opener
 *  up when it closes instead of holding a node that may already be disconnected. */
function findOpener(name: string): HTMLElement | null {
  for (const button of document.querySelectorAll<HTMLElement>("[data-agent-opener]")) {
    if (button.getAttribute("data-agent-opener") === name) return button;
  }
  return null;
}

function toGroups(agents: readonly AgentView[]): AgentGroup[] {
  return agents.map((agent) => ({
    id: agent.name,
    agent,
    rows:
      agent.runs.length > 0
        ? agent.runs.map((run) => ({ key: `${agent.name}/${run.issueKey}`, run }))
        : [{ key: agent.name, run: null }],
  }));
}

function AgentName({
  agent,
  rows,
  selected,
  onSelect,
}: {
  agent: AgentView;
  rows: number;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <th
      className="px-3 py-2.5 text-left align-top font-medium md:px-4"
      rowSpan={Math.max(1, rows)}
      scope="row"
    >
      <button
        aria-label={`Show ${agent.name}'s runs`}
        aria-expanded={selected}
        className={cn(
          "-mx-1 flex flex-col items-start gap-0.5 rounded-sm px-1 py-0.5 text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          selected && "bg-accent text-foreground",
        )}
        data-agent-opener={agent.name}
        onClick={() => onSelect()}
        type="button"
      >
        <span className="flex items-center gap-1 text-sm">
          {agent.name}
          <ChevronRightIcon aria-hidden="true" className="size-3 text-muted-foreground" />
        </span>
        <span className="flex items-center gap-1 font-normal text-muted-foreground text-xs">
          {agent.role === agent.name ? "" : `${agent.role}, `}
          <HarnessName harness={agent.harness} />
        </span>
      </button>
    </th>
  );
}

function AgentRows({
  group,
  limits,
  live,
  now,
  rowProps,
  onSelect,
  selected,
}: {
  group: AgentGroup;
  /** Holds in force. */
  limits: readonly HarnessLimit[];
  /** Keys of the rows in the newest snapshot. A pinned run not in it has ended. */
  live: ReadonlySet<string>;
  now: Date;
  rowProps: RowProps;
  selected: boolean;
  onSelect: () => void;
}) {
  const { agent } = group;
  // A pinned run that ended keeps its row; the agent is not also shown Idle below it. A pinned
  // Idle row keeps its place when the agent starts a run, until the pointer and focus leave.
  const idleBelowRun = (r: AgentRow, i: number) =>
    !r.run && live.has(r.key) && group.rows.slice(0, i).some((above) => above.run);
  const rows = group.rows.filter((r, i) => !idleBelowRun(r, i));
  return (
    <>
      {rows.map(({ key, run }, i) => {
        const name = i === 0 && (
          <AgentName agent={agent} onSelect={onSelect} rows={rows.length} selected={selected} />
        );
        if (!run) {
          // A held harness says why the agent is idle (MET-70): a quiet state, not an error.
          const hold = agentLimit(agent, limits);
          return (
            <tr className="border-t" key={key} {...rowProps(key)}>
              {name}
              <td className="truncate px-3 py-2.5 text-muted-foreground md:px-4">
                {hold ? limitText(hold) : "Idle"}
              </td>
            </tr>
          );
        }
        const ended = !live.has(key);
        return (
          <tr
            className={cn("border-t", run.stopping && !ended && "bg-warning-surface")}
            key={key}
            {...rowProps(key)}
          >
            {name}
            <td className="max-w-0 px-3 py-2.5 align-top md:px-4">
              <span className="flex items-baseline gap-2">
                <span className="shrink-0 font-mono text-muted-foreground text-xs">
                  {run.issueKey}
                </span>
                <span className="truncate">{run.title}</span>
              </span>
              <span
                className={cn(
                  "flex min-w-0 items-center gap-1.5 overflow-hidden font-mono text-muted-foreground text-xs",
                  run.stopping && !ended && "text-warning-foreground",
                )}
              >
                <HarnessName
                  harness={run.harness ?? agent.harness}
                  className="shrink-0 font-sans"
                />
                {run.switchReason !== undefined && run.harness !== agent.harness && (
                  <span className="hidden shrink-0 sm:inline">· {run.switchReason}</span>
                )}
                <span className="truncate">
                  {ended
                    ? "Ended"
                    : run.stopping
                      ? "Stopping for pause"
                      : (run.lastAction ?? "Starting")}
                </span>
              </span>
            </td>
            <td className="hidden px-4 py-2.5 text-right align-top tabular-nums md:table-cell">
              {!ended && duration(now.getTime() - Date.parse(run.startedAt))}
            </td>
            <td className="hidden px-4 py-2.5 align-top text-xs lg:table-cell">
              {!ended && <Budget now={now} run={run} />}
            </td>
            <td className="hidden px-4 py-2.5 text-right align-top tabular-nums lg:table-cell">
              {tokens(run.tokens)}
            </td>
          </tr>
        );
      })}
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
      <p className="flex min-w-0 items-center gap-1.5 font-mono text-muted-foreground text-xs">
        <HarnessName harness={run.harness ?? agentHarness} className="shrink-0 font-sans" />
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

/** The detail pane's content for one agent: its current run, then its recent runs (MET-303). */
function AgentDetail({ agentName, shell }: { agentName: string; shell: ShellContext }) {
  const snapshot = shell.api.agents.status === "ready" ? shell.api.agents.data : undefined;
  const agent = snapshot?.agents.find((a) => a.name === agentName);
  const now = shell.now;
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
          <RunDetail agentHarness={agent.harness} key={run.issueKey} now={now} run={run} />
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

export function Team({ api, holds, now }: ShellContext) {
  const agents = api.agents;
  const limits: readonly HarnessLimit[] = holds;
  const retry = api.retry.agents;
  const snapshot = agents.status === "ready" ? agents.data : undefined;
  const groups = useMemo(() => snapshot && toGroups(snapshot.agents), [snapshot]);
  const { shown: rows, rowProps } = usePin(groups, rowKey, STACKED);
  const live = useMemo(() => new Set(groups?.flatMap((g) => g.rows.map(rowKey))), [groups]);
  const running = snapshot?.agents.reduce((n, a) => n + a.runs.length, 0) ?? 0;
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

  return (
    <section
      aria-busy={agents.status === "loading"}
      aria-label="Team"
      className="flex min-h-0 flex-1 flex-col"
    >
      <ViewToolbar>
        {snapshot && (
          <Badge variant={running > 0 ? "success" : "secondary"}>
            {running} of {snapshot.maxConcurrent} running
          </Badge>
        )}
      </ViewToolbar>
      {agents.status === "loading" && !snapshot && (
        <div className="flex flex-col gap-2 px-4" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton className="h-12" shape="card" key={i} />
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
      {snapshot && snapshot.agents.length > 0 && (
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4">
            <Card className="overflow-hidden">
              <table className="w-full table-fixed border-collapse text-sm">
                <thead className="bg-muted/72 text-muted-foreground text-xs">
                  <tr>
                    <th className="w-28 px-4 py-2 text-left font-medium md:w-44" scope="col">
                      Agent
                    </th>
                    <th className="px-4 py-2 text-left font-medium" scope="col">
                      Task
                    </th>
                    <th
                      className="hidden w-24 px-4 py-2 text-right font-medium md:table-cell"
                      scope="col"
                    >
                      Elapsed
                    </th>
                    <th
                      className="hidden w-56 px-4 py-2 text-left font-medium lg:table-cell"
                      scope="col"
                    >
                      Budget used
                    </th>
                    <th
                      className="hidden w-20 px-4 py-2 text-right font-medium lg:table-cell"
                      scope="col"
                    >
                      Tokens
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows?.map((group) => (
                    <AgentRows
                      group={group}
                      key={group.id}
                      limits={limits}
                      live={live}
                      now={now}
                      onSelect={() => openAgent(group.agent.name)}
                      rowProps={rowProps}
                      selected={detail.id === group.agent.name}
                    />
                  ))}
                </tbody>
              </table>
            </Card>
          </div>
        </ScrollArea>
      )}
    </section>
  );
}
