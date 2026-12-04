// The Studio (MET-326, D-075): the home view. What needs the owner, the In flight running
// order, the team with its live state, and today's merges, from GET /api/studio, the board,
// the agents event and the coordinator's state. Two columns at 1280 (Need you and In flight
// on the main side, Team and Merged today on the side), one column on a phone in the order
// Need you, In flight, Team, Merged today. The Need you keys (A, O, Shift+A, Shift+O) work
// only here and never while a text field has focus; each is in the palette too.
import type { CoordinatorItem, IssueDetail, StudioSnapshot } from "@harnessd/shared";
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
import { PanelFault } from "../components/studio/panel.tsx";
import { TeamPanel, teamRows } from "../components/studio/TeamPanel.tsx";
import { Kbd } from "../components/ui/kbd.tsx";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { cn } from "../lib/cn.ts";
import { needYouCommands } from "../lib/commands.ts";
import { requestQuestionFocus } from "../lib/coordinator.ts";
import { sharedEvents } from "../lib/events.ts";
import { readIssueDetail } from "../lib/issue-writes.ts";
import { projectPath, selectedProject } from "../lib/projects.ts";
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
  newTopMerge,
  oldestWait,
  openQuestions,
  type TaggedNeedYouRow,
  type Teammate,
} from "../lib/studio.ts";
import { isLocalTask } from "../lib/task-source.ts";
import { VIEWS } from "../lib/views.ts";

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

interface StudioMotion {
  lanes: LaneMotion;
  newPr: number | undefined;
}

/**
 * What moves on this snapshot (call 17): the diff against the snapshot shown before it.
 * Only a settled live snapshot animates; the first render and a reconnect snapshot do not.
 * A mark stays while its lane holds the same stop, and the new win's mark stays while it
 * tops the list, so a later snapshot does not cut a motion that still plays (review R1).
 */
function useStudioMotion(snapshot: StudioSnapshot | undefined, animate: boolean): StudioMotion {
  const prev = useRef<StudioSnapshot | undefined>(undefined);
  const last = useRef<StudioMotion>({ lanes: NO_MOTION, newPr: undefined });
  const motion = useMemo((): StudioMotion => {
    if (!snapshot || !animate) return { lanes: NO_MOTION, newPr: undefined };
    const before = prev.current;
    const fresh = laneMotion(before?.lanes, snapshot.lanes);
    const top = snapshot.merges[0]?.pr;
    return {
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
  now,
  pause,
  projects,
  setViewCommands,
  setNeedsYou,
}: ShellContext) {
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

  // Where 'a' is free (MET-411): All projects takes no single-letter row keys, and on the
  // Project view 'a' toggles when no row-1 action claims it — a clean board, the first
  // read, or a blocked row whose actions have no A.
  const aToggles = useMemo(
    () =>
      allAvailable &&
      (allMode ||
        rows === undefined ||
        rows.length === 0 ||
        !(rows[0] !== undefined && actionsOf(rows[0]).some((action) => action.key === "A"))),
    [allAvailable, allMode, rows, actionsOf],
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

  // A and O act on row 1, Shift+A and Shift+O on row 2: only on Studio, never while a text
  // field has focus or a dialog is open. 'a' toggles All projects (MET-411) whenever it is
  // free: in All projects the merged rows take no single-letter keys, and on the Project
  // view a clean board leaves 'a' to the toggle — with rows needing you, 'a' still answers
  // row 1, and the toggle control itself takes Enter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      if (document.querySelector("[role=dialog]")) return;
      const key = e.key.toUpperCase();
      if (key !== "A" && key !== "O") return;
      if (allAvailable && key === "A" && !e.shiftKey && aToggles) {
        e.preventDefault();
        setSwapped(true);
        setAllMode((mode) => !mode);
        return;
      }
      if (allMode) return;
      const row = rows?.[e.shiftKey ? 1 : 0];
      const action = row ? actionsOf(row).find((a) => a.key === key) : undefined;
      if (!action) return;
      e.preventDefault();
      action.run();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [rows, actionsOf, allAvailable, allMode, aToggles]);

  const motion = useStudioMotion(snapshot, studio.animate);
  // The local day turns over on the shared clock; a new snapshot also refilters.
  const day = now.toDateString();
  const today = useMemo(
    () => (snapshot ? mergesToday(snapshot.merges, new Date(day)) : undefined),
    [snapshot, day],
  );
  const inFlight = snapshot?.lanes.filter((l) => l.stop !== "merged").length ?? 0;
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
  const pair: Teammate[] = (["backend", "frontend"] as const).map((role) => ({
    name: roster.find((a) => a.role === role)?.name ?? role,
    role,
  }));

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
  const retryAll = () => {
    api.retry.board();
    api.retry.agents();
    api.retry.studio();
  };

  const readyCount = issues?.filter((i) => i.state.toLowerCase() === "ready").length;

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
            <TabsList>
              <TabsTrigger value="project">{projects?.selected ?? "Project"}</TabsTrigger>
              <TabsTrigger value="all">All projects</TabsTrigger>
            </TabsList>
          </Tabs>
          {/* The hint shows only while 'a' really toggles (fix: every action has a key). */}
          {aToggles && (
            <span
              aria-hidden="true"
              className="pointer-coarse:hidden flex items-center gap-1 text-meta text-muted-foreground max-md:hidden"
            >
              <Kbd>a</Kbd>
              toggles
            </span>
          )}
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
          <div className="grid items-start gap-6 p-6 max-md:gap-5 max-md:p-4 min-[1180px]:grid-cols-[minmax(0,1fr)_300px]">
            {api.connection === "reconnecting" && (
              <PanelFault
                className="min-[1180px]:col-span-2"
                lastGoodAt={studio.lastGoodAt}
                text="Live updates are reconnecting"
                onRetry={retryAll}
              />
            )}
            <div className="grid min-w-0 gap-6 max-md:gap-5">
              <div className="grid gap-2">
                {boardFault && (
                  <NeedYouFault
                    lastGoodAt={boardFault.at}
                    text={boardFault.text}
                    onRetry={api.retry.board}
                  />
                )}
                {rows === undefined ? (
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
                      className="mb-2"
                      lastGoodAt={studioFault.at}
                      text={studioFault.text}
                      onRetry={api.retry.studio}
                    />
                  )
                }
                lanes={snapshot?.lanes}
                motion={motion.lanes}
                now={now}
                readyCount={readyCount}
              />
            </div>
            <div className="grid min-w-0 content-start gap-4">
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
              <MergedTodayPanel
                agents={roster}
                fault={
                  studioFault && (
                    <PanelFault
                      lastGoodAt={studioFault.at}
                      text={studioFault.text}
                      onRetry={api.retry.studio}
                    />
                  )
                }
                merges={today}
                newPr={motion.newPr}
                now={now}
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
