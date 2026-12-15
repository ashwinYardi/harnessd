// The Coordinator view (MET-313): the coordinator chat, filling the main pane. The same
// thread component also opens in the Board's detail pane; opening an issue's detail from
// the chat navigates there and replaces the panel.
//
// Named threads (MET-1029): the thread list sits beside the chat from 1024 px, and folds
// into a menu in the chat header below it. The selected thread lives in the URL hash. Each
// thread command has a Shift key and a palette entry; Main is never renamed or archived.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CoordinatorThread } from "../components/coordinator-thread.tsx";
import {
  CoordinatorThreadList,
  CoordinatorThreadMenu,
  CoordinatorThreadRail,
  selectedSummary,
  useCoordinatorThreads,
  useSelectedThread,
  useThreadFold,
  useThreadRail,
} from "../components/coordinator-thread-list.tsx";
import { clearDraft, readDraft, writeDraft } from "../lib/chat-drafts.ts";
import { THREAD_KEYS, threadCommands, type ViewCommand } from "../lib/commands.ts";
import { busyThreadText, isArchived, MAIN_THREAD_NAME, threadOrder } from "../lib/coordinator.ts";
import { selectedProject } from "../lib/projects.ts";
import { type ShellContext, viewHash } from "../lib/route.ts";
import { isTypingTarget } from "../lib/shortcut.ts";

/** The address without its query: the Project prefix and the view, as the hash names them. */
const routeOf = () => location.hash.split("?")[0] ?? "";

/** True while the address names the Coordinator view, in any Project. */
const onCoordinator = () => {
  const path = viewHash(location.hash).split("?")[0] ?? "";
  return path === "#/coordinator" || path === "#/coordinator/";
};

/**
 * Memoized on the one shell prop it reads (MET-1025): the shell builds a new context object
 * on each of its renders, and none of those renders should reach a long thread.
 */
