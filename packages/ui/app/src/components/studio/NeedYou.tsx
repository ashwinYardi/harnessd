// Need you (MET-326, calls 10 to 13): the loudest thing on the Studio. One cue-tinted
// panel lists every board issue in Needs input or Blocked, oldest first, with the teammate
// who holds it, the reason and its actions. Row 1 takes A and O, row 2 Shift+A and
// Shift+O; later rows reach by Tab and Enter. With nothing open, the clean day shows two
// teammates' happy faces and one true sentence from real counts, with no animation.

import type { NeedYouRow, Teammate } from "../../lib/studio.ts";
import { isLocalTask } from "../../lib/task-source.ts";
import { AgentAvatar } from "../agent-avatar.tsx";
import { Button } from "../ui/button.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { KeyHint, PanelFault } from "./panel.tsx";

/**
 * One row's actions, in key order: the first takes R (reply, or review the PR), the second
 * O. Unmodified `a` belongs to the Studio's All projects toggle (MET-411).
 */
export interface NeedYouAction {
  id: "answer" | "open-pr" | "open-linear" | "open-issue";
  label: string;
  /** The single key, "R" or "O"; the second row adds Shift. */
  key: "R" | "O";
  run: () => void;
}

/** The actions a row offers (call 11): Answer or Open PR first, Open in Linear second. */
export function rowActions(
  row: NeedYouRow,
  prUrl: string | undefined,
  run: {
    answer: (row: NeedYouRow) => void;
    openUrl: (url: string) => void;
    /** Opens the issue's detail pane in the app (local tasks have no web page). */
    openIssue?: (row: NeedYouRow) => void;
  },
): NeedYouAction[] {
  // A local task's url is a repo path, not a page: its way out opens the pane (MET-393).
  const linear: NeedYouAction = isLocalTask(row.issue.url)
    ? { id: "open-issue", label: "Open task", key: "O", run: () => run.openIssue?.(row) }
    : {
        id: "open-linear",
        label: "Open in Linear",
        key: "O",
        run: () => run.openUrl(row.issue.url),
      };
  if (row.kind === "needs_input") {
    return [{ id: "answer", label: "Answer", key: "R", run: () => run.answer(row) }, linear];
  }
  if (prUrl !== undefined) {
    return [{ id: "open-pr", label: "Open PR", key: "R", run: () => run.openUrl(prUrl) }, linear];
  }
  return [linear];
}

/** The key hint of an action on row `index`: rows 1 and 2 only. */
export function actionKeys(action: NeedYouAction, index: number): string[] | undefined {
  if (index === 0) return [action.key];
  if (index === 1) return [`⇧${action.key}`];
  return undefined;
}

export function NeedYouPanel({
  rows,
  actions,
  waited,
  tagRow,
  keyed = true,
}: {
  rows: readonly NeedYouRow[];
  actions: (row: NeedYouRow) => NeedYouAction[];
  waited: string | undefined;
  /** Names the Project each row came from (MET-411): a 4 px tag before the issue key. */
  tagRow?: (row: NeedYouRow) => string | undefined;
  /**
   * The single-letter row keys (A, O, Shift) apply to one Project's rows only. The merged
   * All projects list drops them: its rows open by button, and 'a' toggles the view.
   */
  keyed?: boolean;
}) {
  return (
    <section
      aria-labelledby="studio-needs-h"
      className="min-w-0 overflow-hidden rounded-xl border border-(--cue-line) bg-(--cue-ground) shadow-[var(--shadow-2)]"
      data-slot="studio-need-you"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 pt-4 pb-2 max-md:px-4 max-md:pt-3">
        <span
          aria-hidden="true"
          className="inline-block size-3 shrink-0 rounded-full bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]"
        />
        <h2 className="studio-h2 text-error-foreground" id="studio-needs-h">
          {rows.length} need you
        </h2>
        {waited !== undefined && (
          <span className="text-meta text-(--cue-text) tabular-nums">oldest waits {waited}</span>
        )}
      </div>
      <ul className="grid px-2 pb-2">
        {rows.map((row, index) => {
          const tag = tagRow?.(row);
          return (
            <NeedYouItem
              actions={actions(row)}
              index={index}
              key={`${tag ?? "solo"}-${row.issue.key}`}
              keyed={keyed}
              row={row}
              tag={tag}
            />
          );
        })}
      </ul>
    </section>
  );
}

