// `harnessd run`: the autonomy loop in the foreground. See docs/LOOP.md.
import { resolve } from "node:path";
import {
  type Check,
  checkForUpdate as checkSelfUpdate,
  createApp,
  createFileLoopStore,
  createGhCli,
  createSelfUpdater,
  type Daemon,
  type DaemonApp,
  type DaemonInfo,
  DEFAULT_LOOP_INTERVAL_MS,
  type Detection,
  defaultGlobalDir,
  detectSelfUpdate,
  failedByTimeout,
  failedTransiently,
  type GitHub,
  headCommit,
  isBlocking,
  legacyLoopLine,
  loadConfigForRepo,
  mergeLayers,
  migrateRepoToProject,
  originHeadBranch,
  postDailySummaries,
  removeDaemonInfo,
  runStatus,
  type SelfUpdateRunner,
  type SelfUpdater,
  type SelfUpdateTarget,
  type SetupRunner,
  type SlackFetch,
  type StatusOptions,
  samePath,
  startDaemon,
  type TaskSource,
  writeDaemonInfo,
} from "@harnessd/daemon";
import { ConfigError, type MergedConfig } from "@harnessd/shared";
import { UI_DIR } from "@harnessd/ui";
import { type RunChecks, refusalLines, statusOptions } from "./doctor.ts";

export { harnessAdapters, LINEAR_API_KEY_ENV } from "@harnessd/daemon";

export const RUN_USAGE =
  "Usage: harnessd run [dir] [--once] [--interval <seconds>] [--permission-mode <mode>]";

/** Agents run unattended in their own worktree, so they must not stop to ask. */
export const DEFAULT_PERMISSION_MODE = "auto";

export interface RunArgs {
  dir?: string;
  once: boolean;
  /** `--interval <seconds>` when passed; unset means the loop's busy/idle schedule (D-094). */
  intervalMs?: number;
  permissionMode: string;
}

/** Parses `run` arguments; a string is a usage error. */
export function parseRunArgs(args: readonly string[]): RunArgs | string {
  const out: RunArgs = {
    once: false,
    permissionMode: DEFAULT_PERMISSION_MODE,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--once") {
      out.once = true;
    } else if (arg === "--interval") {
      const seconds = Number(args[++i]);
      if (!Number.isFinite(seconds) || seconds < 1) return "--interval: expected seconds >= 1";
      out.intervalMs = Math.round(seconds * 1000);
    } else if (arg === "--permission-mode") {
      const mode = args[++i];
      if (!mode || mode.startsWith("-")) return "--permission-mode: expected a mode";
      out.permissionMode = mode;
    } else if (arg.startsWith("-") || out.dir !== undefined) {
      return `unexpected argument "${arg}"`;
    } else {
      out.dir = arg;
    }
  }
  return out;
}

export interface LoopIO {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Resolves when the loop should stop. Default: SIGINT or SIGTERM. */
  stopSignal?: () => Promise<string>;
  /** The built UI. Default: the one in @harnessd/ui. */
  uiDir?: string;
  /** Slack posts go through it. Default globalThis.fetch. */
  fetch?: SlackFetch;
  /** Runs the status checks (MET-27). Default: the real machine. */
  checks?: RunChecks;
  /** The GitHub client. Default: the `gh` CLI in the workspace. */
  github?: GitHub;
  /** The Linear client. Default: one that reads the saved key on each request. */
  linear?: TaskSource;
  /** Runs the fixed setup commands (install, update, sign in). Default: the real machine. */
  setupRunner?: SetupRunner;
  /**
   * Rebuilds and restarts harnessd after a merge into its own repo (MET-63). Used unless
   * `[daemon] self_update = false`. Default: none, so the loop never updates itself.
   */
  selfUpdater?: SelfUpdater;
  /** URL of the CLI entry point. */
  cliUrl?: string;
  /** Runs the startup self-update checks. Default: the real machine. */
  selfUpdateRunner?: SelfUpdateRunner;
  /** Waits between the start check retries. Default: a timer. Tests shorten it. */
  sleep?: (ms: number) => Promise<void>;
}

/** How often a due daily summary is looked for. */
const SUMMARY_CHECK_MS = 60_000;

/** How long a stop waits for queued Slack posts. */
const SLACK_FLUSH_MS = 5_000;

function untilSignal(): Promise<string> {
  return new Promise((resolve) => {
    const on = (signal: string) => {
      process.off("SIGINT", on);
      process.off("SIGTERM", on);
      resolve(signal);
    };
    process.on("SIGINT", on);
    process.on("SIGTERM", on);
  });
}

