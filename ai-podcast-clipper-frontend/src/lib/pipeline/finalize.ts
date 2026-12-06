/**
 * The source-level trim: many drafted chunks become the 3-8 clips the product
 * promises.
 *
 * Drafting works one chunk at a time and is capped at three per chunk, so a
 * three-hour recording can legitimately produce forty proposals. The product
 * answer is not forty clips; it is a short ranked list. This module decides when
 * that trim is allowed to run and refuses the two cases where it would destroy
 * work: a source that is still scanning, and a source whose chunks have not all
 * finished drafting (a trim now would drop a proposal that a later chunk would
 * outrank, and the operator would see the list change under them).
 *
 * It decides nothing about *which* clips survive — `planSecondPass` does that,
 * from the stored evidence, with no ASR. This is only the gate.
 */

export const FINALIZE_READY_STATUSES: readonly string[] = [
  "REVIEW",
  "DONE",
  "PAUSED_QUOTA",
  "PAUSED_APPROVAL",
];

export interface FinalizeSource {
  id: string;
  status: string;
  durationSec: number | null;
  targetClips: number;
  minClipSec: number;
  maxClipSec: number;
  maxPerChunk: number;
  maxCandidates: number;
}

export interface FinalizeChunk {
  id: string;
  index: number;
  status: string;
  verifiedAt: number | null;
  draftedAt: number | null;
}

export interface FinalizeGateInput {
  source: FinalizeSource;
  chunks: readonly FinalizeChunk[];
  /** Every candidate row for the source, whatever its status. */
  evidenceCount: number;
}

export type FinalizeRefusalCode =
  | "SOURCE_BUSY"
  | "SOURCE_DURATION_UNKNOWN"
  | "INVALID_SOURCE"
  | "NO_CHUNKS"
  | "CHUNKS_PENDING"
  | "NO_EVIDENCE";

export type FinalizeGateResult =
  | { ok: true; chunks: number; undraftedChunks: number }
  | {
      ok: false;
      code: FinalizeRefusalCode;
      message: string;
      pendingChunkIds?: string[];
    };

function invalidSource(source: FinalizeSource): string | null {
  if (!Number.isInteger(source.targetClips) || source.targetClips < 1) {
    return `targetClips must be a positive integer, got ${source.targetClips}.`;
  }
  if (!Number.isFinite(source.minClipSec) || source.minClipSec <= 0) {
    return `minClipSec must be > 0, got ${source.minClipSec}.`;
  }
  if (
    !Number.isFinite(source.maxClipSec) ||
    source.maxClipSec < source.minClipSec
  ) {
    return `maxClipSec (${source.maxClipSec}) must be >= minClipSec (${source.minClipSec}).`;
  }
  if (
    !Number.isInteger(source.maxPerChunk) ||
    source.maxPerChunk < 1 ||
    source.maxPerChunk > 3
  ) {
    return `maxPerChunk must be an integer in [1, 3], got ${source.maxPerChunk}.`;
  }
  if (
    !Number.isInteger(source.maxCandidates) ||
    source.maxCandidates < 1 ||
    source.maxCandidates > 40
  ) {
    return `maxCandidates must be an integer in [1, 40], got ${source.maxCandidates}.`;
  }
  return null;
}

/**
 * A chunk owes drafting when it has verified evidence and no `draftedAt`.
 *
 * `SKIPPED` and `FAILED` chunks that never verified are not owed: there is no
 * evidence to draft from, and waiting for them would stall the source forever.
 */
export function undraftedChunks(
  chunks: readonly FinalizeChunk[],
): FinalizeChunk[] {
  return chunks.filter(
    (chunk) => chunk.verifiedAt !== null && chunk.draftedAt === null,
  );
}

export function gateFinalize(input: FinalizeGateInput): FinalizeGateResult {
  const { source, chunks, evidenceCount } = input;

  if (!FINALIZE_READY_STATUSES.includes(source.status)) {
    return {
      ok: false,
      code: "SOURCE_BUSY",
      message:
        `The source is ${source.status}. The final trim runs once scanning has ` +
        "finished, because re-ranking mid-scan would race the chunk writes.",
    };
  }
  if (source.durationSec === null || source.durationSec <= 0) {
    return {
      ok: false,
      code: "SOURCE_DURATION_UNKNOWN",
      message:
        "The source has no verified duration, so its proposals cannot be validated.",
    };
  }
  const problem = invalidSource(source);
  if (problem !== null) {
    return { ok: false, code: "INVALID_SOURCE", message: problem };
  }

  if (chunks.length === 0) {
    return {
      ok: false,
      code: "NO_CHUNKS",
      message: "The source has no chunks, so there is nothing to trim.",
    };
  }

  const pending = undraftedChunks(chunks);
  if (pending.length > 0) {
    return {
      ok: false,
      code: "CHUNKS_PENDING",
      message:
        `${pending.length} chunk${pending.length === 1 ? "" : "s"} still owe a ` +
        "drafting pass, so trimming now would drop a proposal that a later chunk " +
        "could outrank.",
      pendingChunkIds: pending.map((chunk) => chunk.id),
    };
  }

  if (evidenceCount === 0) {
    return {
      ok: false,
      code: "NO_EVIDENCE",
      message:
        "No stored proposal exists for this source, so there is nothing to rank.",
    };
  }

  return { ok: true, chunks: chunks.length, undraftedChunks: 0 };
}
