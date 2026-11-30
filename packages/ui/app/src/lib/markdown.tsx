// A small markdown renderer for the detail pane (MET-311): headings, paragraphs, lists,
// read-only task-list checkboxes, fenced code blocks, inline code, bold, italic and links.
// It turns markdown into React elements, so React escapes the text: raw HTML shows as
// text, and no dangerouslySetInnerHTML runs anywhere. Links are http and https only
// (rel="noreferrer", target="_blank"); the page CSP stays as it is (D-025).
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn.ts";

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const FENCE = /^\s*```\s*(\S*)\s*$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
// Inline, one pass: code, bold, italic and links, longest first so ** never reads as *.
const INLINE =
  /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(_[^_\s][^_]*_)|(\[([^\]]+)\]\(([^)\s]+)\))/g;

/** Only http and https open; anything else shows as its text. */
function safeHref(url: string): string | undefined {
  return /^https?:\/\//i.test(url) ? url : undefined;
}

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  INLINE.lastIndex = 0;
  for (;;) {
    match = INLINE.exec(text);
    if (match === null) break;
    const [
      token,
      codeToken,
      boldStar,
      boldUnder,
      italicStar,
      italicUnder,
      link,
      linkText,
      linkUrl,
    ] = match;
    if (token === undefined) break;
    if (match.index > last) out.push(text.slice(last, match.index));
    const key = `${keyBase}-${out.length}`;
    if (codeToken !== undefined) {
      out.push(
        <code className="rounded-sm border bg-muted/60 px-1 font-mono text-[0.85em]" key={key}>
          {codeToken.slice(1, -1)}
        </code>,
      );
    } else if (boldStar !== undefined) {
      out.push(
        <strong className="font-semibold" key={key}>
          {boldStar.slice(2, -2)}
        </strong>,
      );
    } else if (boldUnder !== undefined) {
      out.push(
        <strong className="font-semibold" key={key}>
          {boldUnder.slice(2, -2)}
        </strong>,
      );
    } else if (italicStar !== undefined) {
      out.push(<em key={key}>{italicStar.slice(1, -1)}</em>);
    } else if (italicUnder !== undefined) {
      out.push(<em key={key}>{italicUnder.slice(1, -1)}</em>);
    } else if (link !== undefined) {
      const href = safeHref(linkUrl ?? "");
      if (href === undefined) {
        out.push(`${linkText} (${linkUrl})`);
      } else {
        out.push(
          <a
            className="text-foreground underline underline-offset-4 hover:text-primary"
            href={href}
            key={key}
            rel="noreferrer"
            target="_blank"
          >
            {linkText}
          </a>,
        );
      }
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** One read-only task-list checkbox: the pane never toggles it; Linear owns the state. */
export function TaskCheck({ checked }: { checked: boolean }): ReactNode {
  return (
    <span
      aria-hidden={undefined}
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

/**
 * Renders markdown as React elements. Unknown block lines become paragraph text, so raw
 * HTML (`<script>`, an `<img>`) never runs: it is text like any other.
 */
export function renderMarkdown(source: string): ReactNode {
  if (source.trim() === "") return null;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = FENCE.exec(line);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1; // The closing fence.
      blocks.push(
        <pre
          className="overflow-x-auto rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-xs leading-relaxed"
          data-slot="markdown-code"
          key={key++}
        >
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      blocks.push(
        <Tag
          className={cn(
            level <= 2 ? "font-semibold" : "font-medium",
            "text-sm leading-snug text-pretty",
          )}
          key={key++}
        >
          {inline(heading[2] ?? "", `h${key}`)}
        </Tag>,
      );
      i += 1;
      continue;
    }
    const firstBullet = BULLET.exec(line);
    const firstOrdered = ORDERED.exec(line);
    if (firstBullet || firstOrdered) {
      const orderedList = firstOrdered !== null;
      // Each item is its bullet line plus the lines that lazily continue it.
      const rawItems: string[][] = [];
      while (i < lines.length) {
        const raw = lines[i] ?? "";
        const itemMatch = orderedList ? ORDERED.exec(raw) : BULLET.exec(raw);
        if (itemMatch) {
          rawItems.push([itemMatch[1] ?? ""]);
        } else if (raw.trim() === "" || FENCE.test(raw) || HEADING.test(raw)) {
          break; // A blank line, a fence or a heading ends the list.
        } else {
          rawItems.at(-1)?.push(raw.trim());
        }
        i += 1;
      }
      const List = orderedList ? "ol" : "ul";
      blocks.push(
        <List
          className={cn("flex flex-col gap-1 ps-5", orderedList ? "list-decimal" : "list-disc")}
          key={key++}
        >
          {rawItems.map((rawItem) => {
            const text = rawItem.join(" ");
            const task = TASK.exec(text);
            const itemKey = key++;
            return (
              <li className="leading-relaxed" key={itemKey}>
                {task ? (
                  <span className="flex items-start gap-1.5">
                    <TaskCheck checked={task[1] !== " "} />
                    <span>{inline(task[2] ?? "", `t${itemKey}`)}</span>
                  </span>
                ) : (
                  inline(text, `l${itemKey}`)
                )}
              </li>
            );
          })}
        </List>,
      );
      continue;
    }
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    // A paragraph: the lines up to the next blank, fence, heading or list, joined with
    // the space a soft break stands for.
    const paragraph: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (
        next.trim() === "" ||
        FENCE.test(next) ||
        HEADING.test(next) ||
        BULLET.test(next) ||
        ORDERED.test(next)
      ) {
        break;
      }
      paragraph.push(next);
      i += 1;
    }
    blocks.push(
      <p className="text-pretty leading-relaxed" key={key++}>
        {inline(paragraph.join(" "), `p${key}`)}
      </p>,
    );
  }
  return <div className="flex flex-col gap-2 text-sm">{blocks}</div>;
}
