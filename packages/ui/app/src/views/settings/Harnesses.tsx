// Settings → Harnesses (MET-28): a compact grid of cards, each with its maker's logo tile,
// version, state and one main action (MET-1093). The details open on demand in the shell's
// detail pane (D-090): found, version, path and sign-in, the installer, providers, limits
// and hold, recheck facts, the binary path, the action buttons and the job output. During a
// sign-in the pane shows the login link and device code, or the one command to copy
// (MET-59, part of MET-48). OpenCode signs in per provider, so its details have one row per
// provider (MET-93). Each card also shows the harness's live limit windows and any hold
// (MET-353, D-078). A held card can end its hold (MET-400), and Recheck shows each fact it
// refreshed. The binary path carries its value source (MET-1037).

import type {
  HarnessAction,
  HarnessCard,
  HarnessLimits,
  Job,
  LimitWindow,
  RecheckFact,
  RecheckFactId,
  SetupHarnessId,
} from "@harnessd/shared";
import { RECHECK_FACTS, SETUP_HARNESSES, windowLength } from "@harnessd/shared";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LogInIcon,
  RefreshCwIcon,
  RotateCwIcon,
  TimerOffIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Load } from "../../api.ts";
import { AgentStateLamp } from "../../components/agent-avatar.tsx";
import { HarnessLogoTile } from "../../components/service-logo.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Button, buttonVariants } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import { toast } from "../../components/ui/toast.tsx";
import { cn } from "../../lib/cn.ts";
import { harnessCommands, type ViewCommand } from "../../lib/commands.ts";
import { sharedEvents } from "../../lib/events.ts";
import { resetClock } from "../../lib/limits.ts";
import { jobKey, providerList, providerRow } from "../../lib/opencode.ts";
import { selectedProject } from "../../lib/projects.ts";
import { hrefFor } from "../../lib/route.ts";
import { harnessSummary } from "../../lib/setup.ts";
import {
  copyText,
  jobStream,
  type LoginLink,
  mergeDaemonJobs,
  mergeJob,
  signinPanel,
} from "../../lib/signin.ts";
import { ROUTES } from "../../routes.tsx";
import {
  endHarnessHold,
  jobsFromHarnesses,
  type OpencodeProviders,
  readHarnesses,
  readHarnessLimits,
  readOpencodeProviders,
  recheckHarness,
  registerHarnessRefill,
  runHarnessAction,
  setHarnessPath,
  setupJob,
  signinOpencodeProvider,
} from "../../setupApi.ts";
import { useDetailPane } from "../../shell/DetailPane.tsx";
import { StateNote, StudioErrorState } from "../common.tsx";
import { harnessPrimary, harnessStatus, MANUAL_INSTALL } from "./harnessCard.ts";
import { HarnessPaneSlot, publishHarnessPane } from "./harnessPane.tsx";
import { StateBadge } from "./parts.tsx";
import { useValueSources, ValueSource, ValueSourcesContext } from "./ValueSource.tsx";

/** The message helper and the in-flight trackers live at module scope, so a remount of the
 * page (Settings → Connections and back) cannot start a second request for a harness whose
 * first request still runs, and progress events for a harness with no request in flight
 * are dropped (review R1). */
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The harness ids with a Recheck POST in flight, across mounts. */
const recheckInFlight = new Set<SetupHarnessId>();
/** The harness ids with a hold/end POST in flight, across mounts. */
const endInFlight = new Set<SetupHarnessId>();
/** True while Recheck all or the page-level reload runs, across mounts. */
let recheckAllInFlight = false;
let reloadInFlight = false;
/** The module's in-flight state changed: mounted pages mirror it into their busy state. */
const inFlightListeners = new Set<() => void>();
const notifyInFlight = () => {
  for (const listener of inFlightListeners) listener();
};
const moduleBusy = () =>
  recheckAllInFlight || reloadInFlight || recheckInFlight.size > 0 || endInFlight.size > 0;

/** One card's Recheck run: each fact lands as a `recheck` event, then in the answer. */
interface RecheckRun {
  running: boolean;
  facts: Partial<Record<RecheckFactId, RecheckFact>>;
}

/** The five facts' names on the card, in RECHECK_FACTS order. */
const FACT_LABEL: Record<RecheckFactId, string> = {
  cli: "CLI check",
  auth: "Sign-in",
  models: "Model list",
  effort: "Effort list",
  limits: "Limits",
};

/** The state word of a fact: state shows as a word and a badge, never colour alone. */
const FACT_WORD: Record<RecheckFact["state"], string> = { ok: "OK", warn: "Watch", fail: "Failed" };

/**
 * Enter on keydown and Space on keyup, like a native button, so End hold works in every
 * webview and the dom tests can drive it. preventDefault keeps the browser's own
 * activation from firing it a second time.
 */
function keyboardActivate(run: () => void): {
  onKeyDown: (e: React.KeyboardEvent) => void;
  onKeyUp: (e: React.KeyboardEvent) => void;
} {
  const fire = (e: React.KeyboardEvent) => {
    e.preventDefault();
    run();
  };
  return {
    onKeyDown: (e) => {
      if (e.key === "Enter") fire(e);
    },
    onKeyUp: (e) => {
      if (e.key === " ") fire(e);
    },
  };
}

const ACTION_TEXT: Record<HarnessAction, string> = {
  install: "Install",
  update: "Update now",
  signin: "Sign in",
};

