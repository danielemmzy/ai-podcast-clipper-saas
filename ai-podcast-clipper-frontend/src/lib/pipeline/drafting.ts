/**
 * The first pass (T-022): a verified chunk becomes `PROPOSED` candidate rows.
 *
 * This is the step that was missing between "the GPU measured a chunk" and
 * "the operator has clips to review". It has no ASR and no network of its own:
 * the discovery client is injected, the transcript and observations are handed
 * in already validated, and everything it decides is pure, so the same inputs
 * always produce the same rows.
 *
 * Ordering is deliberate and must not be shuffled:
 *
 *   1. refuse a chunk that is not verified (evidence without a verified
 *      transcript is not evidence);
 *   2. build the prompt from the *stored* transcript, in global seconds;
 *   3. ask the model, which may legitimately return zero candidates;
 *   4. ground the model's signal claims in the measured observations, so a
 *      hallucinated "loud moment" cannot lift a rank on its own;
 *   5. apply the deterministic product caps (3 per chunk, 40 per source,
 *      target 3-8) through `selectCandidates`;
 *   6. hand the surviving rows to `planCandidateWrites` for the source cap.
 *
 * A model that invents a timestamp is refused by `parseDiscoveryText` before
 * anything reaches this module, so nothing here repairs a bad window.
 */

import type { CandidateDraft, ChunkObservations } from "../contracts.ts";
import type { DiscoveryClient } from "./discovery.ts";
import {
  ConsentRequiredError,
  HARD_MAX_PER_CHUNK,
  QuotaExhaustedError,
} from "./discovery.ts";
import type {
  SelectionContext,
  SelectionResult,
  DraftCandidate,
} from "./selection.ts";
import { selectCandidates } from "./selection.ts";
import type { CapPlan } from "./candidates.ts";
import { planCandidateWrites } from "./candidates.ts";
import type { ChunkTranscript } from "./transcript.ts";
import { toGlobalWords } from "./transcript.ts";

/** Seconds of transcript that become one prompt line. */
export const PROMPT_LINE_SEC = 8;

/** A signal claim from the model is discounted when nothing was measured. */
export const UNMEASURED_SIGNAL_FACTOR = 0.5;

/** Above this RMS (dBFS) a window counts as loud enough to support `audio`. */
export const LOUD_WINDOW_DBFS = -24;

export interface DraftingChunk {
  id: string;
  sourceId: string;
  index: number;
  /** Global chunk bounds. */
  startSec: number;
  endSec: number;
  status: string;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  observationsKey: string | null;
  verifiedAt: number | null;
}

export interface DraftingSource {
  id: string;
  /** Real source duration, from the adapter probe. */
  durationSec: number;
  brief: string | null;
  category: string | null;
  targetClips: number;
  minClipSec: number;
  maxClipSec: number;
  maxPerChunk: number;
  maxCandidates: number;
}

export interface DraftingInput {
  chunk: DraftingChunk;
  source: DraftingSource;
  /** The stored transcript for this chunk, already validated. */
  transcript: ChunkTranscript;
  /** Measured observations, when the worker produced them. */
  observations?: ChunkObservations | null;
  discovery: DiscoveryClient;
  /**
   * Candidate rows that live outside this chunk. They still occupy the source
   * cap, exactly as `saveSelection` recounts them.
   */
  existingOutsideChunks: number;
}

export interface DraftingPlan {
  /** Structural guarantee: this module never transcribes. */
  readonly asrCalls: 0;
  /** The prompt that was sent, kept for the audit row. */
  prompt: string;
  model: string;
  /** The model's own note, if it returned one. */
  modelNotes: string | null;
  /** Valid drafts the model returned inside the per-chunk cap. */
  drafted: number;
  /** Valid drafts dropped because of the per-chunk cap. */
  droppedByCap: number;
  /** Drafts whose signal claims were discounted for lack of measurement. */
  groundedAdjustments: number;
  selection: SelectionResult;
  plan: CapPlan;
  /** Chunks whose `PROPOSED` rows the write replaces. */
  rewrittenChunks: string[];
  note: string;
}

export type DraftingRefusalCode =
  | "CHUNK_NOT_VERIFIED"
  | "TRANSCRIPT_MISMATCH"
  | "TRANSCRIPT_OUTSIDE_CHUNK"
  | "CHUNK_RANGE_INVALID"
  | "CLIP_WINDOW_INVALID"
  | "CONSENT_REQUIRED"
  | "QUOTA_EXHAUSTED"
  | "NO_CANDIDATES";

export type DraftingResult =
  | { ok: true; plan: DraftingPlan }
  | {
      ok: false;
      code: DraftingRefusalCode;
      message: string;
      /** Set for `QUOTA_EXHAUSTED`, so the caller can schedule a retry. */
      retryAfterSec?: number | null;
    };

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/* ------------------------------------------------------------------ prompt */

