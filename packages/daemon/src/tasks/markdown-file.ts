// The markdown task file (D-088): one file per task in <repo>/.harnessd/tasks/<key>.md.
// A frontmatter block holds the fields, the body holds Why, Done when and Links, and a
// trailing "## Comments" section holds the comments. This module only parses and writes the
// text. It never touches the disk.
import type { Priority, Size } from "@harnessd/shared";
import { WORKFLOW_STATES } from "@harnessd/shared";

/** The states a task file can hold: the six workflow states and Canceled. */
export const TASK_STATES: readonly string[] = [...WORKFLOW_STATES, "Canceled"];

const KEY = /^T-\d+$/;
const COMMENTS_HEADING = /^## Comments[ \t]*$/m;
const COMMENT_HEADER = /^### (\d{4}-\d{2}-\d{2}T[\d:.]+Z) · (\S+)[ \t]*$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export type CommentAuthor = "harnessd" | "owner";

export interface TaskComment {
  /** ISO time. */
  at: string;
  author: string;
  body: string;
}

export interface TaskFile {
  key: string;
  title: string;
  state: string;
  /** Manual position: ascending, top first. */
  order: number;
  priority: Priority;
  size?: Size;
  area?: string;
  parent?: string;
  blocks: string[];
  labels: string[];
  /** ISO times written by harnessd. */
  created?: string;
  updated?: string;
  /** The markdown body without the Comments section. */
  body: string;
  comments: TaskComment[];
}

export class TaskFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskFileError";
  }
}

export const isTaskKey = (value: string): boolean => KEY.test(value);

/** The number of a `T-<n>` key. */
export const taskKeyNumber = (key: string): number => Number(key.slice(2));

/** True when a description would be read as a Comments section. */
export const hasCommentsHeading = (body: string): boolean => COMMENTS_HEADING.test(body);

// --- frontmatter values: JSON scalars and flow lists, which are valid YAML -----------------

function parseValue(raw: string, field: string): unknown {
  const text = raw.trim();
  if (text === "") return undefined;
  if (text.startsWith('"') || text.startsWith("[")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TaskFileError(`${field}: the value is not valid`);
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function parseFrontmatter(block: string): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const line of block.split(/\r?\n/)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const at = line.indexOf(":");
    if (at <= 0) throw new TaskFileError(`frontmatter line "${line.slice(0, 40)}" has no key`);
    const field = line.slice(0, at).trim();
    out.set(field, parseValue(line.slice(at + 1), field));
  }
  return out;
}

function str(m: Map<string, unknown>, field: string, required: true): string;
function str(m: Map<string, unknown>, field: string, required: false): string | undefined;
function str(m: Map<string, unknown>, field: string, required: boolean): string | undefined {
  const value = m.get(field);
  if (value === undefined) {
    if (required) throw new TaskFileError(`${field} is missing`);
    return undefined;
  }
  if (typeof value !== "string" || (required && value.trim() === "")) {
    throw new TaskFileError(`${field} must be a string`);
  }
  return value;
}

function list(m: Map<string, unknown>, field: string): string[] {
  const value = m.get(field);
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new TaskFileError(`${field} must be a list of strings`);
  }
  return value as string[];
}

function splitComments(rest: string): { body: string; comments: TaskComment[] } {
  const match = COMMENTS_HEADING.exec(rest);
  if (match === null) return { body: rest, comments: [] };
  const body = rest.slice(0, match.index);
  const comments: TaskComment[] = [];
  let current: { at: string; author: string; lines: string[] } | undefined;
  const flush = () => {
    if (current) {
      comments.push({
        at: current.at,
        author: current.author,
        body: current.lines.join("\n").replace(/^\n+|\n+$/g, ""),
      });
    }
  };
  for (const line of rest.slice(match.index + match[0].length).split(/\r?\n/)) {
    const header = COMMENT_HEADER.exec(line);
    if (header) {
      flush();
      current = { at: header[1] as string, author: header[2] as string, lines: [] };
    } else current?.lines.push(line);
  }
  flush();
  return { body, comments };
}

/** Reads a task file. Throws TaskFileError with a one-line reason when it is not valid. */
export function parseTaskFile(text: string): TaskFile {
  const normal = text.replace(/^﻿/, "");
  const match = FRONTMATTER.exec(normal);
  if (match === null) throw new TaskFileError("the file has no frontmatter");
  const m = parseFrontmatter(match[1] as string);

  const key = str(m, "key", true);
  if (!isTaskKey(key)) throw new TaskFileError(`key "${key}" is not T-<n>`);
  const title = str(m, "title", true);
  const state = str(m, "state", true);
  if (!TASK_STATES.includes(state)) throw new TaskFileError(`state "${state}" is not a state`);
  const order = m.get("order");
  if (typeof order !== "number" || !Number.isFinite(order)) {
    throw new TaskFileError("order must be a number");
  }
  const priority = m.get("priority") ?? 0;
  if (typeof priority !== "number" || ![0, 1, 2, 3, 4].includes(priority)) {
    throw new TaskFileError("priority must be 0 to 4");
  }
  const size = str(m, "size", false);
  if (size !== undefined && size !== "S" && size !== "M" && size !== "L") {
    throw new TaskFileError("size must be S, M or L");
  }
  const parent = str(m, "parent", false);
  if (parent !== undefined && !isTaskKey(parent)) {
    throw new TaskFileError(`parent "${parent}" is not T-<n>`);
  }
  const blocks = list(m, "blocks");
  for (const b of blocks) {
    if (!isTaskKey(b)) throw new TaskFileError(`blocks entry "${b}" is not T-<n>`);
  }

  const { body, comments } = splitComments(normal.slice(match[0].length));
  const file: TaskFile = {
    key,
    title,
    state,
    order,
    priority: priority as Priority,
    blocks,
    labels: list(m, "labels"),
    body: body.replace(/^\r?\n+/, "").replace(/\s+$/, ""),
    comments,
  };
  if (size !== undefined) file.size = size;
  const area = str(m, "area", false);
  if (area !== undefined && area !== "") file.area = area;
  if (parent !== undefined && parent !== "") file.parent = parent;
  const created = str(m, "created", false);
  if (created !== undefined) file.created = created;
  const updated = str(m, "updated", false);
  if (updated !== undefined) file.updated = updated;
  return file;
}

/** Writes a task file. The result parses back to the same task. */
export function serializeTaskFile(file: TaskFile): string {
  const lines = [
    "---",
    `key: ${file.key}`,
    `title: ${JSON.stringify(file.title)}`,
    `state: ${JSON.stringify(file.state)}`,
    `order: ${file.order}`,
    `priority: ${file.priority}`,
  ];
  if (file.size !== undefined) lines.push(`size: ${file.size}`);
  if (file.area !== undefined) lines.push(`area: ${JSON.stringify(file.area)}`);
  if (file.parent !== undefined) lines.push(`parent: ${file.parent}`);
  lines.push(`blocks: ${JSON.stringify(file.blocks)}`);
  if (file.labels.length > 0) lines.push(`labels: ${JSON.stringify(file.labels)}`);
  if (file.created !== undefined) lines.push(`created: ${file.created}`);
  if (file.updated !== undefined) lines.push(`updated: ${file.updated}`);
  lines.push("---", "");
  let out = `${lines.join("\n")}\n${file.body.trim()}\n`;
  if (file.comments.length > 0) {
    out += "\n## Comments\n";
    for (const c of file.comments) {
      out += `\n### ${c.at} · ${c.author}\n\n${c.body.trim()}\n`;
    }
  }
  return out;
}
