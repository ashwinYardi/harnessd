// The left rail (MET-303): the brand mark and repo name, the views with the counts that need
// attention, and the loop state with the one pause control in the footer, above the two
// separate stream facts — Transport and Data, never folded into one "Live" dot.

import type { CoordinatorStateView } from "@harnessd/shared";
import { SearchIcon } from "lucide-react";
import { BrandMark } from "../components/brand-mark.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Kbd, KbdGroup } from "../components/ui/kbd.tsx";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip.tsx";
import { cn } from "../lib/cn.ts";
import {
  coordinatorAlsoText,
  coordinatorStateText,
  requestQuestionFocus,
} from "../lib/coordinator.ts";
import type { Connection } from "../lib/events.ts";
import { clockTime } from "../lib/format.ts";
import type { PauseView } from "../lib/pause.ts";
import { hrefFor, type View } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";
import { PauseButton } from "./PauseButton.tsx";

interface AppSidebarProps {
  view: View;
  needsYou: number;
  running: number | undefined;
  failingChecks: number;
  onOpenPalette: () => void;
  modKey: string;
  /** The repo name from GET /api/loop (MET-303). Undefined until the first read lands. */
  repo: string | undefined;
  /** The loop's state: setup, or running (whether or not it is paused). */
  loopState: "setup" | "running";
  /** In setup, how many checks block the start. */
  blockers: number;
  pause: PauseView;
  onTogglePause: () => void;
  connection: Connection;
  fresh: boolean;
  /** The coordinator's live state, next to the loop's (MET-315). */
  coordinator: CoordinatorStateView | undefined;
}

const TRANSPORT: Record<Connection, string> = {
  connecting: "Connecting",
  live: "Connected",
  reconnecting: "Reconnecting",
};

