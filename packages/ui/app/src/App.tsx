// The app shell: a left sidebar of views, a header with the kill switch, and the command
// palette (Cmd+K) that runs every action.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHarnessd } from "./api.ts";
import { CommandPalette } from "./components/ui/command.tsx";
import { SidebarInset } from "./components/ui/sidebar.tsx";
import { useLoop } from "./hooks/useLoop.ts";
import { usePause } from "./hooks/usePause.ts";
import { useRoute } from "./hooks/useRoute.ts";
import { useStatus } from "./hooks/useStatus.ts";
import { type Theme, useTheme } from "./hooks/useTheme.ts";
import { needsYou } from "./lib/board.ts";
import type { Command } from "./lib/commands.ts";
import { activeLimits } from "./lib/limits.ts";
import type { View } from "./lib/route.ts";
import { firstRoute, type SettingsPage } from "./lib/route.ts";
import { blockingAreas, startState } from "./lib/setup.ts";
import { goToView, isPaletteShortcut, isTypingTarget } from "./lib/shortcut.ts";
import { AppHeader } from "./shell/AppHeader.tsx";
import { AppSidebar } from "./shell/AppSidebar.tsx";
import { NAV } from "./shell/nav.ts";
import { Agents } from "./views/Agents.tsx";
import { Board } from "./views/Board.tsx";
import { Logs } from "./views/Logs.tsx";
import { Settings } from "./views/settings/Settings.tsx";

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
    status.status.status === "ready" ? blockingAreas(status.status.data).length : 0;

  const title = NAV.find((n) => n.view === route.view)?.title ?? "Board";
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
      // "G then B" within a second goes to Board; likewise A, L and S.
      const fresh = prev && Date.now() - prev.at < 1000 ? prev.key : undefined;
      const view = goToView(e, fresh);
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

  const commands = useMemo<AppCommand[]>(() => {
    const themeCmd = (t: Theme, title: string): AppCommand => ({
      id: `theme-${t}`,
      title,
      group: "Theme",
      keywords: ["appearance", "color"],
      disabled: theme === t,
      run: () => setTheme(t),
    });
    const GO_KEYS: Record<View, string> = {
      board: "G B",
      agents: "G A",
      logs: "G L",
      settings: "G S",
    };
    return [
      ...NAV.map(
        ({ view, title }): AppCommand => ({
          id: `go-${view}`,
          title: `Go to ${title}`,
          group: "Go to",
          shortcut: GO_KEYS[view],
          disabled: route.view === view,
          run: () => goTo(view),
        }),
      ),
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
        run: () => goTo("board"),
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
        title: "Load the agents again",
        group: "Agents",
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
  ]);

  return (
    <div className="flex h-full overflow-hidden">
      <a
        className="sr-only z-50 rounded-md bg-background px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:ring-2 focus:ring-ring"
        href="#main"
      >
        Skip to content
      </a>
      <AppSidebar
        failingChecks={failingChecks}
        modKey={IS_MAC ? "⌘" : "Ctrl"}
        needsYou={waiting}
        onOpenPalette={() => setPaletteOpen(true)}
        paused={pause.view.shown.paused}
        running={running}
        view={route.view}
      />
      <SidebarInset>
        <AppHeader
          boardDown={boardDown}
          connection={api.connection}
          fresh={api.fresh}
          lastPollAt={lastPollAt}
          limits={holds}
          needsYou={waiting}
          now={now}
          onShowNeedsYou={() => goTo("board")}
          setup={
            // On Settings the banner carries Start, so the header does not repeat it.
            loop.loop?.state === "setup" && route.view !== "settings"
              ? {
                  ready: startState(
                    status.status.status === "ready" ? status.status.data : undefined,
                    loop.loop,
                  ).ready,
                  starting: loop.starting,
                  onStart: () => void loop.start(),
                  onFinish: () => go({ view: "settings", page: "harnesses" }),
                }
              : undefined
          }
          onTogglePause={pause.toggle}
          pause={pause.view}
          pauseUnknown={pause.unknown}
          title={title}
        />
        <main
          aria-label={title}
          className="flex min-h-0 flex-1 flex-col outline-none"
          id="main"
          tabIndex={-1}
        >
          {route.view === "board" && (
            <Board
              board={api.board}
              now={now}
              paused={pause.view.shown.paused}
              retry={api.retry.board}
            />
          )}
          {route.view === "agents" && (
            <Agents agents={api.agents} limits={holds} now={now} retry={api.retry.agents} />
          )}
          {route.view === "logs" && <Logs logs={api.logs} retry={api.retry.logs} />}
          {route.view === "settings" && <Settings loop={loop} page={route.page} status={status} />}
        </main>
      </SidebarInset>
      <CommandPalette
        commands={commands}
        onOpenChange={setPaletteOpen}
        onRun={(c) => c.run()}
        open={paletteOpen}
        placeholder="Type a command or a view"
      />
    </div>
  );
}
