import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { LinearStateMap, SecretReader } from "@harnessd/shared";
import { Agent } from "undici";
import { createTickRead } from "../coordinator/tick-read.ts";
import {
  LINEAR_ENDPOINT,
  LinearClient,
  LinearError,
  MISSING_KEY_MESSAGE,
  parseRetryAfter,
  readyFilter,
} from "./client.ts";
import { createLinearLimitGate, resetSharedLinearLimitGates } from "./limit-gate.ts";

const KEY = "lin_api_test_0000";
const TEAM_ID = "5b3e4a0c-2f1d-4a8e-9c61-7d2b8f0e3a11";
const MET12_ID = "9f1c2d3e-0a4b-4c5d-8e6f-112233445512";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

interface Reply {
  fixture?: string;
  body?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  query: string;
  variables: Record<string, unknown>;
}

/** A recorded-fixture fetch: replies in order and records every request. */
function replay(replies: Reply[]) {
  const sent: Sent[] = [];
  const queue = [...replies];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body));
    sent.push({
      url: String(input),
      headers: init?.headers as Record<string, string>,
      query: payload.query,
      variables: payload.variables,
    });
    const reply = queue.shift();
    if (!reply) throw new Error(`unexpected request: ${payload.query}`);
    const body = reply.fixture ? fixture(reply.fixture) : reply.body;
    return new Response(JSON.stringify(body), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  }) as typeof fetch;
  return { fetch: fakeFetch, sent, remaining: () => queue.length };
}

function secrets(value: string | undefined): SecretReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    get: async (name) => {
      reads.push(name);
      return value;
    },
  };
}

function client(
  replies: Reply[],
  extra: {
    sleep?: (ms: number) => Promise<void>;
    states?: LinearStateMap;
    scope?: { teamId: string; projectId?: string; projectName?: string };
    defaults?: { milestone?: string; areaLabels?: readonly string[] };
  } = {},
) {
  const fake = replay(replies);
  const source = secrets(KEY);
  // A fake clock, so a retry's sleep reaches the gate's reset exactly.
  let now = Date.now();
  const gate = createLinearLimitGate({ now: () => now, random: () => 0 });
  const custom = extra.sleep;
  const linear = new LinearClient({
    apiKey: source,
    fetch: fake.fetch,
    gate,
    ...(extra.states === undefined ? {} : { states: extra.states }),
    ...(extra.scope === undefined ? {} : { scope: extra.scope }),
    ...(extra.defaults === undefined ? {} : { defaults: extra.defaults }),
    sleep: async (ms) => {
      await custom?.(ms);
      now += ms;
    },
  });
  return { linear, source, gate, ...fake };
}

