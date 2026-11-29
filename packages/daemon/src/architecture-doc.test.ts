import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const DOC = new URL("../../../docs/ARCHITECTURE.md", import.meta.url);

test("docs/ARCHITECTURE.md holds the source list and credits every pattern", async () => {
  const text = await readFile(DOC, "utf8");
  const flat = text.replace(/\s+/g, " ");
  assert.match(text, /GET \/api\/events/);
  for (const credit of [
    "T3 Code (MIT)",
    "OpenCode (MIT)",
    "OpenHands Agent Canvas (MIT)",
    "Goose (Apache-2.0)",
  ]) {
    assert.ok(flat.includes(credit), credit);
  }
  const source = text.split("### The source list")[1] ?? "";
  assert.ok(source.length > 0, "the source list is in the doc");
  for (let item = 1; item <= 10; item++) {
    assert.match(source, new RegExp(`^${item}\\. `, "m"), `source item ${item}`);
  }
});
