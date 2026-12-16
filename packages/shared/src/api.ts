// The wire types the daemon serves and the UI reads (MET-301). The JSON of every route and
// event is pinned by D-024: only the declarations moved here, no payload changed. docs/API.md
// "UI routes" and "Settings routes" name the routes each view feeds.
import type { TodoItem, ToolCallStatus, ToolKind } from "./adapter.ts";
import type { AgentLevel, LinearStateKey } from "./config.ts";
import type {
  CoordinatorNoticeItem,
  CoordinatorQuestionThreadItem,
  CoordinatorStateView,
} from "./coordinator.ts";
import type { HarnessId } from "./index.ts";
import type { AgentRole, RoleKind, RoleName } from "./roles.ts";
import type { ProjectSecretState } from "./secrets.ts";
import type { WorkflowStage, WorkflowStageId } from "./workflow.ts";

/** Where a self-update stands (MET-63, docs/LOOP.md "Self-update"). */
export type SelfUpdateState = "pending" | "applying" | "done" | "blocked" | "failed";

/** The last self-update, as loop.json keeps it and GET /api/loop returns it. */
export interface SelfUpdateView {
  /** The commit the old build came from. */
  from: string;
  /** The default branch head it updates to. */
  to: string;
  /** ISO time of the last change of state. */
  at: string;
  state: SelfUpdateState;
  /** Why it is blocked or failed. */
  error?: string;
}

/** The Linear limit as the loop and the app show it (MET-423, D-094). */
export interface LinearLimitView {
  /** The gate is closed until this ISO time; every Linear call fails at once until then. */
  limitedUntil?: string;
  /** The request window's remaining count from the latest answer. */
  remaining?: number;
  /** The request window's limit from the latest answer. */
  limit?: number;
  /** The request window's reset time from the latest answer. */
  resetAt?: string;
}

/** One workflow state a Linear team holds (MET-459, D-096). */
export interface LinearSurveyState {
  id: string;
  name: string;
  /** Linear's type: triage, backlog, unstarted, started, completed or canceled. */
  type: string;
  position: number;
}

/** One label a Linear team holds (MET-459, D-096). */
export interface LinearSurveyLabel {
  id: string;
  name: string;
}

/** One milestone of a Linear project (MET-459, D-096). */
export interface LinearSurveyMilestone {
  id: string;
  name: string;
}

/** One Linear project with its milestones (MET-459, D-096). */
export interface LinearSurveyProject {
  id: string;
  name: string;
  milestones: LinearSurveyMilestone[];
}

/** One sample open issue of a team, with the headings of its body (MET-459, D-096). */
export interface LinearSurveyIssue {
  key: string;
  title: string;
  state: string;
  labels: string[];
  project?: string;
  milestone?: string;
  /** The markdown headings of the body, in order, with their `#` markers removed. */
  headings: string[];
}

/** One team of the Linear workspace, as the read-only survey returns it (MET-459, D-096). */
export interface LinearSurveyTeam {
  id: string;
  key: string;
  name: string;
  states: LinearSurveyState[];
  labels: LinearSurveyLabel[];
  projects: LinearSurveyProject[];
  /** Open issues grouped by their workflow state name. */
  openByState: Record<string, number>;
  /** Open issues grouped by label name; an issue with several labels counts once per label. */
  openByLabel: Record<string, number>;
  /** Up to 50 open issues, in Linear's default order. */
  sampleIssues: LinearSurveyIssue[];
}

/**
 * GET /api/projects/<name>/linear/survey (MET-459, D-096): the workspace one Linear key
 * reaches, read only. It keeps no copy beyond the saved `[linear]` mapping.
 */
export interface LinearSurvey {
  teams: LinearSurveyTeam[];
}

/**
 * POST /api/projects/<name>/linear/adopt (MET-460, D-096): the mapping the owner confirmed in
 * chat. The route checks every name against a fresh survey and writes only `[linear]`.
 */
