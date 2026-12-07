// The board's write path (MET-307, D-073): one serialized writer over the existing Linear
// client. It checks idempotency keys, maps Linear errors to the API codes, upserts the
// changed card into the board cache and publishes one `board` event. See docs/API.md.
import { createHash } from "node:crypto";
import type { BoardIssue, Issue, IssueDetail } from "@harnessd/shared";
import type { LoopSnapshot } from "../coordinator/loop.ts";
import type { ListReadyOptions } from "../linear/client.ts";
import { keyNumber } from "../linear/parse.ts";
import { MarkdownSourceError } from "../tasks/markdown.ts";
import { type TaskSource, TaskSourceError, type TaskSourceResolvers } from "../tasks/source.ts";
import { type BodySpec, parseBody } from "./body.ts";
import type { EventBus } from "./events.ts";
import { HttpError, type Route } from "./router.ts";
import { type BoardReader, buildBoard } from "./ui.ts";

/** A write idempotency key's lifetime and the most answers kept. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
export const IDEMPOTENCY_MAX_ENTRIES = 1_000;

/** An issue key as Linear writes it: a team prefix, a dash and a number. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CreateIssueBody {
  title: string;
  description?: string;
  milestone?: string;
  priority?: number;
  state?: string;
  idempotencyKey: string;
}

export interface MoveIssueBody {
  state: string;
  after?: string | null;
  idempotencyKey: string;
}

export interface CommentIssueBody {
  body: string;
  idempotencyKey: string;
}

/** A partial edit of an issue's own fields (MET-309); at least one field is required. */
export interface EditIssueBody {
  title?: string;
  description?: string;
  priority?: number;
  /** A label to add to the issue; a label it already has is a no-op (D-084). */
  addLabel?: string;
  /** A label to remove; a label it lacks is a no-op (D-084). */
  removeLabel?: string;
  idempotencyKey: string;
}

