import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { projectRoutes } from "../project/routes.ts";
import { startDaemon } from "../server/daemon.ts";
import { docsReader, docsRoots } from "./docs.ts";
import { docsRoutes } from "./routes.ts";

async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), text);
}

/** One Project `demo` with one repo and its vault, served through projectRoutes. */
async function withProject(body: (url: string, repo: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "harnessd-docs-routes-"));
  const repo = join(base, "app");
  const project = join(base, "project");
  const outside = join(base, "outside");
  await put(repo, "README.md", "# App readme\n");
  await put(repo, "docs/research/note.md", "# Research\nfind the marker here\n");
  await put(repo, "docs/.private/x.md", "# hidden\n");
  await put(project, "vault/idea.md", "# Idea\n[[note]]\n");
  await put(outside, "secret.md", "# secret\n");
  await symlink(join(outside, "secret.md"), join(repo, "docs", "escape.md"));
  const routes = docsRoutes(
    docsReader({
      roots: () => docsRoots({ repos: [repo], projectDir: project }),
      git: async () => new Set(["README.md"]),
    }),
  );
  const daemon = await startDaemon({
    routes: projectRoutes({
      templates: routes,
      projects: () => [{ name: "demo", routes }],
      legacy: () => undefined,
      list: () => [],
    }),
  });
  try {
    await body(daemon.url, repo);
  } finally {
    await daemon.close();
    await rm(base, { recursive: true, force: true });
  }
}

async function get(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("GET docs answers the tree in the scoped and the one-Project unscoped form", async () => {
  await withProject(async (url) => {
    for (const path of ["/api/projects/demo/docs", "/api/docs"]) {
      const { status, body } = await get(`${url}${path}`);
      assert.equal(status, 200, path);
      const roots = body.roots as Array<{ id: string; kind: string; files: unknown[] }>;
      assert.deepEqual(
        roots.map((r) => [r.id, r.kind]),
        [
          ["app", "repo"],
          ["vault", "vault"],
        ],
      );
      assert.deepEqual(roots[0]?.files, [{ path: "README.md", title: "App readme", local: true }]);
    }
  });
});

test("GET docs/file reads a doc; the path checks answer 400, 404 and unknown_project", async () => {
  await withProject(async (url) => {
    const file = (root: string, path: string, project = "demo") =>
      `${url}/api/projects/${project}/docs/file?root=${root}&path=${path}`;
    const ok = await get(file("app", "docs/research/note.md"));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.title, "Research");
    assert.equal(ok.body.local, false);
    const vault = await get(file("vault", "idea.md"));
    assert.equal(vault.body.content, "# Idea\n[[note]]\n");
    const cases: Array<[string, number, string]> = [
      [file("app", "../outside/secret.md"), 400, "invalid_path"],
      [file("app", "%2e%2e/outside/secret.md"), 400, "invalid_path"],
      [file("app", "docs/%2E%2E/%2E%2E/outside/secret.md"), 400, "invalid_path"],
      [file("app", encodeURIComponent("/etc/hosts.md")), 400, "invalid_path"],
      [file("app", "docs/research/note.txt"), 400, "invalid_path"],
      [file("app", "docs/.private/x.md"), 400, "invalid_path"],
      [file("app", "docs/escape.md"), 404, "not_found"],
      [file("nope", "README.md"), 404, "unknown_root"],
      [file("app", "README.md", "ghost"), 404, "unknown_project"],
    ];
    for (const [target, status, code] of cases) {
      const { status: got, body } = await get(target);
      assert.equal(got, status, target);
      assert.equal(body.error, code, target);
    }
  });
});

test("GET docs/search finds by text and refuses an empty query", async () => {
  await withProject(async (url) => {
    const ok = await get(`${url}/api/projects/demo/docs/search?q=MARKER`);
    assert.equal(ok.status, 200);
    assert.deepEqual(
      (ok.body.hits as Array<{ path: string; match: string }>).map((h) => [h.path, h.match]),
      [["docs/research/note.md", "text"]],
    );
    const empty = await get(`${url}/api/docs/search?q=%20`);
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, "invalid_query");
  });
});
