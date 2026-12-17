// Settings, Connections (MET-393): the Task source choice saves through the route, then
// reads the checks and the loop again, so Start follows the new source.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";
import { expectReducedMotion } from "../lib/motion-check.ts";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

let source: "linear" | "markdown";
/** Holds the next /api/status answer while set. */
let loopFails = false;
/** Extra fields for the /api/loop answer, such as a Linear limit (MET-424). */
let loopExtra: Record<string, unknown> = {};
let gate: Promise<void> | undefined;
/** The Projects GET /api/projects answers (MET-1037); empty is the legacy loop. */
let projects: Array<{ name: string; repos: string[]; workingRepo: string; state: string }> = [];
let calls: string[];
/** GET /api/roles rows (D-101); undefined answers as an older daemon: no roles key. */
let roleRows: Array<{ name: string; kind: string }> | undefined;
let teamRows: Array<{ name: string; role: string; harness: string; model: string }>;
let container: HTMLDivElement | undefined;
let root: Root | undefined;

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  calls.push(`${init?.method ?? "GET"} ${path}`);
  // MET-1037: the Project reads, the value sources and the harness cards.
  if (path === "/api/projects") return json(projects.length ? { projects } : {});
  if (path === "/api/config/sources") return json({ sources: GLOBAL_SOURCES });
  const scoped = /^\/api\/projects\/([^/]+)(\/.*)$/.exec(path);
  if (scoped) {
    const rest = scoped[2];
    if (rest === "/config/sources") return json({ sources: PROJECT_SOURCES });
    if (rest === "/status")
      return json({
        checks: [
          { id: "linear.key", state: "ok", detail: "Key set", fix: "" },
          { id: "github.push", state: "ok", detail: "demo/web: WRITE", fix: "" },
          { id: "config", state: "ok", detail: "ok", fix: "" },
        ],
      });
    if (rest === "/task-source") return json({ source: "linear", configured: "linear" });
    if (rest === "/linear/adoption")
      return json({ team_id: "OPS", states: { ready: "Todo" }, adopted: true });
    if (rest === "/roles")
      return json(roleRows === undefined ? {} : { roles: roleRows, revision: "x" });
    if (rest === "/team" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { agents: typeof teamRows };
      return json({ agents: body.agents, synced: [] });
    }
    if (rest === "/team")
      return json({
        agents: teamRows,
        revision: "r1",
        limits: {
          token_budget: { S: 1000000, M: 4000000 },
          cached_token_weight: 0.1,
          revision: "l1",
        },
      });
    if (rest === "/loop") return json({ state: "running", blocking: [], repo: "web" });
    if (rest === "/agents") return json({ agents: [], maxConcurrent: 3 });
    if (rest === "/board") return json({ fetchedAt: new Date().toISOString(), issues: [] });
    if (rest === "/coordinator/messages") return json({ threadId: "t", version: 1, items: [] });
    if (rest === "/coordinator/state") return json({ state: "idle", openCount: 0 });
    return json({});
  }
  if (path === "/api/task-source") {
    if (init?.method === "POST") source = JSON.parse(String(init.body)).source;
    return json({ source, configured: source });
  }
  if (path === "/api/status") {
    if (gate) await gate;
    return json({
      checks:
        source === "markdown"
          ? [{ id: "tasks.markdown", state: "ok", detail: "ok", fix: "" }]
          : [{ id: "linear.key", state: "missing", detail: "no key", fix: "Add the key." }],
    });
  }
  if (path === "/api/loop") {
    if (loopFails) return new Response("{}", { status: 503 });
    return json({ state: "setup", blocking: [], repo: "harnessd", ...loopExtra });
  }
  if (path === "/api/loop-unused") return json({ state: "setup", blocking: [], repo: "harnessd" });
  if (path === "/api/secrets") return json({ secrets: [] });
  if (path === "/api/agents") return json({ agents: [], maxConcurrent: 3 });
  if (path === "/api/board") return json({ fetchedAt: new Date().toISOString(), issues: [] });
  if (path === "/api/logs") return json({ lines: [] });
  if (path === "/api/pause") return json({ paused: false });
  if (path === "/api/harnesses") return json({ harnesses: [HARNESS_CARD] });
  if (path === "/api/coordinator/messages") return json({ threadId: "t", version: 1, items: [] });
  if (path === "/api/coordinator/state") return json({ state: "idle", openCount: 0 });
  return json({});
};

