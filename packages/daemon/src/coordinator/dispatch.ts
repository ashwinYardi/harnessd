// What an agent gets when the loop dispatches a sub-issue: budget, agent and prompt.
// See docs/LOOP.md.
import type {
  AgentRole,
  LimitsConfig,
  LinkedIssue,
  MergedConfig,
  ResolvedAgentConfig,
  Size,
} from "@harnessd/shared";
import { type AgentMemory, memorySection } from "./prompt.ts";
import { extractSection, sectionChecklist, sectionList, withoutSections } from "./split.ts";
import type { OwnerFinding, QaCase, QaFeedback } from "./state.ts";

/**
 * Wall-clock budget of a run by size (D-014), from `limits.budget_minutes`.
 * A missing size counts as M. L has no budget: it must be split, never run.
 */
export function budgetMs(size: Size | undefined, limits: LimitsConfig): number | undefined {
  const s = size ?? "M";
  if (s === "L") return undefined;
  return limits.budget_minutes[s] * 60_000;
}

/** The agent that plays a role: the one named after it, else the first by name. */
export function agentForRole(config: MergedConfig, role: AgentRole): string | undefined {
  if (config.agents[role]?.role === role) return role;
  return Object.keys(config.agents)
    .sort()
    .find((name) => config.agents[name]?.role === role);
}

/** Turn caps in code for the roles that do not use the config key (D-045, D-047). */
export const QA_MAX_TURNS = { S: 40, M: 80 } as const;
export const REVIEWER_MAX_TURNS = { S: 30, M: 60 } as const;
export const COORDINATOR_MAX_TURNS = 50;

/**
 * Turn cap of a run by role and size (D-045, D-047). Builder part runs use
 * `limits.max_turns` for the part's size, and have no cap when the config sets none for
 * that size (D-070). QA uses its own cap for the parent's size.
 * The reviewer uses its own cap for the part's size. A missing or unknown size counts as M.
 * Grill and plan use one fixed cap.
 */
export function maxTurns(
  role: "qa" | "reviewer" | "coordinator",
  size: Size | undefined,
  limits: LimitsConfig,
): number;
export function maxTurns(
  role: AgentRole,
  size: Size | undefined,
  limits: LimitsConfig,
): number | undefined;
export function maxTurns(
  role: AgentRole,
  size: Size | undefined,
  limits: LimitsConfig,
): number | undefined {
  if (role === "qa") return size === "S" ? QA_MAX_TURNS.S : QA_MAX_TURNS.M;
  if (role === "reviewer") return size === "S" ? REVIEWER_MAX_TURNS.S : REVIEWER_MAX_TURNS.M;
  if (role === "coordinator") return COORDINATOR_MAX_TURNS;
  // L never runs; an unknown or L size counts as M, as for the budgets.
  return size === "S" ? limits.max_turns.S : limits.max_turns.M;
}

export interface PartPromptInput {
  agent: ResolvedAgentConfig;
  /** The sub-issue being worked. */
  issue: LinkedIssue;
  /** The worktree's branch. */
  branch: string;
  /** What QA asked to fix, when the part was sent back (docs/LOOP.md "QA"). */
  review?: QaFeedback;
  /** Owner line comments the builder must fix on this run (MET-473). */
  ownerFindings?: OwnerFinding[];
  /** The vaults, when the loop synced the harness files into the worktree (MET-55). */
  memory?: AgentMemory;
}

export function agentPromptHeader(
  agent: ResolvedAgentConfig,
  issue: LinkedIssue,
  body = issue.description.trim(),
): string[] {
  const parts = [`You are ${agent.name}, the harnessd ${agent.role} agent.`];
  parts.push("This issue is already grilled and split; ignore any instruction to run the grill.");
  if (agent.instructions.trim()) parts.push(`## Your instructions\n${agent.instructions.trim()}`);
  const parent = issue.parentKey ? `Parent: ${issue.parentKey}\n` : "";
  parts.push(
    `## Task ${issue.key}: ${issue.title}\nURL: ${issue.url}\n${parent}Size: ${issue.size ?? "M"}\n\n${body}`.trimEnd(),
  );
  return parts;
}

/** The brief sections of a part body, in the order MET-162 fixes. */
const BRIEF_SECTIONS = ["Goal", "Done when", "Files", "Steps", "Verify", "Out of scope"] as const;

