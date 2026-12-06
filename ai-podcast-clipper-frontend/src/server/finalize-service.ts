/**
 * The source-level trim, as a system step rather than an operator click.
 *
 * It reuses `planSecondPass` — the same pure planner behind the review page's
 * "Re-rank from stored evidence" action — so the automatic trim and the manual
 * one cannot disagree about caps, de-duplication, boundary snapping or which
 * rows are protected. There is no dispatch port here and no discovery client:
 * the trim ranks proposals that already exist and never spends a GPU second or
 * a Gemini call.
 *
 * Approved, rejected and rendered rows are not drafts. `selectCandidates` and
 * `saveSelection` both treat them as real work, so an automatic trim can never
 * delete a decision the operator already made.
 */

import type { PrismaClient } from "@prisma/client";

import {
  gateFinalize,
  undraftedChunks,
  type FinalizeChunk,
  type FinalizeGateResult,
  type FinalizeSource,
} from "../lib/pipeline/finalize.ts";
import { planSecondPass } from "../lib/pipeline/second-pass.ts";
import type {
  SecondPassChunk,
  SecondPassEvidenceRow,
} from "../lib/pipeline/second-pass.ts";
import type { SaveSelectionResult, StoreResult } from "./candidate-store.ts";
import type { SelectionResult } from "../lib/pipeline/selection.ts";

export interface FinalizeServiceDeps {
  db: PrismaClient;
  saveSelection: (input: {
    sourceId: string;
    selection: Pick<SelectionResult, "selected">;
    rewriteChunkIds: readonly string[];
  }) => Promise<StoreResult<SaveSelectionResult>>;
  audit?: (event: {
    sourceId: string;
    actor: string;
    action: string;
    detail: Record<string, unknown>;
  }) => Promise<void>;
}

export type FinalizeOutcome =
  | {
      ok: true;
      sourceId: string;
      target: number;
      selected: number;
      accepted: number;
      dropped: number;
      reusedChunks: number;
      message: string;
    }
  | {
      ok: false;
      code:
        | Exclude<FinalizeGateResult, { ok: true }>["code"]
        | "SOURCE_NOT_FOUND"
        | "RANKING_REFUSED"
        | "SAVE_FAILED";
      message: string;
      pendingChunkIds?: string[];
    };

/** True when every verified chunk of the source has finished drafting. */
export async function sourceFullyDrafted(
  db: PrismaClient,
  sourceId: string,
): Promise<boolean> {
  const chunks = await db.chunk.findMany({
    where: { sourceId },
    select: { id: true, verifiedAt: true, draftedAt: true },
  });
  if (chunks.length === 0) return false;
  return (
    undraftedChunks(
      chunks.map((chunk) => ({
        id: chunk.id,
        index: 0,
        status: "COMPLETED",
        verifiedAt:
          chunk.verifiedAt === null ? null : chunk.verifiedAt.getTime(),
        draftedAt: chunk.draftedAt === null ? null : chunk.draftedAt.getTime(),
      })),
    ).length === 0
  );
}