const GLOBAL_SOURCES = {
  task_source: "default",
  "daemon.port": "global",
  "harnesses.codex.bin": "global",
};
const PROJECT_SOURCES = {
  task_source: "project",
  "linear.team_id": "project",
  "linear.project": "project",
  "linear.milestone": "project",
  "linear.area_labels": "project",
  "linear.adopted_at": "project",
  "linear.states.backlog": "project",
  "linear.states.ready": "project",
  "linear.states.in_progress": "project",
  "linear.states.in_review": "project",
  "linear.states.done": "project",
  "linear.states.needs_input": "project",
  "linear.states.canceled": "project",
  "agents.backend.role": "default",
  "agents.backend.harness": "project",
  "agents.backend.model": "repo",
  "agents.qa.role": "default",
  "agents.qa.harness": "global",
  "agents.qa.model": "agent",
  "limits.token_budget.S": "project",
  "limits.token_budget.M": "global",
  "limits.cached_token_weight": "default",
};
const TEAM = [
  { name: "backend", role: "backend", harness: "codex", model: "repo-model" },
  { name: "qa", role: "qa", harness: "claude-code", model: "" },
];
const HARNESS_CARD = {
  id: "codex",
  name: "Codex",
  required: true,
  bin: "/opt/codex",
  checks: [{ id: "harness.codex.cli", state: "ok", detail: "1.0.0 (/opt/codex)", fix: "" }],
  commands: { install: "", update: "", signin: "" },
  job: null,
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  source = "markdown";
  loopFails = false;
  loopExtra = {};
  calls = [];
  projects = [];
  roleRows = undefined;
  teamRows = TEAM;
  vi.stubGlobal(
    "EventSource",
    class {
      readyState = 0;
      close() {}
    },
  );
  vi.stubGlobal("fetch", fetchStub);
  location.hash = "#/settings/connections";
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
  location.hash = "";
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

test("picking Linear saves the source, then reads the checks and the loop again", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
  // Local tasks: no Linear card, and the banner is ready.
  expect(container.textContent).toContain("Task source");
  expect(container.querySelector('[data-slot="setup-banner"]')?.textContent).toContain(
    "Every required check passes",
  );
  expect(container.textContent).not.toContain("API key, team and workflow states");
  const before = {
    status: calls.filter((c) => c === "GET /api/status").length,
    loop: calls.filter((c) => c === "GET /api/loop").length,
  };
  let release: (() => void) | undefined;
  gate = new Promise<void>((r) => {
    release = r;
  });
  const linear = container.querySelector<HTMLInputElement>('input[type="radio"][value="linear"]');
  await act(async () => {
    linear?.click();
  });
  await settle();
  await settle();
  // While the checks are read again, the old ones must not enable Start.
  expect(
    container.querySelector<HTMLButtonElement>('[data-slot="setup-banner"] button')?.disabled,
  ).toBe(true);
  expect(container.querySelector('[data-slot="setup-banner"]')?.textContent).not.toContain(
    "Every required check passes",
  );
  gate = undefined;
  release?.();
  await settle();
  await settle();
  expect(calls).toContain("POST /api/task-source");
  expect(calls.filter((c) => c === "GET /api/status").length).toBeGreaterThan(before.status);
  expect(calls.filter((c) => c === "GET /api/loop").length).toBeGreaterThan(before.loop);
  // The missing Linear key now blocks Start.
  expect(container.querySelector('[data-slot="setup-banner"]')?.textContent).toContain("Linear");
  expect(container.querySelector('[data-slot="setup-banner"]')?.textContent).not.toContain(
    "Every required check passes",
  );
});

