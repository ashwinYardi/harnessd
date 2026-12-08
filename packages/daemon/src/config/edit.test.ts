import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "smol-toml";
import { applyRootKey, applyTableKey, applyTableValue } from "./edit.ts";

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

test("applyTableValue keeps comments from a replaced multiline value (MET-460 R6)", () => {
  const before = [
    "[linear]",
    "area_labels = [ # opening",
    '  "area:api",',
    "  # the ui label",
    '  "area:ui", # trailing',
    "] # closing",
    "",
  ].join("\n");
  const after = applyTableValue(before, "linear", "area_labels", '["area:infra"]');
  const toml = parse(after) as { linear: { area_labels: string[] } };
  assert.deepEqual(toml.linear.area_labels, ["area:infra"]);
  assert.match(after, /area_labels = \["area:infra"\] # opening/);
  assert.match(after, /# the ui label/);
  assert.match(after, /# trailing/);
  assert.match(after, /# closing/);
});

test("applyRootKey keeps an inline comment when it replaces the value (MET-460 R6)", () => {
  const after = applyRootKey(
    'repos = ["/repo"]\ntask_source = "markdown" # owner note\n\n[linear]\nteam_id = "OPS"\n',
    "task_source",
    "linear",
  );
  assert.match(after, /task_source = "linear" # owner note/);
  const toml = parse(after) as {
    repos: string[];
    task_source: string;
    linear: { team_id: string };
  };
  assert.deepEqual(toml.repos, ["/repo"]);
  assert.equal(toml.task_source, "linear");
  assert.equal(toml.linear.team_id, "OPS");
});

test("applyRootKey inserts after a multiline repos array and keeps the file valid TOML (MET-460 R7)", () => {
  const before = [
    "repos = [",
    '  "/repo/one",',
    '  "/repo/two",',
    "]",
    "",
    "[linear]",
    'team_id = "OPS"',
    "",
  ].join("\n");
  const after = applyRootKey(before, "task_source", "linear");
  const toml = parse(after) as {
    repos: string[];
    task_source: string;
    linear: { team_id: string };
  };
  assert.deepEqual(toml.repos, ["/repo/one", "/repo/two"]);
  assert.equal(toml.task_source, "linear");
  assert.equal(toml.linear.team_id, "OPS");
  assert.match(after, /\]\ntask_source = "linear"\n\n\[linear\]/);
});

test("applyTableValue ignores a table header inside a multiline string (MET-460 R3)", () => {
  const before = [
    "[agents.coordinator]",
    'instructions = """',
    "A sample:",
    "[linear.states]",
    'ready = "Sample"',
    '"""',
    "",
    "[linear.states]",
    'ready = "Todo"',
    "",
  ].join("\n");
  const after = applyTableKey(before, "linear.states", "ready", "Done");
  const toml = parse(after) as {
    agents: { coordinator: { instructions: string } };
    linear: { states: { ready: string } };
  };
  assert.match(toml.agents.coordinator.instructions, /ready = "Sample"/);
  assert.equal(toml.linear.states.ready, "Done");
});

test("applyRootKey keeps blank lines inside a multiline value (MET-460 R3)", () => {
  const before = [
    'note = """',
    "one",
    "",
    "",
    "two",
    '"""',
    "",
    "[linear]",
    'team_id = "OPS"',
    "",
  ].join("\n");
  const after = applyRootKey(before, "task_source", "linear");
  assert.match(after, /note = """\none\n\n\ntwo\n"""\ntask_source = "linear"\n\n\[linear\]/);
  const toml = parse(after) as { note: string; task_source: string };
  assert.equal(toml.note, "one\n\n\ntwo\n");
  assert.equal(toml.task_source, "linear");
});

test("applyTableKey refuses to add a child table over an inline states table (MET-460 R3)", () => {
  const before = '[linear]\nstates = { ready = "Todo" }\n';
  assert.throws(
    () => applyTableKey(before, "linear.states", "ready", "Done"),
    /linear\.states is written as an inline table/,
  );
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
