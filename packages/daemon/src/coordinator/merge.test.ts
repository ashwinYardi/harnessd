import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, type LinkedIssue, type WorkflowStateName } from "@harnessd/shared";
import type { PullRequestStatus } from "../github/client.ts";
import {
  advanceMerges,
  ciVerdict,
  gateState,
  globToRegExp,
  type MergeDeps,
  protectedFiles,
  queuedQaApproval,
} from "./merge.ts";
import { formatNotice } from "./notifier.ts";
import { partMarker } from "./split.ts";
import { emptyLoopState, type LoopState } from "./state.ts";

test("globs: ** spans directories, * and ? stay in one, braces pick, case is ignored", () => {
  const yes = (glob: string, path: string) =>
    assert.ok(globToRegExp(glob).test(path), `${glob} ~ ${path}`);
  const no = (glob: string, path: string) =>
    assert.ok(!globToRegExp(glob).test(path), `${glob} !~ ${path}`);
  yes("**/auth/**", "auth/login.ts");
  yes("**/auth/**", "packages/daemon/src/Auth/x/y.ts");
  no("**/auth/**", "src/author/x.ts");
  no("**/auth/**", "src/oauth.ts");
  yes(".github/workflows/**", ".github/workflows/release.yml");
  no(".github/workflows/**", "docs/.github/workflows/x.yml");
  yes(".github/workflows/release*", ".github/workflows/release-npm.yml");
  no("src/*.ts", "src/a/b.ts");
  yes("src/?.ts", "src/a.ts");
  yes("src/*.{ts,js}", "src/a.js");
  no("src/*.{ts,js}", "src/a.md");
  yes("/docs/RELEASING.md", "docs/releasing.md");
  yes("./docs/RELEASING.md", "docs/RELEASING.md");
  // No slash: the file name, at any depth, as in .gitignore.
  yes("*.pem", "deploy/certs/server.pem");
  yes("CODEOWNERS", ".github/CODEOWNERS");
  no("a+b(c).md", "aab(c).md");
});

test("the default protected paths cover auth, payments, secrets, release config and the merge gate", () => {
  const globs = DEFAULT_SETTINGS.merge.protected_paths;
  const touched = [
    "packages/api/src/auth/session.ts",
    "src/auth.ts",
    "services/payments/charge.ts",
    "src/billing/invoice.ts",
    "config/secrets/prod.json",
    "scripts/rotate-secret.sh",
    ".env",
    "apps/web/.env.local",
    "certs/server.pem",
    "deploy/id.key",
    ".github/workflows/release.yml",
    ".github/workflows/ci.yml",
    "docs/RELEASING.md",
    ".releaserc.json",
    "release.config.js",
    ".harnessd/config.toml",
    ".github/CODEOWNERS",
    "CODEOWNERS",
    ".github/settings.yml",
    ".github/rulesets/main.json",
  ];
  assert.deepEqual(protectedFiles(touched, globs), touched);
  const fine = [
    "packages/daemon/src/coordinator/loop.ts",
    "src/author.ts",
    "docs/LOOP.md",
    ".harnessd/AGENTS.md",
    ".github/pull_request_template.md",
    "src/environment.ts",
  ];
  assert.deepEqual(protectedFiles(fine, globs), []);
  assert.deepEqual(protectedFiles(["src/auth/x.ts"], []), [], "an empty list protects nothing");
});

test("CI is green only when every check passed, and there is at least one", () => {
  const pass = { name: "a", state: "pass" as const, detail: "SUCCESS" };
  const pending = { name: "b", state: "pending" as const, detail: "QUEUED" };
  const fail = { name: "c", state: "fail" as const, detail: "FAILURE" };
  assert.equal(ciVerdict([pass]).state, "pass");
  assert.equal(ciVerdict([]).state, "pending");
  assert.equal(ciVerdict([pass, pending]).state, "pending");
  assert.deepEqual(ciVerdict([pass, pending, fail]), {
    state: "fail",
    failing: [fail],
    pending: [pending],
  });
});