export function createFinalizeService(deps: FinalizeServiceDeps) {
  return {
    async finalizeSource(sourceId: string): Promise<FinalizeOutcome> {
      const source = await deps.db.source.findUnique({
        where: { id: sourceId },
        select: {
          id: true,
          status: true,
          durationSec: true,
          targetClips: true,
          minClipSec: true,
          maxClipSec: true,
          maxPerChunk: true,
          maxCandidates: true,
          brief: true,
        },
      });
      if (source === null) {
        return {
          ok: false,
          code: "SOURCE_NOT_FOUND",
          message: `Source ${sourceId} does not exist.`,
        };
      }

      const [chunkRows, evidenceCount] = await Promise.all([
        deps.db.chunk.findMany({
          where: { sourceId },
          orderBy: { index: "asc" },
          select: {
            id: true,
            index: true,
            startSec: true,
            endSec: true,
            status: true,
            transcriptKey: true,
            transcriptHash: true,
            wordCount: true,
            verifiedAt: true,
            draftedAt: true,
          },
        }),
        deps.db.candidate.count({ where: { sourceId } }),
      ]);

      const gateSource: FinalizeSource = {
        id: source.id,
        status: source.status,
        durationSec: source.durationSec,
        targetClips: source.targetClips,
        minClipSec: source.minClipSec,
        maxClipSec: source.maxClipSec,
        maxPerChunk: source.maxPerChunk,
        maxCandidates: source.maxCandidates,
      };

      const chunks: FinalizeChunk[] = chunkRows.map((chunk) => ({
        id: chunk.id,
        index: chunk.index,
        status: chunk.status,
        verifiedAt:
          chunk.verifiedAt === null ? null : chunk.verifiedAt.getTime(),
        draftedAt: chunk.draftedAt === null ? null : chunk.draftedAt.getTime(),
      }));

      const gate = gateFinalize({
        source: gateSource,
        chunks,
        evidenceCount,
      });
      if (!gate.ok) {
        return {
          ok: false,
          code: gate.code,
          message: gate.message,
          ...(gate.pendingChunkIds === undefined
            ? {}
            : { pendingChunkIds: gate.pendingChunkIds }),
        };
      }

      const evidenceRows = await deps.db.candidate.findMany({
        where: { sourceId },
        orderBy: [{ chunkId: "asc" }, { rank: "asc" }, { score: "desc" }],
        select: {
          id: true,
          chunkId: true,
          startSec: true,
          endSec: true,
          hook: true,
          title: true,
          description: true,
          category: true,
          status: true,
          scores: true,
          evidence: true,
        },
      });

      const planned = planSecondPass({
        chunks: chunkRows.map(
          (chunk): SecondPassChunk => ({
            id: chunk.id,
            index: chunk.index,
            startSec: chunk.startSec,
            endSec: chunk.endSec,
            status: chunk.status,
            transcriptKey: chunk.transcriptKey,
            transcriptHash: chunk.transcriptHash,
            wordCount: chunk.wordCount,
            verifiedAt:
              chunk.verifiedAt === null ? null : chunk.verifiedAt.getTime(),
          }),
        ),
        evidence: evidenceRows.map(
          (row): SecondPassEvidenceRow => ({
            id: row.id,
            chunkId: row.chunkId,
            startSec: row.startSec,
            endSec: row.endSec,
            hook: row.hook,
            title: row.title,
            description: row.description,
            category: row.category,
            status: row.status,
            scores: row.scores,
            evidence: row.evidence,
          }),
        ),
        context: {
          durationSec: source.durationSec ?? 0,
          minClipSec: source.minClipSec,
          maxClipSec: source.maxClipSec,
          targetClips: source.targetClips,
          maxPerChunk: source.maxPerChunk,
          ...(source.brief === null ? {} : { brief: source.brief }),
        },
        maxCandidates: source.maxCandidates,
      });

      if (!planned.ok) {
        return {
          ok: false,
          code: "RANKING_REFUSED",
          message: planned.message,
        };
      }

      const saved = await deps.saveSelection({
        sourceId,
        selection: planned.plan.selection,
        rewriteChunkIds: planned.plan.rewrittenChunks,
      });
      if (!saved.ok) {
        return {
          ok: false,
          code: "SAVE_FAILED",
          message: saved.message,
        };
      }

      const message =
        `Trimmed ${planned.plan.considered} stored proposal` +
        `${planned.plan.considered === 1 ? "" : "s"} down to the best ` +
        `${saved.accepted} of a ${planned.plan.selection.target}-clip target. ` +
        `${saved.dropped} over the cap. No ASR and no model call.`;

      if (deps.audit !== undefined) {
        await deps.audit({
          sourceId,
          actor: "system:finalize",
          action: "candidates.finalized",
          detail: {
            considered: planned.plan.considered,
            target: planned.plan.selection.target,
            selected: planned.plan.selection.selected.length,
            written: saved.accepted,
            dropped: saved.dropped,
            reusedChunks: planned.plan.reusedTranscripts,
          },
        });
      }

      return {
        ok: true,
        sourceId,
        target: planned.plan.selection.target,
        selected: planned.plan.selection.selected.length,
        accepted: saved.accepted,
        dropped: saved.dropped,
        reusedChunks: planned.plan.reusedTranscripts,
        message,
      };
    },
  };
}

export type FinalizeService = ReturnType<typeof createFinalizeService>;
