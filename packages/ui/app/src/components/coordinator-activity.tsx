// The chat's activity fold (MET-380, D-083): a turn's thinking as one fold. Closed, its header
// is a status line: while the turn runs, a spinner, the latest headline, the time, the turn's
// tokens and the stop hint; after it, the old summary. Open, it lists the steps in seq order:
// reasoning, labelled tool rows with a folded output, Explored and Called-n groups, one live
// checklist and subagent rows with their children. The grouping is pure (lib/activity.ts).
// Ctrl+O folds or opens every step at once (ExpandAllContext). Live updates keep the thread
// still: a block keeps its size, a checklist item changes in place, and nothing scrolls.
// A live subagent row ticks its time and shows a quiet line; a harness-started turn says so.
import type { TodoItem } from "@harnessd/shared";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleDotIcon,
  CircleIcon,
  ListChecksIcon,
} from "lucide-react";
import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ActivityEntry,
  buildSteps,
  callCountText,
  formatElapsed,
  previewLines,
  quietText,
  type ReasoningEntry,
  rawCommand,
  type Step,
  secondsBetween,
  statusHeadline,
  type ToolEntry,
  tokenText,
  toolLabel,
} from "../lib/activity.ts";
import { type GroupItem, thinkingText } from "../lib/chatCards.ts";
import { cn } from "../lib/cn.ts";
import { Markdown } from "../lib/markdown.tsx";
import { Expand, StatusMark, ToolCallDetails } from "./coordinator-tool-card.tsx";
import { Button } from "./ui/button.tsx";
import { Spinner } from "./ui/spinner.tsx";

/** The step entrance: the New message motion (260 ms, --ease-out); reduced motion stills it. */
const ENTER = "animate-chat-entry motion-reduce:animate-none";
/** Hover 140 ms; press scales to 0.97 over 100 ms, as a button (motion.md); reduced motion has no scale and no transition. */
const ROW =
  "[transition:background-color_var(--dur-hover)_var(--ease-out),scale_var(--dur-press)_var(--ease-out)] hover:bg-muted active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-none";

/**
 * The daemon's live progress for quiet subagents (D-101, MET-1055), by call id: when the
 * harness last sent anything, from the `coordinator.progress` event's idle time. The row
 * takes the later of this and its own items' times, so either source can shorten the quiet.
 */
export const SubagentProgressContext = createContext<ReadonlyMap<string, number>>(new Map());

/**
 * The expand-all state of the thread (Ctrl+O). `version` moves on each toggle, so a fold the
 * owner opened by hand still follows the key; a fold that mounts later starts as `all` says.
 */
export const ExpandAllContext = createContext<{ all: boolean; version: number }>({
  all: false,
  version: 0,
});

/** One fold's open state: closed by default, set by a click, and set again by every Ctrl+O. */
function useFold(): [boolean, Dispatch<SetStateAction<boolean>>] {
  const { all, version } = useContext(ExpandAllContext);
  const [open, setOpen] = useState(all);
  const seen = useRef(version);
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    setOpen(all);
  }, [all, version]);
  return [open, setOpen];
}

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronDownIcon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0 text-(--fg-3) transition-transform duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
        open && "rotate-180",
      )}
    />
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one word a call's state adds to its row. Done adds none: the mark says it. */
function stateWord(call: ToolEntry): string | undefined {
  if (call.live) return "Running";
  if (call.status === "error") return "Error";
  if (call.status === "interrupted") return "Interrupted";
  return undefined;
}