function deps(status: Partial<PullRequestStatus>, state: LoopState) {
  const moves: Array<[string, WorkflowStateName]> = [];
  const pings: string[] = [];
  const merged: number[] = [];
  const files = status.files ?? [{ path: "src/a.ts", additions: 1, deletions: 0 }];
  const d: MergeDeps = {
    github: {
      async prStatus(number) {
        return {
          number,
          url: `https://github.test/pull/${number}`,
          state: "OPEN",
          headRefOid: "sha7",
          mergeable: "MERGEABLE",
          checks: [{ name: "t", state: "pass", detail: "SUCCESS" }],
          files,
          changedFiles: files.length,
          ...status,
        };
      },
      async prFiles() {
        return files;
      },
      async mergePr(number) {
        merged.push(number);
      },
      async addLabel() {},
    },
    linear: {
      async comment() {
        return "c";
      },
      async moveTo(id, to) {
        moves.push([id, to]);
      },
      async listChildren() {
        return [];
      },
      async getIssue() {
        return {
          id: "parent",
          key: "MET-1",
          title: "P",
          description: "",
          priority: 3,
          state: "In Progress",
          labels: [],
          size: undefined,
          doneWhen: [],
          url: "https://linear.test/MET-1",
          blockedBy: [],
        };
      },
    },
    notifier: {
      async notify(notice) {
        pings.push(formatNotice(notice));
      },
    },
    config: DEFAULT_SETTINGS.merge,
    maxFailures: 2,
    paused: () => false,
    save: async () => {},
  };
  state.merges.push({
    qaId: "qa",
    qaKey: "MET-3",
    parentId: "parent",
    parentKey: "MET-1",
    parentUrl: "https://linear.test/MET-1",
    approvedAt: "2026-11-19T10:00:00.000Z",
    prs: [
      {
        partId: "part",
        partKey: "MET-2",
        number: 7,
        url: "https://github.test/pull/7",
        sha: "sha7",
      },
    ],
  });
  // D-013 needs the reviewer's approval at the same head as QA's (MET-226).
  state.reviewerHeads = {
    part: {
      sha: "sha7",
      verdict: "approved",
      findings: [],
      at: "2026-11-19T10:00:00.000Z",
    },
  };
  return { d, moves, pings, merged };
}

test("the gate refuses a merge without both approvals on the same head (MET-226)", async () => {
  const logs: string[] = [];
  const noReviewer = emptyLoopState();
  const first = deps({}, noReviewer);
  delete noReviewer.reviewerHeads;
  first.d.log = (line) => logs.push(line);
  const firstReport = await advanceMerges(noReviewer, first.d);
  assert.deepEqual(first.merged, [], "no merge without the reviewer");
  assert.deepEqual(firstReport.merged, []);
  assert.equal(noReviewer.merges.length, 1, "the approval waits for the review");
  assert.ok(logs.includes("MET-2: PR #7 waits (reviewer approval pending)"), logs.join("\n"));

  const staleReview = emptyLoopState();
  const second = deps({}, staleReview);
  staleReview.reviewerHeads = {
    part: {
      sha: "sha6",
      verdict: "approved",
      findings: [],
      at: "2026-11-19T10:00:00.000Z",
    },
  };
  await advanceMerges(staleReview, second.d);
  assert.deepEqual(second.merged, [], "the reviewer approved another head");
  assert.equal(staleReview.merges.length, 1);

  const changesRequested = emptyLoopState();
  const blocked = deps({}, changesRequested);
  changesRequested.reviewerHeads = {
    part: {
      sha: "sha7",
      verdict: "changes_requested",
      findings: [],
      at: "2026-11-19T10:00:00.000Z",
    },
  };
  await advanceMerges(changesRequested, blocked.d);
  assert.deepEqual(blocked.merged, [], "a verdict on sha7 still has to be an approval");

  const noQa = emptyLoopState();
  const untested = deps({}, noQa);
  noQa.merges = [];
  await advanceMerges(noQa, untested.d);
  assert.deepEqual(untested.merged, [], "reviewer approval alone cannot merge");

  const both = emptyLoopState();
  const third = deps({}, both);
  const report = await advanceMerges(both, third.d);
  assert.deepEqual(third.merged, [7], "both approvals name sha7, so it merges");
  assert.deepEqual(report.merged, ["MET-2"]);
  assert.deepEqual(both.merges, []);
});

