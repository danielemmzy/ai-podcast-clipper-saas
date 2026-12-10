import { Skeleton } from "~/components/ui/skeleton";

/**
 * The review page reads a source, its sections, every chunk and every candidate
 * before it can draw anything, which is a real second on a finished source.
 * This keeps the layout from jumping while it loads.
 */
export default function LoadingSourceReview() {
  return (
    <div className="flex flex-col gap-6" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading source review…</span>

      <div className="space-y-3">
        <Skeleton className="h-4 w-32 rounded-full" />
        <Skeleton className="h-8 w-full max-w-md" />
        <Skeleton className="h-4 w-full max-w-lg" />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {Array.from({ length: 4 }).map((_, index) => (
          <Skeleton key={index} className="h-[84px] rounded-2xl" />
        ))}
      </div>

      <div className="space-y-4">
        <Skeleton className="h-6 w-48" />
        {Array.from({ length: 2 }).map((_, index) => (
          <Skeleton key={index} className="h-[240px] rounded-2xl" />
        ))}
      </div>
    </div>
  );
}
