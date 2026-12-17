// Settings → Harnesses shows each harness's live limit (MET-353): the windows with their
// percent and reset time, a hold as "Limited until", a failed read, a harness with no
// read source, and Recheck reading it again. The daemon is stubbed with fixed JSON.
// MET-400: End hold on a held card (button, keyboard, toasts), the per-fact Recheck panel,
// Recheck all in the header, and the palette commands the page registers.

import type { HarnessLimits, RecheckAnswer, RecheckFact, RecheckFactId } from "@harnessd/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toast } from "../../components/ui/toast.tsx";
import type { ViewCommand } from "../../lib/commands.ts";
import { resetClock } from "../../lib/limits.ts";
import { expectReducedMotion } from "../../lib/motion-check.ts";
import type { ShellContext } from "../../lib/route.ts";
import { type Detail, DetailPaneProvider } from "../../shell/DetailPane.tsx";
import { Harnesses } from "./Harnesses.tsx";

const hour = 3_600_000;
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

const ok = (id: string) => ({ id, state: "ok", detail: "ok", fix: "" });
const card = (id: string, name: string) => ({
  id,
  name,
  required: true,
  bin: null,
  checks: [
    { ...ok(`harness.${id}.cli`), detail: `1.0.0 (/bin/${id})` },
    { ...ok(`harness.${id}.auth`), detail: "signed in" },
    ok(`harness.${id}.version`),
    ok(`harness.${id}.worktree_write`),
  ],
  commands: { install: "", update: "", signin: "" },
  job: null,
});

/** A card whose CLI the checks could not find (review R3). */
const missingCard = (id: string, name: string) => ({
  ...card(id, name),
  checks: [
    {
      id: `harness.${id}.cli`,
      state: "missing",
      detail: `${id} is not on PATH`,
      fix: "Install it.",
    },
    {
      id: `harness.${id}.auth`,
      state: "missing",
      detail: "not checked",
      fix: "Fix the cli first.",
    },
  ],
  commands: { install: `npm install -g @${id}/cli`, update: "", signin: "" },
});

/** The daemon's npm install command for Grok Build, which its Install action runs (D-108). */
const GROK_INSTALL = "npm install -g @xai-official/grok";

/** A found card whose sign-in check failed. */
const signedOutCard = (id: string, name: string) => {
  const base = card(id, name);
  return {
    ...base,
    checks: base.checks.map((check) =>
      check.id === `harness.${id}.auth`
        ? { ...check, state: "fail", detail: "not signed in" }
        : check,
    ),
  };
};

const CODEX_RESET = ahead(2 * hour);
const WEEK_RESET = ahead(5 * 24 * hour);
const HOLD_UNTIL = ahead(3 * hour);

/** One fact of a Recheck answer. */
const fact = (
  fact: RecheckFactId,
  state: RecheckFact["state"],
  detail: string,
  changed = false,
): RecheckFact => ({ fact, state, detail, changed });

let limits: Record<string, HarnessLimits | "fail">;
let limitReads: string[];
/** POST /api/harnesses/<id>/hold/end: the answer, the calls, and what the GET limits lose. */
let holdEnd: "ended" | "no_hold" | "fail";
let holdEndCalls: string[];
let endedHolds: string[];
/** POST /api/harnesses/<id>/install: the harness ids the card's Install action called. */
let installCalls: string[];
/** POST /api/harnesses/<id>/recheck: the answers, the calls, and a gate for the in-flight state. */
let recheckAnswers: Record<string, RecheckAnswer | "fail">;
let recheckCalls: string[];
let recheckGate: Promise<void> | undefined;
let toasts: Array<{ title?: unknown; type?: string; description?: unknown }>;
let offToast: () => void = () => undefined;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let harnessReads = 0;
let cardJobs: Record<string, unknown> = {};
/** Saved binary paths per harness id, as GET /api/harnesses answers them. */
let harnessBins: Record<string, string | null> = {};
/** POST /api/harnesses/<id>/path calls, in order. */
let pathPosts: Array<{ id: string; path: string | null }> = [];
let actionPosts: string[] = [];
let postGates: Record<string, Promise<void>> = {};
let postJobs: Record<string, unknown> = {};

