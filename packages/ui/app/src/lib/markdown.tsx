// The markdown renderer for the coordinator chat and the issue detail pane (MET-311,
// MET-377): CommonMark and GFM through react-markdown and remark-gfm, highlighted code
// through rehype-highlight, and Mermaid diagrams in lib/markdown-blocks.tsx.
//
// Safety: no rehype-raw, so raw HTML (`<script>`, `<img onerror>`) stays text; React escapes
// it like any other text. Nothing here sets inner HTML. Only http and https URLs become an
// href; any other link shows as its own markdown text. Images never load: a markdown image
// is a link to its source, so the page CSP stays as it is (D-025).
//
// Streaming (D-074): the thread parses the whole text again on each delta. react-markdown
// keys each element by its place among its siblings, so a block already on screen keeps its
// DOM node. While streaming, an unclosed fence stays plain code, and a mermaid fence stays
// code until the message is final.
import type { Element, ElementContent, Root } from "hast";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { CheckIcon, ImageIcon } from "lucide-react";
import { memo, type ReactNode, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { cn } from "./cn.ts";
import { CodeBlock, MermaidBlock, useScrolls } from "./markdown-blocks.tsx";

/** The curated grammars (MET-377). Each grammar brings its aliases: ts, tsx, js, jsx, sh,
 *  html, yml, md, py, rs, and toml through ini. Any other language stays plain code. */
const LANGUAGES = {
  bash,
  css,
  diff,
  go,
  ini,
  javascript,
  json,
  markdown,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
};

/**
 * The Docs reader's own links (MET-1045): it gets each link's raw href and its children,
 * and returns the element. Without it, only http and https links open.
 */
export type MarkdownLink = (href: string, children: ReactNode) => ReactNode;

export type MarkdownOptions = {
  /** The chat's live entry: unclosed fences stay plain, and no diagram renders yet. */
  streaming?: boolean;
  /** Renders every link; see {@link MarkdownLink}. Images still never load. */
  link?: MarkdownLink | undefined;
  /** Stamps each heading with `data-heading="<slug>"`, so a `#heading` link can find it. */
  headingSlug?: ((text: string) => string) | undefined;
  /**
   * The Docs reader (MET-1069): raw HTML in a doc, such as a README's centred header, is
   * not shown as its tags. Its text stays, each `<img>` becomes a markdown image, and every
   * other tag drops. Nothing renders as HTML, so the safety rules above still hold.
   */
  htmlText?: boolean;
};

/** Only http and https open. Anything else (javascript:, data:, mailto:, relative) gives no
 *  URL, and the link shows as its markdown text. */
export function safeUrl(url: string): string | undefined {
  return /^https?:\/\//i.test(url.trim()) ? url : undefined;
}

/** One read-only task-list checkbox: the pane never toggles it; Linear owns the state. */
export function TaskCheck({ checked }: { checked: boolean }): ReactNode {
  return (
    <span
      className={cn(
        "mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm border",
        checked
          ? "border-success/48 bg-success/12 text-success-foreground"
          : "border-muted-foreground/48",
      )}
      data-slot="task-check"
      role="img"
      aria-label={checked ? "checked" : "not checked"}
    >
      {checked && <CheckIcon aria-hidden="true" className="size-2.5" />}
    </span>
  );
}

/** The plain text of a hast subtree, as the source wrote it. */
function textOf(node: Element | ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(textOf).join("");
  return "";
}

/** The language a fenced block names (`language-ts`), if any. */
function languageOf(code: Element | undefined): string | undefined {
  const classes = code?.properties.className;
  if (!Array.isArray(classes)) return undefined;
  for (const c of classes) {
    if (typeof c === "string" && c.startsWith("language-")) return c.slice("language-".length);
  }
  return undefined;
}

/** True when the fence the block opened with has its closing fence in the source. An
 *  indented block has no fence, so it counts as closed. */
export function fenceClosed(raw: string): boolean {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0] ?? "");
  if (open === null) return true;
  const fence = open[1] ?? "```";
  if (lines.length < 2) return false;
  const last = (lines.at(-1) ?? "").trim();
  return last.length >= fence.length && [...last].every((ch) => ch === fence[0]);
}

/**
 * A rehype step before the highlighter. It stamps what the components need from the
 * source on the nodes, so the component map stays one constant and React keeps each
 * element across deltas. A fenced block gets `dataFence` (closed or open) and
 * `dataStreaming`; while streaming, an open fence also gets `no-highlight`, so it grows in
 * place as plain code and turns highlighted only once its closing fence arrives. A link or
 * an image gets `dataRaw`, its markdown text, which shows when its URL is refused.
 */
