import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  checkDocPath,
  type DocsRootSpec,
  docsReader,
  docsRoots,
  docTitle,
  GIT_STATUS_ARGV,
  GIT_STATUS_LIMIT_MS,
  gitStatusWith,
  listRoot,
  MAX_DOC_BYTES,
  MAX_DOCS_PER_ROOT,
  parsePorcelain,
} from "./docs.ts";

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "harnessd-docs-"));
}

async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), text);
}

const noGit = async () => new Set<string>();

function repoRoot(dir: string, id = "app"): DocsRootSpec {
  return { id, name: id, kind: "repo", dir, git: { repo: dir, prefix: "" } };
}

test("roots: each repo in order by its D-097 name, then the Project vault outside git", () => {
  const roots = docsRoots({ repos: ["/w/app", "/x/lib", "/y/app"], projectDir: "/p/demo" });
  assert.deepEqual(
    roots.map((r) => [r.id, r.name, r.kind, r.dir, r.git?.repo]),
    [
      ["app", "app", "repo", "/w/app", "/w/app"],
      ["lib", "lib", "repo", "/x/lib", "/x/lib"],
      ["app-2", "app-2", "repo", "/y/app", "/y/app"],
      ["vault", "vault", "vault", "/p/demo/vault", undefined],
    ],
  );
});

test("roots: with no Project, the daemon's repo and its .harnessd/vault in the repo's git", () => {
  const roots = docsRoots({ repos: ["/w/app"] });
  assert.deepEqual(roots.at(-1), {
    id: "vault",
    name: "vault",
    kind: "vault",
    dir: "/w/app/.harnessd/vault",
    git: { repo: "/w/app", prefix: ".harnessd/vault" },
  });
});

test("roots: a repo folder named vault does not take the vault's id", () => {
  const roots = docsRoots({ repos: ["/w/vault"], projectDir: "/p/demo" });
  assert.deepEqual(
    roots.map((r) => r.id),
    ["vault-2", "vault"],
  );
});

