// The named-thread helpers' tests (MET-1029): list order, name rules, the hash param, the
// event filter, the thread id on reads and writes, and the busy line. Pure, no DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoordinatorThread } from "@harnessd/shared";
import { matchCommands, threadCommands } from "./commands.ts";
import {
  busyThreadId,
  busyThreadText,
  groupThreads,
  hashThread,
  inThread,
  isArchived,
  threadNameError,
  threadOrder,
  threadWriteErrorText,
  withHashThread,
  withThreadBody,
  withThreadQuery,
} from "./coordinator.ts";

const t = (
  id: string,
  lastActivityAt: string,
  over: Partial<CoordinatorThread> = {},
): CoordinatorThread => ({
  id,
  name: id,
  createdAt: "2026-12-01T00:00:00Z",
  lastActivityAt,
  archivedAt: null,
  ...over,
});

test("Main is pinned, topic threads sort by last activity, archived ones apart", () => {
  const groups = groupThreads(
    [
      // The route keeps Main first; the grouping never depends on that order.
      t("a", "2026-12-02T00:00:00Z"),
      t("main", "2026-12-01T00:00:00Z", { name: "Main" }),
      t("b", "2026-12-05T00:00:00Z"),
      t("old", "2026-12-09T00:00:00Z", { archivedAt: "2026-12-09T01:00:00Z" }),
      t("older", "2026-12-03T00:00:00Z", { archivedAt: "2026-12-04T00:00:00Z" }),
    ],
    "main",
  );
  assert.equal(groups.main?.id, "main");
  assert.deepEqual(
    groups.active.map((x) => x.id),
    ["b", "a"],
  );
  assert.deepEqual(
    groups.archived.map((x) => x.id),
    ["old", "older"],
  );
  assert.deepEqual(
    threadOrder(groups).map((x) => x.id),
    ["main", "b", "a", "old", "older"],
  );
  assert.equal(isArchived(groups.archived[0]), true);
  assert.equal(isArchived(groups.main), false);
  // Without Main's id from the list, nothing is taken for Main (a create's answer first).
  const unknown = groupThreads([t("new", "2026-12-06T00:00:00Z")], undefined);
  assert.equal(unknown.main, undefined);
  assert.deepEqual(
    unknown.active.map((x) => x.id),
    ["new"],
  );
});

test("a thread name is 1 to 80 characters after trimming", () => {
  assert.match(threadNameError("") ?? "", /at least one/);
  assert.match(threadNameError("   ") ?? "", /at least one/);
  assert.equal(threadNameError(" a "), undefined);
  assert.equal(threadNameError(`  ${"x".repeat(80)}  `), undefined);
  assert.match(threadNameError("x".repeat(81)) ?? "", /at most 80/);
});

test("the hash carries the thread and Main carries none", () => {
  assert.equal(hashThread("#/coordinator"), undefined);
  assert.equal(hashThread("#/coordinator?thread=t-1"), "t-1");
  assert.equal(hashThread("#/p/web/coordinator?thread=a%20b"), "a b");
  assert.equal(withHashThread("#/coordinator", "t-1"), "#/coordinator?thread=t-1");
  assert.equal(withHashThread("#/coordinator?thread=t-1", undefined), "#/coordinator");
  assert.equal(
    withHashThread("#/p/web/coordinator?x=1&thread=t-1", "t-2"),
    "#/p/web/coordinator?x=1&thread=t-2",
  );
});

test("events filter by thread id; a missing id and Main's id are Main", () => {
  assert.equal(inThread({}, undefined, "m"), true);
  assert.equal(inThread({ threadId: "m" }, undefined, "m"), true);
  assert.equal(inThread({ threadId: "a" }, undefined, "m"), false);
  assert.equal(inThread({ threadId: "a" }, "a", "m"), true);
  assert.equal(inThread({}, "a", "m"), false);
  assert.equal(inThread({ threadId: "b" }, "a", undefined), false);
});

test("reads and writes name the thread, and Main's stay as old clients sent them", () => {
  assert.equal(
    withThreadQuery("/api/coordinator/messages", undefined),
    "/api/coordinator/messages",
  );
  assert.equal(
    withThreadQuery("/api/coordinator/messages?after=4", "t 1"),
    "/api/coordinator/messages?after=4&threadId=t%201",
  );
  assert.equal(withThreadQuery("/api/coordinator/state", "a"), "/api/coordinator/state?threadId=a");
  assert.deepEqual(withThreadBody({ turnId: "x" }, undefined), { turnId: "x" });
  assert.deepEqual(withThreadBody({ turnId: "x" }, "a"), { turnId: "x", threadId: "a" });
});

test("a busy answer names the thread whose turn runs", () => {
  assert.equal(busyThreadId({ threadId: "a" }), "a");
  assert.equal(busyThreadId({}), undefined);
  assert.equal(busyThreadId(undefined), undefined);
  assert.match(busyThreadText("Release notes", false), /running in Release notes/);
  assert.match(busyThreadText("Release notes", true), /already running in Release notes/);
  assert.match(busyThreadText(undefined, true), /in this thread/);
  assert.match(busyThreadText(undefined, false), /another thread/);
  assert.match(threadWriteErrorText("main_thread", "x"), /Main cannot/);
  assert.match(threadWriteErrorText("busy", "x", "Release notes"), /running in Release notes/);
  assert.match(threadWriteErrorText("busy", "x"), /turn is running/);
  assert.match(threadWriteErrorText("thread_not_found", "x"), /gone/);
  assert.equal(threadWriteErrorText("other", "As sent."), "As sent.");
});

test("thread commands carry their keys, and Main's rename and archive are off", () => {
  const calls: string[] = [];
  const run = {
    create: () => calls.push("create"),
    focusList: () => calls.push("focus"),
    rename: () => calls.push("rename"),
    toggleArchive: () => calls.push("archive"),
    switchTo: (id: string | undefined) => calls.push(`switch ${id ?? "main"}`),
  };
  const threads = [
    { id: undefined, name: "Main", selected: true },
    { id: "a", name: "Release notes", selected: false },
  ];
  const onMain = threadCommands(
    { selectedName: "Main", isMain: true, archived: false, threads },
    run,
  );
  assert.deepEqual(
    onMain.map((c) => [c.title, c.shortcut ?? "", c.disabled === true]),
    [
      ["New thread", "Shift N", false],
      ["Switch thread", "Shift S", false],
      ["Rename thread", "Shift R", true],
      ["Archive thread", "Shift A", true],
      ["Switch to thread Main", "", true],
      ["Switch to thread Release notes", "", false],
    ],
  );
  for (const c of onMain) c.run();
  assert.deepEqual(calls, ["create", "focus", "rename", "archive", "switch main", "switch a"]);
  const archived = threadCommands(
    { selectedName: "Old", isMain: false, archived: true, threads },
    run,
  );
  assert.equal(archived.find((c) => c.id === "thread-archive")?.title, "Unarchive thread Old");
  assert.equal(archived.find((c) => c.id === "thread-rename")?.disabled, false);
  assert.deepEqual(
    matchCommands(archived, "unarchive").map((c) => c.id),
    ["thread-archive"],
  );
});
