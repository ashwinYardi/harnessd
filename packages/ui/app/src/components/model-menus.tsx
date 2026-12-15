// The model and effort menus (MET-344), shared by the Team cards and the chat composer.
// The model list comes from GET /api/harnesses/<id>/models, which reads each harness's own
// CLI (MET-343, D-002). The menu always takes a typed model id too, so a failed or short
// list never blocks a pick. A typed id runs one short test run before the save (MET-1040).
// The effort menu lists the harness's levels, or the picked model's own levels when the CLI
// names them; a harness with no levels shows no menu.
import type {
  HarnessCapabilities,
  HarnessModels,
  ModelCheckAnswer,
  ModelCheckSkip,
} from "@harnessd/shared";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ApiError } from "../api.ts";
import { cn } from "../lib/cn.ts";
import { selectedProject } from "../lib/projects.ts";
import { checkModel } from "../setupApi.ts";
import { Input } from "./ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Spinner } from "./ui/spinner.tsx";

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
  /** The harness the model runs on; a typed id is checked on it (MET-1040). */
  harness: string;
  value: string;
  list: ModelList | undefined;
  disabled: boolean;
  /**
   * Saves a picked or typed id. A promise of false means the save failed or did not run:
   * a typed id then keeps its field open (MET-1040). A plain return counts as saved.
   */
  onModel: (model: string) => Promise<boolean> | undefined;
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

/** Why a typed id was saved without a check, as the line after "Saved, not checked:". */
const SKIP_TEXT: Record<ModelCheckSkip | "no_answer", string> = {
  limited: "the harness hit a usage limit",
  auth: "the harness is not signed in",
  timeout: "the test run took over 60 s",
  not_installed: "the harness is not installed",
  no_reply: "the test run ended before the model replied",
  no_answer: "the daemon did not answer the check",
};

/**
 * The typed id's check and save: checking, saving, refused with the harness's message, or
 * checked but not saved (`note` is the line to show once a retry saves it).
 */
type TypedCheck =
  | { state: "idle" }
  | { state: "checking"; model: string }
  | { state: "saving"; model: string }
  | { state: "bad"; model: string; message: string }
  | { state: "unsaved"; model: string; note: string | undefined };

/** One check call as an answer: a refused id reads as unknown, a lost call as not checked. */
async function runCheck(
  harness: string,
  model: string,
  project: string | undefined,
): Promise<ModelCheckAnswer | { result: "not_checked"; reason: "no_answer" }> {
  try {
    return await checkModel(harness, model, project);
  } catch (e) {
    if (e instanceof ApiError && e.status === 400) {
      return { result: "unknown_model", message: e.message };
    }
    return { result: "not_checked", reason: "no_answer" };
  }
}

/**
 * The model menu: Harness default, the live ids, the current id when the list lacks it,
 * and "Other model…", which swaps the trigger for a typed field in the same place.
 * Enter (or a blur) checks the typed id with one short test run, then saves it (MET-1040):
 * an unknown id keeps the field open with the harness's message; a check that could not
 * judge the id saves it and says so in one line. A pick from the list runs no check.
 * Escape puts the menu back and saves nothing.
 */