/** How many times the start checks run when a blocking check timed out. */
export const START_CHECK_RUNS = 3;

/** The longer limit a retried start check gets (MET-137). */
export const RETRY_TIMEOUT_MS = 15_000;

/**
 * Runs the start checks. A blocking check that failed by timeout runs the whole status check
 * again, up to `START_CHECK_RUNS` runs in total, with a longer limit (MET-137). A check that
 * passes on a retry lets the loop start with no Start press (D-026).
 */
export async function startChecksWithRetry(
  checks: RunChecks,
  options: StatusOptions,
  log: (line: string) => void,
): Promise<Check[]> {
  let result = await checks(options);
  for (let run = 2; run <= START_CHECK_RUNS; run++) {
    const timedOut = result.filter((check) => isBlocking(check) && failedByTimeout(check.detail));
    if (timedOut.length === 0) return result;
    const ids = timedOut.map((check) => check.id).join(", ");
    log(`${ids} timed out, retry ${run}/${START_CHECK_RUNS} with ${RETRY_TIMEOUT_MS / 1000} s`);
    result = await checks({ ...options, timeoutMs: RETRY_TIMEOUT_MS, freshWorktreeWrite: false });
  }
  return result;
}

/** The waits before the first start check retries in setup; after these, every two minutes. */
export const START_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];
export const START_RETRY_EVERY_MS = 120_000;

/**
 * True when the only blockers are checks that timed out or met a network error (or wait on
 * one), so a retry can clear them. A real reason, such as no sign-in or no remote, is not.
 */
export function onlyTransientBlockers(checks: readonly Check[]): boolean {
  const blocking = checks.filter(isBlocking);
  return (
    blocking.some(failedTransiently) &&
    blocking.every((check) => failedTransiently(check) || check.detail === "not checked")
  );
}

/**
 * Runs the start checks again with backoff while only transient failures block the loop.
 * When every check passes, it starts the loop by itself with one log line. A real blocker
 * ends the retries: the owner fixes it and presses Start.
 */
export async function startWhenChecksPass(
  app: Pick<DaemonApp, "start" | "loop" | "options">,
  checks: RunChecks,
  sleep: (ms: number) => Promise<void>,
  stopped: () => boolean,
  log: (line: string) => void,
): Promise<void> {
  for (let attempt = 0; !stopped() && !app.loop(); attempt++) {
    await sleep(START_RETRY_DELAYS_MS[attempt] ?? START_RETRY_EVERY_MS);
    if (stopped() || app.loop()) return;
    const retryOptions = {
      ...app.options,
      servingPort: true,
      timeoutMs: RETRY_TIMEOUT_MS,
      freshWorktreeWrite: false,
    };
    const result = await checks(retryOptions);
    if (result.some(isBlocking) && !onlyTransientBlockers(result)) return;
    if (result.some(isBlocking)) continue;
    // Another caller may have built the loop while the checks ran.
    if (stopped() || app.loop()) return;
    try {
      await app.start();
      if (app.loop()) log(`start checks passed on retry ${attempt + 1}; the loop started`);
    } catch (error) {
      if ((error as { status?: unknown }).status === 409) {
        // Start checked again and met a blocker. A transient one clears by itself: retry.
        const again = await checks(retryOptions);
        if (again.some(isBlocking) && onlyTransientBlockers(again)) continue;
      }
      log(`start did not run the loop: ${errorLine(error)}`);
      return;
    }
    return;
  }
}

function errorLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}

/**
 * The self-update check the loop calls (MET-137). A blocked check maps to one log line and no
 * target, so the loop neither pauses nor asks for input before a target exists (D-042). The
 * same reason logs once; a changed reason or a new target logs again.
 */
export function selfUpdateCheck(
  detection: Detection,
  defaultBranch: string,
  log: (line: string) => void,
  runner?: SelfUpdateRunner,
): () => Promise<SelfUpdateTarget | undefined> {
  let lastReason: string | undefined;
  return async () => {
    const check = await checkSelfUpdate(detection, defaultBranch, runner);
    if (check.kind === "blocked") {
      if (check.reason !== lastReason) log(`self-update: not updating: ${check.reason}`);
      lastReason = check.reason;
      return undefined;
    }
    if (check.kind === "pending") {
      // A target appeared: the next block is news again.
      lastReason = undefined;
      return { from: check.from, to: check.to };
    }
    return undefined;
  };
}

