// The block components of the markdown renderer (MET-377): a code block with its language
// and a copy button, and a Mermaid diagram.
//
// Mermaid loads with a dynamic import, only for a closed mermaid fence in a final message,
// so it stays in its own chunk. It runs in strict mode with no HTML labels. Its SVG shows
// as an <img> with a data: URL (img-src allows data:), so the SVG runs no script, keeps its
// own <style>, and never enters the page's DOM. The transient render container takes only
// CSSOM style assignments, which the page CSP allows (D-025, D-081).
import { CheckIcon, CopyIcon, TriangleAlertIcon } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "../components/ui/button.tsx";

/** How long the copy button says Copied (or Copy failed). */
const COPIED_MS = 1500;

type CopyState = "idle" | "copied" | "failed";

function CopyButton({ source }: { source: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (next: CopyState) => {
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), COPIED_MS);
  };
  const copy = async () => {
    try {
      if (navigator.clipboard === undefined) throw new Error("No clipboard");
      await navigator.clipboard.writeText(source);
      show("copied");
    } catch {
      show("failed");
    }
  };
  return (
    <>
      <Button
        aria-label="Copy code"
        className="md-copy"
        data-slot="code-copy"
        data-state={state}
        onClick={() => void copy()}
        size="xs"
        type="button"
        variant="ghost-muted"
      >
        {state === "copied" ? (
          <CheckIcon aria-hidden="true" />
        ) : state === "failed" ? (
          <TriangleAlertIcon aria-hidden="true" />
        ) : (
          <CopyIcon aria-hidden="true" />
        )}
        {/* The hidden sizer keeps the width of "Copied", so the button never shifts. */}
        <span className="md-copy-label">
          <span data-slot="code-copy-label">
            {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
          </span>
          <span aria-hidden="true" className="md-copy-sizer">
            Copied
          </span>
        </span>
      </Button>
      <span aria-live="polite" className="sr-only" role="status">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : ""}
      </span>
    </>
  );
}

/** The frame every code block and diagram shares: a header with the language and Copy. */
function BlockFrame({
  language,
  source,
  slot,
  children,
  note,
}: {
  language: string | undefined;
  source: string;
  slot: string;
  children: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="md-code" data-slot={slot}>
      <div className="md-code-head">
        <span className="md-code-lang" data-slot="code-language">
          {language ?? "text"}
        </span>
        <CopyButton source={source} />
      </div>
      {children}
      {note}
    </div>
  );
}

/**
 * True while the element is wider inside than its box, so it scrolls sideways. A block that
 * does not scroll takes no tab stop; one that does is reachable by keyboard (D-072).
 */
export function useScrolls<T extends HTMLElement>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const measure = () => setScrolls(el.scrollWidth > el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  });
  return [ref, scrolls];
}

/** A fenced code block: the highlighted <code> from the renderer, in a <pre> that scrolls
 *  sideways inside itself, so the thread never does. */
export function CodeBlock({
  language,
  source,
  children,
  note,
}: {
  language: string | undefined;
  source: string;
  children: ReactNode;
  note?: ReactNode;
}): ReactNode {
  const [ref, scrolls] = useScrolls<HTMLPreElement>();
  return (
    <BlockFrame language={language} note={note} slot="markdown-code" source={source}>
      <pre ref={ref} tabIndex={scrolls ? 0 : undefined}>
        {children}
      </pre>
    </BlockFrame>
  );
}

/** True while <html> has the dark class (hooks/useTheme.ts sets it). */
function useDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => {
    const root = document.documentElement;
    const update = () => setDark(root.classList.contains("dark"));
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    update();
    return () => observer.disconnect();
  }, []);
  return dark;
}

/** Studio tokens the diagram reads, with sRGB fallbacks for when no canvas can resolve
 *  them. Mermaid derives its shades from hex colours, not from oklch(). */
const TOKENS = {
  surface: ["--surface", "#1d1b18", "#ffffff"],
  raised: ["--raised", "#262420", "#f8f9fc"],
  hover: ["--hover", "#2f2c28", "#e6e9f0"],
  line: ["--line", "#36332e", "#d9dde5"],
  lineStrong: ["--line-strong", "#504c45", "#bcc2cd"],
  fg: ["--fg", "#f2f0eb", "#151b28"],
  fg2: ["--fg-2", "#c3bfb7", "#454c5c"],
} as const;

type Palette = Record<keyof typeof TOKENS, string>;

const hex = (n: number) => n.toString(16).padStart(2, "0");

/** Resolves each token to #rrggbb by painting one pixel; falls back when there is no 2D canvas. */
function palette(dark: boolean): Palette {
  const style = getComputedStyle(document.documentElement);
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    ctx = null;
  }
  const out = {} as Palette;
  for (const [key, [name, darkHex, lightHex]] of Object.entries(TOKENS) as Array<
    [keyof typeof TOKENS, readonly [string, string, string]]
  >) {
    const fallback = dark ? darkHex : lightHex;
    const value = style.getPropertyValue(name).trim();
    if (ctx === null || value === "") {
      out[key] = fallback;
      continue;
    }
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = fallback;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
    out[key] = `#${hex(r)}${hex(g)}${hex(b)}`;
  }
  return out;
}

