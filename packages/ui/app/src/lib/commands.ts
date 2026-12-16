// The command palette's list: every action in the app, matched by the words typed.

export interface Command {
  id: string;
  title: string;
  /** The heading the command sits under in the palette. */
  group: string;
  /** Other words that find it, such as "stop" for Pause. */
  keywords?: readonly string[];
  /** The key hint shown at the right, for example "G B". */
  shortcut?: string;
  disabled?: boolean;
}

const words = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Every word of the query must start a word of the title or a keyword. A title that starts
 * with the query comes first; otherwise the given order holds.
 */
export function matchCommands<T extends Command>(commands: readonly T[], query: string): T[] {
  const q = words(query);
  if (q.length === 0) return [...commands];
  const scored: Array<[T, number, number]> = [];
  commands.forEach((c, i) => {
    const hay = [...words(c.title), ...(c.keywords ?? []).flatMap(words)];
    if (!q.every((w) => hay.some((h) => h.startsWith(w)))) return;
    const lead = c.title.toLowerCase().startsWith(q.join(" ")) ? 0 : 1;
    scored.push([c, lead, i]);
  });
  return scored.sort((a, b) => a[1] - b[1] || a[2] - b[2]).map(([c]) => c);
}

/** The index of the next command that is not disabled, in direction `step`; -1 if none. */
export function nextEnabled(commands: readonly Command[], from: number, step: 1 | -1): number {
  const n = commands.length;
  for (let i = 1; i <= n; i++) {
    const at = (((from + step * i) % n) + n) % n;
    if (!commands[at]?.disabled) return at;
  }
  return -1;
}

/**
 * The palette command that opens the coordinator chat in the Board's detail pane
 * (MET-313). The shell's command list carries the `run`; the metadata lives here so the
 * palette's own matcher is testable without the shell.
 */
export const OPEN_COORDINATOR_PANEL: Command = {
  id: "open-coordinator-panel",
  title: "Open coordinator panel",
  group: "Board",
  keywords: ["coordinator", "chat", "panel", "board"],
};

/** A command a view adds to the palette while it is shown, with its action (MET-326). */
export interface ViewCommand extends Command {
  run: () => void;
}

/** One Need you row's actions, as the Studio lists them (MET-326, call 11). */
export interface NeedYouCommandRow {
  issueKey: string;
  actions: ReadonlyArray<{ id: string; label: string; key: "R" | "O"; run: () => void }>;
}

/**
 * The Studio's Need you actions in the palette: one command per row action, such as
 * "Answer MET-16". Row 1 shows its key (R, O), row 2 the Shift key; later rows have none.
 */
export function needYouCommands(rows: readonly NeedYouCommandRow[]): ViewCommand[] {
  return rows.flatMap((row, index) =>
    row.actions.map(
      (action): ViewCommand => ({
        id: `need-you-${action.id}-${row.issueKey}`,
        title:
          action.id === "open-linear"
            ? `Open ${row.issueKey} in Linear`
            : action.id === "open-issue"
              ? `Open ${row.issueKey}`
              : action.id === "open-pr"
                ? `Open the PR of ${row.issueKey}`
                : `${action.label} ${row.issueKey}`,
        group: "Need you",
        keywords: ["needs you", "blocked", "needs input", row.issueKey.toLowerCase()],
        ...(index === 0
          ? { shortcut: action.key }
          : index === 1
            ? { shortcut: `Shift ${action.key}` }
            : {}),
        run: action.run,
      }),
    ),
  );
}

/**
 * The Board's rail toggles in the palette (MET-328): "Toggle Backlog" and "Toggle Done",
 * each carrying its own key hint, `[` and `]`, as the rails themselves do. The Board view
 * registers them while it is shown, so they never act on another view.
 */