/**
 * The updater `harnessd run` wires when the start detection finds the install clone. The
 * default branch comes from GitHub; when that lookup fails, from `origin/HEAD`.
 */
export async function createSelfUpdate(options: {
  detection: Detection;
  github: GitHub;
  repoDir: string;
  /** The Project folder when a Project lists the repo: loop.json lives there (D-091). */
  projectDir?: string;
  log: (line: string) => void;
  runner?: SelfUpdateRunner;
}): Promise<SelfUpdater | undefined> {
  const { detection } = options;
  if (detection.kind === "off") return undefined;
  const branch =
    (await options.github.defaultBranch().catch(() => undefined)) ??
    (await originHeadBranch(detection.installRoot, options.runner)) ??
    "main";
  const store = createFileLoopStore(options.repoDir, options.projectDir);
  const runningCommit = await headCommit(detection.installRoot, options.runner);
  return createSelfUpdater({
    ...(runningCommit ? { runningCommit } : {}),
    installRoot: detection.installRoot,
    defaultBranch: branch,
    checkForUpdate: selfUpdateCheck(detection, branch, options.log, options.runner),
    async writePending(record) {
      // The new process reads this record and finishes it (docs/LOOP.md "Self-update").
      const state = await store.load();
      const trigger = state.selfUpdate?.trigger;
      state.selfUpdate = {
        ...(trigger ? { trigger } : {}),
        ...record,
        state: "applying",
      };
      await store.save(state);
    },
  });
}

/**
 * Runs the coordinator loops for the configured Projects. The Linear key comes from the secret store,
 * then `LINEAR_API_KEY` (D-030), and the team from `linear.team_id` in the config.
 *
 * With `--once`, a missing key, team or a blocking check stops it with exit 1. Without
 * `--once`, it serves the app anyway, in setup: the loop waits until every required check
 * passes and the owner presses Start (POST /api/start, D-026).
 */
