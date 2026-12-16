// The activity fold's row types (MET-380): reasoning, a tool row with its folded preview,
// Explored and Called-n groups, the live checklist, a subagent with nested children, a ctl
// card, and the status line with its tokens and stop hint. The fold renders from a built
// group item, so no daemon and no stream are involved.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ToolKind } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GroupItem } from "../lib/chatCards.ts";
import type { ChatEntry } from "../lib/coordinator.ts";
import {
  ExpandAllContext,
  SubagentProgressContext,
  ThinkingFold,
} from "./coordinator-activity.tsx";

type Fold = Extract<GroupItem, { kind: "thinking" }>;
type Tool = Extract<ChatEntry, { kind: "tool" }>;
type Think = Extract<ChatEntry, { kind: "reasoning" }>;

let n = 0;
const START = Date.now() - 12_000;
const iso = (offsetSeconds: number) => new Date(START + offsetSeconds * 1000).toISOString();

const call = (toolKind: ToolKind, tool: string, label: string, extra: Partial<Tool> = {}): Tool => {
  n += 1;
  return {
    kind: "tool",
    key: `t1:c${n}`,
    callId: `c${n}`,
    tool,
    // A run call's command is its label's target, as the adapter's "Ran <command>" says.
    args: { command: label.replace(/^Ran /, "") },
    status: "done",
    turnId: "t1",
    live: false,
    toolKind,
    label,
    seq: n,
    startedAt: iso(n),
    endedAt: iso(n + 2),
    ...extra,
  };
};
const think = (text: string, extra: Partial<Think> = {}): Think => {
  n += 1;
  return {
    kind: "reasoning",
    key: `r${n}`,
    turnId: "t1",
    seq: n,
    text,
    streaming: false,
    ...extra,
  };
};
const fold = (calls: Tool[], reasoning: Think[] = [], extra: Partial<Fold> = {}): Fold => ({
  kind: "thinking",
  key: "thinking-t1",
  calls,
  reasoning,
  timing: { startedAt: START },
  ...extra,
});

let container: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
});

async function show(item: Fold, all = false): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ExpandAllContext.Provider value={{ all, version: 0 }}>
        <ThinkingFold item={item} onOpenIssue={() => undefined} />
      </ExpandAllContext.Provider>,
    );
  });
}
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const qa = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const click = (el: Element | null | undefined) =>
  act(async () => {
    (el as HTMLElement | null | undefined)?.click();
  });

test("the fold is closed by default and the reply stays out of it", async () => {
  await show(
    fold([call("run", "Bash", "Ran pnpm test")], [], {
      timing: { startedAt: START, state: "ended", endedAt: START + 12_000 },
    }),
  );
  const head = q('[data-slot="coordinator-thinking"] button');
  expect(head?.getAttribute("aria-expanded")).toBe("false");
  expect(head?.textContent).toContain("Thought for 12s");
  expect(head?.textContent).toContain("1 action");
});

test("a running turn's status line: spinner, headline, time, tokens and the stop hint", async () => {
  const plan = think("Plan the check.", { headline: "Planning the check" });
  const running = call("run", "Bash", "Ran pnpm test", { live: true, status: "running" });
  await show(fold([running], [plan], { usage: { input: 12_000, output: 400 } }));
  const line = q('[data-slot="coordinator-thinking"] button');
  expect(line?.querySelector('[data-slot="spinner"]')).not.toBeNull();
  // The running tool came last, so its label leads.
  expect(q('[data-slot="activity-headline"]')?.textContent).toBe("Ran the tests");
  expect(q('[data-slot="activity-elapsed"]')?.textContent).toMatch(/^1\ds$/);
  expect(q('[data-slot="activity-tokens"]')?.textContent).toBe("12.4k tok");
  expect(q('[data-slot="activity-stop-hint"]')?.textContent).toBe("Esc to stop");
});

test("the status line reads Thinking before any headline or running call, and has no tokens before usage", async () => {
  await show(fold([], [think("Hmm.", { streaming: true })]));
  expect(q('[data-slot="activity-headline"]')?.textContent).toBe("Thinking");
  expect(q('[data-slot="activity-tokens"]')).toBeNull();
});

