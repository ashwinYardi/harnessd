import { AsyncLocalStorage } from "node:async_hooks";
import {
  type BoardIssue,
  type Issue,
  LINEAR_API_KEY_SECRET,
  type LinearStateInverse,
  type LinearStateMap,
  type LinkedIssue,
  linearStateInverse,
  linearStateKeyOf,
  resolveLinearStateName,
  type SecretReader,
  type WorkflowStateName,
} from "@harnessd/shared";
import { Agent, type Dispatcher } from "undici";
import type { TickIssue } from "../coordinator/tick-read.ts";
import { tickIssueOf } from "../coordinator/tick-read.ts";
import { isNetworkError } from "../net-error.ts";
import {
  type CreateSubIssueInput,
  type IssueRecord,
  type CreateIssueInput as SourceCreateIssueInput,
  type TaskSource,
  TaskSourceError,
  type TaskSourceResolvers,
} from "../tasks/source.ts";
import {
  type LinearLimitGate,
  type LinearLimitState,
  sharedLinearLimitGate,
} from "./limit-gate.ts";
import {
  compareByPriority,
  compareQueueOrder,
  keyNumber,
  parseIssue,
  parseLinkedIssue,
  type RawIssue,
} from "./parse.ts";

export const LINEAR_ENDPOINT = "https://api.linear.app/graphql";

export const MISSING_KEY_MESSAGE =
  "Linear API key not set. Paste it in Settings, Connections, Linear, or set LINEAR_API_KEY.";

export type LinearErrorCode =
  | "missing_key"
  | "auth"
  | "rate_limited"
  | "http"
  | "graphql"
  | "network"
  | "not_found"
  | "invalid_response";

export class LinearError extends TaskSourceError {
  override readonly code: LinearErrorCode;
  /** HTTP status, when the error came from a response. */
  readonly status: number | undefined;
  constructor(code: LinearErrorCode, message: string, status?: number) {
    super(code, message);
    this.name = "LinearError";
    this.code = code;
    this.status = status;
  }
}

export interface LinearClientOptions {
  /**
   * A SecretReader (read as "linear-api-key"), or a function returning the key. It is read
   * on each request, so a key replaced in Settings applies at once (MET-33).
   */
  apiKey: SecretReader | (() => Promise<string | undefined>);
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  endpoint?: string;
  /** Longest Retry-After the client waits out before giving up. Default 60 s. */
  maxRetryWaitMs?: number;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
  /** The team and project every scoped call uses (D-087). A call may still pass its own. */
  scope?: ListReadyOptions;
  /**
   * The project's `[linear.states]` map (D-096). Unset keeps today's state names. Every
   * harnessd state name is resolved through it before a Linear read or write.
   */
  states?: LinearStateMap;
  /**
   * The adopted `[linear]` defaults for a new issue (D-096): its project milestone name and
   * area labels. A caller that names its own milestone keeps it.
   */
  defaults?: { milestone?: string; areaLabels?: readonly string[] };
  /** Builds a fresh connection pool; a test can count the resets. */
  newDispatcher?: () => Dispatcher;
  /**
   * The shared limit gate (D-094). Default: the daemon-wide gate for this API key, so every
   * client built with the same key waits on one limit. A test passes its own gate.
   */
  gate?: LinearLimitGate;
}

export interface ListReadyOptions {
  /** Team UUID, or the team key ("MET"). */
  teamId: string;
  projectId?: string;
  /** Project name, matched case-insensitively; used when projectId is not set. */
  projectName?: string;
}

/** A new top-level issue (MET-307). `state` is matched by name in the team. */
export type CreateIssueInput = SourceCreateIssueInput;

export type { CreateSubIssueInput, IssueRecord };

