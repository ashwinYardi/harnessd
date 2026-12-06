import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LinearSurvey } from "@harnessd/shared";
import { parse as parseToml } from "smol-toml";
import { HttpError } from "../server/router.ts";
import {
  applyLinearAdoption,
  createAdoptionStates,
  isLinearAdopted,
  linearAdoptionView,
  parseLinearAdoptBody,
  validateLinearAdoption,
  writeLinearAdoption,
} from "./adopt.ts";
import type { LinearClient } from "./client.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const SURVEY: LinearSurvey = {
  teams: [
    {
      id: "team-ops",
      key: "OPS",
      name: "Operations",
      states: [
        { id: "s-todo", name: "Todo", type: "unstarted", position: 0 },
        { id: "s-doing", name: "Doing", type: "started", position: 1 },
        { id: "s-done", name: "Done", type: "completed", position: 2 },
        { id: "s-canceled", name: "Canceled", type: "canceled", position: 3 },
      ],
      labels: [
        { id: "l-api", name: "area:api" },
        { id: "l-ui", name: "area:ui" },
      ],
      projects: [
        {
          id: "p-atlas",
          name: "Atlas",
          milestones: [
            { id: "m-beta", name: "Beta" },
            { id: "m-ga", name: "GA" },
          ],
        },
      ],
      openByState: {},
      openByLabel: {},
      sampleIssues: [],
    },
  ],
};

/** The body an owner confirms for the fixture: create the missing Needs input state. */
const BODY = {
  team_id: "OPS",
  project: "Atlas",
  milestone: "Beta",
  states: {
    backlog: "Todo",
    ready: "Todo",
    in_progress: "Doing",
    in_review: "Doing",
    done: "Done",
    needs_input: "Needs input",
    canceled: "Canceled",
  },
  area_labels: ["area:api"],
  createStates: ["needs_input"],
} as const;

test("parseLinearAdoptBody checks the shape and never throws away a named state", () => {
  const parsed = parseLinearAdoptBody(BODY);
  assert.equal(parsed.team_id, "OPS");
  assert.deepEqual(parsed.createStates, ["needs_input"]);
  assert.throws(
    () => parseLinearAdoptBody({}),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "invalid_body");
      return true;
    },
  );
  assert.throws(() => parseLinearAdoptBody({ team_id: "OPS", states: { nope: "Todo" } }));
  assert.throws(() => parseLinearAdoptBody({ team_id: "OPS", extra: true }));
});

test("validateLinearAdoption checks every name against the survey", () => {
  const plan = validateLinearAdoption(SURVEY, parseLinearAdoptBody(BODY));
  assert.equal(plan.teamId, "OPS");
  assert.equal(plan.projectId, "p-atlas");
  assert.equal(plan.milestone, "Beta");
  assert.equal(plan.states.ready, "Todo");
  assert.deepEqual(plan.areaLabels, ["area:api"]);
  assert.deepEqual(plan.createStates, ["needs_input"]);

  try {
    validateLinearAdoption(SURVEY, {
      team_id: "NOPE",
      project: "Atlas",
      milestone: "Beta",
      states: { ready: "Nowhere" },
      area_labels: ["area:none"],
    });
    assert.fail("expected a 400");
  } catch (error) {
    assert.ok(error instanceof HttpError);
    assert.equal(error.code, "invalid_body");
    assert.match(error.message, /NOPE/);
    assert.equal(error.fields?.team_id !== undefined, true);
  }
});

test("a missing state is allowed only when the body creates it", () => {
  const withoutCreate = parseLinearAdoptBody({
    team_id: "OPS",
    states: { needs_input: "Needs input" },
  });
  assert.throws(
    () => validateLinearAdoption(SURVEY, withoutCreate),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.fields?.["states.needs_input"] !== undefined, true);
      return true;
    },
  );
});

