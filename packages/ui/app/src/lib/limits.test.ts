import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentView, HarnessLimit, LoopView } from "@harnessd/shared";
import {
  activeLimits,
  agentLimit,
  applyLiveLoop,
  applyLoopRead,
  applyLoopSnapshot,
  emptyLoop,
  limitParts,
  limitText,
  resetClock,
} from "./limits.ts";

const now = new Date(2026, 10, 20, 17, 40);
const at = (h: number, m: number) => new Date(2026, 10, 20, h, m).toISOString();

const claude: HarnessLimit = { harness: "claude-code", until: at(18, 37), backoff: false };
const codex: HarnessLimit = { harness: "codex", until: at(19, 5), backoff: false };

test("limitText names the harness and the reset in local HH:MM", () => {
  assert.equal(limitText(claude), "Claude Code limited until 18:37");
});

test("limitText adds (backoff) when the harness gave no reset time", () => {
  assert.equal(
    limitText({ harness: "codex", until: at(17, 55), backoff: true }),
    "Codex limited until 17:55 (backoff)",
  );
});

test("limitParts splits the text so a narrow header can drop the name", () => {
  assert.deepEqual(limitParts({ ...claude, backoff: true }), {
    name: "Claude Code limited ",
    until: "until 18:37",
    backoff: " (backoff)",
  });
});

/** The header's entries: one text per hold in force. */
const holdTexts = (limits: HarnessLimit[] | undefined, at: Date) =>
  activeLimits(limits, at).map(limitText);

test("header text: no hold shows nothing", () => {
  assert.deepEqual(holdTexts(undefined, now), []);
  assert.deepEqual(holdTexts([], now), []);
});

test("header text: one hold", () => {
  assert.deepEqual(holdTexts([claude], now), ["Claude Code limited until 18:37"]);
});

test("header text: two holds, one entry each", () => {
  assert.deepEqual(holdTexts([claude, codex], now), [
    "Claude Code limited until 18:37",
    "Codex limited until 19:05",
  ]);
});

test("header text: a backoff hold", () => {
  const backoff = { harness: "claude-code", until: at(17, 45), backoff: true } as const;
  assert.deepEqual(holdTexts([backoff], now), ["Claude Code limited until 17:45 (backoff)"]);
});

test("a hold past its reset time is not shown, before the daemon drops it", () => {
  const ended = { harness: "claude-code", until: at(17, 40), backoff: false } as const;
  assert.deepEqual(activeLimits([ended, codex], now), [codex]);
});

test("a hold with an unreadable time is not shown", () => {
  assert.deepEqual(activeLimits([{ ...claude, until: "soon" }], now), []);
});

const agent = (harness: AgentView["harness"], runs = 0): AgentView => ({
  name: "frontend",
  role: "frontend",
  harness,
  runs: Array.from({ length: runs }, (_, i) => ({
    issueKey: `MET-${i}`,
    title: "t",
    startedAt: at(17, 0),
    budgetMs: 1,
    tokens: 0,
    stopping: false,
  })),
});

test("an agent row shows the hold only when its harness is held", () => {
  assert.equal(agentLimit(agent("claude-code"), [claude]), claude);
  assert.equal(agentLimit(agent("codex"), [claude]), undefined);
  assert.equal(agentLimit(agent("claude-code"), []), undefined);
});

test("an agent that runs while its harness is held runs on its fallback: nothing extra", () => {
  assert.equal(agentLimit(agent("claude-code", 1), [claude]), undefined);
});

const running: LoopView = { state: "running", blocking: [], limits: [claude] };

test("a live loop event with no limits removes the text", () => {
  const next = applyLiveLoop(applyLoopRead(emptyLoop, running, 0), { limits: [] }, 1).loop;
  assert.deepEqual(holdTexts(next?.limits, now), []);
});

test("a live event that carries only limits keeps the loop state", () => {
  const next = applyLiveLoop(applyLoopRead(emptyLoop, running, 0), { limits: [codex] }, 1).loop;
  assert.deepEqual(next, { state: "running", blocking: [], limits: [codex] });
});

test("a limits-only event before the first loop read waits for that read", () => {
  const early = applyLiveLoop(emptyLoop, { limits: [claude] }, 1);
  assert.equal(early.loop, undefined);
  assert.deepEqual(applyLoopRead(early, { state: "running", blocking: [] }, 0).loop, running);
});

test("a hold sent after the read started survives the older read", () => {
  // The read leaves at seq 0, the agents stream pushes a hold, then the read lands with none.
  const early = applyLiveLoop(emptyLoop, { limits: [claude] }, 1);
  const loop = applyLoopRead(early, { state: "running", blocking: [], limits: [] }, 0).loop;
  assert.deepEqual(holdTexts(loop?.limits, now), ["Claude Code limited until 18:37"]);
});

test("a read that started after the live hold is newer and wins", () => {
  const early = applyLiveLoop(emptyLoop, { limits: [claude] }, 1);
  const loop = applyLoopRead(early, { state: "running", blocking: [], limits: [codex] }, 1).loop;
  assert.deepEqual(loop?.limits, [codex]);
});

test("a newer live field wins only that field; the read keeps the rest", () => {
  let s = applyLiveLoop(emptyLoop, { state: "setup", blocking: ["x"] }, 1);
  s = applyLiveLoop(s, { limits: [claude] }, 2);
  const loop = applyLoopRead(s, { state: "running", blocking: [], limits: [] }, 1).loop;
  assert.deepEqual(loop, { state: "running", blocking: [], limits: [claude] });
});

const pendingUpdate = {
  from: "aaaaaaaa",
  to: "bbbbbbbb",
  at: at(17, 0),
  state: "pending" as const,
};

test("a full loop snapshot with a selfUpdate shows it", () => {
  const s = applyLoopSnapshot(emptyLoop, { ...running, selfUpdate: pendingUpdate }, 1);
  assert.deepEqual(s.loop, { ...running, selfUpdate: pendingUpdate });
});

test("a full loop snapshot without a selfUpdate clears the pending one", () => {
  const withUpdate = applyLoopSnapshot(emptyLoop, { ...running, selfUpdate: pendingUpdate }, 1);
  const cleared = applyLoopSnapshot(withUpdate, { state: "running", blocking: [], limits: [] }, 2);
  assert.equal(cleared.loop?.selfUpdate, undefined, "Settings no longer shows the update");
});

test("a full loop snapshot replaces every field, not only the ones it changes", () => {
  const s = applyLoopSnapshot(emptyLoop, running, 1);
  const next = applyLoopSnapshot(s, { state: "setup", blocking: ["linear.key"], limits: [] }, 2);
  assert.deepEqual(next.loop, { state: "setup", blocking: ["linear.key"], limits: [] });
});

test("resetClock shows a reset today as HH:MM, another day with its short day (MET-353)", () => {
  const now = new Date(2026, 11, 1, 9, 0); // Tue 1 Dec 2026, local time
  assert.equal(resetClock(new Date(2026, 11, 1, 14, 5).toISOString(), now), "14:05");
  assert.equal(resetClock(new Date(2026, 11, 3, 8, 30).toISOString(), now), "Thu 08:30");
  // A week away names the date, so it never reads as today's weekday.
  assert.equal(resetClock(new Date(2026, 11, 8, 5, 37).toISOString(), now), "Tue 8 05:37");
});
