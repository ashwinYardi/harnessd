// The card's actions menu (MET-311): Move to lists the five state columns without the
// card's current state, a Ready card also gets Move to top, Move up and Move down, and
// Open in Linear keeps its way out. Every move goes through the same call a drag makes,
// so the menu is the keyboard path for all of them.

import type { BoardIssue } from "@harnessd/shared";
import { EllipsisIcon, ExternalLinkIcon } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import type { MoveInput } from "../../lib/issue-writes.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

/** The five state columns a card can move to (MET-311). */
export const MOVE_TARGETS: readonly string[] = [
  "Backlog",
  "Ready",
  "In Progress",
  "In Review",
  "Done",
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
  const at = readyOthers.findIndex((card) => card.key === issue.key);
  const atTop = at <= 0;
  const atEnd = at === -1 || at >= readyOthers.length - 1;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={`Actions for ${issue.key}`}
            className={cn(
              "absolute top-1.5 right-1.5 z-10 inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none opacity-0 transition-opacity duration-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100",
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
            <DropdownMenuItem
              disabled={atTop}
              onClick={() => onMove({ state: "Ready", after: null })}
            >
              Move to top
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={atTop}
              onClick={() => onMove({ state: "Ready", after: readyOthers[at - 1]?.key ?? null })}
            >
              Move up
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={atEnd}
              onClick={() => onMove({ state: "Ready", after: readyOthers[at + 1]?.key ?? null })}
            >
              Move down
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLinkItem closeOnClick href={issue.url} rel="noreferrer" target="_blank">
          <ExternalLinkIcon aria-hidden="true" />
          Open in Linear
        </DropdownMenuLinkItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
