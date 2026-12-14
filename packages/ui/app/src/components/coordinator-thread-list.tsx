// The coordinator's named threads (MET-1029, MET-340): the list beside the chat, its state
// and the folded menu for a narrow screen. Main is pinned on top and never renamed or
// archived; topic threads sort by last activity; archived ones sit in a collapsed group.
// The list is GET /api/coordinator/threads once, then the stream's coordinator.threads
// events. The selected thread lives in the URL hash (#/coordinator?thread=<id>); Main has
// no param, so every Main call stays as old clients sent it.
import type { CoordinatorThread } from "@harnessd/shared";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  ChevronDownIcon,
  MessagesSquareIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RotateCwIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type RowProps, usePin } from "../hooks/usePin.ts";
import { cn } from "../lib/cn.ts";
import { THREAD_KEYS } from "../lib/commands.ts";
import {
  archiveThread,
  busyThreadId,
  createThread,
  eventThreadId,
  groupThreads,
  hashThread,
  isArchived,
  MAIN_THREAD_NAME,
  readThreads,
  renameThread,
  THREAD_NAME_MAX,
  type ThreadGroups,
  threadNameError,
  threadWriteErrorText,
  turnEnded,
  unarchiveThread,
  withHashThread,
} from "../lib/coordinator.ts";
import { sharedEvents } from "../lib/events.ts";
import { sinceText } from "../lib/format.ts";
import { writeFailure } from "../lib/issue-writes.ts";
import { Expand } from "./coordinator-tool-card.tsx";
import { KeyHint } from "./studio/panel.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Skeleton } from "./ui/skeleton.tsx";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type ListStatus = { kind: "loading" } | { kind: "error"; error: string } | { kind: "ready" };

/** Which thread's turn runs now, by thread id; `id` undefined is Main. */
export interface RunningThread {
  id: string | undefined;
}

/**
 * The thread list's state owner: one read, the stream's coordinator.threads and
 * coordinator.turn events, and the four writes. A write's answer lands in the list at
 * once; the event that follows it changes nothing more.
 */