export const Coordinator = memo(
  function Coordinator({ setViewCommands, coordinator }: ShellContext) {
    const threads = useCoordinatorThreads();
    // Main holds an open question (MET-1068): its row and the folded rail say so.
    const mainWaiting = coordinator?.state === "waiting";
    const [folded, toggleFold] = useThreadFold();
    const { groups, mainId, status } = threads;
    const { selected, select } = useSelectedThread(mainId);
    const wideScreen = useThreadRail();
    // Folded, the list is a slim rail: the rows are gone, so a rename or Switch uses the
    // header trigger and the sheet, as on a narrow screen.
    const wide = wideScreen && !folded;
    const current = selectedSummary(groups, selected, threads.threads);
    const [renaming, setRenaming] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const list = useRef<HTMLElement>(null);

    // A hash that names a thread this Project does not have falls back to Main, once read.
    useEffect(() => {
      if (status.kind === "ready" && selected !== undefined && current === undefined) {
        select(undefined);
      }
    }, [status.kind, selected, current, select]);

    // A switch ends a rename and any write error from the thread before it.
    const { clearError } = threads;
    const switchTo = useCallback(
      (id: string | undefined) => {
        setRenaming(false);
        clearError();
        select(id);
      },
      [select, clearError],
    );

    const { create, archive, unarchive, rename } = threads;
    const isMain = selected === undefined;
    const archived = isArchived(current);

    /** After Enter or Esc in the name field, the focus goes back to the thread's row or menu. */
    const refocus = useCallback(() => {
      setTimeout(() => {
        const target = wide
          ? list.current?.querySelector<HTMLElement>("[data-thread-item][aria-current=page]")
          : document.querySelector<HTMLElement>('[data-slot="thread-menu"]');
        target?.focus();
      }, 0);
    }, [wide]);

    // The view is live while it is mounted: a create that answers after the owner left the
    // view or the Project selects nothing (R3).
    const mounted = useRef(true);
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);
    const newThread = useCallback(async () => {
      setRenaming(false);
      const project = selectedProject();
      // The address with its Project prefix: a Project switch changes it before the app's
      // selected Project follows, so the address is what tells a switch first (review R2).
      const route = routeOf();
      const made = await create();
      if (made === undefined || !mounted.current) return;
      if (selectedProject() !== project || routeOf() !== route || !onCoordinator()) return;
      select(made.id);
    }, [create, select]);

    const toggleArchive = useCallback(() => {
      if (selected === undefined || current === undefined) return;
      setRenaming(false);
      void (isArchived(current) ? unarchive(selected) : archive(selected));
    }, [selected, current, archive, unarchive]);

    // The row moves between the active and archived groups: once the move is on screen,
    // the focus follows it there, so the keyboard keeps its place (an effect, not a
    // timer: it runs after the commit that moved the row). Only a displaced focus moves:
    // the moved row or the removed Unarchive left it on the body, or the composer went
    // off under it. A focus elsewhere stays put, so another tab's archive takes nothing (R8).
    const wasArchived = useRef(archived);
    useEffect(() => {
      if (wasArchived.current === archived) return;
      wasArchived.current = archived;
      const focused = document.activeElement as (HTMLElement & { disabled?: boolean }) | null;
      const displaced = focused === null || focused === document.body || focused.disabled === true;
      if (!displaced) return;
      const target = wide
        ? list.current?.querySelector<HTMLElement>("[data-thread-item][aria-current=page]")
        : document.querySelector<HTMLElement>('[data-slot="thread-menu"]');
      target?.focus();
    }, [archived, wide]);

    const startRename = useCallback(() => {
      if (selected === undefined || current === undefined) return;
      clearError();
      setRenaming(true);
    }, [selected, current, clearError]);

    const saveRename = useCallback(
      (id: string, name: string) => {
        setRenaming(false);
        void rename(id, name);
      },
      [rename],
    );

    /** Switch thread: the selected row of the list takes the focus, or the menu opens. */
    const focusList = useCallback(() => {
      if (!wide) {
        setMenuOpen(true);
        return;
      }
      const row =
        list.current?.querySelector<HTMLElement>("[data-thread-item][aria-current=page]") ??
        list.current?.querySelector<HTMLElement>("[data-thread-item]");
      if (row?.closest("[inert]") == null) {
        row?.focus();
        return;
      }
      // The selected row sits in the closed Archived group: open it, then focus the row (R7).
      list.current?.querySelector<HTMLElement>("[data-archived-toggle]")?.click();
      setTimeout(() => row.focus(), 0);
    }, [wide]);

    // Each thread's unsent text, in localStorage (MET-1055): a thread switch, a view or tab
    // switch and a reload keep it. Every edit writes it; a durable send (the 202) clears
    // it, and a failed send keeps it. The shell remounts per Project, so the name holds.
    const draft = useMemo(() => {
      const project = selectedProject() ?? "";
      return {
        initial: readDraft(project, selected),
        onChange: (text: string) => writeDraft(project, selected, text),
        onSent: (text: string) => clearDraft(project, selected, undefined, text),
      };
    }, [selected]);

    // Shift and a letter, only on this view, never while typing or with a dialog open.
    useEffect(() => {
      const onKey = (event: KeyboardEvent) => {
        if (!event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.repeat)
          return;
        if (isTypingTarget(event.target as HTMLElement | null)) return;
        if (document.querySelector("[role=dialog], [role=menu]") !== null) return;
        const key = event.key.toUpperCase();
        if (key === THREAD_KEYS.new) {
          event.preventDefault();
          if (!threads.writing) void newThread();
        } else if (key === THREAD_KEYS.switch) {
          event.preventDefault();
          focusList();
        } else if (key === THREAD_KEYS.rename) {
          if (isMain || threads.writing) return;
          event.preventDefault();
          startRename();
        } else if (key === THREAD_KEYS.archive) {
          if (isMain || threads.writing) return;
          event.preventDefault();
          toggleArchive();
        } else if (key === THREAD_KEYS.fold) {
          if (!wideScreen) return;
          event.preventDefault();
          toggleFold();
        }
      };
      addEventListener("keydown", onKey);
      return () => removeEventListener("keydown", onKey);
    }, [
      newThread,
      focusList,
      startRename,
      toggleArchive,
      isMain,
      threads.writing,
      wideScreen,
      toggleFold,
    ]);

    // The palette: the chat's own commands (expand all) and the thread commands together.
    const [chatCommands, setChatCommands] = useState<readonly ViewCommand[]>([]);
    const order = useMemo(() => threadOrder(groups), [groups]);
    useEffect(() => {
      setViewCommands?.([
        ...chatCommands,
        ...threadCommands(
          {
            selectedName: current?.name ?? MAIN_THREAD_NAME,
            isMain,
            archived,
            busy: threads.writing,
            threads: order.map((thread) => {
              const id = thread.id === mainId ? undefined : thread.id;
              return { id, name: thread.name, selected: id === selected };
            }),
          },
          {
            create: () => void newThread(),
            focusList,
            rename: startRename,
            toggleArchive,
            switchTo,
            ...(wideScreen ? { toggleFold } : {}),
          },
        ),
      ]);
    }, [
      setViewCommands,
      chatCommands,
      current?.name,
      isMain,
      archived,
      threads.writing,
      order,
      selected,
      mainId,
      newThread,
      focusList,
      startRename,
      toggleArchive,
      switchTo,
      wideScreen,
      toggleFold,
    ]);

    // The 409 busy line names the thread whose turn runs: the answer's id first, then the
    // turn the stream saw start. Refs keep the callback stable, so a thread-list event
    // never re-renders the memoized chat.
    const { running, threads: all } = threads;
    const runningRef = useRef(running);
    runningRef.current = running;
    const allRef = useRef(all);
    allRef.current = all;
    const describeBusy = useCallback(
      (named: string | undefined) => {
        const now = runningRef.current;
        const id = named === undefined ? now?.id : named === mainId ? undefined : named;
        const known = named !== undefined || now !== undefined;
        if (!known) return busyThreadText(undefined, false);
        const name =
          id === undefined
            ? MAIN_THREAD_NAME
            : allRef.current.find((thread) => thread.id === id)?.name;
        return busyThreadText(name, id === selected);
      },
      [mainId, selected],
    );

    const menu = wide ? undefined : (
      <CoordinatorThreadMenu
        current={current}
        onCreate={() => void newThread()}
        onOpenChange={setMenuOpen}
        onRename={saveRename}
        onRenameDone={() => setRenaming(false)}
        onRenameKeyDone={refocus}
        onSelect={switchTo}
        onStartRename={startRename}
        onToggleArchive={toggleArchive}
        mainWaiting={mainWaiting}
        open={menuOpen}
        renaming={renaming}
        selected={selected}
        state={threads}
      />
    );

    return (
      <section aria-label="Coordinator" className="flex min-h-0 min-w-0 flex-1">
        {wideScreen && folded && (
          <CoordinatorThreadRail
            mainWaiting={mainWaiting}
            onCreate={() => void newThread()}
            onUnfold={toggleFold}
            state={threads}
          />
        )}
        {wide && (
          <CoordinatorThreadList
            mainWaiting={mainWaiting}
            onFold={toggleFold}
            listRef={list}
            onCreate={() => void newThread()}
            onRename={saveRename}
            onRenameDone={() => setRenaming(false)}
            onRenameKeyDone={refocus}
            onSelect={switchTo}
            renaming={renaming}
            selected={selected}
            state={threads}
          />
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {!wide && threads.error !== undefined && (
            <p className="mx-4 mt-3 flex items-start gap-2 text-xs" role="alert">
              <span
                aria-hidden="true"
                className="mt-[calc((1lh-0.5rem)/2)] inline-block size-2 shrink-0 rounded-full bg-error"
              />
              <span>{threads.error}</span>
            </p>
          )}
          <CoordinatorThread
            archived={
              archived && current !== undefined
                ? {
                    name: current.name,
                    busy: threads.writing,
                    onUnarchive: toggleArchive,
                  }
                : undefined
            }
            describeBusy={describeBusy}
            draft={draft}
            // One chat state per thread: a switch mounts a fresh read of the new thread.
            key={selected ?? "main"}
            mainId={mainId}
            setViewCommands={setChatCommands}
            threadId={selected}
            threadMenu={menu}
            variant="view"
          />
        </div>
      </section>
    );
  },
  (before, after) =>
    before.setViewCommands === after.setViewCommands &&
    (before.coordinator?.state === "waiting") === (after.coordinator?.state === "waiting"),
);
