// Settings routes (MET-28): harness cards with fixed setup commands, the binary path, and
// the team. The daemon runs only the fixed command for each harness and action; no text
// from a request reaches a command line. Writes go through the config validator first.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type AgentLevel,
  type AgentRole,
  CHARACTERS,
  type Check,
  ConfigError,
  type ConfigLayer,
  type ConfigScope,
  DEFAULT_AGENTS,
  type HarnessAction,
  type HarnessCapabilities,
  type HarnessCard,
  type HarnessId,
  type HarnessLimits,
  type HarnessModels,
  harnessName,
  hasControlChar,
  isRoleKind,
  isTaskSourceId,
  type JobView,
  kindOf,
  type LimitRead,
  type LimitWindow,
  listRoleNames,
  type MergedConfig,
  type ModelCheckAnswer,
  OPENCODE_PROVIDER,
  parseConfigFile,
  pickCharacter,
  RECHECK_FACTS,
  type RecheckAnswer,
  type RecheckFact,
  type RecheckFactId,
  ROLE_NAME,
  type Role,
  type RoleKind,
  type RoleName,
  type RunResult,
  resolveRoles,
  resolveTaskSource,
  SETUP_HARNESSES,
  type ServerEvent,
  type SetupHarnessId,
  TASK_SOURCES,
  type Task,
  type TaskSourceId,
  type TeamAgent,
  type TeamLayer,
  type TeamLimits,
  type TeamRow,
  type TeamSkill,
  validateModelId,
  validateTeam,
  validateTokenBudget,
} from "@harnessd/shared";
import { parse } from "smol-toml";
import {
  AGY_CAPABILITIES,
  agyEnv,
  agyHome,
  agyLoginCommand,
  createAntigravityAdapter,
} from "../adapters/antigravity.ts";
import {
  CLAUDE_CODE_CAPABILITIES,
  claudeCodeModels,
  createClaudeCodeAdapter,
  parseClaudeHelp,
} from "../adapters/claude-code.ts";
import {
  CODEX_CAPABILITIES,
  type CodexModelList,
  codexModelList,
  createCodexAdapter,
} from "../adapters/codex.ts";
import { createGrokAdapter, GROK_CAPABILITIES } from "../adapters/grok.ts";
import { classifyLimit, type LimitReader } from "../adapters/limit-read.ts";
import { createOpenCodeAdapter, OPENCODE_CAPABILITIES } from "../adapters/opencode.ts";
import { applyRootKey, applyTableKey, applyTokenBudget, withFileLock } from "../config/edit.ts";
import { parseFrontmatter } from "../config/frontmatter.ts";
import { loadConfig, loadConfigLayers, loadLayer } from "../config/load.ts";
import { mergeLayers, resolveFallbacks } from "../config/merge.ts";
import { findProjectForRepo, type Project } from "../config/project.ts";
import {
  applyAgentBody,
  applyTeam,
  type TeamChange,
  TeamEditError,
  type TeamEntry,
} from "../config/team.ts";
import type { HoldProbe } from "../coordinator/loop.ts";
import { createWorkflowStore, workflowRolesInUse } from "../coordinator/workflow-store.ts";
import type { EventBus } from "../server/events.ts";
import { HttpError, type Route } from "../server/router.ts";
import { type Exec, execFile, isExecutableFile } from "../status/detect.ts";
import { parseGrokLoginPrompt, parseGrokModels } from "../status/grok.ts";
import {
  OPENCODE_AUTH_LIST,
  OPENCODE_MODELS,
  opencodeSigninArgs,
  opencodeSigninCommand,
  parseAuthProviders,
  parseModels,
  requiredProviders,
} from "../status/opencode.ts";
import {
  harnessSetupSpec,
  locateHarness,
  maskEnvSecrets,
  type StatusOptions,
} from "../status/status.ts";
import { type SyncResult, syncRepo } from "../sync/sync.ts";
import { parseLoginPrompt } from "./login-prompt.ts";
import { applyRoles, type RoleEntry, RolesEditError } from "./roles-writer.ts";

export type { HarnessAction, JobView };

const ACTIONS: readonly HarnessAction[] = ["install", "update", "signin"];

/** The config layer a Team or limits save writes (MET-387, D-086, D-089, D-091). */
type SaveLayer = "global" | "project" | "repo";

/** The team's revision: a short hash of its rows (review R1). A save carries the revision
 *  its read returned, and the route rejects a save whose revision is no longer current. */
/**
 * The limits revision: a short hash of the budget and weight each layer stores (D-089). It
 * uses the stored values, not the merged ones, so a global save changes it even when the
 * repo overrides the same key.
 */
function limitsRevision(globalText: string, repoText: string, projectText?: string): string {
  const stored = (text: string) => {
    try {
      const l = (parse(text).limits ?? {}) as Record<string, unknown>;
      return { token_budget: l.token_budget ?? null, weight: l.cached_token_weight ?? null };
    } catch {
      return null;
    }
  };
  return createHash("sha256")
    .update(
      JSON.stringify({
        global: stored(globalText),
        repo: stored(repoText),
        // Only with a Project, so a revision read before D-091 stays valid without one.
        ...(projectText === undefined ? {} : { project: stored(projectText) }),
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

/** How a layer stores one member's own block (MET-395). */
interface OwnBlock {
  /** The block's text, trimmed; "" when none. */
  text: string;
  /** True when the body of agents/<name>.md holds it. */
  inMarkdown: boolean;
}

/** The own block of each agent that a loaded layer sets. */
function ownBlocks(layer: ConfigLayer): Map<string, OwnBlock> {
  const out = new Map<string, OwnBlock>();
  for (const [name, entry] of Object.entries(layer.agents)) {
    const source = entry.instructions?.source ?? "";
    out.set(name, {
      text: entry.instructions?.text ?? "",
      inMarkdown: source.endsWith(join("agents", `${name}.md`)),
    });
  }
  return out;
}

/** One own-block layer: the file that holds it, or config.toml when nothing does yet. */
function ownLayer(
  source: "own_global" | "own_repo",
  name: string,
  blocks: Map<string, OwnBlock>,
  dir: string,
): TeamLayer {
  const block = blocks.get(name);
  const file = block?.inMarkdown ? `${dir}/agents/${name}.md` : `${dir}/config.toml`;
  return { source, file, text: block?.text ?? "" };
}

function teamRevision(agents: readonly TeamAgent[]): string {
  return createHash("sha256").update(JSON.stringify(agents)).digest("hex").slice(0, 16);
}

/** Runs one command without a shell and calls `onLine` for each output line. Resolves the exit code. */
export type SetupRunner = (
  cmd: string,
  args: readonly string[],
  onLine: (line: string) => void,
  env?: NodeJS.ProcessEnv,
) => Promise<number>;

export interface SetupOptions {
  repoDir: string;
  /**
   * The config write queue. Every setupRoutes instance of one daemon shares it, so two saves
   * to the same config.toml never read and write over each other (MET-407 review R1).
   * Default: a queue of this instance's own.
   */
  writeQueue?: WriteQueue;
  /**
   * The Project these routes serve (MET-407 review R2). The team and token-budget routes
   * write to its layer, and answer 409 project_changed when the repo no longer belongs to
   * it. Unset: the Project is the one that lists the repo now.
   */
  project?: { name: string; dir: string };
  globalDir: string;
  env: NodeJS.ProcessEnv;
  /** The one bus behind GET /api/events (D-024, MET-264). */
  bus: EventBus;
  /** The status engine, with options merged over the daemon's own. */
  checks: (options: Partial<StatusOptions>) => Promise<Check[]>;
  runner?: SetupRunner;
  isExecutable?: (path: string) => Promise<boolean>;
  sync?: (options: { repoDir: string; globalDir: string }) => Promise<SyncResult>;
  /** Runs the short OpenCode reads: `auth list` and `models`. Default: detect.ts execFile. */
  exec?: Exec;
  /** Default Date.now; the models cache reads it. */
  now?: () => number;
  /** The Codex `model/list` read (MET-343, MET-1040). Default: the adapter's own. */
  codexModels?: (
    bin: string,
    options: {
      env: NodeJS.ProcessEnv;
      cwd: string;
      timeoutMs: number;
      log?: (line: string) => void;
    },
  ) => Promise<CodexModelList | { reason: string }>;
  /** The daemon log. A Codex model list that kept only some pages says why here. */
  log?: (line: string) => void;
  /**
   * Runs the model check's one test turn (MET-1040). Default: the harness's own adapter, so
   * the argv is the adapter's fixed one with the D-031 and D-059 flags. No shell.
   */
  modelCheckRun?: ModelCheckRun;
  /** The daemon's one limit reader (MET-353). Unset: no harness has a limit read. */
  limits?: LimitReader;
  /** The hold in force on a harness now, from the running loop (D-034). */
  hold?: (harness: SetupHarnessId) => { until: string } | undefined;
  /**
   * The running loop's probe of a held harness with no limit read (MET-399). Undefined in
   * setup: there is no loop and no hold to probe.
   */
  probe?: (harness: SetupHarnessId) => Promise<HoldProbe> | undefined;
  /** The checks the daemon held before a Recheck, so each fact can say it changed. */
  checksBefore?: () => readonly Check[] | undefined;
  /** A Recheck's fresh harness checks, so the loop's harness order uses them (D-048). */
  onChecks?: (checks: readonly Check[]) => void;
}

/** Runs one model-check turn with this binary, task and cwd; resolves the run's result. */
export type ModelCheckRun = (
  harness: SetupHarnessId,
  bin: string,
  task: Task,
  cwd: string,
) => Promise<RunResult>;

/** MET-1040: the model check's time limit and its one-word prompt. */
export const MODEL_CHECK_TIMEOUT_MS = 60_000;
/**
 * MET-1040: the turns a check run may start. Claude Code's `--max-turns` and Codex's count
 * end a turn once it is done. OpenCode counts a step when it starts, so a cap of 1 would
 * stop the run before the reply; it gets 2, and the cap stops a second step.
 */
export const MODEL_CHECK_TURNS: Record<SetupHarnessId, number> = {
  "claude-code": 1,
  codex: 1,
  opencode: 2,
  antigravity: 1,
  grok: 1,
};
/** MET-1040: the model check route. Each Project serves its own (app.ts). */
export const MODEL_CHECK_PATH = "/api/harnesses/:id/models/check";
/** MET-1040: one budget for the whole Codex model/list read, every page. */
export const CODEX_MODELS_TIMEOUT_MS = 5_000;
export const MODEL_CHECK_PROMPT = "Reply with the one word: ok";
/** The longest harness message a model check answers. */
export const MODEL_CHECK_MESSAGE_MAX = 300;

/** The model check's default runner: the harness's own adapter, never a shell. */
export const adapterModelCheckRun: ModelCheckRun = (harness, bin, task, cwd) => {
  const adapter =
    harness === "claude-code"
      ? createClaudeCodeAdapter({ bin })
      : harness === "codex"
        ? createCodexAdapter({ bin })
        : harness === "antigravity"
          ? createAntigravityAdapter({ bin })
          : harness === "grok"
            ? createGrokAdapter({ bin })
            : createOpenCodeAdapter({ bin });
  return adapter.start(task, cwd).result;
};

/**
 * What one model-check run says about the id (MET-1040). A limit, a sign-in error and a
 * timeout say nothing about it. A run that the turn cap stopped proves the id only when the
 * model replied first. Any other failure answers the harness's message, masked and cut.
 */
export function modelCheckAnswer(run: RunResult, mask: (text: string) => string): ModelCheckAnswer {
  if (run.status === "ok") return { result: "ok" };
  // A run the turn cap stopped proves the id only when the model's reply came first.
  if (run.reason === "turn_cap") {
    return (run.finalText ?? "").trim() === ""
      ? { result: "not_checked", reason: "no_reply" }
      : { result: "ok" };
  }
  if (run.status === "limited" || run.reason === "usage_limit") {
    return { result: "not_checked", reason: "limited" };
  }
  if (run.reason === "auth") return { result: "not_checked", reason: "auth" };
  if (run.status === "timeout") return { result: "not_checked", reason: "timeout" };
  const message = mask(oneLine(run.error ?? "The test run failed.")).slice(
    0,
    MODEL_CHECK_MESSAGE_MAX,
  );
  return { result: "unknown_model", message };
}

const MAX_LINES = 200;
const JOB_TIMEOUT_MS = 10 * 60_000;
/** `opencode models` and `opencode auth list` start a private server; give them time. */
export const OPENCODE_READ_TIMEOUT_MS = 30_000;
/** How long a model list stays fresh. */
export const MODELS_CACHE_MS = 5 * 60_000;

/** `agy models` prints `id  Display Name` in aligned columns; a lone ID uses itself as name. */
export function parseAntigravityModels(stdout: string): { id: string; name: string }[] {
  const rows: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    if (
      /^(?:available\s+models?|model(?:\s+id)?|models?|id|slug|name|display(?:\s+name)?)(?:\s*:|\s+|$)/i.test(
        line,
      )
    )
      continue;
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:[ \t]+(.+))?$/.exec(line);
    if (match?.[1] === undefined) continue;
    const id = match[1];
    const name = (match[2] ?? id).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, name });
  }
  return rows;
}

