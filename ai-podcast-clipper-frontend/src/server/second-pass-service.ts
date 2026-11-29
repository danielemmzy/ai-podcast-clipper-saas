/**
 * Second-pass orchestration (T-026).
 *
 * It loads the source, proves every proposal's chunk still has a verified
 * transcript, re-ranks the stored evidence and persists the result through the
 * same transactional `saveSelection` a scan uses. There is no dispatch port in
 * this service at all — the zero-ASR guarantee is structural, not a runtime
 * check that could be bypassed.
 *
 * The service refuses to run while a source is actively scanning or rendering,
 * because re-ranking would race the chunk writes. It is allowed once the
 * source is in review, done, or paused with its completed work preserved.
 */

import { planSecondPass } from "../lib/pipeline/second-pass.ts";
import type { SelectionResult } from "../lib/pipeline/selection.ts";
import type { SaveSelectionResult, StoreResult } from "./candidate-store.ts";
import type {
  SecondPassReader,
  SecondPassSource,
} from "./second-pass-store.ts";

/** Statuses whose completed work is stable enough to re-rank. */
export const RERANKABLE_STATUSES: readonly string[] = [
  "REVIEW",
  "DONE",
  "PAUSED_QUOTA",
  "PAUSED_APPROVAL",
];

export type SecondPassFailureCode =
  | "SOURCE_NOT_FOUND"
  | "SOURCE_BUSY"
  | "SOURCE_DURATION_UNKNOWN"
  | "INVALID_SOURCE"
  | "NO_CHUNKS"
  | "TRANSCRIPT_MISSING"
  | "NO_EVIDENCE"
  | "SAVE_FAILED";

export type SecondPassRunResult =
  | {
      ok: true;
      readonly asrCalls: 0;
      /** Chunks whose persisted transcript was reused. */
      reusedChunks: number;
      evidenceRows: number;
      considered: number;
      skipped: number;
      target: number;
      selected: number;
      accepted: number;
      dropped: number;
      rewrittenChunks: string[];
      message: string;
    }
  | {
      ok: false;
      code: SecondPassFailureCode;
      message: string;
      chunkIds?: string[];
    };

export interface SecondPassServicePorts {
  reader: SecondPassReader;
  /** The same transactional write a scan uses; it re-enforces the source cap. */
  save: (input: {
    sourceId: string;
    selection: Pick<SelectionResult, "selected">;
    rewriteChunkIds?: readonly string[];
  }) => Promise<StoreResult<SaveSelectionResult>>;
}

export interface SecondPassService {
  rerank(input: {
    sourceId: string;
    userId: string;
  }): Promise<SecondPassRunResult>;
}

function invalidSource(source: SecondPassSource): string | null {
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

function failure(
  code: SecondPassFailureCode,
  message: string,
  chunkIds?: string[],
): SecondPassRunResult {
  return chunkIds === undefined
    ? { ok: false, code, message }
    : { ok: false, code, message, chunkIds };
}

export function createSecondPassService(
  ports: SecondPassServicePorts,
): SecondPassService {
  return {
    async rerank({ sourceId, userId }) {
      const source = await ports.reader.loadSource({ sourceId, userId });
      if (source === null) {
        return failure(
          "SOURCE_NOT_FOUND",
          `Source ${sourceId} does not exist for this account.`,
        );
      }

      if (!RERANKABLE_STATUSES.includes(source.status)) {
        return failure(
          "SOURCE_BUSY",
          `The source is ${source.status}. Re-ranking is available once scanning has ` +
            "finished (review, done, or paused with completed work).",
        );
      }

      if (source.durationSec === null || source.durationSec <= 0) {
        return failure(
          "SOURCE_DURATION_UNKNOWN",
          "The source has no verified duration, so stored proposals cannot be validated.",
        );
      }

      const configProblem = invalidSource(source);
      if (configProblem !== null) {
        return failure("INVALID_SOURCE", configProblem);
      }

      const [chunks, evidence] = await Promise.all([
        ports.reader.listChunks(sourceId),
        ports.reader.listEvidence(sourceId),
      ]);

      const planned = planSecondPass({
        chunks,
        evidence,
        context: {
          durationSec: source.durationSec,
          minClipSec: source.minClipSec,
          maxClipSec: source.maxClipSec,
          targetClips: source.targetClips,
          maxPerChunk: source.maxPerChunk,
          ...(source.brief === null ? {} : { brief: source.brief }),
        },
        maxCandidates: source.maxCandidates,
      });

      if (!planned.ok) {
        return failure(planned.code, planned.message, planned.chunkIds);
      }

      const saved = await ports.save({
        sourceId,
        selection: planned.plan.selection,
        rewriteChunkIds: planned.plan.rewrittenChunks,
      });

      if (!saved.ok) {
        return failure("SAVE_FAILED", saved.message);
      }

      return {
        ok: true,
        asrCalls: 0,
        reusedChunks: planned.plan.reusedTranscripts,
        evidenceRows: planned.plan.evidenceRows,
        considered: planned.plan.considered,
        skipped: planned.plan.skipped.length,
        target: planned.plan.selection.target,
        selected: planned.plan.selection.selected.length,
        accepted: saved.accepted,
        dropped: saved.dropped,
        rewrittenChunks: saved.replacedChunks,
        message:
          `Re-ranked ${planned.plan.considered} stored proposal` +
          `${planned.plan.considered === 1 ? "" : "s"} from ` +
          `${planned.plan.reusedTranscripts} persisted transcript` +
          `${planned.plan.reusedTranscripts === 1 ? "" : "s"} with no ASR. ` +
          `${saved.accepted} written, ${saved.dropped} over the cap` +
          `${planned.plan.skipped.length === 0 ? "" : `, ${planned.plan.skipped.length} skipped`}.`,
      };
    },
  };
}
