// Groups board issues into the columns the UI shows, and applies the pending moves of the
// optimistic write path: the overlay wins over every snapshot until the route answers
// (D-073), and the column order is the daemon's queue order so the screen matches what the
// loop picks next (D-006, D-050).
import type { BoardIssue, TokenSum } from "@harnessd/shared";
import { tokens } from "./format.ts";

export type ColumnId = "needs-you" | "backlog" | "ready" | "in-progress" | "in-review" | "done";

export interface Column {
  id: ColumnId;
  title: string;
  issues: BoardIssue[];
}

const STATE_COLUMNS: ReadonlyArray<[ColumnId, string]> = [
  ["backlog", "Backlog"],
  ["ready", "Ready"],
  ["in-progress", "In Progress"],
  ["in-review", "In Review"],
  ["done", "Done"],
];

/** True for issues a human must act on: Needs input, or Blocked at the merge gate. */
export function needsYou(issue: BoardIssue): boolean {
  return issue.blocked !== undefined || issue.state.toLowerCase() === "needs input";
}

/** One compact count for a card, such as "7.4M tok". */
export function tokenCount(sum: TokenSum): string {
  return `${tokens(sum.input + sum.cached + sum.output)} tok`;
}

/** The tooltip that splits the count into its three parts. */
export function tokenTooltip(sum: TokenSum): string {
  return `Input ${tokens(sum.input)} · Cached ${tokens(sum.cached)} · Output ${tokens(sum.output)}`;
}

/**
 * The daemon's queue order, on the board (D-050): Linear's manual order first, then
 * urgent before no priority, then the older card first, then the key's number. A card
 * with no `sortOrder` sorts after the rest, so the screen order equals the loop's pick
 * order. Age is the board's `updatedAt`; the board has no `createdAt`.
 */
export function compareBoardOrder(a: BoardIssue, b: BoardIssue): number {
  const order = (issue: BoardIssue) => issue.sortOrder ?? Number.POSITIVE_INFINITY;
  const rank = (priority: number) => (priority === 0 ? 5 : priority);
  return (
    order(a) - order(b) ||
    rank(a.priority) - rank(b.priority) ||
    Date.parse(a.updatedAt) - Date.parse(b.updatedAt) ||
    keyNumber(a.key) - keyNumber(b.key)
  );
}

const keyNumber = (key: string): number => Number(key.slice(key.lastIndexOf("-") + 1)) || 0;

/**
 * One card's optimistic move (MET-311, D-073). The overlay it feeds wins over every board
 * snapshot until the route answers: on 2xx it stays until a snapshot carries the write
 * (a newer `updatedAt`), on any error the board drops it and the card goes back.
 */
export interface PendingMove {
  /** The issue key. */
  key: string;
  /** The target state name, as the board names it ("Ready"). */
  state: string;
  /** The Ready position: null puts the card at the top, a key right after that card. */
  after?: string | null;
  /** The card at drag time. A snapshot that lacks the card still shows this copy. */
  card: BoardIssue;
}

/**
 * True when a snapshot shows the write: the card is there with a newer `updatedAt` than
 * the move started from (the write bumps it, D-073). A card the snapshot lacks keeps its
 * overlay, so a partial snapshot never drops a pending card.
 */
export function moveConfirmed(pending: PendingMove, issues: readonly BoardIssue[]): boolean {
  const card = issues.find((issue) => issue.id === pending.card.id);
  if (card === undefined) return false;
  return Date.parse(card.updatedAt) > Date.parse(pending.card.updatedAt);
}

/** Drops the pending moves a snapshot has answered; returns the input when none dropped. */
export function confirmPendingMoves(
  pending: ReadonlyMap<string, PendingMove>,
  issues: readonly BoardIssue[],
): ReadonlyMap<string, PendingMove> {
  const confirmed = [...pending].filter(([, move]) => moveConfirmed(move, issues));
  if (confirmed.length === 0) return pending;
  const next = new Map(pending);
  for (const [key] of confirmed) next.delete(key);
  return next;
}

/**
 * Lays the pending moves over the grouped columns: the card leaves wherever it is —
 * including Needs you — and takes its target place at once, even under the pointer.
 * A card no column holds any more comes back from the stored copy. Other columns take
 * the card at the end; Ready takes it at the position `after` names.
 */
export function applyPendingMoves(
  columns: readonly Column[],
  pending: Iterable<PendingMove>,
): Column[] {
  const out = columns.map((column) => ({ ...column, issues: [...column.issues] }));
  for (const move of pending) {
    let card: BoardIssue | undefined;
    for (const column of out) {
      const at = column.issues.findIndex((issue) => issue.id === move.card.id);
      if (at !== -1) {
        card = column.issues[at];
        column.issues.splice(at, 1);
        break;
      }
    }
    if (card === undefined) card = move.card;
    const target = out.find(
      (column) =>
        column.id !== "needs-you" && column.title.toLowerCase() === move.state.toLowerCase(),
    );
    if (target === undefined) continue;
    if (target.id === "ready" && move.after !== undefined) {
      const at =
        move.after === null ? 0 : target.issues.findIndex((issue) => issue.key === move.after) + 1;
      target.issues.splice(at, 0, card);
    } else {
      target.issues.push(card);
    }
  }
  return out;
}

/**
 * The move body a drop sends (MET-311): a drop in Ready sets the Ready position —
 * `after: null` at the top, otherwise the key of the card that ends up above; a drop into
 * Ready from another column sends the position for the drop point too. A drop in another
 * column sends only the state. A drop at the card's own place sends nothing. Only Ready
 * takes a position; the other columns take the card at the end.
 */
export function dropMove(
  columns: readonly Column[],
  key: string,
  targetId: ColumnId,
  index: number,
): { state: string; after?: string | null } | undefined {
  const target = columns.find((column) => column.id === targetId);
  if (target === undefined || target.id === "needs-you") return undefined;
  if (target.id !== "ready") {
    const card = target.issues.find((issue) => issue.key === key);
    // Already in this state (or it is a custom state this column shows): nothing to send.
    return card === undefined ? { state: target.title } : undefined;
  }
  const list = target.issues.filter((issue) => issue.key !== key);
  const place = Math.max(0, Math.min(index, list.length));
  const card = target.issues.find((issue) => issue.key === key);
  if (card !== undefined) {
    const own = target.issues.findIndex((issue) => issue.key === key);
    if (own === place) return undefined; // The card's own place in Ready.
  }
  return { state: target.title, after: place === 0 ? null : (list[place - 1]?.key ?? null) };
}

/**
 * Needs you first, then Backlog to Done. A state the board does not know (a custom one,
 * such as Triage) goes to Backlog. Within a column the queue order holds (D-050).
 */
export function groupBoard(issues: readonly BoardIssue[]): Column[] {
  const columns: Column[] = [
    { id: "needs-you", title: "Needs you", issues: [] },
    ...STATE_COLUMNS.map(([id, title]): Column => ({ id, title, issues: [] })),
  ];
  const byState = new Map(STATE_COLUMNS.map(([, title], i) => [title.toLowerCase(), i + 1]));
  for (const issue of issues) {
    const index = needsYou(issue) ? 0 : (byState.get(issue.state.toLowerCase()) ?? 1);
    columns[index]?.issues.push(issue);
  }
  for (const column of columns) column.issues.sort(compareBoardOrder);
  return columns;
}
