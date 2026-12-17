// The app shell: a left sidebar of views with the loop state and the one pause control, a
// header with the live context, the optional detail pane, and the command palette (Cmd+K)
// that runs every action. The root reads the Projects first (MET-410): the shell below is
// keyed by the selected Project, so a switch drops the old Project's view state, closes its
// stream and opens the new one before any view of the new Project reads.

import type { AgentView, HarnessLimit, ProjectSummary, RunView } from "@harnessd/shared";
import { PanelLeftIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHarnessd } from "./api.ts";
import { IssueDetailPane } from "./components/board/IssueDetailPane.tsx";
import { signalNewIssue } from "./components/board/signals.ts";
import { BrandMark, BrandWordmark } from "./components/brand-mark.tsx";
import {
  CoordinatorThread,
  OPEN_ISSUE_EVENT,
  takeOpenIssue,
  useCoordinatorState,
  useCoordinatorUnread,
} from "./components/coordinator-thread.tsx";
import { AddProjectDialog } from "./components/projects/AddProjectDialog.tsx";
import { Button } from "./components/ui/button.tsx";
import { CommandPalette } from "./components/ui/command.tsx";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./components/ui/dialog.tsx";
import { Sidebar, SidebarHeader, SidebarInset } from "./components/ui/sidebar.tsx";
import { Skeleton } from "./components/ui/skeleton.tsx";
import { useLoop } from "./hooks/useLoop.ts";
import { usePause } from "./hooks/usePause.ts";
import { ADD_PROJECT_EVENT, useProjects, useSelectedProject } from "./hooks/useProjects.ts";
import { useRoute } from "./hooks/useRoute.ts";
import { useStatus } from "./hooks/useStatus.ts";
import { useTaskSource } from "./hooks/useTaskSource.ts";
import { type Theme, useTheme } from "./hooks/useTheme.ts";
import { needsYou } from "./lib/board.ts";
import {
  type Command,
  OPEN_COORDINATOR_PANEL,
  projectCommands,
  SWITCHER_GO_KEY,
  type ViewCommand,
} from "./lib/commands.ts";
import { sharedEvents } from "./lib/events.ts";
import { activeLimits } from "./lib/limits.ts";
import { projectLines } from "./lib/log.ts";
import { nextExpiry } from "./lib/now.ts";
import {
  firstRoute,
  type Route,
  type SettingsPage,
  type ShellContext,
  type View,
} from "./lib/route.ts";
import { blockingAreas, startState } from "./lib/setup.ts";
import { goToView, isPaletteShortcut, isTypingTarget } from "./lib/shortcut.ts";
import { GO_CHORD, ROUTES } from "./routes.tsx";
import { AppHeader } from "./shell/AppHeader.tsx";
import { AppSidebar } from "./shell/AppSidebar.tsx";
import { type Detail, DetailPane, DetailPaneProvider } from "./shell/DetailPane.tsx";
import { PauseButton } from "./shell/PauseButton.tsx";
import { ProjectSwitcher, type ProjectSwitcherProps } from "./shell/ProjectSwitcher.tsx";
import { StudioErrorState } from "./views/common.tsx";

/**
 * The holds in force (MET-70). The shell keeps no 1 s clock (MET-1025): it reads the holds
 * again only when the next one ends, so an idle page re-renders nothing above the leaves
 * that show a time.
 */
