import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  HarnessAdapter,
  Issue,
  LinkedIssue,
  ResolvedAgentConfig,
  RunResult,
  Task,
} from "@harnessd/shared";
import { emptyTokenUsage } from "@harnessd/shared";
import { mergeLayers } from "../config/merge.ts";
import type { PullRequest } from "../github/client.ts";
import { maxTurns } from "./dispatch.ts";
import {
  buildReviewPrompt,
  buildReviewTask,
  diffFiles,
  formatReviewComment,
  parseReviewVerdict,
  type ReviewEscalation,
  type ReviewFinding,
  type ReviewSettleDeps,
  resetReviewNotJudged,
  runReview,
  settleReview,
} from "./review.ts";
import { partMarker } from "./split.ts";
import { parseLoopState } from "./state.ts";

const agent: ResolvedAgentConfig = {
  name: "reviewer",
  role: "reviewer",
  harness: "codex",
  instructions: "Review the code like a senior developer.",
  rules: [],
  skills: [],
};

const parent: Issue = {
  id: "id-165",
  key: "MET-165",
  title: "A reviewer reviews every part PR",
  description: "Parent body: the reviewer reviews each PR before QA.",
  priority: 2,
  state: "In Progress",
  labels: [],
  size: "M",
  doneWhen: [{ text: "A reviewer reviews each PR", checked: false }],
  url: "https://linear.test/MET-165",
  blockedBy: [],
};

const part: LinkedIssue = {
  ...parent,
  id: "id-223",
  key: "MET-223",
  title: "Review run module",
  parentId: parent.id,
  parentKey: parent.key,
  blockers: [],
  description: [
    partMarker("backend-2"),
    "",
    "**Goal**",
    "Build the review run.",
    "",
    "**Done when**",
    "- [ ] The review run works",
    "",
    "**Files**",
    "- packages/daemon/src/coordinator/review.ts",
    "",
    "**Steps**",
    "1. Write the prompt.",
    "",
    "**Verify**",
    "- `pnpm --filter @harnessd/daemon test` → exit 0",
    "",
    "**Out of scope**",
    "Starting a review from the loop.",
    "",
    "**Decisions**",
    "- D-041: The review reuses the QA checkout.",
    "- D-052: The parser reuses the backslash repair.",
    "",
    "**Grill calls**",
    "- Where does the reviewer run? → In a scratch PR-head checkout.",
  ].join("\n"),
  size: "S",
};

function pr(): PullRequest {
  return {
    number: 223,
    title: "MET-223: Review run module",
    url: "https://github.test/o/r/pull/223",
    headRefName: "met-223-review-run",
    headRefOid: "sha223",
    baseRefName: "main",
    isDraft: false,
  };
}

test("the review prompt carries the PR, diff, parent, brief and rubric (MET-223, D-041, D-044)", () => {
  const prompt = buildReviewPrompt({
    agent,
    part,
    parent,
    pr: pr(),
    diff: "diff --git a/src/a.ts b/src/a.ts\n+export const reviewed = true;",
  });
  for (const text of [
    "You are reviewer, the harnessd reviewer agent.",
    "## PR under review",
    "https://github.test/o/r/pull/223",
    "sha223",
    "+export const reviewed = true;",
    "Parent body: the reviewer reviews each PR before QA.",
    "**Goal**\nBuild the review run.",
    "**Decisions**\n- D-041: The review reuses the QA checkout.",
    "**Grill calls**\n- Where does the reviewer run? → In a scratch PR-head checkout.",
    "## Senior-dev rubric",
    "Architecture and layering",
    "Scalability",
    "Hot paths",
    "Repeated I/O",
    "Unbounded growth",
    "Blocking calls",
    "Trade-offs",
    "Best practices",
    "Error handling",
    "Duplication",
    "Dead code",
    "Edit nothing",
    "Do not read all of docs/SPEC.md.",
    '"decision": "approve" | "changes_requested"',
    '"severity": "blocking" | "nit"',
  ]) {
    assert.ok(prompt.includes(text), text);
  }
});

test("the review prompt asks for every blocking finding in its one pass (D-067, D-102)", () => {
  const rule =
    "Report every blocking finding you can see in this pass. This is the only review of this part: the builder fixes your blocking findings once, then the part goes to QA with no re-review.";
  const prompt = buildReviewPrompt({
    agent,
    part,
    parent,
    pr: pr(),
    diff: "diff --git a/src/a.ts b/src/a.ts\n+x",
  });
  assert.ok(prompt.includes(rule), "the one review");
  assert.doesNotMatch(prompt, /delta/i, "no delta review exists");
});

