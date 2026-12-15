// The coordinator chat's DOM tests (MET-313): the composer's key rule, the thread's
// rendering (markdown, tool cards, compaction, pending), the issue and PR links, and the
// Stop and Retry paths. The daemon is stubbed like App.dom.test.tsx: fixed JSON for the
// reads, a stream the tests push frames into, and bodies captured for the writes.
import type { CoordinatorAnswerItem, CoordinatorItem } from "@harnessd/shared";
import { act, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { selectProject } from "../lib/projects.ts";
import { CoordinatorComposer, coordinatorHarnessOptions } from "./coordinator-composer.tsx";
import { CoordinatorThread, OPEN_ISSUE_EVENT } from "./coordinator-thread.tsx";

/** Counts each full row build (MET-1025 review R1); the build itself runs unchanged. */
const rowBuilds = vi.hoisted(() => ({ count: 0 }));
vi.mock("../lib/chatCards.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/chatCards.ts")>();
  return {
    ...real,
    chatRows: (...args: Parameters<typeof real.chatRows>) => {
      rowBuilds.count += 1;
      return real.chatRows(...args);
    },
  };
});

const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const item = (over: Partial<CoordinatorItem> & { seq: number; type: CoordinatorItem["type"] }) =>
  ({
    v: 1,
    id: `i${over.seq}`,
    at: at(over.seq),
    turnId: "t1",
    ...over,
  }) as CoordinatorItem;

const THREAD: CoordinatorItem[] = [
  item({ seq: 1, type: "user", text: "What is MET-46 waiting on?" }),
  item({
    seq: 2,
    type: "tool",
    callId: "call-1",
    tool: "Bash",
    args: { command: "harnessd ctl issue show MET-46" },
    status: "running",
  }),
  item({
    seq: 3,
    type: "tool",
    callId: "call-1",
    tool: "Bash",
    args: { command: "harnessd ctl issue show MET-46" },
    status: "done",
    result: "MET-46 sits in Ready. PR: https://github.com/demo/harnessd/pull/46",
  }),
  item({
    seq: 4,
    type: "assistant",
    text: "**MET-46** sits in Ready with no blockers.",
  }),
  item({ seq: 5, type: "turn", state: "ended" }),
  item({
    seq: 6,
    type: "compaction",
    summary: "Earlier: the owner asked about [MET-46](https://linear.app/demo/issue/MET-46).",
  }),
  item({
    seq: 7,
    type: "tool",
    turnId: "t2",
    callId: "call-1",
    tool: "Bash",
    args: { command: "harnessd ctl issue move MET-46 --state 'In Progress'" },
    status: "running",
  }),
  item({
    seq: 8,
    type: "tool",
    turnId: "t2",
    callId: "call-1",
    tool: "Bash",
    args: { command: "harnessd ctl issue move MET-46 --state 'In Progress'" },
    status: "done",
    result: "Moved MET-46 to In Progress.",
  }),
];

const READS: Record<string, unknown> = {
  "/api/agents": {
    agents: [{ name: "coordinator", role: "coordinator", harness: "claude-code", runs: [] }],
    lastPollAt: null,
    maxConcurrent: 2,
  },
  "/api/board": { fetchedAt: null, issues: [] },
  "/api/harnesses": {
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
          interrupt: true,
          readOnly: true,
          streamingDeltas: true,
          models: { kind: "claude-help", argv: ["--help"] },
          effort: ["low", "medium", "high", "xhigh", "max"],
        },
      },
      {
        id: "codex",
        name: "Codex",
        required: true,
        bin: null,
        checks: [],
        commands: { install: "", update: "", signin: "" },
        job: null,
        capabilities: {
          resume: true,
          interrupt: true,
          readOnly: false,
          streamingDeltas: false,
          models: { kind: "codex-app-server", argv: ["app-server"] },
          effort: ["minimal", "low", "medium", "high"],
        },
      },
    ],
  },
  "/api/logs": { lines: [] },
  "/api/loop": { state: "running", blocking: [], repo: "harnessd" },
  "/api/pause": { paused: false },
  "/api/status": { checks: [] },
  "/api/coordinator/state": { state: "idle", openCount: 0 },
  "/api/team": {
    agents: [{ name: "coordinator", role: "coordinator", harness: "claude-code", model: "" }],
  },
  // Claude Code's live list (MET-343): the aliases and levels its help names.
  "/api/harnesses/claude-code/models": {
    models: ["fable", "opus", "sonnet"],
    effort: ["low", "medium", "high", "xhigh", "max"],
  },
};

let posts: Array<{ url: string; body: unknown }> = [];
let postAnswer: { status: number; body: unknown } | undefined;
/** When set, POST answers are held until the test releases them (review R2's race). */
let postGate: Promise<void> | undefined;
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