/**
 * The brief of a part body: the sections MET-162 fixes, in order. Undefined for a body
 * from before the change, which has no Goal section.
 */
export function partBrief(description: string): string | undefined {
  if (extractSection(description, "Goal") === "") return undefined;
  const blocks: string[] = [];
  for (const name of BRIEF_SECTIONS) {
    const text = extractSection(description, name);
    if (text !== "") blocks.push(`**${name}**\n${text}`);
  }
  return blocks.join("\n\n");
}

/** The part's own Done-when items, one line each; empty for a body with none (D-066). */
export function briefDoneWhen(description: string): string[] {
  return sectionChecklist(extractSection(description, "Done when")).map((item) =>
    item.replace(/\s+/g, " ").trim(),
  );
}

/** The Done-when items, numbered in brief order, as the Evidence entries number them. */
function numberedItems(items: readonly string[]): string {
  return items.map((item, i) => `${i + 1}. ${item}`).join("\n");
}

/** The resume prompt's Evidence line and the numbered list; empty with no items (D-066). */
function evidenceStep(items: readonly string[]): string[] {
  if (items.length === 0) return [];
  return [
    "- End your last message with the whole `## Evidence` section, one numbered entry per Done-when item, in this order:",
    numberedItems(items),
  ];
}

/** What the last message's Evidence section must hold; empty with no items (D-066). */
function evidenceRule(items: readonly string[]): string {
  if (items.length === 0) return "";
  return (
    "Your last message becomes the PR body. End it with an `## Evidence` section: " +
    "one numbered entry per Done-when item, in this order, as `<n>. <item>: <proof>`. " +
    "The proof is a command and its result, a screenshot path for a UI item, or a short note. " +
    "harnessd checks the section before review, and a PR that misses an item goes back to you once (D-066).\n" +
    numberedItems(items)
  );
}

/** The shared docs rule every builder prompt carries (MET-303). */
export const DOCS_RULE =
  "A PR that changes the UI runs `pnpm screenshots` and commits the new images. " +
  "A PR that changes user-facing behaviour updates the README and docs.";

/** The self-review step before the report (D-067, D-095). */
export const SELF_REVIEW_STEP =
  "Before you report, check your own diff against the D-067 block rules: correctness, security, scope, and any Done-when item you miss or cannot prove. Fix what you find.";

/** The `## Self-review` report section the ship step reads next to `## Evidence` (D-095). */
export const SELF_REVIEW_REPORT =
  "End the report with a `## Self-review` section next to `## Evidence`. The section lists each rule with what you checked or fixed.";

