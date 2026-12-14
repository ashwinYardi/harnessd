// Ready (MET-1058): the queue in full, under In flight. Every Ready parent from the board,
// in the loop's pick order (D-050), with no cap. A row opens the issue pane over the Board,
// as a Need you row does. With no Ready parent the panel shows one plain line.
import type { BoardIssue } from "@harnessd/shared";
import { Skeleton } from "../ui/skeleton.tsx";
import { Panel, PanelHead } from "./panel.tsx";

export function ReadyPanel({
  issues,
  loading,
  onOpen,
}: {
  /** The Ready parents in pick order, or undefined until the board reads. */
  issues: readonly BoardIssue[] | undefined;
  loading: boolean;
  onOpen: (key: string) => void;
}) {
  return (
    <section aria-labelledby="studio-ready-h" className="min-w-0" data-slot="studio-ready">
      <PanelHead
        className="mb-3"
        id="studio-ready-h"
        meta={
          issues === undefined || issues.length === 0
            ? undefined
            : `${issues.length} ${issues.length === 1 ? "issue" : "issues"} · next pick first`
        }
        title="Ready"
      />
      {issues === undefined ? (
        loading && <ReadySkeleton />
      ) : issues.length === 0 ? (
        <Panel className="px-5 py-4">
          <p className="text-muted-foreground">Nothing is in Ready.</p>
        </Panel>
      ) : (
        <Panel className="overflow-hidden">
          <ol aria-label="Ready queue" className="grid">
            {issues.map((issue) => (
              <li className="[&+&]:border-t" key={issue.id}>
                <button
                  className="grid min-h-11 w-full grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-3 px-4 py-2.5 text-left outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:grid-cols-1 max-md:gap-0.5 max-md:px-3"
                  data-slot="studio-ready-row"
                  onClick={() => onOpen(issue.key)}
                  type="button"
                >
                  <span
                    className="font-mono text-meta text-placeholder max-md:order-2"
                    data-slot="studio-ready-key"
                  >
                    {issue.key}
                  </span>
                  <span className="line-clamp-2 font-[550] leading-[1.3] [text-wrap:pretty]">
                    {issue.title}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </Panel>
      )}
    </section>
  );
}

function ReadySkeleton() {
  return (
    <Panel aria-hidden="true" className="grid overflow-hidden" data-slot="ready-skeleton">
      {[0, 1].map((i) => (
        <div className="flex h-11 items-center gap-3 px-4 [&+&]:border-t" key={i}>
          <Skeleton className="h-3 w-16" />
          <Skeleton className="h-4 flex-1" />
        </div>
      ))}
    </Panel>
  );
}
