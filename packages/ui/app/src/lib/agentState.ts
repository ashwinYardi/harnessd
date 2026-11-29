// Each teammate card's live state (MET-305), from real events only — never a timer:
//
// - working: the agent has a run in the agents event (RunView.issueKey).
// - waiting: one of its runs is stopping for a pause, or it has no run while the pause or
//   loop event says paused or setup.
// - limited: no run, and a hold in the snapshot limits holds its harness; the card shows
//   the reset time (lib/limits.ts).
// - idle: none of these.
import type { AgentView, HarnessLimit } from "@harnessd/shared";
import { agentLimit, limitText } from "./limits.ts";

export type AgentCardState = "idle" | "working" | "waiting" | "limited";

/** The loop's one-flag states the cards read: the pause event and the loop event. */
export interface LoopFlags {
  /** The pause event says paused. */
  paused: boolean;
  /** The loop event says setup (the loop has not started). */
  setup: boolean;
}

export function agentCardState(
  agent: AgentView,
  holds: readonly HarnessLimit[],
  flags: LoopFlags,
): AgentCardState {
  if (agent.runs.some((run) => run.stopping)) return "waiting";
  if (agent.runs.length > 0) return "working";
  if (agentLimit(agent, holds) !== undefined) return "limited";
  if (flags.paused || flags.setup) return "waiting";
  return "idle";
}

/** The state line a card shows: the words next to the state dot, never colour alone. */
export function agentStateText(
  agent: AgentView,
  holds: readonly HarnessLimit[],
  state: AgentCardState,
): string {
  if (state === "working") {
    const run = agent.runs[0];
    return run ? `Working on ${run.issueKey}` : "Working";
  }
  if (state === "limited") {
    const hold = agentLimit(agent, holds);
    return hold ? limitText(hold) : "Limited";
  }
  if (state === "waiting") {
    const stopping = agent.runs.some((run) => run.stopping);
    return stopping ? "Stopping for pause" : "Waiting";
  }
  return "Idle";
}
