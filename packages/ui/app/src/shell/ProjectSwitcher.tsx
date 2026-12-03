// The Project switcher (MET-410, D-082, D-091): the top of the rail, above the views, in
// place of the repo name. A Base UI menu lists each Project with its working repo and its
// loop lamp (running or setup), then Add Project. Keys: G then P opens it, the arrows move,
// Enter picks and Esc closes. On the 64 px icon rail the trigger is the brand tile with the
// Project's first letter, and it opens the same menu. The loop lamp stays the rail's only
// state signal: the menu reuses its shapes.
import type { ProjectSummary } from "@harnessd/shared";
import { CheckIcon, ChevronsUpDownIcon, PlusIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Load } from "../api.ts";
import { BrandMark } from "../components/brand-mark.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";
import { Kbd, KbdGroup } from "../components/ui/kbd.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { cn } from "../lib/cn.ts";
import { LAMP_SHAPES } from "./lamps.ts";

export interface ProjectSwitcherProps {
  /** GET /api/projects: loading, failed, or the list in name order (empty: the legacy loop). */
  projects: Load<ProjectSummary[]>;
  /** The Project the views show. Undefined for the legacy loop. */
  selected: string | undefined;
  /** The legacy loop's repo name (GET /api/loop), shown when there is no Project. */
  repo: string | undefined;
  onSelect: (name: string) => void;
  onRetry: () => void;
  /** Opens the add flow. A stable callback: the add dialog (the next part) fills it. */
  onAddProject: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Puts focus back on the trigger after a switch rebuilt the rail. */
  focusOnMount?: boolean;
  drawer?: boolean;
}

/** The loop lamp's shapes (lamps.ts): a still shape per state, never a pulsing dot. */
const LAMP: Record<ProjectSummary["state"], string> = {
  running: LAMP_SHAPES.running,
  setup: LAMP_SHAPES.setup,
};
const LAMP_WORD: Record<ProjectSummary["state"], string> = {
  running: "Running",
  // One word with the rail's loop card, which says "Setup".
  setup: "Setup",
};

function Lamp({ state, className }: { state: ProjectSummary["state"]; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2.5 shrink-0", LAMP[state], className)}
      data-slot="project-lamp"
      data-state={state}
    />
  );
}

/** The trigger's content at 232 px, and the letter tile on the 64 px icon rail. */
function TriggerFace({
  projects,
  current,
  repo,
  drawer,
}: {
  projects: Load<ProjectSummary[]>;
  current: ProjectSummary | undefined;
  repo: string | undefined;
  drawer: boolean;
}) {
  const name =
    current?.name ?? (projects.status === "ready" && projects.data.length === 0 ? repo : undefined);
  const letter = name?.[0]?.toUpperCase();
  const sub =
    projects.status === "loading"
      ? undefined
      : projects.status === "error"
        ? "Projects did not load"
        : current?.workingRepo;
  return (
    <>
      {/* The icon rail's brand tile: the Project's first letter, or the brand mark. */}
      <span
        aria-hidden="true"
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-md bg-(--brand-tungsten) font-semibold text-(--brand-tungsten-ink) text-sm md:hidden",
          drawer && "hidden",
        )}
        data-slot="project-tile"
      >
        {letter ?? <BrandMark className="size-7" tiled />}
      </span>
      <span
        className={cn(
          "hidden min-w-0 flex-1 flex-col items-start gap-0.5 text-left md:flex",
          drawer && "flex",
        )}
      >
        {projects.status === "loading" ? (
          <>
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-3 w-16" />
          </>
        ) : (
          <>
            <span className="flex w-full min-w-0 items-center gap-2">
              {/* The Project's loop lamp on the row (docs/DESIGN.md "The shell"): the same
                  still shape the rail reads, before the name. */}
              {current && <Lamp state={current.state} />}
              <span className="truncate font-semibold text-sidebar-foreground text-sm">
                {name ?? "harnessd"}
              </span>
            </span>
            {sub !== undefined && (
              <span
                className={cn(
                  "w-full truncate font-normal text-xs",
                  projects.status === "error"
                    ? "text-error-foreground"
                    : "text-sidebar-faint-foreground",
                )}
              >
                {sub}
              </span>
            )}
          </>
        )}
      </span>
      <ChevronsUpDownIcon
        aria-hidden="true"
        className={cn(
          "hidden size-3.5 shrink-0 text-sidebar-faint-foreground md:block",
          drawer && "block",
        )}
      />
    </>
  );
}

