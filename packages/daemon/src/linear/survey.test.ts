import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LinearClient, LinearError } from "./client.ts";
import { createLinearLimitGate } from "./limit-gate.ts";
import { headingsOf, surveyWorkspace } from "./survey.ts";

import {
  answerSurvey,
  estimateComplexity,
  type FakeSurveyIssue,
  type FakeSurveyTeam,
  LINEAR_COMPLEXITY_LIMIT,
} from "./survey-fake.test-util.ts";

interface Fixture {
  teams: { nodes: FakeSurveyTeam[] };
  issues: Record<string, { nodes: FakeSurveyIssue[] }>;
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/survey-workspace.json", import.meta.url), "utf8"),
) as Fixture;

const fixtureIssues = Object.fromEntries(
  Object.entries(fixture.issues).map(([team, issues]) => [team, issues.nodes]),
);

/** A fake GraphQL server over a workspace; it records each operation. */
function server(
  teams: FakeSurveyTeam[] = fixture.teams.nodes,
  issues: Record<string, FakeSurveyIssue[]> = fixtureIssues,
) {
  const sent: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    sent.push(payload);
    const data = answerSurvey(teams, issues, payload);
    if (data !== undefined) return Response.json({ data });
    const name = /query (\w+)/.exec(payload.query)?.[1];
    return Response.json({ errors: [{ message: `unexpected query ${name}` }] });
  }) as typeof fetch;
  return { fetch: fakeFetch, sent };
}

function client(fake = server()) {
  return {
    ...fake,
    linear: new LinearClient({ apiKey: async () => "lin_api_survey", fetch: fake.fetch }),
  };
}

test("the survey reads both teams, their states, labels, projects and open work (D-096)", async () => {
  const { linear, sent } = client();
  const survey = await surveyWorkspace(linear);

  assert.deepEqual(
    survey.teams.map((team) => [team.key, team.name]),
    [
      ["OPS", "Operations"],
      ["WEB", "Website"],
    ],
  );

  const ops = survey.teams[0];
  assert.ok(ops);
  assert.deepEqual(
    ops.states.map((state) => [state.name, state.type, state.position]),
    [
      ["Todo", "unstarted", 0],
      ["Doing", "started", 1],
      ["Blocked", "started", 2],
      ["Done", "completed", 3],
      ["Canceled", "canceled", 4],
    ],
  );
  assert.equal(
    ops.states.some((state) => state.name === "Needs input"),
    false,
    "this workspace has no Needs input state",
  );
  assert.deepEqual(
    ops.labels.map((label) => label.name),
    ["area:api", "area:ui"],
  );
  assert.deepEqual(ops.projects, [
    {
      id: "0a7a5000-0000-4000-8000-00000000a7a5",
      name: "Atlas",
      milestones: [
        { id: "milestone-beta", name: "Beta" },
        { id: "milestone-ga", name: "GA" },
      ],
    },
  ]);
  assert.deepEqual(ops.openByState, { Todo: 1, Doing: 1, Blocked: 1 });
  assert.deepEqual(ops.openByLabel, { "area:api": 2, "area:ui": 2 });
  assert.equal(ops.sampleIssues.length, 3, "the canceled issue is not an open sample");
  assert.deepEqual(ops.sampleIssues[0], {
    key: "OPS-1",
    title: "Ship the intake",
    state: "Todo",
    labels: ["area:api"],
    project: "Atlas",
    milestone: "Beta",
    headings: ["Goal", "Notes"],
  });
  assert.deepEqual(
    ops.sampleIssues.map((issue) => issue.key),
    ["OPS-1", "OPS-2", "OPS-3"],
  );

  const web = survey.teams[1];
  assert.ok(web);
  assert.deepEqual(web.openByState, { Todo: 1 });
  assert.deepEqual(web.openByLabel, { "area:web": 1 });
  assert.deepEqual(web.projects, []);

  // One teams read, then one structure read and one issues read per team. Nothing writes.
  assert.deepEqual(
    sent.map((request) => /query (\w+)/.exec(request.query)?.[1]),
    ["SurveyTeams", "SurveyTeam", "SurveyIssues", "SurveyTeam", "SurveyIssues"],
  );
  assert.equal(
    sent.some((request) => /mutation/.test(request.query)),
    false,
  );
  assert.deepEqual(sent[2]?.variables.filter, {
    team: { id: { eq: "team-ops" } },
    state: { type: { neq: "completed" } },
  });
});

