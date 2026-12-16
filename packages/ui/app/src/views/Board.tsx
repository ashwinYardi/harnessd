// The board (MET-18 behaviour, MET-311 writes, MET-328 look): Needs you first and loudest,
// then each state in flow order in the loop's queue order (D-050), as the Studio prototype
// draws it (D-075) — heads with hairlines instead of boxes, Backlog and Done collapsed to
// rails that [ and ] expand, the Studio cards, and the prototype empty states. A card
// drags to another column, to a new place in Ready or onto a rail — the move applies at
// once through the pending overlay and rolls back with a toast on an error — and the card
// menu moves it by keyboard. A card click opens the shell's detail pane. Live changes
// apply in place; the card under the pointer or focus keeps its column and its place until
// both leave it (MET-61), but the card the owner is dragging always takes its move at once.
// A state change in the board data starts the card travel (motion.md): the moved card
// FLIPs from its old place to its new one and the cards under it slide, and a move into a
// closed rail flies to the rail and then leaves the list. Reduced motion shows every end
// state at once.
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type { AgentRole, BoardIssue, RoleKind } from "@harnessd/shared";
import { BotIcon, PlusIcon } from "lucide-react";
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
import { AgentAvatar } from "../components/agent-avatar.tsx";
import { BoardCard } from "../components/board/BoardCard.tsx";
import { CardMenu } from "../components/board/CardMenu.tsx";
import { IssueDetailPane } from "../components/board/IssueDetailPane.tsx";
import { NewIssueDialog } from "../components/board/NewIssueDialog.tsx";
import {
  MOVE_ISSUE_EVENT,
  type MoveIssueSignal,
  NEW_ISSUE_EVENT,
} from "../components/board/signals.ts";
import { CoordinatorThread, takeOpenRail } from "../components/coordinator-thread.tsx";
import { ServiceLogo } from "../components/service-logo.tsx";
import { Button } from "../components/ui/button.tsx";
import { Kbd } from "../components/ui/kbd.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { toast } from "../components/ui/toast.tsx";
import { type RowProps, usePin } from "../hooks/usePin.ts";
import {
  applyPendingMoves,
  type CardFoot,
  type Column,
  type ColumnId,
  cardFoot,
  confirmPendingMoves,
  type DropRect,
  dropIndex,
  dropMove,
  dropPendingMove,
  groupBoard,
  type PendingMove,
  railVariant,
} from "../lib/board.ts";
import { cn } from "../lib/cn.ts";
import { railCommands } from "../lib/commands.ts";
import { sinceText } from "../lib/format.ts";
import { IdempotencyKeys, type MoveInput, moveIssue, writeFailure } from "../lib/issue-writes.ts";
import { useNow } from "../lib/now.ts";
import type { PinOptions } from "../lib/pin.ts";
import { agentKind } from "../lib/roles.ts";
import type { ShellContext } from "../lib/route.ts";
import { isTypingTarget } from "../lib/shortcut.ts";
import { mergesToday } from "../lib/studio.ts";
import { type HarnessdState, type LinearAdoption, readLinearAdoption } from "../setupApi.ts";
import { useDetailPane } from "../shell/DetailPane.tsx";
import { ReadFault, StateNote, ViewToolbar } from "./common.tsx";
import { linearStateFor } from "./settings/LinearMapping.tsx";

/** A column with its cards as the rows that pin. */
type Lane = Omit<Column, "issues"> & { rows: BoardIssue[] };

/** The harnessd state each column shows; Needs you is a view of Needs input (MET-311). */
const COLUMN_STATE: Record<ColumnId, HarnessdState> = {
  "needs-you": "needs_input",
  backlog: "backlog",
  ready: "ready",
  "in-progress": "in_progress",
  "in-review": "in_review",
  done: "done",
};

/**
 * The Project's saved Linear state names (MET-461), read once per Project. The columns keep
 * harnessd's names; a failed read or an answer with no states leaves them as they are. The
 * saved map is the one the loop uses whatever `adopted` says, so a rate limit (D-094, D-098)
 * still shows it (MET-1085).
 */
