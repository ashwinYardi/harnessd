// The teammate's character (D-075, docs/design/studio/personas.md): an Open Peeps face
// drawn by DiceBear in the browser — @dicebear/core 9.x, MIT, by Florian Körner
// (https://github.com/dicebear/dicebear), over the Open Peeps collection, CC0 1.0, by
// Pablo Stanley (https://github.com/dicebear/dicebear/tree/main/packages/collection-open-peeps).
// A saved preset draws the character, with a name seed for older snapshots. The state picks
// the expression. Glasses keep the eyes visible. The role colour is the theatre-gel disc, and the
// role mark sits on a small disc at the bottom right (40 px and up). Every state shows a
// shape on the character — the working ring (the only loop), a dashed amber ring for
// limited, the steady cue lamp for needs you and blocked, or an amber lamp for failed or paused —
// and the word next to it comes from lib/agentState.ts. Reduced motion stops the ring.
// With `stateMotion` (the Team card, MET-330), a state change after the first render moves:
// the ring enters (260 ms) or leaves (180 ms), and the new face and the cue lamp cross in (180 ms).
// The change comes from the live snapshot, never a timer; the first render shows at once.
// The character is decorative: the agent's name sits next to it, so the avatar stays
// aria-hidden, and it renders as an <img> with a data URI, so copies never share ids.

import { createAvatar } from "@dicebear/core";
import * as openPeeps from "@dicebear/open-peeps";
import {
  type AgentRole,
  CHARACTERS,
  type PresetRoleName,
  type RoleKind,
  rolePresetLook,
} from "@harnessd/shared";
import {
  AppWindowIcon,
  CompassIcon,
  FlaskConicalIcon,
  ScanEyeIcon,
  ServerIcon,
} from "lucide-react";
import {
  type SyntheticEvent,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
  paused: "eyesClosed",
  failed: "blank",
  won: "smile",
} as const;

/** Glasses only: no sunglasses, so the eyes stay visible (personas.md, "Seed rule"). */
const ACCESSORIES = ["glasses", "glasses2", "glasses3", "glasses4", "glasses5"] as const;

/**
 * The character as a data URI: a saved preset and state always give the same bytes, so the
 * avatar is stable across renders, processes and themes.
 */
