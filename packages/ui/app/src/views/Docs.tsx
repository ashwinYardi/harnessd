// The Docs view (MET-1045): the Project's repo docs and its vault as one keyboard tree,
// a rendered reader and a search. Read-only: it never edits, creates or deletes a doc.
// The open doc lives in the hash (#/docs/<root>/<path>?h=<heading>), so a link is
// shareable and Back works. No live updates: it reads again when the view opens, when
// the Project changes and on R.
//
//   wide (768 px and up)            phone (390 px)
//   +-- 280 px rail --+-- reader --+   one pane at a time:
//   | search  [/]     | path chip  |   tree + search  --Enter-->  reader
//   | tree or hits    | frontmatter|   reader  --Back control-->  tree
//   +-----------------+------------+
import type { DocsFileBody, DocsSearchHit, DocsTree } from "@harnessd/shared";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderGit2Icon,
  FolderIcon,
  NotebookTabsIcon,
  RotateCwIcon,
  SearchIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError, request } from "../api.ts";
import { KeyHint } from "../components/studio/panel.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Kbd } from "../components/ui/kbd.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { cn } from "../lib/cn.ts";
import {
  ancestorKeys,
  docsHashPath,
  type LinkContext,
  parseDocsHash,
  resolveDocLink,
  rootFiles,
  rootKey,
  SEARCH_DEBOUNCE_MS,
  slugify,
  splitFrontmatter,
  type TreeRow,
  treeRows,
  wikiToLinks,
} from "../lib/docs.ts";
import { Markdown } from "../lib/markdown.tsx";
import { projectPath } from "../lib/projects.ts";
import { hashProject, projectHref, type ShellContext } from "../lib/route.ts";
import { isTypingTarget } from "../lib/shortcut.ts";
import { ReadFault, StateNote } from "./common.tsx";

type Load<T> =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: T };

/** The two panes share one width from 768 px; below it, one pane shows at a time. */
const WIDE_QUERY = "(min-width: 768px)";
/** A doc read slower than this swaps the last doc for a skeleton. */
const SLOW_READ_MS = 150;

/** The key that moves focus between the tree and the reader. */
export const PANE_KEY = ".";

const LINK = "text-foreground underline underline-offset-4 hover:text-primary";

/** A failure as one sentence (MET-1069): a capital first letter and one end mark. */
const messageOf = (error: unknown) => {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  const capital = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
};

/** The address of a doc in the Docs view, under the Project the address names now. */
function docsHref(root?: string, path?: string, heading?: string): string {
  return projectHref(`#${docsHashPath(root, path, heading)}`, hashProject(location.hash));
}

function useWide(): boolean {
  const query = () => (typeof matchMedia === "function" ? matchMedia(WIDE_QUERY).matches : true);
  const [wide, setWide] = useState(query);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia(WIDE_QUERY);
    const onChange = () => setWide(media.matches);
    onChange();
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);
  return wide;
}

/** The doc the hash opens, kept in step with Back and Forward. */
function useOpenDoc() {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const onHash = () => setHash(location.hash);
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  const open = useMemo(() => parseDocsHash(hash), [hash]);
  /** Fixes the address in place, with no history entry: the first doc on a wide screen. */
  const replace = useCallback((root: string, path: string) => {
    history.replaceState(history.state, "", docsHref(root, path));
    setHash(location.hash);
  }, []);
  return { open, replace };
}

/** The doc a wide screen opens first: the working repo's README, else its first doc. */
function firstDoc(tree: DocsTree): { root: string; path: string } | undefined {
  for (const root of tree.roots) {
    const readme = root.files.find((f) => /^readme\.mdx?$/i.test(f.path));
    const pick = readme ?? root.files[0];
    if (pick !== undefined) return { root: root.id, path: pick.path };
  }
  return undefined;
}

