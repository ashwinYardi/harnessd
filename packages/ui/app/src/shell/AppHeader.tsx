// The header across the content (D-075): 72 px tall (60 px below 768 px), the view title
// in the display face, the live context in the head facts — the holds with their hollow
// amber lamp, the last poll — and the "need you" pill with the Needs you count, cue red
// with a word, hidden while nothing waits. While paused the band takes the hold tint, so
// the state shows from across the room. The one pause control lives in the sidebar's
// loop panel (MET-303).
//

import type { HarnessLimit } from "@harnessd/shared";
import { PlayIcon } from "lucide-react";
import { ServiceLogo } from "../components/service-logo.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { cn } from "../lib/cn.ts";
import { sinceText } from "../lib/format.ts";
import { limitParts, limitText } from "../lib/limits.ts";
import { useNow } from "../lib/now.ts";
import type { PauseView } from "../lib/pause.ts";
import { harnessService } from "../lib/services.ts";

interface AppHeaderProps {
  title: string;
  navigation?: React.ReactNode;
  mobileAction?: React.ReactNode;
  pause: PauseView;
  pauseUnknown: string | undefined;
  lastPollAt: string | null | undefined;
  /** Harness holds in force; one entry each. */
  limits: readonly HarnessLimit[];
  needsYou: number;
  boardDown: boolean;
  onShowNeedsYou: () => void;
  /** Set while the loop has not started (D-026). */
  setup?:
    | { ready: boolean; starting: boolean; onStart: () => void; onFinish: () => void }
    | undefined;
}

