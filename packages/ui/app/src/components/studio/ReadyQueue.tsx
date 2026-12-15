// Ready (MET-1058): the queue in full, under In flight. Every Ready parent from the board,
// in the loop's pick order (D-050), with no cap. A row opens the issue pane over the Board,
// as a Need you row does. With no Ready parent the panel shows the empty state note and the
// way to the Board (MET-1067).
import type { BoardIssue } from "@harnessd/shared";
import type { ReactNode } from "react";
import { selectedProject } from "../../lib/projects.ts";
import { projectHref } from "../../lib/route.ts";
import { StateNote } from "../../views/common.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { KeyHint, Panel, PanelHead } from "./panel.tsx";

/**
 * The panel's meta: the parent count, the order, and the Ready issues it leaves out: the
 * ones already in flight and the parts.
 */
export function readyMeta(parents: number, parts: number, inFlight = 0): string | undefined {
  const words: string[] = [];
  if (parents > 0) words.push(`${parents} ${parents === 1 ? "issue" : "issues"} · next pick first`);
  if (inFlight > 0) words.push(`${inFlight} already in flight`);
  // The Board's Ready column also lists parts; the loop runs a part inside its parent, so
  // the queue counts parents only and says so (QA C1).
  if (parts > 0)
    words.push(
      parts === 1 ? "1 part runs with its parent" : `${parts} parts run with their parents`,
    );
  return words.length > 0 ? words.join(" · ") : undefined;
}

export function ReadyPanel({
  issues,
  parts = 0,
  inFlight = 0,
  loading,
  onOpen,
  notRead,
}: {
  /** The Ready parts the queue leaves out: the Board's Ready column counts them too. */
  parts?: number;
  /** Ready parents the loop already runs: In flight shows them, so the queue leaves them out. */
  inFlight?: number;
  /** The board was never read (MET-1067): this shows in place of a list it cannot know. */
  notRead?: ReactNode;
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
        meta={issues === undefined ? undefined : readyMeta(issues.length, parts, inFlight)}
        title="Ready"
      />
      {notRead !== undefined ? (
        notRead
      ) : issues === undefined ? (
        loading && <ReadySkeleton />
      ) : issues.length === 0 ? (
        <Panel className="px-5 py-4">
          <StateNote
            action={
              <a
                className="inline-flex h-7 items-center gap-2 rounded-md px-2 -mx-2 font-medium text-meta text-muted-foreground outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                data-slot="studio-ready-open-board"
                href={projectHref("#/board", selectedProject())}
              >
                Open board
                <KeyHint keys={["G", "B"]} />
              </a>
            }
            word="Ready is empty"
          >
            The loop picks its next issue from Ready. Move one there on the Board.
          </StateNote>
        </Panel>
      ) : (
        <Panel className="overflow-hidden">
          <ol aria-label="Ready queue" className="grid">
            {issues.map((issue) => (
              <li className="[&+&]:border-t" key={issue.id}>
                <button
                  className="grid min-h-11 w-full grid-cols-[4rem_minmax(0,1fr)] items-baseline gap-3 px-4 py-2.5 text-left outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:grid-cols-1 max-md:gap-0.5 max-md:px-3"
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