export function AppSidebar({
  view,
  needsYou,
  running,
  failingChecks,
  onOpenPalette,
  modKey,
  repo,
  loopState,
  blockers,
  pause,
  onTogglePause,
  connection,
  fresh,
  coordinator,
}: AppSidebarProps) {
  const paused = pause.shown.paused;
  const since = pause.confirmed.paused ? pause.confirmed.since : undefined;
  const reason = pause.confirmed.reason;
  // Setup wins the state line (review R2): a daemon in setup can also carry a persisted
  // pause, and hiding the blockers behind "Paused" would hide the work that unblocks it.
  // The one pause control still shows Resume while the daemon is paused.
  const inSetup = loopState === "setup";
  const showPaused = paused && !inSetup;
  // One line that names the loop's state whole, for the rail dot and the title attribute.
  const loopLine = inSetup
    ? `Setup: ${blockers} to fix${paused ? `, paused${reason ? `: ${reason}` : ""}` : ""}`
    : showPaused
      ? `Paused${since ? ` since ${clockTime(since)}` : ""}${reason ? `: ${reason}` : ""}`
      : "Running";
  const stateDot = showPaused ? "bg-warning" : inSetup ? "bg-destructive" : "bg-success";
  // The coordinator's waiting fact drives both the badge and the rail dot below it.
  const coordinatorWaiting =
    coordinator?.state === "waiting" && coordinator.firstQuestionId !== undefined;
  const badge: Partial<Record<View, React.ReactNode>> = {
    board: needsYou > 0 && (
      <Badge variant="destructive">
        {needsYou}
        <span className="sr-only"> need you</span>
      </Badge>
    ),
    team: running !== undefined && running > 0 && (
      <span className="text-muted-foreground text-xs">
        {running}
        <span className="sr-only"> running</span>
      </span>
    ),
    settings: failingChecks > 0 && (
      <Badge variant="error">
        {failingChecks}
        <span className="sr-only"> to fix</span>
      </Badge>
    ),
  };
  const dot: Partial<Record<View, string>> = {
    board: needsYou > 0 ? "bg-destructive" : "",
    settings: failingChecks > 0 ? "bg-destructive" : "",
    // The rail keeps the waiting state visible below 768px: the amber dot on the
    // Coordinator row, named for the screen reader (MET-315, finish review).
    coordinator: coordinatorWaiting ? "bg-warning" : "",
  };
  const dotName: Partial<Record<View, string>> = {
    coordinator: coordinatorWaiting ? `Coordinator: ${coordinatorStateText(coordinator)}` : "",
  };
  // The coordinator's one line, next to the loop's state line (MET-315). Under
  // 'waiting on you', another state that also holds shows as a second line, and the
  // waiting line is a link to the open question card in the Coordinator chat.
  const coordinatorLabel = coordinatorStateText(coordinator);
  const coordinatorAlso = coordinatorAlsoText(coordinator);
  return (
    <Sidebar aria-label="Views">
      <SidebarHeader className="h-13 justify-center border-sidebar-border border-b px-2 md:px-4">
        <span className="hidden min-w-0 items-center gap-2 md:flex">
          <BrandMark className="size-4 shrink-0" />
          <span className="truncate font-semibold text-sm" title={repo}>
            {repo ?? "harnessd"}
          </span>
        </span>
        <BrandMark className="mx-auto size-5 md:hidden" />
        <span className="sr-only md:hidden">harnessd{repo ? ` · ${repo}` : ""}</span>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <nav aria-label="Main">
            <SidebarMenu>
              {ROUTES.map(({ id, label, icon: Icon }) => (
                <SidebarMenuItem key={id}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <SidebarMenuButton
                          href={hrefFor({ view: id }, ROUTES)}
                          isActive={view === id}
                        />
                      }
                    >
                      <span className="relative inline-flex">
                        <Icon aria-hidden="true" className="size-4" />
                        {dot[id] && (
                          <span
                            className={`absolute -top-0.5 -right-0.5 size-1.5 rounded-full md:hidden ${dot[id]}`}
                            {...(dotName[id] === undefined
                              ? { "aria-hidden": "true" as const }
                              : {
                                  role: "img" as const,
                                  "aria-label": dotName[id],
                                  title: dotName[id],
                                })}
                          />
                        )}
                      </span>
                      <span className="hidden md:inline">{label}</span>
                      <span className="sr-only md:hidden">{label}</span>
                      {badge[id] && <SidebarMenuBadge>{badge[id]}</SidebarMenuBadge>}
                    </TooltipTrigger>
                    <TooltipContent side="right" className="md:hidden">
                      {label}
                    </TooltipContent>
                  </Tooltip>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </nav>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="border-sidebar-border border-t">
        {coordinator !== undefined && (
          <div className="flex flex-col gap-0.5 px-0.5 md:p-1" title={coordinatorLabel}>
            <p className="hidden items-center gap-1.5 text-xs md:flex">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  coordinatorWaiting ? "bg-warning" : "bg-muted-foreground/50",
                )}
              />
              <span className="text-muted-foreground">Coordinator</span>
              {coordinatorWaiting ? (
                <a
                  className="rounded-sm truncate font-medium text-warning-foreground underline decoration-border underline-offset-2 outline-none transition-colors duration-100 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  data-slot="coordinator-waiting-link"
                  href={hrefFor({ view: "coordinator" }, ROUTES)}
                  title={`${coordinatorLabel} — open it in the Coordinator chat`}
                  onClick={() => {
                    const id = coordinator.firstQuestionId;
                    if (id !== undefined) requestQuestionFocus(id);
                  }}
                >
                  {coordinatorLabel}
                  <span className="sr-only"> — open it in the Coordinator chat</span>
                </a>
              ) : (
                <span className="truncate" data-slot="coordinator-state">
                  {coordinatorLabel}
                </span>
              )}
            </p>
            {coordinatorAlso !== undefined && (
              <p className="hidden truncate px-0.5 text-muted-foreground text-xs md:block">
                {coordinatorAlso}
              </p>
            )}
          </div>
        )}
        <div className="flex flex-col gap-1 p-0 md:p-1" title={loopLine}>
          <div className="relative flex items-center justify-center gap-2 md:justify-between">
            {/* The rail's status dot sits on the pause button's corner, like the nav dots;
                the whole loop line is its accessible name. At md the word says it instead. */}
            <span
              aria-label={loopLine}
              className={cn(
                "pointer-events-none absolute -top-1 -right-1 size-2 rounded-full md:hidden",
                stateDot,
              )}
              role="img"
              title={loopLine}
            />
            <span
              className={cn(
                "hidden truncate font-medium text-xs md:inline",
                showPaused && "text-warning-foreground",
              )}
            >
              {showPaused ? "Paused" : inSetup ? "Setup" : "Running"}
            </span>
            <PauseButton
              onToggle={onTogglePause}
              view={pause}
              status={`${loopLine}. Transport: ${TRANSPORT[connection]}. Data: ${fresh ? "Fresh" : "Catching up"}.`}
            />
          </div>
          {showPaused && (since || reason) && (
            <p className="hidden truncate px-0.5 text-muted-foreground text-xs md:block">
              {since ? `since ${clockTime(since)}` : ""}
              {since && reason ? " · " : ""}
              {reason ?? ""}
            </p>
          )}
          {inSetup && (
            <p className="hidden px-0.5 text-destructive-foreground text-xs md:block">
              {blockers} to fix
            </p>
          )}
          {/* Two facts, two rows (MET-303): the transport and the data state of the stream. */}
          <dl className="sr-only gap-0.5 px-0.5 text-xs md:not-sr-only md:flex md:flex-col">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">Transport</dt>
              <dd>{TRANSPORT[connection]}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">Data</dt>
              <dd>{fresh ? "Fresh" : "Catching up"}</dd>
            </div>
          </dl>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarMenuButton
                render={<button type="button" />}
                onClick={onOpenPalette}
                aria-label="Open the command palette"
              />
            }
          >
            <SearchIcon aria-hidden="true" />
            <span className="hidden md:inline">Commands</span>
            <SidebarMenuBadge>
              <KbdGroup>
                <Kbd>{modKey}</Kbd>
                <Kbd>K</Kbd>
              </KbdGroup>
            </SidebarMenuBadge>
          </TooltipTrigger>
          <TooltipContent side="right">Commands ({modKey}+K)</TooltipContent>
        </Tooltip>
      </SidebarFooter>
    </Sidebar>
  );
}