export function railCommands(toggleBacklog: () => void, toggleDone: () => void): ViewCommand[] {
  return [
    {
      id: "toggle-backlog",
      title: "Toggle Backlog",
      group: "Board",
      keywords: ["backlog", "rail", "expand", "collapse", "left"],
      shortcut: "[",
      run: toggleBacklog,
    },
    {
      id: "toggle-done",
      title: "Toggle Done",
      group: "Board",
      keywords: ["done", "rail", "expand", "collapse", "right"],
      shortcut: "]",
      run: toggleDone,
    },
  ];
}

/**
 * The chat's expand-all command (MET-380): the title follows the state, so the palette
 * says what the key does next. The chat registers it with its `run` while it is shown.
 */
export function expandAllCommand(expanded: boolean, run: () => void): ViewCommand {
  return {
    id: "toggle-all-steps",
    title: expanded ? "Fold all steps" : "Expand all steps",
    group: "Coordinator",
    keywords: [
      "chat",
      "coordinator",
      "reasoning",
      "tools",
      "fold",
      "expand",
      "collapse",
      "activity",
    ],
    shortcut: "Ctrl O",
    run,
  };
}

/** One harness a hold is on, for the palette's End hold command (MET-400). */
export interface HeldHarness {
  id: string;
  name: string;
}

/** What is busy on the Harnesses page, so the palette's own commands show it (review R1). */
export interface HarnessCommandState {
  /** True while a recheck or its page reload runs: Recheck all is disabled. */
  recheckBusy?: boolean | undefined;
  /** The harness ids whose hold/end call runs: their End hold command is disabled. */
  ending?: readonly string[] | undefined;
}

/**
 * The Settings → Harnesses actions in the palette (MET-400, D-029): one "End hold on
 * <name>" per held harness — the caller passes only the held ones, so a command exists
 * just while it applies — and "Recheck all harnesses". No new single-letter global key,
 * so no key clashes with the routes table's go keys. A command that cannot act right now
 * is disabled, not hidden: the state the words name is still true.
 */
export function harnessCommands(
  held: readonly HeldHarness[],
  endHold: (id: string) => void,
  recheckAll: () => void,
  busy: HarnessCommandState = {},
): ViewCommand[] {
  const ending = new Set(busy.ending ?? []);
  return [
    ...held.map(
      (h): ViewCommand => ({
        id: `end-hold-${h.id}`,
        title: `End hold on ${h.name}`,
        group: "Harnesses",
        keywords: ["harness", "hold", "resume", "run again", h.id],
        disabled: ending.has(h.id),
        run: () => endHold(h.id),
      }),
    ),
    {
      id: "recheck-all-harnesses",
      title: "Recheck all harnesses",
      group: "Harnesses",
      keywords: ["harnesses", "recheck", "checks", "refresh", "all"],
      disabled: busy.recheckBusy === true,
      run: recheckAll,
    },
  ];
}

/** The second key of "G then P", which opens the Project switcher (MET-410). */
export const SWITCHER_GO_KEY = "p";

/**
 * The palette's Project commands (MET-410): "Switch to <name>" for each Project, in the
 * order given, then "Add Project". The selected Project's switch is disabled.
 */
export function projectCommands(
  projects: readonly { name: string }[],
  selected: string | undefined,
  switchTo: (name: string) => void,
  addProject: () => void,
): ViewCommand[] {
  return [
    ...projects.map(
      ({ name }): ViewCommand => ({
        id: `project-${name}`,
        title: `Switch to ${name}`,
        group: "Projects",
        keywords: ["project", "switch", "open"],
        disabled: name === selected,
        run: () => switchTo(name),
      }),
    ),
    {
      id: "add-project",
      title: "Add Project",
      group: "Projects",
      keywords: ["new", "create", "project", "repo"],
      run: addProject,
    },
  ];
}

/** The keys of the thread commands (MET-1029): Shift and a letter, only on the Coordinator view. */
export const THREAD_KEYS = {
  new: "N",
  switch: "S",
  rename: "R",
  archive: "A",
  /** Folds the thread list to its slim rail, and opens it again (MET-1068). */
  fold: "L",
} as const;

