// The markdown renderer's tests (MET-311, MET-377). They run under vitest with happy-dom.
// Static cases render through react-dom/server; the copy button, the Mermaid diagram and
// the streaming sequence mount into a real root. Mermaid is mocked: the factory counts each
// load, so a test can prove the dynamic import never ran.
import { readFileSync } from "node:fs";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown, renderMarkdown } from "./markdown.tsx";

// MET-1025: the remark pipeline runs remark-gfm's attacher once per parse, so the spy
// counts parses. It wraps the real plugin, so every other case renders as before.
const remarkSpy = vi.hoisted(() => ({ parses: 0 }));
vi.mock("remark-gfm", async (load) => {
  const real = (await load()) as { default: (...args: unknown[]) => unknown };
  return {
    default: function remarkGfmSpy(this: unknown, ...args: unknown[]) {
      remarkSpy.parses += 1;
      return real.default.apply(this, args);
    },
  };
});

const mermaidMock = vi.hoisted(() => ({
  loads: 0,
  initialize: vi.fn(),
  parse: vi.fn(async (text: string) => {
    if (text.includes("BROKEN")) throw new Error("Parse error on line 2:\nExpecting 'SEMI'");
    return { diagramType: "flowchart-v2" };
  }),
  render: vi.fn(async (_id: string, _text: string) => ({
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 120 40"><text>A</text></svg>',
  })),
}));

vi.mock("mermaid", () => {
  mermaidMock.loads += 1;
  return {
    default: {
      initialize: mermaidMock.initialize,
      parse: mermaidMock.parse,
      render: mermaidMock.render,
    },
  };
});

const markup = (source: string, streaming = false): string =>
  renderToStaticMarkup(renderMarkdown(source, streaming ? { streaming } : undefined) ?? null);

const dom = (source: string, streaming = false): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = markup(source, streaming);
  return host;
};

let root: Root | undefined;
let host: HTMLElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  vi.useRealTimers();
});

const mount = async (node: ReactNode): Promise<void> => {
  root ??= createRoot(host);
  await act(async () => root?.render(node));
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await act(async () => await Promise.resolve());
};