function rehypeSourceFacts(options: { source: string; streaming: boolean }) {
  const rawOf = (node: Element): string | undefined => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    return start === undefined || end === undefined ? undefined : options.source.slice(start, end);
  };
  return (tree: Root) => {
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "a" || child.tagName === "img") {
          child.properties.dataRaw = rawOf(child);
        }
        if (child.tagName === "pre") {
          const raw = rawOf(child);
          const closed = raw === undefined ? true : fenceClosed(raw);
          child.properties.dataFence = closed ? "closed" : "open";
          child.properties.dataStreaming = options.streaming;
          const code = child.children.find(
            (c): c is Element => c.type === "element" && c.tagName === "code",
          );
          if (code !== undefined && !closed && options.streaming) {
            const classes = Array.isArray(code.properties.className)
              ? code.properties.className
              : [];
            code.properties.className = [...classes, "no-highlight"];
          }
          continue;
        }
        visit(child);
      }
    };
    visit(tree);
  };
}

/** One attribute of an HTML tag's source, such as `src` or `alt`; undefined when absent. */
function attrOf(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return match === null ? undefined : (match[1] ?? match[2] ?? match[3]);
}

/** The few entities a README's HTML text uses, read as their characters. */
const decodeEntities = (text: string): string =>
  text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

/**
 * The content one raw HTML chunk stands for (MET-1069): its text, and an `img` element for
 * each `<img>` tag, in source order. Every other tag drops; `<br>` keeps a line break.
 */
export function htmlContent(value: string): ElementContent[] {
  const out: ElementContent[] = [];
  for (const part of value.split(/(<[^>]*>)/)) {
    if (part.startsWith("<")) {
      if (/^<img\b/i.test(part)) {
        const src = attrOf(part, "src") ?? "";
        out.push({
          type: "element",
          tagName: "img",
          properties: { src, alt: attrOf(part, "alt") ?? "" },
          children: [],
        });
      } else if (/^<br\b/i.test(part)) {
        out.push({ type: "element", tagName: "br", properties: {}, children: [] });
      }
      continue;
    }
    const text = decodeEntities(part.replace(/\s+/g, " "));
    if (text.trim() !== "") out.push({ type: "text", value: text });
  }
  // Leading and trailing breaks carry no text.
  while (out[0]?.type === "element" && out[0].tagName === "br") out.shift();
  while (out.at(-1)?.type === "element" && (out.at(-1) as Element).tagName === "br") out.pop();
  return out;
}

/**
 * A rehype step for the Docs reader (MET-1069): each raw HTML node becomes its text and its
 * images. A block of HTML at the top level becomes one paragraph, so its text keeps the
 * reader's rhythm; inline HTML stays inline.
 */
function rehypeHtmlText() {
  return (tree: Root) => {
    const visit = (node: Root | Element) => {
      const next: Array<Root["children"][number]> = [];
      for (const child of node.children) {
        if ((child as { type: string }).type === "raw") {
          const content = htmlContent((child as unknown as { value: string }).value);
          if (content.length === 0) continue;
          if (node.type === "root") {
            next.push({ type: "element", tagName: "p", properties: {}, children: content });
          } else next.push(...content);
          continue;
        }
        if (child.type === "element") visit(child);
        next.push(child);
      }
      node.children = next as typeof node.children;
    };
    visit(tree);
  };
}

/** The markdown text a refused link or image shows instead. */
const rawText = (node: Element | undefined): string | undefined => {
  const raw = node?.properties.dataRaw;
  return typeof raw === "string" ? raw : undefined;
};

/** GFM column alignment as a data attribute the stylesheet reads, never an inline style. */
const alignOf = (node: Element | undefined): string | undefined => {
  const align = node?.properties.align;
  return align === "left" || align === "center" || align === "right" ? align : undefined;
};

const LINK = "text-foreground underline underline-offset-4 hover:text-primary";

/** A table in its own scroll frame, labelled by its header cells. */
function TableFrame({ node, children }: { node: Element | undefined; children: ReactNode }) {
  const [ref, scrolls] = useScrolls<HTMLElement>();
  const head = node?.children.find(
    (c): c is Element => c.type === "element" && c.tagName === "thead",
  );
  const names: string[] = [];
  const collect = (el: Element) => {
    for (const c of el.children) {
      if (c.type !== "element") continue;
      if (c.tagName === "th") names.push(textOf(c).trim());
      else collect(c);
    }
  };
  if (head !== undefined) collect(head);
  const label = names.filter(Boolean).join(", ");
  return (
    // A labelled <section> is a region; it takes focus only when it scrolls.
    <section
      aria-label={label === "" ? "Table" : `Table: ${label}`}
      className="md-table"
      data-slot="markdown-table"
      ref={ref}
      tabIndex={scrolls ? 0 : undefined}
    >
      <table>{children}</table>
    </section>
  );
}

