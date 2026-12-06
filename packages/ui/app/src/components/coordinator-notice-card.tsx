// One stop the loop posted to the coordinator chat as a card (MET-438, D-095, D-072): the
// issue key, the reason, each PR link and the next step. A needs_input or needs_human stop
// the coordinator did not settle takes the Needs-you treatment: the steady cue lamp and the
// words "Needs you", never colour alone (D-075). A stop the coordinator resolved itself, and
// a plain notice, use the neutral card and say what the coordinator did. Plain text only.

import type { CoordinatorNoticeItem } from "@harnessd/shared";
import { BellIcon, CircleAlertIcon, CircleCheckIcon, GitPullRequestIcon } from "lucide-react";
import { cn } from "../lib/cn.ts";
import { noticeNeedsYou } from "../lib/coordinator.ts";
import { clockTime } from "../lib/format.ts";
import { HIT_COARSE } from "./coordinator-tool-card.tsx";

export interface CoordinatorNoticeCardProps {
  notice: CoordinatorNoticeItem;
  onOpenIssue: (key: string) => void;
}

const LINK =
  "rounded-sm underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring";

/** The one-word kind beside the key: what the stop is, in the board's own words. */
function kindLabel(notice: CoordinatorNoticeItem): string {
  if (notice.resolved !== undefined) return "Resolved";
  if (notice.source === "idle") return "Idle";
  switch (notice.kind) {
    case "needs_input":
      return "Needs input";
    case "needs_human":
      return "Needs a human";
    default:
      return "Notice";
  }
}

/** "PR #52" for a GitHub pull url; the url's last part otherwise. */
export function prLabel(url: string): string {
  const pull = /\/pull\/(\d+)/.exec(url);
  if (pull) return `PR #${pull[1]}`;
  const tail = url.replace(/\/+$/, "").split("/").pop();
  return tail ? tail : url;
}

/** The card the thread renders for a notice item. */
export function CoordinatorNoticeCard({ notice, onOpenIssue }: CoordinatorNoticeCardProps) {
  const needsYou = noticeNeedsYou(notice);
  const resolved = notice.resolved;
  const Icon = needsYou ? CircleAlertIcon : resolved ? CircleCheckIcon : BellIcon;
  return (
    <section
      aria-label={`${notice.issueKey}: ${kindLabel(notice)}`}
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card shadow-[var(--shadow-2)]"
      data-needs-you={needsYou ? "" : undefined}
      data-notice-card={notice.id}
      data-notice-kind={resolved ? "resolved" : notice.kind}
    >
      <header className="flex min-w-0 items-center gap-2 px-4 pt-4 pb-2">
        {/* The icon stays neutral: the lamp and its word alone carry the cue red. */}
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <button
          className={cn("shrink-0 font-mono text-xs whitespace-nowrap", LINK, HIT_COARSE)}
          onClick={() => onOpenIssue(notice.issueKey)}
          type="button"
        >
          {notice.issueKey}
        </button>
        {notice.partKey !== undefined && notice.partKey !== notice.issueKey && (
          <button
            aria-label={`Part ${notice.partKey}`}
            className={cn(
              "shrink-0 font-mono text-muted-foreground text-xs whitespace-nowrap",
              LINK,
              HIT_COARSE,
            )}
            onClick={() => onOpenIssue(notice.partKey as string)}
            type="button"
          >
            {notice.partKey}
          </button>
        )}
        <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
          {kindLabel(notice)}
        </span>
        {needsYou ? (
          // A stop that waits on the owner: the steady cue lamp and its word, never a pulse.
          <span
            className="flex shrink-0 items-center gap-1.5 font-semibold text-error-foreground text-xs"
            data-slot="notice-needs-you"
          >
            <span aria-hidden="true" className="size-2 rounded-full bg-error" />
            Needs you
          </span>
        ) : (
          <time
            className="shrink-0 text-muted-foreground text-xs tabular-nums"
            dateTime={notice.at}
          >
            {clockTime(notice.at)}
          </time>
        )}
      </header>
      <p className="act-title px-4 pb-4 text-pretty wrap-anywhere" data-slot="notice-reason">
        {notice.reason}
      </p>
      {/* The act-card foot: what the coordinator did, or the owner's next step, and the PRs. */}
      <div className="grid gap-2 border-t bg-muted px-4 py-3 text-sm">
        {resolved !== undefined && (
          <p className="wrap-anywhere" data-slot="notice-action">
            <span className="text-muted-foreground">Coordinator: </span>
            {resolved.action}
          </p>
        )}
        <p className="wrap-anywhere" data-slot="notice-next">
          <span className="text-muted-foreground">Next: </span>
          {notice.nextStep}
        </p>
        {notice.prLinks.length > 0 && (
          <ul
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
            data-slot="notice-prs"
          >
            {notice.prLinks.map((url) => (
              <li key={url}>
                <a
                  className={cn("inline-flex items-center gap-1", LINK, HIT_COARSE)}
                  href={url}
                  rel="noreferrer"
                  target="_blank"
                >
                  <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
                  {prLabel(url)}
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
