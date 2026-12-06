// Slack #harnessd for one `harnessd run` (D-015, D-021, D-030): the notifier the loop
// uses and the daily summary. The webhook is looked up before each post, so one saved in
// Settings works with no restart. Without one nothing is posted, and `status` says so.
import type { MetricsView, SlackConfig } from "@harnessd/shared";
import type { HoldEvent } from "./limits.ts";
import { type NoticeIssue, type Notifier, withProject } from "./notifier.ts";
import { createSlackNotifier, SLACK_WEBHOOK_ENV, type SlackFetch } from "./slack.ts";
import { createDailySummary, createFileSummaryStore, type SummaryStore } from "./summary.ts";

export interface VisibilityOptions {
  /** The webhook url: the secret store's lookup (saved, reference, then the env var). */
  webhookUrl: () => Promise<string | undefined>;
  slack: SlackConfig;
  /**
   * The coordinator chat sink of this Project unit (D-091, D-095). It always gets each
   * notice; Slack is the extra sink, and only when a webhook is set. A getter is read on
   * each notice, so the unit can build the sink after the visibility.
   */
  chat?: Notifier | (() => Notifier | undefined);
  /** summary.json goes to `<project>/state/`, or `<repo>/.harnessd/state/` with no Project. */
  repoDir: string;
  /** The Project folder when a Project lists the repo (D-091). */
  projectDir?: string;
  /** Work running now, for the summary. */
  inProgress: () => NoticeIssue[];
  /** Records hold expirations before the summary reads the hold history. */
  releaseExpiredHolds?: () => Promise<void> | undefined;
  /** The loop metrics view, for one summary line (MET-288, MET-289). */
  metrics?: () => Promise<Pick<MetricsView, "loaded" | "totals">>;
  log: (line: string) => void;
  fetch?: SlackFetch;
  now?: () => Date;
  /** Default the file store in the repo. */
  store?: SummaryStore;
  /**
   * The Project name for notices and the summary head, or undefined with one Project
   * (D-021, MET-406).
   */
  project?: () => string | undefined;
}

export interface Visibility {
  /** One line for the start of `harnessd run`: where notices go, or the warning. */
  status(): Promise<string>;
  /** Give it to the loop. */
  notifier: Notifier;
  /** Records a harness hold's start or end for the daily summary (MET-82). Never throws. */
  hold(event: HoldEvent): Promise<void>;
  /** Sends the daily summary when one is due. Never throws. */
  checkSummary(collect?: (text: string) => void): Promise<void>;
  postSummary(text: string): void;
  /** Waits for queued Slack posts, at most `ms`. */
  flush(ms: number): Promise<void>;
}

export function createVisibility(options: VisibilityOptions): Visibility {
  const { slack, log } = options;
  /** The url when it can be used; else why not, for the start line. Never the value. */
  async function webhook(): Promise<{ url: string } | { why: string }> {
    let url: string | undefined;
    try {
      url = (await options.webhookUrl())?.trim();
    } catch (error) {
      return { why: `the webhook could not be read (${(error as Error).message})` };
    }
    if (!url) return { why: `no webhook is saved and ${SLACK_WEBHOOK_ENV} is not set` };
    if (!url.startsWith("https://")) return { why: "the webhook is not an https url" };
    return { url };
  }

  const poster = createSlackNotifier({
    webhookUrl: options.webhookUrl,
    log,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const summary = createDailySummary({
    store: options.store ?? createFileSummaryStore(options.repoDir, options.projectDir),
    now: options.now ?? (() => new Date()),
    timeZone: slack.time_zone,
    time: slack.summary_time,
    post: (text) => poster.post(text),
    inProgress: options.inProgress,
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.project ? { project: options.project } : {}),
    log,
  });
  const project = options.project;
  /** Slack is an extra sink: no webhook means the chat sink alone carries every notice. */
  async function slackReady(): Promise<boolean> {
    try {
      return (await options.webhookUrl())?.trim().startsWith("https://") === true;
    } catch {
      return false;
    }
  }
  const slackTarget = project ? withProject(poster, project) : poster;
  /** The unit may build its chat sink after this visibility; read it on each notice. */
  const chatSink = (): Notifier | undefined =>
    typeof options.chat === "function" ? options.chat() : options.chat;
  const fanout: Notifier = {
    async notify(notice) {
      const chat = chatSink();
      if (chat !== undefined) await chat.notify(notice);
      if (await slackReady()) await slackTarget.notify(notice);
    },
  };
  return {
    async status() {
      const w = await webhook();
      return "url" in w
        ? `slack: posting notices to ${slack.channel}, daily summary at ${slack.summary_time} ${slack.time_zone}`
        : `slack: ${w.why}, so harnessd posts no Slack notices or daily summary (docs/INSTALL.md)`;
    },
    // The summary records the notice as is; only the posted line gets the Project name.
    notifier: summary.wrap(fanout),
    hold: (event) => summary.hold(event),
    postSummary: (text) => poster.post(text),
    async checkSummary(collect) {
      try {
        // No webhook yet: the summary waits, and goes out once a webhook is saved.
        if (!("url" in (await webhook()))) return;
        await options.releaseExpiredHolds?.();
        await summary.check(collect);
      } catch (error) {
        log(`summary: check failed: ${(error as Error).message}`);
      }
    },
    async flush(ms) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref();
      });
      await Promise.race([poster.flush(), limit]);
      clearTimeout(timer);
    },
  };
}
