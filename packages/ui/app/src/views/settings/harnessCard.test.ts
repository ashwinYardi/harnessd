// The compact Harness card's pure rules (MET-1093): its one primary action and its state
// word, including a hold in force.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Check, HarnessCard, SetupHarnessId } from "@harnessd/shared";
import { harnessPrimary, harnessStatus } from "./harnessCard.ts";

const ok = (id: string): Check => ({ id, state: "ok", detail: "ok", fix: "" });

const card = (id: SetupHarnessId, checks: Check[]): HarnessCard => ({
  id,
  name: id,
  required: true,
  bin: null,
  checks,
  commands: { install: "", update: "", signin: "" },
  job: null,
});

const cliOk = (id: SetupHarnessId) => ({
  ...ok(`harness.${id}.cli`),
  detail: `1.0.0 (/bin/${id})`,
});

const missing = (id: SetupHarnessId) =>
  card(id, [
    {
      id: `harness.${id}.cli`,
      state: "missing",
      detail: `${id} is not on PATH`,
      fix: "Install it.",
    },
    {
      id: `harness.${id}.auth`,
      state: "missing",
      detail: "not checked",
      fix: "Fix the cli first.",
    },
  ]);

const ready = (id: SetupHarnessId) =>
  card(id, [
    cliOk(id),
    { ...ok(`harness.${id}.auth`), detail: "signed in" },
    ok(`harness.${id}.version`),
    ok(`harness.${id}.worktree_write`),
  ]);

const signedOut = (id: SetupHarnessId) =>
  card(id, [
    cliOk(id),
    { ...ok(`harness.${id}.auth`), state: "fail", detail: "not signed in" },
    ok(`harness.${id}.version`),
    ok(`harness.${id}.worktree_write`),
  ]);

const badVersion = (id: SetupHarnessId) =>
  card(id, [
    cliOk(id),
    { ...ok(`harness.${id}.auth`), detail: "signed in" },
    { ...ok(`harness.${id}.version`), state: "warn", detail: "known bad version" },
    ok(`harness.${id}.worktree_write`),
  ]);

test("harnessPrimary picks the one main action for each card state", () => {
  assert.equal(harnessPrimary(missing("claude-code")), "install");
  assert.equal(harnessPrimary(missing("opencode")), "copy-installer");
  assert.equal(harnessPrimary(missing("antigravity")), "copy-installer");
  assert.equal(harnessPrimary(signedOut("codex")), "signin");
  assert.equal(harnessPrimary(signedOut("opencode")), "recheck");
  assert.equal(harnessPrimary(badVersion("codex")), "update");
  assert.equal(harnessPrimary(ready("codex")), "recheck");
});

test("harnessStatus names the state and shows a hold as Limited until the reset", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  assert.deepEqual(harnessStatus(ready("codex"), undefined, now), {
    word: "Ready",
    state: "ok",
    limited: false,
  });
  const until = new Date("2026-12-17T14:00:00Z").toISOString();
  const held = harnessStatus(ready("codex"), { until }, now);
  assert.ok(held.word.startsWith("Limited until"));
  assert.equal(held.state, "warn");
  assert.equal(held.limited, true);
  assert.equal(harnessStatus(missing("codex"), undefined, now).word, "Not found");
  assert.equal(harnessStatus(signedOut("codex"), undefined, now).word, "Not signed in");
});
