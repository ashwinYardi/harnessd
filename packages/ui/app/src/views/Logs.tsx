// The live log (MET-332): one Studio panel with the mono lines, time and source in fixed
// columns. Each source shows its teammate's character at the smallest step (20 px, idle
// face, no mark, no ring): a log line is history, not live state. 'loop' is the
// coordinator's work; a source the roster does not name keeps an empty slot, so the
// columns stay aligned. On a phone the character stays before its source on the first row.
// The tail holds new lines only while scrolled up (lib/log.ts). The log is global (MET-410):
// with two or more Projects it shows the selected Project's lines and the global lines, and
// one switch shows every Project.
import { ArrowDownIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { AgentAvatar } from "../components/agent-avatar.tsx";
import { Panel, PanelHead } from "../components/studio/panel.tsx";
import { Button } from "../components/ui/button.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { cn } from "../lib/cn.ts";
import { clockTime } from "../lib/format.ts";
import {
  FOLLOW,
  isAtBottom,
  type LogCharacter,
  logCharacter,
  projectLines,
  scrollTail,
  type Tail,
  tailView,
} from "../lib/log.ts";
import type { ShellContext } from "../lib/route.ts";
import { StudioEmptyState, StudioErrorState } from "./common.tsx";

/** The 20 px character before a source, or the empty slot that keeps the column. */
function SourceMark({
  who,
  character,
}: {
  who: LogCharacter | undefined;
  character: string | undefined;
}) {
  return (
    <span className="inline-flex size-5 shrink-0 align-top" data-slot="log-avatar-slot">
      {who !== undefined && (
        <AgentAvatar
          agentRole={who.role}
          kind={who.kind}
          character={character}
          name={who.name}
          ringEnter={false}
          size={20}
          state="idle"
        />
      )}
    </span>
  );
}

/** Following or Scrolled up: a Studio chip with its lamp, so the word never stands alone. */
function TailChip({ follow }: { follow: boolean }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-muted-foreground text-xs"
      data-follow={follow || undefined}
      data-slot="log-tail-chip"
    >
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-2 rounded-full",
          follow ? "bg-success" : "border-2 border-placeholder bg-transparent",
        )}
      />
      {follow ? "Following" : "Scrolled up"}
    </span>
  );
}

const NO_NAMES: readonly string[] = [];

export function Logs({ api, projects }: ShellContext) {
  const logs = api.logs;
  const body = useRef<HTMLDivElement>(null);
  const [tail, setTail] = useState<Tail>(FOLLOW);
  const [everyProject, setEveryProject] = useState(false);
  const filterId = useId();
  const names = projects?.names ?? NO_NAMES;
  const selected = projects?.selected;
  // The one filter shows only when the log names Projects: two or more.
  const filtered = names.length >= 2 && selected !== undefined;
  const lines = projectLines(
    logs.status === "ready" ? logs.data : [],
    names,
    selected,
    everyProject,
  );
  const { follow, lines: shown } = tailView(tail, lines);
  const roster = api.agents.status === "ready" ? api.agents.data.agents : [];

  // Runs when lines arrive, not on every clock tick.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run only when lines arrive
  useLayoutEffect(() => {
    const el = body.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [shown.at(-1)?.seq, follow]);

  function onScroll() {
    const el = body.current;
    if (el) setTail((t) => scrollTail(t, isAtBottom(el), lines));
  }

  return (
    <section
      aria-busy={logs.status === "loading"}
      aria-label="Log"
      className="flex min-h-0 flex-1 flex-col px-6 pt-4 pb-6 max-md:px-4 max-md:pb-4"
    >
      <Panel className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
          <PanelHead
            id="log-title"
            meta={
              logs.status !== "ready"
                ? undefined
                : // The scope in words: the switch alone does not say what it hides.
                  filtered && !everyProject
                  ? `${lines.length} lines · ${selected} and shared`
                  : filtered
                    ? `${lines.length} lines · every Project`
                    : `${lines.length} lines`
            }
            title="Live log"
          />
          {logs.status === "ready" && (
            <span className="ml-auto flex items-center gap-3">
              {filtered && (
                <span className="inline-flex items-center gap-2 text-muted-foreground text-xs">
                  <Switch
                    aria-labelledby={filterId}
                    checked={everyProject}
                    data-slot="log-every-project"
                    onCheckedChange={(checked) => {
                      setEveryProject(checked);
                      setTail(FOLLOW);
                    }}
                  />
                  <span id={filterId}>Every Project</span>
                </span>
              )}
              <TailChip follow={follow} />
            </span>
          )}
        </div>
        {logs.status === "loading" && (
          <div aria-hidden="true" className="flex flex-col gap-2.5 p-4" data-slot="log-skeleton">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div className="flex items-center gap-3" key={i}>
                <Skeleton className="h-3 w-14" />
                <Skeleton className="size-5 rounded-full" />
                <Skeleton className="h-3 w-16" />
                <Skeleton className={cn("h-3", i % 2 === 0 ? "w-2/5" : "w-1/3")} />
              </div>
            ))}
          </div>
        )}
        {logs.status === "error" && (
          <div className="p-4">
            <StudioErrorState
              onRetry={api.retry.logs}
              text={`Could not load the log. ${logs.error}`}
            />
          </div>
        )}
        {logs.status === "ready" && shown.length === 0 && (
          <div className="p-4">
            <StudioEmptyState>
              {filtered && !everyProject
                ? `No log lines for ${selected} yet. Each loop step and agent tool call shows here.`
                : "No log lines yet. Each loop step and agent tool call shows here."}
            </StudioEmptyState>
          </div>
        )}
        {logs.status === "ready" && shown.length > 0 && (
          <div
            aria-labelledby="log-title"
            aria-live="off"
            className="min-h-0 flex-1 overflow-y-auto py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onScroll={onScroll}
            ref={body}
            role="log"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be reachable by keyboard
            tabIndex={0}
          >
            <ol className="font-mono text-xs leading-5">
              {shown.map((line) => {
                const who = logCharacter(line.source, roster);
                return (
                  <li
                    className={cn(
                      "grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 px-4 md:gap-x-3 py-0.5 transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent md:grid-cols-[4.5rem_9rem_minmax(0,1fr)]",
                      line.level === "warn" && "bg-warning-surface text-warning-foreground",
                    )}
                    data-level={line.level}
                    data-source={line.source}
                    key={line.seq}
                  >
                    <time className="text-muted-foreground tabular-nums" dateTime={line.at}>
                      {clockTime(line.at)}
                    </time>
                    <span className="flex min-w-0 items-start gap-2">
                      <SourceMark
                        character={roster.find((agent) => agent.name === who?.name)?.character}
                        who={who}
                      />
                      <span className="truncate text-muted-foreground">{line.source}</span>
                    </span>
                    {/* On a phone, time and source share the first row; the text takes the
                        full width under them. */}
                    <span className="wrap-anywhere max-md:col-span-2">{line.text}</span>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
        {logs.status === "ready" && !follow && (
          <Button
            className="absolute right-4 bottom-4 shadow-[var(--shadow-2)]"
            onClick={() => {
              // The button goes away, so focus moves to the log it scrolls.
              body.current?.focus();
              setTail(FOLLOW);
            }}
            size="sm"
            variant="outline"
          >
            <ArrowDownIcon aria-hidden="true" />
            Jump to latest
          </Button>
        )}
      </Panel>
    </section>
  );
}
