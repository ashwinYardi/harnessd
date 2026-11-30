import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ApiError } from "../api.ts";
import {
  commentIssue,
  createIssue,
  IdempotencyKeys,
  moveIssue,
  readIssueDetail,
  writeFailure,
} from "./issue-writes.ts";

interface Call {
  path: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

let calls: Call[] = [];
let answers: Array<{ status: number; payload?: unknown; reject?: Error }> = [];

function stubFetch(): void {
  globalThis.fetch = (async (path: unknown, init: RequestInit = {}) => {
    const answer = answers.shift();
    if (answer?.reject) throw answer.reject;
    calls.push({
      path: String(path),
      init,
      body:
        init.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>),
    });
    return new Response(JSON.stringify(answer?.payload ?? {}), {
      status: answer?.status ?? 200,
      headers: { "content-type": "application/json" },
    }) as unknown as Response;
  }) as typeof fetch;
}

afterEach(() => {
  calls = [];
  answers = [];
});

test("IdempotencyKeys reuses a key for the same action and makes a new one for a new action", () => {
  const keys = new IdempotencyKeys();
  const first = keys.take("move:MET-1:Ready:-");
  assert.equal(keys.take("move:MET-1:Ready:-"), first);
  assert.notEqual(keys.take("move:MET-1:In Progress:-"), first);
  keys.done("move:MET-1:Ready:-");
  assert.notEqual(keys.take("move:MET-1:Ready:-"), first);
});

test("moveIssue sends state and after, and a retry of the same move reuses the key", async () => {
  stubFetch();
  const keys = new IdempotencyKeys();
  answers = [{ status: 500 }];
  await assert.rejects(() => moveIssue("MET-1", { state: "Ready", after: null }, keys));
  const failed = calls[0]?.body.idempotencyKey as string;
  // The same move again: same fingerprint, same key, and the route can dedupe it.
  await moveIssue("MET-1", { state: "Ready", after: null }, keys);
  assert.equal(calls[1]?.body.idempotencyKey, failed);
  assert.deepEqual(calls[1]?.body, { state: "Ready", after: null, idempotencyKey: failed });
  // A different move is a new action with a new key.
  await moveIssue("MET-1", { state: "Ready", after: "MET-2" }, keys);
  assert.notEqual(calls[2]?.body.idempotencyKey, failed);
  assert.deepEqual(calls[2]?.body, {
    state: "Ready",
    after: "MET-2",
    idempotencyKey: calls[2]?.body.idempotencyKey,
  });
  assert.match(String(calls[0]?.path), /\/api\/issues\/MET-1\/move$/);
});

test("createIssue sends the form fields and no state, so the issue starts in Backlog", async () => {
  stubFetch();
  await createIssue(
    { title: "New issue", description: "Body", milestone: "v0.1", priority: 2 },
    new IdempotencyKeys(),
  );
  const sent = calls[0]?.body;
  assert.deepEqual(sent, {
    title: "New issue",
    description: "Body",
    milestone: "v0.1",
    priority: 2,
    idempotencyKey: calls[0]?.body.idempotencyKey,
  });
  // No state in the body: the API defaults it to Backlog.
  assert.equal("state" in (sent ?? {}), false);
  assert.match(String(calls[0]?.path), /\/api\/issues$/);
});

test("commentIssue reuses the key when the same text is retried", async () => {
  stubFetch();
  const keys = new IdempotencyKeys();
  answers = [{ status: 502 }];
  await assert.rejects(() => commentIssue("MET-1", "Looks good", keys));
  const failed = calls[0]?.body.idempotencyKey as string;
  answers = [{ status: 200 }];
  await commentIssue("MET-1", "Looks good", keys);
  assert.equal(calls[1]?.body.idempotencyKey, failed);
  await commentIssue("MET-1", "Looks better", keys);
  assert.notEqual(calls[2]?.body.idempotencyKey, failed);
});

test("readIssueDetail reads GET /api/issues/<key>", async () => {
  stubFetch();
  answers = [{ status: 200, payload: { issue: { key: "MET-1" } } }];
  const detail = await readIssueDetail("MET-1");
  assert.match(String(calls[0]?.path), /\/api\/issues\/MET-1$/);
  assert.deepEqual(detail, { issue: { key: "MET-1" } });
});

test("writeFailure maps the route errors the toasts and forms name", () => {
  assert.deepEqual(
    writeFailure(
      new ApiError(400, "the request body is invalid", "invalid_body", {
        title: "Give a title.",
      }),
    ),
    {
      code: "invalid_body",
      message: "the request body is invalid",
      fields: { title: "Give a title." },
    },
  );
  assert.equal(
    writeFailure(new ApiError(409, "MET-1 is running. Pause or wait.", "busy")).code,
    "busy",
  );
  assert.equal(
    writeFailure(new ApiError(409, "The loop has not started.", "setup_incomplete")).code,
    "setup_incomplete",
  );
  assert.equal(
    writeFailure(new ApiError(502, "Linear is down", "linear_error")).code,
    "linear_error",
  );
  assert.equal(
    writeFailure(new Error("The daemon is not reachable. Check that harnessd run is running."))
      .code,
    "network",
  );
  // A route the body parser answered without a code still names its status.
  assert.equal(writeFailure(new ApiError(404, "not found")).code, "http-404");
  assert.equal(writeFailure("boom").code, "network");
});