/**
 * Render the chunk transcript as prompt lines in global seconds.
 *
 * Segments are not stored — only words are — so lines are built by bucketing
 * words into `PROMPT_LINE_SEC` windows. A line always carries both its global
 * start and end, because the model is told to answer in global seconds.
 */
export function formatTranscriptForPrompt(
  transcript: ChunkTranscript,
  lineSec = PROMPT_LINE_SEC,
): string {
  if (!Number.isFinite(lineSec) || lineSec <= 0) {
    throw new RangeError(`lineSec must be positive, got ${lineSec}`);
  }
  const words = toGlobalWords(transcript);
  if (words.length === 0) return "";

  const lines: string[] = [];
  let bucketStart = words[0]!.start;
  let bucketEnd = words[0]!.end;
  let parts: string[] = [];

  const flush = () => {
    if (parts.length === 0) return;
    lines.push(
      `[${round2(bucketStart)}-${round2(bucketEnd)}] ${parts.join(" ")}`,
    );
    parts = [];
  };

  for (const word of words) {
    if (word.start - bucketStart >= lineSec) {
      flush();
      bucketStart = word.start;
    }
    parts.push(word.word);
    bucketEnd = Math.max(bucketEnd, word.end);
  }
  flush();

  return lines.join("\n");
}

/* --------------------------------------------------------------- grounding */

/**
 * Discount a model's signal claims that the measurements do not support.
 *
 * Only `audio` and `visual` and `chat` are grounded, because those are the three
 * the worker actually measured. `transcript` and `modelConfidence` are the
 * model's own reading of the text and are left alone. A window with no scene
 * cut and no loudness sample cannot claim a strong visual or audio signal, so
 * the claim is halved rather than zeroed — the moment may still be good, it
 * just may not lean on evidence that does not exist.
 */
export function groundDraftSignals(
  draft: CandidateDraft,
  observations: ChunkObservations | null,
): { draft: CandidateDraft; adjustments: number } {
  if (observations === null) return { draft, adjustments: 0 };

  let adjustments = 0;
  const signals = { ...draft.signals };

  const inWindow = <T extends { atSec: number }>(rows: readonly T[]) =>
    rows.filter(
      (row) => row.atSec >= draft.startSec && row.atSec <= draft.endSec,
    );

  const loudWindows = inWindow(observations.loudness).filter(
    (sample) => sample.rmsDbfs >= LOUD_WINDOW_DBFS,
  );
  const sceneCuts = inWindow(
    observations.sceneCuts.map((atSec) => ({ atSec })),
  );
  const chatBuckets = inWindow(observations.chat ?? []).filter(
    (bucket) => bucket.count > 0,
  );

  if (signals.audio >= 0.5 && loudWindows.length === 0) {
    signals.audio = clamp01(signals.audio * UNMEASURED_SIGNAL_FACTOR);
    adjustments += 1;
  }
  if (signals.visual >= 0.5 && sceneCuts.length === 0) {
    signals.visual = clamp01(signals.visual * UNMEASURED_SIGNAL_FACTOR);
    adjustments += 1;
  }
  if (signals.chat >= 0.5 && chatBuckets.length === 0) {
    signals.chat = clamp01(signals.chat * UNMEASURED_SIGNAL_FACTOR);
    adjustments += 1;
  }

  return {
    draft: { ...draft, signals },
    adjustments,
  };
}

/* -------------------------------------------------------------------- plan */

function toSelectionContext(
  source: DraftingSource,
  transcript: ChunkTranscript,
  maxPerChunk: number,
): SelectionContext {
  return {
    durationSec: Math.max(source.durationSec, transcript.endSec),
    minClipSec: source.minClipSec,
    maxClipSec: source.maxClipSec,
    targetClips: source.targetClips,
    maxPerChunk,
    words: toGlobalWords(transcript),
    ...(source.brief === null || source.brief.trim() === ""
      ? {}
      : { brief: source.brief }),
  };
}

/**
 * Draft one verified chunk into candidate rows.
 *
 * The only side effect is the injected discovery call. Everything else is a
 * decision, which is why this can be tested with a fake client and no clock.
 */
