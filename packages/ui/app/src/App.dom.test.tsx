// Renders the app shell into happy-dom with the daemon stubbed (MET-301): fixed JSON for the
// read routes, and an event stream that sends no frames. The tests check the shell's moving
// parts (MET-303): the Studio default (MET-326), the routes-table sidebar links, the #/agents alias,
// the Coordinator empty state, the loop-state block with its two separate stream facts, the
// single pause control, and the detail pane that opens and closes on Esc and puts focus back
// on the opener's current node (review R2, R3). No network, no daemon.
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { toast } from "./components/ui/toast.tsx";
import { selectProject } from "./lib/projects.ts";
import { VIEWS } from "./lib/views.ts";
import { ROUTES } from "./routes.tsx";

/** What the daemon answers on its read routes while the tests run. */
const READS: Record<string, unknown> = {
  "/api/agents": {
    agents: [
      {
        name: "ada",
        role: "frontend",
        harness: "claude-code",
        runs: [
          {
            issueKey: "MET-41",
            title: "Board API reads open issues from Linear",
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            budgetMs: 1_800_000,
            tokens: 1500,
            harness: "claude-code",
            lastAction: "Edit src/app.ts",
            stopping: false,
          },
        ],
      },
    ],
    lastPollAt: null,
    maxConcurrent: 2,
  },
  "/api/board": { fetchedAt: null, issues: [] },
  "/api/harnesses": { harnesses: [] },
  "/api/logs": { lines: [] },
  "/api/loop": { state: "running", blocking: [], repo: "harnessd" },
  "/api/pause": { paused: false },
  "/api/status": { checks: [] },
  "/api/secrets": { secrets: [] },
  "/api/coordinator/messages": { threadId: "demo", version: 1, items: [] },
  "/api/coordinator/state": { state: "idle", openCount: 0 },
};

let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
/** Every path the app asked for, and each stream's abort signal, in order (MET-410). */
const requested: string[] = [];
const streams: Array<{ url: string; signal: AbortSignal | undefined }> = [];

/** "/api/projects/<name>/board" reads the same fixture as "/api/board". */
const unscoped = (url: string) => url.replace(/^\/api\/projects\/[^/]+\//, "/api/");

/** What the daemon answers on its write routes while the tests run (MET-411). */
let POSTS: Record<string, unknown> = {};

/** When set, a POST .../start is held until the test releases it (MET-411). */
let startGate: { promise: Promise<void>; open: () => void } | undefined;
const holdStart = (): void => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  startGate = { promise, open };
};