export interface LinearAdoptRequest {
  /** The team UUID or key. */
  team_id: string;
  /** A Linear project name or id, when the Project uses one. */
  project?: string;
  /** A milestone of that project, when new issues use one. */
  milestone?: string;
  /** Each harnessd state to the workspace's state name. A missing key keeps today's name. */
  states?: Partial<Record<LinearStateKey, string>>;
  /** The labels that name an area in this workspace. */
  area_labels?: string[];
  /** The title pattern the owner confirmed; "" means none. */
  title_pattern?: string;
  /** The body template the owner confirmed; "" means none. */
  body_template?: string;
  /** Harnessd states whose mapped state does not exist yet; the route creates them. */
  createStates?: LinearStateKey[];
}

/** GET /api/projects/<name>/linear/adoption and the answer of the adopt route (MET-460). */
export interface LinearAdoption {
  team_id?: string;
  project?: string;
  milestone?: string;
  states?: Partial<Record<LinearStateKey, string>>;
  area_labels?: string[];
  title_pattern?: string;
  body_template?: string;
  adopted_at?: string;
  /** True when the saved `[linear]` table counts as adopted (linear.adopted is ok). */
  adopted: boolean;
  /** Why `linear.adopted` is not ok, when the check says so; the linear.key detail when it waits on the key. */
  reason?: string;
  /** True when no Linear key resolves, so no proposal can run yet (MET-1085). Absent otherwise. */
  keyMissing?: boolean;
  /** The workflow states the adopt call created, by harnessd key. */
  createdStates?: Partial<Record<LinearStateKey, string>>;
}

/** POST /api/projects/<name>/linear/propose answers the chat turn it started (MET-460). */
export interface LinearProposeAnswer {
  messageId: string;
  turnId: string;
  seq: number;
}

/** GET /api/loop and POST /api/start (D-026, MET-82). */
export interface LoopView {
  state: "setup" | "running";
  /** Check ids that block the start; empty once the loop runs. */
  blocking: string[];
  /**
   * The repo name the sidebar shows: the name part of the GitHub repo, without its owner,
   * or else the workspace folder's name (MET-303). Optional, so an older daemon stays valid.
   */
  repo?: string;
  /** Harness holds in force, when the loop runs. An expired hold is left out. */
  limits?: HarnessLimit[];
  /** The latest Linear limit, when there is one (MET-423, D-094). */
  linear?: LinearLimitView;
  /** The last self-update, once there was one (GET /api/loop only, MET-63). */
  selfUpdate?: SelfUpdateView;
}

/** The global kill switch (D-014, MET-15), as GET /api/pause returns it and the stream sends it. */
export interface PauseState {
  paused: boolean;
  /** ISO time the pause started. Set when paused. */
  since?: string;
  reason?: string;
}

/** GET /api/system/folder-dialog: whether this machine can open the OS folder dialog (MET-1038). */
export interface FolderDialogSupport {
  supported: boolean;
}

/** POST /api/system/folder-dialog: the chosen absolute folder, or null on Cancel (MET-1038). */
export interface FolderDialogResult {
  path: string | null;
}

/** A harness action the Settings page can run (MET-28). */
export type HarnessAction = "install" | "update" | "signin";

/** One setup job, as the Settings routes return it and the event stream sends it (MET-266). */
export interface JobView {
  id: string;
  harness: HarnessId;
  action: HarnessAction;
  /** The command as a person would type it. */
  command: string;
  state: "running" | "ok" | "failed";
  exitCode?: number;
  lines: string[];
  startedAt: string;
  /** Sign-in only: the first https URL in the output, for the app to open on a click. */
  url?: string;
  /** Sign-in only: the first device code in the output, for the person to copy. */
  code?: string;
  /** OpenCode sign-in only: the provider, from the daemon's own allowed set. */
  provider?: string;
  /**
   * The one command to run in a terminal, when the daemon does not or could not run it:
   * the OpenCode installer, or a provider sign-in that waits for a typed key (D-037).
   */
  manual?: string;
}

/**
 * A `job` event's view narrowed to the setup harnesses (MET-293). The setup routes run only
 * these three (docs/API.md), so a job of any other harness has no card and is dropped.
 */
export interface Job {
  id: string;
  harness: SetupHarnessId;
  action: HarnessAction;
  command: string;
  state: "running" | "ok" | "failed";
  exitCode?: number;
  lines: string[];
  startedAt: string;
  /** Sign-in only: the first https URL in the output, for the app to open on a click. */
  url?: string;
  /** Sign-in only: the first device code in the output, for the person to copy. */
  code?: string;
  /** OpenCode sign-in only: the provider, from the daemon's own allowed set. */
  provider?: string;
  /** The one command to run in a terminal: the OpenCode installer, or a key sign-in (D-037). */
  manual?: string;
}

