// A Project's own Linear key (MET-409, D-091): the write-only field on the Project's
// Connections card. The value goes to the Project's fixed route once and is never shown
// again; the card shows only that a key is saved. The route reads nothing back, so the
// field starts not knowing: it offers Save, and Remove for a key an earlier session saved.
// This Project's key takes precedence over the shared Linear key on the daemon's card.

import type { ProjectSecretState } from "@harnessd/shared";
import { KeyRoundIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import { toast } from "../../components/ui/toast.tsx";
import type { Check } from "../../lib/checks.ts";
import { type SecretSpec, savedToast } from "../../lib/secrets.ts";
import { removeProjectKey, saveProjectKey } from "../../setupApi.ts";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Keeps browsers and password managers from offering to store the value. */
const NO_MANAGER = {
  autoComplete: "off",
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
} as const;

/** Where focus goes after the field changes shape, so the keyboard never drops to the page. */
type FocusTarget = "input" | "replace" | "keep";

export function ProjectKey({
  project,
  spec,
  title,
  onSaved,
}: {
  /** The Project the key belongs to; the route names it, never the mutable selection. */
  project: string;
  spec: SecretSpec;
  /** The card's name, for labels and toasts. */
  title: string;
  /** Called with the answer's state and the Project's re-run Linear checks (review R1). */
  onSaved?: (state: ProjectSecretState, checks: Check[]) => void;
}) {
  const id = useId();
  const [value, setValue] = useState("");
  const [stored, setStored] = useState<boolean | undefined>();
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove">();
  const [error, setError] = useState<string>();
  const [focus, setFocus] = useState<FocusTarget>();
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focus === undefined) return;
    const el = { input: inputRef, replace: replaceRef, keep: keepRef }[focus].current;
    el?.focus();
    setFocus(undefined);
  }, [focus]);

  const label = spec.label;
  // Unknown until a save or remove answers; a key may exist from an earlier session.
  const editing = stored !== true || replacing;

  function cancel() {
    setReplacing(false);
    setValue("");
    setError(undefined);
    setFocus("replace");
  }

  /** Escape in the remove prompt keeps the key. */
  function keepOnEscape(e: React.KeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    setConfirming(false);
    setFocus(editing ? "input" : "replace");
  }

  async function save() {
    const text = value.trim();
    if (text === "") {
      setError(`Enter the ${label}.`);
      setFocus("input");
      return;
    }
    setBusy("save");
    setError(undefined);
    try {
      const { secret, checks } = await saveProjectKey(project, text);
      setValue("");
      setReplacing(false);
      setStored(secret.stored);
      onSaved?.(secret, checks);
      toast.add(savedToast(title, label, "saved", checks));
      setFocus(secret.stored ? "replace" : "input");
    } catch (e) {
      setError(message(e));
      setFocus("input");
    } finally {
      setBusy(undefined);
    }
  }

  async function remove() {
    setBusy("remove");
    setError(undefined);
    try {
      const { secret, checks } = await removeProjectKey(project);
      setConfirming(false);
      setReplacing(false);
      setStored(false);
      onSaved?.(secret, checks);
      toast.add(savedToast(title, label, "removed", checks));
      setFocus("input");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <form
      aria-label={`${title} ${label}`}
      autoComplete="off"
      className="grid gap-1.5 border-t pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="flex items-center gap-2 text-xs">
        <label className="font-medium" htmlFor={id}>
          {label}
        </label>
        <span className="text-muted-foreground" role="status">
          {stored === true ? "Set, saved for this Project" : null}
        </span>
      </div>
      {editing && !confirming ? (
        <div className="flex items-center gap-2">
          <Input
            {...NO_MANAGER}
            aria-describedby={error ? `${id}-error` : `${id}-hint`}
            aria-invalid={error ? true : undefined}
            font="mono"
            id={id}
            name={spec.id}
            onChange={(e) => {
              setValue(e.target.value);
              setError(undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && replacing) {
                e.preventDefault();
                cancel();
              }
            }}
            placeholder={spec.placeholder}
            ref={inputRef}
            size="sm"
            spellCheck={false}
            type="password"
            value={value}
          />
          <Button disabled={busy !== undefined} size="sm" type="submit" variant="outline">
            {busy === "save" && <Spinner />}
            Save
          </Button>
          {/* No read route: a key an earlier session saved can still be removed here. */}
          {stored === undefined && (
            <Button
              disabled={busy !== undefined}
              onClick={() => {
                setConfirming(true);
                setFocus("keep");
              }}
              size="sm"
              type="button"
              variant="ghost-muted"
            >
              Remove
            </Button>
          )}
          {replacing && (
            <Button
              disabled={busy !== undefined}
              onClick={cancel}
              size="sm"
              type="button"
              variant="ghost-muted"
            >
              Cancel
            </Button>
          )}
        </div>
      ) : confirming ? (
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 text-sm">Remove the saved {label}?</p>
          <Button
            disabled={busy !== undefined}
            onClick={() => void remove()}
            onKeyDown={keepOnEscape}
            size="sm"
            type="button"
            variant="outline"
          >
            {busy === "remove" && <Spinner />}
            Remove
          </Button>
          <Button
            disabled={busy !== undefined}
            onClick={() => {
              setConfirming(false);
              setFocus(editing ? "input" : "replace");
            }}
            onKeyDown={keepOnEscape}
            ref={keepRef}
            size="sm"
            type="button"
            variant="ghost-muted"
          >
            Keep
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <p className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground text-sm">
            <KeyRoundIcon aria-hidden="true" className="size-4 shrink-0" />
            <span aria-hidden="true" className="font-mono tracking-widest">
              ••••••••
            </span>
            <span className="sr-only">The value is hidden.</span>
          </p>
          <Button
            disabled={busy !== undefined}
            onClick={() => {
              setReplacing(true);
              setFocus("input");
            }}
            ref={replaceRef}
            size="sm"
            type="button"
            variant="outline"
          >
            Replace
          </Button>
          <Button
            disabled={busy !== undefined}
            onClick={() => {
              setConfirming(true);
              setFocus("keep");
            }}
            size="sm"
            type="button"
            variant="ghost-muted"
          >
            Remove
          </Button>
        </div>
      )}
      {error ? (
        <p className="text-destructive-foreground text-xs" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : (
        <p className="text-pretty text-muted-foreground text-xs" id={`${id}-hint`}>
          This key takes precedence over the shared Linear key.
        </p>
      )}
    </form>
  );
}
