import assert from "node:assert/strict";
import { test } from "node:test";
import { fileList, type InFlightParent, planParentSlots, sharedFiles } from "./parent-slots.ts";

function parent(
  id: string,
  at: string,
  files: string[] | "all" = [`src/${id}.ts`],
  extra: Partial<InFlightParent> = {},
): InFlightParent {
  return { id, key: id.toUpperCase(), at, needsInput: false, files, ...extra };
}

test("a held Needs-input parent is released with needs_input, and the next parent takes the slot", () => {
  const a = parent("a", "2026-12-01T10:00:00.000Z", ["src/a.ts"], { needsInput: true });
  const b = parent("b", "2026-12-01T10:01:00.000Z", ["src/b.ts"]);
  const plan = planParentSlots([a, b], new Set(["a"]), 1);
  assert.deepEqual(plan.holders, [b]);
  assert.deepEqual(plan.taken, [b]);
  assert.deepEqual(plan.released, [{ parent: a, wait: { kind: "needs_input" } }]);
  assert.deepEqual(plan.waits.get("a"), { kind: "needs_input" });
  assert.equal(plan.waits.has("b"), false);
});

test("an older returning parent waits for a slot while newer holders keep theirs", () => {
  const a = parent("a", "2026-12-01T10:00:00.000Z");
  const b = parent("b", "2026-12-01T10:01:00.000Z");
  const c = parent("c", "2026-12-01T10:02:00.000Z");
  const plan = planParentSlots([a, b, c], new Set(["b"]), 1);
  assert.deepEqual(plan.holders, [b]);
  assert.deepEqual(plan.released, []);
  assert.deepEqual(plan.taken, []);
  assert.deepEqual(plan.waits.get("a"), { kind: "slot", holders: ["B"] });
  assert.deepEqual(plan.waits.get("c"), { kind: "slot", holders: ["B"] });
});

test("a freed slot goes to the older waiting parent before a newer one", () => {
  const a = parent("a", "2026-12-01T10:00:00.000Z");
  const b = parent("b", "2026-12-01T10:01:00.000Z");
  const c = parent("c", "2026-12-01T10:02:00.000Z");
  const plan = planParentSlots([c, b, a], new Set(), 1);
  assert.deepEqual(plan.holders, [a]);
  assert.deepEqual(plan.taken, [a]);
  assert.deepEqual(plan.waits.get("b"), { kind: "slot", holders: ["A"] });
  assert.deepEqual(plan.waits.get("c"), { kind: "slot", holders: ["A"] });
});

test("an overlap with a newer holder is reported as overlap, not slot", () => {
  const a = parent("a", "2026-12-01T10:00:00.000Z", ["src/shared.ts"]);
  const b = parent("b", "2026-12-01T10:01:00.000Z", ["src/shared.ts"]);
  const plan = planParentSlots([a, b], new Set(["b"]), 1);
  assert.deepEqual(plan.holders, [b]);
  assert.deepEqual(plan.waits.get("a"), {
    kind: "overlap",
    with: "B",
    files: ["src/shared.ts"],
  });
});

test("the overlap gate applies at limit 1", () => {
  const a = parent("a", "2026-12-01T10:00:00.000Z", ["src/shared.ts"]);
  const b = parent("b", "2026-12-01T10:01:00.000Z", ["src/shared.ts"]);
  const plan = planParentSlots([a, b], new Set(), 1);
  assert.deepEqual(plan.holders, [a]);
  assert.deepEqual(plan.taken, [a]);
  assert.deepEqual(plan.waits.get("b"), {
    kind: "overlap",
    with: "A",
    files: ["src/shared.ts"],
  });
});

test("fileList names the sorted first file and counts the rest", () => {
  assert.equal(fileList(["src/b.ts", "src/a.ts"]), "src/a.ts and 1 more");
  assert.equal(fileList(["src/a.ts", "src/c.ts", "src/b.ts"]), "src/a.ts and 2 more");
  assert.equal(fileList(["src/a.ts"]), "src/a.ts");
  assert.equal(fileList([]), "");
});

test("sharedFiles handles all, arrays and disjoint sets", () => {
  assert.deepEqual(sharedFiles("all", "all"), ["*"]);
  assert.deepEqual(sharedFiles("all", ["src/a.ts"]), ["src/a.ts"]);
  assert.deepEqual(sharedFiles(["src/a.ts"], "all"), ["src/a.ts"]);
  assert.deepEqual(sharedFiles(["src/a.ts"], ["src/a.ts", "src/b.ts"]), ["src/a.ts"]);
  assert.equal(sharedFiles(["src/a.ts"], ["src/b.ts"]), undefined);
});

test("a failed file read never costs a holder its slot (D-108)", () => {
  // Both hold slots. A failed child read gives b the files "all", which overlaps a.
  const a = parent("a", "2026-12-01T10:00:00.000Z");
  const b = parent("b", "2026-12-01T10:01:00.000Z", "all");
  const c = parent("c", "2026-12-01T09:00:00.000Z");
  const plan = planParentSlots([a, b, c], new Set(["a", "b"]), 2);
  assert.deepEqual(
    plan.holders.map((p) => p.id),
    ["a", "b"],
  );
  assert.deepEqual(plan.released, []);
  // The older waiting parent does not take a holder's slot in the same tick.
  assert.deepEqual(plan.taken, []);
  assert.equal(
    plan.waits.get("c")?.kind === "slot" || plan.waits.get("c")?.kind === "overlap",
    true,
  );
});
