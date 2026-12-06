import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { BoardIssue, IssueDetail } from "@harnessd/shared";
import type { LoopSnapshot } from "../coordinator/loop.ts";
import { type LinearClient, LinearError } from "../linear/client.ts";
import { MarkdownSourceError, MarkdownTaskSource } from "../tasks/markdown.ts";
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
  let version = 0;
  const stamp = () => new Date(Date.UTC(2026, 10, 30, 10, 0, version++)).toISOString();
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
        updatedAt: stamp(),
      });
    },
    labelIdsAfter: async (_id: string, change: { add?: string; remove?: string }) => {
      sent.push({ key: "labels", input: change });
      return [`label-${change.add ?? "none"}`];
    },
    updateIssue: async (id: string, input: unknown) => {
      sent.push({ key: id, input });
      if (overrides.updateIssue) return overrides.updateIssue(id, input);
      const stateId = (input as { stateId?: string }).stateId;
      const state = stateId === undefined ? "Ready" : stateId.replace(/^state-/, "");
      const order = (input as { sortOrder?: number }).sortOrder;
      return issue("MET-12", state, {
        ...(order === undefined ? {} : { sortOrder: order }),
        updatedAt: stamp(),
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
  return { client: client as unknown as LinearClient, sent, record };
}

function makeWriter(
  options: {
    linear?: LinearClient;
    team?: { teamId: string; projectName?: string; projectId?: string };
    loop?: LoopSnapshot | (() => LoopSnapshot);
    board?: BoardReader;
    shipped?: Record<string, string>;
    log?: (line: string) => void;
  } = {},
) {
  const loop = (): LoopSnapshot =>
    typeof options.loop === "function" ? options.loop() : (options.loop ?? idle);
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
      loop,
    });
  const writer = createBoardWriter({
    linear: () => options.linear,
    team: () => options.team,
    board,
    loop,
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
  assert.deepEqual(
    sent.at(-1)?.input,
    { stateId: "state-Ready", sortOrder: 4 },
    "top of the column",
  );

  const keyRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    after: "MET-1",
    idempotencyKey: "move-key-after1",
  });
  assert.equal(keyRes.status, 200);
  assert.deepEqual(
    sent.at(-1)?.input,
    { stateId: "state-Ready", sortOrder: 7 },
    "midpoint to the next",
  );

  const lastRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    after: "MET-2",
    idempotencyKey: "move-key-last1",
  });
  assert.equal(lastRes.status, 200);
  assert.deepEqual(
    sent.at(-1)?.input,
    { stateId: "state-Ready", sortOrder: 10 },
    "last is plus one",
  );

  const stateRes = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Done",
    idempotencyKey: "move-key-state1",
  });
  assert.equal(stateRes.status, 200);
  assert.deepEqual(sent.at(-1)?.input, { stateId: "state-Done" }, "no after sets only the state");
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

test("GET /api/issues/:key carries the Needs input record, as the board does (MET-440)", async () => {
  const base = fakeLinear();
  const inState = (state: string) =>
    fakeLinear({
      readIssue: async (key) => {
        const r = (await base.client.readIssue(key)) as {
          issue: { state: string };
          board: BoardIssue;
        };
        r.issue.state = state;
        r.board = { ...r.board, state };
        return r;
      },
    }).client;
  const why = {
    reason: "QA failed twice: MET-13 could not approve MET-12",
    next: "Fix or answer, then move MET-13 to Ready.",
    at: "2026-12-06T10:00:00.000Z",
  };
  const loop: LoopSnapshot = { ...idle, needsInput: { "id-MET-12": why } };

  const waiting = await serve(
    makeWriter({ linear: inState("Needs input"), team: scope, loop }).writer,
  );
  const shown = (await (await fetch(`${waiting.url}/api/issues/MET-12`)).json()) as IssueDetail;
  assert.deepEqual(shown.issue.needsInput, why);

  const moved = await serve(makeWriter({ linear: inState("Ready"), team: scope, loop }).writer);
  const hidden = (await (await fetch(`${moved.url}/api/issues/MET-12`)).json()) as IssueDetail;
  assert.equal(hidden.issue.needsInput, undefined, "a stale record never shows");
});

test("POST /api/issues/:key/edit changes title, description and priority once", async () => {
  const { client, sent } = fakeLinear();
  const { writer, events } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const body = {
    title: "New title",
    description: "New body",
    priority: 1,
    idempotencyKey: "edit-key-1",
  };
  const res = await post(daemon.url, "/api/issues/MET-12/edit", body);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as BoardIssue).key, "MET-12");
  assert.deepEqual(sent.at(-1)?.input, {
    title: "New title",
    description: "New body",
    priority: 1,
  });

  const repeat = await post(daemon.url, "/api/issues/MET-12/edit", body);
  assert.equal(repeat.status, 200);
  assert.equal(sent.length, 1, "the saved answer makes no second Linear call");
  assert.equal(events.filter((event) => event.type === "board").length, 1);
});