test("repo listing: top-level and docs/ markdown only, skipping dot folders, node_modules and worktrees", async () => {
  const dir = await tmp();
  try {
    for (const rel of [
      "README.md",
      "GUIDE.mdx",
      "notes.txt",
      "src/inner.md",
      "docs/SPEC.md",
      "docs/research/deep/a.mdx",
      "docs/.hidden/x.md",
      "docs/node_modules/pkg/readme.md",
      "node_modules/pkg/README.md",
      ".github/README.md",
      "docs/wt/escaped.md",
    ]) {
      await put(dir, rel, "# x\n");
    }
    const listed = await listRoot(repoRoot(dir), { skip: [join(dir, "docs", "wt")] });
    assert.deepEqual(listed, {
      files: ["GUIDE.mdx", "README.md", "docs/SPEC.md", "docs/research/deep/a.mdx"],
      truncated: false,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("repo listing: a symlink inside the repo is listed, one out of it is skipped", async () => {
  const dir = await tmp();
  const outside = await tmp();
  try {
    await put(dir, "docs/real.md", "# real\n");
    await put(outside, "secret.md", "# secret\n");
    await symlink(join(outside, "secret.md"), join(dir, "docs", "out.md"));
    await symlink(outside, join(dir, "docs", "outdir"));
    await symlink(join(dir, "docs", "real.md"), join(dir, "docs", "alias.md"));
    const listed = await listRoot(repoRoot(dir));
    assert.deepEqual(listed.files, ["docs/alias.md", "docs/real.md"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("vault listing: every .md note, skipping dot entries and other files", async () => {
  const dir = await tmp();
  try {
    for (const rel of ["a.md", "deep/b.md", ".obsidian/c.md", "d.mdx", "e.txt"]) {
      await put(dir, rel, "x");
    }
    const listed = await listRoot({ id: "vault", name: "vault", kind: "vault", dir });
    assert.deepEqual(listed.files, ["a.md", "deep/b.md"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing root lists nothing", async () => {
  assert.deepEqual(await listRoot(repoRoot("/no/such/folder/here")), {
    files: [],
    truncated: false,
  });
});

test("the cap is 5,000 files per root; past it the root is truncated", async () => {
  assert.equal(MAX_DOCS_PER_ROOT, 5_000);
  const dir = await tmp();
  try {
    for (const n of [1, 2, 3, 4]) await put(dir, `docs/n${n}.md`, "x");
    const capped = await listRoot(repoRoot(dir), { cap: 3 });
    assert.equal(capped.files.length, 3);
    assert.equal(capped.truncated, true);
    const reader = docsReader({ roots: () => [repoRoot(dir)], git: noGit, cap: 3 });
    const tree = await reader.tree();
    assert.equal(tree.roots[0]?.truncated, true);
    assert.equal((await listRoot(repoRoot(dir), { cap: 4 })).truncated, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("title: first '# ' heading, else frontmatter title or name, else the file name", () => {
  assert.equal(docTitle("a/b.md", "intro\n## Two\n# The Title\n"), "The Title");
  assert.equal(docTitle("a/b.md", "```\n# not this\n```\n# Real\n"), "Real");
  assert.equal(docTitle("a/b.md", '---\ntitle: "From FM"\n---\nbody\n'), "From FM");
  assert.equal(docTitle("a/b.md", "---\nname: by-name\n---\nbody\n"), "by-name");
  assert.equal(docTitle("a/plain-note.mdx", "no heading\n"), "plain-note");
});

test("porcelain: untracked, added, modified and renamed files are local", () => {
  const out = parsePorcelain(
    [
      "?? docs/new.md",
      "A  docs/added.md",
      " M README.md",
      "MM docs/both.md",
      "R  docs/old.md -> docs/moved.md",
      " D docs/gone.md",
      '?? "docs/caf\\303\\251.md"',
    ].join("\n"),
  );
  assert.deepEqual([...out].sort(), [
    "README.md",
    "docs/added.md",
    "docs/both.md",
    "docs/café.md",
    "docs/moved.md",
    "docs/new.md",
  ]);
});

test("git status runs with a fixed argv, the listed paths, no shell and a 5 s limit", async () => {
  const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string; timeoutMs?: number }> =
    [];
  const git = gitStatusWith(async (cmd, args, options) => {
    calls.push({
      cmd,
      args,
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    return { code: 0, stdout: "?? a.md\n", stderr: "" };
  });
  assert.deepEqual([...(await git("/r", ["a.md", "$(rm -rf).md"]))], ["a.md"]);
  assert.deepEqual(calls, [
    {
      cmd: "git",
      args: [...GIT_STATUS_ARGV, "a.md", "$(rm -rf).md"],
      cwd: "/r",
      timeoutMs: GIT_STATUS_LIMIT_MS,
    },
  ]);
  assert.deepEqual(GIT_STATUS_ARGV, ["status", "--porcelain", "--untracked-files=all", "--"]);
  assert.equal(GIT_STATUS_LIMIT_MS, 5_000);
  const failing = gitStatusWith(async () => ({ code: 128, stdout: "", stderr: "fatal: no\n" }));
  await assert.rejects(failing("/r", ["a.md"]), /fatal: no/);
});

function sh(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
}

test("tree: a real git repo marks untracked and modified docs local, committed ones not", async () => {
  const dir = await tmp();
  try {
    await put(dir, "README.md", "# Readme\n");
    await put(dir, "docs/old.md", "# Old\n");
    sh(dir, "init", "-q", "-b", "main");
    sh(dir, "add", ".");
    sh(dir, "commit", "-qm", "init");
    await put(dir, "docs/old.md", "# Old changed\n");
    await put(dir, "docs/research/new.md", "# New note\n");
    await put(dir, ".harnessd/vault/idea.md", "# Idea\n");
    const roots = docsRoots({ repos: [dir] });
    const tree = await docsReader({ roots: () => roots }).tree();
    assert.equal(tree.gitError, undefined);
    const repo = tree.roots[0];
    assert.deepEqual(repo?.files, [{ path: "README.md", title: "Readme", local: false }]);
    const docs = repo?.folders[0];
    assert.equal(docs?.path, "docs");
    assert.deepEqual(docs?.files, [{ path: "docs/old.md", title: "Old changed", local: true }]);
    assert.deepEqual(docs?.folders[0]?.files, [
      { path: "docs/research/new.md", title: "New note", local: true },
    ]);
    // The legacy vault inside the repo follows the repo's git status.
    assert.deepEqual(tree.roots[1]?.files, [{ path: "idea.md", title: "Idea", local: true }]);
    const body = await docsReader({ roots: () => roots }).file(repo?.id, "docs/old.md");
    assert.equal(body.local, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tree: the Project vault is never local; git failure marks nothing and sets gitError", async () => {
  const dir = await tmp();
  const project = await tmp();
  try {
    await put(dir, "README.md", "# Readme\n");
    await put(project, "vault/note.md", "# Note\n");
    const calls: string[][] = [];
    const reader = docsReader({
      roots: () => docsRoots({ repos: [dir], projectDir: project }),
      git: async (_repo, paths) => {
        calls.push([...paths]);
        throw new Error("not a git repository");
      },
    });
    const tree = await reader.tree();
    assert.match(tree.gitError ?? "", /not a git repository/);
    assert.equal(tree.roots[0]?.files[0]?.local, false);
    assert.deepEqual(tree.roots[1]?.files, [{ path: "note.md", title: "Note", local: false }]);
    assert.deepEqual(calls, [["README.md"]], "one run per repo, never for the Project vault");
    const body = await reader.file("app", "README.md").catch(() => undefined);
    assert.equal(body, undefined, "the root id is the folder name, not app");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});

test("file: reads a listed doc with its title; 413 past 1 MiB", async () => {
  const dir = await tmp();
  try {
    await put(dir, "docs/a.md", "---\ntitle: T\n---\nbody\n");
    await put(dir, "docs/big.md", "x".repeat(MAX_DOC_BYTES + 1));
    const reader = docsReader({ roots: () => [repoRoot(dir)], git: noGit });
    assert.deepEqual(await reader.file("app", "docs/a.md"), {
      root: "app",
      path: "docs/a.md",
      title: "T",
      content: "---\ntitle: T\n---\nbody\n",
      local: false,
    });
    await assert.rejects(reader.file("app", "docs/big.md"), { status: 413, code: "too_large" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("path checks: each bad path is 400 invalid_path, unknown root 404, unlisted 404", async () => {
  const dir = await tmp();
  const outside = await tmp();
  try {
    await put(dir, "docs/a.md", "# a\n");
    await put(dir, "docs/.hidden/b.md", "# b\n");
    await put(dir, "src/c.md", "# c\n");
    await put(dir, "docs/x.txt", "x");
    await put(outside, "secret.md", "# secret\n");
    await symlink(join(outside, "secret.md"), join(dir, "docs", "link.md"));
    const reader = docsReader({ roots: () => [repoRoot(dir)], git: noGit });
    for (const bad of [
      "../outside.md",
      "docs/../../x.md",
      "/etc/passwd.md",
      `${outside}/secret.md`,
      "docs/x.txt",
      "docs/.hidden/b.md",
      "./docs/a.md",
      "docs//a.md",
      "docs\\a.md",
      "docs/a\u0000.md",
      "",
    ]) {
      await assert.rejects(reader.file("app", bad), { status: 400, code: "invalid_path" }, bad);
    }
    await assert.rejects(reader.file("nope", "docs/a.md"), { status: 404, code: "unknown_root" });
    await assert.rejects(reader.file(null, "docs/a.md"), { status: 404, code: "unknown_root" });
    await assert.rejects(reader.file("app", "docs/link.md"), { status: 404, code: "not_found" });
    await assert.rejects(reader.file("app", "src/c.md"), { status: 404, code: "not_found" });
    await assert.rejects(reader.file("app", "docs/missing.md"), { status: 404, code: "not_found" });
    assert.equal(checkDocPath("docs/a.MDX"), "docs/a.MDX");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("search: title hits above text hits, working repo first, then repos, then the vault", async () => {
  const one = await tmp();
  const two = await tmp();
  const vault = await tmp();
  try {
    await put(
      one,
      "docs/z.md",
      `# Zeta\n${"pad ".repeat(40)}the needle sits here${" tail".repeat(40)}\n`,
    );
    await put(two, "README.md", "# Needle guide\nnothing\n");
    await put(one, "README.md", "# Other\nno match\n");
    await put(vault, "needle-note.md", "plain\n");
    await put(vault, "plain.md", "a NEEDLE in caps\n");
    await put(one, "docs/huge.md", `# Needle huge\n${"x".repeat(MAX_DOC_BYTES)}`);
    const reader = docsReader({
      roots: () => [
        repoRoot(one, "one"),
        repoRoot(two, "two"),
        { id: "vault", name: "vault", kind: "vault", dir: vault },
      ],
      git: noGit,
    });
    const hits = await reader.search("  needle ");
    assert.deepEqual(
      hits.map((h) => [h.root, h.path, h.match]),
      [
        ["two", "README.md", "title"],
        ["vault", "needle-note.md", "title"],
        ["one", "docs/z.md", "text"],
        ["vault", "plain.md", "text"],
      ],
    );
    const snippet = hits[2]?.snippet ?? "";
    assert.match(snippet, /the needle sits here/);
    assert.ok(snippet.length <= 122, `snippet is about 120 characters, got ${snippet.length}`);
    assert.ok(snippet.startsWith("…") && snippet.endsWith("…"));
  } finally {
    for (const d of [one, two, vault]) await rm(d, { recursive: true, force: true });
  }
});

test("search: at most 50 hits; empty, blank or over-200-character q is 400 invalid_query", async () => {
  const dir = await tmp();
  try {
    for (let n = 0; n < 60; n++) await put(dir, `docs/n${String(n).padStart(2, "0")}.md`, "hit\n");
    const reader = docsReader({ roots: () => [repoRoot(dir)], git: noGit });
    assert.equal((await reader.search("hit")).length, 50);
    for (const q of [undefined, null, "", "   ", "x".repeat(201)]) {
      await assert.rejects(reader.search(q), { status: 400, code: "invalid_query" });
    }
    assert.equal((await reader.search("x".repeat(200))).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