function defaults(): Record<string, HarnessLimits | "fail"> {
  return {
    codex: {
      source: true,
      read: {
        windows: [
          { usedPercent: 37, windowMinutes: 300, resetsAt: CODEX_RESET },
          { usedPercent: 92, windowMinutes: 10080, resetsAt: WEEK_RESET },
        ],
      },
    },
    "claude-code": {
      source: true,
      read: {
        windows: [
          {
            usedPercent: 100,
            windowMinutes: 300,
            label: "Current session",
            resetsAt: HOLD_UNTIL,
          },
        ],
      },
      hold: { until: HOLD_UNTIL },
    },
    opencode: { source: false },
    antigravity: { source: false },
    grok: { source: false },
  };
}

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (path.includes("/api/events")) {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  const limit = /^\/api\/harnesses\/([^/]+)\/limits$/.exec(path)?.[1];
  if (limit !== undefined) {
    limitReads.push(limit);
    const raw = limits[limit];
    // After the hold was ended by hand, the GET answers with no hold in force.
    const answer =
      raw !== "fail" && raw !== undefined && endedHolds.includes(limit)
        ? { source: raw.source, ...(raw.read ? { read: raw.read } : {}) }
        : raw;
    if (answer === "fail") return json({ error: "internal", message: "daemon away" }, 502);
    return json(answer ?? { source: false });
  }
  const pathId = /^\/api\/harnesses\/([^/]+)\/path$/.exec(path)?.[1];
  if (pathId !== undefined && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { path: string | null };
    pathPosts.push({ id: pathId, path: body.path });
    harnessBins[pathId] = body.path;
    return json({ bin: body.path });
  }
  const holdEndId = /^\/api\/harnesses\/([^/]+)\/hold\/end$/.exec(path)?.[1];
  if (holdEndId !== undefined) {
    holdEndCalls.push(holdEndId);
    if (holdEnd === "fail") return json({ error: "internal", message: "daemon away" }, 502);
    if (holdEnd === "no_hold") return json({ harness: holdEndId, ended: false, reason: "no_hold" });
    endedHolds.push(holdEndId);
    return json({ harness: holdEndId, ended: true, hold: null, endedAt: ahead(0) });
  }
  const installId = /^\/api\/harnesses\/([^/]+)\/install$/.exec(path)?.[1];
  if (installId !== undefined) {
    installCalls.push(installId);
    return json({
      id: "job-install",
      harness: installId,
      action: "install",
      command: GROK_INSTALL,
      state: "running",
      lines: [],
      startedAt: new Date().toISOString(),
    });
  }
  const actionPath = /^\/api\/harnesses\/([^/]+)\/(update|signin)$/.exec(path);
  if (actionPath !== null && init?.method === "POST") {
    actionPosts.push(path);
    const gate = postGates[path];
    if (gate !== undefined) await gate;
    const configured = postJobs[path];
    if (configured !== undefined) return json(configured);
    const id = actionPath[1] as string;
    const action = actionPath[2] as "update" | "signin";
    return json({
      id: `job-${action}-${id}`,
      harness: id,
      action,
      command: action === "update" ? `${id} update` : `${id} login`,
      state: "running",
      lines: [],
      startedAt: new Date().toISOString(),
    });
  }
  const recheckId = /^\/api\/harnesses\/([^/]+)\/recheck$/.exec(path)?.[1];
  if (recheckId !== undefined) {
    recheckCalls.push(recheckId);
    if (recheckGate !== undefined) await recheckGate;
    const answer = recheckAnswers[recheckId];
    if (answer === "fail") return json({ error: "internal", message: "daemon away" }, 502);
    return json(answer ?? { facts: [] });
  }
  if (path === "/api/harnesses") {
    harnessReads += 1;
    const antigravityCommands = {
      install: "",
      update: "agy update",
      signin: "agy login --no-browser",
    };
    const claude = missingChecks.includes("claude-code")
      ? missingCard("claude-code", "Claude Code")
      : signedOutChecks.includes("claude-code")
        ? signedOutCard("claude-code", "Claude Code")
        : card("claude-code", "Claude Code");
    const codex = missingChecks.includes("codex")
      ? missingCard("codex", "Codex")
      : signedOutChecks.includes("codex")
        ? signedOutCard("codex", "Codex")
        : card("codex", "Codex");
    const cards = [
      claude,
      codex,
      missingChecks.includes("opencode")
        ? missingCard("opencode", "OpenCode")
        : card("opencode", "OpenCode"),
      {
        ...(signedOutChecks.includes("antigravity")
          ? signedOutCard("antigravity", "Antigravity")
          : card("antigravity", "Antigravity")),
        commands: antigravityCommands,
      },
      missingChecks.includes("grok")
        ? {
            ...missingCard("grok", "Grok"),
            commands: { ...missingCard("grok", "Grok").commands, install: GROK_INSTALL },
          }
        : signedOutChecks.includes("grok")
          ? {
              ...signedOutCard("grok", "Grok"),
              commands: { install: "", update: "grok update", signin: "grok login" },
            }
          : card("grok", "Grok"),
    ];
    return json({
      harnesses: cards.map((c) => ({
        ...c,
        bin: c.id in harnessBins ? harnessBins[c.id] : c.bin,
        job: cardJobs[c.id] ?? c.job ?? null,
      })),
    });
  }
  if (path === "/api/setup/opencode/providers") return json({ providers: [] });
  return json({});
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
/** Harness ids whose GET /api/harnesses checks come back missing: the CLI is not on PATH. */
let missingChecks: string[] = [];
/** Harness ids whose GET /api/harnesses card is found but not signed in. */
let signedOutChecks: string[] = [];
/** Every detail the page opened through the stub pane provider, in order. */
let opened: Detail[] = [];

/**
 * The Harnesses page inside a stub detail pane provider (MET-1093): open() stores the Detail
 * and renders detail.render(shell) beside the page, as the shell does.
 */
function HarnessTestShell({
  onCommands,
}: {
  onCommands?: ((commands: readonly ViewCommand[]) => void) | undefined;
}) {
  const [detail, setDetail] = useState<Detail | undefined>(undefined);
  const open = (next: Detail) => {
    opened.push(next);
    setDetail(next);
  };
  return (
    <DetailPaneProvider value={{ id: detail?.id, open }}>
      <Harnesses onChecksChanged={() => undefined} setViewCommands={onCommands} />
      {detail && (
        <aside aria-labelledby="harness-test-pane-title" data-slot="harness-test-pane">
          <h2 id="harness-test-pane-title">{detail.title}</h2>
          <div data-slot="harness-test-pane-body">{detail.render({} as ShellContext)}</div>
        </aside>
      )}
    </DetailPaneProvider>
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  limits = defaults();
  limitReads = [];
  holdEnd = "ended";
  holdEndCalls = [];
  endedHolds = [];
  installCalls = [];
  recheckCalls = [];
  recheckGate = undefined;
  missingChecks = [];
  signedOutChecks = [];
  opened = [];
  harnessReads = 0;
  cardJobs = {};
  harnessBins = {};
  pathPosts = [];
  actionPosts = [];
  postGates = {};
  postJobs = {};
  // The full answer each Recheck gives; the `recheck` events are covered by the shared
  // client's own tests, so the panel's rendering reads from the answer here.
  recheckAnswers = {
    codex: {
      facts: [
        fact("cli", "ok", "codex 1.0.0"),
        fact("auth", "ok", "signed in"),
        fact("models", "ok", "gpt-5.2, gpt-5, gpt-5-codex"),
        fact("effort", "ok", "low, medium, high"),
        fact("limits", "ok", "room: 37% used"),
      ],
    },
    "claude-code": {
      facts: [
        fact("cli", "ok", "claude 1.0.0"),
        fact("auth", "ok", "signed in"),
        fact("models", "ok", "5 models", true),
        fact("effort", "warn", "no effort levels"),
        fact("limits", "warn", `held until ${HOLD_UNTIL}`),
      ],
    },
    opencode: {
      facts: [
        fact("cli", "ok", "opencode 1.0.0"),
        fact("auth", "warn", "1 provider signed in"),
        fact("models", "ok", "3 models"),
        fact("effort", "ok", "no effort levels"),
        fact("limits", "warn", `probe hit the limit, held until ${HOLD_UNTIL}`),
      ],
    },
    antigravity: {
      facts: [
        fact("cli", "ok", "agy 1.5.32"),
        fact("auth", "ok", "signed in"),
        fact("models", "ok", "2 models"),
        fact("effort", "ok", "6 effort levels"),
        fact("limits", "ok", "room: 12% used"),
      ],
    },
    grok: {
      facts: [
        fact("cli", "ok", "grok 1.0.112"),
        fact("auth", "ok", "signed in"),
        fact("models", "ok", "2 models"),
        fact("effort", "ok", "7 effort levels"),
        fact("limits", "ok", "room: 9% used"),
      ],
    },
  };
  toasts = [];
  // The manager's listener hook is intentionally private (Base UI names it " subscribe").
  offToast = toast[" subscribe"]((event) => {
    if (event.action !== "add") return;
    const { title, type, description } = event.options as {
      title?: unknown;
      type?: string;
      description?: unknown;
    };
    toasts.push({
      title,
      ...(type === undefined ? {} : { type }),
      ...(description === undefined ? {} : { description }),
    });
  });
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  offToast();
  vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Pushes one server-sent event frame through the held stream. */
async function push(type: string, data: unknown): Promise<void> {
  await act(async () => {
    stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(onCommands?: (commands: readonly ViewCommand[]) => void): Promise<void> {
  if (root) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<HarnessTestShell onCommands={onCommands} />);
  });
  await settle();
}

test("before the first limit read answers, each card shows a skeleton", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).includes("/limits")) await gate;
    return fetchStub(input);
  });
  await render();
  await openDetails("codex");
  expect(section("codex").querySelector("[data-slot=limit-loading]")).not.toBeNull();
  expect(section("codex").getAttribute("aria-busy")).toBe("true");
  release();
  await settle();
  expect(section("codex").querySelector("[data-slot=limit-loading]")).toBeNull();
});

