import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * Shared empty state so "nothing here yet" always reads as intentional rather
 * than as a missing component. The icon is decorative; the copy carries meaning.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "border-border bg-surface-2/20 flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center",
        className,
      )}
    >
      {icon !== undefined && (
        <div
          aria-hidden="true"
          className="border-border bg-surface-2 text-muted-foreground flex size-11 items-center justify-center rounded-xl border shadow-[inset_0_1px_0_0_oklch(1_0_0/0.05)]"
        >
          {icon}
        </div>
      )}
      <div className="space-y-1">
        <p className="text-foreground text-sm font-medium">{title}</p>
        {description !== undefined && (
          <p className="text-muted-foreground mx-auto max-w-sm text-xs leading-relaxed">
            {description}
          </p>
        )}
      </div>
      {action !== undefined && <div className="pt-1">{action}</div>}
    </div>
  );
}
