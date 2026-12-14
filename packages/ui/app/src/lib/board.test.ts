import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentView, BoardIssue, HarnessLimit } from "@harnessd/shared";
import {
  applyPendingMoves,
  type Column,
  cardFoot,
  compareBoardOrder,
  confirmPendingMoves,
  type DropRect,
  dropIndex,
  dropMove,
  dropPendingMove,
  groupBoard,
  moveConfirmed,
  type PendingMove,
  railVariant,
  readyMenuMoves,
  tokenCount,
  tokenTooltip,
} from "./board.ts";

const issue = (key: string, state: string, extra: Partial<BoardIssue> = {}): BoardIssue => ({
  id: key,
  key,
  title: key,
  state,
  priority: 3,
  labels: [],
  url: `https://linear.test/${key}`,
  blockedBy: [],
  updatedAt: "2026-11-20T09:00:00.000Z",
  ...extra,
});

test("groupBoard puts Needs input and Blocked first, then each state in flow order", () => {
  const columns = groupBoard([
    issue("MET-1", "Done"),
    issue("MET-2", "Ready"),
    issue("MET-3", "Needs input"),
    issue("MET-4", "In Review", { blocked: "touches protected paths" }),
    issue("MET-5", "in progress"),
    issue("MET-6", "Backlog"),
    issue("MET-7", "Triage"),
  ]);
  assert.deepEqual(
    columns.map((c) => [c.id, c.title, c.issues.map((i) => i.key)]),
    [
      ["needs-you", "Needs you", ["MET-3", "MET-4"]],
      ["backlog", "Backlog", ["MET-6", "MET-7"]],
      ["ready", "Ready", ["MET-2"]],
      ["in-progress", "In Progress", ["MET-5"]],
      ["in-review", "In Review", []],
      ["done", "Done", ["MET-1"]],
    ],
  );
});

test("groupBoard orders each column by the queue order: sortOrder, priority, age, key (D-050)", () => {
  const columns = groupBoard([
    issue("MET-4", "Ready", { sortOrder: 3, priority: 1, updatedAt: "2026-11-20T08:00:00.000Z" }),
    issue("MET-1", "Ready", { sortOrder: 3, priority: 2, updatedAt: "2026-11-20T09:00:00.000Z" }),
    issue("MET-9", "Ready", { sortOrder: 2, priority: 4, updatedAt: "2026-11-25T09:00:00.000Z" }),
    issue("MET-2", "Ready", { priority: 1, updatedAt: "2026-11-20T09:00:00.000Z" }),
    issue("MET-5", "Ready", { priority: 3, updatedAt: "2026-11-18T09:00:00.000Z" }),
  ]);
  // Manual order first (MET-9 above the sortOrder-3 pair); the pair splits by priority;
  // no sortOrder sorts last (MET-2's priority before MET-5's age).
  assert.deepEqual(
    columns.find((c) => c.id === "ready")?.issues.map((i) => i.key),
    ["MET-9", "MET-4", "MET-1", "MET-2", "MET-5"],
  );
});

test("a card with no sortOrder goes last, then priority, then age", () => {
  const a = issue("MET-1", "Done", { priority: 3, updatedAt: "2026-11-20T09:00:00.000Z" });
  const b = issue("MET-2", "Done", { priority: 1, updatedAt: "2026-11-25T09:00:00.000Z" });
  const c = issue("MET-3", "Done", { priority: 1, updatedAt: "2026-11-20T09:00:00.000Z" });
  assert.deepEqual(
    [a, b, c].sort(compareBoardOrder).map((i) => i.key),
    ["MET-3", "MET-2", "MET-1"],
  );
  const older = issue("MET-4", "Done", { priority: 3, updatedAt: "2026-11-01T09:00:00.000Z" });
  assert.deepEqual(
    [a, older].sort(compareBoardOrder).map((i) => i.key),
    ["MET-4", "MET-1"],
  );
});

test("groupBoard keeps a column that is already in queue order as it was given", () => {
  const columns = groupBoard([issue("MET-2", "Ready"), issue("MET-9", "Ready")]);
  assert.deepEqual(
    columns.find((c) => c.id === "ready")?.issues.map((i) => i.key),
    ["MET-2", "MET-9"],
  );
});

test("the card shows one compact token count and a tooltip that splits it", () => {
  const sum = { input: 1_250_000, cached: 5_990_000, output: 160_000 };
  assert.equal(tokenCount(sum), "7.4M tok");
  assert.equal(tokenTooltip(sum), "Input 1.3M · Cached 6.0M · Output 160k");
  assert.equal(tokenCount({ input: 0, cached: 0, output: 0 }), "0 tok");
});

