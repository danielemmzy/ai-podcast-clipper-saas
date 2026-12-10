/**
 * Cross-chunk de-duplication.
 *
 * Chunks overlap by 30 s, so the same moment is proposed twice at every
 * boundary, and the two proposals are never identical: the timestamps differ by
 * a few hundred milliseconds and the wording differs by the decode and by how
 * the model punctuated its own excerpt. Three rules, in order:
 *
 *  1. **Time.** More than 50% overlap of the shorter span is the same moment.
 *  2. **Text.** Almost the same words, starting within a few seconds, are the
 *     same moment even when the windows do not overlap enough — this is the
 *     seam case, where one chunk clips the end of a sentence and the next clips
 *     its beginning.
 *  3. **Seam.** Adjacent windows (a gap of at most two seconds) with related
 *     text are one moment split across a boundary; they merge into the union,
 *     provided the union is still a legal clip length.
 *
 * Text is compared after stripping case and punctuation, on token sets, so
 * "World," and "world" agree and a repeated stock phrase does not. Two moments
 * that merely share wording — "so anyway" at 0:30 and at 40:00 — stay separate
 * because rules 2 and 3 both require temporal proximity.
 *
 * Nothing here is model-specific and nothing calls a model: the same input
 * always produces the same keep/merge decision.
 */

export interface ScorableCandidate {
  id: string;
  startSec: number;
  endSec: number;
  score: number;
  /**
   * What the candidate says, for text-aware merging. Optional: a caller that
   * only has windows gets the pure time rule, exactly as before.
   */
  text?: string;
}

export interface MergeRecord {
  /** The candidate that was discarded. */
  id: string;
  /** The candidate that absorbed it. */
  intoId: string;
  /** Intersection divided by the shorter of the two spans, 0..1. */
  overlap: number;
  /** Why they were treated as one moment. */
  reason: "overlap" | "text" | "seam";
  /** Set when the survivor's window was widened to the union. */
  union?: { startSec: number; endSec: number };
}

export interface DedupeResult {
  kept: ScorableCandidate[];
  merged: MergeRecord[];
}

