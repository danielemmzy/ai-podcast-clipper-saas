/**
 * Which chunks an operator may retry, and what a retry must reset.
 *
 * A `FAILED` chunk is deliberately *not* terminal while it still has attempts:
 * reconciliation retries it on a backoff. But once it reaches `maxAttempts` the
 * reconciler can only mark it exhausted, and `EXHAUSTED_LAST_ERROR` says the
 * operator must "reset attempts to retry this chunk" — a step that had no path
 * until now.
 *
 * This planner names exactly those chunks. A retry puts them back to `PENDING`
 * with a fresh attempt budget, so the existing claim compare-and-set and the
 * existing worker auth/financial gate apply unchanged; nothing here dispatches
 * or spends.
 *
 * `SKIPPED` and `COMPLETED` chunks are never retried: one is an operator's
 * cancellation and the other is finished work.
 *
 * Pure: no Prisma, no event.
 */

export interface RetryableChunk {
  id: string;
  index: number;
  status: string;
  attempts: number;
  maxAttempts: number;
}

export type ChunkRetryPlan =
  | { ok: true; chunkIds: string[]; exhausted: number }
  | { ok: false; code: "NOTHING_TO_RETRY"; message: string };

export function planChunkRetry(
  chunks: readonly RetryableChunk[],
): ChunkRetryPlan {
  const failed = chunks.filter((chunk) => chunk.status === "FAILED");
  if (failed.length === 0) {
    return {
      ok: false,
      code: "NOTHING_TO_RETRY",
      message:
        "No chunk of this source is in a failed state, so there is nothing to retry.",
    };
  }

  const ordered = [...failed].sort((left, right) => left.index - right.index);
  const exhausted = ordered.filter(
    (chunk) => chunk.attempts >= chunk.maxAttempts,
  ).length;

  return {
    ok: true,
    chunkIds: ordered.map((chunk) => chunk.id),
    exhausted,
  };
}
