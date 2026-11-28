/**
 * Turning a selection into database rows (T-024), without touching the DB.
 *
 * `selectCandidates` decides *what* is worth keeping; this module decides how
 * many of those decisions fit inside the per-source cap and what a row must
 * carry. Keeping it pure means the cap arithmetic and the idempotency rule can
 * be tested without Postgres:
 *
 *  - candidates are ranked 1..N in selection order, so the UI never re-sorts
 *  - a re-run replaces only the chunk's PROPOSED rows, so a retry cannot
 *    duplicate records and cannot delete an approval
 *  - rows already stored outside the chunks being rewritten count against the
 *    cap, but rows inside them do not (they are about to be replaced)
 *
 * Evidence is stored as-is. It is the audit trail: what the model claimed and
 * what the measurements said, not a recomputed summary.
 */

import { MAX_CANDIDATES_PER_SOURCE } from "./discovery.ts";
import type { SelectedCandidate, SelectionResult } from "./selection.ts";

export interface CandidateScores {
  transcript: number;
  audio: number;
  visual: number;
  chat: number;
  modelConfidence: number;
  briefMatch: number;
  total: number;
}

export interface CandidateWrite {
  chunkId: string;
  startSec: number;
  endSec: number;
  hook: string;
  title: string;
  description: string;
  category: string;
  score: number;
  scores: CandidateScores;
  evidence: Record<string, unknown>;
  rank: number;
}

export interface CapPlanInput {
  /** Candidates already stored for this source outside the rewritten chunks. */
  existingOutsideChunks: number;
  /** Defaults to the product cap (40). */
  max?: number;
}

export interface CapPlan {
  accepted: CandidateWrite[];
  /** Valid selections that did not fit under the source cap. */
  dropped: CandidateWrite[];
  /** Cap actually applied. */
  max: number;
  /** Room left after this write. */
  remaining: number;
}

function assertCount(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be an integer >= 0, got ${value}`);
  }
}

function toScores(candidate: SelectedCandidate): CandidateScores {
  return {
    transcript: candidate.signals.transcript,
    audio: candidate.signals.audio,
    visual: candidate.signals.visual,
    chat: candidate.signals.chat,
    modelConfidence: candidate.signals.modelConfidence,
    briefMatch: candidate.signals.briefMatch,
    total: candidate.score,
  };
}

/**
 * One selected candidate -> one row. `rank` is taken from the selection, so a
 * stored candidate keeps the position the operator saw.
 */
export function toCandidateWrite(candidate: SelectedCandidate): CandidateWrite {
  if (candidate.draft.hook.trim() === "") {
    throw new RangeError(`candidate ${candidate.id} has an empty hook`);
  }
  if (!(candidate.endSec > candidate.startSec)) {
    throw new RangeError(
      `candidate ${candidate.id} has an invalid window ${candidate.startSec} -> ${candidate.endSec}`,
    );
  }

  return {
    chunkId: candidate.chunkId,
    startSec: candidate.startSec,
    endSec: candidate.endSec,
    hook: candidate.draft.hook,
    title: candidate.draft.title,
    description: candidate.draft.description,
    category: candidate.draft.category,
    score: candidate.score,
    scores: toScores(candidate),
    evidence: { ...candidate.draft.evidence },
    rank: candidate.rank,
  };
}

/**
 * Map a selection to rows and enforce the source cap.
 *
 * Order is the ranker's, and truncation happens at the end, so the operator
 * always sees the best candidates rather than whichever chunk finished first.
 */
export function planCandidateWrites(
  selection: Pick<SelectionResult, "selected">,
  input: CapPlanInput,
): CapPlan {
  assertCount(input.existingOutsideChunks, "existingOutsideChunks");
  const max = input.max ?? MAX_CANDIDATES_PER_SOURCE;
  assertCount(max, "max");
  if (max < 1 || max > MAX_CANDIDATES_PER_SOURCE) {
    throw new RangeError(
      `max must be in [1, ${MAX_CANDIDATES_PER_SOURCE}], got ${max}`,
    );
  }

  const ordered = [...selection.selected].sort(
    (a, b) => a.rank - b.rank || b.score - a.score || a.id.localeCompare(b.id),
  );
  const rows = ordered.map(toCandidateWrite);

  const room = Math.max(0, max - input.existingOutsideChunks);
  return {
    accepted: rows.slice(0, room),
    dropped: rows.slice(room),
    max,
    remaining: Math.max(0, room - Math.min(room, rows.length)),
  };
}

/**
 * Chunk ids whose PROPOSED rows are replaced by this write. Approvals and
 * rejections are deliberately excluded from the replacement.
 */
export function rewrittenChunkIds(
  selection: Pick<SelectionResult, "selected">,
): string[] {
  return [
    ...new Set(selection.selected.map((candidate) => candidate.chunkId)),
  ].sort();
}
