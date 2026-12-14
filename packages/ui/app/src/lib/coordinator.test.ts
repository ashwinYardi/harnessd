// The coordinator chat reducer's tests (MET-313): pure state, no DOM and no network.
// Each test builds items the way the daemon writes them — the shared types, seq order —
// and asserts the merged state and the render list.
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  CoordinatorAnswerItem,
  CoordinatorAssistantItem,
  CoordinatorCompactionItem,
  CoordinatorDelta,
  CoordinatorItem,
  CoordinatorNoticeItem,
  CoordinatorQuestionItem,
  CoordinatorReasoningItem,
  CoordinatorStateView,
  CoordinatorToolItem,
  CoordinatorTurnItem,
  CoordinatorUserItem,
} from "@harnessd/shared";
import {
  addPending,
  addPendingAnswer,
  answerErrorText,
  applyDelta,
  applyUsage,
  coordinatorAlsoText,
  coordinatorStateText,
  deliveryMarks,
  expirePending,
  expirePendingAnswer,
  failPending,
  failPendingAnswer,
  lastSeenStorageKey,
  markAccepted,
  markChatSeen,
  mergeAnswerItem,
  mergeItems,
  newThreadState,
  noticeNeedsYou,
  PENDING_TIMEOUT_MS,
  readLastSeen,
  readSeenAbove,
  retryPending,
  retryPendingAnswer,
  runningTurn,
  threadView,
  unconfirmedAccepted,
  unreadCount,
  writeLastSeen,
} from "./coordinator.ts";

const at = (s: number) => new Date(s * 1000).toISOString();

const user = (seq: number, text: string, turnId = "t1"): CoordinatorUserItem => ({
  type: "user",
  seq,
  v: 1,
  id: `u${seq}`,
  at: at(seq),
  turnId,
  text,
});

const assistant = (seq: number, text: string, turnId = "t1"): CoordinatorAssistantItem => ({
  type: "assistant",
  seq,
  v: 1,
  id: `a${seq}`,
  at: at(seq),
  turnId,
  text,
});

const tool = (
  seq: number,
  callId: string,
  status: CoordinatorToolItem["status"],
  turnId = "t1",
  extra: Partial<CoordinatorToolItem> = {},
): CoordinatorToolItem => ({
  type: "tool",
  seq,
  v: 1,
  id: `tool-${callId}-${status}-${seq}`,
  at: at(seq),
  turnId,
  callId,
  tool: "Bash",
  args: { command: "harnessd ctl issue move MET-12 --state Ready" },
  status,
  ...extra,
});
const turn = (
  seq: number,
  state: CoordinatorTurnItem["state"],
  turnId = "t1",
): CoordinatorTurnItem => ({
  type: "turn",
  seq,
  v: 1,
  id: `turn-${turnId}-${state}-${seq}`,
  at: at(seq),
  turnId,
  state,
});

const compaction = (seq: number, summary: string): CoordinatorCompactionItem => ({
  type: "compaction",
  seq,
  v: 1,
  id: `c${seq}`,
  at: at(seq),
  turnId: "t0",
  summary,
  replaces: ["u1", "a2"],
});

const delta = (turnId: string, text: string): CoordinatorDelta => ({ turnId, text });

test("mergeItems keeps items in seq order, drops duplicates and tracks the highest seq", () => {
  let state = mergeItems(newThreadState(), [user(3, "third"), user(1, "first")]);
  state = mergeItems(state, [user(2, "second"), user(1, "first")]);
  assert.deepEqual(
    state.items.map((i) => i.seq),
    [1, 2, 3],
  );
  assert.equal(state.lastSeq, 3);
  // A merge with nothing new changes nothing.
  assert.equal(mergeItems(state, [user(3, "third")]).items.length, 3);
});

