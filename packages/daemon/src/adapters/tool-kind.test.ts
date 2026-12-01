import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyShell, classifyTool, cutLabel, headlineOf } from "./tool-kind.ts";

test("headlineOf takes a leading bold phrase", () => {
  assert.equal(headlineOf("**Reading the config**\n\nI will open it."), "Reading the config");
});

test("headlineOf takes the first sentence otherwise", () => {
  assert.equal(
    headlineOf("I should read the file first. Then edit it."),
    "I should read the file first.",
  );
});

test("headlineOf cuts at 60 characters with an ellipsis", () => {
  const text = `${"word ".repeat(30)}end.`;
  const headline = headlineOf(text);
  assert.ok(headline !== undefined && headline.length <= 60);
  assert.ok(headline.endsWith("…"));
});

test("headlineOf of empty text is undefined", () => {
  assert.equal(headlineOf("   "), undefined);
});

test("cutLabel keeps a label at 80 characters or less", () => {
  const label = cutLabel("Ran ", "x".repeat(200));
  assert.equal(label.length, 80);
  assert.ok(label.endsWith("…"));
  assert.equal(cutLabel("Read ", "a.ts"), "Read a.ts");
});

test("classifyShell sorts one program", () => {
  assert.deepEqual(classifyShell("cat src/a.ts"), { kind: "read", label: "Read a.ts" });
  assert.equal(classifyShell("sed -n 1,20p src/a.ts").kind, "read");
  assert.equal(classifyShell("wc -l a.ts").kind, "read");
  assert.deepEqual(classifyShell(`rg "foo bar" src`), {
    kind: "search",
    label: 'Searched "foo bar"',
  });
  assert.deepEqual(classifyShell("ls packages"), { kind: "search", label: "Listed packages" });
  assert.equal(classifyShell("sed -i s/a/b/ f").kind, "run");
  assert.deepEqual(classifyShell("pnpm test"), { kind: "run", label: "Ran pnpm test" });
});

test("classifyShell unwraps a shell -lc wrapper", () => {
  assert.equal(classifyShell("/bin/zsh -lc 'cat a.ts'").kind, "read");
  assert.equal(classifyShell(`bash -lc "ls"`).kind, "search");
});

test("classifyShell: harnessd ctl is ctl", () => {
  const c = classifyShell("harnessd ctl issue list");
  assert.equal(c.kind, "ctl");
  assert.equal(c.label, "harnessd ctl issue list");
});

test("classifyShell: a compound with a non-read part is run", () => {
  assert.equal(classifyShell("cat a.ts | head -5").kind, "read");
  assert.equal(classifyShell("cat a.ts && rm a.ts").kind, "run");
  assert.equal(classifyShell("rg foo | head").kind, "run");
  assert.equal(classifyShell("cat a; echo hi").kind, "run");
  // An operator inside quotes does not split.
  assert.equal(classifyShell(`cat "a;b.ts"`).kind, "read");
});

test("classifyShell: the run label is the first command line", () => {
  assert.equal(classifyShell("echo a\necho b").label, "Ran echo a");
});

test("classifyTool maps the Claude Code tool names", () => {
  assert.deepEqual(classifyTool("Read", { file_path: "/w/src/a.ts" }, ""), {
    kind: "read",
    label: "Read a.ts",
  });
  assert.deepEqual(classifyTool("Grep", { pattern: "foo" }, ""), {
    kind: "search",
    label: 'Searched "foo"',
  });
  assert.deepEqual(classifyTool("Glob", { pattern: "**/*.ts", path: "/w/src" }, ""), {
    kind: "search",
    label: 'Searched "**/*.ts"',
  });
  assert.equal(classifyTool("Edit", { file_path: "/w/b.ts" }, "").label, "Edited b.ts");
  assert.equal(classifyTool("Write", { file_path: "/w/c.ts" }, "").kind, "edit");
  assert.equal(classifyTool("Bash", { command: "git status" }, "").label, "Ran git status");
  assert.equal(
    classifyTool("WebSearch", { query: "node test" }, "").label,
    'Searched web "node test"',
  );
  assert.equal(
    classifyTool("WebFetch", { url: "https://example.com/a/b" }, "").label,
    "Fetched example.com",
  );
  assert.equal(
    classifyTool("mcp__memory__search_notes", {}, "").label,
    "Called memory.search_notes",
  );
  assert.equal(classifyTool("TodoWrite", { todos: [] }, "").kind, "todo");
  assert.equal(
    classifyTool("Task", { description: "Check tests", prompt: "x" }, "").label,
    'Agent "Check tests"',
  );
  assert.equal(classifyTool("Agent", { description: "d" }, "").kind, "subagent");
});

test("classifyTool maps the OpenCode names", () => {
  assert.equal(classifyTool("read", { filePath: "/w/a.ts" }, "").label, "Read a.ts");
  assert.equal(classifyTool("list", { path: "/w/src" }, "").label, "Listed /w/src");
  assert.equal(classifyTool("bash", { command: "cat a" }, "").kind, "read");
  assert.equal(classifyTool("webfetch", { url: "https://x.dev/y" }, "").label, "Fetched x.dev");
  assert.equal(classifyTool("todowrite", {}, "").kind, "todo");
  assert.equal(
    classifyTool("harnessd-memory_search_notes", {}, "").label,
    "Called harnessd-memory.search_notes",
  );
});

test("classifyTool parses TodoWrite input into todos", () => {
  const c = classifyTool(
    "TodoWrite",
    {
      todos: [
        { content: "a", status: "completed" },
        { content: "b", status: "in_progress" },
        { content: "c", status: "pending" },
        { content: "", status: "pending" },
      ],
    },
    "",
  );
  assert.deepEqual(c.todos, [
    { text: "a", status: "done" },
    { text: "b", status: "in_progress" },
    { text: "c", status: "pending" },
  ]);
});

test("classifyTool: an unknown tool is other, with its name and summary", () => {
  assert.deepEqual(classifyTool("Frobnicate", {}, "do it"), {
    kind: "other",
    label: "Frobnicate do it",
  });
});