export function useCoordinatorThreads() {
  const [threads, setThreads] = useState<readonly CoordinatorThread[]>([]);
  /** Main's id: the first row of the route's list. A create's answer never sets it. */
  const [mainId, setMainId] = useState<string | undefined>(undefined);
  const [status, setStatus] = useState<ListStatus>({ kind: "loading" });
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  /** The turn the stream says runs now, and its thread (one per Project, MET-340). */
  const [liveTurn, setLiveTurn] = useState<
    { turnId: string; threadId: string | undefined } | undefined
  >(undefined);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const mainRef = useRef(mainId);
  mainRef.current = mainId;

  /** The shown name of a thread id: Main for its id or a missing one, the list's name else. */
  const nameOf = useCallback((id: string | undefined): string | undefined => {
    if (id === undefined || id === mainRef.current) return MAIN_THREAD_NAME;
    return threadsRef.current.find((thread) => thread.id === id)?.name;
  }, []);

  // Which answer may land (MET-1029 review): each read takes a number, and only the latest
  // read may land, so a slow mount read never overwrites the reconnect read after it. A
  // stream event or a successful write bumps the version: a read that started before it
  // is stale and is dropped too.
  const version = useRef(0);
  const readSeq = useRef(0);
  /** True once a full list landed, from a read or the stream. */
  const loaded = useRef(false);

  const takeList = useCallback((list: readonly CoordinatorThread[]): void => {
    loaded.current = true;
    setThreads(list);
    // Main is first in the route's list (docs/API.md); an event carries the same order.
    setMainId(list[0]?.id);
    setStatus({ kind: "ready" });
  }, []);

  /** One read of the list. It throws on a failure, so the stream's refill retries it. */
  const read = useCallback(async (): Promise<void> => {
    const id = ++readSeq.current;
    const at = version.current;
    const current = () => id === readSeq.current && version.current === at;
    let view: Awaited<ReturnType<typeof readThreads>>;
    try {
      view = await readThreads();
    } catch (e) {
      // A newer read or update holds the list: a failed old read does not hide it.
      if (current()) setStatus({ kind: "error", error: message(e) });
      throw e;
    }
    if (!current()) return;
    takeList(Array.isArray(view.threads) ? view.threads : []);
  }, [takeList]);

  /** The read for a button or a mount: its failure shows in the list, not as a throw. */
  const load = useCallback(async (): Promise<void> => {
    try {
      await read();
    } catch {
      // The status already shows the error.
    }
  }, [read]);

  useEffect(() => {
    let alive = true;
    void load();
    const events = sharedEvents();
    const off = [
      events.subscribe("coordinator.threads", (view) => {
        if (!alive || !Array.isArray(view?.threads)) return;
        version.current += 1;
        takeList(view.threads);
      }),
      events.subscribe("coordinator.turn", (turn) => {
        if (!alive) return;
        const threadId = eventThreadId(turn);
        if (turn.state === "started") setLiveTurn({ turnId: turn.turnId, threadId });
        else if (turnEnded(turn)) {
          setLiveTurn((now) => (now?.turnId === turn.turnId ? undefined : now));
        }
      }),
    ];
    // coordinator.threads is ephemeral and no reconnect replays it: each reconnect reads
    // the list again (R1). The first connection needs no read; the mount read covers it.
    let dropped = false;
    const offStatus = events.onStatus((status) => {
      if (status.connection === "reconnecting") dropped = true;
      else if (status.connection === "live" && dropped && alive) {
        dropped = false;
        void load();
      }
    });
    // A snapshot-required refill waits for the read, and a failed read is retried.
    const offRefetch = events.addRefetch(read);
    return () => {
      alive = false;
      for (const unsubscribe of off) unsubscribe();
      offStatus();
      offRefetch();
    };
  }, [load, read, takeList]);

  const groups = useMemo(() => groupThreads(threads, mainId), [threads, mainId]);

  const upsert = useCallback((thread: CoordinatorThread) => {
    if (typeof thread?.id !== "string") return;
    setThreads((list) =>
      list.some((t) => t.id === thread.id)
        ? list.map((t) => (t.id === thread.id ? thread : t))
        : [...list, thread],
    );
  }, []);

  const write = useCallback(
    async (run: () => Promise<CoordinatorThread>): Promise<CoordinatorThread | undefined> => {
      setWriting(true);
      setError(undefined);
      try {
        const thread = await run();
        version.current += 1;
        upsert(thread);
        // The write landed before any full list: the read it made stale is dropped, so
        // read the whole list again, or the rail stays loading with no Main (review R4).
        if (!loaded.current) void load();
        return thread;
      } catch (e) {
        const failure = writeFailure(e);
        const runningId = busyThreadId(failure.fields);
        setError(threadWriteErrorText(failure.code, failure.message, nameOf(runningId)));
        return undefined;
      } finally {
        setWriting(false);
      }
    },
    [upsert, nameOf, load],
  );

  const create = useCallback(() => write(() => createThread()), [write]);
  const rename = useCallback(
    (id: string, name: string) => write(() => renameThread(id, name)),
    [write],
  );
  const archive = useCallback((id: string) => write(() => archiveThread(id)), [write]);
  const unarchive = useCallback((id: string) => write(() => unarchiveThread(id)), [write]);

  // One turn runs per Project: the turn events name its thread; Main's carry no id.
  const running: RunningThread | undefined = useMemo(() => {
    if (liveTurn === undefined) return undefined;
    const id = liveTurn.threadId === mainId ? undefined : liveTurn.threadId;
    return { id };
  }, [liveTurn, mainId]);

  return {
    threads,
    groups,
    mainId,
    status,
    reload: load,
    create,
    rename,
    archive,
    unarchive,
    writing,
    error,
    clearError: useCallback(() => setError(undefined), []),
    running,
  };
}

export type ThreadsState = ReturnType<typeof useCoordinatorThreads>;

/**
 * The selected thread, read from and written to the hash. `undefined` is Main: Main's
 * own id normalises to it, so Main never carries a param. Switching replaces the address
 * in place, so Back still leaves the view.
 */