test("the shared gate state names every wait, and ready only with both approvals at the head", () => {
  const pass = { name: "CI / test", state: "pass" as const, detail: "SUCCESS" };
  const pending = { name: "CI / lint", state: "pending" as const, detail: "IN_PROGRESS" };
  const fail = { name: "CI / test", state: "fail" as const, detail: "FAILURE" };
  const base = {
    state: "OPEN" as const,
    head: "sha7",
    checks: [pass],
    mergeable: "MERGEABLE",
    review: { sha: "sha7", verdict: "approved" as const },
    reviewRequired: true,
    qa: { sha: "sha7", verdict: "approved" as const },
    qaRequired: true,
    protectedFiles: [],
  };
  assert.equal(gateState(base).state, "ready");
  assert.equal(gateState({ ...base, state: "MERGED" }).state, "merged");
  assert.equal(gateState({ ...base, state: "CLOSED" }).state, "closed");
  assert.deepEqual(gateState({ ...base, protectedFiles: [".github/workflows/release.yml"] }), {
    state: "protected",
    reason: "Touches protected paths: `.github/workflows/release.yml`.",
    protectedFiles: [".github/workflows/release.yml"],
  });
  assert.equal(gateState({ ...base, mergeable: "CONFLICTING" }).state, "conflict");
  assert.equal(gateState({ ...base, mergeStateStatus: "BEHIND" }).state, "behind");
  assert.equal(gateState({ ...base, checks: [fail] }).state, "ci_failed");
  assert.equal(gateState({ ...base, checks: [pending] }).state, "waiting_ci");
  assert.equal(gateState({ ...base, checks: [] }).state, "waiting_ci");
  assert.equal(gateState({ ...base, mergeable: "UNKNOWN" }).state, "waiting_ci");
  assert.equal(gateState({ ...base, review: undefined }).state, "waiting_review");
  assert.equal(
    gateState({ ...base, review: { sha: "sha6", verdict: "approved" } }).state,
    "waiting_review",
  );
  assert.equal(gateState({ ...base, reviewRequired: false, review: undefined }).state, "ready");
  assert.equal(gateState({ ...base, qa: undefined }).state, "waiting_qa");
  assert.equal(
    gateState({ ...base, qa: { sha: "sha6", verdict: "approved" } }).state,
    "waiting_qa",
  );
  assert.equal(gateState({ ...base, qaRequired: false, qa: undefined }).state, "ready");
  // R5: the same holds the merge loop has: settlement, a human hold, an unsent thread.
  assert.equal(gateState({ ...base, qaSettling: true }).state, "waiting_qa");
  assert.equal(gateState({ ...base, needsHuman: "GitHub refused the merge" }).state, "protected");
  assert.equal(gateState({ ...base, unsentThreads: true }).state, "waiting_review");
  // The reason is one line, so the view can show it in a single row.
  for (const state of [base, { ...base, checks: [fail] }, { ...base, qa: undefined }]) {
    assert.ok(!gateState(state).reason.includes("\n"));
  }
});

test("a queued QA-none entry gives no approval; a queued QA entry gives one at its head (R1)", () => {
  assert.equal(queuedQaApproval("", "sha7"), undefined);
  assert.deepEqual(queuedQaApproval("qa", "sha7"), { sha: "sha7", verdict: "approved" });
});

test("a PR closed without merging is left to a human: one ping, the approval held", async () => {
  const state = emptyLoopState();
  const { d, moves, pings, merged } = deps({ state: "CLOSED" }, state);
  await advanceMerges(state, d);
  assert.deepEqual(merged, []);
  assert.deepEqual(moves, [["parent", "Needs input"]]);
  assert.deepEqual(pings, [
    "MET-2 needs a human (closed without merging): PR #7 https://github.test/pull/7 (MET-1 https://linear.test/MET-1)",
  ]);
  assert.equal(state.merges.length, 1, "the closed PR stays as a human hold");
});

test("a closed QA-none part holds the parent when a sibling PR is merged by a human", async () => {
  const state = emptyLoopState();
  const { d, moves } = deps({}, state);
  const first = state.merges[0];
  assert.ok(first);
  first.qaId = "";
  first.qaKey = "";
  state.merges.push({
    qaId: "",
    qaKey: "",
    parentId: "parent",
    parentKey: "MET-1",
    parentUrl: "https://linear.test/MET-1",
    approvedAt: "2026-11-19T10:00:00.000Z",
    prs: [
      {
        partId: "part-b",
        partKey: "MET-9",
        number: 9,
        url: "https://github.test/pull/9",
        sha: "sha9",
        needsHuman: "touches protected paths",
      },
    ],
  });
  d.github.prStatus = async (number) => ({
    number,
    url: `https://github.test/pull/${number}`,
    state: number === 7 ? "CLOSED" : "MERGED",
    headRefOid: `sha${number}`,
    mergeable: "MERGEABLE",
    checks: [{ name: "t", state: "pass", detail: "SUCCESS" }],
    files: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
    changedFiles: 1,
  });
  const part = (id: string, key: string, marker: string, partState: string): LinkedIssue =>
    ({
      id,
      key,
      title: key,
      description: partMarker(marker),
      priority: 3,
      state: partState,
      labels: [],
      size: "S",
      doneWhen: [],
      url: `https://linear.test/${key}`,
      blockedBy: [],
      blockers: [],
    }) as LinkedIssue;
  d.linear.listChildren = async () => [
    part("part", "MET-2", "backend", "In Review"),
    part("part-b", "MET-9", "backend-2", "Done"),
  ];
  // The parent is in Needs input once the closed PR's move lands, so the sibling hold is the
  // only guard that keeps moveParentOn from lifting it (the fake used to read In Progress).
  const getIssue = d.linear.getIssue.bind(d.linear);
  d.linear.getIssue = async (id) => ({
    ...(await getIssue(id)),
    state: moves.some(([target, to]) => target === "parent" && to === "Needs input")
      ? "Needs input"
      : "In Progress",
  });

  await advanceMerges(state, d);

  assert.deepEqual(
    moves.filter(([, to]) => to === "In Progress"),
    [],
    "the sibling human merge does not lift the closed hold",
  );
  assert.ok(
    state.merges.some((entry) => entry.prs.some((pr) => pr.partId === "part" && pr.closedAt)),
    "the closed PR stays as a saved hold",
  );
});