/** One tool call: a mark, its label and its time, then a folded output with a preview. */
function ToolRow({
  call,
  now,
  onOpenIssue,
  action,
  quiet,
}: {
  call: ToolEntry;
  now: number;
  onOpenIssue: (key: string) => void;
  /** A subagent's current action: its latest child's label. */
  action?: string | undefined;
  /** A live subagent's quiet line: "No output for 3 min" (MET-1055). */
  quiet?: string | undefined;
}) {
  const [open, setOpen] = useFold();
  const bodyId = useId();
  const word = stateWord(call);
  const subagent = call.toolKind === "subagent";
  const seconds =
    call.live && !subagent
      ? undefined
      : formatElapsed(secondsBetween(call.startedAt, call.endedAt, now));
  const preview = call.result === undefined ? undefined : previewLines(call.result);
  return (
    <div
      className="min-w-0"
      data-call-id={call.callId}
      data-slot="activity-tool"
      data-status={call.live ? "running" : call.status}
      data-tool-kind={call.toolKind}
    >
      <button
        aria-controls={bodyId}
        aria-expanded={open}
        className={cn(
          "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs pointer-coarse:min-h-11",
          ROW,
        )}
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <StatusMark live={call.live} status={call.status} />
        <span className="min-w-0 flex-1 truncate" title={rawCommand(call) ?? toolLabel(call)}>
          {toolLabel(call)}
        </span>
        {word !== undefined && (
          <span
            className={cn(
              "shrink-0",
              call.status === "error" ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {word}
          </span>
        )}
        {seconds !== undefined && (
          <span className="shrink-0 text-muted-foreground tabular-nums">{seconds}</span>
        )}
        <Chevron open={open} />
      </button>
      {subagent && call.live && (
        // One fixed line while the subagent runs (motion review): the action and the quiet
        // time change in place, so the rows under it never move when a quiet spell starts.
        <p
          className="ml-8 flex min-w-0 gap-1.5 text-(--fg-3) text-xs"
          data-slot="activity-subagent-line"
        >
          {action === undefined ? (
            <span className="min-w-0 truncate">Working</span>
          ) : (
            <span className="min-w-0 truncate" data-slot="activity-subagent-action">
              {action}
            </span>
          )}
          {quiet !== undefined && (
            <span className="shrink-0 tabular-nums" data-slot="activity-subagent-quiet">
              <span aria-hidden="true">· </span>
              {quiet}
            </span>
          )}
        </p>
      )}
      {!open && preview !== undefined && preview.lines.some((line) => line.trim() !== "") && (
        <div
          className="ml-8 min-w-0 font-mono text-(--fg-3) text-xs leading-relaxed"
          data-slot="activity-preview"
        >
          {preview.lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines of one fixed preview
            <p className="truncate" key={index}>
              {line === "" ? " " : line}
            </p>
          ))}
          {preview.more > 0 && <p>{`+${preview.more} lines`}</p>}
        </div>
      )}
      <div id={bodyId}>
        <Expand open={open}>
          <div className="mx-2 mt-1 mb-1 rounded-md border bg-card">
            <ToolCallDetails entry={call} framed onOpenIssue={onOpenIssue} />
          </div>
        </Expand>
      </div>
    </div>
  );
}

/** A group header (Explored, Called-n): a mark, its words and a chevron, over its rows. */
function GroupRow({
  slot,
  title,
  detail,
  running,
  error,
  calls,
  now,
  onOpenIssue,
}: {
  slot: "activity-explored" | "activity-called";
  title: string;
  detail?: string;
  running: boolean;
  error: boolean;
  calls: ToolEntry[];
  now: number;
  onOpenIssue: (key: string) => void;
}) {
  const [open, setOpen] = useFold();
  const bodyId = useId();
  return (
    <div className="min-w-0" data-open={open} data-slot={slot}>
      <button
        aria-controls={bodyId}
        aria-expanded={open}
        className={cn(
          "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs pointer-coarse:min-h-11",
          ROW,
        )}
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <StatusMark live={running} status={error ? "error" : "done"} />
        <span className="min-w-0 flex-1 truncate">
          {title}
          {detail !== undefined && <span className="text-muted-foreground">{` · ${detail}`}</span>}
        </span>
        {running && <span className="shrink-0 text-muted-foreground">Running</span>}
        {!running && error && <span className="shrink-0 text-destructive-foreground">Error</span>}
        <Chevron open={open} />
      </button>
      <div id={bodyId}>
        <Expand open={open}>
          <div className="ml-4 grid gap-0.5 pb-1">
            {calls.map((call) => (
              <ToolRow call={call} key={call.key} now={now} onOpenIssue={onOpenIssue} />
            ))}
          </div>
        </Expand>
      </div>
    </div>
  );
}

