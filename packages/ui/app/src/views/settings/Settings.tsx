// Settings (MET-28): one screen with a scope picker at the top (MET-1037, D-091). Global
// shows the daemon's pages: Harnesses and its Connections. A Project, or the legacy loop's
// repo, shows its Connections and Team. The sub-nav lists only the scope's pages, and each
// field says which layer its value comes from. While the loop is in setup, a banner says
// what blocks it in the scope whose checks block, or offers Start. After a self-update
// (MET-63), one quiet line says when, with the old and new commit on hover (MET-1069).
// The pages are tabs under the scope picker at every size (MET-1069): two or three pages
// need no column of their own.
import type { Check } from "@harnessd/shared";
import { PlayIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import type { Loop } from "../../hooks/useLoop.ts";
import { useStatus } from "../../hooks/useStatus.ts";
import { type TaskSourceState, useTaskSource } from "../../hooks/useTaskSource.ts";
import { cn } from "../../lib/cn.ts";
import type { ViewCommand } from "../../lib/commands.ts";
import { useNow } from "../../lib/now.ts";
import { selectedProject } from "../../lib/projects.ts";
import { hrefFor, type SettingsPage, type ShellContext } from "../../lib/route.ts";
import { type SelfUpdate, selfUpdateLine } from "../../lib/selfUpdate.ts";
import { startState, worst } from "../../lib/setup.ts";
import { checksFor, type TaskSource } from "../../lib/task-source.ts";
import { ROUTES } from "../../routes.tsx";
import {
  readGlobalConfigSources,
  readProjectConfigSources,
  readProjectStatus,
} from "../../setupApi.ts";
import { Connections } from "./Connections.tsx";
import { Harnesses } from "./Harnesses.tsx";
import { ScopePicker } from "./ScopePicker.tsx";
import {
  resolveScope,
  type SettingsScope,
  scopeChecks,
  scopeKey,
  scopeName,
  scopeOptions,
  scopePage,
  scopePages,
  splitBlocking,
} from "./scope.ts";
import { Team } from "./Team.tsx";
import { type ValueSources, ValueSourcesContext } from "./ValueSource.tsx";

const PAGES: Record<SettingsPage, { title: string; global: string; local: string }> = {
  harnesses: {
    title: "Harnesses",
    global: "The coding CLIs your agents run on.",
    local: "The coding CLIs your agents run on.",
  },
  connections: {
    title: "Connections",
    global: "GitHub sign-in, the global Linear key, Slack, the port and skills.",
    local: "Task source, Linear, GitHub and git.",
  },
  team: {
    title: "Team",
    global: "Each agent's role, harness and model.",
    local: "Each agent's role, harness and model.",
  },
};

type PageState = Check["state"] | undefined;

/**
 * The last self-update in words (MET-1069): "Updated 14:02", or "Update pending". The two
 * commits are on hover and for a screen reader, not the first thing the page says. Renders
 * nothing when the loop has no self-update.
 */
function SelfUpdateNote({
  update,
  className,
}: {
  update: SelfUpdate | undefined;
  className: string;
}) {
  const line = selfUpdateLine(update);
  if (!line || !update) return null;
  const commits = `${line.from} to ${line.to}`;
  return (
    <p
      className={cn("text-muted-foreground text-xs", className)}
      data-slot="self-update"
      title={`Commit ${commits}`}
    >
      {line.label ?? "Update stopped"}
      {line.time && (
        <>
          {" "}
          <time dateTime={update.at}>{line.time}</time>
        </>
      )}
      <span className="sr-only">{`, commit ${commits}`}</span>
    </p>
  );
}

function StartBanner({
  loop,
  scope,
  checks,
  source,
  settling,
}: {
  loop: Loop;
  scope: SettingsScope;
  /** The scope's own checks; undefined while they load. */
  checks: readonly Check[] | undefined;
  source: TaskSource | undefined;
  settling: boolean;
}) {
  if (!loop.loop) return null;
  if (loop.loop.state !== "setup") {
    return <SelfUpdateNote className="mb-3" update={loop.loop.selfUpdate} />;
  }
  // D-087: a Linear blocker applies to the linear source only.
  const blocking = loop.loop.blocking.filter(
    (id) => !(source === "markdown" && /linear/i.test(id)),
  );
  const { mine, elsewhere } = splitBlocking(scope, blocking);
  const state = startState(checks, { ...loop.loop, blocking: mine }, source, settling);
  // The banner shows in the scope whose checks block. When only another scope blocks, Start
  // stays there, and this scope shows the quiet self-update line alone.
  if (!state.loading && state.ready && elsewhere) {
    return <SelfUpdateNote className="mb-3" update={loop.loop.selfUpdate} />;
  }
  const { ready, areas, loading } = state;
  return (
    <div
      className={cn(
        "mb-6 flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 shadow-[var(--shadow-1)]",
        loading || ready ? "bg-card" : "border-destructive/40 bg-error-surface",
      )}
      data-slot="setup-banner"
      role="status"
    >
      {/* A still lamp says the state before the words: go when Start can run, cue while a
          required check blocks the loop. */}
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-2.5 shrink-0 rounded-full",
          loading ? "border-2 border-placeholder" : ready ? "bg-success" : "bg-error",
        )}
      />
      <div className="min-w-0 flex-1">
        <p className="text-sm">
          {loading
            ? "Running the checks."
            : ready
              ? "Every required check passes. Start the loop to pick up Ready issues."
              : `The loop waits. Fix ${areas.length === 1 ? "one thing" : `${areas.length} things`}: ${areas.join(", ")}.`}
        </p>
        <SelfUpdateNote className="mt-0.5" update={loop.loop.selfUpdate} />
      </div>
      <Button disabled={!ready || loop.starting} onClick={() => void loop.start()}>
        {loop.starting ? <Spinner /> : <PlayIcon aria-hidden="true" />}
        Start
      </Button>
    </div>
  );
}

