// Edits one `key = "value"` line of a `[table]` in config.toml text, keeping every other
// line and comment (MET-28, MET-33). The caller checks the result with the validator.

import { isDeepStrictEqual } from "node:util";
import { parse, type TomlTable } from "smol-toml";
import { TeamEditError } from "./team.ts";

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Sets `key` in `[table]` to a string, or removes it when `value` is null. A table left
 * with only blank or comment lines is removed. A missing table is added at the end.
 */
export function applyTableKey(
  text: string,
  table: string,
  key: string,
  value: string | null,
): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const name = table.split(".").map(escapeRe).join("\\s*\\.\\s*");
  const headerRe = new RegExp(`^\\s*\\[\\s*${name}\\s*\\]`);
  const keyRe = new RegExp(`^\\s*${escapeRe(key)}\\s*=`);
  const header = lines.findIndex((l) => headerRe.test(l));
  const line = value === null ? undefined : `${key} = ${JSON.stringify(value)}`;
  if (header === -1) {
    if (line === undefined) return text;
    const lead = lines.length > 0 && (lines.at(-1) ?? "").trim() !== "" ? [""] : [];
    lines.push(...lead, `[${table}]`, line);
  } else {
    let end = header + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end] ?? "")) end++;
    const at = lines.slice(header + 1, end).findIndex((l) => keyRe.test(l));
    if (line !== undefined) {
      if (at === -1) lines.splice(header + 1, 0, line);
      else lines[header + 1 + at] = line;
    } else if (at !== -1) {
      lines.splice(header + 1 + at, 1);
      end--;
      const body = lines.slice(header + 1, end);
      if (body.every((l) => /^\s*(#.*)?$/.test(l))) {
        let start = header;
        while (start > 0 && (lines[start - 1] ?? "").trim() === "") start--;
        lines.splice(start, end - start);
      }
    }
  }
  const out = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n+$/, "");
  return out === "" ? "" : `${out}\n`;
}

/**
 * Sets a top-level `key` (one before the first `[table]`) to a string, or removes it when
 * `value` is null. Other lines and comments stay. A new key goes after the last root key, or
 * at the top of the file when the root has none (MET-392, D-026).
 */
export function applyRootKey(text: string, key: string, value: string | null): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const rootEnd = firstTable === -1 ? lines.length : firstTable;
  const keyRe = new RegExp(`^\\s*${escapeRe(key)}\\s*=`);
  const at = lines.slice(0, rootEnd).findIndex((l) => keyRe.test(l));
  if (value === null) {
    if (at === -1) return text;
    lines.splice(at, 1);
  } else if (at !== -1) {
    lines[at] = `${key} = ${JSON.stringify(value)}`;
  } else {
    const line = `${key} = ${JSON.stringify(value)}`;
    let last = -1;
    lines.slice(0, rootEnd).forEach((l, i) => {
      if (/^\s*[A-Za-z0-9_.-]+\s*=/.test(l)) last = i;
    });
    if (last !== -1) lines.splice(last + 1, 0, line);
    else lines.splice(0, 0, line, ...(lines.length > 0 ? [""] : []));
  }
  const out = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n+$/, "");
  return out === "" ? "" : `${out}\n`;
}

const locks = new Map<string, Promise<unknown>>();

/**
 * Runs read-modify-write tasks on one file one at a time, across every caller in this
 * process (Settings → Harnesses and the secret store both edit the global config.toml).
 */
export function withFileLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const last = locks.get(path) ?? Promise.resolve();
  const next = last.then(task, task);
  const tail = next.catch(() => undefined);
  locks.set(path, tail);
  void tail.then(() => {
    if (locks.get(path) === tail) locks.delete(path);
  });
  return next;
}

const BUDGET_KEYS = ["S", "M"] as const;