interface ParentMeta {
  teamId: string;
  projectId: string | undefined;
  labels: { id: string; name: string }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkflowState {
  id: string;
  name: string;
  type: string;
  /** Linear's state color; a state create requires one. */
  color?: string;
}

/** The Linear workflow state types a state create accepts (D-096). */
export type WorkflowStateType =
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled"
  | "triage";

interface GraphQLError {
  message: string;
  extensions?: { code?: string; type?: string; userPresentableMessage?: string };
}

const PAGE_SIZE = 50;
const DEFAULT_RETRY_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Linear's own default workflow-state color, when the team has no state of the same type. */
const DEFAULT_STATE_COLOR = "#e2e2e2";

const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  priority
  sortOrder
  url
  createdAt
  state { name }
  team { id key }
  labels { nodes { name } }
  project { id name }
  projectMilestone { name }
  parent { id identifier }
  inverseRelations { nodes { type issue { identifier state { type name } id } } }
`;

const issuesQuery = (
  name: string,
) => `query ${name}($filter: IssueFilter!, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after, orderBy: createdAt) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const READY_ISSUES_QUERY = issuesQuery("ReadyIssues");
const BOARD_ISSUES_QUERY = `query BoardIssues($filter: IssueFilter!, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
    nodes { ${ISSUE_FIELDS} updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}`;
const READY_CONTAINING_QUERY = issuesQuery("ReadyIssuesContaining");

const ISSUE_CHILDREN_QUERY = `query IssueChildren($id: String!) {
  issue(id: $id) { id children(first: 100) { nodes { ${ISSUE_FIELDS} updatedAt } } }
}`;

const PARENT_META_QUERY = `query IssueParentMeta($id: String!) {
  issue(id: $id) { id team { id } project { id } labels { nodes { id name } } }
}`;

const PROJECTS_BY_NAME_QUERY = `query ProjectsByName($name: String!) {
  projects(filter: { name: { eqIgnoreCase: $name } }, first: 10) { nodes { id name } }
}`;

const PROJECT_MILESTONES_QUERY = `query ProjectMilestones($projectId: String!) {
  project(id: $projectId) { id projectMilestones(first: 100) { nodes { id name } } }
}`;

const ISSUE_CREATE_MUTATION = `mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} updatedAt } }
}`;

const RELATION_CREATE_MUTATION = `mutation IssueRelationCreate($input: IssueRelationCreateInput!) {
  issueRelationCreate(input: $input) { success }
}`;

const ISSUE_QUERY = `query Issue($id: String!) {
  issue(id: $id) { ${ISSUE_FIELDS} updatedAt }
}`;

const ISSUE_TEAM_QUERY = `query IssueTeam($id: String!) {
  issue(id: $id) { id team { id } }
}`;

const TEAM_STATES_QUERY = `query TeamStates($teamId: String!) {
  team(id: $teamId) { id states(first: 100) { nodes { id name type color } } }
}`;

const STATE_CREATE_MUTATION = `mutation WorkflowStateCreate($input: WorkflowStateCreateInput!) {
  workflowStateCreate(input: $input) { success workflowState { id name type color } }
}`;

const ISSUE_LABELS_QUERY = `query IssueLabels($id: String!) {
  issue(id: $id) { id team { id } labels { nodes { id name } } }
}`;

const TEAM_LABELS_QUERY = `query TeamLabels($teamId: String!) {
  team(id: $teamId) { id labels(first: 250) { nodes { id name } } }
}`;

const ISSUE_UPDATE_MUTATION = `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} updatedAt } }
}`;

const COMMENT_CREATE_MUTATION = `mutation CommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id url } }
}`;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Maps a thrown fetch failure to a network error; an abort is the request timeout. */
function transportError(cause: unknown): LinearError {
  if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
    return new LinearError("network", "Linear request timed out");
  }
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new LinearError("network", `Linear request failed: ${detail}`);
}

