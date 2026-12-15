// The named-thread DOM tests (MET-1029): the Coordinator view's thread list order, New
// thread, switching with the URL hash, rename in place, archive and unarchive, the read-only
// archived thread, the folded menu at phone width, and the list's loading and error states.
// The daemon is stubbed like coordinator-thread.dom.test.tsx: fixed JSON for the reads, a
// stream the tests push frames into, and the bodies of the writes captured.
import type { CoordinatorItem, CoordinatorThread } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ViewCommand } from "../lib/commands.ts";
import { requestQuestionFocus } from "../lib/coordinator.ts";
import type { ShellContext } from "../lib/route.ts";
import { Coordinator } from "../views/Coordinator.tsx";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// Main is the route's first row (docs/API.md); the type carries no main flag.
const MAIN: CoordinatorThread = {
  id: "main-id",
  name: "Main",
  createdAt: ago(600),
  lastActivityAt: ago(1),
  archivedAt: null,
};
const RELEASE: CoordinatorThread = {
  id: "t-release",
  name: "Release notes",
  createdAt: ago(300),
  lastActivityAt: ago(30),
  archivedAt: null,
};
const FLAKY: CoordinatorThread = {
  id: "t-flaky",
  name: "Flaky QA browser",
  createdAt: ago(200),
  lastActivityAt: ago(5),
  archivedAt: null,
  summary: "The port was taken, so QA moved to a free one.",
};
const OLD: CoordinatorThread = {
  id: "t-old",
  name: "Old migration",
  createdAt: ago(900),
  lastActivityAt: ago(800),
  archivedAt: ago(700),
};

const item = (seq: number, text: string, threadId?: string): CoordinatorItem =>
  ({
    v: 1,
    seq,
    id: `i${seq}`,
    at: ago(seq),
    turnId: `turn-${seq}`,
    type: "assistant",
    text,
    ...(threadId === undefined ? {} : { threadId }),
  }) as CoordinatorItem;

/** Each thread's items, by the `threadId` query param ("" is Main). */
const MESSAGES: Record<string, CoordinatorItem[]> = {
  "": [item(1, "Main thread reply.")],
  "t-release": [item(2, "Release notes reply.", "t-release")],
  "t-flaky": [item(3, "Flaky thread reply.", "t-flaky")],
  "t-old": [item(4, "Old migration reply.", "t-old")],
};

let threads: CoordinatorThread[] = [];
let threadsRead: { status: number; body: unknown } | "hold" | "hold-stale" | undefined;
/** Set to hold POST /api/coordinator/threads until it is called. */
let createHold: Promise<void> | undefined;
/** The next this many list reads wait, each with the list as it was when it started. */
let holdReads = 0;
/** The release of each held read, in the order the reads started. */
let held: Array<() => void> = [];
/** How many times the event stream was opened. */
let connects = 0;
let releaseThreads: (() => void) | undefined;
let posts: Array<{ url: string; body: Record<string, unknown> }> = [];
let postAnswers: Record<string, { status: number; body: unknown }> = {};
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const pushFrame = (type: string, data: unknown): void => {
  stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
};

