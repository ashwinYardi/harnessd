// The Docs view's pure helpers (MET-1045): the frontmatter split, link resolution inside
// one root, Obsidian [[name]] links in the vault (D-005), heading slugs, the hash form
// (#/docs/<root>/<path>?h=<heading>) and the flat rows of the tree. No DOM, no fetch.
import type { DocsFolder, DocsRootKind, DocsTree } from "@harnessd/shared";
import { viewHash } from "./route.ts";

/** The search input waits this long after the last key before it asks the daemon. */
export const SEARCH_DEBOUNCE_MS = 150;

/** The key-value pairs of a leading YAML frontmatter block, and the text after it. */
export interface SplitDoc {
  fields: Array<[string, string]>;
  body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function unquote(value: string): string {
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/**
 * Cuts a leading `---` block from the text. Each top-level `key: value` becomes one pair;
 * a block list under a key (`  - x`) joins into "x, y". Nested maps are left out.
 */
export function splitFrontmatter(text: string): SplitDoc {
  const match = FRONTMATTER.exec(text);
  if (match === null) return { fields: [], body: text };
  const fields: Array<[string, string]> = [];
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_.-]+):[ \t]*(.*)$/.exec(line);
    if (field?.[1] !== undefined) {
      fields.push([field[1], unquote((field[2] ?? "").trim())]);
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(line);
    const last = fields.at(-1);
    if (item?.[1] !== undefined && last !== undefined) {
      const value = unquote(item[1].trim());
      last[1] = last[1] === "" ? value : `${last[1]}, ${value}`;
    }
  }
  return { fields, body: text.slice(match[0].length) };
}

