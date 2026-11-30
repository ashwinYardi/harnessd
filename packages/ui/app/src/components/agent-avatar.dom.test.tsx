// The generated avatar (MET-305): the same name draws the same portrait, different names
// usually differ, it stays decorative, and the state shows as a ring or a corner mark.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AgentAvatar } from "./agent-avatar.tsx";

let container: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
});

function draw(name: string, state: "idle" | "working" | "waiting" | "limited"): HTMLElement {
  act(() => {
    root?.render(<AgentAvatar name={name} state={state} />);
  });
  const el = container?.querySelector<HTMLElement>('[data-slot="agent-avatar"]');
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

test("the same name draws the same portrait; the portrait is decorative", () => {
  const first = draw("backend", "idle");
  const again = draw("backend", "idle");
  const svg = first.querySelector("svg");
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
  expect(svg?.innerHTML).toBe(again.querySelector("svg")?.innerHTML);
});

test("different names usually draw different portraits", () => {
  const a = draw("backend", "idle").querySelector("svg")?.innerHTML;
  const b = draw("coordinator", "idle").querySelector("svg")?.innerHTML;
  expect(a).not.toBe(b);
});

test("working shows the soft ring; idle stays still", () => {
  expect(draw("backend", "working").querySelector(".animate-pulse")).not.toBeNull();
  expect(draw("backend", "idle").querySelector(".animate-pulse")).toBeNull();
});

test("waiting and limited show the hold mark; neither is cue red", () => {
  const waiting = draw("backend", "waiting");
  expect(waiting.getAttribute("data-state")).toBe("waiting");
  expect(waiting.querySelector(".bg-warning")).not.toBeNull();
  // A plain wait (a stopping run, pause, setup) is a held state, not "needs you".
  expect(waiting.querySelector(".bg-error")).toBeNull();
  expect(waiting.querySelector(".bg-destructive")).toBeNull();
  const limited = draw("backend", "limited");
  expect(limited.getAttribute("data-state")).toBe("limited");
  expect(limited.querySelector(".bg-warning")).not.toBeNull();
  // Cue red is needs you and blocked only (tokens.md): limited never renders the cue class.
  expect(limited.querySelector(".bg-error")).toBeNull();
  expect(limited.querySelector(".bg-destructive")).toBeNull();
});
