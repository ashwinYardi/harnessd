import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LinearClient, LinearError } from "./client.ts";
import { createLinearLimitGate } from "./limit-gate.ts";
import { headingsOf, surveyWorkspace } from "./survey.ts";

interface Fixture {
  teams: unknown;
  issues: Record<string, unknown>;
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/survey-workspace.json", import.meta.url), "utf8"),
) as Fixture;

/** A fake GraphQL server over the survey fixture; it records each operation. */
function server() {
  const sent: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    sent.push(payload);
    const name = /query (\w+)/.exec(payload.query)?.[1];
    if (name === "SurveyTeams") return Response.json({ data: { teams: fixture.teams } });
    if (name === "SurveyIssues") {
      const filter = payload.variables.filter as { team: { id: { eq: string } } };
      return Response.json({
        data: { issues: fixture.issues[filter.team.id.eq] },
      });
    }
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

  // One teams read and one issues read per team. Nothing writes.
  assert.deepEqual(
    sent.map((request) => /query (\w+)/.exec(request.query)?.[1]),
    ["SurveyTeams", "SurveyIssues", "SurveyIssues"],
  );
  assert.equal(
    sent.some((request) => /mutation/.test(request.query)),
    false,
  );
  assert.deepEqual(sent[1]?.variables.filter, {
    team: { id: { eq: "team-ops" } },
    state: { type: { neq: "completed" } },
  });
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
