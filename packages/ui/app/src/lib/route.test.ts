import assert from "node:assert/strict";
import { test } from "node:test";
import { firstRoute, hrefFor, parseRoute, type RouteEntry } from "./route.ts";

/** The routes table's id and path columns, as routes.tsx builds them. */
const ROUTES = [
  { id: "board", path: "/board" },
  { id: "agents", path: "/agents" },
  { id: "logs", path: "/logs" },
  { id: "settings", path: "/settings" },
] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;

test("parseRoute reads the view from the hash, and Board is the default", () => {
  assert.deepEqual(parseRoute("", ROUTES), { view: "board" });
  assert.deepEqual(parseRoute("#/", ROUTES), { view: "board" });
  assert.deepEqual(parseRoute("#/agents", ROUTES), { view: "agents" });
  assert.deepEqual(parseRoute("#/logs", ROUTES), { view: "logs" });
  assert.deepEqual(parseRoute("#/settings", ROUTES), { view: "settings", page: "harnesses" });
});

test("parseRoute sends an unknown hash to Board", () => {
  assert.deepEqual(parseRoute("#/nope", ROUTES), { view: "board" });
  assert.deepEqual(parseRoute("#agents-title", ROUTES), { view: "board" });
});

test("hrefFor and parseRoute agree", () => {
  for (const route of ROUTES) {
    if (route.id === "settings") continue;
    assert.deepEqual(parseRoute(hrefFor({ view: route.id }, ROUTES), ROUTES), { view: route.id });
  }
});

test("Settings has three pages, Harnesses by default", () => {
  assert.deepEqual(parseRoute("#/settings", ROUTES), { view: "settings", page: "harnesses" });
  assert.deepEqual(parseRoute("#/settings/connections", ROUTES), {
    view: "settings",
    page: "connections",
  });
  assert.deepEqual(parseRoute("#/settings/team", ROUTES), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/settings/nope", ROUTES), { view: "settings", page: "harnesses" });
  assert.equal(hrefFor({ view: "settings", page: "team" }, ROUTES), "#/settings/team");
});

test("the settings row's own path drives links and parsing", () => {
  const renamed = [
    { id: "board", path: "/board" },
    { id: "settings", path: "/preferences" },
  ] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;
  assert.equal(hrefFor({ view: "settings", page: "team" }, renamed), "#/preferences/team");
  assert.deepEqual(parseRoute("#/preferences/team", renamed), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/preferences", renamed), { view: "settings", page: "harnesses" });
  assert.deepEqual(parseRoute("#/preferences/nope", renamed), {
    view: "settings",
    page: "harnesses",
  });
  assert.equal(hrefFor({ view: "settings" }, renamed), "#/preferences/harnesses");
  assert.equal(hrefFor({ view: "board" }, renamed), "#/board");
});

test("a nested row path opens that view, not the default", () => {
  const nested = [
    { id: "board", path: "/board" },
    { id: "agents", path: "/tools/agents" },
  ] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;
  assert.equal(hrefFor({ view: "agents" }, nested), "#/tools/agents");
  assert.deepEqual(parseRoute("#/tools/agents", nested), { view: "agents" });
  assert.deepEqual(parseRoute("#/nope", nested), { view: "board" });
});

test("an exact table path wins over the settings sub-pages", () => {
  const withAgents = [
    { id: "board", path: "/board" },
    { id: "agents", path: "/settings/agents" },
    { id: "settings", path: "/settings" },
  ] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;
  assert.equal(hrefFor({ view: "agents" }, withAgents), "#/settings/agents");
  assert.deepEqual(parseRoute("#/settings/agents", withAgents), { view: "agents" });
  assert.deepEqual(parseRoute("#/settings/team", withAgents), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/settings", withAgents), { view: "settings", page: "harnesses" });
});

test("firstRoute opens Settings → Harnesses on first launch while a required check blocks", () => {
  assert.deepEqual(firstRoute("", { state: "setup", blocking: ["harness.claude-code.cli"] }), {
    view: "settings",
    page: "harnesses",
  });
  assert.deepEqual(firstRoute("", { state: "setup", blocking: ["linear.key"] }), {
    view: "settings",
    page: "harnesses",
  });
  assert.equal(
    firstRoute("#/logs", { state: "setup", blocking: ["linear.key"] }),
    undefined,
    "a chosen view stays",
  );
  assert.equal(firstRoute("", { state: "running", blocking: [] }), undefined);
  assert.equal(firstRoute("", { state: "setup", blocking: [] }), undefined);
});
