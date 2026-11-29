import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { BoardIssue, IssueDetail } from "@harnessd/shared";
import type { LoopSnapshot } from "../coordinator/loop.ts";
import { type LinearClient, LinearError } from "../linear/client.ts";
import { type BoardWriter, createBoardWriter, issueRoutes } from "./board-writer.ts";
import { startDaemon } from "./daemon.ts";
import { createEventBus } from "./events.ts";
import { type BoardReader, createBoardSource } from "./ui.ts";

const TEAM_ID = "5b3e4a0c-2f1d-4a8e-9c61-7d2b8f0e3a11";
const PROJECT_ID = "8a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const idle: LoopSnapshot = { lastPollAt: null, runs: [], blocked: [], limits: [], usage: {} };
const daemons: Array<{ close(): Promise<void> }> = [];

after(async () => {
  for (const daemon of daemons) await daemon.close();
});

function issue(key: string, state: string, extra: Partial<BoardIssue> = {}): BoardIssue {
  return {
    id: `id-${key}`,
    key,
    title: `Title ${key}`,
    state,
    priority: 3,
    labels: [],
    url: `https://linear.test/${key}`,
    blockedBy: [],
    updatedAt: "2026-11-30T09:00:00.000Z",
    ...extra,
  };
}

interface Sent {
  title?: string;
  key?: string;
  input?: unknown;
  body?: string;
}

/** A fake Linear client: records create, update and comment calls. */
function fakeLinear(
  overrides: Partial<{
    readIssue: (key: string) => Promise<unknown>;
    createIssue: (input: unknown) => Promise<BoardIssue>;
    updateIssue: (id: string, input: unknown) => Promise<BoardIssue>;
    comment: (id: string, body: string) => Promise<string>;
    listBoardChildren: (id: string) => Promise<BoardIssue[]>;
    findState: (teamId: string, name: string) => Promise<string | undefined>;
    findMilestone: (projectId: string, name: string) => Promise<unknown>;
  }> = {},
) {
  const sent: Sent[] = [];
  const record = (key: string, state = "Ready"): Record<string, unknown> => {
    const card = issue(key, state, { sortOrder: 5 });
    return {
      issue: {
        id: card.id,
        key,
        title: card.title,
        description: `**Done when**\n- [ ] One\n- [x] Two`,
        priority: 3,
        state,
        labels: [],
        size: undefined,
        doneWhen: [
          { text: "One", checked: false },
          { text: "Two", checked: true },
        ],
        url: card.url,
        blockedBy: [],
      },
      board: card,
      team: { id: TEAM_ID, key: "MET" },
      project: { id: PROJECT_ID, name: "harnessd" },
    };
  };
  const client = {
    readIssue: async (key: string) => {
      if (overrides.readIssue) return overrides.readIssue(key);
      if (key === "MET-404") throw new LinearError("not_found", `Linear issue ${key} not found.`);
      return record(key);
    },
    findState: async (teamId: string, name: string) => {
      if (overrides.findState) return overrides.findState(teamId, name);
      return ["Backlog", "Ready", "In Progress", "In Review", "Done", "Needs input"].includes(name)
        ? `state-${name}`
        : undefined;
    },
    findProject: async () => ({ id: PROJECT_ID, name: "harnessd" }),
    findMilestone: async (projectId: string, name: string) => {
      if (overrides.findMilestone) return overrides.findMilestone(projectId, name);
      return name === "v0.1 MVP" ? { id: "milestone-1", name } : undefined;
    },
    createIssue: async (input: unknown) => {
      sent.push({ title: (input as { title: string }).title, input });
      if (overrides.createIssue) return overrides.createIssue(input);
      return issue("MET-50", (input as { state: string }).state, {
        title: (input as { title: string }).title,
        updatedAt: "2026-11-30T10:00:00.000Z",
      });
    },
    updateIssue: async (id: string, input: unknown) => {
      sent.push({ key: id, input });
      if (overrides.updateIssue) return overrides.updateIssue(id, input);
      const state = (input as { state: string }).state;
      const order = (input as { sortOrder?: number }).sortOrder;
      return issue("MET-12", state, {
        ...(order === undefined ? {} : { sortOrder: order }),
        updatedAt: "2026-11-30T10:00:00.000Z",
      });
    },
    comment: async (id: string, body: string) => {
      sent.push({ key: id, body });
      if (overrides.comment) return overrides.comment(id, body);
      return "comment-1";
    },
    listBoardChildren: async (id: string) => {
      if (overrides.listBoardChildren) return overrides.listBoardChildren(id);
      return [];
    },
  };
  return { client: client as unknown as LinearClient, sent };
}

