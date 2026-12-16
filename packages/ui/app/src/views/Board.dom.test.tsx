// The Board (MET-328): column heads with hairlines instead of boxes, the Backlog and Done
// rails with their [ and ] keys, the Studio card with its avatar row, prio mark and size
// badge, the prototype empty states, and the card travel a state change in the board data
// starts — with its rollback and the closed-rail ghost. The daemon is stubbed like
// App.dom.test.tsx: fixed JSON for the reads, and a stream the tests push frames into.
// happy-dom draws no layout and no frames, so the travel tests give every card a
// deterministic rect (by column and place in its list) and watch the Web Animations calls.

import { readFileSync } from "node:fs";
import type { StudioSnapshot } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";
import { MOVE_ISSUE_EVENT } from "../components/board/signals.ts";
import { holdOpenRail } from "../components/coordinator-thread.tsx";

const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
const minute = 60_000;
// A fixed local daytime clock: the fixtures and the render both read it, so "today" never
// changes between them and the Done rail test cannot fail just after midnight.
const NOW = new Date(2026, 11, 2, 13, 0, 0, 0);
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const ahead = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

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
          stopping: false,
        },
      ],
    },
    { name: "frontend", role: "frontend", harness: "claude-code", runs: [] },
    { name: "reviewer", role: "reviewer", harness: "codex", runs: [] },
    {
      name: "qa",
      role: "qa",
      harness: "codex",
      runs: [
        {
          issueKey: "MET-50",
          title: "Board shows issues, agents and logs",
          startedAt: ago(5 * minute),
          budgetMs: 30 * minute,
          tokens: 41_200,
          stopping: false,
          harness: "codex",
        },
      ],
    },
  ],
  lastPollAt: null,
  maxConcurrent: 3,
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

const BOARD = {
  fetchedAt: ago(0),
  issues: [
    issue("MET-16", "Needs input", {
      priority: 2,
      size: "M",
      agent: "coordinator",
      updatedAt: ago(21 * minute),
    }),
    issue("MET-52", "In Review", {
      size: "S",
      agent: "reviewer",
      blocked: "touches protected paths",
      updatedAt: ago(12 * minute),
    }),
    issue("MET-27", "Backlog", { size: "M" }),
    issue("MET-29", "Backlog"),
    issue("MET-30", "Backlog", { size: "S" }),
    issue("MET-44", "Ready", { priority: 2, size: "S" }),
    issue("MET-45", "Ready", { size: "S", blockedBy: ["MET-44"] }),
    issue("MET-46", "Ready", { size: "S" }),
    issue("MET-41", "In Progress", { priority: 1, size: "S", agent: "backend" }),
    issue("MET-42", "In Progress", { size: "M", agent: "frontend" }),
    issue("MET-48", "In Progress", { size: "S", parentKey: "MET-47" }),
    issue("MET-50", "In Review", { priority: 2, size: "M", agent: "qa" }),
    issue("MET-39", "In Review", { size: "S", parentKey: "MET-38" }),
    issue("MET-35", "Done"),
    issue("MET-34", "Done"),
    issue("MET-33", "Done", { size: "L" }),
  ],
};

const STUDIO: StudioSnapshot = {
  at: ago(0),
  lanes: [],
  merges: [
    {
      pr: 35,
      key: "MET-35",
      title: "harnessd pause stops all agents",
      mergedAt: ago(38 * minute),
      author: "backend",
      roles: ["coordinator", "backend", "reviewer", "qa"],
    },
    {
      pr: 34,
      key: "MET-34",
      title: "Auto-merge when CI is green",
      mergedAt: ago(64 * minute),
      author: "frontend",
      roles: ["coordinator", "frontend"],
    },
  ],
};

const MET_41 = BOARD.issues.find((i) => i.key === "MET-41");

let reads: Record<string, unknown>;
/** A read path the stub never answers, so its view stays loading. */
let hang: Set<string>;
/** A read path the stub answers 503. */
let failing: Set<string>;
/** When set, the next move POST answers only when the holder releases it, so the test
 *  can watch the optimistic render commit before the route answers. */
let writes: Record<string, unknown> = {};
let moveGate: Promise<Response> | undefined;
/** The POST calls the app made, in order (MET-393). */
let posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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
  const raw = url.replace(/^https?:\/\/[^/]+/, "");
  // A Project's scoped read answers with the legacy read unless the test sets its own (MET-461).
  const scoped = /^\/api\/projects\/[^/]+(\/.*)$/.exec(raw)?.[1];
  const path = raw in reads || scoped === undefined ? raw : `/api${scoped}`;
  if (init?.method === "POST") {
    posts.push({ path, body: JSON.parse(String(init.body ?? "{}")) });
    if (path in writes) return json(writes[path]);
  }
  if (path.includes("/move") && moveGate !== undefined) {
    const gate = moveGate;
    moveGate = undefined;
    return gate;
  }
  if (hang.has(path)) return new Promise<Response>(() => {});
  if (failing.has(path)) return json({ message: "the daemon is restarting" }, 503);
  return json(reads[path] ?? {});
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

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Only Date is faked, so timers and frames still run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  reads = {
    "/api/agents": AGENTS,
    "/api/board": BOARD,
    "/api/studio": STUDIO,
    "/api/coordinator/messages": { threadId: "t", version: 1, items: [] },
    "/api/coordinator/state": { state: "idle", openCount: 0 },
    "/api/issues/MET-41": {
      issue: MET_41,
      description: "The board shows issues and logs.",
      doneWhen: [{ text: "GET /api/board returns open issues", checked: true }],
      parts: [],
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
  hang = new Set();
  posts = [];
  writes = {};
  failing = new Set();
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  location.hash = "#/board";
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  location.hash = "";
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderBoard(): Promise<void> {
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

/** One raw keydown on the window, as the app's own key handlers hear it. */
async function key(k: string, extra: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...extra }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const q = <T extends Element = HTMLElement>(sel: string) =>
  container?.querySelector<T & HTMLElement>(sel) ?? null;
const qa = (sel: string) => [...(container?.querySelectorAll<HTMLElement>(sel) ?? [])];
const board = () => q('[data-slot="board"]');
const col = (id: string) => q(`section[data-col="${id}"]`);
const rail = (id: string) => q<HTMLButtonElement>(`button[data-rail="${id}"]`);

// --- the deterministic layout the travel tests measure ---------------------------

/** Each column's x place, so a card's rect says which column it is in. */
const COLUMN_X: Record<string, number> = {
  "needs-you": 0,
  backlog: 240,
  ready: 480,
  "in-progress": 720,
  "in-review": 960,
  done: 1200,
};

/** A rect for every card: its column's x, and its place in its list as the y. Elements
 *  that are not cards get a zero rect, so the grid and the rails sit at the origin. */
const rectOf = (el: Element): DOMRect => {
  const key = (el as HTMLElement).dataset?.issueKey;
  // A rail sits at its column's x; the ghost shows where it landed, on the Backlog rail.
  const railId = (el as HTMLElement).dataset?.rail;
  if (railId !== undefined) return new DOMRect(COLUMN_X[railId] ?? -1, 0, 56, 600);
  if (el.hasAttribute("data-ghost")) return new DOMRect(COLUMN_X.backlog ?? -1, 0, 280, 80);
  if (key === undefined) return new DOMRect(0, 0, 0, 0);
  // A flight clone in the air shows half way between Ready and In Progress.
  if (el.hasAttribute("data-flight")) return new DOMRect(600, 40, 280, 80);
  const column = el.closest("[data-col]")?.getAttribute("data-col") ?? "";
  const index = Array.from(el.parentElement?.children ?? []).indexOf(el);
  return new DOMRect(COLUMN_X[column] ?? -1, 40 + index * 100, 280, 80);
};

/** Installs the deterministic rects. The caller restores the real ones when done. */
function stubRects(): () => void {
  const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    return rectOf(this);
  });
  return () => spy.mockRestore();
}

/** Stubs the Web Animations API, so the FLIP's calls are observable and inert. */
function spyAnimate(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => {
    // A flight that stays in the air until the code cancels it.
    const flight = {
      onfinish: null as (() => void) | null,
      oncancel: null as (() => void) | null,
      cancel() {
        flight.oncancel?.();
      },
    };
    return flight as never;
  });
}