/** One fact a Recheck read: its state and line, and the value `changed` compares. */
interface FactRead {
  state: RecheckFact["state"];
  detail: string;
  value: string;
  /** A fact that compares more than its value, such as a live read and a hold, sets this. */
  changed?: boolean;
}

/**
 * Each setup harness's capabilities, straight from its adapter's own constant (MET-305).
 * Never derived from a harness name: the adapter declares what its CLI can do.
 */
const SETUP_CAPABILITIES: Record<SetupHarnessId, HarnessCapabilities> = {
  "claude-code": CLAUDE_CODE_CAPABILITIES,
  codex: CODEX_CAPABILITIES,
  opencode: OPENCODE_CAPABILITIES,
  antigravity: AGY_CAPABILITIES,
  grok: GROK_CAPABILITIES,
};

/** The real runner: no shell, inherited environment, killed after ten minutes. */
export const spawnRunner: SetupRunner = (cmd, args, onLine, env) =>
  new Promise((resolve) => {
    const child = spawn(cmd, [...args], { stdio: ["ignore", "pipe", "pipe"], shell: false, env });
    // At the deadline: SIGTERM, then SIGKILL 5 s later if it still runs.
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      hard = setTimeout(() => child.kill("SIGKILL"), 5_000);
    }, JOB_TIMEOUT_MS);
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        const parts = (rest + chunk).split(/\r?\n/);
        rest = parts.pop() ?? "";
        for (const line of parts) if (line.trim() !== "") onLine(line);
      });
      stream.on("end", () => {
        if (rest.trim() !== "") onLine(rest);
      });
    }
    child.on("error", (e) => {
      onLine(e.message);
      clearTimeout(timer);
      resolve(127);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(hard);
      resolve(code ?? 1);
    });
  });

/**
 * The fixed argv of each action. Sign-in runs the CLI's own login as a child process, at
 * the path the status engine uses (D-031); so does a self-update such as `opencode
 * upgrade`. No other app is started or driven.
 */
function commandFor(
  harness: SetupHarnessId,
  action: HarnessAction,
  bin: string | undefined,
): { cmd: string; args: string[]; text: string } {
  const spec = harnessSetupSpec(harness);
  if (!spec) throw new HttpError(404, "not_found");
  const fixed =
    action === "install"
      ? spec.install
      : action === "update"
        ? spec.update
        : spec.loginArgs === undefined
          ? undefined
          : { args: spec.loginArgs, text: spec.login };
  if (fixed === undefined) throw new HttpError(404, "not_found");
  const cmd = "cmd" in fixed && fixed.cmd !== undefined ? fixed.cmd : (bin ?? spec.bin);
  return { cmd, args: [...fixed.args], text: fixed.text };
}

/** True when the action runs the harness's own binary, so the daemon must find it first. */
function runsOwnBin(harness: SetupHarnessId, action: HarnessAction): boolean {
  const spec = harnessSetupSpec(harness);
  if (action === "signin") return true;
  return action === "update" && spec?.update.cmd === undefined;
}

function manualCommands(harness: SetupHarnessId): Record<HarnessAction, string> {
  const spec = harnessSetupSpec(harness);
  return {
    install: spec?.installText ?? "",
    update: spec?.update.text ?? "",
    signin: spec?.login ?? "",
  };
}

/** A POST body with no keys, so no request text can reach a command. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function emptyBody(body: unknown): void {
  if (body === undefined || body === null) return;
  if (typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0) return;
  throw new HttpError(400, "invalid_body", "this action takes no options; send {}");
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

/** Writes through a temp file and a rename, so a reader never sees half a file. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

/** Runs config edits one at a time. */
export type WriteQueue = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs config edits one at a time, so two saves never read and write over each other. */
export function createWriteQueue(): WriteQueue {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = last.then(task, task);
    last = next.catch(() => undefined);
    return next;
  };
}

/** Checks a whole config file before it is written; a problem is a 400 that names it. */
function validateConfigText(text: string, file: string, scope: ConfigScope = "global"): void {
  try {
    parseConfigFile(parse(text), file, scope);
  } catch (e) {
    const message = e instanceof ConfigError || e instanceof Error ? e.message : String(e);
    throw new HttpError(400, "invalid_body", message);
  }
}

/** Sets or clears `bin` in `[harnesses.<id>]`, keeping every other line. */
export function applyHarnessBin(text: string, harness: HarnessId, bin: string | null): string {
  return applyTableKey(text, `harnesses.${harness}`, "bin", bin);
}

/**
 * One `job` frame as a snapshot. The live job keeps mutating in the map, so every frame
 * must copy it: a queued or replayed frame stays what it was when it was sent, not what
 * the job became after a later output line or exit.
 */
function jobFrame(job: JobView): ServerEvent {
  return { type: "job", data: { ...job, lines: [...job.lines] } };
}

/**
 * The bus as the UI subscribes to it. A first connect gets every current setup job after
 * the snapshots, as state and without an id; the jobs join the bus's ordered initial queue,
 * so they wait behind a stalled snapshot and for drain like any other frame. The state is
 * copied at connect time, so a job that changes during the stall sends older state first
 * and then its durable frames. A reconnect replays missed durable job frames instead.
 */
function withCurrentJobs(bus: EventBus, current: () => Iterable<JobView>): EventBus {
  return {
    instanceId: bus.instanceId,
    queueSize: bus.queueSize,
    get subscriberCount() {
      return bus.subscriberCount;
    },
    publish: (event) => bus.publish(event),
    subscribe: (lastEventId, send) =>
      lastEventId === undefined
        ? bus.subscribe(lastEventId, send, [...current()].map(jobFrame))
        : bus.subscribe(lastEventId, send),
    close: () => bus.close(),
  };
}

