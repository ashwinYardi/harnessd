import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasCommentsHeading,
  parseTaskFile,
  serializeTaskFile,
  type TaskFile,
} from "./markdown-file.ts";

const sample: TaskFile = {
  key: "T-12",
  title: 'Add "quotes": and a colon',
  state: "Needs input",
  order: 2.5,
  priority: 2,
  size: "M",
  area: "ui",
  parent: "T-3",
  blocks: ["T-13", "T-14"],
  labels: ["scope:full", "model:fast"],
  created: "2026-12-01T10:00:00.000Z",
  updated: "2026-12-01T11:00:00.000Z",
  body: "## Why\n\nBecause.\n\n## Done when\n\n- [ ] one\n- [x] two\n\n## Links\n\n- none",
  comments: [
    { at: "2026-12-01T10:30:00.000Z", author: "harnessd", body: "First line.\n\nSecond." },
    { at: "2026-12-01T10:40:00.000Z", author: "owner", body: "Answer" },
  ],
};

test("a task file round-trips, comments included", () => {
  assert.deepEqual(parseTaskFile(serializeTaskFile(sample)), sample);
});

test("a task without optional keys round-trips", () => {
  const bare: TaskFile = {
    key: "T-1",
    title: "Bare",
    state: "Backlog",
    order: 1,
    priority: 0,
    blocks: [],
    labels: [],
    body: "",
    comments: [],
  };
  assert.deepEqual(parseTaskFile(serializeTaskFile(bare)), bare);
});

test("a hand-written file with unquoted values parses", () => {
  const file = parseTaskFile(
    "---\nkey: T-7\ntitle: Plain title\nstate: Ready\norder: 3\npriority: 1\nsize: S\nblocks: []\n---\n\n## Why\n\nx\n",
  );
  assert.equal(file.title, "Plain title");
  assert.equal(file.state, "Ready");
  assert.equal(file.size, "S");
});

test("a bad file throws a one-line reason", () => {
  const bad = (text: string, pattern: RegExp) => assert.throws(() => parseTaskFile(text), pattern);
  bad("no frontmatter", /no frontmatter/);
  bad("---\nkey: X-1\ntitle: a\nstate: Ready\norder: 1\n---\n", /not T-<n>/);
  bad("---\nkey: T-1\ntitle: a\nstate: Nope\norder: 1\n---\n", /not a state/);
  bad("---\nkey: T-1\ntitle: a\nstate: Ready\n---\n", /order must be a number/);
  bad("---\nkey: T-1\ntitle: a\nstate: Ready\norder: 1\npriority: 9\n---\n", /priority/);
  bad("---\nkey: T-1\ntitle: a\nstate: Ready\norder: 1\nsize: XL\n---\n", /size/);
  bad('---\nkey: T-1\ntitle: a\nstate: Ready\norder: 1\nblocks: ["x"]\n---\n', /blocks entry/);
});

test("a description with a Comments heading is detected", () => {
  assert.equal(hasCommentsHeading("a\n## Comments\nb"), true);
  assert.equal(hasCommentsHeading("a\n### Comments\nb"), false);
});
