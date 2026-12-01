// Edits the [agents.<name>] tables of a workspace config.toml as text, so every comment,
// blank line and other table stays as the owner wrote it (MET-28). The caller validates the
// result with parseConfigFile before it is written.
import type { AgentRole, HarnessId } from "@harnessd/shared";

/** One agent as the Team page sets it. An empty model writes `model = ""`, the harness
 *  default; a missing model removes the key. For effort, skills and instructions (MET-343)
 *  a missing key is kept, and an empty value removes it. */
export interface TeamEntry {
  role: AgentRole;
  harness: HarnessId;
  model?: string;
  character?: string;
  effort?: string;
  skills?: string[];
  instructions?: string;
}

export interface TeamChange {
  /** Agents to write. Keys not named here (avatar, fallbacks) are kept. */
  set: Record<string, TeamEntry>;
  /** Agent tables to delete, with the comment lines just above them. */
  remove: readonly string[];
}

/** The file holds agents in a form this editor does not rewrite (inline or dotted keys). */
export class TeamEditError extends Error {}

const HEADER = /^\s*\[\s*([^\]]+?)\s*\]\s*(#.*)?$/;
const KEY = /^\s*([A-Za-z0-9_-]+)\s*=/;
const COMMENT_OR_BLANK = /^\s*(#.*)?$/;
/** Keys a change always sets: a missing one is removed. */
const EDITED_KEYS = ["role", "harness", "model"] as const;
/** Keys a change sets only when it names them: a missing one is kept, an empty one removed. */
const KEPT_KEYS = ["character", "effort", "skills", "instructions"] as const;
const TRIPLE_DOUBLE = '"""';
const TRIPLE_SINGLE = "'''";

interface Block {
  name: string;
  /** Index of the first leading comment line, or of the header when there is none. */
  start: number;
  header: number;
  /** One past the last line of the table (before the next table's leading comments). */
  end: number;
  /** Each top-level key's first and last line: a multi-line string spans several. */
  keys: Map<string, { start: number; end: number }>;
}

/** A TOML basic string. JSON's escapes are valid TOML escapes. */
const tomlString = (value: string) => JSON.stringify(value);

/** The characters a multi-line basic string escapes: backslash, quote, and control
 *  characters other than tab and newline. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are escaped here on purpose.
const MULTILINE_ESCAPE = /[\\"\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * A TOML multi-line basic string (MET-343). Every quote and backslash is escaped, so the
 * text can never close the string early; newlines and tabs stay as they are.
 */
function tomlMultiline(value: string): string {
  const body = value.replace(MULTILINE_ESCAPE, (c) => {
    if (c === "\\") return "\\\\";
    if (c === '"') return '\\"';
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
  return `${TRIPLE_DOUBLE}\n${body}${TRIPLE_DOUBLE}`;
}

type KeyValue = string | readonly string[];

/** The TOML text of one edited key's value, possibly several lines. */
function valueText(key: string, value: KeyValue): string {
  if (typeof value !== "string") return `[${value.map(tomlString).join(", ")}]`;
  return key === "instructions" ? tomlMultiline(value) : tomlString(value);
}

/** An empty kept key is removed, not written. */
const isEmpty = (value: KeyValue) => value.length === 0;

function unquote(name: string): string {
  const m = /^"(.*)"$/.exec(name) ?? /^'(.*)'$/.exec(name);
  return m ? (m[1] ?? "") : name;
}

/** Finds each [agents.<name>] table and its key lines, skipping multi-line string bodies. */
function scan(lines: readonly string[], allowParent = false): { blocks: Block[] } {
  const blocks: Block[] = [];
  let open: typeof TRIPLE_DOUBLE | typeof TRIPLE_SINGLE | null = null;
  /** The key whose multi-line string is open, so its span ends where the string closes. */
  let openKey: { start: number; end: number } | undefined;
  let current: Block | undefined;
  let rootKeys = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (open) {
      if (openKey) openKey.end = i;
      if (line.includes(open)) {
        open = null;
        openKey = undefined;
      }
      continue;
    }
    const header = HEADER.exec(line.trimEnd());
    if (header && !line.trimStart().startsWith("[[")) {
      rootKeys = false;
      const path = header[1] ?? "";
      if (current) current.end = i;
      current = undefined;
      if (path === "agents" && !allowParent) {
        throw new TeamEditError(
          "[agents] is written as one table. Write each agent as [agents.<name>].",
        );
      }
      const m = /^agents\s*\.\s*(.+)$/.exec(path);
      if (m) {
        const segment = (m[1] ?? "").trim();
        const name = unquote(segment);
        if (segment === name && name.includes(".")) {
          throw new TeamEditError(`[${path}] has a sub-table. Edit it by hand.`);
        }
        let start = i;
        while (start > 0 && /^\s*#/.test(lines[start - 1] ?? "")) start--;
        current = { name, start, header: i, end: lines.length, keys: new Map() };
        blocks.push(current);
      }
      continue;
    }
    const key = KEY.exec(line);
    if (key) {
      if (rootKeys && key[1] === "agents") {
        throw new TeamEditError(
          "agents is set with dotted or inline keys. Write each agent as [agents.<name>].",
        );
      }
      if (rootKeys && /^\s*agents\s*\./.test(line)) {
        throw new TeamEditError(
          "agents is set with dotted keys. Write each agent as [agents.<name>].",
        );
      }
      const span = { start: i, end: i };
      if (current) current.keys.set(key[1] ?? "", span);
      const rest = line.slice(line.indexOf("=") + 1);
      for (const q of [TRIPLE_DOUBLE, TRIPLE_SINGLE] as const) {
        const at = rest.indexOf(q);
        if (at !== -1 && rest.indexOf(q, at + 3) === -1) {
          open = q;
          openKey = span;
        }
      }
    } else if (rootKeys && /^\s*agents\s*\./.test(line)) {
      throw new TeamEditError(
        "agents is set with dotted keys. Write each agent as [agents.<name>].",
      );
    }
  }
  // A table ends before the comment lines that lead the next table.
  for (const b of blocks) {
    let end = b.end;
    const lastKey = Math.max(b.header, ...[...b.keys.values()].map((k) => k.end));
    while (end > lastKey + 1 && COMMENT_OR_BLANK.test(lines[end - 1] ?? "")) end--;
    b.end = end;
  }
  return { blocks };
}

function keyLine(key: string, value: KeyValue, old: string | undefined): string {
  const indent = old ? (/^\s*/.exec(old)?.[0] ?? "") : "";
  // A multi-line value has no room for a trailing comment on its first line.
  const comment = old && key !== "instructions" ? (/\s+#[^"']*$/.exec(old)?.[0] ?? "") : "";
  return `${indent}${key} = ${valueText(key, value)}${comment}`;
}

const tableHeader = (name: string) =>
  `[agents.${/^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name)}]`;

export function insertCharacters(text: string, picks: ReadonlyMap<string, string>): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split("\n");
  const pending = new Map(picks);
  const { blocks } = scan(lines, true);
  for (const block of blocks.reverse()) {
    const id = pending.get(block.name);
    if (id === undefined) continue;
    if (!block.keys.has("character")) {
      const line = lines[block.header] ?? "";
      const ending = line.endsWith("\r") ? "\r" : "";
      lines.splice(block.header + 1, 0, `character = ${tomlString(id)}${ending}`);
    }
    pending.delete(block.name);
  }
  let updated = lines.join("\n");
  for (const [name, id] of pending) {
    if (updated !== "") updated += updated.endsWith(newline) ? newline : newline.repeat(2);
    updated += [tableHeader(name), `character = ${tomlString(id)}`, ""].join(newline);
  }
  return updated;
}

function tableText(name: string, entry: TeamEntry): string[] {
  const out = [tableHeader(name)];
  out.push(`role = ${tomlString(entry.role)}`, `harness = ${tomlString(entry.harness)}`);
  // The model key is written whenever the row sets it, empty included: `model = ""` is
  // the harness default and clears any model a lower layer set (review R2).
  if (entry.model !== undefined) out.push(`model = ${tomlString(entry.model)}`);
  for (const key of KEPT_KEYS) {
    const value = entry[key];
    if (value !== undefined && !isEmpty(value)) out.push(`${key} = ${valueText(key, value)}`);
  }
  return out;
}

export function applyTeam(text: string, change: TeamChange): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const { blocks } = scan(lines);
  const byName = new Map(blocks.map((b) => [b.name, b]));

  // Line edits, applied from the bottom up so indexes stay valid.
  // `last` marks the new tables: at the same line as a new key, they go after it.
  const edits: Array<{ at: number; remove: number; insert: string[]; last?: boolean }> = [];
  for (const [name, entry] of Object.entries(change.set)) {
    const block = byName.get(name);
    if (!block) continue;
    const missing: string[] = [];
    const edit = (key: string, value: KeyValue | undefined) => {
      const span = block.keys.get(key);
      if (span !== undefined) {
        const remove = span.end - span.start + 1;
        edits.push(
          value !== undefined
            ? { at: span.start, remove, insert: [keyLine(key, value, lines[span.start])] }
            : { at: span.start, remove, insert: [] },
        );
      } else if (value !== undefined) {
        missing.push(`${key} = ${valueText(key, value)}`);
      }
    };
    // An empty model is written as an empty string, not removed: `model = ""` is the
    // harness default and must survive the merge (review R2).
    for (const key of EDITED_KEYS) edit(key, entry[key]);
    for (const key of KEPT_KEYS) {
      const value = entry[key];
      if (value === undefined || (key === "character" && block.keys.has(key))) continue;
      edit(key, isEmpty(value) ? undefined : value);
    }
    if (missing.length > 0) {
      // A new key goes right after the table's existing keys, past a multi-line value.
      const ends = [...block.keys.values()].map((k) => k.end);
      const after = ends.length > 0 ? Math.max(...ends) : block.header;
      edits.push({ at: after + 1, remove: 0, insert: missing });
    }
  }
  for (const name of change.remove) {
    const block = byName.get(name);
    if (!block) continue;
    let end = block.end;
    while (end < lines.length && /^\s*$/.test(lines[end] ?? "")) end++;
    edits.push({ at: block.start, remove: end - block.start, insert: [] });
  }

  const added = Object.entries(change.set).filter(([name]) => !byName.has(name));
  if (added.length > 0) {
    const kept = blocks.filter((b) => !change.remove.includes(b.name));
    const last = kept.at(-1);
    const insert: string[] = [];
    for (const [name, entry] of added) {
      insert.push(...tableText(name, entry), "");
    }
    if (last) {
      edits.push({ at: last.end, remove: 0, insert: ["", ...insert.slice(0, -1)], last: true });
    } else {
      const lead = lines.length > 0 && (lines.at(-1) ?? "").trim() !== "" ? [""] : [];
      edits.push({ at: lines.length, remove: 0, insert: [...lead, ...insert.slice(0, -1)] });
    }
  }

  // Bottom up. At one line, the new tables splice first, so a key inserted there stays above.
  edits.sort((a, b) => b.at - a.at || b.remove - a.remove || (a.last ? 0 : 1) - (b.last ? 0 : 1));
  for (const e of edits) lines.splice(e.at, e.remove, ...e.insert);
  const out = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  return out === "" ? "" : `${out.replace(/\n+$/, "")}\n`;
}
