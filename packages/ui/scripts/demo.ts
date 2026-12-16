// Serves the built UI with synthetic data, so the UI can be checked without Linear or a
// harness. The data is made up. Usage, after `pnpm build`:
//   node scripts/demo.ts [--port 4848] [--empty] [--broken] [--slow] [--setup] [--static]
//   [--limited] [--self-update pending|done|failed|blocked] [--projects 1|2]
// --setup makes the harness checks fail, as on a fresh machine.
// --self-update <pending|done|failed|blocked> adds the last self-update to GET /api/loop (MET-67).
// --limited holds Claude Code until an hour from now and Codex on a backoff (MET-70).
// The demo's Linear gate is closed for 25 minutes (MET-424), so the rail and the Linear card
// in Settings, Connections show "Linear limited until HH:MM". --empty leaves it out.
// --busy makes one Ready issue report as running, so a move of it answers 409 busy and the
// board shows the rollback toast (MET-311). The three In Progress issues always answer busy.
// With --busy, Propose again on Settings, Connections answers 409 busy too (MET-461).
// --projects <1|2> serves GET /api/projects and the Project routes under
// /api/projects/<name>/ (MET-410). With 2, the old Project routes answer 409
// project_required as the daemon's do, and the second Project, docs-site, is in setup with
// its own stream, an empty board and one blocker. With 1, the old routes answer too.
// With --projects 2 or more, docs-site's coordinator chat holds a generated long thread
// (MET-1025): about 2,500 items, 563 tool calls with large results (about 3.3 MB), 77
// turns and 6 compactions. POST /api/demo/long-stream plays a scripted reply into it, a
// stream of coordinator.delta events over about 12 s, so a Performance trace can record
// it. --long-stream plays it 3 s after the start and then every 30 s.
// The chat follows D-107 (MET-1055): a message sent while its thread's turn runs is steered
// into it, and a message for another thread is queued and starts when the turn ends.
// --states adds one Project per view state (MET-1067): state-loading, state-empty,
// state-error, state-needs-you, state-blocked and state-limited. Each state shot opens from
// one URL, such as #/p/state-empty/board; the open pane of an issue is STA-1 on the Board.
// state-pane-loading and state-pane-error read their board, but their issue read hangs or
// fails, so the detail pane's own loading and error states can be opened.
// With --states, every log line names its Project, so a state Project's Logs shows only its
// own lines (MET-1069): none on state-empty, and the stop or hold line on the others.
// --fault <loading|error> makes the global reads hang or fail (MET-1069): the log, the
// checks and the harness cards. Logs and Settings read them, not a Project route, so their
// loading and error shots open from one URL on a demo started with this flag.
// --static serves no live event stream. The page's client retries with backoff, with waits
// that grow from 1 s to a jittered 30 s at most, and a page scanner such as
// `impeccable detect <url>` sees a page that loads its data once and shows the stream as
// reconnecting.

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HoldProbe } from "@harnessd/daemon";
import {
  agentsView,
  type Check,
  createBoardSource,
  createBoardWriter,
  createEventBus,
  createLimitReader,
  createLogBuffer,
  createSecretStore,
  createUiApi,
  docsReader,
  docsRoots,
  docsRoutes,
  HttpError,
  isDefaultThreadName,
  isProjectName,
  issueRoutes,
  JsonResult,
  type LinearClient,
  LinearError,
  type LoopSnapshot,
  mergeLayers,
  type PauseControl,
  type PauseState,
  parseHistoryQuery,
  type Route,
  secretRoutes,
  selectHistory,
  setupRoutes,
  startDaemon,
  staticRoutes,
  statusRoutes,
  threadTitleFrom,
} from "@harnessd/daemon";
import type {
  AgentsSnapshot,
  BoardIssue,
  BoardSnapshot,
  CoordinatorItem,
  CoordinatorMessageAccepted,
  CoordinatorStateView,
  CoordinatorThread,
  CoordinatorToolItem,
  HarnessLimit,
  HoldEndAnswer,
  IssueDetail,
  LoopView,
  ProjectSummary,
  SetupHarnessId,
  StudioLane,
  StudioSnapshot,
} from "@harnessd/shared";
import {
  changedStages,
  DEFAULT_WORKFLOW,
  SETUP_HARNESSES,
  type WorkflowStage,
  weakenedStages,
} from "@harnessd/shared";
import { isProjectRoute } from "../app/src/lib/projects.ts";
import { admitDemoMessage } from "./demo-chat.ts";

