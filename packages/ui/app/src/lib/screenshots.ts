// The pure parts of `pnpm screenshots` (MET-303): the view list, the PNG names and folders,
// and what a missing browser means. The runner that drives the real browser is
// packages/ui/scripts/screenshots.ts. Node-only readers import this module, so it stays
// free of React and of the routes table's icons and components — and of @harnessd/daemon,
// whose dist output does not exist until the runner's build (review R1). The daemon's
// BROWSER_FIX (packages/daemon/src/coordinator/qa-app.ts) is the same line; each side's
// test asserts its copy, so a drift shows in review.
import { VIEWS } from "./views.ts";

/** The fix named when no browser is found, the same line QA names (MET-179). */
const BROWSER_FIX =
  "install Google Chrome, or a Playwright Chromium with `pnpm exec playwright install chromium`";

/** The main views, in routes order: one PNG per theme for each — at the desktop size,
 *  and again at 390x844 for the icon rail (D-075). */
export const SCREENSHOT_VIEWS: readonly string[] = VIEWS.map((v) => v.id);

/**
 * The extra captures: the board with one card's detail pane open (MET-311) — the
 * description as markdown, the Done-when list, the parts and the actions — and the board
 * with the coordinator chat open in the detail pane (MET-313). One PNG per theme, named
 * like a view (`board-detail-<theme>.png`). The question-card captures (MET-315) are
 * full views: the Coordinator chat with the open and the answered card, and the Team
 * page with the 'waiting on you' state on the coordinator's card.
 */
export const DETAIL_VIEWS: readonly string[] = [
  "board-detail",
  "board-coordinator-panel",
  "coordinator-questions",
  "team-waiting",
  "coordinator-activity-live",
  "coordinator-activity-done",
];

/**
 * The activity captures (MET-380, D-083) also run at 390x844. The live one sends a message
 * that says "activity", so the demo paces a turn holding every row type and keeps it running;
 * the finished one opens the seeded turn. Both open every step with Ctrl+O before the shot,
 * and the live one ends with Esc, so the run exercises the keys.
 */
export const ACTIVITY_VIEWS: readonly string[] = [
  "coordinator-activity-live",
  "coordinator-activity-done",
];

export const SCREENSHOT_THEMES = ["light", "dark"] as const;
export type ScreenshotTheme = (typeof SCREENSHOT_THEMES)[number];

/** The folders that get the whole set, from the repo root. */
export const SCREENSHOT_FOLDERS: readonly string[] = ["assets/readme", "docs/screenshots/app"];

/** How long one capture may wait for its view to settle before the runner gives up. */
export const SETTLE_TIMEOUT_MS = 15_000;

/** The phone pass (D-075): 390x844, the width the prototype's own mobile screens use. */
export const MOBILE_WIDTH = 390;
export const MOBILE_HEIGHT = 844;

/** The demo's local doc (MET-1045): the wide Docs shot opens it, so the 'local' chip shows. */
const DOCS_LOCAL_DOC = "/docs/harnessd/docs/research/docs-view.md";

/** The phone-only Docs capture of the reader pane with its back control (MET-1045). */
export const DOCS_READER_VIEW = "docs-reader";

/** The hash path a capture opens: the view's own path, or the local doc for the Docs reader. */
export function captureHash(view: string, path: string, mobile: boolean): string {
  if (view === DOCS_READER_VIEW || (view === "docs" && !mobile)) return DOCS_LOCAL_DOC;
  return path;
}

/**
 * What a capture waits for before its shot (review R1): the main pane must show no busy
 * marker and no Skeleton placeholder, and a view that renders cards must have one. Settings
 * fetches its harness cards separately from the loop read, so the stream's Fresh fact says
 * nothing about them — a shot taken on the stream alone shows the card placeholders.
 */
