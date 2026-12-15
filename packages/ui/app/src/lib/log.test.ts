import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogLine } from "@harnessd/shared";
import {
  appendLines,
  FOLLOW,
  isAtBottom,
  logCharacter,
  logProject,
  projectLines,
  scrollTail,
  tailView,
} from "./log.ts";

const line = (seq: number): LogLine => ({
  seq,
  at: "2026-11-20T10:00:00.000Z",
  source: "loop",
  level: "info",
  text: `line ${seq}`,
});

test("appendLines adds new lines in order, drops repeats and keeps the newest", () => {
  const out = appendLines([line(1), line(2)], [line(2), line(4), line(3)], 3);
  assert.deepEqual(
    out.map((l) => l.seq),
    [2, 3, 4],
  );
});

test("isAtBottom allows a few pixels of slack", () => {
  assert.equal(isAtBottom({ scrollTop: 500, clientHeight: 200, scrollHeight: 700 }), true);
  assert.equal(isAtBottom({ scrollTop: 496, clientHeight: 200, scrollHeight: 700 }), true);
  assert.equal(isAtBottom({ scrollTop: 400, clientHeight: 200, scrollHeight: 700 }), false);
});

const lines = (...seqs: number[]) => seqs.map(line);
const seqs = (ls: readonly LogLine[]) => ls.map((l) => l.seq);

test("while the tail follows, new lines show at once; a pointer rest does not freeze it", () => {
  // The pointer is not an input: only a scroll freezes the tail.
  const tail = FOLLOW;
  assert.deepEqual(tailView(tail, lines(1, 2)), { follow: true, lines: lines(1, 2) });
  assert.deepEqual(seqs(tailView(tail, lines(1, 2, 3)).lines), [1, 2, 3]);
});

test("a scroll up freezes the lines; new lines wait below", () => {
  const tail = scrollTail(FOLLOW, false, lines(1, 2));
  assert.deepEqual(tailView(tail, lines(1, 2, 3, 4)), { follow: false, lines: lines(1, 2) });
  assert.equal(scrollTail(tail, false, lines(1, 2, 3, 4)), tail, "a further scroll up keeps them");
});

test("a scroll back to the end, or Jump to latest, follows again and shows all lines", () => {
  const frozen = scrollTail(FOLLOW, false, lines(1, 2));
  assert.deepEqual(tailView(scrollTail(frozen, true, lines(1, 2, 3)), lines(1, 2, 3)), {
    follow: true,
    lines: lines(1, 2, 3),
  });
  assert.deepEqual(tailView(FOLLOW, lines(1, 2, 3)).follow, true, "Jump to latest sets FOLLOW");
});

test("logCharacter: loop is the coordinator, a teammate is itself, an unknown source is none", () => {
  const roster = [
    { name: "lead", role: "coordinator" as const },
    { name: "backend", role: "backend" as const },
    { name: "docs", role: "frontend" as const },
  ];
  assert.deepEqual(logCharacter("loop", roster), { name: "lead", role: "coordinator" });
  assert.deepEqual(logCharacter("docs", roster), { name: "docs", role: "frontend" });
  assert.equal(logCharacter("someone", roster), undefined);
  // Before the roster loads, the loop still shows the coordinator.
  assert.deepEqual(logCharacter("loop", []), { name: "coordinator", role: "coordinator" });
});

test("logCharacter carries a Project role's kind, so its avatar wears the kind's gel (D-101)", () => {
  const roster = [{ name: "tester", role: "smoke", kind: "qa" as const }];
  assert.deepEqual(logCharacter("tester", roster), { name: "tester", role: "smoke", kind: "qa" });
});

const textLine = (text: string) => ({ text });

test("logProject reads the '<name>: ' prefix, longest name first", () => {
  const names = ["web", "web-app"];
  assert.equal(logProject(textLine("web: picked MET-1"), names), "web");
  assert.equal(logProject(textLine("web-app: picked MET-2"), names), "web-app");
  assert.equal(logProject(textLine("harnessd started"), names), undefined);
  assert.equal(logProject(textLine("website: no prefix"), names), undefined);
});

test("projectLines shows the selected Project and the global lines, or every Project", () => {
  const lines = [
    textLine("api: one"),
    textLine("web: two"),
    textLine("paused all agents"),
    textLine("api: three"),
  ];
  const names = ["api", "web"];
  assert.deepEqual(
    projectLines(lines, names, "api", false).map((l) => l.text),
    ["api: one", "paused all agents", "api: three"],
  );
  assert.deepEqual(projectLines(lines, names, "api", true), lines);
  // One Project or none: the log has no prefixes, and every line shows.
  assert.deepEqual(projectLines(lines, ["api"], "api", false), lines);
  assert.deepEqual(projectLines(lines, [], undefined, false), lines);
});
