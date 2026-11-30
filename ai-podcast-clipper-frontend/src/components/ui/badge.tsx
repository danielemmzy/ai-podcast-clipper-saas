import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "~/lib/utils";

const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1.5 overflow-hidden rounded-full border px-2.5 py-0.5 text-[11px] font-medium tracking-wide whitespace-nowrap transition-[color,background-color,border-color] [&>svg]:size-3 [&>svg]:pointer-events-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40",
  {
    variants: {
      variant: {
        default:
          "border-primary/25 bg-primary-soft text-primary [a&]:hover:bg-primary/20",
        secondary:
          "border-border bg-surface-2 text-secondary-foreground [a&]:hover:bg-surface-3",
        destructive:
          "border-destructive/30 bg-destructive/12 text-destructive [a&]:hover:bg-destructive/20",
        outline:
          "border-border-strong bg-transparent text-muted-foreground [a&]:hover:bg-surface-2 [a&]:hover:text-foreground",
        success:
          "border-success/30 bg-success/12 text-success [a&]:hover:bg-success/20",
        warning:
          "border-warning/30 bg-warning/12 text-warning [a&]:hover:bg-warning/20",
        info: "border-info/30 bg-info/12 text-info [a&]:hover:bg-info/20",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function Badge({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "span";

  return (
    <Comp
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export { Badge, badgeVariants };