export function viewReady(view: string): {
  /** Selectors that must match nothing in the main pane. */
  none: readonly string[];
  /** A selector that must match at least one element in the main pane, or undefined. */
  atLeastOne: string | undefined;
} {
  // Team and the chat wait for every model list (MET-344): each Claude Code, Codex and
  // OpenCode menu is on, so no capture shows a picker still loading.
  return {
    none: ['main [aria-busy="true"]', 'main [data-slot="skeleton"]'],
    atLeastOne:
      view === "settings"
        ? 'main [data-slot="card"]:has([data-slot="badge"])'
        : view === "team"
          ? 'main:has(button[aria-label="Model of backend"]:enabled):has(button[aria-label="Model of qa"]:enabled) button[aria-label="Model of frontend"]:enabled'
          : view === "coordinator"
            ? 'main:has([data-slot="coordinator-thread-list"]) button[aria-label="Effort of coordinator"]:enabled'
            : view === "workflow"
              ? "main [data-stage-row] ~ [data-stage-row]"
              : view === "docs"
                ? 'main [data-slot="docs-tree"] [role="treeitem"]'
                : view === DOCS_READER_VIEW
                  ? 'main [data-slot="docs-reader"] .md-doc'
                  : undefined,
  };
}

/** `<view>-<light|dark>.png`, or `…-mobile.png` for the 390x844 pass — the names the
 *  README's and docs' picture elements keep. */
export function screenshotName(view: string, theme: ScreenshotTheme, mobile = false): string {
  return `${view}-${theme}${mobile ? "-mobile" : ""}.png`;
}

/** Repo-relative output paths for one capture. */
export function screenshotPaths(view: string, theme: ScreenshotTheme, mobile = false): string[] {
  return SCREENSHOT_FOLDERS.map((folder) => `${folder}/${screenshotName(view, theme, mobile)}`);
}

export function browserLookup(executable: string | undefined) {
  return executable
    ? { ok: true as const, executable }
    : { ok: false as const, exitCode: 1, message: `no browser found; ${BROWSER_FIX}` };
}

/**
 * What each extra capture waits for in the aside, beyond `viewReady`'s main-pane waits
 * (MET-313): the board detail waits for the issue's Done-when list; the coordinator panel
 * waits for the seeded thread's cards; the question-card captures wait for their cards
 * (MET-315).
 */
export function detailReady(view: string): string {
  if (view === "board-coordinator-panel") {
    return 'aside [data-slot="coordinator-thread-list"] [data-slot="coordinator-thinking"]';
  }
  if (view === "coordinator-questions") {
    return 'main [data-slot="coordinator-thread-list"] [data-question-card]';
  }
  if (view === "coordinator-activity-live") {
    // The status line shows the last running call's label, so every earlier step is in.
    // MET-1068: the row says what the command does ("Ran the tests"), not the raw command.
    return 'main [data-slot="coordinator-thinking"][data-running] [data-slot="activity-headline"]:has-text("Ran the tests")';
  }
  if (view === "coordinator-activity-done") {
    return 'main [data-slot="coordinator-thinking"]:not([data-running]) [data-slot="activity-plan"]';
  }
  if (view === "team-waiting") {
    return 'main [data-agent-card] [data-slot="coordinator-waiting-link"]';
  }
  return 'aside [data-slot="issue-detail"] [data-slot="done-when"]';
}

/**
 * The second demo pass (MET-1067): the demo runs with `--states --projects 4`, so the
 * Studio has a Project to gather (All projects, the 'a' toggle) and each view state has its
 * own Project. These run at 1280x800 and 390x844 in both themes, into the main folders.
 */
export const PROJECTS_CAPTURES: readonly string[] = ["studio-all", "board-detail"];

/** The view states each finish-pass view designs (MET-1067), one demo Project each. */
export const VIEW_STATES = [
  "loading",
  "empty",
  "error",
  "needs-you",
  "blocked",
  "limited",
] as const;
export type ViewState = (typeof VIEW_STATES)[number];

/** The folder of the state shots: beside the view shots, out of the README set. */
export const STATE_FOLDER = "docs/screenshots/app/states";

export interface StateCapture {
  /** `<view>-<state>`, the PNG's stem. */
  name: string;
  /** The hash path: the state Project's view, so the shot opens from one URL. */
  hash: string;
  /** The board card to click open, for a detail-pane shot. */
  open?: string;
  /** The board card the shot shows: on a phone its column's tab is picked first (D-104). */
  show?: string;
  /** What the page must show before the shot: the state's own shape. */
  ready: string;
}

