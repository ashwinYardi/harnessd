// Settings → Harnesses (MET-28): one card per harness CLI, with its maker's logo. The card
// shows what the status engine found and runs the fixed setup commands. During a sign-in it
// shows the login link and device code, or the one command to copy (MET-59, part of MET-48).
// OpenCode signs in per provider, so its card has one row per provider (MET-93).
// Each card also shows the harness's live limit windows and any hold (MET-353, D-078).

import type {
  HarnessAction,
  HarnessCard,
  HarnessLimits,
  Job,
  LimitWindow,
  SetupHarnessId,
} from "@harnessd/shared";
import { SETUP_HARNESSES, windowLength } from "@harnessd/shared";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LogInIcon,
  RefreshCwIcon,
  RotateCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Load } from "../../api.ts";
import { AgentStateLamp } from "../../components/agent-avatar.tsx";
import { ServiceLogo } from "../../components/service-logo.tsx";
import { Button, buttonVariants } from "../../components/ui/button.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "../../components/ui/card.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import { toast } from "../../components/ui/toast.tsx";
import { cn } from "../../lib/cn.ts";
import { sharedEvents } from "../../lib/events.ts";
import { resetClock } from "../../lib/limits.ts";
import { jobKey, providerList, providerRow } from "../../lib/opencode.ts";
import { hrefFor } from "../../lib/route.ts";
import { harnessService } from "../../lib/services.ts";
import { harnessSummary } from "../../lib/setup.ts";
import { copyText, jobStream, type LoginLink, signinPanel } from "../../lib/signin.ts";
import { ROUTES } from "../../routes.tsx";
import {
  jobsFromHarnesses,
  type OpencodeProviders,
  readHarnesses,
  readHarnessLimits,
  readOpencodeProviders,
  registerHarnessRefill,
  runHarnessAction,
  setHarnessPath,
  setupJob,
  signinOpencodeProvider,
} from "../../setupApi.ts";
import { StudioEmptyState, StudioErrorState } from "../common.tsx";
import { StateBadge } from "./parts.tsx";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const ACTION_TEXT: Record<HarnessAction, string> = {
  install: "Install",
  update: "Update now",
  signin: "Sign in",
};