function useLinearStates(project: string | undefined): LinearAdoption["states"] | undefined {
  const [states, setStates] = useState<LinearAdoption["states"]>();
  useEffect(() => {
    setStates(undefined);
    if (project === undefined) return;
    let live = true;
    readLinearAdoption(project).then(
      (a) => live && a.states !== undefined && setStates(a.states),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [project]);
  return states;
}

const issueKey = (issue: BoardIssue) => issue.key;
const cardSelector = (key: string) => `[data-opener="${key}"]`;

/** The rail keys, as the prototype's rails name them (MET-328, call 4). */
const RAIL_KEY: Record<"backlog" | "done", string> = { backlog: "[", done: "]" };

/** Where a drag hovers: the column and the card the drop would land before (null = end). */
interface DropHint {
  columnId: ColumnId;
  beforeKey: string | null;
}

/** One card's flight into a closed rail: the card's last place and the rail it flies to. */
interface RailGhost {
  card: BoardIssue;
  rail: "backlog" | "done";
  from: { left: number; top: number; width: number };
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

/** True on a phone (below md): the Board shows one column at a time under a picker. */
function usePhone(): boolean {
  const query = "(max-width: 767.98px)";
  const [phone, setPhone] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const apply = () => setPhone(media.matches);
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, []);
  return phone;
}

/**
 * The phone's column picker (QA C2, D-104): every column as a tab with its count, in two
 * rows of three so all six show at 390 px with no sideways scroll. Needs you carries the
 * cue lamp while it holds a card. Arrow keys move between tabs (Base UI tabs).
 */
function PhoneColumnPicker({
  lanes,
  value,
  onChange,
}: {
  lanes: readonly Lane[];
  value: ColumnId;
  onChange: (id: ColumnId) => void;
}) {
  return (
    <TabsPrimitive.Root onValueChange={(next) => onChange(next as ColumnId)} value={value}>
      <TabsPrimitive.List
        aria-label="Board column"
        className="mx-4 mb-3 grid grid-cols-3 gap-1 rounded-lg bg-accent p-1"
        data-slot="board-phone-picker"
      >
        {lanes.map((lane) => (
          <TabsPrimitive.Tab
            className="flex h-11 min-w-0 cursor-pointer items-center justify-between gap-1 rounded-md px-2 font-medium text-meta text-muted-foreground outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-active:bg-background data-active:text-foreground data-active:shadow-sm/5 dark:data-active:bg-input"
            data-column={lane.id}
            key={lane.id}
            value={lane.id}
          >
            <span className="flex min-w-0 items-center gap-1">
              {lane.id === "needs-you" && lane.rows.length > 0 && (
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-error" />
              )}
              <span className="truncate">{lane.title}</span>
            </span>
            <span className="shrink-0 tabular-nums">{lane.rows.length}</span>
          </TabsPrimitive.Tab>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}

/** True when the viewer asked for stillness (motion.md: reduced motion stops every move). */
const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The card travel (MET-328, motion.md "Card travel"): a FLIP on every render, so any
 * state change in the board data — a drag, the Move to menu, a coordinator ctl move, or a
 * rollback — plays the distance it travelled. A card whose column changed flies 340 ms on
 * ease-out, tilted 1.5 degrees at 102 percent scale; the cards under it slide 300 ms.
 * Positions are measured relative to the grid and each card's own list, so scrolling
 * never reads as a move. A render the caller marks quiet (a rail toggle, a resize, the
 * fonts settling) records its places without playing, and reduced motion shows each end
 * state at once. A card that comes back from a closed rail (a failed rail move) has no
 * place in the list, so the caller names where it shows in `returns`, and it flies from there.
 */
function useCardFlip(
  root: RefObject<HTMLElement | null>,
  quiet: RefObject<number>,
  returns: RefObject<Map<string, { left: number; top: number }>>,
): void {
  type Place = { left: number; top: number; vtop: number; col: string };
  const places = useRef(new Map<string, Place>());
  // The flights in the air: an overlay clone in the grid, so no list clips the card while
  // it crosses columns, and its real card stays hidden until it lands.
  const flights = useRef(
    new Map<string, { flight: Animation; clone: HTMLElement; left: number; top: number }>(),
  );
  useLayoutEffect(() => {
    const grid = root.current;
    if (grid === null) return;
    const reduced = reducedMotion();
    const skip = quiet.current > 0;
    if (skip) quiet.current = 0;
    const gridRect = grid.getBoundingClientRect();
    const next = new Map<string, Place>();
    for (const el of grid.querySelectorAll<HTMLElement>("[data-issue-key]")) {
      // A ghost or a flight clone is a copy in the air, not a card in a list.
      if (el.closest("[data-ghost], [data-flight]") !== null) continue;
      const key = el.dataset.issueKey ?? "";
      // Where the card shows now: a flight's clone, or the card mid-slide. A re-render
      // during a move then starts from that place, and never jumps.
      let live: DOMRect | undefined;
      const rect0 = el.getBoundingClientRect();
      const inAir = flights.current.get(key);
      if (inAir !== undefined) {
        // The same landing place: the flight flies on, untouched.
        const left = rect0.left - gridRect.left + grid.scrollLeft;
        const top = rect0.top - gridRect.top + grid.scrollTop;
        if (Math.abs(inAir.left - left) < 1 && Math.abs(inAir.top - top) < 1) {
          const kept = places.current.get(key);
          if (kept !== undefined) next.set(key, kept);
          el.style.visibility = "hidden";
          continue;
        }
        live = inAir.clone.getBoundingClientRect();
        inAir.flight.cancel();
      }
      const running = typeof el.getAnimations === "function" ? el.getAnimations() : [];
      if (running.length > 0) {
        live ??= el.getBoundingClientRect();
        for (const anim of running) anim.cancel();
      }
      const list = el.closest("[data-cards]");
      const rect = el.getBoundingClientRect();
      const place: Place = {
        left: rect.left - gridRect.left + grid.scrollLeft,
        top: rect.top - gridRect.top + (list instanceof HTMLElement ? list.scrollTop : 0),
        vtop: rect.top - gridRect.top,
        col: el.closest("[data-col]")?.getAttribute("data-col") ?? "",
      };
      let prev = places.current.get(key);
      const back = returns.current.get(key);
      if (prev === undefined && back !== undefined) {
        // Back from a closed rail: it flies from where the ghost or the rail shows.
        prev = { ...place, col: "rail" };
        live = new DOMRect(back.left, back.top, rect.width, rect.height);
      }
      next.set(key, place);
      if (skip || reduced || prev === undefined) continue;
      if (typeof el.animate !== "function") continue;
      const centre = (r: DOMRect) => [r.left + r.width / 2, r.top + r.height / 2] as const;
      if (prev.col !== place.col || inAir !== undefined) {
        // The visual distance, so a list scrolled in either column still reads true.
        let fx = prev.left - place.left;
        let fy = prev.vtop - place.vtop;
        if (live !== undefined) {
          const [lx, ly] = centre(live);
          const [rx, ry] = centre(rect);
          fx = lx - rx;
          fy = ly - ry;
        }
        if (fx === 0 && fy === 0) continue;
        const clone = el.cloneNode(true) as HTMLElement;
        clone.setAttribute("data-flight", "");
        clone.setAttribute("aria-hidden", "true");
        clone.inert = true;
        clone.classList.add("is-traveling");
        Object.assign(clone.style, {
          position: "absolute",
          margin: "0",
          pointerEvents: "none",
          left: `${place.left}px`,
          top: `${rect.top - gridRect.top + grid.scrollTop}px`,
          width: `${rect.width}px`,
          listStyle: "none",
        });
        grid.append(clone);
        const flight = clone.animate(
          [
            { transform: `translate(${fx}px, ${fy}px) rotate(-1.5deg) scale(1.02)` },
            { transform: "translate(0, 0) rotate(0deg) scale(1)" },
          ],
          { duration: 340, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
        if (!flight) {
          clone.remove();
          continue;
        }
        // The lift settles with the card, so the landing swaps no shadow in one frame.
        clone
          .querySelector<HTMLElement>(":scope > button")
          ?.animate([{ boxShadow: "var(--shadow-3)" }, { boxShadow: "var(--shadow-1)" }], {
            duration: 340,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "forwards",
          });
        el.style.visibility = "hidden";
        const land = () => {
          clone.remove();
          // A later flight of the same card owns the card's visibility now.
          if (flights.current.get(key)?.flight !== flight) return;
          flights.current.delete(key);
          el.style.visibility = "";
        };
        flight.onfinish = land;
        flight.oncancel = land;
        flights.current.set(key, {
          flight,
          clone,
          left: place.left,
          top: rect.top - gridRect.top + grid.scrollTop,
        });
      } else {
        let dx = prev.left - place.left;
        let dy = prev.top - place.top;
        if (live !== undefined) {
          const [lx, ly] = centre(live);
          const [rx, ry] = centre(rect);
          dx = lx - rx;
          dy = ly - ry;
        }
        if (dx === 0 && dy === 0) continue;
        el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
          duration: 300,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        });
      }
    }
    // A card that left the board lands its flight at once.
    for (const [key, { flight }] of flights.current) if (!next.has(key)) flight.cancel();
    places.current = next;
    returns.current.clear();
  });
  // A resize or the fonts settling changes every place at once: the next render records
  // the new places without playing them.
  useEffect(() => {
    const mark = () => {
      quiet.current = 1;
    };
    addEventListener("resize", mark);
    document.fonts?.ready.then(mark).catch(() => undefined);
    return () => removeEventListener("resize", mark);
  }, [quiet]);
}

/** What lands in an empty column (MET-1067): one true line under the state word. */
const EMPTY_COLUMN_LINE: Record<ColumnId, string> = {
  "needs-you": "New blocks and questions land here first.",
  backlog: "New issues wait here until one moves to Ready.",
  ready: "The loop picks its next issue from here.",
  "in-progress": "A picked issue runs here.",
  "in-review": "An open PR waits here for review and QA.",
  done: "Merged and canceled issues land here.",
};

function DropMarker() {
  return <li aria-hidden="true" className="mx-1 h-0.5 shrink-0 rounded-full bg-primary" />;
}

/** The prototype's empty Needs you (board-clean-*.png): the reviewer's won face and the
 *  two lines. */
function WonEmpty({ reviewer }: { reviewer: { name: string; character?: string } }) {
  return (
    <li
      className="grid justify-items-start gap-2 px-2 py-3 text-muted-foreground text-xs"
      data-slot="board-won"
    >
      <AgentAvatar
        agentRole="reviewer"
        character={reviewer.character}
        name={reviewer.name}
        ringEnter={false}
        size={40}
        state="won"
      />
      <b className="board-col-title text-foreground">Nothing waits on you</b>
      <span>New blocks and questions land here first.</span>
    </li>
  );
}

function BoardColumn({
  column,
  draggingKey,
  hint,
  feet,
  wonReviewer,
  rowProps,
  onDragOverColumn,
  onDropColumn,
  onCardDragStart,
  onCardDragEnd,
  openDetail,
  performMove,
  linearStates,
  tall,
}: {
  column: Lane;
  /** The Project's adopted Linear state names (MET-461); a column shows its own if it differs. */
  linearStates?: LinearAdoption["states"] | undefined;
  /** True when any column shows a Linear name, so every heading keeps one height. */
  tall?: boolean;
  draggingKey: string | null;
  hint: DropHint | undefined;
  /** The avatar row's facts per card, from lib/board.ts cardFoot. */
  feet: ReadonlyMap<string, CardFoot>;
  /** The reviewer's name, for the empty Needs you column's won face. */
  wonReviewer: { name: string; character?: string };
  rowProps: RowProps;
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
  const linearState = linearStateFor(linearStates, COLUMN_STATE[column.id]);
  const loud = column.id === "needs-you";
  const hasIssues = column.rows.length > 0;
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
        "flex max-h-full min-w-0 flex-col self-start rounded-lg px-1 pb-2",
        loud && "bg-(--cue-ground) px-2",
        hovered && "bg-accent/40",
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
          "board-col-title mb-3 flex shrink-0 items-center gap-2 border-b py-2 pr-1 pl-1",
          tall ? "h-13" : "h-10",
          loud && "border-b-(--cue-line) text-(--cue-text)",
        )}
        id={id}
      >
        {loud && (
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-full bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]"
            data-slot="cue-lamp"
          />
        )}
        {linearState === undefined ? (
          column.title
        ) : (
          <span className="flex min-w-0 flex-col leading-tight">
            {column.title}
            <span
              className={cn(
                "inline-flex min-w-0 items-center gap-1 font-normal text-xs",
                loud ? "text-(--cue-text)" : "text-muted-foreground",
              )}
              data-slot="col-linear"
              title={`Linear state: ${linearState}`}
            >
              <ServiceLogo className="size-3" service="linear" />
              <span className="sr-only">, Linear state </span>
              <span className="truncate">{linearState}</span>
            </span>
          </span>
        )}
        <span
          className="ml-auto font-mono text-muted-foreground text-xs tabular-nums"
          data-slot="col-count"
        >
          {column.rows.length}
        </span>
      </h2>
      <ul
        className="grid min-h-10 flex-1 content-start gap-2 overflow-y-auto pb-1"
        data-cards=""
        ref={list}
      >
        {hasIssues ? (
          <>
            {column.rows.map((issue) => (
              <Fragment key={issue.key}>
                {hint?.columnId === column.id && hint.beforeKey === issue.key && <DropMarker />}
                <BoardCard
                  dragging={draggingKey === issue.key}
                  foot={feet.get(issue.key)}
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
                  rowProps={rowProps(issue.key)}
                />
              </Fragment>
            ))}
            {hint?.columnId === column.id && hint.beforeKey === null && <DropMarker />}
          </>
        ) : (
          <>
            {hint?.columnId === column.id && <DropMarker />}
            {loud ? (
              <WonEmpty reviewer={wonReviewer} />
            ) : (
              <li data-slot="board-col-empty">
                <StateNote compact word="No issues here">
                  {EMPTY_COLUMN_LINE[column.id]}
                </StateNote>
              </li>
            )}
          </>
        )}
      </ul>
    </section>
  );
}

/** One collapsed rail (MET-328): a button with the name, the count and the Done stack of
 *  faces, and a drop target that moves a card into the column's state with no `after`. */
function BoardRail({
  column,
  stack,
  onToggle,
  onDropRail,
}: {
  column: Lane;
  /** The Done rail's stack: today's merge authors, newest first (personas.md, "Shipped"). */
  stack: ReadonlyArray<{ name: string; role: AgentRole; kind?: RoleKind; character?: string }>;
  onToggle: () => void;
  onDropRail: (event: DragEvent<HTMLElement>, columnId: ColumnId) => void;
}) {
  const key = RAIL_KEY[column.id as "backlog" | "done"];
  const [over, setOver] = useState(false);
  return (
    <button
      aria-expanded={false}
      aria-keyshortcuts={key}
      aria-label={`${column.title}, ${column.rows.length} issues. Expand (${key})`}
      className={cn(
        "grid w-full cursor-pointer justify-items-center gap-3 rounded-lg border border-transparent bg-transparent px-0 py-2 text-center text-foreground outline-none transition-colors duration-(--dur-hover) ease-(--ease-out)",
        "hover:border-border hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring",
        over && "border-border bg-secondary",
      )}
      data-rail={column.id}
      title={`Expand ${column.title} (${key})`}
      type="button"
      onClick={onToggle}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setOver(false);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      }}
      onDrop={(event) => {
        setOver(false);
        onDropRail(event, column.id);
      }}
    >
      <span className="board-rail-name w-full border-b pb-2 text-muted-foreground">
        {column.title}
      </span>
      <span className="board-rail-count" data-slot="rail-count">
        {column.rows.length}
      </span>
      {stack.length > 0 && (
        <span className="flex flex-col">
          {stack.map((mate, index) => (
            <span className={index > 0 ? "-mt-1.5" : undefined} key={mate.name}>
              <AgentAvatar
                agentRole={mate.role}
                kind={mate.kind}
                character={mate.character}
                name={mate.name}
                ringEnter={false}
                size={24}
                state="won"
              />
            </span>
          ))}
        </span>
      )}
      <Kbd>{key}</Kbd>
    </button>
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
    <div className="grid grid-cols-6 items-start gap-2.5 px-4 pb-4 pt-0" aria-hidden="true">
      {SKELETON.map((col) => (
        <div className="grid gap-2 px-1 pb-2" key={col.id}>
          <Skeleton className="h-5 w-24" />
          {col.rows.map((row) => (
            <Skeleton className="h-16" shape="card" key={row} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function Board({ api, holds, setViewCommands, projects }: ShellContext) {
  const now = useNow();
  const phone = usePhone();
  const [phonePick, setPhonePick] = useState<ColumnId>();
  const board = api.board;
  const linearStates = useLinearStates(projects?.selected);
  // Every heading grows by one line when any column shows a Linear name, so they stay level.
  const tallHeadings = (Object.keys(COLUMN_STATE) as ColumnId[]).some(
    (id) => linearStateFor(linearStates, COLUMN_STATE[id]) !== undefined,
  );
  const snapshot = board.status === "ready" ? board.data : undefined;
  const agents = api.agents.status === "ready" ? api.agents.data.agents : undefined;

  // The optimistic moves (D-073): the overlay wins over every snapshot until the route
  // answers; on 2xx it stays until a snapshot carries the write, on an error it drops and
  // the card goes back.
  const [pending, setPending] = useState<ReadonlyMap<string, PendingMove>>(() => new Map());
  const keys = useRef(new IdempotencyKeys()).current;

  // The rails (MET-328): component state only, closed on each load (call 6). A toggle is
  // not a board-data change, so it marks the FLIP quiet: the columns resize, the cards do
  // not travel.
  const [rails, setRails] = useState({ backlog: false, done: false });
  const quietFlip = useRef(0);
  const toggleRail = useCallback((which: "backlog" | "done") => {
    quietFlip.current = 1;
    setRails((prev) => ({ ...prev, [which]: !prev[which] }));
  }, []);
  // Studio's Show all holds a rail for this mount (MET-1058): it opens once, quietly, and
  // the signal clears, so the next load starts closed again.
  useEffect(() => {
    const held = takeOpenRail();
    if (held === undefined) return;
    quietFlip.current = 1;
    setRails((prev) => ({ ...prev, [held]: true }));
  }, []);

  // A card's flight into a closed rail (motion.md): the ghost the drop leaves behind.
  const [ghost, setGhost] = useState<RailGhost | null>(null);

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
  const gridRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);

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

  // The avatar row's facts (MET-328, call 9), joined from the agents stream: the card's
  // agent, its state treatment, and the held or elapsed time. The shown rows read the map
  // by key, so a pinned row keeps the foot it had (MET-61).
  const feet = useMemo(() => {
    const map = new Map<string, CardFoot>();
    if (agents === undefined) return map;
    for (const issue of snapshot?.issues ?? []) {
      const foot = cardFoot(issue, agents, holds, now);
      if (foot !== undefined) map.set(issue.key, foot);
    }
    return map;
  }, [agents, snapshot, holds, now]);

  // The Done rail's stack: today's merge authors (personas.md, "Shipped").
  const wonStack = useMemo(() => {
    const today = mergesToday(api.studio.snapshot?.merges ?? [], now);
    return [...new Set(today.map((merge) => merge.author))].slice(0, 5).flatMap((name) => {
      const agent = agents?.find((a) => a.name === name);
      return agent === undefined ? [] : [agent];
    });
  }, [api.studio.snapshot, agents, now]);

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

  // Where a card that a failed rail move brings back starts its flight (motion.md).
  const returnFrom = useRef(new Map<string, { left: number; top: number }>());
  useCardFlip(gridRef, quietFlip, returnFrom);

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
      // A move into a closed rail takes the card out of the list: catch where it stands,
      // so it can fly to the rail and leave (motion.md). Reduced motion skips the ghost.
      const rail =
        input.state.toLowerCase() === "backlog"
          ? "backlog"
          : input.state.toLowerCase() === "done"
            ? "done"
            : undefined;
      const toRail = rail !== undefined && !rails[rail] && !reducedMotion() ? rail : undefined;
      if (toRail !== undefined) {
        const grid = gridRef.current;
        const el = grid?.querySelector<HTMLElement>(`[data-issue-key="${key}"]`);
        if (grid !== null && el !== null && el !== undefined) {
          const rect = el.getBoundingClientRect();
          const gridRect = grid.getBoundingClientRect();
          setGhost({
            card,
            rail: toRail,
            from: {
              left: rect.left - gridRect.left + grid.scrollLeft,
              top: rect.top - gridRect.top + grid.scrollTop,
              width: rect.width,
            },
          });
        }
      }
      moveSequence.current += 1;
      const entry: PendingMove = {
        key,
        state: input.state,
        ...(input.after === undefined ? {} : { after: input.after }),
        card,
        sequence: moveSequence.current,
      };
      setPending((prev) => new Map(prev).set(key, entry));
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
        // A card that flew into a closed rail flies back from where the ghost shows, or
        // from the rail once the ghost has gone: the same travel, reversed (D-073).
        if (toRail !== undefined) {
          const from =
            ghostRef.current?.getBoundingClientRect() ??
            gridRef.current
              ?.querySelector<HTMLElement>(`[data-rail="${toRail}"]`)
              ?.getBoundingClientRect();
          if (from !== undefined) returnFrom.current.set(key, { left: from.left, top: from.top });
        }
        setPending((prev) => dropPendingMove(prev, key, entry));
        setGhost(null);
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
    [snapshot, pending, keys, rails],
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

  // A drop on a collapsed rail sets only the state, with no `after` (D-073): the move
  // route already reads a body without one.
  const onDropRail = useCallback(
    (event: DragEvent<HTMLElement>, columnId: ColumnId): void => {
      const key = draggingRef.current;
      if (key === null) return;
      event.preventDefault();
      const body = dropMove(baseColumns ?? [], key, columnId, 0);
      onCardDragEnd();
      if (body !== undefined) void performMove(key, body);
    },
    [baseColumns, onCardDragEnd, performMove],
  );

  // The ghost's flight to the rail it entered: 340 ms on ease-out, then it leaves the
  // list. Reduced motion never mounts it, and a missing rail drops it at once.
  useLayoutEffect(() => {
    if (ghost === null) return;
    const grid = gridRef.current;
    const flight = grid?.querySelector<HTMLElement>(`[data-rail="${ghost.rail}"]`);
    if (grid === null || grid === undefined || flight === null || flight === undefined) {
      setGhost(null);
      return;
    }
    // The rail's place in the grid's scrolled content, as the ghost's start is.
    const gridRect = grid.getBoundingClientRect();
    const railRect = flight.getBoundingClientRect();
    const railLeft = railRect.left - gridRect.left + grid.scrollLeft;
    const railTop = railRect.top - gridRect.top + grid.scrollTop;
    const el = ghostRef.current;
    if (el !== null && typeof el.animate === "function") {
      el.animate(
        [
          { transform: "none", opacity: 1 },
          {
            transform: `translate(${railLeft - ghost.from.left}px, ${railTop - ghost.from.top}px)`,
            opacity: 0,
          },
        ],
        { duration: 340, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" },
      );
    }
    const timer = setTimeout(() => setGhost(null), 400);
    return () => clearTimeout(timer);
  }, [ghost]);

  // [ and ] toggle the rails, only while the Board is the view (MET-328, call 4): the
  // keys do nothing while a text field has focus, a dialog or the palette is open, or a
  // modifier is held.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (isTypingTarget(event.target as HTMLElement | null)) return;
      if (document.querySelector("[role=dialog]") !== null) return;
      if (event.key === "[") {
        event.preventDefault();
        toggleRail("backlog");
      } else if (event.key === "]") {
        event.preventDefault();
        toggleRail("done");
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [toggleRail]);

  // The palette carries both rail toggles (MET-328, call 4).
  useEffect(() => {
    setViewCommands?.(
      railCommands(
        () => toggleRail("backlog"),
        () => toggleRail("done"),
      ),
    );
  }, [setViewCommands, toggleRail]);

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
        render: (shell) => <IssueDetailPane issueKey={issue.key} key={issue.key} shell={shell} />,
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

  const laneOf = (id: ColumnId): Lane | undefined => columns?.find((c) => c.id === id);
  const needsColumn = laneOf("needs-you");
  const backlogColumn = laneOf("backlog");
  const readyColumn = laneOf("ready");
  const progressColumn = laneOf("in-progress");
  const reviewColumn = laneOf("in-review");
  const doneColumn = laneOf("done");
  const reviewer = agents?.find((a) => agentKind(a) === "reviewer") ?? { name: "reviewer" };
  // On a phone one column shows at a time: the owner's pick, else Needs you while it holds
  // a card, else Ready (QA C2, D-104).
  const phoneColumn: ColumnId =
    phonePick ?? ((needsColumn?.rows.length ?? 0) > 0 ? "needs-you" : "ready");
  const phoneLane = phone ? laneOf(phoneColumn) : undefined;
  const columnProps = {
    draggingKey,
    feet,
    hint,
    linearStates,
    tall: tallHeadings,
    onCardDragEnd,
    onCardDragStart,
    onDragOverColumn,
    onDropColumn,
    openDetail,
    performMove,
    rowProps,
    wonReviewer: reviewer,
  };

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
          variant="default"
        >
          <PlusIcon aria-hidden="true" />
          New issue
        </Button>
        {board.status === "loading" && !snapshot && (
          // The loading state's true line (MET-1067), beside the skeleton columns.
          <span data-slot="board-reading">Reading the board from Linear</span>
        )}
        {snapshot && (
          <span className="max-md:hidden">
            {snapshot.fetchedAt
              ? `Linear, read ${sinceText(snapshot.fetchedAt, now)}`
              : "Not read from Linear yet"}
          </span>
        )}
        <Button data-coordinator-opener="" onClick={openCoordinator} size="sm" variant="outline">
          <BotIcon aria-hidden="true" />
          <span className="max-md:sr-only">Coordinator</span>
        </Button>
        {snapshot?.error && !neverRead && (
          <span className="text-warning-foreground">
            Last read failed: {snapshot.error}. Showing the last good read.
          </span>
        )}
      </ViewToolbar>
      {board.status === "loading" && !snapshot && <BoardSkeleton />}
      {((board.status === "error" && !snapshot) || neverRead) && (
        <ReadFault
          onRetry={api.retry.board}
          word="Board not read"
          text={`Could not read the board from Linear. ${board.status === "error" ? board.error : (snapshot?.error ?? "")}`}
        />
      )}
      {snapshot && !neverRead && columns !== undefined && phone && (
        <PhoneColumnPicker lanes={columns} onChange={setPhonePick} value={phoneColumn} />
      )}
      {snapshot && !neverRead && columns !== undefined && (
        <div
          className="board-grid relative h-full"
          data-phone={phone ? "" : undefined}
          data-rails={railVariant(rails.backlog, rails.done)}
          data-slot="board"
          ref={gridRef}
        >
          {phoneLane !== undefined ? (
            // The picked column, open even when it is a rail on the desktop.
            <BoardColumn column={phoneLane} {...columnProps} />
          ) : (
            <>
              {needsColumn !== undefined && <BoardColumn column={needsColumn} {...columnProps} />}
              {rails.backlog && backlogColumn !== undefined ? (
                <BoardColumn column={backlogColumn} {...columnProps} />
              ) : (
                backlogColumn !== undefined && (
                  <BoardRail
                    column={backlogColumn}
                    stack={[]}
                    onDropRail={onDropRail}
                    onToggle={() => toggleRail("backlog")}
                  />
                )
              )}
              {readyColumn !== undefined && <BoardColumn column={readyColumn} {...columnProps} />}
              {progressColumn !== undefined && (
                <BoardColumn column={progressColumn} {...columnProps} />
              )}
              {reviewColumn !== undefined && <BoardColumn column={reviewColumn} {...columnProps} />}
              {rails.done && doneColumn !== undefined ? (
                <BoardColumn column={doneColumn} {...columnProps} />
              ) : (
                doneColumn !== undefined && (
                  <BoardRail
                    column={doneColumn}
                    stack={wonStack}
                    onDropRail={onDropRail}
                    onToggle={() => toggleRail("done")}
                  />
                )
              )}
            </>
          )}
          {ghost !== null && (
            <div
              aria-hidden="true"
              className="is-traveling pointer-events-none absolute"
              data-ghost=""
              ref={ghostRef}
              style={{
                left: ghost.from.left,
                top: ghost.from.top,
                width: ghost.from.width,
              }}
            >
              <BoardCard
                dragging={false}
                foot={feet.get(ghost.card.key)}
                issue={ghost.card}
                menu={undefined}
                onDragEnd={() => undefined}
                onDragStart={() => undefined}
                onOpen={() => undefined}
                rowProps={{
                  onPointerEnter: () => undefined,
                  onPointerLeave: () => undefined,
                  onFocus: () => undefined,
                  onBlur: () => undefined,
                }}
              />
            </div>
          )}
        </div>
      )}
      <NewIssueDialog onOpenChange={setNewIssueOpen} open={newIssueOpen} />
    </section>
  );
}
