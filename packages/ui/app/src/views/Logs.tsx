// The live log (MET-332): one Studio panel with the mono lines, time and source in fixed
// columns. Each source shows its teammate's character at the smallest step (20 px, idle
// face, no mark, no ring): a log line is history, not live state. 'loop' is the
// coordinator's work; a source the roster does not name keeps an empty slot, so the
// columns stay aligned. On a phone the character stays before its source on the first row.
// The tail holds new lines only while scrolled up (lib/log.ts). The log is global (MET-410):
// with two or more Projects it shows the selected Project's lines and the global lines, and
// one switch shows every Project. Summary folds a repeated line into one row with a count;
// Full shows every line (MET-1069). A warn line carries its glyph, never its tint alone.
import type { AgentView, LogLine } from "@harnessd/shared";
import { ArrowDownIcon, TriangleAlertIcon } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentAvatar, LAMP_SHAPE } from "../components/agent-avatar.tsx";
import { Panel, PanelHead } from "../components/studio/panel.tsx";
import { Button } from "../components/ui/button.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { cn } from "../lib/cn.ts";
import { clockTime } from "../lib/format.ts";
import {
  FOLLOW,
  foldLines,
  isAtBottom,
  type LogCharacter,
  lineTone,
  logCharacter,
  projectLines,
  readLogFull,
  scrollTail,
  type Tail,
  tailView,
  writeLogFull,
} from "../lib/log.ts";
import type { ShellContext } from "../lib/route.ts";
import { ReadFault, StateNote } from "./common.tsx";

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

/**
 * Summary or Full (MET-1069), the same control as the chat's density switch: Summary folds
 * each repeated line into one row with its count, Full shows every line. It persists.
 */