const WIKI = /\[\[([^[\]|#]+?)(#[^[\]|]*)?(?:\|([^[\]]+))?\]\]/g;

/**
 * Turns Obsidian `[[name]]`, `[[name#heading]]` and `[[name|label]]` into markdown links
 * with a `wiki:` target, which {@link resolveDocLink} resolves. Code stays as written.
 */
export function wikiToLinks(body: string): string {
  let fence: string | undefined;
  return body
    .split("\n")
    .map((line) => {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (open !== undefined) {
        if (fence === undefined) fence = open;
        else if (open[0] === fence[0] && open.length >= fence.length) fence = undefined;
        return line;
      }
      if (fence !== undefined) return line;
      return line
        .split(/(`[^`]*`)/)
        .map((part, index) =>
          index % 2 === 1
            ? part
            : part.replace(
                WIKI,
                (_all, name: string, heading: string | undefined, label?: string) => {
                  const target = `${name.trim()}${heading ?? ""}`;
                  return `[${(label ?? target).trim()}](wiki:${encodeURIComponent(target)})`;
                },
              ),
        )
        .join("");
    })
    .join("\n");
}

/** A GitHub-style heading id: lower case, punctuation out, spaces to dashes. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Where a link in a doc goes. */
export type LinkTarget =
  | { kind: "doc"; root: string; path: string; heading?: string }
  | { kind: "external"; url: string }
  | { kind: "missing" };

/** The open doc a link sits in, and the files its root lists. */
export interface LinkContext {
  root: string;
  kind: DocsRootKind;
  /** The open doc's root-relative path. */
  from: string;
  files: ReadonlySet<string>;
}

const MISSING: LinkTarget = { kind: "missing" };

function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

function doc(root: string, path: string, heading: string | undefined): LinkTarget {
  const slug = heading === undefined ? "" : slugify(heading);
  return slug === "" ? { kind: "doc", root, path } : { kind: "doc", root, path, heading: slug };
}

/** The vault note a `[[name]]` names: a whole path first, else the shortest path with that name. */
function wikiTarget(target: string, ctx: LinkContext): LinkTarget {
  const at = target.indexOf("#");
  const name = (at === -1 ? target : target.slice(0, at)).trim().replace(/\.md$/i, "");
  const heading = at === -1 ? undefined : target.slice(at + 1);
  if (name === "") return heading === undefined ? MISSING : doc(ctx.root, ctx.from, heading);
  const lower = name.toLowerCase();
  const stem = (path: string) => path.replace(/\.mdx?$/i, "").toLowerCase();
  const all = [...ctx.files];
  const exact = all.find((path) => stem(path) === lower);
  const byName = all
    .filter((path) => (stem(path).split("/").at(-1) ?? "") === lower)
    .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const path = exact ?? byName[0];
  return path === undefined ? MISSING : doc(ctx.root, path, heading);
}

/**
 * Resolves a link in the open doc. A relative link to a listed `.md` or `.mdx` file of the
 * same root opens it, with an optional `#heading`; a `/`-led link counts from the root. A
 * `wiki:` link resolves in the vault only. http and https are external. Anything else, or
 * a link that leaves the root, is missing.
 */
export function resolveDocLink(href: string, ctx: LinkContext): LinkTarget {
  const raw = href.trim();
  if (raw === "") return MISSING;
  if (/^https?:\/\//i.test(raw)) return { kind: "external", url: raw };
  if (raw.startsWith("wiki:")) {
    if (ctx.kind !== "vault") return MISSING;
    const target = decode(raw.slice("wiki:".length));
    return target === undefined ? MISSING : wikiTarget(target, ctx);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return MISSING;
  const hashAt = raw.indexOf("#");
  const pathPart = (hashAt === -1 ? raw : raw.slice(0, hashAt)).split("?")[0] ?? "";
  const fragment = hashAt === -1 ? undefined : decode(raw.slice(hashAt + 1));
  if (pathPart === "") return fragment === undefined ? MISSING : doc(ctx.root, ctx.from, fragment);
  const decoded = decode(pathPart);
  if (decoded === undefined) return MISSING;
  const segments = decoded.startsWith("/") ? [] : ctx.from.split("/").slice(0, -1);
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return MISSING;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  const path = segments.join("/");
  if (!/\.mdx?$/i.test(path) || !ctx.files.has(path)) return MISSING;
  return doc(ctx.root, path, fragment);
}

/** The view path of the Docs view, or of one doc in it: `/docs/<root>/<path>?h=<heading>`. */
export function docsHashPath(root?: string, path?: string, heading?: string): string {
  if (root === undefined || path === undefined || path === "") return "/docs";
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const query = heading === undefined || heading === "" ? "" : `?h=${encodeURIComponent(heading)}`;
  return `/docs/${encodeURIComponent(root)}/${encoded}${query}`;
}

/** The doc a hash opens, or undefined when it names the Docs view alone or another view. */
export function parseDocsHash(
  hash: string,
): { root: string; path: string; heading?: string } | undefined {
  const view = viewHash(hash);
  if (!view.startsWith("#/docs/")) return undefined;
  const [pathPart = "", query = ""] = view.slice("#/docs/".length).split("?");
  const parts = pathPart.split("/").filter((part) => part !== "");
  if (parts.length < 2) return undefined;
  const decoded = parts.map(decode);
  if (decoded.some((part) => part === undefined)) return undefined;
  const [root = "", ...rest] = decoded as string[];
  const heading = new URLSearchParams(query).get("h") ?? "";
  const out = { root, path: rest.join("/") };
  return heading === "" ? out : { ...out, heading };
}

/** One row of the tree as the keyboard walks it. */
export interface TreeRow {
  key: string;
  kind: "root" | "folder" | "file" | "empty";
  /** aria-level: roots are 1. */
  level: number;
  root: string;
  /** Root-relative; "" for a root. */
  path: string;
  label: string;
  /** Set on a root or a folder. */
  expanded?: boolean;
  /** Set on a file. */
  local?: boolean;
  /** Set on a root the daemon cut at its cap. */
  truncated?: boolean;
  parent?: string;
  rootKind?: DocsRootKind;
}

export const rootKey = (root: string) => `root:${root}`;
export const folderKey = (root: string, path: string) => `folder:${root}:${path}`;
export const fileKey = (root: string, path: string) => `file:${root}:${path}`;

/** The root and every folder above a file, so opening it shows its row. */
export function ancestorKeys(root: string, path: string): string[] {
  const keys = [rootKey(root)];
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) keys.push(folderKey(root, parts.slice(0, i).join("/")));
  return keys;
}

/** True when the folder, or a folder below it, holds a local doc. */
function holdsLocal(folder: DocsFolder): boolean {
  return folder.files.some((f) => f.local) || folder.folders.some(holdsLocal);
}

/** The rows on screen: each root, then, when open, its folders (open ones nested) and files. */
export function treeRows(tree: DocsTree, expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const root of tree.roots) {
    const key = rootKey(root.id);
    const open = expanded.has(key);
    rows.push({
      key,
      kind: "root",
      level: 1,
      root: root.id,
      path: "",
      label: root.name,
      expanded: open,
      rootKind: root.kind,
      ...(root.truncated ? { truncated: true } : {}),
    });
    if (!open) continue;
    if (root.folders.length === 0 && root.files.length === 0) {
      rows.push({
        key: `empty:${root.id}`,
        kind: "empty",
        level: 2,
        root: root.id,
        path: "",
        label: `No markdown docs in ${root.name}`,
        parent: key,
      });
      continue;
    }
    const walk = (
      folder: {
        folders: DocsTree["roots"][number]["folders"];
        files: DocsTree["roots"][number]["files"];
      },
      level: number,
      parent: string,
    ) => {
      for (const sub of folder.folders) {
        const subKey = folderKey(root.id, sub.path);
        const subOpen = expanded.has(subKey);
        rows.push({
          key: subKey,
          kind: "folder",
          level,
          root: root.id,
          path: sub.path,
          label: sub.name,
          expanded: subOpen,
          // A closed folder shows that it holds a local doc, so the mark is never hidden.
          ...(!subOpen && holdsLocal(sub) ? { local: true } : {}),
          parent,
        });
        if (subOpen) walk(sub, level + 1, subKey);
      }
      for (const file of listedOnce(folder.files)) {
        rows.push({
          key: fileKey(root.id, file.path),
          kind: "file",
          level,
          root: root.id,
          path: file.path,
          label: file.title,
          local: file.local,
          parent,
        });
      }
    };
    walk(root, 2, key);
  }
  return rows;
}

/**
 * The files of one folder with the linked copy listed once (MET-1069): CLAUDE.md is a link to
 * AGENTS.md (D-004). The rule drops only that known pair: CLAUDE.md beside an AGENTS.md with
 * the same title. A title is a label, not an identity, so every other file stays listed, even
 * when its title matches another file. This rule stays until the daemon marks linked docs.
 * The dropped CLAUDE.md still opens from a link or a search hit.
 */
export function listedOnce<T extends { path: string; title: string }>(files: readonly T[]): T[] {
  const agents = files.find((file) => baseName(file.path) === "AGENTS.md");
  if (!agents) return [...files];
  return files.filter(
    (file) => !(baseName(file.path) === "CLAUDE.md" && file.title === agents.title),
  );
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Every listed path of one root, for link resolution. */
export function rootFiles(tree: DocsTree, rootId: string): Set<string> {
  const out = new Set<string>();
  const root = tree.roots.find((r) => r.id === rootId);
  const walk = (folder: {
    folders: DocsTree["roots"][number]["folders"];
    files: { path: string }[];
  }) => {
    for (const file of folder.files) out.add(file.path);
    for (const sub of folder.folders) walk(sub);
  };
  if (root !== undefined) walk(root);
  return out;
}
