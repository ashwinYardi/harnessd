// Renders the app shell into happy-dom with the daemon stubbed (MET-301): fixed JSON for the
// read routes, and an event stream that sends no frames. The tests check the shell's moving
// parts (MET-303): the Studio default (MET-326), the routes-table sidebar links, the #/agents alias,
// the Coordinator empty state, the loop-state block with its two separate stream facts, the
// single pause control, and the detail pane that opens and closes on Esc and puts focus back
// on the opener's current node (review R2, R3). No network, no daemon.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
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
  "/api/coordinator/messages": { threadId: "demo", version: 1, items: [] },
  "/api/coordinator/state": { state: "idle", openCount: 0 },
};

let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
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
  return new Response(JSON.stringify(READS[url] ?? {}), {
    headers: { "content-type": "application/json" },
  });
};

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
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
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
  const button = document.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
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
