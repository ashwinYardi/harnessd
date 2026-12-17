// What the harness card shows during a sign-in job (MET-59, part of MET-48): the login link, the
// device code, or the one command to copy. The browser opens only on the person's click.
import type { Job } from "@harnessd/shared";

export interface LoginLink {
  href: string;
  host: string;
  /** A new tab; in Electron the shell opens it in the default browser. */
  target: "_blank";
  rel: "noopener noreferrer";
}

/** Only an https url becomes a link. Any other scheme, or a url that does not parse, is dropped. */
export function loginLink(url: string | undefined): LoginLink | undefined {
  if (!url?.startsWith("https://")) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host
      ? { href: url, host: u.host, target: "_blank", rel: "noopener noreferrer" }
      : undefined;
  } catch {
    return undefined;
  }
}

export interface SigninPanel {
  link: LoginLink | undefined;
  code: string | undefined;
  /** Show `commands.signin` to copy, with Recheck. */
  fallback: boolean;
  /** The real last output line of a failed sign-in, or the exit code. */
  error: string | undefined;
}

const NONE: SigninPanel = {
  link: undefined,
  code: undefined,
  fallback: false,
  error: undefined,
};

/** A job is over when it ended ok or failed. Only a running job is still busy. */
export function jobEnded(job: Job): boolean {
  return job.state === "ok" || job.state === "failed";
}

/**
 * A job's state per id only moves forward. A POST answer with the same id cannot put an
 * ended job back into running; a new id or a forward move replaces the current job.
 */
export function mergeJob(current: Job | undefined, next: Job): Job {
  if (
    current !== undefined &&
    current.id === next.id &&
    jobEnded(current) &&
    next.state === "running"
  ) {
    return current;
  }
  return next;
}

/**
 * Merge the daemon's jobs over the local ones: the local copy wins, except when the daemon
 * has the same job id, already ended, while the local copy still says running.
 */
export function mergeDaemonJobs(
  daemon: Record<string, Job>,
  local: Record<string, Job>,
): Record<string, Job> {
  const out: Record<string, Job> = { ...daemon };
  for (const [key, job] of Object.entries(local)) {
    const fromDaemon = daemon[key];
    out[key] =
      fromDaemon !== undefined &&
      fromDaemon.id === job.id &&
      jobEnded(fromDaemon) &&
      job.state === "running"
        ? fromDaemon
        : job;
  }
  return out;
}

/** The last non-empty output line of a failed job, trimmed, or its exit code. */
export function signinError(job: Job): string | undefined {
  if (job.state !== "failed") return undefined;
  for (let i = job.lines.length - 1; i >= 0; i--) {
    const line = job.lines[i]?.trim();
    if (line) return line;
  }
  return `exited ${job.exitCode}`;
}

/**
 * While the sign-in runs, the link and the code. When it ends failed, the real error and the
 * command to run by hand. A job that ended ok never offers the command. The status engine
 * says "signed in", not the exit code.
 */
export function signinPanel(job: Job | null, signedIn: boolean): SigninPanel {
  if (job?.action !== "signin" || signedIn) return NONE;
  if (job.state === "running") {
    return { link: loginLink(job.url), code: job.code, fallback: false, error: undefined };
  }
  return {
    link: undefined,
    code: undefined,
    fallback: job.state === "failed",
    error: signinError(job),
  };
}

export interface JobStream {
  (job: Job): void;
  /** A job this page started: what the page should show for that id. */
  started(job: Job): Job;
}

/**
 * Handles each `job` event of the one event stream, GET /api/events (D-024, MET-293). A job
 * ends once, when it leaves "running"; then the card is checked again. Jobs replayed on
 * connect are shown, not announced. The latest job per id is kept, so a running frame after
 * an ended job never undoes the end.
 */
export function jobStream(on: {
  show: (job: Job) => void;
  ended: (job: Job) => void;
  recheck: () => void;
}): JobStream {
  const seen = new Map<string, Job>();
  const announced = new Set<string>();
  const announce = (job: Job) => {
    if (announced.has(job.id)) return;
    announced.add(job.id);
    on.ended(job);
    on.recheck();
  };
  const onJob = ((job: Job) => {
    const before = seen.get(job.id);
    // A running frame after the end is a late copy of the job: ignore it.
    if (before !== undefined && jobEnded(before) && job.state === "running") return;
    seen.set(job.id, job);
    on.show(job);
    if (before?.state === "running" && jobEnded(job)) announce(job);
  }) as JobStream;
  onJob.started = (job) => {
    const before = seen.get(job.id);
    if (before !== undefined && jobEnded(before)) {
      // The end frame raced ahead of the POST answer: announce it once and show it.
      announce(before);
      return before;
    }
    seen.set(job.id, job);
    return job;
  };
  return onJob;
}

/** True when the text reached the clipboard. */
export async function copyText(
  clipboard: Pick<Clipboard, "writeText"> | undefined,
  text: string,
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
