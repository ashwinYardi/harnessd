// Merged today (MET-326, calls 15 and 16): today's merges, newest first, in the browser's
// local day. The newest shows its author's happy face at 40 px; older rows show the merge
// badge. The panel shows the newest three and the header count, and no median. A new merge
// that tops the list slides in (motion.md, "Merge lands").
import type { AgentView, StudioMerge } from "@harnessd/shared";
import { GitMergeIcon } from "lucide-react";
import type { ReactNode } from "react";
import { sinceText } from "../../lib/format.ts";
import { teammateOf } from "../../lib/studio.ts";
import { StateNote } from "../../views/common.tsx";
import { AgentAvatar } from "../agent-avatar.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Panel, PanelHead } from "./panel.tsx";

/**
 * The teammates that worked on a merge, one per role, as the roster names them. Every role
 * the daemon sends counts, a Project role such as docs too (D-101).
 */
function crew(merge: StudioMerge, agents: readonly AgentView[]) {
  return [...new Set(merge.roles)].map((role) => {
    const found =
      role === teammateOf(agents, merge.author).role
        ? merge.author
        : (agents.find((a) => a.role === role)?.name ?? role);
    return teammateOf(agents, found, role);
  });
}

export function MergedTodayPanel({
  merges,
  agents,
  now,
  newPr,
  fault,
}: {
  merges: readonly StudioMerge[] | undefined;
  agents: readonly AgentView[];
  now: Date;
  /** The PR that just topped the list, for its slide-in; undefined otherwise. */
  newPr: number | undefined;
  fault?: ReactNode;
}) {
  return (
    <Panel aria-labelledby="studio-wins-h" data-slot="studio-merged">
      <PanelHead
        className="px-4 pt-4 pb-2"
        id="studio-wins-h"
        meta={merges === undefined ? undefined : String(merges.length)}
        title="Merged today"
      />
      {fault && <div className="px-4 pb-2">{fault}</div>}
      {merges === undefined ? (
        // A fault with no good read stands alone: a skeleton under it would claim a load.
        !fault && (
          <div aria-hidden="true" className="grid gap-3 px-4 pt-1 pb-4">
            {[0, 1].map((i) => (
              <div className="flex items-center gap-3" key={i}>
                <Skeleton className="size-10" shape="pill" />
                <Skeleton className="h-4 flex-1" />
              </div>
            ))}
          </div>
        )
      ) : merges.length === 0 ? (
        <StateNote className="px-4 pt-1 pb-4" word="No merges yet today">
          Each merged PR lands here with the teammates who built it.
        </StateNote>
      ) : (
        <ul className="grid px-2 pt-1 pb-2">
          {merges.slice(0, 3).map((merge, i) => {
            const author = teammateOf(agents, merge.author);
            return (
              <li
                className="studio-win grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 rounded-lg p-2 transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-muted"
                data-new={merge.pr === newPr && i === 0 ? "" : undefined}
                data-slot="studio-win"
                key={merge.pr}
              >
                {i === 0 ? (
                  <AgentAvatar
                    agentRole={author.role}
                    kind={author.kind}
                    className="row-span-2 self-start"
                    character={author.character}
                    name={author.name}
                    size={40}
                    state="won"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="row-span-2 grid size-7 place-items-center rounded-full bg-success/18 text-success-foreground"
                    data-slot="studio-merge-badge"
                  >
                    <GitMergeIcon className="size-3.5" />
                  </span>
                )}
                <span className="line-clamp-2 font-[550] leading-[1.3] [text-wrap:pretty]">
                  {merge.title}
                </span>
                <span className="flex items-center gap-2 text-meta text-muted-foreground">
                  <span className="font-mono">#{merge.pr}</span>
                  <span className="tabular-nums">{sinceText(merge.mergedAt, now)}</span>
                  <span className="sr-only">, by {author.name}</span>
                  <span className="ml-auto flex">
                    {crew(merge, agents).map((m, k) => (
                      <AgentAvatar
                        agentRole={m.role}
                        kind={m.kind}
                        className={
                          k > 0
                            ? "-ml-1.5 [&>span:first-child]:shadow-[0_0_0_2px_var(--surface)]"
                            : "[&>span:first-child]:shadow-[0_0_0_2px_var(--surface)]"
                        }
                        key={`${m.role}-${m.name}`}
                        character={m.character}
                        name={m.name}
                        size={20}
                        state="won"
                      />
                    ))}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
