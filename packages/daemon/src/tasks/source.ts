// The task-source seam (D-018, D-087): every task-tool call the daemon makes goes through
// this interface. Linear is its first source. The method names are the ones the Linear client
// and the loop fakes already use, so no caller changed its code.
import type {
  BoardIssue,
  Issue,
  LinearStateMap,
  LinkedIssue,
  WorkflowStateName,
} from "@harnessd/shared";

/**
 * The base of every source error. `not_found` means the issue does not exist; the issue
 * routes answer it with 404. Any other code is a 502 (D-073).
 */
export class TaskSourceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TaskSourceError";
    this.code = code;
  }
}

/** A new sub-issue: same scope as the parent. */
export interface CreateSubIssueInput {
  title: string;
  /** Markdown body. */
  description: string;
  state: WorkflowStateName;
  /** Label names to copy from the parent. Names the parent does not carry are an error. */
  labels?: string[];
}

/** A new top-level issue (MET-307). The source's own scope owns it. */
export interface CreateIssueInput {
  /** The Linear team, from the board writer's scope. A source with its own scope ignores it. */
  teamId?: string;
  projectId?: string;
  title: string;
  /** Markdown body. */
  description?: string;
  /** Project milestone id, from the source's resolver. */
  milestoneId?: string;
  priority?: number;
  /** A state name; every source supports the seven filing states. */
  state: string;
}

/** The fields one update can set. `stateId` and `labelIds` come from the source's resolvers. */
export interface UpdateIssueInput {
  title?: string;
  description?: string;
  priority?: number;
  stateId?: string;
  /** The manual order: ascending, top first. */
  sortOrder?: number;
  /** The issue's full label list after the update. */
  labelIds?: string[];
}

/** One issue read from a source, with the scope that owns it (MET-307). */
export interface IssueRecord {
  issue: Issue;
  /** The same issue as the board shows it. */
  board: BoardIssue;
  team: { id: string; key: string } | null;
  project: { id: string; name: string } | null;
}

/**
 * What the daemon needs from a task tool. Methods take no scope argument: a source gets
 * its scope (the Linear team and project) when it is built. Every source supports Backlog,
 * Ready, In Progress, In Review, Done, Needs input and Canceled.
 */
export interface TaskSource {
  /** The board: every issue in scope that is not canceled, Done only for the last 7 days. */
  listBoard(): Promise<BoardIssue[]>;
  /** The board cards of an issue's children, in creation order. */
  listBoardChildren(parentId: string): Promise<BoardIssue[]>;
  /** Ready issues that nothing unfinished blocks, in queue order. */
  listReady(): Promise<Issue[]>;
  /**
   * Ready issues whose description contains `text`, with parent and blockers. With
   * `needsInputText`, Needs input issues containing both strings come too.
   */
  listReadyContaining(text: string, needsInputText?: string): Promise<LinkedIssue[]>;
  /** The sub-issues of an issue, with their blockers, in creation order. */
  listChildren(parentId: string): Promise<LinkedIssue[]>;
  /** Reads one issue by key or id. Throws code `not_found` when it is missing. */
  getIssue(keyOrId: string): Promise<Issue>;
  /** Reads one issue with its board card and owning scope. Throws `not_found`. */
  readIssue(keyOrId: string): Promise<IssueRecord>;
  createIssue(input: CreateIssueInput): Promise<BoardIssue>;
  /** Sets fields, state and/or manual order in one update. */
  updateIssue(id: string, input: UpdateIssueInput): Promise<BoardIssue>;
  updateDescription(issueId: string, description: string): Promise<void>;
  /** Moves an issue to a state by name. */
  moveTo(issueId: string, stateName: WorkflowStateName): Promise<void>;
  /**
   * Posts a markdown comment; returns the comment id. `author` says who wrote it: the loop
   * and coordinator are `harnessd`, the app and ctl are `owner`. Linear ignores it.
   */
  comment(issueId: string, body: string, author?: "harnessd" | "owner"): Promise<string>;
  createSubIssue(parentId: string, input: CreateSubIssueInput): Promise<LinkedIssue>;
  /** `blockerId` blocks `blockedId`. */
  createBlocksRelation(blockerId: string, blockedId: string): Promise<void>;
  /** Links two issues with Linear's "related" relation (D-110). Optional: a source without it skips the link. */
  createRelatedRelation?(issueId: string, relatedId: string): Promise<void>;
  /** One cheap read that fails when the source is unreachable or the token is revoked (D-068). */
  probe(): Promise<string>;
  /** Drops pooled connections after repeated network failures (D-058). Optional. */
  resetConnections?(): void;
  /**
   * Applies a Project's adopted `[linear]` mapping after the owner confirms it (D-096,
   * MET-460). The next tick and every write use the new team, project, states, milestone and
   * labels. A source with no mapping ignores it.
   */
  refreshMapping?(mapping: {
    teamId?: string;
    projectId?: string;
    projectName?: string;
    states?: LinearStateMap;
    milestone?: string;
    areaLabels?: readonly string[];
  }): void;
}

/**
 * Name lookups the board writer needs to turn a card edit into ids (D-073). A source that
 * has no ids can resolve to the name itself. The Linear source implements them.
 */
export interface TaskSourceResolvers {
  findProject(idOrName: string): Promise<{ id: string; name: string } | undefined>;
  findMilestone(projectId: string, name: string): Promise<{ id: string; name: string } | undefined>;
  findState(teamId: string, name: string): Promise<string | undefined>;
  labelIdsAfter(issueId: string, change: { add?: string; remove?: string }): Promise<string[]>;
}