function useActiveLimits(limits: readonly HarnessLimit[] | undefined): HarnessLimit[] {
  const [tick, setTick] = useState(0);
  // One timestamp per limits snapshot or expiry (review R10): the filter and the timer use
  // the same time, so a hold that ended before its snapshot arrived never shows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each expiry tick re-reads the time
  const { holds, at } = useMemo(() => {
    const now = Date.now();
    return { holds: activeLimits(limits, new Date(now)), at: now };
  }, [limits, tick]);
  useEffect(() => {
    const next = nextExpiry(
      (limits ?? []).map((limit) => limit.until),
      at,
    );
    if (next === undefined) return;
    // setTimeout caps near 24.8 days; a later end re-arms when the timer fires.
    const t = setTimeout(() => setTick((n) => n + 1), Math.min(next - at + 1, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [limits, at]);
  return holds;
}

type AppCommand = Command & { run: () => void };

const NO_COMMANDS: readonly ViewCommand[] = [];
const NO_PROJECTS: readonly ProjectSummary[] = [];

const PHONE_QUERY = "(width < 640px)";
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export interface AppProps {
  /** Opens the Add Project flow. Default: the app's own three-step dialog (MET-411). */
  onAddProject?: () => void;
}

/**
 * The root: the Projects and the selected one, then the shell for that Project. Until the
 * list answers, the rail shows the switcher's loading state and no view reads, because an
 * unscoped Project route answers 409 with two or more Projects.
 */
export function App({ onAddProject }: AppProps = {}) {
  const { route, project: hashName, go, goProject } = useRoute();
  const { projects, retry, apply, upsert } = useProjects();
  const selection = useSelectedProject(projects, hashName, goProject);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  // The Add Project dialog (MET-411): the switcher's entry, the palette's command and the
  // add event all open it. A Project the daemon added selects itself in the switcher.
  const [addOpen, setAddOpen] = useState(false);
  const openAdd = useCallback(() => setAddOpen(true), []);
  const addProject = onAddProject ?? openAdd;
  useEffect(() => {
    const onAdd = (e: Event) => {
      e.preventDefault();
      setAddOpen(true);
    };
    addEventListener(ADD_PROJECT_EVENT, onAdd);
    return () => removeEventListener(ADD_PROJECT_EVENT, onAdd);
  }, []);
  const onAdded = useCallback(
    (project: ProjectSummary) => {
      // The row the list already holds wins: Start's `projects` event may have sent a
      // fresher one (the Project now runs) than the answer read when it was added.
      upsert(project);
      goProject(project.name);
    },
    [upsert, goProject],
  );
  // A switch rebuilds the rail: focus goes back to the switcher, where the keyboard was.
  const switched = useRef(false);
  const select = useCallback(
    (name: string) => {
      setSwitcherOpen(false);
      switched.current = true;
      goProject(name);
    },
    [goProject],
  );
  const switcher: Omit<ProjectSwitcherProps, "repo"> = {
    projects,
    selected: selection.name,
    onSelect: select,
    onRetry: retry,
    onAddProject: addProject,
    open: switcherOpen,
    onOpenChange: setSwitcherOpen,
    focusOnMount: switched.current,
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new Project clears the flag
  useEffect(() => {
    switched.current = false;
  }, [selection.name]);
  if (!selection.settled) return <PendingShell switcher={switcher} />;
  return (
    <>
      <ProjectShell
        key={selection.name ?? ""}
        applyProjects={apply}
        go={go}
        route={route}
        switcher={switcher}
      />
      {/* The Add Project dialog (MET-411) sits over either shell, and outlives a Project
          switch, so an add started before a switch landed still finishes. */}
      <AddProjectDialog onAdded={onAdded} onOpenChange={setAddOpen} open={addOpen} />
    </>
  );
}

/** The shell while GET /api/projects is in flight: the rail with the switcher loading. */
function PendingShell({ switcher }: { switcher: Omit<ProjectSwitcherProps, "repo"> }) {
  return (
    <div className="flex h-full overflow-hidden" data-slot="projects-pending">
      <Sidebar aria-label="Views" className="gap-3 md:gap-5">
        <SidebarHeader className="gap-1 px-2 pt-3 pb-0 md:px-3 md:pt-4">
          <div
            role="img"
            aria-label="harnessd"
            className="hidden min-w-0 items-center gap-2 px-2 py-1 md:flex"
          >
            <BrandMark className="size-7 shrink-0" tiled />
            <BrandWordmark className="block h-3.5 w-auto" />
          </div>
          <ProjectSwitcher {...switcher} repo={undefined} />
        </SidebarHeader>
        <div aria-hidden="true" className="grid gap-1.5 px-3 md:px-4">
          {ROUTES.map((r) => (
            <Skeleton className="h-6 md:h-5" key={r.id} />
          ))}
        </div>
      </Sidebar>
      <SidebarInset>
        <main
          aria-busy={switcher.projects.status === "loading"}
          aria-label="Projects"
          className="flex flex-1 flex-col p-4 md:p-6"
          id="main"
        >
          {switcher.projects.status === "error" && (
            <StudioErrorState
              onRetry={switcher.onRetry}
              text={`Could not read the Projects. ${switcher.projects.error}`}
            />
          )}
        </main>
      </SidebarInset>
    </div>
  );
}

interface ProjectShellProps {
  route: Route;
  go: (next: Route | { view: View }) => void;
  switcher: Omit<ProjectSwitcherProps, "repo">;
  /** The `projects` event after a live add (MET-409). */
  applyProjects: (view: { projects: ProjectSummary[] }) => void;
}

/** The shell of one Project: every read, the stream and the view state belong to it. */
function ProjectShell({ route, go, switcher, applyProjects }: ProjectShellProps) {
  const loop = useLoop();
  // The third callback refills the loop state when the stream asks for a snapshot (MET-293).
  const api = useHarnessd(loop.applyLive, loop.applySnapshot, loop.refresh);
  const { theme, setTheme } = useTheme();
  const pause = usePause(api.pause, api.setPause);
  const status = useStatus();
  const { refresh: refreshLoop } = loop;
  const { retry: refreshStatus } = status;
  // A saved source changes what blocks Start: read the checks and the loop again.
  const afterSourceSave = useCallback(async (): Promise<boolean> => {
    const [checksRead, loopRead] = await Promise.all([
      refreshStatus(),
      refreshLoop(true).then(
        () => true,
        () => false,
      ),
    ]);
    return checksRead && loopRead;
  }, [refreshStatus, refreshLoop]);
  const taskSource = useTaskSource(
    afterSourceSave,
    switcher.selected === undefined && switcher.projects.status === "ready",
  );
  // A save whose refresh failed settles on the next full read of the checks, once the loop
  // reads too: the loop's blockers belong to the new source as much as the checks do.
  const { settle: settleSource, stale: sourceStale } = taskSource;
  const checkLoads = status.loads;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new full read is the trigger
  useEffect(() => {
    if (!sourceStale) return;
    void settleSource(() =>
      refreshLoop(true).then(
        () => true,
        () => false,
      ),
    );
  }, [checkLoads]);

  // First launch: a blocking check opens the Settings page that fixes it (MET-28).
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !loop.loop) return;
    opened.current = true;
    const to = firstRoute(location.hash, loop.loop);
    if (to) go(to);
  }, [loop.loop, go]);

  // A full load and a per-card replace each make a new status object. A recheck, a setup
  // job or a secret save may clear the last blocker, so each one reads the loop state again
  // (MET-41). useLoop reads it on mount, so the loading state does not.
  const checks = status.status;
  useEffect(() => {
    if (checks.status === "ready") void refreshLoop();
  }, [checks, refreshLoop]);
  const [phone, setPhone] = useState(() => matchMedia(PHONE_QUERY).matches);
  const [showDrawer, setDrawerOpen] = useState(false);
  const drawerOpen = phone && showDrawer;
  useEffect(() => {
    const media = matchMedia(PHONE_QUERY);
    const resize = () => {
      setPhone(media.matches);
      if (!media.matches) setDrawerOpen(false);
    };
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const drawerTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (switcher.focusOnMount && phone) {
      drawerTrigger.current?.focus({ preventScroll: true });
    }
  }, [switcher.focusOnMount, phone]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The active view's own palette commands (MET-326). They are keyed to the view that set
  // them, so a view change drops stale ones with no effect-order race (MET-328): a child's
  // effect runs before its parent's, so a parent clear would wipe the new view's commands.
  const [ownCommands, setOwnCommands] = useState<{
    view: View;
    commands: readonly ViewCommand[];
  }>(() => ({ view: route.view, commands: [] }));
  const setViewCommands = useCallback(
    (commands: readonly ViewCommand[]) => setOwnCommands({ view: route.view, commands }),
    [route.view],
  );
  const viewCommands = ownCommands.view === route.view ? ownCommands.commands : NO_COMMANDS;
  const { recheck } = status;

  // All projects (MET-411) sets the count it shows, so the pill and its panel agree.
  const [needsOverride, setNeedsYou] = useState<number | undefined>(undefined);
  // The sidebar's Board badge counts the selected Project's board; only the header pill
  // follows All projects.
  const boardWaiting =
    api.board.status === "ready" ? api.board.data.issues.filter(needsYou).length : 0;
  const waiting = needsOverride ?? boardWaiting;
  const boardDown =
    api.board.status === "error" ||
    (api.board.status === "ready" && api.board.data.fetchedAt === null && !!api.board.data.error);
  // Holds in force, on the clock every view shares (MET-70).
  const holds = useActiveLimits(loop.loop?.limits);
  const lastPollAt = api.agents.status === "ready" ? api.agents.data.lastPollAt : undefined;
  const running =
    api.agents.status === "ready"
      ? api.agents.data.agents.reduce((n, a) => n + a.runs.length, 0)
      : undefined;
  // Things to fix, not checks: a harness or a connection counts once (MET-28).
  const failingChecks =
    status.status.status === "ready"
      ? blockingAreas(status.status.data, taskSource.source).length
      : 0;

  const title = ROUTES.find((r) => r.id === route.view)?.label ?? "Studio";
  useEffect(() => {
    document.title = `${waiting > 0 ? `(${waiting}) ` : ""}${title} · harnessd`;
  }, [waiting, title]);

  // A view change moves focus to the content, so a screen reader hears the new view.
  const firstView = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each view change by design
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    document.getElementById("main")?.focus({ preventScroll: true });
  }, [route.view]);

  const goTo = useCallback((view: View) => go({ view }), [go]);
  const {
    onOpenChange: openSwitcher,
    onSelect: selectProject,
    onAddProject: addCommand,
  } = switcher;
  const projectList = switcher.projects.status === "ready" ? switcher.projects.data : NO_PROJECTS;
  const projectNames = useMemo(() => projectList.map((p) => p.name), [projectList]);

  useEffect(() => {
    let prev: { key: string; at: number } | undefined;
    const onKey = (e: KeyboardEvent) => {
      if (isPaletteShortcut(e)) {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      if (
        isTypingTarget(e.target as HTMLElement | null) ||
        document.querySelector("[role=dialog]:not([data-slot=sidebar-drawer])")
      ) {
        return;
      }
      // "G then B" within a second goes to Board; likewise S, C, T, L and the comma. The
      // chord is the routes table's go keys.
      const fresh = prev && Date.now() - prev.at < 1000 ? prev.key : undefined;
      // "G then P" opens the Project switcher (MET-410).
      if (
        fresh === "g" &&
        e.key.toLowerCase() === SWITCHER_GO_KEY &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault();
        if (phone) setDrawerOpen(true);
        openSwitcher(true);
        prev = undefined;
        return;
      }
      const view = goToView(e, fresh, GO_CHORD);
      prev = { key: e.key.toLowerCase(), at: Date.now() };
      if (view) {
        e.preventDefault();
        goTo(view);
        prev = undefined;
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [goTo, openSwitcher, phone]);

  // A Project added while the daemon runs joins the switcher at once (MET-409).
  useEffect(() => sharedEvents().subscribe("projects", applyProjects), [applyProjects]);

  // The coordinator chat over the board (MET-313): the pane the palette command and the
  // Board header button open. The pane holds one detail, so an issue detail replaces it
  // and the reverse.
  const openCoordinatorPanel = useCallback(() => {
    if (route.view !== "board") go({ view: "board" });
    setDetail({
      fill: true,
      id: "coordinator",
      title: "Coordinator",
      trigger: () => null,
      render: () => <CoordinatorThread />,
    });
  }, [route.view, go]);

  // A thread's MET-<n> link opens the issue's detail over the board, from any view; an All
  // projects row (MET-411) holds its key, and the shell opens it once this Project's board
  // has read.
  useEffect(() => {
    const openDetail = (key: string) => {
      const issue =
        api.board.status === "ready"
          ? api.board.data.issues.find((item) => item.key === key)
          : undefined;
      if (route.view !== "board") go({ view: "board" });
      setDetail({
        id: key,
        title: issue?.title ?? key,
        trigger: () => null,
        render: (shell) => <IssueDetailPane issueKey={key} key={key} shell={shell} />,
      });
    };
    const onOpenIssue = (event: Event) => {
      openDetail((event as CustomEvent<{ key: string }>).detail.key);
    };
    addEventListener(OPEN_ISSUE_EVENT, onOpenIssue);
    if (api.board.status === "ready") {
      const held = takeOpenIssue();
      if (held !== undefined) openDetail(held);
    }
    return () => removeEventListener(OPEN_ISSUE_EVENT, onOpenIssue);
  }, [api.board, go, route.view]);

  const commands = useMemo<AppCommand[]>(() => {
    const themeCmd = (t: Theme, title: string): AppCommand => ({
      id: `theme-${t}`,
      title,
      group: "Theme",
      keywords: ["appearance", "color"],
      disabled: theme === t,
      run: () => setTheme(t),
    });
    return [
      ...ROUTES.map(
        ({ id, label, go }): AppCommand => ({
          id: `go-${id}`,
          title: `Go to ${label}`,
          group: "Go to",
          shortcut: `G ${go.toUpperCase()}`,
          disabled: route.view === id,
          run: () => goTo(id),
        }),
      ),
      ...viewCommands,
      ...projectCommands(projectList, switcher.selected, selectProject, addCommand),
      ...(["harnesses", "connections", "team"] as const).map(
        (page): AppCommand => ({
          id: `settings-${page}`,
          title: `Open Settings: ${page[0]?.toUpperCase()}${page.slice(1)}`,
          group: "Settings",
          keywords: ["setup", "configure"],
          disabled: route.view === "settings" && route.page === page,
          run: () => go({ view: "settings", page: page as SettingsPage }),
        }),
      ),
      ...(loop.loop?.state === "setup"
        ? [
            {
              id: "start",
              title: "Start the loop",
              group: "Loop",
              keywords: ["run", "begin"],
              run: () => void loop.start(),
            } satisfies AppCommand,
          ]
        : []),
      {
        id: "needs-you",
        title: "Show what needs you",
        group: "Go to",
        keywords: ["blocked", "needs input"],
        run: () => goTo("studio"),
      },
      {
        id: "new-issue",
        title: "New issue",
        group: "Board",
        keywords: ["create", "add", "ticket"],
        run: signalNewIssue,
      },
      {
        ...OPEN_COORDINATOR_PANEL,
        run: openCoordinatorPanel,
      },
      pause.view.shown.paused
        ? {
            id: "resume",
            title: "Resume all agents",
            group: "Loop",
            keywords: ["start", "play"],
            run: pause.toggle,
          }
        : {
            id: "pause",
            title: "Pause all agents",
            group: "Loop",
            keywords: ["stop", "kill"],
            run: pause.toggle,
          },
      {
        id: "recheck",
        title: "Run the checks again",
        group: "Settings",
        keywords: ["doctor", "status"],
        run: () => void recheck(),
      },
      {
        id: "reload-board",
        title: "Read the board again",
        group: "Board",
        keywords: ["refresh", "linear", "retry"],
        run: api.retry.board,
      },
      {
        id: "reload-agents",
        title: "Load the team again",
        group: "Team",
        keywords: ["refresh", "retry"],
        run: api.retry.agents,
      },
      {
        id: "reload-logs",
        title: "Load the log again",
        group: "Logs",
        keywords: ["refresh", "retry"],
        run: api.retry.logs,
      },
      themeCmd("system", "Use the system theme"),
      themeCmd("light", "Use the light theme"),
      themeCmd("dark", "Use the dark theme"),
    ];
  }, [
    pause.view.shown.paused,
    pause.toggle,
    route,
    go,
    goTo,
    loop.loop?.state,
    loop.start,
    theme,
    setTheme,
    recheck,
    api.retry,
    openCoordinatorPanel,
    viewCommands,
    projectList,
    switcher.selected,
    selectProject,
    addCommand,
  ]);

  const agents = api.agents.status === "ready" ? api.agents.data.agents : undefined;
  // The coordinator's live state, read once and kept by the stream (MET-315). The sidebar
  // and the Team card both show it; the open question is one click away from either.
  const coordinator = useCoordinatorState();
  // The Coordinator row's unread badge: notices and questions the owner has not seen in
  // this Project's chat (MET-438). The shell is keyed by Project, so a switch reads again.
  const coordinatorUnread = useCoordinatorUnread();
  const previousAgents = useRef<AgentView[]>([]);
  const [recentRuns, setRecentRuns] = useState<ReadonlyMap<string, readonly RunView[]>>(
    () => new Map(),
  );
  useEffect(() => {
    if (!agents) return;
    const previous = previousAgents.current;
    previousAgents.current = agents;
    const completed = agents.flatMap((agent) => {
      const runs = previous.find(({ name }) => name === agent.name)?.runs ?? [];
      const ended = runs.filter(
        (run) =>
          !agent.runs.some(
            (current) => current.issueKey === run.issueKey && current.startedAt === run.startedAt,
          ),
      );
      return ended.length ? [{ name: agent.name, ended }] : [];
    });
    if (!completed.length) return;
    setRecentRuns((history) => {
      const next = new Map(history);
      for (const { name, ended } of completed) {
        next.set(name, [...ended, ...(history.get(name) ?? [])].slice(0, 5));
      }
      return next;
    });
  }, [agents]);

  const shell: ShellContext = {
    api:
      route.view !== "logs" && api.logs.status === "ready"
        ? {
            ...api,
            logs: {
              status: "ready",
              data: [...projectLines(api.logs.data, projectNames, switcher.selected, false)],
            },
          }
        : api,
    holds,
    loop,
    pause: pause.view,
    recentRuns,
    route,
    status,
    taskSource,
    coordinator,
    setViewCommands,
    setNeedsYou,
    projects: { names: projectNames, selected: switcher.selected, summaries: projectList },
  };
  const Active = ROUTES.find((r) => r.id === route.view)?.component;
  const [detail, setDetail] = useState<Detail | undefined>(undefined);
  const [closingDetail, setClosingDetail] = useState<Detail>();
  const closeDetail = useCallback(() => {
    if (detail) setClosingDetail(detail);
    setDetail(undefined);
  }, [detail]);
  const finishClosing = useCallback(() => setClosingDetail(undefined), []);
  const detailPane = {
    id: detail?.id,
    // A different detail replaces the open one only after it agrees (an unsaved edit asks).
    open: (next: Detail) => {
      if (detail && detail.id !== next.id && detail.confirmClose?.() === false) return;
      setDetail(next);
    },
  };
  // The team view, the board and Settings fill the pane; a view change closes it.
  const panedView = route.view === "team" || route.view === "board" || route.view === "settings";
  // A view change asks first when the pane holds an unsaved edit (MET-396): a "no" puts the
  // address back on the last paned view, so the sheet and its edit stay.
  const lastPaned = useRef(location.hash);
  const detailRef = useRef(detail);
  detailRef.current = detail;
  useEffect(() => {
    if (panedView) {
      lastPaned.current = location.hash;
      return;
    }
    if (detailRef.current?.confirmClose?.() === false) {
      location.hash = lastPaned.current;
      return;
    }
    setDetail(undefined);
    setClosingDetail(undefined);
  }, [panedView]);

  const sidebar = (props: { drawer?: boolean; onNavigate?: () => void }) => (
    <AppSidebar
      blockers={loop.loop?.blocking.length ?? 0}
      connection={api.connection}
      coordinator={coordinator}
      coordinatorUnread={coordinatorUnread}
      failingChecks={failingChecks}
      fresh={api.fresh}
      linear={loop.loop?.linear}
      loopState={loop.loop?.state ?? "running"}
      modKey={IS_MAC ? "⌘" : "Ctrl"}
      needsYou={boardWaiting}
      onOpenPalette={() => setPaletteOpen(true)}
      onTogglePause={pause.toggle}
      pause={pause.view}
      {...props}
      switcher={{
        ...switcher,
        open: switcher.open && (props.drawer ?? !drawerOpen),
        repo: loop.loop?.repo,
        drawer: props.drawer ?? false,
        // One layer at a time: the Add Project dialog takes the screen, so the drawer and
        // the switcher's menu go (MET-411).
        onAddProject: () => {
          setDrawerOpen(false);
          openSwitcher(false);
          switcher.onAddProject();
        },
      }}
      running={running}
      view={route.view}
    />
  );
  return (
    <DetailPaneProvider value={detailPane}>
      <div className="flex h-full overflow-hidden" data-app-fresh={api.fresh || undefined}>
        <a
          className="sr-only z-50 rounded-md bg-background px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:ring-2 focus:ring-ring"
          href="#main"
        >
          Skip to content
        </a>
        {!phone && sidebar({})}
        <SidebarInset>
          <AppHeader
            boardDown={boardDown}
            lastPollAt={lastPollAt}
            limits={holds}
            needsYou={waiting}
            onShowNeedsYou={() => goTo("studio")}
            pause={pause.view}
            pauseUnknown={pause.unknown}
            setup={
              // On Settings the banner carries Start, so the header does not repeat it.
              loop.loop?.state === "setup" && route.view !== "settings"
                ? {
                    ready: startState(
                      switcher.selected !== undefined
                        ? []
                        : status.status.status === "ready"
                          ? status.status.data
                          : undefined,
                      loop.loop,
                      taskSource.source,
                      taskSource.settling,
                    ).ready,
                    starting: loop.starting,
                    onStart: () => void loop.start(),
                    onFinish: () => go({ view: "settings", page: "harnesses" }),
                  }
                : undefined
            }
            title={title}
            mobileAction={
              phone &&
              !drawerOpen && (
                <div className="shrink-0 sm:hidden">
                  <PauseButton onToggle={pause.toggle} status={title} view={pause.view} />
                </div>
              )
            }
            navigation={
              phone && (
                <Dialog
                  open={drawerOpen}
                  onOpenChange={(open) => {
                    setDrawerOpen(open);
                    if (!open) openSwitcher(false);
                  }}
                >
                  <DialogTrigger
                    render={
                      <Button
                        aria-label={
                          switcher.selected ? `Open sidebar · ${switcher.selected}` : "Open sidebar"
                        }
                        className="max-w-28 shrink-0 gap-1.5 px-1.5 sm:hidden"
                        ref={drawerTrigger}
                        size="sm"
                        variant="ghost"
                      />
                    }
                  >
                    <PanelLeftIcon aria-hidden="true" />
                    {switcher.selected && <span className="truncate">{switcher.selected}</span>}
                  </DialogTrigger>
                  <DialogContent
                    className="inset-y-0 left-0 h-full max-h-none w-[232px] -translate-x-0 translate-y-0 rounded-none bg-sidebar transition-[translate,opacity] duration-(--dur-view) data-ending-style:-translate-x-full data-starting-style:-translate-x-full motion-reduce:transition-none sm:hidden"
                    data-slot="sidebar-drawer"
                  >
                    <DialogTitle className="sr-only">Sidebar</DialogTitle>
                    {sidebar({
                      drawer: true,
                      onNavigate: () => {
                        setDrawerOpen(false);
                        openSwitcher(false);
                      },
                    })}
                  </DialogContent>
                </Dialog>
              )
            }
          />
          <main
            aria-label={title}
            className="flex min-h-0 flex-1 flex-col outline-none"
            id="main"
            tabIndex={-1}
          >
            {/* The view change (motion.md): the view fades in and rises 6 px over 260 ms.
                A Project switch rebuilds the shell, so the new Project's view plays it too.
                Reduced motion shows it at once. */}
            <div
              className="flex min-h-0 flex-1 flex-col motion-safe:animate-chat-entry"
              data-slot="view-enter"
              key={route.view}
            >
              {Active ? <Active {...shell} /> : null}
            </div>
          </main>
        </SidebarInset>
        {/* The pane stays mounted while the view changes away from a pane with an edit that asked to stay. */}
        {(panedView || detail !== undefined) && (
          <DetailPane
            detail={detail ?? closingDetail}
            open={detail !== undefined}
            onClose={closeDetail}
            onClosed={finishClosing}
            shell={shell}
          />
        )}
        <CommandPalette
          commands={commands}
          onOpenChange={setPaletteOpen}
          onRun={(c) => c.run()}
          open={paletteOpen}
          placeholder="Type a command or a view"
        />
      </div>
    </DetailPaneProvider>
  );
}
