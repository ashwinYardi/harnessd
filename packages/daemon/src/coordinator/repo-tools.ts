// What a repo's own package.json files provide: scripts, declared tools and installed bins.
// The plan check uses it to reject a Verify command whose tool the repo does not have
// (MET-270, D-049).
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
        for (const entry of rest.slice(1, -1).split(",")) {
          const value = yamlScalar(entry);
          if (value !== "") patterns.push(value);
        }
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

/** The visible child directories of a repo-relative directory. */
async function childDirs(root: string, base: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, base), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .filter((entry) => entry.name !== "node_modules")
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function joinRel(base: string, name: string): string {
  return base === "" ? name : `${base}/${name}`;
}

function globRegex(segment: string): RegExp {
  const source = segment
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`);
}

/** Every repo-relative directory a workspace glob matches. */
async function matchDirs(root: string, pattern: string): Promise<string[]> {
  const segments = pattern
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter((segment) => segment !== "");
  return walkDirs(root, "", segments);
}

async function walkDirs(
  root: string,
  base: string,
  segments: readonly string[],
): Promise<string[]> {
  const [head, ...rest] = segments;
  if (head === undefined) return [base];
  if (head === "**") {
    const matches = [...(await walkDirs(root, base, rest))];
    for (const name of await childDirs(root, base)) {
      matches.push(...(await walkDirs(root, joinRel(base, name), segments)));
    }
    return matches;
  }
  if (head.includes("*") || head.includes("?")) {
    const matcher = globRegex(head);
    const matches: string[] = [];
    for (const name of await childDirs(root, base)) {
      if (matcher.test(name)) matches.push(...(await walkDirs(root, joinRel(base, name), rest)));
    }
    return matches;
  }
  const next = joinRel(base, head);
  if (!(await isDir(join(root, next)))) return [];
  return walkDirs(root, next, rest);
}

/** The workspace package directories: the pnpm globs, else packages/*. */
async function workspaceDirs(root: string): Promise<string[]> {
  const declared = await readWorkspacePackages(root);
  const patterns = declared.length === 0 ? ["packages/*"] : declared;
  const included = patterns.filter((pattern) => !pattern.startsWith("!"));
  const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((p) => p.slice(1));
  const dirs = new Set<string>();
  for (const pattern of included) {
    for (const dir of await matchDirs(root, pattern)) dirs.add(dir);
  }
  for (const pattern of excluded) {
    for (const dir of await matchDirs(root, pattern)) dirs.delete(dir);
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
    const dir = join(root, ...rel.split("/"));
    if (!(await isFile(join(dir, "package.json")))) continue;
    packages.push(await readPackage(dir, rel));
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

/** The first word of a package's `test` script, or `node --test` for a node test run. */
function packageRunner(pkg: RepoPackage): string | undefined {
  const script = pkg.scripts.test?.trim() ?? "";
  if (script === "") return undefined;
  const words = script.split(/\s+/);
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
  if (!pkg.installed) return bin in pkg.dependencies || bin in pkg.devDependencies;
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

/**
 * The tool a Verify command segment names when the repo does not provide it, or undefined
 * when the segment names no checked form or the repo provides the tool. A checked form is
 * `pnpm exec <bin>`, `pnpm --filter <pkg> exec <bin>` (or `-F`), `npx [flags] <bin>` and
 * `npm run <script>`; every other form is left alone (MET-270).
 */
export function unknownRunner(tools: RepoTools, command: string): UnknownRunner | undefined {
  const words = command
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  const [first, second] = words;
  if (first === "pnpm") {
    if (second === "exec") return checkBin(tools, words[2]);
    if (second === "--filter" || second === "-F") {
      return words[3] === "exec" ? checkBin(tools, words[4], words[2]) : undefined;
    }
    return undefined;
  }
  if (first === "npx") return checkBin(tools, npxBin(words.slice(1)));
  if (first === "npm" && second === "run") return checkScript(tools, words[2]);
  return undefined;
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
  if (script in tools.root.scripts) return undefined;
  const runner = testRunner(tools);
  return runner === undefined ? { bin: script } : { bin: script, runner };
}
