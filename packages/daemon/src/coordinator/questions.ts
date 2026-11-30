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
  /** The open questions: question items with no answer item yet, oldest first. */
  openQuestions(): CoordinatorQuestionItem[];
  /** The question with this id, when the thread holds one. */
  question(questionId: string): CoordinatorQuestionItem | undefined;
  /** The answer of a question, when one exists. */
  answerOf(questionId: string): CoordinatorAnswerItem | undefined;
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

/** The state a question's parent must sit in for the chat answer to be allowed. */
const NEEDS_INPUT = "needs input";

/** `Owner answer to <question>: <answer>`, the one comment on the parent. */
export function commentBody(question: string, answer: string): string {
  return `**Owner answer to** ${question}: ${answer}\n`;
}

/** The parent description with the answer appended under its own section (D-063). */
export function withOwnerAnswer(description: string, question: string, answer: string): string {
  const line = `- ${question} → ${answer}`;
  const heading = "### Owner answers";
  const base = description.trimEnd();
  if (base.includes(heading)) {
    return `${base}\n${line}\n`;
  }
  return `${base === "" ? "" : `${base}\n\n`}${heading}\n\n${line}\n`;
}

export function createQuestionAnswerer(options: QuestionAnswererOptions) {
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? ANSWER_TTL_MS;
  const maxEntries = options.maxEntries ?? ANSWER_MAX_ENTRIES;
  /** In memory only: a restart forgets it, and a retry with the same key re-runs (MET-315). */
  const saved = new Map<string, SavedAnswer>();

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

  return {
    /**
     * The chat answer (MET-315): three writes in order through the BoardWriter, then the
     * answer item. A partial failure throws before any item lands, and a retry with the
     * same key runs the writes again.
     */
    async answer(questionId: string, input: AnswerInput): Promise<CoordinatorAnswerItem> {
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
      const text = input.option ?? input.answer ?? "";
      if (text.trim() === "") {
        throw new HttpError(400, "invalid_body", "the request body is invalid", {
          answer: "Give an option or a free-text answer.",
        });
      }
      if (input.option !== undefined && input.answer !== undefined) {
        throw new HttpError(400, "invalid_body", "the request body is invalid", {
          option: "Give an option or a free-text answer, not both.",
        });
      }
      if (
        input.option !== undefined &&
        question.options !== undefined &&
        !question.options.includes(input.option)
      ) {
        throw new HttpError(400, "invalid_body", "the request body is invalid", {
          option: "Not one of this question's options.",
        });
      }
      const parent = await options.writer.detail(question.issueKey);
      if (parent.issue.state.toLowerCase() !== NEEDS_INPUT) {
        throw new HttpError(409, "resolved", `${question.issueKey} is no longer in Needs input.`);
      }

      // (1) One comment on the parent.
      const comment: CommentIssueBody = {
        body: commentBody(question.question, text),
        idempotencyKey: `${input.idempotencyKey}:comment`,
      };
      const { issue, commentId } = await options.writer.commentRef(question.issueKey, comment);

      // (2) The answer appended to the parent description, so the next grill sees it (D-063).
      const current = await options.writer.detail(question.issueKey);
      const description = withOwnerAnswer(current.description ?? "", question.question, text);
      await options.writer.edit(question.issueKey, {
        description,
        idempotencyKey: `${input.idempotencyKey}:description`,
      });

      // (3) Every issue the escalation moved to Needs input goes back to Ready.
      const linear = options.linear();
      if (linear === undefined) {
        throw new HttpError(
          409,
          "setup_incomplete",
          "The loop has not started. Finish setup in Settings.",
        );
      }
      for (const movedId of question.movedIssueIds) {
        const moved = await linear.getIssue(movedId);
        await options.writer.move(moved.key, {
          state: "Ready",
          idempotencyKey: `${input.idempotencyKey}:move:${movedId}`,
        });
        options.log(`coordinator chat: ${moved.key} back to Ready (question answered)`);
      }

      const item = await feed.appendAnswer({
        questionId,
        answer: text,
        ...(input.option === undefined ? {} : { option: input.option }),
        commentUrl: `${issue.url}#comment-${commentId}`,
      });
      saved.set(cacheKey, {
        hash: bodyHashValue,
        answer: item,
        expiresAt: now().getTime() + ttlMs,
      });
      prune(now().getTime());
      return item;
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
 * input with no chat answer, so the card closes and the Linear path keeps working. One
 * read per open question, through the loop's `safely` at the call site.
 */
export async function sweepResolvedOutside(options: SweepOptions): Promise<void> {
  for (const question of options.feed.openQuestions()) {
    const issue = await options.linear.getIssue(question.issueId);
    if (issue.state.toLowerCase() === NEEDS_INPUT) continue;
    await options.feed.appendAnswer({
      questionId: question.id,
      answer: "",
      resolvedOutside: true,
    });
    options.log(`coordinator chat: ${question.issueKey} moved outside the chat; question closed`);
  }
}