const moved = (
  key: string,
  state: string,
  after: string | null | undefined,
  sequence = 1,
): PendingMove => ({
  key,
  state,
  ...(after === undefined ? {} : { after }),
  card: issue(key, "Backlog", { updatedAt: "2026-11-20T09:00:00.000Z" }),
  sequence,
});

test("applyPendingMoves moves the card at once, to the top of Ready with after null", () => {
  const columns = groupBoard([
    issue("MET-2", "Ready"),
    issue("MET-1", "Backlog"),
    issue("MET-3", "Ready"),
  ]);
  const out = applyPendingMoves(columns, [moved("MET-1", "Ready", null)]);
  const ready = out.find((c) => c.id === "ready");
  assert.deepEqual(
    ready?.issues.map((i) => i.key),
    ["MET-1", "MET-2", "MET-3"],
  );
  assert.equal(out.find((c) => c.id === "backlog")?.issues.length, 0);
});

test("applyPendingMoves places a Ready card after the named card", () => {
  const columns = groupBoard([issue("MET-2", "Ready"), issue("MET-3", "Ready")]);
  const out = applyPendingMoves(columns, [moved("MET-1", "Ready", "MET-2")]);
  assert.deepEqual(
    out.find((c) => c.id === "ready")?.issues.map((i) => i.key),
    ["MET-2", "MET-1", "MET-3"],
  );
});

test("applyPendingMoves leaves a card without a position at the end of the target column", () => {
  const columns = groupBoard([issue("MET-2", "In Progress")]);
  const out = applyPendingMoves(columns, [moved("MET-1", "In Progress", undefined)]);
  assert.deepEqual(
    out.find((c) => c.id === "in-progress")?.issues.map((i) => i.key),
    ["MET-2", "MET-1"],
  );
});

test("applyPendingMoves pulls a card out of Needs you", () => {
  const loud = issue("MET-1", "Needs input");
  const columns = groupBoard([loud, issue("MET-2", "Backlog")]);
  const out = applyPendingMoves(columns, [
    { key: "MET-1", state: "Backlog", card: loud, sequence: 1 },
  ]);
  assert.equal(out.find((c) => c.id === "needs-you")?.issues.length, 0);
  assert.deepEqual(
    out.find((c) => c.id === "backlog")?.issues.map((i) => i.key),
    ["MET-2", "MET-1"],
  );
});

test("applyPendingMoves applies in move order, so the latest reorder wins (R1)", () => {
  const columns = groupBoard([issue("MET-2", "Ready"), issue("MET-3", "Ready")]);
  // An older entry listed after a newer one still applies first.
  const out = applyPendingMoves(columns, [
    { ...moved("MET-3", "Ready", null, 1), key: "MET-3" },
    moved("MET-2", "Ready", null, 2),
  ]);
  assert.deepEqual(
    out.find((c) => c.id === "ready")?.issues.map((i) => i.key),
    ["MET-2", "MET-3"],
  );
});

test("a pending card a snapshot lacks stays on screen from the stored copy", () => {
  // The board has no MET-1 any more, yet the overlay still shows it in Ready.
  const columns = groupBoard([issue("MET-2", "Ready")]);
  const out = applyPendingMoves(columns, [moved("MET-1", "Ready", null)]);
  assert.deepEqual(
    out.find((c) => c.id === "ready")?.issues.map((i) => i.key),
    ["MET-1", "MET-2"],
  );
});

test("a move in flight never confirms, an unrelated edit cannot snap it back (R2)", () => {
  const move = moved("MET-1", "Ready", null);
  // The snapshot already carries a newer timestamp, but the POST is still in flight.
  const newer = issue("MET-1", "Backlog", { updatedAt: "2026-11-20T09:05:00.000Z" });
  assert.equal(moveConfirmed(move, [newer]), false);
  assert.equal(confirmPendingMoves(new Map([["MET-1", move]]), [newer]).size, 1);
  // And the card still sits in its old column in that snapshot: the overlay holds there too.
  const columns = applyPendingMoves(groupBoard([newer, issue("MET-2", "Ready")]), [move]);
  assert.deepEqual(
    columns.find((c) => c.id === "ready")?.issues.map((i) => i.key),
    ["MET-1", "MET-2"],
  );
});