export async function runLoop(args: readonly string[], io: LoopIO): Promise<number> {
  const parsed = parseRunArgs(args);
  if (typeof parsed === "string") {
    io.err(`harnessd run: ${parsed}`);
    io.err(RUN_USAGE);
    return 2;
  }
  const env = io.env ?? process.env;
  const repoDir = resolve(io.cwd ?? process.cwd(), parsed.dir ?? ".");
  const globalDir = defaultGlobalDir(env);
  const checks = io.checks ?? runStatus;
  const log = (line: string) => io.out(`${new Date().toISOString()} ${line}`);

  // MET-403: the first start moves the repo into its Project before the loop state, the chat
  // store or the vault opens. It runs in setup too; `--once` never migrates. It never throws.
  if (!parsed.once) await migrateRepoToProject({ globalDir, repoDir, log });

  // The port is read on its own, so a missing key or team still serves the app.
  let port: number;
  let fallback: MergedConfig;
  let selfUpdate: boolean | undefined;
  try {
    fallback = await loadConfigForRepo({ globalDir, repoDir });
    port = fallback.daemon.port;
    selfUpdate = fallback.daemon.self_update;
  } catch (e) {
    if (parsed.once) {
      io.err(`harnessd run: ${e instanceof ConfigError ? e.message : (e as Error).message}`);
      return 1;
    }
    fallback = mergeLayers([]);
    port = fallback.daemon.port;
  }

  // The app builds the log buffer, the one secret store, the GitHub client and every route.
  let app: DaemonApp;
  try {
    app = await createApp({
      repoDir,
      globalDir,
      env,
      config: fallback,
      status: statusOptions(repoDir, env),
      checks,
      startChecks: (options) => startChecksWithRetry(checks, options, log),
      log,
      ...(parsed.intervalMs === undefined ? {} : { intervalMs: parsed.intervalMs }),
      permissionMode: parsed.permissionMode,
      uiDir: io.uiDir ?? UI_DIR,
      ...(io.github ? { github: io.github } : {}),
      ...(io.linear ? { linear: io.linear } : {}),
      ...(io.fetch ? { fetch: io.fetch } : {}),
      ...(io.setupRunner ? { setupRunner: io.setupRunner } : {}),
      ...(io.selfUpdateRunner ? { selfUpdateRunner: io.selfUpdateRunner } : {}),
      ...(io.stopSignal ? { stopSignal: io.stopSignal } : {}),
    });
  } catch (e) {
    io.err(`harnessd run: could not start the API: ${(e as Error).message}`);
    return 1;
  }

  // MET-406: with no Project after the migration, the old single-repo loop runs alone.
  if (!parsed.once && app.projects().every((p) => p.projectDir === undefined)) {
    app.log(legacyLoopLine(repoDir));
  }

  // Find the install clone once, so the loop can update itself from the first tick (MET-137).
  // D-033, MET-406: one updater per daemon, owned by the Project whose working repo is the
  // install clone. The first Project in name order that detection accepts owns it.
  let selfUpdateLine = "Self-update is off. Cannot read the daemon config.";
  let selfUpdater = io.selfUpdater;
  let updateOwner: string | undefined;
  const projects = app.projects();
  const primary = projects.find((project) => project.primary);
  for (const project of projects) {
    const enabled =
      project.repoDir === repoDir
        ? selfUpdate
        : (await loadConfigForRepo({ globalDir, repoDir: project.repoDir }).catch(() => undefined))
            ?.daemon.self_update;
    if (enabled === undefined) continue;
    const detection = await detectSelfUpdate(
      {
        cliUrl: io.cliUrl ?? import.meta.url,
        workspace: project.repoDir,
        selfUpdate: enabled,
        log: (line) => {
          if (project === primary) selfUpdateLine = line;
        },
      },
      app.selfUpdateRunner,
    );
    if (detection.kind === "off") continue;
    if (
      project.projectDir !== undefined &&
      !(await samePath(project.repoDir, detection.installRoot))
    ) {
      if (project === primary)
        selfUpdateLine = "Self-update is off. The working repo is a different clone.";
      continue;
    }
    selfUpdateLine =
      projects.length > 1
        ? `Self-update detected the install clone in Project ${project.name}.`
        : "Self-update detected the install clone.";
    updateOwner = project.name;
    selfUpdater ??= await createSelfUpdate({
      detection,
      github: io.github ?? (project.primary ? app.github : createGhCli({ cwd: project.repoDir })),
      repoDir: project.repoDir,
      ...(project.projectDir === undefined ? {} : { projectDir: project.projectDir }),
      log: app.log,
      ...(app.selfUpdateRunner ? { runner: app.selfUpdateRunner } : {}),
    });
    break;
  }

  // Read the config once after the self-update work, then build the loop from it. `--once`
  // stops on a missing key or team with no check run (D-026, D-042); Start reads it again.
  const readiness = await app.prepare(selfUpdater, updateOwner);
  if (!readiness.ready && parsed.once && projects.length === 1) {
    io.err(`harnessd run: ${readiness.message}`);
    return 1;
  }

  // Every harness and connection, before anything is dispatched (MET-27, D-023).
  const startChecks = await startChecksWithRetry(checks, app.options, app.log);
  const startIds = startChecks.filter(isBlocking).map((check) => check.id);
  const blocking = readiness.ready ? startIds : [...new Set([readiness.check, ...startIds])];
  // D-026, D-042: every Project's checks, after their retries. `--once` dispatches nothing
  // and binds no API while any Project still has a blocker.
  const blocked = (await app.startBlockers(startChecks)).filter((p) => p.blocking.length > 0);
  if (parsed.once && (blocking.length > 0 || blocked.length > 0)) {
    for (const line of refusalLines(startChecks)) io.err(line);
    if (projects.length > 1) {
      for (const project of blocked) {
        io.err(
          `harnessd run: ${project.name}: in setup, fix these first: ${project.blocking.join(", ")}.` +
            (project.message ? ` ${project.message}` : ""),
        );
      }
    }
    return 1;
  }
  if (!readiness.ready) io.err(`harnessd run: ${readiness.message}`);
  if (startChecks.some(isBlocking)) {
    for (const line of refusalLines(startChecks, "the loop waits")) io.err(line);
  }
  for (const check of startChecks.filter((c) => c.state === "warn")) {
    io.err(`harnessd run: warn ${check.id}: ${check.detail}`);
  }
  // The local API (docs/API.md), so `harnessd pause` and the UI reach this loop at once.
  let daemon: Daemon;
  try {
    // The loop starts here when nothing blocks it; Start can still build it later (D-026).
    // The pages load here too, so a UI error is the API startup error it always was.
    await app.begin(startChecks);
    daemon = await startDaemon({ port, pause: app.pause, routes: app.routes });
  } catch (e) {
    const busy = (e as NodeJS.ErrnoException).code === "EADDRINUSE";
    io.err(
      busy
        ? `harnessd run: port ${port} is in use (another harnessd run?). Stop it or set daemon.port in .harnessd/config.toml.`
        : `harnessd run: could not start the API: ${(e as Error).message}`,
    );
    return 1;
  }
  const info: DaemonInfo = {
    url: daemon.url,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  };
  try {
    await writeDaemonInfo(globalDir, info);
    io.out(
      app.hasUi
        ? `harnessd run: UI and API at ${daemon.url}`
        : `harnessd run: API at ${daemon.url} (UI not built)`,
    );
    const paused = await app.pause.status();
    if (paused.paused) io.out(pausedLine(paused.since, paused.reason));
    app.log(selfUpdateLine);
    // MET-406: any Project loop that left setup is driven; the others start later.
    if (app.loops.list().length > 0) {
      return await drive(app, parsed, io);
    }
    if (parsed.once) {
      io.err("harnessd run: every Project is in setup");
      return 1;
    }
    io.out(`harnessd run: Finish setup at ${daemon.url}/#/settings, then press Start.`);
    // Wait for Start or the stop signal, whichever comes first.
    const stop = (app.stopSignal ?? untilSignal)();
    let stopping = false;
    if (readiness.ready && !parsed.once && onlyTransientBlockers(startChecks)) {
      // A timeout or a network error is not a setup problem: retry, then start by itself.
      const sleep =
        io.sleep ??
        ((ms: number) =>
          new Promise<void>((done) => {
            setTimeout(done, ms).unref();
          }));
      void startWhenChecksPass(app, checks, sleep, () => stopping, app.log).catch(() => undefined);
    }
    const first = await Promise.race([
      stop.then((signal) => ({ stop: signal })),
      app.started.then(() => ({ stop: "" })),
    ]);
    stopping = true;
    if (first.stop || app.loops.list().length === 0) {
      io.out(`harnessd run: ${first.stop || "stopped"}, the loop never started`);
      return 0;
    }
    return await drive(app, parsed, io, stop);
  } finally {
    app.close();
    await daemon.close();
    await removeDaemonInfo(globalDir, info).catch(() => undefined);
  }
}