function makeWriter(
  options: {
    linear?: LinearClient;
    team?: { teamId: string; projectName?: string; projectId?: string };
    loop?: LoopSnapshot;
    board?: BoardReader;
    shipped?: Record<string, string>;
    log?: (line: string) => void;
  } = {},
) {
  const bus = createEventBus({ instanceId: "test" });
  const events: Array<{ type: string; data: unknown }> = [];
  bus.subscribe(
    undefined,
    Object.assign(
      (event: { type: string; data: unknown }) => {
        events.push({ type: event.type, data: event.data });
        return true;
      },
      { onDrain: () => () => {}, close: () => {} },
    ),
  );
  const boardList: BoardIssue[] = [];
  const board =
    options.board ??
    createBoardSource({
      read: async () => boardList,
      loop: () => options.loop ?? idle,
    });
  const writer = createBoardWriter({
    linear: () => options.linear,
    team: () => options.team,
    board,
    loop: () => options.loop ?? idle,
    shipped: () => options.shipped ?? {},
    bus,
    log: options.log ?? (() => {}),
  });
  return { writer, bus, events, board };
}

async function serve(writer: BoardWriter) {
  const daemon = await startDaemon({ routes: issueRoutes(writer) });
  daemons.push(daemon);
  return daemon;
}

function post(url: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const scope = { teamId: "MET", projectName: "harnessd" };

test("POST /api/issues creates an issue, returns its BoardIssue and publishes one board event", async () => {
  const { client, sent } = fakeLinear();
  const logs: string[] = [];
  const { writer, events } = makeWriter({ linear: client, team: scope, log: (l) => logs.push(l) });
  const daemon = await serve(writer);
  const res = await post(daemon.url, "/api/issues", {
    title: "New issue",
    description: "body",
    milestone: "v0.1 MVP",
    priority: 2,
    state: "Backlog",
    idempotencyKey: "create-key-1",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as BoardIssue;
  assert.equal(body.key, "MET-50");
  assert.equal(body.state, "Backlog");
  assert.deepEqual(sent[0]?.input, {
    teamId: "MET",
    projectId: PROJECT_ID,
    title: "New issue",
    description: "body",
    milestoneId: "milestone-1",
    priority: 2,
    state: "Backlog",
  });
  assert.equal(events.filter((event) => event.type === "board").length, 1);
  assert.deepEqual(logs, ["board: created MET-50 (New issue)"]);
});

test("POST /api/issues/:key/move sets the state and the manual order", async () => {
  const { client, sent } = fakeLinear();
  const board = createBoardSource({
    read: async () => [
      issue("MET-1", "Ready", { sortOrder: 5 }),
      issue("MET-2", "Ready", { sortOrder: 9 }),
      issue("MET-12", "Backlog", { sortOrder: 20 }),
    ],
    loop: () => idle,
  });
  await board.read();
  const { writer, events } = makeWriter({ linear: client, team: scope, board });
  const daemon = await serve(writer);

  const nullRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    after: null,
    idempotencyKey: "move-key-top1",
  });
  assert.equal(nullRes.status, 200);
  assert.deepEqual(sent.at(-1)?.input, { state: "Ready", sortOrder: 4 }, "top of the column");

  const keyRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    after: "MET-1",
    idempotencyKey: "move-key-after1",
  });
  assert.equal(keyRes.status, 200);
  assert.deepEqual(sent.at(-1)?.input, { state: "Ready", sortOrder: 7 }, "midpoint to the next");

  const lastRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    after: "MET-2",
    idempotencyKey: "move-key-last1",
  });
  assert.equal(lastRes.status, 200);
  assert.deepEqual(sent.at(-1)?.input, { state: "Ready", sortOrder: 10 }, "last is plus one");

  const stateRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Done",
    idempotencyKey: "move-key-state1",
  });
  assert.equal(stateRes.status, 200);
  assert.deepEqual(sent.at(-1)?.input, { state: "Done" }, "no after sets only the state");
  assert.equal(events.filter((event) => event.type === "board").length >= 4, true);
});