test("a confirming snapshot shows the persisted write result (R1, R2)", () => {
  const sent = (
    key: string,
    state: string,
    after: string | null | undefined,
    sortOrder?: number,
  ): PendingMove => ({
    ...moved(key, state, after),
    sent: true,
    result: issue(key, state, ...(sortOrder === undefined ? [] : ([{ sortOrder }] as const))),
  });
  // State-only move: the snapshot's state matching the returned one confirms it.
  assert.equal(
    moveConfirmed(sent("MET-2", "In Progress", undefined), [issue("MET-2", "In Progress")]),
    true,
  );
  // A reorder confirms at the persisted sortOrder, whatever later moves may intend.
  const board = [
    issue("MET-1", "Ready", { sortOrder: 1 }),
    issue("MET-2", "Ready", { sortOrder: 0.5 }),
  ];
  assert.equal(moveConfirmed(sent("MET-2", "Ready", null, 0.5), board), true);
  assert.equal(moveConfirmed(sent("MET-2", "Ready", null, 2), board), false);
  // A card the snapshot lacks keeps its overlay, and an unsent one never confirms.
  assert.equal(moveConfirmed(sent("MET-2", "Ready", null, 0.5), []), false);
  assert.equal(moveConfirmed(moved("MET-2", "Ready", null), board), false);
});

test("two successful reorders confirm from their persisted results: C, B, A clears both (R1)", () => {
  // Ready order A, B, C: move B to the top, then C to the top. Both POSTs succeed; the
  // first snapshot checked after that is C, B, A.
  const bTop = {
    ...moved("MET-2", "Ready", null, 1),
    sent: true,
    result: issue("MET-2", "Ready", { sortOrder: 0 }),
  };
  const cTop = {
    ...moved("MET-3", "Ready", null, 2),
    sent: true,
    result: issue("MET-3", "Ready", { sortOrder: -1 }),
  };
  const pending = new Map([
    ["MET-2", bTop],
    ["MET-3", cTop],
  ]);
  const snapshot = [
    issue("MET-3", "Ready", { sortOrder: -1 }),
    issue("MET-2", "Ready", { sortOrder: 0 }),
    issue("MET-1", "Ready", { sortOrder: 1 }),
  ];
  // A newer successful move into the same column also supersedes the older overlay.
  const kept = confirmPendingMoves(pending, snapshot);
  assert.equal(kept.size, 0);
  const columns = applyPendingMoves(groupBoard(snapshot), kept.values());
  assert.deepEqual(
    columns.find((col) => col.id === "ready")?.issues.map((i) => i.key),
    ["MET-3", "MET-2", "MET-1"],
  );
  // And an unsent older overlay survives the supersede: its POST is still in flight.
  const inFlight = new Map([
    ["MET-2", moved("MET-2", "Ready", null, 1)],
    ["MET-3", cTop],
  ]);
  assert.deepEqual([...confirmPendingMoves(inFlight, snapshot).keys()], ["MET-2"]);
});

test("confirmPendingMoves drops a sent move its snapshot has confirmed", () => {
  const a = {
    ...moved("MET-1", "Ready", null),
    sent: true,
    result: issue("MET-1", "Ready", { sortOrder: 1 }),
  };
  const b = moved("MET-2", "In Progress", undefined);
  const pending = new Map([
    ["MET-1", a],
    ["MET-2", b],
  ]);
  const kept = confirmPendingMoves(pending, [issue("MET-1", "Ready", { sortOrder: 1 })]);
  assert.deepEqual([...kept.keys()], ["MET-2"]);
  // Nothing sent, nothing dropped.
  const onlyB = new Map([["MET-2", b]]);
  assert.equal(confirmPendingMoves(onlyB, [issue("MET-2", "In Progress")]), onlyB);
});

test("dropPendingMove rolls one move back and keeps the rest", () => {
  const a = moved("MET-1", "Ready", null);
  const b = moved("MET-2", "In Progress", undefined);
  const pending = new Map([
    ["MET-1", a],
    ["MET-2", b],
  ]);
  const next = dropPendingMove(pending, "MET-1", a);
  assert.deepEqual([...next.keys()], ["MET-2"]);
  // A newer move already replaced the entry: nothing drops.
  const replaced = new Map(pending).set("MET-1", moved("MET-1", "Done", undefined));
  assert.equal(dropPendingMove(replaced, "MET-1", a), replaced);
  assert.equal(dropPendingMove(new Map(), "MET-1", a).size, 0);
});

const readyColumn = (...keys: string[]): Column[] => [
  { id: "ready", title: "Ready", issues: keys.map((k) => issue(k, "Ready")) },
];

test("dropMove sends the Ready position for the drop point", () => {
  const columns = readyColumn("MET-2", "MET-3", "MET-4");
  // Top: after null.
  assert.deepEqual(dropMove(columns, "MET-1", "ready", 0), { state: "Ready", after: null });
  // After the first card.
  assert.deepEqual(dropMove(columns, "MET-1", "ready", 1), { state: "Ready", after: "MET-2" });
  // At the end, after the last card.
  assert.deepEqual(dropMove(columns, "MET-1", "ready", 3), { state: "Ready", after: "MET-4" });
});