export function avatarDataUri(name: string, state: AgentAvatarState, character?: string): string {
  const preset = CHARACTERS.find((entry) => entry.id === character);
  return createAvatar(openPeeps, {
    seed: preset?.id ?? name,
    ...(preset === undefined
      ? {}
      : {
          head: [preset.head],
          facialHairProbability: preset.facialHair === null ? 0 : 100,
          ...(preset.facialHair === null ? {} : { facialHair: [preset.facialHair] }),
          skinColor: [preset.skinColor],
          clothingColor: [preset.clothingColor],
        }),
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
const GEL: Record<PresetRoleName, string> = {
  coordinator: "bg-(--gel-coordinator)",
  backend: "bg-(--gel-backend)",
  frontend: "bg-(--gel-frontend)",
  reviewer: "bg-(--gel-reviewer)",
  qa: "bg-(--gel-qa)",
};

/** The role's mark, one lucide icon per role (personas.md, "Role colours and marks"). */
const MARK: Record<PresetRoleName, typeof CompassIcon> = {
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
  /** The agent's name supplies the fallback seed. */
  name: string;
  /** The saved Open Peeps preset ID. */
  character?: string | undefined;
  /** The agent's role: its gel is the disc and its mark sits on the character. */
  agentRole: AgentRole;
  /** The role's kind (D-101): a role that is not a preset wears its kind's preset gel. */
  kind?: RoleKind | undefined;
  /** One of the seven fixed sizes. */
  size: AgentAvatarSize;
  /** The live state (lib/agentState.ts): it picks the face and the shape. */
  state: AgentAvatarState;
  /** The ring fades in on mount (motion.md, "Ring enter"). A view that shows a snapshot,
   *  not a change, turns it off, so its first render plays no motion. */
  ringEnter?: boolean;
  /** Animate each state change after the first render (MET-330): the ring enters from
   *  85 percent or leaves to it, and the face and the cue lamp crossfade. The first render
   *  plays nothing, so `ringEnter` is ignored when this is on. */
  stateMotion?: boolean;
  /** The role mark at 28 px and up. The chat gutter turns it off (MET-332). */
  mark?: boolean;
  className?: string;
}

/** One element that plays its entrance only if asked at mount: a later prop change never
 *  restarts or cuts the animation. */
function useEnterAtMount(enter: boolean): boolean {
  const [played] = useState(enter);
  return played;
}

/** One layer of a crossfade: `out` layers fade to 0 and drop on their transition's end. */
interface Layer<D> {
  id: string;
  data: D;
  out: boolean;
  /** Mounted by a change, so it fades in from @starting-style; the first render never does. */
  enter: boolean;
}

/**
 * The layers of one crossfading part (the face, the ring, the corner lamp). A change marks
 * the old layer out and adds or revives the new one. Each layer moves by CSS transition, so
 * a change during a running fade starts from where the layer stands: nothing jumps or cuts.
 * The change comes from the props (the live snapshot), never a timer.
 */
function useLayers<D>(
  id: string | undefined,
  data: D,
  motion: boolean,
): [ReadonlyArray<Layer<D>>, (id: string) => void] {
  const initial = (): Array<Layer<D>> =>
    id === undefined ? [] : [{ id, data, out: false, enter: false }];
  const [layers, setLayers] = useState<Array<Layer<D>>>(initial);
  const [seen, setSeen] = useState<{ id: string | undefined; data: D }>({ id, data });
  if (seen.id !== id || seen.data !== data) {
    // Adjusting state from the previous render (React's documented pattern): no effect pass.
    setSeen({ id, data });
    if (!motion) setLayers(initial());
    else
      setLayers((prev) => {
        const next = prev.map((layer) =>
          layer.id === id ? { ...layer, data, out: false } : { ...layer, out: true },
        );
        if (id !== undefined && !prev.some((layer) => layer.id === id))
          next.push({ id, data, out: false, enter: true });
        return next;
      });
  }
  const drop = useCallback(
    (gone: string) =>
      setLayers((prev) => prev.filter((layer) => !(layer.id === gone && layer.out))),
    [],
  );
  return [layers, drop];
}

/** Only the layer's own opacity transition ends it: a child's (the track colour) bubbles
 *  past, and the ring's scale may end on its own. */
const ownEnd = (event: SyntheticEvent<Element, globalThis.TransitionEvent>, done: () => void) => {
  // React wraps transitioncancel in a plain SyntheticEvent: read the native propertyName.
  if (event.target === event.currentTarget && event.nativeEvent.propertyName === "opacity") done();
};

/**
 * The ring around the character: a faint track, plus the turning arc while working. One
 * element lives through every ring state and its leave, so the arc never jumps: a change
 * between ring states crosses the track colour and fades the arc where it stands (180 ms).
 * Under stateMotion the ring enters from 85 percent (260 ms, ease-out) and leaves to it
 * (180 ms, ease-in-out) by transition, so a change mid-way turns back from where it stands.
 */
function Ring({
  state,
  motion,
  enter,
  leaving = false,
  onDone,
}: {
  state: AgentAvatarState;
  /** Transition-driven (stateMotion), or the mount-only keyframe entrance. */
  motion: boolean;
  enter: boolean;
  leaving?: boolean;
  onDone?: () => void;
}) {
  const track = RING_TRACK[state];
  const working = state === "working";
  return (
    <svg
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute -inset-1 overflow-visible",
        motion
          ? cn(
              "origin-center transition-[opacity,scale]",
              leaving
                ? "scale-[0.85] opacity-0 duration-(--dur-base) ease-(--ease-in-out)"
                : "duration-(--dur-view) ease-(--ease-out)",
              enter && "starting:scale-[0.85] starting:opacity-0",
            )
          : enter && "animate-ring-enter",
      )}
      data-enter={enter ? "" : undefined}
      data-slot={leaving ? "agent-ring-leaving" : "agent-ring"}
      onTransitionCancel={(event) => {
        if (leaving) ownEnd(event, () => onDone?.());
      }}
      onTransitionEnd={(event) => {
        if (leaving) ownEnd(event, () => onDone?.());
      }}
      viewBox="0 0 44 44"
    >
      <circle
        className={cn(
          "fill-none stroke-2 transition-[stroke] duration-(--dur-base) ease-(--ease-out) [vector-effect:non-scaling-stroke]",
          track,
        )}
        cx="22"
        cy="22"
        data-slot={leaving ? undefined : "agent-ring-track"}
        r="21"
      />
      {/* Out of working the arc holds its angle (paused, not reset) and fades out. */}
      <path
        className={cn(
          "fill-none stroke-2 stroke-success transition-opacity duration-(--dur-base) ease-(--ease-out) [transform-origin:50%_50%] [vector-effect:non-scaling-stroke] animate-ring-run motion-reduce:animate-none",
          !working && "opacity-0 [animation-play-state:paused]",
        )}
        d="M22 1 A21 21 0 0 1 39.73 33.25"
        data-slot={working && !leaving ? "agent-arc" : undefined}
        strokeLinecap="round"
      />
    </svg>
  );
}

/** The corner lamp a state shows, if any. */
const lampOf = (state: AgentAvatarState): "cue" | "hold" | "failed" | undefined => {
  if (state === "needs_you" || state === "blocked") return "cue";
  if (state === "paused") return "hold";
  if (state === "failed") return "failed";
};

/** The crossfade a layer runs under stateMotion: 180 ms ease-out, from where it stands. */
const fadeLayer = (layer: Layer<unknown>) =>
  cn(
    "transition-opacity duration-(--dur-base) ease-(--ease-out)",
    layer.out && "opacity-0",
    layer.enter && "starting:opacity-0",
  );

/** The face box: the old scale(1.04) and 4 percent drop as plain geometry. A transform let a
 *  fading face raster at scale 1, so it went soft until its fade ended. */
const FACE_BOX = "absolute top-[2%] left-[-2%] block size-[104%] max-w-none";
const FACE_CALM = "[filter:saturate(0.8)]";

/**
 * The face crossfade (motion.md, "State crossfade"). The new face sits underneath at full
 * opacity; a copy of the old face goes in at full opacity and fades to 0. The copy goes
 * under the copies still fading from earlier changes, so the first frame is exactly the old
 * image, each older copy keeps its own fade, and the face never dips to the gel or jumps.
 */
function fadeOutFace(host: HTMLElement, src: string, calm: boolean, size: number): void {
  const copy = document.createElement("img");
  copy.alt = "";
  copy.src = src;
  copy.width = size;
  copy.height = size;
  copy.className = cn(FACE_BOX, calm && FACE_CALM);
  copy.dataset.slot = "agent-face-out";
  // No Web Animations: swap at once rather than leave a copy on top for ever.
  if (typeof copy.animate !== "function") return;
  host.prepend(copy);
  const css = getComputedStyle(host);
  // Browsers can serialize the registered time token in seconds.
  const base = css.getPropertyValue("--dur-base").trim();
  const duration = Number.parseFloat(base) * (base.endsWith("ms") ? 1 : 1000);
  const fade = copy.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: Number.isFinite(duration) ? duration : 180,
    easing: css.getPropertyValue("--ease-out").trim() || "ease-out",
    fill: "forwards",
  });
  fade.onfinish = () => copy.remove();
}

