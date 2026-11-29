import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTokenUsage, type AdapterEvent, type Task } from "@harnessd/shared";
import { parseProcessTree, startProcessRun } from "./process.ts";

// pid ppid pgid. 500 is the daemon (group 500). 600 is a run that leads group 600.
// 601 is its child. 700 is a nested run, detached into group 700. 702 slipped into
// the daemon's own group. 900 is unrelated.
const PS = [
  "  1     0   1",
  "500     1 500",
  "600   500 600",
  "601   600 600",
  "700   601 700",
  "702   601 500",
  "900     1 900",
].join("\n");

test("parseProcessTree finds every descendant and each one's group (D-048)", () => {
  const tree = parseProcessTree(PS, 600, 500);
  assert.deepEqual([...tree.pids].sort(), [601, 700, 702]);
  assert.deepEqual([...tree.groups].sort(), [600, 700]);
});

test("parseProcessTree never returns the caller's own process or group", () => {
  const tree = parseProcessTree(PS, 600, 500);
  assert.ok(!tree.groups.includes(500), "the daemon's group is never signalled");
  assert.ok(!tree.pids.includes(500));
  const self = parseProcessTree(PS, 500, 500);
  assert.ok(!self.groups.includes(500));
  assert.ok(!self.pids.includes(500));
});

test("parseProcessTree skips malformed lines and never returns group 1 or 0", () => {
  const tree = parseProcessTree(`${PS}\nnot a row\n  42`, 1, 500);
  assert.ok(!tree.groups.includes(1));
  assert.ok(!tree.groups.includes(0));
});

function parsedRun(usageUnknown: true | undefined) {
  const task: Task = { id: "MET-187", title: "usage unknown", prompt: "p", budgetMs: 10_000 };
  return startProcessRun({
    task,
    worktree: process.cwd(),
    bin: process.execPath,
    argv: ["-e", "process.exit(0)"],
    parser: () => ({
      line: () => {},
      outcome: () => ({
        ok: true,
        tokens: emptyTokenUsage(),
        ...(usageUnknown === undefined ? {} : { usageUnknown }),
      }),
    }),
  });
}

test("startProcessRun copies usageUnknown to the run result like the tokens", async () => {
  assert.equal((await parsedRun(true).result).usageUnknown, true);
  assert.equal((await parsedRun(undefined).result).usageUnknown, undefined);
});

const openCall = {
  type: "tool",
  id: "open",
  name: "Edit",
  summary: "src/app.ts",
  input: { path: "src/app.ts" },
  status: "running",
} as const;

for (const path of ["crash", "cancel", "timeout"] as const) {
  test(`startProcessRun interrupts only open tool calls before end on ${path}`, async () => {
    const doneCall = { ...openCall, id: "done", status: "done", result: "saved" } as const;
    const errorCall = { ...openCall, id: "error", status: "error", result: "failed" } as const;
    const run = startProcessRun({
      task: {
        id: "MET-277",
        title: "tool calls",
        prompt: "p",
        budgetMs: path === "timeout" ? 1_000 : 10_000,
      },
      worktree: process.cwd(),
      bin: process.execPath,
      argv: [
        "-e",
        path === "crash"
          ? "console.log('tools'); process.exitCode = 1"
          : "console.log('tools'); setInterval(() => {}, 1000)",
      ],
      parser: (emit) => ({
        line: () => {
          emit({ ...openCall, id: doneCall.id });
          emit({ ...openCall, id: errorCall.id });
          emit(doneCall);
          emit(errorCall);
          emit(openCall);
        },
        outcome: () => ({ ok: false, tokens: emptyTokenUsage() }),
      }),
    });

    const events: AdapterEvent[] = [];
    for await (const event of run.events) {
      events.push(event);
      if (path === "cancel" && event === openCall) await run.cancel();
    }
    assert.equal(
      (await run.result).status,
      { crash: "error", cancel: "cancelled", timeout: "timeout" }[path],
    );
    assert.deepEqual(
      events.filter((event) => event.type === "tool"),
      [
        { ...openCall, id: doneCall.id },
        { ...openCall, id: errorCall.id },
        doneCall,
        errorCall,
        openCall,
        { ...openCall, status: "interrupted" },
      ],
    );
    assert.equal(events.at(-2)?.type, "tool");
    assert.equal(events.at(-1)?.type, "end");
  });
}