const pushFrame = (type: string, data: unknown): void => {
  stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
};

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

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
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body ?? "{}"));
    posts.push({ url, body });
    const answer = postAnswer ?? { status: 202, body: { messageId: "m1", turnId: "t2", seq: 99 } };
    const respond = () =>
      new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { "content-type": "application/json" },
      });
    return postGate === undefined ? Promise.resolve(respond()) : postGate.then(respond, respond);
  }
  const thread = url.includes("/api/coordinator/messages")
    ? ((READS["/api/coordinator/messages"] as
        | { threadId: string; version: number; items: CoordinatorItem[] }
        | undefined) ?? { threadId: "demo", version: 1, items: THREAD })
    : READS[url];
  if (heldRead?.path === url) await heldRead.promise;
  // A Project-scoped read answers with its own fixture, or its unscoped one (review R1).
  const read = thread ?? READS[url.replace(/^\/api\/projects\/[^/]+\//, "/api/")];
  return new Response(JSON.stringify(read ?? {}), {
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
  posts = [];
  postAnswer = undefined;
  postGate = undefined;
  heldRead = undefined;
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

async function render(ui: ReactNode): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(ui);
  });
  await act(async () => {});
}

/** Opens a thinking fold, then each of its tool rows: a closed fold mounts no details (MET-1025). */
async function openFold(card: Element | null | undefined): Promise<void> {
  await act(async () => {
    card?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
  });
  for (const row of card?.querySelectorAll('[data-slot="activity-tool"]') ?? []) {
    await act(async () => {
      row.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
    });
  }
}

/** Sets a controlled textarea's value the way a user's typing lands in React. */
const type = (area: HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(area, value);
  area.dispatchEvent(new Event("input", { bubbles: true }));
};

test("Enter sends the trimmed text, Shift+Enter adds a line, IME never sends", async () => {
  const sent: string[] = [];
  const onSend = (text: string) => sent.push(text);
  const onHarness = () => undefined;
  const pickers = {
    value: { harness: "claude-code" as const, model: "", effort: "" },
    harnesses: ["claude-code"] as const,
    ready: true,
    list: { state: "ready" as const, models: [], effort: [] },
    effort: [] as const,
    onHarness,
    onModel: () => undefined,
    onEffort: () => undefined,
  };
  await render(<CoordinatorComposer onSend={onSend} pickers={pickers} running={false} />);

  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  if (area === null) throw new Error("the composer textarea is missing");

  // Enter with text sends and clears.
  type(area, "Move MET-46  ");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  expect(sent).toEqual(["Move MET-46"]);
  expect(area.value).toBe("");
  expect(document.activeElement).toBe(area);

  // Shift+Enter adds a line and sends nothing.
  type(area, "line one");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(sent).toEqual(["Move MET-46"]);
  expect(area.value).toBe("line one");

  // IME composition: Enter picks the candidate, it never sends.
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(sent).toEqual(["Move MET-46"]);

  // Empty and whitespace-only text never send.
  type(area, "   ");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  expect(sent).toEqual(["Move MET-46"]);
});

/** The select items of the one popup whose trigger is expanded. */
const openTexts = (): string[] => {
  const t = document.querySelector('[data-slot="select-trigger"][aria-expanded="true"]');
  const popup = t?.getAttribute("aria-controls");
  const el = popup ? document.getElementById(popup) : null;
  return [...(el?.querySelectorAll('[data-slot="select-item"]') ?? [])].map(
    (item) => item.textContent ?? "",
  );
};

const mousedown = async (el: Element | null | undefined): Promise<void> => {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    (el as HTMLElement | null)?.click?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const composerTrigger = (label: string) =>
  document.querySelector<HTMLButtonElement>(
    `[data-slot="coordinator-composer"] button[aria-label="${label}"]`,
  );

test("the composer's model menu lists Claude Code's live models and the effort menu its levels", async () => {
  await render(<CoordinatorThread />);
  await flush();
  const model = composerTrigger("Model of coordinator");
  expect(model?.hasAttribute("disabled")).toBe(false);
  await act(async () => {
    model?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(openTexts()).toEqual(["Harness default", "fable", "opus", "sonnet", "Other model…"]);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const effort = composerTrigger("Effort of coordinator");
  expect(effort?.textContent).toContain("Default effort");
  await act(async () => {
    effort?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(openTexts()).toEqual(["Default effort", "low", "medium", "high", "xhigh", "max"]);

  // An effort pick saves the coordinator's row with its level through the team route.
  postAnswer = {
    status: 200,
    body: {
      agents: [
        {
          name: "coordinator",
          role: "coordinator",
          harness: "claude-code",
          model: "",
          effort: "high",
        },
      ],
      synced: [],
    },
  };
  const high = [...document.querySelectorAll('[data-slot="select-item"]')].find(
    (el) => el.textContent === "high",
  );
  await mousedown(high);
  await flush();
  const save = posts.find((p) => p.url.includes("/api/team"));
  expect(save?.body).toEqual({
    agents: [
      {
        name: "coordinator",
        role: "coordinator",
        harness: "claude-code",
        model: "",
        effort: "high",
      },
    ],
  });
  expect(composerTrigger("Effort of coordinator")?.textContent).toContain("high");
});

test("the composer's picker save stays in the Project the pick happened in (review R1)", async () => {
  selectProject("api");
  READS["/api/projects/api/team"] = {
    agents: [{ name: "coordinator", role: "coordinator", harness: "claude-code", model: "" }],
    revision: "r1",
  };
  // The other Project's roster differs, so a save that resolved it is detectable.
  READS["/api/projects/web/team"] = {
    agents: [{ name: "coordinator", role: "coordinator", harness: "codex", model: "gpt-5" }],
    revision: "w1",
  };
  try {
    await render(<CoordinatorThread />);
    await flush();
    // The save's pre-write read is held, and the selection moves while it is in flight.
    holdRead("/api/projects/api/team");
    postAnswer = { status: 200, body: { agents: [], synced: [] } };
    const effort = composerTrigger("Effort of coordinator");
    await act(async () => {
      effort?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const high = [...document.querySelectorAll('[data-slot="select-item"]')].find(
      (el) => el.textContent === "high",
    );
    await mousedown(high);
    selectProject("web");
    heldRead?.open();
    await flush();
    // The write went to the Project the pick happened in, with that Project's roster.
    const save = posts.find((p) => p.url.endsWith("/api/team"));
    expect(save?.url).toBe("/api/projects/api/team");
    expect(save?.body).toEqual({
      agents: [
        {
          name: "coordinator",
          role: "coordinator",
          harness: "claude-code",
          model: "",
          effort: "high",
        },
      ],
      revision: "r1",
    });
    expect(posts.some((p) => p.url.includes("/projects/web/"))).toBe(false);
  } finally {
    delete READS["/api/projects/api/team"];
    delete READS["/api/projects/web/team"];
    selectProject(undefined);
  }
});

test("a failed model list in the composer shows the reason and still takes a typed model", async () => {
  const live = READS["/api/harnesses/claude-code/models"];
  READS["/api/harnesses/claude-code/models"] = {
    models: [],
    effort: ["low", "medium", "high"],
    reason: "claude --help did not name the model aliases.",
  };
  try {
    await render(<CoordinatorThread />);
    await flush();
    const composer = document.querySelector('[data-slot="coordinator-composer"]');
    expect(composer?.textContent).toContain("claude --help did not name the model aliases.");
    const model = composerTrigger("Model of coordinator");
    expect(model?.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      model?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const other = [...document.querySelectorAll('[data-slot="select-item"]')].find(
      (el) => el.textContent === "Other model…",
    );
    await mousedown(other);
    const field = document.querySelector<HTMLInputElement>(
      'input[aria-label="Model of coordinator: type a model id"]',
    );
    expect(field).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        field,
        "claude-opus-5-5",
      );
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    postAnswer = { status: 200, body: { agents: [], synced: [] } };
    await act(async () => {
      field?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    const save = posts.find((p) => p.url.includes("/api/team"));
    expect(save?.body).toEqual({
      agents: [
        {
          name: "coordinator",
          role: "coordinator",
          harness: "claude-code",
          model: "claude-opus-5-5",
        },
      ],
    });
  } finally {
    READS["/api/harnesses/claude-code/models"] = live;
  }
});

test("the coordinator may run only the read-only harnesses its cards name (D-059)", () => {
  const capabilities = new Map([
    ["claude-code", { readOnly: true }],
    ["codex", { readOnly: false }],
    ["opencode", { readOnly: true }],
  ]);
  expect(coordinatorHarnessOptions(capabilities)).toEqual(["claude-code", "opencode"]);
});

test("reads and writes with the same callId in different turns stay distinct", async () => {
  await render(<CoordinatorThread />);
  await openFold(document.querySelector('[data-slot="coordinator-thinking"]'));
  const read = document.querySelector('[data-slot="coordinator-thinking"] [data-call-id="call-1"]');
  const write = document.querySelector(
    '[data-slot="coordinator-ctl-result"][data-call-id="call-1"]',
  );
  expect(read?.textContent).toContain("harnessd ctl issue show MET-46");
  expect(write?.textContent).toBe("MET-46 moved to In Progress");
  const opened = vi.fn();
  window.addEventListener(OPEN_ISSUE_EVENT, opened, { once: true });
  await act(async () => write?.querySelector("a")?.click());
  expect(opened).toHaveBeenCalledWith(expect.objectContaining({ detail: { key: "MET-46" } }));
});

test("the thread renders the exchange: markdown, tool card, compaction divider", async () => {
  await render(<CoordinatorThread />);

  // The header is the teammate: avatar, name, role chip (MET-332: .coord-head).
  const head = document.querySelector('[data-slot="coordinator-head"]');
  expect(head?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
  expect(head?.querySelector("[data-coordinator-name]")?.textContent).toBe("coordinator");
  expect(head?.querySelector('[data-slot="role-chip"]')?.textContent).toBe("Coordinator");

  // The owner's message and the coordinator's markdown reply.
  const list = document.querySelector('[data-slot="coordinator-thread-list"]');
  expect(list?.textContent).toContain("What is MET-46 waiting on?");
  expect(list?.querySelector("strong")?.textContent).toBe("MET-46");

  // The tool card is collapsed by default: the toggle reads closed.
  const card = document.querySelector('[data-slot="coordinator-thinking"]');
  expect(card?.textContent).toContain("Thought for");
  const open = card?.querySelector<HTMLButtonElement>("button[aria-expanded]");
  expect(open?.getAttribute("aria-expanded")).toBe("false");
  await openFold(card);
  const expanded = document.querySelector('[data-slot="coordinator-thinking"]');
  expect(expanded?.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(expanded?.querySelector("[data-status=done]")).not.toBeNull();
  expect(expanded?.textContent).toContain("PR: https://github.com/demo/harnessd/pull/46");
  expect(expanded?.querySelector("code")?.textContent).toBe("harnessd ctl issue show MET-46");

  // The finished exchange is no live call: no spinner.
  expect(document.querySelector('[data-slot="spinner"]')).toBeNull();
});

test("a closed tool fold and a closed summary mount no details; opening mounts them (MET-1025)", async () => {
  await render(<CoordinatorThread />);

  // The tool card: closed, no step, no call details, no link is in the DOM at all, so a
  // long result costs nothing and nothing reaches the tab order (review R3).
  const card = document.querySelector('[data-slot="coordinator-thinking"]');
  expect(card?.querySelector('[data-slot="activity-steps"]')).toBeNull();
  expect(card?.querySelector("[data-call-id]")).toBeNull();
  expect(card?.querySelector('a[target="_blank"]')).toBeNull();
  await act(async () => {
    card?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
  });
  // The fold is open: its steps mount, and each row's output stays unmounted until it opens.
  const row = card?.querySelector('[data-slot="activity-tool"]');
  expect(row).not.toBeNull();
  expect(row?.querySelector('[data-slot="card-expand"]')?.textContent).toBe("");
  await act(async () => {
    row?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
  });
  const expanded = document.querySelector('[data-slot="coordinator-thinking"]');
  expect(expanded?.querySelector("[inert]")).toBeNull();
  const pr = expanded?.querySelector<HTMLAnchorElement>('a[target="_blank"]');
  expect(pr).not.toBeNull();
  await act(async () => {
    pr?.focus();
  });
  expect(document.activeElement).toBe(pr);

  // Closing keeps the body inert while it folds away, then unmounts it.
  vi.useFakeTimers();
  try {
    await act(async () => {
      row?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
    });
    expect(row?.querySelector('[data-slot="card-expand"] [inert]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(row?.querySelector('[data-slot="card-expand"]')?.textContent).toBe("");
  } finally {
    vi.useRealTimers();
  }

  // The compaction divider: same rule for the summary's markdown.
  const compaction = document.querySelector('[data-slot="coordinator-compaction"]');
  expect(compaction?.querySelector('[data-slot="markdown"]')).toBeNull();
  await act(async () => {
    compaction?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
  });
  const openedSummary = document.querySelector('[data-slot="coordinator-compaction"]');
  expect(openedSummary?.querySelector("[inert]")).toBeNull();
  expect(openedSummary?.querySelector('[data-slot="markdown"] a')).not.toBeNull();
});

test("a tool card links each MET key to the issue detail and each PR url to a new tab", async () => {
  await render(<CoordinatorThread />);
  const opened: string[] = [];
  const onSignal = (event: Event) => {
    opened.push((event as CustomEvent<{ key: string }>).detail.key);
  };
  addEventListener(OPEN_ISSUE_EVENT, onSignal);
  try {
    const card = document.querySelector('[data-slot="coordinator-thinking"]');
    await openFold(card);
    // The MET key in the result is a button that signals the issue key.
    const keys = [...(card?.querySelectorAll("button") ?? [])].filter((b) =>
      /^MET-\d+$/.test(b.textContent ?? ""),
    );
    expect(keys.length).toBeGreaterThan(0);
    await act(async () => {
      keys[0]?.click();
    });
    expect(opened).toEqual(["MET-46"]);
    // The PR url opens in a new tab, never in the pane.
    const pr = card?.querySelector<HTMLAnchorElement>('a[target="_blank"]');
    expect(pr?.getAttribute("rel")).toBe("noreferrer");
    expect(pr?.href).toContain("github.com/demo/harnessd/pull/46");
  } finally {
    removeEventListener(OPEN_ISSUE_EVENT, onSignal);
  }
});

test("a sent message shows at once, fails on a refused POST, and Retry resends the same key", async () => {
  postAnswer = {
    status: 409,
    body: { error: "busy", message: "A coordinator chat turn is running." },
  };
  await render(<CoordinatorThread />);
  await flush();

  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  if (area === null) throw new Error("the composer textarea is missing");
  type(area, "Move MET-46");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  await flush();
  expect(posts.length).toBe(1);
  expect(area.value).toBe("");
  expect(document.activeElement).toBe(area);

  // The failed bubble names the code's recovery, with the Retry link.
  const retry = document.querySelector<HTMLButtonElement>('[data-slot="coordinator-retry"]');
  expect(retry).not.toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "turn is already running",
  );

  // Retry sends the same text with the same idempotencyKey, so the daemon never runs it twice.
  const firstSend = posts[0];
  const firstKey =
    firstSend !== undefined
      ? (firstSend.body as { idempotencyKey?: string }).idempotencyKey
      : undefined;
  await act(async () => {
    retry?.click();
  });
  await flush();
  expect(posts.length).toBe(2);
  const secondSend = posts[1];
  expect(
    secondSend === undefined
      ? undefined
      : (secondSend.body as { idempotencyKey?: string }).idempotencyKey,
  ).toBe(firstKey);
  expect(secondSend === undefined ? undefined : (secondSend.body as { text?: string }).text).toBe(
    "Move MET-46",
  );
});

test("a delta dispatched before the 202 handler runs survives markAccepted (review R2)", async () => {
  // The POST answer is held; a stream delta lands in the same tick window before it.
  let release!: () => void;
  postGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await render(<CoordinatorThread />);
  await flush();

  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  if (area === null) throw new Error("the composer textarea is missing");
  type(area, "Move MET-46");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  expect(posts.length).toBe(1);

  // The delta for the accepted turn arrives while the POST is still in flight.
  pushFrame("coordinator.delta", { turnId: "t2", text: "Working on it." });
  await flush();
  expect(document.querySelector('[data-slot="coordinator-thread-list"]')?.textContent).toContain(
    "Working on it.",
  );

  // The 202 resolves now: the functional update keeps the buffered delta.
  await act(async () => {
    release();
  });
  await flush();
  expect(document.querySelector('[data-slot="coordinator-thread-list"]')?.textContent).toContain(
    "Working on it.",
  );
  // The send still went out bound to its accepted message, and nothing is pending.
  expect(document.querySelector('[data-slot="coordinator-retry"]')).toBeNull();
});

test("a failed background history read keeps the thread and the streamed text visible (review R1)", async () => {
  // The initial read loads the thread; the background read after the 202 fails.
  const read = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/coordinator/messages?after=")) {
      return new Response(JSON.stringify({ message: "the daemon hiccuped" }), { status: 500 });
    }
    return read(input, init);
  });
  await render(<CoordinatorThread />);
  await flush();

  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  if (area === null) throw new Error("the composer textarea is missing");
  type(area, "Move MET-46");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  await flush();
  // The background read failed, yet the thread stays and the streamed text shows.
  expect(document.body.textContent).not.toContain("Could not load the coordinator chat");
  pushFrame("coordinator.delta", { turnId: "t2", text: "Streaming anyway." });
  await flush();
  const list = document.querySelector('[data-slot="coordinator-thread-list"]');
  expect(list).not.toBeNull();
  expect(list?.textContent).toContain("Streaming anyway.");
  // The sent message is still there, and the failed read is not a full error state.
  expect(list?.textContent).toContain("Move MET-46");
});

test("two accepted sends whose echoes and early reads fail both confirm from history later", async () => {
  vi.useFakeTimers();
  try {
    // The background history reads fail until the daemon recovers (review R1).
    let historyWorks = false;
    const userItem = (id: string, seq: number, text: string, turnId: string) => ({
      type: "user" as const,
      seq,
      v: 1 as const,
      id,
      at: at(seq),
      turnId,
      text,
    });
    const read = fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/coordinator/messages?after=")) {
        if (!historyWorks) {
          return new Response(JSON.stringify({ message: "the daemon hiccuped" }), { status: 500 });
        }
        // The recovered history holds both durable owner messages.
        return new Response(
          JSON.stringify({
            threadId: "demo",
            version: 1,
            items: [
              userItem("u9", 9, "First send", "t2"),
              userItem("u10", 10, "Second send", "t3"),
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return read(input, init);
    });
    await render(<CoordinatorThread />);
    await act(async () => {
      await Promise.resolve();
    });

    const area = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-slot="coordinator-input"]',
    );
    if (area === null) throw new Error("the composer textarea is missing");
    const send = async (text: string) => {
      type(area, text);
      await act(async () => {
        area.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
    };

    // First send: accepted, echo missed, the background read fails.
    postAnswer = { status: 202, body: { messageId: "u9", turnId: "t2", seq: 9 } };
    await send("First send");
    // Second send: accepted too, echo missed; the read fails again for both.
    postAnswer = { status: 202, body: { messageId: "u10", turnId: "t3", seq: 10 } };
    await send("Second send");
    let list = document.querySelector('[data-slot="coordinator-thread-list"]');
    expect(list?.textContent).toContain("First send");
    expect(list?.textContent).toContain("Second send");

    // The 10 s expiries fire; reconciliation retries and fails again.
    await act(async () => {
      vi.advanceTimersByTime(10_500);
      await Promise.resolve();
    });
    postAnswer = undefined;

    // History is available again; the next durable stream event re-runs the read, which
    // returns both owner messages and confirms both sends. The read waits out the 1 s
    // reconcile throttle (MET-1025), then runs on its trailing edge.
    historyWorks = true;
    pushFrame("coordinator.turn", {
      type: "turn",
      seq: 20,
      v: 1,
      id: "turn20",
      at: at(0),
      turnId: "t9",
      state: "ended",
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    list = document.querySelector('[data-slot="coordinator-thread-list"]');
    expect(list?.textContent).toContain("First send");
    expect(list?.textContent).toContain("Second send");
    // Confirmed from history: no pending bubble, no retry link, no full error state.
    expect(document.querySelector('[data-slot="coordinator-retry"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Could not load the coordinator chat");
    const owners = [...(list?.querySelectorAll('[data-owner="true"]') ?? [])];
    const sent = owners.filter((o) => /First send|Second send/.test(o.textContent ?? ""));
    expect(sent.length).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("a running turn shows Stop, and Stop posts the turn id; the echo confirms the bubble", async () => {
  const withLiveTurn: CoordinatorItem[] = [
    item({ seq: 1, type: "user", text: "Move MET-46" }),
    item({ seq: 2, type: "turn", state: "started" }),
  ];
  const read = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/coordinator/messages") && init?.method === undefined) {
      return new Response(JSON.stringify({ threadId: "demo", version: 1, items: withLiveTurn }), {
        headers: { "content-type": "application/json" },
      });
    }
    return read(input, init);
  });
  await render(<CoordinatorThread />);
  await flush();

  // A turn with no end record runs: the composer stays on (D-107, MET-1055), Stop shows in
  // the header, the avatar rings.
  const field = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  expect(field?.disabled).toBe(false);
  expect(field?.placeholder).toBe("Add to the running turn");
  const stop = document.querySelector<HTMLButtonElement>(
    '[data-slot="coordinator-head"] button[aria-label="Stop the coordinator\'s turn"]',
  );
  expect(stop).not.toBeNull();
  expect(document.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "working",
  );
  await act(async () => {
    stop?.click();
  });
  await flush();
  expect(
    posts.some(
      (p) =>
        (p.body as { turnId?: string }).turnId === "t1" && p.url.includes("/api/coordinator/stop"),
    ),
  ).toBe(true);

  // Stop's key: Cmd or Ctrl and the period post the same stop.
  const before = posts.filter((p) => p.url.includes("/api/coordinator/stop")).length;
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true }));
  });
  await flush();
  expect(posts.filter((p) => p.url.includes("/api/coordinator/stop")).length).toBe(before + 1);
});

test("a message sent during a turn is accepted and marked steered or queued, never refused (MET-1055)", async () => {
  const live: CoordinatorItem[] = [
    item({ seq: 1, type: "user", text: "Move MET-46", delivery: "steered" }),
    item({ seq: 2, type: "turn", state: "started" }),
  ];
  READS["/api/coordinator/messages"] = { threadId: "demo", version: 1, items: live };
  try {
    await render(<CoordinatorThread />);
    await flush();
    const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
    if (area === null) throw new Error("the composer textarea is missing");
    const send = () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    const marks = () =>
      [...document.querySelectorAll<HTMLElement>('[data-slot="coordinator-delivery"]')].map(
        (mark) => [mark.dataset.delivery, mark.textContent],
      );
    // The message that started the turn carries no mark.
    expect(marks()).toEqual([]);

    // Steered: the live session took it now. Send is on, and the route's 202 accepts it.
    type(area, "Also check MET-9");
    expect(send()?.disabled).toBe(false);
    postAnswer = {
      status: 202,
      body: { messageId: "i3", turnId: "t1", seq: 3, delivery: "steered" },
    };
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(posts.filter((p) => p.url.includes("/api/coordinator/messages")).length).toBe(1);
    pushFrame("coordinator.message", {
      ...item({ seq: 3, type: "user", text: "Also check MET-9", delivery: "steered" }),
    });
    await flush();
    expect(marks()).toEqual([["steered", "Steered into the running turn"]]);

    // Queued: the daemon holds it for its own turn after this one.
    type(area, "Then draft the notes");
    postAnswer = {
      status: 202,
      body: { messageId: "i4", turnId: "t2", seq: 4, delivery: "queued" },
    };
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await flush();
    pushFrame("coordinator.message", {
      ...item({
        seq: 4,
        type: "user",
        turnId: "t2",
        text: "Then draft the notes",
        delivery: "queued",
      }),
    });
    await flush();
    expect(marks()).toEqual([
      ["steered", "Steered into the running turn"],
      ["queued", "Queued, sends when this turn ends"],
    ]);
    // No refusal: no failed bubble, no busy line.
    expect(document.querySelector('[data-slot="coordinator-retry"]')).toBeNull();
    expect(document.body.textContent).not.toContain("already running");

    // The running turn ends and the queued turn starts: the queued mark clears.
    pushFrame("coordinator.turn", item({ seq: 5, type: "turn", state: "ended" }));
    await flush();
    expect(marks().map(([kind]) => kind)).toEqual(["steered", "queued"]);
    pushFrame("coordinator.turn", item({ seq: 6, type: "turn", turnId: "t2", state: "started" }));
    await flush();
    expect(marks()).toEqual([["steered", "Steered into the running turn"]]);
  } finally {
    delete READS["/api/coordinator/messages"];
  }
});

test("a coordinator.delta streams into the buffer and a durable message replaces it", async () => {
  await render(<CoordinatorThread />);
  await flush();
  expect(document.querySelector('[data-slot="coordinator-thread-list"]')).not.toBeNull();

  pushFrame("coordinator.delta", { turnId: "t2", text: "Working on " });
  await flush();
  pushFrame("coordinator.delta", { turnId: "t2", text: "MET-46." });
  await flush();
  let list = document.querySelector('[data-slot="coordinator-thread-list"]');
  expect(list?.textContent).toContain("Working on MET-46.");

  // The durable assistant message is the record; the buffer is gone.
  pushFrame("coordinator.message", {
    type: "assistant",
    seq: 9,
    v: 1,
    id: "a9",
    at: at(0),
    turnId: "t2",
    text: "Working on MET-46.",
  });
  await flush();
  pushFrame("coordinator.turn", {
    type: "turn",
    seq: 10,
    v: 1,
    id: "turn10",
    at: at(0),
    turnId: "t2",
    state: "ended",
  });
  await flush();
  list = document.querySelector('[data-slot="coordinator-thread-list"]');
  expect(list?.textContent).toContain("Working on MET-46.");
  // The turn ended, so nothing is running and the Send button is back.
  expect(document.querySelector('button[aria-label="Send"]')).not.toBeNull();
});

test("a live fold stays open and settles when the turn ends", async () => {
  await render(<CoordinatorThread />);
  await flush();
  pushFrame("coordinator.tool", {
    type: "tool",
    seq: 11,
    v: 1,
    id: "tool11",
    at: at(0),
    turnId: "t2",
    callId: "call-2",
    tool: "Bash",
    args: { command: "harnessd ctl board" },
    status: "running",
  });
  await flush();
  // Turn t2's fold is the last one; closed, it shows its spinner in the status line.
  let card = [...document.querySelectorAll('[data-slot="coordinator-thinking"]')].at(-1);
  expect(card?.querySelector('[data-slot="spinner"]')).not.toBeNull();

  const toggle = card?.querySelector("button");
  await act(async () => toggle?.click());
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(
    card?.querySelector('[data-call-id="call-2"][data-status]')?.getAttribute("data-status"),
  ).toBe("running");

  // The turn ends with no settle: the card reads interrupted, never spinning.
  pushFrame("coordinator.turn", {
    type: "turn",
    seq: 12,
    v: 1,
    id: "turn12",
    at: at(0),
    turnId: "t2",
    state: "stopped",
  });
  await flush();
  card = [...document.querySelectorAll('[data-slot="coordinator-thinking"]')].find(
    (c) => c.querySelector('[data-call-id="call-2"]') !== null,
  );
  expect(
    card?.querySelector('[data-call-id="call-2"][data-status]')?.getAttribute("data-status"),
  ).toBe("interrupted");
  expect(card?.querySelector('[data-slot="spinner"]')).toBeNull();
  expect(card?.querySelector("button")).toBe(toggle);
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(toggle?.textContent).toContain("stopped");
});

// --- question cards (MET-315) ----------------------------------------------

const questionItem = (over: Partial<CoordinatorItem> = {}): CoordinatorItem =>
  ({
    v: 1,
    id: "q1",
    at: at(5),
    type: "question",
    issueKey: "MET-12",
    issueId: "issue-12",
    trigger: "money",
    question: "Spend on the paid API?",
    options: ["Buy the plan", "Stay free"],
    recommendation: "Buy the plan",
    source: "grill",
    movedIssueIds: ["issue-12"],
    ...over,
  }) as CoordinatorItem;

const answeredItem = (over: Partial<CoordinatorItem> = {}): CoordinatorItem =>
  ({
    v: 1,
    id: "an1",
    at: at(4),
    type: "answer",
    questionId: "q1",
    answer: "Buy the plan",
    option: "Buy the plan",
    commentUrl: "https://linear.app/demo/issue/MET-12/x#comment-c1",
    ...over,
  }) as CoordinatorItem;

/** Replaces the thread the fetch stub serves with the given items. */
function serveThread(items: CoordinatorItem[]): void {
  READS["/api/coordinator/messages"] = { threadId: "demo", version: 1, items };
}

test("a question renders as a card with its option buttons; the pick posts the answer", async () => {
  serveThread([questionItem()]);
  postAnswer = {
    status: 200,
    body: answeredItem(),
  };
  await render(<CoordinatorThread />);
  await flush();
  const card = document.querySelector<HTMLElement>('[data-question-card="q1"]');
  expect(card).not.toBeNull();
  expect(card?.textContent).toContain("Spend on the paid API?");
  expect(card?.textContent).toContain("MET-12");
  expect(document.querySelectorAll("[data-question-option]").length).toBe(2);
  expect(document.querySelector('[data-recommended="true"]')?.textContent).toContain(
    "Buy the plan",
  );

  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-question-option="Stay free"]')?.click();
  });
  await flush();
  const answerPost = posts.find((post) => post.url.includes("/api/coordinator/questions/"));
  if (answerPost === undefined) throw new Error("the answer POST is missing");
  expect(answerPost.url).toBe("/api/coordinator/questions/q1/answer");
  expect((answerPost.body as { option?: string }).option).toBe("Stay free");
  // The 200's item collapses the card: no buttons, no composer, the answer shows.
  expect(document.querySelectorAll("[data-question-option]").length).toBe(0);
  expect(document.querySelector('[data-slot="question-composer"]')).toBeNull();
  expect(document.querySelector('[data-slot="question-answered"]')?.textContent).toContain(
    "Buy the plan",
  );
  expect(document.querySelector('a[href$="#comment-c1"]')).not.toBeNull();
});

test("a refused answer shows the route's error and Retry resends the same key", async () => {
  serveThread([questionItem()]);
  postAnswer = {
    status: 409,
    body: { error: "resolved", message: "MET-12 is no longer in Needs input." },
  };
  await render(<CoordinatorThread />);
  await flush();
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="question-reply"]');
  expect(area).not.toBeNull();
  type(area as HTMLTextAreaElement, "Keep it free");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-slot="question-composer"] button')?.click();
  });
  await flush();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "no longer in Needs input",
  );
  const first = posts.find((post) => post.url.includes("/questions/"));
  if (first === undefined) throw new Error("the first answer POST is missing");
  const firstKey = (first.body as { idempotencyKey?: string }).idempotencyKey;

  postAnswer = { status: 200, body: answeredItem({ answer: "Keep it free" }) };
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-slot="question-retry"]')?.click();
  });
  await flush();
  const sends = posts.filter((post) => post.url.includes("/questions/"));
  expect(sends).toHaveLength(2);
  const retried = sends[1];
  if (retried === undefined) throw new Error("the retry POST is missing");
  expect((retried.body as { idempotencyKey?: string }).idempotencyKey).toBe(firstKey);
  expect((retried.body as { answer?: string }).answer).toBe("Keep it free");
});