test("dropMove moves a Ready card within its column, or sends nothing at its own place", () => {
  const columns = readyColumn("MET-2", "MET-3", "MET-4");
  // MET-3 to the top, and to the end.
  assert.deepEqual(dropMove(columns, "MET-3", "ready", 0), { state: "Ready", after: null });
  assert.deepEqual(dropMove(columns, "MET-3", "ready", 2), { state: "Ready", after: "MET-4" });
  // Its own place: the same slot it already holds.
  assert.equal(dropMove(columns, "MET-3", "ready", 1), undefined);
});

test("dropIndex never counts the dragged card's own row (R1), so both halves of it are a no-op", () => {
  const rows: DropRect[] = [
    { key: "MET-1", top: 0, height: 10 },
    { key: "MET-2", top: 12, height: 10 },
    { key: "MET-3", top: 24, height: 10 },
  ];
  const columns = readyColumn("MET-1", "MET-2", "MET-3");
  // Dropping MET-2 on either half of its own row: the index it computes (1) is its own
  // place, and dropMove sends nothing.
  assert.equal(dropIndex(rows, "MET-2", 14), 1); // Upper half of MET-2.
  assert.equal(dropIndex(rows, "MET-2", 20), 1); // Lower half of MET-2.
  assert.equal(dropMove(columns, "MET-2", "ready", dropIndex(rows, "MET-2", 20)), undefined);
  // Dropping MET-2 below MET-3 lands after MET-3.
  assert.equal(dropIndex(rows, "MET-2", 40), 2);
  assert.deepEqual(dropMove(columns, "MET-2", "ready", dropIndex(rows, "MET-2", 40)), {
    state: "Ready",
    after: "MET-3",
  });
  // A cross-column drag counts every row: the dragged card is not in the column.
  assert.equal(dropIndex(rows, "MET-9", 40), 3);
});

test("dropMove sends only the state to the other columns", () => {
  const columns: Column[] = [
    { id: "backlog", title: "Backlog", issues: [issue("MET-1", "Backlog")] },
    { id: "in-progress", title: "In Progress", issues: [] },
  ];
  assert.deepEqual(dropMove(columns, "MET-1", "in-progress", 0), { state: "In Progress" });
  // Its own state column takes no drop.
  assert.equal(dropMove(columns, "MET-1", "backlog", 0), undefined);
  // Needs you is a view, not a state: no drop.
  assert.equal(
    dropMove(
      [...columns, { id: "needs-you", title: "Needs you", issues: [] }],
      "MET-1",
      "needs-you",
      0,
    ),
    undefined,
  );
});

const others = (...keys: string[]): BoardIssue[] => keys.map((k) => issue(k, "Ready"));

test("readyMenuMoves sends the move that changes the place (R3)", () => {
  const list = others("MET-1", "MET-2", "MET-3");
  // Move up on the second card goes to the top: after null.
  assert.deepEqual(readyMenuMoves(list, "MET-2").up, { state: "Ready", after: null });
  // Move up on a later card skips two places above: after the first.
  assert.deepEqual(readyMenuMoves(list, "MET-3").up, { state: "Ready", after: "MET-1" });
  // Move up on the first card has nowhere to go.
  assert.equal(readyMenuMoves(list, "MET-1").up, undefined);
  // Move down sends the next card's key; the last card has nowhere to go.
  assert.deepEqual(readyMenuMoves(list, "MET-1").down, { state: "Ready", after: "MET-2" });
  assert.deepEqual(readyMenuMoves(list, "MET-2").down, { state: "Ready", after: "MET-3" });
  assert.equal(readyMenuMoves(list, "MET-3").down, undefined);
  // Move to top is always after null.
  assert.deepEqual(readyMenuMoves(list, "MET-3").top, { state: "Ready", after: null });
  // A card the column does not hold gets no reorder moves.
  const moves = readyMenuMoves(list, "MET-9");
  assert.deepEqual(moves, { top: { state: "Ready", after: null } });
});

// --- the rail variants and the card foot (MET-328) -----------------------------

test("railVariant names the board grid each rail state draws (MET-328)", () => {
  assert.equal(railVariant(false, false), "closed");
  assert.equal(railVariant(true, false), "backlog");
  assert.equal(railVariant(false, true), "done");
  assert.equal(railVariant(true, true), "both");
});

