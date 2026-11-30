// Shared pieces of a view: its toolbar row, and its error and empty states.
import { CircleAlertIcon, RotateCwIcon } from "lucide-react";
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

export function ErrorState({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div
      className="m-4 flex items-start gap-3 rounded-xl border border-destructive/30 bg-error-surface p-4"
      role="alert"
    >
      <CircleAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-destructive-foreground"
      />
      <p className="flex-1 text-sm">{text}</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <RotateCwIcon aria-hidden="true" />
        Retry
      </Button>
    </div>
  );
}

export function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <p className="m-4 rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
      {children}
    </p>
  );
}

/**
 * The Studio error state (MET-332): a panel with the steady cue lamp, the failure in the
 * product's words, and Retry. A failed read is one of the failures cue red may mark.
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
        <span
          aria-hidden="true"
          className="mt-[calc((1lh-0.625rem)/2)] inline-block size-2.5 shrink-0 rounded-full bg-error"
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