const UI_DIR = fileURLToPath(new URL("../dist/app/", import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const port = Number(args[args.indexOf("--port") + 1]) || 4848;
const empty = flag("empty");
const broken = flag("broken");
const slow = flag("slow");
const setup = flag("setup");
const limited = flag("limited");
const staticMode = flag("static");
/** --states (MET-1067); read here too, because the log lines below name their Project. */
const statesMode = flag("states");
const faultArg = args.includes("--fault") ? args[args.indexOf("--fault") + 1] : undefined;
if (faultArg !== undefined && faultArg !== "loading" && faultArg !== "error") {
  throw new Error(`--fault takes loading or error, not ${faultArg}`);
}
const fault: "loading" | "error" | undefined = faultArg;

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ahead = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const busy = flag("busy");

/**
 * The fake Linear the demo's write path writes to (MET-311): an in-memory store the real
 * issueRoutes(createBoardWriter(...)) goes through, so the demo follows the D-073
 * contract. A write mutates the store, and the board's next read shows it.
 */
interface DemoRecord {
  id: string;
  key: string;
  title: string;
  description: string;
  priority: number;
  state: string;
  labels: string[];
  size: "S" | "M" | "L" | undefined;
  /** Linear's manual position; a lower value sits higher in the column (D-073). */
  sortOrder: number | undefined;
  /** The parent's issue id, when this is a sub-issue. */
  parent: string | undefined;
  blockedBy: string[];
  doneWhen: { text: string; checked: boolean }[];
  createdAt: string;
  updatedAt: string;
}

const record = (
  n: number,
  state: string,
  title: string,
  extra: Partial<DemoRecord> = {},
): DemoRecord => ({
  id: `demo-${n}`,
  key: `MET-${n}`,
  title,
  description: "",
  priority: 3,
  state,
  labels: [],
  size: "S",
  sortOrder: undefined,
  parent: undefined,
  blockedBy: [],
  doneWhen: [],
  createdAt: ago(n * 600),
  updatedAt: ago(n),
  ...extra,
});

const DESCRIPTION_50 = [
  "The board shows **issues, agents and logs** in one shell.",
  "",
  "- cards travel between columns",
  "- the detail pane reads `GET /api/issues/:key`",
  "",
  "Read the [loop rules](https://linear.app/demo) first.",
].join("\n");

const STORE: DemoRecord[] = empty
  ? []
  : [
      record(16, "Needs input", "Slack pings go to #harnessd with one line per merge or block", {
        priority: 2,
        size: "M",
        description:
          "Escalated by the merge gate.\n\nAnswer it in Linear, then move it back to Ready.",
        doneWhen: [{ text: "The escalation is answered", checked: false }],
      }),
      record(50, "In Progress", "Board shows issues, agents and logs", {
        size: "M",
        priority: 2,
        sortOrder: 10,
        description: DESCRIPTION_50,
        doneWhen: [
          { text: "Cards move between columns", checked: true },
          { text: "The detail pane reads one issue", checked: false },
        ],
      }),
      record(52, "In Review", "Merge gate reads code owners from the repo", {
        parent: "demo-50",
        sortOrder: 11,
        description: "Reads `CODEOWNERS` and answers 409 on protected paths.",
        doneWhen: [{ text: "A protected-path PR waits for a human", checked: true }],
      }),
      record(27, "Backlog", "Codex adapter runs tasks headless", { size: "M" }),
      record(29, "Backlog", "Linux install script sets up a systemd unit"),
      record(30, "Backlog", "Team canvas shows personas and avatars"),
      record(44, "Ready", "Budget warning at 80 percent posts a comment", {
        priority: 2,
        sortOrder: 10,
        description: "One comment per ticket, at the first read past 80 percent.",
        doneWhen: [
          { text: "The comment lands once", checked: false },
          { text: "A repeat costs nothing", checked: false },
        ],
      }),
      record(45, "Ready", "QA: Budget warning at 80 percent", {
        parent: "demo-44",
        sortOrder: 11,
        blockedBy: ["MET-44"],
      }),
      record(46, "Ready", "Vault search ranks recent decisions first", { sortOrder: 12 }),
      // More of the Ready queue, so Studio's Ready section shows its pick order (MET-1058).
      record(53, "Ready", "Logs pane holds new lines while scrolled up", { sortOrder: 13 }),
      record(54, "Ready", "Settings shows the signed-in account per harness", {
        priority: 3,
        sortOrder: 14,
      }),
      record(41, "In Progress", "Board API reads open issues from Linear", {
        priority: 1,
        parent: "demo-40",
        sortOrder: 12,
      }),
      record(42, "In Progress", "Agent list shows task, elapsed time and budget", {
        parent: "demo-40",
        size: "M",
        sortOrder: 13,
      }),
      record(48, "In Progress", "QA: Worktree cleanup after a crash", { parent: "demo-47" }),
      record(39, "In Review", "Pause keeps worktrees for inspection", { parent: "demo-38" }),
      record(35, "Done", "harnessd pause stops all agents within 10 seconds"),
      record(34, "Done", "Auto-merge when CI is green and QA approved"),
      record(33, "Done", "One-line install sets up harnessd on a fresh Mac"),
    ];

/** A store record as the board shows it. */
const toBoard = (r: DemoRecord): BoardIssue => ({
  id: r.id,
  key: r.key,
  title: r.title,
  state: r.state,
  priority: r.priority as BoardIssue["priority"],
  labels: r.labels,
  ...(r.size === undefined ? {} : { size: r.size }),
  ...(r.sortOrder === undefined ? {} : { sortOrder: r.sortOrder }),
  ...(r.parent === undefined
    ? {}
    : {
        parentKey: STORE.find((p) => p.id === r.parent)?.key ?? r.parent.replace("demo-", "MET-"),
      }),
  url: `https://linear.app/demo/issue/${r.key}`,
  blockedBy: r.blockedBy,
  updatedAt: r.updatedAt,
});

/** A store record as a Linear read returns it, with the parsed body fields. */
const toIssue = (r: DemoRecord) => ({
  id: r.id,
  key: r.key,
  title: r.title,
  description: r.description,
  priority: r.priority as BoardIssue["priority"],
  ...(r.sortOrder === undefined ? {} : { sortOrder: r.sortOrder }),
  state: r.state,
  labels: r.labels,
  size: r.size,
  doneWhen: r.doneWhen,
  url: `https://linear.app/demo/issue/${r.key}`,
  blockedBy: r.blockedBy,
});

const TEAM = { id: "team-demo", key: "MET" };
const PROJECT = { id: "proj-demo", name: "harnessd" };
const STATES = ["Backlog", "Ready", "In Progress", "In Review", "Done", "Needs input"];
const MILESTONES = ["v0.1", "v1"];
const SHIPPED: Record<string, string> = {
  "demo-52": "https://github.com/demo/harnessd/pull/52",
  "demo-39": "https://github.com/demo/harnessd/pull/39",
};
const findRecord = (keyOrId: string) => STORE.find((r) => r.key === keyOrId || r.id === keyOrId);

const fakeLinear = {
  async readIssue(keyOrId: string) {
    const r = findRecord(keyOrId);
    if (r === undefined) {
      throw new LinearError("not_found", `Linear issue ${keyOrId} not found.`);
    }
    return { issue: toIssue(r), board: toBoard(r), team: TEAM, project: PROJECT };
  },
  async findState(_teamId: string, name: string) {
    return STATES.find((s) => s.toLowerCase() === name.toLowerCase());
  },
  async findMilestone(_projectId: string, name: string) {
    const milestone = MILESTONES.find((m) => m.toLowerCase() === name.toLowerCase());
    return milestone === undefined ? undefined : { id: `ms-${milestone}`, name: milestone };
  },
  async findProject(idOrName: string) {
    return idOrName.toLowerCase() === PROJECT.name.toLowerCase() ? PROJECT : undefined;
  },
  async createIssue(input: {
    title: string;
    description?: string;
    priority?: number;
    state: string;
  }) {
    const n = STORE.reduce((max, r) => Math.max(max, Number(r.key.slice(4)) || 0), 0) + 1;
    const created = record(n, input.state, input.title, {
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
    });
    STORE.push(created);
    return toBoard(created);
  },
  async updateIssue(id: string, input: { stateId?: string; sortOrder?: number }) {
    const r = STORE.find((item) => item.id === id);
    if (r === undefined) throw new LinearError("not_found", `Linear issue ${id} not found.`);
    if (input.stateId !== undefined) r.state = input.stateId;
    if (input.sortOrder !== undefined) r.sortOrder = input.sortOrder;
    r.updatedAt = new Date().toISOString();
    return toBoard(r);
  },
  async comment() {},
  async listBoardChildren(parentId: string) {
    return STORE.filter((r) => r.parent === parentId)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map(toBoard);
  },
};

/** The loop the writer reads: with --busy, the first Ready issue answers 409 busy too. */
const writerLoop = (): LoopSnapshot => {
  const snap = snapshot();
  if (!busy) return snap;
  const ready = STORE.find((r) => r.state === "Ready");
  if (ready === undefined) return snap;
  return {
    ...snap,
    runs: [
      ...snap.runs,
      {
        issueId: ready.id,
        issueKey: ready.key,
        title: ready.title,
        agent: "backend",
        role: "backend",
        harness: "opencode",
        startedAt: ago(3),
        budgetMs: 30 * 60_000,
        tokens: 0,
        lastAction: "Read packages/daemon/src/coordinator/loop.ts",
        stopping: false,
      },
    ],
  };
};

const SNAPSHOT: LoopSnapshot = {
  lastPollAt: ago(0.2),
  runs: [
    {
      issueId: "demo-41",
      issueKey: "MET-41",
      title: "Board API reads open issues from Linear",
      agent: "backend",
      role: "backend",
      harness: "opencode",
      startedAt: ago(26),
      budgetMs: 30 * 60_000,
      tokens: 184_300,
      lastAction: "Bash pnpm --filter @harnessd/daemon test",
      stopping: false,
      // The parent's budget meter (MET-330): an M parent at half its weighted budget.
      parent: { id: "demo-40", size: "M" },
    },
    {
      issueId: "demo-42",
      issueKey: "MET-42",
      title: "Agent list shows task, elapsed time and budget",
      agent: "frontend",
      role: "frontend",
      harness: "claude-code",
      startedAt: ago(41),
      budgetMs: 120 * 60_000,
      tokens: 96_800,
      lastAction: "Edit packages/ui/app/src/views/Team.tsx",
      // A run a pause is stopping: the teammate card shows Waiting (MET-305).
      stopping: true,
      parent: { id: "demo-45", size: "S" },
    },
    {
      issueId: "demo-52",
      issueKey: "MET-52",
      title: "Merge gate reads code owners from the repo",
      agent: "reviewer",
      role: "reviewer",
      // Codex is on hold, so this run uses a fallback: the card shows the short mark (D-090).
      harness: "claude-code",
      startedAt: ago(9),
      budgetMs: 30 * 60_000,
      tokens: 41_200,
      lastAction: "Read packages/daemon/src/coordinator/merge-gate.ts",
      stopping: false,
      // An S parent past 90 percent of its budget: the meter turns hold amber (MET-330).
      parent: { id: "demo-50", size: "S" },
    },
  ],
  blocked: [
    {
      issueKey: "MET-52",
      parentKey: "MET-50",
      prUrl: "https://github.com/demo/harnessd/pull/52",
      reason: "touches protected paths",
    },
  ],
  failed: { docs: { issueKey: "MET-37", at: ago(15) } },
  // Why MET-16 is in Needs input, as the merge gate records it (MET-440).
  needsInput: {
    "demo-16": {
      reason: "MET-52 PR #52 needs a human: touches protected paths",
      next: "Merge or close PR #52, then move it to Ready.",
      at: ago(21),
    },
  },
  // Codex is on hold, so qa (no run) shows Limited with its reset time (MET-305).
  limits: [{ harness: "codex", until: ahead(45), backoff: false }],
  usage: {
    "demo-40": { input: 1_900_000, cached: 9_000_000, output: 210_000 },
    "demo-45": { input: 520_000, cached: 1_600_000, output: 40_000 },
    "demo-50": { input: 2_350_000, cached: 3_100_000, output: 150_000 },
    "demo-16": { input: 180_000, cached: 340_000, output: 12_000 },
  },
};

const bus = createEventBus({ instanceId: "demo" });
let paused: PauseState = { paused: false };
const pause: PauseControl = {
  status: async () => paused,
  async pause(reason) {
    paused = { paused: true, since: new Date().toISOString() };
    if (reason) paused.reason = reason;
    bus.publish({ type: "pause", data: paused });
    publishSnapshots();
    await sleep(1200); // runs take a moment to exit
    return { ...paused, cancelled: empty ? 0 : SNAPSHOT.runs.length };
  },
  async resume() {
    paused = { paused: false };
    bus.publish({ type: "pause", data: paused });
    publishSnapshots();
    return paused;
  },
};

const snapshot = (): LoopSnapshot =>
  empty
    ? { lastPollAt: ago(0.1), runs: [], blocked: [], limits: [], usage: {} }
    : {
        ...SNAPSHOT,
        runs: SNAPSHOT.runs.map((r) => ({ ...r, stopping: paused.paused || r.stopping })),
      };

const logs = createLogBuffer();
/** With --states, each demo line names harnessd, so no line is shared by every Project. */
const owned = (text: string): string =>
  statesMode && !/^[a-z][\w-]*: /.test(text) ? `harnessd: ${text}` : text;
if (!empty) {
  for (const line of [
    "MET-40: split into MET-41, MET-42 and QA MET-43",
    "MET-41: backend started (S, 30 min)",
    "MET-42: frontend started (M, 120 min)",
    "MET-16: grill escalated, Needs input",
    "MET-48: qa started QA of MET-47",
    "MET-52: needs a human (touches protected paths): PR #52",
  ]) {
    logs.push(owned(line));
  }
  logs.push(owned("Read packages/daemon/src/linear/client.ts"), {
    source: "backend",
    issueKey: "MET-41",
  });
  logs.push(owned("Edit packages/ui/app/src/views/Team.tsx"), {
    source: "frontend",
    issueKey: "MET-42",
  });
  // Lines from more of the team (MET-332), so the log shows each teammate's character.
  logs.push(owned("Grep removeWorktree packages/daemon/src"), { source: "qa", issueKey: "MET-48" });
  logs.push(owned("Read packages/daemon/src/coordinator/merge-gate.ts"), {
    source: "reviewer",
    issueKey: "MET-52",
  });
  logs.push(owned("Edit docs/install.md"), { source: "docs", issueKey: "MET-33" });
  logs.push(owned("MET-36: merged PR #36 (Team cards show who is working and on what)"));
}
const ACTIONS: Array<[string, string, string]> = [
  ["backend", "MET-41", "Bash pnpm --filter @harnessd/daemon test"],
  ["frontend", "MET-42", "Edit packages/ui/app/src/styles.css"],
  ["qa", "MET-48", "Grep removeWorktree"],
  ["backend", "MET-41", "Edit packages/daemon/src/linear/client.ts"],
];
// MET-1069: two rounds of the team's steady actions at the start, so the Summary log
// folds each repeated line into one row with its count from the first paint.
if (!empty) {
  for (let round = 0; round < 2; round++) {
    for (const [source, issueKey, text] of ACTIONS) logs.push(owned(text), { source, issueKey });
  }
}
let next = 0;
if (!empty && !staticMode) {
  setInterval(() => {
    const action = ACTIONS[next++ % ACTIONS.length];
    if (action) logs.push(owned(action[2]), { source: action[0], issueKey: action[1] });
  }, 4000).unref();
}

const DEMO_CHARACTERS = {
  coordinator: "peep-03",
  backend: "peep-07",
  frontend: "peep-02",
  reviewer: "peep-09",
  qa: "peep-05",
  docs: "peep-10",
} as const;

const config = mergeLayers([
  {
    scope: "repo",
    dir: "/repo/.harnessd",
    settings: { limits: { max_concurrent: 3 } },
    // Matches the scratch config.toml below, so the cards and GET /api/team agree (MET-305).
    agents: {
      coordinator: {
        character: DEMO_CHARACTERS.coordinator,
        label: "coordinator",
        keyPrefix: "agents.coordinator",
      },
      frontend: {
        character: DEMO_CHARACTERS.frontend,
        label: "frontend",
        keyPrefix: "agents.frontend",
      },
      reviewer: {
        character: DEMO_CHARACTERS.reviewer,
        label: "reviewer",
        keyPrefix: "agents.reviewer",
      },
      backend: {
        character: DEMO_CHARACTERS.backend,
        harness: "opencode",
        model: "opencode-go/glm-5.3-flash",
        label: "backend",
        keyPrefix: "agents.backend",
      },
      qa: {
        character: DEMO_CHARACTERS.qa,
        harness: "codex",
        model: "gpt-5",
        // An explicit list (MET-385): Codex is held, so the next run uses OpenCode.
        fallbacks: [
          { harness: "opencode", model: "deepseek/deepseek-chat" },
          { harness: "claude-code", model: "" },
        ],
        label: "qa",
        keyPrefix: "agents.qa",
      },
      docs: {
        character: DEMO_CHARACTERS.docs,
        // A custom Project role of kind builder (D-101), defined in [roles.docs] below.
        role: "docs",
        // The one junior teammate (D-101, MET-1081): the Team card shows the level word.
        level: "junior",
        harness: "claude-code",
        // A step that is not installed (see `chainContext`) and one that is.
        fallbacks: [
          { harness: "cursor", model: "" },
          { harness: "opencode", model: "deepseek/deepseek-chat" },
        ],
        label: "docs",
        keyPrefix: "agents.docs",
      },
    },
    // The Project's one custom role (D-101): the role pickers list it after the presets.
    roles: { docs: { kind: "builder" } },
    rules: [],
    skills: [],
    mcp: {},
    skillSettings: {},
  },
]);
config.limits.max_concurrent = 3;
const board = createBoardSource({
  async read() {
    if (slow) await sleep(60_000);
    if (broken) throw new Error("Linear answered 401: the API key is not valid.");
    return STORE.map(toBoard);
  },
  loop: snapshot,
});
// The board's write path (MET-311, D-073): the real routes over the fake Linear. In setup
// they answer 409 setup_incomplete; with --busy one Ready issue answers 409 busy.
const issueWrites = issueRoutes(
  createBoardWriter({
    linear: () => (started ? (fakeLinear as unknown as LinearClient) : undefined),
    team: () => (started ? { teamId: TEAM.key, projectName: PROJECT.name } : undefined),
    board,
    loop: writerLoop,
    shipped: () => SHIPPED,
    bus,
    log: (line) => logs.push(line),
  }),
);
const ok = (id: string, detail: string): Check => ({ id, state: "ok", detail, fix: "" });
// --setup starts with Claude Code missing and Codex signed out; Install fixes the first.
let claudeInstalled = !setup;
/** Grok Build is installed and signed in by default; --setup shows its installer command (MET-1090). */
const grokInstalled = !setup;
const harnessChecks = (): Check[] => [
  claudeInstalled
    ? ok("harness.claude-code.cli", "2.1.4 (Claude Code) (/opt/homebrew/bin/claude)")
    : {
        id: "harness.claude-code.cli",
        state: "missing",
        detail: "claude is not on PATH",
        fix: "Install it: npm i -g @anthropic-ai/claude-code",
      },
  claudeInstalled
    ? ok("harness.claude-code.auth", "signed in (claude.ai)")
    : {
        id: "harness.claude-code.auth",
        state: "missing",
        detail: "not checked",
        fix: "Fix harness.claude-code.cli first.",
      },
  claudeInstalled
    ? ok("harness.claude-code.version", "2.1.4 has no known problems")
    : {
        id: "harness.claude-code.version",
        state: "missing",
        detail: "not checked",
        fix: "Fix harness.claude-code.cli first.",
      },
  ok("harness.codex.cli", "codex-cli 0.60.0 (/opt/homebrew/bin/codex)"),
  setup
    ? { id: "harness.codex.auth", state: "fail", detail: "not signed in", fix: "Run: codex login" }
    : ok("harness.codex.auth", "signed in"),
  {
    id: "harness.codex.version",
    state: "warn",
    detail: "0.60.0 is known bad: drops tool output over 1 MB",
    fix: "Update it: npm i -g @openai/codex@latest",
  },
  // OpenCode is installed (the reads are synthetic), so its card holds and ends like the
  // others, and its Recheck names every fact (MET-400).
  ok("harness.opencode.cli", "1.9.0 (/opt/bin/opencode)"),
  setup
    ? {
        id: "harness.opencode.auth",
        state: "fail",
        detail: "no provider signed in",
        fix: "Run: opencode auth login",
      }
    : ok("harness.opencode.auth", "signed in (1 provider)"),
  ok("harness.opencode.version", "1.9.0 has no known problems"),
  grokInstalled
    ? ok("harness.grok.cli", "1.0.112 (/opt/bin/grok)")
    : {
        id: "harness.grok.cli",
        state: "missing",
        detail: "grok is not on PATH",
        fix: "Install it: npm install -g @xai-official/grok",
      },
  grokInstalled
    ? ok("harness.grok.auth", "signed in")
    : {
        id: "harness.grok.auth",
        state: "missing",
        detail: "not checked",
        fix: "Fix harness.grok.cli first.",
      },
  grokInstalled
    ? ok("harness.grok.version", "1.0.112 has no known problems")
    : {
        id: "harness.grok.version",
        state: "missing",
        detail: "not checked",
        fix: "Fix harness.grok.cli first.",
      },
];
// Linear and Slack read the real secret store in the scratch folder (MET-33). A key that
// contains "bad" is rejected, so the error state can be shown.
let connectionChecks: Check[] = [];
async function connections(only?: readonly string[]): Promise<Check[]> {
  const out: Check[] = [];
  if (!only || only.includes("linear")) {
    const key = await secrets.resolve("linear.api_key").catch(() => undefined);
    if (!key) {
      out.push(
        {
          id: "linear.key",
          state: "missing",
          detail: "no key is saved and LINEAR_API_KEY is not set",
          fix: "Paste a Linear personal API key in Settings, Connections, Linear.",
        },
        {
          id: "linear.team",
          state: "missing",
          detail: "not checked",
          fix: "Fix linear.key first.",
        },
        {
          id: "linear.states",
          state: "missing",
          detail: "not checked",
          fix: "Fix linear.key first.",
        },
      );
    } else if (key.value.includes("bad")) {
      out.push(
        {
          id: "linear.key",
          state: "fail",
          detail: `Linear rejected the key (${key.source})`,
          fix: "Create a new personal API key in Linear, then replace it in Settings, Connections, Linear.",
        },
        {
          id: "linear.team",
          state: "missing",
          detail: "not checked",
          fix: "Fix linear.key first.",
        },
        {
          id: "linear.states",
          state: "missing",
          detail: "not checked",
          fix: "Fix linear.key first.",
        },
      );
    } else {
      out.push(
        ok("linear.key", `accepted (${key.source})`),
        ok("linear.team", "MET"),
        ok("linear.states", "Ready, In Progress, In Review, Done, Needs input"),
      );
    }
  }
  if (!only || only.includes("slack")) {
    const hook = await secrets.resolve("slack.webhook_url").catch(() => undefined);
    out.push(
      hook
        ? ok("slack.webhook", `set (${hook.source})`)
        : {
            id: "slack.webhook",
            state: "warn",
            detail:
              "no webhook is saved and HARNESSD_SLACK_WEBHOOK_URL is not set; no Slack lines are sent",
            fix: "Create a Slack incoming webhook, then paste its url in Settings, Connections, Slack.",
          },
    );
  }
  return out;
}
const CHECKS = (): Check[] => [
  ok("node", "v24.11.0 (/opt/homebrew/bin/node)"),
  ok("config", "5 agents"),
  // The demo team has qa on Codex, so the real engine would check both harnesses.
  ...harnessChecks(),
  ok("github.cli", "gh 2.83.0"),
  ok("github.auth", "signed in as demo-owner"),
  ok("github.push", "demo/harnessd: WRITE"),
  ok("github.ci", "main requires: ci"),
  ...connectionChecks,
  ok("git.worktrees", "3 worktrees in /Users/demo/harnessd"),
  ok("daemon.port", "4848 is served by this daemon"),
  ok("skills.pack", "16 of 16 skills in place"),
];
const fresh = async (): Promise<Check[]> => {
  connectionChecks = await connections();
  return CHECKS();
};
const blocking = () =>
  CHECKS()
    .filter((c) => c.state === "fail" || c.state === "missing")
    .map((c) => c.id);

// A throwaway repo and global folder, so Settings → Team writes real files.
const scratch = await mkdtemp(join(tmpdir(), "harnessd-demo-"));
const repoDir = join(scratch, "repo");
const globalDir = join(scratch, "global");
await mkdir(join(repoDir, ".harnessd"), { recursive: true });
await mkdir(globalDir, { recursive: true });
const secrets = createSecretStore({ globalDir, env: {} });

// --- MET-1045: the Docs view's fixture docs -----------------------------------------------
// A repo named harnessd and a Project vault on disk, read by the daemon's own Docs routes,
// so the path checks are the real ones. git is faked: one doc reads as local.
const docsBase = join(scratch, "docs");
const DOCS_FIXTURE: Record<string, string> = {
  // MET-1069: a centred HTML header, as a real README has. The reader shows its text and
  // names its image; the tags never show as text.
  "harnessd/README.md": [
    '<p align="center">',
    "  <picture>",
    '    <source media="(prefers-color-scheme: dark)" srcset="assets/lockup-dark.svg">',
    '    <img src="assets/lockup.svg" alt="harnessd lockup" height="64">',
    "  </picture>",
    "</p>",
    "",
    "# harnessd",
    "",
    "A local daemon that runs a team of coding agents on autopilot.",
    "",
    "- Read the [spec](docs/SPEC.md) for the loop.",
    "- Jump to [the run states](docs/SPEC.md#run-states).",
    "- The [Docs view research](docs/research/docs-view.md) is still a draft.",
    "- An [old link](docs/removed.md) points at a doc that is gone.",
    "",
    "See the [project site](https://example.com) for more.",
    "",
  ].join("\n"),
  // MET-1069: CLAUDE.md is a link to AGENTS.md in a real repo, so both share one title.
  // The tree lists the title once; hover or focus shows the full title.
  "harnessd/AGENTS.md": [
    "# Agent instructions for this repo and every harness that reads it",
    "",
    "Work only on issues in Ready. One issue is one branch and one small PR.",
    "",
  ].join("\n"),
  "harnessd/CLAUDE.md": [
    "# Agent instructions for this repo and every harness that reads it",
    "",
    "Work only on issues in Ready. One issue is one branch and one small PR.",
    "",
  ].join("\n"),
  "harnessd/GLOSSARY.md": [
    "# Glossary",
    "",
    "**Project**: a named group of repos with one board and one vault.",
    "",
    "**Root**: one repo or the vault, as the Docs view lists it.",
    "",
  ].join("\n"),
  "harnessd/docs/SPEC.md": [
    "---",
    "status: accepted",
    "owner: coordinator",
    "tags:",
    "  - loop",
    "  - runs",
    "---",
    "# Spec",
    "",
    "The loop picks a Ready issue, plans it and hands each part to a teammate.",
    "",
    "## The loop",
    "",
    "```mermaid",
    "flowchart LR",
    '  R["Ready"] --> P["Plan"] --> B["Build"] --> Q["QA"] --> M["Merge"]',
    "  Q -- fails --> B",
    "```",
    "",
    "## Run states",
    "",
    "| State | Meaning |",
    "|---|---|",
    "| working | A run is live |",
    "| waiting | It needs the owner |",
    "| idle | Nothing to do |",
    "",
    "Back to the [readme](../README.md).",
    "",
  ].join("\n"),
  "harnessd/docs/research/docs-view.md": [
    "# Docs view research",
    "",
    "A tree on the left and a reader on the right. Search by title or text.",
    "",
    "Open questions are in the [spec](../SPEC.md#the-loop).",
    "",
  ].join("\n"),
  "harnessd/docs/decisions/D-097-repo-names.md": [
    "---",
    "title: D-097 Repo names",
    "---",
    "Each repo is named by its folder base name, with -2 and -3 on a clash.",
    "",
  ].join("\n"),
  "project/vault/coordinator-notes.md": [
    "# Coordinator notes",
    "",
    "Ask [[release-checklist|the release checklist]] before a merge, and see [[missing-note]].",
    "",
  ].join("\n"),
  "project/vault/release-checklist.md": [
    "# Release checklist",
    "",
    "1. CI is green.",
    "2. QA passed on both themes.",
    "",
  ].join("\n"),
};
for (const [rel, text] of Object.entries(DOCS_FIXTURE)) {
  await mkdir(dirname(join(docsBase, rel)), { recursive: true });
  await writeFile(join(docsBase, rel), text);
}
/** The three Docs routes over the fixture, for the demo's first Project and the old form. */
// --- MET-1081: the workflow routes (D-103) -----------------------------------------------
/** One stored workflow version, as GET workflow/history lists it without its changed ids. */
interface DemoWorkflowVersion {
  version: number;
  at: string;
  by: string;
  basedOn: number;
  ownerConfirmed?: boolean;
  stages: WorkflowStage[];
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const withStages = (edit: (s: WorkflowStage) => WorkflowStage | undefined): WorkflowStage[] =>
  DEFAULT_WORKFLOW.flatMap((s) => {
    const next = edit({ ...s });
    return next === undefined ? [] : [next];
  });

/**
 * The demo's history: the built-in default, review on for every part, an owner-confirmed
 * weakening that drops QA, then QA back with the docs role on build. Undoing version 4
 * restores version 3, which drops QA again, so the owner confirm shows.
 */
function demoWorkflowHistory(): DemoWorkflowVersion[] {
  const reviewAlways = (s: WorkflowStage) =>
    s.id === "review" ? { ...s, when: "always" as const } : s;
  return [
    {
      version: 1,
      at: new Date(0).toISOString(),
      by: "harnessd",
      basedOn: 0,
      stages: [...DEFAULT_WORKFLOW],
    },
    {
      version: 2,
      at: hoursAgo(50),
      by: "coordinator",
      basedOn: 1,
      stages: withStages(reviewAlways),
    },
    {
      version: 3,
      at: hoursAgo(26),
      by: "coordinator",
      basedOn: 2,
      ownerConfirmed: true,
      stages: withStages((s) => (s.id === "qa" ? undefined : reviewAlways(s))),
    },
    {
      version: 4,
      at: hoursAgo(3),
      by: "coordinator",
      basedOn: 3,
      stages: withStages((s) =>
        s.id === "build"
          ? { ...s, role: "docs", maxRounds: 3 }
          : s.id === "qa"
            ? { ...s, when: "always" as const }
            : reviewAlways(s),
      ),
    },
  ];
}

/**
 * GET workflow, GET workflow/history and POST workflow/undo over an in-memory store, with
 * the daemon's undo rules and 409 answers (D-103). `state` makes the reads hang or fail.
 */
function demoWorkflowRoutes(
  start: DemoWorkflowVersion[] = demoWorkflowHistory(),
  state: "ready" | "loading" | "error" = "ready",
): Route[] {
  const versions = start.map((v) => ({ ...v, stages: [...v.stages] }));
  let current = versions.at(-1)?.version ?? 1;
  const at = (n: number) => versions.find((v) => v.version === n);
  const now = () => at(current) ?? versions[0];
  const read = <T>(answer: () => T): Promise<T> | T => {
    if (state === "loading") return new Promise<never>(() => undefined);
    if (state === "error")
      throw new HttpError(503, "workflow_down", "the workflow store could not be read");
    return answer();
  };
  return [
    { method: "GET", path: "/api/workflow", handler: () => read(() => now()) },
    {
      method: "GET",
      path: "/api/workflow/history",
      handler: () =>
        read(() => ({
          current,
          versions: versions.map((v, i) => {
            const changed = i === 0 ? [] : changedStages(versions[i - 1]?.stages ?? [], v.stages);
            return { ...v, changedStages: changed, changed: [...changed] };
          }),
        })),
    },
    {
      method: "POST",
      path: "/api/workflow/undo",
      handler: async ({ body }) => {
        await sleep(300);
        const { revision, ownerConfirmed } = (body ?? {}) as {
          revision?: number;
          ownerConfirmed?: boolean;
        };
        if (revision !== current) {
          return new JsonResult(409, {
            error: "stale_workflow",
            message: `The workflow is at version ${current}, not ${revision}. Reload and edit again.`,
            current,
          });
        }
        const head = now();
        const target = head === undefined || head.version === 1 ? undefined : at(head.basedOn);
        if (head === undefined || target === undefined) {
          return new JsonResult(409, {
            error: "nothing_to_undo",
            message: "There is no earlier workflow version to undo.",
          });
        }
        const weak = weakenedStages(head.stages, target.stages);
        if (weak.length > 0 && ownerConfirmed !== true) {
          return new JsonResult(409, {
            error: "weakens_gate",
            message: `This undo weakens the workflow (${weak.join(", ")}). Confirm it with the owner first.`,
            stages: weak,
          });
        }
        const record: DemoWorkflowVersion = {
          version: head.version + 1,
          at: new Date().toISOString(),
          by: "owner",
          basedOn: target.basedOn,
          ...(ownerConfirmed === true ? { ownerConfirmed: true } : {}),
          stages: [...target.stages],
        };
        versions.push(record);
        current = record.version;
        const changed = changedStages(head.stages, target.stages);
        return { ...record, changedStages: changed, changed: [...changed] };
      },
    },
  ];
}

/** Version 1 only: the built-in default, a history of one, nothing to undo. */
const builtInWorkflow = (): Route[] => demoWorkflowRoutes(demoWorkflowHistory().slice(0, 1));

const demoDocsRoutes: Route[] = docsRoutes(
  docsReader({
    roots: () =>
      docsRoots({ repos: [join(docsBase, "harnessd")], projectDir: join(docsBase, "project") }),
    git: async (_repo, paths) =>
      new Set(paths.filter((path) => path === "docs/research/docs-view.md")),
  }),
);
/** Another demo Project's docs: a repo and a vault with nothing in them (the empty state). */
const emptyDocsRoutes = (name: string): Route[] =>
  docsRoutes(
    docsReader({
      roots: () =>
        docsRoots({
          repos: [join(docsBase, "empty", name)],
          projectDir: join(docsBase, "empty", `${name}-project`),
        }),
      git: async () => new Set<string>(),
    }),
  );
// Without --setup the demo starts with a saved key, as on a set-up machine.
if (!setup) await secrets.save("linear.api_key", "lin_api_demo0000000000000000");
connectionChecks = await connections();
await writeFile(
  join(repoDir, ".harnessd", "config.toml"),
  `# Demo workspace.
[linear]
team_id = "MET"

[agents.coordinator]
character = "${DEMO_CHARACTERS.coordinator}"

[agents.backend]
character = "${DEMO_CHARACTERS.backend}"
harness = "opencode"
model = "opencode-go/glm-5.3-flash"

[agents.frontend]
character = "${DEMO_CHARACTERS.frontend}"

[agents.reviewer]
character = "${DEMO_CHARACTERS.reviewer}"

[agents.qa]
character = "${DEMO_CHARACTERS.qa}"
harness = "codex"
model = "gpt-5"
fallbacks = [{ harness = "opencode", model = "deepseek/deepseek-chat" }, { harness = "claude-code", model = "" }]

[roles.docs]
kind = "builder"

[agents.docs]
character = "${DEMO_CHARACTERS.docs}"
role = "docs"
level = "junior"
harness = "claude-code"
fallbacks = [{ harness = "cursor", model = "" }, { harness = "opencode", model = "deepseek/deepseek-chat" }]
`,
);
// MET-396: the instruction layers, an own block and the installed skills the member sheet
// shows. The limits are the defaults, so the sheet's token budget has a value to edit.
await writeFile(
  join(globalDir, "AGENTS.md"),
  "Write in short sentences.\nRun the tests before you report.\n",
);
await mkdir(join(repoDir, ".harnessd", "agents"), { recursive: true });
await writeFile(
  join(repoDir, ".harnessd", "agents", "backend.md"),
  "---\nrole: backend\n---\nKeep each route small. Add a test for every status code.\n",
);
for (const skill of ["tdd", "codebase-design", "diagnosing-bugs", "impeccable", "code-review"]) {
  await mkdir(join(globalDir, "skills", skill), { recursive: true });
  await writeFile(
    join(globalDir, "skills", skill, "SKILL.md"),
    `---\nname: ${skill}\ndescription: Demo skill ${skill}.\n---\nDemo body.\n`,
  );
}
// MET-353: synthetic limit reads that agree with the loop's holds (`limits` below). A held
// harness reads its 5 h window as full, resetting when its hold ends; one with no hold has
// room. OpenCode has no read source.
const demoNow = Date.now();
// Holds come from the loop view (`limits` below): the three setup harnesses, each with its
// end, so a card can show its hold and end it by hand (MET-400).
const demoHold = (harness: SetupHarnessId) => (limits ?? []).find((l) => l.harness === harness);
const demoRead = (harness: "claude-code" | "codex", label?: string, weekLabel?: string) => {
  const hold = demoHold(harness);
  return {
    windows: [
      {
        usedPercent: hold ? 100 : 37,
        windowMinutes: 300,
        resetsAt: hold?.until ?? new Date(demoNow + 3 * 3_600_000).toISOString(),
        ...(label ? { label } : {}),
      },
      {
        usedPercent: hold ? 64 : 12,
        windowMinutes: 10080,
        resetsAt: new Date(demoNow + 5 * 86_400_000).toISOString(),
        ...(weekLabel ? { label: weekLabel } : {}),
      },
    ],
  };
};
const demoLimits = createLimitReader({
  sources: {
    codex: async () => {
      await sleep(250);
      return demoRead("codex");
    },
    "claude-code": async () => {
      await sleep(250);
      // In setup the CLI is missing, so its hold has no windows to read (review R3).
      return setup
        ? { reason: "claude is not on PATH" }
        : demoRead("claude-code", "Current session", "Current week (all models)");
    },
  },
});
const setupApi = setupRoutes({
  limits: demoLimits,
  hold: (harness) => demoHold(harness),
  // MET-399 on a held harness with no read: the loop's probe. OpenCode is the one held
  // harness with no limit read, so its Recheck runs the demo probe below.
  probe: (harness) => opencodeProbe(harness),
  repoDir,
  globalDir,
  // The fake binaries the status engine and the models route find (MET-305, MET-343).
  env: {
    HARNESSD_OPENCODE_BIN: "/opt/bin/opencode",
    HARNESSD_CLAUDE_BIN: "/opt/bin/claude",
    HARNESSD_CODEX_BIN: "/opt/bin/codex",
    HARNESSD_GROK_BIN: "/opt/bin/grok",
  },
  // Codex's model/list answer (MET-343): one model names its own effort levels. The last
  // one stands for a hidden model, listed after the visible ones (MET-1040).
  codexModels: async () => ({
    models: ["gpt-5.2", "gpt-5", "gpt-5-codex", "codex-auto-review"],
    modelEffort: { "gpt-5-codex": ["low", "medium", "high"] },
  }),
  // MET-1040: the typed-id check, synthetic: nothing is installed. An id with "nope" is
  // unknown, one with "limit" meets a usage limit, one with "signin" is not signed in, and
  // any other id passes. The run takes a moment, so the checking line is visible.
  modelCheckRun: async (_harness, _bin, task) => {
    await sleep(1200);
    const model = task.model ?? "";
    const base = {
      exitCode: 1,
      durationMs: 1200,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    if (model.includes("nope")) {
      return {
        ...base,
        status: "error" as const,
        error: `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`,
      };
    }
    if (model.includes("limit")) {
      return { ...base, status: "limited" as const, reason: "usage_limit" as const };
    }
    if (model.includes("signin")) {
      return { ...base, status: "error" as const, reason: "auth" as const, error: "Not logged in" };
    }
    return { ...base, exitCode: 0, status: "ok" as const };
  },
  bus,
  checks: async (o) => {
    // A real CLI check takes seconds; the synthetic read takes one, so the card's loading
    // state and a Recheck's per-fact progress are visible long enough to drive.
    await sleep(900);
    return o.harnessesOnly ? harnessChecks() : fresh();
  },
  isExecutable: async (p) => p.startsWith("/opt/"),
  // The short OpenCode reads are synthetic: nothing is installed on this machine.
  exec: async (_path, args) => {
    // The `claude --help` lines the Claude Code model list reads (MET-343).
    if (args[0] === "--help") {
      return {
        code: 0,
        stdout: [
          "Options:",
          "  --effort <level>             Effort for the session",
          "                               (low, medium, high, xhigh, max)",
          "  --model <model>              The session's model. An alias (e.g.",
          "                               'fable', 'opus', or 'sonnet') or a full",
          "                               model name.",
        ].join("\n"),
        stderr: "",
      };
    }
    if (args[0] === "models") {
      return {
        code: 0,
        stdout:
          "opencode-go/glm-5.3-flash\ndeepseek/deepseek-chat\nopenrouter/qwen/qwen3-coder:free\n",
        stderr: "",
      };
    }
    // `opencode auth list --format json` (MET-93): one signed-in provider, so the card's
    // provider rows and the auth check agree.
    if (args[0] === "auth") {
      return {
        code: 0,
        stdout: JSON.stringify([{ id: "opencode-go", connections: [{ type: "api" }] }]),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: "" };
  },
  sync: async () => ({
    changed: ["AGENTS.md", ".claude/agents/docs.md"],
    skipped: [],
    paths: ["AGENTS.md", ".claude/agents/docs.md"],
  }),
  // Synthetic output; nothing is installed.
  runner: async (cmd, args, onLine) => {
    const lines =
      cmd === "osascript"
        ? []
        : ["npm warn deprecated inflight@1.0.6", "added 3 packages in 4s", "changed 1 package"];
    for (const line of lines) {
      await sleep(700);
      onLine(line);
    }
    if (args.includes("@anthropic-ai/claude-code")) claudeInstalled = true;
    return 0;
  },
});
/**
 * The Studio read model (MET-326): four parents on four stops with one held lane, no lane at
 * the Merged stop, five recently finished parents with one canceled (MET-1058), and four
 * merges today, with authors and roles, so each Team card shows its wins (MET-330). Need you comes from the board above: MET-16 in Needs input and MET-52
 * blocked at the merge gate. The times are fixed at start, so every capture shows the same.
 */
const studioFixture = (): StudioSnapshot =>
  empty
    ? { lanes: [], merges: [], finished: [], at: nowIso() }
    : {
        at: nowIso(),
        finished: [
          {
            key: "MET-36",
            title: "Team cards show who is working and on what",
            state: "done",
            at: ago(11),
          },
          {
            key: "MET-35",
            title: "harnessd pause stops all agents within 10 seconds",
            state: "done",
            at: ago(37),
          },
          {
            key: "MET-31",
            title: "Cost chart per agent on the Team page",
            state: "canceled",
            at: ago(52),
          },
          {
            key: "MET-34",
            title: "Auto-merge when CI is green and QA approved",
            state: "done",
            at: ago(63),
          },
          {
            key: "MET-33",
            title: "One-line install sets up harnessd on a fresh Mac",
            state: "done",
            at: ago(130),
          },
        ],
        lanes: [
          {
            key: "MET-50",
            title: "Board shows issues, agents and logs",
            stop: "review",
            agent: "reviewer",
            needsInput: false,
            blocked: true,
            stops: { plan: ago(84), build: ago(80), review: ago(49) },
            admittedAt: ago(84),
          },
          {
            key: "MET-40",
            title: "Board API reads open issues from Linear",
            stop: "build",
            agent: "backend",
            needsInput: false,
            blocked: false,
            stops: { plan: ago(29), build: ago(26) },
            admittedAt: ago(29),
          },
          {
            key: "MET-47",
            title: "Worktree cleanup after a crash",
            stop: "qa",
            agent: "qa",
            needsInput: false,
            blocked: false,
            hold: { kind: "harness", until: ahead(45) },
            stops: { plan: ago(130), build: ago(125), review: ago(77), qa: ago(65) },
            admittedAt: ago(130),
          },
          {
            key: "MET-44",
            title: "Budget warning at 80 percent posts a comment",
            stop: "plan",
            agent: "coordinator",
            needsInput: false,
            blocked: false,
            stops: { plan: ago(2) },
            admittedAt: ago(2),
          },
        ],
        merges: [
          {
            pr: 36,
            key: "MET-36",
            title: "Team cards show who is working and on what",
            mergedAt: ago(12),
            author: "frontend",
            roles: ["coordinator", "frontend", "reviewer"],
          },
          {
            pr: 35,
            key: "MET-35",
            title: "harnessd pause stops all agents within 10 seconds",
            mergedAt: ago(38),
            author: "backend",
            roles: ["coordinator", "backend", "reviewer", "qa"],
          },
          {
            pr: 34,
            key: "MET-34",
            title: "Auto-merge when CI is green and QA approved",
            mergedAt: ago(64),
            author: "backend",
            roles: ["coordinator", "backend", "reviewer"],
          },
          {
            pr: 33,
            key: "MET-33",
            title: "One-line install sets up harnessd on a fresh Mac",
            mergedAt: ago(131),
            author: "docs",
            roles: ["coordinator", "frontend", "qa"],
          },
        ],
      };
let studioSnapshot: StudioSnapshot | undefined;
// The run chain in each member sheet (MET-385, D-090) reads the harness checks. Cursor is never installed
// in the demo, so docs shows a not-installed step; the agents without `fallbacks` show the
// role order.
const chainContext = () => ({
  checks: [...harnessChecks(), { id: "harness.cursor.cli", state: "missing" }],
});
const ui = createUiApi({
  bus: setupApi.bus,
  board,
  agents: () => agentsView(config, snapshot(), chainContext()),
  logs,
  // One fixed snapshot, published once, so the stream's connect snapshot carries it too.
  studio: async () => {
    if (studioSnapshot === undefined) {
      studioSnapshot = studioFixture();
      setupApi.bus.publish({ type: "studio", data: studioSnapshot });
    }
    return studioSnapshot;
  },
});
let started = !setup;
const selfUpdateState = args.includes("--self-update")
  ? args[args.indexOf("--self-update") + 1]
  : undefined;
const selfUpdate: LoopView["selfUpdate"] =
  selfUpdateState === "pending" ||
  selfUpdateState === "applying" ||
  selfUpdateState === "done" ||
  selfUpdateState === "blocked" ||
  selfUpdateState === "failed"
    ? {
        from: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
        to: "5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e",
        at: new Date(Date.now() - 20 * 60_000).toISOString(),
        state: selfUpdateState,
        ...(selfUpdateState === "failed" ? { error: "pnpm build exited 1" } : {}),
      }
    : undefined;
const inMinutes = (m: number) => ahead(m);
const limits: HarnessLimit[] = limited
  ? [
      { harness: "claude-code", until: inMinutes(60), backoff: false },
      { harness: "codex", until: inMinutes(15), backoff: true },
      // One held harness with no limit read, so the card shows End hold and its Recheck
      // runs the probe (MET-400).
      { harness: "opencode", until: inMinutes(30), backoff: false },
    ]
  : setup
    ? // --setup: Claude Code is missing, yet a hold from a previous run can still be in
      // force, so its card shows End hold with no windows to read (review R3).
      [
        { harness: "codex", until: inMinutes(45), backoff: false },
        { harness: "claude-code", until: inMinutes(50), backoff: false },
        { harness: "opencode", until: inMinutes(30), backoff: false },
      ]
    : // The default fixture holds Codex, so the qa card shows Limited with its reset time,
      // and OpenCode, so the OpenCode card shows End hold over the probe (MET-400).
      [
        { harness: "codex", until: inMinutes(45), backoff: false },
        { harness: "opencode", until: inMinutes(30), backoff: false },
      ];
// The Linear limit (MET-424): the gate is closed until the window resets, with no requests left.
const linearLimit: LoopView["linear"] = empty
  ? undefined
  : { limitedUntil: inMinutes(25), remaining: 0, limit: 5000, resetAt: inMinutes(25) };
// The demo's loop view. The repo name is neutral: the sidebar shows it (MET-303).
const loopView = (): LoopView => ({
  state: started ? "running" : "setup",
  blocking: started ? [] : blocking(),
  repo: "harnessd",
  ...(selfUpdate ? { selfUpdate } : {}),
  ...(limits ? { limits } : {}),
  ...(linearLimit ? { linear: linearLimit } : {}),
});
const publishSnapshots = (): void => {
  bus.publish({ type: "agents", data: agentsView(config, snapshot(), chainContext()) });
  bus.publish({ type: "loop", data: loopView() });
  const cached = board.cached?.();
  if (cached !== undefined) bus.publish({ type: "board", data: cached });
};
bus.publish({ type: "pause", data: paused });
bus.publish({ type: "board", data: { fetchedAt: null, issues: [] } });
publishSnapshots();

// --- MET-400: the OpenCode probe and the hold/end route --------------------------------

/**
 * The demo probe of the held OpenCode harness (MET-399): one tiny run. It alternates, so
 * QA can drive each result in one session: the first Recheck hits the limit and keeps the
 * hold with a new end, the next passes and ends the hold through the release path, and
 * after that the card shows the no-hold line until the daemon is started again.
 */
let probeRuns = 0;
function opencodeProbe(harness: SetupHarnessId): Promise<HoldProbe> | undefined {
  if (harness !== "opencode") return undefined;
  return (async (): Promise<HoldProbe> => {
    await sleep(900);
    const held = demoHold(harness);
    if (held === undefined) return { kind: "not_held" };
    probeRuns += 1;
    if (probeRuns % 2 === 1) {
      // A limited run keeps the hold and moves its end to the reset time (D-078 b).
      const until = ahead(30);
      held.until = until;
      publishSnapshots();
      return { kind: "held", until };
    }
    // An ok run ends the hold through the same release path an expiry uses.
    limits.splice(limits.indexOf(held), 1);
    publishSnapshots();
    return { kind: "ended", endedAt: new Date().toISOString() };
  })();
}

const holdEndHarness = (raw: string | undefined): SetupHarnessId | undefined =>
  raw !== undefined && (SETUP_HARNESSES as readonly string[]).includes(raw)
    ? (raw as SetupHarnessId)
    : undefined;
const loopRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/loop",
    handler: async () => {
      await fresh();
      return loopView();
    },
  },
  {
    method: "POST",
    path: "/api/start",
    handler: async () => {
      await fresh();
      const now = blocking();
      if (now.length > 0)
        throw new HttpError(409, "setup_incomplete", `Fix these first: ${now.join(", ")}.`);
      started = true;
      publishSnapshots();
      return loopView();
    },
  },
  // MET-399: the owner ends a hold. A harness with no hold answers no_hold as a no-op.
  {
    method: "POST",
    path: "/api/harnesses/:id/hold/end",
    handler: async ({ params }): Promise<HoldEndAnswer> => {
      const harness = holdEndHarness(params?.id);
      if (harness === undefined) {
        throw new HttpError(404, "not_found", "harnessd has no setup harness by that id.");
      }
      const held = demoHold(harness);
      if (held === undefined) return { harness, ended: false, reason: "no_hold" };
      limits.splice(limits.indexOf(held), 1);
      publishSnapshots();
      return { harness, ended: true, hold: null, endedAt: new Date().toISOString() };
    },
  },
];

// --- Coordinator chat (MET-313, D-074): an in-memory thread with the MET-309 contract. ---

/** The thread's items, in seq order. Deltas are ephemeral and never land here. */
const chatItems: CoordinatorItem[] = [];
let chatSeq = 0;
const nowIso = () => new Date().toISOString();

// --- named threads (MET-1029, MET-340) ------------------------------------------
// Main plus three topic threads, one archived, so QA can browse the list. Each durable item
// of a topic thread carries its threadId; Main's carry none, as the daemon writes them.
const MAIN_THREAD_ID = "demo-thread";
const demoThreads: CoordinatorThread[] = [
  {
    id: MAIN_THREAD_ID,
    name: "Main",
    createdAt: new Date(Date.now() - 6 * 86_400_000).toISOString(),
    lastActivityAt: new Date(Date.now() - 6 * 86_400_000).toISOString(),
    archivedAt: null,
  },
];
let threadCount = 0;
/** The thread a new item lands in; undefined is Main. Set while a topic turn runs. */
let replyThread: string | undefined;
/** The thread whose turn runs, or null. One turn runs per Project, across all threads. */
let runningThread: string | null = null;

const threadStamp = (): { threadId?: string } =>
  replyThread === undefined ? {} : { threadId: replyThread };

const threadView = (): CoordinatorThread[] => demoThreads.map((thread) => ({ ...thread }));

const publishThreads = (): void => {
  bus.publish({ type: "coordinator.threads", data: { threads: threadView() } });
};

const addThread = (name: string, createdAt = nowIso()): CoordinatorThread => {
  threadCount += 1;
  const thread: CoordinatorThread = {
    id: `demo-topic-${threadCount}`,
    name,
    createdAt,
    lastActivityAt: createdAt,
    archivedAt: null,
  };
  demoThreads.push(thread);
  return thread;
};

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

type NewChatItem = DistributiveOmit<CoordinatorItem, "seq" | "v" | "id" | "at"> & { at?: string };

/**
 * The coordinator's live state (MET-315): derived from the seeded thread's open question
 * cards, with the winner order waiting, working, chatting, polling, idle. The answer
 * route and the state route both read it.
 */
const coordinatorState = (): CoordinatorStateView => {
  const answered = new Set(
    chatItems.filter((item) => item.type === "answer").map((item) => item.questionId),
  );
  const open = chatItems.filter(
    (item): item is Extract<CoordinatorItem, { type: "question" }> =>
      item.type === "question" && !answered.has(item.id),
  );
  if (open.length > 0) {
    const first = open[0];
    return {
      state: "waiting",
      also: { state: "polling" },
      openCount: open.length,
      ...(first === undefined ? {} : { firstQuestionId: first.id }),
    };
  }
  return { state: "polling", openCount: 0 };
};

/** Appends one durable item, publishes its event and returns it. */
const pushChat = (item: NewChatItem): CoordinatorItem => {
  chatSeq += 1;
  const stored = {
    seq: chatSeq,
    v: 1 as const,
    id: `demo-item-${chatSeq}`,
    at: item.at ?? nowIso(),
    // Notices and question cards post to Main (MET-340); the rest go to the turn's thread.
    ...(["notice", "question", "answer", "answer_progress"].includes(item.type)
      ? {}
      : threadStamp()),
    ...item,
  } as CoordinatorItem;
  chatItems.push(stored);
  const owner = demoThreads.find(
    (thread) => thread.id === ((stored as { threadId?: string }).threadId ?? MAIN_THREAD_ID),
  );
  if (owner !== undefined) {
    owner.lastActivityAt = stored.at;
    publishThreads();
  }
  switch (stored.type) {
    case "user":
    case "assistant":
      bus.publish({ type: "coordinator.message", data: stored });
      break;
    case "tool":
      bus.publish({ type: "coordinator.tool", data: stored });
      break;
    case "reasoning":
      bus.publish({ type: "coordinator.reasoning", data: stored });
      break;
    case "turn":
      bus.publish({ type: "coordinator.turn", data: stored });
      break;
    case "compaction":
      bus.publish({ type: "coordinator.compaction", data: stored });
      break;
    case "question":
      bus.publish({ type: "coordinator.question", data: stored });
      break;
    case "answer_progress":
      bus.publish({ type: "coordinator.answer_progress", data: stored });
      break;
    case "answer":
      bus.publish({ type: "coordinator.answer", data: stored });
      break;
    case "notice":
      bus.publish({ type: "coordinator.notice", data: stored });
      break;
  }
  // The state changed: republish the snapshot, so open clients see the new state too.
  bus.publish({ type: "coordinator.state", data: coordinatorState() });
  return stored;
};

/**
 * One reply that holds every element the markdown renderer draws (MET-377), for QA and the
 * screenshots: tables (one wide), a blockquote, a rule, strikethrough, a nested list, an
 * autolink, a task list, a ts block, a wide block, a valid and an invalid Mermaid diagram,
 * raw HTML and a javascript: link. A message that says "markdown" streams it live.
 */
const MARKDOWN_DEMO = [
  "## Release check for MET-61",
  "",
  "The worktree cleanup is ready. Here is where each part stands.",
  "",
  "| Part | Owner | Runs | State |",
  "|:---|:---|---:|:---:|",
  "| Remove the worktree on failure | backend | 3 | Review |",
  "| Log the cleanup | frontend | 1 | QA |",
  "| Force a failure | qa | 12 | Merged |",
  "",
  "| Run | Started | Harness | Model | Worktree | Branch | Tokens in | Tokens out | Cost |",
  "|---|---|---|---|---|---|---:|---:|---:|",
  "| r-2041 | 09:12 | claude | sonnet | .harnessd/worktrees/met-61 | met-61-remove-worktree-on-failure | 182,400 | 9,210 | $0.84 |",
  "| r-2042 | 09:40 | codex | gpt-5 | .harnessd/worktrees/met-62 | met-62-log-cleanup-with-run-link | 96,118 | 4,002 | $0.41 |",
  "",
  "> The owner asked for a small fix. Keep each part under 200 lines.",
  "",
  "---",
  "",
  "The first plan ~~kept the folder for a day~~ removes it at once. Next steps:",
  "",
  "1. Backend",
  "   - Remove the folder in `finally`",
  "   - Keep the branch for the PR",
  "2. Frontend",
  "   - Show the cleanup line in the log",
  "",
  "The PR is at https://github.com/demo/harnessd/pull/61.",
  "",
  "- [x] Plan approved",
  "- [x] Backend part merged",
  "- [ ] QA forced a failure",
  "",
  "```ts",
  "export async function runPart(part: Part): Promise<RunResult> {",
  "  const tree = await createWorktree(part.branch);",
  "  try {",
  '    return await harness.run(tree, { model: "sonnet" });',
  "  } finally {",
  "    await removeWorktree(tree); // MET-61",
  "  }",
  "}",
  "```",
  "",
  "```sh",
  'harnessd ctl issue create --title "Remove the worktree when a run fails" --state Backlog --parent MET-60 --label backend --estimate 2',
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  Plan --> Build --> Review --> QA --> Merged",
  "  Build -. run fails .-> Cleanup[Remove worktree]",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  Plan --> -->",
  "```",
  "",
  'Raw HTML stays text: <script>alert("x")</script> and <img src=x onerror=alert(1)>.',
  "",
  "This link does not open: [click me](javascript:alert(1)).",
].join("\n");

/**
 * One turn that holds every row of the activity fold (MET-380, D-083), for QA and the
 * screenshots: reasoning with a headline, an Explored group, a Called-n group, a web call, a
 * live plan, a subagent with children, an edit, a ctl call and a run. `live` leaves the
 * subagent and the last run running and the turn open; a finished turn settles them all.
 * Each step is a function so the live turn can pace them and the seeded one runs them at once.
 */
const activitySteps = (turnId: string, live: boolean): Array<() => void> => {
  const tool = (
    callId: string,
    kind: NonNullable<CoordinatorToolItem["kind"]>,
    toolName: string,
    label: string,
    extra: Partial<CoordinatorToolItem> = {},
  ): (() => void) => {
    const id = `${turnId}-${callId}`;
    const base = {
      type: "tool" as const,
      turnId,
      callId: id,
      tool: toolName,
      // Args as an adapter sends them (MET-1068): a run call holds its command,
      // a read or an edit holds its file path, so the fold counts the files.
      args:
        kind === "read" || kind === "edit"
          ? { file_path: label.replace(/^(Read|Edited) /, "") }
          : { command: label.replace(/^Ran /, "") },
      kind,
      label,
      ...extra,
    };
    return () => {
      pushChat({
        ...base,
        status: "running",
        ...(extra.parentId === undefined ? {} : { parentId: `${turnId}-${extra.parentId}` }),
      } as NewChatItem);
      pushChat({
        ...base,
        status: "done",
        ...(extra.parentId === undefined ? {} : { parentId: `${turnId}-${extra.parentId}` }),
      } as NewChatItem);
    };
  };
  const running = (
    callId: string,
    kind: NonNullable<CoordinatorToolItem["kind"]>,
    toolName: string,
    label: string,
    parentId?: string,
  ): (() => void) => {
    return () => {
      pushChat({
        type: "tool",
        turnId,
        callId: `${turnId}-${callId}`,
        tool: toolName,
        // A run call's args hold the real command, as an adapter sends it (MET-1068).
        args: { command: label.replace(/^Ran /, "") },
        status: live ? "running" : "done",
        kind,
        label,
        ...(parentId === undefined ? {} : { parentId: `${turnId}-${parentId}` }),
        ...(live ? {} : { result: "Finished." }),
      });
    };
  };
  const reason = (text: string, headline: string): (() => void) => {
    return () => {
      const id = `${turnId}-${headline}`;
      if (live) {
        for (let at = 0; at < text.length; at += 30) {
          bus.publish({
            type: "coordinator.delta",
            data: {
              turnId,
              text: text.slice(at, at + 30),
              kind: "reasoning",
              id,
              ...threadStamp(),
            },
          });
        }
      }
      pushChat({ type: "reasoning", turnId, text, headline });
    };
  };
  const read = (name: string, result: string) =>
    tool(`read-${name}`, "read", "Read", `Read ${name}`, { result });
  const todos = (second: "in_progress" | "done", third: "pending" | "in_progress") => () => {
    pushChat({
      type: "tool",
      turnId,
      callId: `${turnId}-plan`,
      tool: "TodoWrite",
      args: {},
      status: "done",
      kind: "todo",
      label: "Updated plan",
      todos: [
        { text: "Read the design notes", status: "done" },
        { text: "Find where the fold renders", status: second },
        { text: "Run the UI tests", status: third },
      ],
    });
  };
  const usage = (input: number, output: number) => () =>
    bus.publish({ type: "coordinator.usage", data: { turnId, input, output } });
  return [
    reason(
      "**Reading the design notes**\n\nI start with the product and design notes, so the fold follows the house rules.\n\nThen I find where the fold renders.",
      "Reading the design notes",
    ),
    usage(2_400, 310),
    read(
      "PRODUCT.md",
      "# Product\nOne owner, many teammates.\nKeyboard first.\nFast to scan.\nNo filler.",
    ),
    read("DESIGN.md", "# Design\nTokens, motion and depth."),
    tool("search-fold", "search", "Grep", 'Searched "ThinkingFold"', {
      result: "coordinator-activity.tsx:380\ncoordinator-thread.tsx:1158",
    }),
    todos("in_progress", "pending"),
    usage(6_100, 820),
    reason(
      "**Checking the issue tracker**\n\nTwo lookups on Linear, then the web.",
      "Checking the issue tracker",
    ),
    tool("linear-1", "mcp", "linear_get_issue", "Called linear.get_issue", {
      result: "MET-46 Backlog",
    }),
    tool("linear-2", "mcp", "linear_get_issue", "Called linear.get_issue", {
      result: "MET-47 Ready",
    }),
    tool("web-1", "web", "WebFetch", "Fetched linear.app", { result: "Page text." }),
    tool("ctl-1", "ctl", "Bash", "harnessd ctl issue show MET-46", {
      args: { command: "harnessd ctl issue show MET-46" },
      result: "MET-46 - Vault search ranks recent decisions first. Backlog.",
    }),
    running("agent", "subagent", "Task", 'Agent "Review the fold rows"'),
    tool("agent-read", "read", "Read", "Read activity.ts", {
      parentId: "agent",
      result: "export function buildSteps",
    }),
    tool("agent-search", "search", "Grep", 'Searched "toolKind"', {
      parentId: "agent",
      result: "5 matches",
    }),
    running("agent-run", "run", "Bash", "Ran pnpm test --filter ui", "agent"),
    usage(11_800, 1_900),
    tool("edit-1", "edit", "Edit", "Edited coordinator-activity.tsx", { result: "Edited." }),
    todos(live ? "in_progress" : "done", live ? "pending" : "in_progress"),
    reason(
      "**Running the UI tests**\n\nThe edit is in. The tests tell me if the rows hold.",
      "Running the UI tests",
    ),
    running("run-tests", "run", "Bash", "Ran pnpm --filter @harnessd/ui test"),
    usage(12_000, 2_400),
  ];
};

// One finished exchange, so screenshots show a thread with no typing. Its ctl call was a
// read, so the seeded board keeps its fixture.
if (!empty) {
  pushChat({ type: "user", turnId: "demo-seed", text: "What is MET-46 waiting on?" });
  pushChat({ type: "turn", turnId: "demo-seed", state: "started" });
  pushChat({
    type: "tool",
    turnId: "demo-seed",
    callId: "demo-seed-call",
    tool: "Bash",
    args: { command: "harnessd ctl issue show MET-46" },
    status: "done",
    result: "MET-46 — Vault search ranks recent decisions first. Backlog, no blockers, no parts.",
  });
  pushChat({
    type: "assistant",
    turnId: "demo-seed",
    text: "**MET-46** is in Backlog with no blockers and no parts. See [MET-46](https://linear.app/demo/issue/MET-46).",
  });
  pushChat({ type: "turn", turnId: "demo-seed", state: "ended" });

  // The Needs input question cards (MET-315): one the owner answered, one still open.
  pushChat({
    type: "question",
    issueKey: "MET-44",
    issueId: "demo-44",
    trigger: "money",
    question: "MET-44's next run needs a paid model tier. Buy it?",
    options: ["Buy the paid tier", "Stay on the free tier"],
    recommendation: "Buy the paid tier",
    source: "grill",
    movedIssueIds: ["demo-44"],
  });
  pushChat({
    type: "answer",
    questionId: "demo-item-6",
    answer: "Buy the paid tier",
    option: "Buy the paid tier",
    commentUrl: "https://linear.app/demo/issue/MET-44/paid-tier#comment-demo-c1",
  });
  pushChat({
    type: "question",
    issueKey: "MET-50",
    issueId: "demo-50",
    trigger: "taste_no_precedent",
    question: "MET-50's card layout has no precedent in DESIGN.md. Ship the denser variant?",
    options: ["Ship the denser variant", "Keep the current layout", "Ask design"],
    recommendation: "Ship the denser variant",
    source: "review",
    movedIssueIds: ["demo-50", "demo-51"],
  });
  const retryQuestion = pushChat({
    type: "question",
    issueKey: "MET-52",
    issueId: "demo-52",
    trigger: "money",
    question: "Renew the hosted test runner for another month?",
    options: ["Renew for one month", "Let it expire"],
    source: "triage",
    movedIssueIds: ["demo-52", "demo-53"],
  });
  pushChat({
    type: "answer_progress",
    questionId: retryQuestion.id,
    answer: "Renew for one month",
    option: "Renew for one month",
    idempotencyKey: "demo-retry-answer",
    commentUrl: "https://linear.app/demo/issue/MET-52/runner#comment-demo-c2",
    movedIssueIds: ["demo-52"],
  });

  // The stops the loop posted to the chat (MET-438, D-095): one that needs the owner, one
  // the coordinator resolved itself, and one from the idle watchdog.
  pushChat({
    type: "notice",
    issueKey: "MET-16",
    issueId: "demo-16",
    kind: "needs_input",
    reason: "MET-52 PR #52 needs a human: touches protected paths",
    prLinks: ["https://github.com/demo/harnessd/pull/52"],
    nextStep: "Merge or close PR #52, then move it to Ready.",
    source: "loop",
    at: ago(21),
  });
  pushChat({
    type: "notice",
    issueKey: "MET-48",
    issueId: "demo-48",
    kind: "needs_input",
    reason: "Review not judged twice: the reviewer hit its turn cap",
    prLinks: ["https://github.com/demo/harnessd/pull/39"],
    nextStep: "Nothing to do: the review runs again",
    resolved: { action: "Re-queued the review on codex at the doubled turn cap" },
    source: "loop",
    at: ago(12),
  });
  pushChat({
    type: "notice",
    issueKey: "MET-47",
    issueId: "demo-47",
    kind: "notice",
    reason: "No run and no state change for 30 min; no log line names a reason",
    prLinks: [],
    nextStep: "Read the comment on MET-47 and move it to Ready when fixed",
    source: "idle",
    at: ago(4),
  });

  // One plan turn (MET-332): three `harnessd ctl issue create` calls, which the thread folds
  // into one plan card, each result the created issue as the ctl prints it.
  pushChat({
    type: "user",
    turnId: "demo-plan",
    text: "Worktrees pile up after a failed run. Plan a fix, and keep it small.",
  });
  pushChat({ type: "turn", turnId: "demo-plan", state: "started" });
  const parts: Array<[string, string]> = [
    ["MET-61", "Remove the worktree when a run fails"],
    ["MET-62", "Log shows the cleanup with the run link"],
    ["MET-63", "QA: force a failure, check the folder is gone"],
  ];
  for (const [key, title] of parts) {
    pushChat({
      type: "tool",
      turnId: "demo-plan",
      callId: `demo-plan-${key}`,
      tool: "Bash",
      args: { command: `harnessd ctl issue create --title "${title}" --state Backlog` },
      status: "done",
      result: JSON.stringify({ key, title, state: "Backlog" }, null, 2),
    });
  }
  pushChat({
    type: "assistant",
    turnId: "demo-plan",
    text: "I split the fix into three parts. The backend part removes a worktree when its run fails. The frontend part shows the cleanup in the log. QA checks both on a forced failure.",
  });
  pushChat({ type: "turn", turnId: "demo-plan", state: "ended" });

  // One merge (MET-332): the reply names PR #36, which the Studio fixture lists as merged
  // today, so the thread shows the merge card before it.
  pushChat({ type: "user", turnId: "demo-merge", text: "Did MET-36 land?" });
  pushChat({ type: "turn", turnId: "demo-merge", state: "started" });
  pushChat({
    type: "tool",
    turnId: "demo-merge",
    callId: "demo-merge-show",
    tool: "Bash",
    args: { command: "harnessd ctl issue show MET-36" },
    status: "done",
    result: "MET-36: Team cards show who is working and on what. Done, merged in PR #36.",
  });
  pushChat({
    type: "assistant",
    turnId: "demo-merge",
    text: "Yes. PR #36 merged after QA passed on both themes. MET-61 is next, and backend picks it up when it moves to Ready.",
  });
  pushChat({ type: "turn", turnId: "demo-merge", state: "ended" });

  const inspectTurn = "demo-inspect";
  pushChat({ type: "user", turnId: inspectTurn, text: "Check MET-46 before we pause the loop." });
  pushChat({
    type: "turn",
    turnId: inspectTurn,
    state: "started",
    at: new Date(Date.now() - 12_000).toISOString(),
  });
  for (const [command, status, result] of [
    ["harnessd ctl board", "done", '{"issues":[{"key":"MET-46","state":"Backlog"}]}'],
    ["harnessd ctl show MET-46", "done", '{"issue":{"key":"MET-46","state":"Backlog"}}'],
    ["rg MET-46 docs/decisions", "error", "No matching decision records."],
  ] as const) {
    pushChat({
      type: "tool",
      turnId: inspectTurn,
      callId: command,
      tool: "Bash",
      args: { command },
      status,
      result,
    });
  }
  pushChat({
    type: "assistant",
    turnId: inspectTurn,
    text: "MET-46 is in Backlog with no blockers.",
  });
  pushChat({ type: "turn", turnId: inspectTurn, state: "ended" });

  const writeTurn = "demo-write";
  pushChat({
    type: "user",
    turnId: writeTurn,
    text: "Move MET-46 to Ready, comment, set the QA model, then pause and resume.",
  });
  pushChat({ type: "turn", turnId: writeTurn, state: "started" });
  for (const [command, output] of [
    ["harnessd ctl move MET-46 Ready", { key: "MET-46", state: "Ready" }],
    ['harnessd ctl comment MET-46 "Ready for the next run."', { key: "MET-46" }],
    [
      "harnessd ctl team set qa --harness codex --model gpt-5",
      { agents: [{ name: "qa", harness: "codex", model: "gpt-5" }] },
    ],
    ["harnessd ctl pause", { paused: true }],
    ["harnessd ctl resume", { paused: false }],
  ] as const) {
    pushChat({
      type: "tool",
      turnId: writeTurn,
      callId: command,
      tool: "Bash",
      args: { command },
      status: "done",
      result: JSON.stringify(output),
    });
  }
  pushChat({ type: "turn", turnId: writeTurn, state: "ended" });

  // The activity fold's every row, finished (MET-380).
  const activityDone = "demo-activity";
  pushChat({ type: "user", turnId: activityDone, text: "Add the activity rows to the chat fold." });
  pushChat({
    type: "turn",
    turnId: activityDone,
    state: "started",
    at: new Date(Date.now() - 95_000).toISOString(),
  });
  for (const step of activitySteps(activityDone, false)) step();
  pushChat({
    type: "assistant",
    turnId: activityDone,
    text: "The fold now shows reasoning, labelled tool rows, groups, a plan and the subagent.",
  });
  pushChat({ type: "turn", turnId: activityDone, state: "ended" });

  // Every markdown element in one reply (MET-377), last, so it shows when the chat opens.
  const markdownTurn = "demo-markdown";
  pushChat({ type: "user", turnId: markdownTurn, text: "Show me the release check for MET-61." });
  pushChat({ type: "turn", turnId: markdownTurn, state: "started" });
  pushChat({ type: "assistant", turnId: markdownTurn, text: MARKDOWN_DEMO });
  pushChat({ type: "turn", turnId: markdownTurn, state: "ended" });
}

/**
 * The fixture topic threads (MET-1029): two live, one archived, each with one finished
 * exchange, so the list has an order to show and the archived thread is readable.
 */
const seedThread = (
  name: string,
  daysAgo: number,
  exchange: { ask: string; reply: string },
  archived = false,
): void => {
  const thread = addThread(name, new Date(Date.now() - daysAgo * 86_400_000).toISOString());
  replyThread = thread.id;
  const turnId = `${thread.id}-seed`;
  const at = (minutes: number) =>
    new Date(Date.now() - daysAgo * 86_400_000 + minutes * 60_000).toISOString();
  pushChat({ type: "user", turnId, text: exchange.ask, at: at(1) });
  pushChat({ type: "turn", turnId, state: "started", at: at(1) });
  pushChat({ type: "assistant", turnId, text: exchange.reply, at: at(2) });
  pushChat({ type: "turn", turnId, state: "ended", at: at(2) });
  replyThread = undefined;
  if (archived) thread.archivedAt = at(60);
};

if (!empty) {
  seedThread(
    "Old migration plan",
    5,
    {
      ask: "Is the state-file migration still needed?",
      reply: "No. **MET-403** moved every Project's state on first start, so nothing is left.",
    },
    true,
  );
  seedThread("Release notes for v0.2", 2, {
    ask: "Draft the release notes for the v0.2 milestone.",
    reply:
      "Here is a first pass.\n\n- Named coordinator threads\n- Projects in the switcher\n- Notices in the chat",
  });
  seedThread("Flaky QA browser", 0.05, {
    ask: "Why did the QA browser fail twice on MET-455?",
    reply: "Both runs hit the 30 s launch limit while the demo server built. The third run passed.",
  });
}

/** The scripted reply's live turn, for the stop route and the one-at-a-time rule. */
let liveTurn: { turnId: string; cancelled: boolean } | undefined;
let chatBusy = false;
/** The running turn's id, so a message sent during it is steered into it (D-107). */
let runningTurnId: string | undefined;
/** Messages for another thread, held until the running turn ends (D-107 `queued`). */
const queuedSends: { threadId: string; turnId: string; text: string }[] = [];
/** A turn ended: no thread runs, and new items go to Main again. A queued send starts next. */
const endThreadTurn = (): void => {
  nameFromFirstAsk(runningThread);
  replyThread = undefined;
  runningThread = null;
  runningTurnId = undefined;
  chatBusy = false;
  publishThreads();
  const next = queuedSends.shift();
  if (next !== undefined) setTimeout(() => startDemoTurn(next.threadId, next.turnId, next.text), 0);
};

/** Each thread's first owner message, for the title its first turn sets (MET-1068). */
const firstAsks = new Map<string, string>();
/** As the daemon does: a thread with its placeholder name takes a title after a turn. */
const nameFromFirstAsk = (threadId: string | null): void => {
  const thread = demoThreads.find((t) => t.id === threadId);
  const ask = threadId === null ? undefined : firstAsks.get(threadId);
  if (thread === undefined || ask === undefined || !isDefaultThreadName(thread.name)) return;
  thread.name = threadTitleFrom(ask) ?? thread.name;
};

/** Starts one owner turn in a thread: the scripted reply the text picks. */
function startDemoTurn(threadId: string, turnId: string, text: string): void {
  if (!firstAsks.has(threadId)) firstAsks.set(threadId, text);
  chatBusy = true;
  replyThread = threadId === MAIN_THREAD_ID ? undefined : threadId;
  runningThread = threadId;
  runningTurnId = turnId;
  void (/markdown/i.test(text)
    ? markdownReply(turnId)
    : /activity/i.test(text)
      ? activityReply(turnId)
      : scriptedReply(turnId));
}
const savedSends = new Map<string, { text: string; answer: CoordinatorMessageAccepted }>();

const ctlMoveArgs = { command: "harnessd ctl issue move MET-46 --state 'In Progress'" };

/** Streams MARKDOWN_DEMO in small deltas (MET-377), so QA can watch a table and a code
 *  block grow in place, then lands it as the final reply. */
const markdownReply = async (turnId: string): Promise<void> => {
  const turn = { turnId, cancelled: false };
  liveTurn = turn;
  try {
    pushChat({ type: "turn", turnId, state: "started" });
    for (let at = 0; at < MARKDOWN_DEMO.length; at += 40) {
      if (turn.cancelled) {
        pushChat({ type: "turn", turnId, state: "stopped" });
        return;
      }
      await sleep(80);
      bus.publish({
        type: "coordinator.delta",
        data: { turnId, text: MARKDOWN_DEMO.slice(at, at + 40), ...threadStamp() },
      });
    }
    pushChat({ type: "assistant", turnId, text: MARKDOWN_DEMO });
    pushChat({ type: "turn", turnId, state: "ended" });
  } finally {
    liveTurn = undefined;
    endThreadTurn();
  }
};

/**
 * A live activity turn (MET-380): a message that says "activity" paces the same steps as the
 * finished turn, then holds the turn open with a subagent and a run still going, so QA and
 * the screenshots see the running status line. Stop, or Esc, ends it.
 */
const activityReply = async (turnId: string): Promise<void> => {
  const turn = { turnId, cancelled: false };
  liveTurn = turn;
  try {
    pushChat({
      type: "turn",
      turnId,
      state: "started",
      at: new Date(Date.now() - 47_000).toISOString(),
    });
    for (const step of activitySteps(turnId, true)) {
      if (turn.cancelled) break;
      await sleep(120);
      step();
    }
    const holdUntil = Date.now() + 600_000;
    while (!turn.cancelled && Date.now() < holdUntil) await sleep(200);
    if (turn.cancelled) {
      pushChat({ type: "turn", turnId, state: "stopped" });
      return;
    }
    pushChat({ type: "turn", turnId, state: "ended" });
  } finally {
    liveTurn = undefined;
    endThreadTurn();
  }
};
/** Streams the scripted reply: deltas, one ctl card (running, then done), the reply, end. */
const scriptedReply = async (turnId: string): Promise<void> => {
  const turn = { turnId, cancelled: false };
  liveTurn = turn;
  const cancelled = () => turn.cancelled;
  try {
    pushChat({ type: "turn", turnId, state: "started" });
    for (const piece of [
      "Moving it now.\n\n",
      "Running `harnessd ctl issue move MET-46 --state 'In Progress'` — ",
      "the card lands in In Progress and the board shows it at once.",
    ]) {
      if (cancelled()) break;
      await sleep(500);
      bus.publish({ type: "coordinator.delta", data: { turnId, text: piece, ...threadStamp() } });
    }
    if (cancelled()) {
      pushChat({ type: "turn", turnId, state: "stopped" });
      return;
    }
    pushChat({
      type: "tool",
      turnId,
      callId: `demo-ctl-call-${turnId}`,
      tool: "Bash",
      args: ctlMoveArgs,
      status: "running",
    });
    await sleep(900);
    if (cancelled()) {
      pushChat({
        type: "tool",
        turnId,
        callId: `demo-ctl-call-${turnId}`,
        tool: "Bash",
        args: ctlMoveArgs,
        status: "interrupted",
      });
      pushChat({ type: "turn", turnId, state: "stopped" });
      return;
    }
    // The ctl write goes through the board's own path (D-073): one upsert, one board
    // event with the full snapshot, so the board updates with no extra fetch.
    let result = "Moved MET-46 to In Progress.";
    const record = STORE.find((r) => r.key === "MET-46");
    if (record !== undefined && started) {
      record.state = "In Progress";
      record.updatedAt = nowIso();
      board.upsert(toBoard(record));
      bus.publish({ type: "board", data: board.cached?.() ?? { fetchedAt: null, issues: [] } });
      result = `Moved MET-46 to In Progress. The board card is already there. PR: https://github.com/demo/harnessd/pull/46`;
    }
    pushChat({
      type: "tool",
      turnId,
      callId: `demo-ctl-call-${turnId}`,
      tool: "Bash",
      args: ctlMoveArgs,
      status: "done",
      result,
    });
    await sleep(300);
    pushChat({
      type: "assistant",
      turnId,
      text: "Done — **MET-46** is in **In Progress**.\n\n- `harnessd ctl issue move MET-46 --state 'In Progress'` ran, and the board card moved with it.\n- Nothing else touched the issue. See [MET-46](https://linear.app/demo/issue/MET-46).",
    });
    pushChat({ type: "turn", turnId, state: "ended" });
  } finally {
    liveTurn = undefined;
    endThreadTurn();
  }
};

/** The thread a request names; a missing id is Main, an unknown one a 404. */
const knownThread = (id: string | undefined): CoordinatorThread => {
  const thread =
    id === undefined || id === "" ? demoThreads[0] : demoThreads.find((t) => t.id === id);
  if (thread === undefined) {
    throw new HttpError(404, "thread_not_found", "harnessd has no such thread.");
  }
  return thread;
};

const bodyThread = (body: unknown): string | undefined => {
  const id = (body as { threadId?: unknown } | undefined)?.threadId;
  return typeof id === "string" ? id : undefined;
};

const itemThread = (item: CoordinatorItem): string =>
  (item as { threadId?: string }).threadId ?? MAIN_THREAD_ID;

/** A name the rename and create routes keep: 1 to 80 characters after trimming. */
const threadName = (raw: unknown): string => {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (name === "" || [...name].length > 80) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      name: "Must be 1 to 80 characters.",
    });
  }
  return name;
};

