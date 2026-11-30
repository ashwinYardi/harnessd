// The teammate's character (D-075, docs/design/studio/personas.md): an Open Peeps face
// drawn by DiceBear in the browser — @dicebear/core 9.x, MIT, by Florian Körner
// (https://github.com/dicebear/dicebear), over the Open Peeps collection, CC0 1.0, by
// Pablo Stanley (https://github.com/dicebear/dicebear/tree/main/packages/collection-open-peeps).
// The seed is the agent's name, so a teammate keeps its character and a rename makes a new
// one on purpose. The state picks the expression; glasses only, so the eyes stay visible;
// no mask. The role colour is the theatre-gel disc behind the face, never a state, and the
// role mark sits on a small disc at the bottom right (40 px and up). Every state shows a
// shape on the character — the working ring (the only loop), a dashed amber ring for
// limited, the steady cue lamp for needs you and blocked, a hollow hold lamp for paused —
// and the word next to it comes from lib/agentState.ts. Reduced motion stops the ring.
// The character is decorative: the agent's name sits next to it, so the avatar stays
// aria-hidden, and it renders as an <img> with a data URI, so copies never share ids.

import { createAvatar } from "@dicebear/core";
import * as openPeeps from "@dicebear/open-peeps";
import type { AgentRole } from "@harnessd/shared";
import {
  AppWindowIcon,
  CompassIcon,
  FlaskConicalIcon,
  ScanEyeIcon,
  ServerIcon,
} from "lucide-react";
import { useMemo } from "react";
import { type AgentCardState, agentStateWord } from "../lib/agentState.ts";
import { cn } from "../lib/cn.ts";

/**
 * The character's states: the card's live states (lib/agentState.ts), plus `won`, the
 * shipped face that merged work shows (personas.md, "Shipped"): a smile, no ring, no mark.
 */
export type AgentAvatarState = AgentCardState | "won";

/** The fixed size ramp (personas.md): size tells importance, colour never does. */
export type AgentAvatarSize = 20 | 24 | 28 | 32 | 40 | 56 | 72;

/** The expression each state draws on the face (personas.md, "State treatments"). */
const FACE = {
  working: "driven",
  idle: "calm",
  needs_you: "concerned",
  limited: "tired",
  blocked: "solemn",
  // A paused loop is a held state, not a worried one: the calm face carries it.
  paused: "calm",
  won: "smile",
} as const;

/** Glasses only: no sunglasses, so the eyes stay visible (personas.md, "Seed rule"). */
const ACCESSORIES = ["glasses", "glasses2", "glasses3", "glasses4", "glasses5"] as const;

/**
 * The character as a data URI: the same name and state always give the same bytes, so the
 * avatar is stable across renders, processes and themes.
 */
export function avatarDataUri(name: string, state: AgentAvatarState): string {
  return createAvatar(openPeeps, {
    seed: name,
    face: [FACE[state]],
    accessories: [...ACCESSORIES],
    maskProbability: 0,
    size: 128,
  }).toDataUri();
}

/** The ramp as classes, so every size is one of the seven fixed steps. */
const AV_SIZE: Record<AgentAvatarSize, string> = {
  20: "size-5",
  24: "size-6",
  28: "size-7",
  32: "size-8",
  40: "size-10",
  56: "size-14",
  72: "size-18",
};

/** The role's theatre gel (tokens.md, "Role gels"), the same in both themes. */
const GEL: Record<AgentRole, string> = {
  coordinator: "bg-(--gel-coordinator)",
  backend: "bg-(--gel-backend)",
  frontend: "bg-(--gel-frontend)",
  reviewer: "bg-(--gel-reviewer)",
  qa: "bg-(--gel-qa)",
};

/** The role's mark, one lucide icon per role (personas.md, "Role colours and marks"). */
const MARK: Record<AgentRole, typeof CompassIcon> = {
  coordinator: CompassIcon,
  backend: ServerIcon,
  frontend: AppWindowIcon,
  reviewer: ScanEyeIcon,
  qa: FlaskConicalIcon,
};

/** The ring states: working turns, limited and blocked hold still. */
const RING_TRACK: Partial<Record<AgentAvatarState, string>> = {
  working: "stroke-success/30",
  limited: "stroke-warning [stroke-dasharray:3_5]",
  blocked: "stroke-error",
};

export interface AgentAvatarProps {
  /** The agent's name: the seed, so the name draws the character. */
  name: string;
  /** The agent's role: its gel is the disc and its mark sits on the character. */
  agentRole: AgentRole;
  /** One of the seven fixed sizes. */
  size: AgentAvatarSize;
  /** The live state (lib/agentState.ts): it picks the face and the shape. */
  state: AgentAvatarState;
  /** The ring fades in on mount (motion.md, "Ring enter"). A view that shows a snapshot,
   *  not a change, turns it off, so its first render plays no motion. */
  ringEnter?: boolean;
  className?: string;
}