/** The harnesses the Settings page shows a card for (MET-28). */
export const SETUP_HARNESSES = ["claude-code", "codex", "opencode", "antigravity", "grok"] as const;

export type SetupHarnessId = (typeof SETUP_HARNESSES)[number];

/**
 * A harness hold in force, as GET /api/loop and the agents event show it (MET-82).
 * `backoff` is true when the harness gave no reset time and `until` is a backoff guess.
 */
export interface HarnessLimit {
  harness: HarnessId;
  /** ISO time the hold ends. */
  until: string;
  backoff: boolean;
}

/**
 * The status engine's check states (D-023). ok: works. warn: works, but something is off;
 * never blocks. fail: present but broken. missing: required and absent (not installed, not
 * set). fail and missing both block `harnessd run` (D-023).
 */
export type CheckState = "ok" | "warn" | "fail" | "missing";

/** One line of `harnessd doctor` (D-023). */
export interface Check {
  /** Stable, dotted: "harness.claude-code.auth". */
  id: string;
  state: CheckState;
  /** One line: what was found. */
  detail: string;
  /** One line: what to do. Empty when the state is ok. */
  fix: string;
}

/** One instruction layer of a team agent, as GET /api/team returns it (MET-395). */
export interface TeamLayer {
  source: "global_agents_md" | "repo_agents_md" | "own_global" | "own_repo";
  /** The file that holds the layer, as `~/.harnessd/AGENTS.md` or `.harnessd/agents/docs.md`. */
  file: string;
  /** The layer's text; "" when the file or block is missing or empty. */
  text: string;
}

/** The workspace token budget the member sheet shows and saves (MET-395, D-043, D-089). */
export interface TeamLimits {
  /** Weighted tokens one parent may spend, by size. Shared by the whole team. */
  token_budget: { S: number; M: number };
  /** The weight of a cached token in the budget. */
  cached_token_weight: number;
  /** Changes with the budget; a save sends the one it read. */
  revision: string;
}

/** The body of POST /api/limits/token-budget (D-089). Each given value is a positive integer. */
export interface TokenBudgetBody {
  S?: number;
  M?: number;
  /** The config file to write; a missing value means the repo. */
  layer?: "repo" | "global";
  revision: string;
}

/** The answer of POST /api/limits/token-budget: the limits after the save. */
export type TokenBudgetAnswer = TeamLimits;

/** One installed, enabled skill and the roles whose runs keep it (MET-396, D-044). */
export interface TeamSkill {
  name: string;
  roles: RoleName[];
}

/** One team agent, as GET /api/team returns it (MET-28). */
export interface TeamAgent {
  character?: string;
  name: string;
  role: AgentRole;
  /** The role's kind (D-101); additive on GET /api/team. */
  kind?: RoleKind;
  harness: HarnessId;
  model: string;
  /**
   * The agent's level (D-101); GET /api/team always sends senior when config sets none.
   * Optional so an older view can build a row without it.
   */
  level?: AgentLevel;
  /**
   * The agent's effort level, or "" for the harness default (MET-343). GET /api/team always
   * sends it; it is optional so a view can build a row without it.
   */
  effort?: string;
  /** The skill names that narrow the role skill set; unset means the whole role set. */
  skills?: string[];
  /**
   * The `skills` list each config layer sets for this agent (MET-396), so a view can tell
   * which layer narrows the role set. A missing key: that layer sets no list. An older
   * daemon sends none.
   */
  skillsByLayer?: { global?: string[]; repo?: string[] };
  /** The agent's own instructions, every layer joined; "" when it has none. Always sent. */
  instructions?: string;
  /**
   * The instruction layers in merge order (MET-395): global AGENTS.md, the repo's AGENTS.md,
   * then the member's own block from the global and from the workspace layer. An older
   * daemon sends none. A missing or empty layer still appears, with its file and "" as text.
   */
  layers?: TeamLayer[];
  /**
   * The configured fallback steps, in order (D-085): the explicit list, the legacy pair as
   * one item, or []. `model` is "" for the harness default. Optional so a view can build a
   * row without it; GET /api/team always sends it.
   */
  fallbacks?: { harness: HarnessId; model: string }[];
  /** Where `fallbacks` comes from: `list`, `legacy` pair, or `role` (neither; the role order applies). */
  fallbacksSource?: "list" | "legacy" | "role";
  removable: boolean;
}

