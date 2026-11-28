// What a repo's own package.json files provide: scripts, declared tools and installed bins.
// The plan check uses it to reject a Verify command whose tool the repo does not have
// (MET-270, D-049).
import { globSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";

/** One package.json in the repo, with the commands its node_modules/.bin holds. */
export interface RepoPackage {
  /** The `name` field, or the directory when the file has none. */
  name: string;
  /** Absolute path of the package directory. */
  dir: string;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  /** True when the package has a node_modules directory. */
  installed: boolean;
  /** Names in `node_modules/.bin`; empty when the package is not installed. */
  bins: string[];
}

/** The root package.json and every workspace package.json under the pnpm globs. */
export interface RepoTools {
  root: RepoPackage;
  packages: RepoPackage[];
}

/** The test runner a package's `test` script names, and the package it came from. */
export interface RepoRunner {
  /** The first word of the script, or `node --test`. */
  runner: string;
  /** The package whose `test` script named it. */
  package: string;
}

/** A Verify command segment that names a tool the repo does not provide (MET-270). */
export interface UnknownRunner {
  /** The executable, or the npm script, the command names. */
  bin: string;
  /** The runner the repo's own `test` script uses, when it has one. */
  runner?: RepoRunner;
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A JSON object from a file, or an empty object when the file is missing or unusable. */
async function readObject(path: string): Promise<Obj> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isObj(value) ? value : {};
  } catch {
    return {};
  }
}