/** When set, the scoped task-source read is held until the test releases it (review R1). */
let taskSourceGate: { promise: Promise<void>; open: () => void } | undefined;
const holdTaskSource = (): void => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  taskSourceGate = { promise, open };
};
/** When true, the scoped task-source read answers 404 (review R1's error state). */
let failTaskSource = false;

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  requested.push(url);
  if (url.endsWith("/events")) {
    streams.push({ url, signal: init?.signal ?? undefined });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      }),
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  }
  if (url.endsWith("/task-source") && url.includes("/api/projects/")) {
    if (taskSourceGate) await taskSourceGate.promise;
    if (failTaskSource) {
      return new Response(
        JSON.stringify({ error: "unknown_project", message: `no Project runs at ${url}` }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    }
  }
  if (init?.method === "POST") {
    if (startGate && url.endsWith("/start")) await startGate.promise;
    return new Response(JSON.stringify(POSTS[url] ?? READS[url] ?? READS[unscoped(url)] ?? {}), {
      headers: { "content-type": "application/json" },
    });
  }
  const thread = threadRead(unscoped(url));
  if (thread !== undefined && failThreadRead) {
    failThreadRead = false;
    return new Response(JSON.stringify({ error: "internal", message: "read failed" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
  if (thread !== undefined) {
    return new Response(JSON.stringify(thread), {
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(JSON.stringify(READS[url] ?? READS[unscoped(url)] ?? {}), {
    headers: { "content-type": "application/json" },
  });
};

/** When true, the next thread read answers 500 once (MET-1025 review R5). */
let failThreadRead = false;

/**
 * The coordinator thread read with its MET-1025 query, like the daemon: `after` and
 * `types` filter the fixture; `window=latest` starts at the last compaction record and
 * `before` returns the segment above a seq, each with `earlier`.
 */
function threadRead(url: string): unknown {
  if (!url.startsWith("/api/coordinator/messages?")) return undefined;
  const view = READS["/api/coordinator/messages"] as
    | { threadId: string; version: number; items: Array<{ seq: number; type: string }> }
    | undefined;
  if (view === undefined) return undefined;
  const query = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  const after = query.has("after") ? Number(query.get("after")) : undefined;
  const types = query.get("types")?.split(",");
  let list = view.items;
  let earlier: boolean | undefined;
  const lastCompaction = (end: number) =>
    Math.max(
      0,
      list.slice(0, end).findLastIndex((item) => item.type === "compaction"),
    );
  if (query.get("window") === "latest") {
    const start = lastCompaction(list.length);
    earlier = start > 0;
    list = list.slice(start);
  } else if (query.has("before")) {
    const before = Number(query.get("before"));
    const end = list.findIndex((item) => item.seq >= before);
    const stop = end === -1 ? list.length : end;
    const start = lastCompaction(stop);
    earlier = start > 0;
    list = list.slice(start, stop);
  }
  const items = list.filter(
    (item) =>
      (after === undefined || item.seq > after) &&
      (types === undefined || types.includes(item.type)),
  );
  return { ...view, items, ...(earlier === undefined ? {} : { earlier }) };
}

/** The shell never opens one (lib/events.ts streams over fetch), so any stub does. */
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
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  location.hash = "";
  requested.length = 0;
  streams.length = 0;
  localStorage.clear();
  failThreadRead = false;
  taskSourceGate = undefined;
  startGate = undefined;
  POSTS = {};
  failTaskSource = false;
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  delete READS["/api/projects"];
});

async function renderApp(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {});
}

/** A sidebar link, taken from the routes table, switches the view. */
async function go(view: string): Promise<void> {
  const target = ROUTES.find((r) => r.id === view);
  expect(target).toBeDefined();
  const link = document.querySelector<HTMLAnchorElement>(`a[href="#${target?.path}"]`);
  expect(link).not.toBeNull();
  await act(async () => {
    link?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("the shell renders Studio by default, and a sidebar link from the routes table switches the view", async () => {
  await renderApp();

  // Studio is the first row and the default view (MET-326).
  expect(document.querySelector('section[aria-label="Studio"]')).not.toBeNull();
  await go("board");
  expect(document.querySelector('section[aria-label="Board"]')).not.toBeNull();

  await go("team");

  expect(location.hash).toBe("#/team");
  expect(document.querySelector('section[aria-label="Team"]')).not.toBeNull();
  expect(document.querySelector('section[aria-label="Board"]')).toBeNull();
});

test("the old #/agents hash still opens the team view (MET-303)", async () => {
  await act(async () => {
    location.hash = "#/agents";
  });
  await renderApp();
  expect(document.querySelector('section[aria-label="Team"]')).not.toBeNull();
});

test("the Coordinator view is the chat, with the teammate header and the composer (MET-313)", async () => {
  await renderApp();
  await go("coordinator");

  const view = document.querySelector('section[aria-label="Coordinator"]');
  expect(view).not.toBeNull();
  // The thread header shows the coordinator as a teammate.
  expect(view?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
  expect(view?.querySelector('[data-slot="role-chip"]')?.textContent).toContain("Coordinator");
  // The composer sends on Enter, with the harness and model menus next to it.
  expect(view?.querySelector('textarea[aria-label="Message the coordinator"]')).not.toBeNull();
  expect(view?.querySelector('button[aria-label="Harness of coordinator"]')).not.toBeNull();
  expect(view?.querySelector('button[aria-label="Model of coordinator"]')).not.toBeNull();
});

test("the sidebar footer holds the loop state, the two stream facts and the one pause control", async () => {
  await renderApp();

  const sidebar = document.querySelector('aside[aria-label="Views"]');
  expect(sidebar).not.toBeNull();
  // The repo name from GET /api/loop, next to the brand mark.
  expect(sidebar?.textContent).toContain("harnessd");
  expect(sidebar?.textContent).toContain("Running");
  // Two separate facts, never one "Live" dot (MET-303).
  expect(sidebar?.textContent).toContain("Transport");
  expect(sidebar?.textContent).toContain("Connected");
  expect(sidebar?.textContent).toContain("Data");
  expect(sidebar?.textContent).toContain("Fresh");
  // Exactly one pause control shows, in the sidebar (MET-303).
  expect(document.querySelectorAll("[data-pause-control]").length).toBe(1);
  const header = document.querySelector("header");
  expect(header?.querySelector("[data-pause-control]")).toBeNull();
});

test("screenshots cover each app route in sidebar order", () => {
  expect(VIEWS.map((view) => view.id)).toEqual(ROUTES.map((route) => route.id));
});

test("the need-you pill says its count and its word, and its press scale is motion-safe (review R2, R3)", async () => {
  const board = { fetchedAt: new Date().toISOString(), issues: [] as unknown[] };
  // One issue in Needs input, one blocked: the board's Needs you column (lib/board.ts).
  board.issues.push(
    {
      id: "demo-16",
      key: "MET-16",
      title: "Slack pings go to #harnessd with the run link",
      state: "Needs input",
      priority: 3,
      labels: [],
      url: "https://linear.app/demo/issue/MET-16",
      blockedBy: [],
      updatedAt: new Date().toISOString(),
    },
    {
      id: "demo-52",
      key: "MET-52",
      title: "Merge gate reads code owners from the repo",
      state: "In Review",
      priority: 3,
      labels: [],
      url: "https://linear.app/demo/issue/MET-52",
      blockedBy: [],
      updatedAt: new Date().toISOString(),
      blocked: "touches protected paths",
    },
  );
  READS["/api/board"] = board;
  await renderApp();

  const pill = document.querySelector<HTMLButtonElement>("[data-needs-pill]");
  expect(pill).not.toBeNull();
  expect(pill?.textContent).toContain("2");
  // The word never hides (review R2): the pill reads "2 need you" at 390 px too, like the
  // prototype's; the label span carries no `hidden` utility.
  expect(pill?.textContent).toContain("need you");
  const word = pill?.querySelector<HTMLElement>("span:last-of-type");
  expect(word?.className).not.toContain("hidden");
  // The press scale applies only when motion is allowed (review R3, motion.md: reduced
  // motion means no scale), never as a bare active: utility.
  expect(pill?.className).toContain("motion-safe:active:scale-[0.97]");
  expect(pill?.className).not.toMatch(/(?:^| )active:scale-\[/);

  READS["/api/board"] = { fetchedAt: null, issues: [] };
});

test("the detail pane opens with the selected agent's runs, and Esc closes it", async () => {
  await renderApp();
  await go("team");

  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Show ada\u0027s activity"]',
  );
  expect(button).not.toBeNull();
  await act(async () => {
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const pane = document.querySelector('aside[aria-labelledby="detail-pane-title"]');
  expect(pane).not.toBeNull();
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  expect(pane?.contains(document.activeElement)).toBe(true);
  expect(pane?.textContent).toContain("Current run");
  expect(pane?.textContent).toContain("MET-41");

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(button);
});

test("Team lists a run under Recent runs as soon as it ends", async () => {
  await renderApp();
  await go("team");
  const button = document.querySelector<HTMLButtonElement>('main button[aria-expanded="false"]');
  expect(button).not.toBeNull();
  await act(async () => button?.click());

  await act(async () => {
    const data = {
      agents: [{ name: "ada", role: "frontend", harness: "claude-code", runs: [] }],
      lastPollAt: null,
      maxConcurrent: 2,
    };
    expect(stream).toBeDefined();
    stream?.enqueue(new TextEncoder().encode(`event: agents\ndata: ${JSON.stringify(data)}\n\n`));
  });
  expect(document.querySelector('[aria-label="Current run"]')?.textContent).not.toContain("MET-41");
  expect(document.querySelector('[aria-label="Recent runs"]')?.textContent).toContain("MET-41");
});

test("setup keeps its label and blocker count while the daemon is paused (review R2)", async () => {
  READS["/api/loop"] = { state: "setup", blocking: ["linear"], repo: "harnessd" };
  READS["/api/pause"] = { paused: true, reason: "before the rebase" };
  try {
    await renderApp();

    const sidebar = document.querySelector('aside[aria-label="Views"]');
    expect(sidebar).not.toBeNull();
    // A persisted pause does not override the Setup state (review R2): the blockers stay.
    expect(sidebar?.textContent).toContain("Setup");
    expect(sidebar?.textContent).toContain("1 to fix");
    expect(sidebar?.textContent).not.toContain("Paused");
    // The one pause control shows Resume, since the daemon is paused.
    const controls = document.querySelectorAll("[data-pause-control]");
    expect(controls.length).toBe(1);
    expect(controls[0]?.getAttribute("aria-label")).toBe("Resume all agents");
  } finally {
    READS["/api/loop"] = { state: "running", blocking: [], repo: "harnessd" };
    READS["/api/pause"] = { paused: false };
  }
});

test("Esc restores focus to the rebuilt opener after a live update replaces its row (review R3)", async () => {
  await renderApp();
  await go("team");

  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Show ada\u0027s activity"]',
  );
  expect(button).not.toBeNull();
  await act(async () => {
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).not.toBeNull();

  // A live update replaces the opener's element: the card that held it leaves the snapshot,
  // and a later event brings ada back, so React builds her opener at a new node.
  await act(async () => {
    const data = { agents: [], lastPollAt: null, maxConcurrent: 2 };
    stream?.enqueue(new TextEncoder().encode(`event: agents\ndata: ${JSON.stringify(data)}\n\n`));
  });
  await act(async () => {
    const data = {
      agents: [{ name: "ada", role: "frontend", harness: "claude-code", runs: [] }],
      lastPollAt: null,
      maxConcurrent: 2,
    };
    stream?.enqueue(new TextEncoder().encode(`event: agents\ndata: ${JSON.stringify(data)}\n\n`));
  });
  const rebuilt = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Show ada\u0027s activity"]',
  );
  expect(rebuilt).not.toBeNull();
  expect(rebuilt).not.toBe(button);
  expect(rebuilt?.isConnected).toBe(true);

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  // Focus lands on the current opener, not on the node the row replaced.
  expect(document.activeElement).toBe(rebuilt);
});

test("Esc with the opener's agent gone moves focus to the main pane (review R3)", async () => {
  await renderApp();
  await go("team");
  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Show ada\u0027s activity"]',
  );
  expect(button).not.toBeNull();
  await act(async () => {
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // The agent leaves the snapshot, so its opener is gone from the DOM entirely.
  await act(async () => {
    const data = { agents: [], lastPollAt: null, maxConcurrent: 2 };
    stream?.enqueue(new TextEncoder().encode(`event: agents\ndata: ${JSON.stringify(data)}\n\n`));
  });
  expect(document.querySelector('button[aria-label="Show ada\u0027s activity"]')).toBeNull();

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // No opener to restore: focus takes the stable main pane instead.
  expect(document.activeElement).toBe(document.getElementById("main"));
});

// --- the coordinator's live state in the sidebar (MET-315) ------------------

/** Pushes one server-sent event frame through the held stream, inside act. */
async function pushFrame(type: string, data: unknown): Promise<void> {
  await act(async () => {
    stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("the sidebar shows the coordinator's state next to the loop state, and each state reads its label", async () => {
  // The state event's data is the same shape; start with polling from the first read.
  READS["/api/coordinator/state"] = { state: "polling", openCount: 0 };
  await renderApp();
  const line = () => document.querySelector('[data-slot="coordinator-state"]');
  expect(line()?.textContent).toBe("Polling Linear");

  await pushFrame("coordinator.state", {
    state: "working",
    kind: "grilling",
    issueKey: "MET-7",
    openCount: 0,
  });
  expect(line()?.textContent).toBe("Grilling MET-7");

  await pushFrame("coordinator.state", { state: "chatting", openCount: 0 });
  expect(line()?.textContent).toBe("Chatting");

  await pushFrame("coordinator.state", { state: "idle", openCount: 0 });
  expect(line()?.textContent).toBe("Idle");
});

test("a waiting state links to the Coordinator chat and carries the also line", async () => {
  READS["/api/coordinator/state"] = {
    state: "waiting",
    also: { state: "working", kind: "planning", issueKey: "MET-8" },
    openCount: 2,
    firstQuestionId: "q-1",
  };
  await renderApp();
  const link = document.querySelector<HTMLAnchorElement>('[data-slot="coordinator-waiting-link"]');
  expect(link?.textContent).toContain("Waiting on you (2)");
  expect(link?.getAttribute("href")).toBe("#/coordinator");
  // The link names its action, not just its state.
  expect(link?.getAttribute("title")).toBe("Waiting on you (2) — open it in the Coordinator chat");
  // The runner-up shows as the second line.
  expect(document.body.textContent).toContain("Planning MET-8");

  // The click asks the chat for that question card; on the chat route the view is there.
  location.hash = "#/coordinator";
  await act(async () => {
    link?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('section[aria-label="Coordinator"]')).not.toBeNull();
});

test("the waiting link focuses the open question card in the Coordinator chat", async () => {
  READS["/api/coordinator/state"] = {
    state: "waiting",
    openCount: 1,
    firstQuestionId: "q-1",
  };
  READS["/api/coordinator/messages"] = {
    threadId: "demo",
    version: 1,
    items: [
      {
        v: 1,
        id: "q-1",
        at: new Date().toISOString(),
        type: "question",
        issueKey: "MET-12",
        issueId: "issue-12",
        trigger: "money",
        question: "Spend on the paid API?",
        options: ["Yes", "No"],
        source: "grill",
        movedIssueIds: ["issue-12"],
      },
    ],
  };
  await renderApp();
  const link = document.querySelector<HTMLAnchorElement>('[data-slot="coordinator-waiting-link"]');
  location.hash = "#/coordinator";
  await act(async () => {
    link?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const card = document.querySelector<HTMLElement>('[data-question-card="q-1"]');
  expect(card).not.toBeNull();
  expect(document.activeElement).toBe(card);
});

/** Opens the palette with Cmd+K and returns the titles it lists. */
async function paletteTitles(): Promise<string[]> {
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const titles = [...document.querySelectorAll('[aria-label="Commands"] [role="option"]')].map(
    (el) => el.textContent ?? "",
  );
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return titles;
}

test("the palette lists the Board rail toggles on the Board, after a switch away and back, and no Studio command leaks (review R1)", async () => {
  const board = READS["/api/board"];
  READS["/api/board"] = {
    fetchedAt: new Date().toISOString(),
    issues: [
      {
        id: "id-MET-16",
        key: "MET-16",
        title: "Issue MET-16",
        state: "Needs input",
        priority: 3,
        labels: [],
        url: "https://linear.app/demo/issue/MET-16",
        blockedBy: [],
        updatedAt: new Date().toISOString(),
      },
    ],
  };
  try {
    location.hash = "#/board";
    await renderApp();
    const has = (titles: string[], title: string) => titles.some((t) => t.includes(title));

    let titles = await paletteTitles();
    expect(has(titles, "Toggle Backlog")).toBe(true);
    expect(has(titles, "Toggle Done")).toBe(true);
    expect(has(titles, "MET-16 in Linear")).toBe(false);

    await go("studio");
    titles = await paletteTitles();
    expect(has(titles, "MET-16 in Linear")).toBe(true);
    expect(has(titles, "Toggle Backlog")).toBe(false);

    await go("board");
    titles = await paletteTitles();
    expect(has(titles, "Toggle Backlog")).toBe(true);
    expect(has(titles, "Toggle Done")).toBe(true);
    expect(has(titles, "MET-16 in Linear")).toBe(false);
  } finally {
    READS["/api/board"] = board;
  }
});

// --- Projects (MET-410): the switcher, the scoped routes and the stream swap ---------------

const PROJECTS = {
  projects: [
    { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "setup" },
    { name: "api", repos: ["/work/api"], workingRepo: "/work/api", state: "running" },
  ],
};

/** The Project routes the app read: none may go out unscoped with two Projects. */
const PROJECT_READS = /^\/api\/(board|agents|studio|loop|team|coordinator|issues|events)/;

test("in All projects the header pill counts every Project, and the Board badge keeps the selected one", async () => {
  // Names no other test uses: the page's shared stream client outlives a test (D-024).
  READS["/api/projects"] = {
    projects: [
      { name: "docs", repos: ["/work/docs"], workingRepo: "/work/docs", state: "running" },
      { name: "site", repos: ["/work/site"], workingRepo: "/work/site", state: "running" },
    ],
  };
  const board = READS["/api/board"];
  const studio = READS["/api/studio"];
  READS["/api/studio"] = { at: new Date().toISOString(), lanes: [], merges: [] };
  // Each Project reads the same board here: one issue in Needs input.
  READS["/api/board"] = {
    fetchedAt: new Date().toISOString(),
    issues: [
      {
        id: "demo-16",
        key: "MET-16",
        title: "Slack pings go to #harnessd with the run link",
        state: "Needs input",
        priority: 3,
        labels: [],
        url: "https://linear.app/demo/issue/MET-16",
        blockedBy: [],
        updatedAt: new Date().toISOString(),
      },
    ],
  };
  try {
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const all = [...document.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]')].find(
      (t) => t.textContent === "All projects",
    );
    await act(async () => {
      all?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.querySelector("[data-needs-pill]")?.textContent).toContain("2");
    const boardLink = document.querySelector('nav a[href="#/p/docs/board"]');
    expect(boardLink?.textContent).toContain("1 issue needs you");
  } finally {
    READS["/api/board"] = board;
    READS["/api/studio"] = studio;
  }
});

test("with two Projects every Project read and the stream name the first Project, and the hash gets its prefix", async () => {
  READS["/api/projects"] = PROJECTS;
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(location.hash).toBe("#/p/api/");
  expect(requested.filter((url) => PROJECT_READS.test(url))).toEqual([]);
  expect(requested).toContain("/api/projects/api/board");
  expect(requested).toContain("/api/projects/api/loop");
  expect(requested).not.toContain("/api/task-source");
  expect(streams.map((s) => s.url)).toEqual(["/api/projects/api/events"]);
  // The global reads keep one form.
  expect(requested).toContain("/api/pause");
  expect(requested).toContain("/api/logs");
  const trigger = document.querySelector('[data-slot="project-switcher"]');
  expect(trigger?.textContent).toContain("api");
  // The sidebar's view links carry the prefix.
  expect(document.querySelector('nav a[href="#/p/api/board"]')).not.toBeNull();
});

test("picking a Project closes the old stream, opens the new one and reads the new Project only", async () => {
  READS["/api/projects"] = PROJECTS;
  location.hash = "#/p/web/board";
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const old = streams[0];
  expect(old?.url).toBe("/api/projects/web/events");
  const trigger = document.querySelector<HTMLElement>('[data-slot="project-switcher"]');
  await act(async () => {
    trigger?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const rows = [...document.querySelectorAll<HTMLElement>('[data-slot="project-item"]')];
  expect(rows.find((e) => e.textContent?.includes("web"))?.textContent).toContain("Setup");
  const api = rows.find((e) => e.textContent?.includes("api"));
  requested.length = 0;
  await act(async () => {
    api?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  // The same view, under the new Project.
  expect(location.hash).toBe("#/p/api/board");
  expect(old?.signal?.aborted).toBe(true);
  expect(streams.at(-1)?.url).toBe("/api/projects/api/events");
  expect(requested.filter((url) => url.startsWith("/api/projects/web/"))).toEqual([]);
  expect(requested).toContain("/api/projects/api/board");
  expect(localStorage.getItem("harnessd.project")).toBe("api");
  // Focus goes back to the switcher, where the keyboard was.
  expect(document.activeElement?.getAttribute("data-slot")).toBe("project-switcher");
});

test("an unknown Project name falls back to the first Project with one toast", async () => {
  READS["/api/projects"] = PROJECTS;
  const add = vi.spyOn(toast, "add");
  location.hash = "#/p/gone/team";
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(location.hash).toBe("#/p/api/team");
  const fallbacks = add.mock.calls.filter(([t]) => t.title === "No Project named gone");
  expect(fallbacks).toHaveLength(1);
  add.mockRestore();
});

test("the stored pick opens when the hash names no Project", async () => {
  READS["/api/projects"] = PROJECTS;
  localStorage.setItem("harnessd.project", "web");
  location.hash = "#/logs";
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(location.hash).toBe("#/p/web/logs");
  expect(streams.at(-1)?.url).toBe("/api/projects/web/events");
});

test("the legacy loop keeps the old routes and the repo name in the switcher", async () => {
  await renderApp();
  expect(location.hash).toBe("");
  expect(requested).toContain("/api/board");
  expect(streams.map((s) => s.url)).toEqual(["/api/events"]);
  expect(document.querySelector('[data-slot="project-switcher"]')?.textContent).toContain(
    "harnessd",
  );
});

test("G then P opens the switcher, and the palette lists Switch to and Add Project", async () => {
  READS["/api/projects"] = PROJECTS;
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  for (const k of ["g", "p"]) {
    await act(async () => {
      dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  expect(document.querySelector('[data-slot="project-menu"]')).not.toBeNull();
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, ctrlKey: true, bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const text = document.body.textContent ?? "";
  expect(text).toContain("Switch to web");
  expect(text).toContain("Switch to api");
  expect(text).toContain("Add Project");
});

test("Logs shows the selected Project's lines and the global lines, and one switch shows every Project", async () => {
  READS["/api/projects"] = PROJECTS;
  const before = READS["/api/logs"];
  const at = new Date().toISOString();
  READS["/api/logs"] = {
    lines: [
      { seq: 1, at, source: "loop", level: "info", text: "api: picked MET-1" },
      { seq: 2, at, source: "loop", level: "info", text: "web: picked MET-2" },
      { seq: 3, at, source: "loop", level: "info", text: "paused all agents" },
    ],
  };
  try {
    location.hash = "#/p/api/logs";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const texts = () =>
      Array.from(document.querySelectorAll('[role="log"] li'), (li) => li.lastChild?.textContent);
    expect(texts()).toEqual(["api: picked MET-1", "paused all agents"]);
    const every = document.querySelector<HTMLElement>('[data-slot="log-every-project"]');
    expect(every?.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      every?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(texts()).toEqual(["api: picked MET-1", "web: picked MET-2", "paused all agents"]);
  } finally {
    READS["/api/logs"] = before;
  }
});

test("Settings: the global pages say they are shared, and Team names the selected Project", async () => {
  READS["/api/projects"] = PROJECTS;
  location.hash = "#/p/web/settings/harnesses";
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.querySelector('[data-slot="settings-shared"]')?.textContent).toBe(
    "Shared by all Projects",
  );
  // Harnesses is Global scope's (MET-1037): Team sits in the Project's scope.
  expect(document.querySelector('main a[href="#/p/web/settings/team"]')).toBeNull();
  await act(async () => {
    location.hash = "#/p/web/settings/team";
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="settings-shared"]')).toBeNull();
  expect(document.querySelector("main header")?.textContent).toContain(
    "Each agent's role, harness and model in web.",
  );
  expect(requested).toContain("/api/projects/web/team");
});

test("the legacy loop's Settings pages carry no Project line", async () => {
  location.hash = "#/settings/harnesses";
  await renderApp();
  expect(document.querySelector('[data-slot="settings-shared"]')).toBeNull();
  // Connections too: no Project note, no task-source line.
  const connections = document.querySelector<HTMLAnchorElement>('a[href="#/settings/connections"]');
  await act(async () => {
    connections?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="connections-project"]')).toBeNull();
});

test("Connections can remove the selected Project's Linear key without touching the global key", async () => {
  READS["/api/projects"] = PROJECTS;
  const previous = READS["/api/status"];
  READS["/api/status"] = {
    checks: [{ id: "linear.key", state: "ok", detail: "Key set", fix: "" }],
  };
  const endpoint = "/api/projects/web/secrets/linear.api_key/remove";
  READS[endpoint] = {
    secret: { project: "web", id: "linear.api_key", set: false, stored: false, source: null },
    checks: [],
  };
  try {
    location.hash = "#/p/web/settings/connections";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const form = document.querySelector('form[aria-label="web Linear API key"]');
    const clickRemove = async () => {
      const remove = [...(form?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === "Remove",
      );
      expect(remove).toBeDefined();
      await act(async () => remove?.click());
    };
    await clickRemove();
    expect(requested).not.toContain(endpoint);
    await clickRemove();
    expect(requested).toContain(endpoint);
    expect(requested).not.toContain("/api/secrets/linear.api_key/remove");
  } finally {
    delete READS[endpoint];
    READS["/api/status"] = previous;
  }
});

test("Connections saves the selected Project's Linear key on the Project's route", async () => {
  READS["/api/projects"] = PROJECTS;
  const endpoint = "/api/projects/web/secrets/linear.api_key";
  READS[endpoint] = {
    secret: {
      project: "web",
      id: "linear.api_key",
      set: true,
      stored: true,
      source: "saved (Project)",
    },
    checks: [],
  };
  try {
    location.hash = "#/p/web/settings/connections";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const form = document.querySelector('form[aria-label="web Linear API key"]');
    const input = form?.querySelector<HTMLInputElement>("input");
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "lin_api_abc",
      );
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...(form?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Save",
    );
    await act(async () => save?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(requested).toContain(endpoint);
    // The global key's routes stay out of a Project key save.
    expect(requested).not.toContain("/api/secrets/linear.api_key");
    // The field reports the key as saved and hides the value again.
    expect(form?.querySelector("input")).toBeNull();
    expect(form?.querySelector('[role="status"]')?.textContent).toContain("this Project");
  } finally {
    delete READS[endpoint];
  }
});

test("Connections under a Project reads its own checks and task source (review R1)", async () => {
  READS["/api/projects"] = PROJECTS;
  READS["/api/projects/web/status"] = {
    checks: [
      { id: "linear.key", state: "ok", detail: "Key set", fix: "" },
      { id: "github.push", state: "warn", detail: "demo/web: WRITE", fix: "" },
    ],
  };
  READS["/api/projects/web/task-source"] = { source: "linear", configured: null };
  try {
    location.hash = "#/p/web/settings/connections";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    // The Project's own reads went out, scoped.
    expect(requested).toContain("/api/projects/web/status");
    expect(requested).toContain("/api/projects/web/task-source");
    // The cards describe the Project: the fixture's repo check shows, the daemon-wide
    // fixture's would not.
    expect(document.querySelector("main")?.textContent).toContain("demo/web: WRITE");
    expect(document.querySelector("main")?.textContent).toContain("Key set");
    // The task source card shows the Project's source, read-only.
    const card = document.querySelector('[data-slot="task-source"]');
    const checked = card?.querySelector<HTMLInputElement>("input[type=radio]:checked");
    expect(checked?.value).toBe("linear");
    expect(card?.querySelector("fieldset")?.hasAttribute("disabled")).toBe(true);
    // One plain line names what remains shared, and the header names the Project.
    const note = document.querySelector('[data-slot="connections-project"]');
    expect(note?.textContent).toContain("shared by all Projects");
    expect(document.querySelector("main header")?.textContent).toContain("in web.");
  } finally {
    delete READS["/api/projects/web/status"];
    delete READS["/api/projects/web/task-source"];
  }
});

test("the Settings Team save stays in the Project the page read (review R1)", async () => {
  READS["/api/projects"] = PROJECTS;
  READS["/api/projects/api/team"] = {
    agents: [{ name: "coordinator", role: "coordinator", harness: "claude-code", model: "" }],
    revision: "r1",
  };
  try {
    location.hash = "#/p/api/settings/team";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    // The selection moves while the page is open; the save keeps the page's Project.
    selectProject("web");
    const save = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Save and sync",
    );
    expect(save).toBeDefined();
    await act(async () => save?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(requested).toContain("/api/projects/api/team");
    // No read or write reached the other Project: the page never re-routes.
    expect(requested.filter((url) => url.startsWith("/api/projects/web/"))).toEqual([]);
  } finally {
    delete READS["/api/projects/api/team"];
    selectProject(undefined);
  }
});

test("Connections under a Project: a pending task-source read shows the loading shape, not the disabled choices (review R1)", async () => {
  READS["/api/projects"] = PROJECTS;
  READS["/api/projects/web/status"] = { checks: [] };
  READS["/api/projects/web/task-source"] = { source: "linear", configured: null };
  holdTaskSource();
  try {
    location.hash = "#/p/web/settings/connections";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    // The status read landed; the task-source read is still held.
    expect(requested).toContain("/api/projects/web/status");
    // The card slot is the loading shape, with no fieldset and no radios.
    expect(document.querySelector('[data-slot="task-source-loading"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="task-source"]')).toBeNull();
    taskSourceGate?.open();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    // The read lands and the choices show, with the Project's source checked.
    const card = document.querySelector('[data-slot="task-source"]');
    expect(card?.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value).toBe(
      "linear",
    );
    expect(card?.querySelector("fieldset")?.hasAttribute("disabled")).toBe(true);
  } finally {
    delete READS["/api/projects/web/status"];
    delete READS["/api/projects/web/task-source"];
  }
});

test("Connections under a Project: a failed task-source read shows Retry, which loads the choices (review R1)", async () => {
  READS["/api/projects"] = PROJECTS;
  READS["/api/projects/web/status"] = { checks: [] };
  READS["/api/projects/web/task-source"] = { source: "linear", configured: null };
  failTaskSource = true;
  try {
    location.hash = "#/p/web/settings/connections";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const card = document.querySelector('[data-slot="task-source"]');
    expect(card?.textContent).toContain("Could not read the task source.");
    const retry = [...(card?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    // The read works now; Retry runs the same scoped read once more.
    failTaskSource = false;
    await act(async () => retry?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(
      requested.filter((url) => url === "/api/projects/web/task-source").length,
    ).toBeGreaterThanOrEqual(2);
    const loaded = document.querySelector('[data-slot="task-source"]');
    expect(loaded?.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value).toBe(
      "linear",
    );
    expect(loaded?.querySelector('[role="alert"]')).toBeNull();
  } finally {
    delete READS["/api/projects/web/status"];
    delete READS["/api/projects/web/task-source"];
  }
});

test("a Project switch reads the new Project's task source again (review R1)", async () => {
  READS["/api/projects"] = PROJECTS;
  READS["/api/projects/web/status"] = { checks: [] };
  READS["/api/projects/api/status"] = { checks: [] };
  READS["/api/projects/web/task-source"] = { source: "linear", configured: null };
  READS["/api/projects/api/task-source"] = { source: "markdown", configured: "markdown" };
  try {
    location.hash = "#/p/web/settings/connections";
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(requested).toContain("/api/projects/web/task-source");
    const switcher = document.querySelector<HTMLElement>('[data-slot="project-switcher"]');
    await act(async () => {
      switcher?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const api = [...document.querySelectorAll<HTMLElement>('[data-slot="project-item"]')].find(
      (row) => row.textContent?.includes("api"),
    );
    await act(async () => {
      api?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(location.hash).toBe("#/p/api/settings/connections");
    expect(requested).toContain("/api/projects/api/task-source");
    const card = document.querySelector('[data-slot="task-source"]');
    expect(card?.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value).toBe(
      "markdown",
    );
  } finally {
    delete READS["/api/projects/web/status"];
    delete READS["/api/projects/api/status"];
    delete READS["/api/projects/web/task-source"];
    delete READS["/api/projects/api/task-source"];
  }
});

test("the Board not read badge is neutral, never hold amber or cue red (MET-1067)", async () => {
  const board = READS["/api/board"];
  READS["/api/board"] = { fetchedAt: null, issues: [], error: "Linear answered 503" };
  try {
    await renderApp();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const badge = [...document.querySelectorAll<HTMLElement>('header [data-slot="badge"]')].find(
      (b) => b.textContent === "Board not read",
    );
    expect(badge).toBeDefined();
    expect(badge?.className).not.toMatch(/warning|error|destructive/);
  } finally {
    READS["/api/board"] = board;
  }
});

test("phone layout keeps Project identity and one Pause control visible before the drawer opens", async () => {
  READS["/api/projects"] = PROJECTS;
  const match = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (query: string) => {
    const result = match(query);
    if (query === "(width < 640px)") Object.defineProperty(result, "matches", { value: true });
    return result;
  });
  await renderApp();
  const drawerButton = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open sidebar · api"]',
  );
  expect(drawerButton?.textContent).toContain("api");
  expect(document.querySelectorAll("[data-pause-control]")).toHaveLength(1);
  expect(document.querySelector("header [data-pause-control]")).not.toBeNull();
  await act(async () => drawerButton?.click());
  expect(
    document.querySelector('[data-slot="sidebar-drawer"] [data-slot="project-switcher"]'),
  ).not.toBeNull();
  expect(document.querySelectorAll("[data-pause-control]")).toHaveLength(1);
});

test("the switcher's Add Project entry and the palette's command open the Add Project dialog (MET-411)", async () => {
  READS["/api/projects"] = PROJECTS;
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  // The palette's Add Project command opens the three-step dialog.
  await act(async () => {
    dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, ctrlKey: true, bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    [...document.querySelectorAll('[role="option"]')]
      .find((el) => el.textContent === "Add Project")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="add-dialog"]')).not.toBeNull();
  expect(document.querySelector('[data-slot="add-name"]')).not.toBeNull();
  expect(document.querySelector('[data-slot="add-name-rule"]')?.textContent).toContain(
    "Lowercase letters",
  );
  // The dialog closes, and the switcher's entry opens it again.
  await act(async () => {
    document
      .querySelector('[data-slot="dialog-close"]')
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="add-dialog"]')).toBeNull();
  await act(async () => {
    document
      .querySelector('[data-slot="project-switcher"]')
      ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    document
      .querySelector('[data-slot="project-add"]')
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="add-dialog"]')).not.toBeNull();
});

/** Types into an input the way a person does: the value, then an input event. */
async function typeInto(selector: string, text: string): Promise<void> {
  const el = document.querySelector<HTMLInputElement>(selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
    el?.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Clicks the element a selector names, inside act. */
async function clickSlot(selector: string): Promise<void> {
  await act(async () => {
    document.querySelector<HTMLElement>(selector)?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Adds a local-tasks Project through the dialog, up to the saved state. */
async function addLocalProject(name: string): Promise<void> {
  await clickSlot('[data-slot="project-switcher"]');
  await act(async () => {
    document
      .querySelector('[data-slot="project-switcher"]')
      ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.querySelector<HTMLElement>('[data-slot="project-add"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await typeInto('[data-slot="add-name"]', name);
  await clickSlot('[data-slot="add-next"]');
  await typeInto('[data-slot="add-repo"]', `/work/${name}`);
  await clickSlot('[data-slot="add-next"]');
  await clickSlot('[data-slot="add-source-local"]');
  await clickSlot('[data-slot="add-next"]');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("Start selects the new Project, and the row the stream has since sent wins over the answer's (MET-411)", async () => {
  READS["/api/projects"] = PROJECTS;
  POSTS["/api/projects"] = {
    name: "shop",
    repos: ["/work/shop"],
    workingRepo: "/work/shop",
    state: "setup",
  };
  POSTS["/api/projects/shop/start"] = { state: "running", blocking: [], repo: "shop" };
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await addLocalProject("shop");
  expect(document.querySelector('[data-slot="add-saved"]')?.textContent).toContain("shop");

  // Start is in flight while the daemon's `projects` event lands: the new Project runs.
  holdStart();
  await clickSlot('[data-slot="add-start"]');
  await pushFrame("projects", {
    projects: [
      ...PROJECTS.projects,
      { name: "shop", repos: ["/work/shop"], workingRepo: "/work/shop", state: "running" },
    ],
  });
  startGate?.open();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(document.querySelector('[data-slot="add-dialog"]')).toBeNull();
  expect(location.hash).toBe("#/p/shop/");
  // The switcher shows the Project Start left running, not the setup row the add answered.
  expect(
    document.querySelector('[data-slot="project-switcher"]')?.getAttribute("aria-label"),
  ).toContain("Project: shop, running");
});

test("on a phone the drawer closes behind the Add Project dialog (MET-411)", async () => {
  READS["/api/projects"] = PROJECTS;
  const match = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (query: string) => {
    const result = match(query);
    if (query === "(width < 640px)") Object.defineProperty(result, "matches", { value: true });
    return result;
  });
  await renderApp();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await clickSlot('button[aria-label="Open sidebar · api"]');
  expect(
    document.querySelector('[data-slot="sidebar-drawer"] [data-slot="project-switcher"]'),
  ).not.toBeNull();
  await act(async () => {
    document
      .querySelector('[data-slot="sidebar-drawer"] [data-slot="project-switcher"]')
      ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="project-menu"]')).not.toBeNull();
  await act(async () => {
    // The menu is portalled, so its Add Project entry is not inside the drawer element.
    document
      .querySelector('[data-slot="project-add"]')
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[data-slot="add-dialog"]')).not.toBeNull();
  // One layer at a time: the drawer is gone, so the dialog owns the screen.
  expect(document.querySelector('[data-slot="sidebar-drawer"]')).toBeNull();
});

// --- the Coordinator row's unread badge (MET-438) ---------------------------

const noticeAt = (seq: number, kind: "needs_input" | "notice" = "needs_input") => ({
  seq,
  v: 1,
  id: `n-${seq}`,
  at: new Date().toISOString(),
  type: "notice",
  issueKey: "MET-16",
  issueId: "issue-16",
  kind,
  reason: "QA failed 2 times",
  prLinks: ["https://github.com/o/r/pull/52"],
  nextStep: "Move it to Ready to retry",
});

/** A 2,500-item render is slow on a shared CI runner: past vitest's 5 s default there. */
const LONG_THREAD_TIMEOUT_MS = 30_000;

test(
  "the shell keeps no 1 s clock: an idle Coordinator view commits nothing for 5 s (MET-1025)",
  async () => {
    const before = READS["/api/coordinator/messages"];
    const items = Array.from({ length: 2500 }, (_, i) => ({
      seq: i + 1,
      v: 1,
      id: `m-${i + 1}`,
      at: new Date().toISOString(),
      turnId: `t-${Math.floor(i / 2)}`,
      ...(i % 2 === 0
        ? { type: "user", text: `Question ${i}` }
        : { type: "assistant", text: `**Answer** ${i}` }),
    }));
    READS["/api/coordinator/messages"] = { threadId: "demo", version: 1, items };
    location.hash = "#/coordinator";
    const commits: string[] = [];
    vi.useFakeTimers();
    try {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <Profiler id="app" onRender={(_id, phase) => commits.push(phase)}>
            <App />
          </Profiler>,
        );
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(0);
          await Promise.resolve();
        });
      }
      expect(
        document.querySelectorAll('[data-slot="coordinator-thread-list"] [data-owner]').length,
      ).toBe(1250);
      const settled = commits.length;
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(commits.slice(settled), "no commit anywhere while idle").toEqual([]);
    } finally {
      vi.useRealTimers();
      READS["/api/coordinator/messages"] = before;
    }
  },
  LONG_THREAD_TIMEOUT_MS,
);

test("the unread count reads only notice and question items, never the full thread (MET-1025)", async () => {
  location.hash = "#/board";
  await renderApp();
  const thread = requested.filter((url) => url.includes("/coordinator/messages"));
  expect(thread).toContain("/api/coordinator/messages?after=0&types=notice,question");
  expect(thread).not.toContain("/api/coordinator/messages");
  // The snapshot-required refill reads the same filter, never the whole thread.
  requested.length = 0;
  await pushFrame("snapshot-required", {});
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const refill = requested.filter((url) => url.includes("/coordinator/messages"));
  expect(refill.length).toBeGreaterThan(0);
  expect(refill.every((url) => url.includes("types=notice,question"))).toBe(true);
});

test("the Coordinator row counts unread notices and questions, and clears when the chat is open", async () => {
  const before = READS["/api/coordinator/messages"];
  READS["/api/coordinator/messages"] = {
    threadId: "demo",
    version: 1,
    items: [
      {
        seq: 1,
        v: 1,
        id: "q-1",
        at: new Date().toISOString(),
        type: "question",
        issueKey: "MET-12",
        issueId: "issue-12",
        trigger: "money",
        question: "Spend on the paid API?",
        source: "grill",
        movedIssueIds: ["issue-12"],
      },
      {
        seq: 2,
        v: 1,
        id: "u-2",
        at: new Date().toISOString(),
        type: "user",
        turnId: "t1",
        text: "hi",
      },
      noticeAt(3, "notice"),
    ],
  };
  try {
    await renderApp();
    const badge = () => document.querySelector<HTMLElement>('[data-slot="coordinator-unread"]');
    // A question and a notice; the owner's own message is not counted.
    expect(badge()?.textContent).toBe("2 unread coordinator messages");
    // The number carries a word for the screen reader, never the number alone.
    expect(badge()?.querySelector(".sr-only")?.textContent).toBe(" unread coordinator messages");
    // The tooltip says what the count counts (MET-1068).
    expect(badge()?.getAttribute("title")).toBe("2 unread coordinator messages");

    // A new notice raises the count.
    await pushFrame("coordinator.notice", noticeAt(4));
    expect(badge()?.textContent).toBe("3 unread coordinator messages");
    // The daemon's thread now holds it too, so the chat's own read finds it.
    const view = READS["/api/coordinator/messages"] as { items: unknown[] };
    view.items.push(noticeAt(4));

    // Opening the chat marks it seen: the badge goes and the Project's last seen seq is kept.
    await go("coordinator");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(badge()).toBeNull();
    expect(localStorage.getItem("harnessd.coordinator.lastSeen.")).toBe("4");
    // The chat shows the notice as a card.
    expect(document.querySelector('[data-notice-card="n-4"]')).not.toBeNull();
  } finally {
    READS["/api/coordinator/messages"] = before;
  }
});

const userAt = (seq: number) => ({
  seq,
  v: 1,
  id: `u-${seq}`,
  at: new Date().toISOString(),
  type: "user",
  turnId: `t-${seq}`,
  text: `Message ${seq}`,
});

test("a notice behind the history window stays unread until Show earlier shows it (review R4)", async () => {
  const before = READS["/api/coordinator/messages"];
  READS["/api/coordinator/messages"] = {
    threadId: "demo",
    version: 1,
    items: [
      userAt(1),
      noticeAt(2),
      userAt(3),
      {
        seq: 4,
        v: 1,
        id: "c-4",
        at: new Date().toISOString(),
        type: "compaction",
        summary: "Earlier talk.",
        replaces: ["u-1"],
      },
      userAt(5),
      noticeAt(6),
    ],
  };
  try {
    location.hash = "#/board";
    await renderApp();
    const badge = () => document.querySelector<HTMLElement>('[data-slot="coordinator-unread"]');
    expect(badge()?.textContent).toBe("2 unread coordinator messages");
    // The chat opens on the window from seq 4: notice 6 is on screen, notice 2 is not.
    await go("coordinator");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('[data-notice-card="n-6"]')).not.toBeNull();
    expect(document.querySelector('[data-notice-card="n-2"]')).toBeNull();
    expect(badge()?.textContent).toBe("1 unread coordinator message");
    expect(localStorage.getItem("harnessd.coordinator.lastSeen.")).toBeNull();
    // Show earlier brings notice 2 in: now the owner saw it, and the badge goes.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-slot="coordinator-earlier-button"]')
        ?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('[data-notice-card="n-2"]')).not.toBeNull();
    expect(badge()).toBeNull();
    expect(localStorage.getItem("harnessd.coordinator.lastSeen.")).toBe("6");
  } finally {
    READS["/api/coordinator/messages"] = before;
  }
});

test("an unread refill reads from the last seen seq, so a notice a failed read missed still counts (review R5)", async () => {
  const before = READS["/api/coordinator/messages"];
  const view = { threadId: "demo", version: 1, items: [] as unknown[] };
  READS["/api/coordinator/messages"] = view;
  try {
    location.hash = "#/board";
    await renderApp();
    const badge = () => document.querySelector<HTMLElement>('[data-slot="coordinator-unread"]');
    expect(badge()).toBeNull();
    // Notice 2 lands while the stream is down, and the snapshot refill's read fails.
    view.items.push(noticeAt(2));
    failThreadRead = true;
    requested.length = 0;
    await pushFrame("snapshot-required", {});
    expect(requested).toContain("/api/coordinator/messages?after=0&types=notice,question");
    // Notice 3 then arrives live.
    view.items.push(noticeAt(3));
    await pushFrame("coordinator.notice", noticeAt(3));
    // The next refill (the stream's retry, or a new snapshot) reads from the last seen seq
    // again, so notice 2 counts too.
    requested.length = 0;
    await pushFrame("snapshot-required", {});
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(requested).toContain("/api/coordinator/messages?after=0&types=notice,question");
    expect(badge()?.textContent).toBe("2 unread coordinator messages");
  } finally {
    READS["/api/coordinator/messages"] = before;
  }
});

test("a hold that ended before its snapshot arrived never shows (review R10)", async () => {
  const start = new Date("2026-06-01T10:00:00Z").getTime();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  const loop = READS["/api/loop"];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  READS["/api/loop"] = {
    state: "running",
    blocking: [],
    repo: "harnessd",
    limits: [
      // Ended five minutes after mount, before the read below lands.
      { harness: "claude-code", until: new Date(start + 5 * 60_000).toISOString(), backoff: false },
      { harness: "codex", until: new Date(start + 60 * 60_000).toISOString(), backoff: false },
    ],
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (unscoped(url) === "/api/loop") await gate;
    return fetchStub(input, init);
  });
  try {
    await renderApp();
    vi.setSystemTime(start + 10 * 60_000);
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const header = document.querySelector("header")?.textContent ?? "";
    expect(header).toContain("Codex limited");
    expect(header).not.toContain("Claude Code limited");
  } finally {
    vi.useRealTimers();
    READS["/api/loop"] = loop;
  }
});

test("three holds: a phone shows the first and a count, and the live region keeps all (MET-1067)", async () => {
  const loop = READS["/api/loop"];
  const until = new Date(Date.now() + 40 * 60_000).toISOString();
  READS["/api/loop"] = {
    state: "running",
    blocking: [],
    repo: "harnessd",
    limits: [
      { harness: "claude-code", until, backoff: false },
      { harness: "codex", until, backoff: false },
      { harness: "opencode", until, backoff: false },
    ],
  };
  try {
    await renderApp();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const strip = [...document.querySelectorAll('header p[role="status"]')].find(
      (p) => p.querySelector("span[title]") !== null,
    );
    const holds = [...(strip?.querySelectorAll<HTMLElement>("span[title]") ?? [])].filter(
      (el) => el.dataset.slot !== "hold-more",
    );
    expect(holds).toHaveLength(3);
    // Below 768 px only the first hold takes room beside the buttons.
    expect(holds[0]?.className).not.toContain("max-md:sr-only");
    // It truncates before it reaches the count or the buttons.
    expect(holds[0]?.className).toContain("max-md:shrink");
    expect(holds[1]?.className).toContain("max-md:sr-only");
    expect(holds[2]?.className).toContain("max-md:sr-only");
    const more = strip?.querySelector<HTMLElement>('[data-slot="hold-more"]');
    expect(more?.textContent).toBe("+2");
    // MET-1069: with three holds the count stays up to 2xl, so each shown chip keeps its
    // name beside its logo, and the other holds fold into the count.
    expect(more?.className).toContain("2xl:hidden");
    expect(holds[1]?.className).toContain("max-2xl:sr-only");
    expect(more?.getAttribute("aria-hidden")).toBe("true");
    // A screen reader still hears every hold.
    expect(strip?.textContent).toContain("Claude Code");
    expect(strip?.textContent).toContain("OpenCode");
  } finally {
    READS["/api/loop"] = loop;
  }
});

test("the Coordinator row shows no badge when every notice was seen", async () => {
  const before = READS["/api/coordinator/messages"];
  READS["/api/coordinator/messages"] = { threadId: "demo", version: 1, items: [noticeAt(5)] };
  localStorage.setItem("harnessd.coordinator.lastSeen.", "5");
  try {
    await renderApp();
    expect(document.querySelector('[data-slot="coordinator-unread"]')).toBeNull();
  } finally {
    READS["/api/coordinator/messages"] = before;
  }
});