/** Copy with a quiet confirmation: the label reads "Copied" for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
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
    <Button aria-label={`Copy ${label}`} onClick={() => void onCopy()} size="sm" variant="outline">
      {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      <span aria-hidden="true">{copied ? "Copied" : "Copy"}</span>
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

function RecheckButton({ onRecheck, checking }: { onRecheck: () => void; checking: boolean }) {
  return (
    <Button
      disabled={checking}
      focusableWhenDisabled
      onClick={onRecheck}
      size="sm"
      variant="outline"
    >
      {checking ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
      Recheck
    </Button>
  );
}

/** The login link and device code while a sign-in runs, or the one command to run by hand. */
function SigninSteps({
  link,
  code,
  manual,
  onRecheck,
  checking,
}: {
  link: LoginLink | undefined;
  code: string | undefined;
  manual: string | undefined;
  onRecheck: () => void;
  checking: boolean;
}) {
  if (!link && !code && !manual) return null;
  return (
    <div className="grid gap-2 pt-1">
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
            Run this in a terminal, then press Recheck.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <CopyField label="the command" text={manual} wrap />
            <RecheckButton checking={checking} onRecheck={onRecheck} />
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
  checking,
}: {
  card: HarnessCard;
  job: Job | null;
  signedIn: boolean;
  onRecheck: () => void;
  checking: boolean;
}) {
  const { link, code, fallback } = signinPanel(job, signedIn);
  return (
    <SigninSteps
      checking={checking}
      code={code}
      link={link}
      manual={fallback ? card.commands.signin : undefined}
      onRecheck={onRecheck}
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
  async function save(path: string | null) {
    setSaving(true);
    setError(undefined);
    try {
      await setHarnessPath(card.id, path);
      if (path === null) setValue("");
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
      <label className="text-muted-foreground text-xs" htmlFor={id}>
        Binary path
      </label>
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
  checking,
}: {
  load: Load<OpencodeProviders>;
  jobs: Record<string, Job>;
  found: boolean;
  onSignin: (provider: string) => void;
  onRecheck: () => void;
  checking: boolean;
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
              href={hrefFor({ view: "settings", page: "team" }, ROUTES)}
            >
              Team
            </a>
            .
          </p>
        ))}
      {list.kind === "ready" && (
        <>
          <ul className="divide-y rounded-lg border">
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
                        checking={checking}
                        code={row.code}
                        link={row.link}
                        manual={row.manual}
                        onRecheck={onRecheck}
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
 * last read in place while the new one runs, so the card does not jump (motion.md).
 */
function LimitSection({
  id,
  name,
  load,
  busy,
}: {
  id: SetupHarnessId;
  name: string;
  /** Undefined until the first read answers. */
  load: Load<HarnessLimits> | undefined;
  busy: boolean;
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
        <span className="flex" title={data.hold.until}>
          <AgentStateLamp
            state="blocked"
            text={`Limit reached until ${resetClock(data.hold.until, new Date())}`}
          />
        </span>
      )}
      {data && !data.source && (
        <p className="text-muted-foreground text-xs">Limits are detected from runs.</p>
      )}
      {read && "reason" in read && (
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

function HarnessCardView({
  card,
  job,
  onAction,
  onRecheck,
  checking,
  children,
  limits,
  limitsBusy = false,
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
}) {
  const s = harnessSummary(card.id, card.checks);
  // OpenCode has no app install (the installer is copied) and signs in per provider (MET-93).
  const perProvider = card.id === "opencode";
  // Red only for a harness an agent uses: an unused one blocks nothing, so it shows amber.
  const tone = !card.required && (s.state === "fail" || s.state === "missing") ? "warn" : s.state;
  const busy = job?.state === "running";
  const status = !s.found
    ? "Not found"
    : !s.signedIn
      ? "Not signed in"
      : s.worktreeWrite
        ? "Cannot write worktrees"
        : s.warning
          ? "Known bad version"
          : "Ready";
  const primary: HarnessAction | undefined = !s.found
    ? "install"
    : !s.signedIn && !perProvider
      ? "signin"
      : s.warning
        ? "update"
        : undefined;
  const logo = harnessService(card.id);
  return (
    <Card className="shadow-[var(--shadow-1)]">
      <CardHeader className="flex-wrap items-center">
        <div className="min-w-0 flex-1">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            {logo && <ServiceLogo service={logo} />}
            {card.name}
            <StateBadge state={tone}>{status}</StateBadge>
          </CardTitle>
          <p className="mt-0.5 text-muted-foreground text-xs">
            {card.required
              ? "Required: an agent on the team uses it."
              : "Optional: no agent uses it yet."}
          </p>
        </div>
        <Button disabled={checking} onClick={onRecheck} size="sm" variant="ghost-muted">
          {checking ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
          Recheck
        </Button>
      </CardHeader>
      <CardContent className="grid gap-3">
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
        {perProvider && !s.found && card.commands.install && (
          <div className="grid gap-1.5">
            <p className="text-muted-foreground text-xs">
              Run the official installer in a terminal, then press Recheck.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <CopyField label="the installer command" text={card.commands.install} wrap />
              <RecheckButton checking={checking} onRecheck={onRecheck} />
            </div>
          </div>
        )}
        {children}
        {s.found && <LimitSection busy={limitsBusy} id={card.id} load={limits} name={card.name} />}
        <BinaryPath card={card} onSaved={onRecheck} />
      </CardContent>
      {/* OpenCode with no CLI has no action here: the installer block above is its action. */}
      {!(perProvider && !s.found) && (
        <CardFooter className="flex-wrap">
          {(["install", "update", "signin"] as const).map((action) => {
            // Each button shows only when it can help: Sign in only while signed out.
            const show =
              action === "install"
                ? !s.found && !perProvider
                : action === "signin"
                  ? s.found && !s.signedIn && !perProvider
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
        </CardFooter>
      )}
      {job && (
        <div className="grid gap-2 px-4 pb-3">
          <JobOutput job={job} />
          {!perProvider && (
            <SigninPrompt
              card={card}
              checking={checking}
              job={job}
              onRecheck={onRecheck}
              signedIn={s.signedIn}
            />
          )}
        </div>
      )}
    </Card>
  );
}

export function Harnesses({ onChecksChanged }: { onChecksChanged: () => void }) {
  const [cards, setCards] = useState<Load<HarnessCard[]>>({ status: "loading" });
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [providers, setProviders] = useState<Load<OpencodeProviders>>({ status: "loading" });
  const [checking, setChecking] = useState(false);
  const [limits, setLimits] = useState<Partial<Record<SetupHarnessId, Load<HarnessLimits>>>>({});
  const [limitsBusy, setLimitsBusy] = useState<Partial<Record<SetupHarnessId, boolean>>>({});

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
      // local jobs win here (MET-41).
      setJobs((j) => ({ ...jobsFromHarnesses(harnesses), ...j }));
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
  // The harness list runs the sign-in checks first; the status and loop state load after it.
  const recheck = useCallback(() => {
    void load().then(() => changed.current());
  }, [load]);

  // One stream for the page, the same one client every view shares (D-024, MET-293). A job
  // ends once, when it leaves "running": then the card and the checks load again, and the
  // loop state after them (MET-41). Jobs replayed on connect are not announced.
  const stream = useRef<ReturnType<typeof jobStream>>(undefined);
  useEffect(() => {
    void load();
    const onJob = jobStream({
      show: (job) => setJobs((j) => ({ ...j, [jobKey(job)]: job })),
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
      offRefill();
    };
  }, [load, recheck]);

  async function act(card: HarnessCard, action: HarnessAction) {
    try {
      const job = await runHarnessAction(card.id, action);
      stream.current?.started(job);
      setJobs((j) => ({ ...j, [card.id]: job }));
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
      stream.current?.started(job);
      setJobs((j) => ({ ...j, [jobKey(job)]: job }));
    } catch (e) {
      toast.add({ type: "error", title: "Sign in did not start", description: message(e) });
    }
  }

  if (cards.status === "loading") {
    return (
      <div className="grid gap-3" aria-hidden="true">
        <Skeleton className="h-64" shape="card" />
        <Skeleton className="h-64" shape="card" />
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
    return <StudioEmptyState>The daemon reported no harness CLIs.</StudioEmptyState>;
  }
  return (
    <div className="grid gap-3">
      {cards.data.map((card) => (
        <HarnessCardView
          card={card}
          checking={checking}
          job={jobs[card.id] ?? null}
          key={card.id}
          limits={limits[card.id]}
          limitsBusy={limitsBusy[card.id] ?? false}
          onAction={(a) => void act(card, a)}
          onRecheck={recheck}
        >
          {card.id === "opencode" && (
            <OpencodeProviderList
              checking={checking}
              found={harnessSummary(card.id, card.checks).found}
              jobs={jobs}
              load={providers}
              onRecheck={recheck}
              onSignin={(p) => void signinProvider(p)}
            />
          )}
        </HarnessCardView>
      ))}
      <p className="text-muted-foreground text-xs">
        harnessd runs only these fixed commands. Keys go in only through each CLI's own sign-in.
      </p>
    </div>
  );
}
