// The notice card's DOM tests (MET-438, D-095): each variant shows the issue key, the
// reason, each PR link and the next step. An open needs_input or needs_human stop says
// "Needs you" in words beside the cue lamp; a resolved stop and a plain notice stay neutral
// and a resolved one says what the coordinator did.
import type { CoordinatorNoticeItem } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CoordinatorNoticeCard, prLabel } from "./coordinator-notice-card.tsx";

const base: CoordinatorNoticeItem = {
  seq: 3,
  v: 1,
  id: "n-3",
  at: "2026-12-06T10:00:00.000Z",
  type: "notice",
  issueKey: "MET-16",
  issueId: "issue-16",
  partKey: "MET-52",
  kind: "needs_input",
  reason: "QA failed 2 times",
  prLinks: ["https://github.com/o/r/pull/52", "https://github.com/o/r/pull/53"],
  nextStep: "Move it to Ready to retry",
  source: "loop",
};

let container: HTMLDivElement | undefined;
let root: Root | undefined;
let opened: string[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

async function renderCard(notice: CoordinatorNoticeItem): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<CoordinatorNoticeCard notice={notice} onOpenIssue={(key) => opened.push(key)} />);
  });
  const card = container.querySelector<HTMLElement>("[data-notice-card]");
  if (card === null) throw new Error("missing: notice card");
  return card;
}

const VARIANTS: Array<[string, CoordinatorNoticeItem]> = [
  ["needs_input", base],
  ["needs_human", { ...base, kind: "needs_human", reason: "touches protected paths" }],
  [
    "resolved",
    {
      ...base,
      kind: "needs_input",
      reason: "review not judged twice",
      resolved: { action: "Re-queued the review on codex" },
    },
  ],
  ["notice", { ...base, kind: "notice", reason: "intake paused", source: "idle" }],
];

test.each(VARIANTS)(
  "a %s notice shows the key, the reason, each PR link and the next step",
  async (_, notice) => {
    const card = await renderCard(notice);
    const text = card.textContent ?? "";
    expect(text).toContain("MET-16");
    expect(text).toContain(notice.reason);
    expect(text).toContain(`Next: ${notice.nextStep}`);
    const links = [...card.querySelectorAll<HTMLAnchorElement>("[data-slot=notice-prs] a")];
    expect(links.map((a) => a.href)).toEqual(notice.prLinks);
    expect(links.map((a) => a.textContent)).toEqual(["PR #52", "PR #53"]);
    for (const link of links) expect(link.rel).toBe("noreferrer");
  },
);

test("an open needs_input or needs_human notice says Needs you in words", async () => {
  for (const kind of ["needs_input", "needs_human"] as const) {
    const card = await renderCard({ ...base, kind });
    expect(card.dataset.needsYou).toBe("");
    expect(card.querySelector("[data-slot=notice-needs-you]")?.textContent).toBe("Needs you");
    act(() => root?.unmount());
    root = undefined;
    container?.remove();
  }
});

test("a resolved notice is neutral and says what the coordinator did", async () => {
  const card = await renderCard({
    ...base,
    resolved: { action: "Closed MET-60, MET-16 is Done." },
  });
  expect(card.dataset.needsYou).toBeUndefined();
  expect(card.dataset.noticeKind).toBe("resolved");
  expect(card.querySelector("[data-slot=notice-needs-you]")).toBeNull();
  expect(card.querySelector("[data-slot=notice-action]")?.textContent).toBe(
    "Coordinator: Closed MET-60, MET-16 is Done.",
  );
  expect(card.textContent).toContain("Resolved");
});

test("a plain notice is neutral and shows its time", async () => {
  const card = await renderCard({ ...base, kind: "notice", partKey: undefined as never });
  expect(card.dataset.needsYou).toBeUndefined();
  expect(card.querySelector("[data-slot=notice-needs-you]")).toBeNull();
  expect(card.querySelector("time")?.getAttribute("datetime")).toBe(base.at);
});

test("the issue key and the part key open their issues", async () => {
  const card = await renderCard(base);
  const buttons = [...card.querySelectorAll<HTMLButtonElement>("header button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["MET-16", "MET-52"]);
  act(() => {
    for (const button of buttons) button.click();
  });
  expect(opened).toEqual(["MET-16", "MET-52"]);
});

test("a notice with no PR shows no link list, and the text has no emoji", async () => {
  const card = await renderCard({ ...base, prLinks: [] });
  expect(card.querySelector("[data-slot=notice-prs]")).toBeNull();
  expect(/\p{Extended_Pictographic}/u.test(card.textContent ?? "")).toBe(false);
});

test("prLabel names a GitHub pull by number and other urls by their last part", () => {
  expect(prLabel("https://github.com/o/r/pull/52")).toBe("PR #52");
  expect(prLabel("https://example.test/review/abc/")).toBe("abc");
});
