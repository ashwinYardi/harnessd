// The shell's one detail pane (MET-303): a right-hand slot a view fills. Closed by default;
// Esc or the close button closes it. The view outlet keeps its width — the pane overlays
// it. At 1024 px and up it is a floating panel: not modal, no backdrop, anchored below the
// header. Below that it is an overlay sheet: a Base UI dialog, like the palette and the
// dialogs, so it fades in over its backdrop at the 180 ms base token and keeps the focus it
// takes until it leaves (then the focus goes back where it came from).
import { Dialog as DetailDialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "../components/ui/button.tsx";
import { DIALOG_OVERLAY_CLASS } from "../components/ui/dialog.tsx";
import { ScrollArea } from "../components/ui/scroll-area.tsx";
import { cn } from "../lib/cn.ts";
import type { ShellContext } from "../lib/route.ts";

export interface Detail {
  id: string;
  title: string;
  /**
   * Finds the opener at close time (review R3): a live update can replace the row that
   * held the opening button, so the pane resolves it instead of holding a node that may
   * already be disconnected. Null sends focus to the main pane.
   */
  trigger: () => HTMLElement | null;
  /** Builds the pane's content at render time, on the shell's fresh data. */
  render: (shell: ShellContext) => ReactNode;
  /**
   * Fills the pane with its own layout instead of the scrolling padded wrapper (MET-313):
   * the coordinator chat fixes its header and composer and scrolls only the thread.
   */
  fill?: boolean;
  /** A wider panel for a form (MET-396): 30 rem at 1024 px and up; a phone sheet stays full. */
  wide?: boolean;
  /**
   * Asked before the pane closes or another detail replaces it. False keeps it open, so a
   * view with an unsaved edit can ask first (MET-396).
   */
  confirmClose?: () => boolean;
}

interface DetailPaneApi {
  open: (detail: Detail) => void;
  id: string | undefined;
}

const DetailPaneContext = createContext<DetailPaneApi | undefined>(undefined);

export function DetailPaneProvider({
  value,
  children,
}: {
  value: DetailPaneApi;
  children: ReactNode;
}) {
  return <DetailPaneContext.Provider value={value}>{children}</DetailPaneContext.Provider>;
}

/** A view calls this to fill the shell's detail pane. */
export function useDetailPane(): DetailPaneApi {
  const ctx = useContext(DetailPaneContext);
  if (!ctx) throw new Error("useDetailPane outside the shell");
  return ctx;
}

/** Tracks one media query, so the pane's shape follows the breakpoint while it is open. */
function useMatches(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const apply = () => setMatches(media.matches);
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [query]);
  return matches;
}

// motion.md, Detail pane: slides 16 px in 260 ms (--dur-view) and fades in 180 ms (--dur-base)
// on --ease-out. The floating panel's exit keeps the same pair (MET-1067, QA C2), so Esc and
// the close button never cut the pane away and the slide stays the last motion to settle.
const PANEL_EXIT =
  "animate-[pane-slide-out_var(--dur-view)_var(--ease-out)_both,pane-fade-out_var(--dur-base)_var(--ease-out)_both]";
const SHEET_MOTION =
  "transition-[translate,opacity] [transition-duration:var(--dur-view),var(--dur-base)] ease-(--ease-out) data-ending-style:translate-x-4 data-ending-style:opacity-0 data-ending-style:[transition-duration:var(--dur-base)] data-starting-style:translate-x-4 data-starting-style:opacity-0";

