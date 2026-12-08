import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProject } from "../config/project.ts";
import {
  createQueueClaims,
  createTeamAliases,
  originSlug,
  planProjectLoops,
  projectLoopSpec,
  projectRepos,
  repoNames,
  sameQueue,
  sharedSourceOwners,
} from "./loops.ts";

test("the plan uses the legacy cwd only when there are no Projects", async (t) => {
  const globalDir = await mkdtemp(join(tmpdir(), "harnessd-project-loops-"));
  t.after(() => rm(globalDir, { recursive: true, force: true }));
  const repoDir = join(globalDir, "cwd");
  const lines: string[] = [];
  const options = { globalDir, repoDir, log: (line: string) => lines.push(line) };
  assert.deepEqual(await planProjectLoops(options), [{ name: "cwd", repoDir }]);

  const later = join(globalDir, "later");
  const first = join(globalDir, "first");
  const other = join(globalDir, "other");
  const beta = await createProject({ globalDir, name: "beta", repos: [later] });
  const alpha = await createProject({ globalDir, name: "alpha", repos: [first, other] });

  assert.deepEqual(await planProjectLoops(options), [
    { name: "alpha", repoDir: first, projectDir: alpha.dir, repos: [first, other] },
    { name: "beta", repoDir: later, projectDir: beta.dir, repos: [later] },
  ]);
  assert.deepEqual(lines, []);
});

test("projectLoopSpec: a live-added Project works in its first repo; one with no repo runs no loop (MET-409)", () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  assert.deepEqual(
    projectLoopSpec({ name: "app", dir: "/home/projects/app", repos: ["/w/a", "/w/b"] }, log),
    { name: "app", repoDir: "/w/a", projectDir: "/home/projects/app", repos: ["/w/a", "/w/b"] },
  );
  assert.equal(
    projectLoopSpec({ name: "none", dir: "/home/projects/none", repos: [] }, log),
    undefined,
  );
  assert.deepEqual(lines, ["none: lists no repo, so it runs no loop"]);
});

test("the repo name list uses folder names and -2, -3 for a shared base name (MET-454)", () => {
  assert.deepEqual(repoNames(["/w/api", "/w/web", "/other/api", "/third/api"]), [
    "api",
    "web",
    "api-2",
    "api-3",
  ]);
});

test("the origin slug reads a GitHub remote and refuses another host (MET-454)", () => {
  assert.equal(originSlug("git@github.com:Owner/Repo.git"), "owner/repo");
  assert.equal(originSlug("https://github.com/owner/repo"), "owner/repo");
  assert.equal(originSlug("ssh://git@github.com/owner/repo.git"), "owner/repo");
  assert.equal(originSlug("git@gitlab.com:owner/repo.git"), undefined);
});

test("each Project repo carries its name, absolute path and origin (MET-454)", async () => {
  const origins: Record<string, string> = {
    "/w/api": "git@github.com:acme/api.git",
    "/w/web": "https://github.com/acme/web",
    "/w/none": "",
  };
  const exec = async (_cmd: string, _args: readonly string[], options?: { cwd?: string }) => ({
    code: origins[options?.cwd ?? ""] ? 0 : 1,
    stdout: origins[options?.cwd ?? ""] ?? "",
    stderr: "",
  });
  assert.deepEqual(await projectRepos(["/w/api", "/w/web", "/w/none"], exec), [
    { name: "api", path: "/w/api", origin: "acme/api" },
    { name: "web", path: "/w/web", origin: "acme/web" },
    { name: "none", path: "/w/none" },
  ]);
});

