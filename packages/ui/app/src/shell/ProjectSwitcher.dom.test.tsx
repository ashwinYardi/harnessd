// The Project switcher (MET-410): each state has its shape, and it works by keyboard and by
// pointer. The menu renders through Base UI into the page, as in the app.
import type { ProjectSummary } from "@harnessd/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Load } from "../api.ts";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";

const project = (name: string, state: ProjectSummary["state"] = "running"): ProjectSummary => ({
  name,
  repos: [`/work/${name}-repo`],
  workingRepo: `/work/${name}-repo`,
  state,
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

interface Spies {
  onSelect: (name: string) => void;
  onRetry: () => void;
  onAddProject: () => void;
  onOpenChange: (open: boolean) => void;
}

function spies(): Spies {
  return { onSelect: vi.fn(), onRetry: vi.fn(), onAddProject: vi.fn(), onOpenChange: vi.fn() };
}

/** The switcher with its open state kept, as the app keeps it. */
function Harness({
  projects,
  selected,
  repo,
  initialOpen,
  calls,
}: {
  projects: Load<ProjectSummary[]>;
  selected?: string | undefined;
  repo?: string | undefined;
  initialOpen: boolean;
  calls: Spies;
}) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <ProjectSwitcher
      onAddProject={calls.onAddProject}
      onOpenChange={(next) => {
        calls.onOpenChange(next);
        setOpen(next);
      }}
      onRetry={calls.onRetry}
      onSelect={calls.onSelect}
      open={open}
      projects={projects}
      repo={repo}
      selected={selected}
    />
  );
}

async function render(
  projects: Load<ProjectSummary[]>,
  { selected, repo, open = true }: { selected?: string; repo?: string; open?: boolean } = {},
): Promise<Spies> {
  const calls = spies();
  await act(async () => {
    root.render(
      <Harness
        calls={calls}
        initialOpen={open}
        projects={projects}
        repo={repo}
        selected={selected}
      />,
    );
    await tick();
  });
  return calls;
}

const trigger = () => document.querySelector<HTMLButtonElement>('[data-slot="project-switcher"]');
const menu = () => document.querySelector('[data-slot="project-menu"]');
const items = () => [...document.querySelectorAll<HTMLElement>('[data-slot="project-item"]')];
const addEntry = () => document.querySelector<HTMLElement>('[data-slot="project-add"]');

