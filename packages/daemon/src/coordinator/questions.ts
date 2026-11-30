// The Needs input question feed (MET-315, D-074, D-073): the loop appends a `question`
// item when a D-011 escalation moves its issues to Needs input, and the answer route
// appends an `answer` item after its three board writes. Both publish one durable event,
// so the thread replays them after a reconnect. An answer makes the same three writes a
// Linear reply makes today — one comment on the parent, the answer appended to the
// parent's description under `### Owner answers`, and every moved issue back to Ready —
// and only then lands in the thread. See docs/COORDINATOR.md "Questions".
import { createHash } from "node:crypto";
import type {
  CoordinatorAnswerItem,
  CoordinatorAnswerProgressItem,
  CoordinatorQuestionItem,
  EscalationTrigger,
  QuestionSource,
} from "@harnessd/shared";
import type { BoardWriter, CommentIssueBody } from "../server/board-writer.ts";
import type { EventBus } from "../server/events.ts";
import { HttpError } from "../server/router.ts";
import type { ThreadStore } from "./chat-store.ts";

/** How long a route-level answer idempotency answer is kept, as the board writer does. */
export const ANSWER_TTL_MS = 24 * 60 * 60 * 1_000;
export const ANSWER_MAX_ENTRIES = 1_000;

/** What one escalation carries into its question card (MET-315). */
export interface EscalationQuestionInput {
  source: QuestionSource;
  trigger: EscalationTrigger;
  question: string;
  /** The choices the card shows as buttons, when the escalation carries any. */
  options?: string[];
  /** The choice the coordinator would pick, when the escalation names one. */
  recommendation?: string;
  /** The issue ids the escalation moved to Needs input. */
  movedIssueIds: string[];
}

export interface QuestionFeed {
  /**
   * Appends the question item after the escalation's writes and publishes the durable
   * `coordinator.question` event. A failed append throws; the escalation itself stands.
   */
  record(
    question: { issueKey: string; issueId: string } & EscalationQuestionInput,
  ): Promise<CoordinatorQuestionItem>;
  /**
   * Appends an answer item and publishes the durable `coordinator.answer` event. Used by
   * the answer route after its writes and by the loop's resolved-outside sweep.
   */
  appendAnswer(input: {
    questionId: string;
    answer: string;
    option?: string;
    commentUrl?: string;
    resolvedOutside?: boolean;
  }): Promise<CoordinatorAnswerItem>;
  saveAnswerProgress(
    input: Omit<CoordinatorAnswerProgressItem, "seq" | "v" | "id" | "at" | "type">,
  ): Promise<void>;
  answerProgress(questionId: string): CoordinatorAnswerProgressItem | undefined;
  /** The open questions: question items with no answer item yet, oldest first. */
  openQuestions(): CoordinatorQuestionItem[];
  /** The question with this id, when the thread holds one. */
  question(questionId: string): CoordinatorQuestionItem | undefined;
  /** The answer of a question, when one exists. */
  answerOf(questionId: string): CoordinatorAnswerItem | undefined;
  /**
   * Marks one question as being answered in this process (review R1). The sweep leaves
   * it alone while the claim holds: during an attempt, and after a partial failure left
   * recorded progress, so the card is never closed as resolved outside under writes the
   * attempt itself made and the same-key retry still owes.
   */
  beginAnswer(questionId: string): void;
  /** Releases the claim `beginAnswer` took, once the answer landed or nothing was written. */
  endAnswer(questionId: string): void;
  /** True while a claim is held for the question. */
  isAnswerInFlight(questionId: string): boolean;
}

export interface QuestionFeedOptions {
  /** The repo's coordinator thread store, shared with the chat. */
  thread: ThreadStore;
  bus: EventBus;
  log: (line: string) => void;
  /** Called after each append, so the app republishes the coordinator's live state. */
  onChange?: () => void;
}

