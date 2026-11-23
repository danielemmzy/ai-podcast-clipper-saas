/**
 * Candidate validation and clamping.
 *
 * This module exists because the current pipeline shipped a 7.5 s clip and an
 * 11.5 s clip while its own prompt asked for 30–60 s: nothing checked the model
 * output before rendering. Every candidate now passes through here first.
 *
 * Pure functions only — no DB, no network, no ffmpeg.
 */

import type { TimedWord } from "./types";

export type IssueCode =
  | "not-finite"
  | "invalid-order"
  | "outside-source"
  | "too-short"
  | "too-long"
  | "unstable-boundary";

export interface ValidationIssue {
  code: IssueCode;
  message: string;
}

export interface CandidateInput {
  startSec: number;
  endSec: number;
}

export interface ValidationContext {
  /** Real duration of the source, from the adapter probe. */
  durationSec: number;
  minClipSec: number;
  maxClipSec: number;
  /** Word timings for boundary snapping. Omit to skip snapping. */
  words?: TimedWord[];
  /** How far a boundary may move to reach a word edge. */
  snapToleranceSec?: number;
}

export interface ValidatedCandidate {
  startSec: number;
  endSec: number;
  durationSec: number;
  snappedStart: boolean;
  snappedEnd: boolean;
  trimmed: boolean;
}

export interface ValidationResult {
  ok: boolean;
  candidate: ValidatedCandidate | null;
  issues: ValidationIssue[];
}

const DEFAULT_SNAP_TOLERANCE_SEC = 0.5;

function fail(code: IssueCode, message: string): ValidationResult {
  return { ok: false, candidate: null, issues: [{ code, message }] };
}

