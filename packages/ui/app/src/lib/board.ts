// Groups board issues into the columns the UI shows, and applies the pending moves of the
// optimistic write path: the overlay wins over every snapshot until the route answers
// (D-073), and the column order is the daemon's queue order so the screen matches what the
// loop picks next (D-006, D-050).
import type {
  AgentRole,
  AgentView,
  BoardIssue,
  HarnessLimit,
  RoleKind,
  TokenSum,
} from "@harnessd/shared";
import type { AgentCardState } from "./agentState.ts";
import { tokens } from "./format.ts";
import { activeLimits } from "./limits.ts";
import { localClock, span } from "./studio.ts";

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
export function needsYou(issue: Pick<BoardIssue, "blocked" | "state">): boolean {
  return issue.blocked !== undefined || issue.state.toLowerCase() === "needs input";
}

/** The text a Needs input issue shows when the loop recorded no reason (MET-440). */
export const NO_REASON = "Needs input. No reason recorded; read the issue comments.";

/**
 * A needs-you card's why line: the merge gate's Blocked reason for a part, else the loop's
 * Needs input reason, else the no-record line (MET-440).
 */
export function whyLine(issue: Pick<BoardIssue, "blocked" | "needsInput">): string {
  if (issue.needsInput !== undefined) return `Needs input: ${issue.needsInput.reason}`;
  if (issue.blocked !== undefined) return `Blocked: ${issue.blocked}`;
  return NO_REASON;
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
 * snapshot while the POST is in flight; after a 2xx it stays until a snapshot shows the
 * persisted write result. On any error the board drops it and the card goes back.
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
  /** The action's order, so a later successful move supersedes this one and applies last. */
  sequence: number;
  /** True once the route answered 2xx; until then the overlay never confirms. */
  sent?: boolean;
  /** The issue the route returned: its persisted state and sortOrder decide the confirm. */
  result?: BoardIssue;
}

/**
 * True when a snapshot shows the persisted write result (R1, R2). While the POST is in
 * flight it is never true, so an unrelated edit or a stale poll cannot snap the card
 * back. After a 2xx the overlay holds the returned issue, and the snapshot confirms the
 * move when the card sits at that state and that `sortOrder` — the value the server
 * persisted. A later reorder may legally put the card somewhere else; that newer move's
 * overlay supersedes this one (confirmPendingMoves), so the position check only has to
 * match the write this overlay sent. A card the snapshot lacks keeps its overlay, so a
 * partial snapshot never drops a pending card.
 */
export function moveConfirmed(pending: PendingMove, issues: readonly BoardIssue[]): boolean {
  if (pending.sent !== true || pending.result === undefined) return false;
  const card = issues.find((issue) => issue.key === pending.key);
  // A canceled issue leaves the open board: its absence is the persisted result.
  if (card === undefined) return pending.result.state.toLowerCase() === "canceled";
  return (
    card.state.toLowerCase() === pending.result.state.toLowerCase() &&
    card.sortOrder === pending.result.sortOrder
  );
}

/**
 * Drops the pending moves a snapshot has settled (R1): a move whose snapshot carries its
 * persisted result, and a successful move a newer successful move into the same column
 * has superseded — the server order then decides, so the old overlay would only fight
 * the newer one. Returns the input when nothing dropped.
 */
export function confirmPendingMoves(
  pending: ReadonlyMap<string, PendingMove>,
  issues: readonly BoardIssue[],
): ReadonlyMap<string, PendingMove> {
  const moves = [...pending.values()];
  const settled = moves.filter(
    (move) =>
      moveConfirmed(move, issues) ||
      (move.sent === true &&
        moves.some(
          (other) =>
            other !== move &&
            other.sent === true &&
            other.sequence > move.sequence &&
            other.state.toLowerCase() === move.state.toLowerCase(),
        )),
  );
  if (settled.length === 0) return pending;
  const next = new Map(pending);
  for (const move of settled) next.delete(move.key);
  return next;
}

/** The rollback (R2): drops one pending move, unless a newer move already replaced it. */
export function dropPendingMove(
  pending: ReadonlyMap<string, PendingMove>,
  key: string,
  entry: PendingMove,
): ReadonlyMap<string, PendingMove> {
  if (pending.get(key) !== entry) return pending;
  const next = new Map(pending);
  next.delete(key);
  return next;
}

/** One rendered card's rectangle, for the drop index. */
export interface DropRect {
  key: string;
  top: number;
  height: number;
}

/**
 * The index a drop takes (R1): the number of rendered cards whose midpoint the pointer is
 * below. The dragged card's own row never counts, so a drop on either half of the card's
 * own row stays where the card is, and the index fits the list the dragged card is
 * already removed from — the same list the hint and the move request use.
 */
