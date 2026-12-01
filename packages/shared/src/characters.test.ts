import { deepEqual, equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { CHARACTERS, pickCharacter } from "./characters.ts";

test("seeded picks balance a five-person team, exhaust the set, then reuse the least-used", () => {
  let seed = 42;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  equal(CHARACTERS.length, 12);
  for (const look of ["woman", "man"]) {
    equal(CHARACTERS.filter((preset) => preset.look === look).length, 6);
  }
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(pickCharacter(ids, random));
  equal(new Set(ids).size, 12);
  for (const look of ["woman", "man"]) {
    ok(
      CHARACTERS.filter((preset) => preset.look === look && ids.slice(0, 5).includes(preset.id))
        .length >= 2,
    );
  }
  const first = ids[0] as string;
  deepEqual(pickCharacter([...ids, ...ids.slice(1)], random), first);
});