/** The trigger's accessible name: what it shows, said whole. */
function triggerLabel(
  projects: Load<ProjectSummary[]>,
  current: ProjectSummary | undefined,
  repo: string | undefined,
): string {
  if (projects.status === "loading") return "Projects: loading";
  if (projects.status === "error") return "Projects did not load. Open to retry";
  if (current)
    return `Project: ${current.name}, ${LAMP_WORD[current.state].toLowerCase()}. Switch Project`;
  return `Repo: ${repo ?? "harnessd"}, no Project yet. Open Projects`;
}

export function ProjectSwitcher({
  projects,
  selected,
  repo,
  onSelect,
  onRetry,
  onAddProject,
  open,
  onOpenChange,
  focusOnMount = false,
  drawer = false,
}: ProjectSwitcherProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const list = projects.status === "ready" ? projects.data : [];
  const current = list.find((p) => p.name === selected);
  useEffect(() => {
    if (focusOnMount) trigger.current?.focus({ preventScroll: true });
  }, [focusOnMount]);

  return (
    <DropdownMenu open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DropdownMenuTrigger
        aria-label={triggerLabel(projects, current, repo)}
        className={cn(
          "group/switcher flex w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--control-radius)] border border-transparent outline-hidden transition-colors duration-(--dur-hover) ease-(--ease-out)",
          "focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          // The icon rail's tile takes the rail row's hover and open fill too.
          !drawer &&
            "max-md:size-11 max-md:hover:bg-sidebar-row-hover max-md:data-popup-open:bg-sidebar-row-active max-md:data-popup-open:shadow-(--shadow-1)",
          drawer &&
            "h-12 justify-start px-2 hover:bg-sidebar-row-hover data-popup-open:bg-sidebar-row-active",
          "md:h-12 md:justify-start md:px-2 md:hover:bg-sidebar-row-hover md:data-popup-open:bg-sidebar-row-active md:data-popup-open:shadow-(--shadow-1)",
        )}
        data-slot="project-switcher"
        ref={trigger}
        title={`${current ? `${current.name} · ${current.workingRepo}` : (repo ?? "Projects")} (G then P)`}
      >
        <TriggerFace drawer={drawer} current={current} projects={projects} repo={repo} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="w-64 motion-reduce:transition-none"
        data-slot="project-menu"
        sideOffset={6}
      >
        <DropdownMenuLabel className="justify-between">
          Projects
          <KbdGroup aria-hidden="true" className="pointer-coarse:hidden">
            <Kbd>G</Kbd>
            <Kbd>P</Kbd>
          </KbdGroup>
        </DropdownMenuLabel>
        {projects.status === "loading" && (
          <div aria-busy="true" className="grid gap-1.5 px-2 py-1.5" data-slot="project-loading">
            <span className="sr-only">Loading the Projects</span>
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-24" />
          </div>
        )}
        {projects.status === "error" && (
          <>
            <p
              className="max-w-full px-2 pb-1 text-error-foreground text-xs"
              data-slot="project-error"
              role="alert"
            >
              Could not read the Projects. {projects.error}
            </p>
            <DropdownMenuItem onClick={onRetry}>
              <RotateCwIcon aria-hidden="true" />
              Retry
            </DropdownMenuItem>
          </>
        )}
        {projects.status === "ready" && list.length === 0 && (
          // The legacy loop: one repo and no Project. The repo name, then the one visible
          // sentence the empty state offers (critique A): what Add Project changes.
          <p className="px-2 pb-1.5 text-muted-foreground text-xs" data-slot="project-legacy">
            <span className="block truncate font-medium text-foreground text-sm">
              {repo ?? "This repo"}
            </span>
            <span className="block" data-slot="project-legacy-line">
              No Project yet. Add one to give this repo its own team and tasks.
            </span>
          </p>
        )}
        {list.length > 0 && (
          <DropdownMenuRadioGroup
            value={selected ?? null}
            onValueChange={(value) => {
              if (typeof value === "string" && value !== selected) onSelect(value);
            }}
          >
            {list.map((project) => (
              <DropdownMenuRadioItem
                closeOnClick
                data-slot="project-item"
                indicator={<CheckIcon aria-hidden="true" className="size-3.5" />}
                key={project.name}
                title={project.workingRepo}
                value={project.name}
              >
                <Lamp className="mt-0.5 self-start" state={project.state} />
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="truncate font-medium">{project.name}</span>
                  <span className="truncate text-muted-foreground text-xs">
                    {project.workingRepo} · {LAMP_WORD[project.state]}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-slot="project-add" onClick={onAddProject}>
          <PlusIcon aria-hidden="true" />
          Add Project
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
