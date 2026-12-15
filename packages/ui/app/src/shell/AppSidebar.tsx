// The left rail (MET-303, D-075, D-082): the Studio desk — a 232 px rail one step below
// the page ground (a 64 px icon rail below 768 px) with one key hint per view from the
// routes table's go keys, and the loop lamp that says its state in a shape and a word, with
// the one pause control above the two separate stream facts — Transport and Data, never
// folded into one "Live" dot. The Project switcher sits at the top, above the views, in
// place of the repo name (MET-410).

import type { CoordinatorStateView, LinearLimitView } from "@harnessd/shared";
import { SearchIcon } from "lucide-react";
import { BrandMark, BrandWordmark } from "../components/brand-mark.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Kbd, KbdGroup } from "../components/ui/kbd.tsx";
import {
  Sidebar,
  SidebarContent,
  SidebarCurrentBar,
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
import { linearLimitText } from "../lib/limits.ts";
import { useNow } from "../lib/now.ts";
import type { PauseView } from "../lib/pause.ts";
import { hrefFor, type View } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";
import { LAMP_SHAPES } from "./lamps.ts";
import { PauseButton } from "./PauseButton.tsx";
import { ProjectSwitcher, type ProjectSwitcherProps } from "./ProjectSwitcher.tsx";

interface AppSidebarProps {
  view: View;
  drawer?: boolean;
  onNavigate?: () => void;
  needsYou: number;
  running: number | undefined;
  failingChecks: number;
  onOpenPalette: () => void;
  modKey: string;
  /** The Project switcher (MET-410). Its `selected` Project prefixes every view link. */
  switcher: ProjectSwitcherProps;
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
  /** Notice and question items the owner has not seen in the coordinator chat (MET-438). */
  coordinatorUnread?: number;
  /** The loop's Linear gate (MET-424): the rail says "Linear limited until 13:30" while closed. */
  linear?: LinearLimitView | undefined;
}

const TRANSPORT: Record<Connection, string> = {
  connecting: "Connecting",
  live: "Connected",
  reconnecting: "Reconnecting",
};

/** The loop lamp (personas.md): a shape per state, still, never a pulsing dot. The shapes
 * live in lamps.ts, so the rail and the Project switcher keep one lamp per state (D-082). */
const LOOP_LAMP = LAMP_SHAPES;

export function AppSidebar({
  view,
  drawer = false,
  onNavigate,
  needsYou,
  running,
  failingChecks,
  onOpenPalette,
  modKey,
  switcher,
  loopState,
  blockers,
  pause,
  onTogglePause,
  connection,
  fresh,
  coordinator,
  coordinatorUnread = 0,
  linear,
}: AppSidebarProps) {
  // The rail ticks only while the Linear gate is closed: nothing else here shows a time.
  const now = useNow(linear?.limitedUntil !== undefined);
  const linearLimit = linearLimitText(linear, now);
  const paused = pause.shown.paused;
  const since = pause.confirmed.paused ? pause.confirmed.since : undefined;
  const reason = pause.confirmed.reason;
  // Setup wins the state line (review R2): a daemon in setup can also carry a persisted
  // pause, and hiding the blockers behind "Paused" would hide the work that unblocks it.
  // The one pause control still shows Resume while the daemon is paused.
  const inSetup = loopState === "setup";
  const showPaused = paused && !inSetup;
  const loopKind = inSetup ? "setup" : showPaused ? "paused" : "running";
  // One line that names the loop's state whole, for the lamp's title attribute.
  const loopLine = inSetup
    ? `Setup: ${blockers} to fix${paused ? `, paused${reason ? `: ${reason}` : ""}` : ""}`
    : showPaused
      ? `Paused${since ? ` since ${clockTime(since)}` : ""}${reason ? `: ${reason}` : ""}`
      : "Running";
  // The Linear limit rides on the loop's line, so the panel's title and the pause control's
  // status name it too (MET-424).
  const loopTitle = linearLimit ? `${loopLine}. ${linearLimit}` : loopLine;
  const loopWord = inSetup ? "Setup" : showPaused ? "Paused" : "Running";
  // The coordinator's waiting fact drives both the badge and the rail dot below it.
  const coordinatorWaiting =
    coordinator?.state === "waiting" && coordinator.firstQuestionId !== undefined;
  // Each count says what it counts (MET-1068): the same words in its tooltip and, for the
  // screen reader, after the number, so a bare "1" or "25" never stands alone.
  const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const badgeText: Partial<Record<View, string>> = {
    board: needsYou > 0 ? counted(needsYou, "issue needs you", "issues need you") : "",
    team:
      running !== undefined && running > 0
        ? counted(running, "teammate working", "teammates working")
        : "",
    coordinator:
      coordinatorUnread > 0
        ? counted(coordinatorUnread, "unread coordinator message", "unread coordinator messages")
        : "",
    settings: failingChecks > 0 ? counted(failingChecks, "check to fix", "checks to fix") : "",
  };
  /** The words after the number: the badge shows the number, the reader hears both. */
  const tail = (id: View, n: number) => (badgeText[id] ?? "").slice(String(n).length);
  const badge: Partial<Record<View, React.ReactNode>> = {
    board: needsYou > 0 && (
      <Badge
        variant="destructive"
        className="max-md:h-4 max-md:min-w-4 max-md:rounded-full max-md:text-2xs"
        data-slot="board-count"
        title={badgeText.board}
      >
        {needsYou}
        <span className="sr-only">{tail("board", needsYou)}</span>
      </Badge>
    ),
    team: running !== undefined && running > 0 && (
      <span
        className="text-sidebar-muted-foreground text-xs"
        data-slot="team-count"
        title={badgeText.team}
      >
        {running}
        <span className="sr-only">{tail("team", running)}</span>
      </span>
    ),
    // Unread notices and questions (MET-438): a neutral count, since a resolved notice is
    // unread too; the waiting lamp below carries the Needs-you red.
    coordinator: coordinatorUnread > 0 && (
      <Badge
        className="rounded-full max-md:h-4 max-md:min-w-4 max-md:text-2xs max-md:ring-2 max-md:ring-sidebar"
        data-slot="coordinator-unread"
        title={badgeText.coordinator}
        variant="secondary"
      >
        {coordinatorUnread}
        <span className="sr-only">{tail("coordinator", coordinatorUnread)}</span>
      </Badge>
    ),
    settings: failingChecks > 0 && (
      <Badge title={badgeText.settings} variant="error">
        {failingChecks}
        <span className="sr-only">{tail("settings", failingChecks)}</span>
      </Badge>
    ),
  };
  const dot: Partial<Record<View, string>> = {
    // The icon rail's corner dots read the cue lamp colour, like every needs-you lamp.
    settings: failingChecks > 0 ? "bg-error" : "",
    // The rail keeps the waiting state visible below 768px: the cue dot on the
    // Coordinator row, named for the screen reader (MET-315, finish review).
    coordinator: coordinatorWaiting ? "bg-error" : "",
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
    // The Studio rail (tokens.md): 232 px at md and up, a 64 px icon rail below.
    <Sidebar
      aria-label="Views"
      className={cn("gap-3 md:gap-5", drawer ? "w-full border-0" : "max-sm:hidden")}
    >
      <SidebarHeader className="gap-1 px-2 pt-3 pb-0 md:px-3 md:pt-4">
        {/* The brand lockup at 232 px. On the icon rail the switcher's tile is the brand. */}
        <div
          role="img"
          aria-label="harnessd"
          className={cn("hidden min-w-0 items-center gap-2 px-2 py-1 md:flex", drawer && "flex")}
        >
          <BrandMark className="size-7 shrink-0" tiled />
          <BrandWordmark className="block h-3.5 w-auto" />
        </div>
        <ProjectSwitcher {...switcher} />
      </SidebarHeader>
      <SidebarContent className="px-2 md:px-3">
        <SidebarGroup className="px-0.5 py-1">
          <nav aria-label="Main">
            <SidebarMenu>
              {ROUTES.map(({ id, label, icon: Icon, go }) => (
                <SidebarMenuItem key={id}>
                  {view === id ? <SidebarCurrentBar /> : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <SidebarMenuButton
                          className="group/nav-item"
                          href={hrefFor({ view: id }, ROUTES, switcher.selected)}
                          isActive={view === id}
                          onClick={onNavigate}
                        />
                      }
                    >
                      <span className="relative inline-flex">
                        <Icon
                          aria-hidden="true"
                          className={cn(
                            "size-4",
                            id === "coordinator" &&
                              "rounded-sm bg-(--gel-coordinator) p-px text-(--gel-ink)",
                          )}
                        />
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
                      <span
                        className={drawer ? "min-w-0 flex-1 truncate" : "sr-only md:not-sr-only"}
                      >
                        {label}
                      </span>
                      {badge[id] && (
                        <SidebarMenuBadge
                          className={cn(
                            "md:group-hover/nav-item:sr-only md:group-focus-visible/nav-item:sr-only",
                            view === id && "md:sr-only",
                            id === "board" &&
                              "max-md:absolute max-md:top-0.5 max-md:right-0.5 max-md:inline-flex",
                            // The icon rail keeps the count at the icon's lower corner, clear
                            // of the waiting dot at the upper one.
                            id === "coordinator" && "max-md:inline-flex",
                            id === "coordinator" &&
                              !drawer &&
                              "max-md:absolute max-md:-right-0.5 max-md:-bottom-0.5",
                          )}
                        >
                          {badge[id]}
                        </SidebarMenuBadge>
                      )}
                      {/* The row's own key hint (the routes table's go key): it shows when
                          the row is hovered, focused or current, and never on a coarse
                          pointer, where a keyboard hint is noise. Below md the icon rail
                          never shows it. */}
                      <KbdGroup
                        aria-hidden="true"
                        className={cn(
                          "ms-auto hidden max-md:hidden pointer-coarse:hidden!",
                          view === id
                            ? "md:inline-flex"
                            : "group-hover/nav-item:inline-flex group-focus-visible/nav-item:inline-flex",
                        )}
                      >
                        <Kbd className="rail-key">G</Kbd>
                        <Kbd className="rail-key">{go.toUpperCase()}</Kbd>
                      </KbdGroup>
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
      <SidebarFooter className="gap-2 px-0 md:gap-3 md:px-3 md:pb-4">
        {coordinator !== undefined && (
          <div className="flex flex-col gap-0.5 px-0.5 md:p-1" title={coordinatorLabel}>
            <p className="hidden items-center gap-2 text-meta md:flex">
              <span
                aria-hidden="true"
                className={cn(
                  "inline-block size-2.5 shrink-0 rounded-full",
                  coordinatorWaiting
                    ? // Waiting on the owner is cue red (tokens.md): the same cue lamp
                      // the Team card shows.
                      "bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]"
                    : "bg-muted-foreground/50",
                )}
              />
              <span className="text-sidebar-muted-foreground">Coordinator</span>
              {coordinatorWaiting ? (
                <a
                  className="truncate rounded-sm font-medium text-error-foreground underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  data-slot="coordinator-waiting-link"
                  href={hrefFor({ view: "coordinator" }, ROUTES, switcher.selected)}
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
              <p className="hidden truncate px-0.5 text-sidebar-muted-foreground text-xs md:block">
                {coordinatorAlso}
              </p>
            )}
          </div>
        )}
        {/* The loop panel (the prototype's .loop): the lamp and its word, then the one
            pause control. On the icon rail the word sits under
            its lamp, so the loop still says itself in 64 px. */}
        <div
          className="grid gap-1 rounded-lg border border-sidebar-border bg-sidebar-row-active p-2 shadow-(--shadow-1) md:gap-3 md:p-3"
          title={loopTitle}
        >
          <div className="flex flex-col items-center gap-1 md:items-stretch md:gap-3">
            <span
              className={cn(
                "inline-flex flex-col items-center gap-1 font-semibold text-meta",
                "md:flex-row md:gap-2",
                loopKind === "paused" && "text-warning-foreground",
                loopKind === "setup" && "text-error-foreground",
              )}
              title={loopTitle}
            >
              <span
                aria-hidden="true"
                className={cn("inline-block size-2.5 shrink-0", LOOP_LAMP[loopKind])}
              />
              {loopWord}
            </span>
            <PauseButton
              onToggle={onTogglePause}
              view={pause}
              status={`${loopTitle}. Transport: ${TRANSPORT[connection]}. Data: ${fresh ? "Fresh" : "Catching up"}.`}
            />
          </div>
          {showPaused && (since || reason) && (
            <p className="hidden truncate px-0.5 text-sidebar-muted-foreground text-xs md:block">
              {since ? `since ${clockTime(since)}` : ""}
              {since && reason ? " · " : ""}
              {reason ?? ""}
            </p>
          )}
          {/* The Linear limit (MET-424, D-082): a plain secondary line under the loop lamp
              and its word, with no lamp of its own, so the loop lamp stays the rail's only
              state signal. The icon rail folds it into the loop lamp's title; a screen
              reader still hears the line. */}
          {linearLimit && (
            <p
              className={cn(
                "truncate px-0.5 text-sidebar-muted-foreground text-xs tabular-nums",
                drawer ? "block" : "sr-only md:not-sr-only md:block",
              )}
              data-slot="linear-limit"
              role="status"
              title={linearLimit}
            >
              {linearLimit}
            </p>
          )}
          {inSetup && (
            <p className="hidden px-0.5 text-error-foreground text-xs md:block">
              {blockers} to fix
            </p>
          )}
          {/* Two facts, two rows (MET-303): the transport and the data state of the stream. */}
          <dl className="sr-only gap-0.5 px-0.5 text-xs md:not-sr-only md:flex md:flex-col">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-sidebar-faint-foreground">Transport</dt>
              <dd className="text-sidebar-muted-foreground">{TRANSPORT[connection]}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-sidebar-faint-foreground">Data</dt>
              <dd className="text-sidebar-muted-foreground">{fresh ? "Fresh" : "Catching up"}</dd>
            </div>
          </dl>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarMenuButton
                className="mx-auto w-11 md:w-full"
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
                <Kbd className="rail-key">{modKey}</Kbd>
                <Kbd className="rail-key">K</Kbd>
              </KbdGroup>
            </SidebarMenuBadge>
          </TooltipTrigger>
          <TooltipContent side="right">Commands ({modKey}+K)</TooltipContent>
        </Tooltip>
      </SidebarFooter>
    </Sidebar>
  );
}
