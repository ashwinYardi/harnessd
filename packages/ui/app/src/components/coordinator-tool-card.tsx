// One coordinator tool call as a card (MET-313): collapsed by default with a status mark
// and the command line — for a ctl call the command it ran, for any other tool its name —
// and, expanded, the args and the result. Each MET-<n> key in the args or the result links
// to that issue's detail, and each GitHub pull-request url opens in a new tab. The card
// renders only from durable items, so its spinner can never outlive the call.

import type { ToolCallStatus } from "@harnessd/shared";
import { CheckIcon, ChevronDownIcon, CircleXIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "../lib/cn.ts";
import type { ChatEntry } from "../lib/coordinator.ts";
import { Spinner } from "./ui/spinner.tsx";

/** The issue keys the team's board names. The card links each one to the issue detail. */
const ISSUE_KEY = /\bMET-\d+\b/g;
/** A GitHub pull request url opens in a new tab. */
const PR_URL = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

/** The command line the collapsed card shows: a Bash command, or the tool's name. */
export function commandLine(tool: string, args: unknown): string {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const key of ["command", "cmd", "input"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
  }
  if (typeof args === "string" && args.trim() !== "") return args.trim();
  return tool;
}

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
  const argsText =
    typeof entry.args === "string" ? entry.args : JSON.stringify(entry.args, null, 2);
  const mark = entry.live ? "running" : entry.status;
  return (
    <div className="flex flex-col gap-3 border-t px-3 py-3">
      <div className="flex flex-col gap-1">
        <p className="font-medium text-muted-foreground text-xs">Args</p>
        <pre className="overflow-x-auto rounded-sm border bg-muted px-2 py-1.5 font-mono text-xs text-foreground leading-relaxed">
          <code>{linkified(argsText, onOpenIssue, "args")}</code>
        </pre>
      </div>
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

/** The collapsed `.tool` row of the prototype: status mark, command, chevron. */
export function CoordinatorToolCard({
  entry,
  onOpenIssue,
}: {
  entry: Extract<ChatEntry, { kind: "tool" }>;
  onOpenIssue: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const command = commandLine(entry.tool, entry.args);
  const mark = entry.live ? "running" : entry.status;
  return (
    <div
      className="min-w-0 overflow-hidden rounded-lg border bg-card transition-[border-color] duration-(--dur-hover) ease-(--ease-out) hover:border-input"
      data-call-id={entry.callId}
      data-slot="coordinator-tool-card"
      data-status={mark}
    >
      <button
        aria-expanded={open}
        className={cn(
          "flex min-h-8 w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          HIT_COARSE,
        )}
        onClick={() => setOpen((o) => !o)}
        type="button"
      >
        <StatusMark live={entry.live} status={entry.status} />
        <span className="min-w-0 flex-1 truncate">{command}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-placeholder transition-transform duration-(--dur-view) ease-(--ease-out) motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </button>
      <Expand open={open}>
        <ToolCallDetails entry={entry} onOpenIssue={onOpenIssue} />
      </Expand>
    </div>
  );
}