export interface DedupeOptions {
  /** Time overlap above this merges. Default 0.5. */
  threshold?: number;
  /** Text similarity at or above this merges when the starts are close. */
  textThreshold?: number;
  /** How far apart two starts may be for the text rule. Default 20 s. */
  textWindowSec?: number;
  /**
   * Texts at or above this similarity may join across a seam. Lower than the
   * text rule because abutting windows are already strong evidence: 0.4 is a
   * few shared content words, which is what a sentence split in two looks like.
   */
  seamTextThreshold?: number;
  /** Largest gap between two windows that still counts as one moment. Default 2 s. */
  seamGapSec?: number;
  /** A merged union may not exceed this, so a merge cannot create an illegal clip. */
  maxMergedDurationSec?: number;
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

/** Lowercase, strip everything that is not a letter, digit or space. */
export function normaliseCandidateText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function tokens(text: string): Set<string> {
  const normalised = normaliseCandidateText(text);
  if (normalised === "") return new Set();
  return new Set(normalised.split(" "));
}

/**
 * Token overlap: the larger of Jaccard and containment.
 *
 * Containment matters because the two sides quote different amounts of the same
 * sentence — one chunk has the whole line, the other has half of it. Plain
 * Jaccard calls that 0.5 and refuses to merge; containment calls it 1.0.
 */
export function textSimilarity(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return 0;

  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  if (shared === 0) return 0;

  const union = left.size + right.size - shared;
  const jaccard = shared / union;
  const containment = shared / Math.min(left.size, right.size);
  return Math.max(jaccard, containment);
}

function widen(
  winner: ScorableCandidate,
  other: ScorableCandidate,
): { startSec: number; endSec: number } {
  return {
    startSec: Math.min(winner.startSec, other.startSec),
    endSec: Math.max(winner.endSec, other.endSec),
  };
}

interface Match {
  overlap: number;
  reason: MergeRecord["reason"];
  union?: { startSec: number; endSec: number };
}

function classify(
  candidate: ScorableCandidate,
  winner: ScorableCandidate,
  options: Required<Omit<DedupeOptions, never>>,
): Match | null {
  const ratio = overlapRatio(candidate, winner);
  if (ratio > options.threshold) {
    return { overlap: ratio, reason: "overlap" };
  }

  const candidateText = candidate.text?.trim() ?? "";
  const winnerText = winner.text?.trim() ?? "";
  if (candidateText === "" || winnerText === "") return null;

  const similarity = textSimilarity(candidateText, winnerText);
  const startGap = Math.abs(candidate.startSec - winner.startSec);

  if (similarity >= options.textThreshold && startGap <= options.textWindowSec) {
    return { overlap: ratio, reason: "text" };
  }

  // A moment split across the seam: the windows do not overlap at all, they
  // abut (or nearly), and the words agree enough to be the same sentence.
  // Overlapping windows are the overlap rule's business: merging them here on
  // loose text similarity would join two different moments that happen to share
  // a stock phrase.
  const gap = Math.max(0, Math.max(candidate.startSec, winner.startSec) -
    Math.min(candidate.endSec, winner.endSec));
  if (
    ratio === 0 &&
    similarity >= options.seamTextThreshold &&
    gap <= options.seamGapSec
  ) {
    const union = widen(winner, candidate);
    const unionDuration = union.endSec - union.startSec;
    if (unionDuration <= options.maxMergedDurationSec) {
      return { overlap: ratio, reason: "seam", union };
    }
  }

  return null;
}

/**
 * Deterministic: ties are broken by start time then id, so the same input
 * always produces the same keep/merge decision.
 */
export function dedupeCandidates(
  candidates: readonly ScorableCandidate[],
  thresholdOrOptions: number | DedupeOptions = 0.5,
): DedupeResult {
  const options = {
    threshold: 0.5,
    textThreshold: 0.85,
    textWindowSec: 20,
    seamTextThreshold: 0.4,
    seamGapSec: 2,
    maxMergedDurationSec: 45,
    ...(typeof thresholdOrOptions === "number"
      ? { threshold: thresholdOrOptions }
      : thresholdOrOptions),
  };

  if (options.threshold < 0 || options.threshold > 1) {
    throw new RangeError(
      `threshold must be in [0, 1], got ${options.threshold}`,
    );
  }
  if (options.textThreshold < 0 || options.textThreshold > 1) {
    throw new RangeError(
      `textThreshold must be in [0, 1], got ${options.textThreshold}`,
    );
  }
  if (options.maxMergedDurationSec <= 0) {
    throw new RangeError(
      `maxMergedDurationSec must be positive, got ${options.maxMergedDurationSec}`,
    );
  }

  const ordered = [...candidates].sort(
    (a, b) =>
      b.score - a.score ||
      a.startSec - b.startSec ||
      a.id.localeCompare(b.id),
  );

  // Copies, because a seam merge widens the survivor's window.
  const kept: ScorableCandidate[] = [];
  const merged: MergeRecord[] = [];

  for (const candidate of ordered) {
    let absorbedBy: ScorableCandidate | null = null;
    let match: Match | null = null;

    for (const winner of kept) {
      const found = classify(candidate, winner, options);
      if (found === null) continue;
      // Prefer the strongest overlap; ties keep the earlier winner, so the
      // decision does not depend on iteration order beyond insertion.
      if (match === null || found.overlap > match.overlap) {
        absorbedBy = winner;
        match = found;
      }
    }

    if (absorbedBy !== null && match !== null) {
      if (match.union !== undefined) {
        absorbedBy.startSec = match.union.startSec;
        absorbedBy.endSec = match.union.endSec;
      }
      merged.push({
        id: candidate.id,
        intoId: absorbedBy.id,
        overlap: match.overlap,
        reason: match.reason,
        ...(match.union === undefined ? {} : { union: match.union }),
      });
      continue;
    }

    kept.push({ ...candidate });
  }

  // Present the survivors in chronological order for review.
  kept.sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));

  return { kept, merged };
}
