// The seeded Open Peeps character (D-075): the same name gives the same data URI, the state
// picks the face, the size comes from the fixed ramp, the role mark reads at 40 px and up,
// every state shows its shape and its word, and reduced motion stops the ring. The character
// is decorative: the agent's name sits next to it, so the whole avatar stays aria-hidden.

import type { AgentRole } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  AgentAvatar,
  type AgentAvatarState,
  AgentStateLamp,
  avatarDataUri,
} from "./agent-avatar.tsx";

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

function draw(
  name: string,
  state: AgentAvatarState,
  size: 20 | 24 | 28 | 32 | 40 | 56 | 72 = 40,
  agentRole: AgentRole = "backend",
): HTMLElement {
  act(() => {
    root?.render(<AgentAvatar agentRole={agentRole} name={name} size={size} state={state} />);
  });
  const el = container?.querySelector<HTMLElement>('[data-slot="agent-avatar"]');
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

test("the same name gives the same character, as a data URI; the avatar is decorative", () => {
  const first = draw("backend", "idle");
  const img = first.querySelector("img");
  // The name sits next to the avatar, so the character itself stays out of the tree.
  expect(first.getAttribute("aria-hidden")).toBe("true");
  expect(first.getAttribute("data-state")).toBe("idle");
  expect(img?.getAttribute("alt")).toBe("");
  const src = img?.getAttribute("src");
  expect(src).toBe(avatarDataUri("backend", "idle"));
  expect(src).toMatch(/^data:image\/svg\+/);
  expect(src).toBe(draw("backend", "idle").querySelector("img")?.getAttribute("src"));
});

test("a rename makes a new character, and the state picks the face", () => {
  expect(draw("backend", "idle").querySelector("img")?.getAttribute("src")).not.toBe(
    draw("coordinator", "idle").querySelector("img")?.getAttribute("src"),
  );
  // The expression follows the state (personas.md), so another state redraws the face.
  expect(draw("backend", "working").querySelector("img")?.getAttribute("src")).not.toBe(
    draw("backend", "idle").querySelector("img")?.getAttribute("src"),
  );
  // Paused shares idle's calm face.
  expect(draw("backend", "paused").querySelector("img")?.getAttribute("src")).toBe(
    draw("backend", "idle").querySelector("img")?.getAttribute("src"),
  );
});

test("the size comes from the fixed ramp; a size off the ramp fails to type-check", () => {
  for (const size of [20, 24, 28, 32, 40, 56, 72] as const) {
    const img = draw("backend", "idle", size).querySelector("img");
    expect(img?.getAttribute("width")).toBe(String(size));
    expect(img?.getAttribute("height")).toBe(String(size));
  }
  expect(
    // @ts-expect-error -- the ramp is the contract: 44 px is not one of the fixed sizes
    <AgentAvatar agentRole="backend" name="backend" size={44} state="idle" />,
  ).toBeDefined();
});

test("the role mark reads at 28 px and up, and hides at 20 and 24 px (personas.md)", () => {
  for (const size of [20, 24] as const) {
    expect(draw("backend", "idle", size).querySelector('[data-slot="agent-mark"]')).toBeNull();
  }
  for (const size of [28, 32, 40, 56, 72] as const) {
    expect(draw("backend", "idle", size).querySelector('[data-slot="agent-mark"]')).not.toBeNull();
  }
});

test("every state shows its shape; the working ring is the only loop", () => {
  // Working: the green ring with the turning arc.
  const arc = draw("backend", "working").querySelector<HTMLElement>('[data-slot="agent-arc"]');
  expect(arc).not.toBeNull();
  expect(arc?.className).toContain("animate-ring-run");
  // Limited: the dashed amber ring, still — no arc.
  const limited = draw("backend", "limited");
  expect(limited.querySelector<HTMLElement>('[data-slot="agent-ring-track"]')?.className).toContain(
    "stroke-warning",
  );
  expect(limited.querySelector('[data-slot="agent-arc"]')).toBeNull();
  // Needs you: the steady cue lamp, no ring.
  const needs = draw("backend", "needs_you");
  expect(needs.querySelector<HTMLElement>('[data-slot="agent-lamp"]')?.className).toContain(
    "bg-error",
  );
  expect(needs.querySelector('[data-slot="agent-ring"]')).toBeNull();
  // Blocked: the solid cue ring and the cue lamp.
  const blocked = draw("backend", "blocked");
  expect(blocked.querySelector<HTMLElement>('[data-slot="agent-ring-track"]')?.className).toContain(
    "stroke-error",
  );
  expect(blocked.querySelector('[data-slot="agent-lamp"]')).not.toBeNull();
  // Paused: the calm face, no ring, a hollow hold lamp.
  const paused = draw("backend", "paused");
  expect(paused.querySelector<HTMLElement>('[data-slot="agent-lamp"]')?.className).toContain(
    "border-warning",
  );
  expect(paused.querySelector('[data-slot="agent-ring"]')).toBeNull();
  // Idle: no ring, no lamp, the face rests at a lower saturation.
  const idle = draw("backend", "idle");
  expect(idle.querySelector('[data-slot="agent-ring"]')).toBeNull();
  expect(idle.querySelector('[data-slot="agent-lamp"]')).toBeNull();
  expect(idle.querySelector("img")?.className).toContain("saturate(0.8)");
});

test("the won face smiles with no ring, no mark and no lamp (MET-326)", () => {
  const won = draw("backend", "won");
  expect(won.getAttribute("data-state")).toBe("won");
  expect(won.querySelector('[data-slot="agent-ring"]')).toBeNull();
  expect(won.querySelector('[data-slot="agent-mark"]')).toBeNull();
  expect(won.querySelector('[data-slot="agent-lamp"]')).toBeNull();
  expect(won.querySelector("img")?.getAttribute("src")).toBe(avatarDataUri("backend", "won"));
});

test("reduced motion stops the ring: the arc carries the stop utility", () => {
  const arc = draw("backend", "working").querySelector<HTMLElement>('[data-slot="agent-arc"]');
  expect(arc?.className).toContain("motion-reduce:animate-none");
});

test("every state pairs its lamp with a word, never colour alone", () => {
  const words: Record<Exclude<AgentAvatarState, "won">, string> = {
    working: "Working",
    idle: "Idle",
    needs_you: "Needs you",
    limited: "Limited",
    blocked: "Blocked",
    paused: "Paused",
  };
  for (const state of Object.keys(words) as Array<keyof typeof words>) {
    act(() => {
      root?.render(<AgentStateLamp state={state} />);
    });
    const line = container?.querySelector<HTMLElement>('[data-slot="agent-state"]');
    expect(line).not.toBeNull();
    expect(line?.textContent).toBe(words[state]);
    expect(line?.querySelector('[data-slot="agent-state-lamp"]')).not.toBeNull();
  }
});