/** The animate calls one card started, by the element each call ran on. */
const flightsOf = (spy: ReturnType<typeof vi.spyOn>, key: string): unknown[][] =>
  spy.mock.calls.filter(
    (_call: unknown[], i: number) =>
      (spy.mock.contexts[i] as HTMLElement | undefined)?.dataset?.issueKey === key,
  );

/** Stubs the reduced-motion media query only; every other query keeps the real answer. */
function stubReducedMotion(on: boolean): () => void {
  const real = window.matchMedia.bind(window);
  const spy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
    query.includes("prefers-reduced-motion")
      ? ({
          matches: on,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        } as unknown as MediaQueryList)
      : real(query),
  );
  return () => spy.mockRestore();
}

/** A native drag event, with the dataTransfer the handlers read. */
function dragEvent(type: string): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      setData: () => undefined,
      dropEffect: "move",
      effectAllowed: "move",
    },
  });
  return event;
}

// --- the board's own look and keys -----------------------------------------------

test("the board draws heads with hairlines, no column boxes, and closed rails on each load", async () => {
  await renderBoard();

  // The grid names its rail state; every column is a head with a hairline under it, never
  // a filled box with a border.
  expect(board()?.getAttribute("data-rails")).toBe("closed");
  const ready = col("ready");
  expect(ready?.className).not.toContain("border");
  expect(ready?.className).not.toContain("bg-card");
  expect(ready?.querySelector("h2")?.className).toContain("border-b");
  expect(ready?.querySelector('[data-slot="col-count"]')?.textContent).toBe("3");
  // Needs you keeps the cue tint and its cue lamp, with the cue hairline.
  const needs = col("needs-you");
  expect(needs?.className).toContain("bg-(--cue-ground)");
  expect(needs?.querySelector("h2")?.className).toContain("border-b-(--cue-line)");
  expect(needs?.querySelector("h2")?.textContent).toContain("Needs you");
  expect(needs?.querySelector("h2 [data-slot='cue-lamp']")).not.toBeNull();

  // Backlog and Done are rails: buttons with their count and key, both closed.
  const backlog = rail("backlog");
  expect(backlog?.getAttribute("aria-expanded")).toBe("false");
  expect(backlog?.getAttribute("aria-keyshortcuts")).toBe("[");
  expect(backlog?.getAttribute("aria-label")).toBe("Backlog, 3 issues. Expand ([)");
  expect(backlog?.querySelector('[data-slot="rail-count"]')?.textContent).toBe("3");
  expect(rail("done")?.getAttribute("aria-label")).toBe("Done, 3 issues. Expand (])");
  // The css carries the prototype grid: 210 px columns closed, 190 and 160 open, and the
  // mobile rule with 252 px columns and the snap.
  expect(css).toMatch(
    /\.board-grid\s*{\s*[^}]*grid-template-columns:\s*minmax\(210px, 1fr\) 56px repeat\(3, minmax\(210px, 1fr\)\) 56px/s,
  );
  expect(css).toMatch(
    /\.board-grid\[data-rails="backlog"\]\s*{[^}]*minmax\(190px, 1fr\) minmax\(190px, 1fr\)/s,
  );
  expect(css).toMatch(
    /\.board-grid\[data-rails="both"\]\s*{[^}]*repeat\(6, minmax\(160px, 1fr\)\)/s,
  );
  expect(css).toMatch(
    /max-width: 767\.98px\)\s*{\s*[^@]*\.board-grid\s*{[^}]*252px 56px 252px 252px 252px 56px/s,
  );
  expect(css).toMatch(/scroll-snap-type: x mandatory/);
});

