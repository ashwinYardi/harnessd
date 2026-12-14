import assert from "node:assert/strict";
import { test } from "node:test";
import {
  firstRoute,
  hashProject,
  hrefFor,
  parseRoute,
  projectHref,
  type RouteEntry,
  viewHash,
} from "./route.ts";
import { VIEWS } from "./views.ts";

/** The routes table's id and path columns, as routes.tsx builds them (MET-303). */
const ROUTES = [
  { id: "studio", path: "/studio" },
  { id: "coordinator", path: "/coordinator" },
  { id: "board", path: "/board" },
  { id: "team", path: "/team" },
  { id: "docs", path: "/docs" },
  { id: "logs", path: "/logs" },
  { id: "settings", path: "/settings" },
] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;

test("parseRoute reads the view from the hash, and Studio is the default view (MET-326)", () => {
  assert.deepEqual(parseRoute("", ROUTES), { view: "studio" });
  assert.deepEqual(parseRoute("#", ROUTES), { view: "studio" });
  assert.deepEqual(parseRoute("#/", ROUTES), { view: "studio" });
  assert.deepEqual(parseRoute("#/studio", ROUTES), { view: "studio" });
  assert.deepEqual(parseRoute("#/board", ROUTES), { view: "board" });
  assert.deepEqual(parseRoute("#/coordinator", ROUTES), { view: "coordinator" });
  assert.deepEqual(parseRoute("#/team", ROUTES), { view: "team" });
  assert.deepEqual(parseRoute("#/logs", ROUTES), { view: "logs" });
  assert.deepEqual(parseRoute("#/settings", ROUTES), { view: "settings", page: "connections" });
});

test("parseRoute keeps the open doc's path under the Docs view (MET-1045)", () => {
  assert.deepEqual(parseRoute("#/docs", ROUTES), { view: "docs" });
  assert.deepEqual(parseRoute("#/docs/app/docs/SPEC.md", ROUTES), { view: "docs" });
  assert.deepEqual(parseRoute("#/p/web/docs/vault/note.md?h=intro", ROUTES), { view: "docs" });
  assert.deepEqual(parseRoute("#/docsx", ROUTES), { view: "studio" });
});

test("parseRoute sends an unknown hash to Studio", () => {
  assert.deepEqual(parseRoute("#/nope", ROUTES), { view: "studio" });
  assert.deepEqual(parseRoute("#agents-title", ROUTES), { view: "studio" });
});

test("Studio is the first row of VIEWS, and every go key is unique (MET-326)", () => {
  assert.equal(VIEWS[0]?.id, "studio");
  assert.equal(VIEWS[0]?.path, "/studio");
  assert.equal(VIEWS[0]?.go, "s");
  assert.equal(VIEWS.find((v) => v.id === "settings")?.go, ",");
  const keys = VIEWS.map((v) => v.go);
  assert.equal(new Set(keys).size, keys.length, `duplicate go key in ${keys.join(" ")}`);
});

test("the real table's old hashes keep working", () => {
  for (const view of VIEWS) {
    const route = parseRoute(`#${view.path}`, VIEWS);
    assert.equal(route.view, view.id);
  }
  assert.deepEqual(parseRoute("#/agents", VIEWS), { view: "team" });
});

test("the old #/agents hash resolves to Team, and links name the live path (MET-303)", () => {
  assert.deepEqual(parseRoute("#/agents", ROUTES), { view: "team" });
  assert.deepEqual(parseRoute("#/agents/", ROUTES), { view: "team" });
  assert.equal(hrefFor({ view: "team" }, ROUTES), "#/team");
});

test("hrefFor and parseRoute agree", () => {
  for (const route of ROUTES) {
    if (route.id === "settings") continue;
    assert.deepEqual(parseRoute(hrefFor({ view: route.id }, ROUTES), ROUTES), { view: route.id });
  }
});

test("Settings has three pages, Connections by default (MET-1037)", () => {
  assert.deepEqual(parseRoute("#/settings", ROUTES), { view: "settings", page: "connections" });
  assert.deepEqual(parseRoute("#/settings/connections", ROUTES), {
    view: "settings",
    page: "connections",
  });
  assert.deepEqual(parseRoute("#/settings/team", ROUTES), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/settings/nope", ROUTES), {
    view: "settings",
    page: "connections",
  });
  assert.equal(hrefFor({ view: "settings", page: "team" }, ROUTES), "#/settings/team");
});

