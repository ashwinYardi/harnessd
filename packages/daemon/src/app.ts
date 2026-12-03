// The daemon's app: every object and every route that `harnessd run` serves (MET-281). The
// CLI passes its seams in, then starts the HTTP server with `routes`. See docs/ARCHITECTURE.md.
import { basename, join } from "node:path";
import {
  type AgentsSnapshot,
  type BoardSnapshot,
  CHARACTERS,
  ConfigError,
  type CoordinatorStateView,
  type HarnessAdapter,
  type HarnessId,
  type HoldEndAnswer,
  type LoopView,
  type MergedConfig,
  type MetricsView,
  resolveTaskSource,
  type StudioSnapshot,
} from "@harnessd/shared";
import { createClaudeCodeAdapter } from "./adapters/claude-code.ts";
import { createCodexAdapter } from "./adapters/codex.ts";
import { createLimitReader, harnessLimitSources, type LimitReader } from "./adapters/limit-read.ts";
import { createOpenCodeAdapter } from "./adapters/opencode.ts";
import { saveMissingCharacters } from "./config/characters.ts";
import { findProjectForRepo, loadConfigForRepo } from "./config/project.ts";
import {
  createFilePauseStore,
  createPauseController,
  type PauseControl,
  type PauseState,
  type PauseStore,
} from "./control/pause.ts";
import {
  type CoordinatorChat,
  coordinatorRoutes,
  createCoordinatorChat,
} from "./coordinator/chat.ts";
import { openThreadStore } from "./coordinator/chat-store.ts";
import {
  type CoordinatorStatePublisher,
  createCoordinatorStatePublisher,
} from "./coordinator/coordinator-state.ts";
import { createFileHoldStore, importLegacyHolds, legacyHoldFiles } from "./coordinator/holds.ts";
import {
  type CoordinatorLoop,
  createCoordinatorLoop,
  HoldImportPendingError,
  type LoopSnapshot,
} from "./coordinator/loop.ts";
import { createFileMetricsStore, createMetricsRecorder } from "./coordinator/metrics.ts";
import {
  createQuestionAnswerer,
  createQuestionFeed,
  type QuestionFeed,
} from "./coordinator/questions.ts";
import { createScheduler } from "./coordinator/scheduler.ts";
import type { SlackFetch } from "./coordinator/slack.ts";
import { createFileLoopStore } from "./coordinator/state.ts";
import { createVisibility, type Visibility } from "./coordinator/visibility.ts";
import { createGhCli, type GitHub } from "./github/client.ts";
import type { ListReadyOptions } from "./linear/client.ts";
import { repoNameFor } from "./project/migrate.ts";
import { secretRoutes } from "./secrets/routes.ts";
import { createSecretStore, SecretError, type SecretStore } from "./secrets/store.ts";
import type { SelfUpdateRunner } from "./selfupdate/detect.ts";
import type { SelfUpdater } from "./selfupdate/index.ts";
import { createBoardWriter, issueRoutes, withLinearErrors } from "./server/board-writer.ts";
import { type BodySpec, parseBody } from "./server/body.ts";
import { createEventBus } from "./server/events.ts";
import { createLogBuffer, type LogBuffer } from "./server/logs.ts";
import { HttpError, JsonResult, type Route } from "./server/router.ts";
import { staticRoutes } from "./server/static.ts";
import { agentsView, type BoardReader, createBoardSource, createUiApi } from "./server/ui.ts";
import { emptyBody, type SetupRunner, setupRoutes } from "./setup/routes.ts";
import { statusRoutes } from "./status/route.ts";
import { type Check, isBlocking, type StatusOptions } from "./status/status.ts";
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
  check: "linear.key" | "linear.team" | "tasks.source" | "config";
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
    // Saved value or reference first, then LINEAR_API_KEY (D-030).
    try {
      if ((await secrets.value("linear.api_key")) === undefined) {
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
): Partial<Record<HarnessId, HarnessAdapter>> {
  const claudeBin = config.harnesses["claude-code"]?.bin;
  const codexBin = config.harnesses.codex?.bin;
  const openCodeBin = config.harnesses.opencode?.bin;
  return {
    "claude-code": createClaudeCodeAdapter({
      permissionMode,
      ...(claudeBin ? { bin: claudeBin } : {}),
    }),
    codex: createCodexAdapter(codexBin ? { bin: codexBin } : {}),
    opencode: createOpenCodeAdapter(openCodeBin ? { bin: openCodeBin } : {}),
  };
}

/**
 * The harness ids a hold can be on: each one `harnessAdapters` builds an adapter for
 * (MET-399). Any other id is 404 not_found.
 */
export const HOLD_HARNESSES: readonly HarnessId[] = ["claude-code", "codex", "opencode"];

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
  /** Prints one log line. createApp keeps the same line for the UI (MET-18). */
  log: (line: string) => void;
  /** The GitHub client. Default: the `gh` CLI in the workspace (D-002). */
  github?: GitHub;
  intervalMs: number;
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
}

