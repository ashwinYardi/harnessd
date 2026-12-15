// The Studio (MET-326, D-075): the home view. What needs the owner, the In flight running
// order, the Ready queue, the recently finished parents, the team with its live state, and
// today's merges, from GET /api/studio, the board, the agents event and the coordinator's
// state. Two columns at 1280 (Need you, In flight, Ready and Recently finished on the main
// side, Team and Merged today on the side), one column on a phone in the order Need you,
// In flight, Ready, Recently finished, Team, Merged today (MET-1058). The Need you keys (A, O, Shift+A, Shift+O) work
// only here and never while a text field has focus; each is in the palette too.
import {
  type CoordinatorItem,
  type IssueDetail,
  presetRolesOfKind,
  type StudioSnapshot,
} from "@harnessd/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { request } from "../api.ts";
import { holdOpenIssue, signalOpenIssue } from "../components/coordinator-thread.tsx";
import { AllProjects } from "../components/studio/AllProjects.tsx";
import { InFlightPanel } from "../components/studio/InFlight.tsx";
import { MergedTodayPanel } from "../components/studio/MergedToday.tsx";
import {
  CleanDay,
  type NeedYouAction,
  NeedYouFault,
  NeedYouPanel,
  NeedYouSkeleton,
  rowActions,
} from "../components/studio/NeedYou.tsx";
import { Panel, PanelFault } from "../components/studio/panel.tsx";
import { ReadyPanel } from "../components/studio/ReadyQueue.tsx";
import { RecentlyFinishedPanel } from "../components/studio/RecentlyFinished.tsx";
import { TeamPanel, teamRows } from "../components/studio/TeamPanel.tsx";
import { Kbd } from "../components/ui/kbd.tsx";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { cn } from "../lib/cn.ts";
import { needYouCommands } from "../lib/commands.ts";
import { requestQuestionFocus } from "../lib/coordinator.ts";
import { sharedEvents } from "../lib/events.ts";
import { readIssueDetail } from "../lib/issue-writes.ts";
import { useNow } from "../lib/now.ts";
import { projectPath, selectedProject } from "../lib/projects.ts";
import { agentKind, byKindOrder } from "../lib/roles.ts";
import { hrefFor, type ShellContext } from "../lib/route.ts";
import { isTypingTarget } from "../lib/shortcut.ts";
import {
  carryMotion,
  cleanDaySentence,
  type LaneMotion,
  laneMotion,
  mergesToday,
  type NeedYouRow,
  needYouRows,
  newTopFinished,
  newTopMerge,
  oldestWait,
  openQuestions,
  readyParents,
  type TaggedNeedYouRow,
  type Teammate,
} from "../lib/studio.ts";
import { isLocalTask } from "../lib/task-source.ts";
import { VIEWS } from "../lib/views.ts";
import { StateNote } from "./common.tsx";

/**
 * A panel that reads the same failed source as In flight (MET-1067): with no good read, the
 * fault and its Retry show once, under In flight, and this panel says only that it is not
 * read, so one failure never reads as three.
 */
function NotReadNote() {
  return (
    <StateNote word="Not read yet">
      The running order read failed. Retry it under In flight.
    </StateNote>
  );
}

/** The coordinator thread's open question cards: one read, then the stream keeps them. */
function useOpenQuestions() {
  const [items, setItems] = useState<CoordinatorItem[]>([]);
  useEffect(() => {
    let alive = true;
    void request<{ items?: CoordinatorItem[] }>(projectPath("/api/coordinator/messages")).then(
      (view) => {
        if (alive) setItems((now) => mergeById(view.items ?? [], now));
      },
      () => undefined,
    );
    const events = sharedEvents();
    const add = (item: CoordinatorItem) => {
      if (alive) setItems((now) => mergeById(now, [item]));
    };
    const off = [
      events.subscribe("coordinator.question", add),
      events.subscribe("coordinator.answer", add),
    ];
    return () => {
      alive = false;
      for (const unsubscribe of off) unsubscribe();
    };
  }, []);
  return useMemo(() => openQuestions(items), [items]);
}