/** The word chip of an uncommitted doc: a dashed outline and the word, never colour alone. */
function LocalChip({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-sm border border-muted-foreground/60 border-dashed px-1 font-mono text-2xs text-muted-foreground leading-4",
        className,
      )}
      data-slot="docs-local"
      title="Not committed: untracked, added or modified in git"
    >
      local
    </span>
  );
}

/** A line with a still lamp: a hollow one for a note, the cue lamp for a failure. */
function NoteLine({
  children,
  tone,
  slot,
  title,
}: {
  children: ReactNode;
  tone: "note" | "error";
  slot: string;
  title?: string | undefined;
}) {
  return (
    <p
      className="flex items-start gap-2 px-1 text-muted-foreground text-xs leading-relaxed"
      data-slot={slot}
      title={title}
    >
      <span
        aria-hidden="true"
        className={cn(
          "mt-[calc((1lh-0.5rem)/2)] inline-block size-2 shrink-0 rounded-full",
          tone === "error" ? "bg-error" : "border border-muted-foreground",
        )}
      />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/**
 * A failed docs read (MET-1069): the neutral read fault with its state word and Retry. A
 * failed read is not needs you or blocked, so it is never cue red (DESIGN.md).
 */
function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <ReadFault compact onRetry={onRetry} text={message} word="Not read" />;
}

const TreeSkeleton = () => (
  <ul aria-hidden="true" className="grid gap-1 px-1" data-slot="docs-tree-skeleton">
    {[40, 72, 56, 64, 36, 60].map((width, index) => (
      <li className={cn("flex items-center gap-2 py-1.5", index % 3 !== 0 && "pl-5")} key={width}>
        <Skeleton className="size-3.5 shrink-0" />
        <Skeleton className="h-3" style={{ width: `${width}%` }} />
      </li>
    ))}
  </ul>
);

function RowIcon({ row }: { row: TreeRow }) {
  const cls = "size-4 shrink-0 text-muted-foreground";
  if (row.kind === "root") {
    return row.rootKind === "vault" ? (
      <NotebookTabsIcon aria-hidden="true" className={cls} />
    ) : (
      <FolderGit2Icon aria-hidden="true" className={cls} />
    );
  }
  if (row.kind === "folder") return <FolderIcon aria-hidden="true" className={cls} />;
  return <FileTextIcon aria-hidden="true" className={cls} />;
}

/** One tree row. Roots and folders carry a chevron that turns as they open. */
function TreeItem({
  row,
  active,
  selected,
  onActivate,
  onOpen,
  itemRef,
}: {
  row: TreeRow;
  active: boolean;
  selected: boolean;
  onActivate: () => void;
  onOpen: () => void;
  itemRef: (el: HTMLDivElement | null) => void;
}) {
  const branch = row.kind === "root" || row.kind === "folder";
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the tree owns the keys (onTreeKey), one roving row at a time
    <div
      aria-expanded={branch ? row.expanded === true : undefined}
      aria-level={row.level}
      aria-selected={row.kind === "file" ? selected : undefined}
      className={cn(
        "group/row flex min-w-0 cursor-default items-center gap-1.5 rounded-lg border border-transparent py-1.5 pr-2 pl-[calc(var(--level)*var(--space-3)-var(--space-1))] text-sm outline-none [transition:background-color_var(--dur-hover)_var(--ease-out),border-color_var(--dur-hover)_var(--ease-out),box-shadow_var(--dur-hover)_var(--ease-out)] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none pointer-coarse:min-h-11",
        selected && "border-border bg-muted shadow-[var(--shadow-1)] hover:bg-muted",
        row.kind === "root" && "mt-2 first:mt-0",
      )}
      data-key={row.key}
      data-slot="docs-row"
      onClick={() => {
        onActivate();
        onOpen();
      }}
      onFocus={onActivate}
      ref={itemRef}
      role="treeitem"
      style={{ "--level": row.level } as React.CSSProperties}
      tabIndex={active ? 0 : -1}
      // The full title and its path on hover (MET-1069); focus wraps the label below.
      title={row.kind === "file" ? `${row.label}\n${row.path}` : row.label}
    >
      {branch ? (
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--dur-base) ease-(--ease-out) motion-reduce:transition-none",
            row.expanded && "rotate-90",
          )}
        />
      ) : (
        <span aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <RowIcon row={row} />
      <span
        className={cn(
          // A cut title shows in full while its row has keyboard focus (MET-1069).
          "min-w-0 flex-1 truncate group-focus-visible/row:whitespace-normal group-focus-visible/row:[overflow-wrap:anywhere]",
          row.kind === "root" ? "studio-station text-foreground" : "text-foreground/90",
          selected && "font-semibold text-foreground",
        )}
        data-slot="docs-row-label"
      >
        {row.label}
      </span>
      {row.local && <LocalChip />}
      {row.truncated && (
        <span
          className="shrink-0 text-muted-foreground text-xs tabular-nums"
          title="The daemon lists the first 5,000 files of a root"
        >
          5,000+
        </span>
      )}
    </div>
  );
}

