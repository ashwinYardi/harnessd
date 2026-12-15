// One board card (MET-311, MET-328): the Studio prototype's card — the key, the priority
// mark and the size badge on one top row, the title clamped at three lines, and the
// avatar row (the teammate on the issue, then the held or elapsed text) as the foot
// (lib/board.ts cardFoot, joined from the agents stream). A needs-you card shows the
// waiting face and the why line instead of a time: the loop's Needs input reason, then the
// owner's next step on its own line (MET-440). The card is a button that opens the
// shell's detail pane, and draggable to another column or a new place in Ready; touch has
// no drag — the card menu is the way to move a card there.
import type { BoardIssue } from "@harnessd/shared";
import { CircleAlertIcon, CornerDownRightIcon } from "lucide-react";
import type { DragEvent, ReactNode } from "react";
import type { RowProps } from "../../hooks/usePin.ts";
import { type CardFoot, needsYou, whyLine } from "../../lib/board.ts";
import { cn } from "../../lib/cn.ts";
import { AgentAvatar } from "../agent-avatar.tsx";

/** The pinned-row handlers one row element takes (hooks/usePin.ts). */
type RowHandlers = ReturnType<RowProps>;

/** The priorities the card shows (MET-328, call 10): Urgent and High only, each with its
 *  prototype mark — text with its bars, never colour alone. */
const PRIORITY: Record<number, string> = { 1: "Urgent", 2: "High" };

export function BoardCard({
  issue,
  dragging,
  foot,
  rowProps,
  onOpen,
  onDragStart,
  onDragEnd,
  menu,
}: {
  issue: BoardIssue;
  /** True while this card is the one being dragged. */
  dragging: boolean;
  /** The avatar row's facts, from lib/board.ts cardFoot. Undefined: no avatar row. */
  foot: CardFoot | undefined;
  rowProps: RowHandlers;
  onOpen: () => void;
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  menu: ReactNode;
}) {
  const loud = needsYou(issue);
  const prio = PRIORITY[issue.priority];
  return (
    <li className="group relative" data-issue-key={issue.key} {...rowProps}>
      <button
        type="button"
        className={cn(
          "grid w-full cursor-grab gap-2 rounded-lg border bg-card p-3 text-left text-sm text-foreground shadow-[var(--shadow-1)] outline-none",
          "[transition:border-color_var(--dur-hover)_var(--ease-out),box-shadow_var(--dur-hover)_var(--ease-out),transform_var(--dur-press)_var(--ease-out)]",
          "not-dark:bg-clip-padding hover:border-input hover:shadow-[var(--shadow-2)]",
          "motion-safe:active:scale-[0.985] active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-ring",
          loud && "border-(--cue-line) bg-(--cue-raised)",
          dragging && "opacity-40",
        )}
        data-opener={issue.key}
        draggable
        onClick={onOpen}
        onDragEnd={onDragEnd}
        onDragStart={onDragStart}
      >
        {/* The top row keeps the card menu's 24 px slot free on the right (pr-6, as the
            title), so the menu never covers the size tag. */}
        <span className="flex items-center gap-2 pr-6 text-xs" data-slot="card-top">
          <span className="shrink-0 font-mono text-placeholder">{issue.key}</span>
          {prio !== undefined && (
            <span
              className={cn(
                "inline-flex items-center gap-1 font-[650] text-foreground",
                prio === "High" && "prio--high",
              )}
              data-slot="prio"
            >
              <span aria-hidden="true" data-slot="prio-bars">
                <b className="h-1 w-[3px] rounded-[1px] bg-current" />
                <b className="h-[7px] w-[3px] rounded-[1px] bg-current" />
                <b className="h-2.5 w-[3px] rounded-[1px] bg-current" />
              </span>
              {prio}
            </span>
          )}
          {issue.size && (
            <span
              className="ml-auto border px-1 py-0.5 font-mono leading-none text-muted-foreground rounded-sm"
              data-slot="size-tag"
            >
              {issue.size}
            </span>
          )}
        </span>
        <span className="line-clamp-3 pr-6 font-[550] leading-[1.35]" data-slot="card-title">
          {issue.title}
        </span>
        {foot !== undefined && (
          <span
            className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"
            data-slot="card-foot"
          >
            <AgentAvatar
              agentRole={foot.role}
              kind={foot.kind}
              character={foot.character}
              name={foot.name}
              ringEnter={false}
              size={20}
              state={foot.state}
            />
            <span className="min-w-0 truncate">{foot.name}</span>
            {foot.time !== undefined && (
              <span
                className={cn(
                  "ml-auto whitespace-nowrap text-placeholder tabular-nums",
                  // The prototype sets the held time in the sans face (MET-1067), so the
                  // shorter line leaves the teammate's name whole; elapsed time stays mono.
                  foot.state === "limited" ? "font-[550] text-warning-foreground" : "font-mono",
                )}
                data-slot="card-time"
              >
                {foot.time}
              </span>
            )}
          </span>
        )}
        {loud && (
          <span
            className="flex items-start gap-2 font-semibold text-error-foreground text-xs"
            data-slot="card-why"
          >
            <CircleAlertIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
            <span className="line-clamp-2 min-w-0">{whyLine(issue)}</span>
          </span>
        )}
        {loud && issue.needsInput !== undefined && (
          <span
            className="flex items-start gap-2 text-foreground text-xs leading-[1.35]"
            data-slot="card-next"
          >
            <CornerDownRightIcon
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0 text-error-foreground"
            />
            <span className="line-clamp-2 min-w-0">
              <span className="sr-only">Next step: </span>
              {issue.needsInput.next}
            </span>
          </span>
        )}
        {!loud && issue.blockedBy.length > 0 && (
          <span className="text-muted-foreground text-xs" data-slot="card-note">
            Waits on {issue.blockedBy.join(", ")}
          </span>
        )}
        {!loud && issue.parentKey && issue.blockedBy.length === 0 && (
          <span className="text-muted-foreground text-xs" data-slot="card-note">
            Part of {issue.parentKey}
          </span>
        )}
        <span className="sr-only">, opens the details</span>
      </button>
      {menu}
    </li>
  );
}
