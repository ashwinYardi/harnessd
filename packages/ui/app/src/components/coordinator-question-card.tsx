// One Needs input question as a card (MET-315, D-072): the issue key, the D-011 trigger
// and the question; one button per option, only when the escalation carries options, with
// the recommended one marked; and always a free-text reply. The pending answer follows
// the pending-message pattern — shown at once, failed with a Retry on a route error — and
// the durable answer collapses the card to what was answered, when, and the links. A
// Linear-side answer shows 'Resolved outside the chat' with no buttons. Every control
// works from the keyboard with a visible focus ring.

import type {
  CoordinatorAnswerItem,
  CoordinatorAnswerProgressItem,
  CoordinatorQuestionItem,
} from "@harnessd/shared";
import { ESCALATION_TRIGGER_LABELS } from "@harnessd/shared";
import { CircleHelpIcon, ClockIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "../lib/cn.ts";
import type { PendingAnswer } from "../lib/coordinator.ts";
import { answerErrorText } from "../lib/coordinator.ts";
import { clockTime } from "../lib/format.ts";
import { HIT_COARSE } from "./coordinator-tool-card.tsx";
import { Button } from "./ui/button.tsx";
import { Spinner } from "./ui/spinner.tsx";

export interface CoordinatorQuestionCardProps {
  question: CoordinatorQuestionItem;
  answer?: CoordinatorAnswerItem | undefined;
  pending?: PendingAnswer | undefined;
  progress?: CoordinatorAnswerProgressItem | undefined;
  onAnswer: (questionId: string, input: { option?: string; answer?: string }) => void;
  onRetry: (questionId: string) => void;
  onOpenIssue: (key: string) => void;
}

/** The card the thread renders for a question item, closed or answered. */
export function CoordinatorQuestionCard({
  question,
  answer,
  pending,
  progress,
  onAnswer,
  onRetry,
  onOpenIssue,
}: CoordinatorQuestionCardProps) {
  const [draft, setDraft] = useState("");
  const answered = answer !== undefined;
  const hasOptions = question.options !== undefined && question.options.length > 0;
  const outside = answered && answer.resolvedOutside === true;

  const submit = (input: { option?: string; answer?: string }) => {
    onAnswer(question.id, input);
  };

  return (
    <div
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card shadow-[var(--shadow-2)] outline-none focus:ring-2 focus:ring-ring/40"
      data-question-card={question.id}
      tabIndex={-1}
    >
      <header className="flex min-w-0 items-center gap-2 px-4 pt-4 pb-2">
        <CircleHelpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <button
          className={cn(
            "shrink-0 rounded-sm font-mono text-xs whitespace-nowrap underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
            HIT_COARSE,
          )}
          onClick={() => onOpenIssue(question.issueKey)}
          type="button"
        >
          {question.issueKey}
        </button>
        <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
          {ESCALATION_TRIGGER_LABELS[question.trigger]}
        </span>
        {!answered && (
          // An open question waits on the owner: the steady cue lamp, never a pulse.
          <span className="flex shrink-0 items-center gap-1.5 font-semibold text-error-foreground text-xs">
            <span aria-hidden="true" className="size-2 rounded-full bg-error" />
            Needs you
          </span>
        )}
      </header>
      <p className="act-title px-4 pb-4 text-pretty">{question.question}</p>
      {/* The act-card foot: the answer, or the ways to give one. */}
      <div className="grid gap-3 border-t bg-muted px-4 py-3">
        {outside ? (
          <p className="flex items-center gap-1.5 text-muted-foreground text-xs" role="status">
            <ClockIcon aria-hidden="true" className="size-3.5" />
            Resolved outside the chat
          </p>
        ) : answered ? (
          <div className="flex flex-col gap-1" data-slot="question-answered">
            <p className="rounded-lg border bg-card px-3 py-2 text-sm whitespace-pre-wrap">
              {answer.answer}
            </p>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground text-xs">
              <time dateTime={answer.at}>{clockTime(answer.at)}</time>
              <span aria-hidden="true">·</span>
              <button
                className={cn(
                  "rounded-sm underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
                  HIT_COARSE,
                )}
                onClick={() => onOpenIssue(question.issueKey)}
                type="button"
              >
                {question.issueKey}
              </button>
              {answer.commentUrl !== undefined && (
                <>
                  <span aria-hidden="true">·</span>
                  <a
                    className="rounded-sm underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    href={answer.commentUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Linear comment
                  </a>
                </>
              )}
            </p>
          </div>
        ) : progress !== undefined ? (
          <div className="flex flex-col gap-1.5">
            <p className="wrap-anywhere rounded-lg border bg-card px-3 py-2 text-sm whitespace-pre-wrap">
              {progress.answer}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <p
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 wrap-anywhere text-xs",
                  pending?.state === "failed"
                    ? "text-destructive-foreground"
                    : "text-muted-foreground",
                )}
                role={pending?.state === "failed" ? "alert" : "status"}
              >
                {pending?.state === "pending" && <Spinner className="size-3" />}
                {pending?.state === "pending"
                  ? "Moving issues to Ready…"
                  : pending?.state === "failed"
                    ? answerErrorText(pending.error)
                    : "Ready move incomplete"}
              </p>
              <Button
                aria-disabled={pending?.state === "pending"}
                className={cn(HIT_COARSE, "aria-disabled:opacity-50")}
                data-slot="question-retry"
                onClick={() => {
                  if (pending?.state === "pending") return;
                  if (pending?.state === "failed") onRetry(question.id);
                  else
                    submit(
                      progress.option === undefined
                        ? { answer: progress.answer }
                        : { option: progress.option },
                    );
                }}
                size="sm"
                variant="outline"
              >
                Retry
              </Button>
            </div>
          </div>
        ) : (
          <>
            {hasOptions && (
              <div className="flex flex-wrap gap-1.5" data-slot="question-options">
                {question.options?.map((option) => {
                  const recommended = option === question.recommendation;
                  // The picked button carries the busy spinner, like the Team toolbar's
                  // saving state: the owner sees which answer is in flight.
                  const picked = pending?.option === option && pending.state === "pending";
                  return (
                    <Button
                      aria-label={recommended ? `${option} (recommended)` : option}
                      className="justify-start text-sm"
                      data-question-option={option}
                      data-recommended={recommended || undefined}
                      disabled={pending?.state === "pending"}
                      key={option}
                      onClick={() => submit({ option })}
                      size="sm"
                      variant={recommended ? "default" : "outline"}
                    >
                      {picked && <Spinner className="size-3" />}
                      {option}
                      {recommended && (
                        <span
                          className="ml-1 rounded-full border border-current/30 px-1.5 py-px text-xs leading-4"
                          data-slot="recommended-mark"
                        >
                          Recommended
                        </span>
                      )}
                    </Button>
                  );
                })}
              </div>
            )}
            <form
              className="flex items-end gap-1.5"
              data-slot="question-composer"
              onSubmit={(event) => {
                event.preventDefault();
                const text = draft.trim();
                if (text === "") return;
                submit({ answer: text });
              }}
            >
              <textarea
                aria-label={`Reply to the ${question.issueKey} question`}
                className="max-h-40 min-h-12 flex-1 resize-none rounded-lg border border-input bg-card px-3 py-2 text-foreground text-sm outline-none transition-[border-color] duration-(--dur-hover) ease-(--ease-out) placeholder:text-placeholder focus-visible:border-ring"
                data-slot="question-reply"
                disabled={pending?.state === "pending"}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  // Enter sends; Shift+Enter keeps the newline, like the chat composer.
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    const text = draft.trim();
                    if (text === "") return;
                    submit({ answer: text });
                  }
                }}
                placeholder="Reply in your own words…"
                rows={2}
                value={draft}
              />
              <Button
                disabled={pending?.state === "pending" || draft.trim() === ""}
                size="sm"
                type="submit"
              >
                Send
              </Button>
            </form>
            {pending?.state === "pending" && (
              <p className="flex items-center gap-1.5 text-muted-foreground text-xs" role="status">
                <Spinner className="size-3" />
                Sending…
              </p>
            )}
            {pending?.state === "failed" && (
              <p className="flex items-center gap-2 text-xs" role="alert">
                <span className="text-destructive-foreground">
                  {answerErrorText(pending.error)}
                </span>
                <button
                  className={cn(
                    "rounded-sm font-medium underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    HIT_COARSE,
                  )}
                  data-slot="question-retry"
                  onClick={() => onRetry(question.id)}
                  type="button"
                >
                  Retry
                </button>
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
