// The Team view as teammate cards (MET-305): one card per agent with a generated avatar,
// live state from events, harness and model menus that save through POST /api/team, and the
// card opener that opens the member's activity in the detail pane. The daemon is stubbed
// like App.dom.test.tsx: fixed JSON for the reads, a stream the tests push frames into.

import type { TeamAgent } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";

const minute = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

// Seconds, not minutes, so the merges stay in today's local day unless a run straddles 00:00.
const merge = (n: number, secondsAgo: number, author: string, roles: string[]) => ({
  pr: 100 + n,
  key: `MET-${n}`,
  title: `Merged ${n}`,
  mergedAt: ago(secondsAgo * 1000),
  author,
  roles,
});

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
          title: "Board API reads open issues from Linear",
          startedAt: ago(26 * minute),
          budgetMs: 30 * minute,
          tokens: 184_300,
          lastAction: "Bash pnpm --filter @harnessd/daemon test",
          stopping: false,
          harness: "opencode",
          // The parent's weighted sum against its M budget (MET-330): 93 percent.
          budget: { used: 5_580_000, limit: 6_000_000 },
        },
      ],
    },
    {
      name: "frontend",
      role: "frontend",
      harness: "claude-code",
      runs: [
        {
          issueKey: "MET-42",
          title: "Agent list shows task, elapsed time and budget",
          startedAt: ago(41 * minute),
          budgetMs: 120 * minute,
          tokens: 96_800,
          stopping: true,
          harness: "claude-code",
        },
      ],
    },
    { name: "qa", role: "qa", harness: "codex", runs: [] },
    { name: "docs", role: "frontend", harness: "claude-code", runs: [] },
  ],
  lastPollAt: null,
  maxConcurrent: 2,
  limits: [{ harness: "codex", until: ahead(30 * minute), backoff: false }],
};

const TEAM = {
  agents: [
    { name: "coordinator", role: "coordinator", harness: "claude-code", model: "" },
    { name: "backend", role: "backend", harness: "opencode", model: "opencode-go/glm-5.3-flash" },
    { name: "frontend", role: "frontend", harness: "claude-code", model: "" },
    { name: "qa", role: "qa", harness: "codex", model: "gpt-5" },
    { name: "docs", role: "frontend", harness: "claude-code", model: "" },
  ],
};

const capabilities = (over: Record<string, unknown> = {}) => ({
  resume: true,
  interrupt: false,
  readOnly: true,
  streamingDeltas: false,
  models: { kind: "none" },
  effort: [],
  ...over,
});

const CLAUDE_EFFORT = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORT = ["minimal", "low", "medium", "high"];

const HARNESS_CARDS = {
  harnesses: [
    {
      id: "claude-code",
      name: "Claude Code",
      required: true,
      bin: null,
      checks: [],
      commands: { install: "", update: "", signin: "" },
      job: null,
      capabilities: capabilities({
        streamingDeltas: true,
        models: { kind: "claude-help", argv: ["--help"] },
        effort: CLAUDE_EFFORT,
      }),
    },
    {
      id: "codex",
      name: "Codex",
      required: true,
      bin: null,
      checks: [],
      commands: { install: "", update: "", signin: "" },
      job: null,
      // The fixture turns readOnly off, so the coordinator's menu must not enable Codex.
      capabilities: capabilities({
        readOnly: false,
        models: { kind: "codex-app-server", argv: ["app-server"] },
        effort: CODEX_EFFORT,
      }),
    },
    {
      id: "opencode",
      name: "OpenCode",
      required: false,
      bin: null,
      checks: [],
      commands: { install: "", update: "", signin: "" },
      job: null,
      capabilities: capabilities({ models: { kind: "cli", argv: ["models", "--standalone"] } }),
    },
  ],
};

const READS: Record<string, unknown> = {
  "/api/agents": AGENTS,
  "/api/coordinator/state": { state: "idle", openCount: 0 },
  "/api/team": TEAM,
  "/api/harnesses": HARNESS_CARDS,
  // The live lists (MET-343): Claude Code's aliases from its help, Codex's model/list with
  // one model that names its own levels, OpenCode's ids with no separate effort (D-036).
  "/api/harnesses/claude-code/models": {
    models: ["fable", "opus", "sonnet"],
    effort: CLAUDE_EFFORT,
  },
  "/api/harnesses/codex/models": {
    models: ["gpt-5", "gpt-5-codex"],
    effort: CODEX_EFFORT,
    modelEffort: { "gpt-5-codex": ["low", "medium", "high"] },
  },
  "/api/harnesses/opencode/models": {
    models: ["opencode-go/glm-5.3-flash", "deepseek/deepseek-chat"],
    effort: [],
  },
  "/api/logs": {
    lines: [
      {
        seq: 1,
        at: ago(20 * minute),
        source: "backend",
        issueKey: "MET-41",
        level: "info",
        text: "Bash pnpm --filter @harnessd/daemon test",
      },
      {
        seq: 2,
        at: ago(19 * minute),
        source: "loop",
        level: "info",
        text: "MET-41: backend started",
      },
      {
        seq: 3,
        at: ago(18 * minute),
        source: "backend",
        issueKey: "MET-41",
        level: "info",
        text: "Edit packages/daemon/src/app.ts",
      },
      {
        seq: 4,
        at: ago(17 * minute),
        source: "backend",
        issueKey: "MET-99",
        level: "info",
        text: "another issue",
      },
    ],
  },
  "/api/board": { fetchedAt: null, issues: [] },
  // Today's merges (MET-330): four by backend, one by an outside author with the qa and
  // frontend roles. qa's role is unique, so it counts; frontend's is shared with docs.
  "/api/studio": {
    lanes: [],
    at: ago(0),
    merges: [
      merge(30, 1, "backend", ["backend"]),
      merge(31, 2, "backend", ["backend"]),
      merge(32, 3, "backend", ["backend", "reviewer"]),
      merge(33, 4, "backend", ["backend"]),
      merge(34, 5, "someone", ["qa", "frontend"]),
    ],
  },
  "/api/loop": {
    state: "running",
    blocking: [],
    repo: "harnessd",
    limits: [{ harness: "codex", until: ahead(30 * minute), backoff: false }],
  },
  "/api/pause": { paused: false },
  "/api/status": { checks: [] },
};

