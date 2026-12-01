// The kill switch (D-014): one control, in the sidebar's loop-state block (MET-303), never
// behind a confirmation (DESIGN.md). Full button with its label at md and up; on the 64 px
// icon rail it is an icon button whose accessible name keeps the whole label.
import { PauseIcon, PlayIcon } from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip.tsx";
import { cn } from "../lib/cn.ts";
import type { PauseView } from "../lib/pause.ts";

export function PauseButton({
  view,
  onToggle,
  status,
}: {
  view: PauseView;
  onToggle: () => void;
  status: string;
}) {
  const { busy, shown } = view;
  const text =
    busy === "pausing"
      ? "Pausing"
      : busy === "resuming"
        ? "Resuming"
        : shown.paused
          ? "Resume"
          : "Pause all";
  const label =
    busy === "pausing"
      ? "Pausing all agents"
      : busy === "resuming"
        ? "Resuming all agents"
        : shown.paused
          ? "Resume all agents"
          : "Pause all agents";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-disabled={busy !== null || undefined}
            aria-label={label}
            className={cn(
              "size-9 shrink-0 px-0 md:h-8 md:w-full md:justify-start md:px-2.5",
              !shown.paused &&
                "border-sidebar-border bg-sidebar-row-active text-sidebar-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground dark:bg-sidebar-row-active dark:hover:bg-sidebar-row-hover",
            )}
            data-pause-control
            onClick={onToggle}
            variant={shown.paused ? "default" : "outline"}
          >
            {busy ? (
              <Spinner />
            ) : shown.paused ? (
              <PlayIcon aria-hidden="true" />
            ) : (
              <PauseIcon aria-hidden="true" />
            )}
            <span className="hidden md:inline">{text}</span>
          </Button>
        }
      />
      <TooltipContent side="right" className="md:hidden">
        {label}. {status}
      </TooltipContent>
    </Tooltip>
  );
}