/**
 * What a harness CLI can do, declared by its adapter (MET-265). A view turns its controls
 * on from these flags only, never from a harness name or id.
 */
export interface HarnessCapabilities {
  /** Honors `Task.resumeSessionId` (MET-156). */
  resume: boolean;
  /** Can stop a live run on request. */
  interrupt: boolean;
  /** Can run with read-only tools only (MET-219, D-059). */
  readOnly: boolean;
  /** Streams text as `text_delta` events, not only finished blocks. */
  streamingDeltas: boolean;
  /**
   * How to list models, always through the harness's own CLI (D-002). Never send a "Default"
   * model id. `cli`: the argv prints one model id per line (OpenCode). `claude-help`: the
   * argv prints the CLI help, which names the model aliases and effort levels it accepts
   * (Claude Code has no listing command). `codex-app-server`: the argv starts the app server
   * for one `model/list` request on stdin, and the process exits after the answer (D-032).
   */
  models:
    | { kind: "none" }
    | { kind: "cli"; argv: readonly string[] }
    | { kind: "claude-help"; argv: readonly string[] }
    | { kind: "codex-app-server"; argv: readonly string[] };
  /**
   * The effort levels a run can pass (MET-343). Empty when the harness has no separate
   * effort: OpenCode picks it with the model's `#variant` suffix (D-036).
   */
  effort: readonly string[];
}

/**
 * GET /api/harnesses/<id>/models (MET-305, MET-343). A failed list answers the error in
 * `reason` and an empty list, so a menu still takes free text.
 */
export interface HarnessModels {
  models: string[];
  /** The harness's effort levels: the live list when the CLI names it, else the adapter's. */
  effort: string[];
  /** Effort levels per model id, when the CLI names them. They win over `effort`. */
  modelEffort?: Record<string, string[]>;
  reason?: string;
}

/** POST /api/harnesses/:id/models/check body (MET-1040): a typed custom model id. */
export interface ModelCheckRequest {
  model: string;
}

/**
 * Why a model check ran no turn or could not judge the id (MET-1040). `no_reply`: the run
 * stopped at its turn cap before the model replied, so nothing proves the id.
 */
export type ModelCheckSkip = "limited" | "auth" | "timeout" | "not_installed" | "no_reply";

/**
 * The answer of one short test run with a typed model id (MET-1040). `unknown_model`
 * carries the harness's own message, masked and cut to 300 characters. `not_checked` says
 * nothing about the id, so a save still goes through.
 */
export type ModelCheckAnswer =
  | { result: "ok" }
  | { result: "unknown_model"; message: string }
  | { result: "not_checked"; reason: ModelCheckSkip };

/** One usage window of a harness limit read (MET-353, D-078). */
export interface LimitWindow {
  /** Percent of the window used, 0 to 100. 100 or more means the limit is reached. */
  usedPercent: number;
  /** The window's length in minutes: 300 is 5 hours, 10080 is 7 days. */
  windowMinutes: number;
  /** ISO time the window resets, when the CLI gives one. */
  resetsAt?: string;
  /** The CLI's own name for the window, such as "Current week (all models)". */
  label?: string;
}

/**
 * A limit read from the installed CLI, with no model turn (MET-353, D-078): the windows, or
 * why the read failed.
 */
export type LimitRead = { windows: LimitWindow[] } | { reason: string };

/** GET /api/harnesses/<id>/limits (MET-353): the live read and the hold in force. */
export interface HarnessLimits {
  /** False when the CLI has no limit read: runs detect the limit (D-034). */
  source: boolean;
  /** The read, when the harness has a source. */
  read?: LimitRead;
  /** The hold in force now, if any. */
  hold?: { until: string };
}

/**
 * POST /api/harnesses/<id>/hold/end (MET-399): the owner ends a hold. A harness with no hold
 * in force is a no-op: nothing is written, logged or sent.
 */
