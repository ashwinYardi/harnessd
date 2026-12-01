// Settings → Harnesses shows each harness's live limit (MET-353): the windows with their
// percent and reset time, a hold as "Limit reached until", a failed read, a harness with no
// read source, and Recheck reading it again. The daemon is stubbed with fixed JSON.

import type { HarnessLimits } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetClock } from "../../lib/limits.ts";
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

const CODEX_RESET = ahead(2 * hour);
const WEEK_RESET = ahead(5 * 24 * hour);
const HOLD_UNTIL = ahead(3 * hour);

let limits: Record<string, HarnessLimits | "fail">;
let limitReads: string[];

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
  };
}

const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (path.includes("/api/events")) {
    return new Response(new ReadableStream<Uint8Array>(), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const limit = /^\/api\/harnesses\/([^/]+)\/limits$/.exec(path)?.[1];
  if (limit !== undefined) {
    limitReads.push(limit);
    const answer = limits[limit];
    if (answer === "fail") return json({ error: "internal", message: "daemon away" }, 502);
    return json(answer ?? { source: false });
  }
  if (path === "/api/harnesses") {
    return json({
      harnesses: [
        card("claude-code", "Claude Code"),
        card("codex", "Codex"),
        card("opencode", "OpenCode"),
      ],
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

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  limits = defaults();
  limitReads = [];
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

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Harnesses onChecksChanged={() => undefined} />);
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
  expect(section("codex").querySelector("[data-slot=limit-loading]")).not.toBeNull();
  expect(section("codex").getAttribute("aria-busy")).toBe("true");
  release();
  await settle();
  expect(section("codex").querySelector("[data-slot=limit-loading]")).toBeNull();
});

/** The Limits section of one harness card. */
const section = (id: string): HTMLElement => {
  const el = container?.querySelector<HTMLElement>(`section[aria-labelledby="limits-${id}"]`);
  if (!el) throw new Error(`no limits section for ${id}`);
  return el;
};

test("each window shows its percent as a number and a bar, its length and its reset time", async () => {
  await render();
  const codex = section("codex");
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
  expect(section("claude-code").textContent).toContain("Current session · 5 h");
});

test("a held harness shows 'Limit reached until' with the cue lamp, never colour alone", async () => {
  await render();
  const claude = section("claude-code");
  const held = claude.querySelector<HTMLElement>("[data-slot=agent-state]");
  expect(held?.textContent).toBe(`Limit reached until ${resetClock(HOLD_UNTIL, new Date())}`);
  expect(held?.dataset.state).toBe("blocked");
  // The ISO end is on hover, as for a reset time.
  expect(held?.parentElement?.getAttribute("title")).toBe(HOLD_UNTIL);
  expect(held?.querySelector("[data-slot=agent-state-lamp]")).not.toBeNull();
  // A harness with no hold shows no lamp.
  expect(section("codex").querySelector("[data-slot=agent-state]")).toBeNull();
});

test("a failed read says so and how to retry; a harness with no source says runs detect it", async () => {
  limits.codex = { source: true, read: { reason: "codex app-server timed out after 5 s" } };
  limits["claude-code"] = "fail";
  await render();
  expect(section("codex").textContent).toBe(
    "LimitsCould not read the limit. codex app-server timed out after 5 s. Press Recheck to try again.",
  );
  expect(section("claude-code").querySelector("[role=alert]")?.textContent).toMatch(
    /^Could not read the limit\. .+ Press Recheck to try again\.$/,
  );
  expect(section("opencode").textContent).toBe("LimitsLimits are detected from runs.");
});

test("opening the page reads each limit once with a skeleton; Recheck reads them again", async () => {
  await render();
  expect(limitReads.sort()).toEqual(["claude-code", "codex", "opencode"]);
  limits.codex = {
    source: true,
    read: { windows: [{ usedPercent: 4, windowMinutes: 300, resetsAt: CODEX_RESET }] },
  };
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
  const recheck = [...(container?.querySelectorAll("button") ?? [])].find(
    (b) => b.textContent === "Recheck",
  );
  expect(recheck).toBeDefined();
  await act(async () => {
    recheck?.click();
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
