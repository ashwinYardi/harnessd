// The Task source choice (MET-393): Linear or Local tasks. Local tasks need no Linear key
// or team, so the Linear card leaves the page. A save writes the workspace config. Under a
// Project (MET-410) the card reads: the Project's config.toml sets its source, so the page
// shows it with the Project's checks and no switch (D-093). The source label says which
// layer sets it (MET-1037).
import type { Check } from "@harnessd/shared";
import { useId, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { toast } from "../../components/ui/toast.tsx";
import type { TaskSourceState } from "../../hooks/useTaskSource.ts";
import { cn } from "../../lib/cn.ts";
import { SWITCH_NOTE, TASK_SOURCE_CHOICES, type TaskSource } from "../../lib/task-source.ts";
import { StudioErrorState } from "../common.tsx";
import { CheckLine } from "./parts.tsx";
import { ValueSource } from "./ValueSource.tsx";

export function TaskSourceCard({
  taskSource,
  checks = [],
  readOnly = false,
}: {
  /** The whole state on the daemon's page; the Project's page passes its read's slice. */
  taskSource: Pick<TaskSourceState, "source" | "error" | "loading" | "retry"> &
    Partial<Pick<TaskSourceState, "save">>;
  /** The tasks.* checks: a failing one blocks Start, so its fix shows here. */
  checks?: readonly Check[];
  /** True under a Project: the source is read-only, set in the Project's config.toml. */
  readOnly?: boolean;
}) {
  const name = useId();
  const [busy, setBusy] = useState(false);
  const { source, error, loading, retry } = taskSource;
  const choose = async (next: TaskSource) => {
    const { save } = taskSource;
    if (save === undefined || busy || next === source) return;
    setBusy(true);
    try {
      await save(next);
      toast.add({ type: "success", title: "Task source saved", description: SWITCH_NOTE });
    } catch (e) {
      toast.add({
        type: "error",
        title: "Could not save the task source",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
    }
  };
  // The read is in flight: the card's shape, never the disabled, unselected choices.
  if (loading) {
    return (
      <Skeleton
        aria-hidden="true"
        className="h-36 sm:col-span-2"
        data-slot="task-source-loading"
        shape="card"
      />
    );
  }
  return (
    <Card className="shadow-[var(--shadow-1)] sm:col-span-2" data-slot="task-source">
      <CardHeader className="pb-1">
        <div className="min-w-0 flex-1">
          <CardTitle className="text-base">Task source</CardTitle>
          <CardDescription className="flex flex-wrap items-baseline gap-x-2">
            Where the loop reads its tasks.
            <ValueSource field="task_source" />
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        {error && source === undefined ? (
          <StudioErrorState
            onRetry={() => retry()}
            text={`Could not read the task source. ${error}`}
          />
        ) : (
          <fieldset
            className="grid gap-2 sm:grid-cols-2"
            disabled={busy || readOnly || source === undefined}
          >
            <legend className="sr-only">Task source</legend>
            {TASK_SOURCE_CHOICES.map((c) => (
              <label
                className={cn(
                  "flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm transition-[background-color,border-color] duration-(--dur-hover) has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                  source === c.id ? "border-primary bg-card" : "hover:bg-accent",
                )}
                key={c.id}
              >
                <input
                  checked={source === c.id}
                  className="mt-1 accent-primary"
                  name={name}
                  onChange={() => void choose(c.id)}
                  type="radio"
                  value={c.id}
                />
                <span className="grid gap-0.5">
                  <span className="font-medium">{c.label}</span>
                  <span className="text-muted-foreground text-xs">{c.about}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {source !== undefined && (
          <p className="mt-2 text-muted-foreground text-xs">
            {readOnly
              ? "This Project’s config.toml sets it, or Linear adoption does. Edit that file to change it."
              : SWITCH_NOTE}
          </p>
        )}
        {checks.length > 0 && (
          <ul className="mt-2 divide-y">
            {checks.map((c) => (
              <CheckLine check={c} key={c.id} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
