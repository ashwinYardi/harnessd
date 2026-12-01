// The model and effort menus (MET-344), shared by the Team cards and the chat composer.
// The model list comes from GET /api/harnesses/<id>/models, which reads each harness's own
// CLI (MET-343, D-002). The menu always takes a typed model id too, so a failed or short
// list never blocks a pick. The effort menu lists the harness's levels, or the picked
// model's own levels when the CLI names them; a harness with no levels shows no menu.
import type { HarnessCapabilities, HarnessModels } from "@harnessd/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../lib/cn.ts";
import { Input } from "./ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/** The Select value for "no model": the save sends an empty model, so the route drops it. */
export const HARNESS_DEFAULT = "__harness-default__";
/** The Select value that opens the typed model field. */
const OTHER_MODEL = "__other-model__";
/** The Select value for "no effort": the harness's own default level. */
const DEFAULT_EFFORT = "__default-effort__";

/** What one harness's menus know: the route's lists, or why the model list failed. */
export type ModelList =
  | { state: "loading" }
  | {
      state: "ready";
      models: string[];
      effort: string[];
      modelEffort?: Record<string, string[]> | undefined;
    }
  | { state: "failed"; reason: string; effort: string[] };

/** The route's answer as a list state: an empty list with a reason is a failed read. */
export function modelListFrom(res: HarnessModels): ModelList {
  const effort = res.effort ?? [];
  if (res.models.length === 0 && res.reason !== undefined) {
    return { state: "failed", reason: res.reason, effort };
  }
  return { state: "ready", models: res.models, effort, modelEffort: res.modelEffort };
}

/** True when the harness lists models through its CLI; "none" never asks the route. */
export const listsModels = (cap: HarnessCapabilities | undefined): boolean =>
  cap !== undefined && cap.models.kind !== "none";

/**
 * The list a menu shows for one harness. A harness that lists no models has nothing to
 * load, so its menu is ready at once with its adapter's effort levels.
 */
export function listFor(
  cap: HarnessCapabilities | undefined,
  list: ModelList | undefined,
): ModelList | undefined {
  if (cap === undefined) return undefined;
  if (!listsModels(cap)) return { state: "ready", models: [], effort: [...(cap.effort ?? [])] };
  return list;
}

/**
 * The effort levels for a model: the model's own levels win over the harness list. While the
 * list loads, the adapter's levels stand in, so the menu is there from the first paint and
 * the card does not grow a row when the list lands.
 */
export function effortLevels(
  list: ModelList | undefined,
  model: string,
  cap: HarnessCapabilities | undefined,
): string[] {
  // A failed read with no levels of its own (a network error) keeps the adapter's levels.
  if (
    list === undefined ||
    list.state === "loading" ||
    (list.state === "failed" && list.effort.length === 0)
  ) {
    return [...(cap?.effort ?? [])];
  }
  if (list.state === "ready" && model !== "" && list.modelEffort?.[model] !== undefined) {
    return list.modelEffort[model] ?? [];
  }
  return list.effort;
}

interface ModelMenuProps {
  /** The trigger's accessible name, such as "Model of backend". */
  label: string;
  value: string;
  list: ModelList | undefined;
  disabled: boolean;
  onModel: (model: string) => void;
  /** Data attributes for the popup, so a card can tell its own menu from the page. */
  menuProps?: Record<string, string>;
  className?: string;
  /** The id of the line that says why the list failed, so a screen reader hears it. */
  describedBy?: string | undefined;
}

const itemText = (id: string): ReactNode => (
  <span className={cn("wrap-anywhere text-xs", id !== HARNESS_DEFAULT && "font-mono")}>
    {id === HARNESS_DEFAULT ? "Harness default" : id}
  </span>
);

/**
 * The model menu: Harness default, the live ids, the current id when the list lacks it,
 * and "Other model…", which swaps the trigger for a typed field in the same place.
 * Enter saves the typed id; Escape or a blur puts the menu back.
 */