const READS: Record<string, unknown> = {
  "/api/agents": {
    agents: [{ name: "coordinator", role: "coordinator", harness: "claude-code", runs: [] }],
    lastPollAt: null,
    maxConcurrent: 2,
  },
  "/api/harnesses": { harnesses: [] },
  "/api/coordinator/state": { state: "idle", openCount: 0 },
  "/api/team": {
    agents: [{ name: "coordinator", role: "coordinator", harness: "claude-code", model: "" }],
  },
};

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(raw, "http://localhost");
  if (url.pathname === "/api/events") {
    connects += 1;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    posts.push({ url: url.pathname, body });
    const set = postAnswers[url.pathname];
    if (set !== undefined) return json(set.body, set.status);
    if (url.pathname === "/api/coordinator/threads") {
      if (createHold !== undefined) await createHold;
      const made: CoordinatorThread = {
        id: "t-new",
        name: typeof body.name === "string" ? body.name : "Thread 4",
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        archivedAt: null,
      };
      threads = [...threads, made];
      return json(made, 201);
    }
    const action = /^\/api\/coordinator\/threads\/([^/]+)\/(rename|archive|unarchive)$/.exec(
      url.pathname,
    );
    if (action !== null) {
      const id = decodeURIComponent(action[1] ?? "");
      const at = threads.findIndex((t) => t.id === id);
      const was = threads[at];
      if (was === undefined) {
        return json({ error: "thread_not_found", message: "no thread" }, 404);
      }
      let next: CoordinatorThread = was;
      if (action[2] === "rename") next = { ...was, name: String(body.name) };
      if (action[2] === "archive") next = { ...was, archivedAt: new Date().toISOString() };
      if (action[2] === "unarchive") next = { ...was, archivedAt: null };
      threads = threads.map((t) => (t.id === id ? next : t));
      return json(next);
    }
    return json({ messageId: "m1", turnId: "t9", seq: 99 }, 202);
  }
  if (url.pathname === "/api/coordinator/threads") {
    if (holdReads > 0) {
      holdReads -= 1;
      const then = threads;
      await new Promise<void>((resolve) => {
        held.push(resolve);
      });
      return json({ threads: then });
    }
    if (threadsRead === "hold-stale") {
      // The list as it was when the read started, answered late.
      const then = threads;
      await new Promise<void>((resolve) => {
        releaseThreads = resolve;
      });
      return json({ threads: then });
    }
    if (threadsRead === "hold") {
      await new Promise<void>((resolve) => {
        releaseThreads = resolve;
      });
    } else if (threadsRead !== undefined) {
      return json(threadsRead.body, threadsRead.status);
    }
    return json({ threads });
  }
  if (url.pathname === "/api/coordinator/messages") {
    const id = url.searchParams.get("threadId") ?? "";
    return json({ threadId: id || "main-id", version: 1, items: MESSAGES[id] ?? [] });
  }
  return json(READS[url.pathname] ?? {});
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
let commands: readonly ViewCommand[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  threads = [MAIN, RELEASE, FLAKY, OLD];
  threadsRead = undefined;
  releaseThreads = undefined;
  posts = [];
  postAnswers = {};
  createHold = undefined;
  holdReads = 0;
  held = [];
  commands = [];
  history.replaceState(null, "", "#/coordinator");
  // Drafts persist in localStorage (MET-1055): each test starts with none.
  localStorage.clear();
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

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

async function renderView(extra: Partial<ShellContext> = {}): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const shell = {
    setViewCommands: (next: readonly ViewCommand[]) => {
      commands = next;
    },
    ...extra,
  } as unknown as ShellContext;
  await act(async () => {
    root?.render(<Coordinator {...shell} />);
  });
  await flush();
  await flush();
}

const rail = () => {
  const nav = document.querySelector<HTMLElement>('[data-slot="thread-list"]');
  if (nav === null) throw new Error("the thread list is missing");
  return nav;
};

const rowNames = () =>
  // A folded group's rows stay mounted but inert: the list shows only the open ones.
  [...rail().querySelectorAll<HTMLElement>("[data-thread-row]")]
    .filter((row) => row.closest("[inert]") === null)
    .map((row) => row.querySelector("[data-thread-name]")?.textContent);

const rowFor = (id: string) => {
  const row = rail().querySelector<HTMLElement>(`[data-thread-row="${id}"]`);
  if (row === null) throw new Error(`no row for ${id}`);
  // The row's button carries the selection and the click; a renaming row has none.
  return row.querySelector<HTMLElement>("[data-thread-item]") ?? row;
};

const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("nothing to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
};

const key = async (
  k: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.body,
) => {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }),
    );
  });
  await flush();
};