const NOW = new Date(2026, 10, 30, 9, 30);
const AHEAD = new Date(2026, 10, 30, 9, 50).toISOString();
const AGO = (m: number) => new Date(2026, 10, 30, 9, 30 - m).toISOString();

const view = (over: Partial<AgentView>): AgentView => ({
  name: "backend",
  role: "backend",
  harness: "opencode",
  runs: [],
  ...over,
});

const run = (over: Record<string, unknown> = {}) => ({
  issueKey: "MET-41",
  title: "Board API reads open issues from Linear",
  startedAt: AGO(14),
  budgetMs: 30 * 60_000,
  tokens: 412_000,
  stopping: false,
  ...over,
});

const hold = (harness: HarnessLimit["harness"]): HarnessLimit[] => [
  { harness, until: AHEAD, backoff: false },
];

test("cardFoot gives a card with no agent, or one the roster lacks, no avatar row", () => {
  assert.equal(cardFoot(issue("MET-1", "Ready"), [view({})], [], NOW), undefined);
  const offRoster = issue("MET-1", "Ready", { agent: "ghost" });
  assert.equal(cardFoot(offRoster, [view({})], [], NOW), undefined);
});

test("cardFoot carries a Project role's kind, so its avatar wears the kind's gel (D-101)", () => {
  const blocked = issue("MET-53", "In Review", { agent: "auditor", blocked: "protected paths" });
  const roster = [view({ name: "auditor", role: "audit", kind: "reviewer" })];
  assert.deepEqual(cardFoot(blocked, roster, [], NOW), {
    name: "auditor",
    role: "audit",
    kind: "reviewer",
    state: "blocked",
    time: undefined,
  });
});

test("cardFoot shows the teammate waiting on a Needs you card, with no time text", () => {
  const asking = issue("MET-16", "Needs input", { agent: "backend" });
  assert.deepEqual(cardFoot(asking, [view({})], [], NOW), {
    name: "backend",
    role: "backend",
    state: "needs_you",
    time: undefined,
  });
  const blocked = issue("MET-52", "In Review", { agent: "reviewer", blocked: "protected paths" });
  assert.deepEqual(cardFoot(blocked, [view({ name: "reviewer", role: "reviewer" })], [], NOW), {
    name: "reviewer",
    role: "reviewer",
    state: "blocked",
    time: undefined,
  });
});

test("cardFoot reads a live run as the elapsed time of that issue's run", () => {
  const working = issue("MET-41", "In Progress", { agent: "backend" });
  assert.deepEqual(cardFoot(working, [view({ runs: [run()] })], [], NOW), {
    name: "backend",
    role: "backend",
    state: "working",
    time: "14m",
  });
  // A run a pause is stopping keeps its elapsed clock and shows the held face.
  const stopping = cardFoot(working, [view({ runs: [run({ stopping: true })] })], [], NOW);
  assert.equal(stopping?.state, "paused");
  assert.equal(stopping?.time, "14m");
  // A run on another issue does not count: the agent is idle on this card.
  const elsewhere = cardFoot(working, [view({ runs: [run({ issueKey: "MET-42" })] })], [], NOW);
  assert.deepEqual(elsewhere, { name: "backend", role: "backend", state: "idle", time: undefined });
});

test("cardFoot says Held until the reset time when a hold is on the run's harness", () => {
  const held = issue("MET-50", "In Review", { agent: "qa" });
  const qa = view({ name: "qa", role: "qa", harness: "codex", runs: [run()] });
  assert.deepEqual(cardFoot(held, [qa], hold("codex"), NOW), {
    name: "qa",
    role: "qa",
    state: "limited",
    time: "Held until 09:50",
  });
  // A hold on the agent's harness, with no live run on the issue, holds the card too.
  const noRun = view({ name: "qa", role: "qa", harness: "codex", runs: [] });
  assert.deepEqual(cardFoot(held, [noRun], hold("codex"), NOW), {
    name: "qa",
    role: "qa",
    state: "limited",
    time: "Held until 09:50",
  });
  // A run on a fallback harness is not held by the harness it left (MET-81).
  const fallback = view({
    name: "qa",
    role: "qa",
    harness: "codex",
    runs: [run({ issueKey: "MET-50", harness: "claude-code" })],
  });
  assert.deepEqual(cardFoot(held, [fallback], hold("codex"), NOW), {
    name: "qa",
    role: "qa",
    state: "working",
    time: "14m",
  });
  // An expired hold shows nothing (lib/limits.ts activeLimits).
  const past = new Date(2026, 10, 30, 9, 0).toISOString();
  assert.deepEqual(
    cardFoot(held, [noRun], [{ harness: "codex", until: past, backoff: false }], NOW)?.state,
    "idle",
  );
});
