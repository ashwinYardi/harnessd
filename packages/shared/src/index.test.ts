import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, HARNESSES, isHarnessId, parseConfigFile, VERSION } from "./index.ts";

test("VERSION is semver", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});

test("isHarnessId accepts known harnesses only", () => {
  for (const id of HARNESSES) assert.equal(isHarnessId(id), true);
  assert.equal(isHarnessId("vim"), false);
});

test("limits.max_projects and limits.max_runs default to 2 and 4 (D-092)", () => {
  assert.equal(DEFAULT_SETTINGS.limits.max_projects, 2);
  assert.equal(DEFAULT_SETTINGS.limits.max_runs, 4);
  assert.equal(DEFAULT_SETTINGS.limits.max_parents, 1);
  assert.equal(DEFAULT_SETTINGS.limits.max_concurrent, 1);
});

test("the global layer takes max_projects and max_runs as integers >= 1 (D-092)", () => {
  const file = parseConfigFile({ limits: { max_projects: 3, max_runs: 6 } }, "config.toml");
  assert.equal(file.limits?.max_projects, 3);
  assert.equal(file.limits?.max_runs, 6);
  for (const key of ["max_projects", "max_runs"]) {
    for (const bad of [0, 1.5, "2"]) {
      assert.throws(
        () => parseConfigFile({ limits: { [key]: bad } }, "config.toml"),
        (e: Error) =>
          e.message.includes(`limits.${key}`) && e.message.includes("expected an integer >= 1"),
      );
    }
  }
});

test("a Project or repo layer may not set max_projects or max_runs (D-092)", () => {
  for (const scope of ["project", "repo"] as const) {
    for (const key of ["max_projects", "max_runs"]) {
      assert.throws(
        () => parseConfigFile({ limits: { [key]: 2 } }, "config.toml", scope),
        (e: Error) =>
          e.message.includes(`limits.${key}`) &&
          e.message.includes("only valid in the global config.toml"),
      );
    }
    const file = parseConfigFile(
      { limits: { max_parents: 2, max_concurrent: 3 } },
      "config.toml",
      scope,
    );
    assert.equal(file.limits?.max_parents, 2);
    assert.equal(file.limits?.max_concurrent, 3);
  }
});