const typeInto = (input: HTMLInputElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const threadText = () =>
  document.querySelector('[data-slot="coordinator-thread"]')?.textContent ?? "";

test("the list pins Main on top, sorts topic threads by last activity and folds Archived", async () => {
  await renderView();
  // Main first, then the topic threads newest activity first. Archived stays folded.
  expect(rowNames()).toEqual(["Main", "Flaky QA browser", "Release notes"]);
  const archived = rail().querySelector<HTMLButtonElement>("[data-archived-toggle]");
  expect(archived?.getAttribute("aria-expanded")).toBe("false");
  expect(archived?.textContent).toContain("Archived");
  expect(archived?.textContent).toContain("1");
  await click(archived);
  expect(archived?.getAttribute("aria-expanded")).toBe("true");
  expect(rowNames()).toEqual(["Main", "Flaky QA browser", "Release notes", "Old migration"]);
  // Main is the selected thread with no hash param.
  expect(rowFor("main-id").getAttribute("aria-current")).toBe("page");
  expect(threadText()).toContain("Main thread reply.");
  // New activity in a thread moves it up, in place.
  await act(async () => {
    pushFrame("coordinator.threads", {
      threads: [MAIN, { ...RELEASE, lastActivityAt: new Date().toISOString() }, FLAKY, OLD],
    });
  });
  await flush();
  expect(rowNames().slice(0, 3)).toEqual(["Main", "Release notes", "Flaky QA browser"]);
});

test("switching puts the thread in the hash, reads its items and a reload keeps it", async () => {
  await renderView();
  await click(rowFor("t-release"));
  expect(location.hash).toBe("#/coordinator?thread=t-release");
  expect(rowFor("t-release").getAttribute("aria-current")).toBe("page");
  expect(threadText()).toContain("Release notes reply.");
  expect(threadText()).not.toContain("Main thread reply.");

  // A coordinator event of another thread stays out; one of this thread lands.
  await act(async () => {
    pushFrame("coordinator.message", item(20, "Main live line."));
    pushFrame("coordinator.message", item(21, "Release live line.", "t-release"));
  });
  await flush();
  expect(threadText()).toContain("Release live line.");
  expect(threadText()).not.toContain("Main live line.");

  // A send names the thread; Main's would not.
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  if (area === null) throw new Error("no composer");
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(area, "Draft the notes");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await key("Enter", {}, area);
  const sent = posts.find((p) => p.url === "/api/coordinator/messages");
  expect(sent?.body.threadId).toBe("t-release");

  // A reload: a fresh mount reads the hash and opens the same thread.
  act(() => root?.unmount());
  container?.remove();
  await renderView();
  expect(rowFor("t-release").getAttribute("aria-current")).toBe("page");
  expect(threadText()).toContain("Release notes reply.");

  // Main clears the param again.
  await click(rowFor("main-id"));
  expect(location.hash).toBe("#/coordinator");
  expect(threadText()).toContain("Main thread reply.");
});

test("New thread creates one, selects it and lists it; Shift N does the same", async () => {
  await renderView();
  await click(rail().querySelector("[data-thread-new]"));
  expect(posts.find((p) => p.url === "/api/coordinator/threads")?.body).toEqual({});
  expect(location.hash).toBe("#/coordinator?thread=t-new");
  expect(rowFor("t-new").getAttribute("aria-current")).toBe("page");
  expect(rowNames()).toContain("Thread 4");

  // The palette has each thread command with its key.
  const titles = commands.map((c) => `${c.title}|${c.shortcut ?? ""}`);
  expect(titles).toContain("New thread|Shift N");
  expect(titles).toContain("Switch thread|Shift S");
  expect(titles.some((t) => t.startsWith("Rename thread") && t.endsWith("|Shift R"))).toBe(true);
  expect(titles.some((t) => t.startsWith("Archive thread") && t.endsWith("|Shift A"))).toBe(true);

  posts = [];
  await key("N", { shiftKey: true });
  expect(posts.filter((p) => p.url === "/api/coordinator/threads")).toHaveLength(1);
});

test("rename edits the name in place, checks 1 to 80 characters, and Main cannot be renamed", async () => {
  await renderView();
  // On Main the command is off and the key does nothing.
  expect(commands.find((c) => c.id === "thread-rename")?.disabled).toBe(true);
  await key("R", { shiftKey: true });
  expect(rail().querySelector("input[data-thread-rename]")).toBeNull();

  await click(rowFor("t-flaky"));
  await key("R", { shiftKey: true });
  const input = rail().querySelector<HTMLInputElement>("input[data-thread-rename]");
  if (input === null) throw new Error("no rename field");
  expect(input.value).toBe("Flaky QA browser");
  expect(document.activeElement).toBe(input);

  // Blank is refused in place, with the reason.
  await act(async () => typeInto(input, "   "));
  await key("Enter", {}, input);
  expect(posts.some((p) => p.url.endsWith("/rename"))).toBe(false);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(rail().textContent).toContain("at least one character");

  // Over 80 characters is refused too.
  await act(async () => typeInto(input, "x".repeat(81)));
  await key("Enter", {}, input);
  expect(posts.some((p) => p.url.endsWith("/rename"))).toBe(false);
  expect(rail().textContent).toContain("at most 80 characters");

  // A good name saves trimmed and the row shows it.
  await act(async () => typeInto(input, "  QA browser flake  "));
  await key("Enter", {}, input);
  expect(posts.find((p) => p.url === "/api/coordinator/threads/t-flaky/rename")?.body).toEqual({
    name: "QA browser flake",
  });
  expect(rail().querySelector("input[data-thread-rename]")).toBeNull();
  expect(rowFor("t-flaky").textContent).toContain("QA browser flake");
  // The focus goes back to the row, so the keyboard keeps its place.
  await flush();
  expect(document.activeElement).toBe(rowFor("t-flaky"));

  // Esc leaves the name as it was.
  await key("R", { shiftKey: true });
  const again = rail().querySelector<HTMLInputElement>("input[data-thread-rename]");
  if (again === null) throw new Error("no rename field");
  await act(async () => typeInto(again, "Something else"));
  await key("Escape", {}, again);
  expect(rail().querySelector("input[data-thread-rename]")).toBeNull();
  expect(rowFor("t-flaky").textContent).toContain("QA browser flake");
  await flush();
  expect(document.activeElement).toBe(rowFor("t-flaky"));
});

test("archive moves a thread to Archived, read-only with Unarchive; Main cannot be archived", async () => {
  await renderView();
  expect(commands.find((c) => c.id === "thread-archive")?.disabled).toBe(true);

  await click(rowFor("t-release"));
  await key("A", { shiftKey: true });
  expect(posts.some((p) => p.url === "/api/coordinator/threads/t-release/archive")).toBe(true);
  // The thread stays selected and readable, now under the open Archived group.
  const toggle = rail().querySelector<HTMLButtonElement>("[data-archived-toggle]");
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  await click(toggle);
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(rowNames()).not.toContain("Release notes");
  expect(
    rowFor("t-release").closest("[data-thread-group]")?.getAttribute("data-thread-group"),
  ).toBe("archived");
  expect(threadText()).toContain("Release notes reply.");
  // Its composer is off, with the reason and Unarchive.
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  expect(area?.disabled).toBe(true);
  const banner = document.querySelector('[data-slot="thread-archived"]');
  expect(banner?.textContent).toContain("archived");
  await click(banner?.querySelector("button"));
  expect(posts.some((p) => p.url === "/api/coordinator/threads/t-release/unarchive")).toBe(true);
  expect(
    document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]')?.disabled,
  ).toBe(false);
  expect(
    rowFor("t-release").closest("[data-thread-group]")?.getAttribute("data-thread-group"),
  ).toBe("active");
});

