import * as React from "react";

import { cn } from "~/lib/utils";

function Textarea({
  className,
  ...props
}: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "border-input text-foreground flex min-h-20 w-full min-w-0 rounded-lg border bg-[oklch(0_0_0/0.16)] px-3.5 py-2 text-base shadow-[inset_0_1px_0_0_oklch(0_0_0/0.22)] transition-[border-color,box-shadow,background-color] duration-200 outline-none",
        "placeholder:text-muted-foreground/70",
        "selection:bg-primary/30 selection:text-foreground",
        "hover:border-border-strong",
        "focus-visible:border-primary/55 focus-visible:ring-primary/18 focus-visible:bg-[oklch(0_0_0/0.22)] focus-visible:ring-[3px]",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        "aria-invalid:border-destructive/70 aria-invalid:ring-destructive/20",
        "resize-y md:text-sm",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
