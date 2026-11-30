// The board (MET-18 behaviour, MET-311 writes): Needs you first and loudest, then each
// state in flow order in the loop's queue order (D-050). A card drags to another column or
// to a new place in Ready — the move applies at once through the pending overlay and rolls
// back with a toast on an error — and the card menu moves it by keyboard. A card click
// opens the shell's detail pane. Live changes apply in place; the card under the pointer
// or focus keeps its column and its place until both leave it (MET-61), but the card the
// owner is dragging always takes its move at once.
import type { BoardIssue } from "@harnessd/shared";
import { BotIcon, CircleAlertIcon, PlusIcon } from "lucide-react";
import {
  type DragEvent,
  Fragment,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BoardCard } from "../components/board/BoardCard.tsx";
import { CardMenu } from "../components/board/CardMenu.tsx";
import { IssueDetailPane } from "../components/board/IssueDetailPane.tsx";
import { NewIssueDialog } from "../components/board/NewIssueDialog.tsx";
import {
  MOVE_ISSUE_EVENT,
  type MoveIssueSignal,
  NEW_ISSUE_EVENT,
} from "../components/board/signals.ts";
import { CoordinatorThread } from "../components/coordinator-thread.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { ScrollArea } from "../components/ui/scroll-area.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { toast } from "../components/ui/toast.tsx";
import { type RowProps, usePin } from "../hooks/usePin.ts";
import {
  applyPendingMoves,
  type Column,
  type ColumnId,
  confirmPendingMoves,
  type DropRect,
  dropIndex,
  dropMove,
  dropPendingMove,
  groupBoard,
  type PendingMove,
} from "../lib/board.ts";
import { cn } from "../lib/cn.ts";
import { sinceText } from "../lib/format.ts";
import { IdempotencyKeys, type MoveInput, moveIssue, writeFailure } from "../lib/issue-writes.ts";
import type { PinOptions } from "../lib/pin.ts";
import type { ShellContext } from "../lib/route.ts";
import { useDetailPane } from "../shell/DetailPane.tsx";
import { ErrorState, ViewToolbar } from "./common.tsx";

const EMPTY: Record<ColumnId, string> = {
  "needs-you": "Nothing needs you.",
  backlog: "No issues in Backlog. Use New issue to add one.",
  ready: "No Ready issues. Move one to Ready to start work.",
  "in-progress": "Nothing in progress.",
  "in-review": "No PRs waiting for QA or the merge gate.",
  done: "Nothing done in the last 7 days.",
};

/** A column with its cards as the rows that pin. */
type Lane = Omit<Column, "issues"> & { rows: BoardIssue[] };

const issueKey = (issue: BoardIssue) => issue.key;
const cardSelector = (key: string) => `[data-opener="${key}"]`;

/** Where a drag hovers: the column and the card the drop would land before (null = end). */
interface DropHint {
  columnId: ColumnId;
  beforeKey: string | null;
}

/** The rendered cards of one column's list, for the drop index (board.ts dropIndex). */
function dropRects(list: HTMLElement): DropRect[] {
  const out: DropRect[] = [];
  for (const row of list.querySelectorAll<HTMLElement>("[data-issue-key]")) {
    const rect = row.getBoundingClientRect();
    out.push({ key: row.dataset.issueKey ?? "", top: rect.top, height: rect.height });
  }
  return out;
}

/** The card a drop would land before: the one at that index, or null at the end. */
function beforeKeyOf(rows: readonly BoardIssue[], index: number): string | null {
  return rows[index]?.key ?? null;
}

/**
 * Card travel (D-072): when a moved card lands in its new place, it plays the distance it
 * travelled, at most 350 ms, ease-out. `prefers-reduced-motion` keeps it still. The board
 * clears the travel set once the move has played, so a later live change does not re-run it.
 */