export function createQuestionFeed(options: QuestionFeedOptions): QuestionFeed {
  const { bus, log } = options;
  /** Questions with an active or partially completed answer attempt. */
  const inFlight = new Set<string>();

  async function ready(): Promise<ThreadStore> {
    await options.thread.load();
    return options.thread;
  }

  function publishQuestion(item: CoordinatorQuestionItem): void {
    bus.publish({ type: "coordinator.question", data: item });
    options.onChange?.();
  }

  function publishAnswer(item: CoordinatorAnswerItem): void {
    bus.publish({ type: "coordinator.answer", data: item });
    options.onChange?.();
  }

  return {
    async record(question) {
      const thread = await ready();
      const item = (await thread.append({
        type: "question",
        issueKey: question.issueKey,
        issueId: question.issueId,
        trigger: question.trigger,
        question: question.question,
        ...(question.options === undefined ? {} : { options: [...question.options] }),
        ...(question.recommendation === undefined
          ? {}
          : { recommendation: question.recommendation }),
        source: question.source,
        movedIssueIds: [...question.movedIssueIds],
      })) as CoordinatorQuestionItem;
      log(
        `coordinator chat: question ${item.id} for ${item.issueKey} (${item.source}, ` +
          `${item.trigger})`,
      );
      publishQuestion(item);
      return item;
    },

    async appendAnswer(input) {
      const thread = await ready();
      const item = (await thread.append({
        type: "answer",
        questionId: input.questionId,
        answer: input.answer,
        ...(input.option === undefined ? {} : { option: input.option }),
        ...(input.commentUrl === undefined ? {} : { commentUrl: input.commentUrl }),
        ...(input.resolvedOutside === undefined ? {} : { resolvedOutside: input.resolvedOutside }),
      })) as CoordinatorAnswerItem;
      publishAnswer(item);
      return item;
    },

    async saveAnswerProgress(input) {
      const thread = await ready();
      const item = (await thread.append({
        type: "answer_progress",
        ...input,
      })) as CoordinatorAnswerProgressItem;
      bus.publish({ type: "coordinator.answer_progress", data: item });
    },

    answerProgress(questionId) {
      return options.thread.items.findLast(
        (item): item is CoordinatorAnswerProgressItem =>
          item.type === "answer_progress" && item.questionId === questionId,
      );
    },

    openQuestions() {
      const answered = new Set<string>();
      const questions: CoordinatorQuestionItem[] = [];
      for (const item of options.thread.items) {
        if (item.type === "answer") answered.add(item.questionId);
        else if (item.type === "question") questions.push(item);
      }
      return questions.filter((question) => !answered.has(question.id));
    },

    question(questionId) {
      const found = options.thread.items.find(
        (item) => item.type === "question" && item.id === questionId,
      );
      return found && found.type === "question" ? found : undefined;
    },

    answerOf(questionId) {
      const found = options.thread.items.find(
        (item) => item.type === "answer" && item.questionId === questionId,
      );
      return found && found.type === "answer" ? found : undefined;
    },

    beginAnswer(questionId) {
      inFlight.add(questionId);
    },

    endAnswer(questionId) {
      inFlight.delete(questionId);
    },

    isAnswerInFlight(questionId) {
      return inFlight.has(questionId);
    },
  };
}

/** A deterministic hash of an answer body, as the board writer hashes its own (D-073). */
function bodyHash(input: Record<string, string | undefined>): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export interface QuestionAnswererOptions {
  feed: QuestionFeed;
  /** The board writer: every write goes through it (D-073). */
  writer: BoardWriter;
  /** The running Linear client, or undefined in setup: resolves moved ids to keys. */
  linear: () =>
    | { getIssue(issueId: string): Promise<{ key: string; state: string; url?: string }> }
    | undefined;
  /** False in setup: the answer is 409 setup_incomplete. */
  ready: () => boolean;
  log: (line: string) => void;
  now?: () => Date;
  ttlMs?: number;
  maxEntries?: number;
}

export interface AnswerInput {
  answer?: string;
  option?: string;
  idempotencyKey: string;
}

interface SavedAnswer {
  hash: string;
  answer: CoordinatorAnswerItem;
  expiresAt: number;
}

/**
 * What one answer attempt already wrote (review R2): the exact description body it
 * computed, whether that write landed, and which moved issues are already back in
 * Ready. A same-key retry continues from here, so it sends the BoardWriter the same
 * bodies it already saw and never writes anything twice. In memory, like the
 * idempotency map: a restart forgets it and the Linear path takes over.
 */
interface AnswerProgress {
  /** The description body computed from the pre-edit description, before it was sent. */
  description?: string;
  descriptionWritten: boolean;
  /** Issue ids the attempt already moved back to Ready. */
  moved: Set<string>;
}