function NeedYouItem({
  row,
  index,
  actions,
  keyed,
  tag,
}: {
  row: NeedYouRow;
  index: number;
  actions: NeedYouAction[];
  keyed: boolean;
  /** The Project the row came from, when the panel merges Projects (MET-411). */
  tag: string | undefined;
}) {
  return (
    <li
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-lg p-3 transition-colors duration-(--dur-hover) ease-(--ease-out) focus-within:bg-(--cue-raised) hover:bg-(--cue-raised) max-md:grid-cols-[auto_minmax(0,1fr)] max-md:items-start [&+&]:rounded-t-none [&+&]:border-t [&+&]:border-t-[color-mix(in_oklch,var(--cue-line)_50%,transparent)]"
      data-issue={row.issue.key}
      data-slot="studio-need-row"
    >
      <AgentAvatar
        agentRole={row.teammate.role}
        kind={row.teammate.kind}
        character={row.teammate.character}
        name={row.teammate.name}
        ringEnter={false}
        size={32}
        state={row.kind === "needs_input" ? "needs_you" : "blocked"}
      />
      <div className="min-w-0">
        <p className="truncate font-semibold max-md:line-clamp-2 max-md:whitespace-normal max-md:[text-wrap:pretty]">
          {row.issue.title}
        </p>
        <p className="truncate font-[550] text-(--cue-text) text-meta max-md:whitespace-normal">
          {tag !== undefined && (
            <>
              <span
                className="rounded-sm border border-(--cue-line) px-1 py-px"
                data-slot="need-tag"
              >
                {tag}
              </span>
              <span aria-hidden="true"> · </span>
              <span className="sr-only">, from {tag}, </span>
            </>
          )}
          <span className="font-mono">{row.issue.key}</span>
          <span aria-hidden="true"> · </span>
          <span className="sr-only">, </span>
          {row.reason}
          <span className="sr-only">, held by {row.teammate.name}</span>
        </p>
      </div>
      <div className="flex flex-wrap gap-2 max-md:col-start-2 max-md:mt-2">
        {actions.map((action, i) => {
          const keys = keyed ? actionKeys(action, index) : undefined;
          const primary = i === 0 && action.id !== "open-linear" && action.id !== "open-issue";
          return (
            <Button
              aria-keyshortcuts={keys?.[0]?.replace("⇧", "Shift+")}
              data-action={action.id}
              key={action.id}
              className="text-xs"
              size="sm"
              variant={primary ? "destructive" : "outline"}
              onClick={action.run}
            >
              {action.label}
              {action.id !== "answer" && <span className="sr-only"> (opens a new tab)</span>}
              {keys && <KeyHint keys={keys} onFill={primary} />}
            </Button>
          );
        })}
      </div>
    </li>
  );
}

/**
 * The clean day (call 13): two teammates' happy faces at 56 px, the heading and one true
 * sentence. A data state, not a motion: it re-renders with no animation.
 */
export function CleanDay({ pair, sentence }: { pair: readonly Teammate[]; sentence: string }) {
  return (
    <section
      aria-labelledby="studio-calm-h"
      className="flex min-w-0 items-center gap-4 rounded-xl border border-border bg-card px-5 py-4 shadow-[var(--shadow-1)] max-md:flex-col max-md:items-start"
      data-slot="studio-clean-day"
    >
      <span className="flex shrink-0">
        {pair.map((mate, i) => (
          <AgentAvatar
            agentRole={mate.role}
            kind={mate.kind}
            className={
              i > 0
                ? "-ml-2.5 [&>span:first-child]:shadow-[0_0_0_3px_var(--surface)]"
                : "[&>span:first-child]:shadow-[0_0_0_3px_var(--surface)]"
            }
            key={mate.name}
            character={mate.character}
            name={mate.name}
            size={56}
            state="won"
          />
        ))}
      </span>
      <div className="min-w-0">
        <h2 className="studio-h2" id="studio-calm-h">
          Nothing needs you
        </h2>
        <p className="text-meta text-muted-foreground" data-slot="studio-clean-sentence">
          {sentence}
        </p>
      </div>
    </section>
  );
}

/** The Need you panel while the board's first read is in flight. */
export function NeedYouSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="grid gap-3 rounded-xl border border-border bg-card px-5 py-4 shadow-[var(--shadow-1)]"
    >
      <Skeleton className="h-6 w-36" />
      <div className="flex items-center gap-3">
        <Skeleton className="size-8" shape="pill" />
        <div className="grid flex-1 gap-1.5">
          <Skeleton className="h-4 w-3/5" />
          <Skeleton className="h-3 w-2/5" />
        </div>
      </div>
    </div>
  );
}

/** A board error (call 18): the panel keeps the last good rows and names the failure. */
export function NeedYouFault({
  text,
  lastGoodAt,
  onRetry,
  alone = false,
}: {
  text: string;
  lastGoodAt: string | undefined;
  onRetry: () => void;
  /** No good read of the board (MET-1067): the fault stands in the panel's place. */
  alone?: boolean;
}) {
  return (
    <PanelFault
      alone={alone}
      className={alone ? "" : "px-1"}
      lastGoodAt={lastGoodAt}
      text={text}
      onRetry={onRetry}
    />
  );
}
