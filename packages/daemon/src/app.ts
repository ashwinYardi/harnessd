// The daemon's app: every object and every route that `harnessd run` serves (MET-281). The
// CLI passes its seams in, then starts the HTTP server with `routes`. See docs/ARCHITECTURE.md.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AddProjectRequest,
  type AgentsSnapshot,
  type BoardSnapshot,
  CHARACTERS,
  ConfigError,
  type HarnessAdapter,
  type HarnessId,
  type HarnessLimit,
  type HoldEndAnswer,
  isTaskSourceId,
  type LinearConfig,
  type LoopView,
  type MergedConfig,
  type MetricsView,
  resolveTaskSource,
  type ServerEvent,
  type StudioSnapshot,
  type TaskSourceId,
} from "@harnessd/shared";
import { parse as parseToml } from "smol-toml";
import {
  AGY_CAPABILITIES,
  agyHome,
  createAntigravityAdapter,
  createAntigravityChatSession,
} from "./adapters/antigravity.ts";
import { createClaudeCodeAdapter } from "./adapters/claude-code.ts";
import { createCodexAdapter } from "./adapters/codex.ts";
import { createGrokAdapter } from "./adapters/grok.ts";
import { createLimitReader, harnessLimitSources, type LimitReader } from "./adapters/limit-read.ts";
import { createOpenCodeAdapter } from "./adapters/opencode.ts";
import { saveMissingCharacters } from "./config/characters.ts";
import { findProjectForRepo, isProjectName, loadConfigForRepo } from "./config/project.ts";
import { loadConfigSources } from "./config/sources.ts";
import { TeamEditError } from "./config/team.ts";
import {
  createFilePauseStore,
  createPauseController,
  type PausableLoop,
  type PauseControl,
  type PauseState,
  type PauseStore,
} from "./control/pause.ts";
import {
  type CoordinatorChat,
  coordinatorRoutes,
  createCoordinatorChat,
} from "./coordinator/chat.ts";
import { createChatNoticeSink } from "./coordinator/chat-notices.ts";
import {
  createClaudeChatSession,
  createCodexChatSession,
  createOpenCodeChatSession,
} from "./coordinator/chat-session.ts";
import { openThreadStore } from "./coordinator/chat-store.ts";
import {
  type CoordinatorStatePublisher,
  createCoordinatorStatePublisher,
} from "./coordinator/coordinator-state.ts";
import {
  createFileHoldStore,
  type Holds,
  importLegacyHolds,
  legacyHoldFiles,
} from "./coordinator/holds.ts";
import { activeLimits } from "./coordinator/limits.ts";
import {
  type CoordinatorLoop,
  createCoordinatorLoop,
  HoldImportPendingError,
  type LoopClock,
  type LoopSnapshot,
} from "./coordinator/loop.ts";
import {
  createFileMetricsStore,
  createLinearTickMetrics,
  createMetricsRecorder,
} from "./coordinator/metrics.ts";
import {
  createQuestionAnswerer,
  createQuestionFeed,
  type QuestionFeed,
} from "./coordinator/questions.ts";
import { createScheduler } from "./coordinator/scheduler.ts";
import type { SlackFetch } from "./coordinator/slack.ts";
import { createFileLoopStore } from "./coordinator/state.ts";
import { createVisibility, type Visibility } from "./coordinator/visibility.ts";
import { docsReader, docsRoots } from "./docs/docs.ts";
import { docsRoutes } from "./docs/routes.ts";
import { createGhCli, type GitHub } from "./github/client.ts";
import {
  adoptionConflicts,
  createAdoptionStates,
  linearAdoptionView,
  parseLinearAdoptBody,
  prepareLinearAdoption,
  repoLinearConfig,
  repoTaskSourceConflict,
  validateLinearAdoption,
  writeLinearAdoption,
} from "./linear/adopt.ts";
import type { ListReadyOptions } from "./linear/client.ts";
import { LinearClient, LinearError } from "./linear/client.ts";
import { surveyWorkspace } from "./linear/survey.ts";
import { addProject } from "./project/add.ts";
import {
  createLoopGroup,
  createQueueClaims,
  createTeamAliases,
  isProjectCheck,
  type LoopGroup,
  type ProjectLoopSpec,
  planProjectLoops,
  projectLoopSpec,
  projectPrefix,
  projectRepos,
  type QueueReservation,
  type QueueScope,
  queueScope,
  SHARED_SOURCE_CHECK,
  samePath,
  sameQueue,
  sharedSourceMessage,
  sharedSourceOwners,
} from "./project/loops.ts";
import { repoNameFor } from "./project/migrate.ts";
import { type ProjectSummary, projectRoutes } from "./project/routes.ts";
import { secretRoutes } from "./secrets/routes.ts";
import { createSecretStore, SecretError, type SecretStore } from "./secrets/store.ts";
import type { SelfUpdateRunner } from "./selfupdate/detect.ts";
import type { SelfUpdater } from "./selfupdate/index.ts";
import { createBoardWriter, issueRoutes, withLinearErrors } from "./server/board-writer.ts";
import { type BodySpec, parseBody } from "./server/body.ts";
import { createEventHub, type EventBus } from "./server/events.ts";
import { createLogBuffer, type LogBuffer } from "./server/logs.ts";
import { HttpError, JsonResult, type Route } from "./server/router.ts";
import { staticRoutes } from "./server/static.ts";
import {
  agentsView,
  type BoardReader,
  createBoardSource,
  createUiApi,
  streamOf,
  type UiApi,
} from "./server/ui.ts";
import {
  createWriteQueue,
  emptyBody,
  MODEL_CHECK_PATH,
  type ModelCheckRun,
  type SetupRunner,
  setupRoutes,
} from "./setup/routes.ts";
import { workflowRoutes } from "./setup/workflow-routes.ts";
import { statusRoutes } from "./status/route.ts";
import {
  type Check,
  harnessSetupSpec,
  isBlocking,
  locateHarness,
  type StatusOptions,
} from "./status/status.ts";
import { folderDialogRoutes } from "./system/folder-dialog.ts";
import {
  defaultTaskSources,
  linearScope,
  type TaskSourceEntry,
  type TaskSourceRegistry,
} from "./tasks/registry.ts";
import type { TaskSource } from "./tasks/source.ts";
import { createGitWorktrees } from "./worktrees/index.ts";

/** The fallback after the secret store (D-030). Read at the edge only; never logged. */
export const LINEAR_API_KEY_ENV = "LINEAR_API_KEY";

/** Runs the status checks. Tests replace it to fake the machine. */
export type RunChecks = (options: StatusOptions) => Promise<Check[]>;

/** Why the loop is not built: the check it stands for, and the line that names the fix. */
export interface LoopBlocker {
  ready: false;
  check: "linear.key" | "linear.team" | "tasks.source" | "tasks.source.shared" | "config";
  message: string;
}

/** What the loop is built from, once nothing blocks it. */
export interface LoopReady {
  ready: true;
  config: MergedConfig;
  /** The selected task source (D-087). */
  source: string;
  /** The Linear team and scope; undefined for a source other than Linear. */
  teamId: string | undefined;
  team: ListReadyOptions | undefined;
}

export type LoopReadiness = LoopBlocker | LoopReady;

/**
 * Says what blocks the loop: the config, then for the Linear source the key and
 * linear.team_id, or for any source with no registered factory, tasks.source (D-087). A
 * source other than Linear needs no Linear key or team. It builds no source, notifier or
 * loop, so it is safe to run on each read.
 */
export async function findLoopBlocker(deps: {
  repoDir: string;
  globalDir: string;
  secrets: SecretStore;
  taskSources?: TaskSourceRegistry;
  /** The Project whose own Linear key comes first (MET-409); unset for the legacy loop. */
  project?: string;
}): Promise<LoopReadiness> {
  const { repoDir, globalDir, secrets } = deps;
  const blocked = (check: LoopBlocker["check"], message: string): LoopBlocker => ({
    ready: false,
    check,
    message,
  });
  let config: MergedConfig | undefined;
  let configError: string | undefined;
  try {
    config = await loadConfigForRepo({ globalDir, repoDir });
  } catch (e) {
    configError = (e as Error).message;
  }
  const source = config ? resolveTaskSource(config) : "linear";
  if (source === "linear") {
    // The Project's own key, then the saved value or reference, then LINEAR_API_KEY (D-030).
    try {
      if ((await secrets.value("linear.api_key", deps.project)) === undefined) {
        return blocked(
          "linear.key",
          `No Linear key is saved and ${LINEAR_API_KEY_ENV} is not set. Paste a Linear personal API key in Settings, Connections, Linear.`,
        );
      }
    } catch (e) {
      if (e instanceof SecretError || e instanceof ConfigError) {
        return blocked("linear.key", `Linear key: ${e.message}`);
      }
      throw e;
    }
  }
  if (config === undefined) return blocked("config", configError ?? "the config did not load");
  if (!(deps.taskSources ?? defaultTaskSources()).has(source)) {
    return blocked(
      "tasks.source",
      `${source} source is not built yet. Set [linear] team_id, or task_source = "linear", in .harnessd/config.toml.`,
    );
  }
  if (source !== "linear")
    return { ready: true, config, source, teamId: undefined, team: undefined };
  const team = linearScope(config);
  if (team === undefined) {
    return blocked(
      "linear.team",
      'linear.team_id is not set. Add it to .harnessd/config.toml under [linear], e.g. team_id = "MET".',
    );
  }
  return { ready: true, config, source, teamId: team.teamId, team };
}

/**
 * The harness adapters the loop dispatches to, by `agents.<name>.harness`.
 * The path set in Settings → Harnesses wins over HARNESSD_<HARNESS>_BIN and PATH.
 * `--permission-mode` is a Claude Code flag; Codex runs use their own sandbox flags (D-032),
 * and OpenCode runs use --auto (D-036).
 */
export function harnessAdapters(
  config: MergedConfig,
  permissionMode: string,
  globalDir?: string,
): Partial<Record<HarnessId, HarnessAdapter>> {
  const claudeBin = config.harnesses["claude-code"]?.bin;
  const codexBin = config.harnesses.codex?.bin;
  const openCodeBin = config.harnesses.opencode?.bin;
  const agyBin = config.harnesses.antigravity?.bin;
  const grokBin = config.harnesses.grok?.bin;
  return {
    "claude-code": createClaudeCodeAdapter({
      permissionMode,
      ...(claudeBin ? { bin: claudeBin } : {}),
    }),
    codex: createCodexAdapter(codexBin ? { bin: codexBin } : {}),
    opencode: createOpenCodeAdapter(openCodeBin ? { bin: openCodeBin } : {}),
    antigravity: createAntigravityAdapter({
      home: agyHome(globalDir),
      ...(agyBin ? { bin: agyBin } : {}),
    }),
    grok: createGrokAdapter({
      ...(grokBin ? { bin: grokBin } : {}),
      ...(globalDir === undefined ? {} : { sessionsDir: join(globalDir, "grok-sessions") }),
    }),
  };
}

/**
 * The harness ids a hold can be on: each one `harnessAdapters` builds an adapter for
 * (MET-399). Any other id is 404 not_found.
 */
export const HOLD_HARNESSES: readonly HarnessId[] = [
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "grok",
];

function holdHarness(raw: string | undefined): HarnessId {
  if (raw === undefined || !(HOLD_HARNESSES as readonly string[]).includes(raw)) {
    throw new HttpError(404, "not_found", "harnessd has no harness by that id that can hold.");
  }
  return raw as HarnessId;
}

/** The empty loop view a page reads in setup. */
/** The harness cli and auth check states, as one string to compare two check sets. */
function harnessCheckStates(checks: readonly Check[] | undefined): string {
  return JSON.stringify(
    (checks ?? [])
      .filter((c) => /^harness\.[^.]+\.(cli|auth)$/.test(c.id))
      .map((c) => [c.id, c.state])
      .sort(),
  );
}

const EMPTY_SNAPSHOT: LoopSnapshot = {
  lastPollAt: null,
  runs: [],
  blocked: [],
  limits: [],
  usage: {},
};

