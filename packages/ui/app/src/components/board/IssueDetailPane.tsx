// The issue detail pane (MET-311): what a board card opens. It reads GET /api/issues/<key>
// once and again when a board event changes the issue's updatedAt (D-024), shows the
// description as markdown, the Done-when checklist, the parts, the shipped PR, the issue's
// log lines, and the Move to and Comment actions. Open in Linear stays a link.
import type { BoardIssue, IssueDetail, LogLine, NeedsInputReason } from "@harnessd/shared";
import { CircleAlertIcon, CornerDownRightIcon, ExternalLinkIcon, RotateCwIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { agentStateWord } from "../../lib/agentState.ts";
import { type CardFoot, cardFoot, NO_REASON } from "../../lib/board.ts";
import { cn } from "../../lib/cn.ts";
import { sinceText } from "../../lib/format.ts";
import {
  commentIssue,
  editIssue,
  IdempotencyKeys,
  readIssueDetail,
  type WriteFailure,
  writeFailure,
} from "../../lib/issue-writes.ts";
import { renderMarkdown, TaskCheck } from "../../lib/markdown.tsx";
import { useNow } from "../../lib/now.ts";
import type { ShellContext } from "../../lib/route.ts";
import { isLocalTask } from "../../lib/task-source.ts";
import { AgentAvatar, AgentStateLamp } from "../agent-avatar.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Input } from "../ui/input.tsx";
import { Kbd } from "../ui/kbd.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { toast } from "../ui/toast.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";
import { MOVE_TARGETS } from "./CardMenu.tsx";
import { signalMoveIssue } from "./signals.ts";

type Detail =
  | { status: "loading" }
  | { status: "error"; error: WriteFailure }
  | { status: "ready"; data: IssueDetail };

/** The state badges a part card carries, as the board's columns name them. */
function StateBadge({ issue }: { issue: BoardIssue }) {
  const loud = issue.blocked !== undefined || issue.state.toLowerCase() === "needs input";
  return (
    <Badge size="sm" variant={loud ? "error" : "secondary"}>
      {issue.state}
    </Badge>
  );
}

function DetailSkeleton({ issueKey }: { issueKey: string }) {
  return (
    <div className="flex flex-col gap-3" data-slot="issue-detail-skeleton">
      {/* The loading state's true line (MET-1067), above the placeholder. */}
      <p className="text-muted-foreground text-xs" data-slot="issue-detail-reading" role="status">
        Reading {issueKey} from Linear
      </p>
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-3/5" />
      <Skeleton className="mt-2 h-16 w-full" shape="card" />
    </div>
  );
}

function DetailError({ error, onRetry }: { error: WriteFailure; onRetry: () => void }) {
  return (
    <div
      className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-error-surface p-3"
      role="alert"
    >
      <CircleAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-destructive-foreground"
      />
      <p className="flex-1 text-xs">
        Could not read {error.code === "not_found" ? "the issue" : "the issue from Linear"}.{" "}
        <span className="text-muted-foreground">
          {error.code}: {error.message}
        </span>
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <RotateCwIcon aria-hidden="true" />
        Retry
      </Button>
    </div>
  );
}

/** The issue's log lines: the shell's own log, filtered, newest 20, oldest first. */
function IssueLogs({ logs, issue }: { logs: readonly LogLine[]; issue: IssueDetail }) {
  const keys = new Set([issue.issue.key, ...issue.parts.map((part) => part.key)]);
  const lines = logs.filter((line) => line.issueKey !== undefined && keys.has(line.issueKey));
  const shown = lines.slice(-20);
  if (shown.length === 0) {
    return <p className="text-muted-foreground text-xs">No log lines for this issue yet.</p>;
  }
  return (
    <ul className="flex flex-col gap-1 font-mono text-xs" data-slot="issue-log-lines">
      {shown.map((line) => (
        <li className="flex gap-2 leading-relaxed" key={line.seq}>
          <span className="shrink-0 text-muted-foreground">{line.at.slice(11, 19)}</span>
          <span className="shrink-0 text-muted-foreground">{line.source}</span>
          <span className="min-w-0 break-words">{line.text}</span>
        </li>
      ))}
    </ul>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="font-semibold text-muted-foreground text-xs">{title}</h3>
      {children}
    </section>
  );
}

/**
 * Why the loop moved the issue to Needs input, and the owner's next step (MET-440): the full
 * reason, the next step and when, with the ISO time on hover and keyboard focus.
 */
/**
 * The blocked issue's why (MET-1067): the cue lamp's words, as the card says them, and the
 * next step. Blocked means a PR waits at the merge gate for the owner.
 */
function BlockedWhy({ reason }: { reason: string }) {
  return (
    <section
      aria-label="Why it is blocked"
      className="flex flex-col gap-2 rounded-lg border border-(--cue-line) bg-(--cue-raised) p-3 text-sm"
      data-slot="blocked-why"
    >
      <p className="flex items-start gap-2 font-semibold text-error-foreground">
        <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 break-words">Blocked: {reason}</span>
      </p>
      <p className="flex items-start gap-2 text-foreground">
        <CornerDownRightIcon
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-error-foreground"
        />
        <span className="min-w-0 break-words">
          <span className="font-semibold">Next: </span>
          The PR waits at the merge gate until you act on it.
        </span>
      </p>
    </section>
  );
}

/**
 * The teammate on the issue (MET-1067), as the card foot shows it: the face in its state
 * treatment, the state word and the held or elapsed time. A hold reads "Limited · Held until
 * 09:50", so a limited issue says why it waits.
 */
function IssueTeammate({ foot }: { foot: CardFoot }) {
  const word = agentStateWord(foot.state);
  return (
    <div
      className="flex min-w-0 items-center gap-2.5"
      data-slot="issue-teammate"
      data-state={foot.state}
    >
      <AgentAvatar
        agentRole={foot.role}
        kind={foot.kind}
        character={foot.character}
        name={foot.name}
        ringEnter={false}
        size={32}
        state={foot.state}
      />
      <span className="grid min-w-0 gap-0.5">
        <span className="truncate font-semibold text-sm">{foot.name}</span>
        <AgentStateLamp
          state={foot.state}
          text={foot.time === undefined ? word : `${word} · ${foot.time}`}
        />
      </span>
    </div>
  );
}

function NeedsInputWhy({ why }: { why: NeedsInputReason | undefined }) {
  return (
    <section
      aria-label="Why it needs you"
      className="flex flex-col gap-2 rounded-lg border border-(--cue-line) bg-(--cue-raised) p-3 text-sm"
      data-slot="needs-input-why"
    >
      <p className="flex items-start gap-2 font-semibold text-error-foreground">
        <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 break-words">
          {why === undefined ? NO_REASON : `Needs input: ${why.reason}`}
        </span>
      </p>
      {why !== undefined && (
        <>
          <p className="flex items-start gap-2 text-foreground" data-slot="needs-input-next">
            <CornerDownRightIcon
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-error-foreground"
            />
            <span className="min-w-0 break-words">
              <span className="font-semibold">Next: </span>
              {why.next}
            </span>
          </p>
          <p className="pl-6 text-muted-foreground text-xs">
            Moved{" "}
            <Tooltip>
              <TooltipTrigger
                render={
                  <time
                    className="rounded-sm tabular-nums underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-slot="needs-input-at"
                    dateTime={why.at}
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: focus shows the ISO time.
                    tabIndex={0}
                  />
                }
              >
                {sinceText(why.at, new Date())}
              </TooltipTrigger>
              <TooltipContent side="bottom">{why.at}</TooltipContent>
            </Tooltip>
          </p>
        </>
      )}
    </section>
  );
}

export function IssueDetailPane({ issueKey, shell }: { issueKey: string; shell: ShellContext }) {
  const [detail, setDetail] = useState<Detail>({ status: "loading" });
  const [tick, setTick] = useState(0);
  const keys = useRef(new IdempotencyKeys()).current;
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState<
    { key: string; title: string; description: string } | undefined
  >();
  const [saving, setSaving] = useState(false);

  const load = useCallback((): (() => void) => {
    let alive = true;
    readIssueDetail(issueKey).then(
      (data) => {
        if (alive) setDetail({ status: "ready", data });
      },
      (error: unknown) => {
        if (alive) setDetail({ status: "error", error: writeFailure(error) });
      },
    );
    return () => {
      alive = false;
    };
  }, [issueKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick is the manual retry
  useEffect(() => load(), [load, tick]);

  // A board event that changes the issue refetches the detail (D-024). The newest state
  // stands; a reload keeps the shown content until the answer lands.
  const boardIssue =
    shell.api.board.status === "ready"
      ? shell.api.board.data.issues.find((issue) => issue.key === issueKey)
      : undefined;
  const now = useNow();
  const agents = shell.api.agents.status === "ready" ? shell.api.agents.data.agents : undefined;
  const foot =
    boardIssue !== undefined && agents !== undefined
      ? cardFoot(boardIssue, agents, shell.holds, now)
      : undefined;
  const lastUpdated = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (boardIssue?.updatedAt === lastUpdated.current) return;
    lastUpdated.current = boardIssue?.updatedAt;
    setTick((t) => t + 1);
  }, [boardIssue?.updatedAt]);

  const post = async (event?: FormEvent) => {
    event?.preventDefault();
    const body = text.trim();
    if (body === "" || sending) return;
    setSending(true);
    try {
      await commentIssue(issueKey, body, keys);
      setText("");
      toast.add({
        type: "success",
        title: "Comment posted",
        description: `${issueKey} · visible in Linear`,
      });
    } catch (error) {
      const failure = writeFailure(error);
      toast.add({
        type: "error",
        title: "The comment did not post",
        description: `${failure.code}: ${failure.message}`,
      });
    } finally {
      setSending(false);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    // The draft belongs to the issue it was typed for (also guarded by key={issueKey}).
    if (editing === undefined || editing.key !== issueKey) return;
    if (saving || detail.status !== "ready") return;
    const title = editing.title.trim();
    if (title === "") return;
    // Only what changed goes in the body; the route needs at least one field.
    const body = {
      ...(title === detail.data.issue.title ? {} : { title }),
      ...(editing.description === detail.data.description
        ? {}
        : { description: editing.description }),
    };
    if (Object.keys(body).length === 0) {
      setEditing(undefined);
      return;
    }
    setSaving(true);
    try {
      await editIssue(issueKey, body, keys);
      setEditing(undefined);
      setTick((t) => t + 1);
      toast.add({ type: "success", title: "Issue saved", description: issueKey });
    } catch (error) {
      const failure = writeFailure(error);
      toast.add({
        type: "error",
        title: "The edit did not save",
        description: `${failure.code}: ${failure.message}`,
      });
    } finally {
      setSaving(false);
    }
  };

  const logs = shell.api.logs.status === "ready" ? shell.api.logs.data : [];
  const local = detail.status === "ready" && isLocalTask(detail.data.issue.url);
  return (
    <div className="flex flex-col gap-4" data-issue-key={issueKey} data-slot="issue-detail">
      {detail.status === "loading" && <DetailSkeleton issueKey={issueKey} />}
      {detail.status === "error" && (
        <DetailError error={detail.error} onRetry={() => setTick((t) => t + 1)} />
      )}
      {detail.status === "ready" && (
        <>
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs">{detail.data.issue.key}</span>
              <StateBadge issue={detail.data.issue} />
              {detail.data.issue.priority === 1 && (
                <Badge size="sm" variant="outline" className="font-semibold">
                  Urgent
                </Badge>
              )}
            </div>
          </div>
          {foot !== undefined && <IssueTeammate foot={foot} />}
          {detail.data.issue.state.toLowerCase() === "needs input" ? (
            <NeedsInputWhy why={detail.data.issue.needsInput} />
          ) : (
            detail.data.issue.blocked !== undefined && (
              <BlockedWhy reason={detail.data.issue.blocked} />
            )
          )}
          <Section title="Description">
            {detail.data.description.trim() === "" ? (
              <p className="text-muted-foreground text-sm">No description.</p>
            ) : (
              renderMarkdown(detail.data.description)
            )}
          </Section>
          {detail.data.doneWhen.length > 0 && (
            <Section title="Done when">
              <ul className="flex flex-col gap-1 text-sm" data-slot="done-when">
                {detail.data.doneWhen.map((item) => (
                  <li className="flex items-start gap-1.5 leading-relaxed" key={item.text}>
                    <TaskCheck checked={item.checked} />
                    <span>{item.text}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {detail.data.parts.length > 0 && (
            <Section title="Parts">
              <ul className="flex flex-col gap-1" data-slot="issue-parts">
                {detail.data.parts.map((part) => (
                  <li className="flex items-center gap-2 text-xs" key={part.key}>
                    <span className="shrink-0 font-mono">{part.key}</span>
                    <span className="min-w-0 flex-1 truncate">{part.title}</span>
                    <StateBadge issue={part} />
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {detail.data.pr !== undefined && (
            <Section title="Pull request">
              <ul className="flex min-w-0 flex-col gap-1 text-sm">
                {detail.data.pr.split(", ").map((url) => (
                  <li className="min-w-0" key={url}>
                    <a
                      className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-foreground underline underline-offset-4 hover:text-primary"
                      href={url}
                      rel="noreferrer"
                      target="_blank"
                    >
                      <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0" />
                      <span className="min-w-0 truncate font-mono text-xs">{url}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          <Section title="Log lines">
            <IssueLogs logs={logs} issue={detail.data} />
          </Section>
          <div className="flex items-center gap-2">
            <Button
              aria-label={`Edit ${issueKey}`}
              onClick={() =>
                setEditing({
                  key: issueKey,
                  title: detail.data.issue.title,
                  description: detail.data.description,
                })
              }
              size="sm"
              variant="outline"
            >
              Edit
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button size="sm" variant="outline" aria-label={`Move ${issueKey}`} />}
              >
                Move
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuLabel>Move to</DropdownMenuLabel>
                {MOVE_TARGETS.filter(
                  (target) => target.toLowerCase() !== detail.data.issue.state.toLowerCase(),
                ).map((target) => (
                  <DropdownMenuItem
                    key={target}
                    onClick={() => signalMoveIssue({ key: issueKey, state: target })}
                  >
                    {target}
                  </DropdownMenuItem>
                ))}
                {!local && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => {
                        open(detail.data.issue.url, "_blank", "noreferrer");
                      }}
                    >
                      <ExternalLinkIcon aria-hidden="true" />
                      Open in Linear
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {local ? (
              <span
                className="min-w-0 truncate font-mono text-muted-foreground text-xs"
                data-slot="task-path"
              >
                {detail.data.issue.url}
              </span>
            ) : (
              <Button
                render={<a href={detail.data.issue.url} rel="noreferrer" target="_blank" />}
                size="sm"
                variant="ghost"
              >
                <ExternalLinkIcon aria-hidden="true" />
                Open in Linear
              </Button>
            )}
          </div>
          {editing !== undefined && (
            <Section title="Edit">
              <form className="flex flex-col gap-2" data-slot="issue-edit" onSubmit={save}>
                <Input
                  aria-label={`Title of ${issueKey}`}
                  maxLength={255}
                  onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                  value={editing.title}
                />
                <textarea
                  aria-label={`Description of ${issueKey}`}
                  className="min-h-24 w-full resize-y rounded-lg border border-input bg-background px-2.5 py-2 text-sm text-foreground shadow-xs/5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 dark:bg-input/32"
                  onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  value={editing.description}
                />
                <div className="flex items-center gap-2">
                  <Button disabled={saving || editing.title.trim() === ""} size="sm" type="submit">
                    Save
                  </Button>
                  <Button onClick={() => setEditing(undefined)} size="sm" variant="ghost">
                    Cancel
                  </Button>
                </div>
              </form>
            </Section>
          )}
          <Section title="Comment">
            <form className="flex flex-col gap-2" onSubmit={post}>
              <textarea
                aria-label={`Comment on ${issueKey}`}
                className={cn(
                  "min-h-16 w-full resize-y rounded-lg border border-input bg-background px-2.5 py-2 text-sm text-foreground shadow-xs/5 outline-none transition-[border-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 dark:bg-input/32",
                )}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void post();
                  }
                }}
                onChange={(event) => setText(event.target.value)}
                placeholder={
                  local
                    ? "Write a comment for the task file. Markdown works."
                    : "Write a comment for Linear. Markdown works."
                }
                value={text}
              />
              <div className="flex items-center gap-2">
                <Button disabled={sending || text.trim() === ""} size="sm" type="submit">
                  Post
                </Button>
                <span className="text-muted-foreground text-xs">
                  <Kbd>⌘</Kbd> Enter to post
                </span>
              </div>
            </form>
          </Section>
        </>
      )}
    </div>
  );
}