/** The state a question's parent must sit in for the chat answer to be allowed. */
const NEEDS_INPUT = "needs input";

/** `Owner answer to <question>: <answer>`, the one comment on the parent. */
export function commentBody(question: string, answer: string): string {
  return `**Owner answer to** ${question}: ${answer}\n`;
}

/** An ATX heading line outside a fenced code block: 1-6 hashes, at most three spaces in. */
const HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** The `### Owner answers` heading, exactly as this flow writes it (D-063). */
const OWNER_ANSWERS_LINE = /^ {0,3}###[ \t]+Owner answers(?:[ \t]+#+)?[ \t]*$/;
/** A fenced code block's opening or closing run: three or more backticks or tildes. */
const FENCE_RUN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The fence a line opens, when it opens one (PR review R1): three or more backticks or
 * tildes, at most three spaces in. A backtick fence's info string cannot hold a backtick,
 * so a stray fence in prose stays prose.
 */
function openedFence(body: string): { char: string; length: number } | undefined {
  const run = FENCE_RUN.exec(body);
  const marks = run?.[1];
  if (run === null || marks === undefined) return undefined;
  // A backtick fence's info string cannot hold a backtick, or the line is plain content.
  if (marks.charAt(0) === "`" && body.slice(run[0].length).includes("`")) return undefined;
  return { char: marks.charAt(0), length: marks.length };
}

/**
 * Whether a line closes an open fence (PR review R1): the same character as the opening
 * run, at least as long, and nothing after it but whitespace — so a `# Setup` comment or a
 * nested example inside the block cannot end it.
 */
function closesFence(body: string, open: { char: string; length: number }): boolean {
  const run = FENCE_RUN.exec(body);
  const marks = run?.[1];
  if (run === null || marks === undefined) return false;
  if (marks.charAt(0) !== open.char || marks.length < open.length) return false;
  return /^[ \t]*$/.test(body.slice(run[0].length));
}

/**
 * Where the `### Owner answers` section runs (PR review R1): from its heading line to the
 * next heading line, both outside fenced code blocks — a `# Setup` comment in a shell
 * example is content, not a boundary, so the answer lands after the closing fence, never
 * inside it. `sectionEnd` is null when no heading follows; undefined when no heading sits
 * outside a fence, so the answer starts a fresh section instead of landing in an example.
 */
