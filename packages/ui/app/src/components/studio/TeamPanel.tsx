// The Studio's Team panel (MET-326, call 14): every teammate with its live state. Each
// row has the avatar at 40 px, the name, the role, a state lamp with a word, plus the issue,
// elapsed time and tokens while working, or 'until HH:MM' while limited. The coordinator's
// state comes from its own live state (MET-315). Only stream events set a state.
import type {
  AgentView,
  BoardIssue,
  CoordinatorStateView,
  HarnessLimit,
  RoleKind,
} from "@harnessd/shared";
import type { ReactNode } from "react";
import { type AgentCardState, agentCardState, agentStateWord } from "../../lib/agentState.ts";
import { coordinatorStateText } from "../../lib/coordinator.ts";
import { tokens } from "../../lib/format.ts";
import { agentLimit } from "../../lib/limits.ts";
import { byKindOrder, isCoordinator } from "../../lib/roles.ts";
import { coordinatorCardState, localClock, span, teamWorking } from "../../lib/studio.ts";
import { AgentAvatar, AgentStateLamp, roleLabel } from "../agent-avatar.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Panel, PanelHead } from "./panel.tsx";

/** The prototype's kind order: coordinator, architect, builders, reviewer, QA, then advisors (D-075, D-109). */
const STUDIO_KIND_ORDER: readonly RoleKind[] = [
  "coordinator",
  "architect",
  "builder",
  "reviewer",
  "qa",
  "advisor",
];

interface Mate {
  agent: AgentView;
  state: AgentCardState;
  word: string;
  detail: string | undefined;
}

/** One teammate's row facts, from the agents event, the board and the holds. */
export function teamRows(
  agents: readonly AgentView[],
  holds: readonly HarnessLimit[],
  flags: { paused: boolean; setup: boolean },
  issues: readonly BoardIssue[],
  coordinator: CoordinatorStateView | undefined,
  now: Date,
): Mate[] {
  // The prototype's order: coordinator, builders (backend, frontend, then other builder
  // roles), reviewer, qa; a second teammate of a role follows its role, in roster order.
  const ordered = byKindOrder(agents, undefined, STUDIO_KIND_ORDER);
  return ordered.map((agent): Mate => {
    if (
      isCoordinator(agent) &&
      coordinator !== undefined &&
      (coordinator.state !== "idle" || agent.failed === undefined)
    ) {
      const state = coordinatorCardState(coordinator);
      return { agent, state, word: coordinatorStateText(coordinator), detail: undefined };
    }
    const state = agentCardState(agent, holds, flags, issues);
    const run = agent.runs[0];
    let detail: string | undefined;
    if (state === "working" && run) {
      detail = `${run.issueKey} · ${span(now.getTime() - Date.parse(run.startedAt))} · ${tokens(run.tokens)} tok`;
    } else if (state === "failed") {
      detail = agent.failed?.issueKey;
    } else if (state === "limited") {
      const hold = agentLimit(agent, holds);
      detail = hold ? `until ${localClock(hold.until)}` : undefined;
    } else if (state === "needs_you" || state === "blocked") {
      detail = issues.find((i) => i.agent === agent.name && i.blocked !== undefined)?.key;
    }
    return { agent, state, word: agentStateWord(state), detail };
  });
}

export function TeamPanel({
  mates,
  fault,
}: {
  mates: readonly Mate[] | undefined;
  fault?: ReactNode;
}) {
  return (
    <Panel aria-labelledby="studio-team-h" data-slot="studio-team">
      <PanelHead
        className="px-4 pt-4 pb-2"
        id="studio-team-h"
        meta={
          mates === undefined
            ? undefined
            : `${teamWorking(mates.map((m) => m.state))} of ${mates.length} working`
        }
        title="Team"
      />
      {fault && <div className="px-4 pb-2">{fault}</div>}
      {mates === undefined ? (
        // A fault with no good read stands alone: a skeleton under it would claim a load.
        !fault && (
          <div aria-hidden="true" className="grid gap-3 px-4 pt-1 pb-4">
            {[0, 1, 2, 3].map((i) => (
              <div className="flex items-center gap-3" key={i}>
                <Skeleton className="size-10" shape="pill" />
                <div className="grid flex-1 gap-1.5">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-3 w-3/4" />
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        <ul className="px-2 pt-1 pb-2">
          {mates.map((mate) => (
            <li
              className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 rounded-lg p-2 transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-muted"
              data-mate={mate.agent.name}
              data-slot="studio-mate"
              data-state={mate.state}
              key={mate.agent.name}
            >
              <AgentAvatar
                agentRole={mate.agent.role}
                kind={mate.agent.kind}
                character={mate.agent.character}
                name={mate.agent.name}
                ringEnter={false}
                size={40}
                state={mate.state}
              />
              <div className="min-w-0">
                <p className="flex items-baseline gap-2">
                  <b className="truncate font-[650]">{mate.agent.name}</b>
                  <span className="text-meta text-muted-foreground">
                    {roleLabel(mate.agent.role)}
                  </span>
                </p>
                <p className="flex min-w-0 items-center gap-1.5 text-meta">
                  <AgentStateLamp className="shrink-0" state={mate.state} text={mate.word} />
                  {mate.detail !== undefined && (
                    <span className="truncate text-muted-foreground">{mate.detail}</span>
                  )}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