const STUDIO_READY: Record<ViewState, string> = {
  loading: 'main [data-slot="studio"] [data-slot="skeleton"]',
  empty: 'main [data-slot="studio-ready"] [data-slot="state-note"]',
  error: 'main [data-slot="studio-fault"]',
  "needs-you": 'main [data-slot="studio-need-you"]',
  blocked: 'main [data-slot="studio-need-you"]',
  limited: 'main [data-slot="studio-flight"]',
};

const BOARD_READY: Record<ViewState, string> = {
  loading: 'main [data-slot="skeleton"]',
  empty: 'main [data-slot="board-col-empty"]',
  error: 'main [role="alert"]',
  "needs-you": 'main [data-opener="STA-1"]',
  blocked: 'main [data-opener="STA-1"]',
  limited: 'main [data-opener="STA-1"] [data-slot="card-time"]',
};

/**
 * The Team states (MET-1068): the read's skeleton, the no-teammates note and the read
 * fault, then the card of the teammate each state Project puts in that state. Needs you is
 * backend (it stopped for input on STA-1), blocked is reviewer, limited is qa (every
 * harness is held).
 */
const TEAM_READY: Record<ViewState, string> = {
  loading: 'main [data-slot="skeleton"]',
  empty: 'main [data-slot="team-empty"]',
  error: 'main [data-slot="read-fault"]',
  "needs-you": 'main [data-agent-name="backend"] [data-slot="agent-state"][data-state="needs_you"]',
  blocked: 'main [data-agent-name="reviewer"] [data-slot="agent-state"][data-state="blocked"]',
  limited: 'main [data-agent-name="qa"] [data-slot="agent-state"][data-state="limited"]',
};

/**
 * The Coordinator chat states (MET-1068): the thread skeleton, the empty chat and the read
 * fault, then the chat's own card for each state: the open question (needs you), the loop's
 * stop on the blocked issue, and the notice that every harness is held (limited).
 */
const COORDINATOR_READY: Record<ViewState, string> = {
  loading: 'main [data-slot="coordinator-skeleton"]',
  empty: 'main [data-slot="coordinator-empty"]',
  error: 'main [data-slot="coordinator-fault"]',
  "needs-you": "main [data-question-card]",
  blocked: "main [data-notice-card]",
  limited: "main [data-notice-card]",
};

/**
 * The sheet captures (MET-1068), in the projects pass: the member sheet open on backend at
 * both sizes, and the Coordinator's thread sheet open on a phone.
 */
export const SHEET_CAPTURES: readonly string[] = ["team-sheet", "coordinator-sheet"];

/** The board states whose shape is a card, STA-1: a phone picks its column first. */
const CARD_STATES: ReadonlySet<ViewState> = new Set(["needs-you", "blocked", "limited"]);

const DETAIL_READY: Record<Exclude<ViewState, "empty">, string> = {
  loading: 'aside [data-slot="issue-detail"] [data-slot="skeleton"]',
  error: 'aside [data-slot="issue-detail"] [role="alert"]',
  "needs-you": 'aside [data-slot="needs-input-why"]',
  blocked: 'aside [data-slot="blocked-why"]',
  limited: 'aside [data-slot="issue-teammate"][data-state="limited"]',
};

/**
 * Every state shot (MET-1067). The pane has no empty state: an issue always has a body, and
 * an empty description says so in its own section. A loading or failed board has no card
 * to open, so the pane's loading and error shots open STA-1 on the demo's state-pane-loading
 * and state-pane-error Projects, whose board reads and whose issue read hangs or fails.
 */
export const STATE_CAPTURES: StateCapture[] = [
  ...VIEW_STATES.map((state) => ({
    name: `studio-${state}`,
    hash: `/p/state-${state}/studio`,
    ready: STUDIO_READY[state],
  })),
  ...VIEW_STATES.map((state) => ({
    name: `board-${state}`,
    hash: `/p/state-${state}/board`,
    ready: BOARD_READY[state],
    ...(CARD_STATES.has(state) ? { show: "STA-1" } : {}),
  })),
  ...VIEW_STATES.map((state) => ({
    name: `team-${state}`,
    hash: `/p/state-${state}/team`,
    ready: TEAM_READY[state],
  })),
  ...VIEW_STATES.map((state) => ({
    name: `coordinator-${state}`,
    hash: `/p/state-${state}/coordinator`,
    ready: COORDINATOR_READY[state],
  })),
  ...VIEW_STATES.filter((s) => s !== "empty").map((state) => ({
    name: `board-detail-${state}`,
    hash:
      state === "loading" || state === "error"
        ? `/p/state-pane-${state}/board`
        : `/p/state-${state}/board`,
    open: "STA-1",
    ready: DETAIL_READY[state as Exclude<ViewState, "empty">],
  })),
];

