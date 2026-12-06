import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardIssue } from "@harnessd/shared";
import { createTickRead, type TickIssue, tickIssueOf } from "./tick-read.ts";

function board(id: string, key: string, updatedAt = "2026-12-06T10:00:00.000Z"): BoardIssue {
  return {
    id,
    key,
    title: key,
    state: "Ready",
    priority: 3,
    labels: [],
    url: `https://linear.test/${key}`,
    blockedBy: [],
    updatedAt,
  };
}

function row(
  id: string,
  key: string,
  options: {
    state?: string;
    description?: string;
    parentId?: string;
    blockedBy?: string[];
    sortOrder?: number;
    updatedAt?: string;
    createdAt?: string;
  } = {},
): TickIssue {
  const updatedAt = options.updatedAt ?? "2026-12-06T10:00:00.000Z";
  return {
    issue: {
      id,
      key,
      title: key,
      description: options.description ?? "",
      priority: 3,
      state: options.state ?? "Ready",
      labels: [],
      size: undefined,
      doneWhen: [],
      url: `https://linear.test/${key}`,
      blockedBy: options.blockedBy ?? [],
      blockers: [],
      ...(options.parentId === undefined ? {} : { parentId: options.parentId }),
      ...(options.sortOrder === undefined ? {} : { sortOrder: options.sortOrder }),
    },
    board: { ...board(id, key, updatedAt), state: options.state ?? "Ready" },
    createdAt: options.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt,
    ...(options.parentId === undefined ? {} : { parentId: options.parentId }),
  };
}

test("the tick read serves every read from its one query", () => {
  const read = createTickRead([
    row("p", "MET-1", { state: "In Progress" }),
    row("c1", "MET-2", { parentId: "p", blockedBy: ["MET-9"] }),
    row("c2", "MET-3", { parentId: "p", createdAt: "2026-12-02T00:00:00.000Z" }),
    row("r", "MET-4", { description: "needs api work" }),
    row("n", "MET-5", { state: "Needs input", description: "needs api work, answer" }),
  ]);

  assert.equal(read.get("MET-1")?.id, "p");
  assert.equal(read.get("c1")?.key, "MET-2");
  assert.deepEqual(
    read.children("p").map((issue) => issue.key),
    ["MET-2", "MET-3"],
  );
  assert.deepEqual(
    read.ready().map((issue) => issue.key),
    ["MET-4", "MET-3"],
  );
  assert.deepEqual(
    read.readyContaining("api work").map((issue) => issue.key),
    ["MET-4"],
  );
  assert.deepEqual(
    read.readyContaining("api work", "answer").map((issue) => issue.key),
    ["MET-4", "MET-5"],
  );
  assert.equal(read.has("missing"), false);
  assert.equal(read.get("missing"), undefined);
});

test("readyContaining keeps a blocked Ready issue, as the Linear query does (MET-433)", () => {
  // A QA sub-issue is blocked by its parts until they merge, and must still reach the
  // dispatch: the dispatch checks a builder part's blockers itself.
  const read = createTickRead([
    row("q", "MET-6", { description: "harnessd part: qa", blockedBy: ["MET-7"] }),
    row("b", "MET-8", { description: "harnessd part: backend" }),
  ]);

  assert.deepEqual(
    read
      .readyContaining("harnessd part:")
      .map((issue) => issue.key)
      .sort(),
    ["MET-6", "MET-8"],
  );
  assert.deepEqual(
    read.ready().map((issue) => issue.key),
    ["MET-8"],
  );
});

test("a write updates the read, and an older updatedAt never replaces a newer copy", () => {
  const read = createTickRead([row("p", "MET-1", { updatedAt: "2026-12-06T10:00:00.000Z" })]);
  read.applyWrite({
    ...board("p", "MET-1", "2026-12-06T10:05:00.000Z"),
    title: "New title",
    state: "In Review",
  });
  assert.equal(read.get("p")?.title, "New title");
  assert.equal(read.get("p")?.state, "In Review");

  read.applyWrite({
    ...board("p", "MET-1", "2026-12-06T09:00:00.000Z"),
    title: "Stale title",
  });
  assert.equal(read.get("p")?.title, "New title");
});

test("a move and a description write change the read; a created child joins it", () => {
  const read = createTickRead([row("p", "MET-1")]);
  read.applyState("MET-1", "In Progress");
  assert.equal(read.get("p")?.state, "In Progress");
  read.applyDescription("MET-1", "**Done when**\n- [ ] Works");
  assert.match(read.get("MET-1")?.description ?? "", /Works/);

  read.add({
    ...row("c", "MET-2", { parentId: "p" }).issue,
    parentId: "p",
    parentKey: "MET-1",
    blockers: [],
  });
  assert.deepEqual(
    read.children("p").map((issue) => issue.key),
    ["MET-2"],
  );
});

test("tickIssueOf reads updatedAt, parentId and the parsed issue", () => {
  const raw = {
    id: "id-1",
    identifier: "MET-1",
    title: "Work",
    description: "**Size**: S",
    priority: 2,
    url: "https://linear.test/MET-1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-06T09:00:00.000Z",
    state: { name: "Ready" },
    team: { id: "team-1", key: "MET" },
    labels: { nodes: [] },
    parent: { id: "p", identifier: "MET-0" },
    inverseRelations: { nodes: [] },
  };
  const tick = tickIssueOf(raw, board("id-1", "MET-1", raw.updatedAt));
  assert.equal(tick.updatedAt, raw.updatedAt);
  assert.equal(tick.createdAt, raw.createdAt);
  assert.equal(tick.parentId, "p");
  assert.equal(tick.issue.size, "S");
  assert.equal(tick.issue.parentKey, "MET-0");
});
