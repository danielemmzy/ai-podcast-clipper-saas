import * as React from "react";

import { cn } from "~/lib/utils";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "border-input text-foreground flex h-10 w-full min-w-0 rounded-lg border bg-[oklch(0_0_0/0.16)] px-3.5 py-1 text-base shadow-[inset_0_1px_0_0_oklch(0_0_0/0.22)] transition-[border-color,box-shadow,background-color] duration-200 outline-none",
        "placeholder:text-muted-foreground/70",
        "file:text-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium",
        "selection:bg-primary/30 selection:text-foreground",
        "hover:border-border-strong",
        "focus-visible:border-primary/55 focus-visible:ring-primary/18 focus-visible:bg-[oklch(0_0_0/0.22)] focus-visible:ring-[3px]",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        "aria-invalid:border-destructive/70 aria-invalid:ring-destructive/20",
        "md:text-sm",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