/** What the thread commands act on: the selected thread and the others to switch to. */
export interface ThreadCommandState {
  /** The selected thread's name; Main when it is Main. */
  selectedName: string;
  /** True when Main is selected: rename and archive are off. */
  isMain: boolean;
  /** True when the selected thread is archived: the archive command reads Unarchive. */
  archived: boolean;
  /** True while a list write runs: every write command is off. */
  busy?: boolean;
  /** The threads to switch to, in list order, the selected one included. */
  threads: ReadonlyArray<{ id: string | undefined; name: string; selected: boolean }>;
}

export interface ThreadCommandActions {
  create: () => void;
  focusList: () => void;
  rename: () => void;
  toggleArchive: () => void;
  switchTo: (id: string | undefined) => void;
  /** Folds or opens the thread list (MET-1068); absent where the list is a sheet. */
  toggleFold?: () => void;
}

/**
 * The Coordinator view's thread commands (MET-1029): New thread, Switch thread, Rename
 * thread, Archive (or Unarchive) thread, each with its Shift key, then one "Switch to
 * <name>" per thread. Main cannot be renamed or archived, so those are disabled on Main.
 */
export function threadCommands(
  state: ThreadCommandState,
  run: ThreadCommandActions,
): ViewCommand[] {
  const busy = state.busy === true;
  return [
    {
      id: "thread-new",
      title: "New thread",
      group: "Coordinator",
      keywords: ["thread", "topic", "chat", "create", "coordinator"],
      shortcut: `Shift ${THREAD_KEYS.new}`,
      disabled: busy,
      run: run.create,
    },
    {
      id: "thread-switch",
      title: "Switch thread",
      group: "Coordinator",
      keywords: ["thread", "topic", "chat", "open", "list"],
      shortcut: `Shift ${THREAD_KEYS.switch}`,
      run: run.focusList,
    },
    ...(run.toggleFold === undefined
      ? []
      : [
          {
            id: "thread-fold",
            title: "Fold or open the thread list",
            group: "Coordinator",
            keywords: ["thread", "list", "fold", "collapse", "rail", "sidebar"],
            shortcut: `Shift ${THREAD_KEYS.fold}`,
            run: run.toggleFold,
          } satisfies ViewCommand,
        ]),
    {
      id: "thread-rename",
      title: `Rename thread${state.isMain ? "" : ` ${state.selectedName}`}`,
      group: "Coordinator",
      keywords: ["thread", "name", "rename", "edit"],
      shortcut: `Shift ${THREAD_KEYS.rename}`,
      disabled: busy || state.isMain,
      run: run.rename,
    },
    {
      id: "thread-archive",
      title: state.archived
        ? `Unarchive thread ${state.selectedName}`
        : `Archive thread${state.isMain ? "" : ` ${state.selectedName}`}`,
      group: "Coordinator",
      keywords: ["thread", "archive", "unarchive", "hide", "restore"],
      shortcut: `Shift ${THREAD_KEYS.archive}`,
      disabled: busy || state.isMain,
      run: run.toggleArchive,
    },
    ...state.threads.map(
      (thread): ViewCommand => ({
        id: `thread-open-${thread.id ?? "main"}`,
        title: `Switch to thread ${thread.name}`,
        group: "Coordinator",
        keywords: ["thread", "switch", "open", "chat"],
        disabled: thread.selected,
        run: () => run.switchTo(thread.id),
      }),
    ),
  ];
}

/**
 * The Workflow view's undo in the palette (MET-1081): the same dialog as the Undo button and
 * the U key. Off at version 1, where there is nothing to undo.
 */
export function undoWorkflowCommand(run: () => void, disabled: boolean): ViewCommand {
  return {
    id: "undo-workflow",
    title: "Undo workflow change",
    group: "Workflow",
    keywords: ["workflow", "undo", "revert", "version", "stages"],
    shortcut: "U",
    disabled,
    run,
  };
}
