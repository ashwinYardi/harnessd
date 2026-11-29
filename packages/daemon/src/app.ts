// The daemon's app: every object and every route that `harnessd run` serves (MET-281). The
// CLI passes its seams in, then starts the HTTP server with `routes`. See docs/ARCHITECTURE.md.
import { join } from "node:path";
import {
  ConfigError,
  type HarnessAdapter,
  type HarnessId,
  type LoopView,
  type MergedConfig,
} from "@harnessd/shared";
import { createClaudeCodeAdapter } from "./adapters/claude-code.ts";
import { createCodexAdapter } from "./adapters/codex.ts";
import { createOpenCodeAdapter } from "./adapters/opencode.ts";
import { loadConfig } from "./config/load.ts";
import { createFilePauseStore, createPauseController, type PauseControl } from "./control/pause.ts";
import {
  type CoordinatorLoop,
  createCoordinatorLoop,
  type LoopSnapshot,
} from "./coordinator/loop.ts";
import type { SlackFetch } from "./coordinator/slack.ts";
import { createFileLoopStore } from "./coordinator/state.ts";
import { createVisibility, type Visibility } from "./coordinator/visibility.ts";
import type { GitHub } from "./github/client.ts";
import { LinearClient, type ListReadyOptions } from "./linear/client.ts";
import { secretRoutes } from "./secrets/routes.ts";
import { SecretError, type SecretStore } from "./secrets/store.ts";
import type { SelfUpdater } from "./selfupdate/index.ts";
import type { LogBuffer } from "./server/logs.ts";
import { HttpError, type Route } from "./server/router.ts";
import { staticRoutes } from "./server/static.ts";
import { agentsView, type BoardReader, createBoardSource, createUiApi } from "./server/ui.ts";
import { type SetupRunner, setupRoutes } from "./setup/routes.ts";
import { statusRoutes } from "./status/route.ts";
import { type Check, isBlocking, type StatusOptions } from "./status/status.ts";
import { createGitWorktrees } from "./worktrees/index.ts";

/** The fallback after the secret store (D-030). Read at the edge only; never logged. */
export const LINEAR_API_KEY_ENV = "LINEAR_API_KEY";

/** Runs the status checks. Tests replace it to fake the machine. */
export type RunChecks = (options: StatusOptions) => Promise<Check[]>;

/** Why the loop is not built: the check it stands for, and the line that names the fix. */
export interface LoopBlocker {
  ready: false;
  check: "linear.key" | "linear.team" | "config";
  message: string;
}

/** What the loop is built from, once nothing blocks it. */
export interface LoopReady {
  ready: true;
  config: MergedConfig;
  teamId: string;
  team: ListReadyOptions;
}

export type LoopReadiness = LoopBlocker | LoopReady;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Says what blocks the loop: the Linear key, the config or linear.team_id. It builds no
 * Linear client, notifier or loop, so it is safe to run on each read.
 */
export async function findLoopBlocker(deps: {
  repoDir: string;
  globalDir: string;
  secrets: SecretStore;
}): Promise<LoopReadiness> {
  const { repoDir, globalDir, secrets } = deps;
  const blocked = (check: LoopBlocker["check"], message: string): LoopBlocker => ({
    ready: false,
    check,
    message,
  });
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
  let config: MergedConfig;
  try {
    config = await loadConfig({ globalDir, workspaceDir: join(repoDir, ".harnessd") });
  } catch (e) {
    return blocked("config", (e as Error).message);
  }
  const teamId = config.linear.team_id?.trim();
  if (!teamId) {
    return blocked(
      "linear.team",
      'linear.team_id is not set. Add it to .harnessd/config.toml under [linear], e.g. team_id = "MET".',
    );
  }
  const team: ListReadyOptions = { teamId };
  const project = config.linear.project?.trim();
  if (project) {
    if (UUID.test(project)) team.projectId = project;
    else team.projectName = project;
  }
  return { ready: true, config, teamId, team };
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

/** The empty loop view a page reads in setup. */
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
  /** What the readiness read found: the config and team, or why the loop cannot start. */
  readiness: LoopReadiness;
  /** The start checks, held for the loop's harness order and for Start (D-048). */
  startChecks: readonly Check[];
  /** The status options, with the shared secret store. */
  options: StatusOptions;
  /** The secret store, shared with the checks and Settings (D-030). */
  secrets: SecretStore;
  /** Runs the status checks. */
  checks: RunChecks;
  /** The live log. */
  logs: LogBuffer;
  log: (line: string) => void;
  /** The GitHub client (the `gh` CLI, D-002). */
  github: GitHub;
  intervalMs: number;
  /** `--permission-mode`; a Claude Code flag (D-032, D-036). */
  permissionMode: string;
  /** The built UI. The CLI passes `io.uiDir ?? UI_DIR`. */
  uiDir: string;
  /** The Linear client. Default: one that reads the saved key on each request. */
  linear?: LinearClient;
  /** Slack posts go through it. Default globalThis.fetch. */
  fetch?: SlackFetch;
  /** Runs the fixed setup commands (install, update, sign in). Default: the real machine. */
  setupRunner?: SetupRunner;
  /** Rebuilds and restarts harnessd after a merge into its own repo (MET-63). */
  selfUpdater?: SelfUpdater;
}