export function AppHeader({
  title,
  navigation,
  mobileAction,
  pause,
  pauseUnknown,
  lastPollAt,
  limits,
  needsYou,
  boardDown,
  onShowNeedsYou,
  setup,
}: AppHeaderProps) {
  const paused = pause.shown.paused;
  return (
    <header
      className={cn(
        "flex h-15 shrink-0 items-center gap-2 px-3 transition-colors duration-(--dur-base) ease-(--ease-out) sm:gap-3 sm:px-4 md:h-18 md:gap-5 md:px-6",
        "border-b",
        paused && "border-warning/50 bg-warning/16 dark:bg-warning/20",
      )}
      data-paused={paused || undefined}
    >
      {navigation}
      <h1 className="truncate font-display text-[1.75rem] leading-none font-bold tracking-[-0.02em] [font-stretch:82%] md:text-display">
        {title}
      </h1>
      <div className="flex min-w-0 flex-1 items-center gap-3 text-muted-foreground text-xs md:gap-4">
        <p className="min-w-0 truncate" role="status" aria-live="polite">
          {paused && (
            <span className="font-medium text-warning-foreground">
              {pause.busy === "pausing" ? "Pausing all agents." : "Paused. Nothing is dispatched."}
            </span>
          )}
          {!paused && pauseUnknown && (
            <span className="text-warning-foreground">Pause state unknown: {pauseUnknown}</span>
          )}
        </p>
        {/* Always in the tree, so a screen reader hears a hold start and end. Empty, it
            gives back its flex gap, so the header does not move. A hold reads its hollow
            amber lamp with its words, never colour alone (personas.md). */}
        <p
          className={cn(
            "flex min-w-0 items-center gap-2 empty:-ml-2 max-md:overflow-hidden lg:gap-4",
            needsYou > 0 && "max-md:sr-only",
          )}
          role="status"
        >
          {limits.map((h, i) => {
            const many = limits.length > 2;
            const service = harnessService(h.harness);
            const text = limitText(h);
            const parts = limitParts(h);
            // Below lg the logo names the harness: "until 18:37" shows. The title and a
            // screen reader keep the whole text.
            const narrow = service ? "sr-only lg:not-sr-only" : undefined;
            return (
              <span
                className={cn(
                  "inline-flex min-w-0 shrink-0 items-center gap-2 whitespace-nowrap lg:shrink",
                  // Below 768 px one hold fits beside the buttons (MET-1067): the rest
                  // stay for a screen reader, and the count below names them.
                  i > 0 ? "max-md:sr-only" : "max-md:shrink",
                  // Three or more holds show the first with its name and a "+N" count up to
                  // 2xl, so no chip loses its name and the freshness label is never cut
                  // (MET-1069).
                  many && i > 0 && "max-2xl:sr-only",
                  paused && "text-warning-foreground",
                )}
                key={h.harness}
                // A narrow header cuts the text; the pointer gets it whole.
                title={text}
              >
                <span
                  aria-hidden="true"
                  className="inline-block size-2.5 shrink-0 rounded-full border-2 border-warning bg-transparent"
                />
                {service && <ServiceLogo className="size-3.5" service={service} />}
                <span className="truncate">
                  <span className={narrow}>{parts.name}</span>
                  <span>{parts.until}</span>
                  {parts.backoff && <span className={narrow}>{parts.backoff}</span>}
                </span>
              </span>
            );
          })}
          {limits.length > 1 && (
            <span
              aria-hidden="true"
              className={cn(
                "shrink-0 text-muted-foreground tabular-nums",
                limits.length > 2 ? "2xl:hidden" : "md:hidden",
              )}
              data-slot="hold-more"
              title={limits.map(limitText).join(", ")}
            >
              +{limits.length - 1}
            </span>
          )}
        </p>
        {/* Outside the live region: it changes every second. A hold needs the room more. */}
        {/* One freshness label (MET-1069): a failed board read says so in its badge, so
            the poll time does not show beside it. */}
        {!paused && !pauseUnknown && !boardDown && (
          <span
            className={cn(
              "hidden shrink-0 whitespace-nowrap",
              limits.length > 0 ? "xl:inline" : "md:inline",
            )}
          >
            {lastPollAt ? <LastPoll at={lastPollAt} /> : "No poll yet"}
          </span>
        )}
      </div>
      {mobileAction}
      {boardDown && (
        // A failed read is neutral, never hold amber or cue red (MET-1067, DESIGN.md).
        <Badge size="lg" variant="outline">
          Board not read
        </Badge>
      )}
      {/* The needs-you pill (the prototype's .needs-pill): the count and its word on the
          cue ground, a lit lamp beside them, hidden while nothing waits. It opens the
          board's Needs you column. The press scales at the press token beside the hover's
          140 ms colours (motion.md, Press and Hover). */}
      {needsYou > 0 && (
        <button
          // The name starts with the visible words, "2 need you" (WCAG 2.5.3, MET-1069).
          aria-label={`${needsYou} ${needsYou === 1 ? "needs" : "need"} you: ${needsYou === 1 ? "issue" : "issues"} on the board`}
          className="inline-flex h-8 shrink-0 items-center gap-2 rounded-full border border-(--cue-line) bg-error-surface ps-2 pe-3 font-medium text-error-foreground text-sm outline-none [transition:background-color_var(--dur-hover)_var(--ease-out),scale_var(--dur-press)_var(--ease-out)] hover:bg-(--cue-raised) focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background motion-safe:active:scale-[0.97]"
          data-needs-pill
          onClick={onShowNeedsYou}
          type="button"
        >
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-full bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]"
          />
          <span className="tabular-nums">{needsYou}</span>
          <span className="max-sm:sr-only">{needsYou === 1 ? "needs you" : "need you"}</span>
        </button>
      )}
      {setup && (
        <>
          <Badge className="hidden sm:inline-flex" variant="warning" size="lg">
            Not started
          </Badge>
          {setup.ready ? (
            <Button disabled={setup.starting} onClick={setup.onStart}>
              {setup.starting ? <Spinner /> : <PlayIcon aria-hidden="true" />}
              Start
            </Button>
          ) : (
            <Button className="hidden sm:inline-flex" onClick={setup.onFinish} variant="outline">
              Finish setup
            </Button>
          )}
        </>
      )}
    </header>
  );
}

/** The status line's poll age: the only part of the header on the 1 s clock (MET-1025). */
function LastPoll({ at }: { at: string }) {
  const now = useNow();
  return <>{`Last poll ${sinceText(at, now)}`}</>;
}