export function DetailPane({
  detail,
  open,
  onClose,
  onClosed,
  shell,
}: {
  detail: Detail | undefined;
  open: boolean;
  onClose: () => void;
  onClosed: () => void;
  shell: ShellContext;
}) {
  const titleId = "detail-pane-title";
  // Below 1024 px the pane is a sheet (a modal dialog); at 1024 px and up, a panel.
  const isSheet = useMatches("(max-width: 1023.5px)");
  const panel = useRef<HTMLElement>(null);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (!open) setEntered(false);
  }, [open]);
  useEffect(() => {
    if (open && !isSheet && detail) panel.current?.focus({ preventScroll: true });
  }, [detail, isSheet, open]);
  /** Focus goes back to the opener's current node — or the main pane when it is gone. */
  const restoreFocus = useCallback(() => {
    const opener = detail?.trigger();
    if (opener) opener.focus({ preventScroll: true });
    else document.getElementById("main")?.focus({ preventScroll: true });
  }, [detail]);
  const close = () => {
    if (detail?.confirmClose?.() === false) return;
    if (!isSheet) restoreFocus();
    onClose();
  };
  // The panel's exit: closed but still holding a detail. It finishes on the slide's end, or
  // at once under reduced motion. A timer past the exit covers a frame that never paints.
  const leaving = !open && detail !== undefined && !isSheet;
  useEffect(() => {
    if (!leaving) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onClosed();
      return;
    }
    const timer = setTimeout(onClosed, 260);
    return () => clearTimeout(timer);
  }, [leaving, onClosed]);

  // The floating panel is not a dialog, so Esc closes it here — but never when an open
  // dialog, menu or list is above it, or when another layer already handled the key.
  useEffect(() => {
    if (!open || isSheet) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector("[role=dialog], [role=menu], [role=listbox]")) return;
      e.preventDefault();
      if (detail?.confirmClose?.() === false) return;
      restoreFocus();
      onClose();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [open, isSheet, restoreFocus, onClose, detail]);

  const pane = detail && (
    <>
      <header className="flex h-13 shrink-0 items-center gap-2 border-b px-4">
        <h2 className="truncate font-semibold text-sm" id={titleId}>
          {detail.title}
        </h2>
        <Button
          aria-label="Close the details pane"
          className="ml-auto"
          onClick={close}
          size="icon-sm"
          variant="ghost"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </header>
      {detail.fill ? (
        <div className="flex min-h-0 flex-1 flex-col">{detail.render(shell)}</div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 py-3">{detail.render(shell)}</div>
        </ScrollArea>
      )}
    </>
  );

  if (isSheet) {
    return (
      <DetailDialogPrimitive.Root
        onOpenChange={(o) => {
          if (o) return;
          if (detail?.confirmClose?.() === false) return;
          onClose();
        }}
        onOpenChangeComplete={(isOpen) => {
          if (isOpen) return;
          onClosed();
        }}
        open={open}
      >
        <DetailDialogPrimitive.Portal>
          <DetailDialogPrimitive.Backdrop className={DIALOG_OVERLAY_CLASS} />
          <DetailDialogPrimitive.Popup
            aria-labelledby={titleId}
            className={cn(
              "fixed inset-y-0 right-0 z-50 flex w-80 max-w-[calc(100%-2rem)] flex-col border-l bg-background text-sm shadow-xl/10 outline-none max-sm:w-full max-sm:max-w-none",
              detail?.wide && "sm:w-[30rem]",
              SHEET_MOTION,
            )}
            finalFocus={() => detail?.trigger() ?? document.getElementById("main")}
            tabIndex={-1}
          >
            {pane}
          </DetailDialogPrimitive.Popup>
        </DetailDialogPrimitive.Portal>
      </DetailDialogPrimitive.Root>
    );
  }
  if (!open && !leaving) return null;
  return (
    <aside
      aria-hidden={leaving || undefined}
      aria-labelledby={leaving ? undefined : titleId}
      className={cn(
        "fixed inset-y-0 right-0 z-40 flex w-80 max-w-[calc(100%-2rem)] flex-col border-l bg-background text-sm shadow-xl/10 lg:top-18 lg:z-10 lg:shadow-lg/10",
        // The entrance plays once per open, not again when a breakpoint swap remounts the pane.
        leaving ? PANEL_EXIT : entered ? "" : "animate-pane-in",
        detail?.wide && "lg:w-[30rem]",
      )}
      data-leaving={leaving || undefined}
      inert={leaving || undefined}
      onAnimationEnd={(e) => {
        // The slide ends last; a child's animation never ends the entrance or the exit.
        if (e.target !== e.currentTarget) return;
        if (leaving && e.animationName === "pane-slide-out") onClosed();
        else if (!leaving && e.animationName === "pane-slide") setEntered(true);
      }}
      ref={panel}
      tabIndex={-1}
    >
      {pane}
    </aside>
  );
}
