import assert from "node:assert/strict";
import { test } from "node:test";
import { isRecord } from "./record.ts";

test("isRecord accepts a plain object", () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord({ path: "notes/a.md", count: 2 }), true);
});

test("isRecord rejects null, arrays, strings and numbers", () => {
  assert.equal(isRecord(null), false);
  assert.equal(isRecord(["a"]), false);
  assert.equal(isRecord("text"), false);
  assert.equal(isRecord(7), false);
});