test("while the harness list loads, a visible line says what is loading next to the skeleton (QA C1)", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (new URL(String(input), "http://x").pathname === "/api/harnesses") await gate;
    return fetchStub(input);
  });
  await render();
  const loading = container?.querySelector<HTMLElement>("[data-slot=harnesses-loading]");
  expect(loading).not.toBeNull();
  expect(loading?.getAttribute("aria-hidden")).toBeNull();
  expect(loading?.getAttribute("aria-busy")).toBe("true");
  const status = loading?.querySelector('[role="status"]');
  expect(status?.textContent).toBe("Checking the harnesses");
  release();
  await settle();
  expect(container?.querySelector("[data-slot=harnesses-loading]")).toBeNull();
});

/** The Limits section of one harness card. */
const section = (id: string): HTMLElement => {
  const el = container?.querySelector<HTMLElement>(`section[aria-labelledby="limits-${id}"]`);
  if (!el) throw new Error(`no limits section for ${id}`);
  return el;
};

test("each window shows its percent as a number and a bar, its length and its reset time", async () => {
  await render();
  const codex = (await openDetails("codex")).querySelector<HTMLElement>(
    'section[aria-labelledby="limits-codex"]',
  );
  if (!codex) throw new Error("no codex limits section");
  const rows = [...codex.querySelectorAll<HTMLElement>("[data-slot=limit-window]")];
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain("5 h window");
  expect(rows[0]?.textContent).toContain("37% used");
  expect(rows[0]?.textContent).toContain(`resets ${resetClock(CODEX_RESET, new Date())}`);
  expect(rows[1]?.textContent).toContain("7 d window");
  // The ISO time is on hover; the native meter carries the value for assistive tech.
  expect(rows[0]?.querySelector("time")?.getAttribute("title")).toBe(CODEX_RESET);
  const meter = rows[0]?.querySelector("meter");
  expect(meter?.getAttribute("value")).toBe("37");
  const fill = rows[0]?.querySelector<HTMLElement>("[data-slot=limit-fill]");
  expect(fill?.style.width).toBe("37%");
  // 92 percent turns the bar amber, as the budget meter does.
  expect(rows[1]?.querySelector("[data-slot=limit-fill]")?.className).toContain("bg-warning");
  // A labelled window keeps the CLI's own name next to its length.
  expect((await openDetails("claude-code")).textContent).toContain("Current session · 5 h");
});

test("a held harness shows 'Limited until' with the limited ring, never colour alone", async () => {
  await render();
  const claude = (await openDetails("claude-code")).querySelector<HTMLElement>(
    'section[aria-labelledby="limits-claude-code"]',
  );
  const held = claude?.querySelector<HTMLElement>("[data-slot=agent-state]");
  expect(held?.textContent).toBe(`Limited until ${resetClock(HOLD_UNTIL, new Date())}`);
  // Limited, as everywhere else in the app: cue red is only for needs you and blocked.
  expect(held?.dataset.state).toBe("limited");
  // The ISO end is on hover, as for a reset time.
  expect(held?.parentElement?.getAttribute("title")).toBe(HOLD_UNTIL);
  expect(held?.querySelector("[data-slot=agent-state-lamp]")).not.toBeNull();
  // A harness with no hold shows no lamp.
  expect(
    (await openDetails("codex")).querySelector(
      'section[aria-labelledby="limits-codex"] [data-slot=agent-state]',
    ),
  ).toBeNull();
});

test("a failed read says so and how to retry; a harness with no source says runs detect it", async () => {
  limits.codex = { source: true, read: { reason: "codex app-server timed out after 5 s" } };
  limits["claude-code"] = "fail";
  await render();
  await openDetails("codex");
  expect(section("codex").textContent).toBe(
    "LimitsCould not read the limit. codex app-server timed out after 5 s. Press Recheck to try again.",
  );
  await openDetails("claude-code");
  expect(section("claude-code").querySelector("[role=alert]")?.textContent).toMatch(
    /^Could not read the limit\. .+ Press Recheck to try again\.$/,
  );
  await openDetails("opencode");
  expect(section("opencode").textContent).toBe("LimitsLimits are detected from runs.");
});