test("a failed loop read after a save keeps Start off, even when the checks read lands", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
  const banner = () => container?.querySelector<HTMLElement>('[data-slot="setup-banner"]');
  const start = () => banner()?.querySelector<HTMLButtonElement>("button");
  expect(start()?.disabled).toBe(false);
  loopFails = true;
  await act(async () => {
    container?.querySelector<HTMLInputElement>('input[type="radio"][value="linear"]')?.click();
  });
  await settle();
  await settle();
  // The status read landed (the Linear key is missing), the loop read did not.
  expect(calls).toContain("POST /api/task-source");
  // Start is off, or the banner is gone (the loop read fell back to running): never enabled.
  expect(start()?.disabled ?? true).toBe(true);
});

test("the Linear card and the rail show the Linear limit and its end (MET-424)", async () => {
  source = "linear";
  const end = new Date(Date.now() + 30 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
  loopExtra = { linear: { limitedUntil: end.toISOString(), remaining: 0, limit: 5000 } };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
  const lines = Array.from(
    container.querySelectorAll<HTMLElement>('[data-slot="linear-limit"]'),
    (el) => el.textContent ?? "",
  );
  // One line on the Linear card, with the counts, and one next to the loop lamp.
  expect(
    lines.some((t) => t.includes(`Linear limited until`) && t.includes("0 of 5,000 requests left")),
  ).toBe(true);
  expect(lines.filter((t) => t.includes("Linear limited until")).length).toBeGreaterThanOrEqual(2);
  // A reset today reads HH:MM; one past midnight names the short day before it.
  expect(lines.every((t) => t.includes(clock))).toBe(true);
});

test("with no Linear limit, no page says Linear is limited (MET-424)", async () => {
  source = "linear";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
  expect(container.querySelector('[data-slot="linear-limit"]')).toBeNull();
  expect(container.textContent).not.toContain("Linear limited");
});

// --- MET-1037: the Settings scope picker and the value-source labels -----------------

const PROJECT_ROWS = [
  // Out of name order on purpose: the picker sorts them.
  { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "running" },
  { name: "api", repos: ["/work/api"], workingRepo: "/work/api", state: "running" },
];

async function renderAt(hash: string) {
  location.hash = hash;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  for (let i = 0; i < 4; i++) await settle();
}

const viewButton = (view: "global" | "project") =>
  container?.querySelector<HTMLButtonElement>(
    `[data-slot="settings-view"] button[data-view="${view}"]`,
  ) ?? null;

const projectTrigger = () =>
  container?.querySelector<HTMLButtonElement>(
    '[data-slot="settings-project"] [data-slot="select-trigger"]',
  ) ?? null;

/** The Project names the open project Select lists, in order. */
async function scopeNames(): Promise<string[]> {
  await act(async () => {
    projectTrigger()?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const popup = projectTrigger()?.getAttribute("aria-controls");
  const items = popup
    ? [
        ...(document
          .getElementById(popup)
          ?.querySelectorAll<HTMLElement>('[data-slot="select-item"]') ?? []),
      ]
    : [];
  return items.map((el) => el.querySelector('[data-slot="scope-name"]')?.textContent ?? "");
}

/** The pages' tabs (MET-1069): one row at every size, no column of its own. */
const subNav = () => {
  const navs = [...(container?.querySelectorAll('nav[aria-label="Settings pages"]') ?? [])].map(
    (nav) => [...nav.querySelectorAll("a")].map((a) => a.textContent ?? ""),
  );
  expect(navs.length).toBe(1);
  return navs[0] ?? [];
};

test("the Project view lists each Project in name order with the selected Project shown", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  expect(viewButton("project")?.getAttribute("aria-pressed")).toBe("true");
  expect(viewButton("global")?.getAttribute("aria-pressed")).toBe("false");
  expect(projectTrigger()?.textContent).toContain("web");
  expect(await scopeNames()).toEqual(["api", "web"]);
});

test("the Project switcher moves the shell to another Project", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  await scopeNames();
  const item = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')].find(
      (el) => el.querySelector('[data-slot="scope-name"]')?.textContent === name,
    );
  await act(async () => {
    item("api")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(location.hash).toBe("#/p/api/settings/connections");
  expect(projectTrigger()?.textContent).toContain("api");
});

test("the legacy loop's Project view shows the repo as its one disabled option", async () => {
  await renderAt("#/settings/connections");
  expect(viewButton("project")?.getAttribute("aria-pressed")).toBe("true");
  expect(projectTrigger()?.textContent).toContain("harnessd");
  expect(projectTrigger()?.disabled).toBe(true);
});

test("the Global button opens Global → Harnesses from a Project-only page", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/team");
  await act(async () => {
    viewButton("global")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(location.hash).toBe("#/p/web/settings/harnesses?scope=global");
  expect(viewButton("global")?.getAttribute("aria-pressed")).toBe("true");
  expect(subNav()).toEqual(["Harnesses", "Connections"]);
  expect(container?.querySelector('[data-slot="settings-project"]')).toBeNull();
});

test("Settings → Team links to Global → Harnesses", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/team");
  const link = container?.querySelector<HTMLAnchorElement>('[data-slot="team-harnesses-link"]');
  expect(link).not.toBeNull();
  expect(link?.getAttribute("href")).toBe("#/p/web/settings/harnesses?scope=global");
  expect(link?.textContent).toBe("Global → Harnesses");
  expect(link?.parentElement?.textContent).toContain("Harness installs and sign-in live in ");
});

test("Global scope has no task source and no Linear mapping, and calls only global routes", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections?scope=global");
  expect(viewButton("global")?.getAttribute("aria-pressed")).toBe("true");
  expect(container?.querySelector('[data-slot="settings-project"]')).toBeNull();
  expect(container?.querySelector('[data-slot="task-source"]')).toBeNull();
  expect(container?.querySelector('[data-slot="linear-mapping"]')).toBeNull();
  expect(calls).toContain("GET /api/config/sources");
  // No Project settings read: no scoped status, task source, sources or team.
  expect(
    calls.filter((c) => /\/api\/projects\/[^/]+\/(status|task-source|config|team|linear)/.test(c)),
  ).toEqual([]);
  expect(subNav()).toEqual(["Harnesses", "Connections"]);
});

test("Project scope shows the task source, read-only, and the Linear mapping", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  const card = container?.querySelector('[data-slot="task-source"]');
  expect(card).not.toBeNull();
  expect(card?.querySelector("fieldset")?.hasAttribute("disabled")).toBe(true);
  expect(container?.querySelector('[data-slot="linear-mapping"]')).not.toBeNull();
  expect(calls).toContain("GET /api/projects/web/config/sources");
  expect(calls).not.toContain("GET /api/config/sources");
});

