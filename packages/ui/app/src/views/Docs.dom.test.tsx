// The Docs view (MET-1045): the tree, the reader, search, the local mark, links, keyboard
// and the loading, empty and error states, against a stubbed daemon.
import type { DocsFileBody, DocsSearchHit, DocsTree } from "@harnessd/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { expectReducedMotion } from "../lib/motion-check.ts";
import { selectProject } from "../lib/projects.ts";
import type { ShellContext } from "../lib/route.ts";
import { Docs } from "./Docs.tsx";

const TREE: DocsTree = {
  roots: [
    {
      id: "app",
      name: "app",
      kind: "repo",
      truncated: false,
      files: [{ path: "README.md", title: "App readme", local: false }],
      folders: [
        {
          name: "docs",
          path: "docs",
          files: [{ path: "docs/SPEC.md", title: "Spec", local: true }],
          folders: [
            {
              name: "research",
              path: "docs/research",
              folders: [],
              files: [{ path: "docs/research/flow.md", title: "Flow", local: false }],
            },
          ],
        },
      ],
    },
    {
      id: "lib",
      name: "lib",
      kind: "repo",
      truncated: false,
      files: [],
      folders: [],
    },
    {
      id: "vault",
      name: "vault",
      kind: "vault",
      truncated: false,
      files: [
        { path: "idea.md", title: "Idea", local: false },
        { path: "people/Jane Doe.md", title: "Jane Doe", local: false },
      ],
      folders: [],
    },
  ],
};

const FILES: Record<string, DocsFileBody> = {
  "app/README.md": {
    root: "app",
    path: "README.md",
    title: "App readme",
    content:
      "# App readme\n\nSee [the spec](docs/SPEC.md#the-flow), [gone](docs/gone.md), [out](../x.md) and [site](https://example.com).\n",
    local: false,
  },
  "app/docs/SPEC.md": {
    root: "app",
    path: "docs/SPEC.md",
    title: "Spec",
    content:
      "---\nstatus: draft\ntags:\n  - a\n  - b\n---\n# Spec\n\nIntro.\n\n## The flow\n\nSteps.\n",
    local: true,
  },
  "vault/idea.md": {
    root: "vault",
    path: "idea.md",
    title: "Idea",
    content: "No heading here. Ask [[Jane Doe|Jane]] or [[nobody]].\n",
    local: false,
  },
};

const HITS: DocsSearchHit[] = [
  { root: "app", path: "docs/SPEC.md", title: "Spec", snippet: "the spec text", match: "title" },
  {
    root: "vault",
    path: "idea.md",
    title: "Idea",
    snippet: "…an idea about the spec…",
    match: "text",
  },
];

let calls: string[] = [];
let treeAnswer: () => Response = () => json(TREE);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  treeAnswer = () => json(TREE);
  selectProject(undefined);
  history.replaceState(null, "", "#/docs");
  vi.stubGlobal("fetch", async (input: string) => {
    calls.push(input);
    const url = new URL(input, "http://localhost");
    if (url.pathname.endsWith("/docs")) return treeAnswer();
    if (url.pathname.endsWith("/docs/file")) {
      const body = FILES[`${url.searchParams.get("root")}/${url.searchParams.get("path")}`];
      return body === undefined
        ? json({ error: "not_found", message: "no doc at that path" }, 404)
        : json(body);
    }
    if (url.pathname.endsWith("/docs/search")) {
      const q = url.searchParams.get("q") ?? "";
      return json({ hits: q === "spec" ? HITS : [] });
    }
    return json({ error: "not_found", message: "no route" }, 404);
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(project?: string): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const ctx = {
    projects:
      project === undefined ? undefined : { names: [project], selected: project, summaries: [] },
  } as unknown as ShellContext;
  await act(async () => {
    root?.render(<Docs {...ctx} />);
  });
  await settle();
  return container;
}

async function go(hash: string): Promise<void> {
  await act(async () => {
    location.hash = hash;
    dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await settle();
}

const items = (el: HTMLElement) => [
  ...el.querySelectorAll<HTMLElement>("[role=treeitem]:not([data-slot=docs-row-empty])"),
];
const labels = (el: HTMLElement) =>
  items(el).map((item) => item.querySelector("[data-slot=docs-row-label]")?.textContent);

function key(target: Element, k: string, init: KeyboardEventInit = {}): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init }));
  });
}