test("opening the page reads each limit once with a skeleton; Recheck reads them again", async () => {
  await render();
  expect(limitReads.sort()).toEqual(["antigravity", "claude-code", "codex", "grok", "opencode"]);
  limits.codex = {
    source: true,
    read: { windows: [{ usedPercent: 4, windowMinutes: 300, resetsAt: CODEX_RESET }] },
  };
  const details = await openDetails("codex");
  // Hold the next limit answers, to see the loading state while the read runs.
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const plain = fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).includes("/limits")) await gate;
    return plain(input);
  });
  const recheck = buttonOf(details, "Recheck");
  await act(async () => {
    recheck.click();
  });
  // The last read stays in place while the new one runs, marked busy, so the card does not jump.
  expect(section("codex").getAttribute("aria-busy")).toBe("true");
  expect(section("codex").textContent).toContain("37% used");
  expect(section("codex").querySelector("[data-slot=limit-loading]")).toBeNull();
  release();
  await settle();
  expect(limitReads.filter((id) => id === "codex")).toHaveLength(2);
  expect(section("codex").textContent).toContain("4% used");
  expect(section("codex").getAttribute("aria-busy")).toBe("false");
});

// --- MET-400: End hold ----------------------------------------------------------------

/** The grid card of one harness on the page (never the detail pane's content). */
const gridCard = (id: string): HTMLElement => {
  const el = container?.querySelector<HTMLElement>(
    `[data-slot="harness-card"][data-harness="${id}"]`,
  );
  if (!el) throw new Error(`no grid card for ${id}`);
  return el;
};

/** Opens one harness's details in the stub pane and returns the details element. */
async function openDetails(id: string): Promise<HTMLElement> {
  const opener = container?.querySelector<HTMLButtonElement>(
    `[data-slot="harness-open"][data-harness="${id}"]`,
  );
  if (!opener) throw new Error(`no details opener for ${id}`);
  await act(async () => {
    opener.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  const el = container?.querySelector<HTMLElement>(
    `[data-slot="harness-details"][data-harness="${id}"]`,
  );
  if (!el) throw new Error(`no details for ${id}`);
  return el;
}

/** The first button whose text is exactly `text`, inside `scope`. */
const buttonOf = (scope: HTMLElement, text: string): HTMLButtonElement => {
  const el = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === text,
  );
  if (!el) throw new Error(`no ${text} button`);
  return el;
};

const endHoldButtons = (): HTMLButtonElement[] =>
  [...(container?.querySelectorAll<HTMLButtonElement>("button") ?? [])].filter(
    (b) => b.textContent?.trim() === "End hold",
  );

test("a held card shows End hold with the line that says why it helps", async () => {
  await render();
  const claude = await openDetails("claude-code");
  // Only the held card offers it, as a real button in the tab order.
  expect(endHoldButtons()).toHaveLength(1);
  expect(endHoldButtons()[0]?.tagName).toBe("BUTTON");
  expect(claude.textContent).toContain("It stays off until a run reaches the limit again.");
  // A harness with no live limit read gets the line for its own case (D-078).
  limits.opencode = { source: false, hold: { until: HOLD_UNTIL } };
  await render();
  const opencode = await openDetails("opencode");
  expect(endHoldButtons()).toHaveLength(1);
  expect(opencode.textContent).toContain(
    "With no live limit read, it would otherwise run to its saved end.",
  );
});

test("End hold ends the hold: the lamp and the button go and Recheck takes the focus", async () => {
  await render();
  const claude = await openDetails("claude-code");
  await act(async () => {
    buttonOf(claude, "End hold").click();
  });
  expect(holdEndCalls).toEqual(["claude-code"]);
  await settle();
  expect(toasts.some((t) => t.type === "success" && String(t.title).includes("hold ended"))).toBe(
    true,
  );
  expect(claude.textContent).not.toContain("Limited until");
  expect(endHoldButtons()).toHaveLength(0);
  expect(document.activeElement).toBe(claude.querySelector("#recheck-claude-code"));
});

test("End hold works with Enter and Space, and fires once", async () => {
  limits.opencode = { source: false, hold: { until: HOLD_UNTIL } };
  await render();
  const claude = await openDetails("claude-code");
  const endHold = buttonOf(claude, "End hold");
  endHold.focus();
  await act(async () => {
    endHold.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  expect(holdEndCalls).toEqual(["claude-code"]);
  await settle();
  expect(holdEndCalls).toEqual(["claude-code"]);
  expect(document.activeElement).toBe(claude.querySelector("#recheck-claude-code"));
  // Space activates on keyup, like a native button.
  const opencode = await openDetails("opencode");
  const other = buttonOf(opencode, "End hold");
  other.focus();
  await act(async () => {
    other.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true }));
  });
  await settle();
  expect(holdEndCalls).toEqual(["claude-code", "opencode"]);
});

test("a no_hold answer reports the no-op toast and leaves the hold on the card", async () => {
  holdEnd = "no_hold";
  await render();
  const claude = await openDetails("claude-code");
  await act(async () => {
    buttonOf(claude, "End hold").click();
  });
  await settle();
  const reported = toasts.find((t) => String(t.title).startsWith("No hold"));
  expect(reported?.type).toBe("info");
  // The hold stayed in force, so the button stays and the focus does not move.
  expect(claude.textContent).toContain("Limited until");
  expect(endHoldButtons()).toHaveLength(1);
  expect(document.activeElement?.id).not.toBe("recheck-claude-code");
});

test("a hold/end failure reports the route error in the toast", async () => {
  holdEnd = "fail";
  await render();
  const claude = await openDetails("claude-code");
  await act(async () => {
    buttonOf(claude, "End hold").click();
  });
  await settle();
  const reported = toasts.find((t) => t.type === "error");
  expect(String(reported?.title)).toContain("Could not end the hold");
  expect(String(reported?.description)).toContain("daemon away");
  // The card keeps the hold and the button.
  expect(endHoldButtons()).toHaveLength(1);
});