/** What `createApp` builds for one daemon. */
export interface DaemonApp {
  /** Every route, except the pause routes and /health. The pages join at `begin`. */
  routes: Route[];
  /** The running loop, or undefined in setup. */
  loop: () => CoordinatorLoop | undefined;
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
  /** Reads the readiness after the self-update work and builds the loop from that one read. */
  prepare: (selfUpdater?: SelfUpdater) => Promise<LoopReadiness>;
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

/** Builds every object and every route of one daemon. */
export async function createApp(deps: AppDeps): Promise<DaemonApp> {
  // One bus for every published event: pause, agents, loop, board and log (D-024, MET-264).
  const bus = createEventBus();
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
  const loops: CoordinatorLoop[] = [];
  const pause = createPauseController({
    store: watchedPauseStore,
    loops,
    onChange: publishPause,
  });
  const logs = createLogBuffer();
  // The CLI prints each line; the app pushes the same line to the buffer of the UI.
  const log = (line: string) => {
    deps.log(line);
    logs.push(line);
  };
  // One store for the loop, the checks and Settings, so they share the op cache (D-030).
  const secrets = createSecretStore({ globalDir: deps.globalDir, env: deps.env });
  // MET-353: one limit reader for the loop, the status check and Settings (D-078).
  const limits =
    deps.limits ??
    createLimitReader({
      sources: harnessLimitSources({
        env: deps.env,
        cwd: deps.repoDir,
        config: () => loadConfigForRepo({ globalDir: deps.globalDir, repoDir: deps.repoDir }),
        ...(deps.status.isExecutable ? { isExecutable: deps.status.isExecutable } : {}),
        ...(deps.status.exec ? { exec: deps.status.exec } : {}),
      }),
    });
  const taskSources = deps.taskSources ?? defaultTaskSources();
  const options: StatusOptions = {
    ...deps.status,
    secrets,
    limits,
    ...(deps.taskSources ? { taskSources: deps.taskSources } : {}),
  };
  const github = deps.github ?? createGhCli({ cwd: deps.repoDir });
  // The Project that lists the repo (D-091): its folder holds the state, the thread and the
  // vault. With none, or a config the lookup cannot read, the old repo paths stay.
  const projectDir = (await findProjectForRepo(deps.globalDir, deps.repoDir).catch(() => undefined))
    ?.dir;
  const inProject = projectDir === undefined ? {} : { projectDir };
  // D-092: one hold store and one scheduler per daemon. Every Project loop shares them.
  const holds = createFileHoldStore(deps.globalDir);
  let globalLimits = { maxProjects: 2, maxRuns: 4 };
  const scheduler = createScheduler({ limits: () => globalLimits });
  const projectName = basename(projectDir ?? deps.repoDir);
  // Per-ticket metrics (MET-288): built in setup too, so GET /api/metrics reads the file.
  const metrics = createMetricsRecorder({
    store: createFileMetricsStore(deps.repoDir, projectDir),
    log,
  });
  /** The latest status checks, held for the loop's harness order (D-048). */
  let latestChecks: readonly Check[] | undefined;
  let selfUpdater = deps.selfUpdater;
  let active: Built | undefined;
  /** The coordinator chat: one thread and session per repo (MET-309, D-074). */
  let chat: CoordinatorChat | undefined;
  /** The loop of the last readiness read, or its blocker. Built before the start checks. */
  let initial: Built | LoopBlocker | undefined;
  /** The readiness read that `initial` and the board use. */
  let readinessState: LoopReadiness | undefined;
  /** The built page routes. createApp reads no UI file before the `--once` refusals. */
  let page: Route[] | undefined;
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  // The accessors are the one way to the running state. They answer undefined in setup.
  const runningLoop = () => active?.loop;
  const runningLinear = () => active?.linear;
  const runningAdapters = () => active?.adapters;
  const runningTeam = () => active?.team;
  let setupConfig = deps.config;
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
  const runningConfig = () => active?.config ?? setupConfig;
  const runningVisibility = () => active?.visibility;
  const runningTeamId = () => active?.teamId;

  let setupBlocking: string[] = [];

  const repoName = await repoNameFor(deps.repoDir);

  const agentsSnapshot = (): AgentsSnapshot =>
    agentsView(runningConfig(), runningLoop()?.snapshot() ?? EMPTY_SNAPSHOT, {
      checks: latestChecks,
      adapters:
        active === undefined ? undefined : new Set(Object.keys(active.adapters) as HarnessId[]),
    });

  /** The loop state as GET /api/loop shows it, without running the checks again. */
  const currentLoopView = (): LoopView => {
    const built = active;
    if (built !== undefined) {
      const { limits, selfUpdate } = built.loop.snapshot();
      return {
        state: "running",
        blocking: [],
        repo: repoName,
        limits,
        ...(selfUpdate ? { selfUpdate } : {}),
      };
    }
    return { state: "setup", blocking: setupBlocking, repo: repoName };
  };

  const publishAgents = (): void => {
    bus.publish({ type: "agents", data: agentsSnapshot() });
  };
  const publishLoop = (): void => {
    bus.publish({ type: "loop", data: currentLoopView() });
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
      const data = (await current?.studio(source)) ?? {
        lanes: [],
        merges: [],
        at: new Date().toISOString(),
      };
      if (
        studioSnapshot !== undefined &&
        JSON.stringify([studioSnapshot.lanes, studioSnapshot.merges]) ===
          JSON.stringify([data.lanes, data.merges])
      ) {
        return studioSnapshot;
      }
      studioSnapshot = data;
      bus.publish({ type: "studio", data });
      return data;
    })();
    publishingStudio = next;
    return next;
  }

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
      .catch((error: unknown) => log(`Studio: ${String(error)}`))
      .finally(() => {
        observingStudio = false;
        if (studioRequested) requestStudio();
      });
  }

  /**
   * The loop changed: publish the agents and loop views, and the board from the cache. The
   * loop's own marks (agent, blocked, tokens) change the board without a Linear read (D-024).
   */
  const publishOnChange = (): void => {
    publishAgents();
    publishLoop();
    const board = boardSource.cached?.();
    if (board !== undefined) bus.publish({ type: "board", data: board });
  };

  async function buildLoop(ready: LoopReadiness): Promise<Built | LoopBlocker> {
    if (!ready.ready) return ready;
    const { config, teamId, team, source: sourceId } = ready;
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
        linearKey: () => secrets.value("linear.api_key"),
        repoDir: deps.repoDir,
        log,
      });
    let loop: CoordinatorLoop | undefined;
    const visibility = createVisibility({
      webhookUrl: () => secrets.value("slack.webhook_url"),
      slack: config.slack,
      repoDir: deps.repoDir,
      ...inProject,
      inProgress: () => (loop?.running() ?? []).map((key) => ({ key })),
      releaseExpiredHolds: () => loop?.releaseExpiredHolds(),
      metrics: () => metrics.snapshot(),
      log,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    const adapters = harnessAdapters(config, deps.permissionMode);
    globalLimits = { maxProjects: config.limits.max_projects, maxRuns: config.limits.max_runs };
    loop = createCoordinatorLoop({
      config,
      holds,
      // D-092: every Project's legacy holds, and this repo's when no Project lists it, reach
      // the global store before the loop's first tick does any work.
      importHolds: async () =>
        importLegacyHolds(
          holds,
          await legacyHoldFiles(
            deps.globalDir,
            projectDir === undefined ? deps.repoDir : undefined,
          ),
        ),
      scheduler: scheduler.project(projectName),
      linear,
      adapters,
      worktrees: createGitWorktrees({
        repoDir: deps.repoDir,
        root: join(deps.globalDir, "worktrees"),
      }),
      github,
      store: createFileLoopStore(deps.repoDir, projectDir),
      repoDir: deps.repoDir,
      ...inProject,
      skillsDir: join(deps.globalDir, "skills"),
      // Each part and QA run gets the synced harness files and the vaults (MET-55).
      globalDir: deps.globalDir,
      intervalMs: deps.intervalMs,
      paused: async () => (await readPause()).paused,
      ...(selfUpdater && config.daemon.self_update
        ? {
            selfUpdate: {
              updater: selfUpdater,
              pause: async (reason: string) => {
                return watchedPauseStore.pause(reason);
              },
            },
          }
        : {}),
      notifier: visibility.notifier,
      metrics,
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
        publishOnChange();
        // Tool-action changes can be frequent. Let the outstanding read finish first.
        requestStudio();
        coordinatorState.refresh();
      },
      log,
      // The coordinator forwards the first event of each tool call to the live log.
      onAgentEvent: (run, event) => {
        if (event.type === "tool") {
          logs.push(`${event.name} ${event.summary}`, {
            source: run.agent,
            issueKey: run.issueKey,
          });
        }
      },
      // D-033: a self-update waits for a running chat turn as it waits for runs.
      chatRunning: () => chat?.running() === true,
      // The D-011 escalations also open a question card in the coordinator chat (MET-315).
      questions: questionFeed,
    });
    return { loop, linear, adapters, team, teamId, config, visibility };
  }

  /**
   * Reads what blocks the loop and builds it eagerly from that one config read. The CLI calls
   * it after the self-update work and before the start checks, so the loop, the board and the
   * blocker all use the same scope.
   */
  const prepare = async (updater?: SelfUpdater): Promise<LoopReadiness> => {
    if (updater) selfUpdater = updater;
    if (readinessState !== undefined && initial !== undefined) return readinessState;
    try {
      const workspaceDir = join(deps.repoDir, ".harnessd");
      const config = await loadConfigForRepo({
        globalDir: deps.globalDir,
        repoDir: deps.repoDir,
      });
      // New characters go to the layer that holds the team: the Project when one lists the repo.
      setupConfig = await saveMissingCharacters(
        deps.globalDir,
        projectDir ?? workspaceDir,
        config,
        deps.characterRandom,
        deps.repoDir,
      );
      warnUnknownCharacters(setupConfig);
    } catch (error) {
      log(`warn: could not save teammate characters: ${(error as Error).message}`);
    }
    readinessState = await findLoopBlocker({
      repoDir: deps.repoDir,
      globalDir: deps.globalDir,
      secrets,
      taskSources,
    });
    initial = await buildLoop(readinessState);
    return readinessState;
  };

  // The CLI saves its checks here, then starts the server. It does not check here again.
  const begin = async (startChecks: readonly Check[]): Promise<void> => {
    // Read the built UI only after the `--once` refusals, so a UI error cannot hide one.
    page ??= await staticRoutes(deps.uiDir);
    if (initial === undefined) await prepare();
    latestChecks = startChecks;
    if (initial !== undefined && !isBlocker(initial) && !startChecks.some(isBlocking)) {
      active = initial;
      loops.push(initial.loop);
    }
    setupBlocking = startChecks.filter(isBlocking).map((check) => check.id);
    if (initial !== undefined && isBlocker(initial)) {
      setupBlocking = [...new Set([initial.check, ...setupBlocking])];
    }
    // The first frame set, so a client that connects before any change sees current state.
    try {
      // Reading through the watched store publishes the current flag, CLI writes included.
      await pause.status();
    } catch {
      // The status route reports an unreadable pause flag.
    }
    bus.publish({ type: "board", data: boardSource.cached?.() ?? { fetchedAt: null, issues: [] } });
    publishOnChange();
  };

  // The blocking ids from the checks as they are now, the loop's own blocker first.
  // `fresh` re-checks each harness sandbox; Start uses it, GET /api/loop may cache (MET-115).
  const currentBlocking = async (
    fresh = false,
  ): Promise<{ blocking: string[]; blocker?: LoopBlocker }> => {
    const now = await deps.checks({ ...options, servingPort: true, freshWorktreeWrite: fresh });
    const before = harnessCheckStates(latestChecks);
    latestChecks = now;
    // MET-384: a harness check that changed moves the chain, so the agents event is published.
    if (before !== harnessCheckStates(now)) publishAgents();
    const ready = await findLoopBlocker({
      repoDir: deps.repoDir,
      globalDir: deps.globalDir,
      secrets,
      taskSources,
    });
    const ids = now.filter(isBlocking).map((check) => check.id);
    setupBlocking = ready.ready ? ids : [...new Set([ready.check, ...ids])];
    if (!active) publishLoop();
    return ready.ready ? { blocking: setupBlocking } : { blocking: setupBlocking, blocker: ready };
  };

  const start = async (): Promise<LoopView> => {
    if (active) return currentLoopView();
    let now = await currentBlocking(true);
    // A blocker may be old or a one-time timeout. Run the checks once more and use that result.
    if (now.blocking.length > 0) now = await currentBlocking(true);
    if (now.blocking.length > 0) {
      throw new HttpError(
        409,
        "setup_incomplete",
        `Fix these first: ${now.blocking.join(", ")}.${now.blocker ? ` ${now.blocker.message}` : ""}`,
      );
    }
    const next = await buildLoop(
      await findLoopBlocker({
        repoDir: deps.repoDir,
        globalDir: deps.globalDir,
        secrets,
        taskSources,
      }),
    );
    if (isBlocker(next)) {
      throw new HttpError(
        409,
        "setup_incomplete",
        `Fix these first: ${next.check}. ${next.message}`,
      );
    }
    if (active) return currentLoopView();
    active = next;
    loops.push(next.loop);
    // Start moved the loop from setup to running (D-026).
    publishOnChange();
    resolveStarted();
    return currentLoopView();
  };

  // The board reads Linear through its cache; in setup it names the reason it is empty.
  const boardSource = createBoardSource({
    read: () => {
      const client = runningLinear();
      if (!client) {
        return Promise.reject(new Error("The loop has not started. Finish setup in Settings."));
      }
      return client.listBoard();
    },
    loop: () => runningLoop()?.snapshot() ?? EMPTY_SNAPSHOT,
  });

  // Every issue write goes through one serialized writer (MET-307, D-073).
  const boardWriter = createBoardWriter({
    linear: runningLinear,
    team: runningTeam,
    board: boardSource,
    loop: () => runningLoop()?.snapshot() ?? EMPTY_SNAPSHOT,
    shipped: () => runningLoop()?.shippedPrs() ?? {},
    bus,
    log,
  });

  // One coordinator thread per repo (MET-309), shared by the chat and the question feed:
  // the loop appends the question items, the answer route appends the answers (MET-315).
  const threadStore = openThreadStore({
    home: deps.globalDir,
    repoDir: deps.repoDir,
    repoName,
    ...inProject,
    cwd: deps.repoDir,
    log,
  });
  /** The live state, read on each refresh; built before the feed, which signals it. */
  const coordinatorState: CoordinatorStatePublisher = createCoordinatorStatePublisher({
    bus,
    signals: () => ({
      openQuestions: questionFeed.openQuestions(),
      coordinatorRun: runningLoop()?.coordinatorRun(),
      chatRunning: coordinatorChat.running(),
      polling: runningLoop()?.polling() ?? false,
    }),
  });
  let questionFeed!: QuestionFeed;
  questionFeed = createQuestionFeed({
    thread: threadStore,
    bus,
    log,
    onChange: () => coordinatorState.refresh(),
  });

  // One long-lived coordinator chat thread per repo, resumed for each message (MET-309).
  const coordinatorChat = createCoordinatorChat({
    repoDir: deps.repoDir,
    globalDir: deps.globalDir,
    repoName,
    ...inProject,
    skillsDir: join(deps.globalDir, "skills"),
    taskSource: () => resolveTaskSource(runningConfig()),
    config: runningConfig,
    adapters: runningAdapters,
    bus,
    log,
    ready: () => active !== undefined,
    held: (harness) =>
      (runningLoop()?.snapshot().limits ?? []).some(
        (limit) => limit.harness === harness && Date.parse(limit.until) > Date.now(),
      ),
    env: deps.env,
    // The shared thread, so the question items land in the same thread.jsonl (MET-315).
    store: threadStore,
    // A turn starting or ending is one of the live state's sources (MET-315).
    onTurnChange: () => coordinatorState.refresh(),
    ...(deps.cliBin === undefined ? {} : { cliBin: deps.cliBin }),
  });
  chat = coordinatorChat;
  // A turn the previous daemon left open is settled before any message is accepted.
  await coordinatorChat.recover();

  // The answer route's three board writes go through the same writer (MET-315, D-073).
  const questionAnswerer = createQuestionAnswerer({
    feed: questionFeed,
    writer: boardWriter,
    linear: runningLinear,
    ready: () => active !== undefined,
    log,
  });

  const questionRoutes: Route[] = [
    {
      method: "POST",
      path: "/api/coordinator/questions/:id/answer",
      handler: ({ body, params }) =>
        withLinearErrors(
          async () =>
            new JsonResult(
              200,
              await questionAnswerer.answer(parseQuestionId(params), parseAnswerBody(body)),
            ),
        ),
    },
    {
      method: "GET",
      path: "/api/coordinator/state",
      handler: (): CoordinatorStateView => coordinatorState.view(),
    },
  ];

  // Setup jobs publish on the same bus. Its first-connect job frames go before live events,
  // so the UI subscribes through the setup bus and gets the current cards at once.
  const setup = setupRoutes({
    repoDir: deps.repoDir,
    globalDir: deps.globalDir,
    env: deps.env,
    bus,
    checks: (o) => deps.checks({ ...options, ...o, servingPort: true }),
    ...(deps.setupRunner ? { runner: deps.setupRunner } : {}),
    limits,
    hold: (harness) =>
      runningLoop()
        ?.snapshot()
        .limits.find((l) => l.harness === harness),
    probe: (harness) => runningLoop()?.probeHold(harness),
    checksBefore: () => latestChecks,
    // A Recheck's fresh harness checks replace the held ones, so the harness order uses them.
    onChecks: (fresh) => {
      const ids = new Set(fresh.map((c) => c.id));
      const before = harnessCheckStates(latestChecks);
      latestChecks = [...(latestChecks ?? []).filter((c) => !ids.has(c.id)), ...fresh];
      if (before !== harnessCheckStates(latestChecks)) publishAgents();
    },
  });

  /**
   * A team save (MET-305): after the write, the running loop's agent table takes the merged
   * config's harness and model per agent, and the new table goes out as an agents event. The
   * next dispatch resolves it; a run in flight keeps its harness and model. The save waits
   * for the refresh, so the views show the new table right after it; a failed merged read is
   * logged, not a failed save.
   */
  const refreshLoopAgents = async (): Promise<void> => {
    try {
      const merged = await loadConfigForRepo({
        globalDir: deps.globalDir,
        repoDir: deps.repoDir,
      });
      setupConfig = merged;
      warnUnknownCharacters(merged);
      runningLoop()?.refreshAgents(merged.agents);
      runningLoop()?.refreshLimits(merged.limits);
      globalLimits = { maxProjects: merged.limits.max_projects, maxRuns: merged.limits.max_runs };
      if (active !== undefined) active.config = merged;
      publishAgents();
    } catch (e) {
      log(`team save: the loop could not refresh its agents: ${(e as Error).message}`);
    }
  };

  const setupRoutesWithTeamRefresh: Route[] = setup.routes.map((route) =>
    route.method === "POST" &&
    (route.path === "/api/team" || route.path === "/api/limits/token-budget")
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

  const ui = createUiApi({
    bus: setup.bus,
    board: boardSource,
    agents: agentsSnapshot,
    studio: publishStudio,
    logs,
  });

  const loopRoutes: Route[] = [
    {
      method: "GET",
      path: "/api/loop",
      // Only reads: in setup it runs the checks again, so a saved key or a setup action
      // shows at once (D-026). It never starts the loop. `selfUpdate` is the last
      // self-update, once there was one (docs/API.md).
      handler: async (): Promise<LoopView> => {
        const running = runningLoop();
        if (!running) {
          return { state: "setup", blocking: (await currentBlocking()).blocking, repo: repoName };
        }
        return currentLoopView();
      },
    },
    { method: "POST", path: "/api/start", handler: start },
    // MET-399: the owner ends a hold. The harness comes from the path; the body is {}.
    {
      method: "POST",
      path: "/api/harnesses/:id/hold/end",
      handler: async ({ body, params }): Promise<HoldEndAnswer> => {
        const harness = holdHarness(params?.id);
        emptyBody(body);
        const running = runningLoop();
        if (!running) {
          // Holds live in loop state; in setup there is no loop, so name what blocks it.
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
    // Per-ticket rows and the totals next to their targets (MET-288, docs/API.md).
    {
      method: "GET",
      path: "/api/metrics",
      handler: (request): Promise<MetricsView> => {
        const raw = request.query?.get("limit");
        if (raw === null || raw === undefined) return metrics.snapshot();
        if (!/^[1-9]\d{0,3}$/.test(raw)) {
          throw new HttpError(400, "invalid_query", "limit must be a whole number from 1 to 9999");
        }
        return metrics.snapshot({ limit: Number(raw) });
      },
    },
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
  const secretApi = secretRoutes({
    store: secrets,
    checks: (o) => deps.checks({ ...options, ...o, servingPort: true }),
    log,
  });

  return {
    get routes() {
      return [
        ...ui.routes,
        ...issueRoutes(boardWriter),
        ...coordinatorRoutes(coordinatorChat),
        ...questionRoutes,
        ...status,
        ...loopRoutes,
        ...setupRoutesWithTeamRefresh,
        ...secretApi,
        ...(page ?? []),
      ];
    },
    loop: runningLoop,
    linear: runningLinear,
    adapters: runningAdapters,
    board: () => (runningLoop() ? boardSource : undefined),
    visibility: runningVisibility,
    teamId: runningTeamId,
    pause,
    started,
    start,
    prepare,
    begin,
    secrets,
    options,
    logs,
    chat: coordinatorChat,
    log,
    github,
    selfUpdateRunner: deps.selfUpdateRunner,
    stopSignal: deps.stopSignal,
    get hasUi() {
      return (page?.length ?? 0) > 0;
    },
    close: () => {
      ui.close();
      bus.close();
    },
  };
}