export function useSelectedThread(mainId: string | undefined) {
  const [raw, setRaw] = useState<string | undefined>(() => hashThread(location.hash));
  useEffect(() => {
    const onHash = () => setRaw(hashThread(location.hash));
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  const select = useCallback(
    (id: string | undefined) => {
      const key = id === mainId ? undefined : id;
      setRaw(key);
      const next = withHashThread(location.hash === "" ? "#/coordinator" : location.hash, key);
      if (next !== location.hash) history.replaceState(history.state, "", next);
    },
    [mainId],
  );
  return { selected: raw === mainId ? undefined : raw, select };
}

/** True at the width where the list sits beside the chat; below it, the header menu. */
export const THREAD_RAIL_QUERY = "(min-width: 1024px)";

export function useThreadRail(): boolean {
  const query = () =>
    typeof matchMedia === "function" ? matchMedia(THREAD_RAIL_QUERY).matches : true;
  const [wide, setWide] = useState(query);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia(THREAD_RAIL_QUERY);
    const onChange = () => setWide(media.matches);
    onChange();
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);
  return wide;
}

/** The thread a selection names, or a stand-in Main while the list is not read. */
export function selectedSummary(
  groups: ThreadGroups,
  selected: string | undefined,
  threads: readonly CoordinatorThread[],
): CoordinatorThread | undefined {
  if (selected === undefined) return groups.main;
  return threads.find((t) => t.id === selected);
}

// --- rename in place ------------------------------------------------------------------

/**
 * The name field a rename opens in place: Enter saves, Esc leaves it as it was, and a
 * blur saves a valid change. A name is 1 to 80 characters after trimming; a refused one
 * stays in the field with the reason under it.
 */
export function ThreadRenameField({
  name,
  onSave,
  onCancel,
  onKeyDone,
  className,
}: {
  name: string;
  onSave: (name: string) => void;
  onCancel: () => void;
  /** Enter or Esc ended the edit: the focus goes back to where the rename began. */
  onKeyDone?: (() => void) | undefined;
  className?: string;
}) {
  const [value, setValue] = useState(name);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const hintId = useId();
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const save = () => {
    const error = threadNameError(value);
    if (error !== undefined) {
      setProblem(error);
      return false;
    }
    done.current = true;
    if (value.trim() === name) onCancel();
    else onSave(value.trim());
    return true;
  };
  return (
    <span className={cn("grid min-w-0 gap-1", className)}>
      <Input
        aria-describedby={problem === undefined ? undefined : hintId}
        aria-invalid={problem === undefined ? undefined : true}
        aria-label="Thread name"
        className="font-medium"
        data-thread-rename=""
        maxLength={THREAD_NAME_MAX * 2}
        onBlur={() => {
          if (done.current) return;
          // A blur keeps a valid change and drops an invalid one.
          if (threadNameError(value) === undefined) save();
          else {
            done.current = true;
            onCancel();
          }
        }}
        onChange={(event) => {
          setValue(event.target.value);
          if (problem !== undefined) setProblem(undefined);
        }}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (save()) onKeyDone?.();
          } else if (event.key === "Escape") {
            // The field owns Esc: it never stops a running turn behind it.
            event.preventDefault();
            event.stopPropagation();
            done.current = true;
            onCancel();
            onKeyDone?.();
          }
        }}
        ref={input}
        size="sm"
        value={value}
      />
      {problem !== undefined && (
        <span className="text-error-foreground text-xs" id={hintId}>
          {problem}
        </span>
      )}
    </span>
  );
}

// --- the list beside the chat ---------------------------------------------------------

/** The time a row shows: when the thread last moved. */
const rowTime = (thread: CoordinatorThread, now: Date) =>
  sinceText(thread.lastActivityAt ?? thread.createdAt, now);

/** One still lamp for the thread whose turn runs: a shape and a word, never colour alone. */
const RunningMark = () => (
  <span className="flex shrink-0 items-center gap-1 text-success-foreground text-xs">
    <span aria-hidden="true" className="inline-block size-1.5 rounded-full bg-success" />
    Running
  </span>
);

