// Edits the [roles.<name>] tables of a config.toml as text, so every comment, blank line and
// other table stays as the owner wrote it (D-086, D-101). The caller validates the result with
// the config validator before it is written.
import { isDeepStrictEqual } from "node:util";
import type { RoleKind, RoleName } from "@harnessd/shared";
import { parse } from "smol-toml";

/** One role as POST /api/roles sets it. An undefined optional key removes it from the table. */
export interface RoleEntry {
  kind: RoleKind;
  skills?: string[];
  instructions?: string;
  areas?: string[];
}

export interface RolesChange {
  /** Roles to write to the chosen layer. */
  set: Record<RoleName, RoleEntry>;
  /** Role tables to delete, with the comment lines just above them. */
  remove: readonly RoleName[];
}

/** The file holds roles in a form this editor does not rewrite (inline or dotted keys). */
export class RolesEditError extends Error {}

const HEADER = /^\s*\[\s*([^\]]+?)\s*\]\s*(#.*)?$/;
const KEY = /^\s*([A-Za-z0-9_-]+)\s*=/;
const COMMENT_OR_BLANK = /^\s*(#.*)?$/;
const KEYS = ["kind", "skills", "instructions", "areas"] as const;
const TRIPLE_DOUBLE = '"""';
const TRIPLE_SINGLE = "'''";

interface Block {
  name: string;
  start: number;
  header: number;
  end: number;
  keys: Map<string, { start: number; end: number }>;
}

/** A TOML basic string. JSON's escapes are valid TOML escapes. */
const tomlString = (value: string) => JSON.stringify(value);

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are escaped here on purpose.
const MULTILINE_ESCAPE = /[\\"\u0000-\u0008\u000b-\u001f\u007f]/g;

/** A TOML multi-line basic string; every quote and backslash is escaped. */
function tomlMultiline(value: string): string {
  const body = value.replace(MULTILINE_ESCAPE, (c) => {
    if (c === "\\") return "\\\\";
    if (c === '"') return '\\"';
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
  return `${TRIPLE_DOUBLE}\n${body}${TRIPLE_DOUBLE}`;
}

/** Bracket depth change of one line, ignoring strings and a trailing comment. */
function depthChange(line: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") break;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
  }
  return depth;
}

function valueText(key: string, value: string | readonly string[]): string {
  if (typeof value !== "string") return `[${value.map(tomlString).join(", ")}]`;
  return key === "instructions" ? tomlMultiline(value) : tomlString(value);
}

function unquote(name: string): string {
  const m = /^"(.*)"$/.exec(name) ?? /^'(.*)'$/.exec(name);
  return m ? (m[1] ?? "") : name;
}

/** Finds each [roles.<name>] table and its key lines, skipping multi-line string bodies. */
function scan(lines: readonly string[]): { blocks: Block[] } {
  const blocks: Block[] = [];
  let open: typeof TRIPLE_DOUBLE | typeof TRIPLE_SINGLE | null = null;
  let openKey: { start: number; end: number } | undefined;
  let arrayDepth = 0;
  let arrayKey: { start: number; end: number } | undefined;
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
    if (arrayDepth > 0) {
      if (arrayKey) arrayKey.end = i;
      arrayDepth += depthChange(line);
      continue;
    }
    const header = HEADER.exec(line.trimEnd());
    if (header && !line.trimStart().startsWith("[[")) {
      rootKeys = false;
      const path = header[1] ?? "";
      if (current) current.end = i;
      current = undefined;
      if (path === "roles") {
        throw new RolesEditError(
          "[roles] is written as one table. Write each role as [roles.<name>].",
        );
      }
      const m = /^roles\s*\.\s*(.+)$/.exec(path);
      if (m) {
        const segment = (m[1] ?? "").trim();
        const name = unquote(segment);
        if (segment === name && name.includes(".")) {
          throw new RolesEditError(`[${path}] has a sub-table. Edit it by hand.`);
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
      if (rootKeys && key[1] === "roles") {
        throw new RolesEditError(
          "roles is set with dotted or inline keys. Write each role as [roles.<name>].",
        );
      }
      if (rootKeys && /^\s*roles\s*\./.test(line)) {
        throw new RolesEditError(
          "roles is set with dotted keys. Write each role as [roles.<name>].",
        );
      }
      const span = { start: i, end: i };
      if (current) current.keys.set(key[1] ?? "", span);
      const rest = line.slice(line.indexOf("=") + 1);
      const depth = depthChange(rest);
      if (depth > 0 && !rest.includes(TRIPLE_DOUBLE) && !rest.includes(TRIPLE_SINGLE)) {
        arrayDepth = depth;
        arrayKey = span;
      }
      for (const q of [TRIPLE_DOUBLE, TRIPLE_SINGLE] as const) {
        const at = rest.indexOf(q);
        if (at !== -1 && rest.indexOf(q, at + 3) === -1) {
          open = q;
          openKey = span;
        }
      }
    } else if (rootKeys && /^\s*roles\s*\./.test(line)) {
      throw new RolesEditError("roles is set with dotted keys. Write each role as [roles.<name>].");
    }
  }
  for (const b of blocks) {
    let end = b.end;
    const lastKey = Math.max(b.header, ...[...b.keys.values()].map((k) => k.end));
    while (end > lastKey + 1 && COMMENT_OR_BLANK.test(lines[end - 1] ?? "")) end--;
    b.end = end;
  }
  return { blocks };
}

function keyLine(key: string, value: string | readonly string[], old: string | undefined): string {
  const indent = old ? (/^\s*/.exec(old)?.[0] ?? "") : "";
  const comment = old && key !== "instructions" ? (/\s+#[^"']*$/.exec(old)?.[0] ?? "") : "";
  return `${indent}${key} = ${valueText(key, value)}${comment}`;
}

const tableHeader = (name: string) =>
  `[roles.${/^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name)}]`;

function tableText(name: string, entry: RoleEntry): string[] {
  const out = [tableHeader(name), `kind = ${tomlString(entry.kind)}`];
  if (entry.skills !== undefined) out.push(`skills = ${valueText("skills", entry.skills)}`);
  if (entry.instructions !== undefined && entry.instructions.trim() !== "") {
    out.push(`instructions = ${valueText("instructions", entry.instructions)}`);
  }
  if (entry.areas !== undefined && entry.areas.length > 0) {
    out.push(`areas = ${valueText("areas", entry.areas)}`);
  }
  return out;
}

/** The optional keys an entry writes, or undefined when it removes the key. */
function desiredValue(key: string, entry: RoleEntry): string | readonly string[] | undefined {
  if (key === "skills") return entry.skills;
  if (key === "areas") {
    return entry.areas !== undefined && entry.areas.length > 0 ? entry.areas : undefined;
  }
  if (key === "instructions") {
    return entry.instructions !== undefined && entry.instructions.trim() !== ""
      ? entry.instructions
      : undefined;
  }
  return entry.kind;
}

export function applyRoles(text: string, change: RolesChange): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const { blocks } = scan(lines);
  const byName = new Map(blocks.map((b) => [b.name, b]));
  const edits: Array<{ at: number; remove: number; insert: string[]; last?: boolean }> = [];
  for (const [name, entry] of Object.entries(change.set)) {
    const block = byName.get(name);
    if (!block) continue;
    const missing: string[] = [];
    const edit = (key: string, value: string | readonly string[] | undefined) => {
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
    edit("kind", entry.kind);
    for (const key of KEYS) if (key !== "kind") edit(key, desiredValue(key, entry));
    if (missing.length > 0) {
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
    for (const [name, entry] of added) insert.push(...tableText(name, entry), "");
    if (last) {
      edits.push({ at: last.end, remove: 0, insert: ["", ...insert.slice(0, -1)], last: true });
    } else {
      const lead = lines.length > 0 && (lines.at(-1) ?? "").trim() !== "" ? [""] : [];
      edits.push({ at: lines.length, remove: 0, insert: [...lead, ...insert.slice(0, -1)] });
    }
  }

  edits.sort((a, b) => b.at - a.at || b.remove - a.remove || (a.last ? 0 : 1) - (b.last ? 0 : 1));
  for (const e of edits) lines.splice(e.at, e.remove, ...e.insert);
  const out = lines.join("\n").replace(/\n+$/, "");
  const next = out === "" ? "" : `${out}\n`;
  assertOnlyRolesChanged(text, next, change);
  return next;
}

/** Refuses an edit that would change anything outside the requested role tables (D-086). */
function assertOnlyRolesChanged(text: string, next: string, change: RolesChange): void {
  let before: Record<string, unknown>;
  let after: Record<string, unknown>;
  try {
    before = JSON.parse(JSON.stringify(parse(text))) as Record<string, unknown>;
    after = JSON.parse(JSON.stringify(parse(next))) as Record<string, unknown>;
  } catch {
    return;
  }
  const roles = { ...((before.roles ?? {}) as Record<string, unknown>) };
  for (const [name, entry] of Object.entries(change.set)) {
    const out: Record<string, unknown> = { kind: entry.kind };
    if (entry.skills !== undefined) out.skills = entry.skills;
    if (entry.instructions !== undefined && entry.instructions.trim() !== "") {
      out.instructions = entry.instructions;
    }
    if (entry.areas !== undefined && entry.areas.length > 0) out.areas = entry.areas;
    roles[name] = out;
  }
  for (const name of change.remove) delete roles[name];
  if (Object.keys(roles).length === 0) delete before.roles;
  else before.roles = roles;
  if (!isDeepStrictEqual(before, after)) {
    throw new RolesEditError(
      "roles are written in a form this editor does not rewrite. Edit config.toml by hand.",
    );
  }
}