/** A system face: the <img> cannot load the page's fonts, so the diagram is measured and
 *  drawn in the same face. */
const DIAGRAM_FONT = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';

const DIAGRAM_SIZE = "14px";

function mermaidConfig(dark: boolean) {
  const p = palette(dark);
  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    htmlLabels: false,
    flowchart: {
      htmlLabels: false,
      useMaxWidth: false,
      nodeSpacing: 24,
      rankSpacing: 32,
      padding: 8,
    },
    theme: "base" as const,
    fontFamily: DIAGRAM_FONT,
    darkMode: dark,
    themeVariables: {
      darkMode: dark,
      // Mermaid draws a grey drop shadow on each node by default: a halo in dark.
      dropShadow: "none",
      background: p.surface,
      fontFamily: DIAGRAM_FONT,
      fontSize: DIAGRAM_SIZE,
      primaryColor: p.raised,
      primaryTextColor: p.fg,
      primaryBorderColor: p.lineStrong,
      secondaryColor: p.hover,
      secondaryTextColor: p.fg,
      secondaryBorderColor: p.lineStrong,
      tertiaryColor: p.surface,
      tertiaryTextColor: p.fg,
      tertiaryBorderColor: p.line,
      mainBkg: p.raised,
      nodeBorder: p.lineStrong,
      nodeTextColor: p.fg,
      lineColor: p.fg2,
      textColor: p.fg,
      titleColor: p.fg,
      clusterBkg: p.surface,
      clusterBorder: p.line,
      edgeLabelBackground: p.surface,
      noteBkgColor: p.hover,
      noteTextColor: p.fg,
      noteBorderColor: p.lineStrong,
      actorBkg: p.raised,
      actorBorder: p.lineStrong,
      actorTextColor: p.fg,
      actorLineColor: p.lineStrong,
      signalColor: p.fg2,
      signalTextColor: p.fg,
      labelBoxBkgColor: p.raised,
      labelBoxBorderColor: p.lineStrong,
      labelTextColor: p.fg,
    },
  };
}

/** The attribute of the empty <desc> that stands in for a diagram's <style> while it
 *  draws. Not a <g>: mermaid draws into the first <g> of the SVG. */
const SHEET_SLOT = "data-diagram-sheet";

/**
 * Runs one mermaid render with the page's CSP left intact (D-081). The CSP refuses a style
 * attribute and an inline <style> element, and mermaid writes both while it draws. For the
 * length of the render:
 * - a style attribute becomes the same declarations through CSSOM (`style.cssText`), which
 *   the CSP allows;
 * - a <style> element bound for the render box never enters the page: an empty <desc> takes
 *   its place, and its text goes to `sheets`. svgDataUrl puts it back into the SVG string.
 * The box carries the diagram's font and size, so labels measure the same without the
 * sheet. Every patch comes off in `finally`.
 */
async function withCssomOnly<T>(
  box: HTMLElement,
  run: () => Promise<T>,
): Promise<{ result: T; sheets: string[] }> {
  const element = Element.prototype;
  const node = Node.prototype;
  const setAttribute = element.setAttribute;
  const appendChild = node.appendChild;
  const insertBefore = node.insertBefore;
  const sheets: string[] = [];
  const inBox = (target: Node) => target === box || box.contains(target);
  const standIn = <N extends Node>(child: N, parent: Node): N => {
    if (!(child instanceof Element) || child.localName !== "style" || !inBox(parent)) {
      return child;
    }
    const slot = document.createElementNS("http://www.w3.org/2000/svg", "desc");
    setAttribute.call(slot, SHEET_SLOT, String(sheets.length));
    sheets.push(child.textContent ?? "");
    return slot as unknown as N;
  };
  // A DOM that writes cssText back through setAttribute (happy-dom) must not loop.
  let inCssText = false;
  element.setAttribute = function (this: Element, name: string, value: string) {
    if (
      !inCssText &&
      name.toLowerCase() === "style" &&
      (this instanceof HTMLElement || this instanceof SVGElement) &&
      (!this.isConnected || inBox(this))
    ) {
      inCssText = true;
      try {
        this.style.cssText = String(value);
      } finally {
        inCssText = false;
      }
      return;
    }
    setAttribute.call(this, name, value);
  };
  node.appendChild = function <N extends Node>(this: Node, child: N): N {
    appendChild.call(this, standIn(child, this));
    return child;
  };
  node.insertBefore = function <N extends Node>(this: Node, child: N, ref: Node | null): N {
    insertBefore.call(this, standIn(child, this), ref);
    return child;
  };
  try {
    return { result: await run(), sheets };
  } finally {
    element.setAttribute = setAttribute;
    node.appendChild = appendChild;
    node.insertBefore = insertBefore;
  }
}