export function AgentAvatar({
  name,
  character,
  agentRole,
  kind,
  size,
  state,
  ringEnter = true,
  stateMotion = false,
  mark = true,
  className,
}: AgentAvatarProps) {
  const uri = useMemo(() => avatarDataUri(name, state, character), [name, state, character]);
  const track = RING_TRACK[state];
  const look = rolePresetLook(agentRole, kind);
  const Mark = MARK[look];
  // The lamp scales down with the character; below 40 px the mark gives way to it.
  const small = size < 40;
  // Without stateMotion the ring enters once, at mount, when ringEnter asks for it.
  const enterAtMount = useEnterAtMount(ringEnter);

  // A face change after the first render lays the old face on top to fade out. It starts
  // from the snapshot (a prop change), never a timer; reduced motion shows the new face.
  const fading = useRef<HTMLSpanElement>(null);
  const shownFace = useRef({ uri, calm: state === "idle" });
  useLayoutEffect(() => {
    const before = shownFace.current;
    shownFace.current = { uri, calm: state === "idle" };
    const host = fading.current;
    if (!stateMotion || before.uri === uri || host === null) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    fadeOutFace(host, before.uri, before.calm, size);
  }, [uri, state, stateMotion, size]);
  // A leaving ring keeps the last ring state it drew: an out layer keeps its data.
  const [rings, dropRing] = useLayers(track === undefined ? undefined : "ring", state, stateMotion);
  const [lamps, dropLamp] = useLayers(lampOf(state), undefined, stateMotion);

  return (
    <span
      aria-hidden="true"
      className={cn("relative inline-flex shrink-0 rounded-full", AV_SIZE[size], className)}
      data-state={state}
      data-slot="agent-avatar"
    >
      <span className={cn("absolute inset-0 overflow-hidden rounded-full", GEL[look])}>
        <img
          alt=""
          className={cn(
            FACE_BOX,
            "transition-[filter] duration-(--dur-base) ease-(--ease-out)",
            state === "idle" && FACE_CALM,
          )}
          data-slot="agent-face"
          height={size}
          src={uri}
          width={size}
        />
        {/* The old faces fade out on top (fadeOutFace); React never renders into it. */}
        <span className="absolute inset-0" data-slot="agent-face-fade" ref={fading} />
      </span>
      {/* One slot: the live ring stays mounted through its leave, so its arc never resets. */}
      {stateMotion
        ? rings.map((ring) => (
            <Ring
              enter={ring.enter}
              key={ring.id}
              leaving={ring.out}
              motion
              onDone={() => dropRing(ring.id)}
              state={ring.data}
            />
          ))
        : track !== undefined && <Ring enter={enterAtMount} motion={false} state={state} />}
      {/* personas.md: 20 and 24 px hide the mark; 28 px and up carry it. */}
      {mark && size >= 28 && state !== "won" && (
        <span
          className={cn(
            "absolute right-[-3px] bottom-[-3px] grid place-items-center rounded-full text-(--gel-ink) shadow-[0_0_0_2px_var(--surface)]",
            GEL[look],
            size >= 56 ? "size-5.5" : size >= 40 ? "size-4" : "size-3.5",
          )}
          data-slot="agent-mark"
        >
          <Mark className="size-[62%] stroke-[2.25]" />
        </span>
      )}
      {/* The steady cue or amber lamp. It never
          pulses; under stateMotion it crosses in and out over 180 ms from where it stands. */}
      {lamps.map((lamp) => (
        <span
          className={cn(
            "absolute top-[-2px] right-[-2px] rounded-full shadow-[0_0_0_2px_var(--surface)]",
            lamp.id === "cue" && "bg-error",
            lamp.id === "hold" && "border-2 border-warning bg-transparent",
            lamp.id === "failed" && "bg-warning",
            small ? "size-2.5" : "size-3",
            stateMotion ? fadeLayer(lamp) : enterAtMount && "animate-crossfade",
          )}
          data-enter={lamp.enter && !lamp.out ? "" : undefined}
          data-slot={lamp.out ? "agent-lamp-leaving" : "agent-lamp"}
          key={lamp.id}
          onTransitionCancel={(event) => {
            if (lamp.out) ownEnd(event, () => dropLamp(lamp.id));
          }}
          onTransitionEnd={(event) => {
            if (lamp.out) ownEnd(event, () => dropLamp(lamp.id));
          }}
        />
      ))}
    </span>
  );
}