function ThreadRow({
  thread,
  main,
  selected,
  running,
  renaming,
  now,
  onSelect,
  onRename,
  onRenameDone,
  onArrow,
  onKeyDone,
  pinProps,
}: {
  onKeyDone?: (() => void) | undefined;
  /** Pins the row under the pointer or focus while the list re-sorts (PRODUCT.md). */
  pinProps?: ReturnType<RowProps> | undefined;
  thread: CoordinatorThread;
  /** True for Main: pinned on top, never renamed or archived. */
  main: boolean;
  selected: boolean;
  running: boolean;
  renaming: boolean;
  now: Date;
  onSelect: () => void;
  onRename: (name: string) => void;
  onRenameDone: () => void;
  onArrow: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  // A deep link or a long list: the selected row is brought into view once, when it
  // becomes selected, and never re-snaps while the owner scrolls.
  const item = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) item.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  if (renaming) {
    return (
      // The row's own height, so the rows under it never move while the name is edited.
      <li
        className="flex min-h-9.5 flex-col justify-center px-1"
        data-thread-row={thread.id}
        {...pinProps}
      >
        <ThreadRenameField
          name={thread.name}
          onCancel={onRenameDone}
          onKeyDone={onKeyDone}
          onSave={onRename}
        />
      </li>
    );
  }
  return (
    <li data-thread-row={thread.id} {...pinProps}>
      <button
        aria-current={selected ? "page" : undefined}
        className={cn(
          "group/row grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 rounded-lg border border-transparent px-2.5 py-2 text-left outline-none [transition:background-color_var(--dur-hover)_var(--ease-out),border-color_var(--dur-hover)_var(--ease-out),box-shadow_var(--dur-hover)_var(--ease-out),scale_var(--dur-press)_var(--ease-out)] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.985] motion-reduce:active:scale-100 pointer-coarse:min-h-11",
          selected && "border-border bg-muted shadow-[var(--shadow-1)] hover:bg-muted",
        )}
        data-thread-item=""
        onClick={onSelect}
        onKeyDown={onArrow}
        ref={item}
        title={thread.name}
        type="button"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {main && (
            <PinIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span
            className={cn(
              "truncate text-sm",
              selected ? "font-semibold text-foreground" : "font-medium text-foreground/90",
            )}
            data-thread-name=""
          >
            {thread.name}
          </span>
        </span>
        <span className="whitespace-nowrap text-muted-foreground text-xs tabular-nums">
          {running ? <RunningMark /> : rowTime(thread, now)}
        </span>
      </button>
    </li>
  );
}

const ListSkeleton = () => (
  <ul aria-hidden="true" className="grid gap-1 px-1" data-slot="thread-list-skeleton">
    {[64, 48, 56].map((width) => (
      <li className="flex items-center justify-between px-2.5 py-2.5" key={width}>
        <Skeleton className="h-3.5" style={{ width: `${width}%` }} />
        <Skeleton className="h-3 w-8" />
      </li>
    ))}
  </ul>
);

/**
 * The list beside the chat (1024 px and up): New thread, Main, the topic threads and the
 * Archived group. Up and Down move between rows; Enter or a click opens one.
 */
export function CoordinatorThreadList({
  state,
  selected,
  renaming,
  onSelect,
  onCreate,
  onRename,
  onRenameDone,
  onRenameKeyDone,
  listRef,
}: {
  onRenameKeyDone?: (() => void) | undefined;
  state: ThreadsState;
  selected: string | undefined;
  renaming: boolean;
  onSelect: (id: string | undefined) => void;
  onCreate: () => void;
  onRename: (id: string, name: string) => void;
  onRenameDone: () => void;
  listRef?: React.Ref<HTMLElement>;
}) {
  const { groups, status, running } = state;
  const selectedArchived = groups.archived.some((t) => t.id === selected);
  const [archivedOpen, setArchivedOpen] = useState(selectedArchived);
  const archivedSelection = selectedArchived ? selected : undefined;
  const [revealed, setRevealed] = useState(archivedSelection);
  if (archivedSelection !== revealed) {
    setRevealed(archivedSelection);
    if (archivedSelection !== undefined) setArchivedOpen(true);
  }
  const archivedShown = archivedOpen || (selectedArchived && renaming);
  const now = useNow();
  const archivedId = useId();
  // New activity re-sorts the topic threads; the row under the pointer or focus holds still.
  // An archived row never pins: it leaves the active group at once (MET-1029).
  const activeGroups = useMemo(() => [{ id: "active", rows: groups.active }], [groups.active]);
  const archivedIds = useMemo(() => new Set(groups.archived.map((t) => t.id)), [groups.archived]);
  const free = useCallback((id: string) => archivedIds.has(id), [archivedIds]);
  const { shown, rowProps } = usePin(activeGroups, (thread: CoordinatorThread) => thread.id, {
    free,
  });
  const active = shown?.[0]?.rows ?? groups.active;
  const isMain = (thread: CoordinatorThread) => thread.id === groups.main?.id;
  const isSelected = (thread: CoordinatorThread) =>
    isMain(thread) ? selected === undefined : thread.id === selected;
  const isRunning = (thread: CoordinatorThread) =>
    running !== undefined && (isMain(thread) ? running.id === undefined : running.id === thread.id);

  /** Up and Down move the focus between the rows the list shows; Home and End jump. */
  const onArrow = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const nav = event.currentTarget.closest("[data-slot=thread-list]");
    // Only the rows on screen: a row inside the closed, inert Archived group is skipped.
    const rows = [...(nav?.querySelectorAll<HTMLButtonElement>("[data-thread-item]") ?? [])].filter(
      (row) => row.closest("[inert]") === null,
    );
    const at = rows.indexOf(event.currentTarget);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
    event.preventDefault();
    rows[next]?.focus();
  };

  const row = (thread: CoordinatorThread) => (
    <ThreadRow
      key={thread.id}
      main={isMain(thread)}
      now={now}
      onArrow={onArrow}
      onKeyDone={onRenameKeyDone}
      onRename={(name) => onRename(thread.id, name)}
      onRenameDone={onRenameDone}
      onSelect={() => onSelect(isMain(thread) ? undefined : thread.id)}
      renaming={renaming && isSelected(thread) && !isMain(thread)}
      running={isRunning(thread)}
      selected={isSelected(thread)}
      pinProps={isMain(thread) ? undefined : rowProps(thread.id)}
      thread={thread}
    />
  );

  return (
    <nav
      aria-busy={status.kind === "loading" ? true : undefined}
      aria-label="Coordinator threads"
      className="flex min-h-0 w-60 shrink-0 flex-col gap-3 border-r py-4 pr-3 pl-4"
      data-slot="thread-list"
      ref={listRef}
    >
      <div className="flex items-center justify-between gap-2 pl-1">
        <h2 className="studio-station text-muted-foreground">Threads</h2>
        <Button
          aria-keyshortcuts={`Shift+${THREAD_KEYS.new}`}
          aria-label="New thread"
          data-thread-new=""
          disabled={state.writing}
          onClick={onCreate}
          size="xs"
          title="New thread"
          variant="ghost"
        >
          <PlusIcon aria-hidden="true" />
          New
          <KeyHint keys={[`⇧${THREAD_KEYS.new}`]} />
        </Button>
      </div>
      {state.error !== undefined && (
        <p className="flex items-start gap-2 px-1 text-xs" role="alert">
          <span
            aria-hidden="true"
            className="mt-[calc((1lh-0.5rem)/2)] inline-block size-2 shrink-0 rounded-full bg-error"
          />
          <span>{state.error}</span>
        </p>
      )}
      <div className="-mr-2 grid min-h-0 content-start gap-3 overflow-y-auto pr-2">
        {status.kind === "loading" && <ListSkeleton />}
        {status.kind === "error" && (
          <div className="grid gap-2 px-1" role="alert">
            <p className="flex items-start gap-2 text-xs">
              <span
                aria-hidden="true"
                className="mt-[calc((1lh-0.5rem)/2)] inline-block size-2 shrink-0 rounded-full bg-error"
              />
              <span>Could not load the threads. {status.error}</span>
            </p>
            <Button
              className="justify-self-start"
              onClick={() => void state.reload()}
              size="xs"
              variant="outline"
            >
              <RotateCwIcon aria-hidden="true" />
              Retry
            </Button>
          </div>
        )}
        {status.kind === "ready" && (
          <>
            <ul className="grid gap-0.5" data-thread-group="active">
              {groups.main !== undefined && row(groups.main)}
              {active.map(row)}
            </ul>
            {groups.active.length === 0 && (
              <p className="px-2.5 text-muted-foreground text-xs leading-relaxed">
                No topic threads yet. A new thread keeps one subject out of Main.
              </p>
            )}
            {groups.archived.length > 0 && (
              <div className="grid gap-0.5">
                <button
                  aria-controls={archivedShown ? archivedId : undefined}
                  aria-expanded={archivedShown}
                  className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-muted-foreground text-xs outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
                  data-archived-toggle=""
                  onClick={() => setArchivedOpen((open) => !open)}
                  type="button"
                >
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 transition-transform duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
                      !archivedShown && "-rotate-90",
                    )}
                  />
                  Archived
                  <span className="ml-auto tabular-nums">{groups.archived.length}</span>
                </button>
                {/* The body opens with the chevron (motion.md, Card expand); closed, it is inert. */}
                <Expand open={archivedShown}>
                  <ul className="grid gap-0.5 pt-0.5" data-thread-group="archived" id={archivedId}>
                    {groups.archived.map(row)}
                  </ul>
                </Expand>
              </div>
            )}
          </>
        )}
      </div>
    </nav>
  );
}

