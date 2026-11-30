import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "~/lib/utils";

const buttonVariants = cva(
  [
    "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium",
    "transition-[background-color,background-image,color,box-shadow,border-color,filter,transform] duration-200 ease-[var(--ease-out-expo)]",
    "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:border-ring/70",
    "active:scale-[0.985] disabled:pointer-events-none disabled:opacity-45",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
    "aria-invalid:border-destructive aria-invalid:ring-destructive/25",
  ],
  {
    variants: {
      variant: {
        default:
          "[background-image:var(--gradient-primary)] text-primary-foreground shadow-[0_1px_0_0_oklch(1_0_0/0.28)_inset,0_10px_26px_-14px_oklch(0.8_0.135_78/0.75)] hover:brightness-[1.05] hover:shadow-[0_1px_0_0_oklch(1_0_0/0.34)_inset,0_14px_32px_-14px_oklch(0.8_0.135_78/0.85)]",
        destructive:
          "bg-destructive text-destructive-foreground shadow-[0_1px_0_0_oklch(1_0_0/0.16)_inset,0_10px_26px_-16px_oklch(0.685_0.19_25/0.8)] hover:bg-destructive/90 focus-visible:ring-destructive/30",
        outline:
          "border border-border bg-transparent text-foreground shadow-[0_1px_0_0_oklch(1_0_0/0.03)_inset] hover:border-border-strong hover:bg-surface-2",
        secondary:
          "border border-border bg-surface-2 text-secondary-foreground shadow-[0_1px_0_0_oklch(1_0_0/0.04)_inset] hover:border-border-strong hover:bg-surface-3",
        ghost: "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-10 px-4 py-2 has-[>svg]:px-3.5",
        xs: "h-7 gap-1.5 rounded-md px-2.5 text-xs has-[>svg]:px-2",
        sm: "h-8 gap-1.5 rounded-md px-3 text-[13px] has-[>svg]:px-2.5",
        lg: "h-11 rounded-lg px-6 has-[>svg]:px-4",
        icon: "size-10",
        "icon-sm": "size-8 rounded-md",
        "icon-lg": "size-11 rounded-lg",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