// --- MET-400: Recheck facts -----------------------------------------------------------

const factRows = (scope: HTMLElement): HTMLElement[] => [
  ...scope.querySelectorAll<HTMLElement>('[data-slot="recheck-fact"]'),
];

test("Recheck shows each fact's spinner, then its result and changed marks", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  recheckGate = gate;
  await render();
  const claude = await openDetails("claude-code");
  await act(async () => {
    buttonOf(claude, "Recheck").click();
  });
  await settle();
  const panel = claude.querySelector<HTMLElement>('[data-slot="recheck"]');
  expect(panel?.getAttribute("aria-busy")).toBe("true");
  expect(factRows(claude)).toHaveLength(5);
  // Every fact spins while it runs; the other cards have no panel yet.
  expect(factRows(claude).every((r) => r.querySelector('[data-slot="spinner"]'))).toBe(true);
  expect((await openDetails("codex")).querySelector('[data-slot="recheck"]')).toBeNull();
  release();
  await settle();
  // The page-level reload ran behind the facts, so the card's limit was read again.
  expect(limitReads.filter((id) => id === "claude-code")).toHaveLength(2);
  expect(recheckCalls).toEqual(["claude-code"]);
  const claudeDone = await openDetails("claude-code");
  const done = factRows(claudeDone);
  expect(done.every((r) => r.querySelector('[data-slot="spinner"]') === null)).toBe(true);
  expect(claudeDone.querySelector('[data-slot="recheck"]')?.getAttribute("aria-busy")).toBe(
    "false",
  );
  // The state is a word and a badge, and the changed fact carries the mark.
  expect(done[0]?.textContent).toContain("OK");
  expect(done[2]?.textContent).toContain("Changed");
  expect(done[3]?.textContent).toContain("Watch");
  expect(done[3]?.textContent).not.toContain("Changed");
  expect(claudeDone.textContent).toContain("held until");
});

test("a held OpenCode card's Recheck shows the probe result in the limits fact", async () => {
  await render();
  const opencode = await openDetails("opencode");
  await act(async () => {
    buttonOf(opencode, "Recheck").click();
  });
  await settle();
  const row = factRows(opencode).find((r) => r.dataset.fact === "limits");
  // The detail reads the local clock, as the hold lamp does, never a raw ISO stamp.
  expect(row?.textContent).toContain("probe hit the limit, held until");
  expect(row?.textContent).toContain(resetClock(HOLD_UNTIL, new Date()));
  expect(row?.textContent).not.toContain(HOLD_UNTIL);
});

test("a Recheck route failure reports a toast and closes the empty panel", async () => {
  recheckAnswers.codex = "fail";
  await render();
  const codex = await openDetails("codex");
  await act(async () => {
    buttonOf(codex, "Recheck").click();
  });
  await settle();
  expect(toasts.some((t) => t.type === "error" && String(t.title).includes("Recheck"))).toBe(true);
  expect((await openDetails("codex")).querySelector('[data-slot="recheck"]')).toBeNull();
});

// --- MET-400: Recheck all -------------------------------------------------------------

const recheckAllButton = (): HTMLButtonElement => {
  const el = [...(container?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (b) => b.textContent?.trim() === "Recheck all",
  );
  if (!el) throw new Error("no Recheck all button");
  return el;
};

test("Recheck all rechecks every card in place and is disabled while one runs", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  recheckGate = gate;
  await render();
  await act(async () => {
    recheckAllButton().click();
  });
  await settle();
  expect(recheckCalls.sort()).toEqual(["antigravity", "claude-code", "codex", "grok", "opencode"]);
  expect(recheckAllButton().disabled).toBe(true);
  // Each card shows its own progress at once.
  for (const id of ["antigravity", "claude-code", "codex", "grok", "opencode"]) {
    expect((await openDetails(id)).querySelector('[data-slot="recheck"]')).not.toBeNull();
  }
  release();
  await settle();
  expect(recheckAllButton().disabled).toBe(false);
  let total = 0;
  for (const id of ["antigravity", "claude-code", "codex", "grok", "opencode"]) {
    const details = await openDetails(id);
    const rows = factRows(details);
    expect(rows).toHaveLength(5);
    total += rows.length;
  }
  expect(total).toBe(25);
  // The page-level reload ran behind it, so every limit was read again.
  expect(limitReads.filter((id) => id === "codex")).toHaveLength(2);
});

// --- MET-400: the palette commands ----------------------------------------------------

test("the palette carries End hold per held card and Recheck all, only while they apply", async () => {
  const seen: ViewCommand[][] = [];
  await render((commands) => seen.push([...commands]));
  const titles = () => (seen.at(-1) ?? []).map((c) => String(c.title));
  expect(titles()).toContain("End hold on Claude Code");
  expect(titles().some((t) => t.startsWith("End hold on Codex"))).toBe(false);
  expect(titles()).toContain("Recheck all harnesses");
  // Ending the hold removes that card's command; Recheck all stays.
  const claude = await openDetails("claude-code");
  await act(async () => {
    buttonOf(claude, "End hold").click();
  });
  await settle();
  expect(titles()).not.toContain("End hold on Claude Code");
  expect(titles()).toContain("Recheck all harnesses");
});

// --- review R1: one recheck in flight per harness ---------------------------------------

test("a double press while a card's recheck runs sends one POST", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  recheckGate = gate;
  await render();
  const claude = await openDetails("claude-code");
  const recheck = buttonOf(claude, "Recheck");
  await act(async () => {
    recheck.click();
  });
  await settle();
  // The card's own run keeps the button busy, marked and disabled, so the second press
  // cannot land.
  expect(recheck.disabled).toBe(true);
  expect(recheck.getAttribute("aria-busy")).toBe("true");
  expect(recheckCalls).toEqual(["claude-code"]);
  await act(async () => {
    recheck.click();
  });
  expect(recheckCalls).toEqual(["claude-code"]);
  release();
  await settle();
  expect(recheck.disabled).toBe(false);
  expect(recheck.getAttribute("aria-busy")).not.toBe("true");
});

