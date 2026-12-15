// The first prompt of a coordinator chat session (MET-309, D-074). Later messages send only
// the owner's text. See docs/COORDINATOR.md "Chat".
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LinearConfig, TaskSourceId } from "@harnessd/shared";
import { stripFrontmatter } from "../memory/vault.ts";

/** The skills whose full text the first prompt carries, as the grill's do (D-022). */
export const CHAT_SKILLS = [
  "grill-with-docs",
  "grilling",
  "domain-modeling",
  "to-tickets",
  "to-spec",
] as const;

/** The owner's decisions of 2026-11-28 and 2026-12-01, carried word for word (D-074, D-076). */
export const OWNER_PERMISSION = [
  "Owner decision (2026-11-28): for this basic version, the coordinator chat has full permission over harnessd and the task source. It acts, then shows what it did. Changes to D-011 protected paths in a repo still go through the merge gate.",
  "",
  "Owner decision (2026-12-01, D-076): using a harness through harnessd matches using it directly. You have your harness's full toolset: read and edit files, run any shell command and git, search and fetch the web, start subagents, use skills and MCP tools. Never answer that you cannot do something your harness can do.",
  "",
  "Change the board and the loop with `harnessd ctl`. Prefer filing an issue for code work the team should build, review and QA; do small edits, research and docs yourself when the owner asks. Never push to main or merge a PR the owner has not asked you to merge. After an action, say what you did.",
].join("\n");

