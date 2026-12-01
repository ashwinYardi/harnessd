import type { ToolCallStatus } from "@harnessd/shared";
import { CheckIcon, ChevronDownIcon, CircleXIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { commandLine, type GroupItem, thinkingText } from "../lib/chatCards.ts";
import { cn } from "../lib/cn.ts";
import type { ChatEntry } from "../lib/coordinator.ts";
import { hrefFor } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";
import { Button } from "./ui/button.tsx";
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
            "rounded-sm font-mono underline decoration-border underline-offset-2 outline-none transition-colors duration-100 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring",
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

/**
 * The card expand (motion.md, "Card expand"): the body opens from grid rows 0fr to 1fr
 * over 260 ms with --ease-out. Collapsed, the body is inert, so its links stay out of the
 * tab order and off the pointer (review R3). Reduced motion shows the end state at once.
 */
export function Expand({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
      )}
      data-slot="card-expand"
    >
      <div className="min-h-0 overflow-hidden" inert={!open}>
        {children}
      </div>
    </div>
  );
}

/** One call's args and result, with its issue keys and PR urls linked. */
export function ToolCallDetails({
  entry,
  onOpenIssue,
}: {
  entry: Extract<ChatEntry, { kind: "tool" }>;
  onOpenIssue: (key: string) => void;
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
      className="flex min-w-0 flex-col gap-2 border-t px-3 py-2"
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

export function ThinkingFold({
  item,
  onOpenIssue,
}: {
  item: Extract<GroupItem, { kind: "thinking" }>;
  onOpenIssue: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const detailsId = useId();
  const current = item.calls.findLast((call) => call.live);
  const running =
    item.timing?.state === undefined &&
    (item.timing?.startedAt !== undefined || current !== undefined);
  const error = item.calls.some((call) => call.status === "error");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  return (
    <div className="min-w-0 rounded-lg border bg-card" data-slot="coordinator-thinking">
      <Button
        aria-controls={detailsId}
        aria-expanded={open}
        className="w-full justify-start gap-2 px-3 font-normal text-muted-foreground"
        onClick={() => setOpen((value) => !value)}
        onMouseDown={(event) => {
          // Keep the owner's draft active when they peek at the fold with a pointer.
          const thread = event.currentTarget.closest('[data-slot="coordinator-thread"]');
          if (thread?.querySelector('[data-slot="coordinator-input"]') === document.activeElement) {
            event.preventDefault();
          }
        }}
        variant="ghost"
      >
        {running && <Spinner aria-hidden="true" className="size-3.5 shrink-0" />}
        <span className="shrink-0 tabular-nums" aria-live={running ? "off" : undefined}>
          {thinkingText(item, now)}
        </span>
        {error && (
          <span className="flex shrink-0 items-center gap-1 text-destructive-foreground">
            <StatusMark live={false} status="error" />
            Error
          </span>
        )}
        {current !== undefined && (
          <code className="min-w-0 truncate text-xs">
            {commandLine(current.tool, current.args).split("\n", 1)[0]}
          </code>
        )}
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "ml-auto shrink-0 transition-transform duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </Button>
      <div id={detailsId}>
        <Expand open={open}>
          {item.calls.map((call) => (
            <ToolCallDetails key={call.key} entry={call} onOpenIssue={onOpenIssue} />
          ))}
        </Expand>
      </div>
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
                href={hrefFor({ view: "board" }, ROUTES)}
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