test("the settings row's own path drives links and parsing", () => {
  const renamed = [
    { id: "board", path: "/board" },
    { id: "settings", path: "/preferences" },
  ] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;
  assert.equal(hrefFor({ view: "settings", page: "team" }, renamed), "#/preferences/team");
  assert.deepEqual(parseRoute("#/preferences/team", renamed), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/preferences", renamed), { view: "settings", page: "connections" });
  assert.deepEqual(parseRoute("#/preferences/nope", renamed), {
    view: "settings",
    page: "connections",
  });
  assert.equal(hrefFor({ view: "settings" }, renamed), "#/preferences/connections");
  assert.equal(hrefFor({ view: "board" }, renamed), "#/board");
});

test("a nested row path opens that view, not the default", () => {
  const nested = [
    { id: "board", path: "/board" },
    { id: "team", path: "/tools/agents" },
  ] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;
  assert.equal(hrefFor({ view: "team" }, nested), "#/tools/agents");
  assert.deepEqual(parseRoute("#/tools/agents", nested), { view: "team" });
  assert.deepEqual(parseRoute("#/nope", nested), { view: "board" });
});

test("an exact table path wins over the settings sub-pages", () => {
  const withTeam = [
    { id: "board", path: "/board" },
    { id: "team", path: "/settings/agents" },
    { id: "settings", path: "/settings" },
  ] as const satisfies ReadonlyArray<Pick<RouteEntry, "id" | "path">>;
  assert.equal(hrefFor({ view: "team" }, withTeam), "#/settings/agents");
  assert.deepEqual(parseRoute("#/settings/agents", withTeam), { view: "team" });
  assert.deepEqual(parseRoute("#/settings/team", withTeam), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/settings", withTeam), { view: "settings", page: "connections" });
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

test("the Project prefix wraps the view hash: #/p/<name>/<view> (MET-410)", () => {
  assert.equal(hashProject("#/p/web/board"), "web");
  assert.equal(hashProject("#/p/web"), "web");
  assert.equal(hashProject("#/p/web/"), "web");
  assert.equal(hashProject("#/board"), undefined);
  assert.equal(hashProject(""), undefined);
  assert.equal(viewHash("#/p/web/settings/team"), "#/settings/team");
  assert.equal(viewHash("#/p/web"), "#/");
  assert.equal(viewHash("#/board"), "#/board");
  // The routes table stays the one view list: the prefix adds no entries.
  assert.deepEqual(parseRoute("#/p/web/board", ROUTES), { view: "board" });
  assert.deepEqual(parseRoute("#/p/web/settings/team", ROUTES), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/p/web", ROUTES), { view: "studio" });
  assert.deepEqual(parseRoute("#/p/web/agents", ROUTES), { view: "team" });
});

test("hrefFor puts the Project prefix before the view, and none for the legacy loop", () => {
  assert.equal(hrefFor({ view: "board" }, ROUTES, "web"), "#/p/web/board");
  assert.equal(
    hrefFor({ view: "settings", page: "connections" }, ROUTES, "web"),
    "#/p/web/settings/connections",
  );
  assert.equal(hrefFor({ view: "board" }, ROUTES, undefined), "#/board");
  assert.equal(projectHref("#/p/web/team", "api"), "#/p/api/team");
  assert.equal(projectHref("#/team", "api"), "#/p/api/team");
  assert.equal(projectHref("", "api"), "#/p/api/");
});

test("firstRoute treats a hash with only the Project prefix as no view", () => {
  const loop = { state: "setup", blocking: ["harness.claude"], repo: "r" } as never;
  assert.deepEqual(firstRoute("#/p/web", loop), { view: "settings", page: "harnesses" });
  assert.deepEqual(firstRoute("#/p/web/", loop), { view: "settings", page: "harnesses" });
  assert.equal(firstRoute("#/p/web/board", loop), undefined);
});

test("the Global settings scope is a flag in the settings hash (MET-1037)", () => {
  assert.deepEqual(parseRoute("#/settings/connections?scope=global", ROUTES), {
    view: "settings",
    page: "connections",
    scope: "global",
  });
  assert.deepEqual(parseRoute("#/p/web/settings/harnesses?scope=global", ROUTES), {
    view: "settings",
    page: "harnesses",
    scope: "global",
  });
  assert.deepEqual(parseRoute("#/settings?scope=global", ROUTES), {
    view: "settings",
    page: "connections",
    scope: "global",
  });
  // No flag, or another value: the Project (or repo) scope, with no scope key.
  assert.deepEqual(parseRoute("#/settings/team", ROUTES), { view: "settings", page: "team" });
  assert.deepEqual(parseRoute("#/settings/team?scope=web", ROUTES), {
    view: "settings",
    page: "team",
  });
  // The flag belongs to Settings only.
  assert.deepEqual(parseRoute("#/board?scope=global", ROUTES), { view: "board" });
});

test("hrefFor writes the Global flag, and parseRoute reads it back (MET-1037)", () => {
  const global = { view: "settings", page: "connections", scope: "global" } as const;
  assert.equal(hrefFor(global, ROUTES), "#/settings/connections?scope=global");
  assert.equal(hrefFor(global, ROUTES, "web"), "#/p/web/settings/connections?scope=global");
  assert.deepEqual(parseRoute(hrefFor(global, ROUTES, "web"), ROUTES), global);
  assert.equal(hrefFor({ view: "settings", page: "team" }, ROUTES, "web"), "#/p/web/settings/team");
});