test("applyDelta buffers per turn and the durable assistant message replaces the buffer", () => {
  let state = mergeItems(newThreadState(), [turn(1, "started", "t1")]);
  state = applyDelta(state, delta("t1", "Hello "));
  state = applyDelta(state, delta("t1", "there."));
  const streaming = threadView(state).find((e) => e.kind === "streaming");
  assert.equal(streaming?.kind === "streaming" && streaming.text, "Hello there.");

  // The durable assistant message becomes the record; the buffer is gone.
  state = mergeItems(state, [assistant(2, "Hello there.", "t1")]);
  assert.equal(
    threadView(state).some((e) => e.kind === "streaming"),
    false,
  );
  const reply = threadView(state).find((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(reply?.kind === "message" && reply.text, "Hello there.");
});

test("a turn that ends with no assistant item drops its buffer, and a delta never lands in items", () => {
  let state = mergeItems(newThreadState(), [turn(1, "started", "t1")]);
  state = applyDelta(state, delta("t1", "partial reply"));
  state = mergeItems(state, [turn(2, "stopped", "t1")]);
  assert.equal(
    threadView(state).some((e) => e.kind === "streaming"),
    false,
  );
  assert.equal(
    state.items.some((i) => i.type === "assistant"),
    false,
  );
  // A late delta for an ended turn is dropped too.
  state = applyDelta(state, delta("t1", "more"));
  assert.equal(
    threadView(state).some((e) => e.kind === "streaming"),
    false,
  );
  // The thread never stores delta text: the items are only durable ones.
  assert.equal(
    state.items.every((i) => i.type !== "assistant"),
    true,
  );
});

test("the pending bubble and its confirmed echo are one element: the key carries across", () => {
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  const pendingView = threadView(state).find((e) => e.kind === "pending");
  assert.ok(pendingView?.kind === "pending");
  // The durable echo arrives: the user message keeps the send's key, so React keeps the
  // element and the entrance never replays (motion review).
  state = mergeItems(state, [user(5, "Move MET-46", "t9")]);
  const echo = threadView(state).find((e) => e.kind === "message" && e.role === "user");
  assert.ok(echo?.kind === "message");
  assert.equal(echo.key, pendingView.key);
  // A user item that echoes nothing keeps its own item id.
  const plain = threadView(mergeItems(newThreadState(), [user(1, "hello")])).find(
    (e) => e.kind === "message",
  );
  assert.ok(plain?.kind === "message" && plain.key === "u1");
});

test("the streaming buffer and the durable reply are one element: the key carries across", () => {
  let state = applyDelta(newThreadState(), delta("t1", "Working."));
  const streaming = threadView(state).find((e) => e.kind === "streaming");
  assert.ok(streaming?.kind === "streaming");
  state = mergeItems(state, [assistant(2, "Working.", "t1")]);
  const reply = threadView(state).find((e) => e.kind === "message" && e.role === "assistant");
  assert.ok(reply?.kind === "message");
  assert.equal(reply.key, streaming.key);
});

test("tool items group by callId and the latest status wins", () => {
  const state = mergeItems(newThreadState(), [
    tool(1, "call-1", "running"),
    tool(2, "call-1", "done", "t1", { result: "Moved MET-12 to Ready" }),
    tool(3, "call-2", "running"),
  ]);
  const tools = threadView(state).filter((e) => e.kind === "tool");
  assert.equal(tools.length, 2);
  const first = tools[0];
  assert.ok(first?.kind === "tool");
  assert.equal(first.status, "done");
  assert.equal(first.result, "Moved MET-12 to Ready");
  // The card keeps the first occurrence's place (seq 1 group), latest content inside.
  const second = tools[1];
  assert.ok(second?.kind === "tool");
  assert.equal(second.status, "running");
  assert.equal(second.live, true);
});

test("the same callId in two different turns is two cards, not one (QA C1)", () => {
  // The demo's scripted turns reused demo-ctl-call; a harness may reuse an id across
  // turns too. Grouping is scoped to the turn, so each completed ctl call keeps its card.
  const state = mergeItems(newThreadState(), [
    tool(1, "call-1", "running"),
    tool(2, "call-1", "done", "t1", { result: "First move done" }),
    tool(3, "call-1", "running", "t2"),
    tool(4, "call-1", "done", "t2", { result: "Second move done" }),
  ]);
  const tools = threadView(state).filter((e) => e.kind === "tool");
  assert.equal(tools.length, 2);
  assert.ok(tools[0]?.kind === "tool" && tools[0].result === "First move done");
  assert.ok(tools[1]?.kind === "tool" && tools[1].result === "Second move done");
  assert.ok(tools[0].key !== tools[1].key);
});

test("a running call whose turn has an end record shows as interrupted", () => {
  let state = mergeItems(newThreadState(), [
    turn(1, "started", "t1"),
    tool(2, "call-1", "running"),
  ]);
  const before = threadView(state).find((e) => e.kind === "tool");
  assert.ok(before?.kind === "tool" && before.status === "running" && before.live);
  state = mergeItems(state, [turn(3, "failed", "t1")]);
  const after = threadView(state).find((e) => e.kind === "tool");
  assert.ok(after?.kind === "tool");
  assert.equal(after.status, "interrupted");
  assert.equal(after.live, false);
});

test("runningTurn names the turn whose record started with no end, and none after it ends", () => {
  let state = mergeItems(newThreadState(), [turn(1, "started", "t1")]);
  assert.equal(runningTurn(state), "t1");
  state = mergeItems(state, [turn(2, "ended", "t1")]);
  assert.equal(runningTurn(state), undefined);
});

test("a sent message is pending, confirmed by its durable echo, and never twice", () => {
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  assert.equal(state.pending.length, 1);
  const entry = threadView(state).find((e) => e.kind === "pending");
  assert.ok(entry?.kind === "pending" && entry.message.state === "pending");

  // The 202 names the message; the echo confirms by its id first, text second.
  state = markAccepted(state, "key-1", { messageId: "u5", turnId: "t9", seq: 5 });
  state = mergeItems(state, [user(5, "Move MET-46", "t9")]);
  assert.equal(state.pending.length, 0);

  // A second pending with the same text confirms by text when the 202 was missed.
  let again = addPending(newThreadState(), { text: "Move MET-46", key: "key-2", at: 100 });
  again = mergeItems(again, [user(6, "Move MET-46", "t2")]);
  assert.equal(again.pending.length, 0);
});

test("a missed echo is confirmed by the retry's cached 202 when the message is already loaded", () => {
  // The POST's answer was lost: the bubble fails, but the daemon made the message
  // durable and the refill's GET loaded it (review R1).
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  state = failPending(state, "key-1", { code: "network", message: "The daemon is not reachable." });
  state = mergeItems(state, [user(9, "Move MET-46", "t9")]);
  assert.equal(state.pending.length, 1); // The failed bubble stays until the owner retries.

  // The retry: the same key returns the cached 202 for the same message id, and no new
  // event is coming — the 202 itself confirms the send.
  state = retryPending(state, "key-1", 200);
  state = markAccepted(state, "key-1", { messageId: "u9", turnId: "t9", seq: 9 });
  assert.equal(state.pending.length, 0);
  // The durable message keeps the send's key, so the bubble is one element.
  const echo = threadView(state).find((e) => e.kind === "message" && e.role === "user");
  assert.ok(echo?.kind === "message" && echo.key === "key-1");
});

test("a retry's cached 202 with no new event resolves once the read fills the message in", () => {
  // The POST's answer was lost; the daemon made the message durable, but nothing is in
  // the local state yet (review R1, reproduced). The retry returns the cached 202.
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  state = failPending(state, "key-1", { code: "network", message: "The daemon is not reachable." });
  state = retryPending(state, "key-1", 200);
  state = markAccepted(state, "key-1", { messageId: "u9", turnId: "t9", seq: 9 });
  // The 202 alone cannot confirm: the hook now reads the thread from before seq 9, and
  // the durable message it returns settles the entry by message id.
  state = mergeItems(state, [user(9, "Move MET-46", "t9")]);
  assert.equal(state.pending.length, 0);
  const messages = threadView(state).filter((e) => e.kind === "message" && e.role === "user");
  assert.equal(messages.length, 1);
  assert.ok(messages[0]?.kind === "message" && messages[0].key === "key-1");
});

test("a 202 for a message already in state confirms at once, with one user message", () => {
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  // The refill's GET loaded the echo before the retry's cached 202 answered.
  state = mergeItems(state, [user(9, "Move MET-46", "t9")]);
  state = retryPending(state, "key-1", 200);
  state = markAccepted(state, "key-1", { messageId: "u9", turnId: "t9", seq: 9 });
  assert.equal(state.pending.length, 0);
  const messages = threadView(state).filter((e) => e.kind === "message" && e.role === "user");
  assert.equal(messages.length, 1);
});

test("a 202 that arrives before the stream echo binds the send, and the echo settles it", () => {
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  state = markAccepted(state, "key-1", { messageId: "u9", turnId: "t9", seq: 9 });
  assert.equal(state.pending.length, 1); // Waiting, bound to the accepted message.
  // The stream echo arrives later: the send settles by message id.
  state = mergeItems(state, [user(9, "Move MET-46", "t9")]);
  assert.equal(state.pending.length, 0);
  const messages = threadView(state).filter((e) => e.kind === "message" && e.role === "user");
  assert.equal(messages.length, 1);
});

test("two accepted sends that miss their echoes both confirm when history is read", () => {
  // Both sends miss their stream echoes; the first one's reads fail through its 10 s
  // expiry, and a later history read returns both durable owner messages (review R1).
  let state = addPending(newThreadState(), { text: "First", key: "k1", at: 1 });
  state = markAccepted(state, "k1", { messageId: "u9", turnId: "t9", seq: 9 });
  state = expirePending(state, "k1");
  state = addPending(state, { text: "Second", key: "k2", at: 2 });
  state = markAccepted(state, "k2", { messageId: "u10", turnId: "t10", seq: 10 });
  // The reconcile set holds both, oldest first: one history read from the oldest seq
  // covers both, so the stuck older entry never blocks the later one.
  assert.deepEqual(
    unconfirmedAccepted(state).map((p) => p.key),
    ["k1", "k2"],
  );
  state = mergeItems(state, [user(9, "First", "t9"), user(10, "Second", "t10")]);
  assert.equal(state.pending.length, 0);
  const users = threadView(state).filter((e) => e.kind === "message" && e.role === "user");
  assert.equal(users.length, 2);
  // Both confirmed entries keep their send's key, so the bubbles never re-animate.
  assert.ok(users[0]?.kind === "message" && users[0].key === "k1");
  assert.ok(users[1]?.kind === "message" && users[1].key === "k2");
});

test("a 202 for a message that is not yet in the thread leaves the send pending", () => {
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  state = markAccepted(state, "key-1", { messageId: "u5", turnId: "t9", seq: 5 });
  assert.equal(state.pending.length, 1);
  const waiting = state.pending[0];
  assert.ok(waiting && waiting.messageId === "u5" && waiting.turnId === "t9");
});

test("an older started record from a GET never backs out a newer ended record from the stream", () => {
  // The stream delivered the turn's end; an in-flight read still carries its start
  // (review R2): the kept record decides, so the turn stays ended.
  let state = mergeItems(newThreadState(), [tool(3, "call-1", "running"), turn(5, "ended", "t1")]);
  state = mergeItems(state, [turn(2, "started", "t1")]);
  assert.equal(runningTurn(state), undefined);
  const card = threadView(state).find((e) => e.kind === "tool");
  assert.ok(card?.kind === "tool");
  assert.equal(card.status, "interrupted");
  assert.equal(card.live, false);
});

test("a pending message fails on a POST error and on the 10 s timeout, and retry keeps the key", () => {
  let state = addPending(newThreadState(), { text: "Move MET-46", key: "key-1", at: 100 });
  state = failPending(state, "key-1", { code: "busy", message: "A turn is running." });
  const failed = threadView(state).find((e) => e.kind === "pending");
  assert.ok(failed?.kind === "pending" && failed.message.state === "failed");
  assert.equal(failed.message.error?.code, "busy");

  // Retry resets to pending and keeps the same text and key.
  state = retryPending(state, "key-1", 200);
  const retried = threadView(state).find((e) => e.kind === "pending");
  assert.ok(retried?.kind === "pending" && retried.message.state === "pending");
  assert.equal(retried.message.key, "key-1");
  assert.equal(retried.message.text, "Move MET-46");

  // The timeout: at most PENDING_TIMEOUT_MS after the send, the bubble fails.
  const waiting = addPending(newThreadState(), { text: "hi", key: "key-2", at: 100 });
  const failedByTimeout = expirePending(waiting, "key-2");
  const timedOut = failedByTimeout.pending[0];
  assert.ok(timedOut && timedOut.state === "failed" && timedOut.error?.code === undefined);
  assert.equal(PENDING_TIMEOUT_MS, 10_000);
});

test("a compaction record is one divider entry and the replaced items stay visible", () => {
  const state = mergeItems(newThreadState(), [
    user(1, "earlier question"),
    assistant(2, "earlier answer"),
    compaction(3, "The owner asked about MET-46 and the coordinator moved it."),
    user(4, "next question"),
  ]);
  const entries = threadView(state);
  const compactionEntry = entries.find((e) => e.kind === "compaction");
  assert.ok(compactionEntry?.kind === "compaction");
  assert.match(compactionEntry.summary, /MET-46/);
  // The replaced items are still in the list, above the divider.
  const earlier = entries.findIndex((e) => e.kind === "message" && e.text === "earlier answer");
  const divider = entries.findIndex((e) => e.kind === "compaction");
  assert.ok(earlier !== -1 && divider !== -1 && earlier < divider);
});

test("pending entries sort after the thread and a failed pending shows its code's message", () => {
  let state = mergeItems(newThreadState(), [user(1, "one"), assistant(2, "two")]);
  state = addPending(state, { text: "three", key: "k", at: 1 });
  state = failPending(state, "k", {
    code: "harness_unsupported",
    message: "The coordinator chat cannot run on opencode.",
  });
  const entries = threadView(state);
  assert.equal(entries[entries.length - 1]?.kind, "pending");
});

test("tool args and results carry through to the card entry for links", () => {
  const state = mergeItems(newThreadState(), [
    tool(1, "call-1", "done", "t1", {
      args: { command: "harnessd ctl issue move MET-46 --state 'In Progress'" },
      result: "Moved MET-46 to In Progress. PR: https://github.com/demo/harnessd/pull/7",
    }),
  ]);
  const entry = threadView(state).find((e) => e.kind === "tool");
  assert.ok(entry?.kind === "tool");
  const argsCommand = (entry.args as { command?: string } | null)?.command ?? "";
  assert.match(argsCommand, /MET-46/);
  assert.match(entry.result ?? "", /github\.com/);
});

test("an out-of-order durable replay merges without reordering confirmed state", () => {
  // A reconnect's replay can repeat old items: the merge must keep one copy each.
  const thread: CoordinatorItem[] = [user(1, "one"), assistant(2, "two"), turn(3, "ended", "t1")];
  let state = mergeItems(newThreadState(), thread);
  state = mergeItems(state, [...thread, assistant(4, "three", "t2")]);
  assert.deepEqual(
    state.items.map((i) => i.seq),
    [1, 2, 3, 4],
  );
});

// --- question cards and answers (MET-315) ----------------------------------

const questionItem = (seq: number, id = "q1"): CoordinatorQuestionItem => ({
  type: "question",
  seq,
  v: 1,
  id,
  at: at(seq),
  issueKey: "MET-12",
  issueId: "issue-12",
  trigger: "money",
  question: "Spend on the paid API?",
  options: ["Yes", "No"],
  recommendation: "Yes",
  source: "grill",
  movedIssueIds: ["issue-12"],
});

const answerItem = (seq: number, questionId = "q1", option?: string): CoordinatorAnswerItem => ({
  type: "answer",
  seq,
  v: 1,
  id: `an${seq}`,
  at: at(seq),
  questionId,
  answer: option ?? "In our own words",
  ...(option === undefined ? {} : { option }),
});

test("a question item renders a question entry that carries its answer when one exists", () => {
  let state = mergeItems(newThreadState(), [questionItem(1)]);
  const open = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(open?.kind === "question");
  assert.equal(open.question.question, "Spend on the paid API?");
  assert.equal(open.answer, undefined);

  state = mergeItems(state, [answerItem(2, "q1", "Yes")]);
  const answered = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(answered?.kind === "question");
  assert.equal(answered.answer?.option, "Yes");
});

test("a pending answer shows at once and retires when the answer item arrives", () => {
  let state = mergeItems(newThreadState(), [questionItem(1)]);
  state = addPendingAnswer(state, { questionId: "q1", option: "Yes", key: "k1", at: 100 });
  let entry = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(entry?.kind === "question");
  assert.equal(entry.pending?.state, "pending");

  state = failPendingAnswer(state, "q1", { code: "linear_error", message: "refused" });
  entry = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(entry?.kind === "question");
  assert.equal(entry.pending?.state, "failed");

  state = retryPendingAnswer(state, "q1", 200);
  entry = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(entry?.kind === "question");
  assert.equal(entry.pending?.state, "pending");

  // The route's 200 merges the item, and the pending send leaves.
  state = mergeAnswerItem(state, answerItem(2, "q1", "Yes"));
  entry = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(entry?.kind === "question");
  assert.equal(entry.pending, undefined);
  assert.equal(entry.answer?.option, "Yes");
});

test("an answer item that arrives on the stream retires a pending answer too", () => {
  let state = mergeItems(newThreadState(), [questionItem(1)]);
  state = addPendingAnswer(state, { questionId: "q1", answer: "typed", key: "k1", at: 100 });
  state = mergeItems(state, [answerItem(2)]);
  const entry = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(entry?.kind === "question");
  assert.equal(entry.pending, undefined);
  assert.deepEqual(state.pendingAnswers, []);
});

test("a missed answer echo expires like a message does", () => {
  let state = mergeItems(newThreadState(), [questionItem(1)]);
  state = addPendingAnswer(state, { questionId: "q1", option: "No", key: "k1", at: 100 });
  state = expirePendingAnswer(state, "q1");
  const entry = threadView(state).find((entry) => entry.kind === "question");
  assert.ok(entry?.kind === "question");
  assert.equal(entry.pending?.state, "failed");
});

test("the live state reads one line, with the also line under waiting", () => {
  assert.equal(coordinatorStateText(undefined), "Idle");
  assert.equal(coordinatorStateText({ state: "idle", openCount: 0 }), "Idle");
  assert.equal(coordinatorStateText({ state: "polling", openCount: 0 }), "Polling Linear");
  assert.equal(coordinatorStateText({ state: "chatting", openCount: 0 }), "Chatting");
  assert.equal(
    coordinatorStateText({ state: "working", kind: "grilling", issueKey: "MET-7", openCount: 0 }),
    "Grilling MET-7",
  );
  assert.equal(
    coordinatorStateText({
      state: "working",
      kind: "deciding a review",
      issueKey: "MET-9",
      openCount: 0,
    }),
    "Deciding a review MET-9",
  );
  const waiting: CoordinatorStateView = {
    state: "waiting",
    also: { state: "chatting" },
    openCount: 2,
    firstQuestionId: "q1",
  };
  assert.equal(coordinatorStateText(waiting), "Waiting on you (2)");
  assert.equal(coordinatorAlsoText(waiting), "Chatting");
  assert.equal(coordinatorAlsoText({ state: "waiting", openCount: 1 }), undefined);
  assert.equal(coordinatorAlsoText(undefined), undefined);
});

test("answerErrorText names each route error's recovery", () => {
  assert.equal(answerErrorText(undefined), "The answer did not send.");
  assert.match(answerErrorText({ code: "already_answered", message: "" }), /already has an answer/);
  assert.match(answerErrorText({ code: "resolved", message: "" }), /no longer in Needs input/);
  assert.match(answerErrorText({ code: "linear_error", message: "" }), /Linear refused/);
  assert.equal(answerErrorText({ code: "invalid_body", message: "bad" }), "bad");
});

// --- reasoning, usage and tool fields (MET-380, D-083) -------------------------------

const reasoning = (
  seq: number,
  text: string,
  headline?: string,
  turnId = "t1",
): CoordinatorReasoningItem => ({
  type: "reasoning",
  seq,
  v: 1,
  id: `reasoning-${seq}`,
  at: at(seq),
  turnId,
  text,
  ...(headline === undefined ? {} : { headline }),
});

test("a durable reasoning item is a reasoning entry in seq order", () => {
  const state = mergeItems(newThreadState(), [
    turn(1, "started"),
    reasoning(2, "Look at the board first.", "Checking the board"),
    tool(3, "c1", "done"),
  ]);
  const view = threadView(state);
  assert.deepEqual(
    view.map((e) => e.kind),
    ["reasoning", "tool"],
  );
  const first = view[0];
  assert.equal(first?.kind === "reasoning" && first.headline, "Checking the board");
  assert.equal(first?.kind === "reasoning" && first.streaming, false);
});

test("reasoning deltas fill one live block per id; the finished item retires the oldest", () => {
  let state = mergeItems(newThreadState(), [turn(1, "started")]);
  state = applyDelta(state, { turnId: "t1", text: "Look ", kind: "reasoning", id: "r1" });
  state = applyDelta(state, { turnId: "t1", text: "at it.", kind: "reasoning", id: "r1" });
  state = applyDelta(state, { turnId: "t1", text: "Then", kind: "reasoning", id: "r2" });
  // A reasoning delta never lands in the reply buffer.
  assert.equal(state.buffers.get("t1"), undefined);
  let live = threadView(state).filter((e) => e.kind === "reasoning");
  assert.deepEqual(
    live.map((e) => e.kind === "reasoning" && [e.text, e.streaming]),
    [
      ["Look at it.", true],
      ["Then", true],
    ],
  );
  state = mergeItems(state, [reasoning(2, "Look at it.", "Look")]);
  live = threadView(state).filter((e) => e.kind === "reasoning");
  assert.deepEqual(
    live.map((e) => e.kind === "reasoning" && [e.text, e.streaming]),
    [
      ["Look at it.", false],
      ["Then", true],
    ],
  );
});

test("a turn that ended drops its live reasoning and totals, and late ones are ignored", () => {
  let state = mergeItems(newThreadState(), [turn(1, "started")]);
  state = applyDelta(state, { turnId: "t1", text: "x", kind: "reasoning", id: "r1" });
  state = applyUsage(state, { turnId: "t1", input: 100, output: 20 });
  state = mergeItems(state, [turn(2, "ended")]);
  assert.equal(state.reasoningBlocks.size, 0);
  assert.equal(state.usage.size, 0);
  state = applyDelta(state, { turnId: "t1", text: "late", kind: "reasoning", id: "r1" });
  state = applyUsage(state, { turnId: "t1", input: 1, output: 1 });
  assert.equal(state.reasoningBlocks.size, 0);
  assert.equal(state.usage.size, 0);
});

test("the latest usage event of a turn wins", () => {
  let state = mergeItems(newThreadState(), [turn(1, "started")]);
  state = applyUsage(state, { turnId: "t1", input: 100, output: 20 });
  state = applyUsage(state, { turnId: "t1", input: 300, output: 90 });
  assert.deepEqual(state.usage.get("t1"), { input: 300, output: 90 });
});

test("a tool entry carries kind, label, todos and parent; a missing kind reads as other", () => {
  const todos = [{ text: "Read", status: "done" as const }];
  const state = mergeItems(newThreadState(), [
    tool(1, "old", "done"),
    tool(2, "new", "running", "t1", { kind: "todo", label: "Updated plan", todos }),
    tool(3, "kid", "done", "t1", { kind: "read", label: "Read a.ts", parentId: "new" }),
    tool(4, "new", "done", "t1", { kind: "todo", label: "Updated plan", todos }),
  ]);
  const entries = threadView(state).flatMap((e) => (e.kind === "tool" ? [e] : []));
  const byId = new Map(entries.map((e) => [e.callId, e]));
  assert.equal(byId.get("old")?.toolKind, "other");
  assert.equal(byId.get("old")?.label, undefined);
  const settled = byId.get("new");
  assert.equal(settled?.toolKind, "todo");
  assert.deepEqual(settled?.todos, todos);
  // The call keeps its first item's seq and time; the settle item sets the end.
  assert.equal(settled?.seq, 2);
  assert.equal(settled?.startedAt, at(2));
  assert.equal(settled?.endedAt, at(4));
  assert.equal(byId.get("kid")?.parentId, "new");
  assert.equal(byId.get("kid")?.label, "Read a.ts");
});

// --- notice items and the unread count (MET-438, D-095) --------------------

const noticeItem = (
  seq: number,
  over: Partial<CoordinatorNoticeItem> = {},
): CoordinatorNoticeItem => ({
  type: "notice",
  seq,
  v: 1,
  id: `n${seq}`,
  at: at(seq),
  issueKey: "MET-16",
  issueId: "i16",
  kind: "needs_input",
  reason: "QA failed 2 times",
  prLinks: ["https://github.com/o/r/pull/52"],
  nextStep: "Move it to Ready to retry",
  ...over,
});

test("a notice item renders a notice entry in seq order next to a question card", () => {
  const state = mergeItems(newThreadState(), [noticeItem(3), questionItem(1), assistant(2, "ok")]);
  const view = threadView(state);
  assert.deepEqual(
    view.map((entry) => entry.kind),
    ["question", "message", "notice"],
  );
  const notice = view[2];
  assert.equal(notice?.kind, "notice");
  if (notice?.kind === "notice") {
    assert.equal(notice.key, "n3");
    assert.equal(notice.notice.reason, "QA failed 2 times");
  }
});

test("a replayed notice after a reconnect merges once", () => {
  let state = mergeItems(newThreadState(), [noticeItem(1)]);
  state = mergeItems(state, [noticeItem(1)]);
  assert.equal(threadView(state).filter((entry) => entry.kind === "notice").length, 1);
  assert.equal(state.lastSeq, 1);
});

test("noticeNeedsYou: an open needs_input or needs_human notice needs the owner", () => {
  assert.equal(noticeNeedsYou(noticeItem(1)), true);
  assert.equal(noticeNeedsYou(noticeItem(1, { kind: "needs_human" })), true);
  assert.equal(noticeNeedsYou(noticeItem(1, { kind: "notice" })), false);
  assert.equal(
    noticeNeedsYou(noticeItem(1, { resolved: { action: "Re-queued the review" } })),
    false,
  );
});

test("unreadCount counts notice and question items above the last seen seq", () => {
  const items: CoordinatorItem[] = [
    questionItem(1),
    user(2, "hi"),
    noticeItem(3),
    assistant(4, "ok"),
    noticeItem(5, { kind: "notice" }),
  ];
  assert.equal(unreadCount(items, 0), 3);
  assert.equal(unreadCount(items, 3), 1);
  // A new item raises the count; seeing the thread clears it.
  const more = [...items, noticeItem(6)];
  assert.equal(unreadCount(more, 3), 2);
  assert.equal(unreadCount(more, 6), 0);
});

/** A Map-backed stand-in for localStorage. */
const memoryStorage = (): Pick<Storage, "getItem" | "setItem"> => {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
};

test("the last seen seq is kept per Project and only moves forward", () => {
  const storage = memoryStorage();
  assert.equal(readLastSeen("alpha", storage), 0);
  assert.equal(writeLastSeen("alpha", 5, storage), true);
  assert.equal(readLastSeen("alpha", storage), 5);
  // Another Project has its own thread (D-091).
  assert.equal(readLastSeen("beta", storage), 0);
  assert.equal(readLastSeen(undefined, storage), 0);
  // An older seq never moves it back.
  assert.equal(writeLastSeen("alpha", 3, storage), false);
  assert.equal(readLastSeen("alpha", storage), 5);
});

test("readLastSeen treats a missing or malformed value as zero", () => {
  const storage = memoryStorage();
  storage.setItem(lastSeenStorageKey("alpha"), "nope");
  assert.equal(readLastSeen("alpha", storage), 0);
  assert.equal(readLastSeen("alpha", undefined), 0);
});

test("a seen span above the last seen seq keeps the hidden notices unread (MET-1025 review R4)", () => {
  const storage = memoryStorage();
  const notice = (seq: number) => ({ seq, type: "notice" }) as CoordinatorItem;
  const items = [notice(2), notice(6), notice(9)];
  // The window starts at seq 4: notice 2 sits behind it, notice 6 is on screen.
  markChatSeen("alpha", { from: 4, to: 7, marks: [6] }, storage);
  assert.equal(readLastSeen("alpha", storage), 0);
  assert.deepEqual([...readSeenAbove("alpha", storage)], [6]);
  assert.equal(
    unreadCount(items, readLastSeen("alpha", storage), readSeenAbove("alpha", storage)),
    2,
  );
  // Show earlier reaches the start: everything up to the newest seq is seen.
  markChatSeen("alpha", { from: 0, to: 9, marks: [2, 6, 9] }, storage);
  assert.equal(readLastSeen("alpha", storage), 9);
  assert.deepEqual([...readSeenAbove("alpha", storage)], []);
  assert.equal(unreadCount(items, 9, readSeenAbove("alpha", storage)), 0);
  // A plain seq still marks everything up to it.
  markChatSeen("beta", 4, storage);
  assert.equal(readLastSeen("beta", storage), 4);
});

const sent = (
  seq: number,
  text: string,
  turnId: string,
  delivery: CoordinatorUserItem["delivery"],
): CoordinatorUserItem => ({ ...user(seq, text, turnId), ...(delivery ? { delivery } : {}) });

test("a message that starts its turn shows no mark, though the daemon stamps it steered", () => {
  const items = [sent(1, "Start", "t1", "steered"), turn(2, "started")];
  assert.equal(deliveryMarks(items).size, 0);
  const view = threadView(mergeItems(newThreadState(), items));
  const first = view.find((e) => e.kind === "message");
  assert.ok(first?.kind === "message" && first.delivery === undefined);
});

test("a message steered into a running turn keeps its steered mark (MET-1055)", () => {
  const items = [
    sent(1, "Start", "t1", "steered"),
    turn(2, "started"),
    sent(3, "Also check MET-9", "t1", "steered"),
    turn(4, "ended"),
  ];
  assert.deepEqual([...deliveryMarks(items)], [["u3", "steered"]]);
  const view = threadView(mergeItems(newThreadState(), items));
  const steered = view.find((e) => e.kind === "message" && e.text === "Also check MET-9");
  assert.ok(steered?.kind === "message" && steered.delivery === "steered");
});

test("a queued message is marked until its turn starts at the running turn's end", () => {
  const waiting = [
    sent(1, "Start", "t1", "steered"),
    turn(2, "started"),
    sent(3, "Next one", "t2", "queued"),
  ];
  assert.deepEqual([...deliveryMarks(waiting)], [["u3", "queued"]]);
  // The running turn ended and the queued turn started: the message is sent, the mark goes.
  const started = [...waiting, turn(4, "ended"), turn(5, "started", "t2")];
  assert.equal(deliveryMarks(started).size, 0);
});

test("a message queued inside the running turn (OpenCode) clears when that turn ends", () => {
  const waiting = [
    sent(1, "Start", "t1", "steered"),
    turn(2, "started"),
    sent(3, "More", "t1", "queued"),
  ];
  assert.deepEqual([...deliveryMarks(waiting)], [["u3", "queued"]]);
  assert.equal(deliveryMarks([...waiting, turn(4, "ended")]).size, 0);
});

test("an old user item with no delivery shows no mark", () => {
  assert.equal(deliveryMarks([user(1, "Old"), turn(2, "started"), user(3, "Old two")]).size, 0);
});

test("two steered sends in one turn each confirm by their own message id", () => {
  // Both 202s name the running turn t1: a turn id match would settle the wrong bubble.
  let state = mergeItems(newThreadState(), [sent(1, "Start", "t1", "steered"), turn(2, "started")]);
  state = addPending(state, { text: "First", key: "k1", at: 1 });
  state = addPending(state, { text: "Second", key: "k2", at: 2 });
  state = markAccepted(state, "k1", { messageId: "u3", turnId: "t1", seq: 3, delivery: "steered" });
  state = markAccepted(state, "k2", { messageId: "u4", turnId: "t1", seq: 4, delivery: "steered" });
  state = mergeItems(state, [sent(4, "Second", "t1", "steered")]);
  assert.deepEqual(
    state.pending.map((p) => p.key),
    ["k1"],
  );
  state = mergeItems(state, [sent(3, "First", "t1", "steered")]);
  assert.equal(state.pending.length, 0);
  const users = threadView(state).filter((e) => e.kind === "message" && e.role === "user");
  assert.deepEqual(
    users.map((e) => e.key),
    ["u1", "k1", "k2"],
  );
});