/** What the app needs from the CLI. Every seam the loop had before MET-281 stays here. */
export interface AppDeps {
  /** Absolute workspace path. */
  repoDir: string;
  /** The harnessd home. */
  globalDir: string;
  env: NodeJS.ProcessEnv;
  /** The config the port read found; the agents view uses it while the loop is in setup. */
  config: MergedConfig;
  characterRandom?: () => number;
  /** The status options without a secret store; createApp adds its one store (D-030). */
  status: StatusOptions;
  /** Runs the status checks. */
  checks: RunChecks;
  /** Startup retries for checks of other working repos. */
  startChecks?: RunChecks;
  /** Prints one log line. createApp keeps the same line for the UI (MET-18). */
  log: (line: string) => void;
  /** The GitHub client. Default: the `gh` CLI in the workspace (D-002). */
  github?: GitHub;
  /**
   * `--interval <seconds>` when the owner passed it. Unset: the loop's active/idle schedule
   * (30 s busy, 120 s idle; D-094). The CLI default stays unset so it does not pin 30 s.
   */
  intervalMs?: number;
  /** The loop, board and stream timers; a test passes a fake clock (D-094). */
  clock?: LoopClock;
  /** The board poll and cache time of each open stream. Default BOARD_TTL_MS; tests shorten it. */
  boardPollMs?: number;
  /** `--permission-mode`; a Claude Code flag (D-032, D-036). */
  permissionMode: string;
  /** The built UI. The CLI passes `io.uiDir ?? UI_DIR`. */
  uiDir: string;
  /** The Linear client. Default: one that reads the saved key on each request. */
  linear?: TaskSource;
  /** The registered task sources. Default: Linear only (D-087). */
  taskSources?: TaskSourceRegistry;
  /** Slack posts go through it. Default globalThis.fetch. */
  fetch?: SlackFetch;
  /** Runs the fixed setup commands (install, update, sign in). Default: the real machine. */
  setupRunner?: SetupRunner;
  /** Runs the model check's test turn (MET-1040). Default: the harness's own adapter. */
  modelCheckRun?: ModelCheckRun;
  /** Runs the startup self-update checks. Default: the real machine. */
  selfUpdateRunner?: SelfUpdateRunner;
  /** Resolves when the loop should stop. Default: the CLI uses SIGINT or SIGTERM. */
  stopSignal?: () => Promise<string>;
  /** The running daemon's own CLI bin.js. Default: `process.argv[1]` via realpath. */
  cliBin?: string;
  /** Rebuilds and restarts harnessd after a merge into its own repo (MET-63). */
  selfUpdater?: SelfUpdater;
  /** The live limit reader (MET-353). Default: the installed CLIs' own no-token reads. */
  limits?: LimitReader;
  /**
   * Builds one Project loop's harness adapters. Default, or when it returns undefined:
   * `harnessAdapters` with the binaries the Project's checks resolve. Tests pass fakes with
   * controllable run ends (MET-406).
   */
  adapters?: (
    project: { name: string; repoDir: string },
    config: MergedConfig,
  ) => Partial<Record<HarnessId, HarnessAdapter>> | undefined;
}

/** One Project loop as the CLI sees it (MET-406). */
export interface ProjectLoopView {
  name: string;
  /** The working repo. */
  repoDir: string;
  projectDir?: string;
  /** True for the Project the old routes serve. */
  primary: boolean;
  state: "running" | "setup";
  /** What keeps it in setup; empty while it runs. */
  blocking: string[];
}

/** One Project's startup blockers (MET-406). */
export interface ProjectStartBlockers {
  name: string;
  /** The blocking check ids; empty when nothing keeps the Project in setup. */
  blocking: string[];
  /** The detail of the Project's own blocker, such as a missing key or a shared source. */
  message?: string;
}

/** What `createApp` builds for one daemon. */
export interface DaemonApp {
  /** Every route, except the pause routes and /health. The pages join at `begin`. */
  routes: Route[];
  /** The loop of the primary Project (the cwd repo's, else the first), or undefined in setup. */
  loop: () => CoordinatorLoop | undefined;
  /** Every running Project loop, driven as one (MET-406). */
  loops: LoopGroup;
  /** The Project loops this daemon runs, in name order, and each one's setup state. */
  projects: () => ProjectLoopView[];
  /** The Slack summary of every running Project loop. */
  visibilities: () => Visibility[];
  /** The task source of the running loop, or undefined in setup. */
  linear: () => TaskSource | undefined;
  /** The harness adapters of the running loop, or undefined in setup. */
  adapters: () => Partial<Record<HarnessId, HarnessAdapter>> | undefined;
  /** The board source of the running loop, or undefined in setup. */
  board: () => BoardReader | undefined;
  /** The Slack summary of the running loop, or undefined in setup. */
  visibility: () => Visibility | undefined;
  /** The Linear team of the running loop, or undefined in setup. */
  teamId: () => string | undefined;
  /** The pause flag and the live loop. */
  pause: PauseControl;
  /** Resolves when Start has built the loop. */
  started: Promise<void>;
  /** The Start route: checks, then builds the loop or answers 409 (D-026). */
  start: () => Promise<LoopView>;
  /**
   * Reads each Project's readiness after the self-update work and builds its loop from that
   * one read. `owner` names the Project whose working repo is the install clone (D-033);
   * default the primary Project. It answers the primary Project's readiness.
   */
  prepare: (selfUpdater?: SelfUpdater, owner?: string) => Promise<LoopReadiness>;
  /**
   * What keeps each Project in setup at startup, in name order, from the start checks and
   * each Project's own checks after their retries (D-026, D-042). An empty `blocking` means
   * the Project can start. `begin` reuses this read for the same start checks.
   */
  startBlockers: (startChecks: readonly Check[]) => Promise<ProjectStartBlockers[]>;
  /** Reads the built UI, saves the start checks and starts the loop when nothing blocks it. */
  begin: (startChecks: readonly Check[]) => Promise<void>;
  /** The one secret store, shared by the checks, the Linear client and Settings (D-030). */
  secrets: SecretStore;
  /** The status options with the one secret store. The start checks use these. */
  options: StatusOptions;
  /** The live log. */
  logs: LogBuffer;
  /** The coordinator chat's thread and session (MET-309). */
  chat: CoordinatorChat;
  /** Prints one line and keeps it for the UI. */
  log: (line: string) => void;
  /** The GitHub client: the injected one, or the `gh` CLI in the workspace. */
  github: GitHub;
  /** The startup self-update runner the CLI passed, if any. */
  selfUpdateRunner: SelfUpdateRunner | undefined;
  /** The stop signal the CLI passed, if any. */
  stopSignal: (() => Promise<string>) | undefined;
  /** True when `begin` read at least one built page. */
  hasUi: boolean;
  /** Stops the UI polling. Open streams end when the daemon closes. */
  close: () => void;
}

/** What the loop is built from, once nothing blocks it. */
interface Built {
  loop: CoordinatorLoop;
  linear: TaskSource;
  adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  team: ListReadyOptions | undefined;
  teamId: string | undefined;
  config: MergedConfig;
  visibility: Visibility;
  /**
   * The task source and the config read that built it. The Ready queue this loop polls,
   * and so the queue it owns, comes from these two (D-087). `config` can move on with a
   * team save; these do not.
   */
  source: string;
  sourceConfig: MergedConfig;
}

const isBlocker = (value: Built | LoopBlocker): value is LoopBlocker => !("loop" in value);

/** The question the answer route writes to: the thread's own id, a uuid (MET-315). */
const QUESTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `:id` path parameter, or the route's 400 invalid_body. */
function parseQuestionId(params: Record<string, string> | undefined): string {
  const id = params?.id;
  if (id === undefined || !QUESTION_ID.test(id)) {
    throw new HttpError(400, "invalid_body", "the question id is invalid", {
      id: "Use the question card's own id.",
    });
  }
  return id;
}