test("a reasoning block is dimmed markdown folded to two lines, with a control to open it", async () => {
  await show(fold([], [think("**Bold** start.\n\nSecond paragraph.\n\nThird paragraph.")]), true);
  const block = q('[data-slot="activity-reasoning"]');
  const text = block?.querySelector('[data-slot="activity-reasoning-text"]');
  expect(text?.className).toContain("text-(--fg-3)");
  expect(text?.querySelector("strong")?.textContent).toBe("Bold");
  // Expand-all opened it, so the clamp is gone; one press folds it to two lines.
  expect(text?.className).not.toContain("max-h-[2lh]");
  await click(block?.querySelector("button"));
  expect(block?.querySelector('[data-slot="activity-reasoning-text"]')?.className).toContain(
    "max-h-[2lh]",
  );
});

test("a tool row is one line with a mark, a label and a duration, and its output is folded with a preview", async () => {
  const out = "line 1\nline 2\nline 3\nline 4\nline 5";
  await show(fold([call("run", "Bash", "Ran pnpm test", { result: out })]), false);
  await click(q('[data-slot="coordinator-thinking"] button'));
  const row = q('[data-slot="activity-tool"]');
  const line = row?.querySelector("button");
  expect(line?.textContent).toContain("Ran the tests");
  // The raw command is one hover or one click away, never the row's text.
  expect(line?.querySelector("[title]")?.getAttribute("title")).toBe("pnpm test");
  expect(line?.textContent).toContain("2s");
  expect(line?.querySelector("svg")).not.toBeNull();
  expect(line?.getAttribute("aria-expanded")).toBe("false");
  const preview = row?.querySelector('[data-slot="activity-preview"]');
  expect(preview?.textContent).toContain("line 3");
  expect(preview?.textContent).not.toContain("line 4");
  expect(preview?.textContent).toContain("+2 lines");
  // The full result is not mounted until the row opens (MET-1025); Enter or a click opens it.
  expect(row?.querySelector('[data-slot="card-expand"]')?.textContent).toBe("");
  expect(row?.textContent).not.toContain("line 5");
  await click(line);
  expect(line?.getAttribute("aria-expanded")).toBe("true");
  expect(row?.querySelector("[inert]")).toBeNull();
  expect(row?.textContent).toContain("line 5");
  expect(row?.querySelector('[data-slot="activity-preview"]')).toBeNull();
});

test("a tool row press is a button press: scale 0.97 over --dur-press, not the hover time (QA C2)", async () => {
  await show(fold([call("run", "Bash", "Ran pnpm test", { result: "ok" })]), false);
  await click(q('[data-slot="coordinator-thinking"] button'));
  const line = q('[data-slot="activity-tool"]')?.querySelector("button");
  const cls = line?.className ?? "";
  expect(cls).toContain("active:scale-[0.97]");
  expect(cls).not.toContain("active:scale-[0.99]");
  expect(cls).toContain("scale_var(--dur-press)_var(--ease-out)");
  expect(cls).not.toMatch(/(^|\s)duration-\(--dur-hover\)/);
  expect(cls).toContain("motion-reduce:transition-none");
  expect(cls).toContain("motion-reduce:active:scale-none");
});

/**
 * Builds the real Tailwind CSS for an element's own classes and puts it in the page. happy-dom
 * has no `:active` state, so the sheet reads `:active` as `[data-held]`: a test holds a row by
 * setting that attribute on pointer down. Every other selector and media query stays as built.
 */
async function styleFor(el: HTMLElement): Promise<HTMLStyleElement> {
  const require = createRequire(`${process.cwd()}/package.json`);
  const compiler = await compile('@import "tailwindcss/utilities";', {
    base: process.cwd(),
    loadStylesheet: async (id, base) => {
      const path = require.resolve(
        id === "tailwindcss/utilities" ? "tailwindcss/utilities.css" : id,
      );
      return { path, base, content: readFileSync(path, "utf8") };
    },
  });
  const style = document.createElement("style");
  style.textContent = compiler
    .build(el.className.split(/\s+/))
    .replace(/(?<!\\):active/g, "[data-held]");
  document.head.appendChild(style);
  return style;
}

/** Holds a row as a pointer does: pointer down sets the held state, pointer up clears it. */
function hold(el: HTMLElement): () => void {
  el.addEventListener("pointerdown", () => el.setAttribute("data-held", ""));
  el.addEventListener("pointerup", () => el.removeAttribute("data-held"));
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  return () => el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
}