/** What `createApp` builds for one daemon. */
export interface DaemonApp {
  /** Every route the daemon serves, except the pause routes and /health. */
  routes: Route[];
  /** The running loop, or undefined in setup. */
  loop: () => CoordinatorLoop | undefined;
  /** The Linear client of the running loop, or undefined in setup. */
  linear: () => LinearClient | undefined;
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
  /** True when staticRoutes found a built page. */
  hasUi: boolean;
  /** Stops the UI polling. Open streams end when the daemon closes. */
  close: () => void;
}

/** What the loop is built from, once nothing blocks it. */
interface Built {
  loop: CoordinatorLoop;
  linear: LinearClient;
  adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  team: ListReadyOptions;
  teamId: string;
  config: MergedConfig;
  visibility: Visibility;
}

const isBlocker = (value: Built | LoopBlocker): value is LoopBlocker => !("loop" in value);

/** Builds every object and every route of one daemon. */
export async function createApp(deps: AppDeps): Promise<DaemonApp> {
  const pauseStore = createFilePauseStore(deps.globalDir);
  const loops: CoordinatorLoop[] = [];
  const pause = createPauseController({ store: pauseStore, loops });
  // Read on each request, so a key replaced in Settings is used on the next tick.
  const linear =
    deps.linear ??
    new LinearClient({
      apiKey: async () => {
        const key = await deps.secrets.value("linear.api_key");
        if (key === undefined) throw new Error("No Linear key. Save one in Settings, Connections.");
        return key;
      },
    });
  /** The latest status checks, held for the loop's harness order (D-048). */
  let latestChecks: readonly Check[] | undefined = deps.startChecks;
  let active: Built | undefined;
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  async function buildLoop(ready: LoopReadiness): Promise<Built | LoopBlocker> {
    if (!ready.ready) return ready;
    const { config, teamId, team } = ready;
    let loop: CoordinatorLoop | undefined;
    const visibility = createVisibility({
      webhookUrl: () => deps.secrets.value("slack.webhook_url"),
      slack: config.slack,
      repoDir: deps.repoDir,
      inProgress: () => (loop?.running() ?? []).map((key) => ({ key })),
      releaseExpiredHolds: () => loop?.releaseExpiredHolds(),
      log: deps.log,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    const adapters = harnessAdapters(config, deps.permissionMode);
    loop = createCoordinatorLoop({
      config,
      linear,
      adapters,
      worktrees: createGitWorktrees({
        repoDir: deps.repoDir,
        root: join(deps.globalDir, "worktrees"),
      }),
      github: deps.github,
      store: createFileLoopStore(deps.repoDir),
      repoDir: deps.repoDir,
      skillsDir: join(deps.globalDir, "skills"),
      // Each part and QA run gets the synced harness files and the vaults (MET-55).
      globalDir: deps.globalDir,
      team,
      intervalMs: deps.intervalMs,
      paused: async () => (await pauseStore.read()).paused,
      ...(deps.selfUpdater && config.daemon.self_update
        ? {
            selfUpdate: {
              updater: deps.selfUpdater,
              pause: (reason: string) => pauseStore.pause(reason),
            },
          }
        : {}),
      notifier: visibility.notifier,
      // A harness whose start check failed is skipped in the role order (D-048).
      harnessChecks: () => latestChecks,
      // Each hold's start and end goes to the daily summary (MET-82).
      onHold: (event) => void visibility.hold(event),
      log: deps.log,
      // The coordinator forwards the first event of each tool call to the live log.
      onAgentEvent: (run, event) => {
        if (event.type === "tool") {
          deps.logs.push(`${event.name} ${event.summary}`, {
            source: run.agent,
            issueKey: run.issueKey,
          });
        }
      },
    });
    return { loop, linear, adapters, team, teamId, config, visibility };
  }

  const initial = await buildLoop(deps.readiness);
  if (!isBlocker(initial) && !deps.startChecks.some(isBlocking)) {
    active = initial;
    loops.push(initial.loop);
  }

  const runningView = (built: Built): LoopView => ({
    state: "running",
    blocking: [],
    limits: built.loop.snapshot().limits,
  });

  // The blocking ids from the checks as they are now, the loop's own blocker first.
  // `fresh` re-checks each harness sandbox; Start uses it, GET /api/loop may cache (MET-115).
  const currentBlocking = async (
    fresh = false,
  ): Promise<{ blocking: string[]; blocker?: LoopBlocker }> => {
    const now = await deps.checks({
      ...deps.options,
      servingPort: true,
      freshWorktreeWrite: fresh,
    });
    latestChecks = now;
    const ready = await findLoopBlocker(deps);
    const ids = now.filter(isBlocking).map((check) => check.id);
    if (ready.ready) return { blocking: ids };
    return { blocking: [...new Set([ready.check, ...ids])], blocker: ready };
  };

  const start = async (): Promise<LoopView> => {
    if (active) return runningView(active);
    const now = await currentBlocking(true);
    if (now.blocking.length > 0) {
      throw new HttpError(
        409,
        "setup_incomplete",
        `Fix these first: ${now.blocking.join(", ")}.${now.blocker ? ` ${now.blocker.message}` : ""}`,
      );
    }
    const next = await buildLoop(await findLoopBlocker(deps));
    if (isBlocker(next)) {
      throw new HttpError(
        409,
        "setup_incomplete",
        `Fix these first: ${next.check}. ${next.message}`,
      );
    }
    if (active) return runningView(active);
    active = next;
    loops.push(next.loop);
    resolveStarted();
    return runningView(next);
  };

  // The board reads Linear through its cache; in setup it names the reason it is empty.
  const board = createBoardSource({
    read: () =>
      active
        ? active.linear.listBoard(active.team)
        : Promise.reject(new Error("The loop has not started. Finish setup in Settings.")),
    loop: () => (active ? active.loop.snapshot() : EMPTY_SNAPSHOT),
  });

  const ui = createUiApi({
    board,
    agents: () =>
      active
        ? agentsView(active.config, active.loop.snapshot())
        : agentsView(deps.config, EMPTY_SNAPSHOT),
    logs: deps.logs,
    pause,
  });

  const loopRoutes: Route[] = [
    {
      method: "GET",
      path: "/api/loop",
      // Only reads: in setup it runs the checks again, so a saved key or a setup action
      // shows at once (D-026). It never starts the loop. `selfUpdate` is the last
      // self-update, once there was one (docs/API.md).
      handler: async (): Promise<LoopView> => {
        if (!active) return { state: "setup", blocking: (await currentBlocking()).blocking };
        const { selfUpdate } = active.loop.snapshot();
        return { ...runningView(active), ...(selfUpdate ? { selfUpdate } : {}) };
      },
    },
    { method: "POST", path: "/api/start", handler: start },
  ];

  const page = await staticRoutes(deps.uiDir);
  // GET /api/status polls often, so it reuses the worktree-write result for ten minutes.
  const status = statusRoutes(() =>
    deps.checks({ ...deps.options, servingPort: true, freshWorktreeWrite: false }),
  );
  const setup = setupRoutes({
    repoDir: deps.repoDir,
    globalDir: deps.globalDir,
    env: deps.env,
    checks: (o) => deps.checks({ ...deps.options, ...o, servingPort: true }),
    ...(deps.setupRunner ? { runner: deps.setupRunner } : {}),
  });
  const secretApi = secretRoutes({
    store: deps.secrets,
    checks: (o) => deps.checks({ ...deps.options, ...o, servingPort: true }),
    log: deps.log,
  });

  return {
    routes: [...ui.routes, ...status, ...loopRoutes, ...setup.routes, ...secretApi, ...page],
    loop: () => active?.loop,
    linear: () => active?.linear,
    adapters: () => active?.adapters,
    board: () => (active ? board : undefined),
    visibility: () => active?.visibility,
    teamId: () => active?.teamId,
    pause,
    started,
    start,
    hasUi: page.length > 0,
    close: () => ui.close(),
  };
}
