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

/** A TOML integer literal: decimal with underscores, or 0x, 0o and 0b, with an optional sign. */
const INT = "[+-]?(?:0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*)";
const BUDGET_KEYS = ["S", "M"] as const;
type BudgetChange = { S?: number; M?: number };

/**
 * Sets `S` and `M` of `[limits] token_budget` and changes nothing else (MET-395, D-089).
 * Only the value of each requested size key is replaced, in the form the file already uses:
 * a `[limits.token_budget]` table, an inline table (one line or several, comments kept) or
 * dotted keys under `[limits]`. A missing key is added in the same form. The result must
 * parse to the old file plus exactly this change, else the file holds the budget in a form
 * this editor does not rewrite and the owner edits it by hand.
 */
export function applyTokenBudget(text: string, change: BudgetChange): string {
  let before: TomlTable;
  try {
    before = parse(text);
  } catch (e) {
    throw new TeamEditError(`config.toml does not parse: ${(e as Error).message}`);
  }
  const limits = (before.limits ?? {}) as TomlTable;
  const old = (limits.token_budget ?? {}) as Record<string, unknown>;
  const given = BUDGET_KEYS.filter((k) => change[k] !== undefined);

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
    for (const k of given) {
      const re = new RegExp(`^(\\s*${k}\\s*=\\s*)${INT}(?=\\s*(#|$))`);
      const at = lines.slice(sub + 1, end).findIndex((l) => re.test(l));
      if (at !== -1) {
        lines[sub + 1 + at] = (lines[sub + 1 + at] ?? "").replace(re, `$1${change[k]}`);
      } else lines.splice(sub + 1, 0, `${k} = ${change[k]}`);
    }
  } else if (top !== -1) {
    const end = tableEnd(top);
    const inTable = (re: RegExp) =>
      lines.slice(top + 1, end).flatMap((l, i) => (re.test(l) ? [top + 1 + i] : []));
    const inline = inTable(/^\s*token_budget\s*=/)[0];
    const dotted = inTable(/^\s*token_budget\s*\.\s*[SM]\s*=/);
    if (inline !== undefined) {
      let last = inline;
      let depth = 0;
      for (let i = inline; i < end; i++) {
        const l = lines[i] ?? "";
        depth += bracketDepth(i === inline ? l.slice(l.indexOf("=") + 1) : l);
        last = i;
        if (depth <= 0) break;
      }
      const span = lines.slice(inline, last + 1).join("\n");
      lines.splice(inline, last - inline + 1, ...editInline(span, change).split("\n"));
    } else if (dotted.length > 0) {
      let after = Math.max(...dotted);
      for (const k of given) {
        const re = new RegExp(`^(\\s*token_budget\\s*\\.\\s*${k}\\s*=\\s*)${INT}(?=\\s*(#|$))`);
        const at = dotted.find((i) => re.test(lines[i] ?? ""));
        if (at !== undefined) lines[at] = (lines[at] ?? "").replace(re, `$1${change[k]}`);
        else lines.splice(++after, 0, `token_budget.${k} = ${change[k]}`);
      }
    } else {
      const items = given.map((k) => `${k} = ${change[k]}`).join(", ");
      lines.splice(top + 1, 0, `token_budget = { ${items} }`);
    }
  } else {
    // A root `limits = { ... }` or `limits.x = ...` is a form this editor does not extend.
    if (lines.some((l) => /^\s*limits\s*[.=]/.test(l))) {
      throw new TeamEditError(
        "limits is written as inline or dotted keys. Write it as [limits], or edit it by hand.",
      );
    }
    const lead = lines.length > 0 && (lines.at(-1) ?? "").trim() !== "" ? [""] : [];
    const items = given.map((k) => `${k} = ${change[k]}`).join(", ");
    lines.push(...lead, "[limits]", `token_budget = { ${items} }`);
  }
  const result = lines.length === 0 ? "" : `${lines.join("\n")}\n`;

  const expected = structuredClone(before) as TomlTable;
  const expectedLimits = (expected.limits ?? {}) as TomlTable;
  const next: Record<string, unknown> = { ...old };
  for (const k of given) next[k] = change[k];
  expectedLimits.token_budget = next as TomlTable;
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

/**
 * Edits the inline table of one `token_budget = { ... }` span: each requested size key's
 * number is replaced where it stands, and a missing key goes right after the opening brace.
 * Comments, blank lines and every other character stay.
 */
function editInline(span: string, change: BudgetChange): string {
  const open = span.indexOf("{", span.indexOf("="));
  if (open === -1) return span;
  const found = new Map<string, { start: number; end: number }>();
  let depth = 0;
  let quote: string | null = null;
  let expectKey = false;
  let empty = false;
  for (let i = open; i < span.length; i++) {
    const ch = span[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") i = span.indexOf("\n", i) === -1 ? span.length : span.indexOf("\n", i);
    else if (ch === "{" || ch === "[") {
      depth++;
      if (depth === 1) expectKey = true;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) break;
    } else if (depth === 1 && ch === ",") expectKey = true;
    else if (depth === 1 && expectKey && /[A-Za-z0-9_-]/.test(ch)) {
      const key = /^[A-Za-z0-9_-]+/.exec(span.slice(i))?.[0] ?? "";
      i += key.length - 1;
      expectKey = false;
      const value = new RegExp(`^\\s*=\\s*(${INT})(?![0-9A-Za-z_.])`).exec(span.slice(i + 1));
      if (value) {
        const start = i + 1 + value[0].length - (value[1]?.length ?? 0);
        found.set(key, { start, end: start + (value[1]?.length ?? 0) });
      }
    }
  }
  // An empty table has nothing after its brace but blanks and comments.
  empty = /^(\s|#[^\n]*(\n|$))*}/.test(span.slice(open + 1));
  let out = span;
  const edits = [...found.entries()]
    .filter(
      ([k]) =>
        (BUDGET_KEYS as readonly string[]).includes(k) && change[k as "S" | "M"] !== undefined,
    )
    .sort((a, b) => b[1].start - a[1].start);
  for (const [k, at] of edits)
    out = out.slice(0, at.start) + change[k as "S" | "M"] + out.slice(at.end);
  const missing = BUDGET_KEYS.filter((k) => change[k] !== undefined && !found.has(k));
  if (missing.length > 0) {
    const items = missing.map((k) => `${k} = ${change[k]}`).join(", ");
    out = `${out.slice(0, open + 1)} ${items}${empty ? " " : ","}${out.slice(open + 1)}`;
  }
  return out;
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