test("listReady pages through Ready issues, drops blocked ones and follows Linear's order", async () => {
  const { linear, sent, source } = client([
    { fixture: "ready-page-1" },
    { fixture: "ready-page-2" },
  ]);
  const issues = await linear.listReady({ teamId: TEAM_ID, projectId: "proj-1" });

  assert.deepEqual(
    issues.map((i) => i.key),
    ["MET-14", "MET-17", "MET-16", "MET-12", "MET-18"],
    "sortOrder wins over creation order and priority",
  );
  assert.equal(
    issues.some((i) => i.key === "MET-15"),
    false,
    "MET-15 is blocked by MET-13",
  );

  assert.deepEqual(source.reads, ["linear-api-key", "linear-api-key"], "read once per request");
  assert.equal(sent.length, 2);
  for (const req of sent) {
    assert.equal(req.url, LINEAR_ENDPOINT);
    assert.equal(req.headers.Authorization, KEY, "personal keys carry no Bearer prefix");
    assert.equal(req.headers["Content-Type"], "application/json");
    assert.match(req.query, /query ReadyIssues\(/);
    assert.match(req.query, /inverseRelations \{ nodes \{ type issue \{ identifier state \{ type/);
    assert.match(req.query, /sortOrder/, "the queue order needs sortOrder");
    assert.match(req.query, /pageInfo \{ hasNextPage endCursor \}/);
    assert.deepEqual(req.variables.filter, {
      team: { id: { eq: TEAM_ID } },
      state: { name: { eqIgnoreCase: "Ready" } },
      project: { id: { eq: "proj-1" } },
    });
    assert.equal(req.variables.first, 50);
  }
  assert.equal(sent[0]?.variables.after, null);
  assert.equal(sent[1]?.variables.after, "WyIyMDI2LTExLTAxVDEwOjMwOjAwLjAwMFoiXQ==");
});

test("listReady omits the project filter when no project is given", async () => {
  const { linear, sent } = client([{ fixture: "ready-page-2" }]);
  await linear.listReady({ teamId: TEAM_ID });
  assert.deepEqual(Object.keys(sent[0]?.variables.filter ?? {}), ["team", "state"]);
});

test("listReady takes a newer low sortOrder first and breaks a tie by priority", async () => {
  const node = (n: number, extra: Record<string, unknown>) => ({
    id: `queue-${n}`,
    identifier: `MET-${n}`,
    title: `Queue ${n}`,
    description: null,
    priority: 2,
    url: `https://linear.app/meta-harness/issue/met-${n}`,
    createdAt: "2026-11-01T00:00:00.000Z",
    state: { name: "Ready" },
    team: { id: TEAM_ID, key: "MET" },
    labels: { nodes: [] },
    inverseRelations: { nodes: [] },
    ...extra,
  });
  const { linear } = client([
    {
      body: page([
        node(60, { sortOrder: 3, priority: 1, createdAt: "2026-11-05T00:00:00.000Z" }),
        node(61, { sortOrder: 1, priority: 4, createdAt: "2026-10-01T00:00:00.000Z" }),
        node(62, { sortOrder: 2, priority: 4, createdAt: "2026-09-01T00:00:00.000Z" }),
        node(63, { sortOrder: 2, priority: 2, createdAt: "2026-11-04T00:00:00.000Z" }),
        node(64, { priority: 1, createdAt: "2026-08-01T00:00:00.000Z" }),
      ]),
    },
  ]);
  const issues = await linear.listReady({ teamId: TEAM_ID });
  assert.deepEqual(
    issues.map((i) => i.key),
    ["MET-61", "MET-63", "MET-62", "MET-60", "MET-64"],
    "no sortOrder sorts last even when urgent and old",
  );
});

test("listReady parses size, Done when, labels, milestone and finished blockers", async () => {
  const { linear } = client([{ fixture: "ready-page-1" }, { fixture: "ready-page-2" }]);
  const issues = await linear.listReady({ teamId: TEAM_ID });
  const met12 = issues.find((i) => i.key === "MET-12");
  assert.deepEqual(met12, {
    id: MET12_ID,
    key: "MET-12",
    title: "Coordinator picks the highest-priority Ready issue",
    description: met12?.description,
    priority: 2,
    sortOrder: 4,
    state: "Ready",
    linearState: "Ready",
    labels: ["coordinator"],
    size: "M",
    doneWhen: [
      { text: "Picks the urgent Ready issue first", checked: false },
      { text: "Skips blocked issues", checked: true },
      { text: "Records the pick as a comment", checked: false },
    ],
    url: "https://linear.app/meta-harness/issue/met-12",
    blockedBy: [],
    milestone: "v0.1 MVP",
  });
  const met14 = issues.find((i) => i.key === "MET-14");
  assert.equal(met14?.size, undefined);
  assert.deepEqual(met14?.doneWhen, []);
  assert.equal(met14?.milestone, undefined);
  assert.equal(issues.find((i) => i.key === "MET-18")?.size, "L");
});

function rawChild(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `child-${n}`,
    identifier: `MET-${n}`,
    title: `Child ${n}`,
    description: `harnessd part: backend\n**Size**: S`,
    priority: 2,
    url: `https://linear.app/meta-harness/issue/met-${n}`,
    createdAt: `2026-11-0${n % 9}T09:00:00.000Z`,
    state: { name: "Ready" },
    team: { id: TEAM_ID, key: "MET" },
    labels: { nodes: [] },
    parent: { id: MET12_ID, identifier: "MET-12" },
    inverseRelations: { nodes: [] },
    ...extra,
  };
}

const page = (nodes: unknown[]) => ({
  data: { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
});

test("readyFilter takes a team key or UUID and a project id or name", () => {
  assert.deepEqual(readyFilter({ teamId: "MET", projectName: "harnessd" }), {
    team: { key: { eqIgnoreCase: "MET" } },
    state: { name: { eqIgnoreCase: "Ready" } },
    project: { name: { eqIgnoreCase: "harnessd" } },
  });
  assert.deepEqual(readyFilter({ teamId: TEAM_ID, projectId: "p", projectName: "ignored" }), {
    team: { id: { eq: TEAM_ID } },
    state: { name: { eqIgnoreCase: "Ready" } },
    project: { id: { eq: "p" } },
  });
});

test("a mapped Ready state drives listReady, the Needs input scan and readyFilter (D-096)", async () => {
  const states: LinearStateMap = { ready: "Todo", needs_input: "Blocked" };
  assert.deepEqual(readyFilter({ teamId: "MET" }, states), {
    team: { key: { eqIgnoreCase: "MET" } },
    state: { name: { eqIgnoreCase: "Todo" } },
  });

  const ready = client([{ body: page([]) }], { states });
  await ready.linear.listReady({ teamId: "MET" });
  const readyFilterSent = (ready.sent[0]?.variables.filter ?? {}) as Record<string, unknown>;
  assert.deepEqual(readyFilterSent.state, { name: { eqIgnoreCase: "Todo" } });

  const containing = client([{ body: page([]) }], { states });
  await containing.linear.listReadyContaining({ teamId: "MET" }, "part: ", "gate");
  const filter = containing.sent[0]?.variables.filter as {
    or: Array<Record<string, unknown>>;
  };
  assert.deepEqual(filter.or[0], { state: { name: { eqIgnoreCase: "Todo" } } });
  assert.deepEqual(filter.or[1], {
    state: { name: { eqIgnoreCase: "Blocked" } },
    description: { contains: "gate" },
  });
});

test("a mapped state name drives moveTo, findState and createIssue (D-096)", async () => {
  const states: LinearStateMap = { in_progress: "Doing", needs_input: "Blocked" };
  const mapped = {
    data: {
      team: {
        id: TEAM_ID,
        states: {
          nodes: [
            { id: "state-doing", name: "Doing", type: "started" },
            { id: "state-blocked", name: "Blocked", type: "started" },
            { id: "state-todo", name: "Todo", type: "unstarted" },
          ],
        },
      },
    },
  };
  const { linear, sent } = client(
    [{ fixture: "issue-team" }, { body: mapped }, { fixture: "issue-update" }],
    { states },
  );
  await linear.moveTo(MET12_ID, "In Progress");
  assert.deepEqual(sent[2]?.variables, {
    id: MET12_ID,
    input: { stateId: "state-doing" },
  });

  assert.equal(await linear.findState(TEAM_ID, "Needs input"), "state-blocked");
  assert.equal(await linear.findState(TEAM_ID, "Todo"), "state-todo");
  assert.equal(await linear.findState(TEAM_ID, "Doing"), "state-doing");
});

test("listReadyContaining filters on the description and keeps blocked issues with their blockers", async () => {
  const blocked = rawChild(31, {
    priority: 1,
    inverseRelations: {
      nodes: [
        {
          type: "blocks",
          issue: {
            id: "child-30",
            identifier: "MET-30",
            state: { type: "started", name: "In Progress" },
          },
        },
      ],
    },
  });
  const { linear, sent } = client([{ body: page([rawChild(30, { priority: 3 }), blocked]) }]);
  const issues = await linear.listReadyContaining({ teamId: "MET" }, "harnessd part: ");
  assert.deepEqual(
    issues.map((i) => i.key),
    ["MET-31", "MET-30"],
  );
  assert.deepEqual(issues[0]?.blockers, [{ id: "child-30", key: "MET-30", state: "In Progress" }]);
  assert.deepEqual(issues[0]?.blockedBy, ["MET-30"]);
  assert.equal(issues[0]?.parentId, MET12_ID);
  assert.equal(issues[0]?.parentKey, "MET-12");
  assert.match(sent[0]?.query ?? "", /query ReadyIssuesContaining\(/);
  assert.match(sent[0]?.query ?? "", /parent \{ id identifier \}/);
  assert.deepEqual(sent[0]?.variables.filter, {
    team: { key: { eqIgnoreCase: "MET" } },
    state: { name: { eqIgnoreCase: "Ready" } },
    description: { contains: "harnessd part: " },
  });
});

test("the part scan can include gated Needs input issues for recovery", async () => {
  const { linear, sent } = client([{ body: page([]) }]);
  await linear.listReadyContaining({ teamId: "MET" }, "harnessd part: ", "**Owner gate**");
  assert.deepEqual(sent[0]?.variables.filter, {
    team: { key: { eqIgnoreCase: "MET" } },
    description: { contains: "harnessd part: " },
    or: [
      { state: { name: { eqIgnoreCase: "Ready" } } },
      {
        state: { name: { eqIgnoreCase: "Needs input" } },
        description: { contains: "**Owner gate**" },
      },
    ],
  });
});

test("listChildren returns sub-issues in creation order", async () => {
  const { linear, sent } = client([
    {
      body: {
        data: { issue: { id: MET12_ID, children: { nodes: [rawChild(42), rawChild(41)] } } },
      },
    },
  ]);
  const children = await linear.listChildren(MET12_ID);
  assert.deepEqual(
    children.map((c) => c.key),
    ["MET-41", "MET-42"],
  );
  assert.match(sent[0]?.query ?? "", /query IssueChildren\(\$id: String!\)/);
  assert.deepEqual(sent[0]?.variables, { id: MET12_ID });
});

test("listChildren fails clearly for a missing parent", async () => {
  const { linear } = client([{ body: { data: { issue: null } } }]);
  await assert.rejects(linear.listChildren("nope"), { name: "LinearError", code: "not_found" });
});

const PARENT_META = {
  data: {
    issue: {
      id: MET12_ID,
      team: { id: TEAM_ID },
      project: { id: "proj-1" },
      labels: {
        nodes: [
          { id: "label-coord", name: "coordinator" },
          { id: "label-p1", name: "p1" },
        ],
      },
    },
  },
};

test("createSubIssue creates a child in the parent's team and project with its labels", async () => {
  const { linear, sent, remaining } = client([
    { body: PARENT_META },
    { fixture: "team-states" },
    { body: { data: { issueCreate: { success: true, issue: rawChild(50) } } } },
  ]);
  const child = await linear.createSubIssue(MET12_ID, {
    title: "Child 50",
    description: "body",
    state: "Ready",
    labels: ["coordinator"],
  });
  assert.equal(remaining(), 0);
  assert.equal(child.key, "MET-50");
  assert.equal(child.parentKey, "MET-12");
  assert.deepEqual(
    sent.map((r) => /^(?:query|mutation) (\w+)/.exec(r.query)?.[1]),
    ["IssueParentMeta", "TeamStates", "IssueCreate"],
  );
  assert.deepEqual(sent[2]?.variables, {
    input: {
      teamId: TEAM_ID,
      parentId: MET12_ID,
      title: "Child 50",
      description: "body",
      stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000002",
      projectId: "proj-1",
      labelIds: ["label-coord"],
    },
  });
});

test("createSubIssue refuses a label the parent does not carry", async () => {
  const { linear, sent } = client([{ body: PARENT_META }]);
  await assert.rejects(
    linear.createSubIssue(MET12_ID, {
      title: "t",
      description: "d",
      state: "Ready",
      labels: ["ui"],
    }),
    { name: "LinearError", code: "not_found", message: /has no label "ui"/ },
  );
  assert.equal(sent.length, 1);
});

test("findState and findMilestone match names case-insensitively", async () => {
  const { linear, sent } = client([
    { fixture: "team-states" },
    {
      body: {
        data: { project: { projectMilestones: { nodes: [{ id: "m1", name: "v0.1 MVP" }] } } },
      },
    },
  ]);
  assert.equal(await linear.findState(TEAM_ID, "ready"), "0c7e1b2a-3d4f-4e5a-9b6c-000000000002");
  assert.equal(await linear.findState(TEAM_ID, "Nope"), undefined);
  assert.deepEqual(await linear.findMilestone("proj-1", "V0.1 mvp"), {
    id: "m1",
    name: "v0.1 MVP",
  });
  assert.match(sent[1]?.query ?? "", /query ProjectMilestones\(\$projectId: String!\)/);
});

test("createIssue creates in the team state with the milestone and priority", async () => {
  const raw = rawChild(50, {
    project: { id: "proj-1", name: "harnessd" },
    sortOrder: 3,
    updatedAt: "2026-11-30T10:00:00.000Z",
  });
  const { linear, sent } = client([
    { fixture: "team-states" },
    { body: { data: { issueCreate: { success: true, issue: raw } } } },
  ]);
  const board = await linear.createIssue({
    teamId: TEAM_ID,
    projectId: "proj-1",
    title: "New",
    description: "body",
    milestoneId: "m1",
    priority: 2,
    state: "Ready",
  });
  assert.deepEqual(sent[1]?.variables, {
    input: {
      teamId: TEAM_ID,
      title: "New",
      stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000002",
      description: "body",
      projectId: "proj-1",
      projectMilestoneId: "m1",
      priority: 2,
    },
  });
  assert.equal(board.key, "MET-50");
  assert.equal(board.sortOrder, 3);
  assert.equal(board.updatedAt, "2026-11-30T10:00:00.000Z");
});

test("createIssue sends the team UUID when the config gives the team by its key", async () => {
  const raw = rawChild(51, { updatedAt: "2026-12-01T10:00:00.000Z" });
  const { linear, sent } = client([
    { fixture: "team-states" },
    { body: { data: { issueCreate: { success: true, issue: raw } } } },
  ]);
  await linear.createIssue({ teamId: "MET", title: "Keyed", state: "Backlog" });
  assert.deepEqual(sent[0]?.variables, { teamId: "MET" });
  const variables = sent[1]?.variables as { input: Record<string, unknown> } | undefined;
  assert.equal(variables?.input.teamId, TEAM_ID);
});

test("createIssue fills the adopted milestone and area labels when the caller names none (MET-460)", async () => {
  const raw = rawChild(60, {
    project: { id: "proj-1", name: "harnessd" },
    updatedAt: "2026-12-06T10:00:00.000Z",
  });
  const { linear, sent } = client(
    [
      { fixture: "team-states" },
      {
        body: {
          data: {
            project: {
              id: "proj-1",
              projectMilestones: { nodes: [{ id: "m-beta", name: "Beta" }] },
            },
          },
        },
      },
      {
        body: {
          data: {
            team: {
              id: TEAM_ID,
              labels: {
                nodes: [
                  { id: "l-api", name: "area:api" },
                  { id: "l-ui", name: "area:ui" },
                ],
              },
            },
          },
        },
      },
      { body: { data: { issueCreate: { success: true, issue: raw } } } },
    ],
    {
      scope: { teamId: TEAM_ID, projectId: "proj-1" },
      defaults: { milestone: "Beta", areaLabels: ["area:api", "area:none"] },
    },
  );
  await linear.createIssue({ title: "New", state: "Backlog" });
  const variables = sent[3]?.variables as { input: Record<string, unknown> } | undefined;
  assert.equal(variables?.input.projectId, "proj-1");
  assert.equal(variables?.input.projectMilestoneId, "m-beta");
  assert.deepEqual(variables?.input.labelIds, ["l-api"], "an unknown label is skipped");
  assert.match(sent[1]?.query ?? "", /query ProjectMilestones/);
  assert.match(sent[2]?.query ?? "", /query TeamLabels/);
});

test("createState creates a workflow state in the team through the request path (MET-460)", async () => {
  const { linear, sent } = client([
    {
      body: {
        data: {
          team: {
            id: TEAM_ID,
            states: {
              nodes: [{ id: "s-doing", name: "Doing", type: "started", color: "#123456" }],
            },
          },
        },
      },
    },
    {
      body: {
        data: {
          workflowStateCreate: {
            success: true,
            workflowState: {
              id: "s-new",
              name: "Needs input",
              type: "started",
              color: "#123456",
            },
          },
        },
      },
    },
  ]);
  const state = await linear.createState(TEAM_ID, "Needs input", "started");
  assert.match(sent[0]?.query ?? "", /query TeamStates/);
  assert.match(sent[1]?.query ?? "", /mutation WorkflowStateCreate/);
  assert.match(sent[1]?.query ?? "", /workflowState \{/);
  assert.doesNotMatch(
    sent[1]?.query ?? "",
    /workflowStateCreate\(input: \$input\) \{ success state /,
  );
  assert.deepEqual(sent[1]?.variables, {
    input: { teamId: TEAM_ID, name: "Needs input", type: "started", color: "#123456" },
  });
  assert.equal(state.id, "s-new");
});

test("updateIssue sends the state id and sortOrder in one mutation and returns the board card", async () => {
  const raw = rawChild(12, {
    state: { name: "Ready" },
    sortOrder: 7,
    updatedAt: "2026-11-30T10:00:00.000Z",
  });
  const { linear, sent } = client([
    { body: { data: { issueUpdate: { success: true, issue: raw } } } },
  ]);
  const board = await linear.updateIssue(MET12_ID, {
    stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000002",
    sortOrder: 7,
  });
  assert.match(
    sent[0]?.query ?? "",
    /mutation IssueUpdate\(\$id: String!, \$input: IssueUpdateInput!\)/,
  );
  assert.deepEqual(sent[0]?.variables, {
    id: MET12_ID,
    input: { stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000002", sortOrder: 7 },
  });
  assert.equal(board.key, "MET-12");
  assert.equal(board.sortOrder, 7);
});

test("readIssue returns the description, card, team and project", async () => {
  const raw = rawChild(12, {
    project: { id: "proj-1", name: "harnessd" },
    sortOrder: 4,
    updatedAt: "2026-11-30T10:00:00.000Z",
  });
  const { linear } = client([{ body: { data: { issue: raw } } }]);
  const record = await linear.readIssue("MET-12");
  assert.equal(record.issue.description, raw.description);
  assert.deepEqual(record.issue.doneWhen, []);
  assert.equal(record.board.key, "MET-12");
  assert.equal(record.board.sortOrder, 4);
  assert.deepEqual(record.team, { id: TEAM_ID, key: "MET" });
  assert.deepEqual(record.project, { id: "proj-1", name: "harnessd" });
});

test("createBlocksRelation posts a blocks relation from blocker to blocked", async () => {
  const { linear, sent } = client([{ body: { data: { issueRelationCreate: { success: true } } } }]);
  await linear.createBlocksRelation("child-41", "child-43");
  assert.match(sent[0]?.query ?? "", /mutation IssueRelationCreate\(/);
  assert.deepEqual(sent[0]?.variables, {
    input: { issueId: "child-41", relatedIssueId: "child-43", type: "blocks" },
  });
});

test("createBlocksRelation fails when Linear reports no success", async () => {
  const { linear } = client([{ body: { data: { issueRelationCreate: { success: false } } } }]);
  await assert.rejects(linear.createBlocksRelation("a", "b"), { code: "graphql" });
});

test("createRelatedRelation posts a related relation", async () => {
  const { linear, sent } = client([{ body: { data: { issueRelationCreate: { success: true } } } }]);
  await linear.createRelatedRelation("issue-1", "issue-2");
  assert.match(sent[0]?.query ?? "", /mutation IssueRelationCreate\(/);
  assert.deepEqual(sent[0]?.variables, {
    input: { issueId: "issue-1", relatedIssueId: "issue-2", type: "related" },
  });
});

test("createRelatedRelation fails when Linear reports no success", async () => {
  const { linear } = client([{ body: { data: { issueRelationCreate: { success: false } } } }]);
  await assert.rejects(linear.createRelatedRelation("a", "b"), { code: "graphql" });
});

test("getIssue reads one issue by key", async () => {
  const { linear, sent } = client([{ fixture: "issue" }]);
  const issue = await linear.getIssue("MET-12");
  assert.equal(issue.id, MET12_ID);
  assert.equal(issue.size, "M");
  assert.match(sent[0]?.query ?? "", /query Issue\(\$id: String!\)/);
  assert.deepEqual(sent[0]?.variables, { id: "MET-12" });
});

test("getIssue surfaces a missing issue as a LinearError", async () => {
  const { linear } = client([{ fixture: "error-not-found", status: 400 }]);
  await assert.rejects(linear.getIssue("MET-999"), {
    name: "LinearError",
    code: "graphql",
    message: "Linear error: Could not find referenced Issue.",
  });
});

test("moveTo resolves the state id by name and caches the team's states", async () => {
  const { linear, sent, remaining } = client([
    { fixture: "issue-team" },
    { fixture: "team-states" },
    { fixture: "issue-update" },
    { fixture: "issue-update" },
  ]);
  await linear.moveTo(MET12_ID, "In Progress");
  await linear.moveTo(MET12_ID, "Needs input");

  assert.equal(remaining(), 0);
  assert.deepEqual(
    sent.map((r) => /^(?:query|mutation) (\w+)/.exec(r.query)?.[1]),
    ["IssueTeam", "TeamStates", "IssueUpdate", "IssueUpdate"],
  );
  assert.deepEqual(sent[0]?.variables, { id: MET12_ID });
  assert.deepEqual(sent[1]?.variables, { teamId: TEAM_ID });
  assert.deepEqual(sent[2]?.variables, {
    id: MET12_ID,
    input: { stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000003" },
  });
  assert.deepEqual(sent[3]?.variables, {
    id: MET12_ID,
    input: { stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000005" },
  });
});

test("moveTo skips the team lookup for issues the client has already read", async () => {
  const { linear, sent } = client([
    { fixture: "issue" },
    { fixture: "team-states" },
    { fixture: "issue-update" },
  ]);
  await linear.getIssue("MET-12");
  await linear.moveTo("MET-12", "Done");
  assert.deepEqual(
    sent.map((r) => /^(?:query|mutation) (\w+)/.exec(r.query)?.[1]),
    ["Issue", "TeamStates", "IssueUpdate"],
  );
  assert.deepEqual(sent[2]?.variables, {
    id: "MET-12",
    input: { stateId: "0c7e1b2a-3d4f-4e5a-9b6c-000000000006" },
  });
});

test("moveTo fails clearly when the team lacks the state", async () => {
  const states = fixture("team-states") as {
    data: { team: { states: { nodes: { name: string }[] } } };
  };
  states.data.team.states.nodes = states.data.team.states.nodes.filter(
    (s) => s.name !== "Needs input",
  );
  const { linear } = client([{ fixture: "issue-team" }, { body: states }]);
  await assert.rejects(linear.moveTo(MET12_ID, "Needs input"), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "not_found");
    assert.match(error.message, /no workflow state "Needs input"/);
    return true;
  });
});

test("comment posts a commentCreate mutation and returns the comment id", async () => {
  const { linear, sent } = client([{ fixture: "comment-create" }]);
  const id = await linear.comment(MET12_ID, "Picked up by the coordinator.");
  assert.equal(id, "c4d5e6f7-1a2b-4c3d-8e9f-aabbccddeeff");
  assert.match(sent[0]?.query ?? "", /mutation CommentCreate\(\$input: CommentCreateInput!\)/);
  assert.match(sent[0]?.query ?? "", /commentCreate\(input: \$input\)/);
  assert.deepEqual(sent[0]?.variables, {
    input: { issueId: MET12_ID, body: "Picked up by the coordinator." },
  });
});

test("updateDescription sends the description in an issueUpdate mutation", async () => {
  const { linear, sent } = client([{ fixture: "issue-update" }]);
  const description = "**Goal**\n\n**Done when**\n- [ ] One";
  await linear.updateDescription(MET12_ID, description);

  assert.match(
    sent[0]?.query ?? "",
    /mutation IssueUpdate\(\$id: String!, \$input: IssueUpdateInput!\)/,
  );
  assert.deepEqual(sent[0]?.variables, { id: MET12_ID, input: { description } });
});

test("updateDescription fails clearly when Linear does not update the issue", async () => {
  const { linear } = client([{ body: { data: { issueUpdate: { success: false, issue: null } } } }]);
  await assert.rejects(linear.updateDescription(MET12_ID, "new body"), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "graphql");
    assert.match(error.message, /did not update the description/);
    return true;
  });
});

test("a missing API key fails before any request", async () => {
  for (const apiKey of [secrets(undefined), secrets("  "), async () => undefined]) {
    const fake = replay([]);
    const linear = new LinearClient({ apiKey, fetch: fake.fetch });
    await assert.rejects(linear.listReady({ teamId: TEAM_ID }), {
      name: "LinearError",
      code: "missing_key",
      message:
        "Linear API key not set. Paste it in Settings, Connections, Linear, or set LINEAR_API_KEY.",
    });
    assert.equal(fake.sent.length, 0);
  }
  assert.equal(
    MISSING_KEY_MESSAGE,
    "Linear API key not set. Paste it in Settings, Connections, Linear, or set LINEAR_API_KEY.",
  );
});

test("the key is read on each request, so a replaced or removed key applies at once", async () => {
  const fake = replay([{ fixture: "comment-create" }, { fixture: "comment-create" }]);
  let key: string | undefined = "lin_api_first";
  const linear = new LinearClient({ apiKey: async () => key, fetch: fake.fetch });
  await linear.comment(MET12_ID, "a");
  key = "lin_api_second";
  await linear.comment(MET12_ID, "b");
  key = undefined;
  await assert.rejects(linear.comment(MET12_ID, "c"), { code: "missing_key" });
  assert.deepEqual(
    fake.sent.map((r) => r.headers.Authorization),
    ["lin_api_first", "lin_api_second"],
  );
});

test("a function key source is accepted", async () => {
  const fake = replay([{ fixture: "comment-create" }]);
  const linear = new LinearClient({ apiKey: async () => "lin_api_fn", fetch: fake.fetch });
  await linear.comment(MET12_ID, "hi");
  assert.equal(fake.sent[0]?.headers.Authorization, "lin_api_fn");
});

test("HTTP 401 and Linear auth errors map to an auth LinearError", async () => {
  const { linear, source } = client([
    { body: { errors: [{ message: "Unauthorized" }] }, status: 401 },
    { fixture: "error-auth", status: 400 },
    { fixture: "comment-create" },
  ]);
  await assert.rejects(linear.comment(MET12_ID, "x"), { code: "auth", status: 401 });
  await assert.rejects(linear.comment(MET12_ID, "x"), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "auth");
    assert.match(error.message, /Linear rejected the API key/);
    return true;
  });
  await linear.comment(MET12_ID, "x");
  assert.equal(source.reads.length, 3, "the key is read on each request");
});

test("GraphQL errors surface the user-presentable message", async () => {
  const { linear } = client([{ fixture: "error-graphql", status: 400 }]);
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    name: "LinearError",
    code: "graphql",
    status: 400,
    message: "Linear error: stateId must be a UUID.",
  });
});

test("other HTTP failures map to an http LinearError", async () => {
  const { linear } = client([{ body: "upstream down", status: 502 }]);
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    code: "http",
    status: 502,
    message: "Linear request failed with HTTP 502.",
  });
});

test("network failures map to a network LinearError", async () => {
  const linear = new LinearClient({
    apiKey: async () => KEY,
    fetch: (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    code: "network",
    message: "Linear request failed: fetch failed",
  });
});

test("each request carries a timeout signal that maps an abort to a network error", async () => {
  let signal: AbortSignal | undefined;
  const linear = new LinearClient({
    apiKey: async () => KEY,
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as typeof fetch,
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    code: "network",
    message: "Linear request timed out",
  });
  assert.ok(signal instanceof AbortSignal, "the fetch got an AbortSignal");
});

test("a request that outlives timeoutMs is aborted and maps to a network timeout", async () => {
  let aborted = false;
  const linear = new LinearClient({
    apiKey: async () => KEY,
    timeoutMs: 10,
    fetch: ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch,
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    code: "network",
    message: "Linear request timed out",
  });
  assert.equal(aborted, true);
});

test("a network error replaces the connection pool before the next request", async () => {
  const dispatchers: unknown[] = [];
  const seen: unknown[] = [];
  const replies = [
    () => {
      throw new TypeError("fetch failed");
    },
    () =>
      new Response(JSON.stringify(fixture("comment-create")), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  ];
  const linear = new LinearClient({
    apiKey: async () => KEY,
    newDispatcher: () => {
      const agent = new Agent();
      dispatchers.push(agent);
      return agent;
    },
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.dispatcher);
      const reply = replies.shift();
      if (!reply) throw new Error("unexpected request");
      return reply();
    }) as typeof fetch,
  });

  await assert.rejects(linear.comment(MET12_ID, "x"), { code: "network" });
  assert.equal(dispatchers.length, 2, "the client built a fresh pool after the network error");

  await linear.comment(MET12_ID, "x");
  assert.equal(dispatchers.length, 2, "a success reuses the pool");
  assert.equal(seen[0], dispatchers[0], "the first request used the initial pool");
  assert.equal(seen[1], dispatchers[1], "the retry used the fresh pool");
});

test("an HTTP 5xx answer also replaces the connection pool", async () => {
  let dispatchers = 0;
  const linear = new LinearClient({
    apiKey: async () => KEY,
    newDispatcher: () => {
      dispatchers++;
      return new Agent();
    },
    fetch: (async () => new Response("upstream down", { status: 502 })) as typeof fetch,
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), { code: "http", status: 502 });
  assert.equal(dispatchers, 2, "a 5xx is network-class and resets the pool");
});

test("an auth error keeps the connection pool", async () => {
  let dispatchers = 0;
  const linear = new LinearClient({
    apiKey: async () => KEY,
    newDispatcher: () => {
      dispatchers++;
      return new Agent();
    },
    fetch: (async () =>
      new Response(JSON.stringify({ errors: [{ message: "Unauthorized" }] }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), { code: "auth" });
  assert.equal(dispatchers, 1, "an auth error is not network-class");
});

test("429 is retried once after Retry-After", async () => {
  const waits: number[] = [];
  const { linear, sent } = client(
    [
      { fixture: "error-ratelimited", status: 429, headers: { "Retry-After": "2" } },
      { fixture: "comment-create" },
    ],
    { sleep: async (ms) => void waits.push(ms) },
  );
  assert.equal(await linear.comment(MET12_ID, "x"), "c4d5e6f7-1a2b-4c3d-8e9f-aabbccddeeff");
  assert.deepEqual(waits, [2000]);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0]?.variables, sent[1]?.variables);
});

test("a 429 with no Reset and no Retry-After closes the gate instead of retrying", async () => {
  const waits: number[] = [];
  const { linear, sent } = client([{ fixture: "error-ratelimited", status: 429 }], {
    sleep: async (ms) => void waits.push(ms),
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    name: "LinearError",
    code: "rate_limited",
    message: "Linear rate limit hit.",
  });
  assert.deepEqual(waits, [], "a 15-minute gate wait is not an in-request retry");
  assert.equal(sent.length, 1);
});

test("a Retry-After beyond the cap is not waited out", async () => {
  const waits: number[] = [];
  const { linear, sent } = client(
    [{ fixture: "error-ratelimited", status: 429, headers: { "Retry-After": "3600" } }],
    { sleep: async (ms) => void waits.push(ms) },
  );
  await assert.rejects(linear.comment(MET12_ID, "x"), { code: "rate_limited" });
  assert.deepEqual(waits, []);
  assert.equal(sent.length, 1);
});

test("every answer's rate-limit headers feed the gate, and Remaining 0 closes it", async () => {
  let now = Date.parse("2026-12-06T10:00:00.000Z");
  const headers = JSON.parse(
    readFileSync(new URL("./fixtures/ratelimit-headers.json", import.meta.url), "utf8"),
  ).headers as Record<string, string>;
  const source = secrets(KEY);
  const gate = createLinearLimitGate({ now: () => now, random: () => 0 });
  const fake = replay([
    { body: { data: { viewer: { id: "user-1" } } }, headers },
    {
      body: { data: { viewer: { id: "user-1" } } },
      headers: {
        "x-ratelimit-requests-limit": "5000",
        "x-ratelimit-requests-remaining": "0",
        "x-ratelimit-requests-reset": String(now + 60_000),
      },
    },
    { body: { data: { viewer: { id: "user-1" } } } },
  ]);
  const linear = new LinearClient({ apiKey: source, fetch: fake.fetch, gate });

  await linear.viewer();
  assert.equal(linear.limitState()?.remaining, 4382);
  assert.equal(linear.limitState()?.limit, 5000);
  assert.equal(linear.limitState()?.resetAt, new Date(1796282400000).toISOString());

  await linear.viewer();
  assert.equal(linear.limitState()?.remaining, 0);
  assert.equal(linear.limitState()?.limitedUntil, new Date(now + 60_000).toISOString());

  await assert.rejects(linear.viewer(), {
    code: "rate_limited",
    message: `Linear limited until ${new Date(now + 60_000).toISOString()}`,
  });
  assert.equal(fake.sent.length, 2, "a closed gate makes no network request");

  // The reset passes: the first call goes out normally, with no restart.
  now += 60_001;
  await linear.viewer();
  assert.equal(fake.sent.length, 3);
});

test("a retry that wakes during the closure does not send", async () => {
  let now = Date.parse("2026-12-06T10:00:00.000Z");
  const gate = createLinearLimitGate({ now: () => now, random: () => 0 });
  const fake = replay([
    { fixture: "error-ratelimited", status: 429, headers: { "Retry-After": "1" } },
  ]);
  const linear = new LinearClient({
    apiKey: secrets(KEY),
    fetch: fake.fetch,
    gate,
    sleep: async () => {
      now += 500;
    },
  });
  await assert.rejects(linear.comment(MET12_ID, "x"), {
    code: "rate_limited",
    message: /^Linear limited until /,
  });
  assert.equal(fake.sent.length, 1, "the wake-up was still inside the gate");
});

test("after a key rotation the new key's gate governs the request", async () => {
  resetSharedLinearLimitGates();
  try {
    let key = "lin_api_rotation_a";
    const fake = replay([
      {
        fixture: "error-ratelimited",
        status: 429,
        headers: { "x-ratelimit-requests-reset": String(Date.now() + 120_000) },
      },
      { body: { data: { viewer: { id: "u" } } } },
    ]);
    const linear = new LinearClient({
      apiKey: async () => key,
      fetch: fake.fetch,
      maxRetryWaitMs: 0,
    });
    await assert.rejects(linear.viewer(), { code: "rate_limited" });
    assert.equal(fake.sent.length, 1);

    key = "lin_api_rotation_b";
    assert.equal(await linear.viewer(), "u");
    assert.equal(fake.sent.length, 2, "the old key's closure does not block the new key");
  } finally {
    resetSharedLinearLimitGates();
  }
});

test("a later answer with an earlier reset does not shorten an active closure", () => {
  const now = Date.parse("2026-12-06T10:00:00.000Z");
  const gate = createLinearLimitGate({ now: () => now, random: () => 0 });
  gate.observe({
    status: 429,
    rateLimited: true,
    headers: { "x-ratelimit-requests-reset": String(now + 120_000) },
  });
  gate.observe({
    status: 429,
    rateLimited: true,
    headers: { "x-ratelimit-requests-reset": String(now + 30_000) },
  });
  assert.equal(gate.limitedUntil(now), new Date(now + 120_000).toISOString());
});

test("a 429 with a Reset closes every client for the key until that time", async () => {
  let now = Date.parse("2026-12-06T10:00:00.000Z");
  const gate = createLinearLimitGate({ now: () => now, random: () => 0 });
  const resetAt = now + 120_000;
  const first = replay([
    {
      fixture: "error-ratelimited",
      status: 429,
      headers: {
        "x-ratelimit-requests-remaining": "0",
        "x-ratelimit-requests-reset": String(resetAt),
      },
    },
  ]);
  const a = new LinearClient({ apiKey: secrets(KEY), fetch: first.fetch, gate });
  await assert.rejects(a.comment(MET12_ID, "x"), { code: "rate_limited" });
  assert.equal(gate.limitedUntil(now), new Date(resetAt).toISOString());

  const second = replay([{ body: { data: { viewer: { id: "u" } } } }]);
  const b = new LinearClient({ apiKey: secrets(KEY), fetch: second.fetch, gate });
  await assert.rejects(b.viewer(), {
    code: "rate_limited",
    message: `Linear limited until ${new Date(resetAt).toISOString()}`,
  });
  assert.equal(second.sent.length, 0, "the shared gate blocks the second client too");

  now = resetAt + 1;
  await b.viewer();
  assert.equal(second.sent.length, 1);
});

test("a board write or status query outside the tick stays other while a tick is open (C1/R1)", async () => {
  const { linear } = client([
    { fixture: "issue", headers: { "x-complexity": "37" } },
    { fixture: "issue", headers: { "x-complexity": "11" } },
    { fixture: "comment-create", headers: { "x-complexity": "5" } },
    { body: { data: { viewer: { id: "u" } } }, headers: { "x-complexity": "2" } },
  ]);
  let releaseWrite: () => void = () => {};
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  // Started outside runTick's async scope, like an app or ctl write on the shared client.
  const write = (async () => {
    await writeGate;
    await linear.getIssue("MET-12");
    await linear.comment("MET-12", "hi");
  })();

  const tick = await linear.runTick(async () => {
    await linear.getIssue("MET-12");
    releaseWrite();
    await write;
  });

  assert.deepEqual(
    { requests: tick.requests, complexity: tick.complexity },
    { requests: 1, complexity: 37 },
    "only the tick's own read counts",
  );
  // A status query on the client after the tick is 'other' too.
  await linear.viewer();
  assert.deepEqual(linear.otherRequests(), { requests: 3, complexity: 18 });
});

test("runTick counts its requests and X-Complexity; the board poll stays other", async () => {
  const empty = {
    body: { data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } },
    headers: { "x-complexity": "37" },
  };
  const { linear } = client([empty, empty]);

  linear.beginTick();
  await linear.listBoard({ teamId: TEAM_ID });
  assert.deepEqual(linear.endTick(), { requests: 0, complexity: 0 });
  assert.deepEqual(linear.otherRequests(), { requests: 1, complexity: 37 });

  const tick = await linear.runTick(() => linear.readTick({ teamId: TEAM_ID }));
  assert.deepEqual(
    { requests: tick.requests, complexity: tick.complexity },
    { requests: 1, complexity: 37 },
  );
});

test("a mapped tick read turns Todo into Ready and Blocked into Needs input (D-096)", async () => {
  const states: LinearStateMap = { ready: "Todo", needs_input: "Blocked" };
  const todo = rawChild(70, {
    state: { name: "Todo" },
    description: "harnessd part: backend",
  });
  const blocked = rawChild(71, {
    state: { name: "Blocked" },
    description: "harnessd part: backend\n**Owner gate**",
  });
  const { linear } = client([{ body: page([todo, blocked]) }], { states });
  const rows = await linear.readTick({ teamId: "MET" });
  const read = createTickRead(rows);

  // The loop reads canonical names: a Todo issue is Ready and dispatches.
  assert.deepEqual(
    read.ready().map((issue) => [issue.key, issue.state]),
    [["MET-70", "Ready"]],
  );
  assert.deepEqual(
    read.readyContaining("harnessd part: ", "**Owner gate**").map((issue) => issue.key),
    ["MET-70", "MET-71"],
  );
  // The board card keeps the raw Linear name beside the harnessd state.
  assert.equal(rows[0]?.board.state, "Ready");
  assert.equal(rows[0]?.board.linearState, "Todo");
  assert.equal(rows[1]?.issue.state, "Needs input");
  assert.equal(rows[1]?.board.linearState, "Blocked");
});

test("a failed runTick rethrows the original error and endTick keeps its counts", async () => {
  const { linear } = client([{ fixture: "issue", headers: { "x-complexity": "37" } }]);
  const failure = new Error("pass failed");

  await assert.rejects(
    linear.runTick(async () => {
      await linear.getIssue("MET-12");
      throw failure;
    }),
    (error) => error === failure,
    "the original error object reaches the caller unchanged",
  );
  assert.deepEqual(linear.endTick(), { requests: 1, complexity: 37 });
});

test("a request that finishes after the tick counts as other, not in the tick", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const fakeFetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
    calls += 1;
    const call = calls;
    if (call === 2) await gate;
    return new Response(JSON.stringify(fixture("issue")), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-complexity": call === 1 ? "37" : "11",
      },
    });
  }) as typeof fetch;
  const linear = new LinearClient({ apiKey: secrets(KEY), fetch: fakeFetch });

  let late: Promise<unknown> | undefined;
  const tick = await linear.runTick(async () => {
    await linear.getIssue("MET-12");
    // Started in the tick's scope but not awaited: it settles after the tick does.
    late = linear.getIssue("MET-12");
    return "done";
  });

  assert.deepEqual(
    { requests: tick.requests, complexity: tick.complexity },
    { requests: 1, complexity: 37 },
    "the tick reports only the request it awaited",
  );
  release();
  await late;
  assert.deepEqual(linear.otherRequests(), { requests: 1, complexity: 11 });
  assert.deepEqual(
    linear.endTick(),
    { requests: 1, complexity: 37 },
    "the late request does not change the finished tick's counts",
  );
});