export function setupRoutes(options: SetupOptions): {
  routes: Route[];
  bus: EventBus;
  /** The current setup jobs as the frames a first connect gets (MET-407). */
  jobFrames: () => ServerEvent[];
} {
  const runner = options.runner ?? spawnRunner;
  const isExec = options.isExecutable ?? isExecutableFile;
  const sync = options.sync ?? syncRepo;
  const workspaceFile = join(options.repoDir, ".harnessd", "config.toml");
  const globalFile = join(options.globalDir, "config.toml");
  const antigravityHome = agyHome(options.globalDir);
  const antigravityEnv = { ...options.env, ...agyEnv(antigravityHome) };

  const exec = options.exec ?? execFile;
  const now = options.now ?? Date.now;
  /** A fact's failure line: one line, env secret values masked, and never unbounded (R2, R3). */
  const safeDetail = (text: string): string =>
    maskEnvSecrets(oneLine(text), options.env).slice(0, 300);
  const jobs = new Map<SetupHarnessId, JobView>();
  /** Orders two fact values written in one millisecond, so freshness is never a tie (MET-399). */
  let factSeq = 0;
  const nextFactSeq = (): number => ++factSeq;
  let modelsCache: { at: number; seq: number; models: string[] } | undefined;
  /** Claude Code and Codex lists, kept as long as OpenCode's (MET-343). */
  const liveCache = new Map<SetupHarnessId, { at: number; seq: number; answer: HarnessModels }>();
  const codexModels = options.codexModels ?? codexModelList;
  const modelCheckRun = options.modelCheckRun ?? adapterModelCheckRun;
  const queue = options.writeQueue ?? createWriteQueue();
  /**
   * The Project that holds the repo's project layer. Bound routes keep their Project: when
   * the repo moved to another Project, they answer 409 project_changed and write nothing.
   */
  const projectFor = async (): Promise<Project | undefined> => {
    const found = await findProjectForRepo(options.globalDir, options.repoDir);
    const bound = options.project;
    if (bound === undefined) return found;
    if (found === undefined || found.name !== bound.name) {
      throw new HttpError(
        409,
        "project_changed",
        `This repo no longer belongs to Project "${bound.name}". Reload and try again.`,
      );
    }
    return found;
  };
  // Each change is durable on the one bus: it gets a seq, becomes the SSE id and replays.
  const emit = (job: JobView): void => {
    options.bus.publish(jobFrame(job));
  };

  const mergedConfig = async () => {
    try {
      const project = await findProjectForRepo(options.globalDir, options.repoDir);
      return await loadConfig({
        globalDir: options.globalDir,
        ...(project === undefined ? {} : { projectDir: project.dir }),
        workspaceDir: join(options.repoDir, ".harnessd"),
      });
    } catch (e) {
      // A broken config is named, not hidden behind "no agent uses it".
      if (e instanceof ConfigError) throw new HttpError(400, "invalid_config", e.message);
      throw e;
    }
  };

  async function harnesses(): Promise<{ harnesses: HarnessCard[] }> {
    const [checks, config] = await Promise.all([
      options.checks({ harnessesOnly: SETUP_HARNESSES }),
      mergedConfig(),
    ]);
    const used = new Set(
      Object.values(config?.agents ?? {}).flatMap((a) => [
        a.harness,
        ...resolveFallbacks(a).steps.map((s) => s.harness),
      ]),
    );
    return {
      harnesses: SETUP_HARNESSES.map(
        (id): HarnessCard => ({
          id,
          name: harnessName(id),
          required: used.has(id),
          bin: config?.harnesses[id]?.bin ?? null,
          checks: checks.filter((c) => c.id.startsWith(`harness.${id}.`)),
          commands: {
            ...manualCommands(id),
            ...(id === "antigravity"
              ? {
                  signin: agyLoginCommand(
                    antigravityHome,
                    config?.harnesses[id]?.bin ?? options.env.HARNESSD_AGY_BIN ?? "agy",
                  ),
                }
              : {}),
          },
          job: jobs.get(id) ?? null,
          capabilities: SETUP_CAPABILITIES[id],
        }),
      ),
    };
  }

  /** Sign-in runs the file the status engine checks: config bin, then HARNESSD_*_BIN, then PATH. */
  async function loginBin(harness: SetupHarnessId): Promise<string> {
    const found = await locateHarness(harness, {
      config: await mergedConfig(),
      env: options.env,
      isExecutable: isExec,
    });
    if ("absent" in found) {
      throw new HttpError(
        400,
        "not_installed",
        `${found.absent}. Install ${harnessName(harness)} first.`,
      );
    }
    return found.path;
  }

  async function start(
    harness: SetupHarnessId,
    action: HarnessAction,
    provider?: string,
  ): Promise<JobView> {
    const bin = runsOwnBin(harness, action) ? await loginBin(harness) : undefined;
    const agySignin = harness === "antigravity" && action === "signin";
    if (agySignin) await mkdir(antigravityHome, { recursive: true, mode: 0o700 });
    // Checked after the await, so two clicks never start two commands.
    if (jobs.get(harness)?.state === "running") {
      throw new HttpError(
        409,
        "busy",
        `${harnessName(harness)} is already running a command. Wait for it to end.`,
      );
    }
    const { cmd, args, text } =
      provider === undefined
        ? commandFor(harness, action, bin)
        : {
            cmd: bin ?? "opencode",
            args: opencodeSigninArgs(provider),
            text: opencodeSigninCommand(provider),
          };
    const job: JobView = {
      id: randomUUID(),
      harness,
      action,
      command: agySignin ? agyLoginCommand(antigravityHome, cmd) : text,
      state: "running",
      lines: [],
      startedAt: new Date().toISOString(),
      ...(provider === undefined ? {} : { provider }),
    };
    jobs.set(harness, job);
    emit(job);
    // Output stays in the job view only; it never goes to the daemon log.
    void runner(
      cmd,
      args,
      (raw) => {
        const line = maskEnvSecrets(raw, options.env);
        job.lines = [...job.lines, line].slice(-MAX_LINES);
        if (action === "signin") {
          const prompt = harness === "grok" ? parseGrokLoginPrompt(line) : parseLoginPrompt(line);
          if (job.url === undefined && prompt.url !== undefined) job.url = prompt.url;
          if (job.code === undefined && prompt.code !== undefined) job.code = prompt.code;
        }
        emit({ ...job });
      },
      agySignin ? antigravityEnv : undefined,
    ).then((code) => {
      job.state = code === 0 ? "ok" : "failed";
      job.exitCode = code;
      if ((provider !== undefined || agySignin) && code !== 0) job.manual = job.command;
      // A new sign-in or version can change the models OpenCode lists.
      if (harness === "opencode") modelsCache = undefined;
      liveCache.delete(harness);
      emit({ ...job });
    });
    return { ...job };
  }

  /**
   * Runs one short harness read with the binary the status engine checks. The shown command
   * names the harness's own id, so a reason reads `opencode models --standalone exited 2`.
   */
  async function cliRead(
    id: SetupHarnessId,
    args: readonly string[],
  ): Promise<{ stdout: string } | { reason: string }> {
    const found = await locateHarness(id, {
      config: await mergedConfig(),
      env: options.env,
      isExecutable: isExec,
    });
    if ("absent" in found) return { reason: `${found.absent}. Install ${harnessName(id)} first.` };
    const res = await exec(found.path, args, {
      cwd: options.repoDir,
      env: id === "antigravity" ? antigravityEnv : options.env,
      timeoutMs: OPENCODE_READ_TIMEOUT_MS,
    });
    const shown = `${id} ${args.slice(0, 2).join(" ")}`;
    if (res.code === 124) {
      return { reason: `${shown} timed out after ${OPENCODE_READ_TIMEOUT_MS / 1000} s` };
    }
    // Its error output is not shown: it could hold a value no mask knows.
    if (res.code !== 0) return { reason: `${shown} exited ${res.code}` };
    return { stdout: res.stdout };
  }

  /** OpenCode's short reads: the same binary search and limits as any harness read. */
  const opencodeRead = (args: readonly string[]) => cliRead("opencode", args);

  /** GET /api/setup/opencode/models: the `<provider>/<model>` ids OpenCode lists. Never a 500. */
  async function opencodeModels(fresh = false): Promise<{ models: string[]; reason?: string }> {
    if (!fresh && modelsCache !== undefined && now() - modelsCache.at < MODELS_CACHE_MS) {
      return { models: [...modelsCache.models] };
    }
    let read: { stdout: string } | { reason: string };
    try {
      read = await opencodeRead(OPENCODE_MODELS);
    } catch (e) {
      read = { reason: (e as Error).message };
    }
    if ("reason" in read) return { models: [], reason: read.reason };
    const models = parseModels(read.stdout);
    if (models.length === 0) {
      return { models: [], reason: "opencode models listed no models. Sign in a provider first." };
    }
    modelsCache = { at: now(), seq: nextFactSeq(), models };
    return { models: [...models] };
  }

  /**
   * GET /api/harnesses/<id>/models (MET-305, MET-343): one setup harness's own model ids and
   * effort levels, decided by its capabilities alone. kind `none` runs nothing. kind `cli`
   * runs the adapter's fixed argv; for OpenCode it is the same read and cache as
   * /api/setup/opencode/models. kind `claude-help` reads the aliases and levels from the CLI
   * help. kind `codex-app-server` sends one `model/list`. A failure answers the reason and an
   * empty list, so a menu still takes free text. No request text reaches a command line.
   */
  async function harnessModels(raw: string | undefined, fresh = false): Promise<HarnessModels> {
    if (raw === undefined || !(SETUP_HARNESSES as readonly string[]).includes(raw)) {
      throw new HttpError(404, "not_found", "harnessd has no setup harness by that id.");
    }
    const id = raw as SetupHarnessId;
    const caps = SETUP_CAPABILITIES[id];
    const effort = [...caps.effort];
    if (caps.models.kind === "none") return { models: [], effort };
    if (caps.models.kind === "cli" && id === "opencode") {
      return { ...(await opencodeModels(fresh)), effort };
    }
    const cached = liveCache.get(id);
    if (!fresh && cached !== undefined && now() - cached.at < MODELS_CACHE_MS) {
      return structuredClone(cached.answer);
    }
    let answer: HarnessModels;
    try {
      answer = await liveModels(id, caps.models, effort);
    } catch (e) {
      answer = { models: [], effort, reason: (e as Error).message };
    }
    if (answer.reason === undefined) liveCache.set(id, { at: now(), seq: nextFactSeq(), answer });
    return structuredClone(answer);
  }

  async function liveModels(
    id: SetupHarnessId,
    source: Exclude<HarnessCapabilities["models"], { kind: "none" }>,
    effort: string[],
  ): Promise<HarnessModels> {
    if (source.kind === "codex-app-server") {
      const found = await locateHarness(id, {
        config: await mergedConfig(),
        env: options.env,
        isExecutable: isExec,
      });
      if ("absent" in found) {
        return { models: [], effort, reason: `${found.absent}. Install ${harnessName(id)} first.` };
      }
      const list = await codexModels(found.path, {
        env: options.env,
        cwd: options.repoDir,
        timeoutMs: CODEX_MODELS_TIMEOUT_MS,
        ...(options.log === undefined ? {} : { log: options.log }),
      });
      if ("reason" in list) return { models: [], effort, reason: list.reason };
      if (list.models.length === 0) {
        return { models: [], effort, reason: `${id} listed no models. Sign in first.` };
      }
      return {
        models: list.models,
        effort,
        ...(Object.keys(list.modelEffort).length === 0 ? {} : { modelEffort: list.modelEffort }),
      };
    }
    const read = await cliRead(id, source.argv);
    if ("reason" in read) return { models: [], effort, reason: read.reason };
    if (source.kind === "claude-help") {
      const help = parseClaudeHelp(read.stdout);
      // The live levels win when the help names them.
      const live = help.effort.length > 0 ? help.effort : effort;
      // MET-1040: the aliases, then the known full ids (the documented fallback).
      return { models: claudeCodeModels(help.models), effort: live };
    }
    const models =
      id === "antigravity"
        ? parseAntigravityModels(read.stdout).map((model) => model.id)
        : id === "grok"
          ? parseGrokModels(read.stdout)
          : parseModels(read.stdout);
    if (models.length === 0) {
      return {
        models: [],
        effort,
        reason:
          id === "opencode"
            ? `${id} models listed no models. Sign in a provider first.`
            : `${id} models listed no models. Sign in first.`,
      };
    }
    return { models, effort };
  }

  /**
   * POST /api/harnesses/<id>/models/check (MET-1040): one short test run with a typed model
   * id. The id passes the team save's own validator first, so text that starts with `-`
   * never reaches argv; then it goes after `--model`/`-m` as one argv item of the adapter's
   * fixed argv. The run is read-only (D-059), one turn, 60 s, with a one-word prompt. It runs
   * only on this route: never from doctor, start or GET /api/status (D-023).
   */
  async function checkModel(raw: string | undefined, body: unknown): Promise<ModelCheckAnswer> {
    if (raw === undefined || !(SETUP_HARNESSES as readonly string[]).includes(raw)) {
      throw new HttpError(404, "not_found", "harnessd has no setup harness by that id.");
    }
    const id = raw as SetupHarnessId;
    const shape = 'send { "model": "<model id>" }';
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new HttpError(400, "invalid_body", shape);
    }
    const keys = Object.keys(body);
    const model = (body as { model?: unknown }).model;
    if (keys.length !== 1 || keys[0] !== "model" || typeof model !== "string") {
      throw new HttpError(400, "invalid_body", shape);
    }
    if (model.trim() === "") throw new HttpError(400, "invalid_body", "Enter a model id.");
    const invalid = validateModelId(id, model);
    if (invalid !== undefined) throw new HttpError(400, "invalid_body", invalid);
    if (!SETUP_CAPABILITIES[id].readOnly) return { result: "not_checked", reason: "no_reply" };
    const found = await locateHarness(id, {
      config: await mergedConfig(),
      env: options.env,
      isExecutable: isExec,
    });
    if ("absent" in found) return { result: "not_checked", reason: "not_installed" };
    const task: Task = {
      id: `model-check-${randomUUID()}`,
      title: "Model check",
      prompt: MODEL_CHECK_PROMPT,
      budgetMs: MODEL_CHECK_TIMEOUT_MS,
      maxTurns: MODEL_CHECK_TURNS[id],
      model,
      readOnly: true,
    };
    let run: RunResult;
    try {
      run = await modelCheckRun(id, found.path, task, options.repoDir);
    } catch (e) {
      run = {
        status: "error",
        exitCode: null,
        durationMs: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        error: (e as Error).message,
      };
    }
    return modelCheckAnswer(run, (text) => maskEnvSecrets(text, options.env));
  }

  /**
   * The providers the OpenCode card shows, and the daemon's own allowed set for sign-in:
   * the signed-in ones from `opencode auth list`, plus the ones opencode agents name.
   */
  async function opencodeProviders(): Promise<{
    providers: Array<{ id: string; signedIn: boolean; required: boolean; command: string }>;
    reason?: string;
  }> {
    const required = requiredProviders(await mergedConfig());
    const read = await opencodeRead(OPENCODE_AUTH_LIST).catch((e: unknown) => ({
      reason: (e as Error).message,
    }));
    let signed: string[] = [];
    let reason: string | undefined;
    if ("reason" in read) reason = read.reason;
    else {
      const parsed = parseAuthProviders(read.stdout);
      if (parsed === undefined) reason = "could not read the signed-in providers";
      else signed = parsed;
    }
    const ids = [...new Set([...signed, ...required])].sort();
    return {
      providers: ids.map((id) => ({
        id,
        signedIn: signed.includes(id),
        required: required.includes(id),
        command: opencodeSigninCommand(id),
      })),
      ...(reason === undefined ? {} : { reason }),
    };
  }

  /**
   * POST /api/setup/opencode/providers/:provider/signin (D-037). The path value must match
   * the provider regex and be in the daemon's own set; the argv takes the set's value.
   * Anything else is a 404 and runs nothing.
   */
  async function providerSignin(raw: string | undefined, body: unknown): Promise<JobView> {
    emptyBody(body);
    const unknown = () =>
      new HttpError(404, "unknown_provider", "OpenCode has no such provider to sign in.");
    if (raw === undefined || !OPENCODE_PROVIDER.test(raw)) throw unknown();
    const { providers } = await opencodeProviders();
    const stored = providers.find((p) => p.id === raw)?.id;
    if (stored === undefined) throw unknown();
    return start("opencode", "signin", stored);
  }

  async function setBin(harness: SetupHarnessId, body: unknown): Promise<{ bin: string | null }> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new HttpError(
        400,
        "invalid_body",
        'send { "path": "/absolute/path" } or { "path": null }',
      );
    }
    const keys = Object.keys(body);
    const path = (body as { path?: unknown }).path;
    if (keys.length !== 1 || keys[0] !== "path" || (path !== null && typeof path !== "string")) {
      throw new HttpError(
        400,
        "invalid_body",
        'send { "path": "/absolute/path" } or { "path": null }',
      );
    }
    let bin: string | null = null;
    if (typeof path === "string" && path.trim() !== "") {
      bin = path.trim();
      if (!bin.startsWith("/") || bin.length > 1024 || hasControlChar(bin)) {
        throw new HttpError(
          400,
          "invalid_body",
          "Enter an absolute path, such as /opt/homebrew/bin/claude.",
        );
      }
      if (!(await isExec(bin))) {
        throw new HttpError(400, "invalid_body", `${bin} is not an executable file.`);
      }
      // The status engine and the loop run this file, so it must be the harness's own CLI.
      const name = harnessSetupSpec(harness)?.bin ?? harness;
      if (bin.split("/").at(-1) !== name) {
        throw new HttpError(400, "invalid_body", `The path must end in /${name}.`);
      }
    }
    // The secret store edits the same file; the lock keeps either from losing the other.
    await withFileLock(globalFile, async () => {
      const text = applyHarnessBin(await readText(globalFile), harness, bin);
      validateConfigText(text, "~/.harnessd/config.toml");
      await writeAtomic(globalFile, text);
    });
    return { bin };
  }

  async function team(): Promise<{
    agents: TeamAgent[];
    revision: string;
    limits: TeamLimits;
    skills: TeamSkill[];
  }> {
    const { agents, revision, limits, skillRoles } = await teamState();
    return { agents, revision, limits, skills: skillRoles };
  }

  /** The team, plus what a save needs: the workspace's own tables and the installed skills. */
  async function teamState(): Promise<{
    agents: TeamAgent[];
    revision: string;
    tables: Set<string>;
    /** The `[agents.*]` tables of the global config.toml (MET-387). */
    globalTables: Set<string>;
    /** The workspace's parsed tables, to find the fields it shadows. */
    workspaceAgents: Record<string, object>;
    skills: string[];
    /** The `[agents.*]` tables of the Project config.toml, when a Project lists the repo. */
    projectTables: Set<string>;
    /** The Project that lists the repo, if any (D-091). */
    project: Project | undefined;
    /** The own block of each layer, by agent name, and how each is stored (MET-395). */
    own: {
      global: Map<string, OwnBlock>;
      project: Map<string, OwnBlock>;
      repo: Map<string, OwnBlock>;
    };
    limits: TeamLimits;
    /** The installed, enabled skills and the roles that keep each (MET-396). */
    skillRoles: TeamSkill[];
    /** The merged roles (D-101). */
    roles: Record<string, Role>;
  }> {
    try {
      return await readTeam();
    } catch (e) {
      if (e instanceof ConfigError) throw new HttpError(400, "invalid_config", e.message);
      throw e;
    }
  }

  async function readTeam() {
    const project = await projectFor();
    const [merged, base, file, globalText, projectText] = await Promise.all([
      loadConfig({
        globalDir: options.globalDir,
        ...(project === undefined ? {} : { projectDir: project.dir }),
        workspaceDir: join(options.repoDir, ".harnessd"),
      }),
      loadConfig({ globalDir: options.globalDir }),
      readText(workspaceFile),
      readText(globalFile),
      project === undefined
        ? Promise.resolve(undefined)
        : readText(join(project.dir, "config.toml")),
    ]);
    const tables =
      file === "" ? {} : (parseConfigFile(parse(file), ".harnessd/config.toml").agents ?? {});
    const globalAgents =
      globalText === ""
        ? {}
        : (parseConfigFile(parse(globalText), "~/.harnessd/config.toml").agents ?? {});
    const [globalLayer, projectLayer, repoLayer] = await Promise.all([
      loadLayer(options.globalDir, "global"),
      project === undefined ? Promise.resolve(undefined) : loadLayer(project.dir, "project"),
      loadLayer(join(options.repoDir, ".harnessd"), "repo"),
    ]);
    const own = {
      global: ownBlocks(globalLayer),
      project: projectLayer === undefined ? new Map<string, OwnBlock>() : ownBlocks(projectLayer),
      repo: ownBlocks(repoLayer),
    };
    const agents: TeamAgent[] = Object.values(merged.agents).map((a) => ({
      name: a.name,
      role: a.role as AgentRole,
      kind: kindOf(a.role, merged.roles) as RoleKind,
      harness: a.harness,
      model: a.model ?? "",
      level: a.level ?? "senior",
      ...(a.character === undefined ? {} : { character: a.character }),
      effort: a.effort ?? "",
      ...(a.skills === undefined ? {} : { skills: [...a.skills] }),
      skillsByLayer: {
        ...(globalLayer.agents[a.name]?.skills === undefined
          ? {}
          : { global: [...(globalLayer.agents[a.name]?.skills ?? [])] }),
        ...(repoLayer.agents[a.name]?.skills === undefined
          ? {}
          : { repo: [...(repoLayer.agents[a.name]?.skills ?? [])] }),
      },
      instructions: a.instructions
        .map((b) => b.text.trim())
        .filter((t) => t !== "")
        .join("\n\n"),
      fallbacks: resolveFallbacks(a).steps.map((s) => ({
        harness: s.harness,
        model: s.model ?? "",
      })),
      fallbacksSource: resolveFallbacks(a).source,
      layers: [
        {
          source: "global_agents_md",
          file: "~/.harnessd/AGENTS.md",
          text: globalLayer.instructions?.text ?? "",
        },
        {
          source: "repo_agents_md",
          file: ".harnessd/AGENTS.md",
          text: repoLayer.instructions?.text ?? "",
        },
        ownLayer("own_global", a.name, own.global, "~/.harnessd"),
        ownLayer("own_repo", a.name, own.repo, ".harnessd"),
      ],
      removable: a.name in tables && !(a.name in base.agents),
    }));
    const budget = merged.limits.token_budget;
    const weight = merged.limits.cached_token_weight;
    const limits: TeamLimits = {
      token_budget: { S: budget.S, M: budget.M },
      cached_token_weight: weight,
      revision: limitsRevision(globalText, file, projectText),
    };
    return {
      own,
      project,
      projectTables: new Set(Object.keys(projectLayer?.agents ?? {})),
      limits,
      agents,
      roles: merged.roles,
      revision: teamRevision(agents),
      tables: new Set(Object.keys(tables)),
      globalTables: new Set(Object.keys(globalAgents)),
      workspaceAgents: tables as Record<string, object>,
      skills: merged.skills.map((sk) => sk.name),
      skillRoles: merged.skills.map((sk) => ({
        name: sk.name,
        roles: listRoleNames(merged.roles).filter((name) =>
          merged.roles[name]?.skills.includes(sk.name),
        ),
      })),
    };
  }

  /** The keys a row may carry, and the type each must have (MET-28, MET-343). */
  const ROW_KEYS: Record<string, (v: unknown) => boolean> = {
    name: (v) => typeof v === "string",
    role: (v) => typeof v === "string",
    harness: (v) => typeof v === "string",
    model: (v) => v === undefined || typeof v === "string",
    level: (v) => v === undefined || typeof v === "string",
    effort: (v) => v === undefined || typeof v === "string",
    skills: (v) =>
      v === undefined ||
      v === null ||
      (Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string")),
    noSkills: (v) => v === undefined || typeof v === "boolean",
    instructions: (v) => v === undefined || typeof v === "string",
    fallbacks: (v) =>
      v === undefined ||
      v === null ||
      (Array.isArray(v) &&
        v.length <= 20 &&
        v.every(
          (s) =>
            typeof s === "object" &&
            s !== null &&
            !Array.isArray(s) &&
            Object.keys(s).every((k) => k === "harness" || k === "model") &&
            typeof (s as { harness?: unknown }).harness === "string" &&
            ["undefined", "string"].includes(typeof (s as { model?: unknown }).model),
        )),
  };

  function rowsOf(body: unknown): TeamRow[] {
    const agents = (body as { agents?: unknown } | null)?.agents;
    const ok =
      typeof body === "object" &&
      body !== null &&
      // The picker's save carries the revision it read (review R1); Settings may not.
      // `layer` picks the config file (MET-387).
      Object.keys(body).every((k) => k === "agents" || k === "revision" || k === "layer") &&
      Array.isArray(agents) &&
      agents.length <= 50 &&
      ["undefined", "string"].includes(typeof (body as { revision?: unknown }).revision) &&
      agents.every(
        (a) =>
          typeof a === "object" &&
          a !== null &&
          Object.keys(a).every((k) => k in ROW_KEYS) &&
          Object.entries(ROW_KEYS).every(([k, check]) => check((a as Record<string, unknown>)[k])),
      );
    if (!ok) {
      throw new HttpError(
        400,
        "invalid_body",
        'send { "agents": [{ "name", "role", "harness", "model"?, "level"?, "effort"?, "skills"?, "instructions"?, "fallbacks"? }], "revision"?, "layer"?: "project" | "repo" | "global" }',
      );
    }
    return (agents as TeamRow[]).map((a) => ({
      ...a,
      name: a.name.trim(),
      model: (a.model ?? "").trim(),
      ...(a.level === undefined ? {} : { level: a.level.trim() }),
      ...(a.effort === undefined ? {} : { effort: a.effort.trim() }),
      ...(a.skills === undefined ? {} : { skills: a.skills?.map((x) => x.trim()) ?? null }),
      ...(a.fallbacks
        ? {
            fallbacks: a.fallbacks.map((s) => ({
              harness: s.harness.trim(),
              model: (s.model ?? "").trim(),
            })),
          }
        : {}),
    }));
  }

  /** True when the row's `fallbacks` asks for nothing new (D-085). */
  function sameFallbacks(wanted: TeamRow["fallbacks"], now: TeamAgent): boolean {
    if (wanted === null) return now.fallbacksSource === "role";
    if (wanted === undefined) return true;
    // An array always writes the list form, so a legacy pair or an unset agent changes.
    if (now.fallbacksSource !== "list") return false;
    const key = (s: { harness: string; model?: string }) => `${s.harness}\u0000${s.model ?? ""}`;
    return JSON.stringify(wanted.map(key)) === JSON.stringify((now.fallbacks ?? []).map(key));
  }

  /**
   * True when the row asks for nothing the merged agent does not already have. The
   * instructions match the saved layer's own text or the joined text a read returned.
   */
  function unchanged(now: TeamAgent, row: TeamRow, own = ""): boolean {
    return (
      now.role === row.role &&
      now.harness === row.harness &&
      now.model === (row.model ?? "") &&
      (row.level === undefined || row.level === now.level) &&
      (row.effort === undefined || row.effort === now.effort) &&
      // An empty list and null both ask to remove the override; only noSkills is a saved [].
      (row.noSkills === true
        ? now.skills !== undefined && now.skills.length === 0
        : row.skills === undefined ||
          (row.skills === null || row.skills.length === 0
            ? now.skills === undefined
            : JSON.stringify(row.skills) === JSON.stringify(now.skills))) &&
      (row.instructions === undefined ||
        row.instructions.trim() === now.instructions ||
        row.instructions.trim() === own) &&
      sameFallbacks(row.fallbacks, now)
    );
  }

  /**
   * The layer a save writes (MET-387, D-086, D-089). A missing value means the Project when
   * one lists the repo (D-091), else the repo. `project` with no Project is a 400.
   */
  function layerOf(body: unknown, project: Project | undefined): SaveLayer {
    const layer = (body as { layer?: unknown } | null)?.layer;
    if (layer === undefined) return project === undefined ? "repo" : "project";
    if (layer === "repo" || layer === "global") return layer;
    if (layer === "project") {
      if (project === undefined) {
        throw new HttpError(
          400,
          "invalid_body",
          "No Project lists this repo, so there is no project layer.",
        );
      }
      return "project";
    }
    throw new HttpError(400, "invalid_body", 'layer must be "project", "repo" or "global".');
  }

  /** The file, folder, label and scope one save layer writes. */
  function layerTarget(
    layer: SaveLayer,
    project: Project | undefined,
  ): { file: string; dir: string; label: string; scope: ConfigScope } {
    if (layer === "global") {
      return {
        file: globalFile,
        dir: options.globalDir,
        label: "~/.harnessd/config.toml",
        scope: "global",
      };
    }
    if (layer === "project" && project !== undefined) {
      return {
        file: join(project.dir, "config.toml"),
        dir: project.dir,
        label: `Project ${project.name} config.toml`,
        scope: "project",
      };
    }
    return {
      file: workspaceFile,
      dir: join(options.repoDir, ".harnessd"),
      label: ".harnessd/config.toml",
      scope: "repo",
    };
  }

  async function saveTeam(body: unknown) {
    const rows = rowsOf(body);
    const current = await teamState();
    const layer = layerOf(body, current.project);
    const global = layer === "global";
    // The global and Project layers both hold a whole roster, so they share the rules below.
    const roster = layer !== "repo";
    const layerTables =
      layer === "global"
        ? current.globalTables
        : layer === "project"
          ? current.projectTables
          : current.tables;
    const targetLayer = layerTarget(layer, current.project);
    const layerFile = targetLayer.label;
    const fields = validateTeam(rows, { skills: current.skills, roles: current.roles });
    if (Object.keys(fields).length > 0) {
      throw new HttpError(400, "invalid_body", Object.values(fields)[0] ?? "invalid team", fields);
    }
    // A save the picker queued against an older read is rejected (review R1): a save
    // another surface made between that read and this post must not be overwritten.
    const sent = (body as { revision?: unknown }).revision;
    if (typeof sent === "string" && sent !== current.revision) {
      throw new HttpError(
        409,
        "stale_team",
        "The team changed since it was read. Reload the team and pick again.",
      );
    }
    const merged = new Map(current.agents.map((a) => [a.name, a]));
    const wanted = new Set(rows.map((r) => r.name));
    const change: TeamChange = { set: {}, remove: [] };
    for (const agent of current.agents) {
      if (wanted.has(agent.name)) continue;
      // MET-343: any table the workspace holds can go. A default or global agent comes
      // back after the merge (D-010), and the answer says so.
      if (!layerTables.has(agent.name)) {
        const why =
          agent.name in DEFAULT_AGENTS
            ? "is a default agent"
            : global
              ? "is set outside the global config.toml"
              : layer === "project"
                ? "is set outside the Project config.toml"
                : "is set outside this repo's config.toml";
        throw new HttpError(
          400,
          "invalid_body",
          `${agent.name} ${why}; it cannot be removed here.`,
          {
            team: `${agent.name} ${why}; it cannot be removed here.`,
          },
        );
      }
      change.remove = [...change.remove, agent.name];
    }
    // The request represents a rename as a removal and an addition. Exclude
    // departing faces so the new row cannot inherit a removed row's character.
    const departing = current.agents.filter(
      (agent) =>
        !wanted.has(agent.name) &&
        (roster ? layerTables.has(agent.name) && !(agent.name in DEFAULT_AGENTS) : agent.removable),
    );
    const excluded = departing.flatMap((agent) =>
      agent.character === undefined ? [] : [agent.character],
    );
    const used = current.agents.flatMap((agent) =>
      agent.character === undefined || departing.includes(agent) ? [] : [agent.character],
    );
    let addition = 0;
    /** Own blocks the layer keeps in agents/<name>.md: only the body is rewritten (MET-395). */
    const bodies = new Map<string, string>();
    const ownOf = current.own[layer];
    for (const row of rows) {
      const now = merged.get(row.name);
      const block = ownOf.get(row.name);
      if (now && unchanged(now, row, block?.text ?? "")) continue;
      if (
        now &&
        block?.inMarkdown &&
        row.instructions !== undefined &&
        unchanged(now, { ...row, instructions: now.instructions ?? "" }, "")
      ) {
        // Only the instructions differ, and the layer's .md file holds them.
        bodies.set(row.name, row.instructions);
        continue;
      }
      if (
        now &&
        row.instructions !== undefined &&
        unchanged(now, { ...row, instructions: now.instructions ?? "" }, "")
      ) {
        // Only the instructions differ, and the layer's config.toml holds them: write that
        // key alone, so the layer keeps its own role, harness and model and never takes the
        // merged ones another layer set (review R1).
        change.set[row.name] = {
          role: row.role,
          harness: row.harness as HarnessId,
          instructions: row.instructions,
          instructionsOnly: true,
        };
        continue;
      }
      const entry: TeamEntry = {
        role: row.role,
        harness: row.harness as HarnessId,
        // The model is written whenever the row changes, empty included: `model = ""`
        // clears any model the roster or a lower layer set (review R2). rowsOf has
        // already normalized a missing model to "".
        model: row.model ?? "",
      };
      if (now === undefined) {
        // A bulk replacement can remove every preset. In that case pair the
        // removals and additions in roster order and exclude the paired face.
        const paired = departing[addition++]?.character;
        const avoid = CHARACTERS.every((preset) => excluded.includes(preset.id))
          ? paired === undefined
            ? []
            : [paired]
          : excluded;
        entry.character = pickCharacter(used, Math.random, avoid);
        used.push(entry.character);
      }
      if (row.level !== undefined) entry.level = row.level as AgentLevel;
      if (row.effort !== undefined) entry.effort = row.effort;
      // An effort belongs to one harness's list: a harness change that keeps it drops it.
      else if (now !== undefined && now.harness !== row.harness) entry.effort = "";
      if (row.noSkills === true) {
        entry.skills = [];
        entry.noSkills = true;
      } else if (row.skills !== undefined) entry.skills = row.skills ?? [];
      if (row.instructions !== undefined) {
        if (block?.inMarkdown) bodies.set(row.name, row.instructions);
        else entry.instructions = row.instructions;
      }
      if (row.fallbacks !== undefined)
        entry.fallbacks = row.fallbacks as Exclude<TeamEntry["fallbacks"], undefined>;
      change.set[row.name] = entry;
    }
    if (Object.keys(change.set).length === 0 && change.remove.length === 0 && bodies.size === 0) {
      return { ...(await team()), synced: [] as string[] };
    }
    const target = targetLayer.file;
    const layerDir = targetLayer.dir;
    const write = async (): Promise<void> => {
      // The repo still belongs to the bound Project, checked again right before the write.
      await projectFor();
      let text: string | undefined;
      if (Object.keys(change.set).length > 0 || change.remove.length > 0) {
        try {
          text = applyTeam(await readText(target), change);
        } catch (e) {
          if (e instanceof TeamEditError) throw new HttpError(400, "invalid_body", e.message);
          throw e;
        }
        validateConfigText(text, layerFile, targetLayer.scope);
      }
      // MET-395: rewrite the body of each agents/<name>.md and keep its frontmatter.
      const files = new Map<string, string>();
      for (const [name, instructions] of bodies) {
        const file = join(layerDir, "agents", `${name}.md`);
        const next = applyAgentBody(await readText(file), instructions);
        // The loader must read back the text that was sent, else nothing is written.
        try {
          if (parseFrontmatter(next, file).body.trim() !== instructions.trim()) {
            throw new Error("the saved text does not read back as the body");
          }
        } catch (e) {
          throw new HttpError(
            400,
            "invalid_body",
            `agents/${name}.md would not load after this save: ${(e as Error).message}`,
          );
        }
        files.set(file, next);
      }
      for (const [file, body] of files) await writeAtomic(file, body);
      if (text !== undefined) await writeAtomic(target, text);
    };
    // The secret store edits the global file too; the lock keeps either from losing the other.
    if (roster) await withFileLock(target, write);
    else await write();
    // The repo's own keys that hide a global or Project write: the merge order is global,
    // Project, repo, agent (D-091).
    const shadowed: Record<string, string[]> = {};
    if (roster) {
      for (const [name, entry] of Object.entries(change.set)) {
        const repo = current.workspaceAgents[name] as Record<string, unknown> | undefined;
        if (repo === undefined) continue;
        const written: string[] = ["role", "harness", "model"];
        for (const k of ["level", "effort", "skills", "character"] as const) {
          if (entry[k] !== undefined) written.push(k);
        }
        if (entry.fallbacks !== undefined) written.push("fallbacks");
        const hidden = written.filter((k) =>
          k === "fallbacks"
            ? repo.fallbacks !== undefined ||
              repo.fallback_harness !== undefined ||
              repo.fallback_model !== undefined
            : repo[k] !== undefined,
        );
        if (hidden.length > 0) shadowed[name] = hidden;
      }
    }
    let synced: string[] = [];
    let syncError: string | undefined;
    try {
      synced = (await sync({ repoDir: options.repoDir, globalDir: options.globalDir })).changed;
    } catch (e) {
      syncError = (e as Error).message;
    }
    const after = await team();
    const names = new Set(after.agents.map((a) => a.name));
    const stillInTeam = change.remove.filter((name) => names.has(name));
    return {
      ...after,
      synced,
      ...(syncError ? { syncError } : {}),
      ...(stillInTeam.length > 0 ? { stillInTeam } : {}),
      ...(Object.keys(shadowed).length > 0 ? { shadowed } : {}),
    };
  }

  /**
   * POST /api/limits/token-budget (D-089): sets S and M of `[limits] token_budget` in the
   * chosen config.toml and nothing else. The value applies at once in the file; the app
   * refreshes the running loop after this answers.
   */
  async function saveTokenBudget(body: unknown): Promise<TeamLimits> {
    const keys = typeof body === "object" && body !== null ? Object.keys(body) : [];
    const b = (body ?? {}) as Record<string, unknown>;
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      !keys.every((k) => ["S", "M", "layer", "revision"].includes(k)) ||
      typeof b.revision !== "string"
    ) {
      throw new HttpError(
        400,
        "invalid_body",
        'send { "S"?, "M"?, "layer"?: "project" | "repo" | "global", "revision" }',
      );
    }
    const project = await projectFor();
    const layer = layerOf(body, project);
    const fields = validateTokenBudget(b);
    if (Object.keys(fields).length > 0) {
      throw new HttpError(400, "invalid_body", Object.values(fields)[0] ?? "invalid", fields);
    }
    const change = {
      ...(b.S === undefined ? {} : { S: b.S as number }),
      ...(b.M === undefined ? {} : { M: b.M as number }),
    };
    const targetLayer = layerTarget(layer, project);
    const target = targetLayer.file;
    const projectFile = project === undefined ? undefined : join(project.dir, "config.toml");
    const write = async (): Promise<void> => {
      // The repo still belongs to the bound Project, checked again right before the write.
      await projectFor();
      // Checked under the same lock as the write, so two saves cannot both pass.
      const now = limitsRevision(
        await readText(globalFile),
        await readText(workspaceFile),
        projectFile === undefined ? undefined : await readText(projectFile),
      );
      if (b.revision !== now) {
        throw new HttpError(
          409,
          "stale_limits",
          "The limits changed since they were read. Reload and save again.",
        );
      }
      let text: string;
      try {
        text = applyTokenBudget(await readText(target), change);
      } catch (e) {
        if (e instanceof TeamEditError) throw new HttpError(400, "invalid_body", e.message);
        throw e;
      }
      validateConfigText(text, targetLayer.label, targetLayer.scope);
      await writeAtomic(target, text);
    };
    if (layer !== "repo") await withFileLock(target, write);
    else await write();
    return (await teamState()).limits;
  }

  /** One role as GET /api/roles answers it (D-101). */
  interface RoleView {
    name: RoleName;
    kind: RoleKind;
    skills: string[];
    instructions: string;
    areas: string[];
    preset: boolean;
    source: Role["source"];
  }

  interface RolesState {
    roles: RoleView[];
    revision: string;
    merged: MergedConfig;
    layers: ConfigLayer[];
    project: Project | undefined;
    tables: Record<SaveLayer, Set<string>>;
  }

  interface RoleInput {
    name: RoleName;
    kind: RoleKind;
    skills?: string[];
    instructions?: string;
    areas?: string[];
  }

  const roleView = (role: Role): RoleView => ({
    name: role.name,
    kind: role.kind,
    skills: [...role.skills],
    instructions: role.instructions,
    areas: [...role.areas],
    preset: role.preset,
    source: role.source,
  });

  const rolesRevision = (roles: readonly RoleView[]): string =>
    createHash("sha256").update(JSON.stringify(roles)).digest("hex").slice(0, 16);

  async function readRolesState(): Promise<RolesState> {
    const project = await projectFor();
    const layers = await loadConfigLayers({
      globalDir: options.globalDir,
      ...(project === undefined ? {} : { projectDir: project.dir }),
      workspaceDir: join(options.repoDir, ".harnessd"),
    });
    const merged = mergeLayers(layers);
    const roles = listRoleNames(merged.roles).map((name) => roleView(merged.roles[name] as Role));
    const tables: Record<SaveLayer, Set<string>> = {
      global: new Set(),
      project: new Set(),
      repo: new Set(),
    };
    for (const layer of layers) {
      const table = tables[layer.scope];
      if (table !== undefined) for (const name of Object.keys(layer.roles ?? {})) table.add(name);
    }
    return { roles, revision: rolesRevision(roles), merged, layers, project, tables };
  }

  async function roles(): Promise<{ roles: RoleView[]; revision: string }> {
    try {
      const state = await readRolesState();
      return { roles: state.roles, revision: state.revision };
    } catch (e) {
      if (e instanceof ConfigError) throw new HttpError(400, "invalid_config", e.message);
      throw e;
    }
  }

  function roleRowsOf(body: unknown): RoleInput[] {
    const raw =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
    const list = raw?.roles;
    const ok =
      raw !== null &&
      !Array.isArray(body) &&
      Object.keys(raw).every((k) => k === "roles" || k === "revision" || k === "layer") &&
      Array.isArray(list) &&
      list.length <= 100 &&
      typeof raw.revision === "string" &&
      list.every((item) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
        const a = item as Record<string, unknown>;
        if (
          !Object.keys(a).every((k) =>
            ["name", "kind", "skills", "instructions", "areas"].includes(k),
          )
        ) {
          return false;
        }
        return (
          typeof a.name === "string" &&
          ROLE_NAME.test(a.name) &&
          typeof a.kind === "string" &&
          isRoleKind(a.kind) &&
          (a.skills === undefined ||
            (Array.isArray(a.skills) && a.skills.every((s) => typeof s === "string"))) &&
          (a.instructions === undefined || typeof a.instructions === "string") &&
          (a.areas === undefined ||
            (Array.isArray(a.areas) && a.areas.every((s) => typeof s === "string")))
        );
      });
    if (!ok) {
      throw new HttpError(
        400,
        "invalid_body",
        'send { "roles": [{ "name", "kind", "skills"?, "instructions"?, "areas"? }], "revision", "layer"?: "project" | "repo" | "global" }',
      );
    }
    const out: RoleInput[] = [];
    const seen = new Set<string>();
    for (const item of list as Array<Record<string, unknown>>) {
      const name = item.name as string;
      if (seen.has(name)) {
        throw new HttpError(400, "invalid_body", `role "${name}" is listed twice.`);
      }
      seen.add(name);
      const entry: RoleInput = { name, kind: item.kind as RoleKind };
      if (item.skills !== undefined) {
        entry.skills = (item.skills as string[]).map((s) => s.trim());
      }
      if (item.instructions !== undefined) {
        entry.instructions = item.instructions as string;
      }
      if (item.areas !== undefined) entry.areas = (item.areas as string[]).map((s) => s.trim());
      out.push(entry);
    }
    return out;
  }

  function validateMergedRolesTeam(merged: MergedConfig): void {
    const rows: TeamRow[] = Object.values(merged.agents).map((a) => ({
      name: a.name,
      role: a.role,
      harness: a.harness,
      model: a.model ?? "",
      effort: a.effort ?? "",
      ...(a.skills === undefined ? {} : { skills: [...a.skills] }),
      instructions: a.instructions.map((b) => b.text).join("\n\n"),
    }));
    const fields = validateTeam(rows, {
      roles: merged.roles,
      skills: merged.skills.map((s) => s.name),
    });
    if (Object.keys(fields).length > 0) {
      throw new HttpError(400, "invalid_body", Object.values(fields)[0] ?? "invalid team", fields);
    }
  }

  async function saveRoles(body: unknown) {
    const rows = roleRowsOf(body);
    let state: RolesState;
    try {
      state = await readRolesState();
    } catch (e) {
      if (e instanceof ConfigError) throw new HttpError(400, "invalid_config", e.message);
      throw e;
    }
    const layer = layerOf(body, state.project);
    const targetLayer = layerTarget(layer, state.project);
    const sent = (body as { revision: string }).revision;
    if (sent !== state.revision) {
      throw new HttpError(
        409,
        "stale_roles",
        "The roles changed since they were read. Reload the roles and save again.",
      );
    }
    const posted = new Map(rows.map((row) => [row.name, row]));
    const targetTables = state.tables[layer];
    const change: { set: Record<string, RoleEntry>; remove: string[] } = { set: {}, remove: [] };
    // Roles the current workflow version or any pinned version names (D-103, MET-1078).
    const workflowRoles = new Set(
      await workflowRolesInUse(
        createWorkflowStore({
          repoDir: options.repoDir,
          ...(state.project === undefined ? {} : { projectDir: state.project.dir }),
        }),
      ),
    );
    for (const role of state.roles) {
      if (posted.has(role.name)) continue;
      if (!targetTables.has(role.name)) {
        if (role.preset) continue;
        const why =
          layer === "global"
            ? "is set outside the global config.toml"
            : layer === "project"
              ? "is set outside the Project config.toml"
              : "is set outside this repo's config.toml";
        throw new HttpError(400, "invalid_body", `${role.name} ${why}; it cannot be removed here.`);
      }
      if (!role.preset) {
        const users = Object.values(state.merged.agents)
          .filter((agent) => agent.role === role.name)
          .map((agent) => agent.name)
          .sort();
        if (users.length > 0) {
          throw new HttpError(
            409,
            "role_in_use",
            `Cannot remove role "${role.name}": ${users.join(", ")} ${users.length === 1 ? "uses" : "use"} it.`,
          );
        }
        if (workflowRoles.has(role.name)) {
          throw new HttpError(
            409,
            "role_in_use",
            `Cannot remove role "${role.name}": the workflow uses it.`,
          );
        }
      }
      change.remove.push(role.name);
    }
    const defaults = resolveRoles({});
    const defaultSkills = defaults.backend?.skills ?? [];
    const sameArray = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    for (const row of rows) {
      const current = state.merged.roles[row.name];
      const entry: RoleEntry = { kind: row.kind };
      if (row.skills !== undefined) entry.skills = [...row.skills];
      if (row.instructions !== undefined && row.instructions.trim() !== "") {
        entry.instructions = row.instructions;
      }
      if (row.areas !== undefined) entry.areas = [...row.areas];
      const presetBase = defaults[row.name];
      const desired = {
        kind: row.kind,
        skills: entry.skills ?? (current?.preset ? (presetBase?.skills ?? []) : defaultSkills),
        instructions: entry.instructions ?? "",
        areas:
          entry.areas ?? (current?.preset ? (presetBase?.areas ?? []) : (current?.areas ?? [])),
      };
      if (
        current !== undefined &&
        current.kind === desired.kind &&
        sameArray(current.skills, desired.skills) &&
        current.instructions === desired.instructions &&
        sameArray(current.areas, desired.areas)
      ) {
        continue;
      }
      change.set[row.name] = entry;
    }
    if (Object.keys(change.set).length === 0 && change.remove.length === 0) {
      return { roles: state.roles, revision: state.revision };
    }
    const target = targetLayer.file;
    const write = async (): Promise<void> => {
      await projectFor();
      let text: string;
      try {
        text = applyRoles(await readText(target), change);
      } catch (e) {
        if (e instanceof RolesEditError) throw new HttpError(400, "invalid_body", e.message);
        throw e;
      }
      validateConfigText(text, targetLayer.label, targetLayer.scope);
      const parsedRoles =
        parseConfigFile(parse(text), targetLayer.label, targetLayer.scope).roles ?? {};
      const fresh = await loadConfigLayers({
        globalDir: options.globalDir,
        ...(state.project === undefined ? {} : { projectDir: state.project.dir }),
        workspaceDir: join(options.repoDir, ".harnessd"),
      });
      const projected = fresh.map((entry) =>
        entry.scope === targetLayer.scope ? { ...entry, roles: parsedRoles } : entry,
      );
      let merged: MergedConfig;
      try {
        merged = mergeLayers(projected);
      } catch (e) {
        if (e instanceof ConfigError) throw new HttpError(400, "invalid_body", e.message);
        throw e;
      }
      validateMergedRolesTeam(merged);
      await writeAtomic(target, text);
    };
    await withFileLock(target, write);
    return roles();
  }

  /**
   * GET /api/harnesses/<id>/limits (MET-353): the live limit read through the shared reader,
   * and the hold in force after it. A read in flight is joined, so one Recheck starts one CLI
   * process. A harness with no read source answers `source: false`. Never a 500.
   */
  async function harnessLimits(raw: string | undefined): Promise<HarnessLimits> {
    if (raw === undefined || !(SETUP_HARNESSES as readonly string[]).includes(raw)) {
      throw new HttpError(404, "not_found", "harnessd has no setup harness by that id.");
    }
    const id = raw as SetupHarnessId;
    const holdNow = (): { hold?: { until: string } } => {
      try {
        const hold = options.hold?.(id);
        return hold === undefined ? {} : { hold: { until: hold.until } };
      } catch {
        return {};
      }
    };
    const reader = options.limits;
    if (reader === undefined || !reader.has(id)) return { source: false, ...holdNow() };
    // The reader never throws; a failure is the read's reason.
    const read = await reader.read(id);
    // The loop hears the read first, so a read with room has already ended the hold.
    return { source: true, read, ...holdNow() };
  }

  /** The last Recheck's value of each fact and its order, to compare a fresh read. */
  const lastRecheck = new Map<SetupHarnessId, Map<RecheckFactId, { value: string; seq: number }>>();

  /**
   * POST /api/harnesses/<id>/recheck (MET-399): refreshes every fact of one harness. Fresh
   * cli and auth checks, the model and effort lists with the cache skipped, and the limit:
   * a live read, or one probe on a held harness that has no read. Each fact streams one
   * ephemeral `recheck` event as it finishes. A fact that fails is its own fail, never a 500.
   */
  async function recheck(raw: string | undefined, body: unknown): Promise<RecheckAnswer> {
    if (raw === undefined || !(SETUP_HARNESSES as readonly string[]).includes(raw)) {
      throw new HttpError(404, "not_found", "harnessd has no setup harness by that id.");
    }
    emptyBody(body);
    const id = raw as SetupHarnessId;
    const before = factsBefore(id);
    const remembered =
      lastRecheck.get(id) ?? new Map<RecheckFactId, { value: string; seq: number }>();
    lastRecheck.set(id, remembered);
    const facts = new Map<RecheckFactId, RecheckFact>();
    const finish = (fact: RecheckFactId, read: FactRead): void => {
      const prior = before.get(fact) ?? remembered.get(fact)?.value;
      remembered.set(fact, { value: read.value, seq: nextFactSeq() });
      const done: RecheckFact = {
        fact,
        state: read.state,
        detail: read.detail,
        changed: read.changed ?? (prior !== undefined && prior !== read.value),
      };
      facts.set(fact, done);
      options.bus.publish({ type: "recheck", data: { harness: id, ...done } });
    };
    const failed = (e: unknown): FactRead => {
      const text = safeDetail(e instanceof Error ? e.message : String(e));
      return { state: "fail", detail: text, value: `fail|${text}` };
    };
    const checks = options
      .checks({ harnessesOnly: [id] })
      .then((all) => {
        options.onChecks?.(all);
        for (const fact of ["cli", "auth"] as const) finish(fact, checkFact(all, id, fact));
      })
      .catch((e: unknown) => {
        for (const fact of ["cli", "auth"] as const) finish(fact, failed(e));
      });
    const lists = harnessModels(id, true)
      .then((answer) => {
        finish("models", modelsFact(id, answer));
        finish("effort", effortFact(id, answer));
      })
      .catch((e: unknown) => {
        for (const fact of ["models", "effort"] as const) finish(fact, failed(e));
      });
    const limit = limitFact(id)
      .then((read) => finish("limits", read))
      .catch((e: unknown) => finish("limits", failed(e)));
    await Promise.all([checks, lists, limit]);
    return {
      facts: RECHECK_FACTS.map(
        (fact) =>
          facts.get(fact) ?? {
            fact,
            state: "fail",
            detail: "the fact was not read",
            changed: false,
          },
      ),
    };
  }

  /** Each fact's value before a Recheck, from the freshest value the daemon already holds. */
  function factsBefore(id: SetupHarnessId): Map<RecheckFactId, string> {
    const out = new Map<RecheckFactId, string>();
    const remembered = lastRecheck.get(id);
    let held: readonly Check[] | undefined;
    try {
      held = options.checksBefore?.();
    } catch {
      held = undefined;
    }
    for (const fact of ["cli", "auth"] as const) {
      const check = held?.find((c) => c.id === `harness.${id}.${fact}`);
      if (check !== undefined) out.set(fact, checkFact([check], id, fact).value);
    }
    const caps = SETUP_CAPABILITIES[id];
    // A model list another route read after the last Recheck is the fresher value.
    const cache =
      caps.models.kind === "cli" && id === "opencode"
        ? modelsCache === undefined
          ? undefined
          : {
              at: modelsCache.at,
              seq: modelsCache.seq,
              answer: { models: modelsCache.models, effort: [...caps.effort] },
            }
        : liveCache.get(id);
    const lastModels = remembered?.get("models");
    if (cache !== undefined && (lastModels === undefined || cache.seq > lastModels.seq)) {
      out.set("models", modelsFact(id, cache.answer).value);
      out.set("effort", effortFact(id, cache.answer).value);
    } else {
      if (lastModels !== undefined) out.set("models", lastModels.value);
      const lastEffort = remembered?.get("effort");
      if (lastEffort !== undefined) out.set("effort", lastEffort.value);
    }
    // A live read compares its own before and after below; probe and no-source facts use this.
    out.set("limits", remembered?.get("limits")?.value ?? holdValue(id));
    return out;
  }

  function checkFact(checks: readonly Check[], id: SetupHarnessId, fact: "cli" | "auth"): FactRead {
    const check = checks.find((c) => c.id === `harness.${id}.${fact}`);
    if (check === undefined) {
      return { state: "fail", detail: `no ${fact} check ran`, value: "none" };
    }
    const state = check.state === "missing" ? "fail" : check.state;
    return { state, detail: check.detail, value: `${check.state}|${check.detail}` };
  }

  function modelsFact(id: SetupHarnessId, answer: HarnessModels): FactRead {
    if (SETUP_CAPABILITIES[id].models.kind === "none") {
      return { state: "ok", detail: "this CLI lists no models", value: "none" };
    }
    if (answer.reason !== undefined && answer.models.length === 0) {
      return { state: "fail", detail: answer.reason, value: `fail|${answer.reason}` };
    }
    const n = answer.models.length;
    return {
      state: "ok",
      detail: `${n} ${n === 1 ? "model" : "models"}`,
      value: [...answer.models].sort().join(","),
    };
  }

  function effortFact(id: SetupHarnessId, answer: HarnessModels): FactRead {
    // The model read also carries the effort levels. A failed read must not pass the adapter's
    // static defaults off as a successful refresh (R2).
    if (
      SETUP_CAPABILITIES[id].models.kind !== "none" &&
      answer.reason !== undefined &&
      answer.models.length === 0
    ) {
      const reason = safeDetail(answer.reason);
      return { state: "fail", detail: reason, value: `fail|${reason}` };
    }
    // Codex names effort per model; those live levels win over its static list.
    const perModel = Object.entries(answer.modelEffort ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    if (perModel.length > 0) {
      // Both lists count: Codex's flat list and its live per-model levels.
      return {
        state: "ok",
        detail: perModel.map(([model, levels]) => `${model}: ${levels.join(", ")}`).join("; "),
        value: `flat=${answer.effort.join(",")}|per=${perModel
          .map(([model, levels]) => `${model}=${levels.join(",")}`)
          .join(";")}`,
      };
    }
    const levels = answer.effort;
    if (levels.length === 0) return { state: "ok", detail: "no effort levels", value: "" };
    return { state: "ok", detail: levels.join(", "), value: levels.join(",") };
  }

  function holdOf(id: SetupHarnessId): { until: string } | undefined {
    try {
      return options.hold?.(id);
    } catch {
      return undefined;
    }
  }

  /** The limits fact compares the hold: held until when, or free. */
  function holdValue(id: SetupHarnessId): string {
    const hold = holdOf(id);
    return hold === undefined ? "free" : `held|${hold.until}`;
  }

  /** The windows' live values, so `changed` sees a usage move even when the hold is the same. */
  function limitUsageValue(windows: readonly LimitWindow[]): string {
    return [...windows]
      .map((w) => `${w.windowMinutes}:${w.usedPercent}:${w.resetsAt ?? ""}:${w.label ?? ""}`)
      .sort()
      .join(";");
  }

  /** The full limits value: the hold now plus the read's usage, or the read's failure. */
  function limitValue(id: SetupHarnessId, read: LimitRead): string {
    if ("reason" in read) return `fail|${safeDetail(read.reason)}`;
    return `${holdValue(id)}|${limitUsageValue(read.windows)}`;
  }

  /** The live read alone, without the hold: its windows or its failure. */
  function readValue(read: LimitRead): string {
    return "reason" in read
      ? `fail|${safeDetail(read.reason)}`
      : `ok|${limitUsageValue(read.windows)}`;
  }

  /**
   * The limits fact changed when the hold moved with the read, when the previous read differs,
   * or when the last Recheck differs. Comparing the read values themselves never ties two
   * writes in one millisecond (MET-399).
   */
  function limitChanged(
    id: SetupHarnessId,
    beforeHold: string,
    previous: LimitRead | undefined,
    last: string | undefined,
    read: LimitRead,
  ): boolean {
    if (beforeHold !== holdValue(id)) return true;
    if (last !== undefined && last !== limitValue(id, read)) return true;
    return previous !== undefined && readValue(previous) !== readValue(read);
  }

  /** A live read when the CLI has one; else one probe, only on a held harness (MET-399). */
  async function limitFact(id: SetupHarnessId): Promise<FactRead> {
    const reader = options.limits;
    if (reader?.has(id)) {
      const beforeHold = holdValue(id);
      const previous = reader.last(id)?.read;
      const last = lastRecheck.get(id)?.get("limits")?.value;
      // The reader never throws; the loop hears the read first and moves or ends the hold.
      const read = await reader.read(id);
      const value = limitValue(id, read);
      const changed = limitChanged(id, beforeHold, previous, last, read);
      if ("reason" in read) {
        return { state: "fail", detail: safeDetail(read.reason), value, changed };
      }
      const verdict = classifyLimit(read);
      const hold = holdOf(id);
      if (verdict.kind === "reached") {
        return { state: "warn", detail: `limit reached until ${verdict.until}`, value, changed };
      }
      if (verdict.kind === "unknown") {
        return { state: "warn", detail: safeDetail(verdict.reason), value, changed };
      }
      const top = Math.max(...read.windows.map((w) => w.usedPercent));
      return hold === undefined
        ? { state: "ok", detail: `room: ${Math.round(top)}% used`, value, changed }
        : { state: "warn", detail: `held until ${hold.until}`, value, changed };
    }
    const hold = holdOf(id);
    if (hold === undefined) {
      return { state: "ok", detail: "no hold; this CLI has no live limit read", value: "free" };
    }
    const probing = options.probe?.(id);
    if (probing === undefined) {
      return { state: "warn", detail: `held until ${hold.until}`, value: holdValue(id) };
    }
    const out = await probing;
    switch (out.kind) {
      case "ended":
        return { state: "ok", detail: "probe passed, hold ended", value: holdValue(id) };
      case "held":
        return {
          state: "warn",
          detail: `probe hit the limit, held until ${out.until}`,
          value: holdValue(id),
        };
      case "failed": {
        const reason = safeDetail(out.reason);
        return {
          state: "fail",
          detail: `probe failed: ${reason}`,
          value: `probe-fail|${reason}|${holdValue(id)}`,
        };
      }
      default:
        return { state: "ok", detail: "no hold", value: holdValue(id) };
    }
  }

  /**
   * GET /api/task-source (MET-392, D-087): the source the merged config selects, and the
   * explicit `task_source` of the workspace file (null when it sets none).
   */
  async function taskSource(): Promise<{ source: TaskSourceId; configured: TaskSourceId | null }> {
    const merged = await mergedConfig();
    const text = await readText(workspaceFile);
    let configured: TaskSourceId | null = null;
    try {
      const value = (parse(text) as { task_source?: unknown }).task_source;
      if (typeof value === "string" && isTaskSourceId(value)) configured = value;
    } catch {
      // A broken file already answered 400 invalid_config through mergedConfig.
    }
    return { source: merged ? resolveTaskSource(merged) : "markdown", configured };
  }

  /**
   * POST /api/task-source: writes top-level `task_source` to the workspace config as a text
   * edit that keeps comments, validated first. A switch applies when the loop is next built;
   * no task is copied between sources.
   */
  async function saveTaskSource(body: unknown) {
    const value = (body as { source?: unknown } | null)?.source;
    if (typeof value !== "string" || !isTaskSourceId(value)) {
      throw new HttpError(
        400,
        "invalid_body",
        `source must be one of ${TASK_SOURCES.map((id) => `"${id}"`).join(", ")}.`,
      );
    }
    const text = applyRootKey(await readText(workspaceFile), "task_source", value);
    validateConfigText(text, ".harnessd/config.toml");
    await mkdir(dirname(workspaceFile), { recursive: true });
    await writeAtomic(workspaceFile, text);
    return taskSource();
  }

  const routes: Route[] = [
    { method: "GET", path: "/api/task-source", handler: taskSource },
    {
      method: "POST",
      path: "/api/task-source",
      handler: ({ body }) => queue(() => saveTaskSource(body)),
    },
    { method: "GET", path: "/api/harnesses", handler: harnesses },
    { method: "GET", path: "/api/team", handler: team },
    { method: "POST", path: "/api/team", handler: ({ body }) => queue(() => saveTeam(body)) },
    { method: "GET", path: "/api/roles", handler: roles },
    { method: "POST", path: "/api/roles", handler: ({ body }) => queue(() => saveRoles(body)) },
    {
      method: "POST",
      path: "/api/limits/token-budget",
      handler: ({ body }) => queue(() => saveTokenBudget(body)),
    },
    {
      method: "GET",
      path: "/api/harnesses/:id/models",
      handler: ({ params }) => harnessModels(params?.id),
    },
    {
      method: "POST",
      path: MODEL_CHECK_PATH,
      handler: ({ params, body }) => checkModel(params?.id, body),
    },
    {
      method: "GET",
      path: "/api/harnesses/:id/limits",
      handler: ({ params }) => harnessLimits(params?.id),
    },
    {
      method: "POST",
      path: "/api/harnesses/:id/recheck",
      handler: ({ params, body }) => recheck(params?.id, body),
    },
  ];
  for (const harness of SETUP_HARNESSES) {
    const spec = harnessSetupSpec(harness);
    for (const action of ACTIONS) {
      if (action === "signin" && spec?.loginArgs === undefined) continue;
      const path = `/api/harnesses/${harness}/${action}`;
      if (action === "install" && spec?.install === undefined) {
        // No route runs this installer: the app shows the command to copy.
        routes.push({
          method: "POST",
          path,
          handler: ({ body }): JobView => {
            emptyBody(body);
            const text = spec?.installText ?? "";
            // A finished job that ran nothing: the card shows the line and `manual` to copy.
            return {
              id: randomUUID(),
              harness,
              action,
              command: text,
              state: "failed",
              lines: ["harnessd does not run this installer. Run it in a terminal."],
              startedAt: new Date().toISOString(),
              manual: text,
            };
          },
        });
        continue;
      }
      routes.push({
        method: "POST",
        path,
        handler: ({ body }) => {
          emptyBody(body);
          return start(harness, action);
        },
      });
    }
    routes.push({
      method: "POST",
      path: `/api/harnesses/${harness}/path`,
      handler: ({ body }) => queue(() => setBin(harness, body)),
    });
  }
  routes.push(
    { method: "GET", path: "/api/setup/opencode/models", handler: () => opencodeModels() },
    { method: "GET", path: "/api/setup/opencode/providers", handler: opencodeProviders },
    {
      method: "POST",
      path: "/api/setup/opencode/providers/:provider/signin",
      handler: ({ body, params }) => providerSignin(params?.provider, body),
    },
  );
  return {
    routes,
    bus: withCurrentJobs(options.bus, () => jobs.values()),
    jobFrames: () => [...jobs.values()].map(jobFrame),
  };
}