/** Index of the last word whose start is <= t, or -1. */
function lowerBoundByStart(words: readonly TimedWord[], t: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const word = words[mid];
    if (word === undefined) break;
    if (word.start <= t) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Move a start boundary back to the beginning of the word it lands inside.
 * If it lands in a gap, advance to the next word only when that word starts
 * within the tolerance — otherwise leave it alone.
 */
export function snapStartToWord(
  words: readonly TimedWord[],
  t: number,
  toleranceSec = DEFAULT_SNAP_TOLERANCE_SEC,
): { value: number; snapped: boolean } {
  const index = lowerBoundByStart(words, t);
  const containing = index >= 0 ? words[index] : undefined;

  if (containing !== undefined && t <= containing.end) {
    return { value: containing.start, snapped: containing.start !== t };
  }

  const next = index >= 0 ? words[index + 1] : words[0];
  if (next !== undefined && next.start - t <= toleranceSec) {
    return { value: next.start, snapped: next.start !== t };
  }
  return { value: t, snapped: false };
}

/**
 * Move an end boundary forward to the end of the word it lands inside.
 * In a gap, pull back to the previous word's end when within tolerance.
 */
export function snapEndToWord(
  words: readonly TimedWord[],
  t: number,
  toleranceSec = DEFAULT_SNAP_TOLERANCE_SEC,
): { value: number; snapped: boolean } {
  const index = lowerBoundByStart(words, t);
  const containing = index >= 0 ? words[index] : undefined;

  if (containing !== undefined && t <= containing.end) {
    return { value: containing.end, snapped: containing.end !== t };
  }
  if (containing !== undefined && t - containing.end <= toleranceSec) {
    return { value: containing.end, snapped: containing.end !== t };
  }
  const next = index >= 0 ? words[index + 1] : words[0];
  if (next !== undefined && next.start - t <= toleranceSec) {
    return { value: next.end, snapped: next.end !== t };
  }
  return { value: t, snapped: false };
}

/** Latest word end at or before `limit`, starting from `fromSec`. */
function latestWordEndBefore(
  words: readonly TimedWord[],
  fromSec: number,
  limitSec: number,
): number | null {
  let index = lowerBoundByStart(words, fromSec);
  if (index < 0) index = 0;

  let best: number | null = null;
  for (let i = index; i < words.length; i += 1) {
    const word = words[i];
    if (word === undefined) break;
    if (word.end > limitSec) break;
    if (word.end > fromSec) best = word.end;
  }
  return best;
}

/**
 * Validate one model-proposed moment against the job's duration contract.
 *
 * Order matters: clamp to the source first, then snap to words, then enforce
 * the duration window. A short source relaxes the minimum, because demanding
 * 20 s from a 15 s clip is impossible rather than strict.
 */
export function validateCandidate(
  input: CandidateInput,
  context: ValidationContext,
): ValidationResult {
  const { durationSec, minClipSec, maxClipSec, words } = context;

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new RangeError(`durationSec must be > 0, got ${durationSec}`);
  }
  if (!Number.isFinite(minClipSec) || minClipSec <= 0) {
    throw new RangeError(`minClipSec must be > 0, got ${minClipSec}`);
  }
  if (!Number.isFinite(maxClipSec) || maxClipSec < minClipSec) {
    throw new RangeError(
      `maxClipSec (${maxClipSec}) must be >= minClipSec (${minClipSec})`,
    );
  }

  if (!Number.isFinite(input.startSec) || !Number.isFinite(input.endSec)) {
    return fail("not-finite", "candidate timestamps must be finite numbers");
  }

  // 1. Clamp into the source.
  let startSec = Math.min(Math.max(input.startSec, 0), durationSec);
  let endSec = Math.min(Math.max(input.endSec, 0), durationSec);

  if (endSec <= startSec) {
    return fail(
      "invalid-order",
      `end (${input.endSec}) must be greater than start (${input.startSec})`,
    );
  }

  if (endSec - startSec < 0.25) {
    return fail(
      "outside-source",
      `candidate collapses to ${(endSec - startSec).toFixed(2)} s after clamping`,
    );
  }

  // 2. Snap both edges to word boundaries.
  const tolerance = context.snapToleranceSec ?? DEFAULT_SNAP_TOLERANCE_SEC;
  let snappedStart = false;
  let snappedEnd = false;

  if (words !== undefined && words.length > 0) {
    const startSnap = snapStartToWord(words, startSec, tolerance);
    startSec = startSnap.value;
    snappedStart = startSnap.snapped;

    const endSnap = snapEndToWord(words, endSec, tolerance);
    endSec = endSnap.value;
    snappedEnd = endSnap.snapped;
  }

  if (endSec <= startSec) {
    return fail(
      "unstable-boundary",
      "boundary snapping left the candidate empty",
    );
  }

  // 3. Enforce the duration window.
  let trimmed = false;
  if (endSec - startSec > maxClipSec) {
    const limit = startSec + maxClipSec;
    const fallback = startSec + maxClipSec;
    if (words !== undefined && words.length > 0) {
      const wordEnd = latestWordEndBefore(words, startSec, limit);
      endSec = wordEnd ?? fallback;
    } else {
      endSec = fallback;
    }
    trimmed = true;
  }

  if (endSec <= startSec) {
    return fail("too-long", "no word boundary fits inside the maximum duration");
  }

  const finalDuration = endSec - startSec;
  const sourceIsShort = durationSec < minClipSec;

  if (finalDuration < minClipSec && !sourceIsShort) {
    return fail(
      "too-short",
      `candidate is ${finalDuration.toFixed(1)} s, below the ${minClipSec} s minimum`,
    );
  }

  return {
    ok: true,
    candidate: {
      startSec,
      endSec,
      durationSec: finalDuration,
      snappedStart,
      snappedEnd,
      trimmed,
    },
    issues: [],
  };
}

export interface CaptionChunk {
  text: string;
  startSec: number;
  endSec: number;
  wordCount: number;
}

const SENTENCE_END = /[.!?]["')\]]?$/;

/**
 * Group words into caption lines of at most `maxWords`, breaking early at a
 * sentence end. Five words is the agreed default and the renderer's ceiling.
 */
export function splitCaptionChunks(
  words: readonly TimedWord[],
  maxWords = 5,
): CaptionChunk[] {
  if (!Number.isInteger(maxWords) || maxWords < 1) {
    throw new RangeError(`maxWords must be an integer >= 1, got ${maxWords}`);
  }

  const chunks: CaptionChunk[] = [];
  let current: TimedWord[] = [];

  const flush = (): void => {
    if (current.length === 0) return;
    const first = current[0];
    const last = current[current.length - 1];
    if (first === undefined || last === undefined) {
      current = [];
      return;
    }
    chunks.push({
      text: current.map((w) => w.word.trim()).join(" ").replace(/\s+/g, " "),
      startSec: first.start,
      endSec: last.end,
      wordCount: current.length,
    });
    current = [];
  };

  for (const word of words) {
    current.push(word);
    const isSentenceEnd = SENTENCE_END.test(word.word.trim());
    if (current.length >= maxWords || isSentenceEnd) flush();
  }
  flush();

  return chunks;
}