/** The lamp shapes (personas.md): solid go, cue with its soft ring, hollow hold and grey. */
/** The lamp shape of each state; Logs reuses it, so a state has one mark across the app. */
export const LAMP_SHAPE: Record<AgentCardState, string> = {
  working: "border-2 border-transparent bg-success",
  needs_you:
    "border-2 border-transparent bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]",
  blocked:
    "border-2 border-transparent bg-error shadow-[0_0_0_3px_color-mix(in_oklch,var(--error)_22%,transparent)]",
  failed: "border-2 border-transparent bg-warning",
  limited: "border-2 border-warning bg-transparent",
  paused: "border-2 border-warning bg-transparent",
  idle: "border-2 border-placeholder bg-transparent",
};

/** The word's tint follows its lamp; the cue words read at the comp's signal weight. */
const LAMP_WORD: Record<AgentCardState, string> = {
  working: "text-success-foreground",
  needs_you: "font-semibold text-error-foreground",
  blocked: "font-semibold text-error-foreground",
  failed: "text-warning-foreground",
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
        // text-xs is the 12 px meta size: cn() reads text-meta as a colour and would drop it.
        "inline-flex min-w-0 items-start gap-2 text-muted-foreground text-xs transition-colors duration-(--dur-base) ease-(--ease-out)",
        LAMP_WORD[state],
        className,
      )}
      data-state={state}
      data-slot="agent-state"
    >
      <span
        aria-hidden="true"
        className={cn(
          // The lamp changes by crossfade (180 ms): its fill, ring and border colours cross.
          // It centres on the first line, so a wrapped word keeps its lamp at the start.
          "mt-[calc((1lh-0.625rem)/2)] inline-block size-2.5 shrink-0 rounded-full transition-[background-color,border-color,box-shadow] duration-(--dur-base) ease-(--ease-out)",
          LAMP_SHAPE[state],
        )}
        data-slot="agent-state-lamp"
      />
      <span className="min-w-0 break-words">{text ?? agentStateWord(state)}</span>
    </span>
  );
}

