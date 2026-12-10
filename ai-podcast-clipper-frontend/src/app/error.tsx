"use client";

/**
 * The last boundary before a blank page.
 *
 * A server component that throws — an unreachable database, a presigned read
 * that failed, a source that vanished between queries — used to leave the
 * operator with Next's default error screen and no way forward. This renders
 * the failure honestly, offers one retry (`reset`, which re-renders the same
 * segment), and never prints the error message: it can contain a connection
 * string or an object key.
 */

import { useEffect } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

import { Button } from "~/components/ui/button";

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // The digest is the only part of the error that is safe to correlate: it is
    // the server's hash, not the message.
    console.error("Unhandled application error", error.digest ?? error.name);
  }, [error]);

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-xl flex-col items-center justify-center gap-5 px-6 text-center">
      <div className="border-border bg-surface-2 text-muted-foreground flex size-12 items-center justify-center rounded-xl border">
        <AlertTriangle className="size-5" aria-hidden="true" />
      </div>
      <div className="space-y-2">
        <h1 className="text-foreground text-lg font-medium">
          Something went wrong on our side
        </h1>
        <p className="text-muted-foreground text-sm leading-relaxed">
          The page could not finish loading. Nothing was changed: a scan, a
          render or an approval in progress continues in the background.
        </p>
        {error.digest !== undefined && (
          <p className="text-muted-foreground font-mono text-xs">
            Reference: {error.digest}
          </p>
        )}
      </div>
      <Button onClick={reset} variant="outline">
        <RotateCcw className="size-4" aria-hidden="true" />
        Try again
      </Button>
    </main>
  );
}