test("a fresh thread can retry a saved answer and show the final answer", async () => {
  serveThread([
    questionItem({ seq: 1 }),
    {
      seq: 2,
      v: 1,
      id: "progress-1",
      at: at(4),
      type: "answer_progress",
      questionId: "q1",
      answer: "Buy the plan",
      option: "Buy the plan",
      commentUrl: "https://linear.app/demo/issue/MET-12/x#comment-c1",
      idempotencyKey: "original-key",
      movedIssueIds: ["issue-12"],
    },
  ]);
  postAnswer = { status: 502, body: { error: "linear_error", message: "Linear refused the move" } };
  await render(<CoordinatorThread />);
  await flush();

  const button = document.querySelector<HTMLButtonElement>('[data-slot="question-retry"]');
  expect(button).not.toBeNull();
  await act(async () => button?.click());
  await flush();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Check the connection");
  const first = posts.find((post) => post.url.includes("/questions/"));
  expect(first?.body).toMatchObject({
    option: "Buy the plan",
    idempotencyKey: expect.stringMatching(/^(?!original-key$).+/),
  });
  postAnswer = { status: 200, body: answeredItem({ seq: 3 }) };
  await act(async () => button?.click());
  await flush();
  expect(posts.filter((post) => post.url.includes("/questions/")).at(-1)?.body).toEqual(
    first?.body,
  );
  expect(document.querySelector('[data-slot="question-answered"]')?.textContent).toContain(
    "Buy the plan",
  );
  expect(document.querySelector('[data-slot="question-retry"]')).toBeNull();
});

