// The question card's DOM tests (MET-315): the option buttons and the recommended mark,
// no buttons without options, the free-text reply, the pending and failed-with-retry
// path, the answered view, and the resolved-outside view.
import type {
  CoordinatorAnswerItem,
  CoordinatorAnswerProgressItem,
  CoordinatorQuestionItem,
} from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CoordinatorQuestionCard } from "./coordinator-question-card.tsx";

const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const question: CoordinatorQuestionItem = {
  seq: 1,
  v: 1,
  id: "q-1",
  at: at(10),
  type: "question",
  issueKey: "MET-12",
  issueId: "issue-12",
  trigger: "money",
  question: "Spend on the paid API?",
  options: ["Buy the plan", "Stay on the free tier"],
  recommendation: "Buy the plan",
  source: "grill",
  movedIssueIds: ["issue-12"],
};

const answer: CoordinatorAnswerItem = {
  seq: 2,
  v: 1,
  id: "a-1",
  at: at(9),
  type: "answer",
  questionId: "q-1",
  answer: "Buy the plan",
  option: "Buy the plan",
  commentUrl: "https://linear.app/demo/issue/MET-12/x#comment-c1",
};

let container: HTMLDivElement | undefined;
let root: Root | undefined;
let answers: Array<{ questionId: string; input: { option?: string; answer?: string } }>;
let retries: string[] = [];
let opened: string[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  answers = [];
  retries = [];
  opened = [];
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
});

interface RenderOptions {
  question: CoordinatorQuestionItem;
  answer?: CoordinatorAnswerItem;
  progress?: CoordinatorAnswerProgressItem;
  pending?: {
    questionId: string;
    option?: string;
    answer?: string;
    key: string;
    sentAt: number;
    state: "pending" | "failed";
    error?: { code?: string; message: string };
  };
}

async function renderCard(options: RenderOptions): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const { question: q, answer: a, pending } = options;
  await act(async () => {
    root?.render(
      <CoordinatorQuestionCard
        answer={a}
        onAnswer={(questionId, input) => answers.push({ questionId, input })}
        onOpenIssue={(key) => opened.push(key)}
        onRetry={(questionId) => retries.push(questionId)}
        pending={pending as never}
        progress={options.progress}
        question={q}
      />,
    );
  });
  await act(async () => {});
}

const card = (): HTMLElement | undefined =>
  container?.querySelector<HTMLElement>("[data-question-card]") ?? undefined;

/** The one element the test names, or a failure: no non-null assertions (biome). */
function need<T extends Element>(selector: string): T {
  const found = container?.querySelector<T>(selector);
  if (found === null || found === undefined) throw new Error(`missing: ${selector}`);
  return found;
}

test("an escalation with options shows one button per option and marks the recommendation", async () => {
  await renderCard({ question });
  const buttons = [
    ...(container?.querySelectorAll<HTMLButtonElement>("[data-question-option]") ?? []),
  ];
  expect(buttons.map((b) => b.textContent)).toEqual([
    "Buy the planRecommended",
    "Stay on the free tier",
  ]);
  expect(buttons.find((b) => b.getAttribute("data-recommended") === "true")?.textContent).toContain(
    "Buy the plan",
  );
  // Only the recommended one carries the mark.
  expect(buttons.filter((b) => b.getAttribute("data-recommended") === "true")).toHaveLength(1);
});

test("a card without options shows no buttons and always a free-text reply", async () => {
  // A grill escalation may carry no options: the card then shows only the free-text reply.
  const { options: _drop, recommendation: _dropToo, ...bare } = question;
  await renderCard({ question: bare });
  expect(container?.querySelectorAll("[data-question-option]").length).toBe(0);
  expect(container?.querySelector('[data-slot="question-reply"]')).not.toBeNull();
});

test("the free-text reply sends the typed answer, Enter included", async () => {
  await renderCard({ question });
  const area = need<HTMLTextAreaElement>('[data-slot="question-reply"]');
  await act(async () => {
    // Sets a controlled textarea's value the way a user's typing lands in React.
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(area, "Use the free tier for now");
    area.dispatchEvent(new Event("input", { bubbles: true }));
    need<HTMLButtonElement>('button[type="submit"]').click();
  });
  expect(answers).toEqual([{ questionId: "q-1", input: { answer: "Use the free tier for now" } }]);
});

test("an option click sends the option as the answer", async () => {
  await renderCard({ question });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-question-option="Buy the plan"]')?.click();
  });
  expect(answers).toEqual([{ questionId: "q-1", input: { option: "Buy the plan" } }]);
});

test("a pending answer disables the controls; a failed one shows the error and retries", async () => {
  await renderCard({
    question,
    pending: { questionId: "q-1", option: "Buy the plan", key: "k1", sentAt: 0, state: "pending" },
  });
  expect(
    container?.querySelector<HTMLButtonElement>('[data-question-option="Buy the plan"]')?.disabled,
  ).toBe(true);
  expect(container?.querySelector('[data-slot="question-retry"]')).toBeNull();

  container?.remove();
  await renderCard({
    question,
    pending: {
      questionId: "q-1",
      option: "Buy the plan",
      key: "k1",
      sentAt: 0,
      state: "failed",
      error: { code: "linear_error", message: "Linear refused" },
    },
  });
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
    "Linear refused the writes",
  );
  expect(container?.querySelector("[data-question-option]")).not.toBeNull();
  await act(async () => {
    need<HTMLButtonElement>('[data-slot="question-retry"]').click();
  });
  expect(retries).toEqual(["q-1"]);
});

test("the answered view collapses the buttons and shows the answer, time and links", async () => {
  await renderCard({ question, answer });
  expect(container?.querySelectorAll("[data-question-option]").length).toBe(0);
  expect(container?.querySelector('[data-slot="question-composer"]')).toBeNull();
  expect(card()?.textContent).toContain("Buy the plan");
  expect(card()?.textContent).toContain("Linear comment");
  expect(container?.querySelector<HTMLAnchorElement>('a[href$="#comment-c1"]')?.target).toBe(
    "_blank",
  );
  // The issue key is still a button that opens the issue.
  await act(async () => {
    need<HTMLButtonElement>("header button").click();
  });
  expect(opened).toEqual(["MET-12"]);
});

test("a resolved-outside answer shows the line and no buttons", async () => {
  await renderCard({
    question,
    answer: {
      ...answer,
      resolvedOutside: true,
    } as CoordinatorAnswerItem,
  });
  expect(card()?.textContent).toContain("Resolved outside the chat");
  expect(container?.querySelectorAll("[data-question-option]").length).toBe(0);
  expect(container?.querySelector('[data-slot="question-composer"]')).toBeNull();
});

test("a reloaded partial answer shows its saved choice and a Retry action", async () => {
  await renderCard({
    question,
    progress: {
      seq: 2,
      id: "progress-1",
      at: at(9),
      v: 1,
      type: "answer_progress",
      questionId: question.id,
      answer: "Buy the plan",
      option: "Buy the plan",
      commentUrl: "https://linear.app/demo/issue/MET-12/x#comment-c1",
      idempotencyKey: "original-key",
      movedIssueIds: [question.issueId],
    },
  });
  expect(card()?.textContent).toContain("Buy the plan");
  expect(card()?.querySelector("[data-slot=question-options]")).toBeNull();
  expect(card()?.querySelector("textarea")).toBeNull();
  const retry = need<HTMLButtonElement>("[data-slot=question-retry]");
  expect(retry.textContent).toBe("Retry");
  await act(async () => retry.click());
  expect(answers).toEqual([{ questionId: question.id, input: { option: "Buy the plan" } }]);
});
