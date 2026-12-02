// The app shell: a left sidebar of views with the loop state and the one pause control, a
// header with the live context, the optional detail pane, and the command palette (Cmd+K)
// that runs every action.

import type { AgentView, RunView } from "@harnessd/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHarnessd } from "./api.ts";
import { IssueDetailPane } from "./components/board/IssueDetailPane.tsx";
import { signalNewIssue } from "./components/board/signals.ts";
import {
  CoordinatorThread,
  OPEN_ISSUE_EVENT,
  useCoordinatorState,
} from "./components/coordinator-thread.tsx";
import { CommandPalette } from "./components/ui/command.tsx";
import { SidebarInset } from "./components/ui/sidebar.tsx";
import { useLoop } from "./hooks/useLoop.ts";
import { usePause } from "./hooks/usePause.ts";
import { useRoute } from "./hooks/useRoute.ts";
import { useStatus } from "./hooks/useStatus.ts";
import { useTaskSource } from "./hooks/useTaskSource.ts";
import { type Theme, useTheme } from "./hooks/useTheme.ts";
import { needsYou } from "./lib/board.ts";
import { type Command, OPEN_COORDINATOR_PANEL, type ViewCommand } from "./lib/commands.ts";
import { activeLimits } from "./lib/limits.ts";
import { firstRoute, type SettingsPage, type ShellContext, type View } from "./lib/route.ts";
import { blockingAreas, startState } from "./lib/setup.ts";
import { goToView, isPaletteShortcut, isTypingTarget } from "./lib/shortcut.ts";
import { GO_CHORD, ROUTES } from "./routes.tsx";
import { AppHeader } from "./shell/AppHeader.tsx";
import { AppSidebar } from "./shell/AppSidebar.tsx";
import { type Detail, DetailPane, DetailPaneProvider } from "./shell/DetailPane.tsx";

/** One clock for every elapsed time on the page, so they tick together. */
function useNow(ms = 1000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

type AppCommand = Command & { run: () => void };

const NO_COMMANDS: readonly ViewCommand[] = [];

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function App() {
  const loop = useLoop();
  // The third callback refills the loop state when the stream asks for a snapshot (MET-293).
  const api = useHarnessd(loop.applyLive, loop.applySnapshot, loop.refresh);
  const now = useNow();
  const { route, go } = useRoute();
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
  const taskSource = useTaskSource(afterSourceSave);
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

  const waiting = api.board.status === "ready" ? api.board.data.issues.filter(needsYou).length : 0;
  const boardDown =
    api.board.status === "error" ||
    (api.board.status === "ready" && api.board.data.fetchedAt === null && !!api.board.data.error);
  // Holds in force, on the clock every view shares (MET-70).
  const holds = activeLimits(loop.loop?.limits, now);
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
        document.querySelector("[role=dialog]")
      ) {
        return;
      }
      // "G then B" within a second goes to Board; likewise S, C, T, L and the comma. The
      // chord is the routes table's go keys.
      const fresh = prev && Date.now() - prev.at < 1000 ? prev.key : undefined;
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
  }, [goTo]);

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

  // A thread's MET-<n> link opens the issue's detail over the board, from any view.
  useEffect(() => {
    const onOpenIssue = (event: Event) => {
      const key = (event as CustomEvent<{ key: string }>).detail.key;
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
    addEventListener(OPEN_ISSUE_EVENT, onOpenIssue);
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
  ]);

  const agents = api.agents.status === "ready" ? api.agents.data.agents : undefined;
  // The coordinator's live state, read once and kept by the stream (MET-315). The sidebar
  // and the Team card both show it; the open question is one click away from either.
  const coordinator = useCoordinatorState();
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
    api,
    holds,
    loop,
    now,
    pause: pause.view,
    recentRuns,
    route,
    status,
    taskSource,
    coordinator,
    setViewCommands,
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
  // The team view and the board fill the pane; a view change closes it.
  const panedView = route.view === "team" || route.view === "board";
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

  return (
    <DetailPaneProvider value={detailPane}>
      <div className="flex h-full overflow-hidden">
        <a
          className="sr-only z-50 rounded-md bg-background px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:ring-2 focus:ring-ring"
          href="#main"
        >
          Skip to content
        </a>
        <AppSidebar
          blockers={loop.loop?.blocking.length ?? 0}
          connection={api.connection}
          coordinator={coordinator}
          failingChecks={failingChecks}
          fresh={api.fresh}
          loopState={loop.loop?.state ?? "running"}
          modKey={IS_MAC ? "⌘" : "Ctrl"}
          needsYou={waiting}
          onOpenPalette={() => setPaletteOpen(true)}
          onTogglePause={pause.toggle}
          pause={pause.view}
          repo={loop.loop?.repo}
          running={running}
          view={route.view}
        />
        <SidebarInset>
          <AppHeader
            boardDown={boardDown}
            lastPollAt={lastPollAt}
            limits={holds}
            needsYou={waiting}
            now={now}
            onShowNeedsYou={() => goTo("studio")}
            pause={pause.view}
            pauseUnknown={pause.unknown}
            setup={
              // On Settings the banner carries Start, so the header does not repeat it.
              loop.loop?.state === "setup" && route.view !== "settings"
                ? {
                    ready: startState(
                      status.status.status === "ready" ? status.status.data : undefined,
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
          />
          <main
            aria-label={title}
            className="flex min-h-0 flex-1 flex-col outline-none"
            id="main"
            tabIndex={-1}
          >
            {Active ? <Active {...shell} /> : null}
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