function shipSteps(
  branch: string,
  what: string,
  review?: QaFeedback,
  doneWhen: readonly string[] = [],
): string {
  const ship = review?.prUrl
    ? `harnessd pushes your work to the open PR (${review.prUrl}) and updates it; do not open another.`
    : "harnessd pushes the branch and opens the PR after your run.";
  return [
    "## When you are done",
    `You are in a git worktree on branch \`${branch}\`. Edit and test only in this worktree.`,
    `1. Make sure ${what} and the repo's checks pass. Run focused tests, not the full suite unless the change is global, and read file ranges rather than whole large files.`,
    "2. Do not run `git commit`, `git push` or `gh pr create`. harnessd ships the work after your run.",
    ship,
    DOCS_RULE,
    "If you edit a file outside the brief's Files list, add one line per file to your last message: `Scope: <file>: <why>`. " +
      "harnessd flags an edit with no reason for the reviewer (MET-289).",
    `- ${SELF_REVIEW_STEP}`,
    `- ${SELF_REVIEW_REPORT}`,
    "End with a last message: a summary of the change, and one line on how you checked it. " +
      "Do not merge. Do not touch protected paths (auth, payments, secrets, release config, merge-gate config).",
    evidenceRule(doneWhen),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** A numbered fix list: `1. C1 (<item>)`, then its repro, expected and actual (D-054). */
function caseList(cases: readonly QaCase[]): string {
  return cases
    .map((entry, i) =>
      [
        `${i + 1}. ${entry.id} (${entry.item})`,
        `   repro: ${entry.repro}`,
        `   expected: ${entry.expected}`,
        `   actual: ${entry.actual}`,
      ].join("\n"),
    )
    .join("\n\n");
}

/** A finding's lines with the coordinator's hint under it (MET-243). */
function reviewLines(review: QaFeedback): string {
  const hints = new Map((review.hints ?? []).map((hint) => [hint.id, hint.hint]));
  return review.failing
    .map((line) => {
      const id = /^(R\d+) \(/.exec(line)?.[1];
      const hint = id === undefined ? undefined : hints.get(id);
      return hint === undefined ? line : `${line}\n   hint: ${hint}`;
    })
    .join("\n");
}

/** The send-back cases, else today's failing list (D-046, D-054). */
function reviewBlock(review: QaFeedback): string {
  if (review.cases !== undefined && review.cases.length > 0) {
    return (
      `${caseList(review.cases)}\n\n` +
      "Fix only these cases, add one test per case, then run the part's Verify commands."
    );
  }
  if (review.source === "evidence") return review.failing.map((f) => `- ${f}`).join("\n");
  if (review.source === "review") {
    return (
      `${reviewLines(review)}\n\n` +
      "Fix only these findings, run focused tests and the part's Verify commands, and do not commit."
    );
  }
  return review.failing.map((f) => `- ${f}`).join("\n");
}

/** The prompt's owner findings block: one `O<n> (path:line) body` line each (MET-473). */
function ownerBlock(findings: readonly OwnerFinding[]): string {
  return (
    "## Owner findings\n" +
    "The owner left these line comments on your PR. Fix each one on this branch.\n" +
    findings
      .map((finding) => `${finding.id} (${finding.path}:${finding.line}) ${finding.body}`)
      .join("\n")
  );
}

/** The prompt of a backend or frontend run. */
export function buildPartPrompt({
  agent,
  issue,
  branch,
  review,
  ownerFindings,
  memory,
}: PartPromptInput): string {
  // MET-162: a part body with the fixed brief starts with that brief. The rules, decisions,
  // memory and other text follow. A body from before the change keeps the whole body.
  const brief = partBrief(issue.description);
  const body =
    brief === undefined
      ? issue.description.trim()
      : withoutSections(issue.description, BRIEF_SECTIONS);
  const parts = brief === undefined ? [] : [brief];
  parts.push(...agentPromptHeader(agent, issue, body));
  if (review) {
    const where = [
      review.prUrl ? `PR: ${review.prUrl}` : "",
      review.reviewUrl ? `Review: ${review.reviewUrl}` : "",
    ].filter(Boolean);
    const hasCases = review.cases !== undefined && review.cases.length > 0;
    const fromReview = review.source === "review";
    const fromOwner = review.source === "owner";
    const fromEvidence = review.source === "evidence";
    const intro = fromEvidence
      ? "harnessd checked your PR body before review. It has no evidence for these Done-when items:"
      : hasCases
        ? "QA checked your PR and sent it back. Fix only these cases on this branch."
        : fromReview
          ? "The reviewer checked your PR and sent it back. Fix only these findings on this branch."
          : fromOwner
            ? "The owner left these line comments on your PR. Fix each one on this branch."
            : "QA checked your PR and sent it back. Fix every item below on this branch.";
    const title = fromEvidence
      ? "Evidence missing"
      : fromReview
        ? "Review requested changes"
        : fromOwner
          ? "Owner send-back"
          : "QA requested changes";
    parts.push(`## ${title}\n${intro}\n${where.join("\n")}\n\n${reviewBlock(review)}`);
    if (!fromEvidence && review.evidence !== undefined && review.evidence.length > 0) {
      parts.push(
        "## Evidence missing\nharnessd checked your PR body before review. It has no evidence for these Done-when items:\n" +
          review.evidence.map((f) => `- ${f}`).join("\n"),
      );
    }
  }
  if (ownerFindings !== undefined && ownerFindings.length > 0 && review?.source !== "owner") {
    parts.push(ownerBlock(ownerFindings));
  }
  parts.push(
    "Start your final report with `no changes: <reason>` only when the brief says to change nothing under a stated condition and that condition holds. For this outcome, give the reason and omit the Evidence section.",
  );
  if (memory) parts.push(memorySection(memory));
  parts.push(
    shipSteps(
      branch,
      'every "Done when" item in your brief is met, with tests,',
      review,
      briefDoneWhen(issue.description),
    ),
  );
  return `${parts.join("\n\n")}\n`;
}

export interface ResumePromptInput {
  issue: LinkedIssue;
  /** What QA asked to fix; a send-back always has one. */
  review: QaFeedback;
  /** Owner line comments the builder must fix on this run (MET-473). */
  ownerFindings?: OwnerFinding[];
}

/**
 * The prompt of a resumed send-back (MET-156): the session already holds the brief, the
 * decisions and the code, so only the failures and the failing test output go in.
 */
export function buildResumePrompt({ issue, review, ownerFindings }: ResumePromptInput): string {
  const where = [
    `Part ${issue.key}: ${issue.title}`,
    review.prUrl ? `PR: ${review.prUrl}` : "",
    review.reviewUrl ? `Review: ${review.reviewUrl}` : "",
  ].filter(Boolean);
  if (review.source === "evidence") return evidenceResumePrompt(issue, review, where);
  const fromReview = review.source === "review";
  const fromOwner = review.source === "owner";
  const title = fromOwner ? "Owner send-back" : fromReview ? "Review send-back" : "QA send-back";
  const parts = [`## ${title}\n${where.join("\n")}`];
  const hasCases = review.cases !== undefined && review.cases.length > 0;
  if (hasCases) {
    parts.push(`Cases to fix:\n${caseList(review.cases ?? [])}`);
  } else if (fromReview) {
    parts.push(`Findings to fix:\n${reviewLines(review)}`);
  } else if (review.failing.length > 0) {
    parts.push(`Failing items:\n${review.failing.map((f) => `- ${f}`).join("\n")}`);
  }
  if (ownerFindings !== undefined && ownerFindings.length > 0 && !fromOwner) {
    parts.push(ownerBlock(ownerFindings));
  }
  if (review.evidence !== undefined && review.evidence.length > 0) {
    parts.push(
      `No evidence for these Done-when items:\n${review.evidence.map((f) => `- ${f}`).join("\n")}`,
    );
  }
  if (review.testTail !== undefined) {
    parts.push(`Last lines of the tests:\n\`\`\`text\n${review.testTail || "(no output)"}\n\`\`\``);
  }
  if (hasCases || fromReview) {
    // The resumed run carries no brief, so the part's Verify commands come from its body.
    const verify = sectionList(extractSection(issue.description, "Verify")).map((line) =>
      line.trim(),
    );
    if (verify.length > 0) {
      parts.push(
        `## Verify\nRun each command before you finish:\n${verify.map((v) => `- ${v}`).join("\n")}`,
      );
    }
    parts.push(
      [
        "## What to do",
        hasCases
          ? "- Fix only these cases, add one test per case, then run the part's Verify commands."
          : "- Fix only these findings, run focused tests and the part's Verify commands.",
        "- Run focused tests.",
        `- ${DOCS_RULE}`,
        `- ${SELF_REVIEW_STEP}`,
        `- ${SELF_REVIEW_REPORT}`,
        ...evidenceStep(briefDoneWhen(issue.description)),
        "- Do not commit, push or open a PR: harnessd ships the work after your run (D-039).",
      ].join("\n"),
    );
  } else {
    parts.push(
      [
        "## What to do",
        fromOwner ? "- Fix each owner finding." : "- Fix only these items.",
        "- Run focused tests.",
        `- ${DOCS_RULE}`,
        `- ${SELF_REVIEW_STEP}`,
        `- ${SELF_REVIEW_REPORT}`,
        ...evidenceStep(briefDoneWhen(issue.description)),
        "- Do not commit, push or open a PR: harnessd ships the work after your run (D-039).",
      ].join("\n"),
    );
  }
  return `${parts.join("\n\n")}\n`;
}

/** A resumed evidence send-back: the unproven items and the whole list to prove (D-066). */
function evidenceResumePrompt(issue: LinkedIssue, review: QaFeedback, where: string[]): string {
  const items = briefDoneWhen(issue.description);
  return `${[
    `## Evidence send-back\n${where.join("\n")}`,
    `No evidence for these Done-when items:\n${review.failing.map((f) => `- ${f}`).join("\n")}`,
    [
      "## What to do",
      "- Prove each item: run its check, or add the test or the fix it needs.",
      `- ${DOCS_RULE}`,
      `- ${SELF_REVIEW_STEP}`,
      `- ${SELF_REVIEW_REPORT}`,
      ...evidenceStep(items),
      "- Each entry is `<n>. <item>: <proof>`: a command and its result, a screenshot path for a UI item, or a short note.",
      "- Do not commit, push or open a PR: harnessd ships the work after your run (D-039).",
    ].join("\n"),
  ].join("\n\n")}\n`;
}