test("a resolved-outside answer shows the line, with no buttons and no composer", async () => {
  serveThread([
    questionItem(),
    (() => {
      const answered = answeredItem() as CoordinatorAnswerItem;
      const { option: _o, commentUrl: _c, ...outside } = answered;
      return { ...outside, resolvedOutside: true } as CoordinatorItem;
    })(),
  ]);
  await render(<CoordinatorThread />);
  await flush();
  const card = document.querySelector<HTMLElement>('[data-question-card="q1"]');
  expect(card?.textContent).toContain("Resolved outside the chat");
  expect(document.querySelectorAll("[data-question-option]").length).toBe(0);
  expect(document.querySelector('[data-slot="question-composer"]')).toBeNull();
});

test("a question card and its answer replay through the thread read after a reconnect", async () => {
  serveThread([questionItem(), answeredItem()]);
  await render(<CoordinatorThread />);
  await flush();
  expect(document.querySelector('[data-slot="question-answered"]')).not.toBeNull();
  // A pushed duplicate answer never renders twice: the merge is one copy per id.
  pushFrame("coordinator.answer", answeredItem());
  await flush();
  expect(document.querySelectorAll('[data-slot="question-answered"]').length).toBe(1);
});

test("a mounted thread takes question and answer events live, behind its history cursor (review R1)", async () => {
  // The thread starts empty: the question arrives only as a live event.
  serveThread([]);
  await render(<CoordinatorThread />);
  await flush();
  expect(document.querySelector('[data-question-card="q1"]')).toBeNull();

  // The loop raises the question: the card renders without a reload.
  pushFrame("coordinator.question", questionItem());
  await flush();
  const card = document.querySelector<HTMLElement>('[data-question-card="q1"]');
  expect(card).not.toBeNull();
  expect(card?.textContent).toContain("Spend on the paid API?");
  expect(document.querySelectorAll("[data-question-option]").length).toBe(2);

  // Another tab answers: the same card collapses to the answered view.
  pushFrame("coordinator.answer", answeredItem());
  await flush();
  expect(document.querySelector('[data-slot="question-answered"]')).not.toBeNull();
  expect(document.querySelectorAll("[data-question-option]").length).toBe(0);

  // A later chat event lands and a refill reads history from the advanced cursor:
  // the question and its answer stay, because both were merged by id.
  pushFrame("coordinator.message", item({ seq: 99, type: "assistant", text: "Noted." }));
  await flush();
  pushFrame("snapshot-required", { reason: "too-old" });
  await flush();
  await flush();
  expect(document.querySelector('[data-question-card="q1"]')).not.toBeNull();
  expect(document.querySelector('[data-slot="question-answered"]')).not.toBeNull();
  // One copy each: the refill's GET answer never duplicates the merged items.
  expect(document.querySelectorAll('[data-question-card="q1"]').length).toBe(1);
  expect(document.querySelectorAll('[data-slot="question-answered"]').length).toBe(1);
});

// --- the Studio look (MET-332) ---------------------------------------------

const createCall = (seq: number, callId: string, title: string, key: string): CoordinatorItem =>
  item({
    seq,
    type: "tool",
    turnId: "t3",
    callId,
    tool: "Bash",
    args: { command: `harnessd ctl issue create --title "${title}" --state Ready` },
    status: "done",
    result: JSON.stringify({ key, title, state: "Ready" }, null, 2),
  });

const PLAN_TURN: CoordinatorItem[] = [
  item({ seq: 1, type: "user", turnId: "t3", text: "Plan the worktree cleanup." }),
  createCall(2, "c1", "Remove the worktree when a run fails", "MET-48"),
  createCall(3, "c2", "Log shows the cleanup with the run link", "MET-49"),
  item({ seq: 4, type: "assistant", turnId: "t3", text: "I made MET-48 and MET-49." }),
  item({ seq: 5, type: "turn", turnId: "t3", state: "ended" }),
];

test("each coordinator group carries the 28 px gutter avatar; owner messages carry none", async () => {
  serveThread(THREAD);
  await render(<CoordinatorThread />);
  await flush();
  const groups = [...document.querySelectorAll('[data-slot="coordinator-group"]')];
  expect(groups.length).toBeGreaterThan(0);
  for (const group of groups) {
    const gutter = group.querySelector(':scope > [data-slot="coordinator-gutter"]');
    const avatar = gutter?.querySelector('[data-slot="agent-avatar"]');
    expect(avatar?.className).toContain("size-7");
    // The gutter character carries no role mark.
    expect(avatar?.querySelector('[data-slot="agent-mark"]')).toBeNull();
  }
  const owners = [...document.querySelectorAll('[data-owner="true"]')];
  expect(owners.length).toBeGreaterThan(0);
  for (const owner of owners) {
    expect(owner.closest('[data-slot="coordinator-group"]')).toBeNull();
    expect(owner.querySelector('[data-slot="agent-avatar"]')).toBeNull();
  }
});

test("the create calls of one turn render as one plan card with each created key and title", async () => {
  serveThread(PLAN_TURN);
  await render(<CoordinatorThread />);
  await flush();
  const plan = document.querySelector('[data-slot="coordinator-plan"]');
  expect(plan).not.toBeNull();
  const rows = [...(plan?.querySelectorAll('[data-slot="coordinator-plan-row"]') ?? [])];
  expect(rows.map((row) => row.getAttribute("data-issue-key"))).toEqual(["MET-48", "MET-49"]);
  expect(rows[0]?.textContent).toContain("Remove the worktree when a run fails");
  expect(rows[1]?.textContent).toContain("Log shows the cleanup with the run link");
  // The plan card holds the calls: no separate tool card repeats them.
  expect(document.querySelectorAll('[data-slot="coordinator-thinking"]').length).toBe(0);
  // No button without a route: the prototype's Approve plan and Edit are left out.
  expect(plan?.textContent).not.toContain("Approve");
  // A row opens to its call, from 0fr to 1fr.
  const toggle = rows[0]?.querySelector<HTMLButtonElement>("button[aria-expanded]");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    toggle?.click();
  });
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
});