interface PostAnswer {
  status: number;
  body: unknown;
}
const posts: Array<{ path: string; body: unknown }> = [];
let readsAfterPost = 0;
let savedRows: TeamAgent[] | undefined;
let nextPost: PostAnswer | undefined;
/** The model checks the menus ran (MET-1040), and the next check's answer. Default: ok. */
const checks: Array<{ path: string; body: unknown }> = [];
let nextCheck: PostAnswer | undefined;
/** When set, each check answer waits for it (review R3). */
let checkGate: Promise<void> | undefined;
// One POST is answered 409 stale_team: a Settings save lands between the picker's read
// and its post, so the roster gains a teammate and the revision moves (review R1).
let conflictOnce = false;
/** When set, the read of this path is held until the test releases it (review R1's race). */
let heldRead: { path: string; promise: Promise<void>; open: () => void } | undefined;
const holdRead = (path: string): void => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  heldRead = { path, promise, open };
};
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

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
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  if (init?.method === "POST" && path.endsWith("/models/check")) {
    checks.push({ path, body: JSON.parse(String(init.body)) });
    const answer = nextCheck ?? { status: 200, body: { result: "ok" } };
    if (checkGate) await checkGate;
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  }
  if (init?.method === "POST" && path.endsWith("/api/team")) {
    const body = JSON.parse(String(init.body)) as { agents: TeamAgent[] };
    posts.push({ path, body });
    if (conflictOnce) {
      conflictOnce = false;
      // A Settings save lands between the picker's read and its post: the roster gains a
      // teammate and the revision moves. The retry re-reads the same Project's route.
      READS[path] = {
        agents: [
          ...TEAM.agents,
          { name: "scout", role: "backend", harness: "claude-code", model: "" },
        ],
        revision: "r2",
      };
      return new Response(
        JSON.stringify({
          error: "stale_team",
          message: "The team changed since it was read. Reload the team and pick again.",
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }
    // The route answers with the saved team; the stub echoes the posted rows.
    const answer = nextPost ?? { status: 200, body: { agents: body.agents, synced: [] } };
    if (answer.status === 200) savedRows = (answer.body as { agents: TeamAgent[] }).agents;
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  }
  if (heldRead?.path === path) await heldRead.promise;
  if (path.endsWith("/api/team") && posts.length > 0) readsAfterPost++;
  // A Project-scoped read answers with its own fixture, or its unscoped one (review R1).
  const scoped = path.replace(/^\/api\/projects\/[^/]+\//, "/api/");
  const read =
    path === "/api/team" && savedRows ? { agents: savedRows } : (READS[path] ?? READS[scoped]);
  return new Response(JSON.stringify(read ?? {}), {
    headers: { "content-type": "application/json" },
  });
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
  posts.length = 0;
  checks.length = 0;
  nextCheck = undefined;
  checkGate = undefined;
  readsAfterPost = 0;
  savedRows = undefined;
  nextPost = undefined;
  conflictOnce = false;
  heldRead = undefined;
  // The stream client is a module singleton: its held controller from the first mount
  // stays the one the tests push through, so it is not reset here.
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  location.hash = "#/team";
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  location.hash = "";
});

async function renderTeam(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {});
  // The view's own reads (team rows, harness cards, model lists) land after the shell's.
  await settle();
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const cards = (): HTMLElement[] => [
  ...(container?.querySelectorAll<HTMLElement>("[data-agent-card]") ?? []),
];
const card = (name: string): HTMLElement | undefined =>
  cards().find((c) => c.getAttribute("data-agent-name") === name);
const trigger = (scope: Element, label: string): HTMLButtonElement | null =>
  scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

/** The select items of the one popup whose trigger is expanded, if any. */
const openItems = (): HTMLElement[] => {
  const t = document.querySelector<HTMLButtonElement>(
    '[data-slot="select-trigger"][aria-expanded="true"]',
  );
  const popup = t?.getAttribute("aria-controls");
  return popup
    ? [
        ...(document
          .getElementById(popup)
          ?.querySelectorAll<HTMLElement>('[data-slot="select-item"]') ?? []),
      ]
    : [];
};

const texts = (): string[] => openItems().map((el) => el.textContent ?? "");

async function openMenu(t: HTMLButtonElement | null): Promise<void> {
  expect(t).not.toBeNull();
  await act(async () => {
    t?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function closeMenus(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function pick(text: string): Promise<void> {
  const item = openItems().find((el) => el.textContent === text);
  expect(item).not.toBeUndefined();
  await act(async () => {
    item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    item?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

/** Sets a controlled input's value the way typing lands in React. */
async function typeInto(field: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Pushes one server-sent event frame through the held stream. */
async function push(type: string, data: unknown): Promise<void> {
  await act(async () => {
    stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("one card per agent, grouped by role, with avatar, name, role, harness and model", async () => {
  await renderTeam();
  // docs has the frontend role, so it joins the frontend group (MET-1081).
  expect(cards().map((c) => c.getAttribute("data-agent-name"))).toEqual([
    "coordinator",
    "backend",
    "frontend",
    "docs",
    "qa",
  ]);
  expect(document.querySelectorAll('[data-slot="agent-avatar"]').length).toBe(5);
  const backend = card("backend");
  // The role chip names the role as the comp does (MET-330).
  expect(backend?.querySelector("[data-agent-role]")?.textContent).toBe("Backend");
  expect(backend?.textContent).toContain("opencode");
  expect(backend?.textContent).toContain("opencode-go/glm-5.3-flash");
});

/** The role groups on screen, each with its card names. */
const roleGroups = (): Array<{ role: string; heading: string; names: string[] }> =>
  [...(container?.querySelectorAll<HTMLElement>("[data-role-group]") ?? [])].map((g) => ({
    role: g.getAttribute("data-role-group") ?? "",
    heading: g.querySelector('[data-slot="role-group-head"]')?.textContent ?? "",
    names: [...g.querySelectorAll("[data-agent-card]")].map(
      (c) => c.getAttribute("data-agent-name") ?? "",
    ),
  }));

const role = (name: string, kind: string, preset = false) => ({
  name,
  kind,
  preset,
  skills: [],
  instructions: "",
  areas: [],
  source: preset ? "preset" : "repo",
});
// GET /api/roles order: presets first, then custom roles by name (D-101).
const ROLES = {
  roles: [
    role("coordinator", "coordinator", true),
    role("backend", "builder", true),
    role("frontend", "builder", true),
    role("qa", "qa", true),
    role("reviewer", "reviewer", true),
    role("docs", "builder"),
    role("smoke", "qa"),
  ],
  revision: "r1",
};

test("the groups follow GET /api/roles order; a role with no agent has no group (MET-1081)", async () => {
  const agents = READS["/api/agents"];
  const team = READS["/api/team"];
  // The snapshot lists the custom role first; the group order still follows the roles route.
  READS["/api/agents"] = {
    ...AGENTS,
    agents: [
      { name: "scribe", role: "docs", kind: "builder", harness: "claude-code", runs: [] },
      ...AGENTS.agents,
    ],
  };
  READS["/api/team"] = {
    agents: [
      { name: "scribe", role: "docs", kind: "builder", harness: "claude-code", model: "" },
      ...TEAM.agents,
    ],
  };
  READS["/api/roles"] = ROLES;
  try {
    await renderTeam();
    expect(roleGroups().map((g) => [g.role, g.names])).toEqual([
      ["coordinator", ["coordinator"]],
      ["backend", ["backend"]],
      ["frontend", ["frontend", "docs"]],
      ["qa", ["qa"]],
      ["docs", ["scribe"]],
    ]);
    const heads = roleGroups().map((g) => g.heading);
    // The heading names the role, its kind in words and its agent count.
    expect(heads[4]).toContain("docs · builder");
    expect(heads[4]).toContain("1 agent");
    expect(heads[2]).toContain("frontend · builder");
    expect(heads[2]).toContain("2 agents");
    // The coordinator keeps its own group, and a kind that is its name reads once.
    expect(heads[0]).toContain("coordinator");
    expect(heads[0]).not.toContain("coordinator · coordinator");
  } finally {
    READS["/api/agents"] = agents;
    READS["/api/team"] = team;
    delete READS["/api/roles"];
  }
});

test("each card shows its level in one plain word next to the role chip; none reads Senior", async () => {
  const team = READS["/api/team"];
  READS["/api/team"] = {
    agents: TEAM.agents.map((a) =>
      a.name === "docs"
        ? { ...a, level: "junior" }
        : a.name === "qa"
          ? { ...a, level: "senior" }
          : a,
    ),
  };
  try {
    await renderTeam();
    const level = (name: string) =>
      card(name)?.querySelector<HTMLElement>('[data-slot="team-level"]');
    expect(level("docs")?.textContent).toBe("Junior");
    expect(level("qa")?.textContent).toBe("Senior");
    expect(level("backend")?.textContent).toBe("Senior");
    // The word sits in the meta row, right after the chip, with no colour of its own.
    const meta = card("docs")?.querySelector('[data-slot="team-meta"]');
    expect(level("docs")?.previousElementSibling?.hasAttribute("data-agent-role")).toBe(true);
    expect(meta?.contains(level("docs") ?? null)).toBe(true);
    expect(level("docs")?.className).not.toMatch(/(bg|text)-(gel|warning|success|error|primary)/);
  } finally {
    READS["/api/team"] = team;
  }
});

test("an agent that changes role moves to its new group only after the pin clears", async () => {
  await renderTeam();
  const backendCard = card("backend") as HTMLElement;
  await act(async () => {
    backendCard.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const moved = {
    ...AGENTS,
    agents: AGENTS.agents.map((a) => (a.name === "backend" ? { ...a, role: "frontend" } : a)),
  };
  await push("agents", moved);
  // Held: the focused card keeps its group and its place.
  expect(roleGroups().find((g) => g.role === "backend")?.names).toEqual(["backend"]);
  await act(async () => {
    card("backend")?.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // Released: the card moves to its new group, and the empty group goes.
  expect(roleGroups().map((g) => [g.role, g.names])).toEqual([
    ["coordinator", ["coordinator"]],
    ["frontend", ["backend", "frontend", "docs"]],
    ["qa", ["qa"]],
  ]);
  await push("agents", AGENTS);
});

/** Focus enters a card, so it pins; `leave` takes focus out again. */
async function focusCard(name: string, leave = false): Promise<void> {
  await act(async () => {
    card(name)?.dispatchEvent(new FocusEvent(leave ? "focusout" : "focusin", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("a role that gains its first agent above a pinned card waits for the release (review R2)", async () => {
  const noBackend = { ...AGENTS, agents: AGENTS.agents.filter((a) => a.name !== "backend") };
  await renderTeam();
  await push("agents", noBackend);
  expect(roleGroups().map((g) => g.role)).toEqual(["coordinator", "frontend", "qa"]);
  await focusCard("qa");
  const before = cards().map((c) => c.getAttribute("data-agent-name"));
  // backend gains its agent again: its group sorts above the pinned qa card.
  await push("agents", AGENTS);
  expect(roleGroups().map((g) => g.role)).toEqual(["coordinator", "frontend", "qa"]);
  expect(cards().map((c) => c.getAttribute("data-agent-name"))).toEqual(before);
  await focusCard("qa", true);
  expect(roleGroups().map((g) => g.role)).toEqual(["coordinator", "backend", "frontend", "qa"]);
});

test("a pinned card's group keeps its span while teammates join it (review R3)", async () => {
  await renderTeam();
  const span = (role: string) =>
    container?.querySelector(`[data-role-group="${role}"]`)?.getAttribute("data-span");
  expect(span("coordinator")).toBe("1");
  expect(span("backend")).toBe("1");
  await focusCard("backend");
  const two = ["scout", "ranger"].map((name) => ({
    name,
    role: "backend",
    harness: "claude-code",
    runs: [],
  }));
  await push("agents", { ...AGENTS, agents: [...AGENTS.agents, ...two] });
  // The group spans one column still: the new cards wrap under the pinned one.
  expect(span("backend")).toBe("1");
  expect(roleGroups().find((g) => g.role === "backend")?.names).toEqual([
    "backend",
    "scout",
    "ranger",
  ]);
  const section = container?.querySelector<HTMLElement>('[data-role-group="backend"]');
  expect(section?.style.getPropertyValue("--group-rows-3")).toBe("10");
  await focusCard("backend", true);
  // Released: the group takes the row of three.
  expect(span("backend")).toBe("3");
  expect(section?.style.getPropertyValue("--group-rows-3")).toBe("4");
  await push("agents", AGENTS);
});

test("with no teammates, the empty state lists the roles there are to staff", async () => {
  const agents = READS["/api/agents"];
  READS["/api/agents"] = { ...AGENTS, agents: [] };
  try {
    await renderTeam();
    const empty = document.querySelector('[data-slot="team-empty"]');
    const listed = [...(empty?.querySelectorAll("[data-agent-role]") ?? [])].map(
      (el) => el.textContent,
    );
    expect(listed).toEqual(["Coordinator", "Backend", "Frontend", "QA", "Reviewer"]);
  } finally {
    READS["/api/agents"] = agents;
  }
});

test("a Project role of kind qa wears the qa gel on the card's avatar and its chip (MET-1065)", async () => {
  const agents = READS["/api/agents"];
  const team = READS["/api/team"];
  READS["/api/agents"] = {
    ...AGENTS,
    agents: [
      ...AGENTS.agents,
      { name: "smoke", role: "smoke", kind: "qa", harness: "codex", runs: [] },
    ],
  };
  READS["/api/team"] = {
    agents: [
      ...TEAM.agents,
      { name: "smoke", role: "smoke", kind: "qa", harness: "codex", model: "" },
    ],
  };
  try {
    await renderTeam();
    const smoke = card("smoke");
    expect(smoke?.querySelector('[data-slot="agent-avatar"]')?.innerHTML).toContain("--gel-qa");
    const chip = smoke?.querySelector<HTMLElement>("[data-agent-role]");
    expect(chip?.className).toContain("--gel-qa");
    expect(chip?.textContent).toBe("Smoke");
  } finally {
    READS["/api/agents"] = agents;
    READS["/api/team"] = team;
  }
});

test("the live state comes from the events: working, paused, limited and idle", async () => {
  await renderTeam();
  expect(
    card("backend")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("working");
  expect(card("backend")?.querySelector('[data-slot="team-run-key"]')?.textContent).toBe("MET-41");
  expect(card("backend")?.textContent).toContain("Working");
  expect(
    card("frontend")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("paused");
  expect(card("qa")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "limited",
  );
  expect(card("qa")?.textContent).toContain("limited until");
  expect(
    card("docs")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("idle");

  // A plain wait (this frontend run is stopping for the pause) is a held state, so its
  // lamp is a hollow hold ring and never cue red; limited's is the same hollow hold
  // (tokens.md, D-075). Working's lamp is solid go.
  const lamp = (name: string) =>
    card(name)?.querySelector<HTMLElement>('[data-slot="agent-state-lamp"]');
  expect(lamp("backend")?.className).toContain("bg-success");
  expect(lamp("frontend")?.className).toContain("border-warning");
  expect(lamp("frontend")?.className).not.toContain("bg-error");
  expect(lamp("frontend")?.className).not.toContain("bg-destructive");
  expect(lamp("qa")?.className).toContain("border-warning");
  expect(lamp("qa")?.className).not.toContain("bg-error");
  expect(lamp("qa")?.className).not.toContain("bg-destructive");

  // An agents event applies in place: the hold lifts, so qa turns idle without a reload.
  await push("agents", { ...AGENTS, limits: [] });
  expect(card("qa")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "idle",
  );
});

test("the board's marks cue the card: an issue in Needs input is needs you", async () => {
  await renderTeam();
  // The board marks an issue backend holds as Needs input, so the card turns cue red —
  // even while its run is live, because the owner's action is the louder fact (D-075) —
  // and it says so in a word, never colour alone.
  await push("board", {
    fetchedAt: ago(0),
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
        updatedAt: ago(0),
        agent: "backend",
      },
    ],
  });
  expect(
    card("backend")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("needs_you");
  expect(card("backend")?.querySelector('[data-slot="agent-lamp"]')).not.toBeNull();
  expect(card("backend")?.textContent).toContain("Needs you on MET-16");
});

test("each card keeps the teammate's name and its state line together (review R1)", async () => {
  await renderTeam();
  for (const name of ["coordinator", "backend", "frontend", "qa", "docs"]) {
    const el = card(name);
    expect(el).not.toBeUndefined();
    // The name renders in full beside its 72 px character, inside the opener.
    const nameSpan = el?.querySelector<HTMLElement>('button [data-slot="team-name"]');
    expect(nameSpan?.textContent).toBe(name);
    // The state line reflows under the name, in the name's own grid column (review R1),
    // so it never competes with the name for the row: it sits outside the opener, which
    // keeps the coordinator's waiting link valid interactive markup.
    const line = el?.querySelector<HTMLElement>('[data-slot="agent-state"], [data-agent-state]');
    expect(line).not.toBeNull();
    expect(line?.closest("button")).toBeNull();
    expect(line?.closest('[data-slot="team-meta"]')?.className).toContain("col-start-2");
    expect(line?.textContent?.length).toBeGreaterThan(0);
    if (line?.getAttribute("data-slot") === "agent-state") {
      expect(line.querySelector('[data-slot="agent-state-lamp"]')).not.toBeNull();
    }
  }
});

test("the model menu lists the harness's own models, with Harness default first", async () => {
  await renderTeam();
  await settle();
  const backendCard = card("backend");
  expect(backendCard).not.toBeUndefined();
  const modelTrigger = trigger(backendCard as HTMLElement, "Model of backend");
  expect(modelTrigger?.getAttribute("aria-disabled")).not.toBe("true");
  expect(modelTrigger?.textContent).toContain("opencode-go/glm-5.3-flash");

  // Open the menu: Harness default first, then the harness's own ids.
  await act(async () => {
    modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const items = openItems();
  expect(items[0]?.textContent).toContain("Harness default");
  expect(items.map((el) => el.textContent)).toContain("deepseek/deepseek-chat");
  // No "Default" id stands in for the harness default.
  expect(items.map((el) => el.textContent)).not.toContain("Default");
});

test("the coordinator's harness menu enables only readOnly harnesses; qa's enables every carded one", async () => {
  await renderTeam();
  await settle();
  const open = async (name: string, label: string) => {
    // A mousedown outside any popup closes a menu left open by a previous step.
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const t = trigger(card(name) as HTMLElement, label);
    await act(async () => {
      t?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return t;
  };
  const itemByText = (text: string) => openItems().find((el) => el.textContent?.includes(text));
  // The coordinator runs read-only (D-059): Codex reports readOnly false, so its option is
  // not pickable, and a cardless harness (Cursor) is out too. A click on them does nothing.
  await open("coordinator", "Harness of coordinator");
  expect(itemByText("Codex")).toBeUndefined();
  await act(async () => {
    const codex = itemByText("Codex");
    codex?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    codex?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(0);
  expect(
    trigger(card("coordinator") as HTMLElement, "Harness of coordinator")?.textContent,
  ).toContain("Claude Code");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // qa is a builder: its menu enables every harness whose card carries capabilities.
  await open("qa", "Harness of qa");
  await act(async () => {
    const opencode = itemByText("OpenCode");
    opencode?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    opencode?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(1);
  expect(readsAfterPost).toBeGreaterThan(0);
  const sent = posts[0]?.body as { agents: Array<{ name: string; harness: string }> };
  expect(sent.agents.find((a) => a.name === "qa")?.harness).toBe("opencode");
});

test("a model pick saves the whole team with only that member changed, and shows the saved state", async () => {
  await renderTeam();
  await settle();
  const backendCard = card("backend") as HTMLElement;
  const modelTrigger = trigger(backendCard, "Model of backend");
  await act(async () => {
    modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const item = openItems().find((el) => el.textContent?.includes("deepseek"));
  expect(item).not.toBeUndefined();
  await act(async () => {
    item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    item?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(1);
  const sent = posts[0]?.body as {
    agents: Array<{ name: string; harness: string; model: string }>;
  };
  expect(sent.agents.find((a) => a.name === "backend")?.model).toBe("deepseek/deepseek-chat");
  expect(sent.agents.find((a) => a.name === "backend")?.harness).toBe("opencode");
  // Every other row kept, every role kept.
  expect(sent.agents.find((a) => a.name === "qa")).toEqual({
    name: "qa",
    role: "qa",
    harness: "codex",
    model: "gpt-5",
  });
  // The saved state reads in the toolbar, so a save never reflows the grid.
  expect(document.querySelector('[aria-label="Team"]')?.textContent).toContain("Saved backend");
});

test("a harness pick resets the model to the harness default", async () => {
  await renderTeam();
  await settle();
  const backendCard = card("backend") as HTMLElement;
  const harnessTrigger = trigger(backendCard, "Harness of backend");
  await act(async () => {
    harnessTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const item = openItems().find((el) => el.textContent?.includes("Claude Code"));
  expect(item).not.toBeUndefined();
  await act(async () => {
    item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    item?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(1);
  const sent = posts[0]?.body as {
    agents: Array<{ name: string; harness: string; model: string }>;
  };
  expect(sent.agents.find((a) => a.name === "backend")).toEqual({
    name: "backend",
    role: "backend",
    harness: "claude-code",
    model: "",
  });
  // The model menu now shows the harness default, not the old harness's model id.
  expect(trigger(backendCard, "Model of backend")?.textContent).toContain("Harness default");
});

test("a 400 rolls the menus back and shows the field error inline", async () => {
  await renderTeam();
  await settle();
  nextPost = {
    status: 400,
    body: {
      error: "invalid_body",
      message: "Use <provider>/<model>.",
      fields: { "1.model": "Use <provider>/<model>." },
    },
  };
  const backendCard = card("backend") as HTMLElement;
  const modelTrigger = trigger(backendCard, "Model of backend");
  await act(async () => {
    modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const item = openItems().find((el) => el.textContent?.includes("deepseek"));
  await act(async () => {
    item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    item?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(1);
  // The card shows the field error and rolls back to the saved values.
  expect(backendCard.textContent).toContain("Use <provider>/<model>.");
  expect(trigger(backendCard, "Model of backend")?.textContent).toContain(
    "opencode-go/glm-5.3-flash",
  );
});

test("a failed models read shows the reason, keeps the current model and takes a typed id", async () => {
  READS["/api/harnesses/opencode/models"] = {
    models: [],
    effort: [],
    reason: "opencode models listed no models. Sign in a provider first.",
  };
  try {
    await renderTeam();
    await settle();
    const backendCard = card("backend") as HTMLElement;
    const modelTrigger = trigger(backendCard, "Model of backend");
    // The menu stays on: a failed list never blocks a pick (MET-344).
    expect(modelTrigger?.getAttribute("aria-disabled")).not.toBe("true");
    expect(modelTrigger?.hasAttribute("disabled")).toBe(false);
    // The current model stays shown, and the route's reason sits on one line.
    expect(modelTrigger?.textContent).toContain("opencode-go/glm-5.3-flash");
    expect(backendCard.textContent).toContain("opencode models listed no models");

    await openMenu(modelTrigger);
    expect(texts()).toEqual(["Harness default", "opencode-go/glm-5.3-flash", "Other model…"]);
    await pick("Other model…");
    const field = backendCard.querySelector<HTMLInputElement>(
      'input[aria-label="Model of backend: type a model id"]',
    );
    expect(field).not.toBeNull();
    expect(document.activeElement).toBe(field);
    await typeInto(field as HTMLInputElement, "  deepseek/deepseek-reasoner ");
    await act(async () => {
      field?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(posts.length).toBe(1);
    const sent = posts[0]?.body as { agents: Array<{ name: string; model: string }> };
    expect(sent.agents.find((a) => a.name === "backend")?.model).toBe("deepseek/deepseek-reasoner");
  } finally {
    READS["/api/harnesses/opencode/models"] = {
      models: ["opencode-go/glm-5.3-flash", "deepseek/deepseek-chat"],
      effort: [],
    };
  }
});

/** Opens a card's typed model field, types an id and presses Enter. */
async function typeModel(scope: HTMLElement, name: string, id: string): Promise<HTMLInputElement> {
  await openMenu(trigger(scope, `Model of ${name}`));
  await pick("Other model…");
  const field = scope.querySelector<HTMLInputElement>(
    `input[aria-label="Model of ${name}: type a model id"]`,
  );
  expect(field).not.toBeNull();
  await typeInto(field as HTMLInputElement, id);
  await act(async () => {
    field?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  return field as HTMLInputElement;
}

const savedModel = (name: string): string | undefined =>
  (
    posts.at(-1)?.body as { agents: Array<{ name: string; model: string }> } | undefined
  )?.agents.find((a) => a.name === name)?.model;

test("a typed model id runs the check on its harness, then the card saves it (MET-1040)", async () => {
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  await typeModel(frontendCard, "frontend", "claude-opus-5-5");
  expect(checks).toEqual([
    { path: "/api/harnesses/claude-code/models/check", body: { model: "claude-opus-5-5" } },
  ]);
  expect(posts.length).toBe(1);
  expect(savedModel("frontend")).toBe("claude-opus-5-5");
  // An ok check adds no line to the card.
  expect(frontendCard.textContent).not.toContain("not checked");
  expect(frontendCard.querySelector('[role="alert"]')).toBeNull();
});

test("an unknown model id blocks the save and keeps the field open with the harness's message (MET-1040)", async () => {
  nextCheck = {
    status: 200,
    body: { result: "unknown_model", message: "The model claude-nope-9 does not exist." },
  };
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  const field = await typeModel(frontendCard, "frontend", "claude-nope-9");
  expect(checks.length).toBe(1);
  expect(posts.length).toBe(0);
  // The field stays open, keeps the id and names the message under it.
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("claude-nope-9");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  const alert = frontendCard.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("The model claude-nope-9 does not exist.");
  expect(field.getAttribute("aria-describedby")).toBe(alert?.id);
  expect(document.activeElement).toBe(field);
  // A blur with the same id does not save it either.
  await act(async () => {
    field.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(0);
  expect(checks.length).toBe(1);
});

test("a check that could not judge the id saves it and says so in one line (MET-1040)", async () => {
  nextCheck = { status: 200, body: { result: "not_checked", reason: "auth" } };
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  await typeModel(frontendCard, "frontend", "claude-opus-5-5");
  expect(checks.length).toBe(1);
  expect(posts.length).toBe(1);
  expect(savedModel("frontend")).toBe("claude-opus-5-5");
  const line = frontendCard.querySelector('[data-slot="model-menu"] [role="status"]');
  expect(line?.textContent).toBe("Saved, not checked: the harness is not signed in.");
  expect(trigger(frontendCard, "Model of frontend")?.getAttribute("aria-describedby")).toContain(
    line?.id ?? "-",
  );
});

test("a harness change during a pending check drops the old check's save (MET-1040, review R3)", async () => {
  let release: () => void = () => undefined;
  checkGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  await typeModel(frontendCard, "frontend", "claude-opus-5-5");
  expect(checks.length).toBe(1);
  expect(posts.length).toBe(0);
  // The owner picks Codex while the check still runs; that save lands first.
  await openMenu(trigger(frontendCard, "Harness of frontend"));
  const codex = openItems().find((el) => el.textContent?.includes("Codex"));
  await act(async () => {
    codex?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    codex?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(1);
  // The old check answers ok now: nothing writes Claude Code back.
  release();
  await settle();
  await settle();
  expect(posts.length).toBe(1);
  const sent = posts[0]?.body as {
    agents: Array<{ name: string; harness: string; model: string }>;
  };
  expect(sent.agents.find((a) => a.name === "frontend")).toMatchObject({
    harness: "codex",
    model: "",
  });
  expect(
    frontendCard.querySelector('input[aria-label="Model of frontend: type a model id"]'),
  ).toBeNull();
});

test("a failed save keeps the typed field open and shows no saved line (MET-1040, review R4)", async () => {
  nextCheck = { status: 200, body: { result: "not_checked", reason: "auth" } };
  nextPost = { status: 500, body: { error: "internal", message: "The disk is full." } };
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  const field = await typeModel(frontendCard, "frontend", "claude-opus-5-5");
  await settle();
  expect(posts.length).toBe(1);
  expect(frontendCard.textContent).not.toContain("Saved, not checked");
  expect(field.isConnected).toBe(true);
  const alert = frontendCard.querySelector('[data-slot="model-menu"] [role="alert"]');
  expect(alert?.textContent).toContain("Not saved.");
  // The card names the save error too.
  expect(frontendCard.textContent).toContain("The disk is full.");
  // Enter tries the save again with no second check; this time it goes through.
  nextPost = undefined;
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  await settle();
  expect(checks.length).toBe(1);
  expect(posts.length).toBe(2);
  expect(frontendCard.querySelector('[data-slot="model-menu"] [role="status"]')?.textContent).toBe(
    "Saved, not checked: the harness is not signed in.",
  );
});

test("a model picked from the live list saves with no check (MET-1040)", async () => {
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  await openMenu(trigger(frontendCard, "Model of frontend"));
  await pick("opus");
  await settle();
  expect(posts.length).toBe(1);
  expect(savedModel("frontend")).toBe("opus");
  expect(checks).toEqual([]);
});

test("Escape in the typed model field puts the menu back and saves nothing", async () => {
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  await openMenu(trigger(frontendCard, "Model of frontend"));
  await pick("Other model…");
  const typed = 'input[aria-label="Model of frontend: type a model id"]';
  const field = frontendCard.querySelector<HTMLInputElement>(typed);
  expect(field).not.toBeNull();
  await typeInto(field as HTMLInputElement, "claude-opus-5-5");
  await act(async () => {
    field?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(frontendCard.querySelector(typed)).toBeNull();
  expect(trigger(frontendCard, "Model of frontend")).not.toBeNull();
  expect(posts.length).toBe(0);
});

test("a blur out of the typed model field saves the typed id once, so a Tab never drops it", async () => {
  await renderTeam();
  const frontendCard = card("frontend") as HTMLElement;
  await openMenu(trigger(frontendCard, "Model of frontend"));
  await pick("Other model…");
  const field = frontendCard.querySelector<HTMLInputElement>(
    'input[aria-label="Model of frontend: type a model id"]',
  );
  await typeInto(field as HTMLInputElement, "claude-opus-5-5");
  await act(async () => {
    field?.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(posts.length).toBe(1);
  const sent = posts[0]?.body as { agents: Array<{ name: string; model: string }> };
  expect(sent.agents.find((a) => a.name === "frontend")?.model).toBe("claude-opus-5-5");
});

test("while a list loads, the sheet's effort menu is there and off, so the row never grows", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const plain = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/harnesses/claude-code/models")) await gate;
    return plain(input, init);
  });
  await renderSheet("frontend");
  const effort = trigger(sheet(), "Effort of frontend");
  expect(effort).not.toBeNull();
  expect(effort?.hasAttribute("disabled")).toBe(true);
  expect(effort?.textContent).toContain("Default effort");
  release();
  await settle();
  expect(trigger(sheet(), "Effort of frontend")?.hasAttribute("disabled")).toBe(false);
});

test("a failed network read keeps the adapter's effort levels and names the reason to the menu", async () => {
  const plain = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/harnesses/claude-code/models")) throw new Error("daemon unreachable");
    return plain(input, init);
  });
  await renderSheet("frontend");
  // The sheet's effort menu stays, with the adapter's levels (MET-344 review).
  const effort = trigger(sheet(), "Effort of frontend");
  expect(effort).not.toBeNull();
  await openMenu(effort);
  expect(texts()).toEqual(["Default effort", ...CLAUDE_EFFORT]);
  await closeMenus();
  const frontendCard = card("frontend") as HTMLElement;
  // The reason wraps in full, and the model trigger names it for a screen reader.
  const model = trigger(frontendCard, "Model of frontend");
  const id = model?.getAttribute("aria-describedby") ?? "";
  expect(id).not.toBe("");
  const reason = document.getElementById(id);
  expect(reason?.textContent).toContain("The daemon is not reachable");
  expect(reason?.className).not.toContain("truncate");
});

test("a loading list says so in the model trigger", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const plain = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/harnesses/claude-code/models")) await gate;
    return plain(input, init);
  });
  await renderTeam();
  const model = trigger(card("frontend") as HTMLElement, "Model of frontend");
  expect(model?.textContent).toContain("Loading models");
  expect(model?.getAttribute("aria-busy")).toBe("true");
  release();
  await settle();
  const after = trigger(card("frontend") as HTMLElement, "Model of frontend");
  expect(after?.textContent).not.toContain("Loading models");
  expect(after?.hasAttribute("aria-busy")).toBe(false);
});

test("Claude Code and Codex menus list the live models; the card has no effort menu", async () => {
  await renderTeam();
  // Claude Code (MET-343): the aliases its help names, then its effort levels.
  const frontendCard = card("frontend") as HTMLElement;
  await openMenu(trigger(frontendCard, "Model of frontend"));
  expect(texts()).toEqual(["Harness default", "fable", "opus", "sonnet", "Other model…"]);
  await closeMenus();
  // D-090: the card shows the main harness and model only; effort lives in the sheet.
  expect(trigger(frontendCard, "Effort of frontend")).toBeNull();

  // Codex: model/list's ids, and the harness levels for a model without its own.
  const qaCard = card("qa") as HTMLElement;
  await openMenu(trigger(qaCard, "Model of qa"));
  expect(texts()).toEqual(["Harness default", "gpt-5", "gpt-5-codex", "Other model…"]);
  await closeMenus();
  expect(trigger(qaCard, "Effort of qa")).toBeNull();
  for (const c of cards()) expect(c.querySelector('button[aria-label^="Effort of"]')).toBeNull();
});

test("the sheet's effort menu lists the harness levels", async () => {
  await renderSheet("frontend");
  const claudeEffort = trigger(sheet(), "Effort of frontend");
  expect(claudeEffort?.textContent).toContain("Default effort");
  await openMenu(claudeEffort);
  expect(texts()).toEqual(["Default effort", ...CLAUDE_EFFORT]);
});

test("the sheet's Codex effort menu lists the harness levels for a model without its own", async () => {
  await renderSheet("qa");
  await openMenu(trigger(sheet(), "Effort of qa"));
  expect(texts()).toEqual(["Default effort", ...CODEX_EFFORT]);
});

test("OpenCode picks effort with the model's #variant, so the sheet has no effort menu (D-036)", async () => {
  await renderSheet("backend");
  expect(trigger(sheet(), "Effort of backend")).toBeNull();
});

test("a model's own effort levels win over the harness list", async () => {
  const team = READS["/api/team"];
  READS["/api/team"] = {
    agents: TEAM.agents.map((a) => (a.name === "qa" ? { ...a, model: "gpt-5-codex" } : a)),
  };
  try {
    await renderSheet("qa");
    await openMenu(trigger(sheet(), "Effort of qa"));
    expect(texts()).toEqual(["Default effort", "low", "medium", "high"]);
  } finally {
    READS["/api/team"] = team;
  }
});

test("an effort pick in the sheet saves that member's effort through the team route and keeps the others", async () => {
  await renderSheet("frontend");
  await openMenu(trigger(sheet(), "Effort of frontend"));
  await pick("high");
  await settle();
  expect(posts.length).toBe(1);
  const sent = posts[0]?.body as { agents: Array<Record<string, unknown>> };
  expect(sent.agents.find((a) => a.name === "frontend")).toEqual({
    name: "frontend",
    role: "frontend",
    harness: "claude-code",
    model: "",
    effort: "high",
  });
  // Every other row leaves effort out, so the route keeps each one's own level.
  expect(sent.agents.find((a) => a.name === "qa")).toEqual({
    name: "qa",
    role: "qa",
    harness: "codex",
    model: "gpt-5",
  });
});

test("a picker save reads the team fresh, so a teammate added after load stays in the POST body", async () => {
  await renderTeam();
  await settle();
  try {
    // Settings added a teammate while this view was open. The rows cached at load time
    // are stale: posting them would delete scout, so the save reads the server's list.
    READS["/api/team"] = {
      agents: [...TEAM.agents, { name: "scout", role: "backend", harness: "claude-code" }],
    };
    const backendCard = card("backend") as HTMLElement;
    const modelTrigger = trigger(backendCard, "Model of backend");
    await act(async () => {
      modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const item = openItems().find((el) => el.textContent?.includes("deepseek"));
    await act(async () => {
      item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      item?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(posts.length).toBe(1);
    const sent = posts[0]?.body as { agents: Array<{ name: string }> };
    expect(sent.agents).toHaveLength(6);
    expect(sent.agents.map((a) => a.name)).toContain("scout");
  } finally {
    READS["/api/team"] = TEAM;
  }
});

test("a picker save sends another member's row as the server returned it, not as loaded", async () => {
  await renderTeam();
  await settle();
  try {
    // Settings changed qa's model while this view was open: the save must not overwrite
    // that edit with the row this view loaded.
    READS["/api/team"] = {
      agents: TEAM.agents.map((a) => (a.name === "qa" ? { ...a, model: "gpt-5.1" } : a)),
    };
    const backendCard = card("backend") as HTMLElement;
    const modelTrigger = trigger(backendCard, "Model of backend");
    await act(async () => {
      modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const item = openItems().find((el) => el.textContent?.includes("deepseek"));
    await act(async () => {
      item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      item?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(posts.length).toBe(1);
    const sent = posts[0]?.body as { agents: Array<{ name: string; model: string }> };
    expect(sent.agents.find((a) => a.name === "qa")?.model).toBe("gpt-5.1");
    expect(sent.agents.find((a) => a.name === "backend")?.model).toBe("deepseek/deepseek-chat");
  } finally {
    READS["/api/team"] = TEAM;
  }
});

test("a member gone from the fresh roster aborts the save with an error and posts nothing", async () => {
  await renderTeam();
  await settle();
  try {
    READS["/api/team"] = { agents: TEAM.agents.filter((a) => a.name !== "backend") };
    const backendCard = card("backend") as HTMLElement;
    const modelTrigger = trigger(backendCard, "Model of backend");
    await act(async () => {
      modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const item = openItems().find((el) => el.textContent?.includes("deepseek"));
    await act(async () => {
      item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      item?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(posts.length).toBe(0);
    // The card shows the error, and the menus roll back to the loaded values.
    expect(backendCard.textContent).toContain("no longer in the team");
    expect(trigger(backendCard, "Model of backend")?.textContent).toContain(
      "opencode-go/glm-5.3-flash",
    );
  } finally {
    READS["/api/team"] = TEAM;
  }
});

test("a live roster change while a picker is open keeps the focused card in place and the menu open", async () => {
  await renderTeam();
  await settle();
  const backendCard = card("backend") as HTMLElement;
  const modelTrigger = trigger(backendCard, "Model of backend");
  // Focus enters the card, then the picker opens: an open menu counts as focus (MET-61).
  await act(async () => {
    modelTrigger?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(openItems().length).toBeGreaterThan(0);

  // An agents event inserts a teammate before the focused card...
  const scout = { name: "scout", role: "backend", harness: "claude-code", runs: [] };
  const withScout = {
    ...AGENTS,
    agents: [AGENTS.agents[0], scout, ...AGENTS.agents.slice(1)],
  };
  await push("agents", withScout);
  // ...and the focused card keeps its visual place, the menu still open.
  expect(cards().map((c) => c.getAttribute("data-agent-name"))).toEqual([
    "coordinator",
    "backend",
    "scout",
    "frontend",
    "docs",
    "qa",
  ]);
  expect(
    document.querySelector('[data-slot="select-trigger"][aria-expanded="true"]'),
  ).not.toBeNull();
  expect(openItems().length).toBeGreaterThan(0);

  // The teammate leaves again: the grid returns to its order, still pinned.
  await push("agents", AGENTS);
  expect(cards().map((c) => c.getAttribute("data-agent-name"))).toEqual([
    "coordinator",
    "backend",
    "frontend",
    "docs",
    "qa",
  ]);
  expect(openItems().length).toBeGreaterThan(0);
});

test("a picker save caught by a stale-revision 409 retries with the fresh roster (review R1)", async () => {
  await renderTeam();
  await settle();
  try {
    READS["/api/team"] = { agents: TEAM.agents, revision: "r1" };
    conflictOnce = true;
    const backendCard = card("backend") as HTMLElement;
    const modelTrigger = trigger(backendCard, "Model of backend");
    await act(async () => {
      modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const item = openItems().find((el) => el.textContent?.includes("deepseek"));
    await act(async () => {
      item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      item?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    // The first post carried the revision the save read; the route rejected it, and the
    // retry read the roster the Settings save left and posted that.
    expect(posts.length).toBe(2);
    const first = posts[0]?.body as { agents: unknown[]; revision?: string };
    expect(first.revision).toBe("r1");
    expect(first.agents).toHaveLength(5);
    const second = posts[1]?.body as {
      agents: Array<{ name: string; model: string }>;
      revision?: string;
    };
    expect(second.revision).toBe("r2");
    expect(second.agents).toHaveLength(6);
    expect(second.agents.find((a) => a.name === "scout")).toEqual({
      name: "scout",
      role: "backend",
      harness: "claude-code",
      model: "",
    });
    expect(second.agents.find((a) => a.name === "backend")?.model).toBe("deepseek/deepseek-chat");
    expect(document.querySelector('[aria-label="Team"]')?.textContent).toContain("Saved backend");
  } finally {
    READS["/api/team"] = TEAM;
  }
});

// --- Two Projects (review R1): the picker save stays in the Project the edit began in -----

const PROJECTS = {
  projects: [
    { name: "api", repos: ["/work/api"], workingRepo: "/work/api", state: "running" },
    { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "running" },
  ],
};

test("a Project switch during the picker's read keeps the read, write and retry in that Project (review R1)", async () => {
  READS["/api/projects"] = PROJECTS;
  READS["/api/projects/api/team"] = { agents: TEAM.agents, revision: "r1" };
  // The other Project's roster differs, so a save that resolved it is detectable.
  READS["/api/projects/web/team"] = {
    agents: [{ name: "coordinator", role: "coordinator", harness: "codex", model: "gpt-5" }],
    revision: "w1",
  };
  location.hash = "#/p/api/team";
  await renderTeam();
  await settle();
  try {
    // The picker's pre-save read is held, so the Project switch lands while it is in flight.
    holdRead("/api/projects/api/team");
    // One post answers 409 stale_team, so the retry reads again: it must read api, not web.
    conflictOnce = true;
    const backendCard = card("backend") as HTMLElement;
    const modelTrigger = trigger(backendCard, "Model of backend");
    await act(async () => {
      modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const item = openItems().find((el) => el.textContent?.includes("deepseek"));
    await act(async () => {
      item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      item?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(posts).toEqual([]);
    // The owner switches to web while the save's read is still in flight.
    const switcher = document.querySelector<HTMLElement>('[data-slot="project-switcher"]');
    await act(async () => {
      switcher?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const web = [...document.querySelectorAll<HTMLElement>('[data-slot="project-item"]')].find(
      (row) => row.textContent?.includes("web"),
    );
    await act(async () => {
      web?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    heldRead?.open();
    await settle();
    await settle();
    // Both the first post and the retry after the 409 went to api, with api's roster:
    // web's roster never applied, and no write reached web.
    expect(posts.length).toBe(2);
    expect(posts.map((p) => p.path)).toEqual(["/api/projects/api/team", "/api/projects/api/team"]);
    const first = posts[0]?.body as {
      agents: Array<{ name: string; model: string }>;
      revision?: string;
    };
    expect(first.revision).toBe("r1");
    expect(first.agents).toHaveLength(5);
    expect(first.agents.find((a) => a.name === "backend")?.model).toBe("deepseek/deepseek-chat");
    const second = posts[1]?.body as { agents: Array<{ name: string }>; revision?: string };
    expect(second.revision).toBe("r2");
    expect(second.agents.some((a) => a.name === "scout")).toBe(true);
    expect(posts.some((p) => p.path.startsWith("/api/projects/web/"))).toBe(false);
  } finally {
    delete READS["/api/projects"];
    delete READS["/api/projects/api/team"];
    delete READS["/api/projects/web/team"];
  }
});

test("a run start above an open picker updates that card's live state at once (review R3)", async () => {
  await renderTeam();
  await settle();
  const backendCard = card("backend") as HTMLElement;
  const modelTrigger = trigger(backendCard, "Model of backend");
  // Focus enters the card, then the picker opens: an open menu counts as focus (MET-61).
  await act(async () => {
    modelTrigger?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(openItems().length).toBeGreaterThan(0);

  // The coordinator, a card above the picker, starts a grill run...
  await push("coordinator.state", {
    state: "working",
    kind: "grilling",
    issueKey: "MET-77",
    openCount: 0,
  });
  // ...and its card shows the new state at once, without waiting for the release.
  expect(
    card("coordinator")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("working");
  expect(card("coordinator")?.querySelector('[data-slot="coordinator-state"]')?.textContent).toBe(
    "Grilling MET-77",
  );

  // The run ends: idle at once, with the picker still open.
  await push("coordinator.state", { state: "idle", openCount: 0 });
  expect(
    card("coordinator")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("idle");
  expect(openItems().length).toBeGreaterThan(0);
});

test("the card opener opens the member's activity: issue, tokens, log lines; a menu click does not open it", async () => {
  await renderTeam();
  await settle();
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).toBeNull();

  const opener = card("backend")?.querySelector<HTMLButtonElement>(
    'button[data-agent-opener="backend"]',
  );
  expect(opener).not.toBeNull();
  await act(async () => {
    opener?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const pane = document.querySelector('aside[aria-labelledby="detail-pane-title"]');
  expect(pane).not.toBeNull();
  expect(opener?.getAttribute("aria-expanded")).toBe("true");
  expect(pane?.textContent).toContain("MET-41");
  expect(pane?.textContent).toContain("Board API reads open issues from Linear");
  expect(pane?.textContent).toContain("184k");
  // The run's log lines: source backend and issueKey MET-41 only, in order.
  const log = pane?.querySelector('[aria-label="Log lines"]');
  expect(log?.textContent).toContain("Bash pnpm --filter @harnessd/daemon test");
  expect(log?.textContent).toContain("Edit packages/daemon/src/app.ts");
  expect(log?.textContent).not.toContain("MET-41: backend started");
  expect(log?.textContent).not.toContain("another issue");

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
  expect(document.activeElement).toBe(opener);

  // The menus are siblings of the opener: opening one never opens the pane.
  const modelTrigger = trigger(card("backend") as HTMLElement, "Model of backend");
  await act(async () => {
    modelTrigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('aside[aria-labelledby="detail-pane-title"]')).toBeNull();
});

// --- the coordinator's live state on its card (MET-315) ---------------------

test("the coordinator's card shows the coordinator's live state, not the generic agent state", async () => {
  READS["/api/coordinator/state"] = { state: "polling", openCount: 0 };
  await renderTeam();
  await settle();
  expect(
    card("coordinator")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("idle");
  expect(card("coordinator")?.querySelector('[data-slot="coordinator-state"]')?.textContent).toBe(
    "Polling Linear",
  );

  await push("coordinator.state", {
    state: "working",
    kind: "grilling",
    issueKey: "MET-7",
    openCount: 0,
  });
  expect(
    card("coordinator")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("working");
  expect(card("coordinator")?.querySelector('[data-slot="coordinator-state"]')?.textContent).toBe(
    "Grilling MET-7",
  );

  await push("coordinator.state", { state: "chatting", openCount: 0 });
  expect(card("coordinator")?.querySelector('[data-slot="coordinator-state"]')?.textContent).toBe(
    "Chatting",
  );
  // The generic line stays on the other cards: they never show the coordinator's state.
  expect(card("backend")?.querySelector('[data-slot="coordinator-state"]')).toBeNull();
});

test("the coordinator's waiting state is a link with the also line; the click opens the chat", async () => {
  READS["/api/coordinator/state"] = {
    state: "waiting",
    also: { state: "chatting" },
    openCount: 2,
    firstQuestionId: "q-1",
  };
  await renderTeam();
  await settle();
  const link = card("coordinator")?.querySelector<HTMLAnchorElement>(
    '[data-slot="coordinator-waiting-link"]',
  );
  expect(link?.textContent).toContain("Waiting on you (2)");
  expect(link?.getAttribute("href")).toBe("#/coordinator");
  // The card's opener spans the card with an overlay; the link sits above it (MET-1068 audit).
  expect(link?.className).toMatch(/(^| )relative( |$)/);
  expect(link?.className).toContain("z-10");
  // The runner-up shows as the second line under the card's state.
  expect(card("coordinator")?.textContent).toContain("Chatting");
  // Cue red shows only here: the coordinator's explicit Waiting on you dot. Every generic
  // wait on the member cards stays on the hold token, never the cue.
  expect(card("coordinator")?.querySelector(".bg-error")).not.toBeNull();
  for (const name of ["backend", "frontend", "qa", "docs"]) {
    expect(card(name)?.querySelector(".bg-error")).toBeNull();
  }

  // The click asks the chat for the open question card.
  let focused: string | undefined;
  const listener = (event: Event): void => {
    focused = "asked";
    event.preventDefault?.();
  };
  window.addEventListener("harnessd:focus-question", listener);
  await act(async () => {
    link?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  window.removeEventListener("harnessd:focus-question", listener);
  expect(focused).toBe("asked");
});

// --- the Studio card: run slot, budget meter and recent wins (MET-330) -----------------

const slot = (name: string, part: string): HTMLElement | null | undefined =>
  card(name)?.querySelector<HTMLElement>(`[data-slot="${part}"]`);

test("the run slot shows the newest run's key, title and elapsed time", async () => {
  await renderTeam();
  const run = slot("backend", "team-run");
  expect(run?.querySelector('[data-slot="team-run-key"]')?.textContent).toBe("MET-41");
  expect(run?.textContent).toContain("Board API reads open issues from Linear");
  expect(run?.querySelector('[data-slot="team-run-elapsed"]')?.textContent).toBe("26m");

  // Two runs in flight: the card shows the newest by startedAt.
  const backend = AGENTS.agents[1] as (typeof AGENTS.agents)[number];
  await push("agents", {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "backend"
        ? {
            ...a,
            runs: [
              ...backend.runs,
              {
                ...backend.runs[0],
                issueKey: "MET-44",
                title: "Newer run",
                startedAt: ago(minute),
              },
            ],
          }
        : a,
    ),
  });
  expect(slot("backend", "team-run-key")?.textContent).toBe("MET-44");
});

test("the meter reads used of limit with a percent, ends at the budget and turns amber at 90", async () => {
  await renderTeam();
  const meter = slot("backend", "team-meter");
  expect(meter?.textContent).toContain("5.6M of 6.0M tokens");
  expect(meter?.textContent).toContain("93%");
  const fill = meter?.querySelector<HTMLElement>('[data-slot="team-meter-fill"]');
  expect(fill?.style.width).toBe("93%");
  expect(fill?.className).toContain("bg-warning");
  expect(fill?.className).not.toContain("bg-error");

  // A sum over the budget pins at 100 percent.
  const backend = AGENTS.agents[1] as (typeof AGENTS.agents)[number];
  await push("agents", {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "backend"
        ? { ...a, runs: [{ ...backend.runs[0], budget: { used: 7_000_000, limit: 6_000_000 } }] }
        : a,
    ),
  });
  const over = slot("backend", "team-meter");
  expect(over?.textContent).toContain("100%");
  expect(over?.querySelector<HTMLElement>('[data-slot="team-meter-fill"]')?.style.width).toBe(
    "100%",
  );
  expect(over?.querySelector("meter")?.getAttribute("value")).toBe("100");

  // Amber follows the shown percent: 89.6 percent reads "90%", so the fill is amber.
  await push("agents", {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "backend"
        ? { ...a, runs: [{ ...backend.runs[0], budget: { used: 5_376_000, limit: 6_000_000 } }] }
        : a,
    ),
  });
  const edge = slot("backend", "team-meter");
  expect(edge?.textContent).toContain("90%");
  expect(edge?.querySelector('[data-slot="team-meter-fill"]')?.className).toContain("bg-warning");
});

test("a run without a budget shows the raw token count and no meter", async () => {
  await renderTeam();
  expect(slot("frontend", "team-meter")).toBeNull();
  expect(slot("frontend", "team-run")?.textContent).toContain("97k tokens");
});

test("recent wins: at most 3, newest first, by author or by a role no other agent shares", async () => {
  await renderTeam();
  await settle();
  const keys = (name: string) =>
    [...(card(name)?.querySelectorAll('[data-slot="team-win"]') ?? [])].map((el) => el.textContent);
  expect(keys("backend")).toEqual(["MET-30", "MET-31", "MET-32"]);
  expect(keys("qa")).toEqual(["MET-34"]);
  // frontend's role is shared with docs, so a role match alone counts for neither.
  expect(slot("frontend", "team-wins")).toBeNull();
  expect(slot("docs", "team-wins")).toBeNull();
  // The reviewer role sits on MET-32, but no agent has it here: nothing more shows.
  expect(card("coordinator")?.querySelector('[data-slot="team-win"]')).toBeNull();
});

test("an agent with no run shows the plain no-run line", async () => {
  await renderTeam();
  expect(slot("docs", "team-run")?.textContent).toContain(
    "No run. The loop gives docs the next Frontend issue in Ready.",
  );
  // A held teammate says when its next run can start, not the head's hold line again.
  const qa = slot("qa", "team-run")?.textContent ?? "";
  expect(qa).toMatch(
    /^No run until \d\d:\d\d\. Then the loop gives qa the next QA issue in Ready\./,
  );
  expect(qa).not.toContain("limited");
  // The coordinator takes no issue from Ready.
  expect(slot("coordinator", "team-run")?.textContent).toContain("No run in flight.");
});

test("the pickers show the full harness names, never the raw ids", async () => {
  await renderTeam();
  await settle();
  const shown = (name: string) =>
    trigger(card(name) as HTMLElement, `Harness of ${name}`)?.querySelector(
      '[data-slot="select-value"]',
    )?.textContent;
  expect(shown("backend")).toBe("OpenCode");
  expect(shown("qa")).toBe("Codex");
  expect(shown("docs")).toBe("Claude Code");
});

test("the state word follows the snapshot, and the toolbar counts who is working", async () => {
  await renderTeam();
  const word = () => slot("docs", "agent-state")?.textContent;
  expect(word()).toBe("Idle");
  expect(document.querySelector('[data-slot="team-working"]')?.textContent).toBe("1 of 5 working");
  const backend = AGENTS.agents[1] as (typeof AGENTS.agents)[number];
  await push("agents", {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "docs"
        ? { ...a, runs: [{ ...backend.runs[0], issueKey: "MET-60", title: "Docs run" }] }
        : a,
    ),
  });
  expect(word()).toBe("Working");
  expect(
    card("docs")?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state"),
  ).toBe("working");
  expect(document.querySelector('[data-slot="team-working"]')?.textContent).toBe("2 of 5 working");
});

// The run chain in the member sheet (MET-385, D-085, D-090): the daemon sends `chain` and
// `next` on the agents event and `fallbacks` on the team rows; the sheet shows them and edits
// the list. The card keeps no chain.
const CHAIN_STEPS = [
  {
    harness: "codex",
    model: "gpt-5",
    source: "main",
    skip: "limited",
    until: new Date(new Date().setHours(12, 58, 0, 0)).toISOString(),
  },
  { harness: "opencode", model: "deepseek/deepseek-chat", source: "fallback" },
  { harness: "claude-code", model: "", source: "fallback", skip: "not_signed_in" },
];

async function withChain(
  run: () => Promise<void>,
  over: {
    chain?: unknown | undefined;
    next?: number | undefined;
    fallbacks?: Array<{ harness: string; model: string }>;
    source?: string;
    cards?: unknown;
  } = {},
): Promise<void> {
  const saved = {
    agents: READS["/api/agents"],
    team: READS["/api/team"],
    cards: READS["/api/harnesses"],
  };
  const chain = "chain" in over ? over.chain : CHAIN_STEPS;
  const fallbacks = over.fallbacks ?? [
    { harness: "opencode", model: "deepseek/deepseek-chat" },
    { harness: "claude-code", model: "" },
  ];
  READS["/api/agents"] = {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "qa"
        ? { ...a, chain, ...("next" in over ? { next: over.next } : { next: 1 }) }
        : a,
    ),
  };
  READS["/api/team"] = {
    agents: TEAM.agents.map((a) =>
      a.name === "qa" ? { ...a, fallbacks, fallbacksSource: over.source ?? "list" } : a,
    ),
    revision: "r1",
  };
  if (over.cards) READS["/api/harnesses"] = over.cards;
  try {
    await run();
  } finally {
    READS["/api/agents"] = saved.agents;
    READS["/api/team"] = saved.team;
    READS["/api/harnesses"] = saved.cards;
  }
}

const sheet = (): HTMLElement =>
  document.querySelector<HTMLElement>('aside[aria-labelledby="detail-pane-title"]') as HTMLElement;
/** Renders the Team view and opens the member sheet of `name` from its card. */
async function renderSheet(name: string): Promise<void> {
  await renderTeam();
  await act(async () => {
    card(name)?.querySelector<HTMLButtonElement>(`button[data-agent-opener="${name}"]`)?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(sheet()).not.toBeNull();
}
const stepsOf = (name: string): string[] =>
  [...(sheet()?.querySelectorAll<HTMLElement>("[data-chain-step]") ?? [])]
    .map((el) => el.getAttribute("data-chain-step") ?? "")
    .filter((key) => key.startsWith(`${name}:`))
    .map((key) => key.split(":")[1] ?? "");
const stepEl = (name: string, harness: string): HTMLElement =>
  sheet()?.querySelector<HTMLElement>(`[data-chain-step="${name}:${harness}"]`) as HTMLElement;
const lastPost = () =>
  posts[posts.length - 1]?.body as { agents: Array<Record<string, unknown>>; revision?: string };
const qaRow = () => lastPost().agents.find((a) => a.name === "qa");
const qaHarnesses = (): string[] =>
  ((qaRow()?.fallbacks ?? []) as Array<{ harness: string }>).map((s) => s.harness);

async function key(el: HTMLElement, init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

async function openDropdown(button: HTMLElement | null): Promise<void> {
  expect(button).not.toBeNull();
  await act(async () => {
    button?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
const menuItems = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
];
async function clickItem(text: string): Promise<void> {
  const item = menuItems().find((el) => el.textContent?.trim() === text);
  expect(item, `menu item ${text}`).not.toBeUndefined();
  await act(async () => {
    item?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

test("the card keeps no chain; the sheet shows the chain with models, reasons, the next mark and the why line", async () => {
  await withChain(async () => {
    await renderTeam();
    expect(card("qa")?.querySelector('[data-slot="team-chain"]')).toBeNull();
    expect(card("qa")?.querySelector("[data-chain-step]")).toBeNull();
    await act(async () => {
      card("qa")?.querySelector<HTMLButtonElement>('button[data-agent-opener="qa"]')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(stepsOf("qa")).toEqual(["codex", "opencode", "claude-code"]);
    const qa = sheet();
    expect(stepEl("qa", "codex").textContent).toContain("gpt-5");
    expect(stepEl("qa", "codex").textContent).toMatch(/Limited until 12:58/);
    expect(stepEl("qa", "claude-code").textContent).toContain("Not signed in");
    // The next mark has a word, and sits on the step at `next`.
    expect(qa.querySelectorAll('[data-slot="chain-next"]').length).toBe(1);
    expect(stepEl("qa", "opencode").querySelector('[data-slot="chain-next"]')?.textContent).toBe(
      "Next run",
    );
    expect(qa.querySelector('[data-slot="chain-why"]')?.textContent).toBe(
      "OpenCode: Codex limited until 12:58",
    );
  });
});

test("a sheet with no chain from an older daemon says so", async () => {
  await withChain(
    async () => {
      await renderSheet("qa");
      expect(stepsOf("qa")).toEqual([]);
      expect(sheet()?.querySelector('[data-slot="team-chain"]')).toBeNull();
      expect(sheet()?.querySelector('[data-slot="chain-empty"]')?.textContent).toBe(
        "This daemon does not send the run chain.",
      );
    },
    { chain: undefined },
  );
});

test("the why line says no harness can run, in the limited treatment, when nothing is usable", async () => {
  const chain = CHAIN_STEPS.map((s, i) => (i === 1 ? { ...s, skip: "not_installed" } : s));
  await withChain(
    async () => {
      await renderSheet("qa");
      const why = sheet()?.querySelector('[data-slot="chain-why"]');
      expect(why?.textContent).toMatch(
        /^No harness can run: Codex limited until 12:58; OpenCode not installed; Claude Code not signed in$/,
      );
      expect(why?.className).toContain("text-warning-foreground");
      expect(why?.className).not.toContain("error");
      expect(sheet()?.querySelector('[data-slot="chain-next"]')).toBeNull();
    },
    { chain, next: undefined },
  );
});

test("Alt+ArrowUp and Alt+ArrowDown move a fallback and save with the revision", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    await key(stepEl("qa", "claude-code"), { key: "ArrowUp", altKey: true });
    expect(posts.length).toBe(1);
    expect(lastPost().revision).toBe("r1");
    expect(qaRow()?.fallbacks).toEqual([
      { harness: "claude-code", model: "" },
      { harness: "opencode", model: "deepseek/deepseek-chat" },
    ]);
    // The sheet shows the new order at once.
    expect(stepsOf("qa")).toEqual(["codex", "claude-code", "opencode"]);
    await key(stepEl("qa", "claude-code"), { key: "ArrowDown", altKey: true });
    expect(qaRow()?.fallbacks).toEqual([
      { harness: "opencode", model: "deepseek/deepseek-chat" },
      { harness: "claude-code", model: "" },
    ]);
  });
});

test("Delete and Backspace remove a fallback; the main step takes no edit keys", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    await key(stepEl("qa", "codex"), { key: "Delete" });
    expect(posts.length).toBe(0);
    await key(stepEl("qa", "claude-code"), { key: "Delete" });
    expect(qaRow()?.fallbacks).toEqual([{ harness: "opencode", model: "deepseek/deepseek-chat" }]);
    await key(stepEl("qa", "opencode"), { key: "Backspace" });
    expect(qaRow()?.fallbacks).toEqual([]);
  });
});

test("the step menu moves and removes a fallback", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    await openDropdown(trigger(sheet(), "Actions for Claude Code, fallback of qa"));
    await clickItem("Move up");
    expect(qaHarnesses()).toEqual(["claude-code", "opencode"]);
    await openDropdown(trigger(sheet(), "Actions for OpenCode, fallback of qa"));
    await clickItem("Remove");
    expect(qaHarnesses()).toEqual(["claude-code"]);
  });
});

test("a drop on another step moves the dragged step", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    const handle = sheet()?.querySelector<HTMLElement>(
      'button[aria-label="Drag Claude Code to reorder"]',
    ) as HTMLElement;
    const data = { setData: () => {}, effectAllowed: "" };
    const drag = (el: Element, type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: data });
      el.dispatchEvent(event);
    };
    await act(async () => {
      drag(handle, "dragstart");
      drag(stepEl("qa", "opencode"), "dragover");
      drag(stepEl("qa", "opencode"), "drop");
    });
    await settle();
    expect(qaHarnesses()).toEqual(["claude-code", "opencode"]);
  });
});

test("Add fallback offers only installed harnesses not already in the order", async () => {
  const cardWith = (id: string, state: string) => {
    const base = (HARNESS_CARDS.harnesses as Array<{ id: string }>).find((h) => h.id === id) ?? {
      id,
      name: id,
    };
    return { ...base, checks: [{ id: `harness.${id}.cli`, state, detail: "", fix: "" }] };
  };
  const cardsOpencodeMissing = {
    harnesses: [
      cardWith("claude-code", "ok"),
      cardWith("codex", "ok"),
      cardWith("opencode", "missing"),
      cardWith("antigravity", "missing"),
      cardWith("grok", "missing"),
    ],
  };
  await withChain(
    async () => {
      await renderSheet("qa");
      await openDropdown(trigger(sheet(), "Add fallback for qa"));
      // Codex is the main harness and OpenCode is not installed.
      expect(menuItems().map((el) => el.textContent?.trim())).toEqual(["Claude Code"]);
      await clickItem("Claude Code");
      expect(qaRow()?.fallbacks).toEqual([{ harness: "claude-code", model: "" }]);
    },
    { fallbacks: [], chain: [CHAIN_STEPS[0]], next: undefined, cards: cardsOpencodeMissing },
  );
});

test("a fallback's model pick saves the step's model", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    await openMenu(trigger(sheet(), "Model of OpenCode, fallback of qa"));
    await pick("opencode-go/glm-5.3-flash");
    expect(qaRow()?.fallbacks).toEqual([
      { harness: "opencode", model: "opencode-go/glm-5.3-flash" },
      { harness: "claude-code", model: "" },
    ]);
  });
});

test("the first edit of a role-order chain saves the shown order as an explicit list", async () => {
  const chain = CHAIN_STEPS.map((s, i) => (i === 0 ? s : { ...s, source: "role" }));
  await withChain(
    async () => {
      await renderSheet("qa");
      expect(stepEl("qa", "opencode").textContent).toContain("Role default");
      expect(
        [...(sheet()?.querySelectorAll("button") ?? [])].some(
          (b) => b.textContent === "Use role default",
        ),
      ).toBe(false);
      await key(stepEl("qa", "claude-code"), { key: "Delete" });
      expect(qaRow()?.fallbacks).toEqual([
        { harness: "opencode", model: "deepseek/deepseek-chat" },
      ]);
    },
    { chain, source: "role", fallbacks: [] },
  );
});

test("Use role default sends fallbacks null", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    const button = [...(sheet()?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === "Use role default",
    ) as HTMLElement;
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(qaRow()?.fallbacks).toBeNull();
  });
});

test("a failed save rolls the chain back and says so in the sheet", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    nextPost = { status: 500, body: { error: "boom", message: "The disk is full." } };
    await key(stepEl("qa", "claude-code"), { key: "Delete" });
    expect(posts.length).toBe(1);
    expect(stepsOf("qa")).toEqual(["codex", "opencode", "claude-code"]);
    expect(sheet()?.querySelector('[role="alert"]')?.textContent).toContain("The disk is full.");
  });
});

test("a 409 stale_team rolls the chain back and offers a reload", async () => {
  await withChain(async () => {
    await renderSheet("qa");
    conflictOnce = true;
    await key(stepEl("qa", "claude-code"), { key: "Delete" });
    expect(posts.length).toBe(1);
    expect(stepsOf("qa")).toEqual(["codex", "opencode", "claude-code"]);
    expect(sheet()?.querySelector('[data-slot="sheet-stale"]')?.textContent).toContain(
      "The team changed elsewhere",
    );
  });
});

test("the step menu switches a fallback's harness, with that harness's default model", async () => {
  await withChain(
    async () => {
      await renderSheet("qa");
      await openDropdown(trigger(sheet(), "Actions for OpenCode, fallback of qa"));
      await clickItem("Use Claude Code instead");
      expect(qaRow()?.fallbacks).toEqual([{ harness: "claude-code", model: "" }]);
    },
    {
      fallbacks: [{ harness: "opencode", model: "deepseek/deepseek-chat" }],
      chain: CHAIN_STEPS.slice(0, 2),
    },
  );
});

test("a run on a fallback shows one short mark naming the harness in use", async () => {
  const saved = READS["/api/agents"];
  READS["/api/agents"] = {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "backend" ? { ...a, runs: a.runs.map((r) => ({ ...r, harness: "codex" })) } : a,
    ),
  };
  try {
    await renderTeam();
    const mark = card("backend")?.querySelector('[data-slot="team-fallback-mark"]');
    expect(mark?.textContent).toBe("Fallback:Codex");
    expect(mark?.getAttribute("aria-label")).toBe("Running on fallback Codex");
    expect(card("qa")?.querySelector('[data-slot="team-fallback-mark"]')).toBeNull();
  } finally {
    READS["/api/agents"] = saved;
  }
});

// --- MET-387: the run's model and effort, the layer pick and the effort clear ------------

test("the current run shows its harness, model and effort in the mono line, and default for a missing one", async () => {
  await renderTeam();
  // The fixture's run sends neither key, as an older daemon would.
  const bare = slot("backend", "team-run-setup");
  expect(bare?.textContent).toContain("OpenCode");
  expect(bare?.querySelector('[data-slot="team-run-model"]')?.textContent).toBe("default model");
  expect(bare?.querySelector('[data-slot="team-run-effort"]')?.textContent).toBe("default effort");

  const backend = AGENTS.agents[1] as (typeof AGENTS.agents)[number];
  await push("agents", {
    ...AGENTS,
    agents: AGENTS.agents.map((a) =>
      a.name === "backend"
        ? {
            ...a,
            runs: [{ ...backend.runs[0], harness: "codex", model: "gpt-6.2-sol", effort: "high" }],
          }
        : a,
    ),
  });
  const setup = slot("backend", "team-run-setup");
  expect(setup?.textContent).toContain("Codex");
  expect(setup?.querySelector('[data-slot="team-run-model"]')?.textContent).toBe("gpt-6.2-sol");
  expect(setup?.querySelector('[data-slot="team-run-effort"]')?.textContent).toBe("high effort");
});

const layerRadios = (): HTMLInputElement[] => [
  ...document.querySelectorAll<HTMLInputElement>('input[name="team-layer"]'),
];

test("the layer control starts on This repo, names its file in a tooltip, and a save sends no layer", async () => {
  await renderTeam();
  const [repo, all] = layerRadios();
  expect(repo?.checked).toBe(true);
  expect(all?.checked).toBe(false);
  expect(document.querySelector('[data-slot="team-layer"]')?.textContent).toContain("This repo");
  // MET-1068: no raw path under the toggle; each choice names its file in its tooltip.
  expect(document.querySelector('[data-slot="team-layer-file"]')).toBeNull();
  // A visible label says what the pick does, so it never reads as a filter (MET-1068 critique).
  expect(document.querySelector('[data-slot="team-layer-label"]')?.textContent).toBe("Save to");
  expect(repo?.closest("label")?.getAttribute("title")).toBe(
    "Save changes to .harnessd/config.toml",
  );
  await openMenu(trigger(card("frontend") as HTMLElement, "Model of frontend"));
  await pick("opus");
  // No pick: the daemon's default applies, the Project when one lists the repo (MET-403).
  expect(((posts[0]?.body ?? {}) as { layer?: string }).layer).toBeUndefined();
});

test("picking This repo after All repos sends layer repo with the next save (MET-403)", async () => {
  await renderTeam();
  const [repo, all] = layerRadios();
  await act(async () => {
    all?.click();
  });
  await act(async () => {
    repo?.click();
  });
  await openMenu(trigger(card("frontend") as HTMLElement, "Model of frontend"));
  await pick("opus");
  expect(((posts[0]?.body ?? {}) as { layer?: string }).layer).toBe("repo");
});

test("picking All repos names the global path and sends layer global with the next save", async () => {
  await renderTeam();
  const all = layerRadios()[1] as HTMLInputElement;
  await act(async () => {
    all.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(layerRadios()[1]?.checked).toBe(true);
  expect(layerRadios()[1]?.closest("label")?.getAttribute("title")).toBe(
    "Save changes to ~/.harnessd/config.toml",
  );
  nextPost = {
    status: 200,
    body: { agents: TEAM.agents, synced: [], shadowed: { frontend: ["model"] } },
  };
  await openMenu(trigger(card("frontend") as HTMLElement, "Model of frontend"));
  await pick("opus");
  expect(((posts[0]?.body ?? {}) as { layer?: string }).layer).toBe("global");
  expect(document.querySelector('[data-slot="team-shadowed"]')?.textContent).toBe(
    "This repo's config.toml still sets model for frontend, so it wins here.",
  );
  // The saved line names the file of the save, even after a later layer pick (MET-1068 audit).
  await settle();
  expect(document.body.textContent).toContain("Saved frontend to ~/.harnessd/config.toml");
  await act(async () => {
    layerRadios()[0]?.click();
  });
  expect(document.body.textContent).toContain("Saved frontend to ~/.harnessd/config.toml");
});

test("a model change clears a saved effort the new model does not take", async () => {
  const team = READS["/api/team"];
  READS["/api/team"] = {
    agents: TEAM.agents.map((a) => (a.name === "qa" ? { ...a, effort: "minimal" } : a)),
  };
  try {
    await renderTeam();
    await openMenu(trigger(card("qa") as HTMLElement, "Model of qa"));
    await pick("gpt-5-codex");
    const sent = posts[0]?.body as { agents: Array<Record<string, unknown>> };
    expect(sent.agents.find((a) => a.name === "qa")).toEqual({
      name: "qa",
      role: "qa",
      harness: "codex",
      model: "gpt-5-codex",
      effort: "",
    });
  } finally {
    READS["/api/team"] = team;
  }
});

test("a model change keeps a saved effort the new model takes", async () => {
  const team = READS["/api/team"];
  READS["/api/team"] = {
    agents: TEAM.agents.map((a) => (a.name === "qa" ? { ...a, effort: "high" } : a)),
  };
  try {
    await renderTeam();
    await openMenu(trigger(card("qa") as HTMLElement, "Model of qa"));
    await pick("gpt-5-codex");
    const sent = posts[0]?.body as { agents: Array<Record<string, unknown>> };
    expect(sent.agents.find((a) => a.name === "qa")).not.toHaveProperty("effort");
  } finally {
    READS["/api/team"] = team;
  }
});

// --- MET-1068: identity as a small mark, compact idle cards, designed states, reduced motion ---

test("identity is a 56 px mark and a card with no run is compact: no reserved run height", async () => {
  await renderTeam();
  const idle = card("coordinator");
  const busy = card("backend");
  expect(idle?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("class")).toContain(
    "size-14",
  );
  const slot = idle?.querySelector<HTMLElement>('[data-slot="team-run"]');
  expect(slot?.hasAttribute("data-run")).toBe(false);
  // No min-height holds an empty slot open: the space goes to live work.
  expect(slot?.className).not.toMatch(/min-h-/);
  expect(busy?.querySelector('[data-slot="team-run"]')?.hasAttribute("data-run")).toBe(true);
});

test("no teammates is a designed state: a character, the state word and one true line", async () => {
  const agents = READS["/api/agents"];
  READS["/api/agents"] = { ...AGENTS, agents: [] };
  try {
    await renderTeam();
    const empty = document.querySelector('[data-slot="team-empty"]');
    expect(empty?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
    expect(empty?.querySelector('[data-slot="state-note"]')?.textContent).toContain(
      "No teammates yet",
    );
  } finally {
    READS["/api/agents"] = agents;
  }
});

test("reduced motion shows each end state at once: every Team motion is a token and stops", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(block).toContain("animation-duration: 0.01ms !important");
  expect(block).toContain("transition-duration: 0.01ms !important");
  expect(block).toContain("transition-delay: 0s !important");
  await renderTeam();
  const view = document.querySelector('section[aria-label="Team"]');
  const classes = [...(view?.querySelectorAll<HTMLElement>("[class]") ?? [])].map(
    (el) => el.getAttribute("class") ?? "",
  );
  expect(classes.length).toBeGreaterThan(20);
  for (const cls of classes) expect(cls).not.toMatch(/(^| )duration-[1-9]/);
  // The working ring's arc stops under reduced motion and its ring still shows (motion.md).
  expect(css).toMatch(/prefers-reduced-motion[\s\S]*animation-iteration-count: 1 !important/);
});
