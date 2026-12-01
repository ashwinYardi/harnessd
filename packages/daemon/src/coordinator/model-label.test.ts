import assert from "node:assert/strict";
import { test } from "node:test";
import { modelOverrideFor, readModelLabel } from "./model-label.ts";

test("codex label: model and effort split on the last slash", () => {
  assert.deepEqual(readModelLabel(["model:codex/gpt-6.2-sol/high"]).override, {
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
  });
});

test("claude-code label: no effort, case and spaces ignored, model case kept", () => {
  assert.deepEqual(readModelLabel(["  Model:claude-code/Opus "]).override, {
    harness: "claude-code",
    model: "Opus",
  });
});

test("opencode label keeps the provider and the variant in the model", () => {
  assert.deepEqual(readModelLabel(["model:opencode/deepseek/deepseek-chat#high"]).override, {
    harness: "opencode",
    model: "deepseek/deepseek-chat#high",
  });
});

for (const [label, reason] of [
  ["model:gemini/x", "unknown harness"],
  ["model:codex/", "empty model"],
  ["model:codex/gpt/warp", "effort"],
  ["model:opencode/a/b/c", "opencode takes"],
  ["model:opencode/onlymodel", "opencode takes"],
] as const) {
  test(`rejects ${label}`, () => {
    const read = readModelLabel([label]);
    assert.equal(read.override, undefined);
    assert.ok(read.invalid?.reason.includes(reason), read.invalid?.reason);
  });
}

test("two different labels cancel each other", () => {
  const read = readModelLabel(["model:codex/a", "model:claude-code/b"]);
  assert.equal(read.override, undefined);
  assert.equal(read.invalid?.reason, "conflicting model labels");
});

test("a part label wins over the parent's", () => {
  const got = modelOverrideFor(["model:codex/a"], ["model:claude-code/b"]);
  assert.equal(got.override?.harness, "codex");
});

test("a part with no label takes the parent's", () => {
  assert.equal(modelOverrideFor([], ["model:claude-code/b"]).override?.harness, "claude-code");
});

test("an invalid part label does not hide a valid parent label", () => {
  const got = modelOverrideFor(["model:bad/x"], ["model:claude-code/b"]);
  assert.equal(got.override?.harness, "claude-code");
  assert.equal(got.invalid.length, 1);
});