test("a PR the Studio read lists as merged today renders as a merge card", async () => {
  serveThread([
    item({ seq: 1, type: "user", text: "Did MET-311 land?" }),
    item({ seq: 2, type: "assistant", text: "Yes. PR #163 merged. PR #12 is older." }),
    item({ seq: 3, type: "turn", state: "ended" }),
  ]);
  READS["/api/studio"] = {
    lanes: [],
    merges: [
      {
        pr: 163,
        key: "MET-311",
        title: "Board drag, Move to menu and Ready reorder",
        mergedAt: new Date().toISOString(),
        author: "frontend",
        roles: ["frontend"],
      },
      {
        pr: 12,
        key: "MET-12",
        title: "An old merge",
        mergedAt: "2020-01-01T00:00:00.000Z",
        author: "backend",
        roles: ["backend"],
      },
    ],
    at: new Date().toISOString(),
  };
  try {
    await render(<CoordinatorThread />);
    await flush();
    const cards = [...document.querySelectorAll('[data-slot="coordinator-merge"]')];
    expect(cards.length).toBe(1);
    expect(cards[0]?.textContent).toContain("PR #163 merged");
    expect(cards[0]?.textContent).toContain("MET-311");
    expect(cards[0]?.textContent).toContain("Board drag, Move to menu and Ready reorder");
    // Open goes to the issue's detail, the route that exists today.
    const opened: string[] = [];
    const onOpen = (event: Event) =>
      opened.push((event as CustomEvent<{ key: string }>).detail.key);
    window.addEventListener(OPEN_ISSUE_EVENT, onOpen);
    await act(async () => {
      cards[0]?.querySelector<HTMLButtonElement>('[data-slot="coordinator-merge-open"]')?.click();
    });
    window.removeEventListener(OPEN_ISSUE_EVENT, onOpen);
    expect(opened).toEqual(["MET-311"]);
  } finally {
    delete READS["/api/studio"];
  }
});

test("only live arrivals animate: never a history read, a refill or a streaming delta", async () => {
  serveThread(THREAD);
  await render(<CoordinatorThread />);
  await flush();
  // The first history read shows at once.
  expect(document.querySelectorAll("[data-enter]").length).toBe(0);

  // A streaming delta shows at once too.
  pushFrame("coordinator.delta", { turnId: "t9", text: "Thinking about " });
  await flush();
  expect(document.querySelectorAll("[data-enter]").length).toBe(0);

  // A durable item that arrives live fades in and rises.
  pushFrame("coordinator.question", questionItem({ id: "q9" }));
  await flush();
  const entered = [...document.querySelectorAll("[data-enter]")];
  expect(entered.length).toBe(1);
  expect(entered[0]?.querySelector('[data-question-card="q9"]')).not.toBeNull();

  // A snapshot refill brings an item the stream missed: it shows at once.
  serveThread([...THREAD, item({ seq: 50, type: "assistant", turnId: "t5", text: "Refilled." })]);
  pushFrame("snapshot-required", { reason: "too-old" });
  await flush();
  await flush();
  expect(document.body.textContent).toContain("Refilled.");
  expect(document.querySelectorAll("[data-enter]").length).toBe(1);
});

test("a pending owner message animates in as a live arrival", async () => {
  serveThread(THREAD);
  await render(<CoordinatorThread />);
  await flush();
  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  if (area === null) throw new Error("the composer textarea is missing");
  type(area, "Ship it");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  const entered = [...document.querySelectorAll("[data-enter]")];
  expect(entered.some((el) => el.textContent?.includes("Ship it"))).toBe(true);
});

test("an item on screen never enters again: a tool joins a streaming turn, the stream turns durable", async () => {
  serveThread(THREAD);
  await render(<CoordinatorThread />);
  await flush();
  const streamed = () =>
    [...document.querySelectorAll('[data-slot="coordinator-group"]')].find((g) =>
      g.textContent?.includes("Checking the board"),
    );

  // (a) A delta starts a reply after an owner message, then the turn's tool call lands:
  // the tool sorts ahead of the buffer, yet the group with the text stays mounted and still.
  pushFrame("coordinator.message", item({ seq: 20, type: "user", turnId: "t9", text: "Check" }));
  await flush();
  pushFrame("coordinator.delta", { turnId: "t9", text: "Checking the board" });
  await flush();
  const group = streamed();
  expect(group?.hasAttribute("data-enter")).toBe(false);
  pushFrame("coordinator.tool", {
    type: "tool",
    seq: 21,
    v: 1,
    id: "tool21",
    at: at(0),
    turnId: "t9",
    callId: "c9",
    tool: "Bash",
    args: { command: "harnessd ctl board" },
    status: "running",
  });
  await flush();
  expect(streamed()).toBe(group);
  expect(group?.hasAttribute("data-enter")).toBe(false);
  // Only the tool card itself enters.
  const toolWrap = group?.querySelector('[data-call-id="c9"]')?.closest("[data-enter]");
  expect(toolWrap).not.toBeNull();

  // (b) The streamed reply turns durable: the same element, with no entrance.
  const text = group?.querySelector('[data-slot="coordinator-streaming"]');
  expect(text?.hasAttribute("data-enter")).toBe(false);
  pushFrame("coordinator.message", {
    type: "assistant",
    seq: 22,
    v: 1,
    id: "a22",
    at: at(0),
    turnId: "t9",
    text: "Checking the board",
  });
  await flush();
  const settled = streamed()?.querySelector(".chat-prose");
  expect(settled).toBe(text);
  expect(settled?.hasAttribute("data-enter")).toBe(false);
  expect(streamed()).toBe(group);
});

test("send button clears the input and keeps focus after a failed POST", async () => {
  postAnswer = { status: 500, body: { error: "send_failed", message: "Unavailable" } };
  await render(<CoordinatorThread />);
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
  if (area === null || send === null) throw new Error("The composer is missing");
  await act(async () => type(area, "Check the board"));
  await act(async () => {
    send.focus();
    send.click();
  });
  await flush();
  expect(posts.length).toBe(1);
  expect(area.value).toBe("");
  expect(document.activeElement).toBe(area);
  expect(document.querySelector('[data-slot="coordinator-retry"]')).not.toBeNull();
});

test("folding many calls exposes an error and keeps scroll position during live updates", async () => {
  await render(<CoordinatorThread />);
  const list = document.querySelector<HTMLElement>('[data-slot="coordinator-thread-list"]');
  if (list === null) throw new Error("The thread is missing");
  Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 300 } });
  list.scrollTop = 675;
  list.dispatchEvent(new Event("scroll"));
  pushFrame(
    "coordinator.message",
    item({ seq: 20, type: "user", turnId: "new", text: "Check the board" }),
  );
  pushFrame(
    "coordinator.turn",
    item({ seq: 21, type: "turn", turnId: "new", state: "started", at: at(0) }),
  );
  pushFrame(
    "coordinator.tool",
    item({
      seq: 22,
      type: "tool",
      turnId: "new",
      callId: "read",
      tool: "Read",
      args: "README.md",
      status: "error",
    }),
  );
  pushFrame(
    "coordinator.tool",
    item({
      seq: 23,
      type: "tool",
      turnId: "new",
      callId: "board",
      tool: "shell",
      args: { command: "harnessd ctl board" },
      status: "running",
    }),
  );
  pushFrame("coordinator.delta", { turnId: "new", text: "Checking." });
  await flush();
  const folds = list.querySelectorAll('[data-slot="coordinator-thinking"]');
  expect(folds.length).toBe(2);
  const fold = folds[1];
  const button = fold?.querySelector("button");
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  expect(button?.textContent).toContain("Esc to stop");
  expect(button?.textContent).toContain("Error");
  expect(button?.textContent).toContain("harnessd ctl board");
  // Closed, the fold mounts no steps (MET-1025).
  expect(fold?.querySelectorAll('[data-slot="activity-tool"]').length).toBe(0);
  expect(list.scrollTop).toBe(675);
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  area?.focus();
  await act(async () => button?.click());
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  expect(fold?.querySelectorAll('[data-slot="activity-tool"]').length).toBe(2);
  expect(list.scrollTop).toBe(675);
  expect(document.activeElement).toBe(area);
  pushFrame(
    "coordinator.tool",
    item({
      seq: 24,
      type: "tool",
      turnId: "new",
      callId: "move",
      tool: "shell",
      args: { command: "harnessd ctl move --top MET-46 Ready" },
      status: "error",
      result: '{"error":"busy","message":"The issue is running"}',
    }),
  );
  await flush();
  expect(
    list.querySelector('[data-slot="coordinator-ctl-result"][data-status="error"]')?.textContent,
  ).toBe("Move MET-46 · busy");
  expect(
    list.querySelector('[data-slot="coordinator-ctl-result"][data-status="error"] a')?.textContent,
  ).toBe("MET-46");
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  expect(list.scrollTop).toBe(675);
  expect(document.activeElement).toBe(area);
});

test("team writes show the agent, changes and refusal in separate result cards", async () => {
  serveThread([
    item({
      seq: 1,
      type: "tool",
      callId: "set",
      tool: "shell",
      args: { command: "harnessd ctl team set writer --harness codex" },
      status: "done",
    }),
    item({
      seq: 2,
      type: "tool",
      callId: "remove",
      tool: "shell",
      args: { command: "harnessd ctl team remove coordinator" },
      status: "error",
      result: '{"error":"refused","message":"The team needs exactly one coordinator."}',
    }),
  ]);
  await render(<CoordinatorThread />);
  const cards = document.querySelectorAll('[data-slot="coordinator-ctl-result"]');
  expect(cards.length).toBe(2);
  expect(cards[0]?.textContent).toBe("Set writer · harness codex");
  expect(cards[0]?.querySelector("a")).toBeNull();
  expect(cards[1]?.getAttribute("data-status")).toBe("error");
  expect(cards[1]?.textContent).toContain("Remove coordinator · refused");
  expect(cards[1]?.textContent).toContain("The team needs exactly one coordinator.");
  expect(document.querySelector('[data-slot="coordinator-thinking"]')).toBeNull();
});

test("the streaming reply renders as streaming markdown: an open fence stays plain until the message is final (MET-377)", async () => {
  serveThread(THREAD);
  await render(<CoordinatorThread />);
  await flush();
  pushFrame("coordinator.message", item({ seq: 30, type: "user", turnId: "t30", text: "Show" }));
  await flush();
  pushFrame("coordinator.delta", {
    turnId: "t30",
    text: "| Part | Owner |\n|---|---|\n| Build | backend |\n\n```ts\nconst a = 1;",
  });
  await flush();
  const live = document.querySelector('[data-slot="coordinator-streaming"]');
  const table = live?.querySelector('[data-slot="markdown-table"]');
  expect(table).not.toBeNull();
  expect(live?.querySelector("pre code")?.classList.contains("hljs")).toBe(false);
  pushFrame("coordinator.message", {
    type: "assistant",
    seq: 31,
    v: 1,
    id: "a31",
    at: at(0),
    turnId: "t30",
    text: "| Part | Owner |\n|---|---|\n| Build | backend |\n\n```ts\nconst a = 1;\n```",
  });
  await flush();
  const settled = [...document.querySelectorAll(".chat-prose")].find((el) =>
    el.textContent?.includes("const a = 1;"),
  );
  // The same table node: the switch from streaming to final does not remount the block.
  expect(settled?.querySelector('[data-slot="markdown-table"]')).toBe(table);
  expect(settled?.querySelector("pre code.hljs .hljs-keyword")).not.toBeNull();
});