describe("Docs view", () => {
  it("lists the repo docs and the vault as a tree, with the local mark and the empty root", async () => {
    const el = await render();
    expect(calls[0]).toBe("/api/docs");
    expect(labels(el)).toEqual(["app", "docs", "App readme", "lib", "vault", "Idea", "Jane Doe"]);
    expect(el.textContent).toContain("No markdown docs in lib");
    // A wide screen with no doc in the hash opens the working repo's README.
    expect(location.hash).toBe("#/docs/app/README.md");
    expect(el.querySelector("[data-slot=docs-reader] h1")?.textContent).toBe("App readme");
  });

  it("names the Project in each read when one is selected", async () => {
    selectProject("web");
    await render("web");
    expect(calls[0]).toBe("/api/projects/web/docs");
    expect(
      calls.some((c) => c.startsWith("/api/projects/web/docs/file?root=app&path=README.md")),
    ).toBe(true);
  });

  it("opens a doc from the hash: frontmatter as key-value pairs, the local chip, the heading", async () => {
    history.replaceState(null, "", "#/docs/app/docs/SPEC.md?h=the-flow");
    const el = await render();
    const reader = el.querySelector<HTMLElement>("[data-slot=docs-reader]");
    expect(reader?.querySelector("[data-slot=docs-frontmatter]")?.textContent).toContain(
      "statusdraft",
    );
    expect(reader?.querySelector("[data-slot=docs-frontmatter]")?.textContent).toContain(
      "tagsa, b",
    );
    expect(reader?.textContent).not.toContain("status: draft");
    expect(reader?.querySelector("[data-slot=docs-local]")?.textContent).toBe("local");
    expect(reader?.querySelector('[data-heading="the-flow"]')?.textContent).toBe("The flow");
    // The tree opens the doc's folder and marks the row.
    const row = items(el).find((item) => item.getAttribute("aria-selected") === "true");
    expect(row?.textContent).toContain("Spec");
    expect(row?.querySelector("[data-slot=docs-local]")?.textContent).toBe("local");
  });

  it("links: a doc in the root opens in the view, a missing one is plain text, http opens a tab", async () => {
    const el = await render();
    const reader = el.querySelector<HTMLElement>("[data-slot=docs-reader]");
    const spec = [...(reader?.querySelectorAll("a") ?? [])].find(
      (a) => a.textContent === "the spec",
    );
    expect(spec?.getAttribute("href")).toBe("#/docs/app/docs/SPEC.md?h=the-flow");
    expect(spec?.getAttribute("target")).toBeNull();
    const missing = [...(reader?.querySelectorAll("[data-link-missing]") ?? [])];
    expect(missing.map((m) => [m.textContent, m.getAttribute("title")])).toEqual([
      // A screen reader hears "not found" too, not only a pointer's title.
      ["gone (not found)", "not found"],
      ["out (not found)", "not found"],
    ]);
    const site = [...(reader?.querySelectorAll("a") ?? [])].find((a) => a.textContent === "site");
    expect(site?.getAttribute("target")).toBe("_blank");
    expect(site?.getAttribute("rel")).toBe("noreferrer");
  });

  it("in the vault, [[name|label]] opens the note and an unknown name is plain text", async () => {
    history.replaceState(null, "", "#/docs/vault/idea.md");
    const el = await render();
    const reader = el.querySelector<HTMLElement>("[data-slot=docs-reader]");
    // No heading in the note: the title shows as the reader's heading.
    expect(reader?.querySelector("h1")?.textContent).toBe("Idea");
    const jane = [...(reader?.querySelectorAll("a") ?? [])].find((a) => a.textContent === "Jane");
    expect(jane?.getAttribute("href")).toBe("#/docs/vault/people/Jane%20Doe.md");
    expect(reader?.querySelector("[data-link-missing]")?.textContent).toBe("nobody (not found)");
  });

  it("keyboard: arrows move and fold, Enter opens, '.' moves focus to the reader and back", async () => {
    const el = await render();
    const tree = el.querySelector<HTMLElement>("[role=tree]");
    if (tree === null) throw new Error("no tree");
    const first = items(el)[0];
    act(() => first?.focus());
    key(tree, "ArrowDown");
    expect(document.activeElement?.textContent).toContain("docs");
    key(tree, "ArrowRight");
    expect(labels(el)).toContain("Spec");
    key(tree, "ArrowRight");
    expect(document.activeElement?.textContent).toContain("research");
    key(tree, "ArrowLeft");
    expect(document.activeElement?.textContent).toContain("docs");
    key(tree, "ArrowLeft");
    expect(labels(el)).not.toContain("Spec");
    key(tree, "ArrowDown");
    expect(document.activeElement?.textContent).toContain("App readme");
    key(tree, "End");
    expect(document.activeElement?.textContent).toContain("Jane Doe");
    key(tree, "Enter");
    expect(location.hash).toBe("#/docs/vault/people/Jane%20Doe.md");
    key(document.activeElement ?? document.body, ".");
    expect(document.activeElement?.getAttribute("data-slot")).toBe("docs-reader");
    key(document.activeElement ?? document.body, ".");
    expect(document.activeElement?.getAttribute("role")).toBe("treeitem");
  });

  it("search: '/' focuses it, hits replace the tree, Enter opens one, Esc returns to the tree", async () => {
    const el = await render();
    key(document.body, "/");
    const input = el.querySelector<HTMLInputElement>("input[type=search]");
    expect(document.activeElement).toBe(input);
    vi.useFakeTimers();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      set?.call(input, "spec");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(calls.some((c) => c.includes("/docs/search"))).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    vi.useRealTimers();
    await settle();
    expect(calls.filter((c) => c.includes("/docs/search"))).toEqual(["/api/docs/search?q=spec"]);
    expect(el.querySelector("[role=tree]")).toBeNull();
    const options = [...el.querySelectorAll("[role=option]")];
    expect(options.map((o) => o.querySelector("[data-slot=docs-hit-title]")?.textContent)).toEqual([
      "Spec",
      "Idea",
    ]);
    if (input === null) throw new Error("no input");
    key(input, "ArrowDown");
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    key(input, "Enter");
    expect(location.hash).toBe("#/docs/vault/idea.md");
    key(input, "Escape");
    expect(input.value).toBe("");
    expect(el.querySelector("[role=tree]")).not.toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("treeitem");
  });

  it("search with no hit says so", async () => {
    const el = await render();
    const input = el.querySelector<HTMLInputElement>("input[type=search]");
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      set?.call(input, "zzz");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await settle();
    expect(el.textContent).toContain("No doc matches zzz");
  });

  it("a failed tree read shows its message and Retry, and Retry reads again", async () => {
    treeAnswer = () => json({ error: "internal_error", message: "disk on fire" }, 500);
    const el = await render();
    expect(el.querySelector("[role=alert]")?.textContent).toContain("Disk on fire.");
    treeAnswer = () => json(TREE);
    const retry = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Retry"));
    await act(async () => retry?.click());
    await settle();
    expect(labels(el)).toContain("App readme");
  });

  it("shows a skeleton tree while loading, and a gitError as one line", async () => {
    let release: (() => void) | undefined;
    treeAnswer = () => json({ ...TREE, gitError: "git status failed in app: fatal" });
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string) => {
      if (input === "/api/docs") await slow;
      return original(input);
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Docs {...({} as ShellContext)} />);
    });
    expect(container.querySelector("[data-slot=docs-tree-skeleton]")).not.toBeNull();
    await act(async () => release?.());
    await settle();
    expect(container.querySelector("[data-slot=docs-tree-skeleton]")).toBeNull();
    expect(container.querySelector("[data-slot=docs-git-error]")?.textContent).toContain(
      "Local marks are unavailable",
    );
  });

  it("'r' reads the tree and the open doc again", async () => {
    await render();
    const before = calls.length;
    key(document.body, "r");
    await settle();
    expect(calls.slice(before).sort()).toEqual([
      "/api/docs",
      "/api/docs/file?root=app&path=README.md",
    ]);
  });

  it("a doc the daemon cannot find shows its message and Retry", async () => {
    history.replaceState(null, "", "#/docs/app/docs/gone.md");
    const el = await render();
    const alert = el.querySelector("[data-slot=docs-reader] [role=alert]");
    expect(alert?.textContent).toContain("No doc at that path.");
    expect(alert?.textContent).toContain("Retry");
  });

  it("a new hash opens the new doc", async () => {
    const el = await render();
    await go("#/docs/app/docs/SPEC.md");
    expect(el.querySelector("[data-slot=docs-reader] h1")?.textContent).toBe("Spec");
  });
  // --- MET-1069: the README's HTML, a linked file once, designed states, reduced motion ---

  it("a README's HTML header shows its text and names its image; no tag shows as text", async () => {
    const readme = FILES["app/README.md"];
    onTestFinished(() => {
      if (readme !== undefined) FILES["app/README.md"] = readme;
    });
    FILES["app/README.md"] = {
      ...(FILES["app/README.md"] as DocsFileBody),
      content: [
        '<p align="center">',
        "  <picture>",
        '    <source media="(prefers-color-scheme: dark)" srcset="assets/dark.svg">',
        '    <img src="assets/lockup.svg" alt="App lockup" height="64">',
        "  </picture>",
        "</p>",
        "",
        '<h3 align="center">One line &amp; a tagline.</h3>',
        "",
        "# App readme",
        "",
      ].join("\n"),
    };
    const el = await render();
    const reader = el.querySelector("[data-slot=docs-reader] .md-doc");
    expect(reader?.textContent).not.toContain("<p");
    expect(reader?.textContent).not.toContain("<picture");
    expect(reader?.textContent).toContain("One line & a tagline.");
    const image = reader?.querySelector("[data-slot=markdown-image]");
    expect(image?.textContent).toBe("App lockup");
    expect(image?.getAttribute("title")).toBe("assets/lockup.svg");
    // Nothing renders as HTML: no img element loads.
    expect(reader?.querySelector("img")).toBeNull();
  });

  it("a linked file is listed once, and a cut title shows in full on hover and focus", async () => {
    const linked: DocsTree = {
      roots: [
        {
          ...(TREE.roots[0] as DocsTree["roots"][number]),
          folders: [],
          files: [
            { path: "AGENTS.md", title: "Agent instructions for this repo", local: false },
            { path: "CLAUDE.md", title: "Agent instructions for this repo", local: false },
            { path: "README.md", title: "App readme", local: false },
          ],
        },
      ],
    };
    treeAnswer = () => json(linked);
    const el = await render();
    const rows = labels(el).filter((l) => l === "Agent instructions for this repo");
    expect(rows).toHaveLength(1);
    const row = items(el).find((i) => i.textContent?.includes("Agent instructions"));
    expect(row?.getAttribute("title")).toBe("Agent instructions for this repo\nAGENTS.md");
    const label = row?.querySelector("[data-slot=docs-row-label]");
    expect(label?.className).toContain("group-focus-visible/row:whitespace-normal");
  });

  it("distinct files with the same title both stay in the tree and the keyboard walk", async () => {
    const notes: DocsTree = {
      roots: [
        {
          ...(TREE.roots[0] as DocsTree["roots"][number]),
          folders: [],
          files: [
            { path: "notes-a.md", title: "Meeting notes", local: false },
            { path: "notes-b.md", title: "Meeting notes", local: false },
          ],
        },
      ],
    };
    treeAnswer = () => json(notes);
    const el = await render();
    expect(labels(el).filter((l) => l === "Meeting notes")).toHaveLength(2);
    const tree = el.querySelector<HTMLElement>("[role=tree]");
    if (tree === null) throw new Error("no tree");
    act(() => items(el)[0]?.focus());
    key(tree, "ArrowDown");
    expect(document.activeElement?.getAttribute("title")).toBe("Meeting notes\nnotes-a.md");
    key(tree, "ArrowDown");
    expect(document.activeElement?.getAttribute("title")).toBe("Meeting notes\nnotes-b.md");
  });

  it("an empty Project is a designed state: the ring, the state word, one line and Read again", async () => {
    treeAnswer = () =>
      json({ roots: [{ ...(TREE.roots[1] as DocsTree["roots"][number]) }] } satisfies DocsTree);
    history.replaceState(null, "", "#/docs");
    const el = await render();
    const empty = el.querySelector("[data-slot=docs-reader-empty]");
    expect(empty?.querySelector("[data-slot=state-ring]")).not.toBeNull();
    expect(empty?.textContent).toContain("No docs yet");
    expect(empty?.querySelector("button")?.textContent).toContain("Read again");
    // The empty root in the tree carries the ring and its word, not a lone muted line.
    expect(el.querySelector("[data-slot=docs-tree] [data-slot=state-note]")?.textContent).toContain(
      "Empty",
    );
  });

  it("a failed tree read is the neutral read fault: its word, the cloud shape and Retry, never cue red", async () => {
    treeAnswer = () => json({ error: "docs_down", message: "the repo could not be read" }, 503);
    const el = await render();
    const fault = el.querySelector("[data-slot=docs-tree] [data-slot=read-fault]");
    expect(fault?.textContent).toContain("Not read");
    expect(fault?.querySelector("[data-slot=read-fault-icon]")).not.toBeNull();
    expect(fault?.innerHTML).not.toContain("bg-error");
    expect(fault?.querySelector("button")?.textContent).toContain("Retry");
    // One sentence per part, and no empty prompt in the reader beside the fault.
    expect(fault?.textContent).toContain("Could not load the docs. The repo could not be read.");
    expect(el.querySelector("[data-slot=docs-reader-empty]")).toBeNull();
    // The reader is not a blank pane: it says why no doc opens, with the key.
    expect(el.querySelector("[data-slot=docs-reader-blocked]")?.textContent).toContain(
      "The tree did not load",
    );
  });

  it("reduced motion shows each end state at once: every Docs motion is a token the rule stops", async () => {
    const el = await render();
    expectReducedMotion(el.querySelector('section[aria-label="Docs"]'), 20);
  });
});