async function key(target: Element | null, k: string): Promise<void> {
  await act(async () => {
    target?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    await tick();
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  await act(async () => {
    (el as HTMLElement | null | undefined)?.click();
    await tick();
  });
}

test("loading: the trigger says it loads, and the menu shows skeleton rows and Add Project", async () => {
  await render({ status: "loading" });
  expect(trigger()?.getAttribute("aria-label")).toBe("Projects: loading");
  expect(menu()?.querySelector('[data-slot="project-loading"]')?.getAttribute("aria-busy")).toBe(
    "true",
  );
  expect(items()).toHaveLength(0);
  expect(addEntry()?.textContent).toBe("Add Project");
});

test("error: the menu names the failure, and Retry reads the Projects again", async () => {
  const calls = await render({ status: "error", error: "The daemon is not reachable." });
  expect(trigger()?.textContent).toContain("Projects did not load");
  expect(menu()?.querySelector('[role="alert"]')?.textContent).toContain(
    "The daemon is not reachable.",
  );
  const retry = [...document.querySelectorAll('[role="menuitem"]')].find(
    (e) => e.textContent === "Retry",
  );
  await click(retry);
  expect(calls.onRetry).toHaveBeenCalledOnce();
});

test("legacy loop: the repo name only, no lamp, and Add Project", async () => {
  await render({ status: "ready", data: [] }, { repo: "harnessd" });
  expect(trigger()?.textContent).toContain("harnessd");
  expect(trigger()?.querySelector('[data-slot="project-lamp"]')).toBeNull();
  expect(menu()?.querySelector('[data-slot="project-legacy"]')?.textContent).toContain("harnessd");
  expect(items()).toHaveLength(0);
  expect(addEntry()).not.toBeNull();
});

test("one Project: its name and working repo on the trigger with its lamp, and its lamp in the menu", async () => {
  await render({ status: "ready", data: [project("solo")] }, { selected: "solo" });
  expect(trigger()?.textContent).toContain("solo");
  expect(trigger()?.textContent).toContain("solo-repo");
  expect(trigger()?.getAttribute("title")).toBe("solo · /work/solo-repo (G then P)");
  // The row carries the Project's loop lamp (docs/DESIGN.md "The shell").
  expect(trigger()?.querySelector('[data-slot="project-lamp"]')?.getAttribute("data-state")).toBe(
    "running",
  );
  expect(items()).toHaveLength(1);
  expect(items()[0]?.getAttribute("aria-checked")).toBe("true");
});

test("many Projects: one row and one lamp each, and a Project in setup says so", async () => {
  await render(
    { status: "ready", data: [project("api"), project("docs", "setup"), project("web")] },
    { selected: "web" },
  );
  const rows = items();
  expect(rows.map((r) => r.querySelector(".truncate")?.textContent)).toEqual([
    "api",
    "docs",
    "web",
  ]);
  const lamps = rows.map((r) =>
    r.querySelector('[data-slot="project-lamp"]')?.getAttribute("data-state"),
  );
  expect(lamps).toEqual(["running", "setup", "running"]);
  expect(rows[1]?.textContent).toContain("Setup");
  // The checked row takes a check, never a dot that reads as a third lamp (D-082).
  expect(rows[2]?.querySelector("svg.lucide-check")).not.toBeNull();
  expect(rows[2]?.getAttribute("aria-checked")).toBe("true");
  // The last entry is Add Project, after the Projects.
  expect(addEntry()?.compareDocumentPosition(rows[2] as Node)).toBe(
    Node.DOCUMENT_POSITION_PRECEDING,
  );
});

test("pointer: the trigger opens the menu, a row picks its Project and closes the menu", async () => {
  const calls = await render(
    { status: "ready", data: [project("api"), project("web")] },
    { selected: "api", open: false },
  );
  expect(menu()).toBeNull();
  await click(trigger());
  expect(menu()).not.toBeNull();
  await click(items()[1]);
  expect(calls.onSelect).toHaveBeenCalledWith("web");
  expect(calls.onOpenChange).toHaveBeenLastCalledWith(false);
});

test("pointer: the current Project's row picks nothing, and Add Project calls the add flow", async () => {
  const calls = await render(
    { status: "ready", data: [project("api"), project("web")] },
    { selected: "api" },
  );
  await click(items()[0]);
  expect(calls.onSelect).not.toHaveBeenCalled();
  await click(trigger());
  await click(addEntry());
  expect(calls.onAddProject).toHaveBeenCalledOnce();
});

test("keys: the arrows move, Enter picks, and Esc closes", async () => {
  const calls = await render(
    { status: "ready", data: [project("api"), project("web")] },
    { selected: "api" },
  );
  await key(menu(), "ArrowDown");
  await key(document.activeElement, "ArrowDown");
  expect(document.activeElement?.textContent).toContain("web");
  await key(document.activeElement, "Enter");
  expect(calls.onSelect).toHaveBeenCalledWith("web");

  await click(trigger());
  expect(menu()).not.toBeNull();
  await key(document.activeElement, "Escape");
  expect(calls.onOpenChange).toHaveBeenLastCalledWith(false);
});

test("each Project shows its working repo even when it matches the Project name", async () => {
  const same = (name: string, state: ProjectSummary["state"]): ProjectSummary => ({
    name,
    repos: [`/work/${name}`],
    workingRepo: `/work/${name}`,
    state,
  });
  await render(
    { status: "ready", data: [same("docs-site", "setup"), same("harnessd", "running")] },
    { selected: "harnessd" },
  );
  const lines = items().map((r) => r.querySelector(".text-xs")?.textContent);
  expect(lines).toEqual(["/work/docs-site · Setup", "/work/harnessd · Running"]);
  // The trigger carries the state in its lamp's shape, never a word: the row keeps its one
  // line and the lamp speaks for it (D-082).
  expect(trigger()?.textContent).not.toContain("Running");
  expect(trigger()?.querySelector('[data-slot="project-lamp"]')?.getAttribute("data-state")).toBe(
    "running",
  );
});
