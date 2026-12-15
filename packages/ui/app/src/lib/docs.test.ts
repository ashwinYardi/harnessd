// The Docs view's pure helpers (MET-1045): the frontmatter split, link resolution, the
// Obsidian links, heading slugs, the hash form and the tree rows. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocsRoot, DocsTree } from "@harnessd/shared";
import {
  ancestorKeys,
  docsHashPath,
  type LinkContext,
  listedOnce,
  parseDocsHash,
  resolveDocLink,
  slugify,
  splitFrontmatter,
  treeRows,
  wikiToLinks,
} from "./docs.ts";

test("splitFrontmatter cuts a leading YAML block into key-value pairs", () => {
  assert.deepEqual(
    splitFrontmatter('---\ntitle: "A note"\ntags:\n  - x\n  - y\nempty:\n---\n# Body\n'),
    {
      fields: [
        ["title", "A note"],
        ["tags", "x, y"],
        ["empty", ""],
      ],
      body: "# Body\n",
    },
  );
  assert.deepEqual(splitFrontmatter("# No frontmatter\n---\n"), {
    fields: [],
    body: "# No frontmatter\n---\n",
  });
  assert.deepEqual(splitFrontmatter("---\nopen: never closed\n"), {
    fields: [],
    body: "---\nopen: never closed\n",
  });
  assert.deepEqual(splitFrontmatter("---\r\nname: crlf\r\n---\r\nbody"), {
    fields: [["name", "crlf"]],
    body: "body",
  });
});

const files = new Set(["README.md", "docs/SPEC.md", "docs/research/note.md", "docs/a b.md"]);
const repo: LinkContext = { root: "app", kind: "repo", from: "docs/research/note.md", files };

test("a relative link to a listed doc in the same root opens it, with an optional heading", () => {
  assert.deepEqual(resolveDocLink("../SPEC.md", repo), {
    kind: "doc",
    root: "app",
    path: "docs/SPEC.md",
  });
  assert.deepEqual(resolveDocLink("../../README.md#Getting%20started", repo), {
    kind: "doc",
    root: "app",
    path: "README.md",
    heading: "getting-started",
  });
  assert.deepEqual(resolveDocLink("./note.md", repo), {
    kind: "doc",
    root: "app",
    path: "docs/research/note.md",
  });
  assert.deepEqual(resolveDocLink("../a%20b.md", repo), {
    kind: "doc",
    root: "app",
    path: "docs/a b.md",
  });
  assert.deepEqual(resolveDocLink("/docs/SPEC.md", repo), {
    kind: "doc",
    root: "app",
    path: "docs/SPEC.md",
  });
});

test("a heading-only link stays in the open doc", () => {
  assert.deepEqual(resolveDocLink("#The Flow", repo), {
    kind: "doc",
    root: "app",
    path: "docs/research/note.md",
    heading: "the-flow",
  });
});

test("a link outside the root, to no listed file, or to another scheme is not found", () => {
  for (const href of [
    "../../../outside.md",
    "../../../../etc/passwd.md",
    "../missing.md",
    "../../src/index.ts",
    "mailto:someone@example.invalid",
    "javascript:alert(1)",
    "data:text/html,x",
    "",
  ]) {
    assert.deepEqual(resolveDocLink(href, repo), { kind: "missing" }, href);
  }
});

test("http and https links are external", () => {
  assert.deepEqual(resolveDocLink("https://example.com/x", repo), {
    kind: "external",
    url: "https://example.com/x",
  });
  assert.deepEqual(resolveDocLink("HTTP://example.com", repo), {
    kind: "external",
    url: "HTTP://example.com",
  });
});

const vault: LinkContext = {
  root: "vault",
  kind: "vault",
  from: "ideas/today.md",
  files: new Set(["ideas/today.md", "people/Jane Doe.md", "plan.md", "deep/plan.md"]),
};

test("in the vault, [[name]] and [[name|label]] become wiki links that open the note", () => {
  assert.equal(
    wikiToLinks("See [[plan]] and [[Jane Doe|Jane]]. `[[code]]` stays.\n```\n[[fenced]]\n```\n"),
    "See [plan](wiki:plan) and [Jane](wiki:Jane%20Doe). `[[code]]` stays.\n```\n[[fenced]]\n```\n",
  );
  assert.deepEqual(resolveDocLink("wiki:Jane%20Doe", vault), {
    kind: "doc",
    root: "vault",
    path: "people/Jane Doe.md",
  });
  // The shortest path wins when two notes share a name, as Obsidian picks the nearest.
  assert.deepEqual(resolveDocLink("wiki:plan", vault), {
    kind: "doc",
    root: "vault",
    path: "plan.md",
  });
  assert.deepEqual(resolveDocLink("wiki:deep%2Fplan", vault), {
    kind: "doc",
    root: "vault",
    path: "deep/plan.md",
  });
  assert.deepEqual(resolveDocLink("wiki:plan%23Next%20steps", vault), {
    kind: "doc",
    root: "vault",
    path: "plan.md",
    heading: "next-steps",
  });
  assert.deepEqual(resolveDocLink("wiki:nobody", vault), { kind: "missing" });
  // A wiki link outside the vault root is plain text.
  assert.deepEqual(resolveDocLink("wiki:SPEC", repo), { kind: "missing" });
});

test("slugify makes GitHub-style heading ids", () => {
  assert.equal(slugify("Getting Started!"), "getting-started");
  assert.equal(slugify("  D-097: repo names  "), "d-097-repo-names");
  assert.equal(slugify("Café & more"), "café--more");
});