/** A topic thread a write may change: Main answers 409 main_thread. */
const topicThread = (id: unknown): CoordinatorThread => {
  const thread = knownThread(typeof id === "string" ? id : "-");
  if (thread.id === MAIN_THREAD_ID) {
    throw new HttpError(409, "main_thread", "Main cannot be renamed or archived.");
  }
  return thread;
};

const threadRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/coordinator/threads",
    handler: () => ({ threads: threadView() }),
  },
  {
    method: "POST",
    path: "/api/coordinator/threads",
    handler: ({ body }) => {
      const raw = (body as { name?: unknown } | undefined)?.name;
      const thread = addThread(
        raw === undefined ? `Thread ${demoThreads.length}` : threadName(raw),
      );
      publishThreads();
      return new JsonResult(201, thread);
    },
  },
  {
    method: "POST",
    path: "/api/coordinator/threads/:id/rename",
    handler: ({ body, params }) => {
      const thread = topicThread(params?.id);
      thread.name = threadName((body as { name?: unknown } | undefined)?.name);
      publishThreads();
      return thread;
    },
  },
  {
    method: "POST",
    path: "/api/coordinator/threads/:id/archive",
    handler: ({ params }) => {
      const thread = topicThread(params?.id);
      if (runningThread === thread.id) {
        throw new HttpError(409, "busy", "This thread's turn is running.", {
          threadId: thread.id,
        });
      }
      thread.archivedAt ??= nowIso();
      publishThreads();
      return thread;
    },
  },
  {
    method: "POST",
    path: "/api/coordinator/threads/:id/unarchive",
    handler: ({ params }) => {
      const thread = topicThread(params?.id);
      thread.archivedAt = null;
      publishThreads();
      return thread;
    },
  },
];

