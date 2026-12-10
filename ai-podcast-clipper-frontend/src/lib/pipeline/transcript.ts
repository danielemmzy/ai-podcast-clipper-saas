/**
 * Transcripts: written once, reused forever (T-018).
 *
 * The expensive thing in this pipeline is ASR. Everything here exists so that a
 * second pass, a re-rank or a retry after a *later* failure never calls it
 * again: the transcript is hashed on arrival, persisted beside its word
 * timings, and `ensureTranscripts` only dispatches chunks that cannot prove
 * they already have one.
 *
 * Timestamps arrive clip-relative from the worker and leave global, because
 * every downstream consumer (captions, candidates, the review UI) thinks in
 * source time. Overlap between adjacent chunks is resolved by keeping the
 * earlier chunk's copy of a repeated word, which makes the offset a pure
 * function of the chunk boundaries rather than of arrival order.
 */

import { createHash } from "node:crypto";
import { z } from "zod";

import type { TimedWord } from "./types.ts";

/** A word as the worker returns it: relative to the chunk's start. */
export const TranscriptWordSchema = z
  .object({
    word: z.string().min(1),
    start: z.number().finite().nonnegative(),
    end: z.number().finite().positive(),
  })
  .refine((value) => value.end >= value.start, {
    message: "word end must not precede its start",
    path: ["end"],
  });
export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const ChunkTranscriptSchema = z
  .object({
    chunkId: z.string().min(1),
    sourceId: z.string().min(1),
    /** Chunk boundaries in global source time. */
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
    words: z.array(TranscriptWordSchema),
    model: z.string().min(1).optional(),
  })
  .refine((value) => value.endSec > value.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type ChunkTranscript = z.infer<typeof ChunkTranscriptSchema>;

export class TranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptError";
  }
}

/** Clip-relative words -> global `TimedWord`s. */
export function toGlobalWords(transcript: ChunkTranscript): TimedWord[] {
  return transcript.words
    .map((word) => ({
      word: word.word,
      start: round3(word.start + transcript.startSec),
      end: round3(word.end + transcript.startSec),
    }))
    .sort((a, b) => a.start - b.start);
}

/** Words wholly inside a window, in global time. */
export function clipWords(
  words: readonly TimedWord[],
  startSec: number,
  endSec: number,
): TimedWord[] {
  if (!(endSec > startSec)) {
    throw new TranscriptError(`invalid window ${startSec} -> ${endSec}`);
  }
  return words.filter((word) => word.start >= startSec && word.end <= endSec);
}

/**
 * Stable hash of the parts that must not change: the chunk identity, its
 * window, and the words. Model name is included so a re-run with a different
 * model is visibly different rather than silently "the same".
 */
export function transcriptHash(transcript: ChunkTranscript): string {
  const canonical = JSON.stringify({
    chunkId: transcript.chunkId,
    sourceId: transcript.sourceId,
    startSec: round3(transcript.startSec),
    endSec: round3(transcript.endSec),
    model: transcript.model ?? null,
    words: transcript.words.map((word) => [
      word.word,
      round3(word.start),
      round3(word.end),
    ]),
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/**
 * How far apart two copies of the same word may start and still be one word.
 *
 * Two decodes of the same audio agree to within a few tens of milliseconds;
 * 150 ms absorbs that without merging a word genuinely said twice in quick
 * succession ("no no no" arrives ~250 ms apart).
 */
export const OVERLAP_MERGE_TOLERANCE_SEC = 0.15;

/**
 * Compare words by what was said, not how it was punctuated.
 *
 * The same word at a chunk seam can be emitted as `world` by one decode of the
 * overlap and `World,` by the other. Exact text matching kept both, so the
 * joined transcript repeated itself at every seam.
 */
function mergeKey(word: string): string {
  const stripped = word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
  return stripped === "" ? word.toLowerCase() : stripped;
}

/**
 * Concatenate adjacent chunk transcripts, dropping the words that the overlap
 * duplicated. `left` wins, so the result depends on chunk order, not on which
 * transcript was produced first.
 *
 * Matching is by normalised text plus start time within
 * `OVERLAP_MERGE_TOLERANCE_SEC`, not by a fixed time bucket: a word that lands
 * 60 ms later in the second decode used to straddle a bucket boundary and
 * survive as a duplicate.
 */
export function mergeOverlapWords(
  left: readonly TimedWord[],
  right: readonly TimedWord[],
): TimedWord[] {
  const merged: TimedWord[] = [];
  const byWord = new Map<string, TimedWord[]>();

  const add = (word: TimedWord): void => {
    const key = mergeKey(word.word);
    const candidates = byWord.get(key);
    if (
      candidates !== undefined &&
      candidates.some(
        (existing) =>
          Math.abs(existing.start - word.start) <= OVERLAP_MERGE_TOLERANCE_SEC,
      )
    ) {
      return;
    }
    merged.push(word);
    if (candidates === undefined) byWord.set(key, [word]);
    else candidates.push(word);
  };

  for (const word of left) add(word);
  for (const word of right) add(word);

  return merged.sort((a, b) => a.start - b.start);
}

/** The fields a chunk needs before its transcript counts as reusable. */
export interface TranscriptBearing {
  status: string;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  verifiedAt: number | null;
}

/**
 * A chunk may be reused only when it completed with a verified transcript. A
 * `FAILED` chunk that happens to have an old transcript is not trusted: the
 * failure may be exactly that the transcript was wrong.
 */
export function canReuseTranscript(chunk: TranscriptBearing): boolean {
  return (
    chunk.status === "COMPLETED" &&
    nonEmpty(chunk.transcriptKey) &&
    nonEmpty(chunk.transcriptHash) &&
    typeof chunk.wordCount === "number" &&
    chunk.wordCount > 0 &&
    chunk.verifiedAt !== null
  );
}

export interface EnsureTranscriptsInput<T extends TranscriptBearing> {
  chunks: readonly T[];
  /** Whether the stored transcript can actually be fetched. */
  hasTranscript: (chunk: T) => Promise<boolean> | boolean;
  /** Dispatch one chunk's ASR. Called only when reuse is impossible. */
  dispatch: (chunk: T) => Promise<void>;
}

export interface EnsureTranscriptsResult {
  reused: string[];
  dispatched: string[];
  skipped: string[];
}

/**
 * Reuse first, dispatch second. The result is explicit about both counts so a
 * test (and a log) can assert that a second pass performed zero dispatches.
 *
 * `id` is read structurally so this works with `ChunkRecord` and with Prisma
 * rows without an adapter.
 */
export async function ensureTranscripts<T extends TranscriptBearing & { id: string }>(
  input: EnsureTranscriptsInput<T>,
): Promise<EnsureTranscriptsResult> {
  const reused: string[] = [];
  const dispatched: string[] = [];
  const skipped: string[] = [];

  for (const chunk of input.chunks) {
    if (canReuseTranscript(chunk) && (await input.hasTranscript(chunk))) {
      reused.push(chunk.id);
      continue;
    }
    if (!canReuseTranscript(chunk) && chunk.status !== "PENDING" && chunk.status !== "FAILED") {
      // Terminal without a transcript, or mid-flight: nothing to schedule here.
      skipped.push(chunk.id);
      continue;
    }
    await input.dispatch(chunk);
    dispatched.push(chunk.id);
  }

  return { reused, dispatched, skipped };
}

function nonEmpty(value: string | null): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
