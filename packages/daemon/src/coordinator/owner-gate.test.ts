import assert from "node:assert/strict";
import { test } from "node:test";
import { formatOwnerGate, readOwnerGate } from "./owner-gate.ts";

test("an owner gate and its answer must be outside fenced examples", () => {
  const gate = {
    question: "Which mark?\nSee the sheet.",
    trigger: "taste_no_precedent",
    options: ["Round", "Square"],
    recommendation: "Round",
  } as const;
  const section = formatOwnerGate({ ...gate, options: [...gate.options] });
  const fakeAnswer = "~~~~markdown\n### Owner answers\n- A sample\n~~~\n~~~~";
  assert.equal(readOwnerGate(`~~~markdown\n${section}\n~~~`).status, "not gated");
  assert.deepEqual(readOwnerGate(`${section}\n\n${fakeAnswer}`), { status: "waiting", gate });
  assert.equal(
    readOwnerGate(`${section}\n\n### Owner answers\n\n- ${gate.question} → Round`).status,
    "answered",
  );
});

test("only a non-empty answer to this gate satisfies it", () => {
  const section = formatOwnerGate({ question: "Which mark?", trigger: "taste_no_precedent" });
  for (const entry of ["", "- Which mark? →   ", "- Which color? → Blue"]) {
    assert.equal(readOwnerGate(`${section}\n\n### Owner answers\n\n${entry}`).status, "waiting");
  }
});