const chatRoutes: Route[] = [
  ...threadRoutes,
  {
    method: "GET",
    path: "/api/coordinator/messages",
    // The daemon's own read (MET-1025): after, window, before and types, plus the thread
    // (MET-1029). This thread has no compaction, so the window is the whole thread and
    // Show earlier never shows.
    handler: ({ query }) => {
      const thread = knownThread(query?.get("threadId") ?? undefined);
      return {
        threadId: thread.id,
        version: 1,
        ...selectHistory(
          chatItems.filter((item) => itemThread(item) === thread.id),
          parseHistoryQuery(query),
        ),
      };
    },
  },
  {
    method: "POST",
    path: "/api/coordinator/messages",
    handler: ({ body }) => {
      const text = String((body as { text?: unknown } | undefined)?.text ?? "").trim();
      if (text === "") {
        throw new HttpError(400, "invalid_body", "the request body is invalid", {
          text: "Must not be empty.",
        });
      }
      const key = String((body as { idempotencyKey?: unknown } | undefined)?.idempotencyKey ?? "");
      if (key.length < 8) {
        throw new HttpError(400, "invalid_body", "the request body is invalid", {
          idempotencyKey: "Must be at least 8 characters.",
        });
      }
      if (!started) {
        throw new HttpError(
          409,
          "setup_incomplete",
          "The loop has not started. Finish setup in Settings.",
        );
      }
      const saved = savedSends.get(key);
      if (saved !== undefined) {
        if (saved.text !== text) {
          throw new HttpError(
            409,
            "idempotency_conflict",
            "This idempotency key was already used with a different message.",
          );
        }
        return new JsonResult(202, saved.answer);
      }
      const thread = knownThread(bodyThread(body));
      if (thread.archivedAt !== null) {
        throw new HttpError(409, "archived", "This thread is archived. Unarchive it first.");
      }
      // D-107: a message during a turn is accepted, never refused (scripts/demo-chat.ts).
      const admission = admitDemoMessage(
        chatBusy && runningTurnId !== undefined && runningThread !== null
          ? { threadId: runningThread, turnId: runningTurnId }
          : undefined,
        thread.id,
        `demo-turn-${chatSeq + 1}`,
      );
      const { turnId } = admission;
      // pushChat stamps the running turn's thread: point it at this thread for this one
      // write, so a Main message sent while a topic thread runs lands in Main.
      const running = replyThread;
      replyThread = thread.id === MAIN_THREAD_ID ? undefined : thread.id;
      const user = pushChat({
        type: "user",
        turnId,
        text,
        ...(admission.kind === "start" ? {} : { delivery: admission.kind }),
      });
      const answer: CoordinatorMessageAccepted = {
        messageId: user.id,
        turnId,
        seq: user.seq,
        ...(admission.kind === "start" ? {} : { delivery: admission.kind }),
      };
      savedSends.set(key, { text, answer });
      if (admission.kind === "start") startDemoTurn(thread.id, turnId, text);
      else {
        replyThread = running;
        if (admission.kind === "queued") queuedSends.push({ threadId: thread.id, turnId, text });
      }
      return new JsonResult(202, answer);
    },
  },
  {
    method: "POST",
    path: "/api/coordinator/stop",
    handler: ({ body }) => {
      const turnId = String((body as { turnId?: unknown } | undefined)?.turnId ?? "");
      const thread = knownThread(bodyThread(body));
      if (thread.id !== runningThread) {
        throw new HttpError(409, "not_running", "That coordinator chat turn is not running.");
      }
      if (liveTurn === undefined || liveTurn.turnId !== turnId) {
        throw new HttpError(409, "not_running", "That coordinator chat turn is not running.");
      }
      liveTurn.cancelled = true;
      return { turnId, stopped: true };
    },
  },
  {
    method: "GET",
    path: "/api/coordinator/state",
    handler: ({ query }) => {
      const thread = knownThread(query?.get("threadId") ?? undefined);
      if (thread.id === MAIN_THREAD_ID) return coordinatorState();
      return { state: runningThread === thread.id ? "chatting" : "idle", openCount: 0 };
    },
  },
  {
    method: "POST",
    path: "/api/coordinator/questions/:id/answer",
    handler: ({ body, params }) => {
      const questionId = String(params?.id ?? "");
      if (!/^[\w-]+$/.test(questionId)) {
        throw new HttpError(400, "invalid_body", "the question id is invalid", {
          id: "Use the question card's own id.",
        });
      }
      const question = chatItems.find((item) => item.type === "question" && item.id === questionId);
      if (question === undefined || question.type !== "question") {
        throw new HttpError(404, "not_found", `No question ${questionId} in the chat.`);
      }
      const already = chatItems.some(
        (item) => item.type === "answer" && item.questionId === questionId,
      );
      if (already) {
        throw new HttpError(409, "already_answered", "That question already has an answer.");
      }
      if (!started) {
        throw new HttpError(
          409,
          "setup_incomplete",
          "The loop has not started. Finish setup in Settings.",
        );
      }
      const option = String((body as { option?: unknown } | undefined)?.option ?? "");
      const free = String((body as { answer?: unknown } | undefined)?.answer ?? "");
      const text = option !== "" ? option : free;
      if (text.trim() === "") {
        throw new HttpError(400, "invalid_body", "the request body is invalid", {
          answer: "Give an option or a free-text answer.",
        });
      }
      const stored = pushChat({
        type: "answer",
        questionId,
        answer: text,
        ...(option === "" ? {} : { option }),
        commentUrl: `https://linear.app/demo/issue/${question.issueKey}/demo#comment-demo-answer`,
      });
      return stored;
    },
  },
];

