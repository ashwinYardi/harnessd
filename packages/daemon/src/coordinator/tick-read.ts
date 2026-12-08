// The shared tick read (MET-423, D-094): one board query at the start of a Project tick,
// which every step of that tick reads instead of calling getIssue, listChildren, listReady
// or listReadyContaining. A missing issue, or a step that needs a newer description, falls
// back to one direct read. Writes feed the read through the D-073 upsert rule.
import type {
  BlockerRef,
  BoardIssue,
  Issue,
  LinearStateInverse,
  LinkedIssue,
  WorkflowStateName,
} from "@harnessd/shared";
import {
  compareByPriority,
  compareQueueOrder,
  parseLinkedIssue,
  type RawIssue,
} from "../linear/parse.ts";
import { isLiveChild } from "./split.ts";

/** One issue in the tick read: the parsed issue, its board card, and its place in the tree. */
export interface TickIssue {
  issue: LinkedIssue;
  board: BoardIssue;
  /** Linear's createdAt for the read, ISO. */
  createdAt: string;
  /** Linear's updatedAt for the read, ISO. */
  updatedAt: string;
  parentId?: string;
}

export interface TickRead {
  /** Every issue in the read, for the board source. */
  boards(): BoardIssue[];
  /** True when an issue id or key is in the read. */
  has(idOrKey: string): boolean;
  /** The issue from the read, or undefined when it is missing (for example Canceled). */
  get(idOrKey: string): LinkedIssue | undefined;
  /** The board card of an issue in the read, for the write-through upsert. */
  boardOf(idOrKey: string): BoardIssue | undefined;
  /** The children of an issue, in creation order, from their parentId. */
  children(parentId: string): LinkedIssue[];
  /** Ready issues that nothing unfinished blocks, in Linear's queue order. */
  ready(): Issue[];
  /** Ready issues whose description contains `text`, blocked or not, plus Needs input ones when asked. */
  readyContaining(text: string, needsInputText?: string): LinkedIssue[];
  /** Applies a write's returned fields; an older updatedAt never replaces a newer copy. */
  applyWrite(issue: BoardIssue): void;
  /** Applies a state move to the copy in the read. */
  applyState(idOrKey: string, state: WorkflowStateName): void;
  /** Adds a blocks relation after Linear accepts it. */
  applyBlocksRelation(blockerId: string, blockedId: string): void;
  /** Applies a description write to the copy in the read. */
  applyDescription(idOrKey: string, description: string): void;
  /** Adds a newly created sub-issue to the read. */
  add(issue: LinkedIssue): void;
  /** The number of issues the read holds. */
  size(): number;
}

/** Reads the tick's board rows: the one paged query every step shares. */
export type TickReadQuery = () => Promise<TickIssue[]>;

/**
 * Builds one tick read from the rows of the tick's board query. An issue is found by its id
 * or key. A child is any issue whose parentId is the parent; a Ready issue is one in Ready
 * that nothing unfinished blocks, ordered as `listReady` orders it.
 */
