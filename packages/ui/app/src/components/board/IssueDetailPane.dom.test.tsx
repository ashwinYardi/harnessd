// The issue detail pane's states (MET-1067): loading, error, needs you, blocked and limited,
// each with its designed shape, and the pane's motion under reduced motion. The daemon is
// stubbed like Board.dom.test.tsx: fixed JSON for the reads, and a stream that stays open.
// happy-dom draws no frames, so the motion check reads the stylesheet's own rule and the
// end state the markup holds at once.

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../../App.tsx";

const css = readFileSync(`${process.cwd()}/app/src/index.css`, "utf8");
const minute = 60_000;
const NOW = new Date(2026, 11, 2, 13, 0, 0, 0);
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const ahead = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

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

const BLOCKED = issue("MET-52", "In Review", {
  blocked: "the diff touches a protected path",
  agent: "reviewer",
});
const HELD = issue("MET-50", "In Progress", { agent: "qa" });
const PLAIN = issue("MET-44", "Ready");

const AGENTS = {
  agents: [
    { name: "reviewer", role: "reviewer", harness: "claude-code", runs: [] },
    { name: "qa", role: "qa", harness: "codex", runs: [] },
  ],
  lastPollAt: null,
  maxConcurrent: 3,
  limits: [],
};

const detailOf = (card: ReturnType<typeof issue>) => ({
  issue: card,
  description: "The pane reads one issue.",
  doneWhen: [{ text: "The pane shows the state", checked: false }],
  parts: [],
});

let reads: Record<string, unknown>;
let hang: Set<string>;
let failing: Set<string>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  if (hang.has(path)) return new Promise<Response>(() => {});
  if (failing.has(path)) return json({ message: "Linear answered 503" }, 503);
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  reads = {
    "/api/agents": AGENTS,
    "/api/board": { fetchedAt: ago(0), issues: [BLOCKED, HELD, PLAIN] },
    "/api/studio": { at: ago(0), lanes: [], merges: [] },
    "/api/coordinator/messages": { threadId: "t", version: 1, items: [] },
    "/api/coordinator/state": { state: "idle", openCount: 0 },
    "/api/issues/MET-52": detailOf(BLOCKED),
    "/api/issues/MET-50": detailOf(HELD),
    "/api/issues/MET-44": detailOf(PLAIN),
    "/api/logs": { lines: [] },
    "/api/harnesses": { harnesses: [] },
    // Codex is held, so the qa teammate on MET-50 waits: the pane says Limited.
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
  vi.restoreAllMocks();
  vi.useRealTimers();
  location.hash = "";
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openPane(key: string): Promise<HTMLElement | null> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`button[data-opener="${key}"]`)?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  return container.querySelector<HTMLElement>('aside[aria-labelledby="detail-pane-title"]');
}

/** Stubs the reduced-motion media query only; every other query keeps the real answer. */
function stubReducedMotion(on: boolean): void {
  const real = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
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
}

test("loading shows the pane's skeleton and no spinner while the issue read is out", async () => {
  hang = new Set(["/api/issues/MET-44"]);
  const pane = await openPane("MET-44");
  expect(pane?.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(2);
  expect(pane?.querySelector('[data-slot="spinner"]')).toBeNull();
  expect(pane?.querySelector('[data-slot="issue-detail-reading"]')?.textContent).toBe(
    "Reading MET-44 from Linear",
  );
});

test("a failed issue read names the failure with a shape, a state word and Retry, never cue red", async () => {
  failing = new Set(["/api/issues/MET-44"]);
  const pane = await openPane("MET-44");
  const alert = pane?.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Could not read the issue from Linear");
  // The words, never the raw error code (finish review).
  expect(alert?.textContent).toContain("Linear answered 503");
  expect(alert?.textContent).not.toMatch(/\b[a-z]+_[a-z_]+:/);
  expect(alert?.querySelector("svg")).not.toBeNull();
  // A failed read is never cue red (MET-1067): the state word and the cloud-off shape.
  expect(alert?.textContent).toContain("Issue not read");
  expect(alert?.querySelector('[data-slot="read-fault-icon"]')).not.toBeNull();
  expect(alert?.className).not.toMatch(/error|destructive|cue/);
  expect(alert?.querySelector("button")?.textContent).toContain("Retry");
});

test("a blocked issue shows the word, the reason and the next step, with the teammate", async () => {
  const pane = await openPane("MET-52");
  const why = pane?.querySelector('[data-slot="blocked-why"]');
  expect(why?.textContent).toContain("Blocked: the diff touches a protected path");
  expect(why?.textContent).toContain("Next: The PR waits at the merge gate until you act on it.");
  expect(why?.querySelector("svg")).not.toBeNull();
  const mate = pane?.querySelector('[data-slot="issue-teammate"]');
  expect(mate?.getAttribute("data-state")).toBe("blocked");
  expect(mate?.textContent).toContain("reviewer");
});

test("a held issue shows its teammate as Limited, with the time the hold ends", async () => {
  const pane = await openPane("MET-50");
  const mate = pane?.querySelector('[data-slot="issue-teammate"]');
  expect(mate?.getAttribute("data-state")).toBe("limited");
  expect(mate?.textContent).toMatch(/Limited · Held until \d{2}:\d{2}/);
  // A state word plus a shape: the lamp and the avatar carry the limited treatment too.
  expect(mate?.querySelector('[data-slot="agent-state-lamp"]')).not.toBeNull();
  expect(mate?.querySelector('[data-slot="agent-avatar"]')?.getAttribute("data-state")).toBe(
    "limited",
  );
  // Cue red stays for needs you and blocked: no blocked block on a held issue.
  expect(pane?.querySelector('[data-slot="blocked-why"]')).toBeNull();
});

test("an issue with no teammate and no block shows neither", async () => {
  const pane = await openPane("MET-44");
  expect(pane?.querySelector('[data-slot="issue-teammate"]')).toBeNull();
  expect(pane?.querySelector('[data-slot="blocked-why"]')).toBeNull();
});

test("reduced motion shows the pane's end state at once: the rule stops its slide and fade", async () => {
  stubReducedMotion(true);
  const pane = await openPane("MET-50");
  // The pane and its content are in place in the same render; nothing waits on a frame.
  expect(pane).not.toBeNull();
  expect(pane?.querySelector('[data-slot="done-when"]')).not.toBeNull();
  // The entrance is the motion.md pair (260 ms slide, 180 ms fade), finite, with no loop.
  const entrance = /--animate-pane-in:([^;]*);/.exec(css)?.[1] ?? "";
  expect(entrance).toMatch(/pane-slide 260ms .* both,\s*pane-fade 180ms .* both/);
  expect(entrance).not.toContain("infinite");
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(block).toContain("animation-duration: 0.01ms !important");
  expect(block).toContain("animation-iteration-count: 1 !important");
  expect(block).toContain("transition-duration: 0.01ms !important");
  expect(block).toContain("transition-delay: 0s !important");
  // The teammate's face shows at once: no ring entrance plays on it.
  const avatar = pane?.querySelector('[data-slot="issue-teammate"] [data-slot="agent-avatar"]');
  expect(avatar?.querySelector(".animate-ring-enter")).toBeNull();
});