test("a failed Needs input move records no hold and retries the closed PR", async () => {
  const state = emptyLoopState();
  const { d, moves } = deps({ state: "CLOSED" }, state);
  const failed = d.linear.moveTo;
  let attempts = 0;
  d.linear.moveTo = async (id, to) => {
    if (id === "parent" && to === "Needs input" && attempts === 0) {
      attempts += 1;
      throw new Error("fetch failed");
    }
    return failed(id, to);
  };

  await advanceMerges(state, d);

  assert.equal(state.merges.length, 1);
  assert.equal(state.merges[0]?.prs[0]?.closedAt, undefined, "no hold is saved before Needs input");
  assert.equal(state.merges[0]?.prs[0]?.needsHuman, undefined);

  await advanceMerges(state, d);

  assert.equal(state.merges[0]?.prs[0]?.closedAt !== undefined, true, "the retry saves the hold");
  assert.ok(moves.some(([id, to]) => id === "parent" && to === "Needs input"));
});

test("a merge-gate send-back writes no cases and counts no gate failure (D-056, D-069)", async () => {
  const state = emptyLoopState();
  const saved = [
    {
      id: "C1",
      item: "Has tests",
      repro: "pnpm test",
      expected: "it passes",
      actual: "not ok 4",
    },
  ];
  state.reviewedHeads = {
    part: { sha: "sha7", verdict: "changes_requested", cases: saved },
  };
  state.qaFeedback.part = { failing: ["Has tests: no test"], cases: saved };
  const failed = {
    checks: [{ name: "t", state: "fail" as const, detail: "FAILURE" }],
  };

  const first = deps(failed, state);
  const report = await advanceMerges(state, first.d);
  assert.deepEqual(report.sentBack, ["MET-2"]);
  assert.deepEqual(state.qaFeedback.part, {
    prUrl: "https://github.test/pull/7",
    failing: ["CI: `t` failure"],
  });
  assert.equal(state.reviewedHeads.part?.cases, undefined, "the next QA is a full round");

  // A babysit fix is not a D-014 gate failure: the second one is sent back too.
  const second = deps(failed, state);
  assert.deepEqual((await advanceMerges(state, second.d)).sentBack, ["MET-2"]);
  assert.equal(
    second.moves.find(([id]) => id === "parent"),
    undefined,
    "the parent never goes to Needs input",
  );
  assert.deepEqual(state.gateFailures, {});
  assert.equal(state.reviewedHeads.part?.cases, undefined, "the saved cases are cleared");
});

test("a file list shorter than the PR's changed files is never trusted", async () => {
  const state = emptyLoopState();
  const { d, merged, pings } = deps({ changedFiles: 3001 }, state);
  const report = await advanceMerges(state, d);
  assert.deepEqual(merged, []);
  assert.deepEqual(report.needsHuman, ["MET-2"]);
  assert.match(pings[0] ?? "", /GitHub listed 1 of 3001 changed files/);
});

test("a 168-file PR with no protected path passes the file check", async () => {
  const state = emptyLoopState();
  const files = Array.from({ length: 168 }, (_, i) => ({
    path: `src/file-${i}.ts`,
    additions: 1,
    deletions: 0,
  }));
  const { d, merged } = deps({ files: files.slice(0, 100), changedFiles: 168 }, state);
  let reads = 0;
  d.github.prFiles = async () => {
    reads += 1;
    return files;
  };
  const report = await advanceMerges(state, d);
  assert.deepEqual(merged, [7], "more than 100 files alone is no reason to wait");
  assert.deepEqual(report.needsHuman, []);
  assert.equal(reads, 1, "the gate pages the file list");
});

test("a protected file at index 150 of a 168-file PR is still caught", async () => {
  const state = emptyLoopState();
  const files = Array.from({ length: 168 }, (_, i) => ({
    path: i === 150 ? "src/auth/token.ts" : `src/file-${i}.ts`,
    additions: 1,
    deletions: 0,
  }));
  const { d, merged } = deps({ files: files.slice(0, 100), changedFiles: 168 }, state);
  d.github.prFiles = async () => files;
  const comments: string[] = [];
  d.linear.comment = async (_id, body) => {
    comments.push(body);
    return "c";
  };
  const report = await advanceMerges(state, d);
  assert.deepEqual(merged, []);
  assert.deepEqual(report.needsHuman, ["MET-2"]);
  assert.match(comments.join("\n"), /touches protected paths/);
  assert.match(comments.join("\n"), /src\/auth\/token\.ts/);
});