// The demo's routes as one loop serves them. --projects puts the Project routes under
// /api/projects/<name>/ below (MET-410).
const loopApi: Route[] = [
  // A 503 ends the stream: the page's client backs off and retries it, so a scanner sees
  // an idle network between the attempts.
  ...ui.routes.map((route) =>
    staticMode && route.path === "/api/events"
      ? {
          ...route,
          handler: () => {
            throw new HttpError(503, "static_demo", "the static demo has no event stream");
          },
        }
      : route,
  ),
  ...statusRoutes(async () => {
    await sleep(400);
    return fresh();
  }),
  ...setupApi.routes,
  ...secretRoutes({
    store: secrets,
    checks: async (o) => {
      await sleep(300);
      return connections(o.connectionsOnly);
    },
  }),
  ...loopRoutes,
  ...issueWrites,
  ...chatRoutes,
  ...demoDocsRoutes,
  // MET-1081: four versions with an owner-confirmed weakening, so the undo confirm shows.
  ...demoWorkflowRoutes(),
  // MET-1038: the demo cannot open a native dialog, so Choose folder fills a fixed path.
  { method: "GET", path: "/api/system/folder-dialog", handler: () => ({ supported: true }) },
  {
    method: "POST",
    path: "/api/system/folder-dialog",
    handler: async () => {
      await sleep(300);
      return { path: "/work/web" };
    },
  },
];