function DensitySwitch({ full, onChange }: { full: boolean; onChange: (full: boolean) => void }) {
  return (
    <fieldset className="m-0 flex shrink-0 border-0 p-0" data-slot="log-density">
      <legend className="sr-only">Log density</legend>
      <div className="inline-flex rounded-md bg-muted p-0.5 text-xs">
        {(
          [
            ["summary", "Summary"],
            ["full", "Full"],
          ] as const
        ).map(([id, label]) => {
          const on = (id === "full") === full;
          return (
            <label
              className={cn(
                "flex h-7 cursor-pointer items-center rounded-sm px-2.5 transition-[color,background-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none pointer-coarse:min-h-11",
                on
                  ? "bg-background font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              key={id}
              title={id === "full" ? "Show every line" : "Fold repeated lines into one row"}
            >
              <input
                checked={on}
                className="sr-only"
                data-density={id}
                name="log-density"
                onChange={() => onChange(id === "full")}
                type="radio"
                value={id}
              />
              {label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** The repeat count of a folded row: "×3", with the first time in words on hover. */
function RepeatCount({ count, firstAt }: { count: number; firstAt: string }) {
  if (count < 2) return null;
  return (
    <span
      className="ms-2 inline-flex rounded-sm border px-1 align-baseline text-2xs text-muted-foreground tabular-nums leading-4"
      data-slot="log-repeat"
      title={`${count} times since ${clockTime(firstAt)}`}
    >
      <span aria-hidden="true">×{count}</span>
      <span className="sr-only">{`, ${count} times since ${clockTime(firstAt)}`}</span>
    </span>
  );
}

/** "1 line", "3 lines". */
const lineCount = (n: number) => `${n} ${n === 1 ? "line" : "lines"}`;

const NO_NAMES: readonly string[] = [];
const NO_LINES: readonly LogLine[] = [];
const NO_AGENTS: readonly AgentView[] = [];

export function Logs({ api, projects }: ShellContext) {
  const logs = api.logs;
  const body = useRef<HTMLDivElement>(null);
  const [tail, setTail] = useState<Tail>(FOLLOW);
  const [everyProject, setEveryProject] = useState(false);
  const [full, setFull] = useState(readLogFull);
  const filterId = useId();
  const names = projects?.names ?? NO_NAMES;
  const selected = projects?.selected;
  // The one filter shows only when the log names Projects: two or more.
  const filtered = names.length >= 2 && selected !== undefined;
  const all = logs.status === "ready" ? logs.data : NO_LINES;
  // One array per input, so the fold below reuses its result between renders.
  const lines = useMemo(
    () => projectLines(all, names, selected, everyProject),
    [all, names, selected, everyProject],
  );
  const { follow, lines: tailLines } = tailView(tail, lines);
  const shown = useMemo(
    () => (full ? tailLines.map((l) => ({ ...l, count: 1, firstAt: l.at })) : foldLines(tailLines)),
    [full, tailLines],
  );
  const roster = api.agents.status === "ready" ? api.agents.data.agents : NO_AGENTS;
  // Each row finds its teammate's character by name: one map, not a search per row.
  const characters = useMemo(
    () => new Map(roster.map((agent) => [agent.name, agent.character])),
    [roster],
  );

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
                  ? `${lineCount(lines.length)} · ${selected} and shared`
                  : filtered
                    ? `${lineCount(lines.length)} · every Project`
                    : lineCount(lines.length)
            }
            title="Live log"
          />
          {logs.status === "ready" && (
            <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2">
              {filtered && (
                <span className="inline-flex items-center gap-2 whitespace-nowrap text-muted-foreground text-xs">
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
              <DensitySwitch
                full={full}
                onChange={(next) => {
                  setFull(next);
                  writeLogFull(next);
                }}
              />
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
          <ReadFault
            onRetry={api.retry.logs}
            text={`Could not load the log. ${logs.error}`}
            word="Not read"
          />
        )}
        {logs.status === "ready" && shown.length === 0 && (
          <div className="p-4" data-slot="log-empty">
            <StateNote
              action={
                filtered && !everyProject ? (
                  <Button
                    onClick={() => {
                      setEveryProject(true);
                      setTail(FOLLOW);
                    }}
                    size="sm"
                    variant="outline"
                  >
                    Show every Project
                  </Button>
                ) : undefined
              }
              word="Quiet"
            >
              {filtered && !everyProject
                ? `No log lines for ${selected} yet. Each loop step and tool call lands here as it runs.`
                : "No log lines yet. Each loop step and tool call lands here as it runs."}
            </StateNote>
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
                const tone = lineTone(line);
                return (
                  <li
                    className={cn(
                      "grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 px-4 md:gap-x-3 py-0.5 transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent md:grid-cols-[4.5rem_9rem_minmax(0,1fr)]",
                      (tone === "warn" || tone === "limited") &&
                        "bg-warning-surface text-warning-foreground",
                      tone === "cue" && "bg-error-surface text-error-foreground",
                    )}
                    data-count={line.count > 1 ? line.count : undefined}
                    data-level={line.level}
                    data-tone={tone}
                    data-source={line.source}
                    key={line.seq}
                  >
                    <time className="text-muted-foreground tabular-nums" dateTime={line.at}>
                      {clockTime(line.at)}
                    </time>
                    <span className="flex min-w-0 items-start gap-2">
                      <SourceMark
                        character={who === undefined ? undefined : characters.get(who.name)}
                        who={who}
                      />
                      <span className="truncate text-muted-foreground">{line.source}</span>
                    </span>
                    {/* On a phone, time and source share the first row; the text takes the
                        full width under them. */}
                    <span className="wrap-anywhere max-md:col-span-2">
                      {tone === "cue" && (
                        <>
                          {/* The steady cue lamp, as Studio's Need you rows show it. */}
                          <span
                            aria-hidden="true"
                            className="me-2 inline-block size-2 rounded-full bg-error align-[0.0625rem]"
                            data-slot="log-cue"
                          />
                          <span className="sr-only">Needs you: </span>
                        </>
                      )}
                      {tone === "limited" && (
                        <>
                          {/* The shared limited mark: the amber ring of Studio, Team and the
                              header, never the cue lamp. */}
                          <span
                            aria-hidden="true"
                            className={cn(
                              "me-2 inline-block size-2.5 rounded-full align-[-0.0625rem]",
                              LAMP_SHAPE.limited,
                            )}
                            data-slot="log-limited"
                          />
                          <span className="sr-only">Limited: </span>
                        </>
                      )}
                      {tone === "warn" && (
                        <>
                          <TriangleAlertIcon
                            aria-hidden="true"
                            className="me-1.5 inline size-3.5 align-[-0.125rem]"
                            data-slot="log-warn"
                          />
                          <span className="sr-only">Warning: </span>
                        </>
                      )}
                      {line.text}
                      <RepeatCount count={line.count} firstAt={line.firstAt} />
                    </span>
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
