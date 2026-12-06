import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "smol-toml";
import { applyTableKey, applyTableValue } from "./edit.ts";

test("applyTableValue writes a raw value and keeps comments and other tables", () => {
  const before = [
    "# root comment",
    "[linear]",
    'team_id = "OPS"',
    "# labels below",
    "",
    "[agents.coordinator]",
    'role = "coordinator"',
    "",
  ].join("\n");
  const after = applyTableValue(before, "linear", "area_labels", '["area:api", "area:ui"]');
  const toml = parse(after) as {
    linear: { team_id: string; area_labels: string[] };
    agents: { coordinator: { role: string } };
  };
  assert.deepEqual(toml.linear.area_labels, ["area:api", "area:ui"]);
  assert.equal(toml.linear.team_id, "OPS");
  assert.equal(toml.agents.coordinator.role, "coordinator");
  assert.equal(after.includes("# root comment"), true);
  assert.equal(after.includes("# labels below"), true);
});

test("applyTableValue replaces a multiline array and keeps unrelated multiline strings", () => {
  const before = [
    "[linear]",
    "area_labels = [",
    '  "area:api",',
    '  "area:ui",',
    "]",
    "",
    "[notes]",
    'text = """',
    "one",
    "",
    "",
    "two",
    '"""',
    "",
  ].join("\n");
  const after = applyTableValue(before, "linear", "area_labels", '["area:infra"]');
  const toml = parse(after) as {
    linear: { area_labels: string[] };
    notes: { text: string };
  };
  assert.deepEqual(toml.linear.area_labels, ["area:infra"]);
  assert.equal(toml.notes.text, "one\n\n\ntwo\n");
  assert.equal(after.includes('  "area:api",'), false, "the old continuation lines are gone");
  assert.match(after, /area_labels = \["area:infra"\]/);
});

test("applyTableKey keeps its string formatting and removes a key with null", () => {
  const after = applyTableKey('[linear]\nproject = "Old"\n', "linear", "project", "New");
  assert.match(after, /project = "New"/);
  const removed = applyTableKey(after, "linear", "project", null);
  assert.equal(removed.includes("project"), false);
  const keptComment = applyTableKey(
    '[linear]\nproject = "Old" # owner note\n',
    "linear",
    "project",
    null,
  );
  assert.match(keptComment, /# owner note/);
  assert.equal(keptComment.includes("project"), false);
});