test("the diff file scan reads headers, not hunk content, and unquotes paths (MET-234)", () => {
  const delta = [
    'diff --git "a/src/path with space.ts" "b/src/path with space.ts"',
    "@@ -1 +1 @@",
    "--- a/src/path with space.ts",
    "+++ b/src/path with space.ts",
    "+export const touched = true;",
    "diff --git a/src/real.ts b/src/real.ts",
    "@@ -1,2 +1,2 @@",
    " const keep = true;",
    "+const source = '++ b/untouched.ts';",
    "+++ b/untouched.ts",
  ].join("\n");
  const files = diffFiles(delta);
  assert.equal(files.has("src/path with space.ts"), true);
  assert.equal(files.has("src/real.ts"), true);
  assert.equal(files.has("untouched.ts"), false, "hunk content is not a changed file");
});

test("parseReviewVerdict accepts an approve or a changes_requested verdict", () => {
  const approved = parseReviewVerdict(
    `Here it is:\n\`\`\`json\n${JSON.stringify({ decision: "approve", findings: [] })}\n\`\`\``,
  );
  assert.equal(approved.ok, true);
  assert.deepEqual(approved.ok ? approved.verdict : undefined, {
    decision: "approve",
    findings: [],
  });

  const good = JSON.stringify({
    decision: "changes_requested",
    findings: [
      {
        file: "src/a.ts",
        line: 12,
        severity: "blocking",
        why: "correctness",
        kind: "code",
        text: "The loop reads the file on every tick.",
      },
      {
        file: "src/b.ts",
        line: 3,
        severity: "nit",
        kind: "design",
        text: "The name hides the seam.",
      },
    ],
  });
  const parsed = parseReviewVerdict(good);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok ? parsed.verdict : undefined, {
    decision: "changes_requested",
    findings: [
      {
        file: "src/a.ts",
        line: 12,
        severity: "blocking",
        why: "correctness",
        kind: "code",
        text: "The loop reads the file on every tick.",
      },
      {
        file: "src/b.ts",
        line: 3,
        severity: "nit",
        kind: "design",
        text: "The name hides the seam.",
      },
    ],
  });
});

test("parseReviewVerdict is strict", () => {
  const finding = {
    file: "src/a.ts",
    line: 1,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "A fault.",
  };
  const bad = (value: unknown) => {
    const r = parseReviewVerdict(JSON.stringify(value));
    assert.equal(r.ok, false, JSON.stringify(value));
    return r.ok ? "" : r.error;
  };
  const notJson = parseReviewVerdict("not json");
  assert.equal(!notJson.ok && notJson.kind, "not_json");
  assert.match(!notJson.ok ? notJson.error : "", /not JSON/);
  assert.match(bad([]), /expected a JSON object/);
  assert.match(bad({ decision: "approve", findings: [], extra: true }), /unknown key "extra"/);
  assert.match(bad({ decision: "approved", findings: [] }), /decision: expected/);
  assert.match(bad({ decision: "approve" }), /findings: expected an array/);
  assert.match(bad({ decision: "approve", findings: [finding] }), /approve had a blocking finding/);
  assert.match(
    bad({ decision: "changes_requested", findings: [] }),
    /changes_requested needs at least one blocking finding/,
  );
  assert.match(
    bad({ decision: "changes_requested", findings: [{ ...finding, severity: "nit" }] }),
    /changes_requested needs at least one blocking finding/,
  );
  assert.match(
    bad({ decision: "approve", findings: [{ ...finding, severity: "nit", note: "x" }] }),
    /findings\[0\]: unknown key "note"/,
  );
  for (const [key, value] of [
    ["file", " "],
    ["text", ""],
  ] as const) {
    assert.match(
      bad({ decision: "approve", findings: [{ ...finding, severity: "nit", [key]: value }] }),
      new RegExp(`findings\\[0\\]\\.${key}: expected a non-empty string`),
    );
  }
  for (const line of [0, 1.5, "1"]) {
    assert.match(
      bad({ decision: "approve", findings: [{ ...finding, severity: "nit", line }] }),
      /findings\[0\]\.line: expected an integer of at least 1/,
    );
  }
  assert.match(
    bad({ decision: "approve", findings: [{ ...finding, severity: "major" }] }),
    /findings\[0\]\.severity: expected "blocking" or "nit"/,
  );
  assert.match(
    bad({ decision: "approve", findings: [{ ...finding, severity: "nit", kind: "style" }] }),
    /findings\[0\]\.kind: expected "code" or "design"/,
  );
  assert.match(
    bad({ decision: "approve", findings: ["src/a.ts:1"] }),
    /findings\[0\]: expected an object/,
  );
});