/** A workspace past one page of every list: 2 teams, 120 issues, 10 projects, 120 labels. */
function largeWorkspace(): { teams: FakeSurveyTeam[]; issues: Record<string, FakeSurveyIssue[]> } {
  const teams: FakeSurveyTeam[] = [];
  const issues: Record<string, FakeSurveyIssue[]> = {};
  for (const key of ["BIG", "TWO"]) {
    const id = `team-${key}`;
    const labels = Array.from({ length: 120 }, (_, n) => ({
      id: `${id}-l${n}`,
      name: `label-${n}`,
    }));
    teams.push({
      id,
      key,
      name: key,
      states: {
        nodes: Array.from({ length: 105 }, (_, n) => ({
          id: `${id}-s${n}`,
          name: `State ${n}`,
          type: "started",
          position: n,
        })),
      },
      labels: { nodes: labels },
      projects: {
        nodes: Array.from({ length: 25 }, (_, p) => ({
          id: `${id}-p${p}`,
          name: `Project ${p}`,
          projectMilestones: {
            nodes: Array.from({ length: p === 0 ? 30 : 2 }, (_, m) => ({
              id: `${id}-p${p}-m${m}`,
              name: `M${m}`,
            })),
          },
        })),
      },
    });
    issues[id] = Array.from({ length: 120 }, (_, n) => ({
      id: `${id}-i${n}`,
      identifier: `${key}-${n}`,
      title: `Issue ${n}`,
      description: "## Goal",
      state: { name: n % 2 === 0 ? "State 0" : "State 1", type: "started" },
      labels: { nodes: [{ name: `label-${n % 50}` }] },
      project: null,
      projectMilestone: null,
    }));
  }
  return { teams, issues };
}

test("a large workspace survey keeps every query under Linear's complexity limit (MET-1034)", async () => {
  const workspace = largeWorkspace();
  const { linear, sent } = client(server(workspace.teams, workspace.issues));
  const survey = await surveyWorkspace(linear);

  for (const request of sent) {
    const name = /query (\w+)/.exec(request.query)?.[1];
    const complexity = estimateComplexity(request.query, request.variables);
    assert.ok(
      complexity < LINEAR_COMPLEXITY_LIMIT,
      `${name} costs ${complexity}, over ${LINEAR_COMPLEXITY_LIMIT}`,
    );
  }

  // Every list is read in full across its pages.
  assert.equal(survey.teams.length, 2);
  const big = survey.teams[0];
  assert.ok(big);
  assert.equal(big.states.length, 105);
  assert.equal(big.labels.length, 120);
  assert.equal(big.projects.length, 25);
  assert.equal(big.projects[0]?.milestones.length, 30);
  assert.equal(big.projects[1]?.milestones.length, 2);
  assert.equal(
    Object.values(big.openByState).reduce((sum, n) => sum + n, 0),
    120,
  );
  assert.deepEqual(big.openByState, { "State 0": 60, "State 1": 60 });
  assert.equal(Object.keys(big.openByLabel).length, 50);
  assert.equal(big.sampleIssues.length, 50);

  // The budget (D-094): pages come only when a list runs past its first page.
  const names = sent.map((request) => /query (\w+)/.exec(request.query)?.[1]);
  assert.equal(names.filter((name) => name === "SurveyTeams").length, 1);
  assert.equal(names.filter((name) => name === "SurveyTeam").length, 2);
  assert.equal(names.filter((name) => name === "SurveyIssues").length, 6);
  assert.ok(sent.length <= 20, `the survey sent ${sent.length} requests`);
});

test("the complexity estimate refuses the old single survey query, as Linear did (MET-1034)", () => {
  const old = `query SurveyTeams($first: Int!) {
    teams(first: $first) {
      nodes {
        id key name
        states(first: 100) { nodes { id name type position } }
        labels(first: 250) { nodes { id name } }
        projects(first: 50) {
          nodes { id name projectMilestones(first: 100) { nodes { id name } } }
        }
      }
    }
  }`;
  assert.ok(estimateComplexity(old, { first: 100 }) > 600_000);
  assert.ok(estimateComplexity("query A { teams { nodes { id key name } } }") < 100);
});

test("headingsOf reads the markdown headings in order and ignores other lines", () => {
  assert.deepEqual(headingsOf("# Goal\n\nbody\n## Notes ##\n###Deep\n   ### What\n"), [
    "Goal",
    "Notes",
    "What",
  ]);
  assert.deepEqual(headingsOf(undefined), []);
});

test("a closed limit gate stops the survey before any call (D-094)", async () => {
  const gate = createLinearLimitGate({ now: () => Date.now(), random: () => 0 });
  gate.observe({
    status: 429,
    rateLimited: true,
    headers: {
      "x-ratelimit-requests-reset": String(Date.now() + 60_000),
      "x-ratelimit-requests-remaining": "0",
    },
  });
  let called = false;
  const linear = new LinearClient({
    apiKey: async () => "lin_api_survey",
    gate,
    fetch: (async () => {
      called = true;
      return Response.json({});
    }) as unknown as typeof fetch,
  });
  await assert.rejects(surveyWorkspace(linear), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "rate_limited");
    return true;
  });
  assert.equal(called, false);
});
