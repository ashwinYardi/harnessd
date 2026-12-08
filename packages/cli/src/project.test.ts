import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { findProjectForRepo, projectDir, writeDaemonInfo } from "@harnessd/daemon";
import { parseAddArgs, parseConnectArgs, runProject } from "./project.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harnessd-project-cli-")));
  roots.push(root);
  const home = join(root, "home");
  const repoA = join(root, "repos", "a");
  const repoB = join(root, "repos", "b");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  return { root, home, repoA, repoB, env: { HARNESSD_HOME: home } };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

test("parseAddArgs takes a name and one or more --repo paths", () => {
  assert.deepEqual(parseAddArgs(["app", "--repo", "a", "--repo", "b"]), {
    name: "app",
    repos: ["a", "b"],
  });
  assert.equal(parseAddArgs([]), "expected a Project name");
  assert.equal(parseAddArgs(["-x"]), "expected a Project name");
  assert.equal(parseAddArgs(["app"]), "at least one --repo is required");
  assert.equal(parseAddArgs(["app", "--repo"]), "--repo: expected a path");
  assert.equal(parseAddArgs(["app", "--repo", "a", "extra"]), 'unexpected argument "extra"');
});

test("project add creates the Project and project list prints it", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", "repos/a", "--repo", "repos/b"], {
      ...c.io,
      cwd: f.root,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
    0,
  );
  assert.deepEqual(c.err, []);
  assert.match(c.out[0] ?? "", /Created Project "app"/);
  const dir = projectDir(f.home, "app");
  const text = await readFile(join(dir, "config.toml"), "utf8");
  assert.match(text, new RegExp(`repos = \\["${f.repoA}", "${f.repoB}"\\]`));
  assert.equal((await stat(join(dir, "vault"))).isDirectory(), true);
  assert.equal((await stat(join(dir, "state"))).isDirectory(), true);
  assert.equal((await stat(join(dir, "coordinator"))).isDirectory(), true);

  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`app  ${f.repoA} ${f.repoB}`]);
  assert.deepEqual(list.err, []);
});

test("project list is empty and exits 0 with no Projects", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(await runProject(["list"], { ...c.io, env: f.env }), 0);
  assert.deepEqual(c.out, []);
  assert.deepEqual(c.err, []);
});

test("project list prints Projects in name order", async () => {
  const f = await fixture();
  for (const [name, repo] of [
    ["beta", f.repoB],
    ["alpha", f.repoA],
  ] as const) {
    const c = capture();
    assert.equal(
      await runProject(["add", name, "--repo", repo], {
        ...c.io,
        env: f.env,
        gitRoot: async (dir: string) => dir,
      }),
      0,
    );
  }
  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`alpha  ${f.repoA}`, `beta  ${f.repoB}`]);
});