test("a 409 busy archive names the thread whose turn runs", async () => {
  postAnswers["/api/coordinator/threads/t-flaky/archive"] = {
    status: 409,
    body: {
      error: "busy",
      message: "a turn runs",
      fields: { threadId: "t-flaky" },
    },
  };
  await renderView();
  await click(rowFor("t-flaky"));
  await key("A", { shiftKey: true });
  expect(rail().querySelector('[role="alert"]')?.textContent).toContain(
    "A turn is running in Flaky QA browser",
  );
  expect(rowFor("t-flaky").closest("[data-thread-group]")?.getAttribute("data-thread-group")).toBe(
    "active",
  );
});

test("the list has loading, empty and error states, and Main still chats", async () => {
  threadsRead = "hold";
  await renderView();
  expect(rail().querySelector('[data-slot="thread-list-skeleton"]')).not.toBeNull();
  expect(rail().getAttribute("aria-busy")).toBe("true");
  await act(async () => {
    threads = [MAIN];
    releaseThreads?.();
  });
  await flush();
  expect(rail().querySelector('[data-slot="thread-list-skeleton"]')).toBeNull();
  expect(rail().textContent).toContain("No topic threads");

  act(() => root?.unmount());
  container?.remove();
  threadsRead = { status: 500, body: { error: "internal", message: "store unreadable" } };
  await renderView();
  const alert = rail().querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Could not load the threads");
  // Main still reads and sends while the list is down.
  expect(threadText()).toContain("Main thread reply.");
  threadsRead = undefined;
  threads = [MAIN, RELEASE, FLAKY, OLD];
  await click(alert?.querySelector("button"));
  expect(rowNames()).toEqual(["Main", "Flaky QA browser", "Release notes"]);
});