test("a recheck in flight survives the page: switching away and back starts no second POST", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  recheckGate = gate;
  const seen: ViewCommand[][] = [];
  await render((commands) => seen.push([...commands]));
  const first = await openDetails("claude-code");
  await act(async () => {
    buttonOf(first, "Recheck").click();
  });
  await settle();
  expect(recheckCalls).toEqual(["claude-code"]);
  // The page goes (Settings → Connections and back): the request it started is still in
  // flight, and the fresh mount adopts it instead of racing it.
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  container = undefined;
  await render((commands) => seen.push([...commands]));
  await settle();
  const claude = await openDetails("claude-code");
  const recheck = buttonOf(claude, "Recheck");
  // The adopted run keeps the button busy and the palette's Recheck all with it.
  expect(recheck.disabled).toBe(true);
  expect(recheck.getAttribute("aria-busy")).toBe("true");
  expect(recheckAllButton().disabled).toBe(true);
  expect((seen.at(-1) ?? []).find((c) => c.id === "recheck-all-harnesses")?.disabled).toBe(true);
  await act(async () => {
    recheck.click();
  });
  expect(recheckCalls).toEqual(["claude-code"]);
  (seen.at(-1) ?? []).find((c) => c.id === "recheck-all-harnesses")?.run();
  expect(recheckCalls).toEqual(["claude-code"]);
  release();
  await settle();
  // The orphaned request is over: the adopted mark drops and everything re-enables.
  expect(recheck.disabled).toBe(false);
  expect(recheckAllButton().disabled).toBe(false);
  expect(recheckCalls).toEqual(["claude-code"]);
});

test("Recheck all cannot start while a recheck runs, in the palette or on the page", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  recheckGate = gate;
  const seen: ViewCommand[][] = [];
  await render((commands) => seen.push([...commands]));
  const claude = await openDetails("claude-code");
  await act(async () => {
    buttonOf(claude, "Recheck").click();
  });
  await settle();
  expect(recheckCalls).toEqual(["claude-code"]);
  // The page button and the palette command are both disabled while the run lasts.
  expect(recheckAllButton().disabled).toBe(true);
  const all = (seen.at(-1) ?? []).find((c) => c.id === "recheck-all-harnesses");
  expect(all?.disabled).toBe(true);
  // Even a direct call is dropped while one covers a harness.
  all?.run();
  await settle();
  expect(recheckCalls).toEqual(["claude-code"]);
  release();
  await settle();
  expect(recheckAllButton().disabled).toBe(false);
  expect((seen.at(-1) ?? []).find((c) => c.id === "recheck-all-harnesses")?.disabled).not.toBe(
    true,
  );
});

// --- review R2: the page's commands leave with the page ---------------------------------

test("unmounting the page unregisters its palette commands", async () => {
  const seen: ViewCommand[][] = [];
  await render((commands) => seen.push([...commands]));
  expect((seen.at(-1) ?? []).some((c) => c.id === "recheck-all-harnesses")).toBe(true);
  // App shows the Harnesses page only while the subpage is chosen, so the switch to
  // Connections or Team unmounts it; the registry must be empty then.
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  expect(seen.at(-1)).toEqual([]);
});

// --- review R3: a hold is actionable even when the CLI is missing -----------------------

test("a held harness with a missing CLI still shows End hold and works by keyboard", async () => {
  missingChecks = ["opencode"];
  limits.opencode = { source: false, hold: { until: HOLD_UNTIL } };
  await render();
  expect(gridCard("opencode").textContent).toContain("Not found");
  const opencode = await openDetails("opencode");
  // The checks could not find the CLI, yet the hold is in force and ends by keyboard.
  const endHold = buttonOf(opencode, "End hold");
  expect(opencode.textContent).toContain(
    "With no live limit read, it would otherwise run to its saved end.",
  );
  endHold.focus();
  await act(async () => {
    endHold.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  expect(holdEndCalls).toEqual(["opencode"]);
  await settle();
  expect(opencode.textContent).not.toContain("Limited until");
  expect([...opencode.querySelectorAll("button")].some((b) => b.textContent === "End hold")).toBe(
    false,
  );
});

// --- review R1, second round: the installer block's Recheck button is busy with its own POST

test("the installer block's Recheck is busy with its own POST and a double press sends one", async () => {
  missingChecks = ["opencode"];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  recheckGate = gate;
  await render();
  const opencode = await openDetails("opencode");
  const buttons = [...opencode.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => b.textContent?.trim() === "Recheck",
  );
  // The header button and the installer block's own button.
  expect(buttons).toHaveLength(2);
  const installer = buttons[1] as HTMLButtonElement;
  await act(async () => {
    installer.click();
  });
  await settle();
  // Base UI keeps a focusableWhenDisabled button in the tab order with aria-disabled.
  const busyButton = (b: HTMLButtonElement) =>
    b.disabled || b.getAttribute("aria-disabled") === "true";
  expect(busyButton(installer)).toBe(true);
  expect(installer.getAttribute("aria-busy")).toBe("true");
  expect(recheckCalls).toEqual(["opencode"]);
  await act(async () => {
    installer.click();
  });
  expect(recheckCalls).toEqual(["opencode"]);
  release();
  await settle();
  expect(busyButton(installer)).toBe(false);
});

// --- MET-1069: no harness is a designed state, and reduced motion ---

test("no harness CLIs is a designed state: the ring, the state word, one line and Recheck", async () => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input).endsWith("/api/harnesses")
      ? new Response(JSON.stringify({ harnesses: [] }), {
          headers: { "content-type": "application/json" },
        })
      : fetchStub(input),
  );
  await render();
  const empty = document.querySelector('[data-slot="harnesses-empty"]');
  expect(empty?.querySelector('[data-slot="state-ring"]')).not.toBeNull();
  expect(empty?.textContent).toContain("No harnesses");
  expect(empty?.querySelector("button")?.textContent).toContain("Recheck");
});

