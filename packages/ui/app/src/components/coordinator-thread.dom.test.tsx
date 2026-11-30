// The coordinator chat's DOM tests (MET-313): the composer's key rule, the thread's
// rendering (markdown, tool cards, compaction, pending), the issue and PR links, and the
// Stop and Retry paths. The daemon is stubbed like App.dom.test.tsx: fixed JSON for the
// reads, a stream the tests push frames into, and bodies captured for the writes.
import type { CoordinatorAnswerItem, CoordinatorItem } from "@harnessd/shared";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CoordinatorComposer, coordinatorHarnessOptions } from "./coordinator-composer.tsx";
import { CoordinatorThread, OPEN_ISSUE_EVENT } from "./coordinator-thread.tsx";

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
          models: { kind: "cli", argv: ["models"] },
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
          models: { kind: "none" },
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
  "/api/harnesses/claude-code/models": { models: ["claude-sonnet-4-5"] },
};

let posts: Array<{ url: string; body: unknown }> = [];
let postAnswer: { status: number; body: unknown } | undefined;
/** When set, POST answers are held until the test releases them (review R2's race). */
let postGate: Promise<void> | undefined;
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
  return new Response(JSON.stringify(thread ?? {}), {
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
    value: { harness: "claude-code" as const, model: "" },
    harnesses: ["claude-code"] as const,
    ready: true,
    models: [] as const,
    modelsReady: true,
    onHarness,
    onModel: () => undefined,
  };
  await render(
    <CoordinatorComposer
      onSend={onSend}
      onStop={() => undefined}
      pickers={pickers}
      running={false}
    />,
  );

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

test("the coordinator may run only the read-only harnesses its cards name (D-059)", () => {
  const capabilities = new Map([
    ["claude-code", { readOnly: true }],
    ["codex", { readOnly: false }],
    ["opencode", { readOnly: true }],
  ]);
  expect(coordinatorHarnessOptions(capabilities)).toEqual(["claude-code", "opencode"]);
});

test("the same callId in two different turns renders two cards (QA C1)", async () => {
  await render(<CoordinatorThread />);
  // The seeded card (turn t1) and the second turn's move with the reused call id stay
  // two distinct completed ctl calls, each with its own result.
  const cards = document.querySelectorAll('[data-slot="coordinator-tool-card"]');
  expect(cards.length).toBe(2);
  const first = cards[0];
  const second = cards[1];
  expect(first?.getAttribute("data-call-id")).toBe("call-1");
  expect(second?.getAttribute("data-call-id")).toBe("call-1");
  expect(first?.textContent).toContain("harnessd ctl issue show MET-46");
  expect(second?.textContent).toContain("harnessd ctl issue move MET-46");
});

test("the thread renders the exchange: markdown, tool card, compaction divider", async () => {
  await render(<CoordinatorThread />);

  // The header is the teammate: avatar, name, role.
  expect(document.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
  expect(document.querySelector("[data-coordinator-role]")?.textContent).toBe("coordinator");

  // The owner's message and the coordinator's markdown reply.
  const list = document.querySelector('[data-slot="coordinator-thread-list"]');
  expect(list?.textContent).toContain("What is MET-46 waiting on?");
  expect(list?.querySelector("strong")?.textContent).toBe("MET-46");

  // The tool card is collapsed by default: the toggle reads closed.
  const card = document.querySelector('[data-slot="coordinator-tool-card"]');
  expect(card?.getAttribute("data-status")).toBe("done");
  expect(card?.textContent).toContain("harnessd ctl issue show MET-46");
  const open = card?.querySelector<HTMLButtonElement>("button[aria-expanded]");
  expect(open?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    open?.click();
  });
  const expanded = document.querySelector('[data-slot="coordinator-tool-card"]');
  expect(expanded?.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(expanded?.textContent).toContain("PR: https://github.com/demo/harnessd/pull/46");
  expect(expanded?.textContent).toContain('"command"');

  // The finished exchange is no live call: no spinner.
  expect(document.querySelector('[data-slot="spinner"]')).toBeNull();
});

test("a collapsed card and a collapsed summary keep their links out of the tab order (review R3)", async () => {
  await render(<CoordinatorThread />);

  // The tool card: the details (with their issue buttons and PR links) are inert while
  // the card is collapsed, and focusable once it expands.
  const card = document.querySelector('[data-slot="coordinator-tool-card"]');
  const details = card?.querySelector("[inert]");
  expect(details).not.toBeNull();
  expect(details?.querySelector('a[target="_blank"]')).not.toBeNull();
  await act(async () => {
    card?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
  });
  const expanded = document.querySelector('[data-slot="coordinator-tool-card"]');
  expect(expanded?.querySelector("[inert]")).toBeNull();
  const pr = expanded?.querySelector<HTMLAnchorElement>('a[target="_blank"]');
  expect(pr).not.toBeNull();
  await act(async () => {
    pr?.focus();
  });
  expect(document.activeElement).toBe(pr);

  // The compaction divider: same rule for the summary's markdown links.
  const compaction = document.querySelector('[data-slot="coordinator-compaction"]');
  const collapsedSummary = compaction?.querySelector("[inert]");
  expect(collapsedSummary).not.toBeNull();
  expect(collapsedSummary?.querySelector("a")).not.toBeNull();
  await act(async () => {
    compaction?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
  });
  const openedSummary = document.querySelector('[data-slot="coordinator-compaction"]');
  expect(openedSummary?.querySelector("[inert]")).toBeNull();
});

test("a tool card links each MET key to the issue detail and each PR url to a new tab", async () => {
  await render(<CoordinatorThread />);
  const opened: string[] = [];
  const onSignal = (event: Event) => {
    opened.push((event as CustomEvent<{ key: string }>).detail.key);
  };
  addEventListener(OPEN_ISSUE_EVENT, onSignal);
  try {
    const card = document.querySelector('[data-slot="coordinator-tool-card"]');
    await act(async () => {
      card?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
    });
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
    // returns both owner messages and confirms both sends.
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

  // A turn with no end record runs: Send is off, Stop shows, the avatar rings.
  expect(document.querySelector('button[aria-label="Send"]')).toBeNull();
  const stop = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Stop the coordinator\'s turn"]',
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

test("a tool call streams as a live card and settles when the turn ends", async () => {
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
    args: { command: "harnessd ctl issue move MET-46 --state 'In Progress'" },
    status: "running",
  });
  await flush();
  let card = [...document.querySelectorAll('[data-slot="coordinator-tool-card"]')].find(
    (c) => c.getAttribute("data-call-id") === "call-2",
  );
  expect(card?.getAttribute("data-status")).toBe("running");
  expect(card?.querySelector('[data-slot="spinner"]')).not.toBeNull();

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
  card = [...document.querySelectorAll('[data-slot="coordinator-tool-card"]')].find(
    (c) => c.getAttribute("data-call-id") === "call-2",
  );
  expect(card?.getAttribute("data-status")).toBe("interrupted");
  expect(card?.querySelector('[data-slot="spinner"]')).toBeNull();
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
