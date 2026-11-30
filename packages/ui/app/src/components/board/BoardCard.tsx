// One board card (MET-311): a button that opens the shell's detail pane, draggable to
// another column or to a new place in Ready with the native drag events. Touch has no
// drag — the card menu is the way to move a card there — and a click still opens the
// pane, because the drag needs a real drag gesture to start.
import type { BoardIssue } from "@harnessd/shared";
import { CircleAlertIcon } from "lucide-react";
import type { DragEvent, ReactNode } from "react";
import { needsYou, tokenCount, tokenTooltip } from "../../lib/board.ts";
import { cn } from "../../lib/cn.ts";
import { Badge } from "../ui/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";

const PRIORITY: Record<number, string> = { 1: "Urgent", 2: "High" };

export function BoardCard({
  issue,
  paused,
  dragging,
  rowProps,
  onOpen,
  onDragStart,
  onDragEnd,
  menu,
}: {
  issue: BoardIssue;
  paused: boolean;
  /** True while this card is the one being dragged. */
  dragging: boolean;
  rowProps: Record<string, unknown>;
  onOpen: () => void;
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  menu: ReactNode;
}) {
  const loud = needsYou(issue);
  return (
    <li className="group relative" data-issue-key={issue.key} {...rowProps}>
      <button
        type="button"
        className={cn(
          "w-full cursor-grab rounded-lg border bg-card px-2.5 py-2 text-left text-sm shadow-xs/5 outline-none transition-colors duration-100 not-dark:bg-clip-padding hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing dark:hover:bg-accent",
          loud && "border-destructive/40",
          dragging && "opacity-40",
        )}
        data-opener={issue.key}
        draggable
        onClick={onOpen}
        onDragEnd={onDragEnd}
        onDragStart={onDragStart}
      >
        <span className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
          <span className="shrink-0 whitespace-nowrap font-mono">{issue.key}</span>
          {PRIORITY[issue.priority] && (
            <Badge
              size="sm"
              variant={issue.priority === 1 ? "outline" : "secondary"}
              className={issue.priority === 1 ? "font-semibold" : undefined}
            >
              {PRIORITY[issue.priority]}
            </Badge>
          )}
          {issue.size && (
            <Badge size="sm" variant="secondary">
              {issue.size}
            </Badge>
          )}
          {issue.tokens && (
            <Tooltip>
              <TooltipTrigger
                render={<span className="shrink-0 tabular-nums" />}
                aria-label={`Tokens: ${tokenTooltip(issue.tokens)}`}
              >
                {tokenCount(issue.tokens)}
              </TooltipTrigger>
              <TooltipContent side="bottom">{tokenTooltip(issue.tokens)}</TooltipContent>
            </Tooltip>
          )}
        </span>
        <span className="line-clamp-2 pr-6 text-foreground leading-snug">{issue.title}</span>
        {issue.agent && (
          <span className="flex min-w-0 items-center gap-1.5 text-xs">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                paused ? "bg-muted-foreground" : "bg-success",
              )}
            />
            <span className={cn("truncate", paused && "text-muted-foreground")}>
              <span className="sr-only">{paused ? "Stopped by pause: " : "Run by "}</span>
              {issue.agent}
            </span>
          </span>
        )}
        {loud && (
          <span className="flex items-start gap-1 font-medium text-destructive-foreground text-xs">
            <CircleAlertIcon aria-hidden="true" className="mt-px size-3 shrink-0" />
            {issue.blocked ? `Blocked: ${issue.blocked}` : "Needs input: answer in Linear"}
          </span>
        )}
        {!loud && issue.blockedBy.length > 0 && (
          <span className="text-muted-foreground text-xs">
            Waits on {issue.blockedBy.join(", ")}
          </span>
        )}
        {!loud && issue.parentKey && issue.blockedBy.length === 0 && (
          <span className="text-muted-foreground text-xs">Part of {issue.parentKey}</span>
        )}
        <span className="sr-only">, opens the details</span>
      </button>
      {menu}
    </li>
  );
}
