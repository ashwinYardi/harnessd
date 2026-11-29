import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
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

// The guard the issue keeps single (MET-284): isObj, isObject or isRecord declared as a
// function. Build output is skipped, so this holds in a built tree too.
const GUARD = /function (?:isObj|isObject|isRecord)\(/;
const ROOT = join(import.meta.dirname, "../../..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

test("packages/shared/src/record.ts is the only file that declares a guard", () => {
  const found = sourceFiles(join(ROOT, "packages"))
    .filter((path) => GUARD.test(readFileSync(path, "utf8")))
    .map((path) => relative(ROOT, path));
  assert.deepEqual(found, [join("packages", "shared", "src", "record.ts")]);
});