const COMPONENTS: Components = {
  a({ node, href, children }) {
    const url = href === undefined ? undefined : safeUrl(href);
    if (url === undefined) return <span>{rawText(node) ?? children}</span>;
    return (
      <a className={LINK} href={url} rel="noreferrer" target="_blank">
        {children}
      </a>
    );
  },
  // An image never loads (img-src is the page's own files): it is a link to its source.
  img({ node, src, alt }) {
    const url = typeof src === "string" ? safeUrl(src) : undefined;
    const raw = rawText(node);
    if (url === undefined && raw !== undefined) return <span>{raw}</span>;
    if (url === undefined) {
      // An image from HTML whose source is a repo path (MET-1069): its name in an image
      // chip, so the reader sees that a picture stands here.
      return (
        <span className="md-image" data-slot="markdown-image" title={src || undefined}>
          <ImageIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {alt || src || "image"}
        </span>
      );
    }
    return (
      <a className={LINK} href={url} rel="noreferrer" target="_blank">
        {alt || url}
      </a>
    );
  },
  input({ type, checked }) {
    if (type !== "checkbox") return null;
    return (
      <span className="md-task-check">
        <TaskCheck checked={checked === true} />
      </span>
    );
  },
  table({ node, children }) {
    return <TableFrame node={node}>{children}</TableFrame>;
  },
  th({ node, children }) {
    return (
      <th data-align={alignOf(node)}>
        <span className="md-cell">{children}</span>
      </th>
    );
  },
  td({ node, children }) {
    return (
      <td data-align={alignOf(node)}>
        <span className="md-cell">{children}</span>
      </td>
    );
  },
  pre({ node, children }) {
    const code = node?.children.find(
      (c): c is Element => c.type === "element" && c.tagName === "code",
    );
    const language = languageOf(code);
    const raw = code === undefined ? "" : textOf(code).replace(/\n$/, "");
    const closed = node?.properties.dataFence !== "open";
    if (language === "mermaid" && closed && node?.properties.dataStreaming !== true) {
      return <MermaidBlock source={raw}>{children}</MermaidBlock>;
    }
    return (
      <CodeBlock language={language} source={raw}>
        {children}
      </CodeBlock>
    );
  },
};

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/** The component map with the Docs reader's links and heading slugs, when it asks for them. */
function componentsFor(options: MarkdownOptions): Components {
  const { link, headingSlug } = options;
  if (link === undefined && headingSlug === undefined) return COMPONENTS;
  const out: Components = { ...COMPONENTS };
  if (link !== undefined) out.a = ({ href, children }) => link(href ?? "", children);
  if (headingSlug !== undefined) {
    // A repeated heading gets -1, -2, as GitHub numbers them.
    const seen = new Map<string, number>();
    for (const Tag of HEADINGS) {
      out[Tag] = ({ node, children }) => {
        const base = headingSlug(node === undefined ? "" : textOf(node));
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        return <Tag data-heading={n === 0 ? base : `${base}-${n}`}>{children}</Tag>;
      };
    }
  }
  return out;
}

/**
 * Renders markdown as React elements in one container. Pass `{ streaming: true }` for the
 * chat's live entry. Returns null for blank text.
 */
export function renderMarkdown(source: string, options: MarkdownOptions = {}): ReactNode {
  if (source.trim() === "") return null;
  const streaming = options.streaming === true;
  return (
    <div className="md" data-slot="markdown">
      <ReactMarkdown
        components={componentsFor(options)}
        rehypePlugins={[
          ...(options.htmlText === true ? [rehypeHtmlText] : []),
          [rehypeSourceFacts, { source, streaming }],
          [rehypeHighlight, { languages: LANGUAGES, detect: false }],
        ]}
        remarkPlugins={[remarkGfm]}
        skipHtml={false}
        // With its own link renderer the reader sees each raw href; an image still opens
        // only through safeUrl in the img component.
        urlTransform={options.link === undefined ? (url) => safeUrl(url) ?? "" : (url) => url}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}

/**
 * One message's markdown, parsed once per text (MET-1025). The thread renders assistant
 * replies, reasoning blocks and compaction summaries through it: a re-render with the same
 * text reuses the parsed tree, and a streaming reply parses again only when its text grows.
 */
export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  link,
  headingSlug,
  htmlText = false,
}: {
  text: string;
  streaming?: boolean;
  link?: MarkdownLink | undefined;
  headingSlug?: ((text: string) => string) | undefined;
  /** See {@link MarkdownOptions.htmlText}. */
  htmlText?: boolean;
}) {
  return useMemo(
    () =>
      renderMarkdown(
        text,
        streaming || link !== undefined || headingSlug !== undefined || htmlText
          ? { streaming, link, headingSlug, htmlText }
          : undefined,
      ),
    [text, streaming, link, headingSlug, htmlText],
  );
});
