// The adopted Linear mapping of a Project (MET-461, MET-362): read-only on Settings →
// Connections. The coordinator owns the mapping, so the card has no editor: it shows the
// team, the Linear project and milestone, each harnessd state with its Linear state, the area
// labels and the adopted time. A mapping the owner has not confirmed points to the chat.
// With no Linear key the card names the daemon's reason and the fix, and Propose stays
// disabled; another reason (a rate limit) shows as the line and keeps the chat (MET-1085).
// Propose again (key R) reruns the coordinator's survey turn; a 409 means a turn runs.
// Each field carries its value source; the mapping is the Project layer's (D-098, MET-1037).
// The key follows the shell's rules (review R1): never while typing, with a dialog or the
// palette open, with a modifier, or as the second key of a G chord (G then P is the switcher).

import {
  ArrowRightIcon,
  CircleAlertIcon,
  KeyRoundIcon,
  MessagesSquareIcon,
  RotateCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../api.ts";
import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card.tsx";
import { Kbd } from "../../components/ui/kbd.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import { toast } from "../../components/ui/toast.tsx";
import { hrefFor } from "../../lib/route.ts";
import { isTypingTarget } from "../../lib/shortcut.ts";
import { ROUTES } from "../../routes.tsx";
import {
  type HarnessdState,
  type LinearAdoption,
  proposeLinearMapping,
  readLinearAdoption,
} from "../../setupApi.ts";
import { StudioErrorState } from "../common.tsx";
import { ValueSource } from "./ValueSource.tsx";

/** harnessd's own name for each state, in the loop's order; the fallback when the map is silent. */
export const HARNESSD_STATES: ReadonlyArray<[HarnessdState, string]> = [
  ["backlog", "Backlog"],
  ["ready", "Ready"],
  ["in_progress", "In Progress"],
  ["in_review", "In Review"],
  ["needs_input", "Needs input"],
  ["done", "Done"],
  ["canceled", "Canceled"],
];

const NAME = Object.fromEntries(HARNESSD_STATES) as Record<HarnessdState, string>;

/** The mapped Linear state name, only when it differs from harnessd's own name. */
export function linearStateFor(
  states: LinearAdoption["states"] | undefined,
  state: HarnessdState,
): string | undefined {
  const mapped = states?.[state]?.trim();
  if (!mapped || mapped.toLowerCase() === NAME[state].toLowerCase()) return undefined;
  return mapped;
}

/** The daemon's reason for a mapping that only waits on the owner's confirmation. */
const NOT_ADOPTED = "Linear workspace not adopted yet";

/** A Linear project or milestone that names nothing: missing, empty or only spaces. */
const blank = (value: string | undefined) => value === undefined || value.trim() === "";

/** True when the daemon's reason only says the owner has not confirmed yet. */
const waitsOnOwner = (reason: string | undefined) =>
  blank(reason) || reason?.trim() === NOT_ADOPTED;

export const BUSY = "The coordinator is busy; try again when its turn ends.";
const PROPOSE_KEY = "R";

/** A keydown as the shortcut check reads it, so the rule tests without a DOM. */
interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
}

/**
 * True when the key runs Propose again: a bare R, not held, not handled already, not after G
 * (the shell's chords), not into a text field, and not while a dialog or the palette is open.
 */
export function isProposeShortcut(
  e: KeyLike,
  state: { prevKey: string | undefined; typing: boolean; overlayOpen: boolean },
): boolean {
  if (e.key.toLowerCase() !== PROPOSE_KEY.toLowerCase()) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  if (e.repeat === true || e.defaultPrevented === true) return false;
  if (state.prevKey === "g") return false;
  return !state.typing && !state.overlayOpen;
}

/** The overlays the shell's own keys stand down for (App.tsx): any dialog but the drawer. */
const overlayOpen = () =>
  document.querySelector("[role=dialog]:not([data-slot=sidebar-drawer]), [role=alertdialog]") !==
  null;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const adoptedTime = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );

type Load =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "error"; error: string }
  | { status: "ready"; data: LinearAdoption };

