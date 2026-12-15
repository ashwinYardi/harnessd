// Notices: one line to the owner per merge or block (D-015, D-021). See GLOSSARY.md.
import { isEscalationTrigger } from "@harnessd/shared";

/** A Linear issue a notice links. */
export interface NoticeIssue {
  key: string;
  url?: string;
  /** The Linear id, when the caller knows it; the chat notice item carries it (D-095). */
  id?: string;
}

export interface NoticePr {
  number: number;
  url: string;
}

/**
 * One event for the owner. `issue` is the issue the owner follows (the parent for a
 * part); `part` is the sub-issue the event is about, when it differs.
 */
export interface Notice {
  kind: "merged" | "needs_input" | "needs_human" | "notice";
  issue: NoticeIssue;
  part?: string;
  prs: NoticePr[];
  /**
   * The PR head sha the stop is about, when it has one. The chat dedup key uses it, so a
   * later head of the same PR gets its own notice (D-095).
   */
  headSha?: string;
  /** Why it blocks: a D-011 trigger, "QA failed 2 times". Not set for a merge. */
  reason?: string;
  /** One line of detail, e.g. the question for the human. */
  detail?: string;
  /**
   * What the coordinator did itself, when a deterministic resolver settled the stop
   * (D-068, D-095). The chat item carries it as `resolved` and asks nothing of the owner.
   */
  resolved?: { action: string };
  /** An explicit next step, for a notice whose reason has no fixed line (the idle watchdog). */
  nextStep?: string;
  /** `idle` for the idle watchdog; unset means a loop stop (D-095). */
  source?: "loop" | "idle";
  /**
   * The Project the notice is about, set only when the daemon runs two or more Projects
   * (D-021, MET-406). The line then starts with `<project>: `.
   */
  project?: string;
}

/** Sends notices, e.g. to Slack #harnessd. It must never throw into the loop or wait on the network. */
export interface Notifier {
  notify(notice: Notice): Promise<void>;
}

/**
 * The fixed next line the owner reads for a stop (D-095). Plain text, no emoji. A reason with
 * no mapped line says how to read the comment and retry.
 */
export function nextStepFor(notice: Notice): string {
  if (notice.nextStep !== undefined) return notice.nextStep;
  if (notice.resolved !== undefined) return "No action needed; the coordinator resolved it.";
  const reason = notice.reason ?? "";
  if (isEscalationTrigger(reason) || reason === "owner answer required") {
    return "Answer the question card";
  }
  if (reason.includes("role label")) {
    return `Fix the role label on ${notice.issue.key} and move it to Ready`;
  }
  if (reason.includes("protected path")) {
    const number = notice.prs[0]?.number;
    return number === undefined
      ? "Merge the PR by hand (protected path)"
      : `Merge PR #${number} by hand (protected path)`;
  }
  if (reason.includes("budget") || reason.includes("token_budget")) {
    return "Raise limits.token_budget or move the parent to Ready";
  }
  if (reason.startsWith("self-update")) {
    return "Fix the update, then run harnessd resume";
  }
  if (reason === "intake paused") {
    return "Fix the outside service; harnessd resumes intake when a call succeeds";
  }
  if (
    reason.startsWith("run failed") ||
    reason.startsWith("QA failed") ||
    reason.startsWith("review failed") ||
    reason.startsWith("review round cap") ||
    reason === "review not judged twice" ||
    reason === "QA not judged twice" ||
    reason.includes("babysit") ||
    reason.startsWith("QA external")
  ) {
    return "Move it to Ready to retry";
  }
  return `Read the comment on ${notice.issue.key} and move it to Ready when fixed`;
}

/**
 * Sets `project` on each notice before `inner` gets it, while `project()` names one (D-021,
 * MET-406). With one Project it names none, so the text does not change.
 */
export function withProject(inner: Notifier, project: () => string | undefined): Notifier {
  return {
    notify(notice) {
      const name = project();
      return inner.notify(name === undefined ? notice : { ...notice, project: name });
    },
  };
}

/** Drops every notice. Used when no Slack webhook is configured. */
export class NullNotifier implements Notifier {
  async notify(_notice: Notice): Promise<void> {}
}

const VERBS: Record<Notice["kind"], string> = {
  merged: "merged",
  needs_input: "needs input",
  needs_human: "needs a human",
  // A stop that needs no human: the loop says what stopped and goes on (D-065, D-068).
  notice: "stopped",
};

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

interface Style {
  text(s: string): string;
  link(url: string, label: string): string;
  /** The issue as the subject of the line. */
  subject(issue: NoticeIssue): string;
  /** The issue at the end of the line: after a part, or as the bare url in plain text. */
  tail(issue: NoticeIssue, afterPart: boolean): string | undefined;
}

function render(n: Notice, style: Style): string {
  const subject = n.part !== undefined ? style.text(n.part) : style.subject(n.issue);
  const reason = n.reason ? ` (${style.text(oneLine(n.reason))})` : "";
  const parts: string[] = [];
  if (n.detail) parts.push(style.text(oneLine(n.detail)));
  for (const pr of n.prs) parts.push(style.link(pr.url, `PR #${pr.number}`));
  const tail = style.tail(n.issue, n.part !== undefined);
  if (tail !== undefined) parts.push(tail);
  const project = n.project === undefined ? "" : `${style.text(n.project)}: `;
  return `${project}${subject} ${VERBS[n.kind]}${reason}${parts.length > 0 ? `: ${parts.join(" ")}` : ""}`;
}

const PLAIN: Style = {
  text: (s) => s,
  link: (url, label) => `${label} ${url}`,
  subject: (i) => i.key,
  tail: (i, afterPart) =>
    afterPart ? `(${i.url === undefined ? i.key : `${i.key} ${i.url}`})` : i.url,
};

/** Escapes Slack mrkdwn control characters. */
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A Slack mrkdwn link. */
export function slackLink(url: string, label: string): string {
  return `<${url.replace(/[<>|\s]/g, "")}|${slackEscape(label)}>`;
}

/** The issue key as a Slack link, or the bare key without a url. */
export function slackIssue(i: NoticeIssue): string {
  return i.url === undefined ? slackEscape(i.key) : slackLink(i.url, i.key);
}

const SLACK: Style = {
  text: slackEscape,
  link: slackLink,
  subject: slackIssue,
  tail: (i, afterPart) => (afterPart ? `(${slackIssue(i)})` : undefined),
};

/** The notice as one plain line with bare urls, for logs. */
export function formatNotice(notice: Notice): string {
  return render(notice, PLAIN);
}

/** The notice as one Slack mrkdwn line: the issue and each PR are links. */
export function slackNoticeText(notice: Notice): string {
  return render(notice, SLACK);
}