test("the hash keeps the root, the path and the heading, and reads back", () => {
  const path = docsHashPath("app", "docs/a b.md", "intro");
  assert.equal(path, "/docs/app/docs/a%20b.md?h=intro");
  assert.deepEqual(parseDocsHash(`#${path}`), {
    root: "app",
    path: "docs/a b.md",
    heading: "intro",
  });
  assert.deepEqual(parseDocsHash("#/p/web/docs/vault/note.md"), { root: "vault", path: "note.md" });
  assert.equal(docsHashPath("app"), "/docs");
  assert.equal(parseDocsHash("#/docs"), undefined);
  assert.equal(parseDocsHash("#/docs/app"), undefined);
  assert.equal(parseDocsHash("#/board"), undefined);
  assert.equal(parseDocsHash("#/docs/app/%E0%A4%A.md"), undefined);
});

const root = (over: Partial<DocsRoot>): DocsRoot => ({
  id: "app",
  name: "app",
  kind: "repo",
  folders: [],
  files: [],
  truncated: false,
  ...over,
});

const tree: DocsTree = {
  roots: [
    root({
      files: [{ path: "README.md", title: "Readme", local: false }],
      folders: [
        {
          name: "docs",
          path: "docs",
          files: [{ path: "docs/SPEC.md", title: "Spec", local: true }],
          folders: [
            {
              name: "research",
              path: "docs/research",
              folders: [],
              files: [{ path: "docs/research/n.md", title: "N", local: false }],
            },
          ],
        },
      ],
    }),
    root({ id: "vault", name: "vault", kind: "vault" }),
  ],
};

test("treeRows lists roots, open folders first, then files, with levels", () => {
  const rows = treeRows(tree, new Set(["root:app", "folder:app:docs"]));
  assert.deepEqual(
    rows.map((r) => [r.key, r.level, r.kind, r.expanded]),
    [
      ["root:app", 1, "root", true],
      ["folder:app:docs", 2, "folder", true],
      ["folder:app:docs/research", 3, "folder", false],
      ["file:app:docs/SPEC.md", 3, "file", undefined],
      ["file:app:README.md", 2, "file", undefined],
      ["root:vault", 1, "root", false],
    ],
  );
  assert.equal(rows[0]?.parent, undefined);
  assert.equal(rows[3]?.parent, "folder:app:docs");
  assert.equal(rows[3]?.local, true);
});

test("a closed folder that holds a local doc carries the local mark; an open one does not", () => {
  const closed = treeRows(tree, new Set(["root:app"]));
  assert.equal(closed.find((r) => r.key === "folder:app:docs")?.local, true);
  const open = treeRows(tree, new Set(["root:app", "folder:app:docs"]));
  assert.equal(open.find((r) => r.key === "folder:app:docs")?.local, undefined);
  assert.equal(open.find((r) => r.key === "folder:app:docs/research")?.local, undefined);
});

test("an open root with nothing in it gets an empty row", () => {
  const rows = treeRows(tree, new Set(["root:vault"]));
  assert.deepEqual(rows.at(-1), {
    key: "empty:vault",
    kind: "empty",
    level: 2,
    root: "vault",
    path: "",
    label: "No markdown docs in vault",
    parent: "root:vault",
  });
});

test("ancestorKeys opens the root and every folder above a file", () => {
  assert.deepEqual(ancestorKeys("app", "docs/research/n.md"), [
    "root:app",
    "folder:app:docs",
    "folder:app:docs/research",
  ]);
  assert.deepEqual(ancestorKeys("vault", "n.md"), ["root:vault"]);
});

test("a linked file is listed once: CLAUDE.md beside AGENTS.md shows one row (MET-1069)", () => {
  const linked: DocsTree = {
    roots: [
      root({
        id: "app",
        name: "app",
        kind: "repo",
        files: [
          { path: "AGENTS.md", title: "Agent instructions for this repo", local: false },
          { path: "CLAUDE.md", title: "Agent instructions for this repo", local: false },
          { path: "README.md", title: "app", local: false },
        ],
      }),
    ],
  };
  const rows = treeRows(linked, new Set(["root:app"]));
  assert.deepEqual(
    rows.filter((r) => r.kind === "file").map((r) => r.path),
    ["AGENTS.md", "README.md"],
  );
});

test("distinct files with the same title both stay listed: a title is not an identity", () => {
  const notes: DocsTree = {
    roots: [
      root({
        id: "vault",
        name: "vault",
        kind: "vault",
        files: [
          { path: "notes-a.md", title: "Meeting notes", local: false },
          { path: "notes-b.md", title: "Meeting notes", local: false },
        ],
      }),
    ],
  };
  const rows = treeRows(notes, new Set(["root:vault"]));
  assert.deepEqual(
    rows.filter((r) => r.kind === "file").map((r) => r.path),
    ["notes-a.md", "notes-b.md"],
  );
});

test("the linked pair collapses to AGENTS.md in a subfolder too; a CLAUDE.md with its own title stays", () => {
  assert.deepEqual(
    listedOnce([
      { path: "pkg/AGENTS.md", title: "Rules" },
      { path: "pkg/CLAUDE.md", title: "Rules" },
    ]).map((f) => f.path),
    ["pkg/AGENTS.md"],
  );
  assert.deepEqual(
    listedOnce([
      { path: "AGENTS.md", title: "Rules" },
      { path: "CLAUDE.md", title: "Claude notes" },
    ]).map((f) => f.path),
    ["AGENTS.md", "CLAUDE.md"],
  );
});
