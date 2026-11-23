/**
 * Cross-chunk de-duplication.
 *
 * Chunks overlap by 30 s, so the same moment can be proposed twice at every
 * boundary. Agreement: merge when the time overlap exceeds 50%, keep the
 * higher-scoring candidate, record where the loser went.
 */

export interface ScorableCandidate {
  id: string;
  startSec: number;
  endSec: number;
  score: number;
}

export interface MergeRecord {
  /** The candidate that was discarded. */
  id: string;
  /** The candidate that absorbed it. */
  intoId: string;
  /** Intersection divided by the shorter of the two spans, 0..1. */
  overlap: number;
}

export interface DedupeResult {
  kept: ScorableCandidate[];
  merged: MergeRecord[];
}

/**
 * Intersection over the *shorter* span, so a 10 s clip fully inside a 45 s clip
 * scores 1.0 rather than 0.22. That is the ratio that matches "same moment".
 */
export function overlapRatio(
  a: { startSec: number; endSec: number },
  b: { startSec: number; endSec: number },
): number {
  const lenA = a.endSec - a.startSec;
  const lenB = b.endSec - b.startSec;
  const shortest = Math.min(lenA, lenB);
  if (shortest <= 0) return 0;

  const intersection =
    Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec);
  if (intersection <= 0) return 0;

  return Math.min(1, intersection / shortest);
}

/**
 * Deterministic: ties are broken by start time then id, so the same input
 * always produces the same keep/merge decision.
 */
export function dedupeCandidates(
  candidates: readonly ScorableCandidate[],
  threshold = 0.5,
): DedupeResult {
  if (threshold < 0 || threshold > 1) {
    throw new RangeError(`threshold must be in [0, 1], got ${threshold}`);
  }

  const ordered = [...candidates].sort(
    (a, b) =>
      b.score - a.score ||
      a.startSec - b.startSec ||
      a.id.localeCompare(b.id),
  );

  const kept: ScorableCandidate[] = [];
  const merged: MergeRecord[] = [];

  for (const candidate of ordered) {
    let absorbedBy: ScorableCandidate | null = null;
    let absorbedOverlap = 0;

    for (const winner of kept) {
      const ratio = overlapRatio(candidate, winner);
      if (ratio > threshold && ratio > absorbedOverlap) {
        absorbedBy = winner;
        absorbedOverlap = ratio;
      }
    }

    if (absorbedBy !== null) {
      merged.push({
        id: candidate.id,
        intoId: absorbedBy.id,
        overlap: absorbedOverlap,
      });
      continue;
    }

    kept.push(candidate);
  }

  // Present the survivors in chronological order for review.
  kept.sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));

  return { kept, merged };
}