test("POST /api/issues/:key/edit adds and removes a label through the Linear client (D-084)", async () => {
  const { client, sent } = fakeLinear();
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const added = await post(daemon.url, "/api/issues/MET-12/edit", {
    addLabel: "qa:none",
    idempotencyKey: "label-add-key1",
  });
  assert.equal(added.status, 200);
  assert.deepEqual(sent[0]?.input, { add: "qa:none" });
  assert.deepEqual(sent[1]?.input, { labelIds: ["label-qa:none"] });

  const removed = await post(daemon.url, "/api/issues/MET-12/edit", {
    removeLabel: "qa:repo",
    idempotencyKey: "label-remove-key1",
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(sent[2]?.input, { remove: "qa:repo" });

  // The same key answers from the saved result: no second Linear write.
  const before = sent.length;
  await post(daemon.url, "/api/issues/MET-12/edit", {
    addLabel: "qa:none",
    idempotencyKey: "label-add-key1",
  });
  assert.equal(sent.length, before);
});

test("an edit with no field is 400 invalid_body", async () => {
  const { client } = fakeLinear();
  const { writer } = makeWriter({ linear: client, team: scope });
  const daemon = await serve(writer);
  const res = await post(daemon.url, "/api/issues/MET-12/edit", {
    idempotencyKey: "edit-key-empty",
  });
  assert.equal(res.status, 400);
  assert.deepEqual(((await res.json()) as { fields: unknown }).fields, {
    edit: "Give a title, a description, a priority, addLabel or removeLabel.",
  });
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

test("a limited Linear source answers 502 linear_error and saves no idempotency answer", async () => {
  let calls = 0;
  const limited = fakeLinear({
    readIssue: async () => {
      calls += 1;
      throw new LinearError("rate_limited", "Linear limited until 2026-12-06T13:00:00.000Z");
    },
  });
  const daemon = await serve(makeWriter({ linear: limited.client, team: scope }).writer);
  for (const idempotencyKey of ["limited-write1", "limited-write1"]) {
    const answer = await post(daemon.url, "/api/issues/MET-12/comment", {
      body: "hi",
      idempotencyKey,
    });
    assert.equal(answer.status, 502);
    assert.deepEqual(await answer.json(), {
      error: "linear_error",
      message: "Linear limited until 2026-12-06T13:00:00.000Z",
    });
  }
  assert.equal(calls, 2, "a failed write is not saved; the repeat runs again");
});

test("a markdown source failure answers 502 task_source_error and not_found stays 404", async () => {
  const broken = fakeLinear({
    readIssue: async (key: string) => {
      if (key === "T-404") throw new MarkdownSourceError("not_found", "Task T-404 not found.");
      throw new MarkdownSourceError("git", "task write failed: git commit-tree failed");
    },
  });
  const daemon = await serve(makeWriter({ linear: broken.client }).writer);
  const failed = await post(daemon.url, "/api/issues/T-12/comment", {
    body: "hi",
    idempotencyKey: "comment-markdown1",
  });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), {
    error: "task_source_error",
    message: "task write failed: git commit-tree failed",
  });
  const missing = await post(daemon.url, "/api/issues/T-404/comment", {
    body: "hi",
    idempotencyKey: "comment-markdown2",
  });
  assert.equal(missing.status, 404);
});

test("a running issue answers 409 busy on move and edit, but create and comment do not", async () => {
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

  const edited = await post(daemon.url, "/api/issues/MET-12/edit", {
    title: "Nope",
    idempotencyKey: "edit-busy-key1",
  });
  assert.equal(edited.status, 409);
  assert.equal(((await edited.json()) as { error: string }).error, "busy");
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

test("a move answers 409 busy when a run starts during the issue read (R1)", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const reading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { client, sent, record } = fakeLinear({
    readIssue: async (key) => {
      entered();
      await gate;
      return record(key);
    },
  });
  let loop: LoopSnapshot = idle;
  const { writer } = makeWriter({ linear: client, team: scope, loop: () => loop });
  const daemon = await serve(writer);
  const pending = post(daemon.url, "/api/issues/MET-12/move", {
    state: "Ready",
    idempotencyKey: "move-race-key1",
  });
  await reading;

  loop = {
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
  release();

  const res = await pending;
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, "busy");
  assert.equal(sent.length, 0, "the Linear mutation never ran");
});

test("a comment after a move keeps the moved state and order (R3)", async () => {
  const { client } = fakeLinear();
  let now = 0;
  let poll: BoardIssue[] = [];
  const board = createBoardSource({
    read: async () => poll,
    loop: () => idle,
    ttlMs: 15_000,
    now: () => new Date(Date.UTC(2026, 10, 30, 10) + now),
  });
  await board.read();
  const { writer } = makeWriter({ linear: client, team: scope, board });
  const daemon = await serve(writer);

  const moved = await post(daemon.url, "/api/issues/MET-12/move", {
    state: "Done",
    after: null,
    idempotencyKey: "move-comment-key1",
  });
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as BoardIssue).sortOrder, 0);

  const commented = await post(daemon.url, "/api/issues/MET-12/comment", {
    body: "note",
    idempotencyKey: "comment-after-move1",
  });
  assert.equal(commented.status, 200);
  const body = (await commented.json()) as BoardIssue;
  assert.equal(body.state, "Done", "the stale read does not undo the move");
  assert.equal(body.sortOrder, 0, "the manual order stays");
  assert.deepEqual(board.cached?.()?.issues[0]?.state, "Done");

  now = 16_000;
  poll = [
    issue("MET-12", "In Review", {
      sortOrder: 5,
      updatedAt: "2026-11-30T10:05:00.000Z",
    }),
  ];
  const fresh = await board.read();
  assert.equal(fresh.issues[0]?.state, "In Review", "Linear's newer state wins");
  assert.equal(fresh.issues[0]?.sortOrder, 5);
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

test("the issue routes answer 409 setup_incomplete while the daemon is in setup", async () => {
  const { writer } = makeWriter();
  const daemon = await serve(writer);
  const requests: Array<[string, unknown]> = [
    ["/api/issues", { title: "New", idempotencyKey: "setup-create1" }],
    ["/api/issues/MET-12/edit", { title: "New", idempotencyKey: "setup-edit1" }],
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

// --- Markdown source (MET-392, D-073, D-088) -------------------------------------------

async function markdownWriter() {
  const repo = await mkdtemp(join(tmpdir(), "harnessd-bw-md-"));
  mdRoots.push(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  await writeFile(join(repo, "README.md"), "hi\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const source = new MarkdownTaskSource({ repoDir: repo });
  const board = createBoardSource({ read: () => source.listBoard(), loop: () => idle });
  const made = makeWriter({ linear: source as unknown as LinearClient, board });
  const daemon = await serve(made.writer);
  return { repo, source, daemon, ...made };
}

const mdRoots: string[] = [];
after(async () => {
  for (const root of mdRoots) await rm(root, { recursive: true, force: true });
});

test("markdown source: create, edit, move, reorder, comment and cancel go through the routes", async () => {
  const { repo, source, daemon } = await markdownWriter();
  const created = await post(daemon.url, "/api/issues", {
    title: "First",
    description: "## Why\n\nBecause.",
    state: "Ready",
    idempotencyKey: "md-create-first1",
  });
  assert.equal(created.status, 200);
  const first = (await created.json()) as BoardIssue;
  assert.equal(first.key, "T-1");
  assert.equal(first.url, ".harnessd/tasks/T-1.md");
  const second = (await (
    await post(daemon.url, "/api/issues", {
      title: "Second",
      state: "Ready",
      idempotencyKey: "md-create-second",
    })
  ).json()) as BoardIssue;
  assert.equal(second.key, "T-2");

  const edited = await post(daemon.url, "/api/issues/T-1/edit", {
    title: "First, edited",
    priority: 2,
    idempotencyKey: "md-edit-first-1",
  });
  assert.equal(edited.status, 200);
  assert.equal(((await edited.json()) as BoardIssue).title, "First, edited");
  assert.match(await readFile(join(repo, ".harnessd/tasks/T-1.md"), "utf8"), /First, edited/);

  // Reorder: T-2 goes to the top of Ready, then after T-1 again.
  const top = await post(daemon.url, "/api/issues/T-2/move", {
    state: "Ready",
    after: null,
    idempotencyKey: "md-move-top-001",
  });
  assert.equal(top.status, 200);
  assert.deepEqual(
    (await source.listReady()).map((i) => i.key),
    ["T-2", "T-1"],
  );
  const after1 = await post(daemon.url, "/api/issues/T-2/move", {
    state: "Ready",
    after: "T-1",
    idempotencyKey: "md-move-after1",
  });
  assert.equal(after1.status, 200);
  assert.deepEqual(
    (await source.listReady()).map((i) => i.key),
    ["T-1", "T-2"],
  );

  const moved = await post(daemon.url, "/api/issues/T-1/move", {
    state: "In Review",
    idempotencyKey: "md-move-state-1",
  });
  assert.equal(((await moved.json()) as BoardIssue).state, "In Review");

  const commented = await post(daemon.url, "/api/issues/T-1/comment", {
    body: "Looks right to me.",
    idempotencyKey: "md-comment-001",
  });
  assert.equal(commented.status, 200);
  const file = await readFile(join(repo, ".harnessd/tasks/T-1.md"), "utf8");
  assert.match(file, /## Comments/);
  assert.match(file, /· owner\n/);
  assert.match(file, /Looks right to me\./);

  const canceled = await post(daemon.url, "/api/issues/T-2/move", {
    state: "Canceled",
    idempotencyKey: "md-cancel-0001",
  });
  assert.equal(canceled.status, 200);
  assert.match(await readFile(join(repo, ".harnessd/tasks/T-2.md"), "utf8"), /state: "Canceled"/);
  assert.deepEqual(
    (await source.listBoard()).map((i) => i.key),
    ["T-1"],
    "a canceled task leaves the board and keeps its file",
  );
});