test("[ and ] toggle the rails, and a click on a rail toggles it too; a fresh load starts closed", async () => {
  await renderBoard();
  expect(qa("section[data-col]").map((c) => c.getAttribute("data-col"))).toEqual([
    "needs-you",
    "ready",
    "in-progress",
    "in-review",
  ]);

  // [ opens Backlog: the rail becomes a column with its own head, and the grid follows.
  await key("[");
  expect(board()?.getAttribute("data-rails")).toBe("backlog");
  expect(rail("backlog")).toBeNull();
  expect(col("backlog")?.querySelector("h2")?.textContent).toContain("Backlog");
  expect(col("backlog")?.querySelector('[data-slot="col-count"]')?.textContent).toBe("3");
  await key("[");
  expect(board()?.getAttribute("data-rails")).toBe("closed");

  // ] opens Done, with its own column and head; a click on the rail does the same.
  await key("]");
  expect(board()?.getAttribute("data-rails")).toBe("done");
  expect(col("done")?.querySelector("h2")?.textContent).toContain("Done");
  // Both open share the six-column grid.
  await key("[");
  expect(board()?.getAttribute("data-rails")).toBe("both");
  await key("[");
  await key("]");

  // A click on the Done rail expands it, and a second press of ] would close it.
  await act(async () => {
    rail("done")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(board()?.getAttribute("data-rails")).toBe("done");
  expect(qa("section[data-col]").map((c) => c.getAttribute("data-col"))).toContain("done");

  // A fresh load starts with both rails closed: the state never persists.
  await act(async () => {
    root?.unmount();
  });
  await renderBoard();
  expect(board()?.getAttribute("data-rails")).toBe("closed");
  expect(rail("backlog")).not.toBeNull();
  expect(rail("done")).not.toBeNull();
});

test("Studio's Show all signal opens the Done rail once, and the next load starts closed (MET-1058)", async () => {
  holdOpenRail("done");
  await renderBoard();
  expect(board()?.getAttribute("data-rails")).toBe("done");
  expect(col("done")?.querySelector("h2")?.textContent).toContain("Done");
  expect(rail("backlog")).not.toBeNull();

  // The signal is one-shot: the next load reads nothing and both rails start closed.
  await act(async () => {
    root?.unmount();
  });
  await renderBoard();
  expect(board()?.getAttribute("data-rails")).toBe("closed");
});

test("a normal Board load with no signal keeps both rails closed", async () => {
  await renderBoard();
  expect(board()?.getAttribute("data-rails")).toBe("closed");
  expect(rail("done")?.getAttribute("aria-expanded")).toBe("false");
});

test("the rail keys never fire from a text field, with a modifier, or while a dialog is open", async () => {
  await renderBoard();
  // A text field with focus swallows the key.
  const input = document.createElement("input");
  document.body.appendChild(input);
  input.focus();
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
  });
  expect(board()?.getAttribute("data-rails")).toBe("closed");
  input.remove();

  // A held modifier (here Cmd) means the key is not the board's.
  await key("[", { metaKey: true });
  await key("]", { ctrlKey: true });
  await key("[", { altKey: true });
  expect(board()?.getAttribute("data-rails")).toBe("closed");

  // Any open dialog, such as the palette or the New issue dialog, holds the keys.
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.appendChild(dialog);
  await key("[");
  await key("]");
  expect(board()?.getAttribute("data-rails")).toBe("closed");
  dialog.remove();
  await key("[");
  expect(board()?.getAttribute("data-rails")).toBe("backlog");
});

// --- the Studio card --------------------------------------------------------------

test("each card shows the avatar row, the held or elapsed time, the prio mark and the size badge", async () => {
  await renderBoard();

  // MET-41 runs on backend: the character at 20 px, the name, the elapsed time.
  const working = q('li[data-issue-key="MET-41"]');
  expect(working?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "working",
  );
  expect(working?.querySelector('[data-slot="card-foot"]')?.textContent).toContain("backend");
  expect(working?.querySelector('[data-slot="card-foot"]')?.textContent).toContain("14m");
  // Urgent and High carry the prototype mark; the tag is the size.
  expect(working?.querySelector('[data-slot="prio"]')?.textContent).toContain("Urgent");
  expect(working?.querySelector('[data-slot="prio"] [data-slot="prio-bars"]')).not.toBeNull();
  expect(working?.querySelector('[data-slot="size-tag"]')?.textContent).toBe("S");
  // The top row keeps the card menu's slot free, so the menu never covers the size tag.
  expect(working?.querySelector('[data-slot="card-top"]')?.className).toContain("pr-6");

  // MET-50 is held on Codex: the limited face and the resume time.
  const held = q('li[data-issue-key="MET-50"]');
  expect(held?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "limited",
  );
  expect(held?.querySelector('[data-slot="card-time"]')?.textContent).toMatch(
    /^Held until \d\d:\d\d$/,
  );
  // The held time is in the sans face, as the prototype sets it (MET-1067).
  expect(held?.querySelector('[data-slot="card-time"]')?.className).not.toContain("font-mono");

  // A card with an agent but no live run shows the row with no time text.
  const idle = q('li[data-issue-key="MET-42"]');
  expect(idle?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "idle",
  );
  expect(idle?.querySelector('[data-slot="card-time"]')).toBeNull();

  // Needs you cards show the waiting face and the why line, with no time text.
  const asking = q('li[data-issue-key="MET-16"]');
  expect(asking?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "needs_you",
  );
  expect(asking?.querySelector('[data-slot="card-time"]')).toBeNull();
  // MET-16 has no loop record: the no-record line, and no next step (MET-440).
  expect(asking?.querySelector('[data-slot="card-why"]')?.textContent).toBe(
    "Needs input. No reason recorded; read the issue comments.",
  );
  expect(asking?.querySelector('[data-slot="card-next"]')).toBeNull();
  expect(document.body.textContent).not.toContain("answer in Linear");
  const blocked = q('li[data-issue-key="MET-52"]');
  expect(blocked?.querySelector('[data-slot="card-why"]')?.textContent).toContain(
    "Blocked: touches protected paths",
  );
  expect(blocked?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "blocked",
  );

  // No agent, but a note the data carries: the prototype note line.
  const part = q('li[data-issue-key="MET-48"]');
  expect(part?.querySelector('[data-slot="agent-avatar"]')).toBeNull();
  expect(part?.querySelector('[data-slot="card-note"]')?.textContent).toContain("Part of MET-47");
  const waits = q('li[data-issue-key="MET-45"]');
  expect(waits?.querySelector('[data-slot="card-note"]')?.textContent).toContain("Waits on MET-44");

  // High keeps its third bar dimmed; no other priority shows a mark at all.
  const high = q('li[data-issue-key="MET-44"]');
  expect(high?.querySelector('[data-slot="prio"]')?.className).toContain("prio--high");
  expect(q('li[data-issue-key="MET-46"] [data-slot="prio"]')).toBeNull();
  // The Done rail is closed, so its cards wait behind it: ] shows the L badge too.
  await key("]");
  expect(q('li[data-issue-key="MET-33"] [data-slot="size-tag"]')?.textContent).toBe("L");

  // The title clamps at three lines, and the whole title stays in the accessible name.
  const title = working?.querySelector<HTMLElement>('[data-slot="card-title"]');
  expect(title?.className).toContain("line-clamp-3");
  expect(title?.textContent).toBe("Issue MET-41");
});

