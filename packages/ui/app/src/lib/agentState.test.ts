// The card's live state comes from real events only (D-075): a run in the agents event, a
// hold in the snapshot limits, the pause and loop states, and the board's own marks — an
// issue the agent holds in Needs input is needs you, an issue with a block reason is
// blocked. No timer picks a state.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentView, BoardIssue, HarnessLimit } from "@harnessd/shared";
import { agentCardState, agentStateText, agentStateWord } from "./agentState.ts";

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

const issue = (over: Partial<BoardIssue> = {}): BoardIssue =>
  ({
    id: "demo-41",
    key: "MET-41",
    title: "Board API reads open issues from Linear",
    state: "In Progress",
    priority: 3,
    labels: [],
    url: "https://linear.app/demo/issue/MET-41",
    blockedBy: [],
    updatedAt: "2026-11-30T10:00:00.000Z",
    // The board marks the issue with the agent that holds it (packages/daemon/src/server/ui.ts).
    agent: "backend",
    ...over,
  }) as BoardIssue;

const LIMIT: HarnessLimit = {
  harness: "claude-code",
  until: "2026-11-30T18:37:00.000Z",
  backoff: false,
};

const RUNNING = { paused: false, setup: false };

test("a run in the agents event is working, named by its issue key", () => {
  const a = agent([{}]);
  assert.equal(agentCardState(a, [], RUNNING, []), "working");
  assert.equal(agentStateText(a, [], "working", []), "Working on MET-41");
});

test("an issue the agent holds in Needs input is needs you, and cue wins over a live run", () => {
  const a = agent([{}]);
  const held = [issue({ state: "Needs input" })];
  assert.equal(agentCardState(a, [], RUNNING, held), "needs_you");
  assert.equal(agentStateText(a, [], "needs_you", held), "Needs you on MET-41");
  // Another agent's issue never cues this card.
  assert.equal(agentCardState(a, [], RUNNING, [issue({ agent: "frontend" })]), "working");
});

test("an issue the agent holds with a block reason is blocked, with the reason as the word", () => {
  const a = agent([{}]);
  const held = [issue({ state: "In Review", blocked: "touches protected paths" })];
  assert.equal(agentCardState(a, [], RUNNING, held), "blocked");
  assert.equal(agentStateText(a, [], "blocked", held), "Blocked: touches protected paths");
});

test("a blocked issue that sits in Needs input is needs you, not blocked", () => {
  const a = agent([{}]);
  const held = [issue({ state: "Needs input", blocked: "touches protected paths" })];
  assert.equal(agentCardState(a, [], RUNNING, held), "needs_you");
});

test("a run stopping for the pause is paused, even while a hold sits on the harness", () => {
  const a = agent([{ stopping: true }]);
  assert.equal(agentCardState(a, [LIMIT], RUNNING, []), "paused");
});

test("the teammate lamp reads Paused while its run is stopping for pause", () => {
  const a = agent([{ stopping: true }]);
  const state = agentCardState(a, [], RUNNING, []);
  assert.equal(agentStateText(a, [], state, []), "Paused");
});

test("no run and a hold on the agent's harness is limited, with the reset time", () => {
  const a = agent([]);
  assert.equal(agentCardState(a, [LIMIT], RUNNING, []), "limited");
  assert.match(agentStateText(a, [LIMIT], "limited", []), / limited until /);
});

test("a hold on another harness does not limit an idle agent", () => {
  const a = agent([], "codex");
  assert.equal(agentCardState(a, [LIMIT], RUNNING, []), "idle");
  assert.equal(agentStateText(a, [], "idle", []), "Idle");
});

test("no run while the loop is paused or in setup is paused", () => {
  const a = agent([]);
  assert.equal(agentCardState(a, [], { ...RUNNING, paused: true }, []), "paused");
  assert.equal(agentCardState(a, [], { ...RUNNING, setup: true }, []), "paused");
  assert.equal(agentStateText(a, [], "paused", []), "Paused");
});

test("a limited hold expired past now still counts: the daemon drops it on its next tick", () => {
  // The holds the shell passes are already filtered to those in force; agentState takes
  // them as given, so the card shows what the snapshot said.
  const a = agent([]);
  assert.equal(agentCardState(a, [LIMIT], RUNNING, []), "limited");
});

test("every state pairs its lamp with a word, never colour alone (personas.md)", () => {
  assert.deepEqual(
    {
      working: agentStateWord("working"),
      needs_you: agentStateWord("needs_you"),
      limited: agentStateWord("limited"),
      blocked: agentStateWord("blocked"),
      paused: agentStateWord("paused"),
      idle: agentStateWord("idle"),
    },
    {
      working: "Working",
      needs_you: "Needs you",
      limited: "Limited",
      blocked: "Blocked",
      paused: "Paused",
      idle: "Idle",
    },
  );
});

test("a failed run ranks below cues and active work, above a limit or pause", () => {
  const failed = { issueKey: "MET-42", at: "2026-11-30T10:00:00.000Z" };
  const idle = { ...agent([]), failed };
  const working = { ...agent([{}]), failed };
  const stopping = { ...agent([{ stopping: true }]), failed };
  const flags = { ...RUNNING, paused: true };
  assert.equal(agentCardState(idle, [LIMIT], flags, []), "failed");
  assert.equal(agentCardState(working, [LIMIT], flags, []), "working");
  assert.equal(agentCardState(stopping, [LIMIT], flags, []), "paused");
  assert.equal(
    agentCardState(stopping, [LIMIT], flags, [issue({ blocked: "blocked" })]),
    "blocked",
  );
  assert.equal(
    agentCardState(stopping, [LIMIT], flags, [issue({ state: "Needs input" })]),
    "needs_you",
  );
  assert.equal(agentStateText(idle, [LIMIT], "failed", []), "Run failed on MET-42");
  assert.equal(agentStateWord("failed"), "Run failed");
});