test("a running Project owns its shared source, whatever its name (D-087)", () => {
  const key = '["met","test"]';
  // No loop runs: the first Project by name keeps the source.
  assert.deepEqual(
    sharedSourceOwners([
      { name: "b", key },
      { name: "a", key },
    ]),
    new Map([["b", "a"]]),
  );
  // b's loop runs: a, though first by name, waits for it.
  assert.deepEqual(
    sharedSourceOwners([
      { name: "a", key },
      { name: "b", key, active: true },
    ]),
    new Map([["a", "b"]]),
  );
  // A source with no key (markdown) never collides.
  assert.deepEqual(
    sharedSourceOwners([
      { name: "a", key: undefined },
      { name: "b", key, active: true },
    ]),
    new Map(),
  );
  // A Project whose own checks fail claims nothing, so it is no one's owner.
  assert.deepEqual(
    sharedSourceOwners([
      { name: "a", key, eligible: false },
      { name: "b", key },
    ]),
    new Map(),
  );
});

test("a refused Project is no one's owner, though its team may match both others", () => {
  // MET and OPS are two teams; an unknown id may be either. Not transitive.
  const may = (x: string, y: string) => x === y || x === "uuid" || y === "uuid";
  assert.deepEqual(
    sharedSourceOwners(
      [
        { name: "a", key: "met" },
        { name: "b", key: "uuid" },
        { name: "c", key: "ops" },
      ],
      may,
    ),
    new Map([["b", "a"]]),
  );
});

test("team aliases give a team key and its id one name", () => {
  const aliases = createTeamAliases();
  assert.equal(aliases.canonical("MET"), "met", "an unknown team keeps its own name");
  aliases.learn({ id: "Team-UUID", key: "MET" });
  assert.equal(aliases.canonical(" met "), "team-uuid");
  assert.equal(aliases.canonical("TEAM-UUID"), "team-uuid");
  assert.equal(aliases.canonical("OPS"), "ops");
});

const UUID_A = "00112233-4455-6677-8899-aabbccddeeff";
const UUID_B = "ffeeddcc-bbaa-9988-7766-554433221100";
const scope = (team: string, filter = "test") => ({ team: team.toLowerCase(), filter });

test("sameQueue: two keys or two ids that differ are two teams; an unknown key and id may be one", () => {
  const aliases = createTeamAliases();
  assert.equal(sameQueue(scope("MET"), scope("met"), aliases), true);
  assert.equal(sameQueue(scope("MET"), scope("MET", "other"), aliases), false);
  assert.equal(sameQueue(scope("MET"), scope("OPS"), aliases), false);
  assert.equal(sameQueue(scope(UUID_A), scope(UUID_B), aliases), false);
  // No check found either: harnessd cannot tell, so it keeps one owner.
  assert.equal(sameQueue(scope("MET"), scope(UUID_A), aliases), true);
  aliases.learn({ id: UUID_B, key: "MET" });
  assert.equal(sameQueue(scope("MET"), scope(UUID_B), aliases), true);
  // MET is UUID_B, so it is not UUID_A.
  assert.equal(sameQueue(scope("MET"), scope(UUID_A), aliases), false);
  // OPS is unknown, but UUID_B is MET, so OPS is not UUID_B.
  assert.equal(sameQueue(scope("OPS"), scope(UUID_B), aliases), false);
});

test("sameQueue: a project UUID and a project name may be one queue (MET-460 R1)", () => {
  const aliases = createTeamAliases();
  // Neither is known: harnessd cannot tell, so it keeps one owner.
  assert.equal(sameQueue(scope("OPS", UUID_A), scope("OPS", "atlas"), aliases), true);
  assert.equal(sameQueue(scope("OPS", UUID_A), scope("OPS", UUID_B), aliases), false);
  assert.equal(sameQueue(scope("OPS", "atlas"), scope("OPS", "beta"), aliases), false);
  assert.equal(sameQueue(scope("OPS", ""), scope("OPS", UUID_A), aliases), false);
  aliases.learnProject({ id: UUID_A, name: "Atlas" });
  assert.equal(sameQueue(scope("OPS", UUID_A.toUpperCase()), scope("OPS", "atlas"), aliases), true);
  // UUID_A is Atlas, so it is not Beta; Atlas is UUID_A, so it is not UUID_B.
  assert.equal(sameQueue(scope("OPS", UUID_A), scope("OPS", "beta"), aliases), false);
  assert.equal(sameQueue(scope("OPS", "atlas"), scope("OPS", UUID_B), aliases), false);
});