function useCardTravel(
  root: RefObject<HTMLElement | null>,
  travel: ReadonlySet<string>,
  clearTravel: () => void,
): void {
  const rects = useRef(new Map<string, DOMRect>());
  useLayoutEffect(() => {
    const node = root.current;
    if (node === null) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<string, DOMRect>();
    for (const el of node.querySelectorAll<HTMLElement>("[data-issue-key]")) {
      const key = el.dataset.issueKey ?? "";
      const rect = el.getBoundingClientRect();
      const prev = rects.current.get(key);
      next.set(key, rect);
      if (prev !== undefined && travel.has(key) && !reduced) {
        const dx = prev.left - rect.left;
        const dy = prev.top - rect.top;
        if (dx !== 0 || dy !== 0) {
          el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
            duration: 350,
            easing: "cubic-bezier(0, 0, 0.2, 1)",
          });
        }
      }
    }
    rects.current = next;
  });
  useEffect(() => {
    if (travel.size === 0) return;
    const timer = setTimeout(clearTravel, 500);
    return () => clearTimeout(timer);
  }, [travel, clearTravel]);
}

function DropMarker() {
  return <li aria-hidden="true" className="mx-1 h-0.5 shrink-0 rounded-full bg-primary" />;
}

function BoardColumn({
  column,
  paused,
  rowProps,
  draggingKey,
  hint,
  onDragOverColumn,
  onDropColumn,
  onCardDragStart,
  onCardDragEnd,
  openDetail,
  performMove,
}: {
  column: Lane;
  paused: boolean;
  rowProps: RowProps;
  draggingKey: string | null;
  hint: DropHint | undefined;
  onDragOverColumn: (
    event: DragEvent<HTMLElement>,
    columnId: ColumnId,
    list: HTMLElement | null,
  ) => void;
  onDropColumn: (
    event: DragEvent<HTMLElement>,
    columnId: ColumnId,
    list: HTMLElement | null,
  ) => void;
  onCardDragStart: (event: DragEvent<HTMLElement>, issue: BoardIssue) => void;
  onCardDragEnd: () => void;
  openDetail: (issue: BoardIssue) => void;
  performMove: (key: string, input: MoveInput) => void;
}) {
  const id = `col-${column.id}`;
  const loud = column.id === "needs-you";
  const hasIssues = column.rows.length > 0;
  const alarm = loud && hasIssues;
  // Needs you is a view of Needs input and Blocked, not a state: it takes no drop, but its
  // cards drag out into any state column (MET-311).
  const accepts = draggingKey !== null && column.id !== "needs-you";
  const hovered = accepts && hint?.columnId === column.id;
  const list = useRef<HTMLUListElement | null>(null);
  const readyOthers = column.id === "ready" ? column.rows.filter((i) => i.key !== draggingKey) : [];
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "flex max-h-full min-w-44 flex-1 basis-0 flex-col self-start rounded-xl border bg-muted/50 transition-[border-color,background-color] duration-100 dark:bg-card",
        alarm && "border-destructive/40 bg-error-surface dark:bg-error-surface",
        hovered && "border-ring bg-accent/40 dark:bg-input/24",
      )}
      data-col={column.id}
      onDragLeave={(event) => {
        // Only leaving the column for good clears its hint; moving between cards stays.
        if (!accepts || event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        onDragOverColumn(event, column.id, null);
      }}
      onDragOver={(event) => onDragOverColumn(event, column.id, list.current)}
      onDrop={(event) => onDropColumn(event, column.id, list.current)}
    >
      <h2
        className={cn(
          "flex h-9 shrink-0 items-center gap-2 px-3 font-semibold text-sm",
          alarm && "text-destructive-foreground",
        )}
        id={id}
      >
        {alarm && <CircleAlertIcon aria-hidden="true" className="size-4" />}
        <span>{column.title}</span>
        <Badge size="sm" variant={alarm ? "destructive" : "secondary"}>
          {column.rows.length}
        </Badge>
      </h2>
      {hasIssues ? (
        <ul className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-2 pb-2" ref={list}>
          {column.rows.map((issue) => (
            <Fragment key={issue.key}>
              {hint?.columnId === column.id && hint.beforeKey === issue.key && <DropMarker />}
              <BoardCard
                dragging={draggingKey === issue.key}
                issue={issue}
                menu={
                  <CardMenu
                    issue={issue}
                    onMove={(input) => performMove(issue.key, input)}
                    readyOthers={readyOthers}
                  />
                }
                onDragEnd={onCardDragEnd}
                onDragStart={(event) => onCardDragStart(event, issue)}
                onOpen={() => openDetail(issue)}
                paused={paused}
                rowProps={rowProps(issue.key)}
              />
            </Fragment>
          ))}
          {hint?.columnId === column.id && hint.beforeKey === null && <DropMarker />}
        </ul>
      ) : (
        <p className="px-3 pb-3 text-muted-foreground text-xs">
          {hint?.columnId === column.id && <DropMarker />}
          {EMPTY[column.id]}
        </p>
      )}
    </section>
  );
}