// --- the activity fold in the live thread (MET-380) -----------------------------------

/** Serves a thread that already holds a running turn, then renders the chat. */
async function renderRunning(extra: CoordinatorItem[] = []): Promise<void> {
  const items: CoordinatorItem[] = [
    item({ seq: 1, type: "user", text: "Check the board" }),
    item({ seq: 2, type: "turn", state: "started", at: at(1) }),
    ...extra,
  ];
  const read = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/coordinator/messages") && init?.method === undefined) {
      return new Response(JSON.stringify({ threadId: "demo", version: 1, items }), {
        headers: { "content-type": "application/json" },
      });
    }
    return read(input, init);
  });
  await render(<CoordinatorThread />);
  await flush();
}

const stopPosts = () => posts.filter((p) => p.url.includes("/api/coordinator/stop")).length;
const press = (key: string, init: KeyboardEventInit = {}, target: EventTarget = window) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });

test("the status line shows the latest headline, the time, the turn tokens and the stop hint", async () => {
  await renderRunning([
    item({ seq: 3, type: "reasoning", text: "Look at the board.", headline: "Reading the board" }),
  ]);
  const head = () => document.querySelector('[data-slot="coordinator-thinking"] button');
  expect(head()?.textContent).toContain("Reading the board");
  expect(head()?.textContent).toContain("Esc to stop");
  expect(head()?.textContent).not.toContain("tok");

  // A running tool label comes after the headline, so it takes the line.
  pushFrame(
    "coordinator.tool",
    item({
      seq: 4,
      type: "tool",
      callId: "run",
      tool: "Bash",
      args: { command: "pnpm test" },
      status: "running",
      kind: "run",
      label: "Ran pnpm test",
    }),
  );
  pushFrame("coordinator.usage", { turnId: "t1", input: 12_000, output: 400 });
  await flush();
  expect(document.querySelector('[data-slot="activity-headline"]')?.textContent).toBe(
    "Ran the tests",
  );
  expect(document.querySelector('[data-slot="activity-tokens"]')?.textContent).toBe("12.4k tok");
  expect(document.querySelector('[data-slot="activity-elapsed"]')?.textContent).toMatch(
    /^\d+m? ?\d*s$/,
  );

  // The turn ends: the line becomes the summary, with its counts and no stop hint.
  pushFrame("coordinator.turn", item({ seq: 5, type: "turn", state: "ended", at: at(0) }));
  await flush();
  expect(head()?.textContent).toContain("Thought for");
  expect(head()?.textContent).toContain("1 action");
  expect(head()?.textContent).not.toContain("Esc to stop");
});

test("streamed reasoning shows in the open fold, folded to two lines, and never moves the thread", async () => {
  await renderRunning();
  pushFrame("coordinator.delta", {
    turnId: "t1",
    kind: "reasoning",
    id: "r1",
    text: "First line.\n\n",
  });
  pushFrame("coordinator.delta", {
    turnId: "t1",
    kind: "reasoning",
    id: "r1",
    text: "Second.\n\nThird.",
  });
  await flush();
  // A closed fold mounts no steps (MET-1025): the owner opens it to read along.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-slot="coordinator-thinking"] button')?.click();
  });
  const block = document.querySelector('[data-slot="activity-reasoning"]');
  expect(block?.getAttribute("data-streaming")).toBe("");
  expect(block?.textContent).toContain("First line.");
  expect(block?.textContent).toContain("Third.");
  // Folded to its first two lines: the text box clamps and a control opens it.
  expect(block?.querySelector('[data-slot="activity-reasoning-text"]')?.className).toContain(
    "max-h-[2lh]",
  );
  const more = block?.querySelector<HTMLButtonElement>("button");
  expect(more?.textContent).toBe("Show more");
  await act(async () => more?.click());
  expect(more?.textContent).toBe("Show less");
  // The reply buffer stays empty: reasoning never lands in the reply.
  expect(
    document.querySelector('[data-slot="coordinator-thread-list"]')?.textContent,
  ).not.toContain("undefined");
});

test("Esc stops a running turn, from the composer too; Cmd+. stays an alias", async () => {
  await renderRunning();
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  area?.focus();
  await press("Escape", {}, area ?? window);
  await flush();
  expect(stopPosts()).toBe(1);
  await press(".", { metaKey: true });
  await flush();
  expect(stopPosts()).toBe(2);
});

test("Esc does nothing new with no running turn, or with a dialog, menu or list open", async () => {
  await render(<CoordinatorThread />);
  await flush();
  await press("Escape");
  expect(stopPosts()).toBe(0);
  vi.unstubAllGlobals();
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  act(() => root?.unmount());
  container?.remove();
  await renderRunning();
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  document.body.appendChild(menu);
  await press("Escape");
  expect(stopPosts()).toBe(0);
  menu.remove();
  await press("Escape");
  expect(stopPosts()).toBe(1);
});

test("Ctrl+O opens and folds every step, in the composer too, and prevents the default", async () => {
  await renderRunning([
    item({ seq: 3, type: "reasoning", text: "Plan.\n\nMore.\n\nEven more.", headline: "Planning" }),
    item({
      seq: 4,
      type: "tool",
      callId: "a",
      tool: "Read",
      args: "a.ts",
      status: "done",
      kind: "read",
      label: "Read a.ts",
      result: "one\ntwo\nthree\nfour\nfive",
    }),
    item({
      seq: 5,
      type: "tool",
      callId: "b",
      tool: "Grep",
      args: "x",
      status: "done",
      kind: "search",
      label: 'Searched "x"',
    }),
  ]);
  const fold = () => document.querySelector('[data-slot="coordinator-thinking"]');
  const open = () => [
    fold()?.querySelector("button")?.getAttribute("aria-expanded"),
    fold()?.querySelector('[data-slot="activity-explored"] button')?.getAttribute("aria-expanded"),
    fold()?.querySelector('[data-slot="activity-tool"] button')?.getAttribute("aria-expanded"),
    fold()?.querySelector('[data-slot="activity-reasoning"] button')?.getAttribute("aria-expanded"),
  ];
  // Closed, the fold mounts none of its steps (MET-1025): only its own toggle is there.
  expect(open()).toEqual(["false", undefined, undefined, undefined]);
  const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
  area?.focus();
  const event = new KeyboardEvent("keydown", {
    key: "o",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    area?.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(open().every((value) => value === "true")).toBe(true);
  // The rows inside the Explored group open too: the preview gives way to the full output.
  expect(
    fold()?.querySelectorAll('[data-slot="activity-tool"] button[aria-expanded="true"]').length,
  ).toBe(2);
  await press("o", { ctrlKey: true });
  // Folded: a step still folding away reads closed, and a gone one has no toggle.
  expect(open().every((value) => value !== "true")).toBe(true);
  expect(open()[0]).toBe("false");
  // Cmd+O and a bare O do nothing.
  await press("o", { metaKey: true });
  await press("o");
  expect(open().every((value) => value !== "true")).toBe(true);
});

// --- a long thread (MET-1025) --------------------------------------------------

/**
 * A generated thread of `count` items in finished turns of ten: an owner message, a start
 * record, reasoning, two tool calls with long results, more reasoning, a reply and an end
 * record. A count that is a multiple of ten ends on a finished turn, so nothing runs.
 * `compactions` puts a compaction record at the start of that many evenly spaced turns.
 */
function longThread(count: number, compactions = 0): CoordinatorItem[] {
  const out: CoordinatorItem[] = [];
  const turns = Math.ceil(count / 10);
  const every = compactions === 0 ? 0 : Math.floor(turns / (compactions + 1));
  for (let t = 0; out.length < count; t += 1) {
    const turnId = `long-${t}`;
    const push = (over: Record<string, unknown> & { type: CoordinatorItem["type"] }) =>
      out.push(
        item({ seq: out.length + 1, turnId, id: `long-${out.length + 1}`, ...over } as Parameters<
          typeof item
        >[0]),
      );
    if (every > 0 && t > 0 && t % every === 0 && t / every <= compactions) {
      push({ type: "compaction", summary: `Summary ${t}: the owner and the coordinator talked.` });
    }
    push({ type: "user", text: `Question ${t}: what is MET-${t} waiting on?` });
    push({ type: "turn", state: "started" });
    push({ type: "reasoning", text: `**Reading the board.** Turn ${t} checks MET-${t}.` });
    for (let c = 0; c < 2; c += 1) {
      const call = { tool: "Bash", args: { command: `harnessd ctl issue show MET-${t}` } };
      push({ type: "tool", callId: `c${c}`, ...call, status: "running", kind: "run" });
      push({
        type: "tool",
        callId: `c${c}`,
        ...call,
        status: "done",
        kind: "run",
        result: `MET-${t} sits in Ready.\n${"x".repeat(2000)}`,
      });
    }
    push({ type: "reasoning", text: `MET-${t} has no blocker.` });
    push({ type: "assistant", text: `**MET-${t}** sits in Ready. See PR #${t}.` });
    push({ type: "turn", state: "ended" });
  }
  return out.slice(0, count);
}

/** A 2,500-item render is slow on a shared CI runner: past vitest's 5 s default there. */
const LONG_THREAD_TIMEOUT_MS = 30_000;

test(
  "an idle chat with a 2,500-item thread commits nothing for 5 s (MET-1025)",
  async () => {
    const items = longThread(2500);
    expect(items.length).toBe(2500);
    serveThread(items);
    const commits: string[] = [];
    // Fake timers from the start, so any interval the thread sets is one the test drives.
    vi.useFakeTimers();
    try {
      await render(
        <Profiler id="coordinator-thread" onRender={(_id, phase) => commits.push(phase)}>
          <CoordinatorThread />
        </Profiler>,
      );
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(0);
          await Promise.resolve();
        });
      }
      const list = document.querySelector('[data-slot="coordinator-thread-list"]');
      expect(list?.querySelectorAll('[data-slot="coordinator-group"]').length).toBeGreaterThan(200);
      // A closed fold mounts nothing: none of the 1,000 tool results is in the DOM.
      expect(list?.querySelectorAll('[data-slot="activity-tool"]').length).toBe(0);
      expect(list?.textContent).not.toContain("x".repeat(2000));
      const settled = commits.length;
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(commits.slice(settled), "no ThreadList commit while idle").toEqual([]);
    } finally {
      vi.useRealTimers();
      delete READS["/api/coordinator/messages"];
    }
  },
  LONG_THREAD_TIMEOUT_MS,
);

