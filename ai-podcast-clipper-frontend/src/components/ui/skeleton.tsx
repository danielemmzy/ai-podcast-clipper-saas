import * as React from "react";

import { cn } from "~/lib/utils";

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn(
        "bg-surface-2/80 relative overflow-hidden rounded-lg",
        "after:animate-shimmer after:absolute after:inset-0 after:bg-[linear-gradient(90deg,transparent,oklch(1_0_0/0.055),transparent)] after:content-['']",
        className,
      )}
      {...props}
    />
  );
}

export { Skeleton };