/**
 * Sets `S` and `M` of `[limits] token_budget` and keeps every other line, comment and table
 * (MET-395, D-089). The value of the file's own key is rewritten as an inline table; a
 * `[limits.token_budget]` table gets its S and M lines edited. A key the other layer sets is
 * not copied. The result must parse to the old file plus exactly this change, else the file
 * holds the budget in a form this editor does not rewrite and the owner edits it by hand.
 */
export function applyTokenBudget(text: string, change: { S?: number; M?: number }): string {
  let before: TomlTable;
  try {
    before = parse(text);
  } catch (e) {
    throw new TeamEditError(`config.toml does not parse: ${(e as Error).message}`);
  }
  const limits = (before.limits ?? {}) as TomlTable;
  const old = (limits.token_budget ?? {}) as Record<string, unknown>;
  const next: Record<string, number> = {};
  for (const k of BUDGET_KEYS) {
    const value = change[k] ?? old[k];
    if (typeof value === "number") next[k] = value;
  }
  const inline = `{ ${BUDGET_KEYS.filter((k) => next[k] !== undefined)
    .map((k) => `${k} = ${next[k]}`)
    .join(", ")} }`;

  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const header = (name: string) =>
    lines.findIndex((l) => new RegExp(`^\\s*\\[\\s*${name}\\s*\\]\\s*(#.*)?$`).test(l));
  const tableEnd = (from: number) => {
    let end = from + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end] ?? "")) end++;
    return end;
  };
  const sub = header("limits\\s*\\.\\s*token_budget");
  const top = header("limits");
  if (sub !== -1) {
    const end = tableEnd(sub);
    for (const k of BUDGET_KEYS) {
      if (change[k] === undefined) continue;
      const re = new RegExp(`^(\\s*${k}\\s*=\\s*)[^#]*?(\\s*(#.*)?)$`);
      const at = lines.slice(sub + 1, end).findIndex((l) => re.test(l));
      if (at !== -1)
        lines[sub + 1 + at] = (lines[sub + 1 + at] ?? "").replace(re, `$1${change[k]}$2`);
      else lines.splice(sub + 1, 0, `${k} = ${change[k]}`);
    }
  } else if (top !== -1) {
    const end = tableEnd(top);
    const at = lines.slice(top + 1, end).findIndex((l) => /^\s*token_budget\s*=/.test(l));
    if (at === -1) lines.splice(top + 1, 0, `token_budget = ${inline}`);
    else {
      const first = top + 1 + at;
      let last = first;
      let depth = 0;
      for (let i = first; i < end; i++) {
        const l = lines[i] ?? "";
        depth += bracketDepth(i === first ? l.slice(l.indexOf("=") + 1) : l);
        last = i;
        if (depth <= 0) break;
      }
      const comment = last === first ? (/\s+#[^"']*$/.exec(lines[first] ?? "")?.[0] ?? "") : "";
      lines.splice(first, last - first + 1, `token_budget = ${inline}${comment}`);
    }
  } else {
    const lead = lines.length > 0 && (lines.at(-1) ?? "").trim() !== "" ? [""] : [];
    lines.push(...lead, "[limits]", `token_budget = ${inline}`);
  }
  const out = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n+$/, "");
  const result = out === "" ? "" : `${out}\n`;

  const expected = structuredClone(before) as TomlTable;
  const expectedLimits = (expected.limits ?? {}) as TomlTable;
  expectedLimits.token_budget = { ...(old as TomlTable), ...next } as TomlTable;
  expected.limits = expectedLimits;
  let after: TomlTable | undefined;
  try {
    after = parse(result);
  } catch {
    after = undefined;
  }
  // JSON round trip: the parser makes null-prototype tables, and key order does not matter.
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
  if (after === undefined || !isDeepStrictEqual(plain(after), plain(expected))) {
    throw new TeamEditError(
      "limits.token_budget is written in a form this editor does not rewrite. Edit it by hand.",
    );
  }
  return result;
}

/** Bracket depth change of one line, ignoring strings and a trailing comment. */
function bracketDepth(line: string): number {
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