/** One reasoning block: dimmed, markdown, folded to its first two lines. */
function ReasoningRow({ entry }: { entry: ReasoningEntry }) {
  const [open, setOpen] = useFold();
  const long = entry.text.length > 140 || entry.text.trim().split("\n").length > 2;
  return (
    <div
      className="min-w-0 px-2 py-1"
      data-slot="activity-reasoning"
      data-streaming={entry.streaming ? "" : undefined}
    >
      <div
        className={cn(
          "min-w-0 text-(--fg-3) text-xs leading-relaxed [&_*]:text-xs [&_p]:my-0",
          !open && "max-h-[2lh] overflow-hidden",
        )}
        data-slot="activity-reasoning-text"
      >
        <Markdown streaming={entry.streaming} text={entry.text} />
      </div>
      {long && (
        <button
          aria-expanded={open}
          className="mt-0.5 rounded-sm text-(--fg-3) text-xs underline decoration-border underline-offset-2 hover:text-foreground pointer-coarse:min-h-11"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** The live checklist: one per turn, from the latest todo call, updated in place. */
function PlanRow({ todos, current }: { todos: TodoItem[]; current: number | undefined }) {
  const done = todos.filter((todo) => todo.status === "done").length;
  return (
    <section
      aria-label="Plan"
      className="mx-2 min-w-0 rounded-md border bg-card px-3 py-2"
      data-slot="activity-plan"
    >
      <p className="mb-1 flex items-center gap-2 font-medium text-xs">
        <ListChecksIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        Plan
        <span className="font-normal text-muted-foreground tabular-nums">
          {`${done} of ${todos.length} done`}
        </span>
      </p>
      <ul className="grid gap-0.5">
        {todos.map((todo, index) => {
          const isCurrent = index === current;
          return (
            <li
              className="flex min-h-6 min-w-0 items-start gap-2 text-xs"
              data-current={isCurrent ? "" : undefined}
              data-status={todo.status}
              // biome-ignore lint/suspicious/noArrayIndexKey: the plan is positional; an item's text may repeat
              key={`${index}-${todo.text}`}
            >
              <span className="mt-[calc((1lh-0.875rem)/2)] shrink-0">
                {todo.status === "done" ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 text-success-foreground" />
                ) : isCurrent ? (
                  <CircleDotIcon aria-hidden="true" className="size-3.5 text-foreground" />
                ) : (
                  <CircleIcon aria-hidden="true" className="size-3.5 text-(--fg-3)" />
                )}
              </span>
              <span
                className={cn(
                  "min-w-0 flex-1 wrap-anywhere",
                  todo.status === "done" && "text-muted-foreground",
                )}
              >
                {todo.text}
              </span>
              {isCurrent && (
                <span className="shrink-0 font-medium text-foreground">
                  {todo.status === "in_progress" ? "In progress" : "Next"}
                </span>
              )}
              {!isCurrent && todo.status === "done" && <span className="sr-only">Done</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * A subagent: its own row and live status, with its calls nested under it. While it runs, the
 * row's time ticks each second and a quiet line names how long it wrote nothing (MET-1055).
 */
function SubagentRow({
  step,
  now,
  onOpenIssue,
}: {
  step: Extract<Step, { type: "subagent" }>;
  now: number;
  onOpenIssue: (key: string) => void;
}) {
  const heard = useContext(SubagentProgressContext).get(step.call.callId);
  const last =
    heard === undefined ? step.lastOutputAt : Math.max(heard, step.lastOutputAt ?? heard);
  return (
    <div className="min-w-0" data-slot="activity-subagent">
      <ToolRow
        action={step.action}
        call={step.call}
        now={now}
        onOpenIssue={onOpenIssue}
        quiet={quietText(last, now)}
      />
      {step.children.length > 0 && (
        <div className="ml-5 grid gap-0.5" data-slot="activity-subagent-children">
          <StepList now={now} onOpenIssue={onOpenIssue} steps={step.children} />
        </div>
      )}
    </div>
  );
}

/** The steps, in order. A step that arrives after the list mounted enters; history does not. */
function StepList({
  steps,
  now,
  onOpenIssue,
}: {
  steps: Step[];
  now: number;
  onOpenIssue: (key: string) => void;
}) {
  const first = useRef<ReadonlySet<string> | undefined>(undefined);
  if (first.current === undefined) first.current = new Set(steps.map((step) => step.key));
  return (
    <>
      {steps.map((step) => {
        // Reasoning streams in place and is never re-keyed into an entrance (motion review).
        const enters = step.type !== "reasoning" && !first.current?.has(step.key);
        return (
          <div
            className={cn("min-w-0", enters && ENTER)}
            data-enter={enters ? "" : undefined}
            key={step.key}
          >
            {step.type === "reasoning" ? (
              <ReasoningRow entry={step.entry} />
            ) : step.type === "tool" ? (
              <ToolRow call={step.call} now={now} onOpenIssue={onOpenIssue} />
            ) : step.type === "explored" ? (
              <GroupRow
                calls={step.calls}
                detail={[
                  step.reads > 0 ? plural(step.reads, "read") : undefined,
                  step.searches > 0 ? plural(step.searches, "search", "searches") : undefined,
                ]
                  .filter(Boolean)
                  .join(", ")}
                error={step.error}
                now={now}
                onOpenIssue={onOpenIssue}
                running={step.running}
                slot="activity-explored"
                title="Explored"
              />
            ) : step.type === "called" ? (
              <GroupRow
                calls={step.calls}
                error={step.error}
                now={now}
                onOpenIssue={onOpenIssue}
                running={step.running}
                slot="activity-called"
                title={`Called ${step.tool} ${step.calls.length} times`}
              />
            ) : step.type === "subagent" ? (
              <SubagentRow now={now} onOpenIssue={onOpenIssue} step={step} />
            ) : (
              <PlanRow current={step.current} todos={step.todos} />
            )}
          </div>
        );
      })}
    </>
  );
}

/** The turn's fold: the status line over the steps. Closed by default. */
export function ThinkingFold({
  item,
  onOpenIssue,
}: {
  item: Extract<GroupItem, { kind: "thinking" }>;
  onOpenIssue: (key: string) => void;
}) {
  const [open, setOpen] = useFold();
  const [now, setNow] = useState(Date.now);
  const detailsId = useId();
  const entries: ActivityEntry[] = useMemo(
    () => [...item.calls, ...item.reasoning],
    [item.calls, item.reasoning],
  );
  const steps = useMemo(() => buildSteps(entries), [entries]);
  const current = item.calls.findLast((call) => call.live);
  const running =
    item.timing?.state === undefined &&
    (item.timing?.startedAt !== undefined ||
      current !== undefined ||
      item.reasoning.some((block) => block.streaming));
  const error = item.calls.some((call) => call.status === "error");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const startedAt =
    item.timing?.startedAt ??
    Math.min(...item.calls.map((call) => Date.parse(call.startedAt)), Number.POSITIVE_INFINITY);
  const elapsed = formatElapsed(Number.isFinite(startedAt) ? (now - startedAt) / 1000 : 0);
  const tokens = tokenText(item.usage);
  const count = callCountText(entries);
  // D-101: a turn the harness started by itself (a task result) has no owner message above.
  const origin = item.timing?.origin === "background" && (
    <span className="shrink-0" data-slot="activity-origin">
      Started by the harness
    </span>
  );

  return (
    <div
      className="min-w-0 rounded-lg border bg-card"
      data-running={running ? "" : undefined}
      data-slot="coordinator-thinking"
    >
      <Button
        aria-controls={detailsId}
        aria-expanded={open}
        className="h-auto min-h-8 w-full flex-wrap justify-start gap-x-2 gap-y-0.5 px-3 py-1.5 text-left font-normal text-muted-foreground"
        onClick={() => setOpen((value) => !value)}
        onMouseDown={(event) => {
          // Keep the owner's draft active when they peek at the fold with a pointer.
          const thread = event.currentTarget.closest('[data-slot="coordinator-thread"]');
          if (thread?.querySelector('[data-slot="coordinator-input"]') === document.activeElement) {
            event.preventDefault();
          }
        }}
        variant="ghost"
      >
        {running ? (
          <>
            <Spinner aria-hidden="true" className="size-3.5 shrink-0" />
            <span
              className="min-w-0 flex-1 basis-40 truncate text-foreground"
              data-slot="activity-headline"
            >
              {statusHeadline(entries)}
            </span>
            {origin}
            <span className="shrink-0 tabular-nums" data-slot="activity-elapsed">
              {elapsed}
            </span>
            {tokens !== undefined && (
              <span className="shrink-0 tabular-nums" data-slot="activity-tokens">
                {tokens}
              </span>
            )}
            {error && (
              <span className="flex shrink-0 items-center gap-1 text-destructive-foreground">
                <StatusMark live={false} status="error" />
                Error
              </span>
            )}
            <span className="shrink-0" data-slot="activity-stop-hint">
              Esc to stop
            </span>
          </>
        ) : (
          <>
            <span className="shrink-0 tabular-nums">{thinkingText(item, now)}</span>
            {origin}
            {count !== undefined && (
              <span className="shrink-0 whitespace-nowrap">
                <span aria-hidden="true">· </span>
                <span data-slot="activity-count">{count}</span>
              </span>
            )}
            {error && (
              <span className="flex shrink-0 items-center gap-1 text-destructive-foreground">
                <StatusMark live={false} status="error" />
                Error
              </span>
            )}
          </>
        )}
        <Chevron open={open} />
      </Button>
      <div id={detailsId}>
        <Expand open={open}>
          <div className="grid gap-0.5 border-t px-1 py-1.5" data-slot="activity-steps">
            <StepList now={now} onOpenIssue={onOpenIssue} steps={steps} />
          </div>
        </Expand>
      </div>
    </div>
  );
}