export function ModelMenu({
  label,
  value,
  list,
  disabled,
  onModel,
  menuProps,
  className,
  describedBy,
}: ModelMenuProps) {
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  /** The id still to save on blur; Enter and Escape clear it first, so a blur saves once. */
  const pending = useRef("");
  const field = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // The field takes the focus once the popup has closed and handed it back.
  useEffect(() => {
    if (typing) field.current?.focus();
  }, [typing]);

  const ids = list?.state === "ready" ? list.models : [];
  const options = [HARNESS_DEFAULT, ...ids];
  // A configured model stays listed, so the menu never shows a bare value.
  if (value !== "" && !ids.includes(value)) options.push(value);
  // A loading list keeps the menu off; a ready or failed one takes a pick or a typed id.
  const ready = list !== undefined && list.state !== "loading";
  const loading = list?.state === "loading";

  const close = (refocus: boolean) => {
    pending.current = "";
    setTyping(false);
    setDraft("");
    if (refocus) queueMicrotask(() => trigger.current?.focus());
  };

  if (typing && !disabled) {
    return (
      <Input
        aria-label={`${label}: type a model id`}
        className={cn("h-7 max-w-full min-w-34 flex-1 basis-34 text-xs", className)}
        font="mono"
        // A blur saves a typed id like Enter does, so a Tab never drops what was typed.
        onBlur={() => {
          const typed = pending.current.trim();
          close(false);
          if (typed !== "" && typed !== value) onModel(typed);
        }}
        onChange={(event) => {
          pending.current = event.target.value;
          setDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close(true);
          } else if (event.key === "Enter") {
            event.preventDefault();
            const typed = draft.trim();
            if (typed === "") return;
            close(true);
            if (typed !== value) onModel(typed);
          }
        }}
        placeholder="Model id, then Enter"
        ref={field}
        size="sm"
        spellCheck={false}
        value={draft}
      />
    );
  }

  return (
    <Select
      disabled={disabled || !ready}
      onValueChange={(v) => {
        const picked = String(v);
        if (picked === OTHER_MODEL) {
          setDraft(value);
          pending.current = value;
          setTyping(true);
          return;
        }
        onModel(picked === HARNESS_DEFAULT ? "" : picked);
      }}
      value={value === "" ? HARNESS_DEFAULT : value}
    >
      <SelectTrigger
        aria-busy={loading || undefined}
        aria-describedby={describedBy}
        aria-label={label}
        className={cn("max-w-full min-w-34! flex-1 basis-34", className)}
        ref={trigger}
        size="sm"
        title={value || "Harness default"}
      >
        <SelectValue>
          {(v: string) =>
            loading ? (
              <span className="truncate text-muted-foreground text-xs">Loading models…</span>
            ) : (
              <span className={cn("truncate text-xs", v !== HARNESS_DEFAULT && "font-mono")}>
                {v === HARNESS_DEFAULT ? "Harness default" : v}
              </span>
            )
          }
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        className="w-max max-w-[min(22rem,calc(100vw-2rem))] min-w-(--anchor-width)"
        {...menuProps}
      >
        {options.map((id) => (
          <SelectItem key={id} value={id}>
            {itemText(id)}
          </SelectItem>
        ))}
        <SelectItem className="border-t" value={OTHER_MODEL}>
          <span className="text-muted-foreground text-xs">Other model…</span>
        </SelectItem>
      </SelectContent>
    </Select>
  );
}

interface EffortMenuProps {
  /** The trigger's accessible name, such as "Effort of backend". */
  label: string;
  /** The saved level, or "" for the harness default. */
  value: string;
  levels: readonly string[];
  disabled: boolean;
  onEffort: (effort: string) => void;
  menuProps?: Record<string, string>;
}

/**
 * The effort menu: Default effort, then the levels. It renders nothing when the harness
 * has no levels and none is saved (OpenCode picks effort with the model's #variant, D-036).
 */
export function EffortMenu({
  label,
  value,
  levels,
  disabled,
  onEffort,
  menuProps,
}: EffortMenuProps) {
  if (levels.length === 0 && value === "") return null;
  const options = [DEFAULT_EFFORT, ...levels];
  // A saved level the list lacks stays listed, so the trigger never shows a bare value.
  if (value !== "" && !levels.includes(value)) options.push(value);
  const text = (v: string) => (v === DEFAULT_EFFORT ? "Default effort" : v);
  return (
    <Select
      disabled={disabled}
      onValueChange={(v) => {
        const picked = String(v);
        onEffort(picked === DEFAULT_EFFORT ? "" : picked);
      }}
      value={value === "" ? DEFAULT_EFFORT : value}
    >
      <SelectTrigger
        aria-label={label}
        className="w-auto max-w-full min-w-0! shrink-0"
        size="sm"
        title={value === "" ? "Default effort" : `Effort: ${value}`}
      >
        {/* The trigger names the axis ("high effort"); the items list the bare levels. */}
        <SelectValue>
          {(v: string) => (
            <span className="truncate text-xs">
              {v === DEFAULT_EFFORT ? text(v) : `${v} effort`}
            </span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="w-max min-w-(--anchor-width)" {...menuProps}>
        {options.map((id) => (
          <SelectItem key={id} value={id}>
            <span className="text-xs">{text(id)}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
