/**
 * The second pass (T-026): re-rank from stored evidence, never re-transcribe.
 *
 * The expensive part of a scan is ASR. Once a chunk has a verified transcript,
 * changing the brief, the target clip count or the clip bounds must not touch
 * the audio again. This module has **no dispatch function and no ASR import**,
 * so a second pass cannot call the worker even by accident: if a chunk that
 * owns a proposal cannot prove a reusable transcript, the whole pass refuses.
 *
 * What it re-ranks is the evidence already stored on each `PROPOSED` candidate
 * row — its hook, title, description, category, signals and quoted evidence.
 * Approvals, rejections and rendered candidates are operator decisions, not
 * drafts, so they are left alone; they still count against the source cap
 * because they are real rows.
 *
 * Pure: no DB, no network, no clock. The service loads the rows and persists
 * the resulting selection; this module only decides.
 */

import type { CandidateDraft } from "../contracts.ts";
import { planCandidateWrites } from "./candidates.ts";
import type { CapPlan } from "./candidates.ts";
import { selectCandidates } from "./selection.ts";
import type {
  DraftCandidate,
  SelectionContext,
  SelectionResult,
} from "./selection.ts";
import { canReuseTranscript } from "./transcript.ts";

/** The transcript fields a chunk must prove before it may be re-ranked. */
export interface SecondPassChunk {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  status: string;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  verifiedAt: number | null;
}

/** One stored candidate row, used as evidence rather than as a draft. */
export interface SecondPassEvidenceRow {
  id: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  hook: string;
  title: string;
  description: string;
  category: string;
  status: string;
  /** `CandidateScores` as stored; validated here before it is trusted. */
  scores: unknown;
  /** The quoted evidence the model gave; passed through as-is. */
  evidence: unknown;
}

export interface SecondPassInput {
  chunks: readonly SecondPassChunk[];
  /** Every candidate row for the source, whatever its status. */
  evidence: readonly SecondPassEvidenceRow[];
  /** Source settings, re-applied to the stored proposals. */
  context: SelectionContext;
  /** Source cap. Defaults to the product cap (40). */
  maxCandidates?: number;
}

export interface SecondPassSkip {
  id: string;
  reason: string;
}

export interface SecondPassPlan {
  /** Structural guarantee: this module cannot dispatch ASR. */
  readonly asrCalls: 0;
  /** Chunks whose verified transcript was reused. */
  reusedChunks: string[];
  reusedTranscripts: number;
  /** Rows considered for counting, including approvals and rejections. */
  evidenceRows: number;
  /** `PROPOSED` rows that were turned into drafts. */
  considered: number;
  /** `PROPOSED` rows whose stored evidence could not be trusted. */
  skipped: SecondPassSkip[];
  selection: SelectionResult;
  plan: CapPlan;
  /**
   * Chunks whose `PROPOSED` rows the write replaces. This is the union of the
   * chunks that held a proposal and the chunks in the new selection, so a
   * chunk that loses every proposal is still cleared.
   */
  rewrittenChunks: string[];
  note: string;
}

export type SecondPassRefusalCode =
  | "NO_CHUNKS"
  | "TRANSCRIPT_MISSING"
  | "NO_EVIDENCE";

export type SecondPassResult =
  | { ok: true; plan: SecondPassPlan }
  | {
      ok: false;
      code: SecondPassRefusalCode;
      message: string;
      /** Present for `TRANSCRIPT_MISSING`. */
      chunkIds?: string[];
    };

const EVIDENCE_LIMITS = {
  transcript: 4_000,
  audioNotes: 1_000,
  visualNotes: 1_000,
  chatNotes: 1_000,
  uncertainty: 1_000,
} as const;

type EvidenceKey = keyof typeof EVIDENCE_LIMITS;

const EVIDENCE_KEYS = Object.keys(EVIDENCE_LIMITS) as EvidenceKey[];

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** A signal is only trusted when it is a finite number in [0, 1]. */
function unit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > 1) return null;
  return value;
}

function toEvidence(value: unknown): CandidateDraft["evidence"] {
  const record = asRecord(value);
  const out: CandidateDraft["evidence"] = {};
  if (record === null) return out;

  for (const key of EVIDENCE_KEYS) {
    const raw = record[key];
    if (typeof raw !== "string") continue;
    const limit = EVIDENCE_LIMITS[key];
    if (raw.length > limit) continue;
    out[key] = raw;
  }
  return out;
}

type DraftConversion =
  | { ok: true; draft: DraftCandidate }
  | { ok: false; reason: string };

/**
 * Rebuild a draft from a stored row. Every signal must still be a valid
 * probability: a row with missing or out-of-range scores is skipped rather than
 * silently scored as zero, because that would change the evidence.
 */