test("parseReviewVerdict repairs a stray backslash and keeps not_json for a parse failure (D-052)", () => {
  const b = "\\";
  const text = `{"decision":"approve","findings":[{"file":"src/a.ts","line":1,"severity":"nit","kind":"code","text":"ran ${b}\`pnpm test\`"}]}`;
  const parsed = parseReviewVerdict(text);
  assert.equal(parsed.ok, true);
  assert.equal(
    parsed.ok ? parsed.verdict.findings[0]?.text : undefined,
    `ran ${b}\`pnpm test\``,
    "a stray backslash is kept as an escaped backslash",
  );

  const notJson = parseReviewVerdict("no json");
  assert.equal(notJson.ok, false);
  assert.equal(!notJson.ok && notJson.kind, "not_json");
  assert.match(!notJson.ok ? notJson.error : "", /^not JSON: /);
});

test("the review comment lists every blocking finding and nit with file:line (MET-224, D-060)", () => {
  const body = formatReviewComment({
    part,
    parent,
    pr: pr(),
    verdict: {
      decision: "changes_requested",
      findings: [
        {
          file: "src/a.ts",
          line: 12,
          severity: "blocking",
          why: "correctness",
          kind: "code",
          text: "The loop reads the file on every tick.",
        },
        {
          file: "src/b.ts",
          line: 3,
          severity: "nit",
          kind: "design",
          text: "The name hides the seam.",
        },
      ],
    },
  });
  assert.match(body, /changes requested/);
  assert.match(body, /sha223/);
  assert.match(body, /- src\/a\.ts:12 \(blocking, code\): The loop reads the file on every tick\./);
  assert.match(body, /- src\/b\.ts:3 \(nit, design\): The name hides the seam\./);
  assert.match(body, /Blocking \(1\):/);
  assert.match(body, /Nits \(1\):/);

  const approved = formatReviewComment({
    part,
    parent,
    pr: pr(),
    verdict: { decision: "approve", findings: [] },
  });
  assert.match(approved, /approved/);
  assert.match(approved, /No blocking finding/);
  assert.doesNotMatch(approved, /Nits:/);
});

test("the reviewer task is read-only and carries its size cap (MET-223, D-047, D-059)", () => {
  const limits = mergeLayers([]).limits;
  const task: Task = buildReviewTask({
    id: "review-MET-223-1",
    title: "Review MET-223: PR #223",
    prompt: "Review it.",
    budgetMs: 60_000,
    maxTurns: maxTurns("reviewer", part.size, limits),
    model: "gpt-6.2-sol",
  });
  assert.equal(task.readOnly, true);
  assert.equal(task.role, "reviewer");
  assert.equal(task.maxTurns, 30);
  assert.equal(task.model, "gpt-6.2-sol");
});

test("an approval keeps review failures and QA feedback that is not a review send-back (MET-230)", async () => {
  const deps = {
    linear: {
      async comment(_issueId: string, _body: string) {
        return "comment-1";
      },
      async moveTo(_issueId: string, _state: string) {},
    },
    notifier: { async notify() {} },
    maxFailures: 2,
  };
  const input = {
    part,
    parent,
    pr: pr(),
    verdict: { decision: "approve" as const, findings: [] },
  };
  const qaFeedback = { source: "qa" as const, failing: ["Works: no test"] };
  const state = {
    reviewFailures: { [part.id]: 1 },
    reviewRunFailures: { [part.id]: 1 },
    qaFeedback: { [part.id]: qaFeedback },
  };

  assert.equal(await settleReview(state, input, deps), "approved");
  assert.equal(state.reviewRunFailures?.[part.id], 1, "an approval keeps the failure count");
  assert.equal(state.reviewFailures[part.id], 1, "an approval keeps the round count");
  assert.deepEqual(state.qaFeedback[part.id], qaFeedback, "QA feedback stays");

  const reviewState = {
    reviewFailures: { [part.id]: 1 },
    reviewRunFailures: { [part.id]: 1 },
    qaFeedback: {
      [part.id]: { source: "review" as const, failing: ["R1 (src/a.ts:1) Fix it."] },
    },
  };
  assert.equal(await settleReview(reviewState, input, deps), "approved");
  assert.equal(
    reviewState.reviewRunFailures[part.id],
    1,
    "the count still waits for Done or escalation",
  );
  assert.equal(reviewState.reviewFailures[part.id], 1, "the round count waits too");
  assert.equal(reviewState.qaFeedback[part.id], undefined, "its own review send-back is cleared");
});

