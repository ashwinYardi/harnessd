import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoordinatorItem, CoordinatorThread } from "@harnessd/shared";
import { writeJsonAtomic } from "../control/files.ts";
import { listNotes, readNote, stripFrontmatter } from "../memory/vault.ts";
import { HttpError } from "../server/router.ts";

const MAX_NAME_LENGTH = 80;
const MAX_BRIEF_LENGTH = 6_000;

function nameLength(name: string): number {
  return [...name].length;
}

export function threadName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "" || nameLength(name) > MAX_NAME_LENGTH) {
    throw new HttpError(400, "invalid_body", "The request body is invalid.", {
      name: "Enter a name of 1 to 80 characters.",
    });
  }
  return name;
}

export function newThread(
  name: string,
  at: string,
  nameSource: "default" | "owner" = "owner",
): CoordinatorThread {
  return {
    id: randomUUID(),
    name,
    createdAt: at,
    lastActivityAt: at,
    archivedAt: null,
    nameSource,
  };
}

/** The longest auto title and summary (MET-1068): one row line each. */
const TITLE_MAX = 52;
const SUMMARY_MAX = 120;

/** Plain text of a message's first prose line: no code fences, marks or link targets. */
function firstProse(text: string): string | undefined {
  const lines = text.replace(/```[\s\S]*?(```|$)/g, "\n").split("\n");
  for (const raw of lines) {
    const line = raw
      .replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line !== "") return line;
  }
  return undefined;
}

/** The first sentence of a line: up to a full stop, question or exclamation mark and a space. */
function firstSentence(line: string): string {
  const match = /^(.+?[.!?])(\s|$)/.exec(line);
  return match?.[1] ?? line;
}

/** Cuts at the last word that fits, and marks the cut with an ellipsis. */
function cutAtWord(text: string, max: number): string {
  if ([...text].length <= max) return text;
  const head = [...text].slice(0, max - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.-]+$/, "")}…`;
}

/** A thread title from the owner's first message (MET-1068), or undefined for no prose. */
export function threadTitle(text: string): string | undefined {
  const line = firstProse(text);
  if (line === undefined) return undefined;
  const sentence = firstSentence(line).replace(/[.!?]+$/, "");
  return sentence === "" ? undefined : cutAtWord(sentence, TITLE_MAX);
}

/** A thread row's summary from a reply (MET-1068): its first sentence, one line. */
export function threadSummary(text: string): string | undefined {
  const line = firstProse(text);
  return line === undefined ? undefined : cutAtWord(firstSentence(line), SUMMARY_MAX);
}

/** True while the name is still the one the daemon gave: "Thread N" with no owner choice. */
function defaultNamed(row: CoordinatorThread): boolean {
  if (row.nameSource !== undefined) return row.nameSource === "default";
  return /^Thread \d+$/.test(row.name);
}

/**
 * The row after one stored item (MET-1068): every item moves the activity time, a reply sets
 * the summary, and the first finished turn of a default-named topic takes a title from the
 * owner's first message. Main and an owner name never change.
 */
export function threadAfterItem(
  row: CoordinatorThread,
  item: CoordinatorItem,
  firstOwnerText: () => string | undefined,
  main: boolean,
): CoordinatorThread {
  let next: CoordinatorThread = { ...row, lastActivityAt: item.at };
  if (item.type === "assistant") {
    const summary = threadSummary(item.text);
    if (summary !== undefined) next = { ...next, summary };
  }
  if (!main && item.type === "turn" && item.state !== "started" && defaultNamed(row)) {
    const owner = firstOwnerText();
    const title = owner === undefined ? undefined : threadTitle(owner);
    if (title !== undefined) next = { ...next, name: title, nameSource: "auto" };
  }
  return next;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isThread(value: unknown): value is CoordinatorThread {
  if (value === null || typeof value !== "object") return false;
  const thread = value as Partial<CoordinatorThread>;
  return (
    typeof thread.id === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(thread.id) &&
    typeof thread.name === "string" &&
    thread.name === thread.name.trim() &&
    thread.name !== "" &&
    nameLength(thread.name) <= MAX_NAME_LENGTH &&
    isDate(thread.createdAt) &&
    isDate(thread.lastActivityAt) &&
    (thread.archivedAt === null || isDate(thread.archivedAt))
  );
}

export function openThreadIndex(dir: string, log: (line: string) => void) {
  const path = join(dir, "threads.json");
  return {
    async load(): Promise<CoordinatorThread[]> {
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(path, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (!Array.isArray(raw)) {
        log("coordinator chat: ignored malformed thread index");
        return [];
      }
      const threads = new Map<string, CoordinatorThread>();
      for (const [index, row] of raw.entries()) {
        if (!isThread(row) || threads.has(row.id)) {
          log(`coordinator chat: skipped malformed thread index entry ${index + 1}`);
          continue;
        }
        threads.set(row.id, row);
      }
      return [...threads.values()];
    },
    save(threads: readonly CoordinatorThread[]): Promise<void> {
      return writeJsonAtomic(path, threads);
    },
  };
}

async function recentDecisions(repoDir: string): Promise<string[]> {
  const dir = join(repoDir, "docs", "decisions");
  const files = await readdir(dir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const newest = files
    .filter((file) => file.isFile() && /^D-\d+-.*\.md$/.test(file.name))
    .map((file) => file.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .slice(0, 10);
  return Promise.all(
    newest.map(async (file) => {
      const text = await readFile(join(dir, file), "utf8");
      const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? file.slice(0, -3);
      const id = file.match(/^D-\d+/)?.[0];
      return heading.startsWith(id ?? "") ? heading : `${id} ${heading}`;
    }),
  );
}

async function preferenceNotes(vaultDir: string | undefined): Promise<string[]> {
  if (vaultDir === undefined) return [];
  const paths = (await listNotes(join(vaultDir, "preferences"))).map(
    (path) => `preferences/${path}`,
  );
  return Promise.all(
    paths.map(async (path) => {
      const note = await readNote(vaultDir, path);
      return `${path}\n${stripFrontmatter(note.content).trim()}`;
    }),
  );
}

export async function buildThreadBrief(options: {
  repoDir: string;
  vaultDir?: string;
  questions: readonly string[];
  parents: readonly string[];
}): Promise<string> {
  const [decisions, preferences] = await Promise.all([
    recentDecisions(options.repoDir),
    preferenceNotes(options.vaultDir),
  ]);
  const heading = "## Thread brief";
  const sections = [
    ["### Unanswered questions", options.questions],
    ["### Parents in flight and in Needs input", options.parents],
    ["### Recent decisions", decisions],
    ["### Owner preferences", preferences],
  ] as const;
  const bodies = sections.map(([, lines]) => (lines.length === 0 ? "None" : lines.join("\n")));
  let remaining =
    MAX_BRIEF_LENGTH -
    heading.length -
    sections.reduce((total, [title]) => total + title.length + 4, 0);
  const sizes = bodies.map((body, index) => ({ length: body.length, index }));
  const limits = bodies.map(() => 0);
  // Short sections use only what they need. Divide the rest among the longer sections.
  sizes
    .sort((a, b) => a.length - b.length)
    .forEach(({ length, index }, order) => {
      const limit = Math.min(length, Math.floor(remaining / (sizes.length - order)));
      limits[index] = limit;
      remaining -= limit;
    });
  return (
    heading +
    sections
      .map(([title], index) => `\n\n${title}\n\n${bodies[index]?.slice(0, limits[index])}`)
      .join("")
  );
}