test("a move with after in the wrong column or itself is 400 invalid_body", async () => {
  const { client, sent } = fakeLinear();
  const board = createBoardSource({
    read: async () => [
      issue("MET-9", "Backlog", { sortOrder: 1 }),
      issue("MET-12", "Backlog", { sortOrder: 2 }),
    ],
    loop: () => idle,
  });
  await board.read();
  const { writer } = makeWriter({ linear: client, team: scope, board });
  const daemon = await serve(writer);

  const wrong = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    after: "MET-9",
    idempotencyKey: "move-key-wrong1",
  });
  assert.equal(wrong.status, 400);
  assert.deepEqual(((await wrong.json()) as { fields: unknown }).fields, {
    after: "MET-9 is not in Ready.",
  });

  const self = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Backlog",
    after: "MET-12",
    idempotencyKey: "move-key-self1",
  });
  assert.equal(self.status, 400);
  assert.deepEqual(((await self.json()) as { fields: unknown }).fields, {
    after: "An issue cannot be placed after itself.",
  });
  assert.equal(sent.length, 0, "no Linear write happened");
});

test("create defaults its state to Backlog and rejects an unknown state or milestone", async () => {
  const { client, sent } = fakeLinear();
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const made = await post(daemon.url, "/api/issues", {
    title: "Default state",
    idempotencyKey: "create-default1",
  });
  assert.equal(made.status, 200);
  assert.equal(((sent[0]?.input ?? {}) as { state: string }).state, "Backlog");

  const badState = await post(daemon.url, "/api/issues", {
    title: "Bad state",
    state: "Nowhere",
    idempotencyKey: "create-badstate1",
  });
  assert.equal(badState.status, 400);
  assert.deepEqual(((await badState.json()) as { fields: unknown }).fields, {
    state: 'Linear has no workflow state "Nowhere".',
  });

  const badMilestone = await post(daemon.url, "/api/issues", {
    title: "Bad milestone",
    milestone: "Nowhere",
    idempotencyKey: "create-badms1",
  });
  assert.equal(badMilestone.status, 400);
  assert.deepEqual(((await badMilestone.json()) as { fields: unknown }).fields, {
    milestone: 'Linear has no milestone "Nowhere".',
  });
});

test("GET /api/issues/:key returns a part's own shipped PR", async () => {
  const { client } = fakeLinear();
  const { writer } = makeWriter({
    linear: client,
    team: scope,
    shipped: { "id-MET-12": "https://github.test/pull/9" },
  });
  const daemon = await serve(writer);
  const detail = (await (await fetch(`${daemon.url}/api/issues/MET-12`)).json()) as IssueDetail;
  assert.equal(detail.pr, "https://github.test/pull/9");
  assert.deepEqual(detail.parts, []);
});

test("POST /api/issues/:key/comment posts the markdown and returns the BoardIssue", async () => {
  const { client, sent } = fakeLinear();
  const { writer, events } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const res = await post(daemon.url, "/api/issues/MET-12/comment", {
    body: "Picked up by the coordinator.",
    idempotencyKey: "comment-key-1",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as BoardIssue;
  assert.equal(body.key, "MET-12");
  assert.equal(sent[0]?.body, "Picked up by the coordinator.");
  assert.equal(events.filter((event) => event.type === "board").length, 1);
});

test("a bad body answers 400 invalid_body with fields", async () => {
  const { client } = fakeLinear();
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const res = await post(daemon.url, "/api/issues", {
    title: "",
    priority: 9,
    idempotencyKey: "short",
  });
  assert.equal(res.status, 400);
  assert.deepEqual(((await res.json()) as { fields: unknown }).fields, {
    title: "Must not be empty.",
    priority: "Must be 0 to 4.",
    idempotencyKey: "Must be 8 to 128 characters.",
  });
});

test("an unknown issue answers 404 and a Linear failure answers 502", async () => {
  const notFound = fakeLinear();
  const one = await serve(makeWriter({ linear: notFound.client, team: scope }).writer);
  const missing = await post(one.url, "/api/issues/MET-404/comment", {
    body: "hi",
    idempotencyKey: "comment-missing1",
  });
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { error: string }).error, "not_found");

  const broken = fakeLinear({
    readIssue: async () => {
      throw new LinearError("graphql", "Linear is down.");
    },
  });
  const two = await serve(makeWriter({ linear: broken.client, team: scope }).writer);
  const failed = await post(two.url, "/api/issues/MET-12/comment", {
    body: "hi",
    idempotencyKey: "comment-broken1",
  });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "linear_error", message: "Linear is down." });
});

