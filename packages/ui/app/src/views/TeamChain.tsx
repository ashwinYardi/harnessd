// A member's run chain (MET-385, D-085), shown in the member sheet (D-090): the main step first, then each fallback,
// with its model, its skip reason and the mark for the step the next run uses. The daemon
// computes the order, the reasons and `next` (the same code as harnessForRun); this view only
// shows them. The owner edits the fallbacks here: Add fallback, a step menu (move, switch the
// harness, remove), Alt+Arrow to
// move and Delete or Backspace to remove with the keyboard, a drag handle for the pointer,
// and Use role default. Every edit calls `onSave` with the whole new list; the parent saves
// it at once through POST /api/team. The main step is fixed first.
import type { AgentView, HarnessCard, HarnessId } from "@harnessd/shared";
import { ArrowRightIcon, EllipsisIcon, GripVerticalIcon, PlusIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { type ModelList, ModelMenu } from "../components/model-menus.tsx";
import { HarnessName, harnessLabel } from "../components/service-logo.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";
import { cn } from "../lib/cn.ts";
import { useNow } from "../lib/now.ts";
import {
  addableHarnesses,
  type FallbackStep,
  moveStep,
  moveStepTo,
  shownFallbacks,
  stepReason,
  whyLine,
} from "./settings/team.ts";

/** An edit the card shows before the route answers, over the chain the daemon sent. */
export interface ChainOverride {
  steps: FallbackStep[];
  /** The daemon's chain when the edit went out; a different chain from the stream replaces it. */
  base: string;
}

export const chainKey = (agent: AgentView): string => JSON.stringify(agent.chain ?? []);

const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const reducedMotion = (): boolean =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const menuButton =
  "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-muted-foreground text-xs outline-none transition-colors duration-(--dur-hover) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

export function TeamChain({
  agent,
  cards,
  models,
  disabled,
  override,
  sourceIsRole,
  onSave,
}: {
  agent: AgentView;
  cards: ReadonlyMap<string, HarnessCard>;
  models: Record<string, ModelList>;
  disabled: boolean;
  override: ChainOverride | undefined;
  /** The saved list is the role order, so there is nothing to reset. */
  sourceIsRole: boolean;
  /** The new fallback list, or null for the role default. */
  /** Resolves false when the save failed or did not run (MET-1040). */
  onSave: (next: FallbackStep[] | null) => Promise<boolean>;
}) {
  // A hold's end shows as a clock: the chain reads the page's 1 s clock itself (MET-1025).
  const now = useNow();
  const list = useRef<HTMLOListElement>(null);
  const focusKey = useRef<string | undefined>(undefined);
  const dragFrom = useRef<number | undefined>(undefined);
  const tops = useRef(new Map<string, number>());

  const daemon = agent.chain;
  // An edit shows at once: its steps keep what the daemon said about each harness.
  const steps = (() => {
    if (daemon === undefined || daemon[0] === undefined) return undefined;
    if (override === undefined) return daemon;
    return [
      daemon[0],
      ...override.steps.map((s) => {
        const known = daemon.find((d) => d.harness === s.harness);
        return {
          harness: s.harness,
          model: s.model,
          source: "fallback" as const,
          ...(known?.skip ? { skip: known.skip } : {}),
          ...(known?.until ? { until: known.until } : {}),
        };
      }),
    ];
  })();

  const order = steps?.map((s) => s.harness).join(",") ?? "";
  // Reorder motion (motion.md): each step slides from its old place over 180 ms. Reduced
  // motion, and a browser with no Web Animations, show the end state at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the order changes.
  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    const next = new Map<string, number>();
    for (const el of root.querySelectorAll<HTMLElement>("[data-chain-step]")) {
      const key = el.getAttribute("data-chain-step") ?? "";
      const top = el.offsetTop;
      next.set(key, top);
      const before = tops.current.get(key);
      if (before !== undefined && before !== top && !reducedMotion() && el.animate) {
        el.animate(
          [{ transform: `translateY(${before - top}px)` }, { transform: "translateY(0)" }],
          { duration: 180, easing: EASE_OUT },
        );
      }
    }
    tops.current = next;
    if (focusKey.current !== undefined) {
      root
        .querySelector<HTMLElement>(`[data-chain-step="${focusKey.current}"]`)
        ?.focus({ preventScroll: true });
      focusKey.current = undefined;
    }
  }, [order]);

  if (steps === undefined) return null;
  const fallbacks = shownFallbacks(steps);
  // The mark follows the daemon's `next`, by harness while an edit is pending.
  const nextHarness = daemon?.[agent.next ?? -1]?.harness;
  const nextIndex = steps.findIndex((s) => s.harness === nextHarness);
  const why = override === undefined ? whyLine(steps, agent.next, now) : undefined;
  const addable = addableHarnesses(cards, agent.harness, fallbacks);
  const stepKey = (harness: HarnessId) => `${agent.name}:${harness}`;

  const commit = (nextList: FallbackStep[], focus?: HarnessId) => {
    if (focus !== undefined) focusKey.current = stepKey(focus);
    return onSave(nextList);
  };
  const move = (i: number, delta: number) => {
    const target = fallbacks[i];
    if (!target) return;
    const moved = moveStep(fallbacks, i, delta);
    if (moved.every((s, j) => s === fallbacks[j])) return;
    commit(moved, target.harness);
  };
  const remove = (i: number) => {
    const next = fallbacks.filter((_, j) => j !== i);
    // Focus goes to the neighbour that takes the removed step's place.
    const neighbour = next[Math.min(i, next.length - 1)];
    commit(next, neighbour?.harness);
  };
  // A new harness takes its own default model: the old model belongs to the old harness.
  const setHarness = (i: number, harness: HarnessId) =>
    commit(
      fallbacks.map((s, j) => (j === i ? { harness, model: "" } : s)),
      harness,
    );
  const setModel = (i: number, model: string) =>
    commit(fallbacks.map((s, j) => (j === i ? { ...s, model } : s)));

  return (
    <div className="grid gap-2" data-slot="team-chain">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-muted-foreground text-xs">Harness order</span>
        <div className="flex items-center gap-1">
          {!sourceIsRole && (
            <button
              className={menuButton}
              disabled={disabled}
              onClick={() => onSave(null)}
              type="button"
            >
              Use role default
            </button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  aria-label={`Add fallback for ${agent.name}`}
                  className={menuButton}
                  disabled={disabled || addable.length === 0}
                  type="button"
                />
              }
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
              Add fallback
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" data-agent-menu={agent.name}>
              {addable.map((id) => (
                <DropdownMenuItem
                  key={id}
                  onClick={() => commit([...fallbacks, { harness: id, model: "" }], id)}
                >
                  <HarnessName harness={id} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <ol className="grid gap-1" ref={list}>
        {steps.map((step, index) => {
          const main = index === 0;
          const fi = index - 1;
          const reason = stepReason(step, now);
          const isNext = index === nextIndex;
          const name = harnessLabel(step.harness);
          return (
            <li
              aria-keyshortcuts={main ? undefined : "Alt+ArrowUp Alt+ArrowDown Delete"}
              aria-label={`${name}${main ? ", main" : `, fallback ${fi + 1}`}`}
              className={cn(
                "grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-lg border bg-card px-2 py-1.5 text-xs outline-none transition-[border-color,background-color] duration-(--dur-hover) ease-(--ease-out) focus-visible:ring-2 focus-visible:ring-ring",
                isNext && "border-input bg-accent/40",
              )}
              data-chain-step={stepKey(step.harness)}
              data-next={isNext || undefined}
              key={step.harness}
              onDragOver={(event) => {
                if (!main && dragFrom.current !== undefined) event.preventDefault();
              }}
              onDrop={(event) => {
                const from = dragFrom.current;
                dragFrom.current = undefined;
                if (main || from === undefined || from === fi) return;
                event.preventDefault();
                commit(moveStepTo(fallbacks, from, fi), fallbacks[from]?.harness);
              }}
              onKeyDown={(event) => {
                if (main || disabled || event.target !== event.currentTarget) return;
                if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
                  event.preventDefault();
                  move(fi, event.key === "ArrowUp" ? -1 : 1);
                } else if (event.key === "Delete" || event.key === "Backspace") {
                  event.preventDefault();
                  remove(fi);
                }
              }}
              // biome-ignore lint/a11y/noNoninteractiveTabindex: the focused step is the keyboard target for Alt+Arrow and Delete.
              tabIndex={0}
            >
              {main ? (
                <span aria-hidden="true" className="size-4" />
              ) : (
                <button
                  aria-label={`Drag ${name} to reorder`}
                  className="inline-flex size-4 cursor-grab items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing disabled:opacity-50"
                  data-slot="chain-handle"
                  disabled={disabled}
                  draggable={!disabled}
                  onDragEnd={() => {
                    dragFrom.current = undefined;
                  }}
                  onDragStart={(event) => {
                    dragFrom.current = fi;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", step.harness);
                  }}
                  tabIndex={-1}
                  type="button"
                >
                  <GripVerticalIcon aria-hidden="true" className="size-3.5" />
                </button>
              )}
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <HarnessName className="font-medium" harness={step.harness} />
                {main ? (
                  <span className="truncate text-muted-foreground" data-slot="chain-model">
                    {step.model === "" ? "Default" : step.model}
                  </span>
                ) : null}
                {step.source === "role" && (
                  <span className="text-muted-foreground" data-slot="chain-source">
                    Role default
                  </span>
                )}
                {isNext && (
                  <span
                    className="inline-flex items-center gap-0.5 rounded-sm bg-accent px-1 font-semibold text-foreground"
                    data-slot="chain-next"
                  >
                    <ArrowRightIcon aria-hidden="true" className="size-3" />
                    Next run
                  </span>
                )}
                {reason !== undefined && (
                  <span
                    className={cn(
                      "min-w-0",
                      step.skip === "limited" ? "text-warning-foreground" : "text-muted-foreground",
                    )}
                    data-slot="chain-reason"
                  >
                    {reason}
                  </span>
                )}
              </span>
              {main ? (
                <span aria-hidden="true" />
              ) : (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        aria-label={`Actions for ${name}, fallback of ${agent.name}`}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                        disabled={disabled}
                        type="button"
                      />
                    }
                  >
                    <EllipsisIcon aria-hidden="true" className="size-3.5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" data-agent-menu={agent.name}>
                    <DropdownMenuItem disabled={fi === 0} onClick={() => move(fi, -1)}>
                      Move up
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={fi === fallbacks.length - 1}
                      onClick={() => move(fi, 1)}
                    >
                      Move down
                    </DropdownMenuItem>
                    {addable.length > 0 && <DropdownMenuSeparator />}
                    {addable.map((id) => (
                      <DropdownMenuItem key={id} onClick={() => setHarness(fi, id)}>
                        Use {harnessLabel(id)} instead
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => remove(fi)}>Remove</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {!main && (
                <div className="col-start-2 col-end-4 min-w-0">
                  <ModelMenu
                    disabled={disabled}
                    harness={step.harness}
                    label={`Model of ${name}, fallback of ${agent.name}`}
                    list={models[step.harness]}
                    menuProps={{ "data-agent-menu": agent.name }}
                    onModel={(model) => setModel(fi, model)}
                    value={step.model}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {why !== undefined && (
        <p
          className={cn(
            "text-xs",
            why.limited ? "text-warning-foreground" : "text-muted-foreground",
          )}
          data-slot="chain-why"
        >
          {why.text}
        </p>
      )}
    </div>
  );
}