/** The role's name as the chip says it (personas.md, "Role colours and marks"). */
const PRESET_LABEL: Record<PresetRoleName, string> = {
  coordinator: "Coordinator",
  backend: "Backend",
  frontend: "Frontend",
  reviewer: "Reviewer",
  qa: "QA",
};

/** A role's name as the chip says it: a preset's own label, any other role its name. */
export function roleLabel(role: AgentRole): string {
  const look = rolePresetLook(role);
  if (look === role) return PRESET_LABEL[look];
  return role.charAt(0).toUpperCase() + role.slice(1);
}

/** The role chip: the role's gel fill, gel ink and lucide mark. A role, never a state. */
export function RoleChip({
  agentRole,
  kind,
  className,
}: {
  agentRole: AgentRole;
  kind?: RoleKind | undefined;
  className?: string;
}) {
  const look = rolePresetLook(agentRole, kind);
  const Mark = MARK[look];
  return (
    <span
      className={cn(
        // text-xs is the 12 px meta size; a custom size utility would merge away the ink colour.
        "inline-flex shrink-0 items-center gap-1 rounded-full py-0.5 pr-2 pl-1.5 font-semibold text-(--gel-ink) text-xs leading-none",
        GEL[look],
        className,
      )}
      data-agent-role=""
      data-slot="role-chip"
    >
      <Mark aria-hidden="true" className="size-3 stroke-[2.25]" />
      {roleLabel(agentRole)}
    </span>
  );
}
