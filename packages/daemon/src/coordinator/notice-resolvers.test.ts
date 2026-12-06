import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autoResolvedTurnCap,
  clearAutoResolved,
  mergedBeforeQaNotice,
  resolveReviewTurnCap,
} from "./notice-resolvers.ts";
import { emptyLoopState, parseLoopState } from "./state.ts";

const now = new Date("2026-12-06T10:00:00.000Z");

test("resolver 1 re-queues a turn-capped review once on the next harness at the same head", () => {
  const state = emptyLoopState();
  const input = {
    state,
    partId: "part-1",
    partKey: "MET-2",
    head: "sha1",
    reasons: ["turn cap (80 turns)", "turn cap (160 turns)"],
    currentHarness: "codex" as const,
    order: ["codex", "claude-code"] as const,
    now,
  };
  const first = resolveReviewTurnCap(input);
  assert.deepEqual(first, {
    harness: "claude-code",
    action: "review not judged on a turn cap, coordinator re-queued it on claude-code",
  });
  assert.deepEqual(state.triage?.autoResolved?.["part-1"], {
    head: "sha1",
    kind: "review_turn_cap",
  });
  assert.deepEqual(state.harnessSwitch?.["part-1"], {
    from: "codex",
    reason: "review not judged on a turn cap",
    at: now.toISOString(),
  });
  // A second not-judged run on the same head goes to Needs input as D-052 says.
  assert.equal(resolveReviewTurnCap(input), undefined);
  // A new head is a fresh bound.
  assert.notEqual(resolveReviewTurnCap({ ...input, head: "sha2" }), undefined);
});

test("resolver 1 leaves a not-judged review with no turn cap to D-052", () => {
  const state = emptyLoopState();
  assert.equal(
    resolveReviewTurnCap({
      state,
      partId: "part-1",
      partKey: "MET-2",
      head: "sha1",
      reasons: ["timed out", "timed out"],
      now,
    }),
    undefined,
  );
  assert.equal(state.triage?.autoResolved, undefined);
});

test("the auto-resolved bound survives a restart through loop.json", () => {
  const state = emptyLoopState();
  resolveReviewTurnCap({
    state,
    partId: "part-1",
    partKey: "MET-2",
    head: "sha1",
    reasons: ["turn cap (80 turns)"],
    now,
  });
  const loaded = parseLoopState(JSON.stringify(state));
  assert.equal(autoResolvedTurnCap(loaded, "part-1", "sha1"), true);
  assert.deepEqual(loaded.triage?.autoResolved?.["part-1"], {
    head: "sha1",
    kind: "review_turn_cap",
  });
  // A malformed entry is dropped on load.
  const malformed = parseLoopState(
    JSON.stringify({
      ...state,
      triage: { autoResolved: { "part-2": { head: 7, kind: "review_turn_cap" } } },
    }),
  );
  assert.equal(malformed.triage?.autoResolved, undefined);
});

test("a judged verdict or Done clears the auto-resolved bound", () => {
  const state = emptyLoopState();
  resolveReviewTurnCap({
    state,
    partId: "part-1",
    partKey: "MET-2",
    head: "sha1",
    reasons: ["turn cap (80 turns)"],
    now,
  });
  clearAutoResolved(state, "part-1");
  assert.equal(autoResolvedTurnCap(state, "part-1", "sha1"), false);
});

test("resolver 2 states what it closed for a merged-before-QA parent", () => {
  const notice = mergedBeforeQaNotice({
    parent: { id: "p1", key: "MET-9", url: "https://linear.test/MET-9" },
    qaKey: "MET-10",
  });
  assert.equal(notice.kind, "notice");
  assert.match(notice.detail ?? "", /every part merged before QA\. Closed MET-10, MET-9 is Done\./);
  assert.match(notice.resolved?.action ?? "", /Closed MET-10 and moved MET-9 to Done/);
});