test("the empty states: Needs you shows the won reviewer, and every other column its state note", async () => {
  reads["/api/board"] = { fetchedAt: ago(0), issues: [issue("MET-44", "Ready")] };
  await renderBoard();

  const needs = col("needs-you");
  expect(needs?.querySelector('[data-slot="board-won"]')?.textContent).toContain(
    "Nothing waits on you",
  );
  expect(needs?.querySelector('[data-slot="board-won"]')?.textContent).toContain(
    "New blocks and questions land here first.",
  );
  expect(
    needs
      ?.querySelector('[data-slot="board-won"] [data-slot="agent-avatar"]')
      ?.getAttribute("data-state"),
  ).toBe("won");
  // Every other empty column shows the state note (MET-1067): the ring, the word and
  // what lands there, never a lone muted line.
  expect(col("in-progress")?.textContent).toContain("No issues here");
  expect(col("in-review")?.textContent).toContain("No issues here");
  const note = col("in-review")?.querySelector(
    '[data-slot="board-col-empty"] [data-slot="state-note"]',
  );
  expect(note?.querySelector('[data-slot="state-ring"]')).not.toBeNull();
  expect(note?.textContent).toContain("An open PR waits here for review and QA.");
  expect(col("in-progress")?.textContent).toContain("A picked issue runs here.");
  // An empty rail says 0.
  expect(rail("backlog")?.getAttribute("aria-label")).toBe("Backlog, 0 issues. Expand ([)");
  expect(rail("done")?.querySelector('[data-slot="rail-count"]')?.textContent).toBe("0");
});

test("a card's menu shows on touch and has a 44 px hit area there (MET-1067 audit)", async () => {
  await renderBoard();
  const trigger = q('button[aria-label="Actions for MET-41"]');
  // Touch has no hover: the trigger shows at once on a coarse pointer.
  expect(trigger?.className).toContain("pointer-coarse:opacity-100");
  expect(trigger?.className).toContain("pointer-coarse:after:min-h-11");
  expect(trigger?.className).toContain("pointer-coarse:after:min-w-11");
});

test("the Done rail stacks the faces of today's merge authors", async () => {
  await renderBoard();
  const stack = qa('button[data-rail="done"] [data-slot="agent-avatar"]');
  expect(stack.map((face) => face.getAttribute("data-state"))).toEqual(["won", "won"]);
  // The backlog rail has no stack: the prototype shows none there.
  expect(qa('button[data-rail="backlog"] [data-slot="agent-avatar"]')).toHaveLength(0);
});

test("loading shows a skeleton and no spinner; a failed first read shows the error with Retry", async () => {
  hang = new Set(["/api/board"]);
  await renderBoard();
  expect(q('section[aria-label="Board"]')?.getAttribute("aria-busy")).toBe("true");
  expect(qa('[data-slot="skeleton"]').length).toBeGreaterThan(4);
  expect(q('[data-slot="spinner"]')).toBeNull();
  // One true line says what loads (MET-1067).
  expect(q('[data-slot="board-reading"]')?.textContent).toBe("Reading the board from Linear");
});

test("a failed first board read names the failure with a retry", async () => {
  failing = new Set(["/api/board"]);
  await renderBoard();
  expect(q('[role="alert"]')?.textContent).toContain("Could not read the board from Linear");
  // The state word and a shape, never cue red: a failed read is not needs you (MET-1067).
  expect(q('[role="alert"]')?.textContent).toContain("Board not read");
  expect(q('[role="alert"] [data-slot="read-fault-icon"]')).not.toBeNull();
  expect(q('[role="alert"]')?.className).not.toMatch(/error|destructive|cue/);
  expect(q('[role="alert"] button')?.textContent).toContain("Retry");
});

// --- the detail pane keeps its place (MET-311) -----------------------------------