export function dropIndex(
  rows: readonly DropRect[],
  draggedKey: string | null,
  clientY: number,
): number {
  let index = 0;
  for (const row of rows) {
    if (row.key === draggedKey) continue;
    if (row.height > 0 && clientY > row.top + row.height / 2) index += 1;
  }
  return index;
}

/** One move body a Ready card's menu sends: the state, and the `after` position. */
export interface ReadyMove {
  state: string;
  after?: string | null;
}

/**
 * The reorder moves a Ready card's menu offers (R3), from the Ready column without the
 * card: Move to top is `after: null`; Move up is `after: null` for the second card and
 * the key two places above later ones (undefined for the first); Move down is the next
 * card's key (undefined for the last).
 */
export function readyMenuMoves(
  others: readonly BoardIssue[],
  key: string,
  state = "Ready",
): { top: ReadyMove; up?: ReadyMove; down?: ReadyMove } {
  const at = others.findIndex((issue) => issue.key === key);
  let up: ReadyMove | undefined;
  if (at === 1) up = { state, after: null };
  else if (at > 1) {
    const above = others[at - 2];
    if (above !== undefined) up = { state, after: above.key };
  }
  const next = at === -1 ? undefined : others[at + 1];
  const down = next === undefined ? undefined : { state, after: next.key };
  return {
    top: { state, after: null },
    ...(up === undefined ? {} : { up }),
    ...(down === undefined ? {} : { down }),
  };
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
  // In move order, so the latest reorder wins when several are still unconfirmed.
  const ordered = [...pending].sort((a, b) => a.sequence - b.sequence);
  for (const move of ordered) {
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

/** The board grid's variant (MET-328, docs/design/studio/index.html `.board`): each rail
 *  state draws one of the prototype's four column templates — closed keeps the four live
 *  columns at 210 px, one open rail shrinks them to 190, and both open share six 160 px
 *  columns. The mobile rule in index.css overrides all four with its fixed 252 px tracks. */
export type RailVariant = "closed" | "backlog" | "done" | "both";

/** The grid variant the rails' open state picks, so the CSS and the tests name it once. */
export function railVariant(backlogOpen: boolean, doneOpen: boolean): RailVariant {
  if (backlogOpen && doneOpen) return "both";
  if (backlogOpen) return "backlog";
  if (doneOpen) return "done";
  return "closed";
}

/** One card foot's facts (MET-328): the teammate on the card, its state treatment, and the
 *  held or elapsed time. A card with no agent — or one the roster does not name — has no
 *  avatar row at all. */
export interface CardFoot {
  character?: string;
  /** The teammate's name: the avatar's seed. */
  name: string;
  /** The teammate's role: its gel is the avatar disc. */
  role: AgentRole;
  /** The role's kind (D-101): a role that is not a preset wears its kind's gel. */
  kind?: RoleKind;
  /** The avatar's state treatment (personas.md): cue states win, then a hold, then the run. */
  state: AgentCardState;
  /** "Held until 09:50" while a hold is on the run's harness, the run's elapsed time while
   *  it is live, and undefined when neither shows. */
  time: string | undefined;
}

/**
 * The card foot (MET-328, call 9): the Studio avatar row joined from the agents stream the
 * UI already gets. A needs-you card shows the teammate waiting and no time text — the why
 * line carries the words. Otherwise a hold in force on the harness this run uses (its own,
 * or the agent's configured one, MET-81) shows the resume time and the limited face, and a
 * live run shows its elapsed time. Cue states beat everything (personas.md).
 */
export function cardFoot(
  issue: Pick<BoardIssue, "key" | "agent" | "blocked" | "state">,
  agents: readonly AgentView[],
  holds: readonly HarnessLimit[],
  now: Date,
): CardFoot | undefined {
  const name = issue.agent;
  if (name === undefined) return undefined;
  const agent = agents.find((a) => a.name === name);
  if (agent === undefined) return undefined;
  const waiting = {
    name,
    role: agent.role,
    ...(agent.kind === undefined ? {} : { kind: agent.kind }),
    time: undefined,
    ...(agent.character === undefined ? {} : { character: agent.character }),
  } satisfies Omit<CardFoot, "state"> & {
    time: undefined;
  };
  if (needsYou(issue)) {
    return {
      ...waiting,
      state: issue.state.toLowerCase() === "needs input" ? "needs_you" : "blocked",
    };
  }
  const run = agent.runs.find((r) => r.issueKey === issue.key);
  const hold = activeLimits(holds, now).find((l) => l.harness === (run?.harness ?? agent.harness));
  if (hold !== undefined) {
    return { ...waiting, state: "limited", time: `Held until ${localClock(hold.until)}` };
  }
  if (run !== undefined) {
    return {
      ...waiting,
      state: run.stopping ? "paused" : "working",
      time: span(now.getTime() - Date.parse(run.startedAt)),
    };
  }
  return { ...waiting, state: "idle" };
}