/** Gives the SVG a fixed size from its viewBox, so the <img> has an intrinsic size and
 *  scales down to fit; puts each held sheet back as a <style>; returns a data: URL. */
export function svgDataUrl(svg: string, sheets: readonly string[] = []): string {
  const sized = svg.replace(/<svg\b[^>]*>/, (tag) => {
    const box = /viewBox="([\d.\-\s]+)"/.exec(tag)?.[1]?.trim().split(/\s+/).map(Number);
    if (box === undefined || box.length !== 4) return tag;
    const [, , w = 0, h = 0] = box;
    return tag
      .replace(/\swidth="[^"]*"/, "")
      .replace(/\sheight="[^"]*"/, "")
      .replace(/\sstyle="[^"]*"/, "")
      .replace(/^<svg/, `<svg width="${Math.ceil(w)}" height="${Math.ceil(h)}"`);
  });
  const styled = sized.replace(
    new RegExp(`<desc ${SHEET_SLOT}="(\\d+)"\\s*(?:/>|></desc>)`, "g"),
    (_, index: string) => {
      const css = (sheets[Number(index)] ?? "").replaceAll("]]>", "]]]]><![CDATA[>");
      return `<style><![CDATA[${css}]]></style>`;
    },
  );
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(styled)}`;
}

let renders: Promise<unknown> = Promise.resolve();
let renderCount = 0;

/** Renders one diagram. Mermaid's config is global, so renders run one at a time. */
function renderDiagram(source: string, dark: boolean): Promise<string> {
  const run = async () => {
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize(mermaidConfig(dark));
    await mermaid.parse(source);
    renderCount += 1;
    const id = `md-diagram-${renderCount}`;
    // Off screen but laid out, so mermaid can measure its labels. CSSOM only (D-081).
    const box = document.createElement("div");
    box.style.position = "fixed";
    box.style.left = "-10000px";
    box.style.top = "0";
    box.style.width = "1200px";
    box.style.visibility = "hidden";
    box.style.fontFamily = DIAGRAM_FONT;
    box.style.fontSize = DIAGRAM_SIZE;
    box.setAttribute("aria-hidden", "true");
    box.setAttribute("data-diagram-box", "");
    document.body.append(box);
    try {
      const { result, sheets } = await withCssomOnly(box, () => mermaid.render(id, source, box));
      return svgDataUrl(result.svg, sheets);
    } finally {
      box.remove();
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    }
  };
  const next = renders.then(run, run);
  renders = next.catch(() => undefined);
  return next;
}

/** The first line of an error, short enough for one note line. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const lines = text.split("\n").map((line) => line.trim());
  const first = (lines.find((line) => line !== "") ?? "unknown error").replace(/:$/, "");
  // A mermaid parse error puts what it expected on a later line: keep that, it is the reason.
  const expecting = lines.find((line) => /^Expecting\b/.test(line));
  // Keep the first three expected tokens: the full list runs to dozens.
  const tokens = expecting?.split(/,\s*/) ?? [];
  const short = tokens.length > 3 ? `${tokens.slice(0, 3).join(", ")}, …` : expecting;
  const line = short === undefined ? first : `${first}. ${short}`;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

type DiagramState =
  | { kind: "loading" }
  | { kind: "ready"; url: string }
  | { kind: "error"; reason: string };

/**
 * A closed mermaid fence in a final message. It draws the diagram in a box with a fixed
 * minimum height; a theme change draws it again and keeps the old one until the new one is
 * ready. A parse or render error shows the source as code with one note line.
 */
export function MermaidBlock({
  source,
  children,
}: {
  source: string;
  children: ReactNode;
}): ReactNode {
  const dark = useDark();
  const descId = useId();
  const [box, scrolls] = useScrolls<HTMLDivElement>();
  const [state, setState] = useState<DiagramState>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    renderDiagram(source, dark).then(
      (url) => live && setState({ kind: "ready", url }),
      (error: unknown) => live && setState({ kind: "error", reason: reasonOf(error) }),
    );
    return () => {
      live = false;
    };
  }, [source, dark]);

  if (state.kind === "error") {
    return (
      <CodeBlock
        language="mermaid"
        note={
          <div className="md-code-note" data-slot="diagram-error">
            Diagram could not render: {state.reason}
          </div>
        }
        source={source}
      >
        {children}
      </CodeBlock>
    );
  }
  const title = source.split("\n")[0]?.trim() || "mermaid";
  return (
    <BlockFrame language="mermaid" slot="markdown-diagram" source={source}>
      <div
        aria-busy={state.kind === "loading"}
        className="md-diagram"
        ref={box}
        tabIndex={scrolls ? 0 : undefined}
      >
        {state.kind === "ready" ? (
          <>
            <img alt={`Diagram: ${title}`} aria-describedby={descId} src={state.url} />
            <pre className="sr-only" id={descId}>
              {source}
            </pre>
          </>
        ) : (
          <span className="md-diagram-wait">Drawing the diagram</span>
        )}
      </div>
    </BlockFrame>
  );
}