const mergeById = (a: readonly CoordinatorItem[], b: readonly CoordinatorItem[]) => {
  const seen = new Set(a.map((item) => item.id));
  return [...a, ...b.filter((item) => !seen.has(item.id))];
};

/** The shipped PR of each blocked row, read once per key from GET /api/issues/:key. */
function usePrUrls(keys: readonly string[]): ReadonlyMap<string, string> {
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(new Map());
  const asked = useRef(new Set<string>());
  const wanted = keys.join(",");
  useEffect(() => {
    for (const key of wanted.split(",")) {
      if (key === "" || asked.current.has(key)) continue;
      asked.current.add(key);
      readIssueDetail(key).then(
        (detail: IssueDetail) => {
          const pr = detail.pr;
          if (pr) setUrls((m) => new Map(m).set(key, pr));
        },
        // No PR link: the row keeps Open in Linear.
        () => undefined,
      );
    }
  }, [wanted]);
  return urls;
}

const NO_MOTION: LaneMotion = {
  grown: new Set(),
  advanced: new Set(),
  landed: new Set(),
  from: new Map(),
};

const STILL: StudioMotion = { lanes: NO_MOTION, newPr: undefined, newFinished: undefined };

interface StudioMotion {
  lanes: LaneMotion;
  newPr: number | undefined;
  /** The parent that just topped Recently finished (MET-1058). */
  newFinished: string | undefined;
}

/**
 * What moves on this snapshot (call 17): the diff against the snapshot shown before it.
 * Only a settled live snapshot animates; the first render and a reconnect snapshot do not.
 * A mark stays while its lane holds the same stop, and the new win's mark stays while it
 * tops the list, so a later snapshot does not cut a motion that still plays (review R1).
 */
function useStudioMotion(snapshot: StudioSnapshot | undefined, animate: boolean): StudioMotion {
  const prev = useRef<StudioSnapshot | undefined>(undefined);
  const last = useRef<StudioMotion>(STILL);
  const motion = useMemo((): StudioMotion => {
    if (!snapshot || !animate) return STILL;
    const before = prev.current;
    const fresh = laneMotion(before?.lanes, snapshot.lanes);
    const top = snapshot.merges[0]?.pr;
    const finished = snapshot.finished ?? [];
    const topFinished = finished[0]?.key;
    return {
      newFinished:
        newTopFinished(before?.finished, finished) ??
        (last.current.newFinished === topFinished ? last.current.newFinished : undefined),
      lanes: carryMotion(last.current.lanes, before?.lanes, snapshot.lanes, fresh),
      newPr:
        newTopMerge(before?.merges, snapshot.merges) ??
        (last.current.newPr === top ? last.current.newPr : undefined),
    };
  }, [snapshot, animate]);
  useEffect(() => {
    prev.current = snapshot;
    last.current = motion;
  }, [snapshot, motion]);
  return motion;
}

const openUrl = (url: string) => {
  window.open(url, "_blank", "noopener,noreferrer");
};

