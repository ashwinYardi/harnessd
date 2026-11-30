// One coordinator tool call as a card (MET-313): collapsed by default with a status mark
// and the command line — for a ctl call the command it ran, for any other tool its name —
// and, expanded, the args and the result. Each MET-<n> key in the args or the result links
// to that issue's detail, and each GitHub pull-request url opens in a new tab. The card
// renders only from durable items, so its spinner can never outlive the call.

import type { ToolCallStatus } from "@harnessd/shared";
import { CheckIcon, ChevronRightIcon, CircleXIcon } from "lucide-react";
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
function StatusMark({ status, live }: { status: ToolCallStatus; live: boolean }) {
  if (live) return <Spinner className="size-3.5 shrink-0 text-muted-foreground" />;
  if (status === "done")
    return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />;
  return (
    <CircleXIcon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0",
        status === "interrupted" ? "text-warning-foreground" : "text-destructive",
      )}
    />
  );
}

export function CoordinatorToolCard({
  entry,
  onOpenIssue,
}: {
  entry: Extract<ChatEntry, { kind: "tool" }>;
  onOpenIssue: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const command = commandLine(entry.tool, entry.args);
  const argsText =
    typeof entry.args === "string" ? entry.args : JSON.stringify(entry.args, null, 2);
  const mark = entry.live ? "running" : entry.status;
  return (
    <div
      className="animate-chat-entry overflow-hidden rounded-lg border bg-background transition-[border-color] duration-100"
      data-call-id={entry.callId}
      data-slot="coordinator-tool-card"
      data-status={mark}
    >
      <button
        aria-expanded={open}
        className={cn(
          "flex min-h-7 w-full items-center gap-2 px-2 py-1 text-left text-xs outline-none transition-colors duration-100 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring",
          HIT_COARSE,
        )}
        onClick={() => setOpen((o) => !o)}
        type="button"
      >
        <StatusMark live={entry.live} status={entry.status} />
        <span className="min-w-0 flex-1 truncate font-mono">{command}</span>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      <div
        className={cn(
          "grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        {/* Collapsed: the args and result stay out of the tab order and off the pointer
            (review R3) — the row track hides them, `inert` makes that real. */}
        <div className="min-h-0 overflow-hidden" inert={!open}>
          <div className="flex flex-col gap-2 border-t px-2 py-2">
            <div className="flex flex-col gap-1">
              <p className="font-medium text-muted-foreground text-[0.7rem]">Args</p>
              <pre className="overflow-x-auto rounded-md border bg-muted/40 px-2 py-1.5 font-mono text-[0.7rem] leading-relaxed">
                <code>{linkified(argsText, onOpenIssue, "args")}</code>
              </pre>
            </div>
            {entry.result !== undefined && (
              <div className="flex flex-col gap-1">
                <p className="font-medium text-muted-foreground text-[0.7rem]">Result</p>
                <p className="font-mono text-[0.7rem] leading-relaxed break-words whitespace-pre-wrap">
                  {linkified(entry.result, onOpenIssue, "result")}
                </p>
              </div>
            )}
            {mark === "interrupted" && (
              <p className="text-muted-foreground text-xs">The call did not finish.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