/** The computed scale, with every way of saying "no scale" read as `none`. */
function scaleOf(el: HTMLElement): string {
  const value = getComputedStyle(el).scale.trim();
  return ["", "none", "1", "100%", "100% 100%"].includes(value) ? "none" : value;
}

/** Stubs the reduced-motion media query in the page's settings for one test. */
function reduceMotion(on: boolean): void {
  const settings = (
    window as unknown as {
      happyDOM: { settings: { device: { prefersReducedMotion: string } } };
    }
  ).happyDOM.settings;
  settings.device.prefersReducedMotion = on ? "reduce" : "no-preference";
}

test.each([
  ["no preference", false, "0.97"],
  ["reduced motion", true, "none"],
])(
  "a held tool row and group row read the motion.md press scale (%s): 0.97, none under reduce (QA C2)",
  async (_name, reduce, expected) => {
    reduceMotion(reduce);
    await show(
      fold([
        call("run", "Bash", "Ran pnpm test", { result: "ok" }),
        call("read", "Read", "Read a.ts"),
        call("search", "Grep", 'Searched "x"'),
      ]),
      true,
    );
    const tool = q('[data-slot="activity-tool"]')?.querySelector("button");
    const group = q('[data-slot="activity-explored"]')?.querySelector("button");
    if (!tool || !group) throw new Error("no tool row or group row");
    expect(tool.textContent).toContain("Ran the tests");
    expect(group.textContent).toContain("Explored");
    // A button row is a button in motion.md's Press row (0.97), not a card (0.985).
    for (const row of [tool, group]) {
      const style = await styleFor(row);
      try {
        expect(scaleOf(row)).toBe("none");
        const release = hold(row);
        expect(scaleOf(row)).toBe(expected);
        release();
        expect(scaleOf(row)).toBe("none");
      } finally {
        style.remove();
      }
    }
    reduceMotion(false);
  },
);

test("an error shows its mark and its word, not colour alone", async () => {
  await show(
    fold([call("run", "Bash", "Ran pnpm lint", { status: "error", result: "boom" })]),
    true,
  );
  const row = q('[data-slot="activity-tool"]');
  expect(row?.getAttribute("data-status")).toBe("error");
  expect(row?.querySelector("button")?.textContent).toContain("Error");
  expect(row?.querySelector("button svg")).not.toBeNull();
});

test("runs of reads and searches fold into one Explored group that counts them and shows it runs", async () => {
  await show(
    fold([
      call("read", "Read", "Read a.ts"),
      call("search", "Grep", 'Searched "x"'),
      call("read", "Read", "Read b.ts", { live: true, status: "running" }),
    ]),
    true,
  );
  const group = q('[data-slot="activity-explored"]');
  expect(qa('[data-slot="activity-explored"]').length).toBe(1);
  const header = group?.querySelector("button");
  expect(header?.textContent).toContain("Explored");
  expect(header?.textContent).toContain("2 reads, 1 search");
  expect(header?.textContent).toContain("Running");
  expect(group?.querySelectorAll('[data-slot="activity-tool"]').length).toBe(3);
});

test("repeated calls of one tool fold into Called <tool> <n> times", async () => {
  await show(
    fold([
      call("mcp", "linear_get", "Called linear.get"),
      call("mcp", "linear_get", "Called linear.get"),
      call("mcp", "linear_get", "Called linear.get"),
    ]),
    true,
  );
  const group = q('[data-slot="activity-called"]');
  expect(group?.querySelector("button")?.textContent).toContain("Called linear_get 3 times");
  expect(group?.querySelectorAll('[data-slot="activity-tool"]').length).toBe(3);
});