export function pausedLine(since: string | undefined, reason: string | undefined): string {
  const when = since ? ` since ${since}` : "";
  const why = reason ? ` (${reason})` : "";
  return `harnessd run: paused${when}${why}. Run "harnessd resume" to dispatch again.`;
}

/** Runs one tick (`--once`) or polls until the stop signal. */
async function drive(
  app: DaemonApp,
  parsed: RunArgs,
  io: LoopIO,
  stopSignal?: Promise<string>,
): Promise<number> {
  // MET-406: every running Project loop, driven as one. A Project that starts later joins.
  const loops = app.loops;
  const first = app.visibilities()[0];
  if (loops.list().length === 0 || first === undefined) throw new Error("the loop is not running");
  const teamId = app.projects().length > 1 ? undefined : app.teamId();
  // One webhook (D-021): the status line is the same for every Project.
  io.out(`harnessd run: ${await first.status()}`);
  // Each Project's summary, read each time, so a Project that starts later is included.
  const checkSummaries = () =>
    postDailySummaries(
      app.visibilities().map((visibility) => visibility.checkSummary),
      first.postSummary,
    );
  // A summary missed while the daemon was off goes out now, once (D-021).
  await checkSummaries();
  const summaries = parsed.once
    ? undefined
    : setInterval(() => void checkSummaries(), SUMMARY_CHECK_MS);
  try {
    if (parsed.once) {
      try {
        const report = await loops.tick();
        await loops.idle();
        if (report.paused) {
          io.out("paused: nothing dispatched");
          return 0;
        }
        io.out(
          `split ${report.split.length}, dispatched ${report.dispatched.length}, ` +
            `escalated ${report.escalated.length}, re-queued ${report.requeued.length}`,
        );
        return 0;
      } catch (e) {
        io.err(`harnessd run: ${(e as Error).message}`);
        return 1;
      }
    }
    io.out(
      `harnessd run: polling ${teamId ?? "the task source"} every ${
        (parsed.intervalMs ?? DEFAULT_LOOP_INTERVAL_MS) / 1000
      }s${parsed.intervalMs === undefined ? " (120 s idle)" : ""}`,
    );
    loops.start();
    const signal = await (stopSignal ?? (app.stopSignal ?? untilSignal)());
    loops.stop();
    const running = loops.running();
    io.out(
      `harnessd run: ${signal}, stopped polling` +
        (running.length > 0 ? `; waiting for ${running.join(", ")}` : ""),
    );
    await loops.idle();
    return 0;
  } finally {
    clearInterval(summaries);
    await Promise.all(app.visibilities().map((visibility) => visibility.flush(SLACK_FLUSH_MS)));
  }
}
