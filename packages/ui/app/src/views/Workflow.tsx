// The Workflow view (MET-1081, D-101, D-103): the current version's stages in their fixed
// order, every version newest first, and one write, undo. The coordinator edits stages from
// chat or ctl; this view only shows them. It reads on open, on a Project switch (the shell
// remounts), after an undo and on window focus. No stream event carries a workflow change.
//
// Visual reference (D-075): the stage list follows the Studio running order (a ruled track
// with one station per stage), and the rows follow the Board and Team panels.
import type {
  WorkflowHistoryView,
  WorkflowStage,
  WorkflowStageId,
  WorkflowVersionView,
  WorkflowView,
} from "@harnessd/shared";
import { ChevronDownIcon, ShieldCheckIcon, Undo2Icon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Expand } from "../components/coordinator-tool-card.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { Kbd } from "../components/ui/kbd.tsx";
import { ScrollArea } from "../components/ui/scroll-area.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { toast } from "../components/ui/toast.tsx";
import { cn } from "../lib/cn.ts";
import { undoWorkflowCommand } from "../lib/commands.ts";
import { selectedProject } from "../lib/projects.ts";
import type { ShellContext } from "../lib/route.ts";
import { isTypingTarget } from "../lib/shortcut.ts";
import {
  changedOf,
  isBuiltIn,
  newestFirst,
  ON_FAIL_TEXT,
  passText,
  readWorkflow,
  readWorkflowHistory,
  restoredBy,
  STAGE_LABEL,
  stageRole,
  stageRows,
  type UndoPlan,
  undoPlan,
  undoWorkflow,
  WHEN_TEXT,
} from "../lib/workflow.ts";
import { ErrorState, ReadFault } from "./common.tsx";

const NOTHING = "Nothing to undo.";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const STAMP = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** A version's time, or nothing for version 1: it is built into code and has no edit time. */
function When({ at }: { at: string }) {
  return <time dateTime={at}>{STAMP.format(new Date(at))}</time>;
}

/** The stage list's two columns from 768 px: the stage, then its four facts. */
const STAGE_COLS = "md:grid-cols-[minmax(7rem,10rem)_minmax(0,1fr)]";
/** The facts: two by two on a phone, then four columns sized to their usual words. */
const FACT_COLS = "sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.1fr)_minmax(0,0.8fr)_minmax(0,1.3fr)]";

const PANEL = "rounded-xl border bg-card shadow-(--shadow-1)";

type Read =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; current: WorkflowView; history: WorkflowHistoryView };

/** The undo dialog's step: confirm, sending, or the owner confirm a weakening needs. */
/**
 * Each step keeps the revision the owner saw when the dialog opened (review R1): a focus
 * read can move the view to a newer version while the dialog is open, and the undo must
 * still name the old one, so the daemon answers stale_workflow instead of undoing a change
 * the owner never saw. The owner confirm sends the same revision.
 */
type UndoStep =
  | { step: "confirm"; plan: UndoPlan; revision: number; busy: boolean }
  | {
      step: "weakens";
      plan: UndoPlan;
      revision: number;
      stages: WorkflowStageId[];
      text: string;
      busy: boolean;
    };