const narrow = () =>
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));

test("at phone width the list opens as a sheet from a one-line chat header", async () => {
  narrow();
  await renderView();
  expect(document.querySelector('[data-slot="thread-list"]')).toBeNull();
  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-slot="coordinator-head"] [data-slot="thread-menu"]',
  );
  expect(trigger?.textContent).toContain("Main");
  expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");
  await click(trigger);
  const sheet = document.querySelector<HTMLElement>('[data-slot="thread-sheet"]');
  expect(sheet).not.toBeNull();
  // The sheet holds the same rows as the wide list, with their summary and state.
  expect(rowNames()).toEqual(["Main", "Flaky QA browser", "Release notes"]);
  expect(rowFor("t-flaky").textContent).toContain("The port was taken");
  expect(sheet?.querySelector("[data-archived-toggle]")?.textContent).toContain("Archived");
  // Rename and Archive sit at its foot, and both are off on Main.
  const actions = [
    ...(sheet?.querySelectorAll<HTMLButtonElement>('[data-slot="thread-sheet-actions"] button') ??
      []),
  ];
  expect(actions.map((b) => b.disabled)).toEqual([true, true]);
  await click(rowFor("t-release"));
  expect(location.hash).toBe("#/coordinator?thread=t-release");
  expect(threadText()).toContain("Release notes reply.");
  expect(document.querySelector('[data-slot="thread-sheet"]')).toBeNull();
});

test("each row shows its summary line, its state word and its last activity time", async () => {
  await renderView({
    coordinator: { state: "waiting", openCount: 1 },
  } as Partial<ShellContext>);
  const flaky = rowFor("t-flaky");
  expect(flaky.querySelector("[data-thread-summary]")?.textContent).toBe(
    "Idle·The port was taken, so QA moved to a free one.",
  );
  expect(flaky.querySelector("[data-thread-time]")?.textContent).toBe("5m ago");
  // A thread with no summary yet says so, not a blank line.
  expect(rowFor("t-release").querySelector("[data-thread-summary]")?.textContent).toContain(
    "No summary yet",
  );
  // Main holds an open question: a cue lamp and the word, never colour alone.
  const main = rowFor("main-id").querySelector("[data-thread-state]");
  expect(main?.getAttribute("data-thread-state")).toBe("waiting");
  expect(main?.textContent).toBe("Waiting on you");
});

test("Shift L and the fold button fold the list to a slim rail, and the choice persists", async () => {
  await renderView();
  await click(document.querySelector("[data-thread-fold]"));
  expect(document.querySelector('[data-slot="thread-list"]')).toBeNull();
  expect(document.querySelector('[data-slot="thread-rail"]')).not.toBeNull();
  expect(localStorage.getItem("harnessd.coordinator.threadsFolded")).toBe("1");
  // Folded, Switch uses the header trigger and its sheet.
  expect(
    document.querySelector('[data-slot="coordinator-head"] [data-slot="thread-menu"]'),
  ).not.toBeNull();
  expect(commands.some((c) => c.id === "thread-fold")).toBe(true);
  await key("L", { shiftKey: true });
  expect(document.querySelector('[data-slot="thread-rail"]')).toBeNull();
  expect(rowNames()).toEqual(["Main", "Flaky QA browser", "Release notes"]);
  expect(localStorage.getItem("harnessd.coordinator.threadsFolded")).toBe("0");
  await key("L", { shiftKey: true });
  // A remount (a reload or a view switch) keeps the fold.
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  await renderView();
  expect(document.querySelector('[data-slot="thread-rail"]')).not.toBeNull();
  await click(document.querySelector("[data-thread-unfold]"));
  expect(document.querySelector('[data-slot="thread-list"]')).not.toBeNull();
});

// --- review fixes (PR 238) ------------------------------------------------------------

/** Polls with real time until `check` holds; the stream's reconnect waits up to 1 s. */
const waitUntil = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  await flush();
};