/** Copy with a quiet confirmation: the label reads "Copied" for a moment. */
function CopyButton({
  text,
  label,
  showLabel = false,
  variant = "outline",
}: {
  text: string;
  label: string;
  /** Show the label itself as the button text (the grid card's "Copy installer"). */
  showLabel?: boolean;
  /** The grid card's one main action is the filled primary button, as its Install is. */
  variant?: "default" | "outline";
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function onCopy() {
    if (await copyText(navigator.clipboard, text)) {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } else {
      toast.add({
        type: "error",
        title: "Could not copy",
        description: "Select the text and copy it.",
      });
    }
  }
  return (
    <Button
      aria-label={showLabel ? label : `Copy ${label}`}
      onClick={() => void onCopy()}
      size="sm"
      variant={variant}
    >
      {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      <span aria-hidden="true">{copied ? "Copied" : showLabel ? label : "Copy"}</span>
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </Button>
  );
}

/**
 * A value to copy by hand: a device code or a command. A command wraps, so the owner can read
 * all of what they will run, also at 390 px.
 */
function CopyField({ text, label, wrap = false }: { text: string; label: string; wrap?: boolean }) {
  return (
    <div className={cn("flex min-w-0 gap-2", wrap ? "items-start" : "items-center")}>
      <code
        className={cn(
          "block min-w-0 select-all rounded-[var(--control-radius)] border bg-background px-2.5 font-mono text-xs",
          wrap ? "wrap-anywhere py-1 leading-[18px]" : "h-7 truncate leading-[26px]",
        )}
      >
        {text}
      </code>
      <CopyButton label={label} text={text} />
    </div>
  );
}

function RecheckButton({
  onRecheck,
  busy,
}: {
  onRecheck: () => void;
  /** True while this button's own request runs: disabled, marked busy, spinner (R1). */
  busy: boolean;
}) {
  return (
    <Button
      aria-busy={busy || undefined}
      disabled={busy}
      focusableWhenDisabled
      onClick={onRecheck}
      size="sm"
      variant="outline"
    >
      {busy ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
      Recheck
    </Button>
  );
}

/** A failed sign-in's error and retry, the login link and code while it runs, or the one command. */
function SigninSteps({
  link,
  code,
  manual,
  error,
  onSignin,
  onRecheck,
  busy,
}: {
  link: LoginLink | undefined;
  code: string | undefined;
  manual: string | undefined;
  error: string | undefined;
  onSignin: (() => void) | undefined;
  onRecheck: () => void;
  /** True while this card's recheck or the page reload runs (R1). */
  busy: boolean;
}) {
  if (!link && !code && !manual && !error) return null;
  return (
    <div className="grid gap-2 pt-1" data-slot="signin-steps">
      {error && (
        <p
          className="rounded-lg bg-error-surface px-3 py-2 text-destructive-foreground text-xs"
          role="alert"
        >
          {error}
        </p>
      )}
      {error && onSignin && (
        <div>
          <Button disabled={busy} onClick={onSignin} size="sm" variant="outline">
            <LogInIcon aria-hidden="true" />
            Sign in again
          </Button>
        </div>
      )}
      {link && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <a
            className={buttonVariants({ size: "sm" })}
            href={link.href}
            rel={link.rel}
            target={link.target}
          >
            <ExternalLinkIcon aria-hidden="true" />
            Open sign-in page
          </a>
          <span className="text-muted-foreground text-xs">
            Opens <span className="font-mono">{link.host}</span> in your browser.
          </span>
        </div>
      )}
      {code && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="w-20 text-muted-foreground text-xs">Device code</span>
          <CopyField label="the device code" text={code} />
        </div>
      )}
      {manual && (
        <>
          <p className="text-muted-foreground text-xs">
            If the CLI asks you to type a code or key, run this in a terminal, then press Recheck.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <CopyField label="the command" text={manual} wrap />
            <RecheckButton busy={busy} onRecheck={onRecheck} />
          </div>
        </>
      )}
    </div>
  );
}

function SigninPrompt({
  card,
  job,
  signedIn,
  onRecheck,
  onSignin,
  busy,
}: {
  card: HarnessCard;
  job: Job | null;
  signedIn: boolean;
  onRecheck: () => void;
  onSignin: () => void;
  busy: boolean;
}) {
  const { link, code, fallback, error } = signinPanel(job, signedIn);
  return (
    <SigninSteps
      busy={busy}
      code={code}
      error={error}
      link={link}
      manual={fallback ? card.commands.signin : undefined}
      onRecheck={onRecheck}
      onSignin={onSignin}
    />
  );
}

/** `bare` drops the box, for output inside a provider row that already has its own border. */
function JobOutput({ job, bare = false }: { job: Job; bare?: boolean }) {
  return (
    <div className={cn(!bare && "rounded-lg border bg-muted/50")}>
      <p
        className={cn("flex items-center gap-2 text-xs", bare ? "py-0.5" : "border-b px-3 py-1.5")}
      >
        {job.state === "running" && <Spinner className="size-3.5" />}
        <span className="font-mono">{job.command}</span>
        <span className="ms-auto text-muted-foreground" role="status">
          {job.state === "running"
            ? "Running"
            : job.state === "ok"
              ? "Done"
              : `Failed (exit ${job.exitCode})`}
        </span>
      </p>
      {job.lines.length > 0 && (
        <pre
          className={cn(
            "max-h-40 overflow-y-auto whitespace-pre-wrap font-mono text-2xs leading-4 text-muted-foreground",
            bare ? "py-0.5" : "px-3 py-2",
          )}
        >
          {job.lines.join("\n")}
        </pre>
      )}
      {job.state === "failed" && job.action !== "signin" && (
        <div className="flex items-center gap-2 border-t px-3 py-2 text-xs">
          <span className="text-muted-foreground">Run it yourself in a terminal:</span>
          <code className="min-w-0 truncate font-mono">{job.command}</code>
          <span className="ms-auto">
            <CopyButton label="the command" text={job.command} />
          </span>
        </div>
      )}
    </div>
  );
}

function BinaryPath({ card, onSaved }: { card: HarnessCard; onSaved: () => void }) {
  const found = harnessSummary(card.id, card.checks).path;
  const [value, setValue] = useState(card.bin ?? "");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const dirty = value.trim() !== (card.bin ?? "");
  const reloadSources = useValueSources()?.reload;
  async function save(path: string | null) {
    setSaving(true);
    setError(undefined);
    try {
      await setHarnessPath(card.id, path);
      if (path === null) setValue("");
      // The path moved to or from the global layer: the label reads the map again.
      reloadSources?.();
      toast.add({
        type: "success",
        title: path ? "Path saved" : "Path cleared",
        description: `${card.name} is checked again.`,
      });
      onSaved();
    } catch (e) {
      setError(message(e));
    } finally {
      setSaving(false);
    }
  }
  const id = `bin-${card.id}`;
  return (
    <form
      className="grid gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void save(value.trim() === "" ? null : value.trim());
      }}
    >
      <div className="flex items-baseline gap-2">
        <label className="text-muted-foreground text-xs" htmlFor={id}>
          Binary path
        </label>
        <ValueSource field={`harnesses.${card.id}.bin`} />
      </div>
      <div className="flex items-center gap-2">
        <Input
          aria-describedby={error ? `${id}-error` : `${id}-hint`}
          aria-invalid={error ? true : undefined}
          font="mono"
          id={id}
          onChange={(e) => setValue(e.target.value)}
          placeholder={found ?? `/usr/local/bin/${card.id === "claude-code" ? "claude" : card.id}`}
          size="sm"
          spellCheck={false}
          value={value}
        />
        <Button disabled={!dirty || saving} size="sm" type="submit" variant="outline">
          {saving && <Spinner />}
          Save
        </Button>
        {card.bin && (
          <Button disabled={saving} onClick={() => void save(null)} size="sm" variant="ghost-muted">
            Use PATH
          </Button>
        )}
      </div>
      {error ? (
        <p className="text-destructive-foreground text-xs" id={`${id}-error`}>
          {error}
        </p>
      ) : (
        <p className="text-muted-foreground text-xs" id={`${id}-hint`}>
          {card.bin ? "Saved in ~/.harnessd/config.toml." : "Empty uses the CLI found on PATH."}
        </p>
      )}
    </form>
  );
}