test("parseRetryAfter reads seconds and HTTP dates", () => {
  const now = Date.parse("2026-11-19T10:00:00Z");
  assert.equal(parseRetryAfter("5", now), 5000);
  assert.equal(parseRetryAfter("0.5", now), 500);
  assert.equal(parseRetryAfter("Thu, 19 Nov 2026 10:00:30 GMT", now), 30_000);
  assert.equal(parseRetryAfter("Thu, 19 Nov 2026 09:00:00 GMT", now), 0);
  assert.equal(parseRetryAfter(null, now), undefined);
  assert.equal(parseRetryAfter("soon", now), undefined);
});

const boardNode = (fields: Record<string, unknown>) => ({
  id: `id-${fields.identifier}`,
  title: "Work",
  description: "**Size**: S",
  priority: 3,
  url: `https://linear.app/met/issue/${fields.identifier}`,
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  state: { name: "Ready" },
  team: { id: TEAM_ID, key: "MET" },
  labels: { nodes: [{ name: "ui" }] },
  projectMilestone: null,
  parent: null,
  inverseRelations: { nodes: [] },
  ...fields,
});

test("listBoard reads open issues and recent Done ones, sorted by priority then key", async () => {
  const { linear, sent } = client([
    {
      body: {
        data: {
          issues: {
            nodes: [
              boardNode({ identifier: "MET-9", priority: 0 }),
              boardNode({
                identifier: "MET-41",
                priority: 2,
                state: { name: "In Progress" },
                parent: { id: "id-MET-40", identifier: "MET-40" },
                inverseRelations: {
                  nodes: [
                    {
                      type: "blocks",
                      issue: { id: "b", identifier: "MET-39", state: { type: "started" } },
                    },
                  ],
                },
              }),
              boardNode({ identifier: "MET-12", priority: 2, description: "" }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  ]);
  const issues = await linear.listBoard({ teamId: "MET", projectName: "harnessd" });
  assert.deepEqual(
    issues.map((i) => i.key),
    ["MET-12", "MET-41", "MET-9"],
    "no priority sorts last; keys sort by number",
  );
  assert.deepEqual(issues[1], {
    id: "id-MET-41",
    key: "MET-41",
    title: "Work",
    state: "In Progress",
    linearState: "In Progress",
    priority: 2,
    labels: ["ui"],
    size: "S",
    url: "https://linear.app/met/issue/MET-41",
    parentKey: "MET-40",
    blockedBy: ["MET-39"],
    updatedAt: "2026-11-20T09:00:00.000Z",
  });
  assert.equal(issues[0]?.size, undefined);
  assert.match(sent[0]?.query ?? "", /query BoardIssues\(/);
  assert.match(sent[0]?.query ?? "", /updatedAt/);
  assert.deepEqual(sent[0]?.variables.filter, {
    team: { key: { eqIgnoreCase: "MET" } },
    project: { name: { eqIgnoreCase: "harnessd" } },
    state: { type: { neq: "canceled" } },
    or: [{ state: { type: { neq: "completed" } } }, { completedAt: { gt: "-P7D" } }],
  });
});

test("viewer reads the signed-in user's id with one cheap query (D-068 probe)", async () => {
  const { linear, sent } = client([{ body: { data: { viewer: { id: "user-1" } } } }]);
  assert.equal(await linear.viewer(), "user-1");
  assert.match(sent[0]?.query ?? "", /query Viewer \{ viewer \{ id \} \}/);
});

test("labelIdsAfter adds a team label by name and is a no-op when the issue has it (D-084)", async () => {
  const issueLabels = (names: Array<[string, string]>) => ({
    body: {
      data: {
        issue: {
          id: MET12_ID,
          team: { id: TEAM_ID },
          labels: { nodes: names.map(([id, name]) => ({ id, name })) },
        },
      },
    },
  });
  const teamLabels = {
    body: {
      data: {
        team: {
          id: TEAM_ID,
          labels: {
            nodes: [
              { id: "l-none", name: "qa:none" },
              { id: "l-repo", name: "qa:repo" },
            ],
          },
        },
      },
    },
  };
  const add = client([issueLabels([["l-ui", "ui"]]), teamLabels]);
  assert.deepEqual(await add.linear.labelIdsAfter(MET12_ID, { add: "QA:None" }), [
    "l-ui",
    "l-none",
  ]);

  const again = client([issueLabels([["l-none", "qa:none"]])]);
  assert.deepEqual(await again.linear.labelIdsAfter(MET12_ID, { add: "qa:none" }), ["l-none"]);
  assert.equal(again.sent.length, 1, "a label already present needs no team lookup");

  const remove = client([
    issueLabels([
      ["l-none", "qa:none"],
      ["l-ui", "ui"],
    ]),
  ]);
  assert.deepEqual(await remove.linear.labelIdsAfter(MET12_ID, { remove: "QA:none" }), ["l-ui"]);

  const absent = client([issueLabels([["l-ui", "ui"]])]);
  assert.deepEqual(await absent.linear.labelIdsAfter(MET12_ID, { remove: "qa:repo" }), ["l-ui"]);

  const unknown = client([issueLabels([]), teamLabels]);
  await assert.rejects(unknown.linear.labelIdsAfter(MET12_ID, { add: "nope" }), /no label "nope"/);
});

test("updateIssue sends the full label list (D-084)", async () => {
  const raw = rawChild(12, { updatedAt: "2026-11-30T10:00:00.000Z" });
  const { linear, sent } = client([
    { body: { data: { issueUpdate: { success: true, issue: raw } } } },
  ]);
  await linear.updateIssue(MET12_ID, { labelIds: ["l-1", "l-2"] });
  assert.deepEqual(sent[0]?.variables, { id: MET12_ID, input: { labelIds: ["l-1", "l-2"] } });
});