/** The scope's sources map (MET-1037). The legacy repo scope has no route, so it has none. */
function useConfigSources(scope: SettingsScope): ValueSources | undefined {
  const key = scope.kind === "repo" ? undefined : scopeKey(scope);
  const project = scope.kind === "project" ? scope.name : undefined;
  const [answer, setAnswer] = useState<{ key: string; sources: ValueSources["sources"] }>();
  const [reads, setReads] = useState(0);
  const reload = useCallback(() => setReads((n) => n + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each reload reads the map again
  useEffect(() => {
    if (key === undefined) return;
    let live = true;
    const read =
      project === undefined ? readGlobalConfigSources() : readProjectConfigSources(project);
    // A failed read leaves the fields without labels; the fields themselves still work.
    read.then(
      // An older daemon answers no map: no labels, as with a failed read.
      (answer) => live && setAnswer({ key, sources: answer.sources ?? {} }),
      () => live && setAnswer({ key, sources: {} }),
    );
    return () => {
      live = false;
    };
  }, [key, project, reads]);
  return useMemo(
    () =>
      answer !== undefined && answer.key === key
        ? { sources: answer.sources, project, reload }
        : undefined,
    [answer, key, project, reload],
  );
}

/** The link that opens a scope, on the same page when the scope has it. */
function scopeHref(scope: SettingsScope, page: SettingsPage): string {
  const at = scopePage(scope, page);
  if (scope.kind === "global") {
    return hrefFor({ view: "settings", page: at, scope: "global" }, ROUTES, selectedProject());
  }
  return hrefFor(
    { view: "settings", page: at },
    ROUTES,
    scope.kind === "project" ? scope.name : undefined,
  );
}

export function Settings({
  loop,
  status,
  route,
  taskSource,
  setViewCommands,
  projects,
}: ShellContext) {
  const routePage: SettingsPage = route.view === "settings" ? route.page : "harnesses";
  const flag = route.view === "settings" ? route.scope : undefined;
  const repo = loop.loop?.repo ?? "This repo";
  const scope = resolveScope(flag, routePage, projects?.selected, repo);
  const page = scopePage(scope, routePage);
  const names = projects?.names ?? [];
  const namesKey = names.join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the names' text is the key
  const options = useMemo(() => scopeOptions(names, repo), [namesKey, repo]);
  // A Project pick moves the shell's selection and hash, so the switcher and the picker
  // agree. Global is a Settings-only flag, so it keeps the selected Project.
  const pick = useCallback(
    (next: SettingsScope) => {
      location.hash = scopeHref(next, page);
    },
    [page],
  );

  // The palette: one command per scope, beside the page's own (Harnesses adds its own).
  const [pageCommands, setPageCommands] = useState<readonly ViewCommand[]>([]);
  const scopeCommands = useMemo<ViewCommand[]>(
    () =>
      options.map((o) => ({
        id: `settings-scope-${scopeKey(o)}`,
        title: `Settings scope: ${scopeName(o)}`,
        group: "Settings",
        keywords: ["scope", "settings", o.kind],
        run: () => pick(o),
      })),
    [options, pick],
  );
  useEffect(() => {
    setViewCommands?.([...scopeCommands, ...pageCommands]);
  }, [setViewCommands, scopeCommands, pageCommands]);
  useEffect(() => () => setViewCommands?.([]), [setViewCommands]);

  const sources = useConfigSources(scope);
  const frame = {
    loop,
    options,
    onPick: pick,
    page,
    scope,
    projects: names,
    selected: projects?.selected,
    repo,
    setPageCommands,
    shell: status,
    shellSource: taskSource,
  };
  return (
    <ValueSourcesContext.Provider value={sources}>
      {scope.kind === "project" ? (
        <ProjectScope {...frame} key={scope.name} project={scope.name} />
      ) : (
        <SharedScope {...frame} />
      )}
    </ValueSourcesContext.Provider>
  );
}

interface FrameProps {
  loop: Loop;
  options: readonly SettingsScope[];
  onPick: (scope: SettingsScope) => void;
  page: SettingsPage;
  scope: SettingsScope;
  /** The Project view's switcher: every Project, the selected one, and the legacy repo name. */
  projects: readonly string[];
  selected: string | undefined;
  repo: string;
  setPageCommands: (commands: readonly ViewCommand[]) => void;
  /** The daemon's checks (GET /api/status, a global route) and task source. */
  shell: ShellContext["status"];
  shellSource: TaskSourceState | undefined;
}

/** Global, or the legacy loop's repo: both read the daemon's own checks. */
function SharedScope(props: FrameProps) {
  const { shell, shellSource, scope } = props;
  // Global owns no task source; the repo scope holds the daemon's, as before.
  const source = scope.kind === "repo" ? shellSource : undefined;
  const checks =
    shell.status.status === "ready"
      ? scopeChecks(scope, checksFor(shell.status.data, shellSource?.source) ?? [])
      : undefined;
  return <Frame {...props} checks={checks} status={shell} taskSource={source} />;
}

/** A Project's scope: its own checks and task source, from its scoped routes (D-093). */
function ProjectScope(props: FrameProps & { project: string }) {
  const { project } = props;
  const scoped = useStatus(useCallback(() => readProjectStatus(project), [project]));
  // The hook reads this Project's scoped task-source route (review R1); the scope is keyed
  // by the Project, so a switch rebuilds it and the three states reset.
  const taskSource = useTaskSource(undefined, true);
  const checks =
    scoped.status.status === "ready"
      ? scopeChecks(props.scope, checksFor(scoped.status.data, taskSource.source) ?? [])
      : undefined;
  return <Frame {...props} checks={checks} status={scoped} taskSource={taskSource} />;
}

function Frame({
  loop,
  options,
  onPick,
  page,
  scope,
  projects,
  selected,
  repo,
  setPageCommands,
  shell,
  checks,
  status,
  taskSource,
}: FrameProps & {
  checks: readonly Check[] | undefined;
  status: ShellContext["status"];
  taskSource: TaskSourceState | undefined;
}) {
  const now = useNow();
  const pages = scopePages(scope);
  const list = checks ?? [];
  const stateOf: Record<SettingsPage, PageState> = {
    harnesses: list.length ? worst(list.filter((c) => c.id.startsWith("harness."))) : undefined,
    connections: list.length
      ? worst(
          list.filter((c) => !c.id.startsWith("harness.") && c.id !== "node" && c.id !== "config"),
        )
      : undefined,
    team: list.find((c) => c.id === "config")?.state,
  };
  const current = PAGES[page];
  const local = scope.kind !== "global";
  const projectCount = options.filter((o) => o.kind === "project").length;
  const href = (p: SettingsPage) =>
    hrefFor(
      { view: "settings", page: p, ...(local ? {} : { scope: "global" as const }) },
      ROUTES,
      selectedProject(),
    );
  return (
    <section aria-label="Settings" className="flex min-h-0 flex-1 overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={cn(
            "mx-auto px-6 pt-6 pb-8 max-md:px-4 max-md:pt-4",
            page === "harnesses" ? "max-w-5xl" : "max-w-3xl",
          )}
        >
          <div className={cn("mb-6 max-md:mb-3", page === "harnesses" && "mb-4")}>
            <ScopePicker
              onChange={onPick}
              projects={projects}
              repo={repo}
              selected={selected}
              value={scope}
            />
          </div>
          <nav
            aria-label="Settings pages"
            className="mb-5 flex gap-1 border-b max-md:mb-4"
            data-slot="settings-tabs"
          >
            {pages.map((p) => (
              <a
                aria-current={p === page ? "page" : undefined}
                className="-mb-px inline-flex min-h-9 items-center gap-2 border-transparent border-b-2 px-3 font-medium text-muted-foreground text-sm outline-none transition-[border-color,color] duration-(--dur-hover) ease-(--ease-out) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:border-primary aria-[current=page]:text-foreground motion-reduce:transition-none pointer-coarse:min-h-11"
                href={href(p)}
                key={p}
              >
                {PAGES[p].title}
                {/* A warning wears its triangle; the hollow amber ring means limited, and
                    the cue lamp a fix the loop waits on (MET-1069). */}
                {stateOf[p] === "warn" && (
                  <TriangleAlertIcon
                    aria-label="has a warning"
                    className="size-3.5 text-warning-foreground"
                    data-slot="settings-tab-state"
                    role="img"
                  />
                )}
                {(stateOf[p] === "fail" || stateOf[p] === "missing") && (
                  <span className="size-2 rounded-full bg-error" data-slot="settings-tab-state">
                    <span className="sr-only">needs a fix</span>
                  </span>
                )}
              </a>
            ))}
          </nav>
          <StartBanner
            checks={checks}
            loop={loop}
            scope={scope}
            settling={taskSource?.settling ?? false}
            source={taskSource?.source}
          />
          <header className="mb-4 grid gap-1">
            <h2 className="studio-h2">{current.title}</h2>
            <p className="text-muted-foreground text-sm">
              {scope.kind === "global"
                ? current.global
                : `${current.local.slice(0, -1)} in ${scope.name}.`}
            </p>
            {!local && projectCount > 0 && (
              <p className="text-muted-foreground text-xs" data-slot="settings-shared">
                Shared by all Projects
              </p>
            )}
          </header>
          {page === "harnesses" && (
            <Harnesses onChecksChanged={shell.retry} setViewCommands={setPageCommands} />
          )}
          {page === "connections" && (
            <Connections
              linear={loop.loop?.linear}
              now={now}
              scope={scope}
              status={status}
              taskSource={taskSource}
            />
          )}
          {page === "team" && <Team />}
        </div>
      </div>
    </section>
  );
}