/**
 * The Logs and Docs states (MET-1069) in the state pass. The log is global, so a state
 * Project's Logs shows only its own lines: none on state-empty, and the loop's stop or hold
 * line on the others. Logs' loading and error come from the fault pass. Docs has no needs
 * you, blocked or limited state: a doc is a file, not a run (n/a in the state matrix).
 */
const LOGS_READY: Partial<Record<ViewState, string>> = {
  empty: 'main [data-slot="log-empty"] [data-slot="state-note"]',
  "needs-you": 'main [role="log"] li[data-level="warn"]',
  blocked: 'main [role="log"] li[data-level="warn"]',
  limited: 'main [role="log"] li[data-source="loop"]',
};

const DOCS_READY: Partial<Record<ViewState, string>> = {
  loading: 'main [data-slot="docs-tree-skeleton"]',
  empty: 'main [data-slot="docs-tree"] [data-slot="state-note"]',
  error: 'main [data-slot="docs-tree"] [data-slot="read-fault"]',
};

/**
 * The Workflow states (MET-1081): the read's skeleton, the read fault, and version 1 as
 * the empty state: the built-in default, a history of one and undo off. The workflow has
 * no needs you, blocked or limited state: it is Project data, not a run.
 */
const WORKFLOW_READY: Partial<Record<ViewState, string>> = {
  loading: 'main [data-slot="skeleton"]',
  empty: 'main [data-history-entry="1"][data-current]',
  error: 'main [data-slot="read-fault"]',
};

STATE_CAPTURES.push(
  ...VIEW_STATES.flatMap((state) => {
    const ready = WORKFLOW_READY[state];
    return ready === undefined
      ? []
      : [{ name: `workflow-${state}`, hash: `/p/state-${state}/workflow`, ready }];
  }),
  ...VIEW_STATES.flatMap((state) => {
    const ready = LOGS_READY[state];
    return ready === undefined
      ? []
      : [{ name: `logs-${state}`, hash: `/p/state-${state}/logs`, ready }];
  }),
  ...VIEW_STATES.flatMap((state) => {
    const ready = DOCS_READY[state];
    return ready === undefined
      ? []
      : [{ name: `docs-${state}`, hash: `/p/state-${state}/docs`, ready }];
  }),
);

/** A shot on its own demo pass (MET-1069): what to do on the page before it settles. */
export interface PassCapture {
  /** The PNG's stem. */
  name: string;
  /** The hash path it opens. */
  hash: string;
  /** What the page must show before the shot. */
  ready: string;
  /** A button to click first, such as a harness's Sign in. */
  click?: string;
  /** A second button to click once the first one's result shows, such as a dialog's confirm. */
  clickNext?: string;
  /** Opens the Add Project dialog and picks a folder through the daemon's dialog route. */
  addProject?: boolean;
  /** An element to scroll into view before the shot. */
  scroll?: string;
}

/** One extra demo pass (MET-1069): its demo flags, its shots and where they go. */
export interface DemoPass {
  /** The demo flags, such as ["--fault", "error"]. */
  args: readonly string[];
  captures: readonly PassCapture[];
  /** The state folder at device scale 1, or the main app folder at device scale 2. */
  folder: "states" | "app";
}

/**
 * The fault passes (MET-1069): Logs and Settings read global routes (the log, the checks,
 * the harness cards), so their loading and error states come from a demo started with
 * --fault. Each shot opens from one URL on that demo.
 */
export const FAULT_PASSES: readonly DemoPass[] = (["loading", "error"] as const).map((fault) => ({
  args: ["--fault", fault],
  folder: "states",
  captures: [
    {
      name: `logs-${fault}`,
      hash: "/logs",
      ready:
        fault === "loading" ? 'main [data-slot="log-skeleton"]' : 'main [data-slot="read-fault"]',
    },
    {
      name: `settings-${fault}`,
      hash: "/settings/harnesses?scope=global",
      ready:
        fault === "loading" ? 'main [data-slot="skeleton"]' : 'main [data-slot="studio-error"]',
    },
  ],
}));