const composer = () =>
  document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');

const typeArea = async (area: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

test("R1: a reconnect reads the list again, so a thread archived meanwhile turns read-only", async () => {
  await renderView();
  await click(rowFor("t-release"));
  expect(composer()?.disabled).toBe(false);
  // Another tab archives the thread while this stream is down: no event reaches this tab.
  threads = threads.map((t) => (t.id === "t-release" ? { ...t, archivedAt: ago(0) } : t));
  const before = connects;
  await act(async () => {
    stream?.close();
  });
  await waitUntil(() => connects > before && composer()?.disabled === true);
  expect(document.querySelector('[data-slot="thread-archived"]')).not.toBeNull();
});

test("R2: a slow read that ends after a newer stream update is dropped", async () => {
  history.replaceState(null, "", "#/coordinator?thread=t-release");
  // The read starts on the old list, without Release notes.
  threads = [MAIN, FLAKY];
  threadsRead = "hold-stale";
  await renderView();
  // The stream brings the newer list, with Release notes.
  await act(async () => {
    pushFrame("coordinator.threads", { threads: [MAIN, RELEASE, FLAKY] });
  });
  await flush();
  expect(rowFor("t-release").getAttribute("aria-current")).toBe("page");
  // The old read lands late: it changes nothing, and the selection stays.
  await act(async () => {
    releaseThreads?.();
  });
  await flush();
  expect(rowNames()).toEqual(["Main", "Flaky QA browser", "Release notes"]);
  expect(location.hash).toBe("#/coordinator?thread=t-release");
  expect(threadText()).toContain("Release notes reply.");
});

test("R3: a create that answers after the owner left the view leaves the hash alone", async () => {
  let release: () => void = () => undefined;
  createHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await renderView();
  await click(rail().querySelector("[data-thread-new]"));
  // The owner goes to the Board before the create answers.
  history.replaceState(null, "", "#/board");
  act(() => root?.unmount());
  root = undefined;
  await act(async () => {
    release();
  });
  await flush();
  expect(location.hash).toBe("#/board");
});

test("R4: a thread's unsent draft survives a switch away and back", async () => {
  await renderView();
  await click(rowFor("t-release"));
  const area = composer();
  if (area === null) throw new Error("no composer");
  await typeArea(area, "Half a thought");
  await click(rowFor("main-id"));
  expect(composer()?.value).toBe("");
  await click(rowFor("t-release"));
  expect(composer()?.value).toBe("Half a thought");
});

// --- persisted drafts (MET-1055) ---------------------------------------------------------

/** Unmounts the view, as a view switch or a reload does, and mounts it again. */
async function remount(): Promise<void> {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  await renderView();
}

/** The stored drafts, by key: only the draft store writes this prefix. */
const storedDrafts = () =>
  Object.fromEntries(
    Object.keys(localStorage)
      .filter((k) => k.startsWith("harnessd.coordinator.draft:"))
      .map((k) => [k, localStorage.getItem(k)]),
  );

test("a draft survives a thread switch, a view switch and a reload, per thread and Main", async () => {
  await renderView();
  await typeArea(composer() as HTMLTextAreaElement, "Main's half thought");
  await click(rowFor("t-release"));
  expect(composer()?.value).toBe("");
  await typeArea(composer() as HTMLTextAreaElement, "Release half thought");
  // Thread switch: each thread shows its own draft.
  await click(rowFor("main-id"));
  expect(composer()?.value).toBe("Main's half thought");

  // A view switch or a reload unmounts the view: the drafts come back from localStorage.
  await remount();
  expect(composer()?.value).toBe("Main's half thought");
  history.replaceState(null, "", "#/coordinator?thread=t-release");
  await remount();
  expect(composer()?.value).toBe("Release half thought");
  // One key per thread, with Main's own id.
  expect(Object.keys(storedDrafts()).sort()).toEqual([
    "harnessd.coordinator.draft::main",
    "harnessd.coordinator.draft::t-release",
  ]);
});

test("a durable send (the 202) clears the stored draft", async () => {
  await renderView();
  await click(rowFor("t-release"));
  const area = composer() as HTMLTextAreaElement;
  await typeArea(area, "Draft the notes");
  expect(storedDrafts()).toEqual({ "harnessd.coordinator.draft::t-release": "Draft the notes" });
  await key("Enter", {}, area);
  await flush();
  expect(posts.some((p) => p.url === "/api/coordinator/messages")).toBe(true);
  expect(storedDrafts()).toEqual({});
  await remount();
  expect(composer()?.value).toBe("");
});

test("a failed send keeps the stored draft, so a reload brings it back", async () => {
  postAnswers["/api/coordinator/messages"] = {
    status: 500,
    body: { error: "internal", message: "The daemon failed." },
  };
  await renderView();
  await click(rowFor("t-release"));
  const area = composer() as HTMLTextAreaElement;
  await typeArea(area, "Draft the notes");
  await key("Enter", {}, area);
  await flush();
  expect(document.querySelector('[data-slot="coordinator-retry"]')).not.toBeNull();
  expect(storedDrafts()).toEqual({ "harnessd.coordinator.draft::t-release": "Draft the notes" });
  await remount();
  expect(composer()?.value).toBe("Draft the notes");
});

test("a full localStorage never breaks typing or sending", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  try {
    await renderView();
    const area = composer() as HTMLTextAreaElement;
    await typeArea(area, "Still typed");
    expect(composer()?.value).toBe("Still typed");
    await key("Enter", {}, area);
    expect(posts.some((p) => p.url === "/api/coordinator/messages")).toBe(true);
  } finally {
    setItem.mockRestore();
  }
});