describe("MET-311 behaviour, on the new renderer", () => {
  it("renders headings, paragraphs and soft breaks", () => {
    const out = markup("# Plan\n\nFirst line\nsecond line.");
    expect(out).toMatch(/<h1[^>]*>Plan<\/h1>/);
    expect(out).toMatch(/<p[^>]*>First line\nsecond line\.<\/p>/);
  });

  it("renders bullets, ordered lists and read-only task checkboxes", () => {
    const out = dom("- one\n- two\n\n1. first\n2. second\n\n- [x] done\n- [ ] to do");
    const [ul, ol] = [out.querySelector("ul"), out.querySelector("ol")];
    expect([...(ul?.querySelectorAll("li") ?? [])].map((li) => li.textContent)).toEqual([
      "one",
      "two",
    ]);
    expect([...(ol?.querySelectorAll("li") ?? [])].map((li) => li.textContent)).toEqual([
      "first",
      "second",
    ]);
    expect(out.querySelector('[aria-label="checked"]')).not.toBeNull();
    expect(out.querySelector('[aria-label="not checked"]')).not.toBeNull();
    expect(out.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it("renders inline code, bold, italic and code fences", () => {
    const out = dom("Use `pnpm test` and **bold** and *soft*.\n\n```\nconst x = 1;\n```");
    expect(out.querySelector("p code")?.textContent).toBe("pnpm test");
    expect(out.querySelector("strong")?.textContent).toBe("bold");
    expect(out.querySelector("em")?.textContent).toBe("soft");
    expect(out.querySelector("pre code")?.textContent).toBe("const x = 1;\n");
  });

  it("opens http and https links only, with noreferrer and a new tab", () => {
    const out = dom("[docs](https://linear.app/docs) and [local](http://127.0.0.1:4747)");
    const [docs, local] = out.querySelectorAll("a");
    expect(docs?.getAttribute("href")).toBe("https://linear.app/docs");
    expect(docs?.getAttribute("rel")).toBe("noreferrer");
    expect(docs?.getAttribute("target")).toBe("_blank");
    expect(local?.getAttribute("href")).toBe("http://127.0.0.1:4747");
  });

  it("shows a javascript: link as text and never makes it an anchor", () => {
    const out = dom("[click](javascript:alert(1))");
    expect(out.querySelector("a")).toBeNull();
    expect(out.textContent).toContain("javascript:alert(1)");
  });

  it("shows raw HTML as text, so a script tag never runs", () => {
    const out = dom('<script>alert("x")</script>');
    expect(out.querySelector("script")).toBeNull();
    expect(out.textContent).toContain('<script>alert("x")</script>');
  });

  it("shows an img tag as text too", () => {
    const out = dom("Look: <img src=x onerror=alert(1)>");
    expect(out.querySelector("img")).toBeNull();
    expect(out.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("renders nothing for empty markdown", () => {
    expect(markup("")).toBe("");
    expect(markup("   \n  ")).toBe("");
  });
});

describe("GFM and CommonMark elements", () => {
  it("renders a table in a labelled, focusable scroll region with its alignment", () => {
    const out = dom("| Part | Runs |\n|:---|---:|\n| Build | 12 |\n| QA | 3 |");
    const region = out.querySelector('[data-slot="markdown-table"]');
    expect(region?.tagName).toBe("SECTION");
    // A table that fits takes no tab stop.
    expect(region?.hasAttribute("tabindex")).toBe(false);
    expect(region?.getAttribute("aria-label")).toBe("Table: Part, Runs");
    expect(region?.querySelectorAll("thead th").length).toBe(2);
    expect(region?.querySelectorAll("tbody tr").length).toBe(2);
    expect(region?.querySelector("tbody td:last-child")?.textContent).toBe("12");
    expect(region?.querySelector("th:last-child")?.getAttribute("data-align")).toBe("right");
    // Each cell's content sits in a block that takes the 40ch cap a cell itself ignores.
    expect(region?.querySelectorAll("td > .md-cell").length).toBe(4);
  });

  it("gives a table and a code block a tab stop only when they scroll sideways", async () => {
    const proto = HTMLElement.prototype;
    const scroll = Object.getOwnPropertyDescriptor(proto, "scrollWidth");
    const client = Object.getOwnPropertyDescriptor(proto, "clientWidth");
    Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => 900 });
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 300 });
    try {
      await mount(renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```"));
      expect(host.querySelector('[data-slot="markdown-table"]')?.getAttribute("tabindex")).toBe(
        "0",
      );
      expect(host.querySelector(".md-code pre")?.getAttribute("tabindex")).toBe("0");
    } finally {
      if (scroll) Object.defineProperty(proto, "scrollWidth", scroll);
      if (client) Object.defineProperty(proto, "clientWidth", client);
    }
  });

  it("renders a blockquote, a rule and strikethrough", () => {
    const out = dom("> Quoted **line**.\n\n---\n\nThis is ~~gone~~ now.");
    expect(out.querySelector("blockquote p strong")?.textContent).toBe("line");
    expect(out.querySelector("hr")).not.toBeNull();
    expect(out.querySelector("del")?.textContent).toBe("gone");
  });

  it("renders nested lists and a list item with two paragraphs", () => {
    const out = dom("- outer\n  - inner\n    1. deep\n\n- first para\n\n  second para\n");
    expect(out.querySelector("ul li ul li ol li")?.textContent).toBe("deep");
    const loose = [...out.querySelectorAll("li")].find((li) =>
      li.textContent?.includes("first para"),
    );
    expect(loose?.querySelectorAll(":scope > p").length).toBe(2);
  });

  it("turns an autolink into a safe external link", () => {
    const out = dom("See https://github.com/demo/harnessd/pull/46 and www.example.com.");
    const links = [...out.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/demo/harnessd/pull/46",
      "http://www.example.com",
    ]);
    for (const a of links) {
      expect(a.getAttribute("rel")).toBe("noreferrer");
      expect(a.getAttribute("target")).toBe("_blank");
    }
  });

  it("keeps an email autolink and a relative link as plain text", () => {
    const out = dom("Mail ops@example.com or open [the doc](/docs/SPEC.md).");
    expect(out.querySelector("a")).toBeNull();
    expect(out.textContent).toContain("ops@example.com");
    expect(out.textContent).toContain("the doc");
  });

  it("renders a task list with the read-only TaskCheck, never a native input", () => {
    const out = dom("- [x] Ship it\n- [ ] Check **QA**");
    const items = out.querySelectorAll("li");
    expect(items[0]?.querySelector('[data-slot="task-check"]')?.getAttribute("aria-label")).toBe(
      "checked",
    );
    expect(items[1]?.querySelector('[data-slot="task-check"]')?.getAttribute("aria-label")).toBe(
      "not checked",
    );
    expect(items[1]?.querySelector("strong")?.textContent).toBe("QA");
    expect(out.querySelector("input")).toBeNull();
  });

  it("renders every heading level", () => {
    const out = dom("# One\n\n## Two\n\n### Three\n\n#### Four");
    expect([...out.querySelectorAll("h1,h2,h3,h4")].map((h) => h.tagName)).toEqual([
      "H1",
      "H2",
      "H3",
      "H4",
    ]);
  });

  it("shows a markdown image as a link to its source, so nothing loads from the network", () => {
    const out = dom("![chart](https://example.com/chart.png)");
    expect(out.querySelector("img")).toBeNull();
    expect(out.querySelector("a")?.getAttribute("href")).toBe("https://example.com/chart.png");
    expect(out.querySelector("a")?.textContent).toBe("chart");
  });
});

describe("code blocks", () => {
  it("highlights a fenced block with a known language and labels it", () => {
    const out = dom("```ts\nconst x: number = 1;\n```");
    const block = out.querySelector('[data-slot="markdown-code"]');
    expect(block?.querySelector('[data-slot="code-language"]')?.textContent).toBe("ts");
    expect(block?.querySelector("pre code.hljs")).not.toBeNull();
    expect(block?.querySelector(".hljs-keyword")?.textContent).toBe("const");
  });

  it("renders an unknown language as plain code", () => {
    const out = dom("```klingon\nqapla'\n```");
    expect(out.querySelector("pre code")?.textContent).toBe("qapla'\n");
    expect(out.querySelector("pre code [class^='hljs-']")).toBeNull();
  });

  it("copies the raw source with the copy button and says Copied for a moment", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount(renderMarkdown("```ts\nconst a = 1;\nconst b = 2;\n```"));
    const button = host.querySelector<HTMLButtonElement>('[data-slot="code-copy"]');
    expect(button?.tagName).toBe("BUTTON");
    expect(button?.getAttribute("aria-label")).toBe("Copy code");
    const label = () => button?.querySelector('[data-slot="code-copy-label"]')?.textContent;
    expect(label()).toBe("Copy");
    await act(async () => button?.click());
    expect(writeText).toHaveBeenCalledWith("const a = 1;\nconst b = 2;");
    expect(label()).toBe("Copied");
    await act(async () => vi.advanceTimersByTime(1600));
    expect(label()).toBe("Copy");
  });

  it("says Copy failed when the clipboard refuses", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount(renderMarkdown("```sh\nls\n```"));
    const button = host.querySelector<HTMLButtonElement>('[data-slot="code-copy"]');
    await act(async () => button?.click());
    await settle();
    expect(button?.textContent).toContain("Copy failed");
  });
});

describe("safety", () => {
  it("never makes a javascript: or data: URL an href, even in a reference link", () => {
    const out = dom(
      "[a](javascript:alert(1)) [b](data:text/html,hi) [c][x]\n\n[x]: JAVASCRIPT:alert(2)",
    );
    expect(out.querySelector("a")).toBeNull();
    expect(out.querySelector("[href]")).toBeNull();
  });

  it("shows script and img tags inside a list and a table as text", () => {
    const out = dom("- <script>x()</script>\n\n| a |\n|---|\n| <img src=x onerror=y()> |");
    expect(out.querySelector("script, img")).toBeNull();
    expect(out.querySelector("li")?.textContent).toContain("<script>x()</script>");
    expect(out.querySelector("td")?.textContent).toContain("<img src=x onerror=y()>");
  });

  it("uses no dangerouslySetInnerHTML and no innerHTML in the renderer", () => {
    for (const file of ["./markdown.tsx", "./markdown-blocks.tsx"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML|outerHTML/);
    }
  });
});

describe("Mermaid", () => {
  const FENCE = "```mermaid\nflowchart LR\n  A --> B\n```";

  it("never imports mermaid without a mermaid fence", async () => {
    await mount(renderMarkdown("```ts\nconst a = 1;\n```\n\nNo diagram here."));
    await settle();
    expect(mermaidMock.loads).toBe(0);
    expect(mermaidMock.initialize).not.toHaveBeenCalled();
  });

  it("never imports mermaid while the message streams, and shows the source as code", async () => {
    await mount(renderMarkdown(FENCE, { streaming: true }));
    await settle();
    expect(mermaidMock.loads).toBe(0);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("pre code")?.textContent).toContain("A --> B");
  });

  it("never imports mermaid for an unclosed fence", async () => {
    await mount(renderMarkdown("```mermaid\nflowchart LR\n  A --> B"));
    await settle();
    expect(mermaidMock.loads).toBe(0);
  });

  it("renders a closed fence as an img with an SVG data URL, in strict mode", async () => {
    await mount(renderMarkdown(FENCE));
    await settle();
    expect(mermaidMock.loads).toBe(1);
    const img = host.querySelector<HTMLImageElement>('[data-slot="markdown-diagram"] img');
    expect(img?.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(decodeURIComponent(img?.getAttribute("src") ?? "")).toContain('width="120"');
    expect(img?.getAttribute("alt")).toBe("Diagram: flowchart LR");
    // A screen reader also gets the source, through a hidden description.
    const desc = host.querySelector(`[id="${img?.getAttribute("aria-describedby")}"]`);
    expect(desc?.textContent).toBe("flowchart LR\n  A --> B");
    const config = mermaidMock.initialize.mock.calls.at(-1)?.[0];
    expect(config).toMatchObject({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
    });
    expect(config.themeVariables.background).toMatch(/^#[0-9a-f]{6}$/);
    expect(mermaidMock.render.mock.calls.at(-1)?.[1]).toBe("flowchart LR\n  A --> B");
  });

  it("renders again with the other theme's colours when the theme changes", async () => {
    document.documentElement.classList.add("dark");
    await mount(renderMarkdown(FENCE));
    await settle();
    const before = mermaidMock.initialize.mock.calls.at(-1)?.[0];
    expect(before.darkMode).toBe(true);
    const renders = mermaidMock.render.mock.calls.length;
    document.documentElement.classList.remove("dark");
    await settle();
    expect(mermaidMock.render.mock.calls.length).toBe(renders + 1);
    const after = mermaidMock.initialize.mock.calls.at(-1)?.[0];
    expect(after.darkMode).toBe(false);
    expect(after.themeVariables.background).not.toBe(before.themeVariables.background);
  });

  it("keeps the CSP: style attributes go through CSSOM and no <style> enters the page", async () => {
    const seen: { inlineFont?: string; attr?: string | null; styles?: number } = {};
    const before = document.querySelectorAll("style").length;
    mermaidMock.render.mockImplementationOnce(async (id: string, _text: string, box?: Element) => {
      const ns = "http://www.w3.org/2000/svg";
      const wrap = document.createElement("div");
      box?.appendChild(wrap);
      wrap.setAttribute("style", "font-family: serif");
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("id", id);
      svg.setAttribute("viewBox", "0 0 80 20");
      wrap.appendChild(svg);
      const sheet = document.createElement("style");
      sheet.textContent = `#${id} .label { fill: red; }`;
      svg.insertBefore(sheet, svg.firstChild);
      seen.inlineFont = wrap.style.fontFamily;
      seen.attr = wrap.getAttribute("style");
      seen.styles = document.querySelectorAll("style").length;
      return { svg: new XMLSerializer().serializeToString(svg) };
    });
    await mount(renderMarkdown(FENCE));
    await settle();
    expect(seen.inlineFont).toBe("serif");
    expect(seen.styles).toBe(before);
    const src = decodeURIComponent(host.querySelector("img")?.getAttribute("src") ?? "");
    expect(src).toMatch(/<style><!\[CDATA\[#md-diagram-\d+ \.label \{ fill: red; \}\]\]><\/style>/);
    expect(src).not.toContain("data-diagram-sheet");
    // The patches come off after the render.
    const probe = document.createElement("div");
    probe.setAttribute("style", "color: red");
    expect(probe.getAttribute("style")).toBe("color: red");
    expect(Node.prototype.appendChild.name).toBe("appendChild");
  });

  it("falls back to highlighted code and one note for an invalid diagram", async () => {
    await mount(renderMarkdown("```mermaid\nflowchart LR\n  BROKEN -->\n```"));
    await settle();
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("pre code")?.textContent).toContain("BROKEN -->");
    const note = host.querySelector('[data-slot="diagram-error"]');
    expect(note?.textContent).toBe(
      "Diagram could not render: Parse error on line 2. Expecting 'SEMI'",
    );
  });
});

describe("streaming", () => {
  // Each step is the whole text so far, as the thread holds it after each delta.
  const DELTAS = [
    "Here is the plan.",
    "Here is the plan.\n\n| Part | Owner |",
    "Here is the plan.\n\n| Part | Owner |\n|---|",
    "Here is the plan.\n\n| Part | Owner |\n|---|---|\n| Build | backend |",
    "Here is the plan.\n\n| Part | Owner |\n|---|---|\n| Build | backend |\n| QA | qa |\n\nThe code:\n\n```ts\nconst a",
    "Here is the plan.\n\n| Part | Owner |\n|---|---|\n| Build | backend |\n| QA | qa |\n\nThe code:\n\n```ts\nconst a = 1;\nconst b = 2;",
    "Here is the plan.\n\n| Part | Owner |\n|---|---|\n| Build | backend |\n| QA | qa |\n\nThe code:\n\n```ts\nconst a = 1;\nconst b = 2;\n```",
    "Here is the plan.\n\n| Part | Owner |\n|---|---|\n| Build | backend |\n| QA | qa |\n\nThe code:\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nDone.",
  ];

  const blocks = () => [...(host.querySelector('[data-slot="markdown"]')?.children ?? [])];
  const kind = (el: Element) =>
    el.getAttribute("data-slot") === "markdown-code"
      ? "code"
      : el.getAttribute("data-slot") === "markdown-table"
        ? "table"
        : el.tagName.toLowerCase();

  it("keeps every block in place as deltas arrive: counts never drop, types never change", async () => {
    let previous: Element[] = [];
    for (const [step, text] of DELTAS.entries()) {
      await mount(renderMarkdown(text, { streaming: true }));
      const now = blocks();
      expect(now.length, `step ${step}`).toBeGreaterThanOrEqual(previous.length);
      for (const [i, el] of previous.entries()) {
        const last = i === previous.length - 1;
        // The growing last block may become a table once GFM parses the delimiter row.
        if (last && kind(el) === "p" && kind(now[i] as Element) === "table") continue;
        expect(kind(now[i] as Element), `step ${step}, block ${i}`).toBe(kind(el));
        expect(now[i], `step ${step}, block ${i} is the same node`).toBe(el);
      }
      previous = now;
    }
    const counts = {
      table: host.querySelectorAll("table").length,
      code: host.querySelectorAll('[data-slot="markdown-code"]').length,
      p: host.querySelectorAll('[data-slot="markdown"] > p').length,
    };
    expect(counts).toEqual({ table: 1, code: 1, p: 3 });
  });

  it("keeps an unclosed fence as plain code that grows, then highlights it once it closes", async () => {
    await mount(renderMarkdown("```ts\nconst a = 1;", { streaming: true }));
    const code = host.querySelector("pre code");
    expect(code?.classList.contains("hljs")).toBe(false);
    expect(code?.querySelector("[class^='hljs-']")).toBeNull();
    expect(host.querySelector('[data-slot="code-language"]')?.textContent).toBe("ts");
    await mount(renderMarkdown("```ts\nconst a = 1;\n```", { streaming: true }));
    expect(host.querySelector("pre code.hljs .hljs-keyword")).not.toBeNull();
  });

  it("shows an incomplete table row as paragraph text until the delimiter row arrives", () => {
    const out = dom("| Part | Owner |", true);
    expect(out.querySelector("table")).toBeNull();
    expect(out.querySelector("p")?.textContent).toBe("| Part | Owner |");
  });
});

/** A parent that re-renders on demand around one Markdown, for the parse count. */
const host1025 = { bump: () => {}, setText: (_text: string) => {} };
function MarkdownHost() {
  const [tick, setTick] = useState(0);
  const [text, setText] = useState("Hello **owner**.");
  host1025.bump = () => setTick((n) => n + 1);
  host1025.setText = setText;
  return (
    <div data-tick={tick}>
      <Markdown text={text} />
    </div>
  );
}

describe("MET-1025 memoized Markdown", () => {
  it("parses a message once per text across re-renders, and again only when the text changes", async () => {
    const start = remarkSpy.parses;
    await mount(<MarkdownHost />);
    expect(remarkSpy.parses - start).toBe(1);
    expect(host.querySelector("strong")?.textContent).toBe("owner");
    for (let i = 0; i < 5; i += 1) await act(async () => host1025.bump());
    expect(host.querySelector("[data-tick]")?.getAttribute("data-tick")).toBe("5");
    expect(remarkSpy.parses - start, "five re-renders, no new parse").toBe(1);
    await act(async () => host1025.setText("Hello **owner**, again."));
    expect(remarkSpy.parses - start).toBe(2);
    expect(host.textContent).toContain("again");
  });
});