function useAdoption(project: string) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const live = useRef(true);
  const read = useCallback(() => {
    setLoad({ status: "loading" });
    readLinearAdoption(project).then(
      (data) => live.current && setLoad({ status: "ready", data }),
      (e) => {
        if (!live.current) return;
        // No Linear workspace connected yet: nothing to show, not a failure.
        setLoad(
          e instanceof ApiError && e.status === 404
            ? { status: "empty" }
            : { status: "error", error: message(e) },
        );
      },
    );
  }, [project]);
  useEffect(() => {
    live.current = true;
    read();
    return () => {
      live.current = false;
    };
  }, [read]);
  return { load, retry: read };
}

function Fact({
  term,
  field,
  children,
}: {
  term: string;
  /** The config key, for the value-source label (MET-1037). */
  field: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[7rem_1fr_auto] items-baseline gap-3 py-1.5">
      <dt className="text-muted-foreground text-xs">{term}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
      <dd>
        <ValueSource field={field} />
      </dd>
    </div>
  );
}

function None() {
  return <span className="text-muted-foreground">None</span>;
}

export function LinearMapping({ project }: { project: string }) {
  const { load, retry } = useAdoption(project);
  const [proposing, setProposing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const inFlight = useRef(false);
  const ready = useRef(false);
  // No key resolves (MET-1085): the coordinator cannot survey, so Propose and R do nothing.
  const keyMissing = load.status === "ready" && load.data.keyMissing === true;
  ready.current = (load.status === "ready" || load.status === "error") && !keyMissing;

  const proposeAgain = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setProposing(true);
    setBusy(undefined);
    try {
      await proposeLinearMapping(project);
      toast.add({
        type: "success",
        title: "Proposal requested",
        description: "The coordinator posts its new mapping in the chat.",
      });
    } catch (e) {
      setBusy(e instanceof ApiError && e.status === 409 ? BUSY : message(e));
    } finally {
      inFlight.current = false;
      setProposing(false);
    }
  }, [project]);

  useEffect(() => {
    // The previous key within a second, as the shell reads its chords (App.tsx).
    let prev: { key: string; at: number } | undefined;
    const onKey = (e: KeyboardEvent) => {
      const prevKey = prev && Date.now() - prev.at < 1000 ? prev.key : undefined;
      prev = { key: e.key.toLowerCase(), at: Date.now() };
      const run = isProposeShortcut(e, {
        prevKey,
        typing: isTypingTarget(e.target as HTMLElement | null),
        overlayOpen: overlayOpen(),
      });
      if (!run || !ready.current) return;
      e.preventDefault();
      void proposeAgain();
    };
    // On the window, after the shell's own listener, so a key it handled is skipped.
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [proposeAgain]);

  // Propose again needs a mapping read that answered: not while loading, not before a key.
  const canPropose = load.status === "ready" || load.status === "error";
  const chat = hrefFor({ view: "coordinator" }, ROUTES, project);
  const adopted = load.status === "ready" && load.data.adopted;

  return (
    <Card className="shadow-[var(--shadow-1)] sm:col-span-2" data-slot="linear-mapping">
      <CardHeader className="flex-wrap pb-1">
        <div className="min-w-[16rem] flex-1">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            Linear mapping
            {load.status === "ready" &&
              (adopted ? (
                <Badge variant="success">Adopted</Badge>
              ) : keyMissing ? (
                <Badge variant="warning">No key</Badge>
              ) : (
                <Badge variant="warning">
                  {waitsOnOwner(load.data.reason) ? "Not confirmed" : "Not checked"}
                </Badge>
              ))}
          </CardTitle>
          <p className="text-pretty text-muted-foreground text-sm">
            The coordinator owns this mapping. Read-only here.
          </p>
        </div>
        {canPropose && (
          <Button
            aria-keyshortcuts={keyMissing ? undefined : PROPOSE_KEY}
            disabled={proposing || keyMissing}
            onClick={() => void proposeAgain()}
            size="sm"
            title={keyMissing ? "Save the Linear key first" : `Propose again (${PROPOSE_KEY})`}
            variant="outline"
          >
            {proposing ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
            Propose again
            {!keyMissing && <Kbd aria-hidden="true">{PROPOSE_KEY}</Kbd>}
          </Button>
        )}
      </CardHeader>
      <CardContent className="grid gap-3">
        {busy !== undefined && (
          <p className="text-pretty text-sm text-warning-foreground" role="alert">
            {busy}
          </p>
        )}
        {load.status === "loading" && (
          <div aria-hidden="true" className="grid gap-2" data-slot="mapping-loading">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-5 w-64" />
            <Skeleton className="h-24" />
          </div>
        )}
        {load.status === "error" && (
          <StudioErrorState
            onRetry={retry}
            text={`Could not read the Linear mapping. ${load.error}`}
          />
        )}
        {load.status === "empty" && (
          <p className="py-2 text-muted-foreground text-sm">
            No Linear mapping yet. Save this Project’s Linear key, and the coordinator proposes one
            in the chat.
          </p>
        )}
        {load.status === "ready" && !load.data.adopted && (
          <NotAdopted chat={chat} data={load.data} />
        )}
        {load.status === "ready" && load.data.adopted && <Mapping data={load.data} />}
      </CardContent>
    </Card>
  );
}

const chatLinkClass =
  "inline-flex items-center gap-1.5 rounded-sm font-medium text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * A mapping the owner has not confirmed. With no key it names the daemon's reason and the
 * fix, without the chat; another reason replaces the waiting line and keeps the chat.
 */
function NotAdopted({ data, chat }: { data: LinearAdoption; chat: string }) {
  if (data.keyMissing === true) {
    return (
      <div className="grid gap-1 py-2 text-sm" data-slot="mapping-no-key">
        <p className="flex items-start gap-2">
          <KeyRoundIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <span className="text-pretty">{data.reason}</span>
        </p>
        <p className="text-pretty pl-6 text-muted-foreground">
          Save the Linear key on this page, and the coordinator proposes a mapping in the chat.
        </p>
      </div>
    );
  }
  const reason = data.reason?.trim();
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
      {waitsOnOwner(reason) ? (
        <span>Waiting for your confirmation in the coordinator chat.</span>
      ) : (
        <span className="flex items-start gap-2">
          <CircleAlertIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <span className="text-pretty">{reason}</span>
        </span>
      )}
      <a className={chatLinkClass} href={chat}>
        <MessagesSquareIcon aria-hidden="true" className="size-4" />
        Open the chat
      </a>
    </p>
  );
}