test("R5: the Waiting on you link from a topic thread focuses the question in Main", async () => {
  MESSAGES[""] = [
    item(1, "Main thread reply."),
    {
      v: 1,
      seq: 5,
      id: "q1",
      at: ago(5),
      type: "question",
      issueKey: "MET-12",
      issueId: "issue-12",
      trigger: "money",
      question: "Spend on the paid API?",
      options: ["Buy the plan", "Stay free"],
      recommendation: "Buy the plan",
      source: "grill",
      movedIssueIds: ["issue-12"],
    } as unknown as CoordinatorItem,
  ];
  try {
    history.replaceState(null, "", "#/coordinator?thread=t-release");
    await renderView();
    expect(threadText()).toContain("Release notes reply.");
    // The link asks first, then its href opens Main.
    await act(async () => {
      requestQuestionFocus("q1");
    });
    await act(async () => {
      history.replaceState(null, "", "#/coordinator");
      dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await flush();
    await flush();
    const card = document.querySelector('[data-question-card="q1"]');
    expect(card).not.toBeNull();
    expect(document.activeElement).toBe(card);
  } finally {
    MESSAGES[""] = [item(1, "Main thread reply.")];
  }
});

test("R6: Esc in the rename field cancels the rename and does not stop a running turn", async () => {
  await renderView();
  await click(rowFor("t-flaky"));
  await act(async () => {
    pushFrame("coordinator.turn", {
      v: 1,
      seq: 30,
      id: "i30",
      at: ago(0),
      type: "turn",
      turnId: "run-1",
      state: "started",
      threadId: "t-flaky",
    });
  });
  await flush();
  // The turn runs: Stop shows, and Esc anywhere else would stop it.
  expect(document.querySelector('[aria-label="Stop the coordinator\'s turn"]')).not.toBeNull();
  await key("R", { shiftKey: true });
  const input = rail().querySelector<HTMLInputElement>("input[data-thread-rename]");
  if (input === null) throw new Error("no rename field");
  posts = [];
  await key("Escape", {}, input);
  expect(rail().querySelector("input[data-thread-rename]")).toBeNull();
  expect(posts.some((p) => p.url === "/api/coordinator/stop")).toBe(false);
});

test("R7: End skips the rows of the closed Archived group; Shift S opens it for an archived selection", async () => {
  await renderView();
  await act(async () => {
    rowFor("main-id").focus();
  });
  await key("End", {}, rowFor("main-id"));
  expect(document.activeElement).toBe(rowFor("t-release"));

  // An archived thread is selected, and the owner closes the Archived group.
  await click(rail().querySelector("[data-archived-toggle]"));
  await click(rowFor("t-old"));
  await click(rail().querySelector("[data-archived-toggle]"));
  expect(rowFor("t-old").closest("[inert]")).not.toBeNull();
  await act(async () => {
    composer()?.blur();
    document.body.focus();
  });
  await key("S", { shiftKey: true });
  await flush();
  expect(rail().querySelector("[data-archived-toggle]")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(document.activeElement).toBe(rowFor("t-old"));
});

test("R8: an archive from another tab leaves the focus on an unrelated control", async () => {
  await renderView();
  await click(rowFor("t-release"));
  const newButton = rail().querySelector<HTMLButtonElement>("[data-thread-new]");
  await act(async () => {
    newButton?.focus();
  });
  await act(async () => {
    pushFrame("coordinator.threads", {
      threads: [MAIN, { ...RELEASE, archivedAt: ago(0) }, FLAKY, OLD],
    });
  });
  await flush();
  expect(composer()?.disabled).toBe(true);
  expect(document.activeElement).toBe(newButton);
});

test("R9: a failed send's Retry is off on an archived thread and posts nothing", async () => {
  postAnswers["/api/coordinator/messages"] = {
    status: 409,
    body: { error: "busy", message: "A turn runs.", fields: { threadId: "t-flaky" } },
  };
  await renderView();
  await click(rowFor("t-release"));
  const area = composer();
  if (area === null) throw new Error("no composer");
  await typeArea(area, "Draft the notes");
  await key("Enter", {}, area);
  const retry = () => document.querySelector<HTMLButtonElement>('[data-slot="coordinator-retry"]');
  expect(retry()).not.toBeNull();
  expect(retry()?.disabled).toBe(false);

  await key("A", { shiftKey: true });
  expect(composer()?.disabled).toBe(true);
  expect(retry()?.disabled).toBe(true);
  posts = [];
  await click(retry());
  expect(posts.some((p) => p.url === "/api/coordinator/messages")).toBe(false);

  // Unarchive turns Retry back on.
  await click(document.querySelector('[data-slot="thread-archived"] button'));
  expect(retry()?.disabled).toBe(false);
});

// --- review fixes, second round (PR 238) ----------------------------------------------

test("R1b: a slow mount read that lands after the reconnect read started never wins", async () => {
  history.replaceState(null, "", "#/coordinator?thread=t-release");
  // The mount read and the reconnect read both wait.
  holdReads = 2;
  await renderView();
  // Another tab archives the thread; then the stream drops and comes back.
  threads = threads.map((t) => (t.id === "t-release" ? { ...t, archivedAt: ago(0) } : t));
  const before = connects;
  await act(async () => {
    stream?.close();
  });
  await waitUntil(() => connects > before && held.length === 2);
  // The old mount read lands first, with the list from before the archive: it is dropped.
  await act(async () => {
    held[0]?.();
  });
  await flush();
  // The reconnect read lands: the thread is archived and its composer is off.
  await act(async () => {
    held[1]?.();
  });
  await flush();
  expect(composer()?.disabled).toBe(true);
  expect(document.querySelector('[data-slot="thread-archived"]')).not.toBeNull();
});

test("R2b: a create that answers after a Project switch in the address leaves it alone", async () => {
  let release: () => void = () => undefined;
  createHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await renderView();
  await click(rail().querySelector("[data-thread-new]"));
  // The address names another Project; the app has not yet followed, the view is mounted.
  history.replaceState(null, "", "#/p/web/coordinator");
  await act(async () => {
    release();
  });
  await flush();
  expect(location.hash).toBe("#/p/web/coordinator");
});

test("R4: a create that lands before the first list read still ends with the full list", async () => {
  // The first read waits; the stream sends no list.
  holdReads = 1;
  await renderView();
  expect(rail().querySelector('[data-slot="thread-list-skeleton"]')).not.toBeNull();
  await click(rail().querySelector("[data-thread-new]"));
  await flush();
  // The old first read lands late: it is dropped, and the read after the write holds.
  await act(async () => {
    held[0]?.();
  });
  await flush();
  expect(rail().querySelector('[data-slot="thread-list-skeleton"]')).toBeNull();
  expect(rowNames()).toEqual(["Main", "Thread 4", "Flaky QA browser", "Release notes"]);
  expect(location.hash).toBe("#/coordinator?thread=t-new");
  expect(rowFor("t-new").getAttribute("aria-current")).toBe("page");
});
