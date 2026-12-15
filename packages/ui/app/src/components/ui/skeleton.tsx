// From shadcn/ui, base-nova registry (MIT; see packages/ui/THIRD_PARTY_NOTICES.md).
// harnessd changes: three shapes, aria-hidden, and a still fill with no pulse (MET-1067):
// motion.md allows one ambient loop only, the working ring.
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../../lib/cn.ts";

const skeletonVariants = cva("bg-muted-foreground/15", {
  variants: { shape: { block: "rounded-sm", card: "rounded-lg", pill: "rounded-full" } },
  defaultVariants: { shape: "block" },
});

function Skeleton({
  className,
  shape,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof skeletonVariants>) {
  return (
    <div
      aria-hidden="true"
      className={cn(skeletonVariants({ shape }), className)}
      data-slot="skeleton"
      {...props}
    />
  );
}

export { Skeleton };
