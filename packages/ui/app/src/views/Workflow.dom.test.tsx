// The Workflow view (MET-1081, D-101, D-103): the current version's stages, the version
// history and a keyboard undo. The daemon is stubbed like Team.dom.test.tsx: fixed JSON for
// the reads, and a queue of answers for POST workflow/undo.

import { DEFAULT_WORKFLOW, type WorkflowStage } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.tsx";

const stagesWith = (edit: (s: WorkflowStage) => WorkflowStage | undefined): WorkflowStage[] =>
  DEFAULT_WORKFLOW.flatMap((s) => {
    const next = edit({ ...s });
    return next === undefined ? [] : [next];
  });

// v2 turns review on for every part; v3 (owner confirmed) removes QA and gives build a
// custom role with three rounds.
const V1 = { version: 1, at: new Date(0).toISOString(), by: "harnessd", basedOn: 0 };
const V2 = {
  version: 2,
  at: "2026-12-14T09:30:00.000Z",
  by: "coordinator",
  basedOn: 1,
  stages: stagesWith((s) => (s.id === "review" ? { ...s, when: "always" } : s)),
};
const V3 = {
  version: 3,
  at: "2026-12-15T10:00:00.000Z",
  by: "owner",
  basedOn: 2,
  ownerConfirmed: true,
  stages: stagesWith((s) =>
    s.id === "qa"
      ? undefined
      : s.id === "review"
        ? { ...s, when: "always" }
        : s.id === "build"
          ? { ...s, role: "docs", maxRounds: 3 }
          : s,
  ),
};

const history = (versions: Array<{ version: number; stages?: WorkflowStage[] }>) => ({
  current: versions.at(-1)?.version ?? 1,
  versions: versions.map((v, i) => ({
    stages: DEFAULT_WORKFLOW,
    ...v,
    changedStages:
      i === 0 ? [] : v.version === 2 ? ["review"] : v.version === 3 ? ["build", "qa"] : [],
  })),
});

let WORKFLOW: unknown;
let HISTORY: unknown;

const READS: Record<string, () => unknown> = {
  "/api/agents": () => ({ agents: [], lastPollAt: null, maxConcurrent: 1 }),
  "/api/coordinator/state": () => ({ state: "idle", openCount: 0 }),
  "/api/board": () => ({ fetchedAt: null, issues: [] }),
  "/api/loop": () => ({ state: "running", blocking: [], repo: "harnessd" }),
  "/api/pause": () => ({ paused: false }),
  "/api/status": () => ({ checks: [] }),
  "/api/logs": () => ({ lines: [] }),
  // The Team view's own reads, for the test that starts on Team.
  "/api/harnesses": () => ({ harnesses: [] }),
  "/api/team": () => ({ agents: [] }),
  "/api/workflow": () => WORKFLOW,
  "/api/workflow/history": () => HISTORY,
};

interface Answer {
  status: number;
  body: unknown;
}
const undos: unknown[] = [];
let answers: Answer[] = [];
let failReads = 0;
let workflowReads = 0;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/api/events")) {
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  if (init?.method === "POST" && path === "/api/workflow/undo") {
    undos.push(JSON.parse(String(init.body)));
    const answer = answers.shift() ?? { status: 500, body: { message: "no answer queued" } };
    return json(answer.status, answer.body);
  }
  if (path === "/api/workflow") {
    workflowReads++;
    if (failReads > 0) {
      failReads--;
      return json(503, { error: "unavailable", message: "the store could not be read" });
    }
  }
  return json(200, READS[path]?.() ?? {});
};

class EventSourceStub {
  readyState = 0;
  close(): void {}
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  WORKFLOW = { ...V3 };
  HISTORY = history([V1, V2, V3]);
  undos.length = 0;
  answers = [];
  failReads = 0;
  workflowReads = 0;
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", fetchStub);
  location.hash = "#/workflow";
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  location.hash = "";
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await settle();
  await settle();
}

async function key(k: string, target: EventTarget = document.body): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

const view = () => document.querySelector<HTMLElement>('section[aria-label="Workflow"]');
const rows = () => [...(view()?.querySelectorAll<HTMLElement>("[data-stage-row]") ?? [])];
const entries = () => [...(view()?.querySelectorAll<HTMLElement>("[data-history-entry]") ?? [])];
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const undoButton = () =>
  view()?.querySelector<HTMLButtonElement>('[data-slot="workflow-undo"]') ?? null;