test("a not-judged escalation decides before its first write and a replay applies it (MET-232)", async () => {
  resetReviewNotJudged();
  const calls: string[] = [];
  const deps: ReviewSettleDeps = {
    linear: {
      async comment(issueId) {
        calls.push(`comment ${issueId}`);
        return "comment-1";
      },
      async moveTo(issueId, state) {
        calls.push(`move ${issueId} ${state}`);
      },
    },
    notifier: {
      async notify() {
        calls.push("notice");
      },
    },
    maxFailures: 2,
  };
  const state: Parameters<typeof settleReview>[0] = {
    reviewFailures: {},
    reviewRunFailures: {},
    qaFeedback: {},
  };
  const input = { part, parent, pr: pr(), notJudged: "timeout" as const, error: "timed out" };

  assert.equal(await settleReview(state, input, deps), "requeued");
  assert.equal(calls.length, 0, "the first run writes nothing");

  let decided: ReviewEscalation | undefined;
  const steps = {
    done: [] as string[],
    async mark(step: string) {
      steps.done.push(step);
    },
    async decide(escalation: ReviewEscalation) {
      decided = escalation;
      calls.push("decide");
    },
  };
  assert.equal(await settleReview(state, input, { ...deps, steps }), "escalated");
  assert.deepEqual(decided, { reasons: ["timed out", "timed out"] });
  assert.equal(calls[0], "decide", "the decision is saved before the first write");
  assert.deepEqual(calls.slice(1), [
    `comment ${parent.id}`,
    `move ${parent.id} Needs input`,
    `move ${part.id} Needs input`,
    "notice",
  ]);

  // A restart emptied the in-memory count. The saved decision finishes the escalation
  // without counting the run again or deciding twice.
  resetReviewNotJudged();
  calls.length = 0;
  const replaySteps = {
    done: [`comment on ${parent.key}`],
    async mark(step: string) {
      replaySteps.done.push(step);
    },
    async decide() {
      throw new Error("a replay must not decide again");
    },
  };
  assert.equal(
    await settleReview(
      { reviewFailures: {}, reviewRunFailures: {}, qaFeedback: {} },
      { ...input, escalation: decided },
      { ...deps, steps: replaySteps },
    ),
    "escalated",
  );
  assert.deepEqual(calls, [
    `move ${parent.id} Needs input`,
    `move ${part.id} Needs input`,
    "notice",
  ]);

  // A decide that cannot save keeps every Linear write back, so the retry decides again.
  resetReviewNotJudged();
  assert.equal(await settleReview(state, input, deps), "requeued");
  calls.length = 0;
  const unsaved = {
    done: [] as string[],
    async mark() {},
    async decide() {
      throw new Error("state write failed");
    },
  };
  assert.equal(await settleReview(state, input, { ...deps, steps: unsaved }), "pending");
  assert.equal(calls.length, 0, "no write when the decision did not save");
});

test("a capped retry starts a fresh D-052 count after an earlier timeout (D-094)", async () => {
  resetReviewNotJudged();
  const calls: string[] = [];
  const deps: ReviewSettleDeps = {
    linear: {
      async comment(issueId, _body) {
        calls.push(`comment ${issueId}`);
        return "comment-1";
      },
      async moveTo(issueId, state) {
        calls.push(`move ${issueId} ${state}`);
      },
    },
    notifier: {
      async notify() {
        calls.push("notice");
      },
    },
    maxFailures: 2,
  };
  const state: Parameters<typeof settleReview>[0] = {
    reviewFailures: {},
    reviewRunFailures: {},
    qaFeedback: {},
  };
  const head = pr();

  // A base-cap timeout counts one not-judged run on this head.
  assert.equal(
    await settleReview(
      state,
      { part, parent, pr: head, notJudged: "timeout", error: "timed out" },
      deps,
    ),
    "requeued",
  );
  // The base-cap turn cap starts the doubled retry and clears that earlier count.
  assert.equal(
    await settleReview(
      state,
      { part, parent, pr: head, notJudged: "turn_cap", error: "turn cap (30 turns)" },
      deps,
    ),
    "requeued",
  );
  // The doubled run's timeout is the first entry of a fresh D-052 count, so it re-queues
  // instead of escalating on the earlier timeout (D-094).
  assert.equal(
    await settleReview(
      state,
      { part, parent, pr: head, notJudged: "timeout", error: "timed out" },
      deps,
    ),
    "requeued",
  );
  assert.deepEqual(calls, [], "no Needs-input write");
  assert.deepEqual(state.reviewRunFailures, {}, "no review failure is counted");
  assert.deepEqual(state.reviewFailures, {}, "no review round is counted");
});