/** The search hits in place of the tree. The input keeps focus; Up and Down pick a hit. */
function Hits({
  id,
  query,
  hits,
  active,
  onOpen,
  onRetry,
}: {
  id: string;
  query: string;
  hits: Load<DocsSearchHit[]>;
  active: number;
  onOpen: (hit: DocsSearchHit) => void;
  onRetry: () => void;
}) {
  if (hits.kind === "error") return <ReadError message={hits.message} onRetry={onRetry} />;
  if (hits.kind === "ready" && hits.data.length === 0) {
    return (
      <NoteLine slot="docs-no-hits" tone="note">
        No doc matches {query}
      </NoteLine>
    );
  }
  const data = hits.kind === "ready" ? hits.data : [];
  return (
    <div
      aria-busy={hits.kind === "loading" || undefined}
      aria-label={`Docs that match ${query}`}
      className="grid gap-0.5"
      id={id}
      role="listbox"
      tabIndex={-1}
    >
      {hits.kind === "loading" && data.length === 0 && <TreeSkeleton />}
      {data.map((hit, index) => (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the search input owns the keys (aria-activedescendant)
        <div
          aria-selected={index === active}
          className={cn(
            "grid cursor-default gap-0.5 rounded-lg border border-transparent px-2.5 py-2 [transition:background-color_var(--dur-hover)_var(--ease-out)] hover:bg-accent motion-reduce:transition-none pointer-coarse:min-h-11",
            index === active && "border-border bg-muted shadow-[var(--shadow-1)] hover:bg-muted",
          )}
          data-slot="docs-hit"
          id={`${id}-${index}`}
          key={`${hit.root}/${hit.path}`}
          onClick={() => onOpen(hit)}
          role="option"
          tabIndex={-1}
        >
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className="min-w-0 flex-1 truncate font-medium text-sm"
              data-slot="docs-hit-title"
            >
              {hit.title}
            </span>
            <span className="shrink-0 text-muted-foreground text-xs">{hit.root}</span>
          </span>
          <span className="truncate font-mono text-2xs text-muted-foreground">{hit.path}</span>
          {hit.snippet !== "" && (
            <span className="line-clamp-2 text-muted-foreground text-xs leading-relaxed">
              {hit.snippet}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

/** The reader's header: where the doc lives, its local chip, and on a phone the way back. */
function ReaderHead({ body, onReload }: { body: DocsFileBody; onReload: () => void }) {
  const crumbs = body.path.split("/");
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-6 py-3 max-md:px-4">
      <a
        className="-ml-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-muted-foreground text-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:hidden pointer-coarse:min-h-11"
        data-slot="docs-back"
        href={docsHref()}
      >
        <ArrowLeftIcon aria-hidden="true" className="size-4" />
        Docs
      </a>
      <p className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 font-mono text-muted-foreground text-xs">
        <span className="text-foreground/80">{body.root}</span>
        {crumbs.map((part, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a path's segments are positional and may repeat
          <span className="flex min-w-0 items-center gap-x-1" key={index}>
            <span aria-hidden="true">/</span>
            <span className={cn("truncate", index === crumbs.length - 1 && "text-foreground")}>
              {part}
            </span>
          </span>
        ))}
      </p>
      {body.local && <LocalChip />}
      <Button
        aria-keyshortcuts="R"
        onClick={onReload}
        size="xs"
        title="Read the tree and this doc again"
        variant="ghost"
      >
        <RotateCwIcon aria-hidden="true" />
        Reload
        <KeyHint keys={["R"]} />
      </Button>
    </header>
  );
}

function Frontmatter({ fields }: { fields: Array<[string, string]> }) {
  if (fields.length === 0) return null;
  return (
    <dl
      className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs"
      data-slot="docs-frontmatter"
    >
      {fields.map(([key, value], index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: frontmatter pairs are positional; a key may repeat
        <div className="contents" key={index}>
          <dt className="text-muted-foreground">{key}</dt>
          <dd className="min-w-0 break-words text-foreground">{value === "" ? "—" : value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** True when the body has its own `# ` heading outside a code fence. */
function hasOwnTitle(body: string): boolean {
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && /^# +\S/.test(line)) return true;
  }
  return false;
}

export function Docs({ projects }: ShellContext) {
  const project = projects?.selected;
  const wide = useWide();
  const { open, replace } = useOpenDoc();
  const [tree, setTree] = useState<Load<DocsTree>>({ kind: "loading" });
  const [file, setFile] = useState<Load<DocsFileBody> | undefined>(undefined);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [asked, setAsked] = useState("");
  const [hits, setHits] = useState<Load<DocsSearchHit[]>>({ kind: "loading" });
  const [activeHit, setActiveHit] = useState(0);
  const [reloads, setReloads] = useState(0);
  const [searches, setSearches] = useState(0);
  const treeSeq = useRef(0);
  const fileSeq = useRef(0);
  const [busy, setBusy] = useState(false);
  const searchSeq = useRef(0);
  const rowEls = useRef(new Map<string, HTMLDivElement>());
  const searchRef = useRef<HTMLInputElement>(null);
  const readerRef = useRef<HTMLElement>(null);
  const hitsId = useId();
  const searching = query.trim() !== "";

  // The tree: on open, on a Project change and on R. Roots start open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads again on a Project change and on R
  useEffect(() => {
    const seq = ++treeSeq.current;
    setTree((t) => (t.kind === "ready" ? t : { kind: "loading" }));
    request<DocsTree>(projectPath("/api/docs")).then(
      (data) => {
        if (seq !== treeSeq.current) return;
        setTree({ kind: "ready", data });
        setExpanded((was) => {
          const next = new Set(was);
          if (was.size === 0) for (const root of data.roots) next.add(rootKey(root.id));
          return next;
        });
      },
      (error) => {
        if (seq === treeSeq.current) setTree({ kind: "error", message: messageOf(error) });
      },
    );
  }, [project, reloads]);

  // A new Project starts from its own roots.
  // biome-ignore lint/correctness/useExhaustiveDependencies: resets only on a Project change
  useEffect(() => {
    setExpanded(new Set());
    setActiveKey(undefined);
  }, [project]);

  // The open doc, read again on R.
  const openRoot = open?.root;
  const openPath = open?.path;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads again on a Project change and on R
  useEffect(() => {
    if (openRoot === undefined || openPath === undefined) {
      setFile(undefined);
      return;
    }
    const seq = ++fileSeq.current;
    // A doc switch keeps the last doc on screen; the skeleton shows only on a slow read.
    setFile((f) => (f?.kind === "ready" ? f : { kind: "loading" }));
    setBusy(true);
    const slow = setTimeout(() => {
      if (seq === fileSeq.current) setFile({ kind: "loading" });
    }, SLOW_READ_MS);
    const settle = () => {
      clearTimeout(slow);
      if (seq === fileSeq.current) setBusy(false);
    };
    const url = `/api/docs/file?root=${encodeURIComponent(openRoot)}&path=${encodeURIComponent(openPath)}`;
    request<DocsFileBody>(projectPath(url)).then(
      (data) => {
        settle();
        if (seq === fileSeq.current) setFile({ kind: "ready", data });
      },
      (error) => {
        settle();
        if (seq !== fileSeq.current) return;
        const message =
          error instanceof ApiError && error.status === 413
            ? `${openPath} is larger than 1 MiB, so the reader does not open it.`
            : messageOf(error);
        setFile({ kind: "error", message });
      },
    );
    return () => clearTimeout(slow);
  }, [openRoot, openPath, project, reloads]);

  // The opened doc shows in the tree: its root and folders open, its row active.
  useEffect(() => {
    if (openRoot === undefined || openPath === undefined) return;
    setExpanded((was) => {
      const keys = ancestorKeys(openRoot, openPath);
      if (keys.every((k) => was.has(k))) return was;
      return new Set([...was, ...keys]);
    });
    setActiveKey(`file:${openRoot}:${openPath}`);
  }, [openRoot, openPath]);

  // A wide screen shows a doc at once: the working repo's README when the hash names none.
  useEffect(() => {
    if (!wide || open !== undefined || tree.kind !== "ready") return;
    const pick = firstDoc(tree.data);
    if (pick !== undefined) replace(pick.root, pick.path);
  }, [wide, open, tree, replace]);

  // Search: debounced, and only the newest answer lands. Retry asks again for the same query.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a Project change or Retry asks again
  useEffect(() => {
    const q = query.trim();
    if (q === "") {
      searchSeq.current++;
      setAsked("");
      return;
    }
    const timer = setTimeout(() => {
      const seq = ++searchSeq.current;
      setHits((h) => (h.kind === "ready" ? h : { kind: "loading" }));
      request<{ hits: DocsSearchHit[] }>(
        projectPath(`/api/docs/search?q=${encodeURIComponent(q)}`),
      ).then(
        (data) => {
          if (seq !== searchSeq.current) return;
          setAsked(q);
          setHits({ kind: "ready", data: data.hits });
          setActiveHit(0);
        },
        (error) => {
          if (seq !== searchSeq.current) return;
          setAsked(q);
          setHits({ kind: "error", message: messageOf(error) });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, project, searches]);

  const rows = useMemo(
    () => (tree.kind === "ready" ? treeRows(tree.data, expanded) : []),
    [tree, expanded],
  );
  const walkable = useMemo(() => rows.filter((r) => r.kind !== "empty"), [rows]);
  const focusKey =
    activeKey !== undefined && walkable.some((r) => r.key === activeKey)
      ? activeKey
      : walkable[0]?.key;

  // A row may only mount on the next commit (the tree comes back after a search), so the
  // focus waits for it there.
  const pendingFocus = useRef<string | undefined>(undefined);
  const focusRow = useCallback((key: string | undefined) => {
    if (key === undefined) return;
    setActiveKey(key);
    const el = rowEls.current.get(key);
    if (el !== undefined) el.focus();
    else pendingFocus.current = key;
  }, []);
  useLayoutEffect(() => {
    const key = pendingFocus.current;
    if (key === undefined) return;
    const el = rowEls.current.get(key);
    if (el === undefined) return;
    pendingFocus.current = undefined;
    el.focus();
  });

  const toggle = useCallback((key: string, to?: boolean) => {
    setExpanded((was) => {
      const next = new Set(was);
      const open = to ?? !was.has(key);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const openDoc = useCallback((root: string, path: string) => {
    const href = docsHref(root, path);
    if (location.hash !== href) location.hash = href;
  }, []);

  const activate = useCallback(
    (row: TreeRow) => {
      if (row.kind === "file") openDoc(row.root, row.path);
      else if (row.kind === "root" || row.kind === "folder") toggle(row.key);
    },
    [openDoc, toggle],
  );

  const onTreeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const at = walkable.findIndex((r) => r.key === focusKey);
    const row = walkable[at];
    if (row === undefined) return;
    const branch = row.kind === "root" || row.kind === "folder";
    switch (event.key) {
      case "ArrowDown":
        focusRow(walkable[Math.min(walkable.length - 1, at + 1)]?.key);
        break;
      case "ArrowUp":
        focusRow(walkable[Math.max(0, at - 1)]?.key);
        break;
      case "Home":
        focusRow(walkable[0]?.key);
        break;
      case "End":
        focusRow(walkable.at(-1)?.key);
        break;
      case "ArrowRight":
        if (!branch) return;
        if (!row.expanded) toggle(row.key, true);
        else {
          const child = walkable[at + 1];
          if (child?.parent === row.key) focusRow(child.key);
        }
        break;
      case "ArrowLeft":
        if (branch && row.expanded) toggle(row.key, false);
        else if (row.parent !== undefined) focusRow(row.parent);
        break;
      case "Enter":
      case " ":
        activate(row);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const reload = useCallback(() => setReloads((n) => n + 1), []);

  const shownHits = hits.kind === "ready" ? hits.data : [];
  const openHit = useCallback((hit: DocsSearchHit) => openDoc(hit.root, hit.path), [openDoc]);

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setQuery("");
      focusRow(focusKey);
      return;
    }
    if (!searching) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusRow(focusKey);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveHit((i) => Math.max(0, Math.min(shownHits.length - 1, i + step)));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const hit = shownHits[activeHit];
      if (hit !== undefined) openHit(hit);
    }
  };

  // The view's keys: / search, R reload, . between the tree and the reader.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      if (document.querySelector("[role=dialog]:not([data-slot=sidebar-drawer])")) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key.toLowerCase() === "r" && !e.shiftKey) {
        e.preventDefault();
        reload();
      } else if (e.key === PANE_KEY) {
        e.preventDefault();
        const inReader = readerRef.current?.contains(document.activeElement) ?? false;
        if (inReader || readerRef.current === null) focusRow(focusKey);
        else readerRef.current.focus();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [reload, focusRow, focusKey]);

  // The reader opens at its top, or at the heading the address names.
  const heading = open?.heading;
  const ready = file?.kind === "ready" ? file.data : undefined;
  useEffect(() => {
    const reader = readerRef.current;
    if (reader === null || ready === undefined) return;
    const target =
      heading === undefined
        ? null
        : reader.querySelector<HTMLElement>(`[data-heading="${CSS.escape(heading)}"]`);
    if (target !== null) target.scrollIntoView?.({ block: "start" });
    else reader.scrollTop = 0;
  }, [ready, heading]);

  const files = useMemo(
    () =>
      tree.kind === "ready" && ready !== undefined
        ? rootFiles(tree.data, ready.root)
        : new Set<string>(),
    [tree, ready],
  );
  const rootKind =
    tree.kind === "ready" ? tree.data.roots.find((r) => r.id === ready?.root)?.kind : undefined;
  const linkContext = useMemo<LinkContext | undefined>(
    () =>
      ready === undefined
        ? undefined
        : { root: ready.root, kind: rootKind ?? "repo", from: ready.path, files },
    [ready, rootKind, files],
  );
  const link = useCallback(
    (href: string, children: ReactNode): ReactNode => {
      const target =
        linkContext === undefined
          ? { kind: "missing" as const }
          : resolveDocLink(href, linkContext);
      if (target.kind === "external") {
        return (
          <a className={LINK} href={target.url} rel="noreferrer" target="_blank">
            {children}
          </a>
        );
      }
      if (target.kind === "doc") {
        const here = target.root === linkContext?.root && target.path === linkContext.from;
        return (
          <a
            className={LINK}
            data-doc-link=""
            href={docsHref(target.root, target.path, target.heading)}
            onClick={() => {
              // The same address twice fires no hashchange: scroll to the heading here.
              if (!here || target.heading === undefined) return;
              readerRef.current
                ?.querySelector<HTMLElement>(`[data-heading="${CSS.escape(target.heading)}"]`)
                ?.scrollIntoView?.({ block: "start" });
            }}
          >
            {children}
          </a>
        );
      }
      return (
        <span
          className="text-muted-foreground underline decoration-dotted underline-offset-4"
          data-link-missing=""
          title="not found"
        >
          {children}
          <span className="sr-only"> (not found)</span>
        </span>
      );
    },
    [linkContext],
  );

  const split = useMemo(
    () => (ready === undefined ? undefined : splitFrontmatter(ready.content)),
    [ready],
  );
  const body =
    split === undefined ? "" : rootKind === "vault" ? wikiToLinks(split.body) : split.body;
  const gitError = tree.kind === "ready" ? tree.data.gitError : undefined;

  return (
    <section aria-label="Docs" className="flex min-h-0 min-w-0 flex-1">
      <nav
        aria-busy={tree.kind === "loading" ? true : undefined}
        aria-label="Docs tree"
        className={cn(
          "flex min-h-0 w-70 shrink-0 flex-col gap-3 border-r py-4 pr-3 pl-4 max-md:w-full max-md:border-r-0 max-md:px-4",
          open !== undefined && "max-md:hidden",
        )}
        data-slot="docs-tree"
      >
        <div className="relative">
          <SearchIcon
            aria-hidden="true"
            className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-4 text-muted-foreground"
          />
          <Input
            aria-activedescendant={
              searching && shownHits.length > 0 ? `${hitsId}-${activeHit}` : undefined
            }
            aria-autocomplete="list"
            aria-controls={searching ? hitsId : undefined}
            aria-expanded={searching}
            aria-keyshortcuts="/"
            aria-label="Search docs by title or text"
            className="pr-8 pl-8"
            maxLength={200}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
            placeholder="Search docs"
            ref={searchRef}
            role="combobox"
            type="search"
            value={query}
          />
          <Kbd
            aria-hidden="true"
            className="-translate-y-1/2 pointer-events-none absolute top-1/2 right-2 pointer-coarse:hidden"
          >
            /
          </Kbd>
        </div>
        {gitError !== undefined && (
          <NoteLine slot="docs-git-error" title={gitError} tone="note">
            Local marks are unavailable: git status failed.
          </NoteLine>
        )}
        <div className="-mr-2 grid min-h-0 flex-1 content-start overflow-y-auto pr-2 pb-2">
          {searching ? (
            <Hits
              active={activeHit}
              hits={hits}
              id={hitsId}
              onOpen={openHit}
              onRetry={() => setSearches((n) => n + 1)}
              query={asked === "" ? query.trim() : asked}
            />
          ) : tree.kind === "loading" ? (
            <TreeSkeleton />
          ) : tree.kind === "error" ? (
            <ReadError message={`Could not load the docs. ${tree.message}`} onRetry={reload} />
          ) : (
            <div
              aria-label="Docs files"
              className="grid gap-0.5"
              onKeyDown={onTreeKey}
              role="tree"
              tabIndex={-1}
            >
              {rows.map((row) =>
                row.kind === "empty" ? (
                  // A tree holds tree items only: the empty note is one the keys skip.
                  <div
                    aria-disabled="true"
                    aria-level={row.level}
                    data-slot="docs-row-empty"
                    key={row.key}
                    role="treeitem"
                    tabIndex={-1}
                  >
                    <StateNote className="pl-7" compact word="Empty">
                      {row.label}
                    </StateNote>
                  </div>
                ) : (
                  <TreeItem
                    active={row.key === focusKey}
                    itemRef={(el) => {
                      if (el === null) rowEls.current.delete(row.key);
                      else rowEls.current.set(row.key, el);
                    }}
                    key={row.key}
                    onActivate={() => setActiveKey(row.key)}
                    onOpen={() => activate(row)}
                    row={row}
                    selected={row.kind === "file" && row.root === openRoot && row.path === openPath}
                  />
                ),
              )}
            </div>
          )}
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-muted-foreground text-xs max-md:hidden pointer-coarse:hidden">
          <span className="inline-flex items-center gap-1">
            <Kbd>{PANE_KEY}</Kbd> reader
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>R</Kbd> reload
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>Esc</Kbd> clear search
          </span>
        </p>
      </nav>
      <article
        aria-busy={file?.kind === "loading" || busy ? true : undefined}
        aria-keyshortcuts={PANE_KEY}
        aria-label={ready === undefined ? "Reader" : `Reader: ${ready.title}`}
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          open === undefined && "max-md:hidden",
        )}
        data-slot="docs-reader"
        ref={readerRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the reader scrolls, so it takes focus for the keyboard (the . key)
        tabIndex={0}
      >
        {file === undefined && tree.kind === "error" ? (
          // The fault is in the tree with its Retry; the reader says what it means here.
          <div className="m-auto grid max-w-sm gap-3 px-6" data-slot="docs-reader-blocked">
            <StateNote word="No doc open">
              The tree did not load, so no doc can open. Press Retry in the tree, or <Kbd>R</Kbd>.
            </StateNote>
          </div>
        ) : file === undefined ? (
          <div className="m-auto grid max-w-sm gap-3 px-6" data-slot="docs-reader-empty">
            <BookOpenIcon aria-hidden="true" className="size-6 text-muted-foreground" />
            {tree.kind === "ready" && firstDoc(tree.data) === undefined ? (
              <StateNote
                action={
                  <Button onClick={reload} size="sm" variant="outline">
                    <RotateCwIcon aria-hidden="true" />
                    Read again
                    <Kbd className="ms-1">R</Kbd>
                  </Button>
                }
                word="No docs yet"
              >
                Add a markdown file to the repo or the vault, and it shows here.
              </StateNote>
            ) : (
              <StateNote word="No doc open">
                Open a doc from the tree, or press <Kbd>/</Kbd> to search.
              </StateNote>
            )}
          </div>
        ) : file.kind === "loading" ? (
          <div className="mx-auto grid w-full max-w-[72ch] gap-3 px-6 py-6">
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-3.5 w-full" />
            <Skeleton className="h-3.5 w-11/12" />
            <Skeleton className="h-3.5 w-4/5" />
          </div>
        ) : file.kind === "error" ? (
          <div className="mx-auto w-full max-w-[72ch] px-5 py-6">
            <a
              className="mb-3 inline-flex items-center gap-1 text-muted-foreground text-sm hover:text-foreground md:hidden pointer-coarse:min-h-11"
              href={docsHref()}
            >
              <ArrowLeftIcon aria-hidden="true" className="size-4" />
              Docs
            </a>
            <ReadError message={file.message} onRetry={reload} />
          </div>
        ) : (
          <>
            <ReaderHead body={file.data} onReload={reload} />
            <div
              className="mx-auto grid w-full max-w-[72ch] gap-4 px-6 py-6 motion-safe:animate-chat-entry max-md:px-4"
              key={`${file.data.root}/${file.data.path}`}
            >
              {split !== undefined && <Frontmatter fields={split.fields} />}
              {split !== undefined && !hasOwnTitle(split.body) && (
                <h1 className="docs-title">{file.data.title}</h1>
              )}
              <div className="md-doc">
                <Markdown headingSlug={slugify} htmlText link={link} text={body} />
              </div>
            </div>
          </>
        )}
      </article>
    </section>
  );
}