test(
  "a token re-renders only the streaming row, not the 2,500-item thread (MET-1025)",
  async () => {
    serveThread([
      ...longThread(2500),
      item({ seq: 2501, type: "user", turnId: "live", text: "Go" }),
    ]);
    try {
      await render(<CoordinatorThread />);
      await flush();
      pushFrame("coordinator.delta", { turnId: "live", text: "Checking" });
      await flush();
      const groups = () => [
        ...document.querySelectorAll('[data-slot="coordinator-thread-list"] [data-row-key]'),
      ];
      const before = groups();
      const builds = rowBuilds.count;
      pushFrame("coordinator.delta", { turnId: "live", text: " the board." });
      await flush();
      for (const text of [" One", " two", " three."]) {
        pushFrame("coordinator.delta", { turnId: "live", text });
        await flush();
      }
      // The deltas rebuild the streaming tail only: the durable rows are never built again.
      expect(rowBuilds.count, "no full row build for a delta").toBe(builds);
      const after = groups();
      // Every row keeps its node; the streaming text grows in place.
      expect(after.length).toBe(before.length);
      expect(after.every((node, i) => node === before[i])).toBe(true);
      expect(document.querySelector('[data-slot="coordinator-streaming"]')?.textContent).toBe(
        "Checking the board. One two three.",
      );
    } finally {
      delete READS["/api/coordinator/messages"];
    }
  },
  LONG_THREAD_TIMEOUT_MS,
);

test("a send waiting for its echo makes at most one reconcile read per second (MET-1025)", async () => {
  serveThread(longThread(200));
  const reads: number[] = [];
  const base = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/coordinator/messages?after=")) reads.push(Date.now());
    return base(input, init);
  });
  try {
    await render(<CoordinatorThread />);
    await flush();
    vi.useFakeTimers();
    const tick = (ms: number) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
    // The 202 names seq 300; its echo never comes, so the send stays unconfirmed.
    postAnswer = { status: 202, body: { messageId: "m-wait", turnId: "t-wait", seq: 300 } };
    const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
    if (area === null) throw new Error("the composer textarea is missing");
    type(area, "Check the board");
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await tick(0);
    const start = Date.now();
    // 50 deltas in the next second, with a few durable events among them.
    for (let i = 0; i < 50; i += 1) {
      pushFrame("coordinator.delta", { turnId: "t-wait", text: `token ${i} ` });
      if (i % 10 === 5) {
        pushFrame(
          "coordinator.tool",
          item({
            seq: 201 + i,
            type: "tool",
            turnId: "t-wait",
            callId: `w${i}`,
            tool: "Read",
            args: "a.ts",
            status: "running",
          }),
        );
      }
      await tick(19);
    }
    const inSecond = reads.filter((at) => at >= start && at < start + 1000);
    expect(inSecond.length).toBeLessThanOrEqual(1);
    expect(reads.length, "the send's own read ran").toBeGreaterThanOrEqual(1);
    // The trailing read still runs once the window closes.
    const before = reads.length;
    await tick(1_000);
    expect(reads.length).toBe(before + 1);
  } finally {
    vi.useRealTimers();
    postAnswer = undefined;
    delete READS["/api/coordinator/messages"];
  }
});

test("Show earlier loads the older segment above, keeps the row in view, and retries a failure (MET-1025)", async () => {
  // Three segments: 1-20, a compaction at 21 opening 21-40, a compaction at 41 opening 41-60.
  const all = longThread(60, 0).map((entry) =>
    entry.seq === 21 || entry.seq === 41
      ? item({ seq: entry.seq, id: `long-${entry.seq}`, type: "compaction", summary: "Summary." })
      : entry,
  );
  let failNext = false;
  const urls: string[] = [];
  const base = fetchStub;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/coordinator/messages?") && init?.method === undefined) {
      urls.push(url);
      const query = new URLSearchParams(url.slice(url.indexOf("?") + 1));
      if (query.get("window") === "latest") {
        return json({ threadId: "demo", version: 1, items: all.slice(40), earlier: true });
      }
      const before = Number(query.get("before"));
      if (failNext) {
        failNext = false;
        return json({ error: "internal", message: "the daemon hiccuped" }, 500);
      }
      const start = before === 41 ? 20 : 0;
      return json({
        threadId: "demo",
        version: 1,
        items: all.slice(start, before - 1),
        earlier: start > 0,
      });
    }
    return base(input, init);
  });
  // Rows lay out 100 px apart from the top of the scroller, which scrolls them up.
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const list = document.querySelector<HTMLElement>('[data-slot="coordinator-thread-list"]');
      const rows = [...(list?.querySelectorAll<HTMLElement>("[data-anchor-key]") ?? [])];
      const index = rows.indexOf(this);
      // The error line above the rows pushes them 24 px down.
      const alert = list?.querySelector('[data-slot="coordinator-earlier"] [role="alert"]')
        ? 24
        : 0;
      const top = index === -1 ? 0 : index * 100 + alert - (list?.scrollTop ?? 0);
      return {
        top,
        bottom: top + (index === -1 ? 0 : 100),
        left: 0,
        right: 0,
        width: 0,
        height: 100,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
  try {
    await render(<CoordinatorThread />);
    await flush();
    expect(urls[0]).toContain("window=latest");
    const list = document.querySelector<HTMLElement>('[data-slot="coordinator-thread-list"]');
    if (list === null) throw new Error("the thread is missing");
    Object.defineProperties(list, { scrollHeight: { value: 5000 }, clientHeight: { value: 300 } });
    // The window starts at its compaction record: its divider is the first row.
    expect(list.querySelector("[data-row-key]")?.getAttribute("data-row-key")).toBe("long-41");
    const button = () =>
      list.querySelector<HTMLButtonElement>('[data-slot="coordinator-earlier-button"]');
    expect(button()?.textContent).toBe("Show earlier messages");
    // The owner scrolled to the top; the first row sits at the top edge.
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    const rowsBefore = list.querySelectorAll("[data-anchor-key]").length;
    button()?.focus();
    await act(async () => button()?.click());
    await flush();
    expect(urls.at(-1)).toContain("before=41");
    const rowsAfter = list.querySelectorAll("[data-anchor-key]").length;
    expect(rowsAfter).toBeGreaterThan(rowsBefore);
    // The row that was in view is still where it was: the older rows sit above it.
    expect(list.scrollTop).toBe((rowsAfter - rowsBefore) * 100);
    expect(list.querySelector("[data-row-key]")?.getAttribute("data-row-key")).toBe("long-21");
    expect(document.activeElement).toBe(button());

    // The next read fails: the same button reads Retry, with the reason beside it.
    failNext = true;
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    await act(async () => button()?.click());
    await flush();
    expect(button()?.textContent).toBe("Retry");
    // A failed read adds no rows: the scroll stays, so Retry and its reason stay in view.
    expect(list.scrollTop).toBe(0);
    const alertLine = list.querySelector('[data-slot="coordinator-earlier"] [role="alert"]');
    expect(button()?.getAttribute("aria-describedby")).toBe(alertLine?.id);
    expect(button()?.getAttribute("data-state")).toBe("error");
    expect(
      list.querySelector('[data-slot="coordinator-earlier"] [role="alert"]')?.textContent,
    ).toContain("Could not load earlier messages.");
    expect(document.activeElement).toBe(button());
    // Retry reads the same segment; it is the first, so the control goes.
    await act(async () => button()?.click());
    await flush();
    expect(urls.at(-1)).toContain("before=21");
    expect(button()).toBeNull();
    // The start marker takes the button's place and its focus: a visible target (review R9).
    const marker = list.querySelector<HTMLElement>('[data-slot="coordinator-start"]');
    expect(marker?.textContent).toBe("Start of the conversation");
    expect(document.activeElement).toBe(marker);
    expect(marker?.className).toContain("focus-visible:ring-2");
    expect(list.querySelector("[data-row-key]")?.getAttribute("data-row-key")).not.toBe("long-21");
  } finally {
    rect.mockRestore();
  }
});

// --- review follow-ups (MET-1025 R2, R3) ---------------------------------------

/**
 * Serves `all` like the daemon's windowed reads: `window=latest` from the last compaction
 * record (with the open questions before it), `before` the segment above a seq.
 */
function serveSegments(all: CoordinatorItem[], open: CoordinatorItem[] = []): string[] {
  const urls: string[] = [];
  const base = fetchStub;
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const lastCompaction = (end: number) =>
    Math.max(
      0,
      all.slice(0, end).findLastIndex((entry) => entry.type === "compaction"),
    );
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/coordinator/messages?") && init?.method === undefined) {
      urls.push(url);
      const query = new URLSearchParams(url.slice(url.indexOf("?") + 1));
      if (query.get("window") === "latest") {
        const start = lastCompaction(all.length);
        const kept = open.filter((entry) => entry.seq < (all[start]?.seq ?? 0));
        return json({
          threadId: "demo",
          version: 1,
          items: [...kept, ...all.slice(start)],
          earlier: start > 0,
        });
      }
      if (query.has("before")) {
        const end = all.findIndex((entry) => entry.seq >= Number(query.get("before")));
        const stop = end === -1 ? all.length : end;
        const start = lastCompaction(stop);
        return json({
          threadId: "demo",
          version: 1,
          items: all.slice(start, stop),
          earlier: start > 0,
        });
      }
      const after = Number(query.get("after") ?? 0);
      return json({ threadId: "demo", version: 1, items: all.filter((e) => e.seq > after) });
    }
    return base(input, init);
  });
  return urls;
}

/** Two segments: 1-20, then a compaction at 21 opening 21-40. */
function twoSegments(): CoordinatorItem[] {
  return longThread(40).map((entry) =>
    entry.seq === 21
      ? item({ seq: 21, id: "long-21", type: "compaction", summary: "Summary." })
      : entry,
  );
}

test("a Show earlier prepend never confirms a waiting send by its text; a failed POST keeps its Retry (review R2)", async () => {
  // The older segment holds an owner message with the same words as the new send.
  const all = twoSegments().map((entry) =>
    entry.seq === 11 ? item({ ...entry, type: "user", text: "Same words" }) : entry,
  );
  serveSegments(all);
  let release!: () => void;
  postGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  postAnswer = { status: 500, body: { error: "internal", message: "The daemon fell over." } };
  try {
    await render(<CoordinatorThread />);
    await flush();
    const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
    if (area === null) throw new Error("the composer textarea is missing");
    type(area, "Same words");
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    // The POST waits for its answer while Show earlier brings in the older segment.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-slot="coordinator-earlier-button"]')
        ?.click();
    });
    await flush();
    expect(document.querySelector('[data-row-key="long-11"]')?.textContent).toBe("Same words");
    // The POST fails: the send still has its own bubble, marked failed, with Retry.
    await act(async () => release());
    await flush();
    const retry = document.querySelector('[data-slot="coordinator-retry"]');
    expect(retry?.textContent).toBe("Retry");
  } finally {
    postGate = undefined;
    postAnswer = undefined;
  }
});

