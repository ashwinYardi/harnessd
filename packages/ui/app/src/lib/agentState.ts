// Each teammate card's live state (D-075), from real events only — never a timer:
//
// - needs_you: the board snapshot holds one of its issues in Needs input.
// - blocked: the board snapshot holds one of its issues with a block reason.
// - working: the agent has a run in the agents event (RunView.issueKey).
// - paused: one of its runs is stopping for a pause, or it has no run while the pause or
//   loop event says paused or setup.
// - failed: the last run failed and the agent has not started another.
// - limited: no run, and a hold in the snapshot limits holds its harness; the card shows
//   the reset time (lib/limits.ts).
// - idle: none of these.
//
// Cue red wins (personas.md): needs you and blocked are the loudest facts a card can show,
// so they beat a live run. Needs input also beats a block reason on the same issue.
import type { AgentView, BoardIssue, HarnessLimit } from "@harnessd/shared";
import { agentLimit, limitText } from "./limits.ts";

export type AgentCardState =
  | "idle"
  | "working"
  | "needs_you"
  | "limited"
  | "blocked"
  | "paused"
  | "failed";

/** The loop's one-flag states the cards read: the pause event and the loop event. */
export interface LoopFlags {
  /** The pause event says paused. */
  paused: boolean;
  /** The loop event says setup (the loop has not started). */
  setup: boolean;
}

/** True when the issue is the one this agent holds, in Linear's Needs input state. */
const inNeedsInput = (issue: BoardIssue): boolean => issue.state.toLowerCase() === "needs input";

export function agentCardState(
  agent: AgentView,
  holds: readonly HarnessLimit[],
  flags: LoopFlags,
  issues: readonly BoardIssue[],
): AgentCardState {
  const held = issues.filter((issue) => issue.agent === agent.name);
  if (held.some(inNeedsInput)) return "needs_you";
  if (held.some((issue) => issue.blocked !== undefined && !inNeedsInput(issue))) return "blocked";
  if (agent.runs.some((run) => run.stopping)) return "paused";
  if (agent.runs.length > 0) return "working";
  if (agent.failed !== undefined) return "failed";
  if (agentLimit(agent, holds) !== undefined) return "limited";
  if (flags.paused || flags.setup) return "paused";
  return "idle";
}

/** The state line a card shows: the words next to the state lamp, never colour alone. */
export function agentStateText(
  agent: AgentView,
  holds: readonly HarnessLimit[],
  state: AgentCardState,
  issues: readonly BoardIssue[],
): string {
  const held = issues.filter((issue) => issue.agent === agent.name);
  if (state === "working") {
    const run = agent.runs[0];
    return run ? `Working on ${run.issueKey}` : "Working";
  }
  if (state === "needs_you") {
    const issue = held.find(inNeedsInput);
    return issue ? `Needs you on ${issue.key}` : "Needs you";
  }
  if (state === "blocked") {
    const issue = held.find((item) => item.blocked !== undefined && !inNeedsInput(item));
    return issue?.blocked ? `Blocked: ${issue.blocked}` : "Blocked";
  }
  if (state === "failed" && agent.failed !== undefined)
    return `Run failed on ${agent.failed.issueKey}`;
  if (state === "limited") {
    const hold = agentLimit(agent, holds);
    return hold ? limitText(hold) : "Limited";
  }
  return agentStateWord(state);
}

/** The one word every state lamp pairs with (personas.md): the shape-plus-word rule. */
export function agentStateWord(state: AgentCardState): string {
  switch (state) {
    case "working":
      return "Working";
    case "needs_you":
      return "Needs you";
    case "failed":
      return "Run failed";
    case "limited":
      return "Limited";
    case "blocked":
      return "Blocked";
    case "paused":
      return "Paused";
    default:
      return "Idle";
  }
}
