// The markdown TaskSource (D-088): one file per task in <repo>/.harnessd/tasks/<key>.md. Every
// change is written atomically and committed to refs/heads/harnessd/tasks under one mutex.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type BlockerRef,
  type BoardIssue,
  type Issue,
  isAreaLabel,
  type LinkedIssue,
  type Priority,
  type WorkflowStateName,
} from "@harnessd/shared";
import { compareQueueOrder, keyNumber, parseDoneWhen, parseSize } from "../linear/parse.ts";
import {
  type CommentAuthor,
  hasCommentsHeading,
  isTaskKey,
  parseTaskFile,
  serializeTaskFile,
  TASK_STATES,
  type TaskFile,
} from "./markdown-file.ts";
import type {
  CreateIssueInput,
  CreateSubIssueInput,
  IssueRecord,
  TaskSource,
  TaskSourceResolvers,
  UpdateIssueInput,
} from "./source.ts";
import { TaskSourceError } from "./source.ts";
import { createTaskGit, TASKS_DIR, TASKS_REF, type TaskGit } from "./task-git.ts";

const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const FINISHED = new Set(["Done", "Canceled"]);

/** A markdown source failure. The board writer answers a non-`not_found` one with 502. */
export class MarkdownSourceError extends TaskSourceError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "MarkdownSourceError";
  }
}

export interface MarkdownSourceOptions {
  repoDir: string;
  now?: () => Date;
  log?: (line: string) => void;
  /** For tests: a git that fails or records. */
  git?: TaskGit;
}

export class MarkdownTaskSource implements TaskSource, TaskSourceResolvers {
  readonly #dir: string;
  readonly #git: TaskGit;
  readonly #now: () => Date;
  readonly #log: (line: string) => void;
  readonly #warned = new Set<string>();
  #lock: Promise<unknown> = Promise.resolve();

  constructor(options: MarkdownSourceOptions) {
    this.#dir = join(options.repoDir, TASKS_DIR);
    this.#git = options.git ?? createTaskGit(options.repoDir);
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? (() => {});
  }

  // --- reading --------------------------------------------------------------------------

  async #readAll(): Promise<TaskFile[]> {
    let names: string[];
    try {
      names = await readdir(this.#dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new MarkdownSourceError("fs", `cannot read ${TASKS_DIR}: ${(e as Error).message}`);
    }
    const files: TaskFile[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith(".md")) continue;
      let text: string;
      try {
        text = await readFile(join(this.#dir, name), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new MarkdownSourceError(
          "fs",
          `cannot read ${TASKS_DIR}/${name}: ${(e as Error).message}`,
        );
      }
      try {
        const file = parseTaskFile(text);
        if (`${file.key}.md` !== name)
          throw new Error(`key ${file.key} does not match the file name`);
        files.push(file);
      } catch (e) {
        const mark = `${name}:${createHash("sha256").update(text).digest("hex")}`;
        if (!this.#warned.has(mark)) {
          this.#warned.add(mark);
          this.#log(`tasks: skipped ${TASKS_DIR}/${name}: ${(e as Error).message}`);
        }
      }
    }
    return files;
  }

