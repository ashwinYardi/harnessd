// Shared pieces of a view: its toolbar row, and its error and empty states.
import { CloudOffIcon, RotateCwIcon } from "lucide-react";
import type * as React from "react";
import { Button } from "../components/ui/button.tsx";
import { cn } from "../lib/cn.ts";

export function ViewToolbar({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-h-10 shrink-0 items-center gap-3 px-4 py-2 text-muted-foreground text-xs",
        className,
      )}
      {...props}
    />
  );
}

/** A view's failed read (MET-1067): the neutral read fault, never cue red (DESIGN.md). */
export function ErrorState({ text, onRetry }: { text: string; onRetry: () => void }) {
  return <ReadFault onRetry={onRetry} text={text} word="Not read" />;
}

export function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <p className="m-4 rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
      {children}
    </p>
  );
}

/**
 * The Studio error state (MET-332): a panel with the cloud-off shape, the failure in the
 * product's words, and Retry. A failed read is not needs you or blocked, so it is never
 * cue red (MET-1067, DESIGN.md).
 */
export function StudioErrorState({
  text,
  onRetry,
  className,
}: {
  text: string;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card px-4 py-3 shadow-[var(--shadow-1)]",
        className,
      )}
      data-slot="studio-error"
      role="alert"
    >
      <p className="flex min-w-0 flex-1 items-start gap-2 text-sm">
        <CloudOffIcon
          aria-hidden="true"
          className="mt-[calc((1lh-1rem)/2)] size-4 shrink-0 text-muted-foreground"
          data-slot="read-fault-icon"
        />
        <span className="min-w-0 break-words">{text}</span>
      </p>
      <Button onClick={onRetry} size="sm" variant="outline">
        <RotateCwIcon aria-hidden="true" />
        Retry
      </Button>
    </div>
  );
}

/** The Studio empty state (MET-332): one plain sentence that says what fills the list. */
export function StudioEmptyState({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <p
      className={cn(
        "rounded-xl border bg-card px-6 py-8 text-center text-muted-foreground text-sm shadow-[var(--shadow-1)]",
        className,
      )}
      data-slot="studio-empty"
    >
      {children}
    </p>
  );
}

/**
 * A designed quiet state (MET-1067): the idle ring as its shape, a state word, one true
 * line, and the next action or key when one exists. It replaces a lone muted sentence in an
 * empty container. The ring is the Team's idle mark (personas.md), never a colour alone.
 */
export function StateNote({
  word,
  children,
  action,
  className,
  compact = false,
}: {
  word: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
  /** A Board column's size: smaller type, no frame of its own. */
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2.5 gap-y-1",
        compact ? "px-2 py-3 text-xs" : "text-sm",
        className,
      )}
      data-slot="state-note"
    >
      <span
        aria-hidden="true"
        className="inline-block size-2.5 translate-y-px rounded-full border-2 border-placeholder"
        data-slot="state-ring"
      />
      <p className="font-semibold text-foreground">{word}</p>
      {children !== undefined && (
        <p className="col-start-2 text-muted-foreground [text-wrap:pretty]">{children}</p>
      )}
      {action !== undefined && <div className="col-start-2 mt-1 flex">{action}</div>}
    </div>
  );
}

/**
 * A view's failed read (MET-1067): the Board when Linear never answered. A failed read is
 * not needs you and not blocked, so it is never cue red: the cloud-off shape, the state
 * word, the failure in the product's words, and Retry, in the panel's neutral frame.
 */
export function ReadFault({
  word,
  text,
  onRetry,
  className,
  compact = false,
}: {
  word: string;
  text: string;
  onRetry: () => void;
  className?: string;
  /** The detail pane's size: smaller type and padding. */
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-xl border bg-card shadow-[var(--shadow-1)]",
        compact ? "rounded-lg p-3 text-xs" : "m-4 p-4 text-sm",
        className,
      )}
      data-slot="read-fault"
      role="alert"
    >
      <CloudOffIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        data-slot="read-fault-icon"
      />
      <p className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-semibold text-foreground">{word}</span>
        <span className="break-words text-muted-foreground">{text}</span>
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <RotateCwIcon aria-hidden="true" />
        Retry
      </Button>
    </div>
  );
}
