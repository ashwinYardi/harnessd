// The team as teammates (MET-305, D-072): one live card per agent, in the agents snapshot's
// order — coordinator, builders, reviewer, QA. Each card carries a generated avatar with the
// live state on it, the member's harness (with its logo) and model as menus, and opens the
// member's activity in the detail pane. Live changes apply in place; one pin group holds the
// grid's visual order for the card under the pointer or focus (MET-61). The harness and model
// menus save through POST /api/team: the server's current roster, with only that member
// changed (review R1).
import type {
  AgentView,
  BoardIssue,
  CoordinatorStateView,
  HarnessCard,
  HarnessId,
  HarnessLimit,
  LogLine,
  RunView,
  TeamAgent,
} from "@harnessd/shared";
import { HARNESSES } from "@harnessd/shared";
import { ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api.ts";
import { AgentAvatar, type AgentAvatarState, AgentStateLamp } from "../components/agent-avatar.tsx";
import { HarnessName } from "../components/service-logo.tsx";
import { Badge } from "../components/ui/badge.tsx";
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
import { usePin } from "../hooks/usePin.ts";
import { agentCardState, agentStateText } from "../lib/agentState.ts";
import { cn } from "../lib/cn.ts";
import {
  coordinatorAlsoText,
  coordinatorStateText,
  requestQuestionFocus,
} from "../lib/coordinator.ts";
import { clockTime, duration, tokens } from "../lib/format.ts";
import { agentLimit, limitText } from "../lib/limits.ts";
import { hrefFor, type ShellContext } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";
import { readHarnesses, readHarnessModels, readTeam, saveTeam } from "../setupApi.ts";
import { useDetailPane } from "../shell/DetailPane.tsx";
import { EmptyState, ErrorState, ViewToolbar } from "./common.tsx";

/** The Select value for "no model": the route saves an empty model, so POST drops the key. */
const HARNESS_DEFAULT = "__harness-default__";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What one harness's model menu knows: the route's list, or why it could not be read. */
type ModelList =
  | { state: "loading" }
  | { state: "ready"; models: string[] }
  | { state: "failed"; reason: string };

/** One card's save, as the route's answer or error reported it. */
type CardSave =
  | { kind: "saving" }
  | { kind: "saved"; syncError?: string }
  | { kind: "error"; text: string };

/** A member's pending pick, until the route's answer replaces it. */
interface Draft {
  harness: HarnessId;
  model: string;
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
  if (agent.role === "coordinator" && coordinator !== undefined) {
    const waiting = coordinator?.state === "waiting" && coordinator.firstQuestionId !== undefined;
    const text = coordinatorStateText(coordinator);
    const also = coordinatorAlsoText(coordinator);
    return (
      <span
        className={cn("flex min-w-0 flex-col items-start gap-0.5", className)}
        data-agent-state={coordinator.state}
      >
        <span className="flex min-w-0 items-center gap-2 text-meta">
          <span
            aria-hidden="true"
            className={cn(
              "inline-block size-2.5 shrink-0 rounded-full",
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
      text={agentStateText(agent, holds, state, issues)}
    />
  );
}

interface CardPickProps {
  agent: AgentView;
  cards: Map<string, HarnessCard>;
  value: Draft;
  models: Record<string, ModelList>;
  onHarness: (harness: HarnessId) => void;
  onModel: (model: string) => void;
  readOnlyOnly: boolean;
  teamReady: boolean;
}

/** The two sibling menus of one card. A menu click never opens the pane (MET-305). */
function CardPicks({
  agent,
  cards,
  value,
  models,
  onHarness,
  onModel,
  readOnlyOnly,
  teamReady,
}: CardPickProps) {
  const harness = value.harness;
  const model = value.model;
  const cap = cards.get(harness)?.capabilities;
  const list = models[harness];
  const listReady = list?.state === "ready";
  // The model menu turns on from the capabilities' models kind only, never from an id.
  const modelEnabled = teamReady && cap !== undefined && listReady;

  const modelOptions = useMemo(() => {
    const ids = cap?.models.kind === "cli" && list?.state === "ready" ? list.models : [];
    const options = [HARNESS_DEFAULT, ...ids];
    // A model configured in Settings stays listed, so the menu never shows a bare value.
    if (model !== "" && !ids.includes(model)) options.push(model);
    return options;
  }, [cap, list, model]);

  return (
    <div className="flex min-w-0 items-center gap-2">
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
          className="min-w-0! flex-1 text-xs"
          size="sm"
        >
          <SelectValue>{(v: string) => <HarnessName harness={v} />}</SelectValue>
        </SelectTrigger>
        <SelectContent data-agent-menu={agent.name}>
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
      <Select
        disabled={!modelEnabled}
        onValueChange={(v) => {
          const picked = String(v);
          onModel(picked === HARNESS_DEFAULT ? "" : picked);
        }}
        value={model === "" ? HARNESS_DEFAULT : model}
      >
        <SelectTrigger
          aria-label={`Model of ${agent.name}`}
          className="min-w-0! flex-1"
          size="sm"
          title={model || "Harness default"}
        >
          <SelectValue>
            {(v: string) => (
              <span className={cn("truncate text-xs", v !== HARNESS_DEFAULT && "font-mono")}>
                {v === HARNESS_DEFAULT ? "Harness default" : v}
              </span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          className="w-max max-w-[min(22rem,calc(100vw-2rem))] min-w-(--anchor-width)"
          data-agent-menu={agent.name}
        >
          {modelOptions.map((id) => (
            <SelectItem key={id} value={id}>
              <span className={cn("wrap-anywhere text-xs", id !== HARNESS_DEFAULT && "font-mono")}>
                {id === HARNESS_DEFAULT ? "Harness default" : id}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {cap === undefined && (
        <span className="sr-only">{`${agent.name}'s harness reports no capabilities; its menus stay off.`}</span>
      )}
    </div>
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

export function Team({ api, holds, loop, pause, coordinator }: ShellContext) {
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
    | { status: "ready"; agents: TeamAgent[] }
  >({ status: "loading" });
  const loadTeam = useCallback(async () => {
    try {
      const { agents: rows } = await readTeam();
      // An older daemon answers without a list; the cards then show what the snapshot has.
      setTeam({ status: "ready", agents: rows ?? [] });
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
      (res) =>
        setModels((m) => ({
          ...m,
          [id]:
            res.models.length === 0 && res.reason !== undefined
              ? { state: "failed", reason: res.reason }
              : { state: "ready", models: res.models },
        })),
      (e: unknown) => setModels((m) => ({ ...m, [id]: { state: "failed", reason: message(e) } })),
    );
  }, []);
  const harnessesOf = useMemo(() => {
    const set = new Set<string>();
    for (const agent of snapshot?.agents ?? []) set.add(agent.harness);
    if (team.status === "ready") {
      for (const agent of team.agents) set.add(agent.harness);
    }
    return set;
  }, [snapshot, team]);
  const wantedKey = [...harnessesOf].sort().join(",");
  useEffect(() => {
    for (const id of wantedKey.split(",")) {
      if (id !== "" && cards.get(id)?.capabilities !== undefined) askModels(id);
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
      return { harness: row?.harness ?? agent.harness, model: row?.model ?? "" };
    },
    [drafts, rowOf],
  );

  const saveCard = useCallback(async (agent: AgentView, next: Draft) => {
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
        setTeam({ status: "ready", agents: fresh });
        // The whole fresh team goes out, with only this member's harness and model
        // changed (MET-305).
        const rows = fresh.map((row) =>
          row.name === agent.name
            ? { name: row.name, role: row.role, harness: next.harness, model: next.model }
            : { name: row.name, role: row.role, harness: row.harness, model: row.model },
        );
        try {
          const res = await saveTeam(rows, revision);
          setTeam({ status: "ready", agents: res.agents ?? [] });

          setSaves((s) => ({
            ...s,
            [agent.name]: { kind: "saved", ...(res.syncError ? { syncError: res.syncError } : {}) },
          }));
          // The saved rows remain usable if the follow-up read fails.
          await readTeam().then(
            (saved) => setTeam({ status: "ready", agents: saved.agents ?? [] }),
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
          ([key]) => key.endsWith(".harness") || key.endsWith(".model"),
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
  }, []);

  const running = snapshot?.agents.reduce((n, a) => n + a.runs.length, 0) ?? 0;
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
      <ViewToolbar>
        {snapshot && (
          <Badge variant={running > 0 ? "success" : "secondary"}>
            {running} of {snapshot.maxConcurrent} running
          </Badge>
        )}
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
              <span className="text-success-foreground">Saved {saveStatus.name}</span>
            )}
          </span>
        )}
      </ViewToolbar>
      {agents.status === "loading" && !snapshot && (
        <div
          aria-hidden="true"
          className="grid grid-cols-1 gap-3 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-3"
        >
          {[0, 1, 2, 3].map((i) => (
            <Skeleton className="h-28" key={i} shape="card" />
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
          <div className="grid grid-cols-1 gap-3 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-3">
            {grid?.map((agent) => {
              if (agent === undefined) return null;
              const save = saves[agent.name];
              const pin = rowProps(agent.name);
              const value = memberDraft(agent);
              const list = models[value.harness];
              return (
                <Card
                  className="flex min-w-0 flex-col gap-3 p-3"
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
                  {/* Keep the coordinator’s waiting link outside the activity button. */}
                  <div className="grid grid-cols-[72px_minmax(0,1fr)] items-start gap-x-2.5 gap-y-1">
                    <button
                      aria-expanded={detail.id === agent.name}
                      aria-label={`Show ${agent.name}'s activity`}
                      className="col-span-full -m-1 flex min-w-0 items-center gap-2.5 rounded-lg p-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                      data-agent-opener={agent.name}
                      onClick={() => openAgent(agent.name)}
                      type="button"
                    >
                      <AgentAvatar
                        agentRole={agent.role}
                        name={agent.name}
                        size={72}
                        state={
                          agent.role === "coordinator" && coordinator !== undefined
                            ? coordinatorAvatarState(coordinator)
                            : agentCardState(agent, holds, { paused, setup }, issues)
                        }
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex items-center gap-1 text-sm">
                          <span className="truncate font-medium">{agent.name}</span>
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="size-3 shrink-0 text-muted-foreground"
                          />
                        </span>
                        <span className="truncate text-muted-foreground text-xs" data-agent-role="">
                          {agent.role}
                        </span>
                      </span>
                    </button>
                    <StateLine
                      agent={agent}
                      className="col-start-2 min-w-0"
                      coordinator={agent.role === "coordinator" ? coordinator : undefined}
                      holds={holds}
                      issues={issues}
                      paused={paused}
                      setup={setup}
                    />
                  </div>
                  <CardPicks
                    agent={agent}
                    cards={cards}
                    models={models}
                    onHarness={(harness) => void saveCard(agent, { harness, model: "" })}
                    onModel={(model) => void saveCard(agent, { ...memberDraft(agent), model })}
                    readOnlyOnly={agent.role === "coordinator"}
                    teamReady={!savePending && rowOf(agent.name) !== undefined}
                    value={value}
                  />
                  {/* Only a failure grows the card; saving and saved read in the toolbar. */}
                  {save?.kind === "error" && (
                    <p className="wrap-anywhere text-destructive-foreground text-xs" role="alert">
                      {save.text}
                    </p>
                  )}
                  {list?.state === "failed" && (
                    <p className="truncate text-muted-foreground text-xs" title={list.reason}>
                      {list.reason}
                    </p>
                  )}
                </Card>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </section>
  );
}