const SKELETON = [
  { id: "needs-you", rows: ["a", "b", "c"] },
  { id: "backlog", rows: ["a", "b"] },
  { id: "ready", rows: ["a", "b", "c", "d"] },
  { id: "in-progress", rows: ["a", "b"] },
  { id: "in-review", rows: ["a", "b", "c"] },
  { id: "done", rows: ["a", "b"] },
];

function BoardSkeleton() {
  return (
    <div className="flex gap-3 p-4 pt-0" aria-hidden="true">
      {SKELETON.map((col) => (
        <div
          className="flex min-w-44 flex-1 basis-0 flex-col gap-1.5 rounded-xl border bg-muted/50 p-2"
          key={col.id}
        >
          <Skeleton className="m-1 h-4 w-24" />
          {col.rows.map((row) => (
            <Skeleton className="h-16" shape="card" key={row} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function Board({ api, now, pause }: ShellContext) {
  const board = api.board;
  const snapshot = board.status === "ready" ? board.data : undefined;

  // The optimistic moves (D-073): the overlay wins over every snapshot until the route
  // answers; on 2xx it stays until a snapshot carries the write, on an error it drops and
  // the card goes back.
  const [pending, setPending] = useState<ReadonlyMap<string, PendingMove>>(() => new Map());
  const [travel, setTravel] = useState<ReadonlySet<string>>(() => new Set());
  const keys = useRef(new IdempotencyKeys()).current;
  const clearTravel = useCallback(() => setTravel(new Set()), []);

  // The drag in flight: the card, and where it hovers. The drag moves the card even under
  // the pointer, so the pin never holds it (MET-311).
  const draggingRef = useRef<string | null>(null);
  // Each user action's order, so the overlays apply and supersede in move order (R1).
  const moveSequence = useRef(0);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const droppedAt = useRef(0);
  const [hint, setHint] = useState<DropHint | undefined>(undefined);
  const [newIssueOpen, setNewIssueOpen] = useState(false);
  const detail = useDetailPane();
  const boardRef = useRef<HTMLElement | null>(null);

  const baseColumns = useMemo(
    () =>
      snapshot &&
      (pending.size === 0
        ? groupBoard(snapshot.issues)
        : applyPendingMoves(groupBoard(snapshot.issues), pending.values())),
    [snapshot, pending],
  );
  const lanes = useMemo(
    () => baseColumns?.map(({ issues, ...c }: Column): Lane => ({ ...c, rows: issues })),
    [baseColumns],
  );

  // The owner's own action is not a live update (MET-61, MET-311): the dragged card and
  // any card with a pending move never pin, so the move applies at once even under the
  // pointer or focus.
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const PIN = useMemo<PinOptions>(
    () => ({
      holdSizes: true,
      free: (key: string) => key === draggingRef.current || pendingRef.current.has(key),
    }),
    [],
  );
  const { shown: columns, rowProps } = usePin(lanes, issueKey, PIN);

  useCardTravel(boardRef, travel, clearTravel);

  // A snapshot that carries a move's write (a newer updatedAt) retires its overlay. A card
  // the snapshot lacks keeps its overlay, so a partial snapshot never drops a pending card.
  useEffect(() => {
    if (snapshot === undefined) return;
    setPending((prev) => confirmPendingMoves(prev, snapshot.issues));
  }, [snapshot]);

  const onCardDragStart = useCallback((event: DragEvent<HTMLElement>, issue: BoardIssue) => {
    draggingRef.current = issue.key;
    setDraggingKey(issue.key);
    event.dataTransfer.setData("text/plain", issue.key);
    event.dataTransfer.effectAllowed = "move";
  }, []);

  const onCardDragEnd = useCallback(() => {
    draggingRef.current = null;
    setDraggingKey(null);
    setHint(undefined);
    droppedAt.current = Date.now();
  }, []);

  const onDragOverColumn = useCallback(
    (event: DragEvent<HTMLElement>, columnId: ColumnId, list: HTMLElement | null): void => {
      if (draggingRef.current === null || columnId === "needs-you") return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rows =
        lanes
          ?.find((column) => column.id === columnId)
          ?.rows.filter((issue) => issue.key !== draggingRef.current) ?? [];
      // The index excludes the dragged card's own row (R1), so the hint and the request
      // read the same list.
      const index =
        list === null
          ? rows.length
          : dropIndex(dropRects(list), draggingRef.current, event.clientY);
      const beforeKey = beforeKeyOf(rows, index);
      setHint((prev) =>
        prev?.columnId === columnId && prev.beforeKey === beforeKey
          ? prev
          : { columnId, beforeKey },
      );
    },
    [lanes],
  );

  const performMove = useCallback(
    async (key: string, input: MoveInput): Promise<void> => {
      // The card at move time: the snapshot's copy, or the pending copy it already has.
      const card =
        snapshot?.issues.find((issue) => issue.key === key) ?? pending.get(key)?.card ?? undefined;
      if (card === undefined) return;
      moveSequence.current += 1;
      const entry: PendingMove = {
        key,
        state: input.state,
        ...(input.after === undefined ? {} : { after: input.after }),
        card,
        sequence: moveSequence.current,
      };
      setPending((prev) => new Map(prev).set(key, entry));
      setTravel((prev) => new Set(prev).add(key));
      try {
        const written = await moveIssue(key, input, keys);
        // The route answered 2xx: the overlay keeps the persisted result, and a snapshot
        // that shows it retires the overlay (board.ts moveConfirmed). While the POST was
        // in flight, no snapshot could.
        setPending((prev) => {
          if (prev.get(key) !== entry) return prev; // A newer move replaced this one.
          return new Map(prev).set(key, { ...entry, sent: true, result: written });
        });
      } catch (error) {
        const failure = writeFailure(error);
        setPending((prev) => dropPendingMove(prev, key, entry));
        setTravel((prev) => new Set(prev).add(key));
        toast.add({
          type: failure.code === "busy" ? "warning" : "error",
          title: failure.code === "busy" ? `${key} is running` : `${key}: move rolled back`,
          description:
            failure.code === "busy"
              ? "The issue is running. Try again after its run ends."
              : `${failure.code}: ${failure.message}`,
        });
      }
    },
    [snapshot, pending, keys],
  );

  const onDropColumn = useCallback(
    (event: DragEvent<HTMLElement>, columnId: ColumnId, list: HTMLElement | null): void => {
      const key = draggingRef.current;
      if (key === null || columnId === "needs-you") return;
      event.preventDefault();
      // The rows and the index both exclude the dragged card (R1), so a drop on either
      // half of its own row computes the card's own place and sends nothing.
      const rows =
        baseColumns
          ?.find((column) => column.id === columnId)
          ?.issues.filter((issue) => issue.key !== key) ?? [];
      const index = list === null ? rows.length : dropIndex(dropRects(list), key, event.clientY);
      const body = dropMove(baseColumns ?? [], key, columnId, index);
      onCardDragEnd();
      if (body !== undefined) void performMove(key, body);
    },
    [baseColumns, onCardDragEnd, performMove],
  );

  // The detail pane's Move to menu acts through the board, so the overlay moves with it.
  useEffect(() => {
    const onSignal = (event: Event) => {
      const { key, state, after } = (event as CustomEvent<MoveIssueSignal>).detail;
      void performMove(key, { state, ...(after === undefined ? {} : { after }) });
    };
    addEventListener(MOVE_ISSUE_EVENT, onSignal);
    return () => removeEventListener(MOVE_ISSUE_EVENT, onSignal);
  }, [performMove]);

  // The palette's New issue command opens the same dialog the toolbar's button opens.
  useEffect(() => {
    const onNew = () => setNewIssueOpen(true);
    addEventListener(NEW_ISSUE_EVENT, onNew);
    return () => removeEventListener(NEW_ISSUE_EVENT, onNew);
  }, []);

  const openDetail = useCallback(
    (issue: BoardIssue) => {
      // A drag that just ended must not open the pane: the click lands on the same card.
      if (Date.now() - droppedAt.current < 200) return;
      detail.open({
        id: issue.key,
        title: issue.title,
        // Resolved at close time by key: a live update can replace the card element.
        trigger: () =>
          boardRef.current?.querySelector<HTMLElement>(cardSelector(issue.key)) ??
          document.querySelector<HTMLElement>(cardSelector(issue.key)),
        render: (shell) => <IssueDetailPane issueKey={issue.key} shell={shell} />,
      });
    },
    [detail],
  );

  // The chat beside the board (MET-313): the same thread component the Coordinator view
  // shows, filling the pane. It replaces the issue detail and is replaced by it.
  const openCoordinator = useCallback(() => {
    detail.open({
      fill: true,
      id: "coordinator",
      title: "Coordinator",
      trigger: () =>
        boardRef.current?.querySelector<HTMLElement>("[data-coordinator-opener]") ?? null,
      render: () => <CoordinatorThread />,
    });
  }, [detail]);

  // No good read of Linear yet: an empty board would claim nothing needs you.
  const neverRead = snapshot?.fetchedAt === null && snapshot.error !== undefined;
  const paused = pause.shown.paused;

  return (
    <section
      aria-busy={board.status === "loading"}
      aria-label="Board"
      className="flex min-h-0 flex-1 flex-col"
      ref={boardRef}
    >
      <ViewToolbar>
        <Button
          onClick={() => setNewIssueOpen(true)}
          size="sm"
          className="mr-auto"
          variant="outline"
        >
          <PlusIcon aria-hidden="true" />
          New issue
        </Button>
        <Button data-coordinator-opener="" onClick={openCoordinator} size="sm" variant="outline">
          <BotIcon aria-hidden="true" />
          Coordinator
        </Button>
        {snapshot && (
          <span>
            {snapshot.fetchedAt
              ? `Linear, read ${sinceText(snapshot.fetchedAt, now)}`
              : "Not read from Linear yet"}
          </span>
        )}
        {snapshot?.error && !neverRead && (
          <span className="text-warning-foreground">
            Last read failed: {snapshot.error}. Showing the last good read.
          </span>
        )}
      </ViewToolbar>
      {board.status === "loading" && !snapshot && <BoardSkeleton />}
      {((board.status === "error" && !snapshot) || neverRead) && (
        <ErrorState
          onRetry={api.retry.board}
          text={`Could not read the board from Linear. ${board.status === "error" ? board.error : (snapshot?.error ?? "")}`}
        />
      )}
      {snapshot && !neverRead && (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex h-full items-start gap-3 px-4 pb-4">
            {columns?.map((column) => (
              <BoardColumn
                column={column}
                draggingKey={draggingKey}
                hint={hint}
                key={column.id}
                onCardDragEnd={onCardDragEnd}
                onCardDragStart={onCardDragStart}
                onDragOverColumn={onDragOverColumn}
                onDropColumn={onDropColumn}
                openDetail={openDetail}
                paused={paused}
                performMove={performMove}
                rowProps={rowProps}
              />
            ))}
          </div>
        </ScrollArea>
      )}
      <NewIssueDialog onOpenChange={setNewIssueOpen} open={newIssueOpen} />
    </section>
  );
}
