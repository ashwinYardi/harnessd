// The markdown renderer's tests (MET-311). They run under vitest (the repo's runner for
// JSX tests), and render through react-dom/server, so no DOM is needed to assert the HTML.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown.tsx";

const markup = (source: string): string => renderToStaticMarkup(renderMarkdown(source) ?? null);

describe("the markdown renderer", () => {
  it("renders headings, paragraphs and soft breaks", () => {
    const out = markup("# Plan\n\nFirst line\nsecond line.");
    expect(out).toMatch(/<h1[^>]*>.?Plan<\/h1>/);
    expect(out).toMatch(/<p[^>]*>First line second line\.<\/p>/);
  });

  it("renders bullets, ordered lists and read-only task checkboxes", () => {
    const out = markup("- one\n- two\n\n1. first\n2. second\n\n- [x] done\n- [ ] to do");
    expect(out).toMatch(/<ul[^>]*><li[^>]*>one<\/li><li[^>]*>two<\/li><\/ul>/);
    expect(out).toMatch(/<ol[^>]*><li[^>]*>first<\/li><li[^>]*>second<\/li><\/ol>/);
    expect(out).toMatch(/aria-label="checked"/);
    expect(out).toMatch(/aria-label="not checked"/);
    expect(out).not.toMatch(/type="checkbox"/);
  });

  it("renders inline code, bold, italic and code fences", () => {
    const out = markup("Use `pnpm test` and **bold** and *soft*.\n\n```\nconst x = 1;\n```");
    expect(out).toMatch(/<code[^>]*>pnpm test<\/code>/);
    expect(out).toMatch(/<strong[^>]*>bold<\/strong>/);
    expect(out).toMatch(/<em>soft<\/em>/);
    expect(out).toMatch(/<pre[^>]*><code>const x = 1;<\/code><\/pre>/);
  });

  it("opens http and https links only, with noreferrer and a new tab", () => {
    const out = markup("[docs](https://linear.app/docs) and [local](http://127.0.0.1:4747)");
    expect(out).toMatch(
      /<a [^>]*href="https:\/\/linear\.app\/docs"[^>]*rel="noreferrer"[^>]*target="_blank"/,
    );
    expect(out).toMatch(/href="http:\/\/127\.0\.0\.1:4747"/);
  });

  it("shows a javascript: link as text and never makes it an anchor", () => {
    const out = markup("[click](javascript:alert(1))");
    expect(out).not.toMatch(/<a /);
    expect(out).toMatch(/javascript:alert\(1\)/);
  });

  it("shows raw HTML as text, so a script tag never runs", () => {
    const out = markup('<script>alert("x")</script>');
    expect(out).not.toMatch(/<script>/);
    expect(out).toMatch(/&lt;script&gt;/);
    expect(out).toMatch(/alert\(&quot;x&quot;\)|alert\("x"\)/);
  });

  it("shows an img tag as text too", () => {
    const out = markup("<img src=x onerror=alert(1)>");
    expect(out).not.toMatch(/<img/);
    expect(out).toMatch(/&lt;img/);
  });

  it("renders nothing for empty markdown", () => {
    expect(markup("")).toBe("");
    expect(markup("   \n  ")).toBe("");
  });
});
