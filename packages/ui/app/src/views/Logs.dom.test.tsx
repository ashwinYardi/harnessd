// The Logs view (MET-1069): Summary folds a repeated line into one row with its count and
// Full shows every line, a warn line carries its glyph, the empty and failed reads are
// designed states, and reduced motion leaves nothing to play.
import type { LogLine } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LAMP_SHAPE } from "../components/agent-avatar.tsx";
import { LOG_DENSITY_KEY } from "../lib/log.ts";
import { expectReducedMotion } from "../lib/motion-check.ts";
import type { ShellContext } from "../lib/route.ts";
import { Logs } from "./Logs.tsx";

const line = (seq: number, source: string, text: string, level: LogLine["level"] = "info") => ({
  seq,
  at: `2026-11-20T10:0${seq % 10}:00.000Z`,
  source,
  level,
  text,
});

const LINES: LogLine[] = [
  line(1, "backend", "Bash pnpm test"),
  line(2, "loop", "MET-16: grill escalated, Needs input", "warn"),
  line(3, "backend", "Bash pnpm test"),
  line(4, "frontend", "Edit styles.css"),
  line(5, "backend", "Bash pnpm test"),
];

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const retry = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  retry.mockReset();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  container?.remove();
});

async function render(
  logs: ShellContext["api"]["logs"],
  projects?: ShellContext["projects"],
): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const ctx = {
    api: {
      logs,
      agents: { status: "ready", data: { agents: [] } },
      retry: { logs: retry },
    },
    projects,
  } as unknown as ShellContext;
  await act(async () => {
    root?.render(<Logs {...ctx} />);
  });
  return container;
}

const rows = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[role="log"] li')];

test("Summary folds a repeated line into one row with its count; Full shows every line", async () => {
  const el = await render({ status: "ready", data: LINES });
  const folded = rows(el);
  expect(folded).toHaveLength(3);
  // The folded row stands at the newest copy's place, so the newest line stays last.
  const last = folded.at(-1);
  expect(last?.dataset.count).toBe("3");
  expect(last?.querySelector('[data-slot="log-repeat"]')?.textContent).toContain("×3");
  expect(last?.textContent).toContain("3 times since");
  const full = el.querySelector<HTMLInputElement>('input[data-density="full"]');
  await act(async () => {
    full?.click();
  });
  expect(rows(el)).toHaveLength(5);
  expect(el.querySelector('[data-slot="log-repeat"]')).toBeNull();
  // The choice persists for the next visit.
  expect(localStorage.getItem(LOG_DENSITY_KEY)).toBe("full");
});

test("a needs-you line is cue, as in Studio; another warn line keeps its glyph and the hold tone", async () => {
  const el = await render({
    status: "ready",
    data: [...LINES, line(6, "backend", "MET-41: run failed (exit 1)", "warn")],
  });
  const cue = el.querySelector<HTMLElement>('[role="log"] li[data-tone="cue"]');
  expect(cue?.textContent).toContain("Needs input");
  expect(cue?.querySelector('[data-slot="log-cue"]')).not.toBeNull();
  expect(cue?.textContent).toContain("Needs you:");
  expect(cue?.className).toContain("bg-error-surface");
  const warn = el.querySelector<HTMLElement>('[role="log"] li[data-tone="warn"]');
  expect(warn?.textContent).toContain("run failed");
  expect(warn?.querySelector('[data-slot="log-warn"]')).not.toBeNull();
  expect(warn?.textContent).toContain("Warning:");
  expect(warn?.className).not.toContain("bg-error-surface");
});

test("a harness hold is limited: the shared amber ring and its word, never the cue lamp", async () => {
  const el = await render({
    status: "ready",
    data: [line(1, "loop", "STA-1 is held: every harness is limited until 14:00")],
  });
  const held = el.querySelector<HTMLElement>('[role="log"] li[data-tone="limited"]');
  expect(held).not.toBeNull();
  const mark = held?.querySelector<HTMLElement>('[data-slot="log-limited"]');
  // The same shape as the limited lamp in Studio, Team and Settings.
  for (const c of LAMP_SHAPE.limited.split(" ")) expect(mark?.className).toContain(c);
  expect(held?.textContent).toContain("Limited:");
  expect(held?.querySelector('[data-slot="log-cue"]')).toBeNull();
  expect(held?.className).not.toContain("bg-error-surface");
});

test("no lines is a designed state: the ring, the state word and one true line", async () => {
  const el = await render({ status: "ready", data: [] });
  const empty = el.querySelector('[data-slot="log-empty"]');
  expect(empty?.querySelector('[data-slot="state-ring"]')).not.toBeNull();
  expect(empty?.textContent).toContain("Quiet");
  expect(empty?.textContent).toContain("No log lines yet.");
  expect(empty?.querySelector("button")).toBeNull();
});

test("a Project with no lines of its own offers every Project as its next action", async () => {
  const el = await render(
    { status: "ready", data: [line(1, "loop", "web: read 2 Ready issues")] },
    { names: ["api", "web"], selected: "api", summaries: [] },
  );
  const action = el.querySelector<HTMLButtonElement>('[data-slot="log-empty"] button');
  expect(action?.textContent).toBe("Show every Project");
  await act(async () => {
    action?.click();
  });
  expect(rows(el)).toHaveLength(1);
});

test("a failed read is the neutral read fault with its word and Retry, never cue red", async () => {
  const el = await render({ status: "error", error: "the daemon could not read it" });
  const fault = el.querySelector<HTMLElement>('[data-slot="read-fault"]');
  expect(fault?.textContent).toContain("Not read");
  expect(fault?.textContent).toContain("Could not load the log.");
  expect(fault?.innerHTML).not.toContain("bg-error");
  await act(async () => {
    fault?.querySelector("button")?.click();
  });
  expect(retry).toHaveBeenCalledOnce();
});

test("reduced motion shows each end state at once: every Logs motion is a token the rule stops", async () => {
  const el = await render({ status: "ready", data: LINES });
  expectReducedMotion(el.querySelector('section[aria-label="Log"]'), 20);
});
