// The Team view's row order and role options include the reviewer role (MET-227).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChainStep, HarnessCard } from "@harnessd/shared";
import { DEFAULT_AGENTS } from "@harnessd/shared";
import {
  addableHarnesses,
  byRoleOrder,
  moveStep,
  ROLE_OPTIONS,
  stepReason,
  untilClock,
  whyLine,
} from "./team.ts";

test("the role select offers reviewer after qa, in role order", () => {
  assert.deepEqual(ROLE_OPTIONS(), ["coordinator", "backend", "frontend", "qa", "reviewer"]);
});

test("the table lists rows in role order, reviewer after qa", () => {
  const rows = byRoleOrder([
    { name: "docs-writer", role: "backend" },
    { name: "reviewer", role: "reviewer" },
    { name: "qa", role: "qa" },
    { name: "coordinator", role: "coordinator" },
    { name: "frontend", role: "frontend" },
    { name: "api", role: "backend" },
  ]);
  assert.deepEqual(
    rows.map((r) => r.name),
    // Same-role rows keep the order they arrived in (docs-writer, then api).
    ["coordinator", "docs-writer", "api", "frontend", "qa", "reviewer"],
  );
});

test("the role select lists a Project role that is not a preset (D-101)", () => {
  const roles = [
    { name: "coordinator", kind: "coordinator" as const },
    { name: "backend", kind: "builder" as const },
    { name: "docs", kind: "builder" as const },
  ];
  assert.deepEqual(ROLE_OPTIONS(roles), ["coordinator", "backend", "docs"]);
});

test("a docs builder lists with the builders, before QA (D-101)", () => {
  const rows = byRoleOrder([
    { name: "qa", role: "qa" },
    { name: "writer", role: "docs", kind: "builder" as const },
    { name: "coordinator", role: "coordinator" },
  ]);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["coordinator", "writer", "qa"],
  );
});

test("a row with a role this UI does not know sorts last and keeps its place", () => {
  const rows = byRoleOrder([
    { name: "legacy", role: "docs" },
    { name: "qa", role: "qa" },
  ]);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["qa", "legacy"],
  );
});

test("the default team ships the reviewer on codex gpt-6.2-sol, so Claude quota stays with the coordinator", () => {
  assert.deepEqual(DEFAULT_AGENTS.reviewer, {
    role: "reviewer",
    harness: "codex",
    model: "gpt-6.2-sol",
  });
});

const NOW = new Date(2026, 11, 1, 10, 0);
const at = (day: number, h: number, m: number) => new Date(2026, 11, day, h, m).toISOString();
const step = (harness: ChainStep["harness"], over: Partial<ChainStep> = {}): ChainStep => ({
  harness,
  model: "",
  source: "fallback",
  ...over,
});

test("a hold's end shows as local HH:MM, with the short date on another day", () => {
  assert.equal(untilClock(at(1, 12, 58), NOW), "12:58");
  assert.equal(untilClock(at(2, 9, 5), NOW), "2 Dec 09:05");
});

test("each skip has its words; a usable step has none", () => {
  assert.equal(
    stepReason(step("opencode", { skip: "limited", until: at(1, 12, 58) }), NOW),
    "Limited until 12:58",
  );
  assert.equal(stepReason(step("codex", { skip: "not_signed_in" }), NOW), "Not signed in");
  assert.equal(stepReason(step("codex", { skip: "not_installed" }), NOW), "Not installed");
  assert.equal(stepReason(step("codex", { skip: "no_adapter" }), NOW), "No adapter");
  assert.equal(stepReason(step("codex"), NOW), undefined);
});

test("the why line has three forms", () => {
  const limited = step("opencode", { source: "main", skip: "limited", until: at(1, 12, 58) });
  assert.deepEqual(whyLine([limited, step("codex")], 1, NOW), {
    text: "Codex: OpenCode limited until 12:58",
    limited: false,
  });
  assert.deepEqual(whyLine([step("codex", { source: "main" }), step("opencode")], 0, NOW), {
    text: "Codex runs next",
    limited: false,
  });
  assert.deepEqual(whyLine([limited, step("codex", { skip: "not_signed_in" })], undefined, NOW), {
    text: "No harness can run: OpenCode limited until 12:58; Codex not signed in",
    limited: true,
  });
});

test("moveStep moves by one place and stays put at an edge", () => {
  assert.deepEqual(moveStep(["a", "b", "c"], 2, -1), ["a", "c", "b"]);
  assert.deepEqual(moveStep(["a", "b", "c"], 0, -1), ["a", "b", "c"]);
  assert.deepEqual(moveStep(["a", "b", "c"], 2, 1), ["a", "b", "c"]);
});

test("the add menu offers installed harnesses that are not in the order", () => {
  const card = (id: string, state?: string) =>
    [
      id,
      { id, checks: state ? [{ id: `harness.${id}.cli`, state }] : [] } as unknown as HarnessCard,
    ] as const;
  const cards = new Map([
    card("claude-code"),
    card("codex", "missing"),
    card("opencode", "ok"),
    card("antigravity", "missing"),
    card("grok", "missing"),
  ]);
  assert.deepEqual(addableHarnesses(cards, "claude-code", []), ["opencode"]);
  assert.deepEqual(
    addableHarnesses(cards, "opencode", [{ harness: "claude-code", model: "" }]),
    [],
  );
});

test("the add menu offers antigravity once its CLI is installed", () => {
  const card = (id: string, state: string) =>
    [
      id,
      {
        id,
        checks: [{ id: `harness.${id}.cli`, state }],
      } as unknown as HarnessCard,
    ] as const;
  const cards = new Map([
    card("claude-code", "ok"),
    card("codex", "missing"),
    card("opencode", "missing"),
    card("antigravity", "ok"),
    card("grok", "missing"),
  ]);
  assert.deepEqual(addableHarnesses(cards, "claude-code", []), ["antigravity"]);
});

test("the add menu offers grok once its CLI is installed", () => {
  const card = (id: string, state: string) =>
    [
      id,
      {
        id,
        checks: [{ id: `harness.${id}.cli`, state }],
      } as unknown as HarnessCard,
    ] as const;
  const cards = new Map([
    card("claude-code", "ok"),
    card("codex", "missing"),
    card("opencode", "missing"),
    card("antigravity", "missing"),
    card("grok", "ok"),
  ]);
  assert.deepEqual(addableHarnesses(cards, "claude-code", []), ["grok"]);
});