/**
 * The setup flow (MET-1069, D-026): the first run while the daemon is in setup. The Settings
 * landing with its blocker banner (Settings' blocked state), Codex's sign-in steps after
 * Sign in (needs you), Claude Code's hold (limited), the Connections key fields, the Add
 * Project dialog after its folder dialog, and the Linear adoption proposal.
 */
export const SETUP_PASS: DemoPass = {
  // The last self-update shows in words in the setup banner ("Updated 13:08"), with the
  // commits on hover (owner point 9).
  args: ["--setup", "--projects", "2", "--self-update", "done"],
  folder: "app",
  captures: [
    {
      name: "setup-settings",
      hash: "/p/harnessd/settings/harnesses?scope=global",
      // The banner once the checks answered, beside the loaded harness cards.
      ready:
        'main:has([data-harness="claude-code"]) [data-slot="setup-banner"] [data-slot="self-update"]',
    },
    {
      name: "setup-signin",
      hash: "/p/harnessd/settings/harnesses?scope=global",
      click: 'main [data-harness="codex"] button:has-text("Sign in")',
      ready: '[data-slot="harness-details"][data-harness="codex"] [role="status"]',
      scroll: '[data-slot="harness-details"][data-harness="codex"]',
    },
    {
      name: "setup-limited",
      hash: "/p/harnessd/settings/harnesses?scope=global",
      click: 'main [data-harness="claude-code"] [data-slot="harness-open"]',
      ready: '[data-slot="harness-details"][data-harness="claude-code"] [data-slot="hold"]',
      scroll: '[data-slot="harness-details"][data-harness="claude-code"] [data-slot="hold"]',
    },
    {
      name: "setup-connections",
      hash: "/p/harnessd/settings/connections?scope=global",
      ready: 'main input[placeholder^="lin_api"]',
      scroll: 'main input[placeholder^="lin_api"]',
    },
    {
      name: "setup-add-project",
      hash: "/p/harnessd/studio",
      addProject: true,
      ready: '[data-slot="add-dialog"] [data-slot="add-repo"]',
    },
    {
      name: "setup-linear-proposal",
      // docs-site's mapping waits for the owner's confirmation: the proposal, not an
      // adopted mapping.
      hash: "/p/docs-site/settings/connections",
      ready: 'main [data-slot="linear-mapping"]',
      scroll: 'main [data-slot="linear-mapping"]',
    },
  ],
};

/**
 * The Workflow captures (MET-1081): an open history entry, the undo confirm dialog, and the
 * owner confirm a weakening needs. The demo's undo of version 4 restores version 3, which
 * drops QA, so its answer is weakens_gate.
 */
export const WORKFLOW_PASS: DemoPass = {
  args: [],
  folder: "app",
  captures: [
    {
      name: "workflow-history",
      hash: "/workflow",
      click: 'main [data-history-entry="3"] button[aria-expanded]',
      ready: 'main [data-history-entry="3"] [data-slot="card-expand"][data-state="open"]',
    },
    {
      name: "workflow-undo",
      hash: "/workflow",
      click: 'main [data-slot="workflow-undo"]',
      ready: '[role="dialog"] [data-slot="workflow-undo-stages"]',
    },
    {
      name: "workflow-owner-confirm",
      hash: "/workflow",
      click: 'main [data-slot="workflow-undo"]',
      clickNext: '[role="dialog"] [data-slot="workflow-undo-confirm"]',
      ready: '[role="dialog"] [data-slot="workflow-weakened"]',
    },
  ],
};

/** Repo-relative path of one state shot. */
export function stateScreenshotPath(name: string, theme: ScreenshotTheme, mobile = false): string {
  return `${STATE_FOLDER}/${screenshotName(name, theme, mobile)}`;
}

/** What a state shot waits for: on a phone the pane is a sheet (a dialog), not the aside. */
export function stateReady(capture: StateCapture, mobile: boolean): string {
  return mobile ? capture.ready.replace(/^aside /, '[role="dialog"] ') : capture.ready;
}