function toDraft(
  row: SecondPassEvidenceRow,
  chunk: SecondPassChunk,
): DraftConversion {
  const scores = asRecord(row.scores);
  if (scores === null) {
    return { ok: false, reason: "no stored scores" };
  }

  const transcript = unit(scores.transcript);
  const audio = unit(scores.audio);
  const visual = unit(scores.visual);
  const chat = unit(scores.chat);
  const modelConfidence = unit(scores.modelConfidence);

  if (
    transcript === null ||
    audio === null ||
    visual === null ||
    chat === null ||
    modelConfidence === null
  ) {
    return {
      ok: false,
      reason: "stored signals are incomplete or outside [0, 1]",
    };
  }

  return {
    ok: true,
    draft: {
      id: row.id,
      chunkId: row.chunkId,
      chunkStartSec: chunk.startSec,
      chunkEndSec: chunk.endSec,
      draft: {
        startSec: row.startSec,
        endSec: row.endSec,
        hook: row.hook,
        title: row.title,
        description: row.description,
        category: row.category,
        signals: { transcript, audio, visual, chat, modelConfidence },
        confidence: modelConfidence,
        evidence: toEvidence(row.evidence),
      },
    },
  };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function planSecondPass(input: SecondPassInput): SecondPassResult {
  const { chunks, evidence, context } = input;

  if (chunks.length === 0) {
    return {
      ok: false,
      code: "NO_CHUNKS",
      message: "This source has no chunks, so there is nothing to re-rank.",
    };
  }

  const proposals = evidence.filter((row) => row.status === "PROPOSED");
  if (proposals.length === 0) {
    return {
      ok: false,
      code: "NO_EVIDENCE",
      message:
        "There are no proposals awaiting review to re-rank. Approvals, rejections and rendered candidates are operator decisions and are never re-ranked.",
    };
  }

  const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const proposalChunkIds = [
    ...new Set(proposals.map((row) => row.chunkId)),
  ].sort();

  const missing = proposalChunkIds.filter((chunkId) => {
    const chunk = chunkById.get(chunkId);
    return chunk === undefined || !canReuseTranscript(chunk);
  });
  if (missing.length > 0) {
    return {
      ok: false,
      code: "TRANSCRIPT_MISSING",
      message:
        `Re-ranking needs a stored, verified transcript for every chunk with a proposal. ` +
        `Missing for: ${missing.join(", ")}. Nothing was transcribed; rescan the affected ` +
        "chunk first, or reject its stale proposals.",
      chunkIds: missing,
    };
  }

  const drafts: DraftCandidate[] = [];
  const skipped: SecondPassSkip[] = [];

  for (const row of proposals) {
    const chunk = chunkById.get(row.chunkId);
    if (chunk === undefined) {
      skipped.push({ id: row.id, reason: "owning chunk is missing" });
      continue;
    }
    const converted = toDraft(row, chunk);
    if (!converted.ok) {
      skipped.push({ id: row.id, reason: converted.reason });
      continue;
    }
    drafts.push(converted.draft);
  }

  if (drafts.length === 0) {
    return {
      ok: false,
      code: "NO_EVIDENCE",
      message:
        `All ${plural(proposals.length, "stored proposal", "stored proposals")} ` +
        "have unusable evidence, so none can be re-ranked.",
    };
  }

  const selection = selectCandidates(drafts, context);

  const rewrittenChunks = [
    ...new Set([
      ...proposalChunkIds,
      ...selection.selected.map((candidate) => candidate.chunkId),
    ]),
  ].sort();
  const rewriteSet = new Set(rewrittenChunks);

  // Rows in other chunks are real rows and still occupy the source cap. This
  // matches the transaction in `saveSelection`, which recounts them there.
  const existingOutsideChunks = evidence.filter(
    (row) => !rewriteSet.has(row.chunkId),
  ).length;

  const plan = planCandidateWrites(selection, {
    existingOutsideChunks,
    ...(input.maxCandidates === undefined ? {} : { max: input.maxCandidates }),
  });

  const reusedChunks = proposalChunkIds.filter((chunkId) => {
    const chunk = chunkById.get(chunkId);
    return chunk !== undefined && canReuseTranscript(chunk);
  });

  const written = plan.accepted.length;
  const overCap = plan.dropped.length;
  const skippedNote =
    skipped.length === 0
      ? ""
      : ` ${plural(skipped.length, "row was", "rows were")} skipped for unusable evidence.`;

  const note =
    existingOutsideChunks >= plan.max && written === 0
      ? `Re-ranked ${plural(drafts.length, "stored proposal", "stored proposals")} across ` +
        `${plural(reusedChunks.length, "chunk", "chunks")} from the persisted transcripts. ` +
        `No ASR call was made. The source already holds its ${plan.max}-candidate maximum ` +
        `outside these chunks, so nothing was written.${skippedNote}`
      : `Re-ranked ${plural(drafts.length, "stored proposal", "stored proposals")} across ` +
        `${plural(reusedChunks.length, "chunk", "chunks")} from the persisted transcripts. ` +
        `No ASR call was made. ${written} written, ${overCap} over the ` +
        `${plan.max}-candidate cap.${skippedNote}`;

  return {
    ok: true,
    plan: {
      asrCalls: 0,
      reusedChunks,
      reusedTranscripts: reusedChunks.length,
      evidenceRows: evidence.length,
      considered: drafts.length,
      skipped,
      selection,
      plan,
      rewrittenChunks,
      note,
    },
  };
}