test("a claim by project UUID blocks a claim by name, and the reverse (MET-460 R1)", () => {
  const aliases = createTeamAliases();
  aliases.learnProject({ id: UUID_A, name: "Atlas" });
  const claims = createQueueClaims(aliases);
  assert.equal(claims.claim("sibling", scope("OPS", UUID_A)), undefined);
  assert.equal(claims.reserve("one", scope("OPS", "atlas")).owner, "sibling");
  claims.release("sibling");
  assert.equal(claims.claim("sibling", scope("OPS", "atlas")), undefined);
  assert.equal(claims.reserve("one", scope("OPS", UUID_A)).owner, "sibling");
  // With no learned facts, a UUID and a name still keep one owner.
  const unknown = createQueueClaims(createTeamAliases());
  assert.equal(unknown.claim("sibling", scope("OPS", UUID_B)), undefined);
  assert.equal(unknown.claim("one", scope("OPS", "atlas")), "sibling");
});

test("queue claims: one owner per queue until it releases, then the next Project claims it", () => {
  const aliases = createTeamAliases();
  aliases.learn({ id: UUID_A, key: "MET" });
  const claims = createQueueClaims(aliases);
  assert.equal(claims.claim("b", scope(UUID_A)), undefined);
  // a, first by name, is refused: b's running loop owns the queue, by key or by id.
  assert.equal(claims.claim("a", scope("MET")), "b");
  assert.equal(claims.owner("a", scope("MET")), "b");
  assert.equal(claims.claim("a", scope("MET", "other")), undefined, "another filter is free");
  claims.release("a");
  // Markdown has no queue and never collides.
  assert.equal(claims.claim("c", undefined), undefined);
  // b stops: its queue is free, and a claims it.
  claims.release("b");
  assert.equal(claims.owner("a", scope("MET")), undefined);
  assert.equal(claims.claim("a", scope("MET")), undefined);
  assert.equal(claims.claim("b", scope(UUID_A)), "a");
});

test("a reservation keeps the old claim until the source switch (MET-460 R2)", () => {
  const aliases = createTeamAliases();
  const claims = createQueueClaims(aliases);
  const old = scope("WEB", "");
  const next = scope("OPS", "atlas");
  assert.equal(claims.claim("one", old), undefined);

  const reserved = claims.reserve("one", next);
  assert.ok(reserved.reservation !== undefined);
  // The live loop keeps polling its old queue, so a sibling still cannot take it.
  assert.deepEqual(claims.current("one"), old);
  assert.equal(claims.claim("two", old), "one");
  // The reservation already keeps a sibling off the queue the adopt will switch to.
  assert.equal(claims.owner("two", next), "one");
  assert.equal(claims.claim("two", next), "one");

  // The switch replaces the old claim with the reserved one in one synchronous step.
  assert.equal(claims.commit(reserved.reservation), undefined);
  assert.deepEqual(claims.current("one"), next);
  assert.equal(claims.claim("two", old), undefined, "the old queue is free after the switch");
  assert.equal(claims.claim("three", next), "one");
});

test("releasing a reservation never drops a claim another request took (MET-460 R2)", () => {
  const aliases = createTeamAliases();
  const claims = createQueueClaims(aliases);
  const reserved = claims.reserve("one", scope("OPS"));
  assert.ok(reserved.reservation !== undefined);
  // A failed adopt releases only its own reservation; the old claim is untouched.
  claims.claim("one", scope("WEB"));
  claims.releaseReservation(reserved.reservation);
  assert.deepEqual(claims.current("one"), scope("WEB"));
  assert.equal(claims.claim("two", scope("OPS")), undefined);

  // A stale token cannot release or overwrite the claim a later request took.
  claims.releaseReservation(reserved.reservation);
  assert.equal(claims.owner("three", scope("OPS")), "two");
  assert.equal(claims.commit(reserved.reservation), undefined, "a stale commit changes nothing");
  assert.equal(claims.owner("three", scope("OPS")), "two");
});
