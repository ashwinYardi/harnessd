import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { type Exec, type ExecResult, execFile } from "../status/detect.ts";
import { createSelfUpdater, createUpdateApplier } from "./apply.ts";

const from = "a".repeat(40);
const to = "b".repeat(40);
const STASH = "c".repeat(40);
const now = new Date("2026-11-21T00:00:00Z");

async function fixture(
  t: TestContext,
  options: {
    fail?: string;
    dirty?: "before" | "after staging";
    changes?: string;
    popConflict?: boolean;
    corepack?: boolean;
    operationDuringStage?: boolean;
    useLoopAdapter?: boolean;
    origin?: string;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "harnessd-apply-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installRoot = join(root, "install");
  await mkdir(installRoot);
  const nodeDir = dirname(process.execPath);
  const pnpm = join(nodeDir, "pnpm");
  const calls: string[] = [];
  let head = from;
  let failedOnce = false;
  let staged: string | undefined;
  let pops = 0;
  const exec: Exec = async (cmd, args, opts) => {
    assert.equal(opts?.env?.PATH?.split(delimiter)[0], nodeDir);
    const cwd = opts?.cwd === installRoot ? "install" : "stage";
    const command = [cmd, ...args].join(" ");
    const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
    if (args.includes("status")) {
      if (options.changes !== undefined) return ok(options.changes);
      const dirty = options.dirty === "before" || (options.dirty === "after staging" && staged);
      return ok(dirty ? " M README.md\n" : "");
    }
    if (args[0] === "diff" && args.includes("--diff-filter=U")) return ok("AGENTS.md\n");
    if (args[0] === "merge-base") return ok();
    if (args[0] === "symbolic-ref") return ok("refs/heads/main\n");
    if (args[0] === "rev-parse") {
      if (args.includes("refs/stash")) return ok(STASH);
      if (args.includes("--git-path")) return ok(join(root, args.at(-1) ?? ""));
      return ok(args.at(-1)?.startsWith("HEAD") ? head : (options.origin ?? to));
    }
    if (args[0] === "worktree" && args[1] === "add") {
      staged = args[3];
      calls.push(`stage ${args[4]}`);
      if (options.operationDuringStage) await writeFile(join(root, "MERGE_HEAD"), to);
      return ok();
    }
    if (args[0] === "worktree" && args[1] === "remove") {
      assert.deepEqual(args, ["worktree", "remove", "--force", staged]);
      calls.push("remove stage");
      return ok();
    }
    if (args[0] === "stash" && args[1] === "pop" && options.popConflict && pops++ === 0) {
      calls.push(`${cwd}: ${command}`);
      return {
        code: 1,
        stdout: "",
        stderr: "CONFLICT (content): Merge conflict in AGENTS.md",
      };
    }
    const call = `${cwd}: ${command}`;
    calls.push(call);
    if (!failedOnce && call === options.fail) {
      failedOnce = true;
      return {
        code: 1,
        stdout: "build output",
        stderr: Array.from({ length: 21 }, (_, i) => `line ${i + 1}`).join("\n"),
      };
    }
    if (args[0] === "merge") head = to;
    if (args[0] === "reset") head = from;
    return ok();
  };
  const applyOptions = {
    installRoot,
    defaultBranch: "main",
    uid: 501,
    tempDir: root,
    now: () => now,
    exec,
    isExecutable: async (path: string) => !options.corepack && path === pnpm,
    async writePending(record: { from: string; to: string; at: string }) {
      assert.deepEqual(record, { from, to, at: now.toISOString() });
      calls.push("write pending");
      if (options.fail === "write pending") throw new Error("Cannot save state.");
    },
  };
  const updater = options.useLoopAdapter
    ? createSelfUpdater({ ...applyOptions, checkForUpdate: async () => ({ from, to }) })
    : undefined;
  const target = updater ? await updater.checkForUpdate() : { from, to };
  assert.ok(target);
  const result = await (updater?.applyUpdate ?? createUpdateApplier(applyOptions))(target);
  if (staged !== undefined) await assert.rejects(access(dirname(staged)), { code: "ENOENT" });
  return { result, calls, head, pnpm, installRoot };
}

/** The new build runs `harnessd sync` through the service's Node before the restart. */
function syncCall(installRoot: string): string {
  const bin = join(installRoot, "packages", "cli", "dist", "bin.js");
  return `install: ${process.execPath} ${bin} sync ${installRoot}`;
}

test("a staged build must pass before the install changes and the service restarts", async (t) => {
  const { result, calls, head, pnpm, installRoot } = await fixture(t);
  assert.deepEqual(result, { status: "restarted" });
  assert.equal(head, to);
  assert.deepEqual(calls, [
    `stage ${to}`,
    `stage: ${pnpm} install --frozen-lockfile`,
    `stage: ${pnpm} build`,
    "remove stage",
    `install: git merge --ff-only --no-overwrite-ignore ${to}`,
    `install: ${pnpm} install --frozen-lockfile`,
    `install: ${pnpm} build`,
    syncCall(installRoot),
    "write pending",
    "install: launchctl kickstart -k gui/501/dev.harnessd.daemon",
  ]);
});

for (const [step, args] of [
  ["install", "install --frozen-lockfile"],
  ["build", "build"],
] as const) {
  test(`a failed staged ${step} leaves the install commit in place and removes the worktree`, async (t) => {
    const pnpm = join(dirname(process.execPath), "pnpm");
    const { result, calls, head } = await fixture(t, { fail: `stage: ${pnpm} ${args}` });
    assert.deepEqual(result, {
      status: "failed",
      step,
      error: `${step}: ${Array.from({ length: 20 }, (_, i) => `line ${i + 2}`).join("\n")}`,
    });
    assert.equal(head, from);
    assert.equal(calls.at(-1), "remove stage");
    assert.ok(calls.every((call) => !call.startsWith("install:") && call !== "write pending"));
  });
}

test("a failed in-place build restores the old commit without a restart", async (t) => {
  const pnpm = join(dirname(process.execPath), "pnpm");
  const { result, calls, head } = await fixture(t, { fail: `install: ${pnpm} build` });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" && result.step, "build");
  assert.equal(head, from);
  assert.deepEqual(calls.slice(-3), [
    `install: ${pnpm} install --frozen-lockfile`,
    `install: ${pnpm} build`,
    `install: git reset --keep ${from}`,
  ]);
  assert.ok(calls.every((call) => !call.includes("kickstart") && call !== "write pending"));
});

test("a failed in-place build with kept changes rolls back and puts the changes back", async (t) => {
  const pnpm = join(dirname(process.execPath), "pnpm");
  const { result, calls, head } = await fixture(t, {
    changes: " M AGENTS.md\n",
    fail: `install: ${pnpm} build`,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" && result.step, "build");
  assert.equal(head, from, "the install clone is back on the old commit");
  assert.ok(calls.includes(`install: git reset --hard ${from}`));
  assert.ok(
    calls.includes(`install: git stash apply ${STASH}`),
    "the kept change is applied again",
  );
  assert.ok(calls.every((call) => !call.includes("kickstart") && call !== "write pending"));
});

for (const dirty of ["before", "after staging"] as const) {
  test(`local changes found ${dirty} block any change to the install clone`, async (t) => {
    const { result, calls, head } = await fixture(t, { dirty });
    assert.deepEqual(result, {
      status: "failed",
      step: "pull",
      error: "pull: Local changes in the install clone:\nREADME.md",
    });
    assert.equal(head, from);
    assert.ok(calls.every((call) => !call.startsWith("install:") && call !== "write pending"));
    if (dirty === "before") assert.deepEqual(calls, []);
    else assert.equal(calls.at(-1), "remove stage");
  });
}

test("keeps harnessd-written changes with a named stash, then syncs before the restart", async (t) => {
  const { result, calls, head, installRoot } = await fixture(t, {
    changes: " M AGENTS.md\n M .harnessd/config.toml\n?? .harnessd/vault/notes.md\n",
  });
  assert.deepEqual(result, { status: "restarted" });
  assert.equal(head, to);
  const stash = calls.findIndex((call) =>
    call.endsWith("git stash push -m harnessd self-update aaaaaaa"),
  );
  const merge = calls.findIndex((call) => call.includes("git merge --ff-only"));
  const pop = calls.findIndex((call) => call.endsWith("git stash pop"));
  const sync = calls.indexOf(syncCall(installRoot));
  const kick = calls.findIndex((call) => call.includes("kickstart"));
  assert.ok(stash >= 0, "the tracked kept changes are stashed");
  assert.ok(stash < merge, "stashed before the fast-forward");
  assert.ok(merge < pop, "popped after the fast-forward");
  assert.ok(pop < sync && sync < kick, "sync runs after the build and before the restart");
  assert.ok(!calls.some((call) => call.includes("stash drop")), "the stash is never dropped");
});

test("a stash pop conflict rolls back, keeps the stash and ends blocked", async (t) => {
  const { result, calls, head } = await fixture(t, {
    changes: " M AGENTS.md\n",
    popConflict: true,
  });
  assert.deepEqual(result, {
    status: "blocked",
    reason: "Local changes conflict with the update: AGENTS.md.",
  });
  assert.equal(head, from);
  assert.equal(
    calls.filter((call) => call.endsWith("git stash pop")).length,
    2,
    "the change is popped again on the old commit",
  );
  assert.ok(calls.includes(`install: git reset --hard ${from}`));
  assert.ok(calls.every((call) => !call.includes("kickstart") && call !== "write pending"));
  assert.ok(!calls.some((call) => call.includes("stash drop")), "the stash is never dropped");
});

test("Corepack runs pnpm when PATH has no pnpm executable", async (t) => {
  const { result, calls } = await fixture(t, { corepack: true });
  assert.deepEqual(result, { status: "restarted" });
  const corepack = join(dirname(process.execPath), "corepack");
  assert.ok(calls.includes(`stage: ${corepack} pnpm install --frozen-lockfile`));
  assert.ok(calls.includes(`install: ${corepack} pnpm build`));
});

test("a failed fast-forward does not build in place or restart the service", async (t) => {
  const { result, calls, head } = await fixture(t, {
    fail: `install: git merge --ff-only --no-overwrite-ignore ${to}`,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" && result.step, "pull");
  assert.equal(head, from);
  assert.equal(calls.at(-1), `install: git merge --ff-only --no-overwrite-ignore ${to}`);
});

test("a moved origin commit is a stale target: nothing changes and the result is stale", async (t) => {
  const { result, calls, head } = await fixture(t, { origin: "d".repeat(40) });
  assert.deepEqual(result, {
    status: "stale",
    reason: "The origin commit changed after the update check.",
  });
  assert.equal(head, from);
  assert.ok(calls.every((call) => !call.includes("kickstart") && !call.includes("merge --ff")));
});

test("a failed state write restores the old build and prevents a restart", async (t) => {
  const { result, calls, head } = await fixture(t, { fail: "write pending" });
  assert.deepEqual(result, {
    status: "failed",
    step: "restart",
    error: "restart: Cannot save state.",
  });
  assert.equal(head, from);
  assert.ok(calls.includes(`install: git reset --keep ${from}`));
  assert.ok(calls.every((call) => !call.includes("kickstart")));
});

test("a Git operation started during staging blocks the fast-forward", async (t) => {
  const { result, calls, head } = await fixture(t, { operationDuringStage: true });
  assert.deepEqual(result, {
    status: "failed",
    step: "pull",
    error: "pull: A Git operation is in progress in the install clone (MERGE_HEAD).",
  });
  assert.equal(head, from);
  assert.equal(calls.at(-1), "remove stage");
});

test("a failed kickstart reports failure and restores the old build", async (t) => {
  const { result, calls, head } = await fixture(t, {
    fail: "install: launchctl kickstart -k gui/501/dev.harnessd.daemon",
  });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" && result.step, "restart");
  assert.equal(head, from);
  assert.ok(calls.indexOf("write pending") < calls.findIndex((call) => call.includes("kickstart")));
  assert.ok(calls.includes(`install: git reset --keep ${from}`));
});

test("a failed in-place build restores artifacts and preserves edits made during the build", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-apply-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function git(...args: string[]) {
    const result = await execFile("git", args, { cwd: root });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  }
  await git("init", "-b", "main");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
  await writeFile(join(root, ".gitignore"), "dist/\nnode_modules/\n.turbo/\n");
  await writeFile(join(root, "source"), "old");
  await git("add", ".");
  await git("commit", "-m", "old");
  const from = await git("rev-parse", "HEAD");
  await writeFile(join(root, "source"), "new");
  await git("commit", "-am", "new");
  const to = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", to);
  await git("reset", "--hard", from);

  const artifact = join(root, "dist", "daemon.js");
  const dependency = join(root, "node_modules", "dependency");
  for (const path of [artifact, dependency]) {
    await mkdir(dirname(path));
    await writeFile(path, "old");
  }
  let kicks = 0;
  let builds = 0;
  const apply = createUpdateApplier({
    installRoot: root,
    defaultBranch: "main",
    uid: 501,
    isExecutable: async () => true,
    writePending: async () => assert.fail("A failed build cannot write pending state."),
    async exec(cmd, args, options) {
      if (cmd === "git") return execFile(cmd, args, options);
      if (cmd === "launchctl") kicks++;
      if (options?.cwd !== root) return { code: 0, stdout: "", stderr: "" };
      const path = args[0] === "install" ? dependency : artifact;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "partial");
      if (args[0] === "build") {
        if (++builds === 1) await writeFile(join(root, "source"), "local edit");
        return { code: 1, stdout: "", stderr: "Disk write failed." };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const result = await apply({ from, to });
  assert.equal(result.status, "failed");
  assert.equal(kicks, 0);
  assert.equal(builds, 1);
  assert.equal(await readFile(join(root, "source"), "utf8"), "local edit");
  assert.equal(await readFile(artifact, "utf8"), "old");
  assert.equal(await readFile(dependency, "utf8"), "old");
});

test("the loop adapter reports applied after the commit is built and restart is requested", async (t) => {
  const { result, calls, head } = await fixture(t, { useLoopAdapter: true });
  assert.deepEqual(result, { status: "applied" });
  assert.equal(head, to);
  assert.deepEqual(calls.slice(-2), [
    "write pending",
    "install: launchctl kickstart -k gui/501/dev.harnessd.daemon",
  ]);
});