function ownerAnswersSection(
  base: string,
): { headingEnd: number; sectionEnd: number | null } | undefined {
  let inFence: { char: string; length: number } | undefined;
  let headingEnd: number | undefined;
  let lineStart = 0;
  while (lineStart < base.length) {
    const lineEnd = base.indexOf("\n", lineStart);
    const stop = lineEnd === -1 ? base.length : lineEnd;
    const raw = base.slice(lineStart, stop);
    const body = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (inFence === undefined) {
      const fence = openedFence(body);
      if (fence !== undefined) {
        inFence = fence;
      } else if (headingEnd === undefined) {
        const owner = OWNER_ANSWERS_LINE.exec(body);
        if (owner !== null) headingEnd = lineStart + owner[0].length;
      } else if (HEADING_LINE.test(body)) {
        return { headingEnd, sectionEnd: lineStart };
      }
    } else if (closesFence(body, inFence)) {
      inFence = undefined;
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }
  return headingEnd === undefined ? undefined : { headingEnd, sectionEnd: null };
}

/** The parent description with the answer appended under its own section (D-063). */
export function withOwnerAnswer(description: string, question: string, answer: string): string {
  const line = `- ${question} → ${answer}`;
  const heading = "### Owner answers";
  const base = description.trimEnd();
  const section = ownerAnswersSection(base);
  if (section === undefined) {
    return `${base === "" ? "" : `${base}\n\n`}${heading}\n\n${line}\n`;
  }
  if (section.sectionEnd === null) {
    return `${base}\n${line}\n`;
  }
  const before = description.slice(0, section.sectionEnd).trimEnd();
  const newline = base.startsWith("\r\n", section.headingEnd) ? "\r\n" : "\n";
  return `${before}${newline}${line}${description.slice(before.length)}`;
}

export function createQuestionAnswerer(options: QuestionAnswererOptions) {
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? ANSWER_TTL_MS;
  const maxEntries = options.maxEntries ?? ANSWER_MAX_ENTRIES;
  /** In memory only: a restart forgets it, and a retry with the same key re-runs (MET-315). */
  const saved = new Map<string, SavedAnswer>();
  /**
   * The stage progress of each in-flight or failed answer attempt, by question and key
   * (review R2). In memory only, like the idempotency answers beside it.
   */
  const progressOf = new Map<string, AnswerProgress>();
  const active = new Map<string, Promise<CoordinatorAnswerItem>>();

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

  async function answer(questionId: string, input: AnswerInput): Promise<CoordinatorAnswerItem> {
    if (!options.ready()) {
      throw new HttpError(
        409,
        "setup_incomplete",
        "The loop has not started. Finish setup in Settings.",
      );
    }
    const feed = options.feed;
    const question = feed.question(questionId);
    if (question === undefined) {
      throw new HttpError(404, "not_found", `No question ${questionId} in the chat.`);
    }
    const bodyHashValue = bodyHash({ answer: input.answer, option: input.option });
    const cacheKey = `${questionId}:${input.idempotencyKey}`;
    const cached = saved.get(cacheKey);
    if (cached !== undefined) {
      if (cached.expiresAt <= now().getTime()) saved.delete(cacheKey);
      else if (cached.hash !== bodyHashValue) {
        throw new HttpError(
          409,
          "idempotency_conflict",
          "This idempotency key was already used with a different answer.",
        );
      } else return cached.answer;
    }
    if (feed.answerOf(questionId) !== undefined) {
      throw new HttpError(409, "already_answered", "That question already has an answer.");
    }
    const checkpoint = feed.answerProgress(questionId);
    const attempt =
      checkpoint === undefined
        ? input
        : {
            ...(checkpoint.option === undefined
              ? { answer: checkpoint.answer }
              : { option: checkpoint.option }),
            idempotencyKey: checkpoint.idempotencyKey,
          };
    const text = attempt.option ?? attempt.answer ?? "";
    if (text.trim() === "") {
      throw new HttpError(400, "invalid_body", "the request body is invalid", {
        answer: "Give an option or a free-text answer.",
      });
    }
    if (attempt.option !== undefined && attempt.answer !== undefined) {
      throw new HttpError(400, "invalid_body", "the request body is invalid", {
        option: "Give an option or a free-text answer, not both.",
      });
    }
    if (
      attempt.option !== undefined &&
      question.options !== undefined &&
      !question.options.includes(attempt.option)
    ) {
      throw new HttpError(400, "invalid_body", "the request body is invalid", {
        option: "Not one of this question's options.",
      });
    }
    // The writes are resumable by stage (review R2): progress recorded after each
    // success lets a same-key retry continue where the failure stopped it, so the
    // BoardWriter sees the same bodies it already saw and nothing lands twice. The
    // claim keeps the loop's sweep from closing the card while our own writes hold it.
    const progressKey = `${questionId}:${attempt.idempotencyKey}`;
    let progress = progressOf.get(progressKey);
    if (checkpoint !== undefined) {
      progress = {
        descriptionWritten: true,
        moved: new Set(checkpoint.movedIssueIds),
      };
    }
    // A first attempt requires the parent in Needs input; a retry continues from the
    // recorded progress, whose own writes may already have moved it back to Ready.
    feed.beginAnswer(questionId);
    let commentUrl = checkpoint?.commentUrl;
    try {
      if (progress === undefined) {
        const parent = await options.writer.detail(question.issueKey);
        if (parent.issue.state.toLowerCase() !== NEEDS_INPUT) {
          throw new HttpError(409, "resolved", `${question.issueKey} is no longer in Needs input.`);
        }
      }
      // (1) A retry before the checkpoint uses BoardWriter's comment idempotency.
      if (commentUrl === undefined) {
        const comment: CommentIssueBody = {
          body: commentBody(question.question, text),
          idempotencyKey: `${attempt.idempotencyKey}:comment`,
        };
        const { issue, commentId } = await options.writer.commentRef(question.issueKey, comment);
        commentUrl = `${issue.url}#comment-${commentId}`;
      }
      if (progress === undefined) {
        progress = { descriptionWritten: false, moved: new Set() };
        progressOf.set(progressKey, progress);
      }

      // (2) Keep the exact description body for retries before the edit succeeds.
      if (!progress.descriptionWritten) {
        if (progress.description === undefined) {
          const current = await options.writer.detail(question.issueKey);
          progress.description = withOwnerAnswer(
            current.description ?? "",
            question.question,
            text,
          );
        }
        await options.writer.edit(question.issueKey, {
          description: progress.description,
          idempotencyKey: `${attempt.idempotencyKey}:description`,
        });
        progress.descriptionWritten = true;
      }

      // (3) Every issue the escalation moved to Needs input goes back to Ready — only
      // the ones this attempt has not moved yet.
      const linear = options.linear();
      if (linear === undefined) {
        throw new HttpError(
          409,
          "setup_incomplete",
          "The loop has not started. Finish setup in Settings.",
        );
      }
      for (const movedId of question.movedIssueIds) {
        if (progress.moved.has(movedId)) continue;
        const moved = await linear.getIssue(movedId);
        await options.writer.move(moved.key, {
          state: "Ready",
          idempotencyKey: `${attempt.idempotencyKey}:move:${movedId}`,
        });
        progress.moved.add(movedId);
        options.log(`coordinator chat: ${moved.key} back to Ready (question answered)`);
      }

      const item = await feed.appendAnswer({
        questionId,
        answer: text,
        ...(attempt.option === undefined ? {} : { option: attempt.option }),
        commentUrl,
      });
      const expiresAt = now().getTime() + ttlMs;
      saved.set(cacheKey, { hash: bodyHashValue, answer: item, expiresAt });
      if (progressKey !== cacheKey) {
        saved.set(progressKey, {
          hash: bodyHash({ answer: attempt.answer, option: attempt.option }),
          answer: item,
          expiresAt,
        });
      }
      prune(now().getTime());
      progressOf.delete(progressKey);
      return item;
    } catch (error) {
      if (progress?.descriptionWritten && commentUrl !== undefined) {
        await feed.saveAnswerProgress({
          questionId,
          answer: text,
          ...(attempt.option === undefined ? {} : { option: attempt.option }),
          commentUrl,
          idempotencyKey: attempt.idempotencyKey,
          movedIssueIds: [...progress.moved],
        });
        progressOf.delete(progressKey);
      }
      throw error;
    } finally {
      // A durable checkpoint protects a partial answer between attempts.
      if (!progressOf.has(progressKey)) feed.endAnswer(questionId);
    }
  }

  return {
    async answer(questionId: string, input: AnswerInput): Promise<CoordinatorAnswerItem> {
      // A second tab can retry while a move is still in flight. Read the checkpoint
      // again once the first request has finished.
      const prior = active.get(questionId);
      const task =
        prior === undefined
          ? answer(questionId, input)
          : prior.then(
              () => answer(questionId, input),
              () => answer(questionId, input),
            );
      active.set(questionId, task);
      try {
        return await task;
      } finally {
        if (active.get(questionId) === task) active.delete(questionId);
      }
    },
  };
}

/** The Linear-side path (MET-315): the loop's per-tick resolved-outside sweep. */
export interface SweepOptions {
  feed: QuestionFeed;
  /** The one Linear read the sweep makes per open question: the issue's state. */
  linear: { getIssue(issueId: string): Promise<{ key: string; state: string; url?: string }> };
  log: (line: string) => void;
}

/**
 * Appends a `resolvedOutside` answer for every open question whose parent has left Needs
 * input with no chat answer, so the card closes and the Linear path keeps working. A
 * question this process is answering stays open — while an attempt runs and after a
 * partial failure left recorded progress — because its own writes may have moved the
 * issue already, and closing the card then would strand the retry (review R1). One read
 * per open question, through the loop's `safely` at the call site.
 */
export async function sweepResolvedOutside(options: SweepOptions): Promise<void> {
  for (const question of options.feed.openQuestions()) {
    const answerStarted = () =>
      options.feed.isAnswerInFlight(question.id) ||
      options.feed.answerProgress(question.id) !== undefined ||
      options.feed.answerOf(question.id) !== undefined;
    if (answerStarted()) continue;
    const issue = await options.linear.getIssue(question.issueId);
    if (issue.state.toLowerCase() === NEEDS_INPUT || answerStarted()) continue;
    await options.feed.appendAnswer({
      questionId: question.id,
      answer: "",
      resolvedOutside: true,
    });
    options.log(`coordinator chat: ${question.issueKey} moved outside the chat; question closed`);
  }
}
