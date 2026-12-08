import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LinearAdoptRequest, LinearSurvey } from "@harnessd/shared";
import { parse as parseToml } from "smol-toml";
import { loadConfig } from "../config/load.ts";
import { HttpError } from "../server/router.ts";
import {
  applyLinearAdoption,
  createAdoptionStates,
  isLinearAdopted,
  linearAdoptionView,
  parseLinearAdoptBody,
  prepareLinearAdoption,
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
        { id: "s-backlog", name: "Backlog", type: "backlog", position: 0 },
        { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
        { id: "s-doing", name: "Doing", type: "started", position: 2 },
        { id: "s-review", name: "In Review", type: "started", position: 3 },
        { id: "s-done", name: "Done", type: "completed", position: 4 },
        { id: "s-canceled", name: "Canceled", type: "canceled", position: 5 },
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
const BODY: LinearAdoptRequest = {
  team_id: "OPS",
  project: "Atlas",
  milestone: "Beta",
  states: {
    backlog: "Backlog",
    ready: "Todo",
    in_progress: "Doing",
    in_review: "In Review",
    done: "Done",
    needs_input: "Needs input",
    canceled: "Canceled",
  },
  area_labels: ["area:api"],
  createStates: ["needs_input"],
  title_pattern: "[Area] Title",
  body_template: "## Goal\n\n## Done when",
};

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

test("an empty or null project or milestone means none (MET-460 R5)", () => {
  const empty = parseLinearAdoptBody({
    team_id: "OPS",
    project: "",
    milestone: "",
  });
  assert.equal(empty.project, undefined);
  assert.equal(empty.milestone, undefined);
  const nulls = parseLinearAdoptBody({
    team_id: "OPS",
    project: null,
    milestone: null,
  });
  assert.equal(nulls.project, undefined);
  assert.equal(nulls.milestone, undefined);

  const plan = validateLinearAdoption(
    SURVEY,
    parseLinearAdoptBody({ ...BODY, project: "", milestone: "" }),
  );
  assert.equal(plan.project, "");
  assert.equal(plan.milestone, "");
});

test("validateLinearAdoption checks every name against the survey", () => {
  const plan = validateLinearAdoption(SURVEY, parseLinearAdoptBody(BODY));
  assert.equal(plan.teamId, "OPS");
  assert.equal(plan.projectId, "p-atlas");
  assert.equal(plan.milestone, "Beta");
  assert.equal(plan.states.ready, "Todo");
  assert.deepEqual(plan.areaLabels, ["area:api"]);
  assert.deepEqual(plan.createStates, ["needs_input"]);
  assert.equal(plan.titlePattern, "[Area] Title");
  assert.equal(plan.bodyTemplate, "## Goal\n\n## Done when");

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

test("canonical values: a team display name saves its key and a milestone UUID saves its name", () => {
  const plan = validateLinearAdoption(SURVEY, {
    team_id: "Operations",
    project: "p-atlas",
    milestone: "m-beta",
    states: {
      backlog: "Backlog",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "In Review",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    createStates: ["needs_input"],
  });
  assert.equal(plan.teamId, "OPS");
  assert.equal(plan.project, "Atlas");
  assert.equal(plan.milestone, "Beta");
});

test("two harnessd states mapped to one Linear state are refused before any write", () => {
  assert.throws(
    () =>
      validateLinearAdoption(SURVEY, {
        ...BODY,
        states: { ...BODY.states, in_review: "Doing" },
      }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, "invalid_body");
      assert.match(error.message, /in_progress/);
      assert.match(error.message, /in_review/);
      assert.equal(error.fields?.["states.in_review"] !== undefined, true);
      return true;
    },
  );
});

test("every unknown area label is reported, not only the last (MET-460 R8)", () => {
  assert.throws(
    () =>
      validateLinearAdoption(SURVEY, {
        ...BODY,
        area_labels: ["area:none", "area:missing"],
      }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, "invalid_body");
      const detail = error.fields?.area_labels ?? "";
      assert.match(detail, /area:none/);
      assert.match(detail, /area:missing/);
      return true;
    },
  );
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

  const already = {
    ...plan,
    states: { ...plan.states, needs_input: "In Review" },
  };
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
      backlog: "Backlog",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "In Review",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    area_labels: ["area:api", "area:ui"],
    title_pattern: "[Area] Title",
    body_template: "## Goal\n\n## Done when",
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
    task_source: string;
    linear: {
      team_id: string;
      project: string;
      milestone: string;
      area_labels: string[];
      adopted: boolean;
      adopted_at: string;
      states: Record<string, string>;
    };
    agents: { coordinator: { role: string } };
    daemon: { port: number };
  };
  assert.equal(toml.task_source, "linear");
  assert.equal(toml.linear.team_id, "OPS");
  assert.equal(toml.linear.project, "Atlas");
  assert.equal(toml.linear.milestone, "Beta");
  assert.deepEqual(toml.linear.area_labels, ["area:api", "area:ui"]);
  assert.equal(toml.linear.adopted_at, "2026-12-06T10:00:00.000Z");
  assert.equal(toml.linear.adopted, true);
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
    project: "",
    milestone: "",
    states: {
      backlog: "Backlog",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "In Review",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    area_labels: [],
    title_pattern: "",
    body_template: "",
    adopted_at: "2026-12-06T10:00:00.000Z",
  });
  const text = await readFile(path, "utf8");
  assert.match(text, /# keep/);
  assert.match(text, /project = ""/);
  assert.match(text, /milestone = ""/);
  assert.match(text, /area_labels = \[\]/);
});

test("writeLinearAdoption re-reads under the lock, so a concurrent save survives (MET-460 R5)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-adopt-lock-"));
  roots.push(root);
  const path = join(root, "config.toml");
  const linear = {
    team_id: "OPS",
    project: "Atlas",
    milestone: "Beta",
    states: {
      backlog: "Backlog",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "In Review",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    area_labels: ["area:api"],
    title_pattern: "",
    body_template: "",
    adopted_at: "2026-12-06T10:00:00.000Z",
  };
  await writeFile(path, '# keep\n[linear]\nteam_id = "OPS"\n');
  // The preview reads the file before the remote state calls.
  await prepareLinearAdoption(path, linear);
  // A different save lands while those calls are in flight.
  await writeFile(path, '# keep\n[linear]\nteam_id = "OPS"\n\n[daemon]\nport = 4747\n');
  await writeLinearAdoption(path, linear);
  const text = await readFile(path, "utf8");
  assert.match(text, /port = 4747/);
  assert.match(text, /project = "Atlas"/);
  assert.match(text, /adopted_at = "2026-12-06T10:00:00.000Z"/);
});

