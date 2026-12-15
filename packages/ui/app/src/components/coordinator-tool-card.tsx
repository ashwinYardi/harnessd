import type { ToolCallStatus } from "@harnessd/shared";
import { CheckIcon, CircleXIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { commandLine, type GroupItem } from "../lib/chatCards.ts";
import { cn } from "../lib/cn.ts";
import type { ChatEntry } from "../lib/coordinator.ts";
import { selectedProject } from "../lib/projects.ts";
import { hrefFor } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";
import { Spinner } from "./ui/spinner.tsx";

/** The issue keys the team's board names. The card links each one to the issue detail. */
const ISSUE_KEY = /\bMET-\d+\b/g;
/** A GitHub pull request url opens in a new tab. */
const PR_URL = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

/** The 44 px touch-target overlay the Button primitive ships (DESIGN.md's Fitts row). */
export const HIT_COARSE =
  "relative pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-1/2";

/**
 * Text with its MET-<n> keys and GitHub PR urls turned into links: a key calls
 * `onOpenIssue`, a PR url opens a new tab. Everything else stays plain text.
 */
export function linkified(
  text: string,
  onOpenIssue: (key: string) => void,
  keyBase: string,
): ReactNode[] {
  const out: ReactNode[] = [];
  const tokens = new RegExp(`${PR_URL.source}|${ISSUE_KEY.source}`, "g");
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  for (;;) {
    match = tokens.exec(text);
    if (match === null) break;
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyBase}-${i++}`;
    if (/^MET-/.test(token)) {
      out.push(
        <button
          className={cn(
            "rounded-sm font-mono underline decoration-border underline-offset-2 outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
            HIT_COARSE,
          )}
          key={key}
          onClick={() => onOpenIssue(token)}
          type="button"
        >
          {token}
        </button>,
      );
    } else {
      out.push(
        <a
          className="break-all underline decoration-border underline-offset-2 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
          href={token}
          key={key}
          rel="noreferrer"
          target="_blank"
        >
          {token}
        </a>,
      );
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The status mark at the card's left: the spinner only while the call truly runs. */
export function StatusMark({ status, live }: { status: ToolCallStatus; live: boolean }) {
  if (live) return <Spinner className="size-3.5 shrink-0 text-muted-foreground" />;
  if (status === "done")
    return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success-foreground" />;
  return (
    <CircleXIcon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0",
        status === "interrupted" ? "text-warning-foreground" : "text-destructive-foreground",
      )}
    />
  );
}

/** The fold's close fallback: past --dur-view (260 ms), for a transitionend that never fires. */
const CLOSE_FALLBACK_MS = 400;

const reducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/**
 * The card expand (motion.md, "Card expand"): the body opens from grid rows 0fr to 1fr
 * over 260 ms with --ease-out. The body mounts only while the fold is open or closing
 * (MET-1025): a closed fold renders no details, so a long thread pays nothing for its
 * folded tool results. Closing keeps the body until the rows reach 0fr, then unmounts it.
 * While closing, the body is inert, so its links leave the tab order at once (review R3).
 * Reduced motion opens and closes at once.
 */
export function Expand({ open, children }: { open: boolean; children: ReactNode }) {
  const [closing, setClosing] = useState(false);
  const [was, setWas] = useState(open);
  if (was !== open) {
    // A prop change during render (React's derived-state pattern): no extra commit.
    setWas(open);
    setClosing(!open && !reducedMotion());
  }
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setClosing(false), CLOSE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [closing]);
  const mounted = open || closing;
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
      )}
      data-slot="card-expand"
      data-state={open ? "open" : closing ? "closing" : "closed"}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && !open) setClosing(false);
      }}
    >
      <div className="min-h-0 overflow-hidden" inert={!open}>
        {mounted ? children : null}
      </div>
    </div>
  );
}

/** One call's args and result, with its issue keys and PR urls linked. */
export function ToolCallDetails({
  entry,
  onOpenIssue,
  framed = false,
}: {
  entry: Extract<ChatEntry, { kind: "tool" }>;
  onOpenIssue: (key: string) => void;
  /** True inside an activity row, which draws the frame itself: no top rule. */
  framed?: boolean;
}) {
  const { args } = entry;
  const command = commandLine(entry.tool, args);
  const commandOnly =
    typeof args === "string" ||
    (args !== null &&
      typeof args === "object" &&
      Object.keys(args).length === 1 &&
      Object.entries(args).some(
        ([key, value]) => ["command", "cmd", "input"].includes(key) && value === command,
      ));
  const argsText = commandOnly || args == null ? undefined : JSON.stringify(args, null, 2);
  const mark = entry.live ? "running" : entry.status;
  return (
    <div
      className={cn("flex min-w-0 flex-col gap-2 px-3 py-2", !framed && "border-t")}
      data-call-id={entry.callId}
      data-status={mark}
    >
      <div className="flex min-w-0 items-start gap-2 text-xs">
        <StatusMark live={entry.live} status={entry.status} />
        <code className="min-w-0 flex-1 wrap-anywhere">
          {linkified(command, onOpenIssue, "command")}
        </code>
        <span className="shrink-0 text-muted-foreground">
          {{ done: "Done", running: "Running", interrupted: "Interrupted", error: "Error" }[mark]}
        </span>
      </div>
      {argsText !== undefined && (
        <div className="flex flex-col gap-1">
          <p className="font-medium text-muted-foreground text-xs">Args</p>
          <pre className="overflow-x-auto rounded-sm border bg-muted px-2 py-1.5 font-mono text-xs text-foreground leading-relaxed">
            <code>{linkified(argsText, onOpenIssue, "args")}</code>
          </pre>
        </div>
      )}
      {entry.result !== undefined && (
        <div className="flex flex-col gap-1">
          <p className="font-medium text-muted-foreground text-xs">Result</p>
          <p className="wrap-anywhere whitespace-pre-wrap font-mono text-xs text-foreground leading-relaxed">
            {linkified(entry.result, onOpenIssue, "result")}
          </p>
        </div>
      )}
      {mark === "interrupted" && (
        <p className="text-muted-foreground text-xs">The call did not finish.</p>
      )}
    </div>
  );
}

export function CtlResultCard({
  item,
  onOpenIssue,
}: {
  item: Extract<GroupItem, { kind: "result" }>;
  onOpenIssue: (key: string) => void;
}) {
  const { call, result } = item;
  const status = result.error === undefined ? call.status : "error";
  const key = result.key;
  const parts = key === undefined ? undefined : result.summary.split(key);
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-2 rounded-lg border bg-card px-3 py-2 text-sm pointer-coarse:min-h-11",
        status === "error" && "border-destructive-foreground",
      )}
      data-slot="coordinator-ctl-result"
      data-call-id={call.callId}
      data-status={status}
    >
      <span className="mt-0.5">
        <StatusMark live={call.live && status !== "error"} status={status} />
      </span>
      <div className="min-w-0 wrap-anywhere">
        <p>
          {key === undefined || parts === undefined || parts.length < 2 ? (
            result.summary
          ) : (
            <>
              {parts[0]}
              <a
                className={cn(
                  "rounded-sm font-mono underline decoration-border underline-offset-2 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
                  HIT_COARSE,
                )}
                href={hrefFor({ view: "board" }, ROUTES, selectedProject())}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onOpenIssue(key);
                }}
              >
                {key}
              </a>
              {parts.slice(1).join(key)}
            </>
          )}
          {result.error !== undefined && (
            <span className="text-destructive-foreground"> · {result.error}</span>
          )}
          {status === "interrupted" && (
            <span className="text-muted-foreground"> · Interrupted</span>
          )}
          {status === "running" && <span className="text-muted-foreground"> · Running</span>}
        </p>
        {result.message !== undefined && (
          <p className="mt-1 text-muted-foreground text-xs">{result.message}</p>
        )}
      </div>
    </div>
  );
}
