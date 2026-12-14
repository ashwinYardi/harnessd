// The Docs view's reads (MET-1045, D-093): a Project's repo docs and its vault as roots,
// one file read with its path checked, and a plain substring search. Read-only: nothing
// here writes a file. The local mark comes from one `git status` run with a fixed argv
// and no shell (D-026), so no request text reaches a command line.
import type { Dirent } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  DocsFile,
  DocsFileBody,
  DocsFolder,
  DocsRoot,
  DocsRootKind,
  DocsSearchHit,
  DocsTree,
} from "@harnessd/shared";
import { isInside, realAncestor, stripFrontmatter } from "../memory/vault.ts";
import { repoNames } from "../project/loops.ts";
import { type Exec, execFile } from "../status/detect.ts";

/** At most this many files per root; past it the root is marked truncated. */
export const MAX_DOCS_PER_ROOT = 5_000;
/** One file read is at most 1 MiB; search skips larger files. */
export const MAX_DOC_BYTES = 1024 * 1024;
/** At most this many search hits. */
export const MAX_SEARCH_HITS = 50;
/** A query is at most this many characters. */
export const MAX_QUERY_CHARS = 200;
/** The git status run stops after this long. */
export const GIT_STATUS_LIMIT_MS = 5_000;
/** About this many characters of text around the first text match. */
export const SNIPPET_CHARS = 120;
/** The title is read from at most this many leading bytes. */
const TITLE_HEAD_BYTES = 64 * 1024;

/** One root the daemon reads, with its folder on disk. */
export interface DocsRootSpec {
  id: string;
  name: string;
  kind: DocsRootKind;
  /** Absolute folder the root lists. */
  dir: string;
  /**
   * The git repo whose status marks this root's files local, and the root's folder
   * relative to it (`""` for a repo root). Unset for the Project vault: it is not in git.
   */
  git?: { repo: string; prefix: string };
}

/** A refusal the routes turn into an HTTP answer. */
export class DocsError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DocsError";
    this.status = status;
    this.code = code;
  }
}

/**
 * The roots of a Project: each repo in `repos` order (working repo first), named by its
 * D-097 name, then the vault. With a Project folder the vault is `<project>/vault` and
 * is not in git; without one it is the working repo's `.harnessd/vault`, which follows
 * the repo's git status.
 */
export function docsRoots(options: {
  repos: readonly string[];
  projectDir?: string;
}): DocsRootSpec[] {
  const repos = options.repos.map((repo) => resolve(repo));
  const names = repoNames(repos);
  // A repo whose folder is named `vault` must not take the vault's id.
  const ids = repoNames(["vault", ...repos]).slice(1);
  const roots: DocsRootSpec[] = repos.map((dir, index) => ({
    id: ids[index] ?? names[index] ?? dir,
    name: names[index] ?? dir,
    kind: "repo",
    dir,
    git: { repo: dir, prefix: "" },
  }));
  const working = repos[0];
  if (options.projectDir !== undefined) {
    roots.push({
      id: "vault",
      name: "vault",
      kind: "vault",
      dir: join(options.projectDir, "vault"),
    });
  } else if (working !== undefined) {
    roots.push({
      id: "vault",
      name: "vault",
      kind: "vault",
      dir: join(working, ".harnessd", "vault"),
      git: { repo: working, prefix: ".harnessd/vault" },
    });
  }
  return roots;
}

function isDocName(name: string, kind: DocsRootKind): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || (kind === "repo" && lower.endsWith(".mdx"));
}

/** The listed files of one root, sorted, with `truncated` past the cap. */
export interface RootListing {
  files: string[];
  truncated: boolean;
}

/**
 * Lists one root. A repo lists every `.md` and `.mdx` at its top and under `docs/` at any
 * depth; the vault lists every `.md` note. Both skip dot entries, `node_modules`, the
 * `skip` folders (the worktrees) and any symlink whose real path leaves the root.
 */
