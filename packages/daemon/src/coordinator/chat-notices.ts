// The coordinator chat as a notice sink (D-095). Every needs-input, needs-a-human and notice
// stop gets one thread item, always, with or without a Slack webhook. A merge posts nothing:
// merges already show in Merged and on the merge card. See docs/LOOP.md "Notices".
import type { CoordinatorNoticeItem } from "@harnessd/shared";
import { isEscalationTrigger } from "@harnessd/shared";
import type { EventBus } from "../server/events.ts";
import type { ThreadStore } from "./chat-store.ts";
import { type Notice, type Notifier, nextStepFor } from "./notifier.ts";

/** A notice without a PR head is deduped per 10-minute bucket. */
export const NOTICE_BUCKET_MS = 10 * 60 * 1_000;

export interface ChatNoticeSinkOptions {
  /** The Project unit's thread store. */
  thread: ThreadStore;
  bus: EventBus;
  log: (line: string) => void;
  now?: () => Date;
  /**
   * True in the running daemon: a D-011 escalation that records a question card counts as its
   * own message, so the notice adds no second item. Off by default for a bare notifier test.
   */
  questionCards?: boolean;
  /** Called after each item is appended, so the app republishes the coordinator state. */
  onChange?: () => void;
}

/**
 * The dedup key: Project, issue id, kind and reason, plus the PR head sha (or the first PR url
 * when an older caller names no head), or the notice time bucket when no PR is known. A later
 * head of the same PR is a new stop.
 */
export function noticeKey(notice: Notice, now: Date): string {
  const subject =
    notice.headSha ??
    notice.prs[0]?.url ??
    `bucket-${Math.floor(now.getTime() / NOTICE_BUCKET_MS)}`;
  return [
    notice.project ?? "",
    notice.issue.id ?? notice.issue.key,
    notice.kind,
    notice.reason ?? "",
    subject,
  ].join("|");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when the thread holds an open question card for the issue this notice is about (D-095). */
function hasQuestionCard(thread: ThreadStore, notice: Notice): boolean {
  const answered = new Set(
    thread.items.flatMap((item) => (item.type === "answer" ? [item.questionId] : [])),
  );
  return thread.items.some(
    (item) =>
      item.type === "question" && item.issueKey === notice.issue.key && !answered.has(item.id),
  );
}

/** The chat sink: one notice item per stop, deduped in the thread metadata. Never throws. */
export function createChatNoticeSink(options: ChatNoticeSinkOptions): Notifier {
  const now = options.now ?? (() => new Date());

  async function post(notice: Notice): Promise<void> {
    if (notice.kind === "merged") return;
    const thread = options.thread;
    await thread.load();
    const at = now();
    const key = noticeKey(notice, at);
    if (thread.meta.noticeKeys?.[key] !== undefined) return;
    // An escalation that already recorded a question card adds no second item: the card is
    // the message. The key is still marked, so a replayed settle never posts it later.
    if (options.questionCards === true && notice.kind === "needs_input") {
      const reason = notice.reason ?? "";
      const cardReason = isEscalationTrigger(reason) || reason === "owner answer required";
      if (cardReason || hasQuestionCard(thread, notice)) {
        await mark(thread, key, at);
        return;
      }
    }
    const item = (await thread.append({
      type: "notice",
      issueKey: notice.issue.key,
      issueId: notice.issue.id ?? notice.issue.key,
      ...(notice.part === undefined ? {} : { partKey: notice.part }),
      kind: notice.kind,
      reason: notice.reason ?? notice.kind,
      prLinks: notice.prs.map((pr) => pr.url),
      ...(notice.headSha === undefined ? {} : { headSha: notice.headSha }),
      nextStep: nextStepFor(notice),
      ...(notice.resolved === undefined ? {} : { resolved: { ...notice.resolved } }),
      ...(notice.source === undefined ? { source: "loop" as const } : { source: notice.source }),
    })) as CoordinatorNoticeItem;
    await mark(thread, key, at);
    options.bus.publish({ type: "coordinator.notice", data: item });
    options.log(
      `coordinator chat: notice ${item.id} for ${item.issueKey} (${item.kind}, ${item.reason})`,
    );
    options.onChange?.();
  }

  async function mark(thread: ThreadStore, key: string, at: Date): Promise<void> {
    await thread.updateMeta({
      noticeKeys: { ...thread.meta.noticeKeys, [key]: at.toISOString() },
    });
  }

  return {
    async notify(notice) {
      try {
        await post(notice);
      } catch (error) {
        options.log(`chat notice failed: ${message(error)}`);
      }
    },
  };
}
