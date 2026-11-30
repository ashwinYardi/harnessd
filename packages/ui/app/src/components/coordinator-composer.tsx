// The chat composer (MET-313): Enter sends, Shift+Enter adds a line, and Enter during IME
// composition does nothing. While a turn runs, Send is off; Stop sits in the chat header
// (MET-332). The harness and model menus are the Team view's pickers for [agents.coordinator]:
// a harness is pickable only when its card says it can run read-only (D-059), the model
// list comes from the harness capabilities' own route, and a save goes out with the
// revision the read returned. A 409 the chat refuses shows inline, with the Team view link.

import type { HarnessId } from "@harnessd/shared";
import { HARNESSES } from "@harnessd/shared";
import { SendHorizontalIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useState } from "react";
import { cn } from "../lib/cn.ts";
import type { WriteFailure } from "../lib/issue-writes.ts";
import { hrefFor } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";
import { HarnessName } from "./service-logo.tsx";
import { Button } from "./ui/button.tsx";
import { Kbd, KbdGroup } from "./ui/kbd.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/** The Select value for "no model": the save sends an empty model, so the route drops the key. */
export const HARNESS_DEFAULT = "__harness-default__";

/** What the composer needs to show and change the coordinator's harness and model. */
export interface ComposerPickers {
  value: { harness: HarnessId; model: string };
  /** The harnesses the coordinator may run: only the ones its role may use. */
  harnesses: readonly HarnessId[];
  /** False until the team row and the harness cards are read; the menus stay off. */
  ready: boolean;
  models: readonly string[];
  modelsReady: boolean;
  onHarness: (harness: HarnessId) => void;
  onModel: (model: string) => void;
}

export interface ComposerProps {
  pickers: ComposerPickers;
  running: boolean;
  onSend: (text: string) => void;
  /** A send the route refused, shown inline until the next send. */
  error?: WriteFailure | undefined;
}

/** The key rule, in one place so the tests and the textarea agree. Returns true when sent. */
export function composerSend(event: KeyboardEvent<HTMLTextAreaElement>, send: () => void): boolean {
  // IME composition: Enter picks the candidate, it never sends.
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return false;
  if (event.shiftKey) return false; // Shift+Enter adds a line.
  event.preventDefault();
  send();
  return true;
}

/** The error line a failed send shows: the code's own recovery, always with a way out. */
export function composerErrorText(error: WriteFailure): string {
  switch (error.code) {
    case "busy":
      return "A coordinator turn is already running. Try again when it ends.";
    case "no_harness":
      return "No harness can run the coordinator chat. Check the coordinator's harness.";
    case "harness_unsupported":
      return "The coordinator chat cannot run on this harness. Pick Claude Code.";
    case "ctl_unavailable":
      return "The coordinator chat's harnessd ctl command is unavailable.";
    case "setup_incomplete":
      return "Finish setup in Settings, then send again.";
    case "network":
      return "The daemon is not reachable. Check that harnessd run is running.";
    default:
      return error.message;
  }
}

/**
 * The harnesses a coordinator may run: only the ones whose card says it can run
 * read-only (D-059). The chat never hard-codes which harness it supports.
 */
export function coordinatorHarnessOptions(
  cards: ReadonlyMap<string, { readOnly?: boolean | undefined }>,
): HarnessId[] {
  return HARNESSES.filter((id) => cards.get(id)?.readOnly === true);
}

function InlineError({ error }: { error: WriteFailure }) {
  return (
    <p className="wrap-anywhere text-xs" role="alert">
      <span
        className={cn(
          error.code === "harness_unsupported"
            ? "text-warning-foreground"
            : "text-destructive-foreground",
        )}
      >
        {composerErrorText(error)}
      </span>{" "}
      <a
        className="text-foreground underline decoration-border underline-offset-2 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
        href={hrefFor({ view: "team" }, ROUTES)}
      >
        Open the Team view
      </a>
    </p>
  );
}