export function Studio({
  api,
  coordinator,
  holds,
  loop,
  pause,
  projects,
  setViewCommands,
  setNeedsYou,
}: ShellContext) {
  const now = useNow();
  // The Studio home's two-way scope (MET-411): the selected Project, or All projects. The
  // toggle shows when the daemon runs two or more Projects; with one there is nothing to
  // gather, and the view shows that one Project.
  const allAvailable = (projects?.names.length ?? 0) >= 2;
  const [allMode, setAllMode] = useState(false);
  // The shell's view entrance covers the first mount; the scope's own plays only on a swap.
  const [swapped, setSwapped] = useState(false);
  const board = api.board.status === "ready" ? api.board.data : undefined;
  const issues = board?.issues;
  const agents = api.agents.status === "ready" ? api.agents.data.agents : undefined;
  const roster = useMemo(() => agents ?? [], [agents]);
  const studio = api.studio;
  const snapshot = studio.snapshot;
  const questions = useOpenQuestions();

  const rows = useMemo(
    () => (issues ? needYouRows(issues, roster, questions) : undefined),
    [issues, roster, questions],
  );
  const prUrls = usePrUrls(
    (rows ?? []).filter((r) => r.kind === "blocked").map((r) => r.issue.key),
  );

  // Answer opens the question card in the Coordinator chat, as the sidebar's link does;
  // with no card for the issue, it opens the issue in Linear (call 12).
  // The pane lives over the Board: the open-issue signal goes there and opens it.
  const openIssue = useCallback((row: NeedYouRow) => signalOpenIssue(row.issue.key), []);
  const readyAll = useMemo(() => (issues ? readyParents(issues) : undefined), [issues]);
  const readyParts = useMemo(
    () =>
      issues?.filter((i) => i.parentKey !== undefined && i.state.toLowerCase() === "ready")
        .length ?? 0,
    [issues],
  );
  // An All projects row opens in its own Project: the shell opens the issue's detail once
  // that Project's board has read (MET-411).
  const openRow = useCallback((row: TaggedNeedYouRow) => {
    holdOpenIssue(row.issue.key);
    location.hash = hrefFor({ view: "board" }, VIEWS, row.project);
  }, []);
  const answer = useCallback(
    (row: NeedYouRow) => {
      if (row.questionId !== undefined) {
        requestQuestionFocus(row.questionId);
        location.hash = hrefFor({ view: "coordinator" }, VIEWS, selectedProject());
        return;
      }
      // A local task has no web page: its pane is the way in.
      if (isLocalTask(row.issue.url)) openIssue(row);
      else openUrl(row.issue.url);
    },
    [openIssue],
  );
  const actionsOf = useCallback(
    (row: NeedYouRow): NeedYouAction[] =>
      rowActions(row, prUrls.get(row.issue.key), { answer, openUrl, openIssue }),
    [prUrls, answer, openIssue],
  );

  // The palette carries every row action (call 11). All projects registers its own merged
  // rows while it shows, so the single-Project rows stand down here (MET-411).
  useEffect(() => {
    if (allMode) return;
    setViewCommands?.(
      needYouCommands(
        (rows ?? []).map((row) => ({ issueKey: row.issue.key, actions: actionsOf(row) })),
      ),
    );
  }, [rows, actionsOf, setViewCommands, allMode]);

  // Unmodified 'a' is the All projects toggle (MET-411), checked before any row key. R and
  // O act on row 1, Shift+R and Shift+O on row 2. Only on Studio, never while a text field
  // has focus or a dialog (Add Project among them) is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      if (document.querySelector("[role=dialog]")) return;
      const key = e.key.toUpperCase();
      if (key === "A" && !e.shiftKey) {
        if (!allAvailable) return;
        e.preventDefault();
        setSwapped(true);
        setAllMode((mode) => !mode);
        return;
      }
      if (key !== "R" && key !== "O") return;
      if (allMode) return;
      const row = rows?.[e.shiftKey ? 1 : 0];
      const action = row ? actionsOf(row).find((a) => a.key === key) : undefined;
      if (!action) return;
      e.preventDefault();
      action.run();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [rows, actionsOf, allAvailable, allMode]);

  const motion = useStudioMotion(snapshot, studio.animate);
  // The local day turns over on the shared clock; a new snapshot also refilters.
  const day = now.toDateString();
  const today = useMemo(
    () => (snapshot ? mergesToday(snapshot.merges, new Date(day)) : undefined),
    [snapshot, day],
  );
  // A finished parent shows only in Recently finished (MET-1058). The daemon sends no lane
  // at the Merged stop; an older daemon's one stays out of In flight too.
  const lanes = useMemo(() => snapshot?.lanes.filter((l) => l.stop !== "merged"), [snapshot]);
  // A Ready parent the loop already runs shows under In flight, not as a next pick. The
  // meta counts it, so Studio and the Board's Ready column still agree (QA C1).
  const [ready, readyInFlight] = useMemo(() => {
    if (readyAll === undefined) return [undefined, 0] as const;
    const running = new Set(lanes?.map((l) => l.key));
    const queue = readyAll.filter((i) => !running.has(i.key));
    return [queue, readyAll.length - queue.length] as const;
  }, [readyAll, lanes]);
  const inFlight = lanes?.length ?? 0;
  const mates = useMemo(
    () =>
      agents
        ? teamRows(
            agents,
            holds,
            { paused: pause.shown.paused, setup: loop.loop?.state === "setup" },
            issues ?? [],
            coordinator,
            now,
          )
        : undefined,
    [agents, holds, pause.shown.paused, loop.loop?.state, issues, coordinator, now],
  );
  // The All projects view reads each Project's own routes; it needs the rows, not just the
  // names. The Projects list comes from the shell (GET /api/projects).
  const allProjectsData = useMemo(
    () => (projects?.summaries ?? []).slice().sort((a, b) => (a.name < b.name ? -1 : 1)),
    [projects?.summaries],
  );
  // The clean day's pair: the first two builder roles, the roster's first, then the presets'
  // (D-101). With the preset roster this is backend and frontend.
  const builderRoles = [
    ...new Set([
      ...byKindOrder(roster)
        .filter((a) => agentKind(a) === "builder")
        .map((a) => a.role),
      ...presetRolesOfKind("builder"),
    ]),
  ].slice(0, 2);
  const pair: Teammate[] = builderRoles.map((role) => {
    const found = roster.find((a) => a.role === role);
    return {
      name: found?.name ?? role,
      role,
      ...(found?.kind === undefined ? {} : { kind: found.kind }),
    };
  });

  // The faults (call 18): each panel keeps its last good data and names its failure.
  const boardFault =
    api.board.status === "error"
      ? { text: `The board read failed: ${api.board.error}`, at: undefined }
      : board?.error
        ? {
            text: `The Linear read failed: ${board.error}`,
            at: board.fetchedAt ?? undefined,
          }
        : undefined;
  const studioFault = studio.error
    ? { text: `The running order read failed: ${studio.error}`, at: studio.lastGoodAt }
    : undefined;
  const agentsFault =
    api.agents.status === "error"
      ? { text: `The team read failed: ${api.agents.error}`, at: undefined }
      : undefined;
  // No good read of Linear yet (MET-1067): an empty list then is unknown, not a clean day,
  // so the fault takes the Need you panel's place instead of "Nothing needs you".
  const boardNeverRead =
    api.board.status === "error" || (board?.fetchedAt === null && board.error !== undefined);
  const studioNeverRead = studioFault !== undefined && snapshot === undefined;
  const retryAll = () => {
    api.retry.board();
    api.retry.agents();
    api.retry.studio();
  };

  return (
    <section
      aria-busy={api.board.status === "loading" || studio.status === "loading"}
      aria-label="Studio"
      className="min-h-0 flex-1 overflow-y-auto"
      data-slot="studio"
    >
      {allAvailable && (
        <div
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 pt-6 max-md:px-4 max-md:pt-4"
          data-slot="studio-scope"
        >
          <Tabs
            aria-label="Projects shown"
            data-slot="studio-scope-tabs"
            onValueChange={(value) => {
              setSwapped(true);
              setAllMode(value === "all");
            }}
            value={allMode ? "all" : "project"}
          >
            <TabsList aria-keyshortcuts="a">
              <TabsTrigger value="project">{projects?.selected ?? "Project"}</TabsTrigger>
              <TabsTrigger value="all">All projects</TabsTrigger>
            </TabsList>
          </Tabs>
          {/* 'a' always toggles, so its hint always shows. */}
          <span
            aria-hidden="true"
            className="pointer-coarse:hidden flex items-center gap-1 text-meta text-muted-foreground max-md:hidden"
          >
            <Kbd>a</Kbd>
            toggles
          </span>
        </div>
      )}
      {/* The scope swap is a view change (motion.md): it fades in and rises 6 px. */}
      <div
        className={cn("min-w-0", swapped && "motion-safe:animate-chat-entry")}
        data-slot="studio-scope-view"
        key={allMode ? "all" : "project"}
      >
        {allMode && projects !== undefined ? (
          <div
            className="grid items-start gap-6 p-6 max-md:gap-5 max-md:p-4"
            data-slot="studio-all"
          >
            <AllProjects
              now={now}
              onOpenRow={openRow}
              projects={allProjectsData}
              onNeedsYou={setNeedsYou}
              setViewCommands={setViewCommands}
            />
          </div>
        ) : (
          // The main column holds Need you, In flight and Merged today. The side column holds
          // Team, then Ready and Recently finished (QA C4, D-105), so the queue is in the first
          // view at 1280, and the two columns stay near one height (the rendered-page check
          // first-viewport-column-overflow). On a phone the DOM order is the column.
          <div
            className="grid items-start gap-6 p-6 max-md:gap-5 max-md:p-4 min-[1180px]:grid-flow-row-dense min-[1180px]:grid-cols-[minmax(0,1fr)_300px]"
            data-slot="studio-grid"
          >
            {api.connection === "reconnecting" && (
              <PanelFault
                className="min-[1180px]:col-span-2"
                lastGoodAt={studio.lastGoodAt}
                text="Live updates are reconnecting"
                onRetry={retryAll}
              />
            )}
            <div className="grid min-w-0 gap-6 max-md:gap-5" data-slot="studio-opening">
              <div className="grid gap-2">
                {boardFault && (
                  <NeedYouFault
                    alone={boardNeverRead}
                    lastGoodAt={boardFault.at}
                    text={boardFault.text}
                    onRetry={api.retry.board}
                  />
                )}
                {boardNeverRead ? null : rows === undefined ? (
                  api.board.status === "loading" ? (
                    <NeedYouSkeleton />
                  ) : null
                ) : rows.length > 0 ? (
                  <NeedYouPanel actions={actionsOf} rows={rows} waited={oldestWait(rows, now)} />
                ) : (
                  <CleanDay pair={pair} sentence={cleanDaySentence(today?.length ?? 0, inFlight)} />
                )}
              </div>
              <InFlightPanel
                agents={roster}
                issues={issues ?? []}
                fault={
                  studioFault && (
                    <PanelFault
                      alone={studioNeverRead}
                      className="mb-2"
                      lastGoodAt={studioFault.at}
                      text={studioFault.text}
                      onRetry={api.retry.studio}
                    />
                  )
                }
                lanes={lanes}
                motion={motion.lanes}
                now={now}
                // The Ready section lists the queue, so the empty state names no count.
                readyCount={undefined}
              />
              <MergedTodayPanel
                agents={roster}
                fault={
                  studioNeverRead ? (
                    <NotReadNote />
                  ) : (
                    studioFault && (
                      <PanelFault
                        lastGoodAt={studioFault.at}
                        text={studioFault.text}
                        onRetry={api.retry.studio}
                      />
                    )
                  )
                }
                merges={today}
                newPr={motion.newPr}
                now={now}
              />
            </div>
            <div
              className="grid min-w-0 content-start gap-4 min-[1180px]:col-start-2"
              data-slot="studio-side"
            >
              <TeamPanel
                fault={
                  agentsFault && (
                    <PanelFault
                      lastGoodAt={agentsFault.at}
                      text={agentsFault.text}
                      onRetry={api.retry.agents}
                    />
                  )
                }
                mates={mates}
              />
              <div
                className="grid min-w-0 content-start gap-4 max-md:gap-5"
                data-slot="studio-queue"
              >
                <ReadyPanel
                  notRead={
                    boardNeverRead ? (
                      <Panel className="px-5 py-4">
                        <StateNote word="Not read yet">
                          The board read failed. Retry it at the top.
                        </StateNote>
                      </Panel>
                    ) : undefined
                  }
                  issues={ready}
                  parts={readyParts}
                  inFlight={readyInFlight}
                  loading={api.board.status === "loading"}
                  onOpen={signalOpenIssue}
                />
                <RecentlyFinishedPanel
                  fault={
                    studioNeverRead ? (
                      <Panel className="px-5 py-4">
                        <NotReadNote />
                      </Panel>
                    ) : (
                      studioFault && (
                        <PanelFault
                          className="mb-2"
                          lastGoodAt={studioFault.at}
                          text={studioFault.text}
                          onRetry={api.retry.studio}
                        />
                      )
                    )
                  }
                  finished={snapshot?.finished}
                  newKey={motion.newFinished}
                  now={now}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
