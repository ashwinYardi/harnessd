// The Studio home view (MET-326): Need you with its keys and the Answer paths, the clean
// day, the running order with and without a teammate on the stop, a held lane, loading,
// empty and error states, and the motion marks that only a settled live snapshot sets.
// The daemon is stubbed like App.dom.test.tsx: fixed JSON for the reads, and a stream the
// tests push frames into.

import { readFileSync } from "node:fs";
import type { StudioSnapshot } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";
import { QUESTION_FOCUS_EVENT, takeQuestionFocus } from "../lib/coordinator.ts";

const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
const minute = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

const AGENTS = {
  agents: [
    { name: "coordinator", role: "coordinator", harness: "claude-code", runs: [] },
    {
      name: "backend",
      role: "backend",
      harness: "opencode",
      runs: [
        {
          issueKey: "MET-41",
          title: "Board API reads open issues",
          startedAt: ago(14 * minute),
          budgetMs: 30 * minute,
          tokens: 412_000,
          lastAction: "Edit packages/ui/app/src/views/Studio.tsx",
          stopping: false,
        },
      ],
    },
    { name: "frontend", role: "frontend", harness: "claude-code", runs: [] },
    { name: "reviewer", role: "reviewer", harness: "codex", runs: [] },
    { name: "qa", role: "qa", harness: "codex", runs: [] },
  ],
  lastPollAt: null,
  maxConcurrent: 3,
  limits: [{ harness: "codex", until: ahead(45 * minute), backoff: false }],
};

const issue = (key: string, state: string, extra: Record<string, unknown> = {}) => ({
  id: `id-${key}`,
  key,
  title: `Issue ${key}`,
  state,
  priority: 3,
  labels: [],
  url: `https://linear.app/demo/issue/${key}`,
  blockedBy: [],
  updatedAt: ago(10 * minute),
  ...extra,
});

const NEED_BOARD = {
  fetchedAt: ago(0),
  issues: [
    issue("MET-16", "Needs input", { updatedAt: ago(21 * minute) }),
    issue("MET-52", "In Review", {
      parentKey: "MET-50",
      blocked: "touches protected paths",
      updatedAt: ago(12 * minute),
    }),
    issue("MET-60", "Needs input", { updatedAt: ago(2 * minute) }),
    issue("MET-44", "Ready"),
    issue("MET-45", "Ready"),
  ],
};

const CLEAN_BOARD = { fetchedAt: ago(0), issues: [issue("MET-44", "Ready")] };

const FINISHED: NonNullable<StudioSnapshot["finished"]> = [
  { key: "MET-31", title: "Logs pane follows the newest line", state: "done", at: ago(5 * minute) },
  { key: "MET-30", title: "Old cost chart", state: "canceled", at: ago(40 * minute) },
  { key: "MET-29", title: "Settings sub-nav", state: "done", at: ago(2 * 60 * minute) },
  { key: "MET-28", title: "Slack ping on merge", state: "done", at: ago(5 * 60 * minute) },
  { key: "MET-27", title: "Agent list budget", state: "done", at: ago(26 * 60 * minute) },
];

const STUDIO: StudioSnapshot = {
  at: ago(0),
  finished: FINISHED,
  lanes: [
    {
      key: "MET-50",
      title: "Board shows issues, agents and logs",
      stop: "qa",
      agent: "qa",
      needsInput: false,
      blocked: false,
      hold: { kind: "harness", until: new Date(2026, 10, 30, 9, 50).toISOString() },
      stops: { plan: ago(80 * minute), build: ago(75 * minute), review: ago(27 * minute) },
      admittedAt: ago(80 * minute),
    },
    {
      key: "MET-40",
      title: "Board API reads open issues from Linear",
      stop: "build",
      agent: "backend",
      needsInput: false,
      blocked: false,
      stops: { plan: ago(17 * minute), build: ago(14 * minute) },
      admittedAt: ago(17 * minute),
    },
    {
      key: "MET-38",
      title: "Pause keeps worktrees for resume",
      stop: "qa",
      needsInput: false,
      blocked: false,
      stops: {},
      admittedAt: ago(90 * minute),
    },
    {
      key: "MET-36",
      title: "Backoff waits",
      stop: "review",
      needsInput: false,
      blocked: false,
      hold: { kind: "backoff" },
      stops: {},
      admittedAt: ago(90 * minute),
    },
  ],
  merges: [
    {
      pr: 163,
      key: "MET-33",
      title: "Board drag and Ready reorder",
      mergedAt: ago(1 * minute),
      author: "frontend",
      roles: ["coordinator", "frontend", "reviewer", "qa"],
    },
    {
      pr: 162,
      key: "MET-32",
      title: "Coordinator session per repo",
      mergedAt: ago(2 * minute),
      author: "backend",
      roles: ["coordinator", "backend"],
    },
  ],
};

const QUESTIONS = {
  threadId: "t",
  version: 1,
  items: [
    {
      seq: 1,
      v: 1,
      id: "q-16",
      at: ago(21 * minute),
      type: "question",
      issueKey: "MET-16",
      issueId: "id-MET-16",
      trigger: "money",
      question: "Which channel gets failure pings?",
      source: "grill",
      movedIssueIds: ["id-MET-16"],
    },
  ],
};

let reads: Record<string, unknown>;
/** Per-Project reads, keyed by their scoped path (MET-411). */
let scoped: Record<string, unknown>;
/** A read path the stub never answers, so its view stays loading. */
let hang: Set<string>;
/** A read path the stub answers 503. */
let failing: Set<string>;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  if (hang.has(path)) return new Promise<Response>(() => {});
  if (failing.has(path)) return json({ message: "the daemon is restarting" }, 503);
  const unscopedPath = path.replace(/^\/api\/projects\/[^/]+\//, "/api/");
  return json(scoped[path] ?? reads[path] ?? reads[unscopedPath] ?? {});
};

