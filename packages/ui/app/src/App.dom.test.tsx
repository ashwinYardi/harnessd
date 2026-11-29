// Renders the app shell into happy-dom with the daemon stubbed (MET-301): fixed JSON for the
// read routes, and an event stream that sends no frames. The test checks that the Board view
// shows, then clicks another view's sidebar link — taken from the routes table — and checks
// the hash and the outlet. No network call, no daemon.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { ROUTES } from "./routes.tsx";

/** What the daemon answers on its read routes while the test runs. */
const READS: Record<string, unknown> = {
  "/api/agents": { agents: [], lastPollAt: null, maxConcurrent: 2 },
  "/api/board": { fetchedAt: null, issues: [] },
  "/api/logs": { lines: [] },
  "/api/loop": { state: "running", blocking: [] },
  "/api/pause": { paused: false },
  "/api/status": { checks: [] },
};

const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
    // A body that never enqueues: the stream sends no events, so the shell stays quiet.
    return new Response(new ReadableStream({ start() {} }), {
      headers: { "content-type": "text/event-stream" },
    });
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

test("the shell renders Board, and a sidebar link from the routes table switches the view", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {});

  // Board is the default view.
  expect(document.querySelector('section[aria-label="Board"]')).not.toBeNull();

  // Another view's sidebar link, taken from the routes table.
  const target = ROUTES.find((r) => r.id === "agents");
  expect(target).toBeDefined();
  const link = document.querySelector<HTMLAnchorElement>(`a[href="#${target?.path}"]`);
  expect(link).not.toBeNull();

  await act(async () => {
    link?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(location.hash).toBe(`#${target?.path}`);
  expect(document.querySelector('section[aria-label="Agents"]')).not.toBeNull();
  expect(document.querySelector('section[aria-label="Board"]')).toBeNull();
});