test("a MERGED PR settles even when its paged file read would fail", async () => {
  const state = emptyLoopState();
  const { d, moves } = deps(
    {
      state: "MERGED",
      files: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
      changedFiles: 168,
    },
    state,
  );
  d.github.prFiles = async () => {
    throw new Error("HTTP 502: Bad Gateway");
  };
  const report = await advanceMerges(state, d);
  assert.deepEqual(report.needsHuman, []);
  assert.ok(
    moves.some(([id, to]) => id === "part" && to === "Done"),
    "the part settles to Done without reading files",
  );
});

test("a failed part Done move retries after a restart without repeating the comment or notice", async () => {
  const first = emptyLoopState();
  const one = deps({ state: "MERGED" }, first);
  const entry = first.merges[0];
  assert.ok(entry);
  const entryPr = entry.prs[0];
  assert.ok(entryPr);
  entryPr.needsHuman = "touches protected paths";
  const firstComments: string[] = [];
  one.d.linear.comment = async (_id, body) => {
    firstComments.push(body);
    return "c";
  };
  let failDone = true;
  one.d.linear.moveTo = async (id, to) => {
    if (id === "part" && to === "Done" && failDone) {
      failDone = false;
      throw new Error("fetch failed");
    }
    one.moves.push([id, to]);
  };

  await advanceMerges(first, one.d);

  assert.equal(first.merges.length, 1, "the entry stays while the part is not Done");
  assert.equal(firstComments.length, 1, "one part comment");
  assert.equal(one.pings.length, 1, "one merge notice");
  assert.deepEqual(one.moves, [], "the failed Done move is not recorded");

  // The saved state after a restart: mergedAt is set, the part is still In Review.
  const second = emptyLoopState();
  const restart = structuredClone(first);
  const two = deps({}, second);
  restart.merges = structuredClone(first.merges);
  const part = (id: string, key: string, marker: string, partState: string): LinkedIssue =>
    ({
      id,
      key,
      title: key,
      description: partMarker(marker),
      priority: 3,
      state: partState,
      labels: [],
      size: "S",
      doneWhen: [],
      url: `https://linear.test/${key}`,
      blockedBy: [],
      blockers: [],
    }) as LinkedIssue;
  two.d.linear.listChildren = async () => [
    part("part", "MET-2", "backend", "In Review"),
    part("part-2", "MET-9", "backend-2", "Ready"),
  ];
  const getIssue = two.d.linear.getIssue.bind(two.d.linear);
  two.d.linear.getIssue = async (id) => ({
    ...(await getIssue(id)),
    state: "Needs input",
  });
  const secondComments: string[] = [];
  two.d.linear.comment = async (_id, body) => {
    secondComments.push(body);
    return "c";
  };

  await advanceMerges(restart, two.d);

  assert.equal(restart.merges.length, 0, "the approval is dropped after the retry");
  assert.deepEqual(two.moves, [
    ["part", "Done"],
    ["parent", "In Progress"],
  ]);
  assert.deepEqual(secondComments, [], "the part comment is not repeated");
  assert.equal(
    two.pings.filter((ping) => ping.includes("merged by a human")).length,
    1,
    "the resolved parent move is posted once",
  );
  assert.equal(
    two.pings.filter((ping) => ping.includes(" merged:")).length,
    0,
    "the merge notice is not repeated",
  );
});

test("an unreadable pause flag never lets a merge through", async () => {
  const state = emptyLoopState();
  const { d, merged } = deps({}, state);
  d.paused = () => {
    throw new Error("EACCES");
  };
  const report = await advanceMerges(state, d);
  assert.equal(report.paused, true);
  assert.deepEqual(merged, []);
  assert.equal(state.merges.length, 1);
});

test("a canceled part does not block Done: QA and the parent move to Done", async () => {
  const state = emptyLoopState();
  const { d, moves } = deps({}, state);
  const part = (id: string, key: string, marker: string, partState: string): LinkedIssue =>
    ({
      id,
      key,
      title: key,
      description: partMarker(marker),
      priority: 3,
      state: partState,
      labels: [],
      size: "S",
      doneWhen: [],
      url: `https://linear.test/${key}`,
      blockedBy: [],
      blockers: [],
    }) as LinkedIssue;
  d.linear.listChildren = async () => [
    part("part", "MET-2", "backend", "Done"),
    part("gone", "MET-9", "backend-2", "Canceled"),
  ];

  const report = await advanceMerges(state, d);

  assert.deepEqual(report.done, ["MET-1"]);
  assert.deepEqual(moves, [
    ["part", "Done"],
    ["qa", "Done"],
    ["parent", "Done"],
  ]);
  assert.deepEqual(state.merges, []);
});

