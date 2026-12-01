// From shadcn/ui, base-nova registry (MIT; see packages/ui/THIRD_PARTY_NOTICES.md).
// harnessd changes: the static parts only. A static Studio rail with no provider, collapse
// state, resize or mobile sheet. The
// active row is aria-current="page". Rows have a 44 px hit area on touch.
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../../lib/cn.ts";

function Sidebar({ className, ...props }: React.ComponentProps<"aside">) {
  return (
    <aside
      className={cn(
        "flex h-full w-16 shrink-0 flex-col border-sidebar-border border-r bg-sidebar text-sidebar-foreground md:w-[232px]",
        className,
      )}
      data-slot="sidebar"
      {...props}
    />
  );
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2 p-2", className)}
      data-slot="sidebar-header"
      {...props}
    />
  );
}

function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto", className)}
      data-slot="sidebar-content"
      {...props}
    />
  );
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-1 p-2", className)}
      data-slot="sidebar-footer"
      {...props}
    />
  );
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("relative flex w-full min-w-0 flex-col p-2", className)}
      data-slot="sidebar-group"
      {...props}
    />
  );
}

function SidebarGroupLabel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "hidden h-6 shrink-0 items-center px-2.5 font-medium text-sidebar-muted-foreground text-xs md:flex",
        className,
      )}
      data-slot="sidebar-group-label"
      {...props}
    />
  );
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      className={cn("flex w-full min-w-0 flex-col gap-0.5", className)}
      data-slot="sidebar-menu"
      {...props}
    />
  );
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      className={cn("group/menu-item relative", className)}
      data-slot="sidebar-menu-item"
      {...props}
    />
  );
}

// The current row (D-082): the raised fill on the button, plus a 2 px lamp bar on the row's
// left edge, inset from its corners, on the 232 px rail and the 64 px icon rail alike. The
// bar is its own element on the menu item, drawn over the button, not a border of the box.
function SidebarCurrentBar({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-y-2 left-0 z-10 w-0.5 rounded-full bg-(--lamp)",
        className,
      )}
      data-slot="sidebar-current-bar"
      {...props}
    />
  );
}

const sidebarMenuButtonVariants = cva(
  "relative flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--control-radius)] border border-transparent px-2 text-left font-medium text-sidebar-muted-foreground text-sm outline-hidden transition-colors duration-(--dur-hover) ease-(--ease-out) hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-sidebar-row-active aria-[current=page]:bg-sidebar-row-active aria-[current=page]:text-sidebar-foreground aria-[current=page]:shadow-(--shadow-1) md:h-9 md:justify-start md:px-3 pointer-coarse:h-11 [&>svg]:size-4 [&>svg]:shrink-0",
);

function SidebarMenuButton({
  className,
  isActive = false,
  render,
  ...props
}: useRender.ComponentProps<"a"> & { isActive?: boolean }) {
  const defaultProps = {
    className: cn(sidebarMenuButtonVariants(), className),
    "data-slot": "sidebar-menu-button",
    "aria-current": isActive ? ("page" as const) : undefined,
  };
  return useRender({ defaultTagName: "a", props: mergeProps<"a">(defaultProps, props), render });
}

/** A count at the end of a menu row. Hidden on the icon rail by default. */
function SidebarMenuBadge({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn("ms-auto hidden tabular-nums md:inline-flex", className)}
      data-slot="sidebar-menu-badge"
      {...props}
    />
  );
}

function SidebarInset({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("relative flex min-w-0 flex-1 flex-col bg-background", className)}
      data-slot="sidebar-inset"
      {...props}
    />
  );
}

export {
  Sidebar,
  SidebarContent,
  SidebarCurrentBar,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
};