export async function planDrafting(
  input: DraftingInput,
): Promise<DraftingResult> {
  const { chunk, source, transcript, discovery } = input;

  // 1. Evidence has to be real before it can be drafted from.
  if (chunk.verifiedAt === null || chunk.transcriptKey === null) {
    return {
      ok: false,
      code: "CHUNK_NOT_VERIFIED",
      message:
        `Chunk ${chunk.id} has no verified transcript, so no candidate may be ` +
        "drafted from it.",
    };
  }
  if (!(chunk.endSec > chunk.startSec)) {
    return {
      ok: false,
      code: "CHUNK_RANGE_INVALID",
      message: `Chunk ${chunk.id} has range ${chunk.startSec}-${chunk.endSec}.`,
    };
  }
  if (
    source.minClipSec <= 0 ||
    source.maxClipSec < source.minClipSec ||
    !Number.isFinite(source.minClipSec) ||
    !Number.isFinite(source.maxClipSec)
  ) {
    return {
      ok: false,
      code: "CLIP_WINDOW_INVALID",
      message:
        `Source ${source.id} has clip window ${source.minClipSec}-` +
        `${source.maxClipSec} s, which is not positive with max >= min.`,
    };
  }

  if (transcript.chunkId !== chunk.id) {
    return {
      ok: false,
      code: "TRANSCRIPT_MISMATCH",
      message: `The stored transcript belongs to ${transcript.chunkId}, not ${chunk.id}.`,
    };
  }
  // A hundredth of a second of slack absorbs the worker's rounding.
  if (
    transcript.startSec < chunk.startSec - 0.01 ||
    transcript.endSec > chunk.endSec + 0.01
  ) {
    return {
      ok: false,
      code: "TRANSCRIPT_OUTSIDE_CHUNK",
      message:
        `The transcript covers ${transcript.startSec}-${transcript.endSec} s, ` +
        `which does not fit chunk ${chunk.id} (${chunk.startSec}-${chunk.endSec}).`,
    };
  }

  const transcriptText = formatTranscriptForPrompt(transcript);
  if (transcriptText === "") {
    return {
      ok: false,
      code: "TRANSCRIPT_MISMATCH",
      message: `Chunk ${chunk.id} has a transcript with no words to analyse.`,
    };
  }

  const maxPerChunk = Math.min(
    HARD_MAX_PER_CHUNK,
    Math.max(1, Math.trunc(source.maxPerChunk)),
  );
  const context = toSelectionContext(source, transcript, maxPerChunk);

  // 2. Ask the model. Zero candidates is an acceptable, non-exceptional answer.
  let outcome;
  try {
    outcome = await discovery.discover({
      chunkId: chunk.id,
      startSec: chunk.startSec,
      endSec: chunk.endSec,
      durationSec: Math.max(source.durationSec, chunk.endSec),
      transcript: transcriptText,
      ...(source.brief === null || source.brief.trim() === ""
        ? {}
        : { brief: source.brief }),
      ...(source.category === null || source.category.trim() === ""
        ? {}
        : { category: source.category }),
      minClipSec: source.minClipSec,
      maxClipSec: source.maxClipSec,
      maxPerChunk,
    });
  } catch (error) {
    if (error instanceof ConsentRequiredError) {
      return {
        ok: false,
        code: "CONSENT_REQUIRED",
        message: error.message,
      };
    }
    if (error instanceof QuotaExhaustedError) {
      return {
        ok: false,
        code: "QUOTA_EXHAUSTED",
        message: error.message,
        retryAfterSec: error.retryAfterSec,
      };
    }
    if (error instanceof Error) {
      return {
        ok: false,
        code: "NO_CANDIDATES",
        message: `Discovery failed for chunk ${chunk.id}: ${error.message}`,
      };
    }
    throw error;
  }

  // 3. Ground the claims, then build the drafts the selector expects.
  const observations = input.observations ?? null;
  let adjustments = 0;
  const drafts: DraftCandidate[] = outcome.candidates.map(
    (candidate, index) => {
      const grounded = groundDraftSignals(candidate, observations);
      adjustments += grounded.adjustments;
      return {
        id: `${chunk.id}:${index}`,
        chunkId: chunk.id,
        chunkStartSec: chunk.startSec,
        chunkEndSec: chunk.endSec,
        draft: grounded.draft,
      };
    },
  );

  if (drafts.length === 0) {
    return {
      ok: false,
      code: "NO_CANDIDATES",
      message:
        `The model proposed no candidate for chunk ${chunk.id}. A chunk without ` +
        "a self-contained moment is left undrafted rather than filled.",
    };
  }

  // 4. Product caps, deterministically.
  const selection = selectCandidates(drafts, context);

  const plan = planCandidateWrites(selection, {
    existingOutsideChunks: input.existingOutsideChunks,
    max: source.maxCandidates,
  });

  const written = plan.accepted.length;
  const note =
    `Drafted chunk ${chunk.id} (${chunk.startSec}-${chunk.endSec} s) with ` +
    `${outcome.model}: ${plural(drafts.length, "valid proposal", "valid proposals")}, ` +
    `${selection.selected.length} selected, ${written} written, ` +
    `${plan.dropped.length} over the ${plan.max}-candidate source cap` +
    (adjustments === 0
      ? "."
      : `, ${plural(adjustments, "signal claim", "signal claims")} discounted for lack of measurement.`);

  return {
    ok: true,
    plan: {
      asrCalls: 0,
      prompt: transcriptText,
      model: outcome.model,
      modelNotes: outcome.notes ?? null,
      drafted: drafts.length,
      droppedByCap: outcome.dropped.length,
      groundedAdjustments: adjustments,
      selection,
      plan,
      rewrittenChunks: [chunk.id],
      note,
    },
  };
}