test("Show earlier keeps an open question in place when the prepend changes its group (review R3)", async () => {
  // An open question from the older segment is kept above the window, as the first row.
  const question = questionItem({ seq: 13, id: "long-13" });
  const all = twoSegments().map((entry) => (entry.seq === 13 ? question : entry));
  serveSegments(all, [question]);
  // Each anchor element lays out 100 px below the one before it, scrolled by the list.
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const list = document.querySelector<HTMLElement>('[data-slot="coordinator-thread-list"]');
      const rows = [...(list?.querySelectorAll<HTMLElement>("[data-anchor-key]") ?? [])];
      const index = rows.indexOf(this);
      const top = index === -1 ? 0 : index * 100 - (list?.scrollTop ?? 0);
      return {
        top,
        bottom: top + (index === -1 ? 0 : 100),
        left: 0,
        right: 0,
        width: 0,
        height: 100,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
  try {
    await render(<CoordinatorThread />);
    await flush();
    const list = document.querySelector<HTMLElement>('[data-slot="coordinator-thread-list"]');
    if (list === null) throw new Error("the thread is missing");
    Object.defineProperties(list, { scrollHeight: { value: 9000 }, clientHeight: { value: 300 } });
    const first = list.querySelector<HTMLElement>("[data-row-key]");
    // Before: the question is alone in the group above the divider, at the top edge.
    expect(first?.querySelector('[data-question-card="long-13"]')).not.toBeNull();
    const groupKey = first?.getAttribute("data-row-key");
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    const card = () => list.querySelector<HTMLElement>('[data-anchor-key="long-13"]');
    expect(card()?.getBoundingClientRect().top).toBe(0);
    await act(async () => {
      list.querySelector<HTMLButtonElement>('[data-slot="coordinator-earlier-button"]')?.click();
    });
    await flush();
    // After: the question joined the turn it was asked in, under another group key...
    expect(list.querySelector(`[data-row-key="${groupKey}"]`)).toBeNull();
    // ...and it is still at the top edge: the content above it did not push it down.
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(card()?.getBoundingClientRect().top).toBe(0);
  } finally {
    rect.mockRestore();
  }
});

test("the reconcile for a send accepted at seq 1 reads after=0, not the window, so a compaction never hides its echo (review R6)", async () => {
  const all: CoordinatorItem[] = [];
  const urls = serveSegments(all);
  // The 202 binds the send to seq 1; its live echo never comes.
  postAnswer = { status: 202, body: { messageId: "m-first", turnId: "t-first", seq: 1 } };
  try {
    await render(<CoordinatorThread />);
    await flush();
    expect(urls[0]).toContain("window=latest");
    // By the time the reconcile reads, a compaction record follows the message.
    all.push(
      item({ seq: 1, id: "m-first", type: "user", turnId: "t-first", text: "First words" }),
      item({ seq: 2, id: "c-2", type: "compaction", summary: "Summary." }),
    );
    const area = document.querySelector<HTMLTextAreaElement>('[data-slot="coordinator-input"]');
    if (area === null) throw new Error("the composer textarea is missing");
    type(area, "First words");
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await flush();
    await flush();
    expect(urls).toContain("/api/coordinator/messages?after=0");
    // The echo confirmed the send: the bubble is no longer the muted pending one.
    const bubbles = [...document.querySelectorAll('[data-owner="true"]')];
    expect(bubbles.length).toBe(1);
    expect(bubbles[0]?.querySelector("p")?.className).not.toContain("text-muted-foreground");
  } finally {
    postAnswer = undefined;
  }
});

test("a topic thread reads and sends with its id, and a 409 busy names the running thread", async () => {
  postAnswer = {
    status: 409,
    body: {
      error: "busy",
      message: "A coordinator chat turn is running.",
      fields: { threadId: "t-other" },
    },
  };
  const names: Record<string, string> = { "t-other": "Release notes" };
  await render(
    <CoordinatorThread
      describeBusy={(runningId) =>
        `A turn is running in ${names[runningId ?? ""] ?? "another thread"}. Send again when it ends.`
      }
      mainId="main-id"
      threadId="t-here"
      variant="view"
    />,
  );
  await flush();
  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  if (area === null) throw new Error("the composer textarea is missing");
  type(area, "Draft the release notes");
  await act(async () => {
    area.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  await flush();
  const sent = posts.find((p) => p.url.endsWith("/api/coordinator/messages"));
  expect((sent?.body as { threadId?: string } | undefined)?.threadId).toBe("t-here");
  // The composer's inline line names the running thread, not a bare busy.
  const form = document.querySelector('[data-slot="coordinator-composer"]');
  expect(form?.textContent).toContain("A turn is running in Release notes.");
});

test("events of another thread stay out, and Main's id counts as Main", async () => {
  await render(<CoordinatorThread mainId="main-id" variant="view" />);
  await flush();
  await act(async () => {
    pushFrame("coordinator.message", {
      v: 1,
      seq: 40,
      id: "x40",
      at: at(0),
      turnId: "tx",
      type: "assistant",
      text: "Topic-only line.",
      threadId: "t-other",
    });
    pushFrame("coordinator.message", {
      v: 1,
      seq: 41,
      id: "x41",
      at: at(0),
      turnId: "ty",
      type: "assistant",
      text: "Main stamped line.",
      threadId: "main-id",
    });
  });
  await flush();
  const thread = document.querySelector('[data-slot="coordinator-thread"]')?.textContent ?? "";
  expect(thread).not.toContain("Topic-only line.");
  expect(thread).toContain("Main stamped line.");
});

test("an archived thread stays readable, its composer is off, and Unarchive acts", async () => {
  let unarchived = 0;
  await render(
    <CoordinatorThread
      archived={{ name: "Old migration", busy: false, onUnarchive: () => unarchived++ }}
      threadId="t-old"
      variant="view"
    />,
  );
  await flush();
  // The thread's items still render.
  expect(document.querySelector('[data-slot="coordinator-thread"]')?.textContent).toContain(
    "sits in Ready",
  );
  const area = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-slot="coordinator-input"]',
  );
  expect(area?.disabled).toBe(true);
  expect(area?.placeholder).toBe("This thread is archived");
  const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
  expect(send?.disabled).toBe(true);
  const banner = document.querySelector('[data-slot="thread-archived"]');
  expect(banner?.textContent).toContain("Old migration is archived");
  await act(async () => {
    banner?.querySelector("button")?.click();
  });
  expect(unarchived).toBe(1);
});

// --- MET-1068: one avatar per turn, the density switch, the phone header, reduced motion ---

test("the coordinator avatar shows once per turn: a steered message keeps the turn's one avatar", async () => {
  READS["/api/coordinator/messages"] = {
    threadId: "demo",
    version: 1,
    items: [
      item({ seq: 1, type: "user", text: "Check MET-46." }),
      item({ seq: 2, type: "turn", state: "started" }),
      item({ seq: 3, type: "assistant", text: "Reading MET-46." }),
      item({ seq: 4, type: "user", text: "Also MET-9.", delivery: "steered" }),
      item({ seq: 5, type: "assistant", text: "MET-9 is in Review." }),
      item({ seq: 6, type: "turn", state: "ended" }),
      item({ seq: 7, type: "user", text: "Thanks.", turnId: "t2" }),
      item({ seq: 8, type: "turn", state: "started", turnId: "t2" }),
      item({ seq: 9, type: "assistant", text: "Done.", turnId: "t2" }),
      item({ seq: 10, type: "turn", state: "ended", turnId: "t2" }),
    ],
  };
  await render(<CoordinatorThread variant="view" />);
  await flush();
  const gutters = [...document.querySelectorAll('[data-slot="coordinator-gutter"]')];
  expect(gutters).toHaveLength(3);
  // Turn 1 owns two groups and one avatar; turn 2 has its own.
  expect(
    gutters.map((g) => g.querySelector('[data-slot="agent-avatar"], img, svg') !== null),
  ).toEqual([true, false, true]);
});

test("the density switch picks Summary or Full, matches Ctrl O, and persists", async () => {
  localStorage.removeItem("harnessd.coordinator.density");
  await render(<CoordinatorThread variant="view" />);
  await flush();
  const radio = (id: string) =>
    document.querySelector<HTMLInputElement>(
      `[data-slot="coordinator-density"] [data-density="${id}"]`,
    );
  expect(radio("summary")?.checked).toBe(true);
  await act(async () => {
    radio("full")?.click();
  });
  await flush();
  expect(localStorage.getItem("harnessd.coordinator.density")).toBe("full");
  expect(radio("full")?.checked).toBe(true);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", ctrlKey: true, bubbles: true }));
  });
  await flush();
  expect(radio("summary")?.checked).toBe(true);
  expect(localStorage.getItem("harnessd.coordinator.density")).toBe("summary");
  localStorage.removeItem("harnessd.coordinator.density");
});

test("under 768 px the chat header is one line: the 28 px avatar, the trigger, the state word, Stop", async () => {
  await render(
    <CoordinatorThread threadMenu={<button type="button">Main</button>} variant="view" />,
  );
  await flush();
  const head = document.querySelector<HTMLElement>('[data-slot="coordinator-head"]');
  // No wrap below md: one row. The name block steps out; the state word stays beside a lamp.
  expect(head?.className).not.toMatch(/(^| )flex-wrap( |$)/);
  expect(head?.querySelector("[data-coordinator-name]")?.parentElement?.className).toContain(
    "max-md:hidden",
  );
  const state = head?.querySelector('[data-slot="coordinator-head-state"]');
  expect(state?.className).toContain("md:hidden");
  // Phones hear a state change too (MET-1068 audit).
  expect(state?.getAttribute("aria-live")).toBe("polite");
  expect(state?.textContent?.trim()).not.toBe("");
  expect(head?.querySelector('[data-slot="coordinator-density"]')?.className).toContain(
    "max-md:hidden",
  );
});

test("reduced motion shows each end state at once: every chat motion is a token and stops", async () => {
  // happy-dom draws no frames, so the check is the page rule plus the markup's own classes:
  // each entrance has motion-reduce:animate-none, and each duration is a motion token.
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(block).toContain("animation-duration: 0.01ms !important");
  expect(block).toContain("transition-duration: 0.01ms !important");
  await render(<CoordinatorThread variant="view" />);
  await flush();
  const thread = document.querySelector('[data-slot="coordinator-thread"]');
  const classes = [...(thread?.querySelectorAll<HTMLElement>("[class]") ?? [])].map(
    (el) => el.getAttribute("class") ?? "",
  );
  for (const cls of classes) {
    if (/(^| )animate-chat-entry( |$)/.test(cls))
      expect(cls).toContain("motion-reduce:animate-none");
    // A raw duration (duration-150) is off the scale: only the motion tokens.
    expect(cls).not.toMatch(/(^| )duration-[1-9]/);
  }
  // The thread rendered its rows, so the audit read real markup, not an empty shell.
  expect(thread?.querySelector('[data-slot="coordinator-group"]')).not.toBeNull();
});