test("adopting with none clears inherited global project, milestone and labels (MET-460 R7)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-adopt-none-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const projectDir = join(root, "global", "projects", "app");
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(globalDir, "config.toml"),
    [
      "[linear]",
      'team_id = "OLD"',
      'project = "Other"',
      'milestone = "Old"',
      'area_labels = ["area:other"]',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(projectDir, "config.toml"),
    ['repos = ["/repo"]', 'task_source = "linear"', "", "[linear]", 'team_id = "OPS"', ""].join(
      "\n",
    ),
  );
  const linear = {
    team_id: "OPS",
    project: "",
    milestone: "",
    states: {
      backlog: "Backlog",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "In Review",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    area_labels: [],
    title_pattern: "",
    body_template: "",
    adopted_at: "2026-12-06T10:00:00.000Z",
  };
  await writeLinearAdoption(join(projectDir, "config.toml"), linear);
  const merged = await loadConfig({ globalDir, projectDir });
  assert.equal(merged.linear.project, "");
  assert.equal(merged.linear.milestone, "");
  assert.deepEqual(merged.linear.area_labels, []);
});

test("isLinearAdopted matches the linear.adopted check", () => {
  assert.equal(isLinearAdopted(undefined), false);
  assert.equal(isLinearAdopted({ team_id: "OPS" }), true);
  assert.equal(isLinearAdopted({ team_id: "OPS", adopted_at: "2026-12-06T10:00:00.000Z" }), true);
  assert.equal(isLinearAdopted({ team_id: "OPS", states: { ready: "Todo" } }), false);
  assert.equal(isLinearAdopted({ team_id: "OPS", milestone: "Beta" }), false);
  // A newly connected Project is pending until the owner confirms.
  assert.equal(isLinearAdopted({ team_id: "OPS", adopted: false }), false);
  assert.equal(linearAdoptionView({ team_id: "OPS", adopted: false }).adopted, false);
  assert.equal(isLinearAdopted({ team_id: "OPS", adopted: true }), true);
});