function Mapping({ data }: { data: LinearAdoption }) {
  const labels = data.area_labels ?? [];
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <dl className="divide-y">
        <Fact field="linear.team_id" term="Team">
          <span className="font-mono">{data.team_id}</span>
        </Fact>
        <Fact field="linear.project" term="Project">
          {blank(data.project) ? <None /> : data.project}
        </Fact>
        <Fact field="linear.milestone" term="Milestone">
          {blank(data.milestone) ? <None /> : data.milestone}
        </Fact>
        <Fact field="linear.area_labels" term="Area labels">
          {labels.length === 0 ? (
            <None />
          ) : (
            <span className="flex flex-wrap gap-1">
              {labels.map((l) => (
                <Badge key={l} variant="outline">
                  {l}
                </Badge>
              ))}
            </span>
          )}
        </Fact>
        <Fact field="linear.adopted_at" term="Adopted">
          {data.adopted_at ? (
            <time dateTime={data.adopted_at}>{adoptedTime(data.adopted_at)}</time>
          ) : (
            <None />
          )}
        </Fact>
      </dl>
      <table className="w-full text-sm">
        <caption className="pb-1.5 text-left text-muted-foreground text-xs">
          harnessd state to Linear state
        </caption>
        <tbody className="divide-y">
          {HARNESSD_STATES.map(([state, name]) => {
            const mapped = linearStateFor(data.states, state);
            return (
              <tr data-state={state} key={state}>
                <th className="py-1.5 pr-2 text-left font-normal text-muted-foreground" scope="row">
                  {name}
                </th>
                <td aria-hidden="true" className="w-6 text-muted-foreground">
                  <ArrowRightIcon className="size-3.5" />
                </td>
                <td
                  className={mapped ? "py-1.5 font-medium" : "py-1.5 text-muted-foreground"}
                  data-slot="linear-state"
                >
                  {mapped ?? name}
                </td>
                <td className="py-1.5 text-right">
                  <ValueSource field={`linear.states.${state}`} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