class EventSourceStub {
  static CLOSED = 2;
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 0;
  close(): void {
    this.readyState = 2;
  }
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;
let opened: string[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  reads = {
    "/api/agents": AGENTS,
    "/api/board": NEED_BOARD,
    "/api/studio": STUDIO,
    "/api/coordinator/messages": QUESTIONS,
    "/api/coordinator/state": { state: "idle", openCount: 0 },
    "/api/issues/MET-52": {
      issue: NEED_BOARD.issues[1],
      description: "",
      doneWhen: [],
      parts: [],
      pr: "https://github.com/demo/harnessd/pull/52",
    },
    "/api/logs": { lines: [] },
    "/api/harnesses": { harnesses: [] },
    "/api/loop": {
      state: "running",
      blocking: [],
      repo: "harnessd",
      limits: [{ harness: "codex", until: ahead(45 * minute), backoff: false }],
    },
    "/api/pause": { paused: false },
    "/api/status": { checks: [] },
  };
  scoped = {};
  hang = new Set();
  failing = new Set();
  opened = [];
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  vi.stubGlobal("open", (url: string) => {
    opened.push(url);
    return null;
  });
  location.hash = "";
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  takeQuestionFocus();
  location.hash = "";
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderStudio(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
}

async function push(type: string, data: unknown): Promise<void> {
  await act(async () => {
    stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function key(k: string, shiftKey = false): Promise<void> {
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const q = <T extends Element = HTMLElement>(sel: string) =>
  container?.querySelector<T & HTMLElement>(sel) ?? null;
const qa = (sel: string) => [...(container?.querySelectorAll<HTMLElement>(sel) ?? [])];
const needRows = () => qa('[data-slot="studio-need-row"]');
const lane = (k: string) => q(`[data-lane="${k}"]`);
const readyRows = () => qa('[data-slot="studio-ready-row"]');
const finishedRows = () => qa('[data-slot="studio-finished-row"]');
const hints = (row: HTMLElement | undefined) =>
  [...(row?.querySelectorAll("button") ?? [])].map(
    (b) => b.querySelector('[data-slot="kbd-group"]')?.textContent ?? "",
  );

test("Studio is the home view: the empty hash opens it, with its sidebar item", async () => {
  await renderStudio();
  expect(q('section[aria-label="Studio"]')).not.toBeNull();
  const link = q<HTMLAnchorElement>('a[href="#/studio"]');
  expect(link?.textContent).toContain("Studio");
  expect(link?.textContent).toContain("GS");
  expect(
    q('a[href="#/settings/harnesses"]')?.textContent ?? q('a[href^="#/settings"]')?.textContent,
  ).toContain("G,");
});

test("Need you lists each Needs input or Blocked issue, oldest first, with teammate, reason and key hints", async () => {
  await renderStudio();
  const rows = needRows();
  expect(rows.map((r) => r.getAttribute("data-issue"))).toEqual(["MET-16", "MET-52", "MET-60"]);
  expect(q("#studio-needs-h")?.textContent).toBe("3 need you");
  expect(q('[data-slot="studio-need-you"]')?.textContent).toContain("oldest waits 21m");
  expect(rows[0]?.textContent).toContain("Needs input: Which channel gets failure pings?");
  expect(rows[0]?.textContent).toContain("held by coordinator");
  expect(rows[0]?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "needs_you",
  );
  expect(rows[1]?.textContent).toContain("Blocked: touches protected paths");
  expect(rows[1]?.textContent).toContain("held by reviewer");
  // Row 1 takes R and O, row 2 Shift+R and Shift+O; row 3 has no single-key hint.
  expect([...(rows[0]?.querySelectorAll("button") ?? [])].map((b) => b.dataset.action)).toEqual([
    "answer",
    "open-linear",
  ]);
  expect(hints(rows[0])).toEqual(["R", "O"]);
  expect([...(rows[1]?.querySelectorAll("button") ?? [])].map((b) => b.dataset.action)).toEqual([
    "open-pr",
    "open-linear",
  ]);
  expect(hints(rows[1])).toEqual(["⇧R", "⇧O"]);
  expect(hints(rows[2])).toEqual(["", ""]);
  // The cue-filled action keeps white text at 12 px (AA on --cue-fill; CI's contrast scan).
  const primary = rows[0]?.querySelector<HTMLButtonElement>('[data-action="answer"]');
  expect(primary?.className).toContain("text-white");
  expect(primary?.className).toContain("text-xs");
});

test("Answer with a question card focuses it in the Coordinator chat; the R key does the same", async () => {
  await renderStudio();
  const asked: string[] = [];
  const onFocus = () => asked.push("focus");
  addEventListener(QUESTION_FOCUS_EVENT, onFocus);
  await act(async () => {
    needRows()[0]?.querySelector<HTMLButtonElement>('[data-action="answer"]')?.click();
  });
  await settle();
  removeEventListener(QUESTION_FOCUS_EVENT, onFocus);
  expect(asked).toEqual(["focus"]);
  expect(location.hash).toBe("#/coordinator");
  expect(opened).toEqual([]);

  location.hash = "#/studio";
  await settle();
  await key("r");
  expect(location.hash).toBe("#/coordinator");
});

test("Answer with no question card opens the issue in Linear; Shift+O and O open Linear", async () => {
  reads["/api/coordinator/messages"] = { threadId: "t", version: 1, items: [] };
  await renderStudio();
  await key("r");
  expect(opened).toEqual(["https://linear.app/demo/issue/MET-16"]);
  expect(location.hash).toBe("");
  await key("O", true);
  expect(opened.at(-1)).toBe("https://linear.app/demo/issue/MET-52");
  await key("R", true);
  expect(opened.at(-1)).toBe("https://github.com/demo/harnessd/pull/52");
});

test("a local task row offers Open task, never Open in Linear, and opens the pane (MET-393)", async () => {
  const local = (key: string, state: string, extra: Record<string, unknown> = {}) =>
    issue(key, state, { url: `.harnessd/tasks/${key}.md`, ...extra });
  const board = {
    fetchedAt: ago(0),
    issues: [local("T-1", "Needs input", { updatedAt: ago(21 * minute) })],
  };
  reads["/api/board"] = board;
  reads["/api/coordinator/messages"] = { threadId: "t", version: 1, items: [] };
  reads["/api/issues/T-1"] = {
    issue: board.issues[0],
    description: "A local task.",
    doneWhen: [],
    parts: [],
  };
  await renderStudio();
  const row = needRows()[0];
  expect(row?.textContent).not.toContain("Open in Linear");
  expect(row?.querySelector('[data-action="open-issue"]')?.textContent).toContain("Open task");
  // Answer with no question card opens the pane, not a web address.
  await key("r");
  await settle();
  expect(opened).toEqual([]);
  expect(location.hash).toBe("#/board");
  expect(
    document.querySelector('aside[aria-labelledby="detail-pane-title"]')?.textContent,
  ).toContain(".harnessd/tasks/T-1.md");
});

test("the Need you keys never fire while a text field has focus", async () => {
  await renderStudio();
  const input = document.createElement("input");
  document.body.appendChild(input);
  input.focus();
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true }));
  });
  input.remove();
  expect(opened).toEqual([]);
});

test("the clean day shows two happy faces and one true sentence from real counts", async () => {
  reads["/api/board"] = CLEAN_BOARD;
  await renderStudio();
  expect(needRows()).toEqual([]);
  const calm = q('[data-slot="studio-clean-day"]');
  expect(calm?.textContent).toContain("Nothing needs you");
  const faces = [...(calm?.querySelectorAll('[data-slot="agent-avatar"]') ?? [])];
  expect(faces.map((f) => f.getAttribute("data-state"))).toEqual(["won", "won"]);
  expect(q('[data-slot="studio-clean-sentence"]')?.textContent).toBe(
    "The team merged 2 pull requests today, and 4 issues are moving without you.",
  );
});

test("each lane is one dense row with a status mark, title, stage in words, time and its small avatar", async () => {
  await renderStudio();
  expect(qa('[data-slot="studio-lane"]').map((l) => l.getAttribute("data-lane"))).toEqual([
    "MET-50",
    "MET-40",
    "MET-38",
    "MET-36",
  ]);
  // The old 5-column stage table is gone: there are no stop header columns or tracks.
  expect(q('[data-slot="studio-in-flight"] .studio-station')).toBeNull();
  expect(qa('[data-slot="studio-lane"] [data-slot="studio-track"]')).toHaveLength(0);
  const building = lane("MET-40");
  expect(building?.getAttribute("data-stop")).toBe("build");
  expect(building?.getAttribute("data-status")).toBe("working");
  expect(
    building?.querySelector('[data-slot="studio-status-mark"]')?.getAttribute("data-state"),
  ).toBe("working");
  expect(building?.querySelector('[data-slot="studio-status-mark"] svg')).not.toBeNull();
  expect(building?.querySelector('[data-slot="studio-lane-title"]')?.textContent).toBe(
    "Board API reads open issues from Linear",
  );
  expect(building?.querySelector('[data-slot="studio-lane-stage"]')?.textContent).toBe("Build");
  expect(building?.querySelector('[data-slot="studio-lane-time"]')?.textContent).toBe("14m");
  expect(building?.querySelector('[data-slot="studio-lane-tokens"]')?.textContent).toBe("412k tok");
  const avatar = building?.querySelector('[data-slot="agent-avatar"]');
  expect(avatar?.getAttribute("data-state")).toBe("working");
  expect(avatar?.className).toContain("size-7");
  // A lane with no agent shows the pending mark in the avatar slot and still names its stage.
  const waiting = lane("MET-38");
  expect(waiting?.getAttribute("data-status")).toBe("waiting");
  expect(waiting?.querySelector('[data-slot="agent-avatar"]')).toBeNull();
  expect(waiting?.querySelector('[data-slot="studio-pending"]')).not.toBeNull();
  expect(waiting?.querySelector('[data-slot="studio-lane-stage"]')?.textContent).toBe("QA");
  expect(waiting?.querySelector('[data-slot="studio-lane-word"]')?.textContent).toBe(
    "Waiting to merge",
  );
});

test("In flight rows are focusable: Space peeks at the last action without leaving the page (QA C1)", async () => {
  await renderStudio();
  const row = lane("MET-40")?.querySelector<HTMLButtonElement>('[data-slot="studio-lane-row"]');
  expect(row?.tagName).toBe("BUTTON");
  expect(row?.getAttribute("type")).toBe("button");
  expect(row?.getAttribute("aria-expanded")).toBe("false");
  expect(lane("MET-40")?.querySelector('[data-slot="studio-lane-peek"]')).toBeNull();
  row?.focus();
  expect(document.activeElement).toBe(row);
  const pressSpace = async () => {
    await act(async () => {
      row?.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  await pressSpace();
  expect(row?.getAttribute("aria-expanded")).toBe("true");
  const peek = lane("MET-40")?.querySelector('[data-slot="studio-lane-peek"]');
  expect(peek?.textContent).toContain("Last action");
  expect(peek?.textContent).toContain("Edit packages/ui/app/src/views/Studio.tsx");
  // The peek stays on Studio; it opens no pane and changes no route.
  expect(location.hash).toBe("");
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  await pressSpace();
  expect(row?.getAttribute("aria-expanded")).toBe("false");
  expect(lane("MET-40")?.querySelector('[data-slot="studio-lane-peek"]')).toBeNull();
});

test("a held lane shows when it resumes, with the hold lamp and a word", async () => {
  await renderStudio();
  const word = lane("MET-50")?.querySelector('[data-slot="studio-lane-word"]');
  expect(word?.textContent).toBe("Held until 09:50");
  const mark = lane("MET-50")?.querySelector('[data-slot="studio-status-mark"]');
  expect(mark?.getAttribute("data-state")).toBe("limited");
  expect(mark?.className).toContain("border-warning");
  expect(mark?.querySelector("svg")).not.toBeNull();
  expect(
    lane("MET-50")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("limited");
  expect(lane("MET-36")?.querySelector('[data-slot="studio-lane-word"]')?.textContent).toBe(
    "Held, backoff",
  );
});

test("Team lists each teammate with its live state, and Merged today puts the author's face on the newest", async () => {
  await renderStudio();
  expect(q("#studio-team-h")?.nextElementSibling?.textContent).toBe("1 of 5 working");
  const backend = q('[data-mate="backend"]');
  expect(backend?.getAttribute("data-state")).toBe("working");
  expect(backend?.textContent).toContain("MET-41 · 14m · 412k tok");
  expect(q('[data-mate="qa"]')?.textContent).toMatch(/Limited\s*until \d\d:\d\d/);
  const wins = qa('[data-slot="studio-win"]');
  expect(wins).toHaveLength(2);
  expect(wins[0]?.textContent).toContain("#163");
  expect(
    wins[0]?.querySelector(':scope > [data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("won");
  expect(wins[1]?.querySelector('[data-slot="studio-merge-badge"]')).not.toBeNull();
  expect(q("#studio-wins-h")?.nextElementSibling?.textContent).toBe("2");
});

test("Merged today's crew keeps a Project role such as docs, in its kind's gel (MET-1065)", async () => {
  reads["/api/agents"] = {
    ...AGENTS,
    agents: [
      ...AGENTS.agents,
      { name: "writer", role: "docs", kind: "builder", harness: "claude-code", runs: [] },
      { name: "smoke", role: "smoke", kind: "qa", harness: "codex", runs: [] },
    ],
  };
  reads["/api/studio"] = {
    ...STUDIO,
    merges: [
      {
        pr: 170,
        key: "MET-70",
        title: "Docs for roles",
        mergedAt: ago(60_000),
        author: "smoke",
        roles: ["docs", "smoke", "docs"],
      },
    ],
  };
  await renderStudio();
  const win = qa('[data-slot="studio-win"]')[0];
  const crew = [
    ...(win?.querySelectorAll<HTMLElement>('.ml-auto [data-slot="agent-avatar"]') ?? []),
  ];
  // One avatar per role, the docs role kept.
  expect(crew).toHaveLength(2);
  expect(crew[0]?.innerHTML).toContain("--gel-backend");
  // The qa-kind author wears the qa gel, on its face and in the crew.
  expect(crew[1]?.innerHTML).toContain("--gel-qa");
  expect(win?.querySelector(':scope > [data-slot="agent-avatar"]')?.innerHTML).toContain(
    "--gel-qa",
  );
});

test("loading shows a skeleton per panel and no spinner", async () => {
  hang = new Set(["/api/board", "/api/studio", "/api/agents"]);
  await renderStudio();
  const view = q('section[aria-label="Studio"]');
  expect(view?.getAttribute("aria-busy")).toBe("true");
  expect(qa('[data-slot="skeleton"]').length).toBeGreaterThan(4);
  expect(q('[data-slot="spinner"]')).toBeNull();
  // One true line says what loads (MET-1067).
  expect(q('[data-slot="studio-in-flight"]')?.textContent).toContain("Reading the running order");
});

test("the empty states: nothing in flight, nothing finished yet, and no merges yet today", async () => {
  reads["/api/studio"] = { at: ago(0), lanes: [], merges: [] };
  await renderStudio();
  const flight = q('[data-slot="studio-in-flight"]');
  expect(flight?.textContent).toContain("Nothing in flight");
  // The Ready section lists the queue, so the In flight empty state names no count.
  expect(flight?.textContent).not.toContain("in Ready");
  expect(readyRows().map((r) => r.textContent)).toEqual([
    expect.stringContaining("MET-44"),
    expect.stringContaining("MET-45"),
  ]);
  // An old daemon sends no finished list: it reads as empty.
  expect(q('[data-slot="studio-finished"]')?.textContent).toContain("Nothing finished yet");
  expect(flight?.querySelector('a[href="#/board"]')?.textContent).toContain("GB");
  expect(q('[data-slot="studio-merged"]')?.textContent).toContain("No merges yet today");
});

test("a failed read names the failure with a retry, and the board error keeps the last good rows", async () => {
  failing = new Set(["/api/studio"]);
  reads["/api/board"] = { ...NEED_BOARD, error: "Linear answered 401" };
  await renderStudio();
  const faults = qa('[data-slot="studio-fault"]').map((f) => f.textContent ?? "");
  expect(faults.some((t) => t.includes("The Linear read failed: Linear answered 401."))).toBe(true);
  expect(faults.some((t) => t.includes("Last good read"))).toBe(true);
  expect(faults.some((t) => t.includes("The running order read failed"))).toBe(true);
  expect(faults.every((t) => t.includes("Retry"))).toBe(true);
  // The board's last good rows stay in view.
  expect(needRows()).toHaveLength(3);

  // A retry that succeeds clears the line and shows the lanes.
  failing = new Set();
  await act(async () => {
    [...qa('[data-slot="studio-fault"]')]
      .find((f) => f.textContent?.includes("running order"))
      ?.querySelector("button")
      ?.click();
  });
  await settle();
  expect(qa('[data-slot="studio-lane"]')).toHaveLength(4);
});

// --- the finish pass states (MET-1067) ------------------------------------------------

test("a board never read is not a clean day: the fault takes the Need you panel's frame", async () => {
  reads["/api/board"] = { fetchedAt: null, issues: [], error: "Linear answered 503" };
  await renderStudio();
  expect(q('[data-slot="studio-clean-day"]')).toBeNull();
  // Ready cannot know its queue either: it says it is not read, never "Ready is empty".
  expect(q('[data-slot="studio-ready"]')?.textContent).toContain("Not read yet");
  expect(q('[data-slot="studio-ready"]')?.textContent).not.toContain("Ready is empty");
  const fault = qa('[data-slot="studio-fault"]').find((f) =>
    f.textContent?.includes("The Linear read failed"),
  );
  expect(fault?.textContent).toContain("No good read yet.");
  // A shape and a word, in the panel's frame: never a stray line.
  expect(fault?.className).toContain("rounded-xl");
  // A failed read is not needs you or blocked: a cloud-off shape, never cue red.
  expect(fault?.querySelector('[data-slot="read-fault-icon"]')).not.toBeNull();
  expect(fault?.querySelector(".bg-error, .text-error-foreground")).toBeNull();
  expect(fault?.className).not.toMatch(/error|destructive|cue/);
  expect(fault?.querySelector("button")?.textContent).toContain("Retry");
});

test("a running order never read shows its fault once, and no skeleton under it", async () => {
  failing = new Set(["/api/studio"]);
  await renderStudio();
  const merged = q('[data-slot="studio-merged"]');
  expect(merged?.querySelector('[data-slot="skeleton"]')).toBeNull();
  // One failure reads once: the fault and its Retry stand under In flight only.
  const faults = qa('[data-slot="studio-fault"]').filter((f) =>
    f.textContent?.includes("The running order read failed"),
  );
  expect(faults).toHaveLength(1);
  expect(faults[0]?.className).toContain("rounded-xl");
  expect(faults[0]?.closest('[data-slot="studio-opening"]')).not.toBeNull();
  // The panels that read the same source say they are not read, with no second Retry.
  for (const slot of ["studio-merged", "studio-finished"]) {
    const note = q(`[data-slot="${slot}"] [data-slot="state-note"]`);
    expect(note?.textContent, slot).toContain("Not read yet");
    expect(q(`[data-slot="${slot}"]`)?.querySelector("button"), slot).toBeNull();
  }
});

test("each empty Studio panel shows the state note: a ring, a word, one line, and a way on", async () => {
  reads["/api/board"] = { fetchedAt: ago(0), issues: [] };
  reads["/api/studio"] = { at: ago(0), lanes: [], merges: [], finished: [] };
  await renderStudio();
  for (const slot of ["studio-in-flight", "studio-ready", "studio-finished", "studio-merged"]) {
    const note = q(`[data-slot="${slot}"] [data-slot="state-note"]`);
    expect(note, slot).not.toBeNull();
    expect(note?.querySelector('[data-slot="state-ring"]'), slot).not.toBeNull();
    // A word and a true line: two parts, never one lone muted sentence.
    expect(note?.querySelectorAll("p").length, slot).toBe(2);
  }
  // Ready names the way to fill it: the Board, with its G B keys.
  const link = q('[data-slot="studio-ready-open-board"]');
  expect(link?.getAttribute("href")).toBe("#/board");
  expect(link?.textContent).toContain("GB");
  // Cue red stays for needs you and blocked: no empty note wears it.
  expect(
    qa('[data-slot="state-note"] .bg-error, [data-slot="state-note"] .text-error-foreground'),
  ).toHaveLength(0);
});

test("only a settled live snapshot moves: the connect snapshot plays nothing, the next grows, advances and finishes", async () => {
  await renderStudio();
  // The connection's first studio event is its connect snapshot: no motion.
  await push("studio", STUDIO);
  expect(qa("[data-grow]")).toHaveLength(0);
  expect(qa("[data-advance], [data-landing], [data-new]")).toHaveLength(0);
  expect(finishedRows()).toHaveLength(5);

  const next: StudioSnapshot = {
    ...STUDIO,
    // MET-50 finished: its lane leaves In flight and it tops Recently finished (MET-1058).
    finished: [
      { key: "MET-50", title: "Board shows issues, agents and logs", state: "done", at: ago(0) },
      ...FINISHED.slice(0, 4),
    ],
    lanes: [
      { ...(STUDIO.lanes[1] as StudioSnapshot["lanes"][number]), stop: "review" },
      ...STUDIO.lanes.slice(2),
      {
        key: "MET-46",
        title: "Vault search ranks recent notes first",
        stop: "build",
        agent: "frontend",
        needsInput: false,
        blocked: false,
        stops: {},
        admittedAt: ago(0),
      },
    ],
    merges: [
      {
        pr: 164,
        key: "MET-51",
        title: "Pause keeps worktrees",
        mergedAt: ago(0),
        author: "backend",
        roles: ["backend"],
      },
      ...STUDIO.merges,
    ],
  };
  await push("studio", next);
  expect(lane("MET-46")?.hasAttribute("data-grow")).toBe(true);
  expect(lane("MET-40")?.hasAttribute("data-grow")).toBe(false);
  expect(lane("MET-40")?.hasAttribute("data-advance")).toBe(true);
  expect(lane("MET-38")?.hasAttribute("data-advance")).toBe(false);
  // The lane's progress rule advances to the new stop; the CSS transition carries it.
  expect(
    lane("MET-40")?.querySelector<HTMLElement>('[data-slot="studio-lane-fill"]')?.style.width,
  ).toBe("50%");
  expect(lane("MET-50")).toBeNull();
  expect(finishedRows()[0]?.textContent).toContain("MET-50");
  expect(finishedRows()[0]?.hasAttribute("data-new")).toBe(true);
  expect(finishedRows()[1]?.hasAttribute("data-new")).toBe(false);
  const top = qa('[data-slot="studio-win"]')[0];
  expect(top?.textContent).toContain("#164");
  expect(top?.hasAttribute("data-new")).toBe(true);

  // A later snapshot that only starts a run elsewhere keeps every motion that still plays.
  await push("studio", {
    ...next,
    lanes: next.lanes.map((l) => (l.key === "MET-38" ? { ...l, agent: "qa" } : l)),
  });
  expect(lane("MET-46")?.hasAttribute("data-grow")).toBe(true);
  expect(lane("MET-40")?.hasAttribute("data-advance")).toBe(true);
  expect(finishedRows()[0]?.hasAttribute("data-new")).toBe(true);
  expect(qa('[data-slot="studio-win"]')[0]?.hasAttribute("data-new")).toBe(true);

  // A lane sent back moves at once: its advance mark drops in the same render.
  await push("studio", {
    ...next,
    lanes: next.lanes.map((l) => (l.key === "MET-40" ? { ...l, stop: "build" } : l)),
  });
  expect(lane("MET-40")?.hasAttribute("data-advance")).toBe(false);
});

test("a loading skeleton is a still fill: the one ambient loop is the working ring (MET-1067)", async () => {
  hang = new Set(["/api/board", "/api/studio", "/api/agents"]);
  await renderStudio();
  const skeletons = qa('[data-slot="skeleton"]');
  expect(skeletons.length).toBeGreaterThan(4);
  for (const el of skeletons) expect(el.className).not.toMatch(/animate-/);
  // motion.md: "One ambient loop only: the working ring." No other animation repeats forever.
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const loops = code.split(/[;{}]/).filter((decl) => /\binfinite\b/.test(decl));
  expect(loops).toHaveLength(1);
  expect(loops[0]).toContain("ring-run");
  expect(css).not.toContain("@keyframes skeleton");
});

test("reduced motion shows each end state at once: the page rule stops every animation and transition", async () => {
  // happy-dom draws no frames, so the check is the stylesheet's own rule plus the end state
  // the markup already holds: a finished parent and a new win already top their lists.
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(block).toContain("animation-duration: 0.01ms !important");
  expect(block).toContain("transition-duration: 0.01ms !important");
  expect(block).toContain("animation-delay: 0s !important");
  expect(block).toContain("transition-delay: 0s !important");
  // The leaving mark ends hidden and the lane ends open, so the end states hold at 0.01 ms.
  expect(css).toMatch(/\.studio-leaving\s*{\s*animation:[^;]*forwards/);
  expect(css).toMatch(/studio-lane-grow[^}]*from[^}]*0fr[^}]*}[^}]*to[^}]*1fr/);
  // The finished row slides in from a visible default: no fill-mode holds it hidden.
  expect(css).toMatch(/\.studio-finished-row\[data-new\]\s*{\s*animation: studio-win-in [^;]*;/);
});

// --- Ready and Recently finished (MET-1058) ------------------------------------

test("a Project with 300 closed issues shows at most 5 Recently finished rows and no merged lane", async () => {
  const closed = Array.from({ length: 300 }, (_, n) =>
    issue(`MET-${1000 + n}`, n % 4 === 0 ? "Canceled" : "Done", { title: `Closed ${n}` }),
  );
  reads["/api/board"] = { ...NEED_BOARD, issues: [...NEED_BOARD.issues, ...closed] };
  // A snapshot from an older daemon may still hold a merged lane: Studio never shows it.
  reads["/api/studio"] = {
    ...STUDIO,
    lanes: [
      ...STUDIO.lanes,
      { ...(STUDIO.lanes[1] as StudioSnapshot["lanes"][number]), key: "MET-1000", stop: "merged" },
    ],
    finished: [
      ...FINISHED,
      { key: "MET-1001", title: "Closed 1", state: "done", at: ago(60 * 60 * minute) },
    ],
  };
  await renderStudio();
  const rows = finishedRows();
  expect(rows.length).toBeLessThanOrEqual(5);
  expect(
    rows.map((r) => r.querySelector('[data-slot="studio-finished-key"]')?.textContent),
  ).toEqual(["MET-31", "MET-30", "MET-29", "MET-28", "MET-27"]);
  expect(qa('[data-slot="studio-lane"][data-stop="merged"]')).toHaveLength(0);
  expect(qa('[data-slot="studio-lane"]')).toHaveLength(4);
  // Each row names its state in a word with its icon; Canceled is never the cue red.
  const canceled = rows[1]?.querySelector<HTMLElement>('[data-slot="studio-finished-state"]');
  expect(canceled?.textContent).toBe("Canceled");
  expect(canceled?.querySelector("svg")).not.toBeNull();
  expect(canceled?.className).not.toMatch(/error/);
  expect(rows[0]?.querySelector('[data-slot="studio-finished-state"]')?.textContent).toBe("Done");
  expect(rows[0]?.textContent).toContain("5m ago");
  // Show all opens the full history: the Board, with G B as its key hint.
  const all = q<HTMLAnchorElement>('[data-slot="studio-finished"] a[data-slot="studio-show-all"]');
  expect(all?.textContent).toContain("Show all");
  expect(all?.textContent).toContain("GB");
  expect(all?.getAttribute("href")).toBe("#/board");
});

test("Show all opens the Board with its Done rail open", async () => {
  await renderStudio();
  await act(async () => {
    q<HTMLAnchorElement>('a[data-slot="studio-show-all"]')?.click();
    location.hash = "#/board";
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(q(".board-grid")?.getAttribute("data-rails")).toBe("done");
});

test("Ready lists every Ready parent in Linear's manual order, and a row opens the issue", async () => {
  const ready = [
    issue("MET-70", "Ready", { sortOrder: 3 }),
    issue("MET-71", "Ready", { sortOrder: 1, priority: 3 }),
    issue("MET-72", "Ready", { sortOrder: 1, priority: 1 }),
    issue("MET-73", "Ready", { parentKey: "MET-72" }),
    ...Array.from({ length: 30 }, (_, n) =>
      issue(`MET-${200 + n}`, "Ready", { sortOrder: 10 + n }),
    ),
  ];
  reads["/api/board"] = { fetchedAt: ago(0), issues: ready };
  reads["/api/issues/MET-72"] = { issue: ready[2], description: "", doneWhen: [], parts: [] };
  await renderStudio();
  const keys = readyRows().map(
    (r) => r.querySelector('[data-slot="studio-ready-key"]')?.textContent,
  );
  expect(keys.slice(0, 3)).toEqual(["MET-72", "MET-71", "MET-70"]);
  expect(keys).toHaveLength(33);
  expect(keys).not.toContain("MET-73");
  // A row opens the issue pane over the Board, as the Need you rows do.
  await act(async () => {
    readyRows()[0]?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(
    document.querySelector('aside[aria-labelledby="detail-pane-title"]')?.textContent,
  ).toContain("MET-72");
});

test("Ready with no Ready parent shows the empty state note", async () => {
  reads["/api/board"] = { fetchedAt: ago(0), issues: [issue("MET-16", "Needs input")] };
  reads["/api/studio"] = { ...STUDIO, finished: [] };
  await renderStudio();
  expect(readyRows()).toHaveLength(0);
  expect(q('[data-slot="studio-ready"]')?.textContent).toContain("Ready is empty");
  expect(q('[data-slot="studio-finished"]')?.textContent).toContain("Nothing finished yet");
  // On a phone the one column reads Need you, In flight, Merged today, Team, Ready,
  // Recently finished: the DOM order is the column order (D-105).
  const order = qa(
    '[data-slot="studio-need-you"], [data-slot="studio-in-flight"], [data-slot="studio-ready"], [data-slot="studio-finished"], [data-slot="studio-team"], [data-slot="studio-merged"]',
  ).map((el) => el.dataset.slot);
  expect(order).toEqual([
    "studio-need-you",
    "studio-in-flight",
    "studio-merged",
    "studio-team",
    "studio-ready",
    "studio-finished",
  ]);
});

test("the main column holds Need you, In flight and Merged today; Ready and Recently finished sit in the side column under Team (QA C4)", async () => {
  // At 1280x800 the queue was a row under In flight, below the fold. The side column puts
  // it in the first view. Merged today moves to the main column, so the two columns stay
  // near one height and the rendered-page check first-viewport-column-overflow passes (D-105).
  await renderStudio();
  const grid = q('[data-slot="studio-grid"]');
  expect(grid?.className).toContain("min-[1180px]:grid-cols-[minmax(0,1fr)_300px]");
  const opening = q('[data-slot="studio-opening"]');
  expect(opening?.querySelector('[data-slot="studio-ready"]')).toBeNull();
  expect(opening?.querySelector('[data-slot="studio-finished"]')).toBeNull();
  expect(opening?.querySelector('[data-slot="studio-in-flight"]')).not.toBeNull();
  expect(opening?.querySelector('[data-slot="studio-merged"]')).not.toBeNull();
  const side = q('[data-slot="studio-side"]');
  expect(side?.className).toContain("min-[1180px]:col-start-2");
  const order = [...(side?.querySelectorAll("section[data-slot]") ?? [])].map((el) =>
    el.getAttribute("data-slot"),
  );
  expect(order).toEqual(["studio-team", "studio-ready", "studio-finished"]);
  expect([...(grid?.children ?? [])].map((el) => el.getAttribute("data-slot"))).toEqual([
    "studio-opening",
    "studio-side",
  ]);
});

test("a Ready parent already in flight leaves the queue, and the meta counts it (finish review)", async () => {
  reads["/api/board"] = {
    fetchedAt: ago(0),
    issues: [issue("MET-50", "Ready"), issue("MET-71", "Ready")],
  };
  await renderStudio();
  // STUDIO runs MET-50 in a lane, so the next pick is MET-71.
  expect(
    readyRows().map((r) => r.querySelector('[data-slot="studio-ready-key"]')?.textContent),
  ).toEqual(["MET-71"]);
  expect(q('[data-slot="studio-ready"]')?.textContent).toContain(
    "1 issue · next pick first · 1 already in flight",
  );
  // The meta wraps in the 300 px side column, never runs past it.
  const meta = [...(q('[data-slot="studio-ready"]')?.querySelectorAll("span") ?? [])].find((el) =>
    el.textContent?.startsWith("1 issue"),
  );
  expect(meta?.className).not.toContain("whitespace-nowrap");
});

test("Ready counts parents and names the Ready parts the Board also lists (QA C1)", async () => {
  reads["/api/board"] = {
    fetchedAt: ago(0),
    issues: [
      issue("MET-70", "Ready"),
      issue("MET-71", "Ready"),
      issue("MET-73", "Ready", { parentKey: "MET-70" }),
    ],
  };
  await renderStudio();
  expect(readyRows()).toHaveLength(2);
  expect(q('[data-slot="studio-ready"]')?.textContent).toContain(
    "2 issues · next pick first · 1 part runs with its parent",
  );
});

// --- All projects (MET-411, D-075) --------------------------------------------

const TWO_PROJECTS = {
  projects: [
    { name: "api", repos: ["/work/api"], workingRepo: "/work/api", state: "running" },
    { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "running" },
  ],
};

/** The toggle trigger for "All projects". */
const allTab = () => qa('[data-slot="tabs-trigger"]').find((t) => t.textContent === "All projects");
const projectTab = () =>
  qa('[data-slot="tabs-trigger"]').find((t) => t.textContent !== "All projects");

async function renderAllProjects(): Promise<void> {
  reads["/api/projects"] = TWO_PROJECTS;
  await renderStudio();
  await act(async () => {
    allTab()?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

test("the Studio home toggles to All projects with 'a' on a clean board, and back", async () => {
  reads["/api/projects"] = TWO_PROJECTS;
  reads["/api/board"] = CLEAN_BOARD;
  reads["/api/studio"] = { at: ago(0), lanes: [], merges: [] };
  await renderStudio();
  // The toggle shows with two or more Projects, naming the selected Project.
  expect(q('[data-slot="studio-scope"]')?.textContent).toContain("api");
  expect(q('[data-slot="studio-scope"]')?.textContent).toContain("All projects");
  expect(q('[data-slot="all-projects"]')).toBeNull();
  // The shell's view entrance covers the first mount; the scope plays its own only on a swap.
  expect(q('[data-slot="studio-scope-view"]')?.className).not.toContain("animate-chat-entry");
  await key("a");
  expect(q('[data-slot="all-projects"]')).not.toBeNull();
  expect(q('[data-slot="studio-scope-view"]')?.className).toContain(
    "motion-safe:animate-chat-entry",
  );
  // With one Project there is nothing to gather, and the view shows that one Project.
  expect(qa('[data-slot="all-project"]')).toHaveLength(2);
  expect(qa('[data-slot="all-project"]').map((s) => s.getAttribute("data-project"))).toEqual([
    "api",
    "web",
  ]);
  expect(q('[data-slot="studio-clean-day"]')?.textContent).toContain("Nothing needs you");
  await key("a");
  expect(q('[data-slot="all-projects"]')).toBeNull();
  expect(projectTab()?.hasAttribute("data-active")).toBe(true);
});

test("'a' toggles All projects even when row 1 has an Answer action, and never answers", async () => {
  reads["/api/projects"] = TWO_PROJECTS;
  await renderStudio();
  // Row 1 is a Needs input issue with an Answer action.
  expect(needRows()[0]?.querySelector('[data-action="answer"]')).not.toBeNull();
  const asked: string[] = [];
  const onFocus = () => asked.push("focus");
  addEventListener(QUESTION_FOCUS_EVENT, onFocus);
  await key("a");
  expect(q('[data-slot="all-projects"]')).not.toBeNull();
  await key("a");
  expect(q('[data-slot="all-projects"]')).toBeNull();
  expect(projectTab()?.hasAttribute("data-active")).toBe(true);
  removeEventListener(QUESTION_FOCUS_EVENT, onFocus);
  // Nothing answered: no question focus, no navigation, no new tab.
  expect(asked).toEqual([]);
  expect(location.hash).not.toContain("coordinator");
  expect(opened).toEqual([]);
});

test("All projects merges the Needs you rows across Projects, each tagged with its Project", async () => {
  scoped["/api/projects/api/board"] = {
    fetchedAt: ago(0),
    issues: [issue("MET-16", "Needs input", { updatedAt: ago(21 * minute) })],
  };
  scoped["/api/projects/web/board"] = {
    fetchedAt: ago(0),
    issues: [
      issue("MET-52", "In Review", {
        parentKey: "MET-50",
        blocked: "touches protected paths",
        updatedAt: ago(12 * minute),
      }),
    ],
  };
  await renderAllProjects();
  const rows = qa('[data-slot="studio-need-row"]');
  expect(rows.map((r) => r.getAttribute("data-issue"))).toEqual(["MET-16", "MET-52"]);
  const tags = rows.map((r) => r.querySelector('[data-slot="need-tag"]')?.textContent);
  expect(tags).toEqual(["api", "web"]);
  // The merged rows take no single-letter keys: 'a' stays with the toggle.
  expect(rows[0]?.querySelector('[data-slot="kbd-group"]')).toBeNull();
  // The oldest wait spans the Projects.
  expect(q('[data-slot="studio-need-you"]')?.textContent).toContain("oldest waits 21m");
  // The header pill counts what the view lists, so the two numbers agree.
  expect(q("[data-needs-pill]")?.textContent).toContain("2");
  // 'a' always toggles, so its hint always shows.
  expect(q('[data-slot="studio-scope"]')?.textContent).toContain("toggles");
  await key("a");
  expect(q('[data-slot="studio-scope"]')?.textContent).toContain("toggles");
});

test("opening an All projects row switches to its Project and opens the issue", async () => {
  // web holds its own blocked issue, distinct from the api fixture's MET-52.
  const met53 = issue("MET-53", "In Review", {
    parentKey: "MET-50",
    blocked: "touches protected paths",
    updatedAt: ago(12 * minute),
  });
  scoped["/api/projects/web/board"] = { fetchedAt: ago(0), issues: [met53] };
  reads["/api/issues/MET-53"] = { issue: met53, description: "", doneWhen: [], parts: [] };
  await renderAllProjects();
  const row = qa('[data-slot="studio-need-row"]').find(
    (r) => r.getAttribute("data-issue") === "MET-53",
  );
  await act(async () => {
    row?.querySelector<HTMLButtonElement>('[data-action="open-issue"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  await settle();
  // The switch happened, and the issue's detail opened over that Project's board.
  expect(location.hash).toBe("#/p/web/board");
  expect(
    document.querySelector('aside[aria-labelledby="detail-pane-title"]')?.textContent,
  ).toContain("Issue MET-53");
});

test("Projects named like Object members render their own lanes, never a prototype's", async () => {
  const names = ["__proto__", "constructor", "toString"];
  reads["/api/projects"] = {
    projects: names.map((name) => ({
      name,
      repos: [`/work/${name}`],
      workingRepo: `/work/${name}`,
      state: "running",
    })),
  };
  await renderStudio();
  await act(async () => {
    allTab()?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(q('[data-slot="all-projects"]')).not.toBeNull();
  expect(qa('[data-slot="all-project"]').map((s) => s.getAttribute("data-project"))).toEqual(names);
});

test("a Project in setup names its state in words on its lane head, never as a fault", async () => {
  reads["/api/projects"] = {
    projects: [
      TWO_PROJECTS.projects[0],
      { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "setup" },
    ],
  };
  await renderStudio();
  await act(async () => {
    allTab()?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  const lane = (name: string) =>
    qa('[data-slot="all-project"]').find((s) => s.getAttribute("data-project") === name);
  expect(lane("web")?.querySelector('[data-slot="all-setup"]')?.textContent).toBe("Setup");
  expect(lane("api")?.querySelector('[data-slot="all-setup"]')).toBeNull();
});

test("one Project unavailable: its lane shows the error and the rest render", async () => {
  failing = new Set(["/api/projects/web/studio"]);
  await renderAllProjects();
  const web = qa('[data-slot="all-project"]').find((s) => s.getAttribute("data-project") === "web");
  const api = qa('[data-slot="all-project"]').find((s) => s.getAttribute("data-project") === "api");
  expect(web?.querySelector('[data-slot="studio-fault"]')?.textContent).toContain(
    "The running order read failed: the daemon is restarting",
  );
  // The failed lane keeps its retry, and the other Project's lanes render.
  expect(web?.querySelector('[data-slot="studio-fault"] button')?.textContent).toContain("Retry");
  // With no good read, the lane shows the error alone: a skeleton would claim it still loads.
  expect(web?.querySelector('[data-slot="flight-skeleton"]')).toBeNull();
  expect(api?.querySelectorAll('[data-slot="studio-lane"]').length).toBeGreaterThan(0);

  // A retry that succeeds clears the line and shows the lane.
  failing = new Set();
  await act(async () => {
    web?.querySelector<HTMLButtonElement>('[data-slot="studio-fault"] button')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(
    qa('[data-slot="all-project"]')
      .find((s) => s.getAttribute("data-project") === "web")
      ?.querySelectorAll('[data-slot="studio-lane"]').length,
  ).toBeGreaterThan(0);
});

test("a fresh view shows the wait from the snapshot, with no wait line in the log", async () => {
  // web runs with nothing admitted; its snapshot carries the scheduler's live admission view.
  // The log holds 500 newer lines and no wait line: the view reads no log at all (MET-446).
  scoped["/api/projects/web/studio"] = {
    at: ago(0),
    lanes: [],
    merges: [],
    slotWait: { holders: ["api"] },
  };
  scoped["/api/projects/web/board"] = {
    fetchedAt: ago(0),
    issues: [issue("MET-90", "Ready")],
  };
  reads["/api/logs"] = {
    lines: Array.from({ length: 500 }, (_, i) => ({
      seq: i + 1,
      at: ago(0),
      source: "loop",
      level: "info",
      text: `api: line ${i + 1}`,
    })),
  };
  await renderAllProjects();
  const web = () =>
    qa('[data-slot="all-project"]').find((s) => s.getAttribute("data-project") === "web");
  expect(web()?.querySelector('[data-slot="all-wait"]')?.textContent).toBe(
    "web waits, api is building",
  );
  // A later snapshot with no slotWait clears the line: a slot came free.
  await push("studio", { project: "web", at: ago(0), lanes: [], merges: [] });
  await settle();
  expect(web()?.querySelector('[data-slot="all-wait"]')).toBeNull();
});

test("a wait line in the log with no slotWait in the snapshot shows no wait line", async () => {
  // The log line is history; only the snapshot's live admission view counts (MET-446).
  scoped["/api/projects/web/studio"] = { at: ago(0), lanes: [], merges: [] };
  scoped["/api/projects/web/board"] = {
    fetchedAt: ago(0),
    issues: [issue("MET-90", "Ready")],
  };
  reads["/api/logs"] = {
    lines: [
      { seq: 7, at: ago(1), source: "loop", level: "info", text: "web waits, api is building" },
    ],
  };
  await renderAllProjects();
  expect(q('[data-slot="all-wait"]')).toBeNull();
  // A live snapshot that starts a wait shows it.
  await push("studio", {
    project: "web",
    at: ago(0),
    lanes: [],
    merges: [],
    slotWait: { holders: ["api", "docs"] },
  });
  await settle();
  expect(q('[data-slot="all-wait"]')?.textContent).toBe("web waits, api, docs are building");
});

test("a failed board read is not a clean day: the panel names the failure with one Retry", async () => {
  // web's board read fails; its studio is empty, so there are no rows to show. The other
  // Project's board is clean, so nothing needs you is otherwise true.
  reads["/api/board"] = CLEAN_BOARD;
  failing = new Set(["/api/projects/web/board"]);
  scoped["/api/projects/web/studio"] = { at: ago(0), lanes: [], merges: [] };
  await renderAllProjects();
  expect(q('[data-slot="studio-clean-day"]')).toBeNull();
  const fault = q('[data-slot="studio-fault"]');
  expect(fault?.textContent).toContain("The board read failed for web: the daemon is restarting");
  expect(fault?.querySelector("button")?.textContent).toContain("Retry");

  // A retry that succeeds clears the line: the clean day can then show.
  failing = new Set();
  await act(async () => {
    fault?.querySelector<HTMLButtonElement>("button")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(q('[data-slot="studio-fault"]')).toBeNull();
  expect(q('[data-slot="studio-clean-day"]')?.textContent).toContain("Nothing needs you");
});