// --- babysit (fast loop F3, D-069) --------------------------------------------

function babysit(status: Partial<PullRequestStatus>, state: LoopState) {
  const t = deps(status, state);
  const calls: string[] = [];
  const logs: string[] = [];
  t.d.log = (line) => logs.push(line);
  t.d.github = {
    ...t.d.github,
    async updateBranch(number) {
      calls.push(`update-branch ${number}`);
    },
    async rerunFailed(runId) {
      calls.push(`rerun ${runId}`);
    },
    async openReviewThreads() {
      return [];
    },
  };
  return { ...t, calls, logs };
}

const flakyFail = {
  name: "CI / test",
  state: "fail" as const,
  detail: "FAILURE",
  url: "https://github.test/o/r/actions/runs/42/job/1",
};

test("babysit: a conflict sends the builder a fix; a branch behind its base is updated", async () => {
  const conflicted = emptyLoopState();
  const c = babysit({ mergeable: "CONFLICTING" }, conflicted);
  assert.deepEqual((await advanceMerges(conflicted, c.d)).sentBack, ["MET-2"]);
  assert.match(conflicted.qaFeedback.part?.failing[0] ?? "", /conflicts with its base branch/);
  assert.deepEqual(c.calls, []);

  const behind = emptyLoopState();
  const b = babysit({ mergeState: "BEHIND" }, behind);
  const report = await advanceMerges(behind, b.d);
  assert.deepEqual(b.calls, ["update-branch 7"]);
  assert.deepEqual(report.sentBack, []);
  assert.deepEqual(b.merged, [], "the new head gets its review and QA first");
  assert.equal(behind.merges.length, 1);
  assert.ok(b.logs.includes("MET-2: PR #7 is behind its base, branch updated"), b.logs.join("\n"));
});

test("babysit: open review threads go to the builder once", async () => {
  const state = emptyLoopState();
  const t = babysit({}, state);
  t.d.github.openReviewThreads = async () => [
    { id: "t1", path: "src/a.ts", line: 3, body: "Handle the empty list." },
  ];
  assert.deepEqual((await advanceMerges(state, t.d)).sentBack, ["MET-2"]);
  assert.deepEqual(state.qaFeedback.part?.failing, [
    "Review thread on src/a.ts:3: Handle the empty list.",
  ]);
  assert.deepEqual(state.triage?.threads?.["https://github.test/pull/7"], ["t1"]);
});

test("babysit: a known-flaky CI failure gets one rerun, not a builder run; a second failure is code", async () => {
  const state = emptyLoopState();
  state.triage = { flakyChecks: { "CI / test": "2026-11-28T10:00:00.000Z" } };
  const first = babysit({ checks: [flakyFail] }, state);
  const report = await advanceMerges(state, first.d);
  assert.deepEqual(first.calls, ["rerun 42"]);
  assert.deepEqual(report.sentBack, [], "no builder run");
  assert.deepEqual(state.qaFeedback, {});
  assert.deepEqual(state.triage?.ciReruns?.["https://github.test/pull/7"], {
    head: "sha7",
    checks: ["CI / test"],
    runIds: ["42"],
  });
  assert.ok(
    first.logs.includes("MET-2: PR #7 flaky CI (CI / test), one rerun"),
    first.logs.join("\n"),
  );

  state.merges = [];
  const second = babysit({ checks: [flakyFail] }, state);
  assert.deepEqual((await advanceMerges(state, second.d)).sentBack, ["MET-2"]);
  assert.deepEqual(second.calls, [], "only one rerun per head");
});

test("babysit: a check that failed and then passed on a rerun becomes known-flaky", async () => {
  const state = emptyLoopState();
  const t = babysit({ flaky: ["CI / test"] }, state);
  t.d.now = () => new Date("2026-11-29T10:00:00.000Z");
  await advanceMerges(state, t.d);
  assert.deepEqual(state.triage?.flakyChecks, { "CI / test": "2026-11-29T10:00:00.000Z" });
  assert.deepEqual(t.merged, [7], "green CI still merges");
});

test("babysit: an unknown CI failure still goes to the builder (D-014)", async () => {
  const state = emptyLoopState();
  const t = babysit({ checks: [flakyFail] }, state);
  assert.deepEqual((await advanceMerges(state, t.d)).sentBack, ["MET-2"]);
  assert.deepEqual(t.calls, []);
});