  #find(files: TaskFile[], keyOrId: string): TaskFile {
    const key = keyOrId.trim().toUpperCase();
    const file = isTaskKey(key) ? files.find((f) => f.key === key) : undefined;
    if (!file) throw new MarkdownSourceError("not_found", `Task ${keyOrId} not found.`);
    return file;
  }

  #blockers(files: TaskFile[], key: string): TaskFile[] {
    return files.filter((f) => f.blocks.includes(key));
  }

  #issue(files: TaskFile[], f: TaskFile): Issue {
    const issue: Issue = {
      id: f.key,
      key: f.key,
      title: f.title,
      description: f.body,
      priority: f.priority,
      sortOrder: f.order,
      state: f.state,
      labels: [...(f.area === undefined ? [] : [f.area]), ...f.labels],
      size: f.size ?? parseSize(f.body),
      doneWhen: parseDoneWhen(f.body),
      url: `${TASKS_DIR}/${f.key}.md`,
      blockedBy: this.#blockers(files, f.key)
        .filter((b) => !FINISHED.has(b.state))
        .map((b) => b.key),
    };
    return issue;
  }

  #board(files: TaskFile[], f: TaskFile): BoardIssue {
    const issue = this.#issue(files, f);
    const card: BoardIssue = {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      state: issue.state,
      priority: issue.priority,
      labels: issue.labels,
      url: issue.url,
      blockedBy: issue.blockedBy,
      updatedAt: f.updated ?? f.created ?? new Date(0).toISOString(),
      sortOrder: f.order,
    };
    if (issue.size !== undefined) card.size = issue.size;
    if (f.parent !== undefined) card.parentKey = f.parent;
    return card;
  }

  #linked(files: TaskFile[], f: TaskFile): LinkedIssue {
    const linked: LinkedIssue = {
      ...this.#issue(files, f),
      blockers: this.#blockers(files, f.key).map(
        (b): BlockerRef => ({ id: b.key, key: b.key, state: b.state }),
      ),
    };
    if (f.parent !== undefined) {
      linked.parentId = f.parent;
      linked.parentKey = f.parent;
    }
    return linked;
  }

  /** Creation order: the created time, then the key number. */
  #byCreated = (a: TaskFile, b: TaskFile): number =>
    Date.parse(a.created ?? "") - Date.parse(b.created ?? "") ||
    keyNumber(a.key) - keyNumber(b.key);

  async listBoard(): Promise<BoardIssue[]> {
    const files = await this.#readAll();
    const cutoff = this.#now().getTime() - DONE_WINDOW_MS;
    const rank = (p: number) => (p === 0 ? 5 : p);
    return files
      .filter(
        (f) =>
          f.state !== "Canceled" &&
          (f.state !== "Done" || Date.parse(f.updated ?? f.created ?? "") >= cutoff),
      )
      .map((f) => this.#board(files, f))
      .sort((a, b) => rank(a.priority) - rank(b.priority) || keyNumber(a.key) - keyNumber(b.key));
  }

  async listBoardChildren(parentId: string): Promise<BoardIssue[]> {
    const files = await this.#readAll();
    const parent = this.#find(files, parentId);
    return files
      .filter((f) => f.parent === parent.key)
      .sort(this.#byCreated)
      .map((f) => this.#board(files, f));
  }

  async listReady(): Promise<Issue[]> {
    const files = await this.#readAll();
    return files
      .filter((f) => f.state === "Ready")
      .map((f) => ({ f, issue: this.#issue(files, f) }))
      .filter(({ issue }) => issue.blockedBy.length === 0)
      .sort((a, b) =>
        compareQueueOrder(
          { ...a.issue, createdAt: a.f.created ?? "" },
          { ...b.issue, createdAt: b.f.created ?? "" },
        ),
      )
      .map(({ issue }) => issue);
  }

  async listReadyContaining(text: string, needsInputText?: string): Promise<LinkedIssue[]> {
    const files = await this.#readAll();
    const rank = (p: number) => (p === 0 ? 5 : p);
    return files
      .filter(
        (f) =>
          f.body.includes(text) &&
          (f.state === "Ready" ||
            (needsInputText !== undefined &&
              f.state === "Needs input" &&
              f.body.includes(needsInputText))),
      )
      .sort((a, b) => rank(a.priority) - rank(b.priority) || this.#byCreated(a, b))
      .map((f) => this.#linked(files, f));
  }

  async listChildren(parentId: string): Promise<LinkedIssue[]> {
    const files = await this.#readAll();
    const parent = this.#find(files, parentId);
    return files
      .filter((f) => f.parent === parent.key)
      .sort(this.#byCreated)
      .map((f) => this.#linked(files, f));
  }

  async getIssue(keyOrId: string): Promise<Issue> {
    const files = await this.#readAll();
    return this.#issue(files, this.#find(files, keyOrId));
  }

  async readIssue(keyOrId: string): Promise<IssueRecord> {
    const files = await this.#readAll();
    const f = this.#find(files, keyOrId);
    return {
      issue: this.#issue(files, f),
      board: this.#board(files, f),
      team: null,
      project: null,
    };
  }

  // --- writing --------------------------------------------------------------------------

  /** Runs one write and its commit. Writes never overlap. */
  #write<T>(task: () => Promise<{ result: T; message: string }>): Promise<T> {
    const run = async (): Promise<T> => {
      try {
        await this.#git.ensureExcluded();
        await mkdir(this.#dir, { recursive: true });
        const { result, message } = await task();
        await this.#git.commit(message);
        return result;
      } catch (e) {
        if (e instanceof TaskSourceError) throw e;
        const code = (e as Error).name === "TaskGitError" ? "git" : "fs";
        throw new MarkdownSourceError(code, `task write failed: ${(e as Error).message}`);
      }
    };
    const next = this.#lock.then(run, run);
    this.#lock = next.catch(() => {});
    return next;
  }

  async #save(file: TaskFile): Promise<void> {
    const path = join(this.#dir, `${file.key}.md`);
    const temp = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(temp, serializeTaskFile(file));
      await rename(temp, path);
    } catch (e) {
      await rm(temp, { force: true });
      throw e;
    }
  }

  /** Writes a new file with the exclusive flag; a collision takes the next key. */
  async #create(files: TaskFile[], make: (key: string) => TaskFile): Promise<TaskFile> {
    let n = files.reduce((max, f) => Math.max(max, keyNumber(f.key)), 0) + 1;
    for (let tries = 0; tries < 50; tries += 1, n += 1) {
      const file = make(`T-${n}`);
      try {
        await writeFile(join(this.#dir, `${file.key}.md`), serializeTaskFile(file), { flag: "wx" });
        return file;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    throw new MarkdownSourceError("fs", "could not find a free task key");
  }

  #stamp(): string {
    return this.#now().toISOString();
  }

  #state(name: string): string {
    const state = TASK_STATES.find((s) => s.toLowerCase() === name.trim().toLowerCase());
    if (state === undefined)
      throw new MarkdownSourceError("invalid", `"${name}" is not a task state.`);
    return state;
  }

  #priority(value: number): Priority {
    if (![0, 1, 2, 3, 4].includes(value)) {
      throw new MarkdownSourceError("invalid", "priority must be 0 to 4.");
    }
    return value as Priority;
  }

  #description(text: string): string {
    if (hasCommentsHeading(text)) {
      throw new MarkdownSourceError(
        "invalid",
        'A description cannot hold a "## Comments" heading.',
      );
    }
    return text;
  }

  #title(text: string): string {
    const title = text.replace(/\s+/g, " ").trim();
    if (title === "") throw new MarkdownSourceError("invalid", "A task needs a title.");
    return title;
  }

  /** Splits a full label list into the one area label and the rest. */
  #splitLabels(names: string[]): { area?: string; labels: string[] } {
    const areas = names.filter(isAreaLabel);
    if (areas.length > 1) {
      throw new MarkdownSourceError(
        "invalid",
        `A task carries one area label, not ${areas.length}.`,
      );
    }
    const labels = names.filter((n) => !isAreaLabel(n));
    return areas[0] === undefined ? { labels } : { area: areas[0], labels };
  }

  #labelsOf(f: TaskFile): string[] {
    return [...(f.area === undefined ? [] : [f.area]), ...f.labels];
  }

  /** The next `order`: below every task, as a new card lands at the bottom of its list. */
  #nextOrder(files: TaskFile[]): number {
    return files.reduce((max, f) => Math.max(max, f.order), 0) + 1;
  }

  async createIssue(input: CreateIssueInput): Promise<BoardIssue> {
    const title = this.#title(input.title);
    const state = this.#state(input.state);
    const priority = input.priority === undefined ? 0 : this.#priority(input.priority);
    const body = this.#description(input.description ?? "");
    return this.#write(async () => {
      const files = await this.#readAll();
      const now = this.#stamp();
      const order = this.#nextOrder(files);
      const file = await this.#create(files, (key) => ({
        key,
        title,
        state,
        order,
        priority,
        blocks: [],
        labels: [],
        created: now,
        updated: now,
        body,
        comments: [],
      }));
      return { result: this.#board([...files, file], file), message: `tasks: ${file.key} created` };
    });
  }

  async updateIssue(id: string, input: UpdateIssueInput): Promise<BoardIssue> {
    const title = input.title === undefined ? undefined : this.#title(input.title);
    const description =
      input.description === undefined ? undefined : this.#description(input.description);
    const state = input.stateId === undefined ? undefined : this.#state(input.stateId);
    const priority = input.priority === undefined ? undefined : this.#priority(input.priority);
    const labels = input.labelIds === undefined ? undefined : this.#splitLabels(input.labelIds);
    return this.#write(async () => {
      const files = await this.#readAll();
      const file = this.#find(files, id);
      if (title !== undefined) file.title = title;
      if (description !== undefined) file.body = description.trim();
      if (state !== undefined) file.state = state;
      if (priority !== undefined) file.priority = priority;
      if (input.sortOrder !== undefined) file.order = input.sortOrder;
      if (labels !== undefined) {
        file.labels = labels.labels;
        if (labels.area === undefined) delete file.area;
        else file.area = labels.area;
      }
      file.updated = this.#stamp();
      await this.#save(file);
      return { result: this.#board(files, file), message: `tasks: ${file.key} updated` };
    });
  }

  async updateDescription(issueId: string, description: string): Promise<void> {
    await this.updateIssue(issueId, { description });
  }

  async moveTo(issueId: string, stateName: WorkflowStateName): Promise<void> {
    await this.updateIssue(issueId, { stateId: stateName });
  }

  /** Posts a comment. The author is `harnessd` unless a caller says `owner`. */
  async comment(
    issueId: string,
    body: string,
    author: CommentAuthor = "harnessd",
  ): Promise<string> {
    return this.#write(async () => {
      const file = this.#find(await this.#readAll(), issueId);
      const at = this.#stamp();
      file.comments.push({ at, author, body: body.trim() });
      file.updated = at;
      await this.#save(file);
      return {
        result: `${file.key}#${file.comments.length}`,
        message: `tasks: ${file.key} commented`,
      };
    });
  }

  async createSubIssue(parentId: string, input: CreateSubIssueInput): Promise<LinkedIssue> {
    const title = this.#title(input.title);
    const state = this.#state(input.state);
    const body = this.#description(input.description);
    return this.#write(async () => {
      const files = await this.#readAll();
      const parent = this.#find(files, parentId);
      const have = this.#labelsOf(parent);
      const wanted = input.labels ?? [];
      const missing = wanted.filter((n) => !have.includes(n));
      if (missing.length > 0) {
        throw new MarkdownSourceError(
          "invalid",
          `${parent.key} does not carry the label ${missing.join(", ")}.`,
        );
      }
      const now = this.#stamp();
      const order = this.#nextOrder(files);
      const file = await this.#create(files, (key) => ({
        key,
        title,
        state,
        order,
        priority: parent.priority,
        blocks: [],
        labels: [...parent.labels],
        ...(parent.area === undefined ? {} : { area: parent.area }),
        parent: parent.key,
        created: now,
        updated: now,
        body,
        comments: [],
      }));
      return {
        result: this.#linked([...files, file], file),
        message: `tasks: ${file.key} created under ${parent.key}`,
      };
    });
  }

  async createBlocksRelation(blockerId: string, blockedId: string): Promise<void> {
    await this.#write(async () => {
      const files = await this.#readAll();
      const blocker = this.#find(files, blockerId);
      const blocked = this.#find(files, blockedId);
      if (blocker.key === blocked.key) {
        throw new MarkdownSourceError("invalid", "A task cannot block itself.");
      }
      if (!blocker.blocks.includes(blocked.key)) {
        blocker.blocks.push(blocked.key);
        blocker.updated = this.#stamp();
        await this.#save(blocker);
      }
      return { result: undefined, message: `tasks: ${blocker.key} blocks ${blocked.key}` };
    });
  }

  async probe(): Promise<string> {
    try {
      await this.#git.ensureExcluded();
      const files = await this.#readAll();
      const tip = await this.#git.tip();
      return `${files.length} task${files.length === 1 ? "" : "s"}, ${tip === undefined ? "no commits yet" : TASKS_REF}`;
    } catch (e) {
      if (e instanceof TaskSourceError) throw e;
      throw new MarkdownSourceError("fs", `task folder check failed: ${(e as Error).message}`);
    }
  }

  // --- resolvers: a markdown task has no ids apart from names --------------------------

  async findProject(idOrName: string) {
    return { id: idOrName, name: idOrName };
  }

  async findMilestone(_projectId: string, name: string) {
    return { id: name, name };
  }

  async findState(_teamId: string, name: string): Promise<string | undefined> {
    return TASK_STATES.find((s) => s.toLowerCase() === name.trim().toLowerCase());
  }

  async labelIdsAfter(
    issueId: string,
    change: { add?: string; remove?: string },
  ): Promise<string[]> {
    const file = this.#find(await this.#readAll(), issueId);
    const names = this.#labelsOf(file).filter(
      (n) => n.toLowerCase() !== change.remove?.toLowerCase(),
    );
    if (
      change.add !== undefined &&
      !names.some((n) => n.toLowerCase() === change.add?.toLowerCase())
    ) {
      // Adding an area label replaces the old one: a task has exactly one.
      const next = isAreaLabel(change.add) ? names.filter((n) => !isAreaLabel(n)) : names;
      return [...next, change.add];
    }
    return names;
  }
}
