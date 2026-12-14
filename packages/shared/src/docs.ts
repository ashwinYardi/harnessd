// The Docs view's wire types (MET-1045, D-093): the Project's repo docs and vault as a
// tree, one file read and a search. See docs/API.md.

/** A root's kind: a Project repo, or the Project vault. */
export type DocsRootKind = "repo" | "vault";

/** One listed doc. `path` is root-relative and `/`-separated. */
export interface DocsFile {
  path: string;
  title: string;
  /** Untracked, added or modified in the repo's git status (not committed). */
  local: boolean;
}

/** One folder of a root, with its folders and files in name order. */
export interface DocsFolder {
  name: string;
  /** Root-relative, `/`-separated. */
  path: string;
  folders: DocsFolder[];
  files: DocsFile[];
}

/** One root of the tree: a repo by its D-097 name, or the vault (id `vault`). */
export interface DocsRoot {
  id: string;
  name: string;
  kind: DocsRootKind;
  folders: DocsFolder[];
  files: DocsFile[];
  /** True when the root had more files than the cap and the list stops there. */
  truncated: boolean;
}

/** GET /api/docs. `gitError` is set when git status failed, so no file is marked local. */
export interface DocsTree {
  roots: DocsRoot[];
  gitError?: string;
}

/** GET /api/docs/file: one doc with its full text, frontmatter included. */
export interface DocsFileBody {
  root: string;
  path: string;
  title: string;
  content: string;
  local: boolean;
  gitError?: string;
}

/** One search hit. A title hit ranks above a text hit. */
export interface DocsSearchHit {
  root: string;
  path: string;
  title: string;
  snippet: string;
  match: "title" | "text";
}

/** GET /api/docs/search. */
export interface DocsSearchAnswer {
  hits: DocsSearchHit[];
}