/** The string-valued entries of a package.json map such as `scripts`. */
function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObj(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The installed bins and whether the package's node_modules exists at all. */
async function readInstall(dir: string): Promise<{ installed: boolean; bins: string[] }> {
  const installed = await isDir(join(dir, "node_modules"));
  if (!installed) return { installed: false, bins: [] };
  try {
    return { installed: true, bins: await readdir(join(dir, "node_modules", ".bin")) };
  } catch {
    return { installed: true, bins: [] };
  }
}

/** One package.json, read from its directory. */
async function readPackage(dir: string, fallbackName: string): Promise<RepoPackage> {
  const raw = await readObject(join(dir, "package.json"));
  const name =
    typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : fallbackName;
  const { installed, bins } = await readInstall(dir);
  return {
    name,
    dir,
    scripts: stringMap(raw.scripts),
    dependencies: stringMap(raw.dependencies),
    devDependencies: stringMap(raw.devDependencies),
    installed,
    bins,
  };
}

/** A quoted or plain YAML scalar, without a trailing comment. */
function yamlScalar(raw: string): string {
  const value = raw.replace(/\s+#.*$/, "").trim();
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** Splits an inline YAML list on commas that are outside quotes (MET-270). */
function splitInlineList(text: string): string[] {
  const values: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (const ch of text) {
    if (quote !== undefined) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      values.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  values.push(current);
  return values.map((value) => yamlScalar(value)).filter((value) => value !== "");
}

/**
 * The `packages` list of a pnpm-workspace.yaml, block or inline. A file without the key
 * or a repo without the file yields no patterns, so the caller falls back to packages/*.
 */
export function parseWorkspacePackages(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    const key = /^packages:\s*(.*)$/.exec(line);
    if (key !== null) {
      inPackages = true;
      const rest = key[1]?.trim() ?? "";
      if (rest.startsWith("[") && rest.endsWith("]")) {
        patterns.push(...splitInlineList(rest.slice(1, -1)));
      }
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s*-\s*(.+?)\s*$/.exec(line);
    if (item?.[1] !== undefined) {
      const value = yamlScalar(item[1]);
      if (value !== "") patterns.push(value);
      continue;
    }
    // A new top-level key ends the list.
    if (/^\S/.test(line)) inPackages = false;
  }
  return patterns;
}

async function readWorkspacePackages(root: string): Promise<string[]> {
  try {
    return parseWorkspacePackages(await readFile(join(root, "pnpm-workspace.yaml"), "utf8"));
  } catch {
    return [];
  }
}

/** The `workspaces` list of a package.json: an array or `{ packages }`. */
function packageWorkspaces(value: unknown): string[] {
  const list = Array.isArray(value) ? value : isObj(value) ? value.packages : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

/** The workspace globs: pnpm-workspace.yaml, else package.json workspaces, else packages/*. */
async function workspacePatterns(root: string): Promise<string[]> {
  const yaml = await readWorkspacePackages(root);
  if (yaml.length > 0) return yaml;
  const workspaces = packageWorkspaces((await readObject(join(root, "package.json"))).workspaces);
  return workspaces.length > 0 ? workspaces : ["packages/*"];
}

/** A glob match that is a package directory: no hidden or node_modules segment, has package.json. */
async function isWorkspaceDir(root: string, rel: string): Promise<boolean> {
  const segments = rel.split("/");
  if (segments.some((segment) => segment.startsWith(".") || segment === "node_modules")) {
    return false;
  }
  return isFile(join(root, ...segments, "package.json"));
}

/** node's glob, with an invalid pattern treated as no match. */
function expandGlob(root: string, pattern: string): string[] {
  try {
    return globSync(pattern, { cwd: root });
  } catch {
    return [];
  }
}

function normaliseRel(match: string): string {
  return match.split("\\").join("/").replace(/\/+$/, "");
}

/** The workspace package directories, expanded with node's glob and its exclusions. */
async function workspaceDirs(root: string): Promise<string[]> {
  const patterns = await workspacePatterns(root);
  const included = patterns.filter((pattern) => !pattern.startsWith("!"));
  const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((p) => p.slice(1));
  const dirs = new Set<string>();
  for (const pattern of included) {
    for (const match of expandGlob(root, pattern)) {
      const rel = normaliseRel(match);
      if (await isWorkspaceDir(root, rel)) dirs.add(rel);
    }
  }
  for (const pattern of excluded) {
    for (const match of expandGlob(root, pattern)) dirs.delete(normaliseRel(match));
  }
  return [...dirs].sort();
}

/**
 * Reads the repo's root package.json and every workspace package.json: the names, scripts,
 * declared dependencies and the names in node_modules/.bin. A missing repo or file yields
 * an empty value, so a plan run in a bare checkout still checks.
 */
export async function loadRepoTools(root: string): Promise<RepoTools> {
  const rootPackage = await readPackage(root, basename(root));
  const packages: RepoPackage[] = [];
  for (const rel of await workspaceDirs(root)) {
    packages.push(await readPackage(join(root, ...rel.split("/")), rel));
  }
  return { root: rootPackage, packages };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The workspace package with this `name`, when the repo has one. */
export function findRepoPackage(tools: RepoTools, name: string): RepoPackage | undefined {
  return tools.packages.find((pkg) => pkg.name === name);
}

/** One shell token: a word, or an operator that separates commands. */
interface ShellToken {
  kind: "word" | "separator";
  value: string;
  start: number;
  end: number;
}

/**
 * Splits a command line into words and separators. Single quotes, double quotes and
 * backslashes group a word, and an operator inside quotes is a plain character (MET-270).
 */
function shellTokens(text: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let word = "";
  let start = -1;
  let end = -1;
  let quote: "'" | '"' | undefined;

  const flush = (): void => {
    if (start < 0) return;
    tokens.push({ kind: "word", value: word, start, end });
    word = "";
    start = -1;
    end = -1;
  };
  const separator = (value: string, at: number): void => {
    flush();
    tokens.push({ kind: "separator", value, start: at, end: at + value.length });
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
      end = i + 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\") {
        const next = text[i + 1];
        // POSIX double quotes: only these characters are escaped (MET-270).
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          i += 1;
          word += next;
        } else if (next === "\n") {
          i += 1;
        } else {
          word += ch;
        }
      } else word += ch;
      end = i + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (start < 0) start = i;
      quote = ch;
      end = i + 1;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "\n") {
        // A backslash-newline is a line continuation: drop it before a word starts,
        // and treat the indentation after it as whitespace (MET-270).
        i += 1;
        let indented = false;
        while (i + 1 < text.length && (text[i + 1] === " " || text[i + 1] === "\t")) {
          i += 1;
          indented = true;
        }
        if (indented) flush();
        continue;
      }
      if (start < 0) start = i;
      if (next !== undefined) {
        i += 1;
        word += next;
      }
      end = i + 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      continue;
    }
    // An unquoted # at the start of a word starts a comment that runs to the newline.
    if (ch === "#" && start < 0) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
      const next = text[i + 1];
      if (ch === "&" && next !== "&") {
        separator("&", i);
        continue;
      }
      if ((ch === "&" || ch === "|") && next === ch) {
        separator(`${ch}${ch}`, i);
        i += 1;
        continue;
      }
      separator(ch, i);
      continue;
    }
    if (start < 0) start = i;
    word += ch;
    end = i + 1;
  }
  flush();
  return tokens;
}

/** One command in a `verify[].run`: its text as written, and its words. */
export interface ShellSegment {
  /** The segment's text as written, without its separator. */
  text: string;
  /** Its words, with quotes and escapes resolved. */
  words: string[];
}

/**
 * Splits a `verify[].run` into commands on `&&`, `||`, `;`, `|` and newlines. A separator
 * inside quotes stays part of the word, so `node --test 'a && b.test.ts'` is one command
 * (MET-270).
 */
export function shellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let words: ShellToken[] = [];
  const push = (): void => {
    if (words.length === 0) return;
    const first = words[0];
    const last = words[words.length - 1];
    if (first !== undefined && last !== undefined) {
      segments.push({
        text: command.slice(first.start, last.end),
        words: words.map((token) => token.value),
      });
    }
    words = [];
  };
  for (const token of shellTokens(command)) {
    if (token.kind === "separator") push();
    else words.push(token);
  }
  push();
  return segments;
}

