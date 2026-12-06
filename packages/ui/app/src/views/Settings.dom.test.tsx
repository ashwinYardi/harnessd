// Settings, Connections (MET-393): the Task source choice saves through the route, then
// reads the checks and the loop again, so Start follows the new source.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

let source: "linear" | "markdown";
/** Holds the next /api/status answer while set. */
let loopFails = false;
/** Extra fields for the /api/loop answer, such as a Linear limit (MET-424). */
let loopExtra: Record<string, unknown> = {};
let gate: Promise<void> | undefined;
let calls: string[];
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
  if (path === "/api/harnesses") return json({ harnesses: [] });
  if (path === "/api/coordinator/messages") return json({ threadId: "t", version: 1, items: [] });
  if (path === "/api/coordinator/state") return json({ state: "idle", openCount: 0 });
  return json({});
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  source = "markdown";
  loopFails = false;
  loopExtra = {};
  calls = [];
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
