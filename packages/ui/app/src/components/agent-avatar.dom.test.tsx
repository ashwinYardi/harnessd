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
  character?: string,
): HTMLElement {
  act(() => {
    root?.render(
      <AgentAvatar
        agentRole={agentRole}
        character={character}
        name={name}
        size={size}
        state={state}
      />,
    );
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
});

test("a saved character has a distinct face in every state", () => {
  const states = [
    "working",
    "needs_you",
    "blocked",
    "failed",
    "won",
    "idle",
    "limited",
    "paused",
  ] as const;
  const faces = states.map((state) =>
    draw("backend", state, 40, "backend", "peep-01").querySelector("img")?.getAttribute("src"),
  );
  expect(faces.every(Boolean)).toBe(true);
  expect(new Set(faces).size).toBe(states.length);
  expect(
    draw("renamed", "working", 40, "backend", "peep-01").querySelector("img")?.getAttribute("src"),
  ).toBe(faces[0]);
  expect(avatarDataUri("backend", "idle", "unknown")).toBe(avatarDataUri("backend", "idle"));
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
  // Paused: eyes closed, no ring, a hollow hold lamp.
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
    failed: "Run failed",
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

// --- state-change motion (MET-330, motion.md) -------------------------------------------
// Every part moves by CSS transition, so a change during a running fade turns back from
// where the part stands. An out layer drops on its own transition's end.

function drawMoving(state: AgentAvatarState): HTMLElement {
  act(() => {
    root?.render(
      <AgentAvatar agentRole="backend" name="backend" size={72} state={state} stateMotion />,
    );
  });
  return container?.querySelector<HTMLElement>('[data-slot="agent-avatar"]') as HTMLElement;
}

function end(
  element: Element | null | undefined,
  propertyName = "opacity",
  type: "transitionend" | "transitioncancel" = "transitionend",
): void {
  act(() => {
    const event = Object.assign(new Event(type, { bubbles: true }), { propertyName });
    element?.dispatchEvent(event);
  });
}

const slot = (avatar: HTMLElement, name: string) =>
  Array.from(avatar.querySelectorAll<HTMLElement>(`[data-slot="${name}"]`));

/** jsdom has no Web Animations: each old face's fade is recorded, and its finish is ours. */
interface Fade {
  from: number;
  to: number;
  duration: number;
  onfinish: (() => void) | null;
}
let fades: Fade[] = [];
beforeEach(() => {
  fades = [];
  Element.prototype.animate = ((frames: Keyframe[], options: KeyframeAnimationOptions) => {
    const fade: Fade = {
      from: Number(frames[0]?.opacity),
      to: Number(frames[1]?.opacity),
      duration: Number(options.duration),
      onfinish: null,
    };
    fades.push(fade);
    return fade as unknown as Animation;
  }) as Element["animate"];
});
afterEach(() => {
  delete (Element.prototype as { animate?: unknown }).animate;
});

test("with stateMotion the first render plays nothing; idle to working enters the ring", () => {
  const first = drawMoving("working");
  const still = first.querySelector<SVGElement>('[data-slot="agent-ring"]');
  expect(still?.hasAttribute("data-enter")).toBe(false);
  expect(still?.getAttribute("class")).not.toContain("starting:");
  expect(first.querySelector('[data-slot="agent-face-out"]')).toBeNull();
  // The ring leaves, and its leave ends; the next working mounts a new ring.
  end(drawMoving("idle").querySelector('[data-slot="agent-ring-leaving"]'));
  const working = drawMoving("working");
  const ring = working.querySelector<SVGElement>('[data-slot="agent-ring"]');
  expect(ring?.hasAttribute("data-enter")).toBe(true);
  // The ring enters from 85 percent over the view duration, ease-out.
  expect(ring?.getAttribute("class")).toContain("starting:scale-[0.85]");
  expect(ring?.getAttribute("class")).toContain("duration-(--dur-view)");
  expect(working.querySelector('[data-slot="agent-arc"]')?.getAttribute("class")).toContain(
    "animate-ring-run",
  );
});

test("a face crossfade uses the base duration even when CSS reports seconds", () => {
  const working = drawMoving("working");
  const host = working.querySelector<HTMLElement>('[data-slot="agent-face-fade"]');
  host?.style.setProperty("--dur-base", "0.18s");
  drawMoving("paused");
  expect(fades[0]?.duration).toBe(180);
});

test("a finish lets the ring leave and crossfades to the calm face", () => {
  drawMoving("working");
  const idle = drawMoving("idle");
  expect(idle.querySelector('[data-slot="agent-ring"]')).toBeNull();
  const leaving = idle.querySelector<SVGElement>('[data-slot="agent-ring-leaving"]');
  expect(leaving?.getAttribute("class")).toContain("scale-[0.85]");
  expect(leaving?.getAttribute("class")).toContain("ease-(--ease-in-out)");
  // The new face sits underneath at full ink; the old one lies on top and fades to 0.
  const face = idle.querySelector<HTMLImageElement>("[data-slot='agent-face']");
  expect(face?.getAttribute("src")).toBe(avatarDataUri("backend", "idle"));
  const out = idle.querySelector<HTMLElement>("[data-slot='agent-face-out']");
  expect(out?.getAttribute("src")).toBe(avatarDataUri("backend", "working"));
  expect(fades.map(({ from, to, duration }) => [from, to, duration])).toEqual([[1, 0, 180]]);
  // The fade's end drops the old face.
  act(() => fades[0]?.onfinish?.());
  expect(idle.querySelector("[data-slot='agent-face-out']")).toBeNull();
});

test("needs you brings a steady cue lamp in by crossfade; limited shows a still dashed ring", () => {
  drawMoving("working");
  const needs = drawMoving("needs_you");
  const lamp = needs.querySelector<HTMLElement>('[data-slot="agent-lamp"]');
  expect(lamp?.className).toContain("bg-error");
  expect(lamp?.className).toContain("starting:opacity-0");
  expect(lamp?.className).toContain("duration-(--dur-base)");
  expect(lamp?.className).not.toContain("pulse");
  const limited = drawMoving("limited");
  expect(limited.querySelector('[data-slot="agent-ring-track"]')?.getAttribute("class")).toContain(
    "stroke-dasharray",
  );
  expect(limited.querySelector('[data-slot="agent-arc"]')).toBeNull();
});

test("the leaving ring is the live ring: its arc keeps turning, so it never jumps", () => {
  const working = drawMoving("working");
  const ring = working.querySelector('[data-slot="agent-ring"]');
  const idle = drawMoving("idle");
  const leaving = idle.querySelector('[data-slot="agent-ring-leaving"]');
  expect(leaving).toBe(ring);
  expect(leaving?.querySelector("path")?.getAttribute("class")).toContain("animate-ring-run");
  // A child's transition (the track colour) does not end the leave.
  end(leaving?.querySelector("circle"));
  expect(idle.querySelector('[data-slot="agent-ring-leaving"]')).not.toBeNull();
  end(leaving);
  expect(idle.querySelector('[data-slot="agent-ring-leaving"]')).toBeNull();
});

test("a cancelled leave still drops the out layers, so no hidden arc keeps turning", () => {
  drawMoving("working");
  const idle = drawMoving("idle");
  end(idle.querySelector('[data-slot="agent-ring-leaving"]'), "opacity", "transitioncancel");
  expect(idle.querySelector('[data-slot="agent-ring-leaving"]')).toBeNull();
  drawMoving("needs_you");
  const back = drawMoving("working");
  end(back.querySelector('[data-slot="agent-lamp-leaving"]'), "opacity", "transitioncancel");
  expect(back.querySelector('[data-slot="agent-lamp-leaving"]')).toBeNull();
});

test("working to limited keeps one ring: the arc holds its angle and fades", () => {
  const working = drawMoving("working");
  const ring = working.querySelector('[data-slot="agent-ring"]');
  const limited = drawMoving("limited");
  expect(limited.querySelector('[data-slot="agent-ring"]')).toBe(ring);
  const arc = limited.querySelector("path")?.getAttribute("class");
  expect(arc).toContain("opacity-0");
  expect(arc).toContain("[animation-play-state:paused]");
  expect(arc).toContain("transition-opacity");
});

test("the cue lamp leaves by crossfade on needs you to working", () => {
  drawMoving("working");
  drawMoving("needs_you");
  const back = drawMoving("working");
  expect(back.querySelector('[data-slot="agent-lamp"]')).toBeNull();
  const out = back.querySelector<HTMLElement>('[data-slot="agent-lamp-leaving"]');
  expect(out?.className).toContain("opacity-0");
  end(out);
  expect(back.querySelector('[data-slot="agent-lamp-leaving"]')).toBeNull();
});

// --- changes that arrive during a running fade ------------------------------------------

test("A to B to C before any fade ends keeps each old face fading on top", () => {
  drawMoving("idle");
  drawMoving("working");
  const third = drawMoving("needs_you");
  const out = slot(third, "agent-face-out").map((face) => face.getAttribute("src"));
  // The newer copy (working) lies under the older one (idle), which keeps its own fade.
  expect(out).toEqual([avatarDataUri("backend", "working"), avatarDataUri("backend", "idle")]);
  expect(slot(third, "agent-face").map((face) => face.getAttribute("src"))).toEqual([
    avatarDataUri("backend", "needs_you"),
  ]);
});

test("a fast change lays the old face under the fading copies, so frame 0 never jumps", () => {
  drawMoving("working");
  const idle = drawMoving("idle");
  const first = idle.querySelector<HTMLElement>("[data-slot='agent-face-out']");
  const needs = drawMoving("needs_you");
  // The idle copy goes under the working copy, both from full: the stack shows the old image.
  expect(slot(needs, "agent-face-out")).toEqual([
    expect.objectContaining({ src: avatarDataUri("backend", "idle") }),
    first,
  ]);
  expect(fades.map(({ from, to }) => [from, to])).toEqual([
    [1, 0],
    [1, 0],
  ]);
});

test("under reduced motion a face change shows the new face at once", () => {
  const media = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes("reduce") })) as never;
  try {
    drawMoving("working");
    const idle = drawMoving("idle");
    expect(idle.querySelector("[data-slot='agent-face-out']")).toBeNull();
    expect(fades).toHaveLength(0);
  } finally {
    window.matchMedia = media;
  }
});