export async function listRoot(
  root: DocsRootSpec,
  options: { skip?: readonly string[]; cap?: number } = {},
): Promise<RootListing> {
  const cap = options.cap ?? MAX_DOCS_PER_ROOT;
  let realRoot: string;
  try {
    realRoot = await realpath(root.dir);
  } catch {
    return { files: [], truncated: false };
  }
  const skip = new Set<string>();
  for (const dir of options.skip ?? []) {
    skip.add(resolve(dir));
    skip.add(await realpath(dir).catch(() => resolve(dir)));
  }
  const files: string[] = [];
  const seen = new Set<string>([realRoot]);
  let truncated = false;

  /** The real path of an entry when it is a folder or file inside the root, else undefined. */
  async function follow(full: string): Promise<{ real: string; dir: boolean } | undefined> {
    const real = await realpath(full).catch(() => undefined);
    if (real === undefined || !isInside(realRoot, real)) return undefined;
    const info = await stat(real).catch(() => undefined);
    if (info === undefined) return undefined;
    if (info.isDirectory()) return { real, dir: true };
    return info.isFile() ? { real, dir: false } : undefined;
  }

  async function walk(dir: string, prefix: string, depthOk: (rel: string) => boolean) {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (truncated) return;
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const full = join(dir, ent.name);
      const rel = prefix === "" ? ent.name : `${prefix}/${ent.name}`;
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      let real = full;
      if (ent.isSymbolicLink()) {
        const target = await follow(full);
        if (target === undefined) continue;
        isDir = target.dir;
        isFile = !target.dir;
        real = target.real;
      }
      if (isDir) {
        if (skip.has(full) || skip.has(real)) continue;
        if (!depthOk(rel)) continue;
        const realDir = ent.isSymbolicLink() ? real : await realpath(full).catch(() => full);
        if (seen.has(realDir)) continue;
        seen.add(realDir);
        await walk(full, rel, () => true);
      } else if (isFile && isDocName(ent.name, root.kind)) {
        if (files.length >= cap) {
          truncated = true;
          return;
        }
        files.push(rel);
      }
    }
  }

  // A repo descends only into docs/; its other files must sit at the top.
  await walk(root.dir, "", root.kind === "repo" ? (rel) => rel === "docs" : () => true);
  files.sort();
  return { files, truncated };
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\s*(\r?\n|$)/;

/** The frontmatter's `key: value` pairs, plain scalars only, quotes removed. */
export function frontmatterFields(text: string): Record<string, string> {
  const match = FRONTMATTER.exec(text);
  const out: Record<string, string> = {};
  if (match === null) return out;
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (field === null) continue;
    let value = (field[2] ?? "").trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (value !== "" && field[1] !== undefined) out[field[1]] = value;
  }
  return out;
}

/** The first `# ` heading outside a code fence, else frontmatter title or name, else the file name. */
export function docTitle(path: string, text: string): string {
  let fence = false;
  for (const line of stripFrontmatter(text).split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence) {
      const heading = /^# +(.+?)\s*#*\s*$/.exec(line);
      if (heading?.[1] !== undefined && heading[1] !== "") return heading[1];
    }
  }
  const fields = frontmatterFields(text);
  const fromFrontmatter = fields.title ?? fields.name;
  if (fromFrontmatter !== undefined) return fromFrontmatter;
  const base = path.split("/").at(-1) ?? path;
  return base.replace(/\.mdx?$/i, "");
}

