// Recently finished (MET-1058): the newest Done or Canceled parents, newest first, at most
// five. Each row names its state in a word with its icon; Canceled stays plain, because
// the cue red means only needs you or blocked. Show all opens the Board with its Done rail
// open. A parent that just finished slides in at the top (motion.md, "Merge lands").
import type { StudioFinished } from "@harnessd/shared";
import { CheckIcon, CircleSlashIcon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { sinceText } from "../../lib/format.ts";
import { selectedProject } from "../../lib/projects.ts";
import { projectHref } from "../../lib/route.ts";
import { STUDIO_FINISHED_ROWS } from "../../lib/studio.ts";
import { StateNote } from "../../views/common.tsx";
import { holdOpenRail } from "../coordinator-thread.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { KeyHint, Panel, PanelHead } from "./panel.tsx";

const STATE = {
  done: { word: "Done", Icon: CheckIcon, tone: "text-success-foreground" },
  canceled: { word: "Canceled", Icon: CircleSlashIcon, tone: "text-muted-foreground" },
} as const;

/** A plain click holds the Done rail for the Board; a new tab or window holds nothing. */
const showAll = (event: MouseEvent<HTMLAnchorElement>) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  holdOpenRail("done");
};

export function RecentlyFinishedPanel({
  finished,
  now,
  newKey,
  fault,
}: {
  /** Newest first, or undefined until the Studio read lands. */
  finished: readonly StudioFinished[] | undefined;
  now: Date;
  /** The key that just topped the list, for its slide-in; undefined otherwise. */
  newKey: string | undefined;
  fault?: ReactNode;
}) {
  return (
    <section aria-labelledby="studio-finished-h" className="min-w-0" data-slot="studio-finished">
      <PanelHead className="mb-3" id="studio-finished-h" title="Recently finished">
        <a
          className="ml-auto inline-flex h-7 items-center gap-2 rounded-md px-2 font-medium text-meta text-muted-foreground outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          data-slot="studio-show-all"
          href={projectHref("#/board", selectedProject())}
          onClick={showAll}
        >
          Show all
          <KeyHint keys={["G", "B"]} />
        </a>
      </PanelHead>
      {fault}
      {finished === undefined ? (
        fault === undefined && <FinishedSkeleton />
      ) : finished.length === 0 ? (
        <Panel className="px-5 py-4">
          <StateNote word="Nothing finished yet">
            A parent lands here when it reaches Done or is canceled.
          </StateNote>
        </Panel>
      ) : (
        <Panel className="overflow-hidden">
          <ol aria-label="Recently finished" className="grid">
            {finished.slice(0, STUDIO_FINISHED_ROWS).map((item, i) => {
              const { word, Icon, tone } = STATE[item.state];
              return (
                <li
                  className="studio-finished-row grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-2 [&+&]:border-t max-md:px-3"
                  data-new={item.key === newKey && i === 0 ? "" : undefined}
                  data-slot="studio-finished-row"
                  key={item.key}
                >
                  <div className="grid min-w-0">
                    <p className="line-clamp-2 font-[550] leading-[1.3] [text-wrap:pretty]">
                      {item.title}
                    </p>
                    <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-meta">
                      <span className="font-mono text-placeholder" data-slot="studio-finished-key">
                        {item.key}
                      </span>
                      <span
                        className={cn("inline-flex items-center gap-1", tone)}
                        data-slot="studio-finished-state"
                      >
                        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                        {word}
                      </span>
                    </p>
                  </div>
                  <time
                    className="whitespace-nowrap text-meta text-muted-foreground tabular-nums"
                    dateTime={item.at}
                  >
                    {sinceText(item.at, now)}
                  </time>
                </li>
              );
            })}
          </ol>
        </Panel>
      )}
    </section>
  );
}

function FinishedSkeleton() {
  return (
    <Panel aria-hidden="true" className="grid overflow-hidden" data-slot="finished-skeleton">
      {[0, 1].map((i) => (
        <div className="grid h-14 content-center gap-1.5 px-4 [&+&]:border-t" key={i}>
          <Skeleton className="h-4 w-3/5" />
          <Skeleton className="h-3 w-1/4" />
        </div>
      ))}
    </Panel>
  );
}
