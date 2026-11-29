// The card's live state comes from real events only (MET-305): a run in the agents event,
// a hold in the snapshot limits, the pause and loop states. No timer picks a state.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentView, HarnessLimit } from "@harnessd/shared";
import { agentCardState, agentStateText } from "./agentState.ts";

const RUN = {
  issueKey: "MET-41",
  title: "Board API reads open issues from Linear",
  startedAt: "2026-11-30T10:00:00.000Z",
  budgetMs: 1_800_000,
  tokens: 1500,
  stopping: false,
};

const agent = (runs: Partial<typeof RUN>[], harness = "claude-code"): AgentView =>
  ({
    name: "backend",
    role: "backend",
    harness,
    runs: runs.map((r) => ({ ...RUN, ...r })),
  }) as AgentView;

const LIMIT: HarnessLimit = {
  harness: "claude-code",
  until: "2026-11-30T18:37:00.000Z",
  backoff: false,
};

const RUNNING = { paused: false, setup: false };

test("a run in the agents event is working, named by its issue key", () => {
  const a = agent([{}]);
  assert.equal(agentCardState(a, [], RUNNING), "working");
  assert.equal(agentStateText(a, [], "working"), "Working on MET-41");
});

test("a run stopping for the pause is waiting, even while a hold sits on the harness", () => {
  const a = agent([{ stopping: true }]);
  assert.equal(agentCardState(a, [LIMIT], RUNNING), "waiting");
  assert.equal(agentStateText(a, [LIMIT], "waiting"), "Stopping for pause");
});

test("no run and a hold on the agent's harness is limited, with the reset time", () => {
  const a = agent([]);
  assert.equal(agentCardState(a, [LIMIT], RUNNING), "limited");
  assert.match(agentStateText(a, [LIMIT], "limited"), / limited until /);
});

test("a hold on another harness does not limit an idle agent", () => {
  const a = agent([], "codex");
  assert.equal(agentCardState(a, [LIMIT], RUNNING), "idle");
  assert.equal(agentStateText(a, [LIMIT], "idle"), "Idle");
});

test("no run while the loop is paused or in setup is waiting", () => {
  const a = agent([]);
  assert.equal(agentCardState(a, [], { ...RUNNING, paused: true }), "waiting");
  assert.equal(agentCardState(a, [], { ...RUNNING, setup: true }), "waiting");
  assert.equal(agentStateText(a, [], "waiting"), "Waiting");
});

test("a limited hold expired past now still counts: the daemon drops it on its next tick", () => {
  // The holds the shell passes are already filtered to those in force; agentState takes
  // them as given, so the card shows what the snapshot said.
  const a = agent([]);
  assert.equal(agentCardState(a, [LIMIT], RUNNING), "limited");
});