/** True when the map has this key as its own string entry (MET-270). */
function hasEntry(map: Record<string, string>, key: string): boolean {
  return Object.hasOwn(map, key) && typeof map[key] === "string";
}

/** The first word of a package's `test` script, or `node --test` for a node test run. */
function packageRunner(pkg: RepoPackage): string | undefined {
  const script = pkg.scripts.test?.trim() ?? "";
  if (script === "") return undefined;
  const words = shellSegments(script)[0]?.words ?? [];
  const first = words[0];
  if (first === undefined) return undefined;
  if (first === "node" && words.includes("--test")) return "node --test";
  return first;
}

/** The runner the target package's `test` script names, else the root's (D-049). */
export function testRunner(tools: RepoTools, packageName?: string): RepoRunner | undefined {
  const target = packageName === undefined ? tools.root : findRepoPackage(tools, packageName);
  const own = target === undefined ? undefined : packageRunner(target);
  if (own !== undefined && target !== undefined) return { runner: own, package: target.name };
  const rootRunner = packageRunner(tools.root);
  return rootRunner === undefined ? undefined : { runner: rootRunner, package: tools.root.name };
}

/**
 * True when the package provides the executable: `node` always, a name in its
 * node_modules/.bin, or a declared dependency when node_modules is not installed.
 */
export function providesBin(pkg: RepoPackage, bin: string): boolean {
  if (bin === "node") return true;
  if (pkg.bins.includes(bin)) return true;
  if (!pkg.installed) return hasEntry(pkg.dependencies, bin) || hasEntry(pkg.devDependencies, bin);
  return false;
}

/** The first non-flag word after `npx`, skipping flags such as `--yes` (MET-270). */
function npxBin(words: readonly string[]): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === undefined) continue;
    if (word.startsWith("-")) {
      // -p and --package take a value, so the next word is not the executable.
      if ((word === "-p" || word === "--package") && words[i + 1] !== undefined) i += 1;
      continue;
    }
    return word;
  }
  return undefined;
}

/** The unknown tools in one command segment, from its shell words. */
function unknownInWords(tools: RepoTools, words: readonly string[]): UnknownRunner | undefined {
  const [first, second] = words;
  if (first === "pnpm") {
    if (second === "exec") return checkBin(tools, words[2]);
    if (second === "--filter" || second === "-F") {
      return words[3] === "exec" ? checkBin(tools, words[4], words[2]) : undefined;
    }
    const filter = second?.startsWith("--filter=") ? second.slice("--filter=".length) : undefined;
    if (filter !== undefined)
      return words[2] === "exec" ? checkBin(tools, words[3], filter) : undefined;
    return undefined;
  }
  if (first === "npx") return checkBin(tools, npxBin(words.slice(1)));
  if (first === "npm" && second === "run") return checkScript(tools, words[2]);
  return undefined;
}

/**
 * The tool one Verify command segment names when the repo does not provide it, or undefined
 * when the segment names no checked form or the repo provides the tool. A checked form is
 * `pnpm exec <bin>`, `pnpm --filter <pkg> exec <bin>` (or `-F`), `npx [flags] <bin>` and
 * `npm run <script>`; every other form is left alone. For a whole run, use
 * {@link unknownRunners} (MET-270).
 */
export function unknownRunner(tools: RepoTools, command: string): UnknownRunner | undefined {
  const segment = shellSegments(command)[0];
  return segment === undefined ? undefined : unknownInWords(tools, segment.words);
}

/** A command segment that names a tool the repo does not provide, with its text. */
export interface UnknownVerifyCommand extends UnknownRunner {
  /** The segment as written, so the error can quote it. */
  command: string;
}

/** The unknown tools in a whole `verify[].run`, one per quoted-separator-aware segment. */
export function unknownRunners(tools: RepoTools, run: string): UnknownVerifyCommand[] {
  const errors: UnknownVerifyCommand[] = [];
  for (const segment of shellSegments(run)) {
    const unknown = unknownInWords(tools, segment.words);
    if (unknown !== undefined) errors.push({ command: segment.text, ...unknown });
  }
  return errors;
}

function checkBin(tools: RepoTools, bin?: string, filter?: string): UnknownRunner | undefined {
  if (bin === undefined) return undefined;
  const target = filter === undefined ? tools.root : findRepoPackage(tools, filter);
  if (providesBin(tools.root, bin)) return undefined;
  if (target !== undefined && providesBin(target, bin)) return undefined;
  const runner = testRunner(tools, filter);
  return runner === undefined ? { bin } : { bin, runner };
}

function checkScript(tools: RepoTools, script?: string): UnknownRunner | undefined {
  if (script === undefined) return undefined;
  if (hasEntry(tools.root.scripts, script)) return undefined;
  const runner = testRunner(tools);
  return runner === undefined ? { bin: script } : { bin: script, runner };
}