/** A clock for the row times: one tick a minute is enough for "12m ago". */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

// --- the folded menu (under 1024 px) --------------------------------------------------

/**
 * The thread list folded into the chat header: the trigger names the open thread, and the
 * menu lists Main, the topic threads and the archived ones, then New, Rename and Archive.
 * A rename edits the name in place of the trigger.
 */
export function CoordinatorThreadMenu({
  state,
  selected,
  current,
  renaming,
  open,
  onOpenChange,
  onSelect,
  onCreate,
  onStartRename,
  onRename,
  onRenameDone,
  onRenameKeyDone,
  onToggleArchive,
}: {
  onRenameKeyDone?: (() => void) | undefined;
  state: ThreadsState;
  selected: string | undefined;
  current: CoordinatorThread | undefined;
  renaming: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string | undefined) => void;
  onCreate: () => void;
  onStartRename: () => void;
  onRename: (id: string, name: string) => void;
  onRenameDone: () => void;
  onToggleArchive: () => void;
}) {
  const name = current?.name ?? MAIN_THREAD_NAME;
  const isMain = selected === undefined;
  if (renaming && current !== undefined && !isMain) {
    return (
      <ThreadRenameField
        className="w-full max-w-60"
        name={current.name}
        onCancel={onRenameDone}
        onKeyDone={onRenameKeyDone}
        onSave={(next) => onRename(current.id, next)}
      />
    );
  }
  const { main, active, archived } = state.groups;
  const item = (thread: CoordinatorThread): ReactNode => {
    const id = thread.id === main?.id ? undefined : thread.id;
    return (
      <DropdownMenuItem
        aria-current={id === selected ? "page" : undefined}
        key={thread.id}
        onClick={() => onSelect(id)}
      >
        {id === selected ? <CheckIcon aria-hidden="true" /> : <span className="size-3.5" />}
        <span className="min-w-0 flex-1 truncate">{thread.name}</span>
      </DropdownMenuItem>
    );
  };
  return (
    <DropdownMenu onOpenChange={onOpenChange} open={open}>
      <DropdownMenuTrigger
        render={
          <Button
            aria-keyshortcuts={`Shift+${THREAD_KEYS.switch}`}
            aria-label={`Thread: ${name}. Switch thread`}
            className="min-w-0 max-w-full justify-start"
            data-slot="thread-menu"
            size="sm"
            variant="outline"
          />
        }
      >
        <MessagesSquareIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-left">{name}</span>
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 motion-reduce:transition-none">
        <DropdownMenuLabel>Threads</DropdownMenuLabel>
        {state.status.kind === "loading" && (
          <DropdownMenuItem disabled>Loading the threads</DropdownMenuItem>
        )}
        {state.status.kind === "error" && (
          <DropdownMenuItem closeOnClick={false} onClick={() => void state.reload()}>
            <RotateCwIcon aria-hidden="true" />
            Could not load the threads. Retry
          </DropdownMenuItem>
        )}
        {state.status.kind === "ready" && (
          <>
            {main !== undefined && item(main)}
            {active.map(item)}
            {active.length === 0 && (
              <DropdownMenuItem disabled>No topic threads yet</DropdownMenuItem>
            )}
            {archived.length > 0 && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <ArchiveIcon aria-hidden="true" />
                  <span className="flex-1">Archived</span>
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {archived.length}
                  </span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-52 motion-reduce:transition-none">
                  {archived.map(item)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={state.writing} onClick={onCreate}>
          <PlusIcon aria-hidden="true" />
          New thread
          <DropdownMenuShortcut>⇧{THREAD_KEYS.new}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={isMain || state.writing} onClick={onStartRename}>
          <PencilIcon aria-hidden="true" />
          Rename thread
          <DropdownMenuShortcut>⇧{THREAD_KEYS.rename}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={isMain || state.writing} onClick={onToggleArchive}>
          {!isArchived(current) ? (
            <ArchiveIcon aria-hidden="true" />
          ) : (
            <ArchiveRestoreIcon aria-hidden="true" />
          )}
          {!isArchived(current) ? "Archive thread" : "Unarchive thread"}
          <DropdownMenuShortcut>⇧{THREAD_KEYS.archive}</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
