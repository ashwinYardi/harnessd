// The teammate's avatar (MET-305, D-072): an original portrait harnessd draws itself, from a
// hash of the agent's name — so a name always draws the same teammate, and two names rarely
// draw the same one. Shapes only, from the zinc ramp; state colour lives on the marks, never
// on the portrait. It is decorative: the agent's name sits next to it, so the SVG is hidden
// from assistive tech. The state shows on the avatar too: a soft ring while working, still
// when idle, a corner mark when waiting or limited. Reduced motion stops the ring.
import { cn } from "../lib/cn.ts";

/** The live states a card derives from real events (lib/agentState.ts). */
export type AgentAvatarState = "idle" | "working" | "waiting" | "limited";

/** FNV-1a, one 32-bit word from the name: stable across renders, processes and themes. */
export function hashName(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The traits a hash picks. Kept wide on purpose: six teammates must not read as two faces. */
export function traitsOf(seed: number) {
  return {
    round: (seed & 1) === 0,
    wide: (seed & 2) === 0,
    style: (seed >>> 2) % 6,
    glasses: (seed & 32) === 0,
    beard: (seed & 64) !== 0,
    ears: (seed & 128) !== 0,
    tilt: ((seed >>> 8) % 3) - 1,
  };
}

export interface AgentAvatarProps {
  name: string;
  state: AgentAvatarState;
  className?: string;
}

export function AgentAvatar({ name, state, className }: AgentAvatarProps) {
  const { round, wide, style, glasses, beard, ears, tilt } = traitsOf(hashName(name));
  return (
    <span
      className={cn("relative inline-flex size-11 shrink-0 rounded-xl bg-accent", className)}
      data-state={state}
      data-slot="agent-avatar"
    >
      <svg
        aria-hidden="true"
        className="size-full"
        focusable="false"
        viewBox="0 0 48 48"
        xmlns="http://www.w3.org/2000/svg"
      >
        <g transform={tilt === 0 ? undefined : `rotate(${tilt * 5} 24 24)`}>
          {/* Shoulders, then the head: a bust drawn from a few primitives. */}
          <path
            className="fill-zinc-400 dark:fill-zinc-500"
            d={wide ? "M7 46c0-9 7.5-14 17-14s17 5 17 14z" : "M10 46c0-8 6-13 14-13s14 5 14 13z"}
          />
          {round ? (
            <circle className="fill-zinc-200 dark:fill-zinc-600" cx="24" cy="18" r="11" />
          ) : (
            <rect
              className="fill-zinc-200 dark:fill-zinc-600"
              height="22"
              rx="8"
              width="22"
              x="13"
              y="7"
            />
          )}
          {/* Ears read at card size and widen the silhouette. */}
          {ears && (
            <g className="fill-zinc-200 dark:fill-zinc-600">
              <circle cx="12.5" cy="20" r="2.4" />
              <circle cx="35.5" cy="20" r="2.4" />
            </g>
          )}
          {/* Hair and headwear: one of six caps, from a bowl cut to a topknot. */}
          {style === 0 && (
            <path className="fill-zinc-500 dark:fill-zinc-300" d="M13 18a11 11 0 0 1 22 0z" />
          )}
          {style === 1 && (
            <path className="fill-zinc-500 dark:fill-zinc-300" d="M17 15a7 7 0 0 1 14 0z" />
          )}
          {style === 2 && (
            <path
              className="fill-zinc-500 dark:fill-zinc-300"
              d="M13 18a11 11 0 0 1 22 0c0-6.5-4.5-9.5-11-9.5S13 11.5 13 18z"
            />
          )}
          {style === 3 && (
            <path
              className="fill-zinc-500 dark:fill-zinc-300"
              d="M13 18a11 11 0 0 1 22 0z"
              transform="rotate(-14 24 18)"
            />
          )}
          {style === 4 && (
            <path
              className="fill-zinc-500 dark:fill-zinc-300"
              d="M13 18a11 11 0 0 1 22 0z"
              transform="rotate(14 24 18)"
            />
          )}
          {style === 5 && (
            <g className="fill-zinc-500 dark:fill-zinc-300">
              <circle cx="24" cy="7.5" r="3" />
              <path d="M15 19a9 9 0 0 1 18 0z" />
            </g>
          )}
          {beard && (
            <path className="fill-zinc-400 dark:fill-zinc-500" d="M16 22a8 8 0 0 0 16 0z" />
          )}
          {glasses && (
            <g className="stroke-zinc-500 dark:stroke-zinc-300" fill="none" strokeWidth="1.6">
              <circle cx="19.5" cy="20" r="3.2" />
              <circle cx="28.5" cy="20" r="3.2" />
              <path d="M22.7 20h2.6" />
            </g>
          )}
        </g>
      </svg>
      {state === "working" && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-0.5 animate-pulse rounded-[inherit] ring-2 ring-success motion-reduce:animate-none"
        />
      )}
      {/* A plain wait and a limit are both held states, so the mark reads hold amber. Cue red
          is the coordinator's needs-you cue lamp, which lands with the state treatments
          (personas.md, the next part). */}
      {(state === "waiting" || state === "limited") && (
        <span
          aria-hidden="true"
          className="absolute -end-1 -top-1 size-3 rounded-full border-2 border-card bg-warning"
        />
      )}
    </span>
  );
}