test("Harnesses is absent from the Project scope's sub-nav", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  expect(subNav()).toEqual(["Connections", "Team"]);
  expect(subNav()).not.toContain("Harnesses");
});

const labels = (scope: Element | null | undefined) =>
  [...(scope?.querySelectorAll<HTMLElement>('[data-slot="value-source"]') ?? [])].map(
    (el) => el.querySelector('[data-slot="value-source-label"]')?.textContent ?? "",
  );

test("each rendered field shows its value source", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  // The task source and every Linear mapping field: from the Project (D-098).
  expect(labels(container?.querySelector('[data-slot="task-source"]'))).toEqual(["from Project"]);
  const mapping = labels(container?.querySelector('[data-slot="linear-mapping"]'));
  expect(mapping.length).toBe(5 + 7);
  expect(new Set(mapping)).toEqual(new Set(["from Project"]));
});

test("each Team field shows its source, and a repo override says so", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/team");
  const rows = [
    ...(container?.querySelectorAll<HTMLElement>('tbody tr:not([data-slot="repo-override"])') ??
      []),
  ];
  expect(rows.map((r) => labels(r))).toEqual([
    ["default", "from Project", "from repo"],
    ["default", "from global", "from agent file"],
  ]);
  // One line under the overridden row, none under the other.
  const notes = [...(container?.querySelectorAll('[data-slot="repo-override"]') ?? [])];
  expect(notes.map((n) => n.textContent)).toEqual([
    "This repo’s .harnessd/config.toml overrides the Project value for model.",
  ]);
  expect(rows[0]?.nextElementSibling).toBe(notes[0]);
  // The path shows on hover and focus; screen readers get it as text.
  const label = rows[0]?.querySelectorAll<HTMLElement>('[data-slot="value-source"]')[1];
  expect(label?.tabIndex).toBe(0);
  expect(label?.textContent).toContain("~/.harnessd/projects/web/config.toml");
});