async function readHead(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(TITLE_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TITLE_HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Runs `git status` for some repo-relative paths and returns the ones that are untracked,
 * added or modified. Throws when git fails.
 */
export type GitStatus = (repo: string, paths: readonly string[]) => Promise<Set<string>>;

/** The fixed argv of the local-mark run, before the listed paths. */
export const GIT_STATUS_ARGV = ["status", "--porcelain", "--untracked-files=all", "--"] as const;

/** A porcelain path, with git's C-style quoting removed. */
function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const bytes: number[] = [];
  const body = path.slice(1, -1);
  const simple: Record<string, number> = {
    n: 10,
    t: 9,
    '"': 34,
    "\\": 92,
    a: 7,
    b: 8,
    f: 12,
    r: 13,
    v: 11,
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The local paths in `git status --porcelain` output: untracked, added or modified. */
export function parsePorcelain(stdout: string): Set<string> {
  const out = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let path = line.slice(3);
    // A rename or copy names `old -> new`; the new path is the local file.
    const arrow = path.lastIndexOf(" -> ");
    if (arrow !== -1 && /[RC]/.test(xy)) path = path.slice(arrow + 4);
    if (xy === "??" || /[AM]/.test(xy) || /[RC]/.test(xy)) out.add(unquote(path));
  }
  return out;
}

/** The real git status run: fixed argv, no shell, a 5 s limit. */
export function gitStatusWith(exec: Exec = execFile): GitStatus {
  return async (repo, paths) => {
    const result = await exec("git", [...GIT_STATUS_ARGV, ...paths], {
      cwd: repo,
      timeoutMs: GIT_STATUS_LIMIT_MS,
    });
    if (result.code !== 0) {
      const reason = result.stderr.trim().split("\n")[0] || `exit ${result.code}`;
      throw new Error(reason);
    }
    return parsePorcelain(result.stdout);
  };
}

export interface DocsReader {
  tree(): Promise<DocsTree>;
  file(rootId: string | null | undefined, path: string | null | undefined): Promise<DocsFileBody>;
  search(query: string | null | undefined): Promise<DocsSearchHit[]>;
}

export interface DocsReaderOptions {
  roots: () => readonly DocsRootSpec[] | Promise<readonly DocsRootSpec[]>;
  /** Folders never listed, such as the daemon's worktrees folder. */
  skip?: readonly string[];
  git?: GitStatus;
  /** The per-root cap; tests lower it. */
  cap?: number;
}

/** Checks a file path from a request: relative, `/`-separated, `.md` or `.mdx`, no dot segment. */
export function checkDocPath(path: string | null | undefined): string {
  const bad = (why: string) =>
    new DocsError(400, "invalid_path", `path ${JSON.stringify(path ?? "")} is not valid: ${why}`);
  if (typeof path !== "string" || path === "") throw bad("it is empty");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting NUL and controls is the point
  if (/[\u0000-\u001f\\]/.test(path)) throw bad("it has a control character or a backslash");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw bad("it must be relative");
  if (!/\.mdx?$/i.test(path)) throw bad("it must end in .md or .mdx");
  for (const segment of path.split("/")) {
    if (segment === "" || segment.startsWith(".")) {
      throw bad("it has an empty, '.', '..' or dot-leading segment");
    }
  }
  return path;
}

/** The repo-relative path git reports for a root-relative path. */
function gitPath(root: DocsRootSpec, path: string): string {
  return root.git?.prefix ? `${root.git.prefix}/${path}` : path;
}

/** One git status run per repo, over the listed paths of every root in that repo. */
async function localPaths(
  roots: readonly { root: DocsRootSpec; paths: readonly string[] }[],
  git: GitStatus,
): Promise<{ local: Map<string, Set<string>>; gitError?: string }> {
  const byRepo = new Map<string, { names: string[]; paths: string[] }>();
  for (const { root, paths } of roots) {
    if (root.git === undefined || paths.length === 0) continue;
    const entry = byRepo.get(root.git.repo) ?? { names: [], paths: [] };
    entry.names.push(root.name);
    for (const path of paths) entry.paths.push(gitPath(root, path));
    byRepo.set(root.git.repo, entry);
  }
  const local = new Map<string, Set<string>>();
  const errors: string[] = [];
  await Promise.all(
    [...byRepo].map(async ([repo, entry]) => {
      try {
        local.set(repo, await git(repo, entry.paths));
      } catch (error) {
        errors.push(
          `git status failed in ${entry.names[0]}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
  return errors.length === 0 ? { local } : { local, gitError: errors.join("; ") };
}

function isLocal(local: Map<string, Set<string>>, root: DocsRootSpec, path: string): boolean {
  return root.git !== undefined && (local.get(root.git.repo)?.has(gitPath(root, path)) ?? false);
}

/** Nested folders and files from a sorted list of paths. */
function nest(files: readonly DocsFile[]): { folders: DocsFolder[]; files: DocsFile[] } {
  const top: { folders: DocsFolder[]; files: DocsFile[] } = { folders: [], files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let level = top;
    let at = "";
    for (const part of parts.slice(0, -1)) {
      at = at === "" ? part : `${at}/${part}`;
      let folder = level.folders.find((f) => f.name === part);
      if (folder === undefined) {
        folder = { name: part, path: at, folders: [], files: [] };
        level.folders.push(folder);
      }
      level = folder;
    }
    level.files.push(file);
  }
  return top;
}

function snippetAt(text: string, needle: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = flat.toLowerCase().indexOf(needle);
  const start = Math.max(0, (at === -1 ? 0 : at) - Math.floor((SNIPPET_CHARS - needle.length) / 2));
  const end = Math.min(flat.length, start + SNIPPET_CHARS);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/** The Docs reads over a Project's roots. */
export function docsReader(options: DocsReaderOptions): DocsReader {
  const git = options.git ?? gitStatusWith();
  const listing = (root: DocsRootSpec) =>
    listRoot(root, {
      ...(options.skip === undefined ? {} : { skip: options.skip }),
      ...(options.cap === undefined ? {} : { cap: options.cap }),
    });

  async function findRoot(rootId: string | null | undefined): Promise<DocsRootSpec> {
    const roots = await options.roots();
    const root = roots.find((r) => r.id === rootId);
    if (root === undefined) {
      throw new DocsError(
        404,
        "unknown_root",
        `no docs root named ${JSON.stringify(rootId ?? "")}`,
      );
    }
    return root;
  }

  return {
    async tree() {
      const roots = await options.roots();
      const listed = await Promise.all(
        roots.map(async (root) => ({ root, ...(await listing(root)) })),
      );
      const { local, gitError } = await localPaths(
        listed.map(({ root, files }) => ({ root, paths: files })),
        git,
      );
      const out: DocsRoot[] = [];
      for (const { root, files, truncated } of listed) {
        const docs: DocsFile[] = [];
        for (const path of files) {
          const head = await readHead(join(root.dir, path)).catch(() => "");
          docs.push({ path, title: docTitle(path, head), local: isLocal(local, root, path) });
        }
        out.push({ id: root.id, name: root.name, kind: root.kind, truncated, ...nest(docs) });
      }
      return gitError === undefined ? { roots: out } : { roots: out, gitError };
    },

    async file(rootId, rawPath) {
      const root = await findRoot(rootId);
      const path = checkDocPath(rawPath);
      const base = resolve(root.dir);
      const file = resolve(base, path);
      const notFound = () => new DocsError(404, "not_found", `no doc at ${path}`);
      if (!isInside(base, file)) throw notFound();
      const realRoot = await realAncestor(base);
      if (!isInside(realRoot, await realAncestor(file))) throw notFound();
      const { files } = await listing(root);
      if (!files.includes(path)) throw notFound();
      const info = await stat(file).catch(() => undefined);
      if (info === undefined || !info.isFile()) throw notFound();
      if (info.size > MAX_DOC_BYTES) {
        throw new DocsError(413, "too_large", `${path} is larger than ${MAX_DOC_BYTES} bytes`);
      }
      const content = await readFile(file, "utf8");
      const { local, gitError } = await localPaths([{ root, paths: [path] }], git);
      const body: DocsFileBody = {
        root: root.id,
        path,
        title: docTitle(path, content),
        content,
        local: isLocal(local, root, path),
      };
      return gitError === undefined ? body : { ...body, gitError };
    },

    async search(query) {
      const q = (query ?? "").trim();
      if (q === "") throw new DocsError(400, "invalid_query", "q is required");
      if ((query ?? "").length > MAX_QUERY_CHARS) {
        throw new DocsError(400, "invalid_query", `q is longer than ${MAX_QUERY_CHARS} characters`);
      }
      const needle = q.toLowerCase();
      const titleHits: DocsSearchHit[] = [];
      const textHits: DocsSearchHit[] = [];
      for (const root of await options.roots()) {
        const { files } = await listing(root);
        for (const path of files) {
          const full = join(root.dir, path);
          const info = await stat(full).catch(() => undefined);
          if (info === undefined || info.size > MAX_DOC_BYTES) continue;
          const content = await readFile(full, "utf8").catch(() => undefined);
          if (content === undefined) continue;
          const title = docTitle(path, content);
          const body = stripFrontmatter(content);
          if (title.toLowerCase().includes(needle)) {
            const snippet = body.toLowerCase().includes(needle)
              ? snippetAt(body, needle)
              : snippetAt(body, "");
            titleHits.push({ root: root.id, path, title, snippet, match: "title" });
          } else if (body.toLowerCase().includes(needle)) {
            textHits.push({
              root: root.id,
              path,
              title,
              snippet: snippetAt(body, needle),
              match: "text",
            });
          }
        }
        if (titleHits.length >= MAX_SEARCH_HITS) break;
      }
      return [...titleHits, ...textHits].slice(0, MAX_SEARCH_HITS);
    },
  };
}
