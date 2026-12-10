import Link from "next/link";
import { FileQuestion } from "lucide-react";

import { Button } from "~/components/ui/button";

/**
 * A missing source is a 404, not an error: the review page already scopes its
 * query to the signed-in owner, so another account's source and a deleted one
 * are indistinguishable from here on purpose.
 */
export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-svh w-full max-w-xl flex-col items-center justify-center gap-5 px-6 text-center">
      <div className="border-border bg-surface-2 text-muted-foreground flex size-12 items-center justify-center rounded-xl border">
        <FileQuestion className="size-5" aria-hidden="true" />
      </div>
      <div className="space-y-2">
        <h1 className="text-foreground text-lg font-medium">Not found</h1>
        <p className="text-muted-foreground text-sm leading-relaxed">
          That page does not exist for this account. A source is only visible to
          the operator who submitted it.
        </p>
      </div>
      <Button asChild variant="outline">
        <Link href="/dashboard">Back to the dashboard</Link>
      </Button>
    </main>
  );
}
