import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBody } from "./body.ts";
import { HttpError } from "./router.ts";

const spec = {
  title: { type: "string" as const, required: true, min: 1, max: 5 },
  description: { type: "string" as const, max: 20 },
  after: { type: "string" as const, nullable: true, nonEmpty: true },
  priority: { type: "integer" as const, min: 0, max: 4 },
};

function invalid(body: unknown): HttpError {
  try {
    parseBody(body, spec);
  } catch (error) {
    assert.ok(error instanceof HttpError);
    return error;
  }
  assert.fail("the body should be rejected");
}

test("a good body keeps the known fields", () => {
  assert.deepEqual(parseBody({ title: "Hello", description: "", after: null, priority: 4 }, spec), {
    title: "Hello",
    description: "",
    after: null,
    priority: 4,
  });
});

test("a body that is not an object is invalid_body", () => {
  for (const body of [undefined, null, [], "x", 3]) {
    const error = invalid(body);
    assert.equal(error.status, 400);
    assert.equal(error.code, "invalid_body");
    assert.deepEqual(error.fields, { body: "Must be a JSON object." });
  }
});

test("a required field must be there and non-empty", () => {
  assert.deepEqual(invalid({}).fields, { title: "Required." });
  assert.deepEqual(invalid({ title: "   " }).fields, { title: "Must not be empty." });
  assert.deepEqual(invalid({ title: 4 }).fields, { title: "Must be a string." });
});

test("string lengths are capped at the field's bounds", () => {
  assert.deepEqual(invalid({ title: "abcdef" }).fields, { title: "Must be 1 to 5 characters." });
  assert.equal(parseBody({ title: "a" }, spec).title, "a");
});

test("an unknown key is rejected", () => {
  assert.deepEqual(invalid({ title: "ok", nope: true }).fields, { nope: "Unknown field." });
});

test("an integer must be whole and in range", () => {
  assert.deepEqual(invalid({ title: "ok", priority: "1" }).fields, {
    priority: "Must be an integer.",
  });
  assert.deepEqual(invalid({ title: "ok", priority: 1.5 }).fields, {
    priority: "Must be an integer.",
  });
  assert.deepEqual(invalid({ title: "ok", priority: 5 }).fields, { priority: "Must be 0 to 4." });
});

test("a nullable string accepts null but a plain string does not", () => {
  assert.equal(parseBody({ title: "ok", after: null }, spec).after, null);
  assert.deepEqual(invalid({ title: "ok", after: "" }).fields, { after: "Must not be empty." });
  assert.deepEqual(invalid({ title: "ok", description: null }).fields, {
    description: "Must be a string.",
  });
});

test("every bad field is named in one error", () => {
  const error = invalid({ title: "", priority: 9, extra: 1 });
  assert.deepEqual(error.fields, {
    extra: "Unknown field.",
    title: "Must not be empty.",
    priority: "Must be 0 to 4.",
  });
});
