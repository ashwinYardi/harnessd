// Settings (MET-28): Harnesses, Connections and Team, under one sub-nav.
// While the loop is in setup, a banner says what blocks it, or offers Start.
// After a self-update (MET-63), one quiet line names the old and new commit. With Projects
// (MET-410, D-091, D-092), Team is the selected Project's; Harnesses and Connections are
// global, and each says so in one plain line.
import type { Check } from "@harnessd/shared";
import { PlayIcon } from "lucide-react";
import { Button } from "../../components/ui/button.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import type { Loop } from "../../hooks/useLoop.ts";
import { cn } from "../../lib/cn.ts";
import { useNow } from "../../lib/now.ts";
import { selectedProject } from "../../lib/projects.ts";
import { hrefFor, type SettingsPage, type ShellContext } from "../../lib/route.ts";
import { type SelfUpdate, selfUpdateLine } from "../../lib/selfUpdate.ts";
import { startState, worst } from "../../lib/setup.ts";
import { checksFor, type TaskSource } from "../../lib/task-source.ts";
import { ROUTES } from "../../routes.tsx";
import { Connections } from "./Connections.tsx";
import { Harnesses } from "./Harnesses.tsx";
import { Team } from "./Team.tsx";

const PAGES: ReadonlyArray<{
  page: SettingsPage;
  title: string;
  about: string;
  /** Shared by every Project (D-092), or the selected Project's own (D-091). */
  global: boolean;
}> = [
  {
    page: "harnesses",
    title: "Harnesses",
    about: "The coding CLIs your agents run on.",
    global: true,
  },
  {
    page: "connections",
    title: "Connections",
    about: "Task source, GitHub, Linear, Slack, git, the port and skills.",
    // The task source, the Linear checks and the repo checks are the selected Project's
    // (MET-410, review R1); the shared secret fields say so on the page itself.
    global: false,
  },
  { page: "team", title: "Team", about: "Each agent's role, harness and model.", global: false },
];

/** "Updated 1a2b3c4 -> 5d6e7f8, 14:02". Renders nothing when the loop has no self-update. */
function SelfUpdateNote({
  update,
  className,
}: {
  update: SelfUpdate | undefined;
  className: string;
}) {
  const line = selfUpdateLine(update);
  if (!line) return null;
  return (
    <p className={cn("text-muted-foreground text-xs tabular-nums", className)}>
      {line.label && <>{line.label} </>}
      <span className="whitespace-nowrap font-mono">
        {line.from}
        <span aria-hidden="true"> -&gt; </span>
        <span className="sr-only"> to </span>
        {line.to}
        {line.time && update && (
          <>
            , <time dateTime={update.at}>{line.time}</time>
          </>
        )}
      </span>
    </p>
  );
}

function StartBanner({
  loop,
  checks,
  source,
  settling,
}: {
  loop: Loop;
  checks: readonly Check[] | undefined;
  source: TaskSource | undefined;
  settling: boolean;
}) {
  if (!loop.loop) return null;
  if (loop.loop.state !== "setup") {
    return <SelfUpdateNote className="mb-3" update={loop.loop.selfUpdate} />;
  }
  const { ready, areas, loading } = startState(checks, loop.loop, source, settling);
  return (
    <div
      className={cn(
        "mb-6 flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 shadow-[var(--shadow-1)]",
        ready ? "bg-card" : "border-destructive/40 bg-error-surface",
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

export function Settings({
  loop,
  status,
  route,
  taskSource,
  setViewCommands,
  projects,
}: ShellContext) {
  const now = useNow();
  const project = projects?.selected;
  const page: SettingsPage = route.view === "settings" ? route.page : "harnesses";
  const checks =
    (status.status.status === "ready"
      ? checksFor(status.status.data, taskSource?.source)
      : undefined) ?? [];
  const stateOf: Record<SettingsPage, ReturnType<typeof worst> | undefined> = {
    harnesses: checks.length ? worst(checks.filter((c) => c.id.startsWith("harness."))) : undefined,
    connections: checks.length
      ? worst(
          checks.filter(
            (c) => !c.id.startsWith("harness.") && c.id !== "node" && c.id !== "config",
          ),
        )
      : undefined,
    team: checks.find((c) => c.id === "config")?.state,
  };
  const current = PAGES.find((p) => p.page === page) ?? PAGES[0];
  return (
    <section aria-label="Settings" className="flex min-h-0 flex-1 overflow-hidden">
      <nav aria-label="Settings pages" className="hidden w-56 shrink-0 border-r px-3 py-4 md:block">
        <ul className="flex flex-col gap-1">
          {PAGES.map((p) => (
            <li key={p.page}>
              <a
                aria-current={p.page === page ? "page" : undefined}
                className="flex h-9 items-center gap-2 rounded-lg border border-transparent px-3 font-medium text-muted-foreground text-sm outline-none transition-[background-color,border-color,color] duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:border-border aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:shadow-[var(--shadow-1)]"
                href={hrefFor({ view: "settings", page: p.page }, ROUTES, selectedProject())}
              >
                {p.title}
                {stateOf[p.page] && stateOf[p.page] !== "ok" && (
                  <span
                    className={cn(
                      "ms-auto size-2 rounded-full",
                      stateOf[p.page] === "warn" ? "border-2 border-warning" : "bg-error",
                    )}
                  >
                    <span className="sr-only">
                      {stateOf[p.page] === "warn" ? "has a warning" : "needs a fix"}
                    </span>
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-6 pt-6 pb-8 max-md:px-4 max-md:pt-4">
          <nav aria-label="Settings pages" className="mb-4 flex gap-1 md:hidden">
            {PAGES.map((p) => (
              <a
                aria-current={p.page === page ? "page" : undefined}
                className="inline-flex min-h-9 items-center rounded-lg border border-transparent px-3 font-medium text-muted-foreground text-sm outline-none transition-[background-color,border-color,color] duration-(--dur-hover) ease-(--ease-out) focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:border-border aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:shadow-[var(--shadow-1)]"
                href={hrefFor({ view: "settings", page: p.page }, ROUTES, selectedProject())}
                key={p.page}
              >
                {p.title}
              </a>
            ))}
          </nav>
          <StartBanner
            checks={
              project !== undefined
                ? []
                : status.status.status === "ready"
                  ? status.status.data
                  : undefined
            }
            loop={loop}
            source={taskSource?.source}
            settling={taskSource?.settling ?? false}
          />
          <header className="mb-4 grid gap-1">
            <h2 className="studio-h2">{current?.title}</h2>
            <p className="text-muted-foreground text-sm">
              {current?.global === false && project !== undefined
                ? `${current.about.slice(0, -1)} in ${project}.`
                : current?.about}
            </p>
            {current?.global && project !== undefined && (
              <p className="text-muted-foreground text-xs" data-slot="settings-shared">
                Shared by all Projects
              </p>
            )}
          </header>
          {page === "harnesses" && (
            <Harnesses onChecksChanged={status.retry} setViewCommands={setViewCommands} />
          )}
          {page === "connections" && (
            <Connections
              linear={loop.loop?.linear}
              now={now}
              project={project}
              status={status}
              taskSource={project === undefined ? taskSource : undefined}
            />
          )}
          {page === "team" && <Team />}
        </div>
      </div>
    </section>
  );
}