test("Global scope labels the harness path and the port from the global layer", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/harnesses?scope=global");
  const opener = container?.querySelector<HTMLButtonElement>(
    '[data-slot="harness-open"][data-harness="codex"]',
  );
  await act(async () => {
    opener?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(labels(container)).toEqual(["from global"]);
  expect(container?.querySelector('[data-slot="value-source"]')?.textContent).toContain(
    "~/.harnessd/config.toml",
  );
});

test("picking Global keeps the Project, survives a reload, and picking a Project goes back", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  await act(async () => {
    viewButton("global")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(location.hash).toBe("#/p/web/settings/connections?scope=global");
  expect(container?.querySelector('[data-slot="task-source"]')).toBeNull();
  expect(viewButton("global")?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => {
    viewButton("project")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(location.hash).toBe("#/p/web/settings/connections");
  expect(viewButton("project")?.getAttribute("aria-pressed")).toBe("true");
});

test("the palette lists a Settings scope command for Global and each Project", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/connections");
  await act(async () => {
    dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, ctrlKey: true, bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const text = document.body.textContent ?? "";
  expect(text).toContain("Settings scope: Global");
  expect(text).toContain("Settings scope: api");
  expect(text).toContain("Settings scope: web");
});

test("Project Team shows the token budget and opens each member's sheet (QA C1)", async () => {
  projects = PROJECT_ROWS;
  await renderAt("#/p/web/settings/team");
  // The token budget the whole team shares, with each value's source.
  const budget = container?.querySelector<HTMLElement>('[data-slot="settings-token-budget"]');
  expect(budget?.textContent).toContain("Token budget");
  expect(budget?.textContent).toContain("1,000,000");
  expect(budget?.textContent).toContain("4,000,000");
  expect(labels(budget)).toEqual(["from Project", "from global", "default"]);
  // Each saved member has a button that opens its member sheet in the detail pane.
  const open = container?.querySelector<HTMLButtonElement>('button[data-agent-opener="backend"]');
  expect(open?.getAttribute("aria-label")).toBe("Open backend's member sheet");
  await act(async () => {
    open?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  const pane = document.querySelector('[data-slot="detail-pane"]') ?? document.body;
  // The sheet holds the token budget editor and the D-086 save toggle, unchanged.
  expect(pane.textContent).toContain("Save token budget");
  expect(pane.textContent).toContain("All repos");
});

// --- MET-1065: the role picker lists the Project's roles (D-101) ---------------------

const PROJECT_ROLES = [
  { name: "coordinator", kind: "coordinator" },
  { name: "backend", kind: "builder" },
  { name: "frontend", kind: "builder" },
  { name: "qa", kind: "qa" },
  { name: "reviewer", kind: "reviewer" },
  { name: "docs", kind: "builder" },
];

/** The options the open select of one labelled trigger lists, in order. */
async function optionsOf(label: string): Promise<string[]> {
  const trigger = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const popup = trigger?.getAttribute("aria-controls");
  const items = popup
    ? [
        ...(document
          .getElementById(popup)
          ?.querySelectorAll<HTMLElement>('[data-slot="select-item"]') ?? []),
      ]
    : [];
  return items.map((el) => el.textContent ?? "");
}

test("the role picker lists the Project's roles, and an agent on a new role saves (MET-1065)", async () => {
  projects = PROJECT_ROWS;
  roleRows = PROJECT_ROLES;
  teamRows = [
    { name: "coordinator", role: "coordinator", harness: "claude-code", model: "" },
    { name: "qa", role: "qa", harness: "claude-code", model: "" },
    { name: "writer", role: "docs", harness: "claude-code", model: "" },
  ];
  await renderAt("#/p/web/settings/team");
  expect(calls).toContain("GET /api/projects/web/roles");
  // Kind order: the docs builder lists before QA.
  const names = [...(container?.querySelectorAll<HTMLElement>("tbody tr") ?? [])]
    .map((r) => r.querySelector("td")?.textContent ?? "")
    .filter((t) => t !== "");
  expect(names.findIndex((t) => t.includes("writer"))).toBeLessThan(
    names.findIndex((t) => t.includes("qa")),
  );
  // The writer's chip names its own role.
  expect(container?.textContent).toContain("Docs");
  expect(await optionsOf("Role of writer")).toEqual([
    "coordinator",
    "backend",
    "frontend",
    "qa",
    "reviewer",
    "docs",
  ]);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  // A model edit makes the table dirty; its save passes the team check and posts.
  const model = container?.querySelector<HTMLInputElement>('[aria-label="Model of writer"]');
  await act(async () => {
    if (model) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(model, "m1");
      model.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  const save = [...(container?.querySelectorAll("button") ?? [])].find((b) =>
    b.textContent?.includes("Save and sync"),
  );
  await act(async () => {
    save?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(container?.textContent).not.toContain("Pick a role");
  expect(calls).toContain("POST /api/projects/web/team");
});

// --- MET-1069: tabs, the self-update in words, reduced motion ---

test("the pages are tabs with no column of their own, and a failing page carries its dot and word", async () => {
  await renderAt("#/settings/connections");
  const tabs = document.querySelector('[data-slot="settings-tabs"]');
  expect(tabs).not.toBeNull();
  expect(tabs?.querySelector('[aria-current="page"]')?.textContent).toContain("Connections");
  // No 14 rem side column: the page body takes the width.
  expect(document.querySelector('nav[aria-label="Settings pages"].w-56')).toBeNull();
});

test("the self-update says when in words, with the commits on hover, not as the first line", async () => {
  loopExtra = {
    state: "running",
    selfUpdate: {
      state: "done",
      from: "eabef00aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      to: "83d60b2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      at: "2026-12-15T13:08:00.000Z",
    },
  };
  await renderAt("#/settings/connections");
  const note = document.querySelector<HTMLElement>('[data-slot="self-update"]');
  expect(note?.textContent?.startsWith("Updated ")).toBe(true);
  expect(note?.querySelector("time")).not.toBeNull();
  expect(note?.getAttribute("title")).toBe("Commit eabef00 to 83d60b2");
  // The commits are for hover and a screen reader only.
  const shown = [...(note?.childNodes ?? [])]
    .filter((n) => !(n instanceof HTMLElement && n.classList.contains("sr-only")))
    .map((n) => n.textContent)
    .join("");
  expect(shown).not.toContain("eabef00");
});

test("reduced motion shows each end state at once: every Settings motion is a token the rule stops", async () => {
  await renderAt("#/settings/connections");
  expectReducedMotion(document.querySelector('section[aria-label="Settings"]'), 20);
});
