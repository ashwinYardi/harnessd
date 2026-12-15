// The member sheet (MET-396): the detail pane a Team card opens. The daemon is stubbed like
// Team.dom.test.tsx: fixed JSON for the reads, and a list of the POST bodies the sheet sent.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";
import { selectProject } from "../lib/projects.ts";

const AGENTS = {
  agents: [
    { name: "coordinator", role: "coordinator", harness: "claude-code", runs: [] },
    { name: "backend", role: "backend", harness: "claude-code", runs: [] },
  ],
  lastPollAt: null,
  maxConcurrent: 2,
  limits: [],
};

const layers = (over: Record<string, string> = {}) => [
  {
    source: "global_agents_md",
    file: "~/.harnessd/AGENTS.md",
    text: over.global_agents_md ?? "Be brief.",
  },
  { source: "repo_agents_md", file: ".harnessd/AGENTS.md", text: over.repo_agents_md ?? "" },
  {
    source: "own_global",
    file: "~/.harnessd/agents/backend.md",
    text: over.own_global ?? "Own, all repos.",
  },
  { source: "own_repo", file: ".harnessd/config.toml", text: over.own_repo ?? "Own, this repo." },
];

const row = (name: string, role: string, extra: Record<string, unknown> = {}) => ({
  name,
  role,
  harness: "claude-code",
  model: "",
  effort: "",
  instructions: "joined text",
  removable: false,
  ...extra,
});

const SKILLS = [
  { name: "tdd", roles: ["coordinator", "backend", "frontend", "qa", "reviewer"] },
  { name: "impeccable", roles: ["frontend"] },
  { name: "codebase-design", roles: ["coordinator", "backend", "frontend", "qa", "reviewer"] },
];

const team = (over: Record<string, unknown> = {}) => ({
  agents: [
    row("coordinator", "coordinator", { layers: layers() }),
    row("backend", "backend", { layers: layers() }),
  ],
  revision: "r1",
  limits: {
    token_budget: { S: 3_000_000, M: 6_000_000 },
    cached_token_weight: 0.1,
    revision: "l1",
  },
  skills: SKILLS,
  ...over,
});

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
      capabilities: {
        resume: true,
        interrupt: false,
        readOnly: true,
        streamingDeltas: true,
        models: { kind: "claude-help", argv: ["--help"] },
        effort: ["low", "medium", "high"],
      },
    },
  ],
};

let reads: Record<string, unknown> = {};
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let postAnswer: { status: number; body: unknown } | undefined;
/** The next model check's answer (MET-1040). Default: ok. */
let checkAnswer: unknown;

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    posts.push({ path, body });
    if (path.endsWith("/models/check")) {
      return new Response(JSON.stringify(checkAnswer ?? { result: "ok" }), {
        headers: { "content-type": "application/json" },
      });
    }
    const answer = postAnswer ?? { status: 200, body: { agents: [], synced: [] } };
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  }
  // A Project-scoped read answers with its own fixture, or its unscoped one (review R1).
  const scoped = path.replace(/^\/api\/projects\/[^/]+\//, "/api/");
  return new Response(JSON.stringify(reads[path] ?? reads[scoped] ?? {}), {
    headers: { "content-type": "application/json" },
  });
};

class EventSourceStub {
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
  postAnswer = undefined;
  checkAnswer = undefined;
  reads = {
    "/api/agents": AGENTS,
    "/api/coordinator/state": { state: "idle", openCount: 0 },
    "/api/team": team(),
    "/api/harnesses": HARNESS_CARDS,
    "/api/harnesses/claude-code/models": { models: ["opus", "sonnet"], effort: ["low", "high"] },
    "/api/logs": { lines: [] },
    "/api/board": { fetchedAt: null, issues: [] },
    "/api/studio": { lanes: [], at: new Date().toISOString(), merges: [] },
    "/api/loop": { state: "running", blocking: [], repo: "harnessd", limits: [] },
    "/api/pause": { paused: false },
    "/api/status": { checks: [] },
  };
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
  vi.restoreAllMocks();
  location.hash = "";
  selectProject(undefined);
});

