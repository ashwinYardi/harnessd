// The pieces every Studio panel shares (MET-326): the panel frame, its heading row, the
// fault line that keeps the last good data in view, and the key hint on an action.
import { CloudOffIcon, RotateCwIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "../../lib/cn.ts";
import { localClock } from "../../lib/studio.ts";
import { Button } from "../ui/button.tsx";
import { Kbd, KbdGroup } from "../ui/kbd.tsx";

/** A resting panel: the surface, the hairline, the 14 px radius and the first shadow. */
export function Panel({ className, ...props }: React.ComponentProps<"section">) {
  return (
    <section
      className={cn(
        "min-w-0 rounded-xl border border-border bg-card shadow-[var(--shadow-1)]",
        className,
      )}
      {...props}
    />
  );
}

/** The panel's heading row: an H2 and the facts beside it. */
export function PanelHead({
  id,
  title,
  meta,
  className,
  children,
}: {
  id: string;
  title: React.ReactNode;
  meta?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className={cn("flex flex-wrap items-baseline gap-x-2 gap-y-1", className)}>
      <h2 className="studio-h2 whitespace-nowrap" id={id}>
        {title}
      </h2>
      {meta !== undefined && (
        // The meta may wrap: a long one (Ready's left-out counts) stays in a 300 px column.
        <span className="min-w-0 text-meta text-muted-foreground tabular-nums [text-wrap:pretty]">
          {meta}
        </span>
      )}
      {children}
    </div>
  );
}

/**
 * A failed read or stream (call 18): the panel keeps its last good data, and this line
 * names the failure, the time of the last good read and a retry. Neutral, never cue red.
 */
export function PanelFault({
  text,
  lastGoodAt,
  onRetry,
  className,
  alone = false,
}: {
  text: string;
  lastGoodAt: string | undefined;
  onRetry: () => void;
  className?: string;
  /** No good read to keep in view (MET-1067): the line takes the panel's frame, so the
   *  failure reads as the panel's state, not a stray sentence. */
  alone?: boolean;
}) {
  const end = /[.!?]$/.test(text) ? "" : ".";
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-meta",
        alone && "rounded-xl border bg-card px-4 py-3 shadow-[var(--shadow-1)]",
        className,
      )}
      data-slot="studio-fault"
      role="status"
    >
      {/* A failed read is not needs you and not blocked, so it is never cue red (MET-1067,
          DESIGN.md): the cloud-off shape and the words carry it, in the neutral ink. */}
      <span className="flex min-w-0 items-center gap-2 text-foreground">
        <CloudOffIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
          data-slot="read-fault-icon"
        />
        <span className="min-w-0 break-words">
          {text}
          {end}{" "}
          <span className="text-muted-foreground">
            {lastGoodAt === undefined
              ? "No good read yet."
              : `Last good read ${localClock(lastGoodAt)}.`}
          </span>
        </span>
      </span>
      <Button className="-my-1" size="xs" variant="ghost-muted" onClick={onRetry}>
        <RotateCwIcon aria-hidden="true" />
        Retry
      </Button>
    </div>
  );
}

/** A key hint inside an action: hidden on touch and below 768 px, as the prototype. */
export function KeyHint({ keys, onFill = false }: { keys: string[]; onFill?: boolean }) {
  return (
    <KbdGroup aria-hidden="true" className="-mr-1 max-md:hidden pointer-coarse:hidden">
      {keys.map((k) => (
        <Kbd
          className={cn(
            // White on --cue-fill, as the destructive button sets it (tokens.md: it passes AA).
            onFill && "border-white/40 bg-transparent text-white",
          )}
          key={k}
        >
          {k}
        </Kbd>
      ))}
    </KbdGroup>
  );
}