test("a running issue answers 409 busy on move, but create and comment do not", async () => {
  const { client, sent } = fakeLinear();
  const running: LoopSnapshot = {
    ...idle,
    runs: [
      {
        issueId: "id-MET-12",
        issueKey: "MET-12",
        title: "x",
        agent: "backend",
        role: "backend",
        startedAt: "2026-11-30T09:00:00.000Z",
        budgetMs: 1,
        tokens: 0,
        harness: "claude-code",
        stopping: false,
      },
    ],
  };
  const { writer } = makeWriter({ linear: client, team: scope, loop: running });
  const daemon = await serve(writer);
  const moved = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    idempotencyKey: "move-busy-key1",
  });
  assert.equal(moved.status, 409);
  assert.equal(((await moved.json()) as { error: string }).error, "busy");
  assert.equal(sent.length, 0, "no Linear write");

  assert.equal(
    (
      await post(daemon.url, "/api/issues", {
        title: "New",
        idempotencyKey: "create-busy-key1",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await post(daemon.url, "/api/issues/MET-12/comment", {
        body: "note",
        idempotencyKey: "comment-busy-key1",
      })
    ).status,
    200,
  );
});

test("an idempotent repeat makes no second Linear call, and a changed body is 409", async () => {
  const { client, sent } = fakeLinear();
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const body = { title: "Once", idempotencyKey: "repeat-key-1" };
  assert.equal((await post(daemon.url, "/api/issues", body)).status, 200);
  assert.equal((await post(daemon.url, "/api/issues", body)).status, 200);
  assert.equal(sent.length, 1, "one create, not two");

  const changed = await post(daemon.url, "/api/issues", {
    ...body,
    title: "Different",
  });
  assert.equal(changed.status, 409);
  assert.equal(((await changed.json()) as { error: string }).error, "idempotency_conflict");
  assert.equal(sent.length, 1);
});

test("GET /api/issues/:key returns the IssueDetail with Done-when, parts and PR", async () => {
  const { client } = fakeLinear({
    listBoardChildren: async () => [issue("MET-13", "In Review"), issue("MET-14", "In Progress")],
  });
  const { writer } = makeWriter({
    linear: client,
    team: scope,
    shipped: {
      "id-MET-13": "https://github.test/pull/7",
      "id-MET-14": "https://github.test/pull/8",
    },
  });
  const daemon = await serve(writer);
  const res = await fetch(`${daemon.url}/api/issues/MET-12`);
  assert.equal(res.status, 200);
  const detail = (await res.json()) as IssueDetail;
  assert.equal(detail.issue.key, "MET-12");
  assert.equal(detail.description, "**Done when**\n- [ ] One\n- [x] Two");
  assert.deepEqual(detail.doneWhen, [
    { text: "One", checked: false },
    { text: "Two", checked: true },
  ]);
  assert.deepEqual(
    detail.parts.map((part) => part.key),
    ["MET-13", "MET-14"],
  );
  assert.equal(detail.pr, "https://github.test/pull/7, https://github.test/pull/8");
});

test("the four issue routes answer 409 setup_incomplete while the daemon is in setup", async () => {
  const { writer } = makeWriter();
  const daemon = await serve(writer);
  const requests: Array<[string, unknown]> = [
    ["/api/issues", { title: "New", idempotencyKey: "setup-create1" }],
    ["/api/issues/MET-12/move", { state: "Ready", idempotencyKey: "setup-move1" }],
    ["/api/issues/MET-12/comment", { body: "hi", idempotencyKey: "setup-comment1" }],
  ];
  for (const [path, body] of requests) {
    const res = await post(daemon.url, path, body);
    assert.equal(res.status, 409, path);
    assert.equal(((await res.json()) as { error: string }).error, "setup_incomplete");
  }
  const detail = await fetch(`${daemon.url}/api/issues/MET-12`);
  assert.equal(detail.status, 409);
});

test("an invalid :key is 400 invalid_body", async () => {
  const { client } = fakeLinear();
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  for (const key of ["met-12", "MET", "12", "MET-12x"]) {
    const res = await post(daemon.url, `/api/issues/${key}/comment`, {
      body: "hi",
      idempotencyKey: "key-test-1",
    });
    assert.equal(res.status, 400, key);
  }
});

test("two parallel writes reach Linear in the order they were sent", async () => {
  const order: string[] = [];
  const { client } = fakeLinear({
    createIssue: async (input) => {
      const title = (input as { title: string }).title;
      order.push(title);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return issue("MET-51", "Backlog", { title });
    },
  });
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  await Promise.all([
    post(daemon.url, "/api/issues", { title: "First", idempotencyKey: "parallel-key-1" }),
    post(daemon.url, "/api/issues", { title: "Second", idempotencyKey: "parallel-key-2" }),
  ]);
  assert.deepEqual(order, ["First", "Second"]);
});