// --- MET-410: Projects -------------------------------------------------------------------
/** --states (MET-1067): the state Projects; they need the Project routes, so one Project at least. */
const viewStates = flag("states");
const projectCount = Math.max(
  args.includes("--projects") ? Number(args[args.indexOf("--projects") + 1]) || 0 : 0,
  viewStates ? 1 : 0,
);

/** One demo Project: its row of GET /api/projects and its routes in their unscoped form. */
interface DemoProject {
  summary: ProjectSummary;
  routes: Route[];
}

// --- docs-site's long thread (MET-1025) --------------------------------------

const LONG_TURNS = 77;
const LONG_TOOL_CALLS = 563;
const LONG_COMPACTIONS = 6;
const LONG_ITEMS = 2500;
/** About 5.9 KB per result, so the 563 results come to about 3.3 MB. */
const LONG_RESULT_BYTES = 5_860;

/** One tool result of a fixed size: test output lines, the way a real run prints them. */
function longResult(turn: number, call: number): string {
  const lines: string[] = [];
  let size = 0;
  for (let n = 1; size < LONG_RESULT_BYTES; n += 1) {
    const line = `  ok ${n} packages/docs/page-${turn}-${call}-${n}.test.ts > renders section ${n} of the guide (${(n * 7) % 97} ms)`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n").slice(0, LONG_RESULT_BYTES);
}

/**
 * The generated thread: 77 finished turns of an owner message, reasoning blocks and tool
 * calls (a running item, then its settle with a large result), a reply and an end record,
 * with a compaction record before six evenly spaced turns. Times run over the last ten days.
 */
function longThread(): CoordinatorItem[] {
  const items: CoordinatorItem[] = [];
  const reasoningTotal = LONG_ITEMS - LONG_TURNS * 4 - LONG_COMPACTIONS - LONG_TOOL_CALLS * 2;
  const start = Date.now() - 10 * 86_400_000;
  const step = (10 * 86_400_000) / LONG_ITEMS;
  let segmentStart: string | undefined;
  const push = (item: NewChatItem): void => {
    const seq = items.length + 1;
    items.push({
      seq,
      v: 1,
      id: `docs-item-${seq}`,
      at: new Date(start + seq * step).toISOString(),
      ...item,
    } as CoordinatorItem);
    segmentStart ??= `docs-item-${seq}`;
  };
  const every = Math.floor(LONG_TURNS / (LONG_COMPACTIONS + 1));
  for (let t = 0; t < LONG_TURNS; t += 1) {
    const turnId = `docs-turn-${t}`;
    if (t > 0 && t % every === 0 && t / every <= LONG_COMPACTIONS) {
      const last = items.at(-1)?.id ?? "docs-item-1";
      push({
        type: "compaction",
        turnId,
        summary: `**Summary ${t / every}.** The owner and the coordinator planned the docs site: the guide pages, the search index and the deploy preview. Open: the redirect table for the old paths.`,
        replaces: [segmentStart ?? "docs-item-1", last],
      });
      segmentStart = undefined;
    }
    const calls =
      Math.floor(LONG_TOOL_CALLS / LONG_TURNS) + (t < LONG_TOOL_CALLS % LONG_TURNS ? 1 : 0);
    const thoughts =
      Math.floor(reasoningTotal / LONG_TURNS) + (t < reasoningTotal % LONG_TURNS ? 1 : 0);
    push({
      type: "user",
      turnId,
      text: `Turn ${t + 1}: check the docs build for guide section ${t + 1}.`,
    });
    push({ type: "turn", turnId, state: "started" });
    for (let i = 0; i < Math.max(calls, thoughts); i += 1) {
      if (i < thoughts) {
        push({
          type: "reasoning",
          turnId,
          headline: `Checking section ${t + 1}.${i + 1}`,
          text: `**Checking section ${t + 1}.${i + 1}.** The page builds; the next step reads its test output and the links it names.`,
        });
      }
      if (i < calls) {
        const callId = `docs-call-${t}-${i}`;
        const command = `pnpm --filter docs test -- page-${t}-${i}`;
        const tool = {
          turnId,
          callId,
          tool: "Bash",
          args: { command },
          kind: "run" as const,
          label: `Ran ${command}`,
        };
        push({ type: "tool", ...tool, status: "running" });
        push({ type: "tool", ...tool, status: "done", result: longResult(t, i) });
      }
    }
    push({
      type: "assistant",
      turnId,
      text: `Section **${t + 1}** builds and its tests pass.\n\n- ${calls} test runs, all green.\n- No broken link in the page.`,
    });
    push({ type: "turn", turnId, state: "ended" });
  }
  return items;
}

/**
 * Starts the scripted reply POST /api/demo/long-stream plays into docs-site (MET-1025).
 * False while one is already playing.
 */
let playLongStream: (() => boolean) | undefined;

const LONG_REPLY = [
  "Here is where the **docs site** stands after the last build.",
  "",
  "1. The guide pages build, and every page test passes.",
  "2. The search index covers the new sections; `pnpm docs:index` rebuilt it.",
  "3. The deploy preview is up, and the redirect table still needs the old paths.",
  "",
  "```ts",
  "export const redirects = [",
  '  { from: "/guide/start", to: "/guide/getting-started" },',
  '  { from: "/guide/api", to: "/reference/api" },',
  "];",
  "```",
  "",
  "| Page | Status |",
  "| --- | --- |",
  "| Getting started | Built |",
  "| Reference | Built |",
  "| Redirects | Waiting on you |",
  "",
  "Next: I can open an issue for the redirect table, or wait until you pick the old paths.",
].join("\n");

/**
 * A Project's own thread list and routes (MET-1029 review R10): docs-site has its own Main
 * and topic threads, served under its Project routes and published on its own stream.
 */
function projectThreadRoutes(
  mainId: string,
  publish: (threads: CoordinatorThread[]) => void,
  withTopic = false,
): Route[] {
  const created = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const list: CoordinatorThread[] = [
    { id: mainId, name: "Main", createdAt: created, lastActivityAt: created, archivedAt: null },
  ];
  if (withTopic) {
    list.push({
      id: `${mainId}-redirects`,
      name: "Redirect table",
      createdAt: created,
      lastActivityAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      archivedAt: null,
    });
  }
  let count = list.length - 1;
  const view = () => list.map((thread) => ({ ...thread }));
  const changed = () => publish(view());
  const topic = (id: unknown): CoordinatorThread => {
    const thread = list.find((t) => t.id === id);
    if (thread === undefined) {
      throw new HttpError(404, "thread_not_found", "harnessd has no such thread.");
    }
    if (thread.id === mainId) {
      throw new HttpError(409, "main_thread", "Main cannot be renamed or archived.");
    }
    return thread;
  };
  return [
    { method: "GET", path: "/api/coordinator/threads", handler: () => ({ threads: view() }) },
    {
      method: "POST",
      path: "/api/coordinator/threads",
      handler: ({ body }) => {
        const raw = (body as { name?: unknown } | undefined)?.name;
        count += 1;
        const at = nowIso();
        const thread: CoordinatorThread = {
          id: `${mainId}-topic-${count}`,
          name: raw === undefined ? `Thread ${list.length}` : threadName(raw),
          createdAt: at,
          lastActivityAt: at,
          archivedAt: null,
        };
        list.push(thread);
        changed();
        return new JsonResult(201, thread);
      },
    },
    {
      method: "POST",
      path: "/api/coordinator/threads/:id/rename",
      handler: ({ body, params }) => {
        const thread = topic(params?.id);
        thread.name = threadName((body as { name?: unknown } | undefined)?.name);
        changed();
        return thread;
      },
    },
    {
      method: "POST",
      path: "/api/coordinator/threads/:id/archive",
      handler: ({ params }) => {
        const thread = topic(params?.id);
        thread.archivedAt ??= nowIso();
        changed();
        return thread;
      },
    },
    {
      method: "POST",
      path: "/api/coordinator/threads/:id/unarchive",
      handler: ({ params }) => {
        const thread = topic(params?.id);
        thread.archivedAt = null;
        changed();
        return thread;
      },
    },
  ];
}

/**
 * An empty Coordinator for a demo Project (MET-1029 review): Main only, no items, idle. Its
 * thread list shows Main and the empty state, and no thread route answers 404.
 */
function emptyCoordinatorRoutes(
  name: string,
  projectBus: {
    publish: (event: {
      type: "coordinator.threads";
      data: { threads: CoordinatorThread[] };
    }) => void;
  },
): Route[] {
  return [
    ...projectThreadRoutes(`demo-${name}`, (threads) =>
      projectBus.publish({ type: "coordinator.threads", data: { threads } }),
    ),
    {
      method: "GET",
      path: "/api/coordinator/state",
      handler: (): CoordinatorStateView => ({ state: "idle", openCount: 0 }),
    },
    {
      method: "GET",
      path: "/api/coordinator/messages",
      handler: ({ query }) => ({
        threadId: query?.get("threadId") || `demo-${name}`,
        version: 1,
        items: [],
      }),
    },
  ];
}

/**
 * The second Project, in setup: its own bus and stream, so its loop state stays setup and
 * its board stays empty. The global events (pause, log, job, recheck) reach both streams.
 */
function setupProject(failStudio = false): DemoProject {
  const projectBus = createEventBus({ instanceId: "demo-docs-site" });
  const loopState: LoopView = { state: "setup", blocking: ["linear.key"], repo: "docs-site" };
  const idleLoop: LoopSnapshot = {
    lastPollAt: null,
    runs: [],
    blocked: [],
    limits: SNAPSHOT.limits,
    usage: {},
  };
  const idleAgents = agentsView(config, idleLoop, chainContext());
  const projectUi = createUiApi({
    bus: projectBus,
    board: createBoardSource({ read: async () => [], loop: () => idleLoop }),
    agents: () => idleAgents,
    logs,
    publishLogs: false,
    studio: failStudio
      ? async (): Promise<StudioSnapshot> => {
          throw new HttpError(503, "studio_down", "the running order source is down");
        }
      : async () => ({ lanes: [], merges: [], at: new Date().toISOString() }),
  });
  const publish = bus.publish.bind(bus);
  bus.publish = (event) => {
    publish(event);
    if (["pause", "log", "job", "recheck"].includes(event.type)) projectBus.publish(event);
  };
  projectBus.publish({ type: "pause", data: paused });
  projectBus.publish({ type: "loop", data: loopState });
  projectBus.publish({
    type: "agents",
    data: idleAgents,
  });
  const own: Route[] = [
    ...projectUi.routes,
    ...builtInWorkflow(),
    { method: "GET", path: "/api/loop", handler: () => loopState },
    // Its own named threads, with its own Main (review R10).
    ...projectThreadRoutes(
      "demo-docs-site",
      (threads) => projectBus.publish({ type: "coordinator.threads", data: { threads } }),
      true,
    ),
    // Its own coordinator thread: empty, so no question of harnessd shows under docs-site.
    {
      method: "GET",
      path: "/api/coordinator/state",
      handler: (): CoordinatorStateView => ({ state: "idle", openCount: 0 }),
    },
    {
      method: "GET",
      path: "/api/coordinator/messages",
      // A topic thread of docs-site starts empty; Main holds the long thread.
      handler: ({ query }) => {
        const asked = query?.get("threadId") ?? "";
        const topic = asked !== "" && asked !== "demo-docs-site";
        return {
          threadId: topic ? asked : "demo-docs-site",
          version: 1,
          ...selectHistory(topic ? [] : docsItems, parseHistoryQuery(query)),
        };
      },
    },
    {
      method: "POST",
      path: "/api/start",
      handler: () => {
        throw new HttpError(409, "setup_incomplete", "Fix these first: linear.key.");
      },
    },
  ];
  // The long thread (MET-1025) and its scripted reply: every item lands in the thread and
  // goes out on this Project's own stream, the way the daemon's chat publishes it.
  const docsItems = longThread();
  const pushDocs = (item: NewChatItem): void => {
    const seq = (docsItems.at(-1)?.seq ?? 0) + 1;
    const stored = { seq, v: 1, id: `docs-item-${seq}`, at: nowIso(), ...item } as CoordinatorItem;
    docsItems.push(stored);
    const type =
      stored.type === "user" || stored.type === "assistant"
        ? "coordinator.message"
        : `coordinator.${stored.type}`;
    projectBus.publish({ type, data: stored } as Parameters<typeof projectBus.publish>[0]);
  };
  let streaming = false;
  const play = async (): Promise<void> => {
    const turnId = `docs-live-${Date.now()}`;
    try {
      pushDocs({ type: "user", turnId, text: "Where does the docs site stand?" });
      pushDocs({ type: "turn", turnId, state: "started" });
      const thought =
        "**Reading the last build.** The guide, the index and the preview each have a check; the redirect table has none yet.";
      for (let at = 0; at < thought.length; at += 12) {
        projectBus.publish({
          type: "coordinator.delta",
          data: { turnId, text: thought.slice(at, at + 12), kind: "reasoning", id: "r1" },
        });
        await sleep(30);
      }
      pushDocs({ type: "reasoning", turnId, text: thought, headline: "Reading the last build" });
      for (let i = 0; i < 3; i += 1) {
        const command = `pnpm --filter docs test -- live-${i}`;
        const tool = {
          turnId,
          callId: `live-${i}`,
          tool: "Bash",
          args: { command },
          kind: "run" as const,
          label: `Ran ${command}`,
        };
        pushDocs({ type: "tool", ...tool, status: "running" });
        await sleep(250);
        pushDocs({ type: "tool", ...tool, status: "done", result: longResult(1000, i) });
      }
      // The reply streams a few characters at a time, about 40 deltas a second.
      for (let at = 0; at < LONG_REPLY.length; at += 4) {
        projectBus.publish({
          type: "coordinator.delta",
          data: { turnId, text: LONG_REPLY.slice(at, at + 4) },
        });
        await sleep(25);
      }
      pushDocs({ type: "assistant", turnId, text: LONG_REPLY });
      pushDocs({ type: "turn", turnId, state: "ended" });
    } finally {
      streaming = false;
    }
  };
  playLongStream = () => {
    if (streaming) return false;
    streaming = true;
    void play();
    return true;
  };
  const ownKey = new Set(own.map((r) => `${r.method} ${r.path}`));
  return {
    summary: {
      name: "docs-site",
      repos: ["/work/docs-site"],
      workingRepo: "/work/docs-site",
      state: "setup",
    },
    routes: [...own, ...loopApi.filter((r) => !ownKey.has(`${r.method} ${r.path}`))],
  };
}

// With two Projects the daemon prefixes each Project's log lines with "<name>: " (MET-407),
// so the Logs filter has lines to show and to hide.
if (projectCount >= 2) {
  logs.push("harnessd: picked MET-41 for backend", { source: "loop", issueKey: "MET-41" });
  logs.push("docs-site: setup waits for linear.key", { source: "loop" });
  logs.push("docs-site: read 0 Ready issues", { source: "loop" });
  logs.push("harnessd: opened PR #36 for MET-36", { source: "loop", issueKey: "MET-36" });
}

/**
 * A running Project with its own lanes and board (MET-411): web builds, so the All
 * projects view has one lane per Project and a merged Needs you list to gather.
 */
function liveProject(name: string): DemoProject {
  const projectBus = createEventBus({ instanceId: `demo-${name}` });
  const issue = (key: string, state: string, extra: Partial<BoardIssue> = {}): BoardIssue => ({
    id: `demo-${name}-${key}`,
    key,
    title: `${key}: ${name} shows its own board`,
    state,
    priority: 3,
    labels: [],
    url: `https://linear.app/demo/issue/${key}`,
    blockedBy: [],
    updatedAt: ago(20),
    ...extra,
  });
  const board: BoardSnapshot = {
    fetchedAt: ago(0),
    issues: [
      issue("WEB-10", "Needs input", { updatedAt: ago(30) }),
      issue("WEB-12", "Ready", { updatedAt: ago(5) }),
    ],
  };
  const studio: StudioSnapshot = {
    at: nowIso(),
    lanes: [
      {
        key: "WEB-11",
        title: `${name}: card travel lands between columns`,
        stop: "build",
        agent: "frontend",
        needsInput: false,
        blocked: false,
        stops: { plan: ago(38), build: ago(24) },
        admittedAt: ago(38),
      },
      {
        key: "WEB-9",
        title: `${name}: the merge gate settles the PR`,
        stop: "review",
        agent: "reviewer",
        needsInput: false,
        blocked: false,
        stops: { plan: ago(70), build: ago(62), review: ago(18) },
        admittedAt: ago(70),
      },
    ],
    merges: [],
  };
  const idleLoop: LoopSnapshot = {
    lastPollAt: ago(0.3),
    runs: [],
    blocked: [],
    limits: [],
    usage: {},
  };
  const idleAgents = agentsView(config, idleLoop, chainContext());
  const projectUi = createUiApi({
    bus: projectBus,
    board: createBoardSource({ read: async () => board.issues, loop: () => idleLoop }),
    agents: () => idleAgents,
    logs,
    publishLogs: false,
    studio: async () => studio,
  });
  projectBus.publish({ type: "pause", data: paused });
  projectBus.publish({ type: "loop", data: { state: "running", blocking: [], repo: name } });
  projectBus.publish({ type: "agents", data: idleAgents });
  return {
    summary: {
      name,
      repos: [`/work/${name}`],
      workingRepo: `/work/${name}`,
      state: "running",
    },
    routes: [
      ...projectUi.routes,
      ...emptyCoordinatorRoutes(name, projectBus),
      ...builtInWorkflow(),
      {
        method: "GET",
        path: "/api/loop",
        handler: () => ({ state: "running", blocking: [], repo: name }),
      },
      {
        method: "POST",
        path: "/api/start",
        handler: () => {
          throw new HttpError(409, "already_running", `${name} is already running.`);
        },
      },
    ],
  };
}

/**
 * A running Project with nothing admitted and a Ready issue to dispatch (MET-411, D-092):
 * the scheduler denied it a slot, so its studio snapshot carries the live slot wait
 * (MET-446), and its lane shows it while the holders build.
 */
function waitingProject(name: string): DemoProject {
  const projectBus = createEventBus({ instanceId: `demo-${name}` });
  const idleLoop: LoopSnapshot = {
    lastPollAt: ago(0.3),
    runs: [],
    blocked: [],
    limits: [],
    usage: {},
  };
  const idleAgents = agentsView(config, idleLoop, chainContext());
  const board: BoardIssue[] = [
    {
      id: `demo-${name}-LND-40`,
      key: "LND-40",
      title: `${name}: the pricing page answers the owner's three questions`,
      state: "Ready",
      priority: 2,
      labels: [],
      url: `https://linear.app/demo/issue/LND-40`,
      blockedBy: [],
      updatedAt: ago(6),
    },
  ];
  const projectUi = createUiApi({
    bus: projectBus,
    board: createBoardSource({ read: async () => board, loop: () => idleLoop }),
    agents: () => idleAgents,
    logs,
    publishLogs: false,
    studio: async () => ({
      lanes: [],
      merges: [],
      at: new Date().toISOString(),
      slotWait: { holders: ["harnessd", "web"] },
    }),
  });
  projectBus.publish({ type: "pause", data: paused });
  projectBus.publish({ type: "loop", data: { state: "running", blocking: [], repo: name } });
  projectBus.publish({ type: "agents", data: idleAgents });
  return {
    summary: { name, repos: [`/work/${name}`], workingRepo: `/work/${name}`, state: "running" },
    routes: [
      ...projectUi.routes,
      ...emptyCoordinatorRoutes(name, projectBus),
      ...builtInWorkflow(),
      {
        method: "GET",
        path: "/api/loop",
        handler: () => ({ state: "running", blocking: [], repo: name }),
      },
      {
        method: "POST",
        path: "/api/start",
        handler: () => {
          throw new HttpError(409, "already_running", `${name} is already running.`);
        },
      },
    ],
  };
}

/**
 * The state Projects (MET-1067): with --states, one Project per view state, so each state
 * shot opens from one URL, such as #/p/state-empty/board or #/p/state-error/studio. Each
 * holds only made-up data. Loading never answers its reads; error fails each read; empty
 * reads nothing; needs-you, blocked and limited each hold one issue in that state, which
 * its Studio lane, its Board card and its detail pane (GET /api/issues/STA-1) show.
 */
const VIEW_STATES = ["loading", "empty", "error", "needs-you", "blocked", "limited"] as const;
type ViewState = (typeof VIEW_STATES)[number];

/**
 * The Coordinator chat's state per state Project (MET-1068). Loading never answers; error
 * fails each read; empty holds Main with no items. Needs you holds one open question card,
 * blocked a loop stop on the blocked issue, and limited a notice that every harness is held.
 * Each is a real chat item, so the shot shows the chat's own card for that state.
 */
function stateCoordinatorRoutes(
  name: string,
  state: ViewState,
  projectBus: {
    publish: (event: {
      type: "coordinator.threads";
      data: { threads: CoordinatorThread[] };
    }) => void;
  },
): Route[] {
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const down = () => {
    throw new HttpError(503, "chat_down", "the coordinator thread is not readable");
  };
  const mainId = `demo-${name}`;
  const base = (seq: number, minutes: number) => ({
    seq,
    v: 1 as const,
    id: `${mainId}-item-${seq}`,
    at: ago(minutes),
    turnId: `${mainId}-loop`,
  });
  const resumes = inMinutes(40);
  const clock = new Date(resumes).toTimeString().slice(0, 5);
  const items: CoordinatorItem[] =
    state === "needs-you"
      ? [
          {
            ...base(1, 26),
            type: "question",
            issueKey: "STA-1",
            issueId: `${mainId}-STA-1`,
            trigger: "taste_no_precedent",
            question: "The brief names two changelog formats. Which one do the release notes use?",
            options: ["Keep a Changelog", "One line per merged part"],
            recommendation: "One line per merged part",
            source: "grill",
            movedIssueIds: [`${mainId}-STA-1`],
          } as CoordinatorItem,
        ]
      : state === "blocked"
        ? [
            {
              ...base(1, 18),
              type: "notice",
              issueKey: "STA-1",
              issueId: `${mainId}-STA-1`,
              kind: "needs_human",
              reason: "STA-1 is blocked: the diff touches a protected path",
              prLinks: ["https://github.com/demo/harnessd/pull/7"],
              nextStep: "Review PR #7, then merge or close it.",
              source: "loop",
            } as CoordinatorItem,
          ]
        : state === "limited"
          ? [
              {
                ...base(1, 9),
                type: "notice",
                issueKey: "STA-1",
                issueId: `${mainId}-STA-1`,
                kind: "notice",
                reason: `Every harness is limited until ${clock}, so no run starts before then`,
                prLinks: [],
                nextStep: `Nothing to do: the loop resumes STA-1 at ${clock}`,
                source: "loop",
              } as CoordinatorItem,
            ]
          : [];
  const waiting = state === "needs-you";
  return [
    {
      method: "GET",
      path: "/api/coordinator/threads",
      handler: () => {
        if (state === "loading") return never();
        if (state === "error") return down();
        const created = ago(3 * 24 * 60);
        const threads: CoordinatorThread[] = [
          {
            id: mainId,
            name: "Main",
            createdAt: created,
            lastActivityAt: items.at(-1)?.at ?? created,
            archivedAt: null,
          },
        ];
        projectBus.publish({ type: "coordinator.threads", data: { threads } });
        return { threads };
      },
    },
    {
      method: "GET",
      path: "/api/coordinator/state",
      handler: (): CoordinatorStateView =>
        waiting
          ? { state: "waiting", openCount: 1, firstQuestionId: `${mainId}-item-1` }
          : { state: "idle", openCount: 0 },
    },
    {
      method: "GET",
      path: "/api/coordinator/messages",
      handler: ({ query }) => {
        if (state === "loading") return never();
        if (state === "error") return down();
        return { threadId: query?.get("threadId") || mainId, version: 1, items };
      },
    },
  ];
}

function stateProject(state: ViewState, pane = false): DemoProject {
  const name = pane ? `state-pane-${state}` : `state-${state}`;
  const projectBus = createEventBus({ instanceId: `demo-${name}` });
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const fails = (what: string) => {
    throw new HttpError(503, "source_down", `the ${what} source answered 503`);
  };
  const held = state === "limited";
  const stateLimits: HarnessLimit[] = held
    ? [
        { harness: "claude-code", until: inMinutes(40), backoff: false },
        { harness: "codex", until: inMinutes(40), backoff: false },
        { harness: "opencode", until: inMinutes(40), backoff: false },
      ]
    : [];
  const stateLoop: LoopSnapshot = {
    lastPollAt: state === "loading" ? null : ago(0.3),
    runs: [],
    blocked: [],
    limits: stateLimits,
    usage: {},
  };
  const fullAgents = agentsView(config, stateLoop, chainContext());
  // MET-1068: the Team's own read follows the state: it hangs, fails or holds no one.
  const stateAgents: AgentsSnapshot =
    state === "empty" && !pane ? { ...fullAgents, agents: [] } : fullAgents;
  const agentsRead = (): AgentsSnapshot => {
    if (pane) return stateAgents;
    // A promise the route awaits: the Team's read never answers.
    if (state === "loading") return never<AgentsSnapshot>() as unknown as AgentsSnapshot;
    if (state === "error") {
      throw new HttpError(503, "agents_down", "the agent snapshot is not readable");
    }
    return stateAgents;
  };
  const issue: BoardIssue | undefined =
    state === "needs-you"
      ? {
          id: `demo-${name}-STA-1`,
          key: "STA-1",
          title: "The release notes name each merged part",
          state: "Needs input",
          priority: 2,
          labels: [],
          url: "https://linear.app/demo/issue/STA-1",
          blockedBy: [],
          updatedAt: ago(26),
          // The builder that stopped for input: the coordinator holds no open question here,
          // so its row stays Idle and the lamp and the word agree.
          agent: "backend",
          needsInput: {
            reason: "the brief names two changelog formats",
            next: "Pick one format in a comment, then move the issue to Ready.",
            at: ago(26),
          },
        }
      : state === "blocked"
        ? {
            id: `demo-${name}-STA-1`,
            key: "STA-1",
            title: "The merge gate reads code owners from the repo",
            state: "In Review",
            priority: 2,
            labels: [],
            url: "https://linear.app/demo/issue/STA-1",
            blockedBy: [],
            updatedAt: ago(18),
            agent: "reviewer",
            blocked: "the diff touches a protected path",
          }
        : state === "limited"
          ? {
              id: `demo-${name}-STA-1`,
              key: "STA-1",
              title: "The QA run checks both themes at both sizes",
              state: "In Progress",
              priority: 3,
              labels: [],
              url: "https://linear.app/demo/issue/STA-1",
              blockedBy: [],
              updatedAt: ago(12),
              // Every harness is held here, so the qa teammate's foot reads Held until.
              agent: "qa",
            }
          : pane
            ? {
                id: `demo-${name}-STA-1`,
                key: "STA-1",
                title: "The issue pane reads one issue",
                state: "In Progress",
                priority: 3,
                labels: [],
                url: "https://linear.app/demo/issue/STA-1",
                blockedBy: [],
                updatedAt: ago(8),
              }
            : undefined;
  const issues = issue === undefined ? [] : [issue];
  const lane: StudioLane | undefined =
    issue === undefined || pane
      ? undefined
      : {
          key: issue.key,
          title: issue.title,
          stop: state === "blocked" ? "review" : state === "limited" ? "qa" : "build",
          agent: state === "blocked" ? "reviewer" : state === "limited" ? "qa" : "backend",
          needsInput: state === "needs-you",
          blocked: state === "blocked",
          ...(held ? { hold: { kind: "harness" as const, until: inMinutes(40) } } : {}),
          stops:
            state === "needs-you"
              ? { plan: ago(40), build: ago(30) }
              : { plan: ago(70), build: ago(62), review: ago(18), ...(held ? { qa: ago(9) } : {}) },
          admittedAt: ago(70),
        };
  const projectUi = createUiApi({
    bus: projectBus,
    board: createBoardSource({
      read: async () => {
        if (pane) return issues;
        if (state === "loading") return never<BoardIssue[]>();
        if (state === "error") throw new Error("Linear answered 503: the service is down.");
        return issues;
      },
      loop: () => stateLoop,
    }),
    agents: agentsRead,
    logs,
    publishLogs: false,
    studio: async (): Promise<StudioSnapshot> => {
      if (pane) return { lanes: [], merges: [], finished: [], at: nowIso() };
      if (state === "loading") return never<StudioSnapshot>();
      if (state === "error") return fails("running order");
      return { lanes: lane ? [lane] : [], merges: [], finished: [], at: nowIso() };
    },
  });
  const detail = (key: string): Promise<IssueDetail> | IssueDetail => {
    if (state === "loading") return never<IssueDetail>();
    if (state === "error" || issue === undefined || key !== issue.key) {
      throw new HttpError(503, "linear_down", "Linear answered 503: the service is down.");
    }
    return {
      issue,
      description: "The made-up issue of the state Project. It shows the pane in this state.",
      doneWhen: [
        { text: "The pane shows the state word, the reason and the next step.", checked: false },
      ],
      parts: [],
    };
  };
  // The holds ride on the loop read, so the header, the Team and the card foot all say Limited.
  const loopState: LoopView = { state: "running", blocking: [], repo: name, limits: stateLimits };
  projectBus.publish({ type: "pause", data: paused });
  projectBus.publish({ type: "loop", data: loopState });
  // MET-1069: the line the loop writes for each state, so the state Project's Logs shows it.
  // The log is global, so loading and error come from --fault, and empty writes nothing.
  if (!pane) {
    const clock = new Date(inMinutes(40)).toTimeString().slice(0, 5);
    if (state === "needs-you") {
      logs.push(`${name}: STA-1: backend stopped, Needs input: the brief names two formats`, {
        source: "loop",
        issueKey: "STA-1",
      });
    } else if (state === "blocked") {
      logs.push(`${name}: STA-1: needs a human (touches a protected path): PR #7`, {
        source: "loop",
        issueKey: "STA-1",
      });
    } else if (state === "limited") {
      logs.push(`${name}: STA-1 is held: every harness is limited until ${clock}`, {
        source: "loop",
        issueKey: "STA-1",
      });
    }
  }
  // A loading or failed Team gets no snapshot from the stream either.
  if (pane || (state !== "loading" && state !== "error")) {
    projectBus.publish({ type: "agents", data: stateAgents });
  }
  return {
    summary: { name, repos: [`/work/${name}`], workingRepo: `/work/${name}`, state: "running" },
    routes: [
      ...(pane ? [] : stateCoordinatorRoutes(name, state, projectBus)),
      ...projectUi.routes,
      ...emptyCoordinatorRoutes(name, projectBus),
      // MET-1081: the Workflow reads follow the state: they hang, fail, or show version 1.
      ...(pane
        ? []
        : state === "loading" || state === "error"
          ? demoWorkflowRoutes(demoWorkflowHistory(), state)
          : state === "empty"
            ? builtInWorkflow()
            : demoWorkflowRoutes()),
      // The team rows and roles the Team's menus read: the same scratch config as harnessd.
      ...loopApi.filter((r) => r.method === "GET" && ["/api/team", "/api/roles"].includes(r.path)),
      { method: "GET", path: "/api/loop", handler: () => loopState },
      {
        method: "GET",
        path: "/api/issues/:key",
        handler: ({ params }) => detail(decodeURIComponent(params?.key ?? "")),
      },
      // MET-1069: the Docs reads follow the state too: they hang or fail, or list nothing.
      ...emptyDocsRoutes(name).map(
        (route): Route =>
          pane || (state !== "loading" && state !== "error")
            ? route
            : {
                ...route,
                handler: () => {
                  if (state === "loading") return never();
                  throw new HttpError(503, "docs_down", "the repo could not be read");
                },
              },
      ),
    ],
  };
}

/**
 * A Project the add flow can create at runtime (MET-411): its loop builds in setup, its
 * key route saves or refuses, and its Start runs the checks. Nothing starts on its own.
 */
const projectKeys = new Map<string, string>();
function runtimeProject(
  name: string,
  repos: string[],
  taskSource: "linear" | "markdown",
): DemoProject {
  const projectBus = createEventBus({ instanceId: `demo-${name}` });
  let state: "running" | "setup" = "setup";
  const idleLoop: LoopSnapshot = {
    lastPollAt: null,
    runs: [],
    blocked: [],
    limits: [],
    usage: {},
  };
  const idleAgents = agentsView(config, idleLoop, chainContext());
  const projectUi = createUiApi({
    bus: projectBus,
    board: createBoardSource({ read: async () => [], loop: () => idleLoop }),
    agents: () => idleAgents,
    logs,
    publishLogs: false,
    studio: async () => ({ lanes: [], merges: [], at: new Date().toISOString() }),
  });
  const blocking = () =>
    state === "setup" && taskSource === "linear" && !projectKeys.has(name) ? ["linear.key"] : [];
  const loopState = (): LoopView => ({
    state,
    blocking: blocking(),
    repo: name,
  });
  const summary: ProjectSummary = {
    name,
    repos,
    workingRepo: repos[0] ?? "",
    state,
  };
  const publish = bus.publish.bind(bus);
  bus.publish = (event) => {
    publish(event);
    if (["pause", "log", "job", "recheck", "projects"].includes(event.type))
      projectBus.publish(event);
  };
  projectBus.publish({ type: "pause", data: paused });
  projectBus.publish({ type: "loop", data: loopState() });
  projectBus.publish({ type: "agents", data: idleAgents });
  const own: Route[] = [
    ...projectUi.routes,
    ...builtInWorkflow(),
    { method: "GET", path: "/api/loop", handler: () => loopState() },
    {
      method: "GET",
      path: "/api/coordinator/state",
      handler: (): CoordinatorStateView => ({ state: "idle", openCount: 0 }),
    },
    {
      method: "GET",
      path: "/api/coordinator/messages",
      handler: ({ query }) => ({
        threadId: query?.get("threadId") || `demo-${name}`,
        version: 1,
        items: [],
      }),
    },
    ...projectThreadRoutes(`demo-${name}`, (threads) =>
      projectBus.publish({ type: "coordinator.threads", data: { threads } }),
    ),
    {
      method: "POST",
      path: "/api/start",
      handler: async () => {
        await sleep(400);
        const blockers = blocking();
        if (blockers.length > 0)
          throw new HttpError(409, "setup_incomplete", `Fix these first: ${blockers.join(", ")}.`);
        state = "running";
        summary.state = state;
        publishProjects();
        projectBus.publish({ type: "loop", data: loopState() });
        return loopState();
      },
    },
  ];
  return { summary, routes: [...own, ...emptyDocsRoutes(name)] };
}

const demoProjects: DemoProject[] =
  projectCount <= 0
    ? []
    : [
        {
          summary: {
            name: "harnessd",
            repos: ["/work/harnessd"],
            workingRepo: "/work/harnessd",
            state: started ? "running" : "setup",
          },
          routes: loopApi,
        },
        ...(projectCount >= 2 ? [setupProject(projectCount >= 4)] : []),
        ...(projectCount >= 3 ? [liveProject("web")] : []),
        ...(projectCount >= 4 ? [waitingProject("landing")] : []),
        ...(viewStates
          ? [
              ...VIEW_STATES.map((state) => stateProject(state)),
              stateProject("loading", true),
              stateProject("error", true),
            ]
          : []),
      ];

/** The `projects` event after an add or a Start: the switcher and the All projects view follow. */
const publishProjects = (): void => {
  bus.publish({ type: "projects", data: { projects: demoProjects.map((p) => p.summary) } });
};
publishProjects();

/**
 * GET /api/projects, each Project route under /api/projects/:project/, and the old form:
 * with one Project it answers for it, with two it answers 409 project_required (docs/API.md).
 */
function projectApi(projects: DemoProject[]): Route[] {
  if (projects.length === 0) {
    return [
      ...loopApi,
      { method: "GET", path: "/api/projects", handler: () => ({ projects: [] }) },
    ];
  }
  const templates = loopApi.filter((r) => isProjectRoute(r.path));
  const find = (routes: Route[], template: Route) =>
    routes.find((r) => r.method === template.method && r.path === template.path);
  const scoped = templates.map(
    (template): Route => ({
      method: template.method,
      path: `/api/projects/:project${template.path.slice("/api".length)}`,
      handler: (request) => {
        const { project: name = "", ...params } = request.params ?? {};
        const target = projects.find((p) => p.summary.name === name);
        if (target === undefined) {
          throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
        }
        const route = find(target.routes, template);
        if (route === undefined) throw new HttpError(404, "not_found", "no route");
        return route.handler({ ...request, params });
      },
    }),
  );
  const old = templates.map(
    (template): Route => ({
      ...template,
      handler: (request) => {
        if (projects.length >= 2) {
          const names = projects.map((p) => p.summary.name);
          return new JsonResult(409, {
            error: "project_required",
            message: `Name a Project. Projects: ${names.join(", ")}.`,
            projects: names,
          });
        }
        return template.handler(request);
      },
    }),
  );
  // The Project's own settings reads (MET-410 review R1): the demo answers with the same
  // synthetic checks and workspace task source for every Project.
  const settings = ["/api/status", "/api/task-source"].flatMap((path): Route[] => {
    const route = loopApi.find((r) => r.method === "GET" && r.path === path);
    if (route === undefined) return [];
    return [
      {
        method: "GET",
        path: `/api/projects/:project${path.slice("/api".length)}`,
        handler: (request) => {
          const { project: name = "" } = request.params ?? {};
          if (!projects.some((p) => p.summary.name === name)) {
            throw new HttpError(
              404,
              "unknown_project",
              `harnessd runs no Project named "${name}".`,
            );
          }
          return route.handler({ ...request, params: {} });
        },
      },
    ];
  });
  // MET-1037: the value sources for Settings' labels. A fixed map: the global layer sets the
  // port, the Project sets the task source and the Linear mapping (D-098), and the repo's
  // config.toml overrides backend's harness and model, so the override line shows.
  const agentNames = ["coordinator", "frontend", "reviewer", "backend", "qa", "docs"];
  const linearKeys = [
    "team_id",
    "project",
    "milestone",
    "area_labels",
    "adopted_at",
    ...["backlog", "ready", "in_progress", "in_review", "done", "needs_input", "canceled"].map(
      (state) => `states.${state}`,
    ),
  ];
  const harnessBins = ["claude-code", "codex", "opencode"].map((h) => `harnesses.${h}.bin`);
  const sources: Route[] = [
    {
      method: "GET",
      path: "/api/config/sources",
      handler: () => ({
        sources: {
          "daemon.port": "global",
          ...Object.fromEntries(harnessBins.map((key) => [key, "default"])),
        },
      }),
    },
    {
      method: "GET",
      path: "/api/projects/:project/config/sources",
      handler: (request) => {
        const { project: name = "" } = request.params ?? {};
        if (!projects.some((p) => p.summary.name === name)) {
          throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
        }
        return {
          sources: {
            task_source: "project",
            "limits.token_budget.S": "project",
            "limits.token_budget.M": "default",
            "limits.cached_token_weight": "default",
            ...Object.fromEntries(linearKeys.map((key) => [`linear.${key}`, "project"])),
            ...Object.fromEntries(
              agentNames.flatMap((agent) => [
                [`agents.${agent}.role`, "default"],
                [`agents.${agent}.harness`, agent === "backend" ? "repo" : "project"],
                [`agents.${agent}.model`, agent === "backend" ? "repo" : "default"],
              ]),
            ),
          },
        };
      },
    },
  ];
  // MET-411: POST /api/projects adds a Project while the daemon runs, with the daemon's
  // refusals the dialog shows inline, and the Project's own write-only key route.
  const names = (): string[] => projects.map((p) => p.summary.name);
  const add: Route[] = [
    {
      method: "GET",
      path: "/api/projects",
      handler: () => ({ projects: projects.map((p) => p.summary) }),
    },
    {
      method: "POST",
      path: "/api/projects",
      handler: async ({ body }) => {
        await sleep(600);
        if (typeof body !== "object" || body === null || Array.isArray(body))
          throw new HttpError(400, "invalid_body", "the body is not an object");
        const raw = body as Record<string, unknown>;
        for (const key of Object.keys(raw))
          if (!["name", "repos", "taskSource", "linear"].includes(key))
            throw new HttpError(400, "invalid_body", `unknown key "${key}"`);
        const name = raw.name;
        if (typeof name !== "string" || !isProjectName(name))
          throw new HttpError(
            400,
            "invalid_body",
            "name must use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit",
          );
        const repos = raw.repos;
        if (!Array.isArray(repos) || repos.length === 0)
          throw new HttpError(400, "invalid_body", "repos must list at least one repo");
        for (const repo of repos)
          if (typeof repo !== "string" || !repo.startsWith("/"))
            throw new HttpError(400, "invalid_body", "each repo must be an absolute path");
        const taskSource = raw.taskSource;
        if (taskSource !== "linear" && taskSource !== "markdown")
          throw new HttpError(400, "invalid_body", 'taskSource must be "linear" or "markdown"');
        if (taskSource === "markdown" && raw.linear !== undefined)
          throw new HttpError(400, "invalid_body", 'linear is only for taskSource "linear"');
        if (taskSource === "linear") {
          const linear = raw.linear;
          if (typeof linear !== "object" || linear === null)
            throw new HttpError(400, "invalid_body", 'taskSource "linear" needs linear.teamId');
          if (typeof (linear as { teamId?: unknown }).teamId !== "string")
            throw new HttpError(400, "invalid_body", 'taskSource "linear" needs linear.teamId');
        }
        if (names().includes(name))
          throw new HttpError(
            409,
            "project_exists",
            `harnessd already runs a Project named "${name}".`,
          );
        const taken = repos.findIndex((repo: string) =>
          projects.some((p) => p.summary.repos.includes(repo)),
        );
        if (taken !== -1)
          throw new HttpError(
            409,
            "repo_in_project",
            `${repos[taken]} is already in Project ${
              projects.find((p) => p.summary.repos.includes(repos[taken]))?.summary.name
            }`,
          );
        const bad = repos.findIndex((repo: string) => repo.includes("not-a-repo"));
        if (bad !== -1)
          throw new HttpError(400, "not_a_repo", `${repos[bad]} is not a git work tree`);
        const project = runtimeProject(
          name,
          [...(repos as string[])],
          taskSource as "linear" | "markdown",
        );
        projects.push(project);
        publishProjects();
        return new JsonResult(201, project.summary);
      },
    },
    {
      method: "POST",
      path: "/api/projects/:project/secrets/linear.api_key",
      handler: async ({ params, body }) => {
        await sleep(500);
        const name = String(params?.project ?? "");
        const value = String((body as { value?: unknown } | undefined)?.value ?? "");
        if (!names().includes(name))
          throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
        // A key that contains "bad" is refused, so the dialog's key-failed state can be driven.
        if (value.includes("bad"))
          throw new HttpError(
            500,
            "key_refused",
            "the secret store refused the write for a key that contains 'bad'",
          );
        projectKeys.set(name, value);
        return {
          secret: {
            project: name,
            id: "linear.api_key",
            set: true,
            source: "saved (Project)",
            stored: true,
          },
          checks: [],
        };
      },
    },
    // MET-461: the first Project's Linear mapping is adopted, with 'Todo' as Ready and
    // 'Blocked' as Needs input; any other Project waits for the owner's confirmation.
    // Propose again answers 202, or 409 busy with --busy, as when a chat turn runs.
    {
      method: "GET",
      path: "/api/projects/:project/linear/adoption",
      handler: ({ params }) => {
        const name = String(params?.project ?? "");
        if (!names().includes(name))
          throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
        if (name !== names()[0]) return { team_id: "DOC", adopted: false };
        return {
          team_id: TEAM.key,
          project: "Web app",
          milestone: "v0.2",
          states: { ready: "Todo", needs_input: "Blocked" },
          area_labels: ["frontend", "backend", "docs"],
          adopted_at: new Date(Date.now() - 2 * 24 * 3_600_000).toISOString(),
          adopted: true,
        };
      },
    },
    {
      method: "POST",
      path: "/api/projects/:project/linear/propose",
      handler: async ({ params }) => {
        await sleep(400);
        const name = String(params?.project ?? "");
        if (!names().includes(name))
          throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
        if (busy) throw new HttpError(409, "busy", "The coordinator is busy; a chat turn runs.");
        return new JsonResult(202, { accepted: true });
      },
    },
    {
      method: "POST",
      path: "/api/projects/:project/secrets/linear.api_key/remove",
      handler: ({ params }) => {
        const name = String(params?.project ?? "");
        projectKeys.delete(name);
        return {
          secret: { project: name, id: "linear.api_key", set: false, source: null, stored: false },
          checks: [],
        };
      },
    },
  ];
  return [
    ...add,
    ...scoped,
    ...old,
    ...settings,
    ...sources,
    ...loopApi.filter((r) => !isProjectRoute(r.path)),
  ];
}

/** POST /api/demo/long-stream (MET-1025): plays docs-site's scripted reply; 409 while one plays. */
const demoRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/demo/long-stream",
    handler: () => {
      if (playLongStream === undefined)
        throw new HttpError(404, "not_found", "Start the demo with --projects 2 for docs-site.");
      // The reply plays in the background; the answer comes at once.
      if (!playLongStream())
        throw new HttpError(409, "busy", "The scripted reply is already playing.");
      return new JsonResult(202, { playing: true });
    },
  },
];

if (flag("long-stream") && playLongStream !== undefined) {
  const play = playLongStream;
  setTimeout(() => {
    play();
    setInterval(play, 30_000);
  }, 3_000);
}

/**
 * --fault (MET-1069): the global reads Logs and Settings make, before every other route, so
 * the first match answers. Loading never answers; error fails as a daemon read would.
 */
const faultRoutes: Route[] =
  fault === undefined
    ? []
    : ["/api/logs", "/api/status", "/api/harnesses"].map(
        (path): Route => ({
          method: "GET",
          path,
          handler: () => {
            if (fault === "loading") return new Promise<never>(() => undefined);
            throw new HttpError(503, "demo_fault", "the daemon could not read it");
          },
        }),
      );

const daemon = await startDaemon({
  port,
  pause,
  routes: [
    ...faultRoutes,
    ...demoRoutes,
    ...projectApi(demoProjects),
    ...(await staticRoutes(UI_DIR)),
  ],
});
console.log(`harnessd demo: ${daemon.url} (synthetic data${staticMode ? ", static" : ""})`);