export function ModelMenu({
  label,
  harness,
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
  const [check, setCheck] = useState<TypedCheck>({ state: "idle" });
  /** "Saved, not checked: <reason>." after a save the check could not judge. */
  const [note, setNote] = useState<string | undefined>(undefined);
  /** The id still to save on blur; Enter and Escape clear it first, so a blur saves once. */
  const pending = useRef("");
  /** Counts checks, so an answer that comes after Escape or a newer check is dropped. */
  const checkSeq = useRef(0);
  const field = useRef<HTMLInputElement>(null);
  /** True while the field opens, so the popup's own focus moves do not close it. */
  const opening = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const lineId = useId();
  /**
   * The picker's target: the harness and the member the menu names. A check or save in
   * flight belongs to the target it began with; a new target drops it (review R3).
   */
  const target = `${harness}\u0000${label}`;
  const targetRef = useRef(target);
  targetRef.current = target;
  /** The latest save callback, so a late answer never runs a closure of an old render. */
  const onModelRef = useRef(onModel);
  onModelRef.current = onModel;
  // A new harness or member drops the typed field, its check and its line.
  const firstTarget = useRef(target);
  useEffect(() => {
    if (target === firstTarget.current) return;
    firstTarget.current = target;
    checkSeq.current += 1;
    pending.current = "";
    setTyping(false);
    setDraft("");
    setCheck({ state: "idle" });
    setNote(undefined);
  }, [target]);
  // The field takes the focus once the popup has closed and handed it back. In a modal
  // sheet the dialog's focus trap moves the focus too, because the focused trigger is gone.
  // So the field takes it again one task later, and a blur before then does not close it.
  useEffect(() => {
    if (!typing) return;
    opening.current = true;
    field.current?.focus();
    const later = setTimeout(() => {
      opening.current = false;
      field.current?.focus();
    }, 0);
    return () => {
      opening.current = false;
      clearTimeout(later);
    };
  }, [typing]);
  // An answer after the menu has gone is dropped.
  useEffect(
    () => () => {
      checkSeq.current += 1;
    },
    [],
  );

  const ids = list?.state === "ready" ? list.models : [];
  const options = [HARNESS_DEFAULT, ...ids];
  // A configured model stays listed, so the menu never shows a bare value.
  if (value !== "" && !ids.includes(value)) options.push(value);
  // A loading list keeps the menu off; a ready or failed one takes a pick or a typed id.
  const ready = list !== undefined && list.state !== "loading";
  const loading = list?.state === "loading";

  const close = (refocus: boolean) => {
    checkSeq.current += 1;
    pending.current = "";
    setTyping(false);
    setDraft("");
    setCheck({ state: "idle" });
    if (refocus) queueMicrotask(() => trigger.current?.focus());
  };

  /**
   * Checks a typed id, then saves it unless the harness does not know it. The check runs in
   * the selected Project, the one the save writes to (review R5). An answer for an old
   * target or Project is dropped, so it never saves onto another harness (review R3).
   * "Saved, not checked" shows only once the caller says the save went through (review R4).
   */
  const submit = async (typed: string, retry = false) => {
    if (typed === "" || check.state === "checking" || check.state === "saving") return;
    if (typed === value && check.state !== "unsaved") {
      close(document.activeElement === field.current);
      return;
    }
    // A blur after a failed check keeps the field and its message; nothing new to check.
    if (check.state === "bad" && check.model === typed) return;
    // A blur after a failed save keeps the field; Enter tries the save again.
    if (check.state === "unsaved" && check.model === typed && !retry) return;
    const at = { target: targetRef.current, project: selectedProject() };
    const stale = (seq: number) =>
      seq !== checkSeq.current ||
      targetRef.current !== at.target ||
      selectedProject() !== at.project;
    const seq = ++checkSeq.current;
    let note: string | undefined;
    if (check.state === "unsaved" && check.model === typed) {
      // The id passed its check already; only the save runs again.
      note = check.note;
    } else {
      setCheck({ state: "checking", model: typed });
      const answer = await runCheck(harness, typed, at.project);
      if (stale(seq)) return;
      if (answer.result === "unknown_model") {
        setCheck({ state: "bad", model: typed, message: answer.message });
        return;
      }
      note =
        answer.result === "not_checked"
          ? `Saved, not checked: ${SKIP_TEXT[answer.reason]}.`
          : undefined;
    }
    setCheck({ state: "saving", model: typed });
    const result = onModelRef.current(typed);
    const saved = result instanceof Promise ? await result : true;
    if (stale(seq)) return;
    if (!saved) {
      setCheck({ state: "unsaved", model: typed, note });
      return;
    }
    close(document.activeElement === field.current);
    setNote(note);
  };

  /**
   * The control with its one line under it, in a column that takes the menu's place in the
   * row. The column is always there, so a line that comes or goes never remounts the field
   * and never takes its focus.
   */
  const withLine = (control: ReactNode, line: ReactNode) => (
    <div
      className={cn("flex max-w-full min-w-34 flex-1 basis-34 flex-col gap-1", className)}
      data-slot="model-menu"
    >
      {control}
      {line}
    </div>
  );
  /** The control takes the column's width, not its own flex basis. */
  const inColumn = "w-full! min-w-0! max-w-full flex-none basis-auto";

  // The parent turns the menus off while its save runs; the field stays for its own save.
  if (typing && (!disabled || check.state === "saving")) {
    const busy = check.state === "checking" || check.state === "saving";
    const bad = check.state === "bad" || check.state === "unsaved";
    const line = busy ? (
      <p
        className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs"
        id={lineId}
        role="status"
      >
        <Spinner className="size-3 shrink-0" />
        <span className="wrap-anywhere">
          {check.state === "checking" ? "Checking with one short test run…" : "Saving…"}
        </span>
      </p>
    ) : check.state === "bad" ? (
      <p className="wrap-anywhere text-destructive-foreground text-xs" id={lineId} role="alert">
        {check.message}{" "}
        <span className="text-muted-foreground">
          Fix the id and press Enter, or press Escape to keep the current model.
        </span>
      </p>
    ) : check.state === "unsaved" ? (
      <p className="wrap-anywhere text-destructive-foreground text-xs" id={lineId} role="alert">
        Not saved.{" "}
        <span className="text-muted-foreground">
          Press Enter to try again, or press Escape to keep the current model.
        </span>
      </p>
    ) : null;
    const input = (
      <Input
        aria-busy={busy || undefined}
        aria-describedby={line === null ? undefined : lineId}
        aria-invalid={bad || undefined}
        aria-label={`${label}: type a model id`}
        className={cn("h-7 text-xs", inColumn)}
        font="mono"
        // A blur checks and saves a typed id like Enter does, so a Tab never drops it.
        onBlur={() => {
          // The popup's own focus moves while the field opens are not the owner leaving.
          if (opening.current) return;
          const typed = pending.current.trim();
          if (typed === "") {
            close(false);
            return;
          }
          void submit(typed);
        }}
        onChange={(event) => {
          pending.current = event.target.value;
          setDraft(event.target.value);
          // A new id has not been checked yet; the old message no longer applies.
          if (check.state === "bad") setCheck({ state: "idle" });
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close(true);
          } else if (event.key === "Enter") {
            event.preventDefault();
            void submit(draft.trim(), true);
          }
        }}
        placeholder="Model id, then Enter"
        readOnly={busy}
        ref={field}
        size="sm"
        spellCheck={false}
        value={draft}
      />
    );
    return withLine(input, line);
  }

  const select = (
    <Select
      disabled={disabled || !ready}
      onValueChange={(v) => {
        const picked = String(v);
        setNote(undefined);
        if (picked === OTHER_MODEL) {
          setDraft(value);
          pending.current = value;
          setTyping(true);
          return;
        }
        // A pick from the live list runs no check (MET-1040).
        onModel(picked === HARNESS_DEFAULT ? "" : picked);
      }}
      value={value === "" ? HARNESS_DEFAULT : value}
    >
      <SelectTrigger
        aria-busy={loading || undefined}
        aria-describedby={
          [describedBy, note === undefined ? undefined : lineId].filter(Boolean).join(" ") ||
          undefined
        }
        aria-label={label}
        // The id is never cut (MET-1068): a long one wraps inside the control.
        className={cn(inColumn, "h-auto! min-h-7 py-1")}
        ref={trigger}
        size="sm"
        title={value || "Harness default"}
      >
        {/* The value may wrap: the model id is never cut (MET-1068). */}
        <SelectValue className="overflow-visible! whitespace-normal!">
          {(v: string) =>
            loading ? (
              <span className="truncate text-muted-foreground text-xs">Loading models…</span>
            ) : (
              <span
                className={cn(
                  "min-w-0 text-left text-xs",
                  v !== HARNESS_DEFAULT && "font-mono [overflow-wrap:anywhere]",
                )}
                data-slot="model-value"
              >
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
  return withLine(
    select,
    note === undefined ? null : (
      <p className="wrap-anywhere text-muted-foreground text-xs" id={lineId} role="status">
        {note}
      </p>
    ),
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