const byText = (scope: ParentNode | null | undefined, text: string) =>
  [...(scope?.querySelectorAll<HTMLElement>("button") ?? [])].find(
    (b) => b.textContent?.trim() === text,
  );

async function paletteOption(title: string): Promise<HTMLElement | undefined> {
  await act(async () => {
    dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return [
    ...document.querySelectorAll<HTMLElement>('[aria-label="Commands"] [role="option"]'),
  ].find((el) => el.textContent?.includes(title));
}

test("the header names the version, its time, its author and the owner confirm", async () => {
  await render();
  const head = view()?.querySelector('[data-slot="workflow-head"]');
  expect(head?.textContent).toContain("Version 3");
  expect(head?.textContent).toContain("by owner");
  expect(head?.textContent).toContain("Owner confirmed");
  expect(head?.querySelector("time")?.getAttribute("datetime")).toBe(V3.at);
});

test("the stage list shows every stage in order, with its facts, and a removed QA keeps its slot", async () => {
  await render();
  expect(rows().map((r) => r.getAttribute("data-stage-row"))).toEqual([
    "grill",
    "plan",
    "build",
    "review",
    "qa",
    "babysit",
    "merge_gate",
  ]);
  const build = rows()[2];
  expect(build?.textContent).toContain("Build");
  expect(build?.textContent).toContain("builder");
  expect(build?.textContent).toContain("docs");
  expect(build?.textContent).toContain("Always");
  expect(build?.textContent).toContain("shipped");
  expect(build?.textContent).toContain("3 rounds");
  expect(build?.textContent).toContain("Needs input");
  // A stage with no role shows the preset role of its kind; review reads its scope.
  const review = rows()[3];
  expect(review?.textContent).toContain("reviewer");
  expect(review?.textContent).toContain("approve");
  expect(review?.textContent).toContain("Back to the coordinator");
  expect(rows()[0]?.textContent).not.toContain("rounds");
  const qa = rows()[4];
  expect(qa?.hasAttribute("data-removed")).toBe(true);
  expect(qa?.textContent).toContain("QA");
  expect(qa?.textContent).toContain("Not in this version");
  expect(view()?.textContent).toContain("Parents in progress keep the version they started on.");
});

test("the history lists every version newest first, marks the current one and names the undo", async () => {
  const V4 = {
    version: 4,
    at: "2026-12-16T08:00:00.000Z",
    by: "owner",
    basedOn: 1,
    stages: V2.stages,
  };
  WORKFLOW = V4;
  HISTORY = history([V1, V2, V3, V4]);
  await render();
  expect(entries().map((e) => e.getAttribute("data-history-entry"))).toEqual(["4", "3", "2", "1"]);
  expect(entries()[0]?.hasAttribute("data-current")).toBe(true);
  expect(entries()[1]?.hasAttribute("data-current")).toBe(false);
  // v4 restored v2: its basedOn skips back past v3 (D-103).
  expect(entries()[0]?.textContent).toContain("Undo: restores version 2");
  expect(entries()[1]?.textContent).toContain("Changed Build, QA");
  expect(entries()[1]?.textContent).toContain("based on 2");
  expect(entries()[1]?.textContent).toContain("by owner");
  expect(entries()[3]?.textContent).toContain("Built-in default");
});

test("picking a history entry with a click or the keyboard expands its stages, read-only", async () => {
  await render();
  const opener = entries()[1]?.querySelector<HTMLButtonElement>("button[aria-expanded]");
  expect(opener?.getAttribute("aria-expanded")).toBe("false");
  await click(opener);
  expect(opener?.getAttribute("aria-expanded")).toBe("true");
  const open = entries()[1]?.querySelector('[data-slot="card-expand"][data-state="open"]');
  expect(open?.querySelectorAll("[data-stage-row]").length).toBe(7);
  expect(open?.querySelector("button, input, select")).toBeNull();
  // The keyboard picks too: Enter on the focused opener is a native button click, so this
  // checks the arrow keys move between entries.
  opener?.focus();
  await key("ArrowDown", opener ?? document.body);
  expect(document.activeElement).toBe(
    entries()[2]?.querySelector<HTMLButtonElement>("button[aria-expanded]"),
  );
});

test("'u' opens the undo dialog, which names the version it makes and the stages; Enter undoes", async () => {
  answers = [
    {
      status: 200,
      body: { ...V2, version: 4, basedOn: 1, changedStages: ["build", "qa"], changed: [] },
    },
  ];
  await render();
  await key("u");
  const box = dialog();
  expect(box?.textContent).toContain("version 4");
  expect(box?.textContent).toContain("Build");
  expect(box?.textContent).toContain("QA");
  WORKFLOW = { ...V2, version: 4, basedOn: 1 };
  HISTORY = history([V1, V2, V3, { ...V2, version: 4, basedOn: 1 }]);
  await key("Enter", box ?? document.body);
  expect(undos).toEqual([{ revision: 3 }]);
  expect(dialog()).toBeNull();
  expect(view()?.querySelector('[data-slot="workflow-head"]')?.textContent).toContain("Version 4");
});

test("Escape cancels the undo dialog and saves nothing", async () => {
  await render();
  await key("u");
  expect(dialog()).not.toBeNull();
  await key("Escape", dialog() ?? document.body);
  expect(dialog()).toBeNull();
  expect(undos).toEqual([]);
});

test("the Undo button and the palette command open the same dialog", async () => {
  await render();
  expect(undoButton()?.className).toMatch(/min-h-11/);
  await click(undoButton());
  expect(dialog()).not.toBeNull();
  await key("Escape", dialog() ?? document.body);
  await settle();
  const option = await paletteOption("Undo workflow change");
  expect(option?.getAttribute("aria-disabled")).toBeNull();
  await click(option);
  await settle();
  expect(dialog()?.textContent).toContain("version 4");
});

test("at version 1 the button and the command are off with 'Nothing to undo', and 'u' does nothing", async () => {
  WORKFLOW = { ...V1, stages: DEFAULT_WORKFLOW };
  HISTORY = history([V1]);
  await render();
  expect(entries().length).toBe(1);
  expect(view()?.querySelector('[data-slot="workflow-head"]')?.textContent).toContain(
    "Built-in default",
  );
  expect(undoButton()?.getAttribute("aria-disabled")).toBe("true");
  expect(view()?.textContent).toContain("Nothing to undo");
  await key("u");
  expect(dialog()).toBeNull();
  const option = await paletteOption("Undo workflow change");
  expect(option?.getAttribute("aria-disabled")).toBe("true");
});

test("a 409 nothing_to_undo shows 'Nothing to undo'", async () => {
  answers = [{ status: 409, body: { error: "nothing_to_undo", message: "no earlier version" } }];
  await render();
  await key("u");
  await click(byText(dialog(), "Undo"));
  expect(view()?.textContent).toContain("Nothing to undo");
  expect(undos.length).toBe(1);
});

test("a weakens_gate answer lists the stages and only 'Confirm as owner' sends ownerConfirmed", async () => {
  answers = [
    {
      status: 409,
      body: {
        error: "weakens_gate",
        message: "This undo weakens the workflow (review).",
        stages: ["review"],
      },
    },
    {
      status: 200,
      body: { ...V2, version: 4, basedOn: 1, changedStages: ["review"], changed: [] },
    },
  ];
  await render();
  await key("u");
  await key("Enter", dialog() ?? document.body);
  expect(undos).toEqual([{ revision: 3 }]);
  const box = dialog();
  expect(box?.querySelector('[data-slot="workflow-weakened"]')?.textContent).toContain("Review");
  const confirm = byText(box, "Confirm as owner");
  expect(confirm).toBeTruthy();
  await click(confirm);
  expect(undos).toEqual([{ revision: 3 }, { revision: 3, ownerConfirmed: true }]);
  expect(dialog()).toBeNull();
});

test("closing after a weakens_gate answer saves nothing more", async () => {
  answers = [
    { status: 409, body: { error: "weakens_gate", message: "weakens", stages: ["merge_gate"] } },
  ];
  await render();
  await key("u");
  await key("Enter", dialog() ?? document.body);
  await key("Escape", dialog() ?? document.body);
  expect(dialog()).toBeNull();
  expect(undos).toEqual([{ revision: 3 }]);
});

test("a stale_workflow answer reads again and says which version shows", async () => {
  answers = [{ status: 409, body: { error: "stale_workflow", message: "stale", current: 5 } }];
  await render();
  await key("u");
  WORKFLOW = { ...V3, version: 5, basedOn: 3 };
  HISTORY = history([V1, V2, V3, { ...V3, version: 4 }, { ...V3, version: 5, basedOn: 3 }]);
  await key("Enter", dialog() ?? document.body);
  await settle();
  expect(view()?.textContent).toContain("The workflow changed; showing version 5");
  expect(view()?.querySelector('[data-slot="workflow-head"]')?.textContent).toContain("Version 5");
  expect(undos.length).toBe(1);
});

/** Another surface saves version 5, and the window gains focus, so the view reads it. */
async function editAndRefocus(): Promise<void> {
  WORKFLOW = { ...V3, version: 5, basedOn: 3 };
  HISTORY = history([V1, V2, V3, { ...V3, version: 4 }, { ...V3, version: 5, basedOn: 3 }]);
  await act(async () => {
    dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
}

test("an edit and a refocus before Enter: the undo still names the version the owner saw (review R1)", async () => {
  answers = [{ status: 409, body: { error: "stale_workflow", message: "stale", current: 5 } }];
  await render();
  await key("u");
  await editAndRefocus();
  // The dialog still offers the undo the owner opened; the send names version 3.
  expect(dialog()?.textContent).toContain("version 4");
  await key("Enter", dialog() ?? document.body);
  expect(undos).toEqual([{ revision: 3 }]);
  expect(dialog()).toBeNull();
  expect(view()?.textContent).toContain("The workflow changed; showing version 5");
});

test("an edit and a refocus before the owner confirm: the confirm names the same version (review R1)", async () => {
  answers = [
    { status: 409, body: { error: "weakens_gate", message: "weakens", stages: ["review"] } },
    { status: 409, body: { error: "stale_workflow", message: "stale", current: 5 } },
  ];
  await render();
  await key("u");
  await key("Enter", dialog() ?? document.body);
  expect(dialog()?.querySelector('[data-slot="workflow-weakened"]')?.textContent).toContain(
    "Review",
  );
  await editAndRefocus();
  await click(byText(dialog(), "Confirm as owner"));
  expect(undos).toEqual([{ revision: 3 }, { revision: 3, ownerConfirmed: true }]);
  // Nothing is applied silently: the stale answer reads again and says so.
  expect(dialog()).toBeNull();
  expect(view()?.textContent).toContain("The workflow changed; showing version 5");
});

test("a 5xx undo shows the error state with Retry, and never retries the write", async () => {
  answers = [{ status: 500, body: { message: "disk full" } }];
  await render();
  await key("u");
  await key("Enter", dialog() ?? document.body);
  const fault = view()?.querySelector('[data-slot="read-fault"]');
  expect(fault?.textContent).toContain("disk full");
  await settle();
  expect(undos.length).toBe(1);
  await click(byText(fault, "Retry"));
  expect(undos.length).toBe(1);
  expect(view()?.querySelector('[data-slot="read-fault"]')).toBeNull();
});

test("a failed read shows the error state; Retry reads again", async () => {
  failReads = 1;
  await render();
  const fault = view()?.querySelector('[data-slot="read-fault"]');
  expect(fault).not.toBeNull();
  await click(byText(fault, "Retry"));
  expect(rows().length).toBe(7);
});

test("the view reads again on window focus", async () => {
  await render();
  const before = workflowReads;
  WORKFLOW = { ...V3, version: 6 };
  await act(async () => {
    dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  expect(workflowReads).toBeGreaterThan(before);
  expect(view()?.querySelector('[data-slot="workflow-head"]')?.textContent).toContain("Version 6");
});

test("the sidebar lists Workflow after Team, and G then W goes to it", async () => {
  location.hash = "#/team";
  await render();
  const labels = [...document.querySelectorAll<HTMLElement>('nav[aria-label="Main"] a')].map(
    (el) => el.textContent?.trim() ?? "",
  );
  const team = labels.findIndex((l) => l.startsWith("Team"));
  expect(labels[team + 1]?.startsWith("Workflow")).toBe(true);
  await key("g");
  await key("w");
  expect(location.hash).toBe("#/workflow");
});