test("idle to working to idle during the enter turns the same ring back out", () => {
  drawMoving("idle");
  const working = drawMoving("working");
  const ring = working.querySelector('[data-slot="agent-ring"]');
  const idle = drawMoving("idle");
  expect(idle.querySelector('[data-slot="agent-ring-leaving"]')).toBe(ring);
  // And back again before the leave ends: the same element, no second entrance.
  const again = drawMoving("working");
  expect(again.querySelector('[data-slot="agent-ring"]')).toBe(ring);
  expect(slot(again, "agent-ring-leaving")).toHaveLength(0);
});

test("needs you to idle to needs you revives the fading lamp, never a new one from 0", () => {
  drawMoving("idle");
  const needs = drawMoving("needs_you");
  const lamp = needs.querySelector('[data-slot="agent-lamp"]');
  drawMoving("idle");
  const again = drawMoving("needs_you");
  expect(again.querySelector('[data-slot="agent-lamp"]')).toBe(lamp);
  expect(slot(again, "agent-lamp-leaving")).toHaveLength(0);
});

test("the calm face keeps its muted filter while it fades out", () => {
  drawMoving("idle");
  const working = drawMoving("working");
  expect(working.querySelector("[data-slot='agent-face-out']")?.className).toContain(
    "saturate(0.8)",
  );
});
