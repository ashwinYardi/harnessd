// Edits one `key = "value"` line of a `[table]` in config.toml text, keeping every other
// line and comment (MET-28, MET-33). The caller checks the result with the validator.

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