test("a plan is one live checklist, with the current item marked and named", async () => {
  const todos = (second: "in_progress" | "pending") => [
    { text: "Read the board", status: "done" as const },
    { text: "Write the fix", status: second },
    { text: "Run the tests", status: "pending" as const },
  ];
  const first = call("todo", "TodoWrite", "Updated plan", { todos: todos("in_progress") });
  await show(fold([first]), true);
  const plan = q('[data-slot="activity-plan"]');
  expect(plan?.textContent).toContain("1 of 3 done");
  const current = plan?.querySelector("[data-current]");
  expect(current?.textContent).toContain("Write the fix");
  expect(current?.textContent).toContain("In progress");
  expect(current?.querySelector("svg")).not.toBeNull();
  expect(plan?.querySelectorAll("[data-current]").length).toBe(1);

  // An update re-renders the same list, in place: the element stays and the item moves on.
  const next = call("todo", "TodoWrite", "Updated plan", {
    todos: [
      { text: "Read the board", status: "done" },
      { text: "Write the fix", status: "done" },
      { text: "Run the tests", status: "pending" },
    ],
  });
  await act(async () => {
    root?.render(
      <ExpandAllContext.Provider value={{ all: true, version: 0 }}>
        <ThinkingFold item={fold([first, next])} onOpenIssue={() => undefined} />
      </ExpandAllContext.Provider>,
    );
  });
  expect(q('[data-slot="activity-plan"]')).toBe(plan);
  expect(qa('[data-slot="activity-plan"]').length).toBe(1);
  expect(plan?.querySelector("[data-current]")?.textContent).toContain("Run the tests");
  expect(plan?.querySelector("[data-current]")?.textContent).toContain("Next");
});

test("a subagent is a row with its own status, its latest child as the action, and its children nested", async () => {
  const agent = call("subagent", "Task", 'Agent "Check the docs"', {
    live: true,
    status: "running",
    startedAt: iso(0),
  });
  await show(
    fold([
      agent,
      call("read", "Read", "Read docs/a.md", { parentId: agent.callId }),
      call("run", "Bash", "Ran rg TODO", { parentId: agent.callId, live: true, status: "running" }),
    ]),
    true,
  );
  const sub = q('[data-slot="activity-subagent"]');
  const own = sub?.querySelector('[data-slot="activity-tool"]');
  expect(own?.getAttribute("data-status")).toBe("running");
  expect(own?.querySelector("button")?.textContent).toContain("Running");
  expect(own?.querySelector("button")?.textContent).toMatch(/\d+s/);
  expect(sub?.querySelector('[data-slot="activity-subagent-action"]')?.textContent).toBe(
    "Searched the code",
  );
  const kids = sub?.querySelector('[data-slot="activity-subagent-children"]');
  expect(kids?.querySelectorAll('[data-slot="activity-tool"]').length).toBe(2);
  // The children are not top-level steps.
  expect(qa('[data-slot="activity-steps"] > div > [data-slot="activity-tool"]').length).toBe(0);
});

test("a long subagent row ticks its elapsed time live and says how long it wrote nothing (MET-1055)", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    const begun = Date.now();
    const at = (msAgo: number) => new Date(begun - msAgo).toISOString();
    // The subagent started 8 min ago; its last child wrote 4 min ago and settled then.
    const agent = call("subagent", "Task", 'Agent "Audit the repo"', {
      live: true,
      status: "running",
      startedAt: at(8 * 60_000),
    });
    delete agent.endedAt; // Still running: no settle time.
    const child = call("read", "Read", "Read src/a.ts", {
      parentId: agent.callId,
      startedAt: at(4 * 60_000 + 5_000),
      endedAt: at(4 * 60_000),
    });
    await show(fold([agent, child], [], { timing: { startedAt: begun - 9 * 60_000 } }), true);
    const own = () =>
      q('[data-slot="activity-subagent"] [data-slot="activity-tool"] > button')?.textContent ?? "";
    const quiet = () => q('[data-slot="activity-subagent-quiet"]')?.textContent?.replace("· ", "");
    expect(own()).toContain("8m 0s");
    expect(quiet()).toBe("No output for 4 min");

    // One second on, the time ticks without a new item.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(own()).toContain("8m 1s");

    // A minute on, the quiet line follows the clock.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(own()).toContain("9m 1s");
    expect(quiet()).toBe("No output for 5 min");
  } finally {
    vi.useRealTimers();
  }
});

test("the daemon's progress event sets the quiet line of a subagent its items call fresh", async () => {
  // The call started 20 s ago by its items, but the daemon's coordinator.progress says the
  // harness has sent nothing for 12 min: the quiet line follows the later known output.
  const agent = call("subagent", "Task", 'Agent "Long audit"', {
    live: true,
    status: "running",
    startedAt: new Date(Date.now() - 13 * 60_000).toISOString(),
  });
  delete agent.endedAt;
  const heard = new Map([[agent.callId, Date.now() - 12 * 60_000]]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ExpandAllContext.Provider value={{ all: true, version: 0 }}>
        <SubagentProgressContext.Provider value={heard}>
          <ThinkingFold item={fold([agent])} onOpenIssue={() => undefined} />
        </SubagentProgressContext.Provider>
      </ExpandAllContext.Provider>,
    );
  });
  // No child yet: the quiet time shares the fixed line with the Working placeholder.
  expect(q('[data-slot="activity-subagent-line"]')?.textContent).toBe(
    "Working· No output for 12 min",
  );
});