test("under reduced motion a pressed Recheck all keeps its size: the press scale is motion-safe only", async () => {
  await render();
  const press = recheckAllButton()
    .className.split(/\s+/)
    .filter((c) => /active.*:scale-/.test(c));
  expect(press.length).toBeGreaterThan(0);
  for (const c of press) expect(c.startsWith("motion-safe:")).toBe(true);
});

test("reduced motion shows each end state at once: every Harnesses motion is a token the rule stops", async () => {
  await render();
  expectReducedMotion(container, 20);
});

// --- MET-1090: the Grok Build card -------------------------------------------------------

test("the grok card shows found, version, path and signed-in state as Ready", async () => {
  await render();
  const card = gridCard("grok");
  expect(card.textContent).toContain("Grok");
  expect(card.textContent).toContain("Ready");
  expect(card.textContent).toContain("1.0.0");
  const grok = await openDetails("grok");
  expect(grok.textContent).toContain("/bin/grok");
  expect(grok.textContent).toContain("Yes, with the CLI");
});

test("a missing grok card shows its npm command and the Install action, not the manual installer block", async () => {
  missingChecks = ["grok"];
  await render();
  expect(gridCard("grok").textContent).toContain("Not found");
  const grok = await openDetails("grok");
  expect(grok.textContent).toContain(`Runs ${GROK_INSTALL}`);
  expect(grok.textContent).not.toContain("Run the official installer in a terminal");
  expect(grok.querySelector('[aria-label="Copy the installer command"]')).toBeNull();
  const install = buttonOf(grok, "Install");
  await act(async () => {
    install.click();
  });
  await settle();
  expect(installCalls).toEqual(["grok"]);
});

test("a signed-out grok card shows Not signed in and the normal Sign in action", async () => {
  signedOutChecks = ["grok"];
  await render();
  expect(gridCard("grok").textContent).toContain("Not signed in");
  const grok = await openDetails("grok");
  expect(buttonOf(grok, "Sign in")).toBeDefined();
  // Grok signs in once per harness: no OpenCode provider rows.
  expect(grok.querySelector('[data-slot="provider-list"]')).toBeNull();
});

// --- MET-1094: job end and sign-in ------------------------------------------------------

const now = () => new Date().toISOString();

test("an update that ends before its POST answer does not stay busy", async () => {
  await render();
  const grok = await openDetails("grok");
  const runningJob = {
    id: "u1",
    harness: "grok",
    action: "update",
    command: "grok update",
    state: "running",
    lines: [],
    startedAt: now(),
  };
  postJobs["/api/harnesses/grok/update"] = runningJob;
  let open: () => void = () => undefined;
  postGates["/api/harnesses/grok/update"] = new Promise<void>((resolve) => {
    open = resolve;
  });
  await act(async () => {
    buttonOf(grok, "Update now").click();
  });
  await settle();
  expect(actionPosts).toContain("/api/harnesses/grok/update");
  await push("job", {
    ...runningJob,
    state: "ok",
    lines: ["Already up to date (1.0.112)"],
    exitCode: 0,
  });
  expect(grok.querySelector('[role="status"]')?.textContent).toBe("Done");
  expect(buttonOf(grok, "Update now").disabled).toBe(false);
  await act(async () => {
    open();
  });
  await settle();
  expect(grok.querySelector('[role="status"]')?.textContent).toBe("Done");
  expect(buttonOf(grok, "Update now").disabled).toBe(false);
  expect(toasts.some((t) => String(t.title).endsWith("finished"))).toBe(true);
});

test("a reload read with a finished job clears a local running copy", async () => {
  postJobs["/api/harnesses/grok/update"] = {
    id: "j-fail",
    harness: "grok",
    action: "update",
    command: "grok update",
    state: "running",
    lines: [],
    startedAt: now(),
  };
  await render();
  const grok = await openDetails("grok");
  await act(async () => {
    buttonOf(grok, "Update now").click();
  });
  await settle();
  expect(buttonOf(grok, "Update now").disabled).toBe(true);
  cardJobs.grok = {
    id: "j-fail",
    harness: "grok",
    action: "update",
    command: "grok update",
    state: "failed",
    exitCode: 1,
    lines: ["update failed"],
    startedAt: now(),
  };
  const readsBefore = harnessReads;
  await act(async () => {
    buttonOf(grok, "Recheck").click();
  });
  await settle();
  expect(harnessReads).toBeGreaterThan(readsBefore);
  expect(grok.textContent).toContain("Failed (exit 1)");
  expect(buttonOf(grok, "Update now").disabled).toBe(false);
});

test("a grok sign-in shows its link and code, then rechecks", async () => {
  signedOutChecks = ["grok"];
  await render();
  const grok = await openDetails("grok");
  const signinJob = {
    id: "s1",
    harness: "grok",
    action: "signin",
    command: "grok login",
    state: "running",
    lines: [],
    startedAt: now(),
  };
  postJobs["/api/harnesses/grok/signin"] = signinJob;
  await act(async () => {
    buttonOf(grok, "Sign in").click();
  });
  await settle();
  expect(actionPosts).toContain("/api/harnesses/grok/signin");
  await push("job", {
    ...signinJob,
    url: "https://example.test/device",
    code: "ABCD-WXYZ",
  });
  const link = [...grok.querySelectorAll("a")].find((a) =>
    a.textContent?.includes("Open sign-in page"),
  );
  expect(link?.getAttribute("href")).toBe("https://example.test/device");
  expect(grok.textContent).toContain("ABCD-WXYZ");
  const readsBefore = harnessReads;
  await push("job", {
    ...signinJob,
    state: "ok",
    exitCode: 0,
    url: "https://example.test/device",
    code: "ABCD-WXYZ",
  });
  await settle();
  expect(harnessReads).toBeGreaterThan(readsBefore);
  expect(grok.querySelector('[data-slot="signin-steps"]')).toBeNull();
  expect(grok.querySelector('[aria-label="Copy the command"]')).toBeNull();
});

