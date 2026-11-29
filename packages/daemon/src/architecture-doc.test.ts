import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const DOC = new URL("../../../docs/ARCHITECTURE.md", import.meta.url);

test("docs/ARCHITECTURE.md credits every pattern and names the stream", async () => {
  const text = await readFile(DOC, "utf8");
  const flat = text.replace(/\s+/g, " ");
  assert.match(text, /GET \/api\/events/);
  assert.match(flat, /MET-256/);
  for (const credit of [
    "T3 Code (MIT)",
    "OpenCode (MIT)",
    "OpenHands Agent Canvas (MIT)",
    "Goose (Apache-2.0)",
  ]) {
    assert.ok(flat.includes(credit), credit);
  }
  const patterns = text.split("## Patterns from other agent products")[1] ?? "";
  assert.ok(patterns.length > 0, "the patterns section is in the doc");
  for (let item = 1; item <= 10; item++) {
    assert.match(patterns, new RegExp(`^${item}\\. `, "m"), `pattern ${item}`);
  }
  // The list is harnessd's own words, not the source comment copied in.
  assert.doesNotMatch(patterns, /\{callId, tool, args, status, result\}/);
});