export function createTickRead(rows: readonly TickIssue[]): TickRead {
  const byId = new Map<string, TickIssue>();
  const byKey = new Map<string, TickIssue>();
  const order: TickIssue[] = [];
  for (const row of rows) index(row);

  function index(row: TickIssue): void {
    byId.set(row.issue.id, row);
    byKey.set(row.issue.key, row);
    order.push(row);
  }

  function find(idOrKey: string): TickIssue | undefined {
    return byId.get(idOrKey) ?? byKey.get(idOrKey);
  }

  function sortedChildren(parentId: string): TickIssue[] {
    return order
      .filter((row) => row.parentId === parentId)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  function readyRows(): TickIssue[] {
    return order
      .filter(
        (row) => row.issue.state.toLowerCase() === "ready" && row.issue.blockedBy.length === 0,
      )
      .sort((a, b) =>
        compareQueueOrder(
          { ...a.issue, createdAt: a.createdAt },
          { ...b.issue, createdAt: b.createdAt },
        ),
      );
  }

  function containing(text: string, needsInputText?: string): TickIssue[] {
    // Blocked issues stay in, as in the Linear query: a QA sub-issue is blocked by its parts
    // until they merge, and the dispatch checks a builder part's blockers itself (MET-433).
    const ready = order.filter(
      (row) => row.issue.state.toLowerCase() === "ready" && row.issue.description.includes(text),
    );
    const out =
      needsInputText === undefined
        ? ready
        : ready.concat(
            order.filter(
              (row) =>
                row.issue.state.toLowerCase() === "needs input" &&
                row.issue.description.includes(text) &&
                row.issue.description.includes(needsInputText),
            ),
          );
    return out.sort((a, b) =>
      compareByPriority(
        { ...a.issue, createdAt: a.createdAt },
        { ...b.issue, createdAt: b.createdAt },
      ),
    );
  }

  function applyBlocker(row: TickIssue, blocker: BlockerRef): void {
    const blockers = row.issue.blockers.filter(({ id }) => id !== blocker.id);
    blockers.push(blocker);
    const blockedBy = row.issue.blockedBy.filter((key) => key !== blocker.key);
    if (isLiveChild(blocker)) blockedBy.push(blocker.key);
    row.issue = { ...row.issue, blockers, blockedBy };
    row.board = { ...row.board, blockedBy };
  }

  return {
    boards: () => order.map((row) => row.board),
    has: (idOrKey) => find(idOrKey) !== undefined,
    get: (idOrKey) => find(idOrKey)?.issue,
    boardOf: (idOrKey) => find(idOrKey)?.board,
    children: (parentId) => sortedChildren(parentId).map((row) => row.issue),
    ready: () => readyRows().map((row) => row.issue),
    readyContaining: (text, needsInputText) =>
      containing(text, needsInputText).map((row) => row.issue),
    applyWrite(issue) {
      const row = byId.get(issue.id);
      if (row === undefined) return;
      if (Date.parse(issue.updatedAt) < Date.parse(row.updatedAt)) return;
      row.board = { ...row.board, ...issue };
      row.updatedAt = issue.updatedAt;
      row.issue = {
        ...row.issue,
        title: issue.title,
        state: issue.state,
        ...(issue.linearState === undefined ? {} : { linearState: issue.linearState }),
        priority: issue.priority,
        labels: issue.labels,
        ...(issue.sortOrder === undefined ? {} : { sortOrder: issue.sortOrder }),
        ...(issue.parentKey === undefined ? {} : { parentKey: issue.parentKey }),
      };
    },
    applyState(idOrKey, state) {
      const row = find(idOrKey);
      if (row === undefined) return;
      // The loop knows only the harnessd name; drop the stale raw Linear name until the
      // next poll reads it again (D-096).
      const issue = { ...row.issue, state };
      delete issue.linearState;
      const board = { ...row.board, state };
      delete board.linearState;
      row.issue = issue;
      row.board = board;
      row.updatedAt = new Date().toISOString();
      const blocker = { id: row.issue.id, key: row.issue.key, state };
      for (const dependent of order) {
        if (dependent.issue.blockers.some(({ id }) => id === blocker.id)) {
          applyBlocker(dependent, blocker);
        }
      }
    },
    applyBlocksRelation(blockerId, blockedId) {
      const blocker = byId.get(blockerId)?.issue;
      const blocked = byId.get(blockedId);
      if (blocker === undefined || blocked === undefined) return;
      const { id, key, state } = blocker;
      applyBlocker(blocked, { id, key, state });
    },
    applyDescription(idOrKey, description) {
      const row = find(idOrKey);
      if (row === undefined) return;
      row.issue = { ...row.issue, description };
      row.updatedAt = new Date().toISOString();
    },
    add(issue) {
      const existing = byId.get(issue.id);
      const parentId = issue.parentId ?? existing?.parentId;
      const row: TickIssue = {
        issue,
        board: {
          id: issue.id,
          key: issue.key,
          title: issue.title,
          state: issue.state,
          priority: issue.priority,
          labels: issue.labels,
          url: issue.url,
          blockedBy: issue.blockedBy,
          updatedAt: new Date().toISOString(),
          ...(issue.linearState === undefined ? {} : { linearState: issue.linearState }),
          ...(issue.sortOrder === undefined ? {} : { sortOrder: issue.sortOrder }),
          ...(issue.parentKey === undefined ? {} : { parentKey: issue.parentKey }),
        },
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...(parentId === undefined ? {} : { parentId }),
      };
      byId.set(issue.id, row);
      byKey.set(issue.key, row);
      if (existing === undefined) order.push(row);
      else order[order.indexOf(existing)] = row;
    },
    size: () => order.length,
  };
}

/**
 * Builds the tick read's rows from the board query's raw nodes. Kept here so the client's
 * `readTick` and a test use the same parsing.
 */
export function tickIssueOf(
  raw: RawIssue,
  board: BoardIssue,
  states?: LinearStateInverse,
): TickIssue {
  const issue = parseLinkedIssue(raw, states);
  return {
    issue,
    board,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt ?? raw.createdAt,
    ...(raw.parent?.id === undefined ? {} : { parentId: raw.parent.id }),
  };
}