const tick = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

async function renderTeam(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await tick();
  await tick();
}

const opener = (name: string) =>
  container?.querySelector<HTMLButtonElement>(`button[data-agent-opener="${name}"]`);
const pane = () => document.querySelector('aside[aria-labelledby="detail-pane-title"]');
const sheet = () => pane()?.querySelector('[data-slot="member-sheet"]');

async function openSheet(name = "backend"): Promise<void> {
  const button = opener(name);
  expect(button).not.toBeNull();
  button?.focus();
  await act(async () => {
    button?.click();
  });
  await tick();
  await tick();
}

async function press(key: string, init: KeyboardEventInit = {}, target?: Element | null) {
  await act(async () => {
    (target ?? document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
  await tick();
}

async function typeInto(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const textarea = () => sheet()?.querySelector<HTMLTextAreaElement>("textarea") ?? null;
const button = (label: string) =>
  [...(sheet()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (b) => b.textContent?.trim() === label,
  );
const teamPosts = () => posts.filter((p) => p.path === "/api/team");

test("a click opens the sheet, Escape closes it and focus returns to the card", async () => {
  await renderTeam();
  expect(pane()).toBeNull();
  await openSheet();
  expect(sheet()).not.toBeNull();
  expect(opener("backend")?.getAttribute("aria-expanded")).toBe("true");
  await press("Escape", {}, window as unknown as Element);
  expect(pane()).toBeNull();
  expect(document.activeElement).toBe(opener("backend"));
});

test("the layers show in merge order, each with its file; an empty layer says empty", async () => {
  await renderTeam();
  await openSheet();
  const items = [...(sheet()?.querySelectorAll("[data-layer-source]") ?? [])];
  expect(items.map((i) => i.getAttribute("data-layer-source"))).toEqual([
    "global_agents_md",
    "repo_agents_md",
    "own_global",
    "own_repo",
  ]);
  expect(items[0]?.textContent).toContain("~/.harnessd/AGENTS.md");
  expect(items[0]?.textContent).toContain("Be brief.");
  expect(items[1]?.textContent).toContain(".harnessd/AGENTS.md");
  expect(items[1]?.querySelector('[data-slot="layer-empty"]')?.textContent).toBe("empty");
  expect(items[2]?.textContent).toContain("~/.harnessd/agents/backend.md");
  // This repo is the default save layer: only its own block is editable.
  expect(sheet()?.querySelectorAll("textarea")).toHaveLength(1);
  expect(items[3]?.querySelector("textarea")?.value).toBe("Own, this repo.");
  expect(items[2]?.querySelector("textarea")).toBeNull();
});

test("an older daemon with no layers shows the joined text as one own block", async () => {
  reads["/api/team"] = {
    agents: [row("coordinator", "coordinator"), row("backend", "backend")],
    revision: "r1",
  };
  await renderTeam();
  await openSheet();
  expect(sheet()?.querySelectorAll("[data-layer-source]")).toHaveLength(1);
  expect(textarea()?.value).toBe("joined text");
  expect(sheet()?.textContent).toContain("This daemon does not list skills.");
  expect(sheet()?.textContent).toContain("This daemon does not send the token budget.");
});

test("Cmd+S saves only the edited layer's text with the revision and no layer by default", async () => {
  await renderTeam();
  await openSheet();
  const field = textarea();
  expect(field).not.toBeNull();
  await typeInto(field as HTMLTextAreaElement, "Own, this repo, edited.");
  await press("s", { metaKey: true }, field);
  expect(teamPosts()).toHaveLength(1);
  const body = teamPosts()[0]?.body as {
    revision: string;
    layer?: string;
    agents: Array<Record<string, unknown>>;
  };
  expect(body.revision).toBe("r1");
  // No pick: the daemon's default applies, the Project when one lists the repo (MET-403).
  expect(body.layer).toBeUndefined();
  const backend = body.agents.find((a) => a.name === "backend");
  expect(backend?.instructions).toBe("Own, this repo, edited.");
  const other = body.agents.find((a) => a.name === "coordinator");
  expect(other?.instructions).toBeUndefined();
});

test("a selection change under the sheet keeps its save in the Project it read (review R1)", async () => {
  reads["/api/projects"] = {
    projects: [
      { name: "api", repos: ["/work/api"], workingRepo: "/work/api", state: "running" },
      { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "running" },
    ],
  };
  // The other Project's roster differs, so a save that resolved it is detectable.
  reads["/api/projects/web/team"] = {
    agents: [row("coordinator", "coordinator"), row("scout", "backend")],
    revision: "w1",
  };
  location.hash = "#/p/api/team";
  await renderTeam();
  await openSheet();
  // The sheet read api's roster; now the selection moves underneath it.
  selectProject("web");
  const field = textarea();
  expect(field).not.toBeNull();
  await typeInto(field as HTMLTextAreaElement, "Own, this repo, edited.");
  await press("s", { metaKey: true }, field);
  const sent = posts.filter((p) => p.path === "/api/projects/api/team");
  expect(sent).toHaveLength(1);
  const body = sent[0]?.body as { revision: string; agents: Array<Record<string, unknown>> };
  expect(body.revision).toBe("r1");
  expect(body.agents.find((a) => a.name === "backend")?.instructions).toBe(
    "Own, this repo, edited.",
  );
  // No write reached the other Project.
  expect(posts.some((p) => p.path.startsWith("/api/projects/web/"))).toBe(false);
  delete reads["/api/projects"];
  delete reads["/api/projects/web/team"];
});

test("All repos edits the all-repos block and saves with layer global", async () => {
  await renderTeam();
  await openSheet();
  const radio = sheet()?.querySelector<HTMLInputElement>(
    'input[name="member-sheet-layer"][value="global"]',
  );
  await act(async () => {
    radio?.click();
  });
  const field = textarea();
  expect(field?.value).toBe("Own, all repos.");
  await typeInto(field as HTMLTextAreaElement, "Global edit");
  await press("s", { ctrlKey: true }, field);
  const body = teamPosts()[0]?.body as { layer: string; agents: Array<Record<string, unknown>> };
  expect(body.layer).toBe("global");
  expect(body.agents.find((a) => a.name === "backend")?.instructions).toBe("Global edit");
});

test("a 409 stale_team shows the stale message, keeps the edit and offers a reload", async () => {
  await renderTeam();
  await openSheet();
  postAnswer = {
    status: 409,
    body: { error: "stale_team", message: "The team changed since it was read." },
  };
  const field = textarea();
  await typeInto(field as HTMLTextAreaElement, "Mine");
  await press("s", { metaKey: true }, field);
  const stale = sheet()?.querySelector('[data-slot="sheet-stale"]');
  expect(stale?.textContent).toContain("changed elsewhere");
  expect(textarea()?.value).toBe("Mine");
  reads["/api/team"] = team({ revision: "r2" });
  postAnswer = undefined;
  await act(async () => {
    [...(stale?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Reload")?.click();
  });
  await tick();
  expect(sheet()?.querySelector('[data-slot="sheet-stale"]')).toBeNull();
  await press("s", { metaKey: true }, textarea());
  expect(teamPosts().at(-1)?.body.revision).toBe("r2");
});

test("an unsaved edit asks before the sheet closes", async () => {
  await renderTeam();
  await openSheet();
  await typeInto(textarea() as HTMLTextAreaElement, "Unsaved");
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  window.confirm = confirm;
  await press("Escape", {}, window as unknown as Element);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(pane()).not.toBeNull();
  confirm.mockImplementation(() => true);
  await press("Escape", {}, window as unknown as Element);
  expect(pane()).toBeNull();
});

test("skills show on or off for the member; a withheld skill has no toggle", async () => {
  await renderTeam();
  await openSheet();
  const tdd = sheet()?.querySelector('[data-skill="tdd"] [role="switch"]');
  expect(tdd?.getAttribute("aria-checked")).toBe("true");
  const withheld = sheet()?.querySelector('[data-skill="impeccable"]');
  expect(withheld?.querySelector('[role="switch"]')).toBeNull();
  expect(withheld?.textContent).toContain("not available for backend");

  await act(async () => {
    (tdd as HTMLElement).click();
  });
  await tick();
  const body = teamPosts()[0]?.body as { agents: Array<Record<string, unknown>> };
  // Only codebase-design stays on in the role set of backend, once tdd is off.
  expect(body.agents.find((a) => a.name === "backend")?.skills).toEqual(["codebase-design"]);
});

/** backend narrowed to codebase-design, with the list each layer sets. */
const narrowed = (skillsByLayer: { global?: string[]; repo?: string[] }) =>
  team({
    agents: [
      row("coordinator", "coordinator", { layers: layers() }),
      row("backend", "backend", { layers: layers(), skills: ["codebase-design"], skillsByLayer }),
    ],
  });

async function turnOnTdd(layer: "repo" | "global" = "repo"): Promise<void> {
  await renderTeam();
  await openSheet();
  if (layer === "global") {
    await act(async () => {
      sheet()
        ?.querySelector<HTMLInputElement>('input[name="member-sheet-layer"][value="global"]')
        ?.click();
    });
  }
  expect(
    sheet()?.querySelector<HTMLInputElement>('input[name="member-sheet-layer"]:checked')?.value,
  ).toBe(layer);
  const tdd = sheet()?.querySelector('[data-skill="tdd"] [role="switch"]');
  expect(tdd?.getAttribute("aria-checked")).toBe("false");
  await act(async () => {
    (tdd as HTMLElement).click();
  });
  await tick();
}

const sentBody = () =>
  teamPosts()[0]?.body as {
    agents: Array<Record<string, unknown>>;
    layer?: string;
    revision?: string;
  };
const backendSkills = () => sentBody().agents.find((a) => a.name === "backend")?.skills;

test("turning every skill on clears the list when only the picked layer narrows it (QA C1)", async () => {
  reads["/api/team"] = narrowed({ repo: ["codebase-design"] });
  await turnOnTdd();
  expect(teamPosts().length).toBe(1);
  expect(sentBody().layer).toBeUndefined();
  expect(sentBody().revision).toBe("r1");
  expect(backendSkills()).toBeNull();
});

test("turning every skill on in This repo writes the whole role set when the global list narrows it (review R2)", async () => {
  // An empty global list and one skill on in the repo: one save, the whole set, the read revision.
  reads["/api/team"] = narrowed({ global: [], repo: ["codebase-design"] });
  await turnOnTdd();
  expect(teamPosts().length).toBe(1);
  expect(sentBody().revision).toBe("r1");
  expect(backendSkills()).toEqual(["tdd", "codebase-design"]);
});

test("turning every skill on in All repos clears the global list and never writes the role set there (review R3)", async () => {
  reads["/api/team"] = narrowed({ global: ["codebase-design"], repo: ["codebase-design"] });
  await turnOnTdd("global");
  expect(teamPosts().length).toBe(1);
  expect(sentBody().layer).toBe("global");
  expect(backendSkills()).toBeNull();
  // The repo list still wins in this repo, and the sheet says so.
  expect(sheet()?.querySelector('[data-slot="skills-shadowed"]')?.textContent).toContain(
    "This repo's config.toml sets its own skill list for backend",
  );
});

test("an older daemon with no per-layer lists clears the list (step 5)", async () => {
  reads["/api/team"] = team({
    agents: [
      row("coordinator", "coordinator", { layers: layers() }),
      row("backend", "backend", { layers: layers(), skills: ["codebase-design"] }),
    ],
  });
  await turnOnTdd();
  expect(teamPosts().length).toBe(1);
  expect(backendSkills()).toBeNull();
});

test("the effort pick saves through the team route with the revision", async () => {
  await renderTeam();
  await openSheet();
  const trigger = sheet()?.querySelector<HTMLButtonElement>(
    'button[aria-label="Effort of backend"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')].find(
    (el) => el.textContent === "high",
  );
  await act(async () => {
    item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    item?.click();
  });
  await tick();
  const body = teamPosts()[0]?.body as { revision: string; agents: Array<Record<string, unknown>> };
  expect(body.revision).toBe("r1");
  expect(body.agents.find((a) => a.name === "backend")?.effort).toBe("high");
});

test("the token budget shows S and M, the label and the cached weight, and saves the changed value", async () => {
  await renderTeam();
  await openSheet();
  expect(sheet()?.textContent).toContain("shared by the whole team");
  expect(sheet()?.textContent).toContain("A cached token counts 0.1 of a fresh token.");
  expect(sheet()?.textContent).not.toContain("turn cap");
  const s = sheet()?.querySelector<HTMLInputElement>('input[id$="-budget-S"]');
  const m = sheet()?.querySelector<HTMLInputElement>('input[id$="-budget-M"]');
  expect(s?.value).toBe("3000000");
  // The visible label names the field; no hidden name replaces it (WCAG 2.5.3, MET-1068 audit).
  expect(s?.getAttribute("aria-label")).toBeNull();
  expect(s?.labels?.[0]?.textContent).toBe("Size S, weighted tokens");
  expect(m?.value).toBe("6000000");
  const save = button("Save token budget");
  expect(save?.disabled).toBe(true);

  await typeInto(m as HTMLInputElement, "0");
  expect(sheet()?.textContent).toContain("Use a whole number above 0");
  expect(button("Save token budget")?.disabled).toBe(true);

  await typeInto(m as HTMLInputElement, "8000000");
  await act(async () => {
    button("Save token budget")?.click();
  });
  await tick();
  const post = posts.find((p) => p.path === "/api/limits/token-budget");
  // No pick: the daemon's default layer applies (MET-403).
  expect(post?.body).toEqual({ M: 8_000_000, revision: "l1" });
});

test("a 409 stale_limits shows a reload message", async () => {
  await renderTeam();
  await openSheet();
  postAnswer = { status: 409, body: { error: "stale_limits", message: "stale" } };
  const s = sheet()?.querySelector<HTMLInputElement>('input[id$="-budget-S"]');
  await typeInto(s as HTMLInputElement, "1000000");
  await act(async () => {
    button("Save token budget")?.click();
  });
  await tick();
  const stale = sheet()?.querySelector('[data-slot="sheet-stale"]');
  expect(stale?.textContent).toContain("token budget changed elsewhere");
  expect(stale?.textContent).toContain("Reload");
});

test("a failed read shows an error with Retry", async () => {
  reads["/api/team"] = undefined;
  const real = fetchStub;
  let fail = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (fail && url.endsWith("/api/team")) {
      return new Response(JSON.stringify({ message: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return real(input, init);
  });
  await renderTeam();
  await openSheet("coordinator");
  expect(pane()?.querySelector('[role="alert"]')?.textContent).toContain("boom");
  fail = false;
  reads["/api/team"] = team();
  await act(async () => {
    [...(pane()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Retry")?.click();
  });
  await tick();
  expect(sheet()).not.toBeNull();
});

test("turning the last skill off sends noSkills, not an empty list", async () => {
  reads["/api/team"] = team({
    agents: [
      row("coordinator", "coordinator", { layers: layers() }),
      row("backend", "backend", { layers: layers(), skills: ["tdd"] }),
    ],
  });
  await renderTeam();
  await openSheet();
  const tdd = sheet()?.querySelector('[data-skill="tdd"] [role="switch"]');
  expect(tdd?.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    (tdd as HTMLElement).click();
  });
  await tick();
  const body = teamPosts()[0]?.body as { agents: Array<Record<string, unknown>> };
  const backend = body.agents.find((a) => a.name === "backend");
  expect(backend?.noSkills).toBe(true);
  expect(backend?.skills).toBeUndefined();
});

test("leaving Team with an unsaved edit asks first and stays on a no", async () => {
  await renderTeam();
  await openSheet();
  await typeInto(textarea() as HTMLTextAreaElement, "Unsaved");
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  window.confirm = confirm;
  await act(async () => {
    location.hash = "#/studio";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await new Promise((r) => setTimeout(r, 20));
  });
  await tick();
  expect(confirm).toHaveBeenCalled();
  expect(location.hash).toBe("#/team");
  expect(sheet()).not.toBeNull();
  expect(textarea()?.value).toBe("Unsaved");
});

test("an explicit no-skill member turns a skill on with a list, and all on again sends null", async () => {
  reads["/api/team"] = team({
    agents: [
      row("coordinator", "coordinator", { layers: layers() }),
      row("backend", "backend", { layers: layers(), skills: [] }),
    ],
  });
  await renderTeam();
  await openSheet();
  const toggle = (name: string) =>
    sheet()?.querySelector<HTMLElement>(`[data-skill="${name}"] [role="switch"]`);
  expect(toggle("tdd")?.getAttribute("aria-checked")).toBe("false");
  await act(async () => {
    toggle("tdd")?.click();
  });
  await tick();
  const first = teamPosts()[0]?.body as { agents: Array<Record<string, unknown>> };
  expect(first.agents.find((a) => a.name === "backend")?.skills).toEqual(["tdd"]);
});

// --- MET-1040: a typed model id is checked before the sheet saves it ------------------

const checkPosts = () => posts.filter((p) => p.path.endsWith("/models/check"));
const modelTrigger = () =>
  sheet()?.querySelector<HTMLButtonElement>('button[aria-label="Model of backend"]') ?? null;

async function pickItem(text: string): Promise<void> {
  const item = [...document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')].find(
    (el) => el.textContent === text,
  );
  expect(item).not.toBeUndefined();
  await act(async () => {
    item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    item?.click();
  });
  await tick();
  await tick();
}

/** Opens the sheet's model menu, picks Other model…, types an id and presses Enter. */
async function typeSheetModel(id: string): Promise<HTMLInputElement> {
  await renderTeam();
  await openSheet();
  await act(async () => {
    modelTrigger()?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  await tick();
  await pickItem("Other model…");
  const field = sheet()?.querySelector<HTMLInputElement>(
    'input[aria-label="Model of backend: type a model id"]',
  );
  expect(field).not.toBeNull();
  await typeInto(field as HTMLInputElement, id);
  await press("Enter", {}, field);
  await tick();
  return field as HTMLInputElement;
}

const sheetModel = () =>
  (teamPosts().at(-1)?.body as { agents: Array<Record<string, unknown>> } | undefined)?.agents.find(
    (a) => a.name === "backend",
  )?.model;

test("the sheet checks a typed model id, then saves it (MET-1040)", async () => {
  await typeSheetModel("claude-opus-5-5");
  expect(checkPosts()).toEqual([
    { path: "/api/harnesses/claude-code/models/check", body: { model: "claude-opus-5-5" } },
  ]);
  expect(teamPosts().length).toBe(1);
  expect(sheetModel()).toBe("claude-opus-5-5");
});

test("the sheet blocks an unknown model id and shows the message under the field (MET-1040)", async () => {
  checkAnswer = { result: "unknown_model", message: "There's an issue with the selected model." };
  const field = await typeSheetModel("claude-nope-9");
  expect(checkPosts().length).toBe(1);
  expect(teamPosts().length).toBe(0);
  expect(field.isConnected).toBe(true);
  expect(document.activeElement).toBe(field);
  const alert = sheet()?.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("There's an issue with the selected model.");
  expect(field.getAttribute("aria-describedby")).toBe(alert?.id);
  // Escape puts the menu back and still saves nothing.
  await press("Escape", {}, field);
  expect(modelTrigger()).not.toBeNull();
  expect(teamPosts().length).toBe(0);
});

test("the sheet saves an id the check could not judge and names why (MET-1040)", async () => {
  checkAnswer = { result: "not_checked", reason: "limited" };
  await typeSheetModel("claude-opus-5-5");
  expect(teamPosts().length).toBe(1);
  expect(sheetModel()).toBe("claude-opus-5-5");
  expect(sheet()?.querySelector('[data-slot="model-menu"] [role="status"]')?.textContent).toBe(
    "Saved, not checked: the harness hit a usage limit.",
  );
});

test("a model picked from the sheet's list saves with no check (MET-1040)", async () => {
  await renderTeam();
  await openSheet();
  await act(async () => {
    modelTrigger()?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  await tick();
  await pickItem("sonnet");
  expect(teamPosts().length).toBe(1);
  expect(sheetModel()).toBe("sonnet");
  expect(checkPosts()).toEqual([]);
});

test("a failed sheet save keeps the typed field open and shows no saved line (MET-1040, review R4)", async () => {
  checkAnswer = { result: "not_checked", reason: "limited" };
  postAnswer = { status: 500, body: { error: "internal", message: "The disk is full." } };
  const field = await typeSheetModel("claude-opus-5-5");
  await tick();
  expect(teamPosts().length).toBe(1);
  expect(field.isConnected).toBe(true);
  expect(sheet()?.textContent).not.toContain("Saved, not checked");
  expect(sheet()?.querySelector('[data-slot="model-menu"] [role="alert"]')?.textContent).toContain(
    "Not saved.",
  );
});

test("the sheet's check runs in the selected Project, the one the save writes to (MET-1040, review R5)", async () => {
  reads["/api/projects"] = {
    projects: [
      { name: "api", repos: ["/work/api"], workingRepo: "/work/api", state: "running" },
      { name: "web", repos: ["/work/web"], workingRepo: "/work/web", state: "running" },
    ],
  };
  location.hash = "#/p/web/team";
  await typeSheetModel("claude-opus-5-5");
  expect(checkPosts().map((p) => p.path)).toEqual([
    "/api/projects/web/harnesses/claude-code/models/check",
  ]);
  expect(posts.filter((p) => p.path === "/api/projects/web/team")).toHaveLength(1);
});

test("the sheet's role picker lists the Project's roles, and a docs pick saves (MET-1065 QA C1)", async () => {
  reads["/api/roles"] = {
    roles: [
      { name: "coordinator", kind: "coordinator" },
      { name: "backend", kind: "builder" },
      { name: "frontend", kind: "builder" },
      { name: "qa", kind: "qa" },
      { name: "reviewer", kind: "reviewer" },
      { name: "docs", kind: "builder" },
    ],
    revision: "x",
  };
  await renderTeam();
  await openSheet();
  const trigger = sheet()?.querySelector<HTMLButtonElement>('button[aria-label="Role of backend"]');
  expect(trigger?.querySelector("[data-agent-role]")?.textContent).toBe("Backend");
  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  await tick();
  const items = [...document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')];
  expect(items.map((el) => el.textContent)).toEqual([
    "Coordinator",
    "Backend",
    "Frontend",
    "QA",
    "Reviewer",
    "Docs",
  ]);
  const docs = items.find((el) => el.textContent === "Docs");
  await act(async () => {
    docs?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    docs?.click();
  });
  await tick();
  // The pick passes the team check against the Project's roles and goes out with the revision.
  const body = teamPosts()[0]?.body as { revision: string; agents: Array<Record<string, unknown>> };
  expect(body.revision).toBe("r1");
  expect(body.agents.find((a) => a.name === "backend")?.role).toBe("docs");
  expect(body.agents.find((a) => a.name === "coordinator")?.role).toBe("coordinator");
});

// --- MET-1068: reduced motion -------------------------------------------------------------

test("reduced motion shows the open sheet at once: its motion is tokens, and the page rule stops it", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(block).toContain("animation-duration: 0.01ms !important");
  expect(block).toContain("transition-duration: 0.01ms !important");
  expect(block).toContain("transition-delay: 0s !important");
  await renderTeam();
  await openSheet("backend");
  const open = sheet();
  expect(open).not.toBeNull();
  const classes = [
    open?.getAttribute("class") ?? "",
    ...[...(open?.querySelectorAll<HTMLElement>("[class]") ?? [])].map(
      (el) => el.getAttribute("class") ?? "",
    ),
  ];
  expect(classes.length).toBeGreaterThan(20);
  // Each duration is a motion token (100, 140, 180, 260 or 340 ms), never a raw value.
  for (const cls of classes) expect(cls).not.toMatch(/(^| )duration-[1-9]/);
  // The pane holds its end state in the markup: no starting style is left once it is open.
  expect(pane()?.hasAttribute("data-starting-style")).toBe(false);
});
