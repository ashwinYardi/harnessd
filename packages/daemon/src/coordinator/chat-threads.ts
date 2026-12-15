import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoordinatorThread } from "@harnessd/shared";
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

const DEFAULT_NAME = /^Thread \d+$/;
const MAX_TITLE_LENGTH = 48;

/** True for the placeholder name a thread gets when the owner gives none ("Thread 3"). */
export function isDefaultThreadName(name: string): boolean {
  return DEFAULT_NAME.test(name);
}

/**
 * MET-1068 owner point 5: a short title from the first owner message. It takes the first
 * line with text, drops markdown marks and end punctuation, and cuts at a word near 48
 * characters. It returns undefined when the message has no words.
 */
export function threadTitleFrom(text: string): string | undefined {
  const line = text
    .split("\n")
    .map((part) =>
      part
        .replace(/^[\s#>*\-+`]+/, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .find((part) => part !== "");
  if (line === undefined) return undefined;
  let title = line.replace(/[\s.,;:!?`*]+$/, "");
  if (nameLength(title) > MAX_TITLE_LENGTH) {
    const cut = [...title].slice(0, MAX_TITLE_LENGTH).join("");
    const space = cut.lastIndexOf(" ");
    title = `${(space > MAX_TITLE_LENGTH / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?]+$/, "")}…`;
  }
  if (title === "" || title === "…") return undefined;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

export function newThread(name: string, at: string): CoordinatorThread {
  return { id: randomUUID(), name, createdAt: at, lastActivityAt: at, archivedAt: null };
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