test("a design finding takes the coordinator's fix and keeps each hint with its finding (MET-243, D-059)", async () => {
  const comments: Array<{ id: string; body: string }> = [];
  const moves: Array<{ id: string; state: string }> = [];
  const deps: ReviewSettleDeps = {
    linear: {
      async comment(id, body) {
        comments.push({ id, body });
        return "comment-1";
      },
      async moveTo(id, state) {
        moves.push({ id, state });
      },
    },
    notifier: { async notify() {} },
    maxFailures: 3,
  };
  const state: Parameters<typeof settleReview>[0] = {
    reviewFailures: {},
    reviewRunFailures: {},
    qaFeedback: {},
  };
  const design: ReviewFinding = {
    file: "src/shape.ts",
    line: 4,
    severity: "blocking",
    why: "correctness",
    kind: "design",
    text: "This belongs in the review module, not the loop.",
  };
  const code: ReviewFinding = {
    file: "src/api.ts",
    line: 12,
    severity: "blocking",
    why: "correctness",
    kind: "code",
    text: "The loop reads the file on every tick.",
  };
  const input = {
    part,
    parent,
    pr: pr(),
    verdict: { decision: "changes_requested" as const, findings: [design, code] },
    decision: {
      decision: "fix" as const,
      hints: [
        { id: "R1", hint: "Move the seam into the review module." },
        { id: "R2", hint: "Read the file once per part run." },
      ],
    },
  };

  assert.equal(await settleReview(state, input, deps), "sent_back");
  assert.deepEqual(state.reviewFailures, { [part.id]: 1 }, "a fix counts its round");
  assert.equal(state.reviewRunFailures?.[part.id], undefined, "a round is not a failed run");
  assert.equal(state.qaFeedback[part.id]?.source, "review");
  assert.deepEqual(state.qaFeedback[part.id]?.failing, [
    "R1 (src/shape.ts:4) This belongs in the review module, not the loop.",
    "R2 (src/api.ts:12) The loop reads the file on every tick.",
  ]);
  assert.deepEqual(state.qaFeedback[part.id]?.hints, [
    { id: "R1", hint: "Move the seam into the review module." },
    { id: "R2", hint: "Read the file once per part run." },
  ]);
  assert.deepEqual(moves, [{ id: part.id, state: "Ready" }], "the part goes back to Ready");
  const parentComment = comments.find((comment) => comment.id === parent.id)?.body ?? "";
  assert.match(parentComment, /^\*\*harnessd review\*\*: review of MET-223 PR #223: fix/);
  assert.match(parentComment, /R1 \(src\/shape\.ts:4\) This belongs in the review module/);
  assert.match(parentComment, /\n {2}hint: Move the seam into the review module\./);
  assert.match(parentComment, /\n {2}hint: Read the file once per part run\./);
  const partComment = comments.find((comment) => comment.id === part.id)?.body ?? "";
  assert.match(partComment, /changes requested on \[PR #223\]/);
  assert.match(partComment, /- R1 \(src\/shape\.ts:4\)/);
});

test("an escalate decision moves both issues and posts the D-011 question on the parent (MET-243)", async () => {
  const comments: Array<{ id: string; body: string }> = [];
  const moves: Array<{ id: string; state: string }> = [];
  let notices = 0;
  const deps: ReviewSettleDeps = {
    linear: {
      async comment(id, body) {
        comments.push({ id, body });
        return "comment-1";
      },
      async moveTo(id, state) {
        moves.push({ id, state });
      },
    },
    notifier: {
      async notify() {
        notices += 1;
      },
    },
    maxFailures: 2,
  };
  const state: Parameters<typeof settleReview>[0] = {
    reviewFailures: { [part.id]: 1 },
    reviewRunFailures: { [part.id]: 1 },
    qaFeedback: {},
  };
  const input = {
    part,
    parent,
    pr: pr(),
    verdict: {
      decision: "changes_requested" as const,
      findings: [
        {
          file: "src/shape.ts",
          line: 4,
          severity: "blocking" as const,
          kind: "design" as const,
          text: "This changes the public API.",
        },
      ],
    },
    decision: {
      decision: "escalate" as const,
      trigger: "public_api_data_model_or_protected_path" as const,
      question: "May the change alter the public API?",
      options: ["Alter it", "Keep it internal"],
      recommendation: "Keep it internal.",
    },
  };

  assert.equal(await settleReview(state, input, deps), "escalated");
  assert.deepEqual(state.qaFeedback, {}, "nothing goes to the builder");
  assert.deepEqual(state.reviewRunFailures, {}, "the escalation clears the failed runs");
  assert.deepEqual(state.reviewFailures, {}, "the escalation clears the round count");
  assert.deepEqual(moves, [
    { id: parent.id, state: "Needs input" },
    { id: part.id, state: "Needs input" },
  ]);
  assert.equal(notices, 1, "one notice");
  const body = comments.find((comment) => comment.id === parent.id)?.body ?? "";
  assert.match(
    body,
    /review of MET-223 PR #223: escalate \(`public_api_data_model_or_protected_path`\)/,
  );
  assert.match(body, /Trigger: changes a public API, the data model or a protected path/);
  assert.match(body, /Question: May the change alter the public API\?/);
  assert.match(body, /Options:\n- Alter it\n- Keep it internal/);
  assert.match(body, /Recommendation: Keep it internal\./);
});

test("a changes_requested verdict with no decision is a fix send-back with no hints (MET-243)", async () => {
  const comments: string[] = [];
  const deps: ReviewSettleDeps = {
    linear: {
      async comment(_id, body) {
        comments.push(body);
        return "comment-1";
      },
      async moveTo() {},
    },
    notifier: { async notify() {} },
    maxFailures: 2,
  };
  const state: Parameters<typeof settleReview>[0] = {
    reviewFailures: {},
    reviewRunFailures: {},
    qaFeedback: {},
  };
  const verdict = {
    decision: "changes_requested" as const,
    findings: [
      {
        file: "src/a.ts",
        line: 1,
        severity: "blocking" as const,
        kind: "design" as const,
        text: "A design fault.",
      },
    ],
  };

  assert.equal(await settleReview(state, { part, parent, pr: pr(), verdict }, deps), "sent_back");
  assert.equal(state.qaFeedback[part.id]?.hints, undefined);
  assert.match(comments[1] ?? "", /review of MET-223 PR #223: fix/);
});

test("a failed review run still escalates at maxFailures, not the review round cap (MET-244, D-062)", async () => {
  let notices = 0;
  const deps: ReviewSettleDeps = {
    linear: {
      async comment() {
        return "comment-1";
      },
      async moveTo() {},
    },
    notifier: {
      async notify() {
        notices += 1;
      },
    },
    maxFailures: 2,
  };
  const state: Parameters<typeof settleReview>[0] = {
    reviewFailures: {},
    reviewRunFailures: { [part.id]: 1 },
    qaFeedback: {},
  };

  assert.equal(
    await settleReview(state, { part, parent, pr: pr(), error: "no verdict" }, deps),
    "escalated",
  );
  assert.equal(notices, 1);
  assert.deepEqual(state.reviewRunFailures, {}, "the failed-run escalation clears the count");
});

test("a pending legacy send-back starts at round 0 and replay counts it once (MET-244, D-062)", async () => {
  const finding = {
    file: "src/a.ts",
    line: 1,
    severity: "blocking" as const,
    kind: "code" as const,
    text: "A blocking fault.",
  };
  const state = parseLoopState(
    JSON.stringify({
      inFlight: [],
      reviewFailures: { [part.id]: 1 },
      reviewerHeads: {
        [part.id]: {
          sha: "sha223",
          verdict: "changes_requested",
          findings: [finding],
          at: "2026-11-27T10:00:00.000Z",
        },
      },
      pendingReviewSettle: {
        [part.id]: {
          partId: part.id,
          partKey: part.key,
          parentId: parent.id,
          prNumber: 223,
          prUrl: "https://github.test/o/r/pull/223",
          head: "sha223",
          verdict: "changes_requested",
          findings: [finding],
          done: [`comment on ${part.key}`, `re-queue ${part.key}`],
        },
      },
    }),
  );
  assert.equal(
    state.reviewFailures[part.id],
    undefined,
    "a pending settlement starts at 0 even when both send-back steps landed",
  );

  const deps: ReviewSettleDeps = {
    linear: {
      async comment() {
        return "comment-1";
      },
      async moveTo() {},
    },
    notifier: { async notify() {} },
    maxFailures: 2,
  };
  assert.equal(
    await settleReview(
      state,
      {
        part,
        parent,
        pr: pr(),
        verdict: { decision: "changes_requested", findings: [finding] },
        decision: { decision: "fix", hints: [] },
      },
      deps,
    ),
    "sent_back",
  );
  assert.equal(state.reviewFailures[part.id], 1, "the replay counts the verdict once");
});

test("the review prompt flags files the diff edits outside the part's Files list (MET-289)", () => {
  const diff = [
    "diff --git a/packages/daemon/src/coordinator/review.ts b/packages/daemon/src/coordinator/review.ts",
    "+export const reviewed = true;",
    "diff --git a/biome.json b/biome.json",
    '+{ "ignore": ["fixtures"] }',
  ].join("\n");
  const prompt = buildReviewPrompt({ agent, part, parent, pr: pr(), diff });
  assert.match(prompt, /## Files outside the part's Files list \(MET-289\)\n- `biome\.json`\n/);
  assert.match(prompt, /`Scope:` line/);
  assert.match(prompt, /Judge whether each edit belongs to this part/);

  const inScope = buildReviewPrompt({
    agent,
    part,
    parent,
    pr: pr(),
    diff: "diff --git a/packages/daemon/src/coordinator/review.ts b/packages/daemon/src/coordinator/review.ts\n+x",
  });
  assert.doesNotMatch(inScope, /Files outside the part's Files list/);
});

// --- one-pass review (D-067) -------------------------------------------------

function replyAdapter(reply: unknown, prompts: string[]): HarnessAdapter {
  return {
    id: "claude-code",
    start(task) {
      prompts.push(task.prompt);
      const result: RunResult = {
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        tokens: emptyTokenUsage(),
        finalText: JSON.stringify(reply),
      };
      return {
        events: (async function* () {
          yield { type: "end" as const, result };
        })(),
        result: Promise.resolve(result),
        cancel: async () => {},
      };
    },
  };
}

const reviewWorktrees = {
  async checkout() {
    return { path: "/wt/review", branch: "b", resumed: false };
  },
  async remove() {
    return { removed: true };
  },
};

test("the review prompt gives the CI result, the builder's Evidence and the block rules (D-067)", () => {
  const prompt = buildReviewPrompt({
    agent,
    part,
    parent,
    pr: pr(),
    diff: "diff --git a/src/a.ts b/src/a.ts\n+x",
    ci: [{ name: "test", state: "pass", detail: "SUCCESS" }],
    evidence: "1. The review run works: `pnpm test` → 12 passed",
  });
  for (const text of [
    "## CI\n- test: success",
    "## Builder evidence\n1. The review run works: `pnpm test` → 12 passed",
    "Block only on correctness, security, scope, or a Done-when item that the change misses or the Evidence does not prove.",
    "Set `why` on each blocking finding: `correctness`, `security`, `scope` or `done_when`.",
    "Everything else is a nit: style, naming, structure, the rubric's polish points. A nit never blocks.",
    '"why": "correctness" | "security" | "scope" | "done_when"',
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  const bare = buildReviewPrompt({ agent, part, parent, pr: pr(), diff: "+x" });
  assert.ok(bare.includes("## Builder evidence\n(the PR body has no Evidence section)"));
  assert.ok(bare.includes("## CI\n(could not read the checks"));
});

test("the review prompt makes a planned part's design points nits (D-109)", () => {
  const rule =
    "The architect set the design in the plan. A design point the plan sets is a nit. Block only on correctness, security, scope against the plan, or a Done-when gap.";
  const planned: LinkedIssue = {
    ...part,
    description: `${part.description}\n\n**Do not touch**\n- Other parts.`,
  };
  const prompt = buildReviewPrompt({ agent, part: planned, parent, pr: pr(), diff: "+x" });
  assert.ok(prompt.includes(rule), prompt);
  const bare = buildReviewPrompt({ agent, part, parent, pr: pr(), diff: "+x" });
  assert.ok(!bare.includes(rule), "an old part without a build plan keeps the old rubric");
});

test("a blocking finding with no allowed why stays blocking and is logged once; a nit never blocks (D-067)", () => {
  const logs: string[] = [];
  const finding = { file: "src/a.ts", line: 3, kind: "code", text: "Rename it." };
  const parsed = parseReviewVerdict(
    JSON.stringify({
      decision: "changes_requested",
      findings: [
        { ...finding, severity: "blocking" },
        { ...finding, line: 4, severity: "blocking", why: "style" },
        { ...finding, line: 5, severity: "nit" },
      ],
    }),
    { log: (line) => logs.push(line) },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.verdict.decision, "changes_requested", "only the reviewer passes a PR");
  assert.deepEqual(
    parsed.verdict.findings.map((f) => [f.line, f.severity]),
    [
      [3, "blocking"],
      [4, "blocking"],
      [5, "nit"],
    ],
  );
  assert.deepEqual(logs, [
    "blocking finding src/a.ts:3 has no allowed why, kept blocking",
    "blocking finding src/a.ts:4 has no allowed why, kept blocking",
  ]);

  const nits = parseReviewVerdict(
    JSON.stringify({ decision: "approve", findings: [{ ...finding, severity: "nit" }] }),
  );
  assert.equal(nits.ok && nits.verdict.decision, "approve", "a nit never blocks");

  for (const why of ["correctness", "security", "scope", "done_when"]) {
    const kept = parseReviewVerdict(
      JSON.stringify({
        decision: "changes_requested",
        findings: [{ ...finding, severity: "blocking", why }],
      }),
    );
    assert.equal(kept.ok && kept.verdict.decision, "changes_requested", why);
    assert.equal(kept.ok && kept.verdict.findings[0]?.why, why);
  }
});

test("runReview reads CI, passes the Evidence and keeps every blocking finding (D-067)", async () => {
  const prompts: string[] = [];
  const logs: string[] = [];
  const blocking = (file: string) => ({
    file,
    line: 1,
    severity: "blocking",
    kind: "code",
    why: "correctness",
    text: `A fault in ${file}.`,
  });
  const result = await runReview(
    {
      part,
      parent,
      pr: pr(),
      budgetMs: 1_000,
      evidence: "1. The review run works: ok",
    },
    {
      github: {
        async prDiff() {
          return "FULL DIFF";
        },
        async findPrByHead() {
          return pr();
        },
        async prStatus() {
          return {
            number: 223,
            url: pr().url,
            state: "OPEN",
            headRefOid: "sha223",
            mergeable: "MERGEABLE",
            checks: [{ name: "ci", state: "fail", detail: "FAILURE" }],
            files: [],
            changedFiles: 0,
          };
        },
      },
      worktrees: reviewWorktrees,
      adapter: replyAdapter(
        {
          decision: "changes_requested",
          findings: [blocking("src/delta.ts"), blocking("src/old.ts")],
        },
        prompts,
      ),
      agent,
      log: (line) => logs.push(line),
    },
  );

  const prompt = prompts[0] ?? "";
  assert.match(prompt, /## CI\n- ci: failure/);
  assert.match(prompt, /## Builder evidence\n1\. The review run works: ok/);
  assert.equal(result.verdict?.decision, "changes_requested");
  assert.deepEqual(
    result.verdict?.findings.map((f) => [f.file, f.severity]),
    [
      ["src/delta.ts", "blocking"],
      ["src/old.ts", "blocking"],
    ],
  );
  assert.match(prompt, /FULL DIFF/, "the review reads the whole PR diff");
  assert.doesNotMatch(prompt, /delta/i);
});

test("the review prompt states a code-only scope and never inlines image or binary files (MET-452)", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "+export const a = 1;",
    "diff --git a/docs/shot.png b/docs/shot.png",
    "new file mode 100644",
    "Binary files /dev/null and b/docs/shot.png differ",
    "diff --git a/assets/logo.svg b/assets/logo.svg",
    '+<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
    "diff --git a/src/b.bin b/src/b.bin",
    "Binary files a/src/b.bin and b/src/b.bin differ",
    "diff --git a/src/c.ts b/src/c.ts",
    "+export const c = 3;",
  ].join("\n");
  const listed =
    /Binary or image files \(not shown\): `docs\/shot\.png`, `assets\/logo\.svg`, `src\/b\.bin`/;
  for (const prompt of [buildReviewPrompt({ agent, part, parent, pr: pr(), diff })]) {
    assert.match(prompt, /never open images, screenshots or run the app/i);
    assert.match(prompt, /belong to QA/);
    assert.match(prompt, listed);
    assert.doesNotMatch(prompt, /<svg/);
    assert.doesNotMatch(prompt, /Binary files \/dev\/null/);
  }
  const first = buildReviewPrompt({ agent, part, parent, pr: pr(), diff });
  assert.match(first, /export const a = 1;/);
  assert.match(first, /export const c = 3;/);
});
