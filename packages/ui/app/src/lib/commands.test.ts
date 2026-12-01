import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Command,
  expandAllCommand,
  matchCommands,
  needYouCommands,
  nextEnabled,
  OPEN_COORDINATOR_PANEL,
  railCommands,
} from "./commands.ts";

const cmd = (id: string, title: string, keywords: string[] = []): Command => ({
  id,
  title,
  group: "Go to",
  keywords,
});

const ALL = [
  cmd("go-coordinator", "Go to Coordinator"),
  cmd("go-board", "Go to Board"),
  cmd("go-team", "Go to Team"),
  cmd("go-logs", "Go to Logs", ["log"]),
  cmd("pause", "Pause all agents", ["stop", "kill"]),
  cmd("theme-dark", "Use dark theme"),
];

test("matchCommands keeps every command, in order, for an empty query", () => {
  assert.deepEqual(
    matchCommands(ALL, "  ").map((c) => c.id),
    ALL.map((c) => c.id),
  );
});

test("matchCommands finds words anywhere in the title or keywords, any case", () => {
  assert.deepEqual(
    matchCommands(ALL, "TEAM").map((c) => c.id),
    ["go-team"],
  );
  assert.deepEqual(
    matchCommands(ALL, "kill").map((c) => c.id),
    ["pause"],
  );
});

test("matchCommands needs every word of the query to match", () => {
  assert.deepEqual(
    matchCommands(ALL, "go lo").map((c) => c.id),
    ["go-logs"],
  );
  assert.deepEqual(matchCommands(ALL, "dark board"), []);
});

test("matchCommands puts a title that starts with the query first", () => {
  assert.deepEqual(
    matchCommands(ALL, "pa").map((c) => c.id),
    ["pause"],
  );
  assert.deepEqual(
    matchCommands([cmd("a", "Show paused runs"), cmd("b", "Pause all agents")], "pau").map(
      (c) => c.id,
    ),
    ["b", "a"],
  );
});

test("nextEnabled skips disabled commands and wraps", () => {
  const list = [cmd("a", "A"), { ...cmd("b", "B"), disabled: true }, cmd("c", "C")];
  assert.equal(nextEnabled(list, 0, 1), 2);
  assert.equal(nextEnabled(list, 2, 1), 0);
  assert.equal(nextEnabled(list, 0, -1), 2);
  assert.equal(nextEnabled([{ ...cmd("x", "X"), disabled: true }], 0, 1), -1);
});

test("the palette finds the Open coordinator panel command (MET-313)", () => {
  assert.equal(OPEN_COORDINATOR_PANEL.id, "open-coordinator-panel");
  assert.deepEqual(
    matchCommands([OPEN_COORDINATOR_PANEL], "coordinator panel").map((c) => c.id),
    ["open-coordinator-panel"],
  );
  assert.deepEqual(
    matchCommands([OPEN_COORDINATOR_PANEL], "chat").map((c) => c.id),
    ["open-coordinator-panel"],
  );
  assert.deepEqual(matchCommands([OPEN_COORDINATOR_PANEL], "team"), []);
});

test("the Need you actions are palette commands with their keys (MET-326)", () => {
  const ran: string[] = [];
  const row = (
    issueKey: string,
    ids: Array<["answer" | "open-pr" | "open-linear", "A" | "O"]>,
  ) => ({
    issueKey,
    actions: ids.map(([id, key]) => ({
      id,
      label: id === "answer" ? "Answer" : id,
      key,
      run: () => ran.push(`${id} ${issueKey}`),
    })),
  });
  const cmds = needYouCommands([
    row("MET-16", [
      ["answer", "A"],
      ["open-linear", "O"],
    ]),
    row("MET-52", [
      ["open-pr", "A"],
      ["open-linear", "O"],
    ]),
    row("MET-60", [["open-linear", "O"]]),
  ]);
  assert.deepEqual(
    cmds.map((c) => [c.title, c.shortcut]),
    [
      ["Answer MET-16", "A"],
      ["Open MET-16 in Linear", "O"],
      ["Open the PR of MET-52", "Shift A"],
      ["Open MET-52 in Linear", "Shift O"],
      ["Open MET-60 in Linear", undefined],
    ],
  );
  assert.deepEqual(
    matchCommands(cmds, "answer").map((c) => c.title),
    ["Answer MET-16"],
  );
  cmds[0]?.run();
  assert.deepEqual(ran, ["answer MET-16"]);
});

test("the rail toggles are palette commands with their keys (MET-328)", () => {
  const ran: string[] = [];
  const cmds = railCommands(
    () => ran.push("backlog"),
    () => ran.push("done"),
  );
  assert.deepEqual(
    cmds.map((c) => [c.id, c.title, c.group, c.shortcut]),
    [
      ["toggle-backlog", "Toggle Backlog", "Board", "["],
      ["toggle-done", "Toggle Done", "Board", "]"],
    ],
  );
  // The palette finds each by its own words, and each run toggles its own rail.
  assert.deepEqual(
    matchCommands(cmds, "backlog").map((c) => c.id),
    ["toggle-backlog"],
  );
  assert.deepEqual(
    matchCommands(cmds, "done rail").map((c) => c.id),
    ["toggle-done"],
  );
  assert.deepEqual(
    matchCommands(cmds, "toggle").map((c) => c.id),
    ["toggle-backlog", "toggle-done"],
  );
  cmds[0]?.run();
  cmds[1]?.run();
  assert.deepEqual(ran, ["backlog", "done"]);
});

test("expand all is a palette command whose title and key follow the state (MET-380)", () => {
  let runs = 0;
  const closed = expandAllCommand(false, () => runs++);
  const open = expandAllCommand(true, () => runs++);
  assert.equal(closed.title, "Expand all steps");
  assert.equal(open.title, "Fold all steps");
  assert.equal(closed.shortcut, "Ctrl O");
  assert.equal(closed.id, open.id);
  assert.deepEqual(
    matchCommands([closed], "expand steps").map((c) => c.id),
    ["toggle-all-steps"],
  );
  closed.run();
  open.run();
  assert.equal(runs, 2);
});