/** One fact of a stage: a label over its value. */
function Fact({
  label,
  compact,
  children,
}: {
  label: string;
  compact: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-0.5">
      {/* From 768 px one header row names the columns, so each row's label is for a reader. */}
      <dt className={cn("text-meta text-placeholder", !compact && "md:sr-only")}>{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

/**
 * The stage list, one station per stage on a ruled track. A removed review or QA stage keeps
 * its slot as one muted row, so the order reads the same across versions.
 */
function StageList({
  stages,
  compact = false,
}: {
  stages: readonly WorkflowStage[];
  compact?: boolean;
}) {
  const rows = stageRows(stages);
  return (
    <>
      {!compact && (
        <div
          aria-hidden="true"
          className="hidden grid-cols-[1rem_minmax(0,1fr)] gap-x-4 px-5 pt-3 text-meta text-placeholder md:grid"
          data-slot="workflow-columns"
        >
          <span />
          <div className={cn("grid gap-x-6", STAGE_COLS)}>
            <span>Stage</span>
            <div className={cn("grid gap-x-4", FACT_COLS)}>
              <span>When</span>
              <span>Pass</span>
              <span>Rounds</span>
              <span>On fail</span>
            </div>
          </div>
        </div>
      )}
      <ol
        aria-label="Stages"
        className={cn("grid", compact ? "px-3 py-1" : "px-4 py-2 sm:px-5")}
        data-slot="workflow-stages"
      >
        {rows.map(({ id, stage }, index) => (
          <li
            className={cn(
              "relative grid grid-cols-[1rem_minmax(0,1fr)] gap-x-3 sm:gap-x-4",
              compact ? "py-2" : "py-3",
            )}
            data-removed={stage === undefined ? "" : undefined}
            data-stage-row={id}
            key={id}
          >
            {/* The running order's track: a hairline through every station, a tick at each. */}
            <span aria-hidden="true" className="relative flex justify-center">
              <span
                className={cn(
                  // The hairline joins the stations: it starts at the first station's tick
                  // and stops at the last one's, never past either end.
                  // A removed stage's slot dashes the hairline instead of a tick.
                  "absolute",
                  stage === undefined ? "w-0 border-input border-l border-dashed" : "w-px bg-input",
                  index === 0 ? "top-1.5" : compact ? "-top-2" : "-top-3",
                  index !== rows.length - 1
                    ? compact
                      ? "-bottom-2"
                      : "-bottom-3"
                    : compact
                      ? "h-3.5"
                      : "h-4.5",
                )}
              />
              {/* Each station is a 9 px tick across the hairline, in the strong line ink
                (tokens.md, running-order track): no dot, no lamp colour. */}
              {stage !== undefined && (
                <span className="relative mt-1.5 h-px w-2.5 bg-input" data-slot="workflow-tick" />
              )}
            </span>
            {stage === undefined ? (
              <p className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-muted-foreground">
                <span className="studio-station text-placeholder">{STAGE_LABEL[id]}</span>
                <span className="text-meta">Not in this version</span>
              </p>
            ) : (
              <div className={cn("grid min-w-0 gap-x-6 gap-y-2", !compact && STAGE_COLS)}>
                <div className="grid min-w-0 content-start gap-1">
                  <p className="studio-station text-foreground">{STAGE_LABEL[id]}</p>
                  <p className="min-w-0 break-words text-meta text-muted-foreground">
                    {stage.kind}
                    {stageRole(stage) !== stage.kind && ` · ${stageRole(stage)}`}
                  </p>
                </div>
                <dl className={cn("grid grid-cols-2 gap-x-4 gap-y-2", !compact && FACT_COLS)}>
                  <Fact compact={compact} label="When">
                    {WHEN_TEXT[stage.when]}
                  </Fact>
                  <Fact compact={compact} label="Pass">
                    {passText(stage.pass)}
                  </Fact>
                  <Fact compact={compact} label="Rounds">
                    {stage.maxRounds === undefined ? (
                      <span className="text-muted-foreground">Default</span>
                    ) : (
                      <span className="tabular-nums">
                        {stage.maxRounds} {stage.maxRounds === 1 ? "round" : "rounds"}
                      </span>
                    )}
                  </Fact>
                  <Fact compact={compact} label="On fail">
                    {ON_FAIL_TEXT[stage.onFail]}
                  </Fact>
                </dl>
              </div>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}

/** "Build, QA": the changed stages by their names, as the list and the dialog name them. */
function StageIds({ ids }: { ids: readonly WorkflowStageId[] }) {
  return (
    <span className="text-foreground">{ids.map((id) => STAGE_LABEL[id] ?? id).join(", ")}</span>
  );
}

/** The owner-confirmed mark: a shield and the words, never a colour alone. */
function OwnerMark() {
  return (
    <span className="inline-flex items-center gap-1 text-foreground" data-slot="workflow-owner">
      <ShieldCheckIcon aria-hidden="true" className="size-3.5" />
      Owner confirmed
    </span>
  );
}

function HistoryEntry({
  entry,
  versions,
  current,
  open,
  onToggle,
}: {
  entry: WorkflowVersionView;
  versions: readonly WorkflowVersionView[];
  current: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const restored = restoredBy(entry, versions);
  const changed = changedOf(entry);
  const bodyId = `workflow-version-${entry.version}`;
  return (
    <li
      className="border-t first:border-t-0"
      data-current={current ? "" : undefined}
      data-history-entry={entry.version}
    >
      <button
        aria-controls={bodyId}
        aria-expanded={open}
        className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 py-3 text-left outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-5"
        data-history-opener=""
        onClick={onToggle}
        type="button"
      >
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="font-semibold tabular-nums">Version {entry.version}</span>
          {current && (
            <span className="rounded-full border border-input px-1.5 text-meta text-muted-foreground">
              Current
            </span>
          )}
        </span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "mt-0.5 size-4 text-muted-foreground transition-transform duration-(--dur-view) ease-(--ease-out)",
            open && "rotate-180",
          )}
        />
        <span className="col-span-2 flex min-w-0 flex-wrap gap-x-1.5 text-meta text-muted-foreground">
          {isBuiltIn(entry) ? (
            <span>Built-in default</span>
          ) : (
            <>
              <When at={entry.at} />
              <span aria-hidden="true">·</span>
              <span>by {entry.by}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">based on {entry.basedOn}</span>
            </>
          )}
        </span>
        {!isBuiltIn(entry) && (
          <span className="col-span-2 flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-meta">
            {restored !== undefined ? (
              <span className="text-foreground">Undo: restores version {restored}</span>
            ) : null}
            {changed.length > 0 ? (
              <span className="text-muted-foreground">
                Changed <StageIds ids={changed} />
              </span>
            ) : (
              <span className="text-muted-foreground">No stage changed</span>
            )}
            {entry.ownerConfirmed && <OwnerMark />}
          </span>
        )}
      </button>
      <div id={bodyId}>
        <Expand open={open}>
          <div className="mx-4 mb-3 rounded-lg border bg-muted sm:mx-5">
            <StageList compact stages={entry.stages} />
          </div>
        </Expand>
      </div>
    </li>
  );
}

/** The loading state: the head, the stage rows and the history, at their final sizes. */
function WorkflowSkeleton() {
  return (
    <div aria-hidden="true" className={LAYOUT}>
      <div className={cn(PANEL, "grid gap-0")}>
        <div className="grid gap-2 border-b px-5 py-4">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-4 w-56" />
        </div>
        {[0, 1, 2, 3, 4, 5, 6].map((i) => (
          <div className="grid grid-cols-[1rem_minmax(0,1fr)] gap-4 px-5 py-3" key={i}>
            <Skeleton className="mt-1 size-2.5" shape="pill" />
            <div className="grid gap-1.5">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          </div>
        ))}
      </div>
      <div className={cn(PANEL, "grid gap-3 p-5")}>
        <Skeleton className="h-5 w-20" />
        {[0, 1, 2].map((i) => (
          <Skeleton className="h-12 w-full" key={i} shape="card" />
        ))}
      </div>
    </div>
  );
}

/** The stage list beside the history from 1280 px; one column below, history under the stages. */
const LAYOUT =
  "grid items-start gap-4 px-4 pt-2 pb-6 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,22rem)]";

export function Workflow({ setViewCommands, projects }: ShellContext) {
  const [read, setRead] = useState<Read>({ status: "loading" });
  const [notice, setNotice] = useState<string>();
  const [writeFault, setWriteFault] = useState<string>();
  const [undo, setUndo] = useState<UndoStep>();
  // The dialog's last step stays shown while it closes, so its 180 ms exit plays (motion.md);
  // it clears when the close completes.
  const [closingUndo, setClosingUndo] = useState<UndoStep>();
  if (undo !== undefined && closingUndo !== undo) setClosingUndo(undo);
  const shownUndo = undo ?? closingUndo;
  const [openVersion, setOpenVersion] = useState<number>();
  const ask = useRef(0);
  const project = projects?.selected;

  /** Reads the version and its history together; a later read wins over an earlier one. */
  const load = useCallback(async (quiet = false): Promise<WorkflowView | undefined> => {
    const id = ++ask.current;
    const at = selectedProject();
    try {
      const [current, history] = await Promise.all([readWorkflow(at), readWorkflowHistory(at)]);
      if (id !== ask.current) return undefined;
      setRead({ status: "ready", current, history });
      return current;
    } catch (e) {
      if (id !== ask.current) return undefined;
      // A focus read that fails keeps the shown version; an open or a Retry says so.
      setRead((prev) =>
        quiet && prev.status === "ready" ? prev : { status: "error", error: message(e) },
      );
      return undefined;
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a Project switch reads again
  useEffect(() => {
    void load();
  }, [load, project]);

  useEffect(() => {
    const onFocus = () => void load(true);
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [load]);

  const ready = read.status === "ready" ? read : undefined;
  const plan = useMemo(
    () => (ready ? undoPlan(ready.current, ready.history.versions) : undefined),
    [ready],
  );

  const openUndo = useCallback(() => {
    if (plan === undefined || ready === undefined || writeFault !== undefined) return;
    setNotice(undefined);
    setUndo({ step: "confirm", plan, revision: ready.current.version, busy: false });
  }, [plan, ready, writeFault]);

  // U opens the undo dialog while this view shows, never while typing or in a dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (event.key.toLowerCase() !== "u") return;
      if (isTypingTarget(event.target as HTMLElement | null)) return;
      if (document.querySelector("[role=dialog]") !== null) return;
      event.preventDefault();
      openUndo();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [openUndo]);

  useEffect(() => {
    setViewCommands?.([undoWorkflowCommand(openUndo, plan === undefined)]);
  }, [setViewCommands, openUndo, plan]);

  /** Sends the undo once. A weakening asks the owner; nothing is ever re-sent on its own. */
  const send = async (ownerConfirmed: boolean) => {
    if (undo === undefined || undo.busy) return;
    const revision = undo.revision;
    setUndo({ ...undo, busy: true });
    try {
      const answer = await undoWorkflow(selectedProject(), revision, ownerConfirmed);
      switch (answer.kind) {
        case "saved":
          setUndo(undefined);
          toast.add({
            type: "success",
            title: `Undo saved as version ${answer.change.version}`,
            description: `It restores the stages of version ${undo.plan.restores}.`,
          });
          await load();
          return;
        case "weakens_gate":
          setUndo({
            step: "weakens",
            plan: undo.plan,
            revision,
            stages: answer.stages,
            text: answer.message,
            busy: false,
          });
          return;
        case "stale_workflow": {
          setUndo(undefined);
          const fresh = await load();
          const shown = fresh?.version ?? answer.current;
          setNotice(
            shown === undefined
              ? "The workflow changed; showing the latest version."
              : `The workflow changed; showing version ${shown}.`,
          );
          return;
        }
        case "nothing_to_undo":
          setUndo(undefined);
          setNotice(NOTHING);
          await load();
          return;
      }
    } catch (e) {
      setUndo(undefined);
      setWriteFault(message(e));
    }
  };

  const confirmRef = useRef<HTMLButtonElement>(null);

  if (writeFault !== undefined) {
    return (
      <section aria-label="Workflow" className="flex min-h-0 flex-1 flex-col">
        <ReadFault
          onRetry={() => {
            setWriteFault(undefined);
            void load();
          }}
          text={`The daemon did not confirm the undo: ${writeFault} Retry reads the workflow again; it does not send the undo.`}
          word="Undo not confirmed"
        />
      </section>
    );
  }

  const current = ready?.current;
  const versions = ready ? newestFirst(ready.history.versions) : [];

  return (
    <section
      aria-busy={read.status === "loading"}
      aria-label="Workflow"
      className="flex min-h-0 flex-1 flex-col"
    >
      {read.status === "loading" && <WorkflowSkeleton />}
      {read.status === "error" && (
        <ErrorState
          onRetry={() => {
            setRead({ status: "loading" });
            void load();
          }}
          text={`The workflow could not be read. The daemon said: ${read.error}`}
        />
      )}
      {current && (
        <ScrollArea className="min-h-0 flex-1">
          <div className={LAYOUT}>
            <div className={cn(PANEL, "min-w-0")}>
              <header
                className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 border-b px-4 py-4 sm:px-5"
                data-slot="workflow-head"
              >
                <div className="grid min-w-0 gap-1">
                  <h2 className="studio-h2 tabular-nums">Version {current.version}</h2>
                  <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta text-muted-foreground">
                    {isBuiltIn(current) ? (
                      <span>Built-in default</span>
                    ) : (
                      <>
                        <When at={current.at} />
                        <span aria-hidden="true">·</span>
                        <span>by {current.by}</span>
                      </>
                    )}
                    {current.ownerConfirmed && (
                      <>
                        <span aria-hidden="true">·</span>
                        <OwnerMark />
                      </>
                    )}
                  </p>
                </div>
                <div className="grid justify-items-start gap-1 sm:justify-items-end">
                  <Button
                    aria-disabled={plan === undefined || undefined}
                    aria-describedby={plan === undefined ? "workflow-nothing" : undefined}
                    className="min-h-11 px-4"
                    data-slot="workflow-undo"
                    onClick={openUndo}
                    variant="outline"
                  >
                    <Undo2Icon aria-hidden="true" />
                    Undo
                    <Kbd aria-hidden="true">U</Kbd>
                  </Button>
                  {plan === undefined && (
                    <p className="text-meta text-muted-foreground" id="workflow-nothing">
                      Nothing to undo
                    </p>
                  )}
                </div>
                <p
                  aria-live="polite"
                  className="basis-full text-meta text-foreground empty:hidden"
                  data-slot="workflow-notice"
                >
                  {/* At version 1 the line under Undo already says it. */}
                  {notice === NOTHING && plan === undefined ? undefined : notice}
                </p>
              </header>
              <StageList stages={current.stages} />
              <p className="border-t px-4 py-3 text-meta text-muted-foreground sm:px-5">
                Parents in progress keep the version they started on.
              </p>
            </div>
            <section aria-labelledby="workflow-history" className={cn(PANEL, "min-w-0")}>
              <h2
                className="flex items-baseline gap-2 border-b px-4 py-3 sm:px-5"
                id="workflow-history"
              >
                <span className="act-title">History</span>
                <span className="text-meta text-muted-foreground tabular-nums">
                  {versions.length} {versions.length === 1 ? "version" : "versions"}
                </span>
              </h2>
              <ol
                aria-label="Versions"
                onKeyDown={(event) => {
                  // Up and Down move between the entries; Home and End jump to the ends.
                  const openers = [
                    ...event.currentTarget.querySelectorAll<HTMLElement>("[data-history-opener]"),
                  ];
                  const at = openers.indexOf(event.target as HTMLElement);
                  if (at < 0) return;
                  const to =
                    event.key === "ArrowDown"
                      ? Math.min(at + 1, openers.length - 1)
                      : event.key === "ArrowUp"
                        ? Math.max(at - 1, 0)
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? openers.length - 1
                            : undefined;
                  if (to === undefined) return;
                  event.preventDefault();
                  openers[to]?.focus();
                }}
              >
                {versions.map((entry) => (
                  <HistoryEntry
                    current={entry.version === current.version}
                    entry={entry}
                    key={entry.version}
                    onToggle={() =>
                      setOpenVersion((v) => (v === entry.version ? undefined : entry.version))
                    }
                    open={openVersion === entry.version}
                    versions={ready?.history.versions ?? []}
                  />
                ))}
              </ol>
            </section>
          </div>
        </ScrollArea>
      )}
      <Dialog
        onOpenChange={(open) => {
          if (!open && !undo?.busy) setUndo(undefined);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) setClosingUndo(undefined);
        }}
        open={undo !== undefined}
      >
        {shownUndo && (
          <DialogContent
            className="sm:max-w-md"
            initialFocus={shownUndo.step === "confirm" ? confirmRef : true}
            onKeyDown={(event) => {
              // Enter confirms the plain undo. A weakening needs the owner's own click.
              if (event.key !== "Enter" || shownUndo.step !== "confirm") return;
              const target = event.target as HTMLElement;
              if (target.closest("button") && target !== confirmRef.current) return;
              event.preventDefault();
              void send(false);
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {shownUndo.step === "confirm"
                  ? "Undo the last workflow change?"
                  : "This undo weakens a gate"}
              </DialogTitle>
              <DialogDescription>
                {shownUndo.step === "confirm"
                  ? `This makes version ${shownUndo.plan.creates} with the stages of version ${shownUndo.plan.restores}.`
                  : "Only the owner can confirm it. Without a confirm, nothing is saved."}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-2 px-5 pb-4 text-sm">
              {shownUndo.step === "confirm" ? (
                shownUndo.plan.stages.length > 0 ? (
                  <>
                    <p className="text-muted-foreground">Stages it changes back:</p>
                    <ul className="flex flex-wrap gap-1.5" data-slot="workflow-undo-stages">
                      {shownUndo.plan.stages.map((id) => (
                        <li className="rounded-sm border px-1.5 py-0.5 text-meta" key={id}>
                          {STAGE_LABEL[id]}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="text-muted-foreground">No stage differs; only the version moves.</p>
                )
              ) : (
                <>
                  <p className="text-muted-foreground">It weakens these stages:</p>
                  <ul className="flex flex-wrap gap-1.5" data-slot="workflow-weakened">
                    {shownUndo.stages.map((id) => (
                      <li
                        className="rounded-sm border border-input px-1.5 py-0.5 font-medium text-meta"
                        key={id}
                      >
                        {STAGE_LABEL[id] ?? id}
                      </li>
                    ))}
                  </ul>
                  {shownUndo.text !== "" && (
                    <p className="text-meta text-muted-foreground">{shownUndo.text}</p>
                  )}
                </>
              )}
              <p className="text-meta text-muted-foreground">
                Parents in progress keep the version they started on.
              </p>
            </div>
            <DialogFooter>
              <Button
                disabled={shownUndo.busy}
                onClick={() => setUndo(undefined)}
                variant="outline"
              >
                Cancel
              </Button>
              {shownUndo.step === "confirm" ? (
                <Button
                  data-slot="workflow-undo-confirm"
                  disabled={shownUndo.busy}
                  onClick={() => void send(false)}
                  ref={confirmRef}
                >
                  {shownUndo.busy && <Spinner aria-hidden="true" />}
                  Undo
                </Button>
              ) : (
                <Button disabled={shownUndo.busy} onClick={() => void send(true)}>
                  {shownUndo.busy && <Spinner aria-hidden="true" />}
                  Confirm as owner
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