export type HoldEndAnswer =
  | { harness: HarnessId; ended: true; hold: null; endedAt: string }
  | { harness: HarnessId; ended: false; reason: "no_hold" };

/** The facts one Recheck refreshes (MET-399), in the order the card lists them. */
export const RECHECK_FACTS = ["cli", "auth", "models", "effort", "limits"] as const;

export type RecheckFactId = (typeof RECHECK_FACTS)[number];

/** One refreshed fact. A fact that fails to read is its own `fail`, never a 500. */
export interface RecheckFact {
  fact: RecheckFactId;
  state: "ok" | "warn" | "fail";
  /** One line: what the recheck found. */
  detail: string;
  /** True when the fact differs from its value before the recheck. */
  changed: boolean;
}

/** POST /api/harnesses/<id>/recheck takes `{}`: the harness comes from the path. */
export type RecheckRequest = Record<string, never>;

/** The answer of POST /api/harnesses/<id>/recheck: every fact, in RECHECK_FACTS order. */
export interface RecheckAnswer {
  facts: RecheckFact[];
}

/** The ephemeral `recheck` event: one fact of a running Recheck, sent as it finishes. */
export interface RecheckEvent extends RecheckFact {
  harness: HarnessId;
}

/** One harness card of GET /api/harnesses (MET-28): checks, commands and the running job. */
export interface HarnessCard {
  id: SetupHarnessId;
  name: string;
  /** An agent uses this harness, so its checks block the loop. */
  required: boolean;
  bin: string | null;
  checks: Check[];
  commands: Record<HarnessAction, string>;
  job: JobView | null;
  /**
   * What this harness can do, from its adapter's own constant (MET-305). A view enables a
   * control only when the card carries this; unset means unknown, so everything stays off.
   */
  capabilities?: HarnessCapabilities;
}

/** The coordinator chat's thread format (MET-309, D-074). */
export const COORDINATOR_THREAD_VERSION = 1;

/** Fields every stored chat item carries. The thread is append-only JSONL. */
export interface CoordinatorItemBase {
  /** The thread's own order, from 1. GET ?after=<seq> reads past it. */
  seq: number;
  /** The item format version, so a later reader can migrate. */
  v: 1;
  /** Stable id, used by compaction's `replaces` pair. */
  id: string;
  /** ISO time the item was written. */
  at: string;
  turnId: string;
}

/** How a message reached the running turn (D-107): handed over now, or held until it ends. */
export type CoordinatorMessageDelivery = "steered" | "queued";

/** A message the owner sent. */
export interface CoordinatorUserItem extends CoordinatorItemBase {
  type: "user";
  text: string;
  /** D-107: set when a turn was already running; an old item has none and reads as a turn start. */
  delivery?: CoordinatorMessageDelivery;
}

/** A reply the coordinator finished. Streaming text is ephemeral and never stored. */
export interface CoordinatorAssistantItem extends CoordinatorItemBase {
  type: "assistant";
  text: string;
}

/** One tool call at its start (`running`) or at its settle (`done`, `error`, `interrupted`). */
export interface CoordinatorToolItem extends CoordinatorItemBase {
  type: "tool";
  /** The harness's own call id, as the adapter reports it. */
  callId: string;
  tool: string;
  args: unknown;
  status: ToolCallStatus;
  result?: string;
  /** D-083: what the call did. An old item has none and reads as `other`. */
  kind?: ToolKind;
  /** D-083: a verb and a target, at most 80 characters. */
  label?: string;
  /** D-083: the plan, on a todo-kind call. */
  todos?: TodoItem[];
  /** D-083: the call id of the subagent this call runs under. */
  parentId?: string;
}

/**
 * One finished reasoning block (D-083). Display only: it never enters a reply, a prompt, a
 * resume prompt or a compaction summary.
 */
export interface CoordinatorReasoningItem extends CoordinatorItemBase {
  type: "reasoning";
  text: string;
  /** The bold lead of the block, or its first sentence cut to 60 characters. */
  headline?: string;
}

/** The turn's lifecycle. `started` has no terminal state yet. */
export interface CoordinatorTurnItem extends CoordinatorItemBase {
  type: "turn";
  state: "started" | "ended" | "stopped" | "failed";
  error?: string;
  /**
   * D-107: `background` marks a turn the harness started by itself after an earlier turn ended
   * (a task result or a task notification). An old or owner-started turn has none.
   */
  origin?: "background";
}