function PickerMenus({ pickers }: { pickers: ComposerPickers }) {
  const { value, models, modelsReady, ready } = pickers;
  const options = [HARNESS_DEFAULT, ...models];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {/* The harness select sizes to its label: a service name never ellipsizes on a
          primary control (finish review). */}
      <Select
        disabled={!ready}
        onValueChange={(v) => pickers.onHarness(String(v) as HarnessId)}
        value={value.harness}
      >
        <SelectTrigger
          aria-label="Harness of coordinator"
          className="w-auto min-w-24 shrink-0 text-xs"
          size="sm"
        >
          <SelectValue>{(v: string) => <HarnessName harness={v} />}</SelectValue>
        </SelectTrigger>
        <SelectContent data-coordinator-menu="">
          {pickers.harnesses.map((id) => (
            <SelectItem key={id} value={id}>
              <HarnessName harness={id} />
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        disabled={!ready || !modelsReady}
        onValueChange={(v) => {
          const picked = String(v);
          pickers.onModel(picked === HARNESS_DEFAULT ? "" : picked);
        }}
        value={value.model === "" ? HARNESS_DEFAULT : value.model}
      >
        <SelectTrigger
          aria-label="Model of coordinator"
          className="w-auto max-w-56 min-w-0"
          size="sm"
          title={value.model || "Harness default"}
        >
          <SelectValue>
            {(v: string) => (
              <span className={cn("truncate text-xs", v !== HARNESS_DEFAULT && "font-mono")}>
                {v === HARNESS_DEFAULT ? "Harness default" : v}
              </span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          className="w-max max-w-[min(22rem,calc(100vw-2rem))] min-w-(--anchor-width)"
          data-coordinator-menu=""
        >
          {options.map((id) => (
            <SelectItem key={id} value={id}>
              <span className={cn("wrap-anywhere text-xs", id !== HARNESS_DEFAULT && "font-mono")}>
                {id === HARNESS_DEFAULT ? "Harness default" : id}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function CoordinatorComposer({ pickers, running, onSend, error }: ComposerProps) {
  const [text, setText] = useState("");
  const sendNow = () => {
    const trimmed = text.trim();
    if (trimmed === "" || running) return;
    setText("");
    onSend(trimmed);
  };
  return (
    <form
      className="grid shrink-0 gap-2 rounded-xl border border-input bg-card p-3 shadow-[var(--shadow-2)] transition-[border-color] duration-(--dur-hover) ease-(--ease-out) focus-within:border-ring"
      data-slot="coordinator-composer"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        sendNow();
      }}
    >
      {/* The card carries the focus border (focus-within), so the field itself draws none. */}
      <textarea
        aria-label="Message the coordinator"
        className="max-h-40 min-h-11 w-full resize-none border-0 bg-transparent text-foreground text-sm leading-normal outline-none placeholder:text-placeholder"
        data-slot="coordinator-input"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          composerSend(event, sendNow);
        }}
        placeholder="Message the coordinator"
        rows={2}
        value={text}
      />
      <div className="flex flex-wrap items-center gap-2" data-slot="coordinator-composer-bar">
        <PickerMenus pickers={pickers} />
        <span className="ml-auto flex items-center gap-2">
          <span className="whitespace-nowrap text-muted-foreground text-xs max-md:hidden pointer-coarse:hidden">
            <span aria-hidden="true">⇧⏎</span>
            <span className="sr-only">Shift and Enter add</span> new line
          </span>
          <Button
            aria-label="Send"
            disabled={running || text.trim() === ""}
            size="sm"
            title={running ? "The coordinator is working. Send when the turn ends." : undefined}
            type="submit"
          >
            <SendHorizontalIcon aria-hidden="true" />
            Send
            {/* The key on the lamp fill: lamp ink on a clear key (the prototype's .btn--primary kbd). */}
            <KbdGroup aria-hidden="true" className="-mr-1 max-md:hidden pointer-coarse:hidden">
              <Kbd className="border-[color-mix(in_oklch,var(--lamp-ink)_30%,transparent)] bg-transparent text-primary-foreground">
                ⏎
              </Kbd>
            </KbdGroup>
          </Button>
        </span>
      </div>
      {error !== undefined && <InlineError error={error} />}
    </form>
  );
}
