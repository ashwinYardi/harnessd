import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequestStatus } from "../github/client.ts";
import { babysitStep, runIdOf } from "./babysit.ts";

function status(fields: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    number: 7,
    url: "https://github.test/o/r/pull/7",
    state: "OPEN",
    headRefOid: "sha7",
    mergeable: "MERGEABLE",
    checks: [{ name: "CI / test", state: "pass", detail: "SUCCESS" }],
    files: [],
    changedFiles: 0,
    ...fields,
  };
}

const failing = {
  name: "CI / test",
  state: "fail" as const,
  detail: "FAILURE",
  url: "https://github.test/o/r/actions/runs/42/job/9",
};

const base = {
  threads: [],
  sentThreads: [],
  flakyChecks: {},
  canUpdateBranch: true,
  canRerun: true,
};

test("runIdOf reads the Actions run id from a check url", () => {
  assert.equal(runIdOf(failing.url), "42");
  assert.equal(runIdOf("https://github.test/o/r/actions/runs/42"), "42");
  assert.equal(runIdOf("https://ci.test/1"), undefined);
  assert.equal(runIdOf(undefined), undefined);
});

test("babysit: a conflict comes first and goes to the builder as a fix", () => {
  const step = babysitStep({
    ...base,
    status: status({ mergeable: "CONFLICTING", checks: [failing] }),
    threads: [{ id: "t1", path: "src/a.ts", line: 3, body: "Rename this." }],
  });
  assert.equal(step.kind, "fix");
  if (step.kind === "fix") {
    assert.equal(step.why, "conflict");
    assert.match(step.failing[0] ?? "", /conflicts with its base branch/);
  }
});

test("babysit: a branch behind its base is updated when GitHub can, else it goes on", () => {
  assert.deepEqual(babysitStep({ ...base, status: status({ mergeState: "BEHIND" }) }), {
    kind: "update_branch",
  });
  assert.deepEqual(
    babysitStep({ ...base, canUpdateBranch: false, status: status({ mergeState: "BEHIND" }) }),
    { kind: "ready" },
  );
  // GitHub refused the update at this head: the builder merges the base itself.
  const refused = babysitStep({
    ...base,
    updateRefusedAt: "sha7",
    status: status({ mergeState: "BEHIND" }),
  });
  assert.equal(refused.kind, "fix");
  if (refused.kind === "fix") assert.equal(refused.why, "behind");
  assert.equal(
    babysitStep({ ...base, updateRefusedAt: "sha6", status: status({ mergeState: "BEHIND" }) })
      .kind,
    "update_branch",
    "a new head tries the update again",
  );
});

test("babysit: open review threads go to the builder once, after conflicts and before CI", () => {
  const threads = [
    { id: "t1", path: "src/a.ts", line: 3, body: "Rename\nthis." },
    { id: "t2", path: "src/b.ts", body: "Why?" },
  ];
  const step = babysitStep({ ...base, status: status({ checks: [failing] }), threads });
  assert.deepEqual(step, {
    kind: "fix",
    why: "threads",
    failing: ["Review thread on src/a.ts:3: Rename this.", "Review thread on src/b.ts: Why?"],
    threads: ["t1", "t2"],
  });
  // A thread already sent back does not block again.
  const again = babysitStep({ ...base, status: status(), threads, sentThreads: ["t1", "t2"] });
  assert.deepEqual(again, { kind: "ready" });
});

test("babysit: a known-flaky failing check gets one CI rerun, not a builder run", () => {
  const flakyChecks = { "CI / test": "2026-11-28T10:00:00.000Z" };
  const first = babysitStep({ ...base, flakyChecks, status: status({ checks: [failing] }) });
  assert.deepEqual(first, { kind: "rerun", runIds: ["42"], checks: ["CI / test"] });

  // It failed again after the rerun at this head: now it is code.
  const again = babysitStep({
    ...base,
    flakyChecks,
    rerun: { head: "sha7", checks: ["CI / test"] },
    status: status({ checks: [failing] }),
  });
  assert.equal(again.kind, "fix");
  if (again.kind === "fix") {
    assert.equal(again.why, "ci");
    assert.deepEqual(again.failing, [`CI: \`CI / test\` failure (${failing.url})`]);
  }

  // One rerun per Actions run: the same run is never rerun again, even at a new head.
  const sameRun = babysitStep({
    ...base,
    flakyChecks,
    rerun: { head: "sha6", checks: ["CI / test"], runIds: ["42"] },
    status: status({ checks: [failing] }),
  });
  assert.equal(sameRun.kind, "fix");

  // A rerun on an older head does not count for a new one.
  const newHead = babysitStep({
    ...base,
    flakyChecks,
    rerun: { head: "sha6", checks: ["CI / test"] },
    status: status({ checks: [failing] }),
  });
  assert.equal(newHead.kind, "rerun");
});

test("babysit: an unknown CI failure, or one with no Actions run, goes to the builder", () => {
  assert.equal(babysitStep({ ...base, status: status({ checks: [failing] }) }).kind, "fix");
  const noRun = { ...failing, url: "https://ci.test/1" };
  assert.equal(
    babysitStep({
      ...base,
      flakyChecks: { "CI / test": "t" },
      status: status({ checks: [noRun] }),
    }).kind,
    "fix",
  );
  // A mixed failure is code: one rerun cannot fix the other check.
  const lint = { name: "CI / lint", state: "fail" as const, detail: "FAILURE", url: failing.url };
  assert.equal(
    babysitStep({
      ...base,
      flakyChecks: { "CI / test": "t" },
      status: status({ checks: [failing, lint] }),
    }).kind,
    "fix",
  );
});

test("babysit: green, pending or still computing is ready for the gate's own rules", () => {
  assert.deepEqual(babysitStep({ ...base, status: status() }), { kind: "ready" });
  assert.deepEqual(
    babysitStep({
      ...base,
      status: status({ checks: [{ name: "x", state: "pending", detail: "QUEUED" }] }),
    }),
    { kind: "ready" },
  );
});