/** Minimal Linear GraphQL client: Ready issues, sub-issues, relations, state moves and comments. */
export class LinearClient implements TaskSource, TaskSourceResolvers {
  #scope: ListReadyOptions | undefined;
  #states: LinearStateMap;
  /** The adopted milestone name and area labels a new issue defaults to (D-096). */
  #defaults: { milestone?: string; areaLabels: readonly string[] };
  /**
   * The inverse of `[linear.states]`: every raw Linear state name to its harnessd name, so
   * no caller sees 'Todo' where the loop means Ready (D-096).
   */
  #stateInverse: LinearStateInverse;
  #readKey: () => Promise<string | undefined>;
  #fetch: typeof fetch;
  #sleep: (ms: number) => Promise<void>;
  #endpoint: string;
  #maxRetryWaitMs: number;
  #timeoutMs: number;
  #newDispatcher: () => Dispatcher;
  #dispatcher: Dispatcher;
  /** A test's own gate, used for every key. Unset: each key's daemon-wide gate. */
  #injectedGate: LinearLimitGate | undefined;
  /** The gate of the last request, for the synchronous limitState() read. */
  #lastGate: LinearLimitGate | undefined;
  /**
   * The Project tick's counters. A scoped wrapper (runTick) keeps them in async context:
   * a board write or status query started elsewhere is 'other', even while a tick runs.
   */
  #tickStore = new AsyncLocalStorage<{
    requests: number;
    complexity: number;
    /** False once the tick settles, so late work no longer counts toward it. */
    open: boolean;
  }>();
  /** The counters of the last finished tick, for endTick(). */
  #lastTick: { requests: number; complexity: number } | undefined;
  /** Board-poll, writer and status requests, tagged 'other' (D-094). */
  #otherRequests = 0;
  #otherComplexity = 0;
  /** Issue id or key → team id, filled from every issue the client has read. */
  #issueTeams = new Map<string, string>();
  /** Team id → workflow states. */
  #teamStates = new Map<string, WorkflowState[]>();
  #teamUuids = new Map<string, string>();

  constructor(options: LinearClientOptions) {
    const source = options.apiKey;
    this.#readKey = typeof source === "function" ? source : () => source.get(LINEAR_API_KEY_SECRET);
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#endpoint = options.endpoint ?? LINEAR_ENDPOINT;
    this.#maxRetryWaitMs = options.maxRetryWaitMs ?? 60_000;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#scope = options.scope;
    this.#states = options.states ?? {};
    this.#stateInverse = linearStateInverse(options.states);
    this.#defaults = {
      ...(options.defaults?.milestone === undefined
        ? {}
        : { milestone: options.defaults.milestone }),
      areaLabels: options.defaults?.areaLabels ?? [],
    };
    this.#newDispatcher = options.newDispatcher ?? (() => new Agent());
    this.#dispatcher = this.#newDispatcher();
    this.#injectedGate = options.gate;
  }

  /**
   * Applies a Project's adopted mapping after the config changes (D-096, MET-460). The next
   * read, write or tick uses the new team, project, states, milestone and labels. Cached team
   * facts are dropped, so a state the adopt call just created resolves at once.
   */
  refreshMapping(mapping: {
    teamId?: string;
    projectId?: string;
    projectName?: string;
    states?: LinearStateMap;
    milestone?: string;
    areaLabels?: readonly string[];
  }): void {
    const teamId = mapping.teamId?.trim();
    this.#scope =
      teamId === undefined || teamId === ""
        ? undefined
        : {
            teamId,
            ...(mapping.projectId === undefined ? {} : { projectId: mapping.projectId }),
            ...(mapping.projectName === undefined ? {} : { projectName: mapping.projectName }),
          };
    this.#states = mapping.states ?? {};
    this.#stateInverse = linearStateInverse(mapping.states);
    this.#defaults = {
      ...(mapping.milestone === undefined || mapping.milestone.trim() === ""
        ? {}
        : { milestone: mapping.milestone }),
      areaLabels: mapping.areaLabels ?? [],
    };
    this.#teamStates.clear();
    this.#teamUuids.clear();
    this.#issueTeams.clear();
  }

  /** The latest Linear limit numbers, for LoopView and the status checks (D-094). */
  limitState(): LinearLimitState | undefined {
    return this.#lastGate?.state();
  }

  /**
   * The shared gate's state for this client's current key. Reads the key, so a gate another
   * client (a status check, the writer) closed is seen before this client's first call.
   */
  async limitStateNow(): Promise<LinearLimitState | undefined> {
    const key = (await this.#readKey())?.trim();
    if (!key) return this.#lastGate?.state();
    return this.#limitGate(key).state();
  }

  /**
   * Runs one Project tick's Linear calls in their own async scope. Every request made inside
   * is tagged to the tick; a board write or status query started elsewhere stays 'other'.
   * This is a scoped wrapper, not a shared mutable current-tick flag (D-094).
   */
  async runTick<T>(
    fn: () => Promise<T>,
  ): Promise<{ value: T; requests: number; complexity: number }> {
    const counts = { requests: 0, complexity: 0, open: true };
    try {
      const value = await this.#tickStore.run(counts, fn);
      return { value, requests: counts.requests, complexity: counts.complexity };
    } finally {
      // Close the scope before saving, so a request that a callback starts after this tick
      // settles goes to 'other' instead of a counter the tick already reported (D-094).
      counts.open = false;
      this.#lastTick = { requests: counts.requests, complexity: counts.complexity };
    }
  }

  /** Starts a tick's request count, for a source that has no runTick wrapper. */
  beginTick(): void {
    this.#lastTick = undefined;
  }

  /** Ends a tick's count: the requests and X-Complexity the tick made. */
  endTick(): { requests: number; complexity: number } {
    return this.#lastTick ?? { requests: 0, complexity: 0 };
  }

  /** The requests and complexity tagged 'other' so far, for a test or a debug line. */
  otherRequests(): { requests: number; complexity: number } {
    return { requests: this.#otherRequests, complexity: this.#otherComplexity };
  }

  /**
   * Drops the pooled connections, so the next request opens a fresh one (MET-184). The old
   * pool closes in the background. #send calls this after a network error, which heals a
   * dead socket without a daemon restart.
   */
  resetConnections(): void {
    const old = this.#dispatcher;
    this.#dispatcher = this.#newDispatcher();
    void old.close().catch(() => {});
  }

  /** Ready issues that nothing unfinished blocks, in Linear's queue order. */
  async listReady(options: ListReadyOptions | undefined = this.#scope): Promise<Issue[]> {
    const raws = await this.#listIssues(
      READY_ISSUES_QUERY,
      readyFilter(this.#need(options), this.#states),
    );
    return raws
      .map((raw) => {
        const issue = this.#remember(raw);
        return { issue, order: { ...issue, createdAt: raw.createdAt } };
      })
      .filter(({ issue }) => issue.blockedBy.length === 0)
      .sort((a, b) => compareQueueOrder(a.order, b.order))
      .map(({ issue }) => issue);
  }

  /**
   * The board (MET-18): every issue of the team and project that is not canceled, with
   * Done only for the last 7 days. Urgent first, no priority last, then by key number.
   */
  async listBoard(options: ListReadyOptions | undefined = this.#scope): Promise<BoardIssue[]> {
    const raws = await this.#listIssues(
      BOARD_ISSUES_QUERY,
      boardFilter(this.#need(options), this.#states),
      true,
    );
    return raws
      .map((raw) => {
        const issue = this.#remember(raw);
        return toBoardIssue(raw, issue);
      })
      .sort(compareBoard);
  }

  /**
   * The tick read (MET-423, D-094): one paged board query with the fields every step of a
   * tick needs. The loop shares it across the tick's reads.
   */
  async readTick(options: ListReadyOptions | undefined = this.#scope): Promise<TickIssue[]> {
    const raws = await this.#listIssues(
      BOARD_ISSUES_QUERY,
      boardFilter(this.#need(options), this.#states),
    );
    return raws.map((raw) => {
      const issue = this.#remember(raw);
      return tickIssueOf(raw, toBoardIssue(raw, issue), this.#stateInverse);
    });
  }

  /**
   * Ready issues whose description contains `text`, with parent and blockers. When
   * `needsInputText` is set, also include Needs input issues containing both strings.
   * Urgent first, then oldest first.
   */
  listReadyContaining(text: string, needsInputText?: string): Promise<LinkedIssue[]>;
  listReadyContaining(
    options: ListReadyOptions,
    text: string,
    needsInputText?: string,
  ): Promise<LinkedIssue[]>;
  async listReadyContaining(
    first: string | ListReadyOptions,
    second?: string,
    third?: string,
  ): Promise<LinkedIssue[]> {
    const [options, text, needsInputText] =
      typeof first === "string"
        ? ([this.#scope, first, second] as const)
        : ([first, second as string, third] as const);
    const { state, ...scope } = readyFilter(this.#need(options), this.#states);
    const needsInput = resolveLinearStateName(this.#states, "Needs input");
    const stateFilter =
      needsInputText === undefined
        ? { state }
        : {
            or: [
              { state },
              {
                state: { name: { eqIgnoreCase: needsInput } },
                description: { contains: needsInputText },
              },
            ],
          };
    const filter = { ...scope, ...stateFilter, description: { contains: text } };
    const raws = await this.#listIssues(READY_CONTAINING_QUERY, filter);
    return raws
      .map((raw) => {
        this.#remember(raw);
        const issue = parseLinkedIssue(raw, this.#stateInverse);
        return { issue, priority: issue.priority, createdAt: raw.createdAt };
      })
      .sort(compareByPriority)
      .map(({ issue }) => issue);
  }

  /** The sub-issues of an issue, with their blockers, in creation order. */
  async listChildren(parentId: string): Promise<LinkedIssue[]> {
    const data: { issue: { children: { nodes: RawIssue[] } | null } | null } = await this.request(
      ISSUE_CHILDREN_QUERY,
      { id: parentId },
    );
    if (!data.issue) throw new LinearError("not_found", `Linear issue ${parentId} not found.`);
    return (data.issue.children?.nodes ?? [])
      .slice()
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((raw) => {
        this.#remember(raw);
        return parseLinkedIssue(raw, this.#stateInverse);
      });
  }

  /** Creates a sub-issue of `parentId` in the parent's team and project. */
  async createSubIssue(parentId: string, input: CreateSubIssueInput): Promise<LinkedIssue> {
    const parent = await this.#parentMeta(parentId);
    const labelIds = (input.labels ?? []).map((name) => {
      const label = parent.labels.find((l) => l.name === name);
      if (!label) {
        throw new LinearError("not_found", `Linear issue ${parentId} has no label "${name}".`);
      }
      return label.id;
    });
    const stateId = await this.#stateId(parent.teamId, input.state);
    const create: Record<string, unknown> = {
      teamId: parent.teamId,
      parentId,
      title: input.title,
      description: input.description,
      stateId,
    };
    if (parent.projectId !== undefined) create.projectId = parent.projectId;
    if (labelIds.length > 0) create.labelIds = labelIds;
    const data: { issueCreate: { success: boolean; issue: RawIssue | null } } = await this.request(
      ISSUE_CREATE_MUTATION,
      { input: create },
    );
    if (!data.issueCreate?.success || !data.issueCreate.issue) {
      throw new LinearError("graphql", `Linear did not create the sub-issue of ${parentId}.`);
    }
    this.#remember(data.issueCreate.issue);
    return parseLinkedIssue(data.issueCreate.issue, this.#stateInverse);
  }

  /** Records that `blockerId` blocks `blockedId` (Linear relation type "blocks"). */
  async createBlocksRelation(blockerId: string, blockedId: string): Promise<void> {
    const data: { issueRelationCreate: { success: boolean } } = await this.request(
      RELATION_CREATE_MUTATION,
      { input: { issueId: blockerId, relatedIssueId: blockedId, type: "blocks" } },
    );
    if (!data.issueRelationCreate?.success) {
      throw new LinearError("graphql", `Linear did not relate ${blockerId} to ${blockedId}.`);
    }
  }

  /** Records that two issues are related (Linear relation type "related", D-110). */
  async createRelatedRelation(issueId: string, relatedId: string): Promise<void> {
    const data: { issueRelationCreate: { success: boolean } } = await this.request(
      RELATION_CREATE_MUTATION,
      { input: { issueId, relatedIssueId: relatedId, type: "related" } },
    );
    if (!data.issueRelationCreate?.success) {
      throw new LinearError(
        "graphql",
        `Linear did not relate ${issueId} to ${relatedId} as related.`,
      );
    }
  }

  /** Reads one issue by key ("MET-12") or UUID. */
  async getIssue(keyOrId: string): Promise<Issue> {
    return (await this.readIssue(keyOrId)).issue;
  }

  /** Reads one issue with its board card and the team and project that own it. */
  async readIssue(keyOrId: string): Promise<IssueRecord> {
    const data: { issue: RawIssue | null } = await this.request(ISSUE_QUERY, { id: keyOrId });
    if (!data.issue) throw new LinearError("not_found", `Linear issue ${keyOrId} not found.`);
    const issue = this.#remember(data.issue);
    return {
      issue,
      board: toBoardIssue(data.issue, issue),
      team: data.issue.team ?? null,
      project: data.issue.project ?? null,
    };
  }

  /** The board cards of an issue's Linear children, in creation order (MET-307). */
  async listBoardChildren(parentId: string): Promise<BoardIssue[]> {
    const data: { issue: { children: { nodes: RawIssue[] } | null } | null } = await this.request(
      ISSUE_CHILDREN_QUERY,
      { id: parentId },
      { other: true },
    );
    if (!data.issue) throw new LinearError("not_found", `Linear issue ${parentId} not found.`);
    return (data.issue.children?.nodes ?? [])
      .slice()
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((raw) => toBoardIssue(raw, this.#remember(raw)));
  }

  /** A project by id, or by name (case-insensitive). */
  async findProject(idOrName: string): Promise<{ id: string; name: string } | undefined> {
    if (UUID.test(idOrName)) return { id: idOrName, name: idOrName };
    const data: { projects: { nodes: { id: string; name: string }[] } | null } = await this.request(
      PROJECTS_BY_NAME_QUERY,
      { name: idOrName },
    );
    return data.projects?.nodes.find((p) => p.name.toLowerCase() === idOrName.toLowerCase());
  }

  /** A project milestone by name (case-insensitive). */
  async findMilestone(
    projectId: string,
    name: string,
  ): Promise<{ id: string; name: string } | undefined> {
    const data: {
      project: { projectMilestones: { nodes: { id: string; name: string }[] } } | null;
    } = await this.request(PROJECT_MILESTONES_QUERY, { projectId });
    if (!data.project) return undefined;
    return data.project.projectMilestones.nodes.find(
      (milestone) => milestone.name.toLowerCase() === name.toLowerCase(),
    );
  }

  /** A workflow state id by name (case-insensitive), or undefined when the team has none. */
  async findState(teamId: string, name: string): Promise<string | undefined> {
    const states = await this.#statesOf(teamId);
    const wanted = this.#stateName(name).toLowerCase();
    return states.find((state) => state.name.toLowerCase() === wanted)?.id;
  }

  /**
   * Creates one workflow state in a team (D-096, MET-460). The call is raw GraphQL through the
   * same request path as every read, so it waits on the shared limit gate (D-094). Only an
   * adopt call the owner confirmed creates a state.
   */
  async createState(teamId: string, name: string, type: WorkflowStateType): Promise<WorkflowState> {
    // Linear requires a color. Copy the closest state of the same type, else Linear's default.
    const states = await this.#statesOf(teamId);
    const color = states.find((state) => state.type === type)?.color ?? DEFAULT_STATE_COLOR;
    const uuid = await this.#teamUuid(teamId);
    const data: {
      workflowStateCreate: { success: boolean; workflowState: WorkflowState | null };
    } = await this.request(STATE_CREATE_MUTATION, {
      input: { teamId: uuid, name, type, color },
    });
    if (!data.workflowStateCreate?.success || !data.workflowStateCreate.workflowState) {
      throw new LinearError("graphql", `Linear did not create the state "${name}".`);
    }
    const state = data.workflowStateCreate.workflowState;
    this.#teamStates.get(uuid)?.push(state);
    return state;
  }

  /** Creates a top-level issue and returns its board card (MET-307). */
  async createIssue(input: CreateIssueInput): Promise<BoardIssue> {
    const scoped = {
      ...input,
      teamId: input.teamId ?? this.#need(this.#scope).teamId,
    };
    return this.#createIssue(scoped);
  }

  async #createIssue(input: CreateIssueInput & { teamId: string }): Promise<BoardIssue> {
    const stateId = await this.#stateId(input.teamId, input.state as WorkflowStateName);
    // D-096: the adopted project and milestone fill a caller that names neither.
    let projectId = input.projectId;
    if (projectId === undefined && this.#scope?.projectId !== undefined) {
      projectId = this.#scope.projectId;
    }
    if (projectId === undefined && this.#scope?.projectName !== undefined) {
      projectId = (await this.findProject(this.#scope.projectName))?.id;
    }
    let milestoneId = input.milestoneId;
    if (milestoneId === undefined && projectId !== undefined && this.#defaults.milestone) {
      milestoneId = (await this.findMilestone(projectId, this.#defaults.milestone))?.id;
    }
    const labelIds =
      this.#defaults.areaLabels.length === 0
        ? []
        : await this.#labelIds(input.teamId, this.#defaults.areaLabels);
    const create: Record<string, unknown> = {
      // issueCreate takes only the team UUID; the config may give the key (e.g. MET).
      teamId: await this.#teamUuid(input.teamId),
      title: input.title,
      stateId,
    };
    if (input.description !== undefined) create.description = input.description;
    if (projectId !== undefined) create.projectId = projectId;
    if (milestoneId !== undefined) create.projectMilestoneId = milestoneId;
    if (input.priority !== undefined) create.priority = input.priority;
    if (labelIds.length > 0) create.labelIds = labelIds;
    const data: { issueCreate: { success: boolean; issue: RawIssue | null } } = await this.request(
      ISSUE_CREATE_MUTATION,
      { input: create },
    );
    if (!data.issueCreate?.success || !data.issueCreate.issue) {
      throw new LinearError("graphql", `Linear did not create the issue "${input.title}".`);
    }
    return toBoardIssue(data.issueCreate.issue, this.#remember(data.issueCreate.issue));
  }

  /** Sets an issue's fields, state and/or Linear manual position in one update (MET-307, MET-309). */
  async updateIssue(
    id: string,
    input: {
      title?: string;
      description?: string;
      priority?: number;
      stateId?: string;
      sortOrder?: number;
      /** The issue's full label list after the update (see {@link labelIdsAfter}). */
      labelIds?: string[];
    },
  ): Promise<BoardIssue> {
    const update: Record<string, unknown> = {};
    if (input.title !== undefined) update.title = input.title;
    if (input.description !== undefined) update.description = input.description;
    if (input.priority !== undefined) update.priority = input.priority;
    if (input.stateId !== undefined) update.stateId = input.stateId;
    if (input.sortOrder !== undefined) update.sortOrder = input.sortOrder;
    if (input.labelIds !== undefined) update.labelIds = input.labelIds;
    const data: { issueUpdate: { success: boolean; issue: RawIssue | null } } = await this.request(
      ISSUE_UPDATE_MUTATION,
      { id, input: update },
    );
    if (!data.issueUpdate?.success || !data.issueUpdate.issue) {
      throw new LinearError("graphql", `Linear did not update ${id}.`);
    }
    return toBoardIssue(data.issueUpdate.issue, this.#remember(data.issueUpdate.issue));
  }

  /**
   * The ids of an issue's labels after adding `add` and removing `remove`, both matched by name
   * (case-insensitive) in the issue's team (D-073, D-084). Both are idempotent: adding a label
   * the issue has, or removing one it lacks, changes nothing. An unknown name to add is an error.
   */
  async labelIdsAfter(
    issueId: string,
    change: { add?: string; remove?: string },
  ): Promise<string[]> {
    const data: {
      issue: {
        id: string;
        team: { id: string } | null;
        labels: { nodes: { id: string; name: string }[] } | null;
      } | null;
    } = await this.request(ISSUE_LABELS_QUERY, { id: issueId });
    if (!data.issue) throw new LinearError("not_found", `Linear issue ${issueId} not found.`);
    let labels = data.issue.labels?.nodes ?? [];
    const same = (a: string, b: string): boolean =>
      a.trim().toLowerCase() === b.trim().toLowerCase();
    if (change.remove !== undefined) {
      const name = change.remove;
      labels = labels.filter((label) => !same(label.name, name));
    }
    const wanted = change.add;
    if (wanted !== undefined && !labels.some((label) => same(label.name, wanted))) {
      const teamId = data.issue.team?.id;
      if (!teamId) throw new LinearError("not_found", `Linear issue ${issueId} has no team.`);
      const team: { team: { labels: { nodes: { id: string; name: string }[] } } | null } =
        await this.request(TEAM_LABELS_QUERY, { teamId });
      const found = team.team?.labels.nodes.find((label) => same(label.name, wanted));
      if (!found) {
        throw new LinearError("not_found", `Linear team has no label "${wanted}".`);
      }
      labels = [...labels, found];
    }
    return labels.map((label) => label.id);
  }

  /** Moves an issue to a workflow state of its team, matched by name (case-insensitive). */
  async moveTo(issueId: string, stateName: WorkflowStateName): Promise<void> {
    const stateId = await this.#stateId(await this.#teamOf(issueId), stateName);
    const data: { issueUpdate: { success: boolean } } = await this.request(ISSUE_UPDATE_MUTATION, {
      id: issueId,
      input: { stateId },
    });
    if (!data.issueUpdate?.success) {
      throw new LinearError("graphql", `Linear did not move ${issueId} to "${stateName}".`);
    }
  }

  /** Replaces an issue's description (markdown body). */
  async updateDescription(issueId: string, description: string): Promise<void> {
    const data: { issueUpdate: { success: boolean } } = await this.request(ISSUE_UPDATE_MUTATION, {
      id: issueId,
      input: { description },
    });
    if (!data.issueUpdate?.success) {
      throw new LinearError("graphql", `Linear did not update the description of ${issueId}.`);
    }
  }

  /** Posts a markdown comment; returns the comment id. */
  async comment(issueId: string, body: string): Promise<string> {
    const data: { commentCreate: { success: boolean; comment: { id: string } | null } } =
      await this.request(COMMENT_CREATE_MUTATION, { input: { issueId, body } });
    if (!data.commentCreate?.success || !data.commentCreate.comment) {
      throw new LinearError("graphql", `Linear did not create the comment on ${issueId}.`);
    }
    return data.commentCreate.comment.id;
  }

  /** The intake probe of the TaskSource interface (D-068, D-087): the Linear viewer query. */
  probe(): Promise<string> {
    return this.viewer();
  }

  #need(options: ListReadyOptions | undefined): ListReadyOptions {
    if (options === undefined) throw new Error("The Linear client has no team scope.");
    return options;
  }

  /** The signed-in user's id: one cheap read, the intake probe after a revoked token (D-068). */
  async viewer(): Promise<string> {
    const data = await this.request<{ viewer?: { id?: unknown } }>(
      "query Viewer { viewer { id } }",
      {},
    );
    const id = data.viewer?.id;
    if (typeof id !== "string" || id === "") {
      throw new LinearError("graphql", "Linear did not return the viewer.");
    }
    return id;
  }

  /** Sends one GraphQL operation. Retries once on a rate limit whose wait is 60 s or less. */
  async request<T>(
    query: string,
    variables: Record<string, unknown>,
    options: { other?: boolean } = {},
  ): Promise<T> {
    const key = await this.#apiKey();
    for (let attempt = 0; ; attempt++) {
      // D-094: #send checks the gate for this request's key before every fetch, a retry
      // after its sleep included.
      const result = await this.#send<T>(key, query, variables, options.other === true);
      if (result.ok) return result.data;
      const error = result.error;
      if (error.code !== "rate_limited" || attempt > 0) throw error;
      const waitMs = result.retryAfterMs ?? DEFAULT_RETRY_MS;
      // D-094: the gate, not a long in-request retry, waits out a limit.
      if (waitMs > this.#maxRetryWaitMs) throw error;
      await this.#sleep(waitMs);
    }
  }

  /** The gate for the key this request sends with; never the gate of an older key. */
  #limitGate(key: string): LinearLimitGate {
    const gate = this.#injectedGate ?? sharedLinearLimitGate(key);
    this.#lastGate = gate;
    return gate;
  }

  async #send<T>(
    key: string,
    query: string,
    variables: Record<string, unknown>,
    other = false,
  ): Promise<{ ok: true; data: T } | { ok: false; error: LinearError; retryAfterMs?: number }> {
    const gate = this.#limitGate(key);
    const until = gate.limitedUntil();
    if (until !== undefined) {
      // D-094: no network request while the gate is closed; the first call after the reset
      // goes out as normal, so the loop resumes without a restart. The check runs before
      // every attempt, so a retry that wakes during a closure does not send either.
      throw new LinearError("rate_limited", `Linear limited until ${until}`);
    }
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: key },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(this.#timeoutMs),
        // undici's Agent and the dispatcher type Node's fetch declares are the same object at
        // runtime; the two type packages differ only in how they spell compose().
        dispatcher: this.#dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      });
    } catch (cause) {
      return this.#failed(transportError(cause));
    }

    const status = response.status;
    let body: { data?: T | null; errors?: GraphQLError[] } | undefined;
    try {
      body = (await response.json()) as typeof body;
    } catch {
      body = undefined;
    }
    const errors = body?.errors ?? [];
    const codes = errors.map((e) => e.extensions?.code ?? "");
    const rateLimited = status === 429 || codes.includes("RATELIMITED");
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));

    // D-094: read the limit headers on every answer, not only on a 429. Only a call made
    // inside runTick counts toward the Project tick; a board poll, writer or status query
    // keeps its own 'other' bucket even if it overlaps a running tick.
    const complexity = readComplexity(response.headers);
    const tick = other ? undefined : this.#tickStore.getStore();
    if (tick?.open) {
      tick.requests += 1;
      tick.complexity += complexity;
    } else {
      this.#otherRequests += 1;
      this.#otherComplexity += complexity;
    }
    gate.observe({
      status,
      headers: response.headers,
      rateLimited,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });

    if (rateLimited) {
      const error = new LinearError("rate_limited", "Linear rate limit hit.", status);
      // The gate's wait is what an in-request retry must cover, Reset included.
      const gateWait = gate.waitMs();
      const waitMs =
        gateWait !== undefined && (retryAfterMs === undefined || gateWait > retryAfterMs)
          ? gateWait
          : retryAfterMs;
      return this.#failed(error, waitMs);
    }
    if (status === 401 || status === 403 || codes.includes("AUTHENTICATION_ERROR")) {
      return this.#failed(
        new LinearError(
          "auth",
          `Linear rejected the API key (HTTP ${status}). Replace it in Settings, Connections, Linear.`,
          status,
        ),
      );
    }
    if (errors.length > 0) {
      const message = errors
        .map((e) => e.extensions?.userPresentableMessage ?? e.message)
        .join("; ");
      return this.#failed(new LinearError("graphql", `Linear error: ${message}`, status));
    }
    if (!response.ok) {
      return this.#failed(
        new LinearError("http", `Linear request failed with HTTP ${status}.`, status),
      );
    }
    if (!body?.data) {
      return this.#failed(new LinearError("invalid_response", "Linear returned no data.", status));
    }
    return { ok: true, data: body.data };
  }

  /** Surfaces a failed request and drops the pool when the failure was in transport. */
  #failed(
    error: LinearError,
    retryAfterMs?: number,
  ): { ok: false; error: LinearError; retryAfterMs?: number } {
    if (isNetworkError(error)) this.resetConnections();
    return retryAfterMs === undefined ? { ok: false, error } : { ok: false, error, retryAfterMs };
  }

  async #apiKey(): Promise<string> {
    const key = (await this.#readKey())?.trim();
    if (!key) throw new LinearError("missing_key", MISSING_KEY_MESSAGE);
    return key;
  }

  async #listIssues(
    query: string,
    filter: Record<string, unknown>,
    other = false,
  ): Promise<RawIssue[]> {
    const raws: RawIssue[] = [];
    let after: string | null = null;
    for (;;) {
      const data: {
        issues: { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
      } = await this.request(query, { filter, first: PAGE_SIZE, after }, { other });
      if (!data.issues)
        throw new LinearError("invalid_response", "Linear returned no issues field.");
      raws.push(...data.issues.nodes);
      const { hasNextPage, endCursor } = data.issues.pageInfo;
      if (!hasNextPage || !endCursor) break;
      after = endCursor;
    }
    return raws;
  }

  async #stateId(teamId: string, stateName: WorkflowStateName | string): Promise<string> {
    const states = await this.#statesOf(teamId);
    const wanted = this.#stateName(stateName).toLowerCase();
    const state = states.find((s) => s.name.toLowerCase() === wanted);
    if (!state) {
      const known = states.map((s) => s.name).join(", ");
      throw new LinearError(
        "not_found",
        `Linear team has no workflow state "${this.#stateName(stateName)}" (has: ${known}).`,
      );
    }
    return state.id;
  }

  /** Resolves a harnessd state name through `[linear.states]`; another name stays as sent. */
  #stateName(name: string): string {
    if (linearStateKeyOf(name) === undefined) return name;
    return resolveLinearStateName(this.#states, name);
  }

  /** The team's ids for `names`, matched case-insensitively; a name it lacks is skipped. */
  async #labelIds(teamId: string, names: readonly string[]): Promise<string[]> {
    const data: { team: { id: string; labels: { nodes: { id: string; name: string }[] } } | null } =
      await this.request(TEAM_LABELS_QUERY, { teamId: await this.#teamUuid(teamId) });
    const labels = data.team?.labels.nodes ?? [];
    const same = (a: string, b: string): boolean =>
      a.trim().toLowerCase() === b.trim().toLowerCase();
    const ids: string[] = [];
    for (const name of names) {
      const found = labels.find((label) => same(label.name, name));
      if (found !== undefined && !ids.includes(found.id)) ids.push(found.id);
    }
    return ids;
  }

  async #parentMeta(parentId: string): Promise<ParentMeta> {
    const data: {
      issue: {
        id: string;
        team: { id: string } | null;
        project: { id: string } | null;
        labels: { nodes: { id: string; name: string }[] } | null;
      } | null;
    } = await this.request(PARENT_META_QUERY, { id: parentId });
    const teamId = data.issue?.team?.id;
    if (!data.issue || !teamId) {
      throw new LinearError("not_found", `Linear issue ${parentId} not found.`);
    }
    this.#issueTeams.set(parentId, teamId);
    return {
      teamId,
      projectId: data.issue.project?.id,
      labels: data.issue.labels?.nodes ?? [],
    };
  }

  #remember(raw: RawIssue): Issue {
    const issue = parseIssue(raw, this.#stateInverse);
    if (raw.team?.id) {
      this.#issueTeams.set(issue.id, raw.team.id);
      this.#issueTeams.set(issue.key, raw.team.id);
    }
    return issue;
  }

  async #teamOf(issueId: string): Promise<string> {
    const cached = this.#issueTeams.get(issueId);
    if (cached) return cached;
    const data: { issue: { id: string; team: { id: string } | null } | null } = await this.request(
      ISSUE_TEAM_QUERY,
      { id: issueId },
    );
    const teamId = data.issue?.team?.id;
    if (!teamId) throw new LinearError("not_found", `Linear issue ${issueId} not found.`);
    this.#issueTeams.set(issueId, teamId);
    return teamId;
  }

  async #statesOf(teamId: string): Promise<WorkflowState[]> {
    const cached = this.#teamStates.get(teamId);
    if (cached) return cached;
    const data: { team: { id: string; states: { nodes: WorkflowState[] } } | null } =
      await this.request(TEAM_STATES_QUERY, { teamId });
    if (!data.team) throw new LinearError("not_found", `Linear team ${teamId} not found.`);
    const states = data.team.states.nodes;
    this.#teamStates.set(teamId, states);
    this.#teamUuids.set(teamId, data.team.id);
    return states;
  }

  /** The team UUID for a configured team id, which may be the key (MET) or already a UUID. */
  async #teamUuid(teamId: string): Promise<string> {
    if (UUID.test(teamId)) return teamId;
    const cached = this.#teamUuids.get(teamId);
    if (cached) return cached;
    await this.#statesOf(teamId);
    const uuid = this.#teamUuids.get(teamId);
    if (!uuid) throw new LinearError("not_found", `Linear team ${teamId} not found.`);
    return uuid;
  }
}

/** Team by UUID or by key; project by id, else by name. Only Ready issues. */
export function readyFilter(
  options: ListReadyOptions,
  states?: LinearStateMap,
): Record<string, unknown> {
  const team = UUID.test(options.teamId)
    ? { id: { eq: options.teamId } }
    : { key: { eqIgnoreCase: options.teamId } };
  const filter: Record<string, unknown> = {
    team,
    state: { name: { eqIgnoreCase: resolveLinearStateName(states, "Ready") } },
  };
  if (options.projectId !== undefined) filter.project = { id: { eq: options.projectId } };
  else if (options.projectName !== undefined) {
    filter.project = { name: { eqIgnoreCase: options.projectName } };
  }
  return filter;
}

/** The board's filter: team and project, not canceled, Done only for the last 7 days. */
export function boardFilter(
  options: ListReadyOptions,
  states?: LinearStateMap,
): Record<string, unknown> {
  const { state: _ready, ...scope } = readyFilter(options, states);
  return {
    ...scope,
    state: { type: { neq: "canceled" } },
    or: [{ state: { type: { neq: "completed" } } }, { completedAt: { gt: "-P7D" } }],
  };
}

/** Urgent (1) to low (4), then no priority (0); then by key number. */
function compareBoard(a: BoardIssue, b: BoardIssue): number {
  const rank = (p: number) => (p === 0 ? 5 : p);
  return rank(a.priority) - rank(b.priority) || keyNumber(a.key) - keyNumber(b.key);
}

/** One Linear node as the board shows it. */
function toBoardIssue(raw: RawIssue, issue: Issue): BoardIssue {
  const item: BoardIssue = {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    state: issue.state,
    priority: issue.priority,
    labels: issue.labels,
    url: issue.url,
    blockedBy: issue.blockedBy,
    updatedAt: raw.updatedAt ?? raw.createdAt,
  };
  if (issue.size !== undefined) item.size = issue.size;
  if (issue.linearState !== undefined) item.linearState = issue.linearState;
  if (raw.sortOrder !== undefined && raw.sortOrder !== null) item.sortOrder = raw.sortOrder;
  if (raw.parent?.identifier) item.parentKey = raw.parent.identifier;
  return item;
}

/** Retry-After as delta-seconds or an HTTP date, in ms. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** The X-Complexity cost of one query, as a non-negative number. */
function readComplexity(headers: Headers): number {
  const value = headerValue(headers, "x-complexity");
  if (value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function headerValue(headers: Headers, name: string): string | undefined {
  return headers.get(name) ?? undefined;
}
