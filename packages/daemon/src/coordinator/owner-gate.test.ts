import assert from "node:assert/strict";
import { test } from "node:test";
import { formatOwnerGate, readOwnerAnswer, readOwnerGate } from "./owner-gate.ts";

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
  const question = "Which mark?";
  const section = formatOwnerGate({ question, trigger: "taste_no_precedent" });
  const body = `${section}\n\n### Owner answers\n\n`;
  for (const entry of [
    "",
    "- Which mark? →   ",
    "- Which color? → Blue",
    "- Which mark? →\n\n```markdown\n- Which color? → Blue\n```",
  ]) {
    assert.equal(readOwnerAnswer(body + entry, question), undefined);
    assert.equal(readOwnerGate(body + entry).status, "waiting");
  }
  const answered = `${body}-  Which mark?   → Round\nUse the small version.`;
  assert.equal(readOwnerAnswer(answered, question), "Round\nUse the small version.");
  assert.equal(readOwnerGate(answered).status, "answered");
});