export function AgentAvatar({
  name,
  agentRole,
  size,
  state,
  ringEnter = true,
  className,
}: AgentAvatarProps) {
  // One generation per name and state: the same pair gives the same URI.
  const uri = useMemo(() => avatarDataUri(name, state), [name, state]);
  const track = RING_TRACK[state];
  const Mark = MARK[agentRole];
  // The lamp scales down with the character; below 40 px the mark gives way to it.
  const small = size < 40;
  return (
    <span
      aria-hidden="true"
      className={cn("relative inline-flex shrink-0 rounded-full", AV_SIZE[size], className)}
      data-state={state}
      data-slot="agent-avatar"
    >
      <span className={cn("absolute inset-0 overflow-hidden rounded-full", GEL[agentRole])}>
        <img
          alt=""
          className={cn(
            "block size-full translate-y-[4%] scale-[1.04]",
            state === "idle" && "[filter:saturate(0.8)]",
          )}
          decoding="async"
          height={size}
          src={uri}
          width={size}
        />
      </span>
      {track !== undefined && (
        <svg
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -inset-1 overflow-visible",
            ringEnter && "animate-ring-enter",
          )}
          data-slot="agent-ring"
          viewBox="0 0 44 44"
        >
          <circle
            className={cn("fill-none stroke-2 [vector-effect:non-scaling-stroke]", track)}
            cx="22"
            cy="22"
            data-slot="agent-ring-track"
            r="21"
          />
          {state === "working" && (
            <path
              className="fill-none stroke-2 stroke-success [transform-origin:50%_50%] [vector-effect:non-scaling-stroke] animate-ring-run motion-reduce:animate-none"
              d="M22 1 A21 21 0 0 1 39.73 33.25"
              data-slot="agent-arc"
              strokeLinecap="round"
            />
          )}
        </svg>
      )}
      {/* personas.md: 20 and 24 px hide the mark; 28 px and up carry it. */}
      {size >= 28 && state !== "won" && (
        <span
          className={cn(
            "absolute right-[-3px] bottom-[-3px] grid place-items-center rounded-full text-(--gel-ink) shadow-[0_0_0_2px_var(--surface)]",
            GEL[agentRole],
            size >= 56 ? "size-5.5" : size >= 40 ? "size-4" : "size-3.5",
          )}
          data-slot="agent-mark"
        >
          <Mark className="size-[62%] stroke-[2.25]" />
        </span>
      )}
      {(state === "needs_you" || state === "blocked") && (
        <span
          className={cn(
            "absolute top-[-2px] right-[-2px] rounded-full bg-error shadow-[0_0_0_2px_var(--surface)]",
            small ? "size-2.5" : "size-3",
          )}
          data-slot="agent-lamp"
        />
      )}
      {state === "paused" && (
        <span
          className={cn(
            "absolute top-[-2px] right-[-2px] rounded-full border-2 border-warning bg-transparent shadow-[0_0_0_2px_var(--surface)]",
            small ? "size-2.5" : "size-3",
          )}
          data-slot="agent-lamp"
        />
      )}
    </span>
  );
}

/** The lamp shapes (personas.md): solid go, cue with its soft ring, hollow hold and grey. */
const LAMP_SHAPE: Record<AgentCardState, string> = {
  working: "bg-success",
  needs_you: "bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]",
  blocked: "bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]",
  limited: "border-2 border-warning bg-transparent",
  paused: "border-2 border-warning bg-transparent",
  idle: "border-2 border-placeholder bg-transparent",
};

/** The word's tint follows its lamp; the cue words read at the comp's signal weight. */
const LAMP_WORD: Record<AgentCardState, string> = {
  working: "text-success-foreground",
  needs_you: "font-semibold text-error-foreground",
  blocked: "font-semibold text-error-foreground",
  limited: "text-warning-foreground",
  paused: "text-warning-foreground",
  idle: "text-muted-foreground",
};

/**
 * The state's lamp and word (personas.md): every state says itself in a shape and a word,
 * never colour alone. The word defaults to the state's one word; a caller with richer
 * facts (the issue key, the reset time) passes them as the text.
 */
export function AgentStateLamp({
  state,
  text,
  className,
}: {
  state: AgentCardState;
  text?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-2 text-meta text-muted-foreground",
        LAMP_WORD[state],
        className,
      )}
      data-state={state}
      data-slot="agent-state"
    >
      <span
        aria-hidden="true"
        className={cn("inline-block size-2.5 shrink-0 rounded-full", LAMP_SHAPE[state])}
        data-slot="agent-state-lamp"
      />
      <span className="min-w-0 break-words">{text ?? agentStateWord(state)}</span>
    </span>
  );
}
