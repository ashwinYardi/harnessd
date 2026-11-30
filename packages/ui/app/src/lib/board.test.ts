import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardIssue } from "@harnessd/shared";
import {
  applyPendingMoves,
  type Column,
  compareBoardOrder,
  confirmPendingMoves,
  dropMove,
  groupBoard,
  moveConfirmed,
  type PendingMove,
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

const moved = (key: string, state: string, after: string | null | undefined): PendingMove => ({
  key,
  state,
  ...(after === undefined ? {} : { after }),
  card: issue(key, "Backlog", { updatedAt: "2026-11-20T09:00:00.000Z" }),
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
  const out = applyPendingMoves(columns, [{ key: "MET-1", state: "Backlog", card: loud }]);
  assert.equal(out.find((c) => c.id === "needs-you")?.issues.length, 0);
  assert.deepEqual(
    out.find((c) => c.id === "backlog")?.issues.map((i) => i.key),
    ["MET-2", "MET-1"],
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

test("moveConfirmed wants a snapshot with a newer updatedAt, and keeps a missing card", () => {
  const move = moved("MET-1", "Ready", null);
  const same = issue("MET-1", "Backlog", { updatedAt: "2026-11-20T09:00:00.000Z" });
  const written = issue("MET-1", "Ready", { updatedAt: "2026-11-20T09:05:00.000Z" });
  assert.equal(moveConfirmed(move, [same]), false);
  assert.equal(moveConfirmed(move, [written]), true);
  assert.equal(moveConfirmed(move, []), false);
});

test("confirmPendingMoves drops answered moves and keeps the rest", () => {
  const a = moved("MET-1", "Ready", null);
  const b = moved("MET-2", "In Progress", undefined);
  const pending = new Map([
    ["MET-1", a],
    ["MET-2", b],
  ]);
  const kept = confirmPendingMoves(pending, [
    issue("MET-1", "Ready", { updatedAt: "2026-11-20T09:05:00.000Z" }),
  ]);
  assert.deepEqual([...kept.keys()], ["MET-2"]);
  assert.equal(confirmPendingMoves(pending, [issue("MET-1", "Backlog")]), pending);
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