/** Ends a daemon reason with one period, so the next sentence does not run into it. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * OpenCode's providers: one row per provider an opencode agent uses, plus each signed-in one.
 * Sign in runs the provider's own login as a daemon child (D-031). No field takes a key.
 */
function OpencodeProviderList({
  load,
  jobs,
  found,
  onSignin,
  onRecheck,
  busy,
}: {
  load: Load<OpencodeProviders>;
  jobs: Record<string, Job>;
  found: boolean;
  onSignin: (provider: string) => void;
  onRecheck: () => void;
  /** True while this card's recheck or the page reload runs (R1). */
  busy: boolean;
}) {
  const list = providerList(load);
  return (
    <section aria-labelledby="opencode-providers" className="grid gap-1.5">
      <h3 className="text-muted-foreground text-xs" id="opencode-providers">
        Providers
      </h3>
      {list.kind === "loading" && (
        <div aria-hidden="true" className="grid gap-1.5">
          <Skeleton className="h-9" />
          <Skeleton className="h-9" />
        </div>
      )}
      {list.kind === "error" && (
        <p className="text-destructive-foreground text-xs" role="alert">
          Could not read the providers. {list.text} Press Recheck to try again.
        </p>
      )}
      {list.kind === "empty" &&
        (!found ? (
          <p className="text-muted-foreground text-xs">Install OpenCode first.</p>
        ) : (
          <p className="text-pretty text-muted-foreground text-xs">
            {sentence(list.note ?? "No provider yet")} Give an opencode agent a model such as{" "}
            <code className="font-mono">deepseek/deepseek-chat</code> in{" "}
            <a
              className="rounded-sm text-foreground underline underline-offset-4 outline-ring focus-visible:outline-2"
              href={hrefFor({ view: "settings", page: "team" }, ROUTES, selectedProject())}
            >
              Team
            </a>
            .
          </p>
        ))}
      {list.kind === "ready" && (
        <>
          <ul className="divide-y border-y" data-slot="provider-list">
            {list.providers.map((p) => {
              const job = jobs[jobKey({ harness: "opencode", provider: p.id })];
              const row = providerRow(p, job);
              return (
                <li className="grid gap-2 px-3 py-2" key={p.id}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="min-w-0 truncate font-mono text-xs">{row.id}</span>
                    <span className="text-muted-foreground text-xs">
                      {row.required ? "Used by an agent" : "Not used"}
                    </span>
                    <span className="ms-auto flex items-center gap-2">
                      <StateBadge state={row.tone}>{row.status}</StateBadge>
                      {row.canSignIn && (
                        <Button
                          aria-label={`Sign in to ${row.id}`}
                          disabled={row.busy || !found}
                          focusableWhenDisabled
                          onClick={() => onSignin(row.id)}
                          size="sm"
                          variant={row.required && !row.busy ? "default" : "outline"}
                        >
                          {row.busy ? <Spinner /> : <LogInIcon aria-hidden="true" />}
                          Sign in
                        </Button>
                      )}
                    </span>
                  </div>
                  {job && !p.signedIn && (
                    <>
                      <JobOutput bare job={job} />
                      <SigninSteps
                        busy={busy}
                        code={row.code}
                        error={undefined}
                        link={row.link}
                        manual={row.manual}
                        onRecheck={onRecheck}
                        onSignin={undefined}
                      />
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {list.note && <p className="text-muted-foreground text-xs">{list.note}</p>}
        </>
      )}
    </section>
  );
}

/** The meter's warning line, as on the Team budget meter: amber from 90 percent. */
const LIMIT_WARN = 90;

/** A reset time: local HH:MM, a short day when not today, the ISO time on hover. */
function ResetTime({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={iso}>
      {resetClock(iso, new Date())}
    </time>
  );
}

/** One limit window: its name and length, the percent used as a number and a bar, its reset. */
function LimitRow({ window: w, harness }: { window: LimitWindow; harness: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
  const length = windowLength(w.windowMinutes);
  const name = w.label ?? `${length} window`;
  return (
    <li className="grid gap-1.5" data-slot="limit-window">
      {/* The meter below says the same for a screen reader, so this row is read once. */}
      <div
        aria-hidden="true"
        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs"
      >
        <span className="min-w-0">
          {name}
          {w.label !== undefined && <span className="text-muted-foreground"> · {length}</span>}
        </span>
        <span className="text-muted-foreground">
          <span className="font-mono text-foreground tabular-nums">{pct}%</span> used
          {w.resetsAt !== undefined && (
            <>
              {" · resets "}
              <ResetTime iso={w.resetsAt} />
            </>
          )}
        </span>
      </div>
      <meter
        aria-label={`${harness} ${name} used`}
        aria-valuetext={`${pct} percent used${w.resetsAt === undefined ? "" : `, resets ${resetClock(w.resetsAt, new Date())}`}`}
        className="sr-only"
        max={100}
        min={0}
        value={pct}
      >
        {pct}%
      </meter>
      <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full border bg-muted">
        <div
          className={cn(
            "h-full rounded-full",
            pct >= 100 ? "bg-error" : pct >= LIMIT_WARN ? "bg-warning" : "bg-muted-foreground",
          )}
          data-slot="limit-fill"
          style={{ width: `${pct}%` }}
        />
      </div>
    </li>
  );
}

/**
 * The harness's live limit (MET-353): each window from the CLI's own read, the hold in force,
 * or why there is no read. Opening the page and Recheck read it again. A Recheck keeps the
 * last read in place while the new one runs, so the card does not jump (motion.md). A held
 * card ends its hold here (MET-400): the button names the action, and the line under it says
 * why it helps for this harness (D-078).
 */
function LimitSection({
  id,
  name,
  load,
  busy,
  onEndHold,
  ending,
  found = true,
}: {
  id: SetupHarnessId;
  name: string;
  /** Undefined until the first read answers. */
  load: Load<HarnessLimits> | undefined;
  busy: boolean;
  /** Present while a hold is in force: the card offers End hold. */
  onEndHold?: (() => void) | undefined;
  /** True while the hold/end call runs. */
  ending?: boolean | undefined;
  /** False when the checks did not find the CLI: its failed limit read is not shown. */
  found?: boolean | undefined;
}) {
  const heading = `limits-${id}`;
  const data = load?.status === "ready" ? load.data : undefined;
  const read = data?.read;
  return (
    <section aria-busy={busy} aria-labelledby={heading} className="grid gap-2">
      <h3 className="text-muted-foreground text-xs" id={heading}>
        Limits
      </h3>
      {(load === undefined || load.status === "loading") && (
        <div aria-hidden="true" className="grid gap-2" data-slot="limit-loading">
          <Skeleton className="h-7" />
          <Skeleton className="h-7" />
        </div>
      )}
      {load?.status === "error" && (
        <p className="text-pretty text-warning-foreground text-xs" role="alert">
          Could not read the limit. {sentence(load.error)} Press Recheck to try again.
        </p>
      )}
      {data?.hold && (
        <div className="grid gap-1.5" data-slot="hold">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="flex" title={data.hold.until}>
              {/* Limited, as the Studio, the Team and the header say a hold: the amber ring,
                  not the cue lamp, which is only for needs you and blocked (MET-1069). */}
              <AgentStateLamp
                state="limited"
                text={`Limited until ${resetClock(data.hold.until, new Date())}`}
              />
            </span>
            {onEndHold && (
              <Button
                {...keyboardActivate(onEndHold)}
                className="ms-auto"
                disabled={ending}
                onClick={() => onEndHold()}
                size="sm"
                variant="outline"
              >
                {ending ? <Spinner /> : <TimerOffIcon aria-hidden="true" />}
                End hold
              </Button>
            )}
          </div>
          {onEndHold && (
            <p className="text-pretty text-muted-foreground text-xs" data-slot="hold-help">
              {data.source
                ? "Ends the hold now. It stays off until a run reaches the limit again."
                : "Ends the hold now. With no live limit read, it would otherwise run to its saved end."}
            </p>
          )}
        </div>
      )}
      {data && !data.source && (
        <p className="text-muted-foreground text-xs">Limits are detected from runs.</p>
      )}
      {/* A CLI the checks did not find cannot answer a limit read: its card already says
          so, so the failed read adds no second, louder line (MET-1069). */}
      {found && read && "reason" in read && (
        <p className="text-pretty text-warning-foreground text-xs" role="alert">
          Could not read the limit. {sentence(read.reason)} Press Recheck to try again.
        </p>
      )}
      {read && "windows" in read && read.windows.length > 0 && (
        <ul className="grid gap-3">
          {read.windows.map((w, i) => (
            <LimitRow harness={name} key={`${w.windowMinutes}-${w.label ?? i}`} window={w} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** ISO timestamps in a fact's detail line read as the local reset clock, as the hold does. */
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const detailText = (text: string) => text.replace(ISO_TIME, (iso) => resetClock(iso, new Date()));

/**
 * The facts the card's Recheck refreshed (MET-400): a spinner per fact while it runs, then
 * the state as a word and a badge, one detail line, and a Changed mark when the value
 * moved. The `recheck` events fill the rows in place; the answer sets the final state.
 */
function RecheckFacts({ run }: { run: RecheckRun | undefined }) {
  if (run === undefined) return null;
  // A failed route leaves no facts: the toast carries the error, the panel says nothing.
  if (!run.running && Object.keys(run.facts).length === 0) return null;
  return (
    <section
      aria-busy={run.running}
      aria-label="Recheck facts"
      className="grid gap-1.5"
      data-slot="recheck"
    >
      <h3 className="text-muted-foreground text-xs">Recheck facts</h3>
      <ul className="grid gap-1.5">
        {RECHECK_FACTS.map((fact) => {
          const done = run.facts[fact];
          return (
            <li className="grid gap-0.5" data-fact={fact} data-slot="recheck-fact" key={fact}>
              <div className="flex items-center gap-2 text-xs">
                {done ? (
                  <StateBadge state={done.state}>{FACT_WORD[done.state]}</StateBadge>
                ) : run.running ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <span aria-hidden="true" className="text-muted-foreground">
                    –
                  </span>
                )}
                <span>{FACT_LABEL[fact]}</span>
                {done?.changed && (
                  <Badge size="sm" variant="info">
                    Changed
                  </Badge>
                )}
              </div>
              {done && (
                <p className="wrap-anywhere text-muted-foreground text-xs">
                  {detailText(done.detail)}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function HarnessDetails({
  card,
  job,
  onAction,
  onRecheck,
  checking,
  children,
  limits,
  limitsBusy = false,
  onEndHold,
  endingHold = false,
  recheckRun,
  recheckButtonRef,
}: {
  card: HarnessCard;
  job: Job | null;
  onAction: (action: HarnessAction) => void;
  onRecheck: () => void;
  checking: boolean;
  /** OpenCode only: the provider rows. */
  children?: React.ReactNode;
  /** The live limit read; undefined before the first read answers. */
  limits?: Load<HarnessLimits> | undefined;
  /** True while a limit read runs. */
  limitsBusy?: boolean;
  /** Present while a hold is in force: the card offers End hold (MET-400). */
  onEndHold?: (() => void) | undefined;
  /** True while the hold/end call runs. */
  endingHold?: boolean | undefined;
  /** The card's last Recheck: the facts panel. */
  recheckRun?: RecheckRun | undefined;
  /** The header Recheck button takes the focus when the hold's End hold goes away. */
  recheckButtonRef?: ((button: HTMLButtonElement | null) => void) | undefined;
}) {
  const s = harnessSummary(card.id, card.checks);
  // OpenCode has no app install (the installer is copied) and signs in per provider (MET-93).
  const perProvider = card.id === "opencode";
  /** OpenCode and Antigravity have no app install, so their card copies the installer (D-037). */
  const manualInstall = MANUAL_INSTALL.has(card.id);
  // Red only for a harness an agent uses: an unused one blocks nothing, so it shows amber.
  const tone = !card.required && (s.state === "fail" || s.state === "missing") ? "warn" : s.state;
  const busy = job?.state === "running";
  /** This card's recheck or the page reload runs: every Recheck button on the card shows
   * it, disabled with a spinner and aria-busy, so a second press cannot land (R1). */
  const recheckBusy = checking || recheckRun?.running === true;
  const primary: HarnessAction | undefined = !s.found
    ? "install"
    : !s.signedIn && !perProvider
      ? "signin"
      : s.warning
        ? "update"
        : undefined;
  return (
    <div className="grid gap-3" data-harness={card.id} data-slot="harness-details">
      <div className="flex justify-end">
        {/* The card's own recheck keeps the button busy too, so a second press while its
            request runs is impossible (R1). */}
        <Button
          aria-busy={recheckBusy || undefined}
          disabled={recheckBusy}
          id={`recheck-${card.id}`}
          onClick={onRecheck}
          ref={recheckButtonRef}
          size="sm"
          variant="ghost-muted"
        >
          {recheckBusy ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
          Recheck
        </Button>
      </div>
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground text-xs leading-5">Found</dt>
        <dd className="wrap-anywhere">{s.found ? "Yes" : (s.reason ?? "No")}</dd>
        <dt className="text-muted-foreground text-xs leading-5">Version</dt>
        <dd className="font-mono text-xs leading-5">{s.version ?? "Unknown"}</dd>
        <dt className="text-muted-foreground text-xs leading-5">Path</dt>
        <dd className="wrap-anywhere font-mono text-xs leading-5">{s.path ?? "None"}</dd>
        <dt className="text-muted-foreground text-xs leading-5">Signed in</dt>
        <dd>
          {perProvider && s.found ? (
            <span
              className={cn(
                "wrap-anywhere",
                !s.signedIn &&
                  (tone === "warn" ? "text-warning-foreground" : "text-destructive-foreground"),
              )}
            >
              {s.signedIn ? "Yes, every provider below" : s.signIn}
            </span>
          ) : s.signedIn ? (
            `Yes, ${s.signIn.replace(/^signed in ?/, "").replace(/^\((.*)\)$/, "$1") || "with the CLI"}`
          ) : (
            <span
              className={
                tone === "warn" ? "text-warning-foreground" : "text-destructive-foreground"
              }
            >
              {s.found ? "No" : "Install first"}
            </span>
          )}
        </dd>
      </dl>
      {s.worktreeWrite && (
        <p
          className="rounded-lg bg-error-surface px-3 py-2 text-destructive-foreground text-xs"
          role="alert"
        >
          {sentence(s.worktreeWrite.reason)} {s.worktreeWrite.fix}
        </p>
      )}
      {s.warning && (
        <p
          className="rounded-lg bg-warning-surface px-3 py-2 text-warning-foreground text-xs"
          role="note"
        >
          {s.warning}. Update now to fix it.
        </p>
      )}
      {manualInstall && !s.found && card.commands.install && (
        <div className="grid gap-1.5">
          <p className="text-muted-foreground text-xs">
            Run the official installer in a terminal, then press Recheck.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <CopyField label="the installer command" text={card.commands.install} wrap />
            <RecheckButton busy={recheckBusy} onRecheck={onRecheck} />
          </div>
        </div>
      )}
      {children}
      {/* The hold and its End hold show whenever the limits read reports one, even for a
            CLI the checks could not find (R3): the hold is still in force. */}
      <LimitSection
        busy={limitsBusy}
        ending={endingHold}
        found={s.found}
        id={card.id}
        load={limits}
        name={card.name}
        onEndHold={onEndHold}
      />
      <RecheckFacts run={recheckRun} />
      <BinaryPath card={card} key={card.id} onSaved={onRecheck} />
      {/* A manual-install harness with no CLI has no action here: the installer block above is its action. */}
      {!(manualInstall && !s.found) && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          {(["install", "update", "signin"] as const).map((action) => {
            // Each button shows only when it can help: Sign in only while signed out.
            const show =
              action === "install"
                ? !s.found && !manualInstall
                : action === "signin"
                  ? s.found &&
                    !s.signedIn &&
                    !perProvider &&
                    !(job?.action === "signin" && job.state === "failed")
                  : s.found;
            if (!show) return null;
            const Icon =
              action === "install" ? DownloadIcon : action === "update" ? RefreshCwIcon : LogInIcon;
            return (
              <Button
                disabled={busy}
                key={action}
                onClick={() => onAction(action)}
                size="sm"
                variant={action === primary && !busy ? "default" : "outline"}
              >
                {busy && job?.action === action ? <Spinner /> : <Icon aria-hidden="true" />}
                {ACTION_TEXT[action]}
              </Button>
            );
          })}
          {perProvider ? (
            s.found && (
              <span className="ms-auto text-muted-foreground text-xs">
                Update runs <code className="font-mono">{card.commands.update}</code>
              </span>
            )
          ) : (
            <span className="ms-auto text-muted-foreground text-xs">
              {s.found ? "Sign in runs " : "Runs "}
              <code className="font-mono">
                {s.found ? card.commands.signin : card.commands.install}
              </code>
            </span>
          )}
        </div>
      )}
      {job && (
        <div className="grid gap-2">
          <JobOutput job={job} />
          {!perProvider && (
            <SigninPrompt
              busy={recheckBusy}
              card={card}
              job={job}
              onRecheck={onRecheck}
              onSignin={() => onAction("signin")}
              signedIn={s.signedIn}
            />
          )}
        </div>
      )}
    </div>
  );
}

function HarnessGridCard({
  card,
  job,
  checking,
  hold,
  recheckRun,
  onAction,
  onRecheck,
  onOpen,
}: {
  card: HarnessCard;
  job: Job | null;
  checking: boolean;
  hold: { until: string } | undefined;
  recheckRun: RecheckRun | undefined;
  onAction: (action: HarnessAction) => void;
  onRecheck: () => void;
  onOpen: () => void;
}) {
  const s = harnessSummary(card.id, card.checks);
  const primary = harnessPrimary(card);
  const status = harnessStatus(card, hold, new Date());
  const busy = job?.state === "running";
  const recheckBusy = checking || recheckRun?.running === true;
  const nameId = `harness-name-${card.id}`;
  const actionBusy = busy || (primary === "recheck" && recheckBusy);
  return (
    // biome-ignore lint/a11y/useSemanticElements: the card is labelled by its name button
    <div
      aria-labelledby={nameId}
      className="relative flex min-h-[140px] flex-col gap-3 rounded-xl border bg-card p-4 shadow-[var(--shadow-1)]"
      data-harness={card.id}
      data-slot="harness-card"
      role="group"
    >
      <div className="flex items-start gap-3">
        <HarnessLogoTile harness={card.id} />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <button
            {...keyboardActivate(onOpen)}
            className="w-fit min-w-0 cursor-pointer truncate rounded-sm text-left font-semibold text-sm outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:ring-2 focus-visible:ring-ring"
            data-harness={card.id}
            data-slot="harness-open"
            id={nameId}
            onClick={onOpen}
            type="button"
          >
            {card.name}
          </button>
          <span className="font-mono text-muted-foreground text-xs">{s.version ?? "Unknown"}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {status.limited ? (
          <span className="flex" title={hold?.until}>
            <AgentStateLamp state="limited" text={status.word} />
          </span>
        ) : (
          <StateBadge state={status.state}>{status.word}</StateBadge>
        )}
        <span className="text-muted-foreground text-xs">
          {card.required ? "Required" : "Optional"}
        </span>
      </div>
      <div className="mt-auto flex justify-end">
        {/* Above the name button's overlay, so the one action stays clickable. */}
        <span className="relative z-10 inline-flex">
          {primary === "copy-installer" ? (
            <CopyButton
              label="Copy installer"
              showLabel
              text={card.commands.install}
              variant="default"
            />
          ) : primary === "recheck" ? (
            <Button
              aria-busy={actionBusy || undefined}
              disabled={actionBusy}
              focusableWhenDisabled
              onClick={onRecheck}
              size="sm"
              variant="outline"
            >
              {actionBusy ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
              Recheck
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => onAction(primary)} size="sm" variant="default">
              {busy ? (
                <Spinner />
              ) : primary === "install" ? (
                <DownloadIcon aria-hidden="true" />
              ) : primary === "signin" ? (
                <LogInIcon aria-hidden="true" />
              ) : (
                <RefreshCwIcon aria-hidden="true" />
              )}
              {primary === "install" ? "Install" : primary === "signin" ? "Sign in" : "Update now"}
            </Button>
          )}
        </span>
      </div>
    </div>
  );
}

export function Harnesses({
  onChecksChanged,
  setViewCommands,
}: {
  onChecksChanged: () => void;
  setViewCommands?: ((commands: readonly ViewCommand[]) => void) | undefined;
}) {
  const [cards, setCards] = useState<Load<HarnessCard[]>>({ status: "loading" });
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [providers, setProviders] = useState<Load<OpencodeProviders>>({ status: "loading" });
  const [checking, setChecking] = useState(false);
  const [limits, setLimits] = useState<Partial<Record<SetupHarnessId, Load<HarnessLimits>>>>({});
  const [limitsBusy, setLimitsBusy] = useState<Partial<Record<SetupHarnessId, boolean>>>({});
  /** Each card's Recheck run (MET-400): the facts panel, per card. A mount that arrives
   * while a request it cannot see still runs adopts it as busy, so its buttons and panel
   * show the work until the module tracker says it is over (R1). */
  const [rechecks, setRechecks] = useState<Partial<Record<SetupHarnessId, RecheckRun>>>(() =>
    Object.fromEntries(
      [...recheckInFlight].map((id) => [id, { running: true, facts: {} } satisfies RecheckRun]),
    ),
  );
  /** True while a card's hold/end call runs; adopted the same way (R1). */
  const [ending, setEnding] = useState<Partial<Record<SetupHarnessId, boolean>>>(() =>
    Object.fromEntries([...endInFlight].map((id) => [id, true as const])),
  );
  const detail = useDetailPane();
  const valueSources = useValueSources();

  /** Opens one harness's details in the shell's detail pane (MET-1093, D-090). */
  const showDetails = (card: Pick<HarnessCard, "id" | "name">) => {
    detail.open({
      id: `harness:${card.id}`,
      title: card.name,
      wide: true,
      trigger: () =>
        document.querySelector(`[data-slot="harness-open"][data-harness="${card.id}"]`),
      render: () => <HarnessPaneSlot id={card.id} />,
    });
  };

  // The provider rows load with the cards, so one Recheck reads both.
  const loadProviders = useCallback(async () => {
    try {
      setProviders({ status: "ready", data: await readOpencodeProviders() });
    } catch (e) {
      setProviders((p) => (p.status === "ready" ? p : { status: "error", error: message(e) }));
    }
  }, []);

  // Each card's limit read runs beside the harness checks; the daemon shares the CLI call.
  const loadLimits = useCallback(async () => {
    // The last read stays on screen; only the busy mark changes until the new one answers.
    setLimitsBusy(Object.fromEntries(SETUP_HARNESSES.map((id) => [id, true])));
    await Promise.all(
      SETUP_HARNESSES.map(async (id) => {
        let next: Load<HarnessLimits>;
        try {
          next = { status: "ready", data: await readHarnessLimits(id) };
        } catch (e) {
          next = { status: "error", error: message(e) };
        }
        setLimits((l) => ({ ...l, [id]: next }));
        setLimitsBusy((b) => ({ ...b, [id]: false }));
      }),
    );
  }, []);

  const load = useCallback(async () => {
    setChecking(true);
    const reading = loadLimits();
    try {
      const { harnesses } = await readHarnesses();
      setCards({ status: "ready", data: harnesses });
      // The stream's job events stay fresher than the response's snapshot of them, so the
      // local jobs win here (MET-41), except a finished daemon job over a local running copy.
      setJobs((j) => mergeDaemonJobs(jobsFromHarnesses(harnesses), j));
      if (harnesses.some((h) => h.id === "opencode")) await loadProviders();
    } catch (e) {
      setCards((c) => (c.status === "ready" ? c : { status: "error", error: message(e) }));
    } finally {
      await reading;
      setChecking(false);
    }
  }, [loadProviders, loadLimits]);

  const latestJobs = useRef(jobs);
  latestJobs.current = jobs;

  const changed = useRef(onChecksChanged);
  changed.current = onChecksChanged;
  // The harness list runs the sign-in checks first; the status and loop state load after
  // it. One reload in flight, tracked across mounts: a second press while one runs is
  // dropped (R1).
  const recheck = useCallback(() => {
    if (reloadInFlight) return;
    reloadInFlight = true;
    notifyInFlight();
    void load()
      .then(() => changed.current())
      .finally(() => {
        reloadInFlight = false;
        notifyInFlight();
      });
  }, [load]);

  const latestCards = useRef(cards);
  latestCards.current = cards;

  /** The hold in force on a card, from its last limit read. */
  const holdOf = (id: SetupHarnessId): { until: string } | undefined => {
    const l = limits[id];
    return l?.status === "ready" ? l.data.hold : undefined;
  };

  /** Reads one harness's limit again, so an End hold or a probe's verdict shows at once. */
  const refreshLimit = useCallback(async (id: SetupHarnessId) => {
    setLimitsBusy((b) => ({ ...b, [id]: true }));
    let next: Load<HarnessLimits>;
    try {
      next = { status: "ready", data: await readHarnessLimits(id) };
    } catch (e) {
      next = { status: "error", error: message(e) };
    }
    setLimits((l) => ({ ...l, [id]: next }));
    setLimitsBusy((b) => ({ ...b, [id]: false }));
  }, []);

  // When the hold's End hold button goes away, the card's Recheck button takes the focus
  // (MET-398 settings): the limit read said the hold is gone.
  const pendingFocus = useRef<SetupHarnessId | undefined>(undefined);
  const recheckButtons = useRef<Partial<Record<SetupHarnessId, HTMLButtonElement | null>>>({});
  useEffect(() => {
    const id = pendingFocus.current;
    if (id === undefined) return;
    const l = limits[id];
    if (l?.status === "ready" && l.data.hold !== undefined) return;
    pendingFocus.current = undefined;
    recheckButtons.current[id]?.focus();
  }, [limits]);

  /** Ends a hold (MET-400). No confirm dialog: the action is reversible. One call per
   * harness in flight, tracked across mounts: a second press while one runs is dropped
   * (R1). */
  async function endHold(id: SetupHarnessId) {
    if (endInFlight.has(id)) return;
    endInFlight.add(id);
    notifyInFlight();
    const card = latestCards.current;
    const name = card.status === "ready" ? (card.data.find((c) => c.id === id)?.name ?? id) : id;
    setEnding((s) => ({ ...s, [id]: true }));
    try {
      const answer = await endHarnessHold(id);
      if (answer.ended) {
        toast.add({
          type: "success",
          title: `${name} hold ended`,
          description: "The harness runs again.",
        });
      } else {
        toast.add({
          type: "info",
          title: `No hold on ${name}`,
          description: "The hold had already ended, so nothing changed.",
        });
      }
      pendingFocus.current = id;
      await refreshLimit(id);
    } catch (e) {
      toast.add({
        type: "error",
        title: `Could not end the hold on ${name}`,
        description: message(e),
      });
    } finally {
      endInFlight.delete(id);
      notifyInFlight();
      setEnding((s) => ({ ...s, [id]: false }));
    }
  }

  /**
   * One card's Recheck (MET-400): the per-fact run, then the page-level reload behind it,
   * so the card's own checks, the limits and the banner refresh after a probe that ended a
   * hold has answered, never beside it. One request per harness in flight, tracked across
   * mounts: a second press while one runs is dropped, so progress events can never mix
   * across requests (R1).
   */
  const startRecheck = useCallback(
    async (id: SetupHarnessId, reload: boolean): Promise<void> => {
      recheckInFlight.add(id);
      notifyInFlight();
      setRechecks((r) => ({ ...r, [id]: { running: true, facts: {} } }));
      try {
        const answer = await recheckHarness(id);
        setRechecks((r) => ({
          ...r,
          [id]: {
            running: false,
            facts: Object.fromEntries(answer.facts.map((f) => [f.fact, f])),
          },
        }));
      } catch (e) {
        // Facts that already arrived through the events stay on the card.
        setRechecks((r) => ({ ...r, [id]: { facts: r[id]?.facts ?? {}, running: false } }));
        toast.add({ type: "error", title: "Recheck failed", description: message(e) });
      } finally {
        // The run's events stopped with its answer, so an event for this harness whose
        // run is over finds no request in flight and is dropped.
        recheckInFlight.delete(id);
        notifyInFlight();
      }
      if (reload) recheck();
    },
    [recheck],
  );
  const recheckCard = useCallback(
    (id: SetupHarnessId, reload: boolean) => {
      if (recheckAllInFlight || recheckInFlight.has(id)) return;
      void startRecheck(id, reload);
    },
    [startRecheck],
  );

  /**
   * Recheck all (MET-400): every card's facts run at once, and one page-level reload keeps
   * the banner and the status behind them, after the last fact answers. A press while any
   * recheck runs is dropped (R1); the page carries that busy state to the palette.
   */
  const recheckAll = useCallback(() => {
    if (recheckAllInFlight || recheckInFlight.size > 0) return;
    const ready = latestCards.current;
    const runs =
      ready.status === "ready" ? ready.data.map((card) => startRecheck(card.id, false)) : [];
    if (runs.length === 0) {
      recheck();
      return;
    }
    recheckAllInFlight = true;
    notifyInFlight();
    void Promise.all(runs).finally(() => {
      recheckAllInFlight = false;
      notifyInFlight();
      recheck();
    });
  }, [recheck, startRecheck]);

  // The busy state the module trackers set survives a remount: the page mirrors it while
  // it is shown, so a fresh mount shows the adopted requests busy until they answer (R1).
  const [sharedBusy, setSharedBusy] = useState(moduleBusy);
  useEffect(() => {
    const listener = () => {
      setSharedBusy(moduleBusy());
      // A request the mount adopted is over: its answer went to the mount that started
      // it, so drop the adopted mark and let the card recheck.
      setRechecks((r) => {
        const next = { ...r };
        let changed = false;
        for (const [key, run] of Object.entries(next)) {
          const id = key as SetupHarnessId;
          if (run?.running === true && !recheckInFlight.has(id)) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : r;
      });
      setEnding((s) => {
        const next = { ...s };
        let changed = false;
        for (const [key, run] of Object.entries(next)) {
          const id = key as SetupHarnessId;
          if (run === true && !endInFlight.has(id)) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : s;
      });
    };
    inFlightListeners.add(listener);
    return () => {
      inFlightListeners.delete(listener);
    };
  }, []);

  // The palette carries the page's actions while it is shown (MET-400, D-029): one End hold
  // per held card, and Recheck all. The run closures read the latest handlers through a ref.
  /** One busy state for the buttons and the palette: a page reload, a Recheck all, or any
   * card's or hold/end request in flight, here or on a mount this page replaced (R1). */
  const anyRunning = sharedBusy || checking || Object.values(rechecks).some((r) => r?.running);
  const heldList = useMemo(
    () =>
      cards.status === "ready"
        ? cards.data
            .filter((c) => {
              const l = limits[c.id];
              return l?.status === "ready" && l.data.hold !== undefined;
            })
            .map((c) => ({ id: c.id, name: c.name }))
        : [],
    [cards, limits],
  );
  const actions = useRef<{ endHold: (id: SetupHarnessId) => Promise<void> }>({
    endHold: async () => undefined,
  });
  actions.current = { endHold };
  const commands = useMemo(
    () =>
      harnessCommands(
        heldList,
        (id) => {
          void actions.current.endHold(id as SetupHarnessId);
        },
        () => {
          recheckAll();
        },
        // R1: a command that cannot act right now is disabled in the palette too.
        {
          recheckBusy: anyRunning,
          ending: Object.entries(ending)
            .filter(([, run]) => run === true)
            .map(([id]) => id),
        },
      ),
    [heldList, recheckAll, anyRunning, ending],
  );
  useEffect(() => {
    setViewCommands?.(commands);
    // R2: the page unregisters its commands when it goes, so switching to Connections or
    // Team leaves no Harnesses command that could act on a hold it can no longer see.
    return () => setViewCommands?.([]);
  }, [setViewCommands, commands]);

  // One stream for the page, the same one client every view shares (D-024, MET-293). A job
  // ends once, when it leaves "running": then the card and the checks load again, and the
  // loop state after them (MET-41). Jobs replayed on connect are not announced.
  const stream = useRef<ReturnType<typeof jobStream>>(undefined);
  useEffect(() => {
    void load();
    const onJob = jobStream({
      show: (job) => setJobs((j) => ({ ...j, [jobKey(job)]: mergeJob(j[jobKey(job)], job) })),
      ended: (job) =>
        toast.add(
          job.state === "ok"
            ? { type: "success", title: `${job.command} finished` }
            : {
                type: "error",
                title: "The command failed",
                description: "The card shows its output and the command to run.",
              },
        ),
      recheck,
    });
    stream.current = onJob;
    const events = sharedEvents();
    const offJob = events.subscribe("job", (event) => {
      const job = setupJob(event);
      if (job !== undefined) onJob(job);
    });
    // A Recheck streams one fact at a time (MET-400): each lands on its card's panel
    // while that card's request is the one in flight. Progress for a harness with no
    // recheck in flight — a run that answered, or one another mount started before this
    // one exists — is dropped, so it can never overwrite another request's results (R1).
    const offRecheck = events.subscribe("recheck", (event) => {
      if (!(SETUP_HARNESSES as readonly string[]).includes(event.harness)) return;
      const id = event.harness as SetupHarnessId;
      if (!recheckInFlight.has(id)) return;
      const { harness: _harness, ...fact } = event;
      setRechecks((r) => {
        const run = r[id];
        if (!run?.running) return r;
        return { ...r, [id]: { ...run, facts: { ...run.facts, [fact.fact]: fact } } };
      });
    });
    const offRefill = registerHarnessRefill(
      events,
      () => latestJobs.current,
      (harnesses, reconcileJobs) => {
        setCards({ status: "ready", data: harnesses });
        setJobs(reconcileJobs);
      },
    );
    return () => {
      offJob();
      offRecheck();
      offRefill();
    };
  }, [load, recheck]);

  async function act(card: HarnessCard, action: HarnessAction) {
    try {
      const job = await runHarnessAction(card.id, action);
      const shown = stream.current?.started(job) ?? job;
      setJobs((j) => ({ ...j, [jobKey(shown)]: mergeJob(j[jobKey(shown)], shown) }));
      showDetails(card);
    } catch (e) {
      toast.add({
        type: "error",
        title: `${ACTION_TEXT[action]} did not start`,
        description: message(e),
      });
    }
  }

  async function signinProvider(provider: string) {
    try {
      const job = await signinOpencodeProvider(provider);
      const shown = stream.current?.started(job) ?? job;
      setJobs((j) => ({ ...j, [jobKey(shown)]: mergeJob(j[jobKey(shown)], shown) }));
      const ready = latestCards.current;
      const opencode =
        ready.status === "ready" ? ready.data.find((c) => c.id === "opencode") : undefined;
      showDetails(opencode ?? { id: "opencode", name: "OpenCode" });
    } catch (e) {
      toast.add({ type: "error", title: "Sign in did not start", description: message(e) });
    }
  }

  // Publish every ready card's details for the open pane after each render, so the pane
  // stays fresh with the page's jobs, limits, holds, facts and checking state (MET-1093).
  useEffect(() => {
    if (cards.status !== "ready") return;
    for (const card of cards.data) {
      const hold = holdOf(card.id);
      publishHarnessPane(
        card.id,
        // The pane renders outside Settings' provider, so the details carry the scope's
        // value sources with them for the binary path label (MET-1093).
        <ValueSourcesContext.Provider value={valueSources}>
          <HarnessDetails
            card={card}
            checking={checking}
            endingHold={ending[card.id] ?? false}
            job={jobs[card.id] ?? null}
            limits={limits[card.id]}
            limitsBusy={limitsBusy[card.id] ?? false}
            onAction={(a) => void act(card, a)}
            onEndHold={hold === undefined ? undefined : () => void endHold(card.id)}
            onRecheck={() => void recheckCard(card.id, true)}
            recheckButtonRef={(button) => {
              recheckButtons.current[card.id] = button;
            }}
            recheckRun={rechecks[card.id]}
          >
            {card.id === "opencode" && (
              <OpencodeProviderList
                busy={checking || rechecks[card.id]?.running === true}
                found={harnessSummary(card.id, card.checks).found}
                jobs={jobs}
                load={providers}
                onRecheck={() => void recheckCard(card.id, true)}
                onSignin={(p) => void signinProvider(p)}
              />
            )}
          </HarnessDetails>
        </ValueSourcesContext.Provider>,
      );
    }
  });
  // The page unregisters its details when it goes, so an open slot reads "Not loaded".
  useEffect(
    () => () => {
      for (const id of SETUP_HARNESSES) publishHarnessPane(id, undefined);
    },
    [],
  );

  if (cards.status === "loading") {
    return (
      <div aria-busy="true" className="grid gap-3" data-slot="harnesses-loading">
        <p className="flex items-center gap-2 text-muted-foreground text-xs" role="status">
          <Spinner />
          Checking the harnesses
        </p>
        <div
          aria-hidden="true"
          className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
          data-slot="harness-grid"
        >
          <Skeleton className="h-[140px]" shape="card" />
          <Skeleton className="h-[140px]" shape="card" />
          <Skeleton className="h-[140px]" shape="card" />
        </div>
      </div>
    );
  }
  if (cards.status === "error") {
    return (
      <StudioErrorState
        onRetry={() => void load()}
        text={`Could not check the harnesses. ${cards.error}`}
      />
    );
  }
  if (cards.data.length === 0) {
    return (
      <div
        className="rounded-xl border bg-card px-4 py-3 shadow-[var(--shadow-1)]"
        data-slot="harnesses-empty"
      >
        <StateNote
          action={
            <Button onClick={() => void load()} size="sm" variant="outline">
              <RotateCwIcon aria-hidden="true" />
              Recheck
            </Button>
          }
          word="No harnesses"
        >
          The daemon reported no harness CLIs. Install Claude Code, Codex, OpenCode, Antigravity or
          Grok Build, then press Recheck.
        </StateNote>
      </div>
    );
  }
  return (
    <div className="grid gap-3">
      <div className="flex justify-end">
        <Button
          aria-busy={anyRunning || undefined}
          disabled={anyRunning}
          onClick={recheckAll}
          size="sm"
          variant="outline"
        >
          {anyRunning ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
          Recheck all
        </Button>
      </div>
      <div
        className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
        data-slot="harness-grid"
      >
        {cards.data.map((card) => (
          <HarnessGridCard
            card={card}
            checking={checking}
            hold={holdOf(card.id)}
            job={jobs[card.id] ?? null}
            key={card.id}
            onAction={(a) => void act(card, a)}
            onOpen={() => showDetails(card)}
            onRecheck={() => void recheckCard(card.id, true)}
            recheckRun={rechecks[card.id]}
          />
        ))}
      </div>
      <p className="text-muted-foreground text-xs">
        harnessd runs only these fixed commands. Keys go in only through each CLI's own sign-in.
      </p>
    </div>
  );
}