const HEADLESS_NOTES = [
  "You are the coordinator, running headless inside harnessd as a chat session in the owner's checkout of the repo.",
  "- Reply to the owner in plain prose.",
  "- Read and change the board and the loop with `harnessd ctl`.",
  "- Other coordinator threads may edit the same checkout at the same time. Never run a git write (commit, push, checkout, switch, stash) while another thread runs a turn; file an issue for code work instead.",
].join("\n");

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The first markdown heading of a document, or undefined. */
export function firstHeading(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

async function markdownFiles(dir: string): Promise<string[]> {
  try {
    const names = await readdir(dir);
    return names.filter((name) => name.endsWith(".md")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The path and first heading of each repo doc; bodies stay on disk for the session to read. */
export async function docsIndex(repoDir: string): Promise<string[]> {
  const lines: string[] = [];
  for (const name of await markdownFiles(join(repoDir, "docs"))) {
    const text = (await readIfPresent(join(repoDir, "docs", name))) ?? "";
    const heading = firstHeading(text);
    lines.push(`- docs/${name}${heading === undefined ? "" : ` — ${heading}`}`);
  }
  for (const name of await markdownFiles(join(repoDir, "docs", "decisions"))) {
    const text = (await readIfPresent(join(repoDir, "docs", "decisions", name))) ?? "";
    const heading = firstHeading(text);
    lines.push(`- docs/decisions/${name}${heading === undefined ? "" : ` — ${heading}`}`);
  }
  for (const name of ["GLOSSARY.md", "AGENTS.md"]) {
    if ((await readIfPresent(join(repoDir, name))) !== undefined) lines.push(`- ${name}`);
  }
  return lines;
}

/** The installed skill pack's text for the chat, frontmatter dropped. */
export async function chatSkills(skillsDir: string | undefined): Promise<string[]> {
  if (skillsDir === undefined) return [];
  const parts: string[] = [];
  for (const name of CHAT_SKILLS) {
    const text = await readIfPresent(join(skillsDir, name, "SKILL.md")).catch(() => undefined);
    const body = text === undefined ? "" : stripFrontmatter(text).trim();
    if (body !== "") parts.push(`### ${name}\n\n${body}`);
  }
  return parts;
}

export interface ChatPromptOptions {
  repoDir: string;
  /** `~/.harnessd/skills`, where the default skill pack is installed. */
  skillsDir?: string;
  /** A compaction or harness-switch summary to carry into a cold session. */
  summary?: string;
  /** The active task source (D-087); the base prompt names it. Default `linear`. */
  taskSource?: TaskSourceId;
  /** The merged `[linear]` table; the base prompt names the adopted structure (D-096). */
  linear?: LinearConfig;
  /** True when a Linear key resolves, so a Markdown Project still gets the proposal instructions. */
  linearConnected?: boolean;
  /** The Project this chat belongs to (MET-407); its shim sets HARNESSD_PROJECT. */
  project?: string;
}

/** The Linear proposal and adoption rules the chat follows (D-096, MET-460). */
export function linearAdoptionNote(linear: LinearConfig | undefined): string {
  const proposal = [
    "On connect, run `harnessd ctl linear survey` and propose how this Project will use the workspace: the team, the Linear project and milestone (omit either when there is none), the state mapping for backlog, ready, in_progress, in_review, done, needs_input and canceled, the area labels, and the pattern for new issues (title style, body sections, labels).",
    'Ask each unsure point with a question card, not only in prose: `harnessd ctl question --text "…" --options "Confirm,Change,Not now"`. The options are Confirm, Change and Not now, or the choices for that field, such as mapping it to an existing state or letting harnessd create it. Ask when there is more than one team, when no state fits In Review or Needs input, or when a project or milestone is unclear.',
    'Always end every proposal with a final confirmation card, even when nothing is unsure: `harnessd ctl question --text "Adopt this mapping?" --options "Confirm,Change,Not now"`. Never ask for confirmation only in prose: in setup an ordinary chat reply is refused, and the confirmation card\'s answer is what starts the adoption.',
    "After the owner says yes, call `harnessd ctl linear adopt --json <file|->` with the confirmed mapping: team, project and milestone (omit either when there is none), the state map, area labels, the confirmed title pattern and body template. Never edit config.toml by hand, and never create a Linear state until the owner picks that option.",
  ];
  if (linear?.adopted_at === undefined) return proposal.join("\n");
  const states = Object.entries(linear?.states ?? {})
    .map(([key, name]) => `${key}=${name}`)
    .join(", ");
  const adopted = [
    `This Project adopted the Linear workspace: team ${linear?.team_id ?? "(unset)"}, project ${linear?.project?.trim() || "none"}, milestone ${linear?.milestone?.trim() || "none"}, area labels ${linear?.area_labels?.join(", ") || "none"}.`,
    states === "" ? "" : `The adopted state mapping is ${states}.`,
    linear?.title_pattern === undefined || linear.title_pattern.trim() === ""
      ? "No title pattern was confirmed; match the workspace's existing titles."
      : `New issue titles follow: ${linear.title_pattern}`,
    linear?.body_template === undefined || linear.body_template.trim() === ""
      ? "No body template was confirmed; match the workspace's existing body sections."
      : `New issue bodies follow this template:\n\n${linear.body_template}`,
    "File new issues through the task source with the adopted team, project, milestone and area labels unless the owner overrides them. Do not edit the `[linear]` table by hand; a changed mapping goes through `harnessd ctl linear adopt` after the owner confirms it.",
  ].filter((line) => line !== "");
  return [...proposal, ...adopted].join("\n");
}

/** The base-prompt lines that name the task source the board and ctl work on (MET-392). */
export function taskSourceNote(source: TaskSourceId): string {
  if (source === "markdown") {
    return [
      "The task source is local markdown tasks (D-088). Each task is one file, `.harnessd/tasks/<key>.md`, with keys like `T-12`. No project tool is involved.",
      "A comment lands in the task file. Cancel a task with `ctl move <key> --state Canceled`; the file stays. Write tasks only through `harnessd ctl`, never by editing a task file by hand.",
    ].join("\n");
  }
  return "The task source is Linear. Issue keys look like `MET-12`.";
}

/** The full first prompt of a session (or of a cold restart). */
export async function buildChatPrompt(options: ChatPromptOptions): Promise<string> {
  const index = await docsIndex(options.repoDir);
  const skills = await chatSkills(options.skillsDir);
  const ctl = (await readIfPresent(join(options.repoDir, "docs", "CTL.md")))?.trim();
  const source = options.taskSource ?? "linear";

  const sections: string[] = [
    "# Coordinator chat",
    HEADLESS_NOTES,
    "## Permission",
    OWNER_PERMISSION,
    "When the owner shares a lasting preference, save it under preferences/ in the Project vault using the harnessd memory write_note tool with scope project.",
    "## Task source",
    taskSourceNote(source),
    ...(source === "linear" || options.linearConnected === true
      ? ["## Linear workspace", linearAdoptionNote(options.linear)]
      : []),
  ];
  if (options.summary !== undefined && options.summary.trim() !== "") {
    sections.push("## Summary of the earlier conversation", options.summary.trim());
  }
  sections.push(
    "## Repo docs",
    "Read a file with Read when you need its body. This is the index only:",
    index.length === 0 ? "- No docs found." : index.join("\n"),
  );
  if (skills.length > 0) {
    sections.push("## Skills", skills.join("\n\n"));
  } else {
    sections.push(
      "## Skills",
      "The installed skill pack has no chat skills. Rely on the repo docs and the decisions named there.",
    );
  }
  sections.push(
    "## harnessd ctl",
    "`harnessd` on this session's PATH is the running daemon's own CLI shim, so every `harnessd ctl` command reaches this daemon.",
    ...(options.project === undefined
      ? []
      : [
          `This chat belongs to the Project \`${options.project}\`. The shim sets HARNESSD_PROJECT=${options.project}, so every \`harnessd ctl\` command acts on this Project's board, team and loop. Add \`--project <name>\` only to act on another Project.`,
        ]),
    "When the owner overrides the review or QA scope of a ticket in chat, apply it as a label on the parent issue with `ctl edit <parent-key> --add-label <label>`: `review:yes` or `review:no`, and `qa:none`, `qa:verify` or `qa:repo`. Remove a label that disagrees with `--remove-label`. The label is the only record of the override; write it nowhere else (D-084).",
    "Before a workflow edit (`harnessd ctl workflow set <file|->` or `harnessd ctl workflow undo`) that removes review or QA, changes their `when` from always to scope, or changes the merge gate from human to auto, ask the owner first. Pass `--owner-confirmed` only after the owner agrees (D-101, D-103).",
    ctl ??
      "Run `harnessd ctl help`. Every command prints one JSON object; use `ctl show`, `ctl board` and `ctl team` to read, and `ctl create`, `ctl edit`, `ctl move`, `ctl cancel`, `ctl comment`, `ctl team set`, `ctl team remove`, `ctl pause` and `ctl resume` to act. Change the team only with `ctl team`, never by editing config.toml by hand. `ctl edit <key> --add-label <name>` and `--remove-label <name>` add and remove a label; both are safe to repeat.",
  );
  return `${sections.join("\n\n")}\n`;
}