test("createAdoptionStates creates only the missing states, through the client", async () => {
  const calls: Array<{ team: string; name: string; type: string }> = [];
  const client = {
    async createState(team: string, name: string, type: string) {
      calls.push({ team, name, type });
      return { id: `new-${name}`, name, type };
    },
  } as unknown as LinearClient;
  const plan = validateLinearAdoption(SURVEY, parseLinearAdoptBody(BODY));
  const created = await createAdoptionStates(client, plan);
  assert.deepEqual(created, { needs_input: "Needs input" });
  assert.deepEqual(calls, [{ team: "team-ops", name: "Needs input", type: "started" }]);

  const already = validateLinearAdoption(
    SURVEY,
    parseLinearAdoptBody({ ...BODY, states: { ...BODY.states, needs_input: "Doing" } }),
  );
  assert.deepEqual(await createAdoptionStates(client, already), {});
});

test("applyLinearAdoption writes only [linear] and keeps every comment and table", () => {
  const before = [
    "# keep this comment",
    'repos = ["/repo"]',
    "# linear lives here",
    "[linear]",
    'team_id = "OLD"',
    'project = "Old"  # the old project',
    "",
    "[agents.coordinator]",
    'role = "coordinator"',
    "",
    "# a trailing comment",
    "[daemon]",
    "port = 0",
    "",
  ].join("\n");
  const after = applyLinearAdoption(before, {
    team_id: "OPS",
    project: "Atlas",
    milestone: "Beta",
    states: {
      backlog: "Todo",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "Doing",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    area_labels: ["area:api", "area:ui"],
    adopted_at: "2026-12-06T10:00:00.000Z",
  });
  for (const comment of [
    "# keep this comment",
    "# linear lives here",
    "# the old project",
    "# a trailing comment",
  ]) {
    assert.equal(after.includes(comment), true, comment);
  }
  const toml = parseToml(after) as {
    linear: {
      team_id: string;
      project: string;
      milestone: string;
      area_labels: string[];
      adopted_at: string;
      states: Record<string, string>;
    };
    agents: { coordinator: { role: string } };
    daemon: { port: number };
  };
  assert.equal(toml.linear.team_id, "OPS");
  assert.equal(toml.linear.project, "Atlas");
  assert.equal(toml.linear.milestone, "Beta");
  assert.deepEqual(toml.linear.area_labels, ["area:api", "area:ui"]);
  assert.equal(toml.linear.adopted_at, "2026-12-06T10:00:00.000Z");
  assert.equal(toml.linear.states.ready, "Todo");
  assert.equal(toml.agents.coordinator.role, "coordinator");
  assert.equal(toml.daemon.port, 0);
});

test("writeLinearAdoption validates the new text before it writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-adopt-"));
  roots.push(root);
  const path = join(root, "config.toml");
  await writeFile(path, '# keep\n[linear]\nteam_id = "OPS"\n');
  await writeLinearAdoption(path, {
    team_id: "OPS",
    milestone: "Beta",
    states: {
      backlog: "Todo",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "Doing",
      done: "Done",
      needs_input: "Done",
      canceled: "Canceled",
    },
    adopted_at: "2026-12-06T10:00:00.000Z",
  });
  const text = await readFile(path, "utf8");
  assert.match(text, /# keep/);
  assert.match(text, /milestone = "Beta"/);
});

test("isLinearAdopted matches the linear.adopted check", () => {
  assert.equal(isLinearAdopted(undefined), false);
  assert.equal(isLinearAdopted({ team_id: "OPS" }), true);
  assert.equal(isLinearAdopted({ team_id: "OPS", adopted_at: "2026-12-06T10:00:00.000Z" }), true);
  assert.equal(isLinearAdopted({ team_id: "OPS", states: { ready: "Todo" } }), false);
  assert.equal(isLinearAdopted({ team_id: "OPS", milestone: "Beta" }), false);
  assert.equal(linearAdoptionView({ team_id: "OPS", states: { ready: "Todo" } }).adopted, false);
});