test("a card click opens the detail pane, and Esc closes it and returns focus", async () => {
  await renderBoard();
  const opener = q<HTMLButtonElement>('button[data-opener="MET-41"]');
  await act(async () => {
    opener?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const pane = q('aside[aria-labelledby="detail-pane-title"]');
  expect(pane).not.toBeNull();
  expect(pane?.textContent).toContain("Issue MET-41");
  expect(pane?.querySelector('[data-slot="done-when"]')?.textContent).toContain(
    "GET /api/board returns open issues",
  );
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(q('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test("Esc slides the desktop pane out for 260 ms and fades for 180 ms on ease-out (QA C2/C3)", async () => {
  await renderBoard();
  await act(async () => {
    q<HTMLButtonElement>('button[data-opener="MET-41"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // The pane is closed to the owner at once (inert, hidden), but it plays its exit.
  const leaving = q<HTMLElement>("aside[data-leaving]");
  expect(leaving).not.toBeNull();
  expect(leaving?.hasAttribute("inert")).toBe(true);
  expect(leaving?.getAttribute("aria-hidden")).toBe("true");
  // motion.md: the exit keeps the entrance's 260 ms slide (--dur-view) and 180 ms fade
  // (--dur-base), both on --ease-out, so the browser reports 260 ms and 180 ms (QA C2).
  expect(css).toMatch(/--dur-view:\s*260ms/);
  expect(css).toMatch(/--dur-base:\s*180ms/);
  expect(leaving?.className).toContain("pane-slide-out_var(--dur-view)_var(--ease-out)_both");
  expect(leaving?.className).toContain("pane-fade-out_var(--dur-base)_var(--ease-out)_both");
  expect(leaving?.className).not.toContain("reverse");
  expect(q('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  // The slide's end removes it.
  await act(async () => {
    const end = new Event("animationend", { bubbles: true });
    Object.defineProperty(end, "animationName", { value: "pane-slide-out" });
    leaving?.dispatchEvent(end);
  });
  expect(q("aside[data-leaving]")).toBeNull();
});

test("under reduced motion Esc removes the desktop pane at once, with no exit", async () => {
  const restore = stubReducedMotion(true);
  try {
    await renderBoard();
    await act(async () => {
      q<HTMLButtonElement>('button[data-opener="MET-41"]')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(q("aside[data-leaving]")).toBeNull();
    expect(q('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  } finally {
    restore();
  }
});

/** Stubs the phone query (below md) only; every other query keeps the real answer. */
function stubPhone(): () => void {
  const real = window.matchMedia.bind(window);
  const spy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
    query.includes("max-width: 767.98px")
      ? ({
          matches: true,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        } as unknown as MediaQueryList)
      : real(query),
  );
  return () => spy.mockRestore();
}

test("on a phone the Board shows one column under a picker, with no sideways track (QA C2)", async () => {
  const restore = stubPhone();
  try {
    await renderBoard();
    const picker = q('[data-slot="board-phone-picker"]');
    expect(picker?.getAttribute("role")).toBe("tablist");
    const tabs = qa('[data-slot="board-phone-picker"] [role="tab"]') as HTMLElement[];
    expect(tabs.map((t) => t.dataset.column)).toEqual([
      "needs-you",
      "backlog",
      "ready",
      "in-progress",
      "in-review",
      "done",
    ]);
    // Each tab says its count; Needs you opens first while it holds a card.
    expect(tabs[2]?.textContent).toContain("Ready");
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    const grid = q('[data-slot="board"]');
    expect(grid?.hasAttribute("data-phone")).toBe(true);
    expect(qa('[data-slot="board"] > [data-col]')).toHaveLength(1);
    expect(qa('[data-slot="board"] [data-col="needs-you"]')).toHaveLength(1);
    // A tab swaps the one column; a closed rail opens as a full column on a phone.
    await act(async () => {
      tabs[2]?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(qa('[data-slot="board"] > [data-col]').map((c) => c.getAttribute("data-col"))).toEqual([
      "ready",
    ]);
    expect(q('li[data-issue-key="MET-45"]')).not.toBeNull();
    await act(async () => {
      (qa('[data-slot="board-phone-picker"] [role="tab"]') as HTMLElement[])[1]?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(qa('[data-slot="board"] > [data-col]').map((c) => c.getAttribute("data-col"))).toEqual([
      "backlog",
    ]);
  } finally {
    restore();
  }
});

test("the phone grid is one full-width track with no bleed past the screen", () => {
  const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
  const rule = css.slice(css.indexOf(".board-grid[data-phone],"));
  const body = rule.slice(0, rule.indexOf("}"));
  expect(body).toContain("grid-template-columns: minmax(0, 1fr)");
  expect(body).toContain("overflow-x: visible");
  expect(body).toContain("margin: 0");
});

// --- the Needs input record (MET-440) ------------------------------------------------

const WHY = {
  reason:
    "Review was not judged twice on MET-430 PR #7 at abc1234: turn cap (30 turns); turn cap (60 turns)",
  next: "Move MET-430 to In Review to retry.",
  at: ago(12 * minute),
};

test("a Needs input card shows the reason, then the next step, each clamped to 2 lines", async () => {
  reads["/api/board"] = {
    ...BOARD,
    issues: BOARD.issues.map((i) => (i.key === "MET-16" ? { ...i, needsInput: WHY } : i)),
  };
  await renderBoard();
  const card = q('li[data-issue-key="MET-16"]');
  const why = card?.querySelector('[data-slot="card-why"]');
  expect(why?.textContent).toBe(`Needs input: ${WHY.reason}`);
  expect(why?.querySelector(".line-clamp-2")).not.toBeNull();
  expect(why?.querySelector("svg")).not.toBeNull();
  const next = card?.querySelector('[data-slot="card-next"]');
  expect(next?.textContent).toBe(`Next step: ${WHY.next}`);
  expect(next?.querySelector(".line-clamp-2")).not.toBeNull();
  expect(card?.textContent).not.toContain("answer in Linear");
  // The merge gate's Blocked line is unchanged.
  expect(q('li[data-issue-key="MET-52"] [data-slot="card-why"]')?.textContent).toBe(
    "Blocked: touches protected paths",
  );
});

test("the detail pane shows the full reason, the next step and when, with the ISO time", async () => {
  const card = { ...BOARD.issues[0], needsInput: WHY };
  reads["/api/board"] = { ...BOARD, issues: [card, ...BOARD.issues.slice(1)] };
  reads["/api/issues/MET-16"] = { issue: card, description: "Why.", doneWhen: [], parts: [] };
  await renderBoard();
  await click(q('button[data-opener="MET-16"]'));
  const block = q('aside[aria-labelledby="detail-pane-title"] [data-slot="needs-input-why"]');
  expect(block?.textContent).toContain(`Needs input: ${WHY.reason}`);
  expect(block?.querySelector('[data-slot="needs-input-next"]')?.textContent).toBe(
    `Next: ${WHY.next}`,
  );
  const at = block?.querySelector<HTMLElement>('[data-slot="needs-input-at"]');
  expect(at?.getAttribute("datetime")).toBe(WHY.at);
  expect(at?.textContent).toBe("12m ago");
  expect(at?.tabIndex).toBe(0);
});

test("the detail pane shows the no-record line when the loop recorded no reason", async () => {
  reads["/api/issues/MET-16"] = {
    issue: BOARD.issues[0],
    description: "Why.",
    doneWhen: [],
    parts: [],
  };
  await renderBoard();
  await click(q('button[data-opener="MET-16"]'));
  const block = q('aside[aria-labelledby="detail-pane-title"] [data-slot="needs-input-why"]');
  expect(block?.textContent).toBe("Needs input. No reason recorded; read the issue comments.");
  expect(block?.querySelector('[data-slot="needs-input-next"]')).toBeNull();
});

// --- the card travel (MET-328, motion.md "Card travel") ---------------------------

test("a state change in the board data travels the card and slides the cards under it", async () => {
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();

    // A coordinator ctl move arrives as a board event: MET-44 leaves Ready for In
    // Progress, at the top of the column.
    const moved = {
      ...BOARD,
      issues: BOARD.issues.map((i) =>
        i.key === "MET-44" ? { ...i, state: "In Progress", sortOrder: 5 } : i,
      ),
    };
    await push("board", moved);

    // The moved card travelled: 340 ms on ease-out, tilted 1.5 degrees at 102 percent,
    // from its old place in Ready to its new one in In Progress.
    const flights = flightsOf(animate, "MET-44");
    expect(flights).toHaveLength(1);
    const [frames, options] = flights[0] as [
      Array<{ transform?: string }>,
      { duration?: number; easing?: string },
    ];
    expect(options.duration).toBe(340);
    expect(options.easing).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(frames[0]?.transform).toContain("rotate(-1.5deg)");
    expect(frames[0]?.transform).toContain("scale(1.02)");
    expect(frames[0]?.transform).toContain("translate(-240px");
    // The flight is an overlay in the grid, so no column clips it, and it lifts.
    const flyer = animate.mock.contexts[animate.mock.calls.indexOf(flights[0] as never)] as
      | HTMLElement
      | undefined;
    expect(flyer?.hasAttribute("data-flight")).toBe(true);
    expect(flyer?.classList.contains("is-traveling")).toBe(true);
    expect(flyer?.parentElement?.getAttribute("data-slot")).toBe("board");
    // Its lift settles to the resting shadow with it, so the landing does not jump.
    const liftIndex = animate.mock.contexts.findIndex(
      (el: unknown) => el instanceof HTMLButtonElement && el.parentElement === flyer,
    );
    const lift = animate.mock.calls[liftIndex] as [Array<{ boxShadow?: string }>] | undefined;
    expect(lift?.[0].at(-1)?.boxShadow).toBe("var(--shadow-1)");
    expect(
      q<HTMLElement>('[data-col="in-progress"] li[data-issue-key="MET-44"]')?.style.visibility,
    ).toBe("hidden");

    // The cards under it in In Progress slid down 300 ms, without the tilt.
    const slides = flightsOf(animate, "MET-41");
    expect(slides).toHaveLength(1);
    const [slideFrames, slideOptions] = slides[0] as [
      Array<{ transform?: string }>,
      { duration?: number },
    ];
    expect(slideOptions.duration).toBe(300);
    expect(String(slideFrames[0]?.transform)).not.toContain("rotate");
    expect(String(slideFrames[0]?.transform)).toContain("translate(0px, -100px)");
    // A card whose column and place never changed plays nothing.
    expect(flightsOf(animate, "MET-27")).toHaveLength(0);
  } finally {
    animate.mockRestore();
    restoreRects();
  }
});

test("a re-render during a flight starts from where the card shows, and never jumps back", async () => {
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();
    const moved = {
      ...BOARD,
      issues: BOARD.issues.map((i) =>
        i.key === "MET-44" ? { ...i, state: "In Progress", sortOrder: 5 } : i,
      ),
    };
    await push("board", moved);
    expect(flightsOf(animate, "MET-44")).toHaveLength(1);

    // The same data again, while the card is still in the air (the clock, the route's
    // answer): the flight flies on, untouched.
    await push("board", { ...moved });
    expect(flightsOf(animate, "MET-44")).toHaveLength(1);

    // A new landing place mid-flight (In Review): the flight goes on from the clone's place, still
    // from the left, and never jumps back to the start.
    await push("board", {
      ...moved,
      issues: moved.issues.map((i) => (i.key === "MET-44" ? { ...i, state: "In Review" } : i)),
    });
    const flights = flightsOf(animate, "MET-44") as Array<[Array<{ transform?: string }>]>;
    expect(flights).toHaveLength(2);
    expect(flights[1]?.[0][0]?.transform).toContain("translate(-360px");
    // One clone is in the air, not two.
    expect(document.querySelectorAll('[data-flight][data-issue-key="MET-44"]')).toHaveLength(1);
  } finally {
    animate.mockRestore();
    restoreRects();
  }
});

test("a failed move drops the pending move and plays the same travel back to the old place", async () => {
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();

    // The move POST is held until the optimistic render has committed, as a real route
    // answers only after the card has already travelled.
    let release: ((response: Response) => void) | undefined;
    moveGate = new Promise<Response>((resolve) => {
      release = resolve;
    });

    await act(async () => {
      dispatchEvent(
        new CustomEvent(MOVE_ISSUE_EVENT, { detail: { key: "MET-44", state: "In Progress" } }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    // The card travelled to In Progress while the route was still answering.
    const out = flightsOf(animate, "MET-44");
    expect(out).toHaveLength(1);
    expect(q('[data-col="in-progress"] li[data-issue-key="MET-44"]')).not.toBeNull();

    // The route refuses: the overlay drops and the same travel plays back (D-073).
    release?.(json({ message: "The issue is running.", error: "busy" }, 409));
    await settle();
    await settle();

    const flights = flightsOf(animate, "MET-44");
    expect(flights).toHaveLength(2);
    for (const [frames, options] of flights as Array<
      [Array<{ transform?: string }>, { duration?: number; easing?: string }]
    >) {
      expect(options.duration).toBe(340);
      expect(options.easing).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
      expect(frames[0]?.transform).toContain("rotate(-1.5deg)");
    }
    // The card sits in Ready again.
    expect(q('[data-col="ready"] li[data-issue-key="MET-44"]')).not.toBeNull();
    expect(q('[data-col="in-progress"] li[data-issue-key="MET-44"]')).toBeNull();
  } finally {
    animate.mockRestore();
    restoreRects();
  }
});

test("a card dropped on a closed rail travels to the rail and then leaves the list", async () => {
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();
    const card = q<HTMLButtonElement>('button[data-opener="MET-41"]');
    const backlogRail = rail("backlog");
    expect(backlogRail).not.toBeNull();

    // A native drag: the card starts, the rail takes the hover, the drop lands.
    await act(async () => {
      card?.dispatchEvent(dragEvent("dragstart"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      backlogRail?.dispatchEvent(dragEvent("dragover"));
      backlogRail?.dispatchEvent(dragEvent("drop"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    // The card left the In Progress column, and a ghost flew to the rail.
    expect(q('[data-col="in-progress"] li[data-issue-key="MET-41"]')).toBeNull();
    const ghost = q<HTMLElement>("[data-ghost]");
    expect(ghost).not.toBeNull();
    const ghostFlight = animate.mock.calls.find((_: unknown[], i: number) =>
      (animate.mock.contexts[i] as HTMLElement | undefined)?.hasAttribute("data-ghost"),
    ) as [Array<{ transform?: string; opacity?: number }>, { duration?: number }] | undefined;
    expect(ghostFlight).toBeDefined();
    expect(ghostFlight?.[1].duration).toBe(340);
    // It holds its end frame, so it never flashes back at the old place before it leaves.
    expect((ghostFlight?.[1] as { fill?: string } | undefined)?.fill).toBe("forwards");
    expect(ghostFlight?.[0][1]?.transform).toContain("translate(");
    expect(ghostFlight?.[0][1]?.opacity).toBe(0);

    // The rail's count still tells the truth while the ghost flies.
    expect(rail("backlog")?.querySelector('[data-slot="rail-count"]')?.textContent).toBe("4");

    // The ghost leaves after the flight: 400 ms clears it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 480));
    });
    expect(q("[data-ghost]")).toBeNull();
  } finally {
    animate.mockRestore();
    restoreRects();
  }
});

test("the rail ghost lands on the rail when the board is scrolled sideways (motion review)", async () => {
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();
    // At 390 px the board scrolls on the x axis: the ghost must still land on the rail.
    const grid = board();
    if (grid !== null) {
      grid.scrollLeft = 120;
      grid.scrollTop = 30;
    }
    expect(grid?.scrollLeft).toBe(120);
    await act(async () => {
      dispatchEvent(
        new CustomEvent(MOVE_ISSUE_EVENT, { detail: { key: "MET-41", state: "Backlog" } }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    const ghostFlight = animate.mock.calls.find((_: unknown[], i: number) =>
      (animate.mock.contexts[i] as HTMLElement | undefined)?.hasAttribute("data-ghost"),
    ) as [Array<{ transform?: string }>] | undefined;
    // From In Progress (x 720, y 40) to the Backlog rail (x 240, y 0), the scroll aside.
    expect(ghostFlight?.[0][1]?.transform).toBe("translate(-480px, -40px)");
  } finally {
    animate.mockRestore();
    restoreRects();
  }
});

test("a failed move into a closed rail plays the travel back from the rail to the old place", async () => {
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();
    let release: ((response: Response) => void) | undefined;
    moveGate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    await act(async () => {
      dispatchEvent(
        new CustomEvent(MOVE_ISSUE_EVENT, { detail: { key: "MET-41", state: "Backlog" } }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    // The card left the list for the closed rail, and the ghost flies there.
    expect(q('[data-col="in-progress"] li[data-issue-key="MET-41"]')).toBeNull();
    expect(q("[data-ghost]")).not.toBeNull();
    expect(flightsOf(animate, "MET-41")).toHaveLength(0);

    // The route refuses: the card flies back from where the ghost shows (the rail).
    release?.(json({ message: "The issue is running.", error: "busy" }, 409));
    await settle();
    await settle();

    expect(q("[data-ghost]")).toBeNull();
    expect(q('[data-col="in-progress"] li[data-issue-key="MET-41"]')).not.toBeNull();
    const back = flightsOf(animate, "MET-41") as Array<
      [Array<{ transform?: string }>, { duration?: number; easing?: string }]
    >;
    expect(back).toHaveLength(1);
    const [frames, options] = back[0] ?? [[], {}];
    expect(options.duration).toBe(340);
    expect(options.easing).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(frames[0]?.transform).toContain("rotate(-1.5deg)");
    // From the rail (x 240) back to In Progress (x 720): it starts 480 px to the left.
    expect(frames[0]?.transform).toContain("translate(-480px");
  } finally {
    animate.mockRestore();
    restoreRects();
  }
});

test("reduced motion shows every card in its new column at once, with no travel and no slide", async () => {
  const restoreReduced = stubReducedMotion(true);
  const restoreRects = stubRects();
  const animate = spyAnimate();
  try {
    await renderBoard();
    const moved = {
      ...BOARD,
      issues: BOARD.issues.map((i) =>
        i.key === "MET-44" ? { ...i, state: "In Progress", sortOrder: 5 } : i,
      ),
    };
    await push("board", moved);

    // No FLIP, no tilt, no sibling slide: the Web Animations API is never asked to move.
    expect(animate).not.toHaveBeenCalled();
    expect(q('li[data-issue-key="MET-44"]')?.classList.contains("is-traveling")).toBe(false);
    expect(q('[data-col="in-progress"] li[data-issue-key="MET-44"]')).not.toBeNull();
  } finally {
    animate.mockRestore();
    restoreRects();
    restoreReduced();
  }
});

// --- markdown tasks (MET-393): the same board writes, T- keys, no Linear link ----------

const task = (key: string, state: string) =>
  issue(key, state, { url: `.harnessd/tasks/${key}.md`, size: "S" });

const LOCAL_BOARD = {
  fetchedAt: ago(0),
  issues: [task("T-1", "Backlog"), task("T-2", "Ready"), task("T-3", "Ready"), task("T-4", "Done")],
};

async function click(el: Element | null | undefined): Promise<void> {
  await act(async () => {
    (el as HTMLElement | null | undefined)?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) =>
    e.textContent?.includes(label),
  );

async function openMenu(key: string): Promise<void> {
  const trigger = q<HTMLButtonElement>(`button[aria-label="Actions for ${key}"]`);
  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    trigger?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("a markdown card's menu shows the task path, not Open in Linear, and moves and reorders", async () => {
  reads["/api/board"] = LOCAL_BOARD;
  writes["/api/issues/T-3/move"] = task("T-3", "Ready");
  await renderBoard();
  await openMenu("T-3");
  expect(document.body.textContent).toContain(".harnessd/tasks/T-3.md");
  expect(document.body.textContent).not.toContain("Open in Linear");
  await click(menuItem("Move to top"));
  expect(posts.find((p) => p.path === "/api/issues/T-3/move")?.body).toMatchObject({
    state: "Ready",
    after: null,
  });
});

test("a markdown card moves to another column from its menu", async () => {
  reads["/api/board"] = LOCAL_BOARD;
  writes["/api/issues/T-2/move"] = task("T-2", "In Progress");
  await renderBoard();
  await openMenu("T-2");
  await click(menuItem("In Progress"));
  expect(posts.find((p) => p.path === "/api/issues/T-2/move")?.body).toMatchObject({
    state: "In Progress",
  });
});

test("a markdown card's detail pane shows the path, and a comment posts to the task", async () => {
  reads["/api/board"] = LOCAL_BOARD;
  reads["/api/issues/T-2"] = {
    issue: LOCAL_BOARD.issues[1],
    description: "A local task.",
    doneWhen: [],
    parts: [],
  };
  writes["/api/issues/T-2/comment"] = {};
  await renderBoard();
  await click(q('button[data-opener="T-2"]'));
  const pane = q('aside[aria-labelledby="detail-pane-title"]');
  expect(pane?.textContent).toContain(".harnessd/tasks/T-2.md");
  expect(pane?.textContent).not.toContain("Open in Linear");
  const box = pane?.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    set?.call(box, "Looks right.");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(
    [...(pane?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === "Post"),
  );
  expect(posts.find((p) => p.path === "/api/issues/T-2/comment")?.body).toMatchObject({
    body: "Looks right.",
  });
});

async function typeInto(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(el, value);
    el?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const byText = (root: ParentNode, sel: string, text: string) =>
  [...root.querySelectorAll<HTMLElement>(sel)].find((e) => e.textContent?.trim() === text);

test("create, edit and cancel on a markdown board go through the rendered Board", async () => {
  reads["/api/board"] = LOCAL_BOARD;
  reads["/api/issues/T-2"] = {
    issue: LOCAL_BOARD.issues[1],
    description: "A local task.",
    doneWhen: [],
    parts: [],
  };
  writes["/api/issues"] = task("T-5", "Backlog");
  writes["/api/issues/T-2/edit"] = { ...task("T-2", "Ready"), title: "Renamed" };
  writes["/api/issues/T-3/move"] = task("T-3", "Canceled");
  await renderBoard();

  // Create: the New issue dialog.
  await click(byText(document, "button", "New issue"));
  await typeInto(document.querySelector<HTMLInputElement>("#new-issue-title"), "A local task");
  await click(byText(document, "button", "Create issue"));
  expect(posts.find((p) => p.path === "/api/issues")?.body).toMatchObject({
    title: "A local task",
  });

  // Edit: the detail pane's Edit form.
  await click(q('button[data-opener="T-2"]'));
  const pane = q('aside[aria-labelledby="detail-pane-title"]') as HTMLElement;
  await click(pane.querySelector('button[aria-label="Edit T-2"]'));
  await typeInto(
    pane.querySelector<HTMLInputElement>('input[aria-label="Title of T-2"]'),
    "Renamed",
  );
  await click(byText(pane, "button", "Save"));
  expect(posts.find((p) => p.path === "/api/issues/T-2/edit")?.body).toMatchObject({
    title: "Renamed",
  });
  expect(posts.find((p) => p.path === "/api/issues/T-2/edit")?.body).not.toHaveProperty(
    "description",
  );

  // Cancel: Canceled in the card menu; the card leaves the board.
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await openMenu("T-3");
  await click(menuItem("Canceled"));
  await settle();
  expect(posts.find((p) => p.path === "/api/issues/T-3/move")?.body).toMatchObject({
    state: "Canceled",
  });
  expect(q('li[data-issue-key="T-3"]')).toBeNull();
});

test("an edit draft stays with its issue when another card is selected", async () => {
  reads["/api/board"] = LOCAL_BOARD;
  for (const n of [2, 3]) {
    reads[`/api/issues/T-${n}`] = {
      issue: LOCAL_BOARD.issues[n - 1],
      description: `Body of T-${n}.`,
      doneWhen: [],
      parts: [],
    };
  }
  writes["/api/issues/T-3/edit"] = task("T-3", "Ready");
  await renderBoard();
  await click(q('button[data-opener="T-2"]'));
  let pane = q('aside[aria-labelledby="detail-pane-title"]') as HTMLElement;
  await click(pane.querySelector('button[aria-label="Edit T-2"]'));
  await typeInto(
    pane.querySelector<HTMLInputElement>('input[aria-label="Title of T-2"]'),
    "T-2 draft",
  );

  // Select another card without closing the pane.
  await click(q('button[data-opener="T-3"]'));
  await settle();
  pane = q('aside[aria-labelledby="detail-pane-title"]') as HTMLElement;
  expect(pane.querySelector('input[aria-label="Title of T-2"]')).toBeNull();
  expect(pane.textContent).toContain("Body of T-3.");
  expect(posts.some((p) => p.path.endsWith("/edit"))).toBe(false);

  // T-3's own form starts from T-3's fields, never T-2's draft.
  await click(pane.querySelector('button[aria-label="Edit T-3"]'));
  const title = pane.querySelector<HTMLInputElement>('input[aria-label="Title of T-3"]');
  expect(title?.value).toBe("Issue T-3");
  await click(byText(pane, "button", "Save"));
  expect(posts.some((p) => JSON.stringify(p.body).includes("T-2 draft"))).toBe(false);
});

test("under a Project with an adopted Linear mapping, a column shows its Linear state name", async () => {
  // A name no other test uses: the page's shared stream client outlives a test (D-024).
  reads["/api/projects"] = {
    projects: [{ name: "lin", repos: ["/work/lin"], workingRepo: "/work/lin", state: "running" }],
  };
  reads["/api/projects/lin/linear/adoption"] = {
    team_id: "ENG",
    states: { ready: "Todo", needs_input: "Blocked", in_review: "In Review" },
    adopted: true,
  };
  location.hash = "#/p/lin/board";
  await renderBoard();
  const linear = (id: string) =>
    col(id)?.querySelector('[data-slot="col-linear"]')?.textContent?.replace(", Linear state ", "");
  expect(col("ready")?.querySelector("h2")?.textContent).toContain("Ready");
  expect(linear("ready")).toBe("Todo");
  expect(linear("needs-you")).toBe("Blocked");
  // The same name as harnessd's, and a state the map does not set, show nothing extra.
  expect(linear("in-review")).toBeUndefined();
  expect(linear("in-progress")).toBeUndefined();
});

test("a rate-limited answer with saved states still shows the Linear state names (MET-1085)", async () => {
  // D-094, D-098: during a rate limit adopted is false, but the saved map is the one the loop uses.
  reads["/api/projects"] = {
    projects: [
      { name: "pend", repos: ["/work/pend"], workingRepo: "/work/pend", state: "running" },
    ],
  };
  reads["/api/projects/pend/linear/adoption"] = {
    team_id: "ENG",
    states: { ready: "Todo" },
    adopted: false,
    reason: "Linear limited until 2026-12-16T10:00:00.000Z",
  };
  location.hash = "#/p/pend/board";
  await renderBoard();
  expect(
    col("ready")
      ?.querySelector('[data-slot="col-linear"]')
      ?.textContent?.replace(", Linear state ", ""),
  ).toBe("Todo");
});

test("an answer with no saved states leaves the column names alone", async () => {
  reads["/api/projects"] = {
    projects: [
      { name: "bare", repos: ["/work/bare"], workingRepo: "/work/bare", state: "running" },
    ],
  };
  reads["/api/projects/bare/linear/adoption"] = { team_id: "ENG", adopted: false };
  location.hash = "#/p/bare/board";
  await renderBoard();
  expect(col("ready")).not.toBeNull();
  expect(q('[data-slot="col-linear"]')).toBeNull();
});