/** A summary that replaces earlier messages after the context budget was reached. */
export interface CoordinatorCompactionItem extends CoordinatorItemBase {
  type: "compaction";
  summary: string;
  /** The first and last replaced item ids, inclusive. */
  replaces: [string, string];
}

/** Everything a coordinator thread stores, in seq order. */
export type CoordinatorItem =
  | CoordinatorUserItem
  | CoordinatorAssistantItem
  | CoordinatorToolItem
  | CoordinatorReasoningItem
  | CoordinatorTurnItem
  | CoordinatorCompactionItem
  | CoordinatorQuestionThreadItem
  | CoordinatorNoticeItem;

/** A named coordinator thread in a Project. Main is the first entry. */
export interface CoordinatorThread {
  id: string;
  name: string;
  createdAt: string;
  lastActivityAt: string;
  archivedAt: string | null;
}

export interface CoordinatorThreadsView {
  threads: CoordinatorThread[];
}

export interface CoordinatorThreadCreateRequest {
  name?: string;
}

export interface CoordinatorThreadRenameRequest {
  name: string;
}

/** Every stored item type: the values GET /api/coordinator/messages?types= accepts. */
export const COORDINATOR_ITEM_TYPES = [
  "user",
  "assistant",
  "tool",
  "reasoning",
  "turn",
  "compaction",
  "question",
  "answer",
  "answer_progress",
  "notice",
] as const satisfies readonly CoordinatorItem["type"][];

/**
 * GET /api/coordinator/messages: `?after=<seq>`, `?window=latest`, `?before=<seq>`,
 * `?types=<list>` and `?threadId=<id>` with any of them (MET-1025, D-099).
 */
export interface CoordinatorMessagesView {
  threadId: string;
  version: number;
  /** Items after `after`, in seq order. */
  items: CoordinatorItem[];
  /**
   * MET-1025: true when older items exist before the first returned item. Set only on a
   * `window=latest` or `before` read.
   */
  earlier?: boolean;
}

/** POST /api/coordinator/messages. */
export interface CoordinatorMessageRequest {
  threadId?: string;
  text: string;
  idempotencyKey: string;
}

/** POST /api/coordinator/messages answers 202 once the user message is durable. */
export interface CoordinatorMessageAccepted {
  messageId: string;
  turnId: string;
  seq: number;
  /**
   * D-107: `steered` when the harness took the message now (the turn it started, or the live
   * session's stdin), `queued` when the daemon holds it until the running turn ends. An old
   * client ignores it, and an old daemon sends none.
   */
  delivery?: CoordinatorMessageDelivery;
}

/** POST /api/coordinator/stop. */
export interface CoordinatorStopRequest {
  threadId?: string;
  turnId: string;
}

/** The error codes the coordinator chat routes can answer (docs/API.md). */
export type CoordinatorChatErrorCode =
  | "busy"
  | "archived"
  | "main_thread"
  | "thread_not_found"
  | "idempotency_conflict"
  | "setup_incomplete"
  | "no_harness"
  | "harness_unsupported"
  | "not_started"
  | "not_running"
  | "ctl_unavailable";

/** POST /api/coordinator/questions/:id/answer (MET-315, D-073). */
export interface CoordinatorAnswerRequest {
  /** Free text for a new answer without an option. A saved answer can retry with just the key. */
  answer?: string;
  /** The picked option, when the owner answered with a button. */
  option?: string;
  idempotencyKey: string;
}

/**
 * GET /api/coordinator/state (MET-315). The same shape the `coordinator.state` event
 * carries; the first load reads it, the stream keeps it current.
 */
export type CoordinatorState = CoordinatorStateView;

export type StudioStop = "plan" | "build" | "review" | "qa" | "merged";

export type StudioWait =
  | { kind: "overlap"; with: string; file: string }
  | { kind: "slot"; holders: string[] };

export interface StudioLane {
  key: string;
  title: string;
  stop: StudioStop;
  agent?: string;
  needsInput: boolean;
  blocked: boolean;
  hold?: { kind: "harness" | "backoff"; until?: string };
  /** Why the lane waits for a parent slot now, when it has no agent and no hold (MET-1083). */
  wait?: StudioWait;
  /** The first recorded entry into each stop, as ISO timestamps. */
  stops: Partial<Record<StudioStop, string>>;
  /** Admission time as an ISO timestamp. */
  admittedAt: string;
}