test("a missing name, a missing repo or a bad name is a usage error and writes nothing", async () => {
  const f = await fixture();
  for (const args of [["add"], ["add", "app"], ["add", "Bad Name", "--repo", f.repoA]]) {
    const c = capture();
    assert.equal(
      await runProject(args, { ...c.io, env: f.env, gitRoot: async (dir: string) => dir }),
      2,
      args.join(" "),
    );
    assert.equal(c.err.length, 2);
  }
  assert.equal(
    await stat(join(f.home, "projects")).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test("an existing name exits 1 and leaves the Project as it was", async () => {
  const f = await fixture();
  const first = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", f.repoA], {
      ...first.io,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
    0,
  );
  const before = await readFile(join(projectDir(f.home, "app"), "config.toml"), "utf8");
  const again = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", f.repoB], {
      ...again.io,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
    1,
  );
  assert.equal(again.err.length, 1);
  assert.match(again.err[0] ?? "", /Project "app" already exists/);
  assert.equal(await readFile(join(projectDir(f.home, "app"), "config.toml"), "utf8"), before);
});

test("a repo listed in another Project exits 1 and writes nothing", async () => {
  const f = await fixture();
  const first = capture();
  assert.equal(
    await runProject(["add", "alpha", "--repo", f.repoA], {
      ...first.io,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
    0,
  );
  const second = capture();
  assert.equal(
    await runProject(["add", "beta", "--repo", f.repoA], {
      ...second.io,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
    1,
  );
  assert.equal(second.err.length, 1);
  assert.match(second.err[0] ?? "", /already listed in Project "alpha"/);
  assert.equal(
    await stat(projectDir(f.home, "beta")).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test("a path that is not a git work tree exits 1 and writes nothing", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(await runProject(["add", "app", "--repo", f.repoA], { ...c.io, env: f.env }), 1);
  assert.equal(c.err.length, 1);
  assert.match(c.err[0] ?? "", /is not a git work tree/);
  assert.equal(
    await stat(projectDir(f.home, "app")).then(
      () => true,
      () => false,
    ),
    false,
  );
});

function gitInit(dir: string): void {
  execFileSync("git", ["init", "-q", dir]);
}

test("a --repo subdirectory stores the worktree root, and the lookup from the root finds it", async () => {
  const f = await fixture();
  gitInit(f.repoA);
  const sub = join(f.repoA, "packages", "x");
  await mkdir(sub, { recursive: true });
  const c = capture();
  assert.equal(await runProject(["add", "app", "--repo", sub], { ...c.io, env: f.env }), 0);
  assert.deepEqual(c.err, []);
  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`app  ${f.repoA}`]);
  assert.equal((await findProjectForRepo(f.home, f.repoA))?.name, "app");
});

test("a --repo symlink stores the real worktree root, and the lookup from the root finds it", async () => {
  const f = await fixture();
  gitInit(f.repoA);
  const link = join(f.root, "link-a");
  await symlink(f.repoA, link);
  const c = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", link, "--repo", f.repoA], { ...c.io, env: f.env }),
    0,
  );
  assert.deepEqual(c.err, []);
  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`app  ${f.repoA}`]);
  assert.equal((await findProjectForRepo(f.home, f.repoA))?.name, "app");
});

test("two concurrent adds of one repo: exactly one wins, the other exits 1", async () => {
  const f = await fixture();
  const a = capture();
  const b = capture();
  const codes = await Promise.all([
    runProject(["add", "alpha", "--repo", f.repoA], {
      ...a.io,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
    runProject(["add", "beta", "--repo", f.repoA], {
      ...b.io,
      env: f.env,
      gitRoot: async (dir: string) => dir,
    }),
  ]);
  assert.deepEqual([...codes].sort(), [0, 1]);
  const loser = codes[0] === 1 ? a : b;
  assert.equal(loser.err.length, 1);
  assert.match(loser.err[0] ?? "", /already listed in Project/);
  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.equal(list.out.length, 1);
});

test("a worktree root whose name ends in a space is stored and listed unchanged (review R2)", async () => {
  const f = await fixture();
  const repo = join(f.root, "repos", "spaced ");
  await mkdir(repo, { recursive: true });
  gitInit(repo);
  const c = capture();
  assert.equal(await runProject(["add", "app", "--repo", repo], { ...c.io, env: f.env }), 0);
  assert.deepEqual(c.err, []);
  const list = capture();
  assert.equal(await runProject(["list"], { ...list.io, env: f.env }), 0);
  assert.deepEqual(list.out, [`app  ${repo}`]);
  assert.equal((await findProjectForRepo(f.home, repo))?.name, "app");
});

test("a git root that does not exist as printed is not a git work tree, and nothing is written", async () => {
  const f = await fixture();
  const c = capture();
  assert.equal(
    await runProject(["add", "app", "--repo", f.repoA], {
      ...c.io,
      env: f.env,
      gitRoot: async (dir: string) => `${dir} `,
    }),
    1,
  );
  assert.match(c.err[0] ?? "", /is not a git work tree/);
  assert.equal(await stat(projectDir(f.home, "app")).catch(() => null), null);
});

test("parseConnectArgs takes a name and exactly one key source, never a key value", () => {
  assert.deepEqual(parseConnectArgs(["app", "--key-stdin"]), {
    name: "app",
    key: { stdin: true },
  });
  assert.deepEqual(parseConnectArgs(["app", "--key-ref", "env:LINEAR_KEY"]), {
    name: "app",
    key: { ref: "env:LINEAR_KEY" },
  });
  assert.equal(parseConnectArgs(["app"]), "give --key-stdin or --key-ref");
  assert.equal(
    parseConnectArgs(["app", "--key-stdin", "--key-ref", "env:X"]),
    "use either --key-stdin or --key-ref",
  );
  assert.equal(parseConnectArgs(["app", "--key-ref"]), "--key-ref: expected a reference");
  assert.equal(parseConnectArgs(["app", "--key", "secret"]), 'unexpected argument "--key"');
});

async function daemonHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "harnessd-project-connect-"));
  roots.push(home);
  await writeDaemonInfo(home, {
    url: "http://127.0.0.1:4747",
    pid: 1,
    startedAt: "2026-12-06T10:00:00.000Z",
  });
  return home;
}

function connectIO(options: {
  home: string;
  stdin?: Readable;
  env?: NodeJS.ProcessEnv;
  exec?: (command: string, args: readonly string[]) => Promise<string>;
  calls: Array<{ url: string; body: unknown }>;
  status?: number;
}) {
  const out: string[] = [];
  const err: string[] = [];
  const fetched = options.calls;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    fetched.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(
      JSON.stringify(options.status === undefined ? { ok: true } : { error: "x" }),
      {
        status: options.status ?? 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  return {
    out,
    err,
    io: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      env: { HARNESSD_HOME: options.home, ...options.env },
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      ...(options.exec === undefined ? {} : { exec: options.exec }),
      fetch: fetchImpl,
    },
  };
}

test("connect-linear reads the key from stdin and posts it to the Project secret route (MET-460)", async () => {
  const home = await daemonHome();
  const calls: Array<{ url: string; body: unknown }> = [];
  const c = connectIO({ home, calls, stdin: Readable.from(["lin_api_project\n"]) });
  assert.equal(await runProject(["connect-linear", "app", "--key-stdin"], c.io), 0);
  assert.deepEqual(calls, [
    {
      url: "http://127.0.0.1:4747/api/projects/app/secrets/linear.api_key",
      body: { value: "lin_api_project" },
    },
  ]);
  assert.equal(c.out.join("\n").includes("lin_api_project"), false, "the key is never printed");
  assert.equal(c.err.join("\n").includes("lin_api_project"), false);
});

test("connect-linear takes --key-ref env:NAME and op://, never the value in argv (MET-460)", async () => {
  const home = await daemonHome();
  const calls: Array<{ url: string; body: unknown }> = [];
  const env = connectIO({
    home,
    calls,
    env: { LINEAR_PROJECT_KEY: "lin_api_from_env" },
  });
  assert.equal(
    await runProject(["connect-linear", "app", "--key-ref", "env:LINEAR_PROJECT_KEY"], env.io),
    0,
  );
  assert.deepEqual(calls[0]?.body, { value: "lin_api_from_env" });

  const opCalls: Array<{ url: string; body: unknown }> = [];
  const seen: string[] = [];
  const op = connectIO({
    home,
    calls: opCalls,
    exec: async (command, args) => {
      seen.push(`${command} ${args.join(" ")}`);
      return "lin_api_from_op\n";
    },
  });
  assert.equal(
    await runProject(["connect-linear", "app", "--key-ref", "op://vault/item/field"], op.io),
    0,
  );
  assert.deepEqual(seen, ["op read op://vault/item/field"]);
  assert.deepEqual(opCalls[0]?.body, { value: "lin_api_from_op" });
});

test("connect-linear with no daemon exits 1 with 'start harnessd run first' (MET-460)", async () => {
  const home = await mkdtemp(join(tmpdir(), "harnessd-project-nodaemon-"));
  roots.push(home);
  const c = connectIO({ home, calls: [], stdin: Readable.from(["lin_api_project"]) });
  assert.equal(await runProject(["connect-linear", "app", "--key-stdin"], c.io), 1);
  assert.match(c.err.join("\n"), /start harnessd run first/);
});

test("connect-linear refuses a usage error before it reads anything (MET-460)", async () => {
  const home = await daemonHome();
  const calls: Array<{ url: string; body: unknown }> = [];
  const c = connectIO({ home, calls });
  assert.equal(await runProject(["connect-linear", "app"], c.io), 2);
  assert.deepEqual(calls, []);
});

test("connect-linear with an empty stdin key says the key is empty and posts nothing (MET-461 QA C1)", async () => {
  const home = await daemonHome();
  const calls: Array<{ url: string; body: unknown }> = [];
  const c = connectIO({ home, calls, stdin: Readable.from([]) });
  assert.equal(await runProject(["connect-linear", "docs-site", "--key-stdin"], c.io), 1);
  assert.match(c.err.join("\n"), /the key is empty/);
  assert.deepEqual(calls, []);
});