test("a subagent that wrote within the last minute, or settled, shows no quiet line", async () => {
  const fresh = call("subagent", "Task", 'Agent "Fresh"', {
    live: true,
    status: "running",
    startedAt: new Date(Date.now() - 20_000).toISOString(),
  });
  delete fresh.endedAt;
  const done = call("subagent", "Task", 'Agent "Done"', {
    startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    endedAt: new Date(Date.now() - 9 * 60_000).toISOString(),
  });
  await show(fold([fresh, done]), true);
  expect(qa('[data-slot="activity-subagent"]').length).toBe(2);
  expect(q('[data-slot="activity-subagent-quiet"]')).toBeNull();
});

test("a background turn reads as started by the harness, running and finished", async () => {
  await show(
    fold([call("run", "Bash", "Ran tests")], [], {
      timing: { startedAt: START, origin: "background" },
    }),
  );
  expect(q('[data-slot="activity-origin"]')?.textContent).toBe("Started by the harness");
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  await show(
    fold([call("run", "Bash", "Ran tests")], [], {
      timing: { startedAt: START, endedAt: START + 5000, state: "ended", origin: "background" },
    }),
  );
  expect(q('[data-slot="activity-origin"]')?.textContent).toBe("Started by the harness");
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  // An owner turn has no origin line.
  await show(fold([call("run", "Bash", "Ran tests")]));
  expect(q('[data-slot="activity-origin"]')).toBeNull();
});

test("a subagent with no child events shows only its own status and time", async () => {
  await show(
    fold([call("subagent", "Task", 'Agent "Solo"', { live: true, status: "running" })]),
    true,
  );
  const sub = q('[data-slot="activity-subagent"]');
  expect(sub?.querySelector('[data-slot="activity-subagent-children"]')).toBeNull();
  expect(sub?.querySelector('[data-slot="activity-subagent-action"]')).toBeNull();
  expect(sub?.textContent).toContain("Running");
  // The fixed second line holds its place with no child yet.
  expect(sub?.querySelector('[data-slot="activity-subagent-line"]')?.textContent).toBe("Working");
});

test("a ctl call keeps its existing card inside the fold, under the new label", async () => {
  await show(
    fold([
      call("ctl", "Bash", "harnessd ctl issue show MET-46", {
        args: { command: "harnessd ctl issue show MET-46" },
        result: "MET-46 sits in Ready.",
      }),
    ]),
    true,
  );
  const row = q('[data-slot="activity-tool"][data-tool-kind="ctl"]');
  expect(row?.querySelector("button")?.textContent).toContain("harnessd ctl issue show MET-46");
  // The card: its command line, status word and result, as before.
  expect(row?.querySelector("code")?.textContent).toBe("harnessd ctl issue show MET-46");
  expect(row?.textContent).toContain("MET-46 sits in Ready.");
});

test("an old call with no kind or label shows as other, with its old summary", async () => {
  const old = call("other", "Bash", "x");
  delete (old as { label?: string }).label;
  old.args = { command: "ls -la docs" };
  await show(fold([old]), true);
  expect(q('[data-slot="activity-tool"]')?.querySelector("button")?.textContent).toContain(
    "ls -la docs",
  );
});

test("new steps enter, and history does not; nothing animates for a step already shown", async () => {
  const a = call("run", "Bash", "Ran one");
  await show(fold([a]), true);
  expect(qa('[data-slot="activity-steps"] > div')[0]?.hasAttribute("data-enter")).toBe(false);
  const b = call("edit", "Edit", "Edited b.ts");
  await act(async () => {
    root?.render(
      <ExpandAllContext.Provider value={{ all: true, version: 0 }}>
        <ThinkingFold item={fold([a, b])} onOpenIssue={() => undefined} />
      </ExpandAllContext.Provider>,
    );
  });
  const rows = qa('[data-slot="activity-steps"] > div');
  expect(rows[0]?.hasAttribute("data-enter")).toBe(false);
  expect(rows[1]?.hasAttribute("data-enter")).toBe(true);
  expect(rows[1]?.className).toContain("motion-reduce:animate-none");
});
