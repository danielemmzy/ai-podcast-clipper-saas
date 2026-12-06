/**
 * Which chunks still owe a first-pass draft, and may be re-requested.
 *
 * `draft-chunk` is idempotent and safe to replay, so "retry drafting" does not
 * need new guards — it only needs to agree with the finalize gate about which
 * chunks are owed. That definition already lives in `undraftedChunks`, so this
 * module reuses it rather than restating the rule.
 *
 * A chunk owes drafting when its evidence was verified (it has a transcript)
 * and `draftedAt` is still null. A verified chunk that produced zero proposals
 * sets `draftedAt` too, so it is finished, not owed; a chunk whose draft failed
 * keeps `draftedAt` null and is owed again.
 *
 * Pure: no Prisma, no event, no model.
 */

import { undraftedChunks, type FinalizeChunk } from "./finalize.ts";

export type DraftRetryChunk = FinalizeChunk;

export type DraftRetryPlan =
  | { ok: true; chunkIds: string[] }
  | { ok: false; code: "NOTHING_OWED"; message: string };

export function planDraftRetry(
  chunks: readonly DraftRetryChunk[],
): DraftRetryPlan {
  const owed = undraftedChunks(chunks);
  if (owed.length === 0) {
    return {
      ok: false,
      code: "NOTHING_OWED",
      message:
        "Every verified chunk of this source has already finished drafting, so there is nothing to retry.",
    };
  }

  // Emit in chunk order so the first chunk is processed first, matching a scan.
  const chunkIds = [...owed]
    .sort((left, right) => left.index - right.index)
    .map((chunk) => chunk.id);

  return { ok: true, chunkIds };
}