const CREATE_BODY: BodySpec = {
  title: { type: "string", required: true, min: 1, max: 255 },
  description: { type: "string", max: 65_535 },
  milestone: { type: "string", nonEmpty: true, max: 255 },
  priority: { type: "integer", min: 0, max: 4 },
  state: { type: "string", nonEmpty: true, max: 255 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

const MOVE_BODY: BodySpec = {
  state: { type: "string", required: true, nonEmpty: true, max: 255 },
  after: { type: "string", nullable: true, nonEmpty: true, max: 128 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

const COMMENT_BODY: BodySpec = {
  body: { type: "string", required: true, max: 65_535 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

const EDIT_BODY: BodySpec = {
  title: { type: "string", nonEmpty: true, max: 255 },
  description: { type: "string", max: 65_535 },
  priority: { type: "integer", min: 0, max: 4 },
  addLabel: { type: "string", nonEmpty: true, max: 255 },
  removeLabel: { type: "string", nonEmpty: true, max: 255 },
  idempotencyKey: { type: "string", required: true, min: 8, max: 128 },
};

export function parseCreateBody(body: unknown): CreateIssueBody {
  const value = parseBody(body, CREATE_BODY);
  const out: CreateIssueBody = {
    title: value.title as string,
    idempotencyKey: value.idempotencyKey as string,
  };
  if (value.description !== undefined) out.description = value.description as string;
  if (value.milestone !== undefined) out.milestone = value.milestone as string;
  if (value.priority !== undefined) out.priority = value.priority as number;
  if (value.state !== undefined) out.state = value.state as string;
  return out;
}

export function parseMoveBody(body: unknown): MoveIssueBody {
  const value = parseBody(body, MOVE_BODY);
  const out: MoveIssueBody = {
    state: value.state as string,
    idempotencyKey: value.idempotencyKey as string,
  };
  if ("after" in value) out.after = value.after as string | null;
  return out;
}

export function parseCommentBody(body: unknown): CommentIssueBody {
  const value = parseBody(body, COMMENT_BODY);
  return {
    body: value.body as string,
    idempotencyKey: value.idempotencyKey as string,
  };
}

export function parseEditBody(body: unknown): EditIssueBody {
  const value = parseBody(body, EDIT_BODY);
  const out: EditIssueBody = { idempotencyKey: value.idempotencyKey as string };
  if (value.title !== undefined) out.title = value.title as string;
  if (value.description !== undefined) out.description = value.description as string;
  if (value.priority !== undefined) out.priority = value.priority as number;
  if (value.addLabel !== undefined) out.addLabel = value.addLabel as string;
  if (value.removeLabel !== undefined) out.removeLabel = value.removeLabel as string;
  if (
    out.title === undefined &&
    out.description === undefined &&
    out.priority === undefined &&
    out.addLabel === undefined &&
    out.removeLabel === undefined
  ) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      edit: "Give a title, a description, a priority, addLabel or removeLabel.",
    });
  }
  return out;
}

/** The `:key` path parameter, or the route's 400 invalid_body. */
export function parseIssueKey(params: Record<string, string> | undefined): string {
  const key = params?.key;
  if (key === undefined || !ISSUE_KEY.test(key)) {
    throw new HttpError(400, "invalid_body", "the issue key is invalid", {
      key: "Use a Linear key such as MET-12.",
    });
  }
  return key;
}

export interface BoardWriterOptions {
  /** The running Linear client, or undefined in setup. */
  linear: () => TaskSource | undefined;
  /**
   * The Linear team and project scope of the running loop. Undefined in setup, and for a
   * source that has no Linear scope: it owns its own scope.
   */
  team: () => ListReadyOptions | undefined;
  /** The board cache every read and write shares. */
  board: BoardReader;
  /** The loop's own marks and the shipped PR records. */
  loop: () => LoopSnapshot;
  shipped: () => Record<string, string>;
  /** The one bus behind GET /api/events. */
  bus: EventBus;
  log: (line: string) => void;
  /** A write landed: the loop may schedule its next tick at once (D-094). */
  onWrite?: (key: string) => void;
  now?: () => Date;
  ttlMs?: number;
  maxEntries?: number;
}

export interface BoardWriter {
  create(input: CreateIssueBody): Promise<BoardIssue>;
  edit(key: string, input: EditIssueBody): Promise<BoardIssue>;
  move(key: string, input: MoveIssueBody): Promise<BoardIssue>;
  comment(key: string, input: CommentIssueBody): Promise<BoardIssue>;
  /**
   * The same comment write, with the Linear comment id in the answer: the question route
   * builds the answer's Linear-comment link from it (MET-315). Additive; the plain
   * `comment` keeps its pinned shape.
   */
  commentRef(
    key: string,
    input: CommentIssueBody,
  ): Promise<{ issue: BoardIssue; commentId: string }>;
  detail(key: string): Promise<IssueDetail>;
  /**
   * Reads one issue in this Project's membership scope, with the same 404/409 rules as the
   * issue routes, for a read route such as the PR diff view (MET-472, R1).
   */
  scopedIssue(key: string): Promise<Issue>;
}

interface SavedAnswer {
  hash: string;
  answer: BoardIssue;
  expiresAt: number;
}

/** The task source the writer needs: the interface and the name lookups of D-073. */
export type BoardSource = TaskSource & TaskSourceResolvers;

interface Context {
  linear: BoardSource;
  team: ListReadyOptions | undefined;
}

const has = (source: object, name: string): boolean =>
  typeof (source as Record<string, unknown>)[name] === "function";

/**
 * The source with the D-073 name lookups. A source without them has no ids apart from names,
 * so a name resolves to itself and an unknown label is an error.
 */
export function asBoardSource(source: TaskSource): BoardSource {
  if (
    has(source, "findProject") &&
    has(source, "findMilestone") &&
    has(source, "findState") &&
    has(source, "labelIdsAfter")
  ) {
    return source as BoardSource;
  }
  return Object.assign(Object.create(source) as TaskSource, {
    findProject: async (idOrName: string) => ({ id: idOrName, name: idOrName }),
    findMilestone: async (_projectId: string, name: string) => ({ id: name, name }),
    findState: async (_teamId: string, name: string) => name,
    labelIdsAfter: async (): Promise<string[]> => {
      throw new TaskSourceError("unsupported", "This task source has no labels to change.");
    },
  });
}

/** A deterministic hash of a write body, so field order does not matter. */
function bodyHash(input: object): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A Linear failure as the route answers it (MET-307). Never carries a secret. */
function sourceHttp(error: TaskSourceError): HttpError {
  if (error.code === "not_found") {
    return new HttpError(404, "not_found", error.message);
  }
  // The markdown source answers `task_source_error`; Linear keeps `linear_error` (D-088).
  if (error instanceof MarkdownSourceError) {
    return new HttpError(502, "task_source_error", error.message);
  }
  return new HttpError(502, "linear_error", error.message);
}

function invalidField(field: string, message: string): HttpError {
  return new HttpError(400, "invalid_body", "the request body is invalid", { [field]: message });
}

export function createBoardWriter(options: BoardWriterOptions): BoardWriter {
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS;
  const maxEntries = options.maxEntries ?? IDEMPOTENCY_MAX_ENTRIES;
  const saved = new Map<string, SavedAnswer>();
  let queue: Promise<unknown> = Promise.resolve();

  /** Writes run one at a time, in the order the routes received them. */
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function context(): Context {
    const source = options.linear();
    if (source === undefined) {
      throw new HttpError(
        409,
        "setup_incomplete",
        "The loop has not started. Finish setup in Settings.",
      );
    }
    return { linear: asBoardSource(source), team: options.team() };
  }

  function prune(at: number): void {
    for (const [key, entry] of saved) {
      if (entry.expiresAt <= at) saved.delete(key);
    }
    while (saved.size > maxEntries) {
      const oldest = saved.keys().next().value;
      if (oldest === undefined) break;
      saved.delete(oldest);
    }
  }

  function save(route: string, key: string, hash: string, answer: BoardIssue): void {
    const at = now().getTime();
    saved.set(`${route}:${key}`, { hash, answer, expiresAt: at + ttlMs });
    prune(at);
  }

  /** The saved answers of the comment writes that also carry the Linear comment id. */
  const savedRefs = new Map<string, SavedRef>();

  interface SavedRef {
    hash: string;
    answer: { issue: BoardIssue; commentId: string };
    expiresAt: number;
  }

  function saveRef(
    route: string,
    key: string,
    hash: string,
    answer: { issue: BoardIssue; commentId: string },
  ): void {
    const at = now().getTime();
    savedRefs.set(`${route}:${key}`, { hash, answer, expiresAt: at + ttlMs });
    prune(at);
  }

  /** A repeat returns the saved answer; a changed body is a 409 idempotency_conflict. */
  function repeatRef(
    route: string,
    key: string,
    hash: string,
  ): { issue: BoardIssue; commentId: string } | undefined {
    const entry = savedRefs.get(`${route}:${key}`);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now().getTime()) {
      savedRefs.delete(`${route}:${key}`);
      return undefined;
    }
    if (entry.hash !== hash) {
      throw new HttpError(
        409,
        "idempotency_conflict",
        "This idempotency key was already used with a different body.",
      );
    }
    return entry.answer;
  }

  /** A repeat returns the saved answer; a changed body is a 409 idempotency_conflict. */
  function repeat(route: string, key: string, hash: string): BoardIssue | undefined {
    const entry = saved.get(`${route}:${key}`);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now().getTime()) {
      saved.delete(`${route}:${key}`);
      return undefined;
    }
    if (entry.hash !== hash) {
      throw new HttpError(
        409,
        "idempotency_conflict",
        "This idempotency key was already used with a different body.",
      );
    }
    return entry.answer;
  }

  function inScope(
    record: {
      team: { id: string; key: string } | null;
      project: { id: string; name: string } | null;
    },
    team: ListReadyOptions | undefined,
  ): boolean {
    // No Linear scope: the source's own scope owns every issue it reads.
    if (team === undefined) return true;
    const teamOk = UUID.test(team.teamId)
      ? record.team?.id === team.teamId
      : record.team?.key.toLowerCase() === team.teamId.toLowerCase();
    if (!teamOk) return false;
    if (team.projectId !== undefined) return record.project?.id === team.projectId;
    if (team.projectName !== undefined) {
      return record.project?.name.toLowerCase() === team.projectName.toLowerCase();
    }
    return true;
  }

  async function readInScope(context: Context, key: string) {
    const record = await context.linear.readIssue(key);
    if (!inScope(record, context.team)) {
      throw new HttpError(404, "not_found", `Linear issue ${key} not found.`);
    }
    return record;
  }

  async function projectId(context: Context): Promise<string | undefined> {
    if (context.team?.projectId !== undefined) return context.team.projectId;
    if (context.team?.projectName === undefined) return undefined;
    const project = await context.linear.findProject(context.team.projectName);
    if (project === undefined) {
      throw new HttpError(
        404,
        "not_found",
        `Linear project "${context.team.projectName}" not found.`,
      );
    }
    return project.id;
  }

  /** The board's issues, reading once when no snapshot exists yet. */
  async function issues(): Promise<readonly BoardIssue[]> {
    const cached = options.board.cached?.();
    if (cached !== undefined) return cached.issues;
    return (await options.board.read()).issues;
  }

  /** The target column in manual order, the moved issue left out. */
  function column(list: readonly BoardIssue[], state: string, movedKey: string): BoardIssue[] {
    return list
      .filter((item) => item.key !== movedKey && item.state.toLowerCase() === state.toLowerCase())
      .slice()
      .sort(
        (a, b) =>
          (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY) ||
          keyNumber(a.key) - keyNumber(b.key),
      );
  }

  /**
   * Merges one write into the cache using Linear's timestamps (MET-307). A cached card that
   * is newer than the write wins, so a stale comment cannot undo a move; a comment that ties
   * keeps the cached state and order.
   */
  function publish(issue: BoardIssue, onEqual: "incoming" | "cached" = "incoming"): BoardIssue {
    const cached = options.board.cached?.()?.issues.find((item) => item.id === issue.id);
    const cachedTime =
      cached === undefined ? Number.NEGATIVE_INFINITY : Date.parse(cached.updatedAt);
    const issueTime = Date.parse(issue.updatedAt);
    const keepCached =
      cached !== undefined &&
      (cachedTime > issueTime || (onEqual === "cached" && cachedTime === issueTime));
    const chosen = keepCached ? (cached as BoardIssue) : issue;
    options.board.upsert(chosen);
    const snapshot = options.board.cached?.() ?? {
      fetchedAt: null,
      issues: buildBoard([chosen], options.loop()),
    };
    options.bus.publish({ type: "board", data: snapshot });
    return chosen;
  }

  async function writeCreate(context: Context, input: CreateIssueBody): Promise<BoardIssue> {
    const state = input.state ?? "Backlog";
    if ((await context.linear.findState(context.team?.teamId ?? "", state)) === undefined) {
      throw invalidField("state", `Linear has no workflow state "${state}".`);
    }
    const project = await projectId(context);
    let milestoneId: string | undefined;
    if (input.milestone !== undefined) {
      if (project === undefined) {
        throw invalidField("milestone", "A milestone needs a project.");
      }
      const milestone = await context.linear.findMilestone(project, input.milestone);
      if (milestone === undefined) {
        throw invalidField("milestone", `Linear has no milestone "${input.milestone}".`);
      }
      milestoneId = milestone.id;
    }
    const issue = await context.linear.createIssue({
      ...(context.team === undefined ? {} : { teamId: context.team.teamId }),
      ...(project === undefined ? {} : { projectId: project }),
      title: input.title,
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(milestoneId === undefined ? {} : { milestoneId }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      state,
    });
    options.log(`board: created ${issue.key} (${oneLine(issue.title)})`);
    return publish(issue);
  }

  async function writeEdit(
    context: Context,
    key: string,
    input: EditIssueBody,
  ): Promise<BoardIssue> {
    const record = await readInScope(context, key);
    if (options.loop().runs.some((run) => run.issueKey === key)) {
      throw new HttpError(409, "busy", `${key} is running. Pause or wait for the run to end.`);
    }
    const labelIds =
      input.addLabel === undefined && input.removeLabel === undefined
        ? undefined
        : await context.linear.labelIdsAfter(record.issue.id, {
            ...(input.addLabel === undefined ? {} : { add: input.addLabel }),
            ...(input.removeLabel === undefined ? {} : { remove: input.removeLabel }),
          });
    const issue = await context.linear.updateIssue(record.issue.id, {
      ...(labelIds === undefined ? {} : { labelIds }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
    });
    options.log(`board: edited ${key}`);
    return publish(issue);
  }

  async function writeMove(
    context: Context,
    key: string,
    input: MoveIssueBody,
  ): Promise<BoardIssue> {
    // Resolve every mutation input first, so the live-run check is the last thing before
    // the Linear mutation (MET-307 R1).
    const record = await readInScope(context, key);
    const stateId = await context.linear.findState(context.team?.teamId ?? "", input.state);
    if (stateId === undefined) {
      throw invalidField("state", `Linear has no workflow state "${input.state}".`);
    }

    let sortOrder: number | undefined;
    let afterText = "";
    if (input.after !== undefined) {
      const list = await issues();
      const target = column(list, input.state, key);
      if (input.after === null) {
        sortOrder = target.length === 0 ? 0 : (target[0]?.sortOrder ?? 1) - 1;
        afterText = " at top";
      } else {
        if (input.after === key) {
          throw invalidField("after", "An issue cannot be placed after itself.");
        }
        const afterIssue = target.find((item) => item.key === input.after);
        if (afterIssue === undefined) {
          throw invalidField("after", `${input.after} is not in ${input.state}.`);
        }
        const at = target.indexOf(afterIssue);
        const next = target[at + 1];
        const afterOrder = afterIssue.sortOrder ?? 0;
        sortOrder =
          next?.sortOrder === undefined ? afterOrder + 1 : (afterOrder + next.sortOrder) / 2;
        afterText = ` after ${input.after}`;
      }
    }

    if (options.loop().runs.some((run) => run.issueKey === key)) {
      throw new HttpError(409, "busy", `${key} is running. Pause or wait for the run to end.`);
    }
    const issue = await context.linear.updateIssue(record.issue.id, {
      stateId,
      ...(sortOrder === undefined ? {} : { sortOrder }),
    });
    options.log(`board: moved ${key} to ${input.state}${afterText}`);
    return publish(issue);
  }

  async function writeComment(
    context: Context,
    key: string,
    input: CommentIssueBody,
  ): Promise<{ issue: BoardIssue; commentId: string }> {
    const record = await readInScope(context, key);
    const commentId = await context.linear.comment(record.issue.id, input.body, "owner");
    options.log(`board: commented ${key} (${oneLine(input.body).slice(0, 40)})`);
    return { issue: publish(record.board, "cached"), commentId };
  }

  return {
    create(input) {
      const hash = bodyHash(input);
      return enqueue(async () => {
        const context = contextOrSetup();
        const previous = repeat("create", input.idempotencyKey, hash);
        if (previous !== undefined) return previous;
        const answer = await writeCreate(context, input);
        save("create", input.idempotencyKey, hash, answer);
        options.onWrite?.(answer.key);
        return answer;
      });
    },

    edit(key, input) {
      const hash = bodyHash(input);
      const route = `edit:${key}`;
      return enqueue(async () => {
        const context = contextOrSetup();
        const previous = repeat(route, input.idempotencyKey, hash);
        if (previous !== undefined) return previous;
        const answer = await writeEdit(context, key, input);
        save(route, input.idempotencyKey, hash, answer);
        options.onWrite?.(key);
        return answer;
      });
    },

    move(key, input) {
      const hash = bodyHash(input);
      const route = `move:${key}`;
      return enqueue(async () => {
        const context = contextOrSetup();
        const previous = repeat(route, input.idempotencyKey, hash);
        if (previous !== undefined) return previous;
        const answer = await writeMove(context, key, input);
        save(route, input.idempotencyKey, hash, answer);
        options.onWrite?.(key);
        return answer;
      });
    },

    comment(key, input) {
      const hash = bodyHash(input);
      const route = `comment:${key}`;
      return enqueue(async () => {
        const context = contextOrSetup();
        const previous = repeat(route, input.idempotencyKey, hash);
        if (previous !== undefined) return previous;
        const answer = await writeComment(context, key, input);
        save(route, input.idempotencyKey, hash, answer.issue);
        options.onWrite?.(key);
        return answer.issue;
      });
    },

    commentRef(key, input) {
      const hash = bodyHash(input);
      const route = `comment:${key}`;
      return enqueue(async () => {
        const context = contextOrSetup();
        const previous = repeatRef(route, input.idempotencyKey, hash);
        if (previous !== undefined) return previous;
        const answer = await writeComment(context, key, input);
        saveRef(route, input.idempotencyKey, hash, answer);
        options.onWrite?.(key);
        return answer;
      });
    },

    async scopedIssue(key) {
      const context = contextOrSetup();
      return (await readInScope(context, key)).issue;
    },

    async detail(key) {
      const context = contextOrSetup();
      const record = await readInScope(context, key);
      const parts = await context.linear.listBoardChildren(record.issue.id);
      const own = options.shipped()[record.issue.id];
      const partPrs = parts
        .map((part) => options.shipped()[part.id])
        .filter((pr): pr is string => pr !== undefined);
      const pr = own ?? (partPrs.length === 0 ? undefined : partPrs.join(", "));
      // The same decoration as the board, so `ctl show` matches `ctl board` (MET-440, D-073).
      const [issue = record.board] = buildBoard([record.board], options.loop());
      return {
        issue,
        description: record.issue.description,
        doneWhen: record.issue.doneWhen,
        parts,
        ...(pr === undefined ? {} : { pr }),
      };
    },
  };

  /** The setup answer for a write. Kept inside the task so the queue stays clean. */
  function contextOrSetup(): Context {
    try {
      return context();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        "linear_error",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

/** Wraps a write so a task-source failure becomes 404 or 502. */
export async function withLinearErrors<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof TaskSourceError) throw sourceHttp(error);
    throw error;
  }
}

/** The issue write and detail routes (MET-307). */
export function issueRoutes(writer: BoardWriter): Route[] {
  return [
    {
      method: "POST",
      path: "/api/issues",
      handler: ({ body }) => withLinearErrors(async () => writer.create(parseCreateBody(body))),
    },
    {
      method: "POST",
      path: "/api/issues/:key/edit",
      handler: ({ body, params }) =>
        withLinearErrors(async () => writer.edit(parseIssueKey(params), parseEditBody(body))),
    },
    {
      method: "POST",
      path: "/api/issues/:key/move",
      handler: ({ body, params }) =>
        withLinearErrors(async () => writer.move(parseIssueKey(params), parseMoveBody(body))),
    },
    {
      method: "POST",
      path: "/api/issues/:key/comment",
      handler: ({ body, params }) =>
        withLinearErrors(async () => writer.comment(parseIssueKey(params), parseCommentBody(body))),
    },
    {
      method: "GET",
      path: "/api/issues/:key",
      handler: ({ params }) => withLinearErrors(async () => writer.detail(parseIssueKey(params))),
    },
  ];
}