const ANSWER_BODY: BodySpec = {
  answer: { type: "string", max: 65_535 },
  option: { type: "string", nonEmpty: true, max: 255 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

/** POST /api/coordinator/questions/:id/answer's body: an option or a free-text answer. */
function parseAnswerBody(body: unknown): {
  answer?: string;
  option?: string;
  idempotencyKey: string;
} {
  const value = parseBody(body, ANSWER_BODY);
  const out: { answer?: string; option?: string; idempotencyKey: string } = {
    idempotencyKey: value.idempotencyKey as string,
  };
  if (value.answer !== undefined) out.answer = value.answer as string;
  if (value.option !== undefined) out.option = value.option as string;
  return out;
}

/** One Project loop and everything it owns (MET-406). The routes read the primary unit. */
interface Unit {
  spec: ProjectLoopSpec;
  primary: boolean;
  /** The Project's stream on the one bus: its events carry the project field (MET-407). */
  bus: EventBus;
  /** The board, agents, studio and events routes of this Project. */
  ui: UiApi;
  repoName: string;
  github: GitHub;
  metrics: ReturnType<typeof createMetricsRecorder>;
  /** The last 60 Linear tick records, in memory only (MET-423, D-094). */
  linearMetrics: ReturnType<typeof createLinearTickMetrics>;
  active: Built | undefined;
  initial: Built | LoopBlocker | undefined;
  readinessState: LoopReadiness | undefined;
  /** True when this Project's own checks failed at the last check run: it claims no queue. */
  ownChecksBlocked: boolean;
  setupConfig: MergedConfig;
  setupBlocking: string[];
  /** Adapters built from setupConfig, so the adoption chat can run before the loop starts. */
  setupAdapters?: Partial<Record<HarnessId, HarnessAdapter>>;
  chat: CoordinatorChat;
  boardSource: ReturnType<typeof createBoardSource>;
  boardWriter: ReturnType<typeof createBoardWriter>;
  questionAnswerer: ReturnType<typeof createQuestionAnswerer>;
  coordinatorState: CoordinatorStatePublisher;
  agentsSnapshot: () => AgentsSnapshot;
  currentLoopView: () => LoopView;
  publishAgents: () => void;
  publishLoop: () => void;
  publishOnChange: () => void;
  publishStudio: (board?: BoardSnapshot) => Promise<StudioSnapshot>;
  /** Publishes the studio snapshot again soon, once the outstanding read ends. */
  requestStudio: () => void;
  buildLoop: (ready: LoopReadiness) => Promise<Built | LoopBlocker>;
  close: () => void;
}

/** Builds every object and every route of one daemon. */
export async function createApp(deps: AppDeps): Promise<DaemonApp> {
  const logs = createLogBuffer();
  // The CLI prints each line; the app pushes the same line to the buffer of the UI.
  const log = (line: string) => {
    deps.log(line);
    logs.push(line);
  };
  // MET-406: the cwd's Project remains the primary view, even if it works in another repo.
  const specs = await planProjectLoops({ globalDir: deps.globalDir, repoDir: deps.repoDir, log });
  /** The Projects: every spec but the legacy loop's, which has no Project folder. */
  const projectNames = specs.filter((spec) => spec.projectDir !== undefined).map((s) => s.name);
  // One bus for every published event: pause, agents, loop, board and log (D-024, MET-264).
  // Each Project has its own stream on it, with its own seq and replay (MET-407).
  let setupJobFrames: () => ServerEvent[] = () => [];
  const hub = createEventHub({ projects: projectNames, connectState: () => setupJobFrames() });
  const bus = hub.root;
  // The log is global: each line goes out once, to every stream.
  const offLog = logs.subscribe((line) => bus.publish({ type: "log", data: line }));
  const pauseStore = createFilePauseStore(deps.globalDir);
  let publishedPause: string | undefined;
  /**
   * Publishes a pause state once. The routes, the self-update pause and every flag read
   * share it, so a CLI write to paused.json reaches open clients on the next read (R1).
   */
  const publishPause = (state: PauseState): void => {
    const json = JSON.stringify(state);
    if (json === publishedPause) return;
    publishedPause = json;
    bus.publish({ type: "pause", data: state });
  };
  /** Reads the flag through the one publisher, so an external write shows up. */
  const readPause = async (): Promise<PauseState> => {
    const state = await pauseStore.read();
    publishPause(state);
    return state;
  };
  /** The store every reader goes through: routes, the loop's tick and the self-update. */
  const watchedPauseStore: PauseStore = {
    read: readPause,
    pause: async (reason) => {
      const state = await pauseStore.pause(reason);
      publishPause(state);
      return state;
    },
    resume: async () => {
      const state = await pauseStore.resume();
      publishPause(state);
      return state;
    },
  };
  // D-014: one pause for every Project loop. Each loop joins this list when it starts.
  const loops: PausableLoop[] = [];
  const pause = createPauseController({
    store: watchedPauseStore,
    loops,
    onChange: publishPause,
  });
  const cwdProject = await findProjectForRepo(deps.globalDir, deps.repoDir).catch(() => undefined);
  const primaryIndex = Math.max(
    0,
    specs.findIndex((spec) => spec.projectDir === cwdProject?.dir),
  );
  const statusRepo = specs[primaryIndex]?.repoDir ?? deps.repoDir;
  const daemonConfig = (await samePath(statusRepo, deps.repoDir))
    ? deps.config
    : await loadConfigForRepo({ globalDir: deps.globalDir, repoDir: statusRepo }).catch(
        () => deps.config,
      );
  // One store for the loop, the checks and Settings, so they share the op cache (D-030).
  const secrets = createSecretStore({ globalDir: deps.globalDir, env: deps.env });
  // MET-353: one limit reader for the loop, the status check and Settings (D-078).
  const limits =
    deps.limits ??
    createLimitReader({
      sources: harnessLimitSources({
        env: deps.env,
        cwd: statusRepo,
        globalDir: deps.globalDir,
        config: () => loadConfigForRepo({ globalDir: deps.globalDir, repoDir: statusRepo }),
        ...(deps.status.isExecutable ? { isExecutable: deps.status.isExecutable } : {}),
        ...(deps.status.exec ? { exec: deps.status.exec } : {}),
      }),
    });
  const taskSources = deps.taskSources ?? defaultTaskSources();
  const options: StatusOptions = {
    ...deps.status,
    repoDir: statusRepo,
    secrets,
    limits,
    ...(deps.taskSources ? { taskSources: deps.taskSources } : {}),
    // Each linear.team check teaches the daemon a team's key and id (D-087, MET-406).
    onLinearTeam: (team) => {
      teamAliases.learn(team);
      deps.status.onLinearTeam?.(team);
    },
  };
  const teamAliases = createTeamAliases();
  /** One owner per Linear Ready queue, claimed when a loop starts (D-087). */
  const queueClaims = createQueueClaims(teamAliases);
  /** Two scopes that may poll one queue, with the latest team facts. */
  const sameScope = (a: QueueScope, b: QueueScope) => sameQueue(a, b, teamAliases);
  /** The queue a running loop owns: the one its task source was built to poll. */
  const ownedScope = (built: Built): QueueScope | undefined =>
    queueScope(built.source, built.sourceConfig);
  // D-092: one hold store and one scheduler per daemon. Every Project loop shares them.
  const holds = createFileHoldStore(deps.globalDir);
  /**
   * The one hold record every loop shares once it loaded it. The views read it directly, so
   * a Project whose loop has not ticked yet still shows a hold another Project started.
   */
  let sharedHolds: Holds | undefined;
  /**
   * Reads the shared record. A failed read is not kept: the store reads holds.json again on
   * the next call, so a later loop change loads it (MET-407 review R1).
   */
  const loadSharedHolds = (): Promise<void> =>
    holds.load().then(
      (record) => {
        sharedHolds = record;
      },
      () => undefined,
    );
  void loadSharedHolds();
  /** The holds in force from the shared record, or undefined before it loaded. */
  const sharedLimits = (): HarnessLimit[] | undefined =>
    sharedHolds === undefined ? undefined : activeLimits(sharedHolds, new Date());
  /** A loop's snapshot, with the holds in force from the shared record (MET-407 review R3). */
  const viewSnapshot = (loop: CoordinatorLoop): LoopSnapshot => {
    const snapshot = loop.snapshot();
    const limits = sharedLimits();
    return limits === undefined ? snapshot : { ...snapshot, limits };
  };
  /** The snapshot of a Project in setup: no runs, and the holds in force (D-092). */
  const setupSnapshot = (): LoopSnapshot => ({ ...EMPTY_SNAPSHOT, limits: sharedLimits() ?? [] });
  /** The setup loop view's holds: set only while a hold is in force. */
  const setupLimits = (): { limits?: HarnessLimit[] } => {
    const limits = sharedLimits() ?? [];
    return limits.length > 0 ? { limits } : {};
  };
  let globalLimits = {
    maxProjects: daemonConfig.limits.max_projects,
    maxRuns: daemonConfig.limits.max_runs,
  };
  /**
   * The adapter sets, by the binaries they launch. Each Project's harness binary is the path
   * its start checks find (locateHarness: its merged `[harnesses]` bin, then HARNESSD_*_BIN,
   * then PATH), so its runs launch the binary its checks passed. A binary the checks cannot
   * find falls back to the plain command name; its failed check keeps the Project in setup.
   * Projects with the same binaries share one set (MET-406).
   */
  const adapterSets = new Map<string, Partial<Record<HarnessId, HarnessAdapter>>>();
  const adaptersFor = async (
    config: MergedConfig,
  ): Promise<Partial<Record<HarnessId, HarnessAdapter>>> => {
    const harnesses = { ...config.harnesses };
    for (const harness of HOLD_HARNESSES) {
      const found = await locateHarness(harness, {
        config,
        env: deps.env,
        ...(deps.status.isExecutable ? { isExecutable: deps.status.isExecutable } : {}),
      });
      const bin =
        "path" in found
          ? found.path
          : harness === "antigravity"
            ? undefined
            : harnessSetupSpec(harness)?.bin;
      const { bin: _ignored, ...rest } = harnesses[harness] ?? {};
      harnesses[harness] = bin === undefined ? rest : { ...rest, bin };
    }
    const key = JSON.stringify(HOLD_HARNESSES.map((h) => harnesses[h]?.bin ?? null));
    let set = adapterSets.get(key);
    if (set === undefined) {
      set = harnessAdapters({ ...config, harnesses }, deps.permissionMode, deps.globalDir);
      adapterSets.set(key, set);
    }
    return set;
  };
  const scheduler = createScheduler({
    limits: () => globalLimits,
    // A change of the holders, a wait or the limits moves every Project's slot wait (MET-446).
    onChange: () => {
      for (const unit of units) unit.requestStudio();
    },
  });
  /** Sets the global caps; a change republishes every Project's studio snapshot (MET-446). */
  const setGlobalLimits = (limits: { max_projects: number; max_runs: number }): void => {
    const next = { maxProjects: limits.max_projects, maxRuns: limits.max_runs };
    if (next.maxProjects === globalLimits.maxProjects && next.maxRuns === globalLimits.maxRuns) {
      return;
    }
    globalLimits = next;
    scheduler.limitsChanged();
  };
  /** The latest status checks, held for the loop's harness order (D-048). Per daemon. */
  let latestChecks: readonly Check[] | undefined;
  let selfUpdater = deps.selfUpdater;
  let holdImport: Promise<void> | undefined;
  function importHolds(): Promise<void> {
    holdImport ??= legacyHoldFiles(
      deps.globalDir,
      cwdProject === undefined ? deps.repoDir : undefined,
    )
      .then((files) => importLegacyHolds(holds, files))
      .catch((error: unknown) => {
        holdImport = undefined;
        throw error;
      });
    return holdImport;
  }
  /** The Project whose working repo is the install clone (D-033); default the primary. */
  let updateOwner: string | undefined;
  /** The built page routes. createApp reads no UI file before the `--once` refusals. */
  let page: Route[] | undefined;
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const warnedCharacters = new Set<string>();
  const warnUnknownCharacters = (config: MergedConfig) => {
    for (const { character } of Object.values(config.agents)) {
      if (
        character === undefined ||
        warnedCharacters.has(character) ||
        CHARACTERS.some((preset) => preset.id === character)
      )
        continue;
      warnedCharacters.add(character);
      log(`warn: unknown teammate character ${JSON.stringify(character)}`);
    }
  };

  const units: Unit[] = [];
  /** The hold view last sent to every Project's stream (MET-407 review R3). */
  let publishedHolds: string | undefined;
  /**
   * A loop reported a change. When its holds differ from the ones last sent, every other
   * Project publishes its agents and loop views again: each reads the one hold store, so
   * each stream gets the new hold, or its end, at once (D-092).
   */
  const publishHolds = (from: Unit, loop: CoordinatorLoop): void => {
    const fanOut = (): void => {
      const json = JSON.stringify(viewSnapshot(loop).limits);
      if (json === publishedHolds) return;
      publishedHolds = json;
      // Every Project, running or in setup, with or without a harness switch to clear.
      for (const other of units) {
        if (other === from) continue;
        other.publishAgents();
        other.publishLoop();
      }
    };
    // A first read that failed is read again now; the reporting loop has loaded it.
    if (sharedHolds === undefined) void loadSharedHolds().then(fanOut);
    else fanOut();
  };
  // The shared manifest is recovered once before any loop starts work.
  let recoveringWorktrees: Promise<void> | undefined;
  const worktreeRoot = join(deps.globalDir, "worktrees");
  const group = createLoopGroup(() => units.flatMap((u) => (u.active ? [u.active.loop] : [])));
  /** The Slack prefix: the Project name with two or more Projects, else none (D-021). */
  const prefixFor = (name: string) => () => projectPrefix(name, specs.length);

  /** The owner loop's update record, while it waits or restarts (D-033). */
  const updateWaiting = (): boolean => {
    const owner = units.find((u) => u.spec.name === ownerName());
    const u = owner?.active?.loop.snapshot().selfUpdate;
    return u?.state === "pending" || u?.state === "applying";
  };
  const ownerName = (): string | undefined =>
    updateOwner ?? units[primaryIndex]?.spec.name ?? specs[primaryIndex]?.name;

  /**
   * The tasks.source.shared owners (D-087), one rule for readinessOf and the start checks: a
   * running loop's queue is the one its task source polls; any other Project's comes from
   * its config now, or from `known` when the caller just read it. A Project whose own checks
   * failed last time claims nothing, so it is no one's owner.
   */
  const sharedOwners = async (
    known: ReadonlyMap<Unit, QueueScope | undefined> = new Map(),
  ): Promise<Map<string, string>> => {
    const entries = await Promise.all(
      units.map(async (unit) => {
        const name = unit.spec.name;
        if (unit.active !== undefined) {
          return { name, key: ownedScope(unit.active), active: true };
        }
        if (known.has(unit)) {
          return { name, key: known.get(unit), eligible: !unit.ownChecksBlocked };
        }
        const config = await loadConfigForRepo({
          globalDir: deps.globalDir,
          repoDir: unit.spec.repoDir,
        }).catch(() => undefined);
        // A Project whose config does not load reads no source.
        if (config === undefined) return { name, key: undefined, eligible: false };
        return {
          name,
          key: queueScope(resolveTaskSource(config), config),
          eligible: !unit.ownChecksBlocked,
        };
      }),
    );
    return sharedSourceOwners(entries, sameScope);
  };

  /** Readiness of one Project: findLoopBlocker for its working repo, then tasks.source.shared. */
  const readinessOf = async (unit: Unit): Promise<LoopReadiness> => {
    const ready = await findLoopBlocker({
      repoDir: unit.spec.repoDir,
      globalDir: deps.globalDir,
      secrets,
      taskSources,
      ...(unit.spec.projectDir === undefined ? {} : { project: unit.spec.name }),
    });
    if (!ready.ready) return ready;
    const key = queueScope(ready.source, ready.config);
    if (key === undefined) return ready;
    const owner = (await sharedOwners(new Map([[unit, key]]))).get(unit.spec.name);
    if (owner === undefined) return ready;
    return { ready: false, check: SHARED_SOURCE_CHECK, message: sharedSourceMessage(owner) };
  };

  async function checksByProject(startChecks: readonly Check[], fresh: boolean, starting = false) {
    const run = starting ? (deps.startChecks ?? deps.checks) : deps.checks;
    const additional = await Promise.all(
      units.map(async (unit) => {
        if (unit.primary) return startChecks.filter((c) => isProjectCheck(c.id));
        return run({
          ...options,
          repoDir: unit.spec.repoDir,
          servingPort: true,
          freshWorktreeWrite: fresh,
          projectChecks: true,
        });
      }),
    );
    // A Project whose own checks fail claims no queue (D-026, D-087).
    for (const [index, unit] of units.entries()) {
      unit.ownChecksBlocked = (additional[index] ?? []).some(
        (c) => isProjectCheck(c.id) && isBlocking(c),
      );
    }
    const owners = await sharedOwners();
    const shared = units.map((unit): LoopBlocker | undefined => {
      if (unit.active !== undefined) return undefined;
      const owner = owners.get(unit.spec.name);
      return owner === undefined
        ? undefined
        : {
            ready: false,
            check: SHARED_SOURCE_CHECK,
            message: sharedSourceMessage(owner),
          };
    });
    const global = [
      ...startChecks.filter((c) => !isProjectCheck(c.id)),
      ...additional.flatMap((checks) => checks.filter((c) => c.id.startsWith("harness."))),
    ];
    const byId = new Map<string, Check>();
    for (const check of global) {
      if (!byId.has(check.id) || isBlocking(check)) byId.set(check.id, check);
    }
    return {
      global: [...byId.values()],
      shared,
      forUnit: (index: number) => [
        ...global,
        ...(additional[index] ?? []).filter((c) => isProjectCheck(c.id)),
      ],
    };
  }

  function blockingFor(checks: readonly Check[], blocker: LoopBlocker | undefined): string[] {
    return [
      ...new Set([
        ...(blocker ? [blocker.check] : []),
        ...checks.filter(isBlocking).map((c) => c.id),
      ]),
    ];
  }

  /**
   * Claims the queue `built` polls for `unit` (D-087), or answers the tasks.source.shared
   * blocker when another running loop owns a queue it may poll. The scope comes from the
   * config read that built the loop's task source, so the claim names the polled queue. The
   * claim is one synchronous step and runs right before `activate`, with no await between.
   */
  const claimQueue = (unit: Unit, built: Built): LoopBlocker | undefined => {
    const owner = queueClaims.claim(unit.spec.name, ownedScope(built));
    return owner === undefined
      ? undefined
      : { ready: false, check: SHARED_SOURCE_CHECK, message: sharedSourceMessage(owner) };
  };

  /**
   * Starts a built loop whose queue `claimQueue` claimed: it joins the pause list and, once
   * the CLI polls, polls too. The claim is released when the loops stop.
   */
  const activate = (unit: Unit, built: Built): void => {
    unit.active = built;
    unit.setupBlocking = [];
    loops.push(built.loop);
    if (group.polling()) built.loop.start();
  };

  /**
   * Builds one unit. `undo` gets one step per resource the unit opens (its chat, its pause
   * entry, its board poll), so a live add that fails can close them (review R1).
   */
  async function createUnit(
    spec: ProjectLoopSpec,
    index: number,
    undo: Array<() => void> = [],
  ): Promise<Unit> {
    const primary = index === primaryIndex;
    // MET-407: each Project publishes on its own stream; its events carry the project field.
    // A Project added while the daemon runs opens its stream here (MET-409).
    const unitBus = spec.projectDir === undefined ? bus : hub.addProject(spec.name);
    const projectDir = spec.projectDir;
    const inProject = projectDir === undefined ? {} : { projectDir };
    const loopClock = deps.clock;
    const unitLog =
      specs.length > 1
        ? (line: string) => log(line.startsWith(`${spec.name} `) ? line : `${spec.name}: ${line}`)
        : log;
    const github = deps.github ?? createGhCli({ cwd: spec.repoDir });
    // Per-ticket metrics (MET-288): built in setup too, so GET /api/metrics reads the file.
    const metrics = createMetricsRecorder({
      store: createFileMetricsStore(spec.repoDir, projectDir),
      log: unitLog,
    });
    // The Linear tick records GET /api/metrics reads; in memory only (MET-423, D-094).
    const linearMetrics = createLinearTickMetrics();
    const repoName = await repoNameFor(spec.repoDir);
    let setupConfig = daemonConfig;
    if (!primary) {
      setupConfig = await loadConfigForRepo({
        globalDir: deps.globalDir,
        repoDir: spec.repoDir,
      }).catch(() => deps.config);
    }
    // Filled in below; the closures read it through this holder.
    const unit = { spec, primary } as Unit;
    unit.bus = unitBus;
    unit.repoName = repoName;
    unit.github = github;
    unit.metrics = metrics;
    unit.linearMetrics = linearMetrics;
    unit.active = undefined;
    unit.initial = undefined;
    unit.readinessState = undefined;
    unit.ownChecksBlocked = false;
    unit.setupConfig = setupConfig;
    unit.setupBlocking = [];

    const runningLoop = () => unit.active?.loop;
    const runningLinear = () => unit.active?.linear;
    const runningAdapters = () => unit.active?.adapters;
    const runningTeam = () => unit.active?.team;
    const runningConfig = () => unit.active?.config ?? unit.setupConfig;

    unit.agentsSnapshot = (): AgentsSnapshot =>
      agentsView(runningConfig(), unit.active ? viewSnapshot(unit.active.loop) : setupSnapshot(), {
        checks: latestChecks,
        adapters:
          unit.active === undefined
            ? undefined
            : new Set(Object.keys(unit.active.adapters) as HarnessId[]),
      });

    /** The loop state as GET /api/loop shows it, without running the checks again. */
    unit.currentLoopView = (): LoopView => {
      const built = unit.active;
      if (built !== undefined) {
        const { limits, selfUpdate } = viewSnapshot(built.loop);
        const linear = built.loop.limitState?.();
        return {
          state: "running",
          blocking: [],
          repo: repoName,
          limits,
          ...(linear === undefined || Object.keys(linear).length === 0 ? {} : { linear }),
          ...(selfUpdate ? { selfUpdate } : {}),
        };
      }
      return { state: "setup", blocking: unit.setupBlocking, repo: repoName, ...setupLimits() };
    };

    unit.publishAgents = (): void => {
      unitBus.publish({ type: "agents", data: unit.agentsSnapshot() });
    };
    unit.publishLoop = (): void => {
      unitBus.publish({ type: "loop", data: unit.currentLoopView() });
    };
    let studioSnapshot: StudioSnapshot | undefined;
    let publishingStudio: Promise<StudioSnapshot> | undefined;
    function publishStudio(board?: BoardSnapshot): Promise<StudioSnapshot> {
      // Queue observations so concurrent board reads and loop callbacks cannot publish out of order.
      const previous = publishingStudio;
      const next = (async () => {
        await previous?.catch(() => undefined);
        const current = runningLoop();
        const source = boardSource.cached?.() ?? board ?? { fetchedAt: null, issues: [] };
        const read = (await current?.studio(source)) ?? {
          lanes: [],
          merges: [],
          at: new Date().toISOString(),
        };
        // The slot wait comes from the live admission view, only for a running loop (MET-446).
        const admission = current === undefined ? undefined : scheduler.admission(spec.name);
        const data: StudioSnapshot = { ...read };
        delete data.slotWait;
        if (admission?.waiting === true) data.slotWait = { holders: admission.holders };
        if (
          studioSnapshot !== undefined &&
          JSON.stringify([studioSnapshot.lanes, studioSnapshot.merges, studioSnapshot.slotWait]) ===
            JSON.stringify([data.lanes, data.merges, data.slotWait])
        ) {
          return studioSnapshot;
        }
        studioSnapshot = data;
        unitBus.publish({ type: "studio", data });
        return data;
      })();
      publishingStudio = next;
      return next;
    }
    unit.publishStudio = publishStudio;
    unit.requestStudio = () => requestStudio();

    let studioRequested = false;
    let observingStudio = false;
    function requestStudio(): void {
      studioRequested = true;
      if (observingStudio) return;
      observingStudio = true;
      void (async () => {
        while (studioRequested) {
          studioRequested = false;
          await publishStudio();
        }
      })()
        .catch((error: unknown) => unitLog(`Studio: ${String(error)}`))
        .finally(() => {
          observingStudio = false;
          if (studioRequested) requestStudio();
        });
    }

    /**
     * The loop changed: publish the agents and loop views, and the board from the cache. The
     * loop's own marks (agent, blocked, tokens) change the board without a Linear read (D-024).
     */
    unit.publishOnChange = (): void => {
      unit.publishAgents();
      unit.publishLoop();
      const board = boardSource.cached?.();
      if (board !== undefined) unitBus.publish({ type: "board", data: board });
    };

    /** The chat presence sink, built with the thread below and read lazily by the visibility. */
    let chatNotices: ReturnType<typeof createChatNoticeSink> | undefined;

    unit.buildLoop = async (ready: LoopReadiness): Promise<Built | LoopBlocker> => {
      if (!ready.ready) return ready;
      const { config, teamId, team, source: sourceId } = ready;
      const visibility = createVisibility({
        webhookUrl: () => secrets.value("slack.webhook_url"),
        slack: specs.length > 1 ? daemonConfig.slack : config.slack,
        chat: () => chatNotices,
        repoDir: spec.repoDir,
        ...inProject,
        inProgress: () => (loop?.running() ?? []).map((key) => ({ key })),
        releaseExpiredHolds: () => loop?.releaseExpiredHolds(),
        metrics: () => metrics.snapshot(),
        log: unitLog,
        project: prefixFor(spec.name),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      const entry = taskSources.get(sourceId);
      if (entry === undefined && deps.linear === undefined) {
        return {
          ready: false,
          check: "tasks.source",
          message: `${sourceId} source is not built yet.`,
        };
      }
      // Read on each request, so a key replaced in Settings is used on the next tick.
      const linear: TaskSource =
        (sourceId === "linear" ? deps.linear : undefined) ??
        (entry as TaskSourceEntry).create({
          config,
          // The Project's own key first (MET-409); read on each request, so a save needs no restart.
          linearKey: () =>
            secrets.value("linear.api_key", projectDir === undefined ? undefined : spec.name),
          repoDir: spec.repoDir,
          log: unitLog,
        });
      let loop: CoordinatorLoop | undefined;
      const adapters =
        deps.adapters?.({ name: spec.name, repoDir: spec.repoDir }, config) ??
        (await adaptersFor(config));
      setGlobalLimits(config.limits);
      const owner = spec.name === ownerName();
      const worktrees = createGitWorktrees({ repoDir: spec.repoDir, root: worktreeRoot });
      // MET-454: a part may run in any Project repo. Each repo gets its own worktrees, GitHub
      // client and merged config, read once. The working repo keeps the loop's own client.
      const projectRepoList = await projectRepos(spec.repos ?? [spec.repoDir]);
      const worktreesByRepo = new Map<string, ReturnType<typeof createGitWorktrees>>();
      const githubByRepo = new Map<string, GitHub>();
      const configByRepo = new Map<string, Promise<MergedConfig>>();
      const worktreesForRepo = (repo: string) => {
        let client = worktreesByRepo.get(repo);
        if (client === undefined) {
          client = createGitWorktrees({ repoDir: repo, root: worktreeRoot });
          worktreesByRepo.set(repo, client);
        }
        return client;
      };
      const githubForRepo = (repo: string) => {
        if (deps.github !== undefined) return deps.github;
        let client = githubByRepo.get(repo);
        if (client === undefined) {
          client = createGhCli({ cwd: repo });
          githubByRepo.set(repo, client);
        }
        return client;
      };
      const configForRepo = (repo: string) => {
        let configRead = configByRepo.get(repo);
        if (configRead === undefined) {
          configRead = loadConfigForRepo({ globalDir: deps.globalDir, repoDir: repo });
          configByRepo.set(repo, configRead);
        }
        return configRead;
      };
      loop = createCoordinatorLoop({
        config,
        holds,
        // D-092: every Project's legacy holds, and this repo's when no Project lists it, reach
        // the global store before the loop's first tick does any work.
        importHolds,
        scheduler: scheduler.project(spec.name),
        linear,
        adapters,
        worktrees: {
          ...worktrees,
          recover: () => {
            recoveringWorktrees ??= worktrees.recover();
            return recoveringWorktrees;
          },
        },
        github,
        store: createFileLoopStore(spec.repoDir, projectDir),
        repoDir: spec.repoDir,
        repos: projectRepoList,
        worktreesFor: worktreesForRepo,
        githubFor: githubForRepo,
        configFor: configForRepo,
        ...inProject,
        skillsDir: join(deps.globalDir, "skills"),
        // Each part and QA run gets the synced harness files and the vaults (MET-55).
        globalDir: deps.globalDir,
        ...(deps.intervalMs === undefined ? {} : { intervalMs: deps.intervalMs }),
        ...(loopClock === undefined ? {} : { clock: loopClock }),
        paused: async () => (await readPause()).paused,
        // D-033: one updater per daemon, in the loop of the Project that is the install clone.
        ...(owner && selfUpdater && config.daemon.self_update
          ? {
              selfUpdate: {
                updater: selfUpdater,
                pause: async (reason: string) => {
                  return watchedPauseStore.pause(reason);
                },
              },
              busyElsewhere: () =>
                units.some((u) => u !== unit && u.active !== undefined && u.active.loop.busy()),
            }
          : { updateWaiting }),
        notifier: visibility.notifier,
        metrics,
        linearMetrics,
        project: spec.name,
        board: boardSource,
        studioBoard: () => boardSource.read(),
        onStudio: async () => {
          await boardSource.read();
          await publishStudio();
        },
        // A harness whose start check failed is skipped in the role order (D-048).
        harnessChecks: () => latestChecks,
        // Each hold's start and end goes to the daily summary (MET-82).
        onHold: (event) => void visibility.hold(event),
        // Every limit read feeds the holds (MET-353, D-078).
        limits,
        env: deps.env,
        // A run start or end, a lastAction, a hold or a self-update publishes the views.
        onChange: () => {
          unit.publishOnChange();
          // The hold store is global: a hold that starts, moves or ends shows on every stream.
          if (loop !== undefined) publishHolds(unit, loop);
          // Tool-action changes can be frequent. Let the outstanding read finish first.
          requestStudio();
          unit.coordinatorState.refresh();
        },
        log: unitLog,
        // The coordinator forwards the first event of each tool call to the live log.
        onAgentEvent: (run, event) => {
          if (event.type === "tool") {
            logs.push(`${event.name} ${event.summary}`, {
              source: run.agent,
              issueKey: run.issueKey,
            });
          }
        },
        // D-033: a self-update waits for a running chat turn in any Project.
        chatRunning: () => units.some((u) => u.chat.running()),
        // The D-011 escalations also open a question card in the coordinator chat (MET-315).
        questions: questionFeed,
      });
      // The owned queue comes from this same config read, so the claim names the polled queue.
      return {
        loop,
        linear,
        adapters,
        team,
        teamId,
        config,
        visibility,
        source: sourceId,
        sourceConfig: config,
      };
    };

    // The board reads the source through its cache; in setup it names the reason it is empty.
    const boardSource = createBoardSource({
      read: () => {
        const client = runningLinear();
        if (!client) {
          return Promise.reject(new Error("The loop has not started. Finish setup in Settings."));
        }
        return client.listBoard();
      },
      loop: () => runningLoop()?.snapshot() ?? EMPTY_SNAPSHOT,
      ...(deps.boardPollMs === undefined ? {} : { ttlMs: deps.boardPollMs }),
      ...(loopClock === undefined ? {} : { now: () => loopClock.now() }),
    });
    unit.boardSource = boardSource;

    // Every issue write goes through one serialized writer (MET-307, D-073).
    unit.boardWriter = createBoardWriter({
      linear: runningLinear,
      team: runningTeam,
      board: boardSource,
      loop: () => runningLoop()?.snapshot() ?? EMPTY_SNAPSHOT,
      shipped: () => runningLoop()?.shippedPrs() ?? {},
      bus: unitBus,
      log: unitLog,
      // D-094: a board write schedules the next tick at once, so a Ready move is not delayed.
      onWrite: () => runningLoop()?.wake(),
    });

    // Main also holds the Project's question cards, answers and notices (D-099).
    const threadStore = openThreadStore({
      home: deps.globalDir,
      repoDir: spec.repoDir,
      repoName,
      ...inProject,
      cwd: spec.repoDir,
      log: unitLog,
      onAppend: (item) => unit.chat.recordActivity(item.at),
    });
    /** The live state, read on each refresh; built before the feed, which signals it. */
    unit.coordinatorState = createCoordinatorStatePublisher({
      bus: unitBus,
      signals: () => ({
        openQuestions: questionFeed.openQuestions(),
        coordinatorRun: runningLoop()?.coordinatorRun(),
        chatRunning: unit.chat.mainRunning(),
        polling: runningLoop()?.polling() ?? false,
      }),
    });
    const questionFeed: QuestionFeed = createQuestionFeed({
      thread: threadStore,
      bus: unitBus,
      log: unitLog,
      onChange: () => unit.coordinatorState.refresh(),
    });
    // The chat is the primary sink for every stop (D-095); Slack is the optional extra.
    chatNotices = createChatNoticeSink({
      thread: threadStore,
      bus: unitBus,
      log: unitLog,
      questionCards: true,
      onChange: () => unit.coordinatorState.refresh(),
    });

    const ownerClaudeBin = runningConfig().harnesses["claude-code"]?.bin;
    const ownerCodexBin = runningConfig().harnesses.codex?.bin;
    const ownerAgyBin = runningConfig().harnesses.antigravity?.bin;
    const ownerOpenCodeBin = runningConfig().harnesses.opencode?.bin;
    const ownerGrokBin = runningConfig().harnesses.grok?.bin;
    // All threads in this Project share the owner's checkout and turn admission queue.
    unit.chat = createCoordinatorChat({
      repoDir: spec.repoDir,
      globalDir: deps.globalDir,
      repoName,
      ...inProject,
      // A Project chat's shim exports HARNESSD_PROJECT, so its ctl acts on this Project.
      ...(projectDir === undefined ? {} : { project: spec.name }),
      // A Markdown Project that connects Linear still gets the adoption instructions.
      ...(projectDir === undefined
        ? {}
        : {
            linearKeyConnected: async () =>
              (await secrets.value("linear.api_key", spec.name)) !== undefined,
          }),
      skillsDir: join(deps.globalDir, "skills"),
      taskSource: () => resolveTaskSource(runningConfig()),
      config: runningConfig,
      adapters: () => runningAdapters() ?? unit.setupAdapters,
      // D-107: the live sessions keep the chat's approval mode and each harness's binary.
      permissionMode: deps.permissionMode,
      ...(ownerClaudeBin === undefined ? {} : { claudeBin: ownerClaudeBin }),
      ...(ownerCodexBin === undefined ? {} : { codexBin: ownerCodexBin }),
      ...(ownerAgyBin === undefined ? {} : { antigravityBin: ownerAgyBin }),
      ...(ownerOpenCodeBin === undefined ? {} : { opencodeBin: ownerOpenCodeBin }),
      ...(ownerGrokBin === undefined ? {} : { grokBin: ownerGrokBin }),
      // D-107: each harness gets its own live transport. A test that injects its own adapter
      // keeps the per-turn transport, so its fake run is the one that answers.
      session: (sessionOptions) => {
        const adapters = runningAdapters() ?? unit.setupAdapters;
        const harness = sessionOptions.harness;
        const adapter = harness === undefined ? undefined : adapters?.[harness];
        if (harness === "antigravity") {
          if (adapter?.capabilities !== AGY_CAPABILITIES) return undefined;
          return createAntigravityChatSession(sessionOptions, agyHome(deps.globalDir));
        }
        // Grok keeps the per-turn transport (D-108): no live ACP session in the chat.
        if (harness === "grok") return undefined;
        if (harness === "codex") {
          if (adapter?.capabilities?.models.kind !== "codex-app-server") return undefined;
          return createCodexChatSession(sessionOptions);
        }
        if (harness === "opencode") {
          if (adapter?.capabilities?.models.kind !== "cli") return undefined;
          return createOpenCodeChatSession(sessionOptions);
        }
        if (adapter?.capabilities?.models.kind !== "claude-help") return undefined;
        return createClaudeChatSession(sessionOptions);
      },
      bus: unitBus,
      log: unitLog,
      ready: () => unit.active !== undefined,
      updateWaiting,
      paused: async () => (await readPause()).paused,
      held: (harness) =>
        (runningLoop()?.snapshot().limits ?? []).some(
          (limit) => limit.harness === harness && Date.parse(limit.until) > Date.now(),
        ),
      env: deps.env,
      // The shared thread, so the question items land in the same thread.jsonl (MET-315).
      store: threadStore,
      async briefSources() {
        const questions = questionFeed
          .openQuestions()
          .map((card) =>
            [
              `${card.issueKey} (${card.id}): ${card.question}`,
              ...(card.options ?? []),
              ...(card.recommendation === undefined
                ? []
                : [`Recommendation: ${card.recommendation}`]),
            ].join("\n"),
          );
        const board = await boardSource.read();
        const parents = board.issues
          .filter(
            (issue) =>
              issue.parentKey === undefined &&
              ["In Progress", "In Review", "Needs input"].includes(issue.state),
          )
          .map((issue) =>
            [
              `${issue.key}: ${issue.title} (${issue.state})`,
              issue.needsInput?.reason ?? issue.blocked,
              issue.needsInput?.next,
            ]
              .filter(Boolean)
              .join(" — "),
          );
        return { questions, parents };
      },
      // A turn starting or ending is one of the live state's sources (MET-315).
      onTurnChange: () => unit.coordinatorState.refresh(),
      ...(deps.cliBin === undefined ? {} : { cliBin: deps.cliBin }),
    });
    undo.push(() => unit.chat.close());
    // A turn the previous daemon left open is settled before any message is accepted.
    await unit.chat.recover();
    const pausable: PausableLoop = {
      async pause() {
        await unit.chat.pause();
        return [];
      },
      resume() {},
    };
    loops.push(pausable);
    undo.push(() => {
      const at = loops.indexOf(pausable);
      if (at !== -1) loops.splice(at, 1);
    });

    // The answer route's three board writes go through the same writer (MET-315, D-073).
    unit.questionAnswerer = createQuestionAnswerer({
      feed: questionFeed,
      writer: unit.boardWriter,
      linear: runningLinear,
      ready: () => unit.active !== undefined,
      // An adoption card's answer is the owner's confirmation; it starts the next chat turn
      // even while the Project is in setup (MET-460 R1/R3).
      onAdoptionAnswer: async (question, answer) => {
        await unit.chat.postAdoption(`Owner answer to "${question.question}": ${answer}`);
      },
      log: unitLog,
    });
    // The board, agents, studio and events routes; the log goes out once, from the app.
    unit.ui = createUiApi({
      bus: unitBus,
      board: boardSource,
      agents: unit.agentsSnapshot,
      studio: publishStudio,
      logs,
      publishLogs: false,
      ...(deps.boardPollMs === undefined ? {} : { boardPollMs: deps.boardPollMs }),
      ...(loopClock === undefined ? {} : { clock: loopClock }),
    });
    undo.push(() => unit.ui.close());
    unit.close = () => {
      unit.ui.close();
      unit.chat.close();
    };
    return unit;
  }

  for (const [index, spec] of specs.entries()) units.push(await createUnit(spec, index));
  const primary = units[primaryIndex] as Unit;

  /** Saves new characters and reads the readiness of one unit, then builds its loop. */
  const prepareUnit = async (unit: Unit): Promise<LoopReadiness> => {
    try {
      const workspaceDir = join(unit.spec.repoDir, ".harnessd");
      const config = await loadConfigForRepo({
        globalDir: deps.globalDir,
        repoDir: unit.spec.repoDir,
      });
      // New characters go to the layer that holds the team: the Project when one lists the repo.
      unit.setupConfig = await saveMissingCharacters(
        deps.globalDir,
        unit.spec.projectDir ?? workspaceDir,
        config,
        deps.characterRandom,
        unit.spec.repoDir,
      );
      warnUnknownCharacters(unit.setupConfig);
      // MET-460: the adoption chat may run before the loop starts, so it needs an adapter
      // and a harness from the setup config.
      unit.setupAdapters =
        deps.adapters?.({ name: unit.spec.name, repoDir: unit.spec.repoDir }, unit.setupConfig) ??
        (await adaptersFor(unit.setupConfig));
    } catch (error) {
      log(`warn: could not save teammate characters: ${(error as Error).message}`);
    }
    unit.readinessState = await readinessOf(unit);
    unit.initial = await unit.buildLoop(unit.readinessState);
    return unit.readinessState;
  };

  /**
   * Reads what blocks each loop and builds it eagerly from that one config read. The CLI calls
   * it after the self-update work and before the start checks, so the loop, the board and the
   * blocker all use the same scope.
   */
  const prepare = async (updater?: SelfUpdater, owner?: string): Promise<LoopReadiness> => {
    if (updater) selfUpdater = updater;
    if (owner !== undefined) updateOwner = owner;
    for (const unit of units) {
      if (unit.readinessState !== undefined && unit.initial !== undefined) continue;
      await prepareUnit(unit);
    }
    return primary.readinessState as LoopReadiness;
  };

  type StartState = { blocker: LoopBlocker | undefined; blocking: string[] };
  let startRead:
    | {
        startChecks: readonly Check[];
        read: Promise<{
          checks: Awaited<ReturnType<typeof checksByProject>>;
          states: StartState[];
        }>;
      }
    | undefined;
  /** Each Project's startup checks and blockers; one read per set of start checks. */
  const startStates = (startChecks: readonly Check[]) => {
    if (startRead?.startChecks !== startChecks) {
      const read = (async () => {
        if (units.some((u) => u.initial === undefined)) await prepare();
        const checks = await checksByProject(startChecks, false, true);
        const states = units.map((unit, index): StartState => {
          const initial = unit.initial;
          const blocker =
            initial !== undefined && isBlocker(initial) ? initial : checks.shared[index];
          return { blocker, blocking: blockingFor(checks.forUnit(index), blocker) };
        });
        return { checks, states };
      })();
      startRead = { startChecks, read };
    }
    return startRead.read;
  };

  const startBlockers = async (startChecks: readonly Check[]): Promise<ProjectStartBlockers[]> => {
    const { states } = await startStates(startChecks);
    return units.map((unit, index) => {
      const { blocker, blocking } = states[index] as StartState;
      return {
        name: unit.spec.name,
        blocking,
        ...(blocker !== undefined && blocking.length > 0 ? { message: blocker.message } : {}),
      };
    });
  };

  // The CLI saves its checks here, then starts the server. It does not check here again.
  const begin = async (startChecks: readonly Check[]): Promise<void> => {
    // Read the built UI only after the `--once` refusals, so a UI error cannot hide one.
    page ??= await staticRoutes(deps.uiDir);
    const { checks, states } = await startStates(startChecks);
    latestChecks = checks.global;
    for (const [index, unit] of units.entries()) {
      const initial = unit.initial;
      const { blocker, blocking } = states[index] as StartState;
      const claimed =
        blocking.length === 0 && initial !== undefined && !isBlocker(initial)
          ? claimQueue(unit, initial)
          : undefined;
      if (claimed !== undefined) {
        unit.setupBlocking = [claimed.check];
        log(`${unit.spec.name}: in setup, fix these first: ${claimed.check}. ${claimed.message}`);
      } else if (initial !== undefined && !isBlocker(initial) && blocking.length === 0) {
        activate(unit, initial);
      } else {
        unit.setupBlocking = blocking;
        if (!unit.primary || blocker?.check === SHARED_SOURCE_CHECK) {
          log(
            `${unit.spec.name}: in setup, fix these first: ${blocking.join(", ")}.${blocker ? ` ${blocker.message}` : ""}`,
          );
        }
      }
    }
    // The first frame set, so a client that connects before any change sees current state.
    try {
      // Reading through the watched store publishes the current flag, CLI writes included.
      await pause.status();
    } catch {
      // The status route reports an unreadable pause flag.
    }
    for (const unit of units) {
      unit.bus.publish({
        type: "board",
        data: unit.boardSource.cached?.() ?? { fetchedAt: null, issues: [] },
      });
      unit.publishOnChange();
    }
  };

  /**
   * Runs the checks once and sets each unit's setup state (D-026): a blocking global check
   * keeps every Project in setup, a Project's own check or blocker only that Project.
   * `fresh` re-checks each harness sandbox; Start uses it, GET /api/loop may cache (MET-115).
   */
  const refreshBlocking = async (
    fresh = false,
  ): Promise<Map<Unit, { blocking: string[]; blocker?: LoopBlocker }>> => {
    const now = await deps.checks({ ...options, servingPort: true, freshWorktreeWrite: fresh });
    const checks = await checksByProject(now, fresh);
    const before = harnessCheckStates(latestChecks);
    latestChecks = checks.global;
    const changed = before !== harnessCheckStates(latestChecks);
    const out = new Map<Unit, { blocking: string[]; blocker?: LoopBlocker }>();
    for (const [index, unit] of units.entries()) {
      // MET-384: a harness check that changed moves the chain, so the agents event is published.
      if (changed) unit.publishAgents();
      if (unit.active) continue;
      const ready = await readinessOf(unit);
      const blocker = ready.ready ? checks.shared[index] : ready;
      unit.setupBlocking = blockingFor(checks.forUnit(index), blocker);
      unit.publishLoop();
      out.set(
        unit,
        blocker ? { blocking: unit.setupBlocking, blocker } : { blocking: unit.setupBlocking },
      );
    }
    return out;
  };

  /** A unit's blocking ids (default the primary's), as GET /api/loop and hold/end name them. */
  const currentBlocking = async (fresh = false, unit: Unit = primary) =>
    (await refreshBlocking(fresh)).get(unit) ?? { blocking: [] };

  /**
   * Start (D-026): every unit of `targets` in setup whose checks pass starts. The answer is
   * the view of `report`; a 409 names what still keeps it in setup. The CLI starts every
   * Project; POST /api/projects/<name>/start starts that one (MET-407).
   */
  const startUnits = async (targets: readonly Unit[], report: Unit): Promise<LoopView> => {
    if (targets.every((u) => u.active)) return report.currentLoopView();
    let now = await refreshBlocking(true);
    // A blocker may be old or a one-time timeout. Run the checks once more and use that result.
    if ((now.get(report)?.blocking.length ?? 0) > 0) now = await refreshBlocking(true);
    let reportError: HttpError | undefined;
    for (const [unit, state] of now) {
      if (!targets.includes(unit)) continue;
      if (state.blocking.length > 0) {
        if (unit === report) {
          reportError = new HttpError(
            409,
            "setup_incomplete",
            `Fix these first: ${state.blocking.join(", ")}.${state.blocker ? ` ${state.blocker.message}` : ""}`,
          );
        }
        continue;
      }
      const next = await unit.buildLoop(await readinessOf(unit));
      if (isBlocker(next)) {
        unit.setupBlocking = [next.check];
        if (unit === report) {
          reportError = new HttpError(
            409,
            "setup_incomplete",
            `Fix these first: ${next.check}. ${next.message}`,
          );
        }
        continue;
      }
      if (unit.active) continue;
      // The scope check and the claim run with no await between them (D-087).
      const taken = claimQueue(unit, next);
      if (taken !== undefined) {
        unit.setupBlocking = [taken.check];
        unit.publishLoop();
        if (unit === report) {
          reportError = new HttpError(
            409,
            "setup_incomplete",
            `Fix these first: ${taken.check}. ${taken.message}`,
          );
        }
        continue;
      }
      activate(unit, next);
      // Start moved the loop from setup to running (D-026).
      unit.publishOnChange();
      resolveStarted();
    }
    if (reportError !== undefined) throw reportError;
    return report.currentLoopView();
  };
  const start = (): Promise<LoopView> => startUnits(units, primary);

  /**
   * A team save (MET-305): after the write, each running loop's agent table takes its merged
   * config's harness and model per agent, and the new table goes out as an agents event. The
   * next dispatch resolves it; a run in flight keeps its harness and model. The save waits
   * for the refresh, so the views show the new table right after it; a failed merged read is
   * logged, not a failed save.
   */
  const refreshLoopAgents = async (): Promise<void> => {
    for (const unit of units) {
      try {
        const merged = await loadConfigForRepo({
          globalDir: deps.globalDir,
          repoDir: unit.spec.repoDir,
        });
        unit.setupConfig = merged;
        warnUnknownCharacters(merged);
        unit.active?.loop.refreshAgents(merged.agents);
        unit.active?.loop.refreshRoles(merged.roles);
        unit.active?.loop.refreshLimits(merged.limits);
        setGlobalLimits(merged.limits);
        if (unit.active !== undefined) unit.active.config = merged;
        unit.publishAgents();
      } catch (e) {
        log(`team save: the loop could not refresh its agents: ${(e as Error).message}`);
      }
    }
  };

  const runningLoop = () => primary.active?.loop;
  const holdLoop = () => runningLoop() ?? group.list()[0];
  const runningLinear = () => primary.active?.linear;

  const setupOptions = {
    // One write queue for every setup instance, so saves to one config.toml never race.
    writeQueue: createWriteQueue(),
    globalDir: deps.globalDir,
    env: deps.env,
    bus,
    checks: (o: Partial<StatusOptions>) => deps.checks({ ...options, ...o, servingPort: true }),
    ...(deps.setupRunner ? { runner: deps.setupRunner } : {}),
    ...(deps.modelCheckRun ? { modelCheckRun: deps.modelCheckRun } : {}),
    limits,
    log,
  };
  // The global setup routes: harnesses, setup, jobs and Recheck. Setup jobs publish on the
  // one bus; every stream's first connect gets the current job cards (MET-407).
  const setup = setupRoutes({
    ...setupOptions,
    repoDir: statusRepo,
    hold: (harness) =>
      holdLoop()
        ?.snapshot()
        .limits.find((l) => l.harness === harness),
    probe: (harness) => holdLoop()?.probeHold(harness),
    checksBefore: () => latestChecks,
    // A Recheck's fresh harness checks replace the held ones, so the harness order uses them.
    onChecks: (fresh) => {
      const ids = new Set(fresh.map((c) => c.id));
      const before = harnessCheckStates(latestChecks);
      latestChecks = [...(latestChecks ?? []).filter((c) => !ids.has(c.id)), ...fresh];
      if (before !== harnessCheckStates(latestChecks)) {
        for (const unit of units) unit.publishAgents();
      }
    },
  });
  setupJobFrames = setup.jobFrames;

  /**
   * The team routes are a Project's own: each saves to its Project's config (MET-407). The
   * model check (MET-1040) is one too: it runs in the Project's repo with that repo's config,
   * the same Project the picker saves to.
   */
  const isTeamRoute = (route: Route): boolean =>
    route.path === "/api/team" ||
    route.path === "/api/roles" ||
    route.path === "/api/limits/token-budget" ||
    route.path === MODEL_CHECK_PATH;
  /** The team writes refresh the loops' agents; the model check writes nothing. */
  const isTeamWrite = (route: Route): boolean =>
    route.method === "POST" && route.path !== MODEL_CHECK_PATH;

  /** One unit's team routes; a save refreshes every running loop's agents (MET-305). */
  const teamRoutes = (unit: Unit): Route[] =>
    setupRoutes({
      ...setupOptions,
      repoDir: unit.spec.repoDir,
      // Bound to the Project the URL names: a moved repo answers 409, never writes elsewhere.
      ...(unit.spec.projectDir === undefined
        ? {}
        : { project: { name: unit.spec.name, dir: unit.spec.projectDir } }),
    })
      .routes.filter(isTeamRoute)
      .map((route) =>
        isTeamWrite(route)
          ? {
              ...route,
              handler: async (request) => {
                const saved = await route.handler(request);
                await refreshLoopAgents();
                return saved;
              },
            }
          : route,
      );

  /**
   * Every route of one unit, in its unscoped form: the board, agents, studio and events, the
   * issue writes, the coordinator, the loop, Start, metrics and the team (MET-407).
   */
  const unitRoutes = (unit: Unit): Route[] => [
    ...unit.ui.routes.filter((route) => route.path !== "/api/logs"),
    ...issueRoutes(unit.boardWriter),
    ...coordinatorRoutes(unit.chat),
    {
      method: "POST",
      path: "/api/coordinator/questions/:id/answer",
      handler: ({ body, params }) =>
        withLinearErrors(
          async () =>
            new JsonResult(
              200,
              await unit.questionAnswerer.answer(parseQuestionId(params), parseAnswerBody(body)),
            ),
        ),
    },
    {
      method: "GET",
      path: "/api/coordinator/state",
      handler: ({ query }) =>
        unit.chat.state(query?.get("threadId") ?? undefined, () => unit.coordinatorState.view()),
    },
    {
      method: "GET",
      path: "/api/loop",
      // Only reads: in setup it runs the checks again, so a saved key or a setup action
      // shows at once (D-026). It never starts the loop. `selfUpdate` is the last
      // self-update, once there was one (docs/API.md).
      handler: async (): Promise<LoopView> => {
        if (!unit.active) {
          return {
            state: "setup",
            blocking: (await currentBlocking(false, unit)).blocking,
            repo: unit.repoName,
            ...setupLimits(),
          };
        }
        return unit.currentLoopView();
      },
    },
    { method: "POST", path: "/api/start", handler: () => startUnits([unit], unit) },
    // Per-ticket rows and the totals next to their targets (MET-288, docs/API.md).
    {
      method: "GET",
      path: "/api/metrics",
      handler: async (request): Promise<MetricsView> => {
        const raw = request.query?.get("limit");
        const view =
          raw === null || raw === undefined
            ? await unit.metrics.snapshot()
            : /^[1-9]\d{0,3}$/.test(raw)
              ? await unit.metrics.snapshot({ limit: Number(raw) })
              : undefined;
        if (view === undefined) {
          throw new HttpError(400, "invalid_query", "limit must be a whole number from 1 to 9999");
        }
        // D-094: the latest tick, the hourly sums and the gate's limit, in memory only.
        const state = unit.active?.loop.limitState?.();
        return {
          ...view,
          linear: unit.linearMetrics.view(unit.spec.name, state),
        };
      },
    },
    ...teamRoutes(unit),
    // MET-1077: the workflow store's four routes, unscoped and under the Project prefix.
    ...workflowRoutes({
      repoDir: unit.spec.repoDir,
      globalDir: deps.globalDir,
      ...(unit.spec.projectDir === undefined
        ? {}
        : { project: { name: unit.spec.name, dir: unit.spec.projectDir } }),
      ...(deps.clock === undefined ? {} : { now: () => deps.clock?.now() ?? new Date() }),
    }),
    // MET-1045: the Project's repo docs and vault, read-only (D-093).
    ...docsRoutes(
      docsReader({
        roots: () =>
          docsRoots({
            repos: unit.spec.repos ?? [unit.spec.repoDir],
            ...(unit.spec.projectDir === undefined ? {} : { projectDir: unit.spec.projectDir }),
          }),
        skip: [worktreeRoot],
      }),
    ),
  ];

  const routesByUnit = new Map(units.map((unit) => [unit, unitRoutes(unit)]));
  /** The attach call of each open GET /api/events stream (review R2). */
  const openStreams = new Set<(watch: () => () => void) => void>();
  /** The Project units, in name order; read on each request, so a live add shows (MET-409). */
  const projectUnits = (): Unit[] =>
    units
      .filter((unit) => unit.spec.projectDir !== undefined)
      .sort((x, y) => (x.spec.name < y.spec.name ? -1 : x.spec.name > y.spec.name ? 1 : 0));
  const summaryOf = (unit: Unit): ProjectSummary => ({
    name: unit.spec.name,
    repos: unit.spec.repos ?? [unit.spec.repoDir],
    workingRepo: unit.spec.repoDir,
    state: unit.active ? "running" : "setup",
  });
  const listProjectSummaries = (): ProjectSummary[] => projectUnits().map(summaryOf);

  /**
   * POST /api/projects (MET-409): the one add (D-091), then the Project's loop is built in
   * place, in setup. It joins the loop group, the D-092 slots and round robin and the shared
   * hold store through the same unit code as a start-time Project, gets its own routes and
   * stream, and the new list goes out on the unscoped stream. It starts only on its own
   * POST /api/projects/<name>/start. The daemon never restarts.
   */
  const addLive = async (input: AddProjectRequest): Promise<ProjectSummary> => {
    if (projectUnits().length === 0) {
      // MET-406: a legacy loop never runs next to Project loops.
      throw new HttpError(
        409,
        "legacy_loop",
        "This daemon runs the single-repo loop, which never runs next to a Project. Add the Project with harnessd project add; it runs from the next start.",
      );
    }
    // The live start runs inside the add, under the add lock, right after the rename. When
    // it fails, it undoes every live piece here, and the add removes the folder under the
    // same lock: no other add can make the rollback wait, so a retry never meets
    // project_exists for a Project the API cannot serve (review R1).
    let started: { unit: Unit; spec: ProjectLoopSpec; ready: LoopReadiness } | undefined;
    await addProject({
      globalDir: deps.globalDir,
      name: input.name,
      repos: input.repos,
      taskSource: input.taskSource,
      ...(input.linear === undefined ? {} : { linear: input.linear }),
      onCreated: async (project) => {
        const undo: Array<() => void> = [];
        let unit: Unit | undefined;
        let spec: ProjectLoopSpec | undefined;
        try {
          spec = projectLoopSpec(project, log);
          if (spec === undefined) throw new Error(`Project "${project.name}" lists no repo`);
          specs.push(spec);
          unit = await createUnit(spec, specs.length - 1, undo);
          units.push(unit);
          routesByUnit.set(unit, unitRoutes(unit));
          // Its readiness and setup loop, as harnessd run prepares each Project before begin.
          started = { unit, spec, ready: await prepareUnit(unit) };
        } catch (error) {
          if (unit !== undefined) {
            routesByUnit.delete(unit);
            const at = units.indexOf(unit);
            if (at !== -1) units.splice(at, 1);
          }
          const specAt = spec === undefined ? -1 : specs.indexOf(spec);
          if (specAt !== -1) specs.splice(specAt, 1);
          for (const step of undo.reverse()) {
            try {
              step();
            } catch {
              // Each step closes one resource; one that fails does not stop the others.
            }
          }
          hub.removeProject(project.name);
          log(`${project.name}: the live add failed, nothing was kept: ${String(error)}`);
          throw error;
        }
      },
    });
    if (started === undefined) throw new Error("the live add did not start the Project");
    const { unit, spec, ready } = started;
    unit.setupBlocking = ready.ready ? [] : [ready.check];
    log(`${spec.name}: added in setup; Start runs its checks`);
    unit.bus.publish({
      type: "board",
      data: unit.boardSource.cached?.() ?? { fetchedAt: null, issues: [] },
    });
    unit.publishOnChange();
    // Every open unscoped stream holds the new Project's board poll too (review R2).
    for (const attach of openStreams) attach(unit.ui.watch);
    bus.publish({ type: "projects", data: { projects: listProjectSummaries() } });
    return summaryOf(unit);
  };

  const projectApi = projectRoutes({
    templates: routesByUnit.get(primary) ?? [],
    projects: () =>
      projectUnits().map((unit) => ({
        name: unit.spec.name,
        routes: routesByUnit.get(unit) ?? [],
      })),
    legacy: () => (projectUnits().length === 0 ? routesByUnit.get(primary) : undefined),
    list: listProjectSummaries,
    add: addLive,
    // GET /api/events is not a 409 with two or more Projects: it sends every event.
  }).filter((route) => route.path !== "/api/events");

  /** The global routes: the shared stream, the log, the hold end and the setup routes. */
  const globalRoutes: Route[] = [
    {
      method: "GET",
      path: "/api/events",
      // Every Project's event, and the global ones. Each board is read through its TTL cache
      // first, so the snapshots carry the current boards (R2).
      handler: async () => {
        await Promise.all(units.map((unit) => unit.ui.refresh()));
        // The watchers are taken when the stream opens, and a Project added later joins
        // every open stream, so its board keeps its poll (review R2).
        return streamOf(bus, [], (attach) => {
          for (const unit of units) attach(unit.ui.watch);
          openStreams.add(attach);
          return () => openStreams.delete(attach);
        });
      },
    },
    { method: "GET", path: "/api/logs", handler: () => ({ lines: logs.tail() }) },
    // MET-399: the owner ends a hold. The harness comes from the path; the body is {}. A hold
    // belongs to the harness account, so the route is global (D-034).
    {
      method: "POST",
      path: "/api/harnesses/:id/hold/end",
      handler: async ({ body, params }): Promise<HoldEndAnswer> => {
        const harness = holdHarness(params?.id);
        emptyBody(body);
        const running = holdLoop();
        if (!running) {
          // The hold store imports through a running loop. When none is ready, report setup.
          const { blocking } = await currentBlocking();
          throw new HttpError(
            409,
            "setup_incomplete",
            blocking.length > 0
              ? `The loop has not started. Fix these first: ${blocking.join(", ")}.`
              : "The loop has not started. Finish setup in Settings.",
          );
        }
        try {
          return await running.endHold(harness);
        } catch (error) {
          // D-092: the legacy holds are not in the global store yet; nothing was ended.
          if (error instanceof HoldImportPendingError) {
            throw new HttpError(503, "holds_not_imported", `${error.message}. Try again.`);
          }
          throw error;
        }
      },
    },
    ...setup.routes.filter((route) => !isTeamRoute(route)),
    // MET-1037: the global config value sources. Global scope reads only the global layer
    // and defaults, never a Project, and is a global route so it never answers 409.
    {
      method: "GET",
      path: "/api/config/sources",
      handler: async () => ({
        sources: await loadConfigSources({ globalDir: deps.globalDir }),
      }),
    },
    // MET-1038: the OS folder dialog for Add Project. Daemon-wide: no Project owns it (D-100).
    ...folderDialogRoutes({ env: deps.env }),
  ];

  // GET /api/status polls often, so it reuses the worktree-write result for ten minutes.
  const status = statusRoutes(() =>
    deps.checks({
      ...options,
      servingPort: true,
      freshWorktreeWrite: false,
      freshLimitRead: false,
    }),
  );
  // MET-460: wrap the Project key save here, so the protected secrets route is unchanged.
  // After a successful save the Project's chat posts the connect notice and starts the turn.
  const projectKeySavePath = "/api/projects/:project/secrets/linear.api_key";
  const secretApi = secretRoutes({
    store: secrets,
    // A Project's own key routes name a Project this daemon runs (MET-409).
    projects: () =>
      projectUnits().map((unit) => ({ name: unit.spec.name, repoDir: unit.spec.repoDir })),
    checks: (o) => deps.checks({ ...options, ...o, servingPort: true }),
    log,
  }).map((route) => {
    if (route.method !== "POST" || route.path !== projectKeySavePath) return route;
    return {
      ...route,
      handler: async (request: Parameters<typeof route.handler>[0]) => {
        const answer = await route.handler(request);
        const name = request.params?.project;
        const unit = units.find((candidate) => candidate.spec.name === name);
        if (unit !== undefined) {
          try {
            await unit.chat.linearConnected();
          } catch (error) {
            log(
              `settings: the Linear connect notice did not post: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        return answer;
      },
    };
  });

  // The selected Project's own settings reads (MET-410 review R1): its connection checks and
  // its task source, bound to the Project's repo and key chain. Scoped only, so the unscoped
  // /api/status and /api/task-source keep answering for the daemon and the old-route rule
  // never turns them into a 409.
  const projectChecks = new Map<string, Promise<Check[]>>();
  const projectUnitOf = (name: string | undefined): Unit => {
    const found = isProjectName(name ?? "")
      ? projectUnits().find((unit) => unit.spec.name === name)
      : undefined;
    if (found === undefined) {
      throw new HttpError(404, "unknown_project", `harnessd runs no Project named "${name}".`);
    }
    return found;
  };
  /**
   * The Linear key a Project's survey and adopt calls use: its own key first, then the global
   * chain (MET-409, D-030). 409 when none resolves.
   */
  const linearKeyFor = async (unit: Unit): Promise<string> => {
    const name = unit.spec.name;
    try {
      const key = await secrets.value("linear.api_key", name);
      if (key !== undefined) return key;
    } catch (error) {
      if (error instanceof SecretError || error instanceof ConfigError) {
        throw new HttpError(
          409,
          "linear_key_missing",
          `No Linear key resolves for Project "${name}": ${error.message}`,
        );
      }
      throw error;
    }
    throw new HttpError(
      409,
      "linear_key_missing",
      `No Linear key resolves for Project "${name}". Paste one in Settings, Connections, Linear.`,
    );
  };

  /**
   * Whether a Linear key resolves for the Project, by the same chain as linearKeyFor. Any read
   * failure, a raw fs error such as EACCES too, counts as no key, as the linear.key check reads
   * it (MET-1085 R1).
   */
  const linearKeyResolves = async (unit: Unit): Promise<boolean> => {
    try {
      return (await secrets.value("linear.api_key", unit.spec.name)) !== undefined;
    } catch {
      return false;
    }
  };

  /** A fresh Linear client for the survey and adopt routes, through the injected fetch. */
  const surveyClient = async (unit: Unit): Promise<LinearClient> => {
    const key = await linearKeyFor(unit);
    return new LinearClient({
      apiKey: async () => key,
      ...(deps.status.fetch === undefined ? {} : { fetch: deps.status.fetch }),
    });
  };

  /**
   * After an adoption: refresh the Project config and, at the next tick boundary, transfer the
   * queue reservation and swap the task source. A tick that already read Ready issues from the
   * old queue finishes on the old source before the switch, so a sibling can never dispatch the
   * same work and the old claim stays until that tick settles (MET-460 R2).
   */
  const refreshAdoption = async (
    unit: Unit,
    reservation?: QueueReservation,
    expected?: LinearConfig,
  ): Promise<void> => {
    const merged = await loadConfigForRepo({
      globalDir: deps.globalDir,
      repoDir: unit.spec.repoDir,
    });
    unit.setupConfig = merged;
    const scope = linearScope(merged);
    const mapping = {
      ...(scope === undefined ? {} : { teamId: scope.teamId }),
      ...(scope?.projectId === undefined ? {} : { projectId: scope.projectId }),
      ...(scope?.projectName === undefined ? {} : { projectName: scope.projectName }),
      ...(merged.linear.states === undefined ? {} : { states: merged.linear.states }),
      ...(merged.linear.milestone === undefined ? {} : { milestone: merged.linear.milestone }),
      ...(merged.linear.area_labels === undefined ? {} : { areaLabels: merged.linear.area_labels }),
    };
    const nextScope = queueScope("linear", merged);
    // R1: the repo layer can change while the remote state calls run. Before committing the
    // reservation, check that the reloaded mapping is still the one the owner confirmed and
    // the queue that was reserved. Any drift keeps the old source and releases the claim.
    if (reservation !== undefined && expected !== undefined) {
      const sameScopeNow =
        reservation.scope !== undefined &&
        nextScope !== undefined &&
        sameScope(reservation.scope, nextScope);
      const sameStates = Object.entries(expected.states ?? {}).every(
        ([key, name]) =>
          ((merged.linear.states as Record<string, string> | undefined)?.[key] ?? "")
            .trim()
            .toLowerCase() === name.trim().toLowerCase(),
      );
      if (!sameScopeNow || !sameStates) {
        queueClaims.releaseReservation(reservation);
        throw new HttpError(
          409,
          "linear_mapping_changed",
          "The repo layer changed the Linear team, project or states while adoption was writing. Run the survey again.",
        );
      }
    }
    const commitClaim = (): void => {
      const taken =
        reservation === undefined
          ? queueClaims.claim(unit.spec.name, nextScope)
          : queueClaims.commit(reservation);
      if (taken !== undefined) {
        throw new HttpError(409, SHARED_SOURCE_CHECK, sharedSourceMessage(taken));
      }
    };
    const built = unit.active;
    if (built === undefined) {
      // No loop runs yet. An injected source (tests, embedders) still takes the new mapping,
      // and the next Start builds the real source from this config.
      commitClaim();
      deps.linear?.refreshMapping?.(mapping);
      unit.publishOnChange();
      return;
    }
    /** The source switch: commit the reserved queue only when no tick uses the old source. */
    const applySwitch = (): void => {
      commitClaim();
      let source: TaskSource = built.linear;
      if (built.source !== "linear" || built.linear.refreshMapping === undefined) {
        const entry = taskSources.get("linear");
        const rebuilt =
          deps.linear ??
          entry?.create({
            config: merged,
            linearKey: () =>
              secrets.value(
                "linear.api_key",
                unit.spec.projectDir === undefined ? undefined : unit.spec.name,
              ),
            repoDir: unit.spec.repoDir,
            log,
          });
        if (rebuilt === undefined) {
          throw new HttpError(409, "tasks.source", "The Linear source is not built.");
        }
        source = rebuilt;
        built.loop.refreshSource(rebuilt);
      }
      // Either branch now uses the merged mapping: a rebuilt source starts from the old config.
      source.refreshMapping?.(mapping);
      built.linear = source;
      built.source = "linear";
      built.sourceConfig = merged;
      built.config = merged;
      built.team = scope;
      built.teamId = merged.linear.team_id;
      built.loop.refreshLinear(merged.linear);
      unit.publishOnChange();
    };
    const polling = group.polling();
    // Stop new ticks and wait for the tick in flight, not for the agent runs it dispatched: a
    // long build must not hold the switch, and the next filing uses the new defaults (R4).
    built.loop.stop();
    await built.loop.tickSettled();
    applySwitch();
    if (polling && group.polling()) built.loop.start();
  };

  const projectSettings: Route[] = [
    {
      // MET-1037: which layer each merged config value comes from, scoped only (D-093).
      method: "GET",
      path: "/api/projects/:project/config/sources",
      handler: async ({ params }) => {
        const unit = projectUnitOf(params?.project);
        const sources = await loadConfigSources({
          globalDir: deps.globalDir,
          ...(unit.spec.projectDir === undefined ? {} : { projectDir: unit.spec.projectDir }),
          workspaceDir: join(unit.spec.repoDir, ".harnessd"),
        });
        return { sources };
      },
    },
    {
      method: "GET",
      path: "/api/projects/:project/task-source",
      handler: async ({ params }) => {
        const unit = projectUnitOf(params?.project);
        const merged = await loadConfigForRepo({
          globalDir: deps.globalDir,
          repoDir: unit.spec.repoDir,
        });
        // The Project file's own value, or null when it sets none (the global route's shape).
        let configured: TaskSourceId | null = null;
        if (unit.spec.projectDir !== undefined) {
          try {
            const text = await readFile(join(unit.spec.projectDir, "config.toml"), "utf8");
            const value = (parseToml(text) as { task_source?: unknown }).task_source;
            if (typeof value === "string" && isTaskSourceId(value)) configured = value;
          } catch {
            // An absent or broken file reads as "the Project sets none".
          }
        }
        return { source: resolveTaskSource(merged), configured };
      },
    },
    {
      method: "GET",
      path: "/api/projects/:project/status",
      handler: async ({ params }) => {
        const unit = projectUnitOf(params?.project);
        // One run at a time per Project, like GET /api/status shares one run (the checks
        // reuse the worktree write and the limit reads).
        const name = unit.spec.name;
        const run =
          projectChecks.get(name) ??
          deps
            .checks({
              ...options,
              repoDir: unit.spec.repoDir,
              project: name,
              servingPort: true,
            })
            .finally(() => projectChecks.delete(name));
        projectChecks.set(name, run);
        return { checks: await run };
      },
    },
    {
      method: "GET",
      path: "/api/projects/:project/linear/survey",
      handler: async ({ params }) => {
        const unit = projectUnitOf(params?.project);
        const client = await surveyClient(unit);
        try {
          return await surveyWorkspace(client);
        } catch (error) {
          if (error instanceof LinearError) {
            throw new HttpError(502, "linear_error", error.message);
          }
          throw error;
        }
      },
    },
    {
      method: "GET",
      path: "/api/projects/:project/linear/adoption",
      handler: async ({ params }) => {
        const unit = projectUnitOf(params?.project);
        const merged = await loadConfigForRepo({
          globalDir: deps.globalDir,
          repoDir: unit.spec.repoDir,
        });
        // The route contract is the status check, not the config alone: a removed key makes
        // linear.adopted missing even though an old adopted_at is still in the file.
        const checks = await deps.checks({
          ...options,
          repoDir: unit.spec.repoDir,
          project: unit.spec.name,
          servingPort: true,
          connectionsOnly: ["linear"],
        });
        const check = checks.find((candidate) => candidate.id === "linear.adopted");
        const keyCheck = checks.find((candidate) => candidate.id === "linear.key");
        // D-023, MET-1085: a linear.adopted that only waits on linear.key says "not checked".
        // The answer names the key's own detail, and keyMissing when no key resolves at all.
        const waitsOnKey =
          check !== undefined &&
          check.state !== "ok" &&
          check.detail === "not checked" &&
          keyCheck !== undefined &&
          keyCheck.state !== "ok";
        const keyMissing = waitsOnKey && !(await linearKeyResolves(unit));
        return {
          ...linearAdoptionView(merged.linear),
          adopted: check?.state === "ok",
          ...(check === undefined || check.state === "ok"
            ? {}
            : { reason: waitsOnKey ? keyCheck.detail : check.detail }),
          ...(keyMissing ? { keyMissing: true } : {}),
        };
      },
    },
    {
      method: "POST",
      path: "/api/projects/:project/linear/propose",
      handler: async ({ params }): Promise<JsonResult> => {
        const unit = projectUnitOf(params?.project);
        return new JsonResult(202, await unit.chat.proposeLinear());
      },
    },
    {
      method: "POST",
      path: "/api/projects/:project/linear/adopt",
      handler: async ({ body, params }) => {
        const unit = projectUnitOf(params?.project);
        const projectDir = unit.spec.projectDir;
        if (projectDir === undefined) {
          throw new HttpError(
            404,
            "unknown_project",
            `Project "${unit.spec.name}" has no Project config to adopt into.`,
          );
        }
        const parsed = parseLinearAdoptBody(body);
        // R4: the repo layer merges last, so a `task_source = "markdown"` there would win
        // after a restart while the live source switches to Linear. Refuse before any write.
        const conflict = await repoTaskSourceConflict(unit.spec.repoDir);
        if (conflict !== undefined) {
          throw new HttpError(
            409,
            "task_source_conflict",
            `Project "${unit.spec.name}" cannot adopt Linear: ${conflict.file} sets task_source = "${conflict.source}", which wins over the Project after a restart. Remove it or set task_source = "linear".`,
          );
        }
        const key = await linearKeyFor(unit);
        // Capture the key this survey validates against. A key save during the remote calls
        // can switch workspaces, so the adoption checks the same key before it writes or
        // activates anything (MET-460 R2).
        const client = new LinearClient({
          apiKey: async () => key,
          ...(deps.status.fetch === undefined ? {} : { fetch: deps.status.fetch }),
        });
        const keyUnchanged = async (): Promise<void> => {
          const current = await linearKeyFor(unit);
          if (current !== key) {
            throw new HttpError(
              409,
              "linear_key_changed",
              "The Project's Linear key changed during adoption. Run the survey again and confirm the new workspace.",
            );
          }
        };
        // R1: the repo layer merges over the Project, so its [linear] table changes the team
        // and project the loop will actually poll. Read it before any write.
        const repoLayer = await repoLinearConfig(unit.spec.repoDir);
        const repoLinear = repoLayer?.linear;
        const repoSnapshot = JSON.stringify(repoLinear ?? null);
        // R2: reserve the new queue before any remote or config write. The old claim stays
        // until the source switch, so the live loop's queue never goes unguarded.
        let reservation: QueueReservation | undefined;
        try {
          // A fresh survey checks every name the owner confirmed (D-096).
          const survey = await surveyWorkspace(client);
          // R1: the survey names each team and project by key or name and by id, so a claim
          // by one form and a reservation by the other resolve to one queue.
          for (const team of survey.teams) {
            teamAliases.learn(team);
            for (const project of team.projects) teamAliases.learnProject(project);
          }
          const plan = validateLinearAdoption(survey, parsed);
          // R1: merge the repo layer over the confirmed mapping, then validate and reserve the
          // effective queue. The canonical plan names keep the claim and the polled scope in
          // the same form, even when a layer named the team or project by UUID.
          const base = {
            team_id: plan.teamId,
            project: plan.project,
            milestone: plan.milestone,
            states: plan.states,
            area_labels: plan.areaLabels,
            title_pattern: plan.titlePattern,
            body_template: plan.bodyTemplate,
          };
          const mergedLinear = {
            team_id: repoLinear?.team_id ?? base.team_id,
            project: repoLinear?.project ?? base.project,
            milestone: repoLinear?.milestone ?? base.milestone,
            states: { ...base.states, ...(repoLinear?.states ?? {}) },
            area_labels: repoLinear?.area_labels ?? base.area_labels,
            title_pattern: repoLinear?.title_pattern ?? base.title_pattern,
            body_template: repoLinear?.body_template ?? base.body_template,
          };
          // D-096: the saved choice is the owner's. A repo key that would replace it is a
          // conflict the owner resolves, refused before any reservation, remote state or write.
          const conflict = (keys: readonly string[]) =>
            new HttpError(
              409,
              "linear_mapping_conflict",
              `Project "${unit.spec.name}" cannot adopt the confirmed Linear mapping: ${repoLayer?.file ?? "the repo layer"} sets ${keys.join("; ")}, which wins over the Project after the merge. Remove it from the repo layer, or confirm that value instead.`,
            );
          let effective: ReturnType<typeof validateLinearAdoption>;
          try {
            effective = validateLinearAdoption(survey, {
              team_id: mergedLinear.team_id,
              ...(mergedLinear.project.trim() === "" ? {} : { project: mergedLinear.project }),
              ...(mergedLinear.milestone.trim() === ""
                ? {}
                : { milestone: mergedLinear.milestone }),
              states: mergedLinear.states,
              area_labels: mergedLinear.area_labels,
              ...(parsed.createStates === undefined ? {} : { createStates: parsed.createStates }),
              ...(mergedLinear.title_pattern === ""
                ? {}
                : { title_pattern: mergedLinear.title_pattern }),
              ...(mergedLinear.body_template === ""
                ? {}
                : { body_template: mergedLinear.body_template }),
            });
          } catch (error) {
            // The confirmed mapping passed, so only a repo key can fail the merged one.
            if (error instanceof HttpError && repoLinear !== undefined) {
              throw conflict([error.message]);
            }
            throw error;
          }
          const conflicts =
            repoLinear === undefined ? [] : adoptionConflicts(plan, effective, repoLinear);
          if (conflicts.length > 0) throw conflict(conflicts);
          const linear = {
            team_id: effective.teamId,
            project: effective.project,
            milestone: effective.milestone,
            states: effective.states,
            area_labels: effective.areaLabels,
            title_pattern: effective.titlePattern,
            body_template: effective.bodyTemplate,
          };
          const current = await loadConfigForRepo({
            globalDir: deps.globalDir,
            repoDir: unit.spec.repoDir,
          });
          const nextScope = queueScope("linear", { ...current, linear });
          const reserved = queueClaims.reserve(unit.spec.name, nextScope);
          if (reserved.busy === true) {
            throw new HttpError(
              409,
              "busy",
              `Project "${unit.spec.name}" is already adopting a Linear workspace.`,
            );
          }
          if (reserved.owner !== undefined) {
            throw new HttpError(409, SHARED_SOURCE_CHECK, sharedSourceMessage(reserved.owner));
          }
          reservation = reserved.reservation;
          // The repo layer can change while the remote calls run. Check before the write, and
          // again in refreshAdoption before the commit, so a drift writes and commits nothing.
          const mappingStillConfirmed = async (): Promise<boolean> => {
            const loaded = await loadConfigForRepo({
              globalDir: deps.globalDir,
              repoDir: unit.spec.repoDir,
            });
            const now = queueScope("linear", loaded);
            const sameScopeNow =
              reservation?.scope !== undefined &&
              now !== undefined &&
              sameScope(reservation.scope, now);
            const sameStates = Object.entries(linear.states).every(
              ([state, name]) =>
                ((loaded.linear.states as Record<string, string> | undefined)?.[state] ?? "")
                  .trim()
                  .toLowerCase() === name.trim().toLowerCase(),
            );
            return sameScopeNow && sameStates;
          };
          const repoUnchanged = async (): Promise<boolean> => {
            const now = await repoLinearConfig(unit.spec.repoDir);
            return JSON.stringify(now?.linear ?? null) === repoSnapshot;
          };
          const drifted = async (): Promise<HttpError> => {
            if (reservation !== undefined) queueClaims.releaseReservation(reservation);
            return new HttpError(
              409,
              "linear_mapping_changed",
              "The repo layer changed the Linear team, project or states while adoption was writing. Run the survey again.",
            );
          };
          // R8: validate the whole edited config before creating any remote state.
          const configPath = join(projectDir, "config.toml");
          const write = {
            ...linear,
            adopted_at: new Date().toISOString(),
          };
          await prepareLinearAdoption(configPath, write);
          const created = await createAdoptionStates(client, effective);
          // A key save or a repo mapping change during the remote calls must not commit.
          await keyUnchanged();
          if (!(await repoUnchanged())) throw await drifted();
          // R5: the final edit re-reads and validates under the config lock, so a save that
          // landed during the remote call survives instead of being overwritten.
          await writeLinearAdoption(configPath, write);
          await keyUnchanged();
          if (!(await mappingStillConfirmed())) throw await drifted();
          await refreshAdoption(unit, reservation, linear);
          const merged = await loadConfigForRepo({
            globalDir: deps.globalDir,
            repoDir: unit.spec.repoDir,
          });
          return {
            ...linearAdoptionView(merged.linear),
            ...(Object.keys(created).length === 0 ? {} : { createdStates: created }),
          };
        } catch (error) {
          // Release only this request's reservation; never touch a claim another request took.
          if (reservation !== undefined) queueClaims.releaseReservation(reservation);
          if (error instanceof LinearError) {
            throw new HttpError(502, "linear_error", error.message);
          }
          if (error instanceof ConfigError || error instanceof TeamEditError) {
            throw new HttpError(400, "invalid_config", error.message);
          }
          throw error;
        }
      },
    },
  ];

  return {
    get routes() {
      return [
        ...projectApi,
        ...globalRoutes,
        ...status,
        ...secretApi,
        ...projectSettings,
        ...(page ?? []),
      ];
    },
    loop: runningLoop,
    loops: group,
    projects: () =>
      units.map((u) => ({
        name: u.spec.name,
        repoDir: u.spec.repoDir,
        ...(u.spec.projectDir === undefined ? {} : { projectDir: u.spec.projectDir }),
        primary: u.primary,
        state: u.active ? "running" : "setup",
        blocking: u.active ? [] : u.setupBlocking,
      })),
    visibilities: () => units.flatMap((u) => (u.active ? [u.active.visibility] : [])),
    linear: runningLinear,
    adapters: () => primary.active?.adapters,
    board: () => (runningLoop() ? primary.boardSource : undefined),
    visibility: () => primary.active?.visibility,
    teamId: () => primary.active?.teamId,
    pause,
    started,
    start,
    prepare,
    startBlockers,
    begin,
    secrets,
    options,
    logs,
    chat: primary.chat,
    log,
    github: primary.github,
    selfUpdateRunner: deps.selfUpdateRunner,
    stopSignal: deps.stopSignal,
    get hasUi() {
      return (page?.length ?? 0) > 0;
    },
    close: () => {
      group.stop();
      offLog();
      for (const unit of units) {
        unit.close();
        // The loops stopped: each releases the queue it owned.
        queueClaims.release(unit.spec.name);
      }
      bus.close();
    },
  };
}
