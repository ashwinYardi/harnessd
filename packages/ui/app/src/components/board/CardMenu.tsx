// The card's actions menu (MET-311): Move to lists the five state columns without the
// card's current state, a Ready card also gets Move to top, Move up and Move down, and
// Open in Linear keeps its way out. Every move goes through the same call a drag makes,
// so the menu is the keyboard path for all of them.

import type { BoardIssue } from "@harnessd/shared";
import { EllipsisIcon, ExternalLinkIcon } from "lucide-react";
import { readyMenuMoves } from "../../lib/board.ts";
import { cn } from "../../lib/cn.ts";
import type { MoveInput } from "../../lib/issue-writes.ts";
import { isLocalTask } from "../../lib/task-source.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

/** The state a cancel moves to: it has no column, a canceled card leaves the board. */
export const CANCEL_TARGET = "Canceled";

/** The five state columns a card can move to (MET-311), then Canceled (MET-393). */
export const MOVE_TARGETS: readonly string[] = [
  "Backlog",
  "Ready",
  "In Progress",
  "In Review",
  "Done",
  CANCEL_TARGET,
];

export function CardMenu({
  issue,
  readyOthers,
  onMove,
  className,
}: {
  issue: BoardIssue;
  /** The Ready column without this card, in order: the neighbour moves read it. */
  readyOthers: readonly BoardIssue[];
  onMove: (input: MoveInput) => void;
  className?: string;
}) {
  const state = issue.state.toLowerCase();
  const inReady = state === "ready";
  const targets = MOVE_TARGETS.filter((target) => target.toLowerCase() !== state);
  // The reorder bodies come from board.ts readyMenuMoves: Move to top and Move up land
  // one place higher (after null for the second card), Move down one lower.
  const moves = readyMenuMoves(readyOthers, issue.key);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={`Actions for ${issue.key}`}
            className={cn(
              "absolute top-1.5 right-1.5 z-10 inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none opacity-0 transition-opacity duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-1/2",
              className,
            )}
          />
        }
      >
        <EllipsisIcon aria-hidden="true" className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Move to</DropdownMenuLabel>
        {targets.map((target) => (
          <DropdownMenuItem key={target} onClick={() => onMove({ state: target })}>
            {target}
          </DropdownMenuItem>
        ))}
        {inReady && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onMove(moves.top)}>Move to top</DropdownMenuItem>
            <DropdownMenuItem
              disabled={moves.up === undefined}
              onClick={() => moves.up && onMove(moves.up)}
            >
              Move up
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={moves.down === undefined}
              onClick={() => moves.down && onMove(moves.down)}
            >
              Move down
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuSeparator />
        {isLocalTask(issue.url) ? (
          <DropdownMenuLabel className="font-mono font-normal text-muted-foreground text-xs">
            {issue.url}
          </DropdownMenuLabel>
        ) : (
          <DropdownMenuLinkItem closeOnClick href={issue.url} rel="noreferrer" target="_blank">
            <ExternalLinkIcon aria-hidden="true" />
            Open in Linear
          </DropdownMenuLinkItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