test("a failed antigravity sign-in names the error and the one human step", async () => {
  signedOutChecks = ["antigravity"];
  await render();
  const antigravity = await openDetails("antigravity");
  const signinJob = {
    id: "a1",
    harness: "antigravity",
    action: "signin",
    command: "agy login",
    state: "running",
    lines: [],
    startedAt: now(),
  };
  postJobs["/api/harnesses/antigravity/signin"] = signinJob;
  await act(async () => {
    buttonOf(antigravity, "Sign in").click();
  });
  await settle();
  expect(actionPosts).toContain("/api/harnesses/antigravity/signin");
  await push("job", {
    ...signinJob,
    state: "failed",
    exitCode: 1,
    lines: ["error: callback timed out"],
  });
  await settle();
  const alert = antigravity.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("error: callback timed out");
  expect(alert?.className).toContain("bg-error-surface");
  expect(antigravity.textContent).toContain(
    "If the CLI asks you to type a code or key, run this in a terminal, then press Recheck.",
  );
  expect(antigravity.querySelector('[aria-label="Copy the command"]')).not.toBeNull();
  expect(antigravity.textContent).toContain("agy login --no-browser");
  expect(buttonOf(antigravity, "Sign in again")).toBeDefined();
  expect(
    [...antigravity.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in"),
  ).toBe(false);
  const postsBefore = actionPosts.filter((p) => p === "/api/harnesses/antigravity/signin").length;
  postJobs["/api/harnesses/antigravity/signin"] = { ...signinJob, id: "a2" };
  await act(async () => {
    buttonOf(antigravity, "Sign in again").click();
  });
  await settle();
  expect(actionPosts.filter((p) => p === "/api/harnesses/antigravity/signin").length).toBe(
    postsBefore + 1,
  );
});

// --- MET-1093: the compact Harness cards and the detail pane ----------------------------

/** The accessible name of a button: its aria-label or its text. */
const buttonName = (b: HTMLButtonElement) =>
  (b.getAttribute("aria-label") ?? b.textContent ?? "").trim();

test("each grid card shows one primary action per state", async () => {
  missingChecks = ["claude-code", "opencode"];
  signedOutChecks = ["codex"];
  await render();
  const claude = gridCard("claude-code");
  const installs = [...claude.querySelectorAll("button")].filter(
    (b) => buttonName(b) === "Install",
  );
  expect(installs).toHaveLength(1);
  expect([...claude.querySelectorAll("button")].some((b) => buttonName(b) === "Sign in")).toBe(
    false,
  );
  const codex = gridCard("codex");
  expect(
    [...codex.querySelectorAll("button")].filter((b) => buttonName(b) === "Sign in"),
  ).toHaveLength(1);
  const ready = gridCard("antigravity");
  expect(
    [...ready.querySelectorAll("button")].filter((b) => buttonName(b) === "Recheck"),
  ).toHaveLength(1);
  const opencode = gridCard("opencode");
  expect(
    [...opencode.querySelectorAll("button")].filter((b) => buttonName(b) === "Copy installer"),
  ).toHaveLength(1);
});

test("Enter on a card's name button opens its details in the pane", async () => {
  await render();
  const opener = container?.querySelector<HTMLButtonElement>(
    '[data-slot="harness-open"][data-harness="codex"]',
  );
  expect(opener).not.toBeNull();
  await act(async () => {
    opener?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(opened.at(-1)?.id).toBe("harness:codex");
  const details = container?.querySelector<HTMLElement>(
    '[data-slot="harness-details"][data-harness="codex"]',
  );
  expect(details?.textContent).toContain("Version");
  expect(details?.textContent).toContain("Path");
  expect(section("codex").querySelectorAll("[data-slot=limit-window]")).toHaveLength(2);
});

test("starting Sign in opens the card's details pane with the job output", async () => {
  signedOutChecks = ["codex"];
  await render();
  const codex = gridCard("codex");
  await act(async () => {
    buttonOf(codex, "Sign in").click();
  });
  await settle();
  expect(opened.at(-1)?.id).toBe("harness:codex");
  const details = container?.querySelector<HTMLElement>(
    '[data-slot="harness-details"][data-harness="codex"]',
  );
  expect(details?.querySelector('[role="status"]')?.textContent).toBe("Running");
  expect(details?.textContent).toContain("codex login");
});

test("the grid card shows the colour logo tile, the terminal glyph tile and the mono version", async () => {
  await render();
  const claude = gridCard("claude-code");
  const claudeTile = claude.querySelector<HTMLElement>('[data-slot="logo-tile"]');
  expect(claudeTile).not.toBeNull();
  expect(claudeTile?.querySelector("svg path")).not.toBeNull();
  const grok = gridCard("grok");
  const grokTile = grok.querySelector<HTMLElement>('[data-slot="logo-tile"]');
  expect(grokTile).not.toBeNull();
  expect(grokTile?.querySelector("svg")?.getAttribute("class")).toContain("lucide-terminal");
  const version = claude.querySelector<HTMLElement>('[class*="font-mono"]');
  expect(version?.textContent).toBe("1.0.0");
});

test("switching the open harness resets the binary path and Save writes only to the new one", async () => {
  harnessBins = { "claude-code": "/saved/claude", codex: "/saved/codex" };
  await render();
  const claude = await openDetails("claude-code");
  const claudeInput = claude.querySelector<HTMLInputElement>("#bin-claude-code");
  expect(claudeInput?.value).toBe("/saved/claude");
  const setValue = async (input: HTMLInputElement | null, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  // Type a path for Claude Code, but do not save it.
  await setValue(claudeInput, "/typed/claude");
  expect(claude.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(false);
  // Opening Codex while the pane is already open mounts fresh details for Codex.
  const codex = await openDetails("codex");
  const codexInput = codex.querySelector<HTMLInputElement>("#bin-codex");
  const save = codex.querySelector<HTMLButtonElement>("button[type=submit]");
  expect(codexInput?.value).toBe("/saved/codex");
  expect(save?.disabled).toBe(true);
  // Saving Codex writes only Codex's path, never the typed Claude Code path.
  await setValue(codexInput, "/saved/codex-2");
  expect(save?.disabled).toBe(false);
  await act(async () => {
    save?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(pathPosts).toEqual([{ id: "codex", path: "/saved/codex-2" }]);
});