test("babysit: at most 3 fixes per part across heads, then Needs input with one notice", async () => {
  const state = emptyLoopState();
  const failed = { checks: [{ name: "t", state: "fail" as const, detail: "FAILURE" }] };
  for (let n = 1; n <= 3; n++) {
    const t = babysit(failed, state);
    assert.deepEqual((await advanceMerges(state, t.d)).sentBack, ["MET-2"], `fix ${n}`);
    assert.deepEqual(t.pings, []);
    state.merges = [];
  }
  assert.equal(state.triage?.babysitFixes?.part, 3);

  // A new head does not reset the count: it is per part.
  const fourth = babysit(failed, state);
  assert.deepEqual((await advanceMerges(state, fourth.d)).sentBack, [], "no fourth fix");
  assert.deepEqual(fourth.moves, [
    ["qa", "Needs input"],
    ["parent", "Needs input"],
  ]);
  assert.deepEqual(state.merges, [], "the approval is dropped");
  assert.equal(fourth.pings.length, 1);
  assert.match(fourth.pings[0] ?? "", /needs input \(babysit fixed MET-2 3 times\)/);
  // The parent's record names the QA issue it moved, and both moves (MET-440 R1, R3).
  assert.equal(
    state.needsInput?.parent?.reason,
    "QA MET-3 needs input: babysit fixed MET-2 3 times",
  );
  assert.equal(state.needsInput?.qa?.reason, "babysit fixed MET-2 3 times");
  assert.equal(
    state.needsInput?.parent?.next,
    "Fix or answer, then move MET-3 to Ready and MET-1 to In Progress.",
  );
  assert.ok(
    fourth.logs.includes("MET-1: babysit fixed MET-2 3 times, Needs input"),
    fourth.logs.join("\n"),
  );
  assert.equal(state.triage?.babysitFixes?.part, undefined, "a human move starts it again");
});

test("babysit: a refused rerun is recorded once and falls through to a fix", async () => {
  const state = emptyLoopState();
  state.triage = { flakyChecks: { "CI / test": "2026-11-28T10:00:00.000Z" } };
  const t = babysit({ checks: [flakyFail] }, state);
  t.d.github.rerunFailed = async (runId) => {
    t.calls.push(`rerun ${runId}`);
    throw new Error("HTTP 403: run is too old to rerun");
  };
  assert.deepEqual((await advanceMerges(state, t.d)).sentBack, ["MET-2"]);
  assert.deepEqual(t.calls, ["rerun 42"]);
  assert.deepEqual(state.triage?.ciReruns?.["https://github.test/pull/7"], {
    head: "sha7",
    checks: ["CI / test"],
    runIds: ["42"],
  });
  assert.match(state.qaFeedback.part?.failing[0] ?? "", /CI: `CI \/ test` failure/);

  state.merges = [];
  const again = babysit({ checks: [flakyFail] }, state);
  await advanceMerges(state, again.d);
  assert.deepEqual(again.calls, [], "never the same run twice");
});

test("babysit: a refused branch update is recorded per head and becomes a fix within the cap", async () => {
  const state = emptyLoopState();
  const t = babysit({ mergeState: "BEHIND" }, state);
  t.d.github.updateBranch = async (number) => {
    t.calls.push(`update-branch ${number}`);
    throw new Error("HTTP 422: merge conflict between base and head");
  };
  assert.deepEqual((await advanceMerges(state, t.d)).sentBack, ["MET-2"]);
  assert.deepEqual(t.calls, ["update-branch 7"]);
  assert.equal(state.triage?.branchUpdates?.["https://github.test/pull/7"], "sha7");
  assert.equal(state.triage?.babysitFixes?.part, 1, "it counts toward the babysit cap");
  assert.match(state.qaFeedback.part?.failing[0] ?? "", /behind its base.*merge the base/);
  assert.ok(
    t.logs.includes("MET-2: PR #7 branch update refused, sent to the builder"),
    t.logs.join("\n"),
  );

  // The same head never tries the update again: the builder merges the base itself.
  state.merges = [];
  const again = babysit({ mergeState: "BEHIND" }, state);
  assert.deepEqual((await advanceMerges(state, again.d)).sentBack, ["MET-2"]);
  assert.deepEqual(again.calls, []);
  assert.equal(state.triage?.babysitFixes?.part, 2);
});

// --- review and QA scope per part (D-084) ----------------------------------------------

test("review yes needs the reviewer's approval at the head; review no does not (D-084)", async () => {
  const yes = emptyLoopState();
  const needs = deps({}, yes);
  delete yes.reviewerHeads;
  needs.d.reviewRequired = () => true;
  await advanceMerges(yes, needs.d);
  assert.deepEqual(needs.merged, [], "review yes: no merge without the reviewer");

  const no = emptyLoopState();
  const skips = deps({}, no);
  delete no.reviewerHeads;
  const asked: string[] = [];
  skips.d.reviewRequired = (pr) => {
    asked.push(pr.partKey);
    return false;
  };
  const report = await advanceMerges(no, skips.d);
  assert.deepEqual(skips.merged, [7], "review no: merges on green CI and QA's approval");
  assert.deepEqual(report.merged, ["MET-2"]);
  assert.deepEqual(asked, ["MET-2"]);
});