export interface StudioMerge {
  pr: number;
  key: string;
  title: string;
  mergedAt: string;
  author: string;
  roles: string[];
}

/** A parent that reached Done or was canceled (MET-1058): one Recently finished row. */
export interface StudioFinished {
  key: string;
  title: string;
  state: "done" | "canceled";
  /** When the loop first saw the parent Done or canceled, ISO. */
  at: string;
}

export interface StudioSnapshot {
  /** The parents in flight: every stop but Merged, in admission order (MET-1058). */
  lanes: StudioLane[];
  merges: StudioMerge[];
  at: string;
  /**
   * The newest finished parents, newest first, at most STUDIO_FINISHED_MAX (MET-1058). An
   * old client ignores it, and the UI reads a missing field as empty.
   */
  finished?: StudioFinished[];
  /**
   * Set only while the Project waits for a Project slot (D-092, MET-446). `holders` are the
   * building Projects that hold the slots now. An old client ignores it.
   */
  slotWait?: { holders: string[] };
}

/** One row of GET /api/projects (MET-407). */
export interface ProjectSummary {
  name: string;
  /** Every repo the Project lists. */
  repos: string[];
  /** The repo its loop works in: the first of `repos`. */
  workingRepo: string;
  state: "running" | "setup";
}

/** GET /api/projects, and the `projects` event after a live add (MET-409). */
export interface ProjectsView {
  projects: ProjectSummary[];
}

/** Where a new Project reads its tasks (D-087, D-088): Linear, or local markdown tasks. */
export type ProjectTaskSource = "linear" | "markdown";

/** Which config layer a merged value comes from (MET-1037, D-091). `agent`: agents/<name>.md. */
export type ConfigValueSource = "default" | "global" | "project" | "repo" | "agent";

/** GET /api/config/sources and GET /api/projects/<name>/config/sources (MET-1037). */
export interface ConfigSourcesAnswer {
  /** Dotted config path, such as task_source or linear.states.ready, to its source. */
  sources: Record<string, ConfigValueSource>;
}

/** POST /api/projects (MET-409). Unknown keys answer 400 invalid_body. */
export interface AddProjectRequest {
  /** The D-091 name: ^[a-z0-9][a-z0-9._-]{0,63}$. */
  name: string;
  /** Absolute repo paths; each is stored as its git work tree root. At least one. */
  repos: string[];
  taskSource: ProjectTaskSource;
  /** Required with taskSource "linear"; refused with "markdown". */
  linear?: { teamId: string; project?: string };
}

/** The 201 answer of POST /api/projects: the new Project, in setup. */
export type AddProjectAnswer = ProjectSummary;

/** POST /api/projects/<name>/secrets/linear.api_key: write-only (MET-409, D-030). */
export interface ProjectSecretBody {
  value: string;
}

/** The answer of a Project key save or remove: the state and the Linear checks, masked. */
export interface ProjectSecretAnswer {
  secret: ProjectSecretState;
  checks: Check[];
}

/** One stored workflow version (D-103, MET-1077). */
export interface WorkflowVersionView {
  version: number;
  at: string;
  by: string;
  basedOn: number;
  ownerConfirmed?: boolean;
  stages: WorkflowStage[];
  /** The stage ids this version changed from the one before it. */
  changedStages?: WorkflowStageId[];
  /** Alias of changedStages. */
  changed?: WorkflowStageId[];
}

/** GET /api/workflow: the current version and its stages. */
export interface WorkflowView {
  version: number;
  at: string;
  by: string;
  basedOn: number;
  ownerConfirmed?: boolean;
  stages: WorkflowStage[];
}

/** POST /api/workflow and POST /api/workflow/undo: the new version and its changed stages. */
export interface WorkflowChangeView extends WorkflowView {
  changedStages: WorkflowStageId[];
  changed: WorkflowStageId[];
}

/** GET /api/workflow/history: every version with its changed stage ids. */
export interface WorkflowHistoryView {
  current: number;
  versions: WorkflowVersionView[];
}