test("review no never lifts green CI or the protected-path rule (D-013, D-084)", async () => {
  const red = emptyLoopState();
  const failing = deps({ checks: [{ name: "t", state: "fail", detail: "FAILURE" }] }, red);
  delete red.reviewerHeads;
  failing.d.reviewRequired = () => false;
  await advanceMerges(red, failing.d);
  assert.deepEqual(failing.merged, [], "red CI still blocks");

  const pending = emptyLoopState();
  const waiting = deps({ checks: [] }, pending);
  delete pending.reviewerHeads;
  waiting.d.reviewRequired = () => false;
  await advanceMerges(pending, waiting.d);
  assert.deepEqual(waiting.merged, [], "no checks yet still waits");

  const guarded = emptyLoopState();
  const human = deps(
    { files: [{ path: ".github/workflows/release.yml", additions: 1, deletions: 0 }] },
    guarded,
  );
  delete guarded.reviewerHeads;
  human.d.reviewRequired = () => false;
  const report = await advanceMerges(guarded, human.d);
  assert.deepEqual(human.merged, [], "a protected path still waits for the human");
  assert.deepEqual(report.needsHuman, ["MET-2"]);
});

test("a part with QA none merges from an entry with no QA sub-issue and writes nothing to QA (D-084)", async () => {
  const state = emptyLoopState();
  const t = deps({}, state);
  delete state.reviewerHeads;
  const entry = state.merges[0];
  assert.ok(entry);
  entry.qaId = "";
  entry.qaKey = "";
  t.d.reviewRequired = () => false;
  const comments: string[] = [];
  t.d.linear.comment = async (id) => {
    comments.push(id);
    return "c";
  };
  const report = await advanceMerges(state, t.d);
  assert.deepEqual(t.merged, [7], "review no and QA none merge on green CI alone");
  assert.deepEqual(report.done, ["MET-1"]);
  assert.deepEqual(
    t.moves.map(([id]) => id).sort(),
    ["parent", "part"],
    "no move targets a QA sub-issue",
  );
  assert.ok(!comments.includes(""), "no comment targets a QA sub-issue");
});

test("a QA none part with review yes still waits for the reviewer's approval (D-084)", async () => {
  const state = emptyLoopState();
  const t = deps({}, state);
  delete state.reviewerHeads;
  const entry = state.merges[0];
  assert.ok(entry);
  entry.qaId = "";
  entry.qaKey = "";
  await advanceMerges(state, t.d);
  assert.deepEqual(t.merged, []);
  state.reviewerHeads = {
    part: { sha: "sha7", verdict: "approved", findings: [], at: "2026-11-19T10:00:00.000Z" },
  };
  await advanceMerges(state, t.d);
  assert.deepEqual(t.merged, [7]);
});

test("a QA none entry whose head moved is dropped with no QA re-queue (D-084)", async () => {
  const state = emptyLoopState();
  const t = deps({ headRefOid: "sha8" }, state);
  const entry = state.merges[0];
  assert.ok(entry);
  entry.qaId = "";
  entry.qaKey = "";
  await advanceMerges(state, t.d);
  assert.deepEqual(t.merged, []);
  assert.equal(state.merges.length, 0);
  assert.deepEqual(t.moves, [], "no QA sub-issue to move back to Ready");
});

test("a qa label added after a QA none entry was queued drops it from the gate (D-084)", async () => {
  for (const label of ["qa:repo", "qa:verify"]) {
    const state = emptyLoopState();
    const t = deps({}, state);
    delete state.reviewerHeads;
    const entry = state.merges[0];
    assert.ok(entry);
    entry.qaId = "";
    entry.qaKey = "";
    t.d.reviewRequired = () => false;
    const asked: string[] = [];
    t.d.qaRequired = () => {
      asked.push(label);
      return true;
    };
    await advanceMerges(state, t.d);
    assert.deepEqual(t.merged, [], `${label}: no merge`);
    assert.equal(state.merges.length, 0, `${label}: entry dropped, the QA path takes the part`);
    assert.deepEqual(asked, [label]);
  }
});

test("a QA none entry with no qa label still merges (D-084)", async () => {
  const state = emptyLoopState();
  const t = deps({}, state);
  delete state.reviewerHeads;
  const entry = state.merges[0];
  assert.ok(entry);
  entry.qaId = "";
  entry.qaKey = "";
  t.d.reviewRequired = () => false;
  t.d.qaRequired = () => false;
  await advanceMerges(state, t.d);
  assert.deepEqual(t.merged, [7]);
});
