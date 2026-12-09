/**
 * First-pass drafting service: one verified chunk -> `PROPOSED` rows.
 *
 * The decision logic lives in `~/lib/pipeline/drafting` and is pure. This module
 * is only the boundary: it reads the chunk, its transcript and its observations,
 * hands them to the planner, and persists the result through the same
 * transactional `saveSelection` the second pass uses. There is no dispatch port
 * here, so drafting cannot start a GPU run even by accident.
 *
 * Everything external is injected (`db`, an object reader, the discovery client)
 * so the whole service is testable without Neon, B2 or Gemini.
 */

import type { PrismaClient } from "@prisma/client";

import { ChunkObservationsSchema } from "../lib/contracts.ts";
import { withChatEvidence } from "../lib/pipeline/chat-evidence.ts";
import type { ChatBucket } from "../lib/contracts.ts";
import {
  ChunkTranscriptSchema,
  type ChunkTranscript,
} from "../lib/pipeline/transcript.ts";
import { planDrafting } from "../lib/pipeline/drafting.ts";
import type {
  DraftingChunk,
  DraftingResult,
  DraftingSource,
} from "../lib/pipeline/drafting.ts";
import type { DiscoveryClient } from "../lib/pipeline/discovery.ts";
import type { SaveSelectionResult, StoreResult } from "./candidate-store.ts";
import type { SelectionResult } from "../lib/pipeline/selection.ts";

/** Minimal object reader, so a test never needs S3. */
export interface ObjectReader {
  readText(key: string): Promise<string>;
}

export interface DraftServiceResult {
  chunkId: string;
  sourceId: string;
  /** Drafted proposals written to `Candidate`. */
  accepted: number;
  note: string;
  model: string;
}

export type DraftOutcome =
  | { ok: true; value: DraftServiceResult }
  | {
      ok: false;
      code:
        | "CHUNK_MISSING"
        | "SOURCE_MISSING"
        | "OBSERVATIONS_UNREADABLE"
        | "TRANSCRIPT_UNREADABLE"
        | "SELECTION_REJECTED"
        | "STORE_UNAVAILABLE"
        | DraftingRefusalCodeOf;
      message: string;
      retryAfterSec?: number | null;
    };

type DraftingRefusalCodeOf = Extract<DraftingResult, { ok: false }>["code"];

export interface DraftServiceDeps {
  db: PrismaClient;
  objects: ObjectReader;
  /** Resolved per run, so a missing key refuses before any chunk is loaded. */
  resolveDiscovery: () => DiscoveryClient;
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
  /**
   * Optional chat evidence for this chunk (Twitch VODs only). Returning null, an
   * empty array or throwing leaves the observations untouched: chat is a
   * signal, never a reason a draft fails.
   */
  loadChat?: (chunkId: string) => Promise<readonly ChatBucket[] | null>;
}

const CHUNK_SELECT = {
  id: true,
  sourceId: true,
  index: true,
  startSec: true,
  endSec: true,
  status: true,
  transcriptKey: true,
  transcriptHash: true,
  wordCount: true,
  observationsKey: true,
  verifiedAt: true,
} as const;

const SOURCE_SELECT = {
  id: true,
  durationSec: true,
  brief: true,
  category: true,
  targetClips: true,
  minClipSec: true,
  maxClipSec: true,
  maxPerChunk: true,
  maxCandidates: true,
} as const;

function toDraftingChunk(row: {
  id: string;
  sourceId: string;
  index: number;
  startSec: number;
  endSec: number;
  status: string;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  observationsKey: string | null;
  verifiedAt: Date | null;
}): DraftingChunk {
  return {
    id: row.id,
    sourceId: row.sourceId,
    index: row.index,
    startSec: row.startSec,
    endSec: row.endSec,
    status: row.status,
    transcriptKey: row.transcriptKey,
    transcriptHash: row.transcriptHash,
    wordCount: row.wordCount,
    observationsKey: row.observationsKey,
    verifiedAt: row.verifiedAt === null ? null : row.verifiedAt.getTime(),
  };
}

function toDraftingSource(row: {
  id: string;
  durationSec: number | null;
  brief: string | null;
  category: string | null;
  targetClips: number;
  minClipSec: number;
  maxClipSec: number;
  maxPerChunk: number;
  maxCandidates: number;
}): DraftingSource {
  return {
    id: row.id,
    // A source probe that never ran leaves this null; the chunk end is a lower
    // bound the planner already uses, so zero here is safe and never widened.
    durationSec: row.durationSec ?? 0,
    brief: row.brief,
    category: row.category,
    targetClips: row.targetClips,
    minClipSec: row.minClipSec,
    maxClipSec: row.maxClipSec,
    maxPerChunk: row.maxPerChunk,
    maxCandidates: row.maxCandidates,
  };
}

export function createDraftService(deps: DraftServiceDeps) {
  return {
    /**
     * Draft one chunk. Idempotent: a retry rewrites the same chunk's `PROPOSED`
     * rows through `saveSelection`, and approved/rejected/rendered rows are
     * never touched because the store only deletes `PROPOSED`.
     */
    async draftChunk(chunkId: string): Promise<DraftOutcome> {
      const chunkRow = await deps.db.chunk.findUnique({
        where: { id: chunkId },
        select: CHUNK_SELECT,
      });
      if (chunkRow === null) {
        return {
          ok: false,
          code: "CHUNK_MISSING",
          message: `Chunk ${chunkId} does not exist.`,
        };
      }

      const sourceRow = await deps.db.source.findUnique({
        where: { id: chunkRow.sourceId },
        select: SOURCE_SELECT,
      });
      if (sourceRow === null) {
        return {
          ok: false,
          code: "SOURCE_MISSING",
          message: `Source ${chunkRow.sourceId} for chunk ${chunkId} is missing.`,
        };
      }

      const chunk = toDraftingChunk(chunkRow);
      if (chunk.transcriptKey === null) {
        return {
          ok: false,
          code: "CHUNK_NOT_VERIFIED",
          message: `Chunk ${chunkId} has no stored transcript to draft from.`,
        };
      }

      let transcript: ChunkTranscript;
      try {
        transcript = ChunkTranscriptSchema.parse(
          JSON.parse(await deps.objects.readText(chunk.transcriptKey)),
        );
      } catch {
        return {
          ok: false,
          code: "TRANSCRIPT_UNREADABLE",
          message:
            `The transcript object for chunk ${chunkId} is missing or not a ` +
            "valid chunk transcript.",
        };
      }

      // Observations are optional evidence: a transcript-only chunk still
      // drafts, it just cannot ground audio/visual/chat claims.
      let observations = null;
      if (chunk.observationsKey !== null) {
        try {
          observations = ChunkObservationsSchema.parse(
            JSON.parse(await deps.objects.readText(chunk.observationsKey)),
          );
        } catch {
          return {
            ok: false,
            code: "OBSERVATIONS_UNREADABLE",
            message:
              `The observations object for chunk ${chunkId} is missing or not a ` +
              "valid chunk observation set, so its signal claims cannot be grounded.",
          };
        }
        if (observations !== null && observations.chunkId !== chunkId) {
          return {
            ok: false,
            code: "OBSERVATIONS_UNREADABLE",
            message:
              `The stored observations belong to ${observations.chunkId}, not ` +
              `${chunkId}.`,
          };
        }
      }

      // Stored Twitch chat is merged last: it is authoritative for the chunk
      // window, and a failure to read it must not remove the audio/visual
      // evidence the worker already measured.
      if (observations !== null && deps.loadChat !== undefined) {
        try {
          const chat = await deps.loadChat(chunkId);
          if (chat !== null && chat.length > 0) {
            observations = withChatEvidence(observations, chat);
          }
        } catch {
          // Ignored by design: see `DraftServiceDeps.loadChat`.
        }
      }

      const existingOutsideChunks = await deps.db.candidate.count({
        where: { sourceId: chunk.sourceId, chunkId: { not: chunkId } },
      });

      const planned = await planDrafting({
        chunk,
        source: toDraftingSource(sourceRow),
        transcript,
        observations,
        discovery: deps.resolveDiscovery(),
        existingOutsideChunks,
      });

      if (!planned.ok) {
        // A chunk that produced nothing is finished, not pending: waiting on it
        // would stall the source trim forever. Every other refusal leaves
        // `draftedAt` null so the chunk is retried once the cause is fixed.
        if (planned.code === "NO_CANDIDATES") {
          await deps.db.chunk.update({
            where: { id: chunkId },
            data: { draftedAt: new Date(), draftError: planned.message },
          });
        } else {
          await deps.db.chunk.update({
            where: { id: chunkId },
            data: { draftError: planned.message },
          });
        }
        return {
          ok: false,
          code: planned.code,
          message: planned.message,
          ...(planned.retryAfterSec === undefined
            ? {}
            : { retryAfterSec: planned.retryAfterSec }),
        };
      }

      const saved = await deps.saveSelection({
        sourceId: chunk.sourceId,
        selection: { selected: planned.plan.selection.selected },
        rewriteChunkIds: planned.plan.rewrittenChunks,
      });
      if (!saved.ok) {
        return {
          ok: false,
          code: "STORE_UNAVAILABLE",
          message: `The candidate write for chunk ${chunkId} was rejected (${saved.code}: ${saved.message}).`,
        };
      }

      // Drafting is finished for this chunk, whatever it produced. The source
      // trim reads this to know it is not about to outrank a pending chunk.
      await deps.db.chunk.update({
        where: { id: chunkId },
        data: { draftedAt: new Date(), draftError: null },
      });

      if (deps.audit !== undefined) {
        await deps.audit({
          sourceId: chunk.sourceId,
          actor: "system:drafting",
          action: "candidates.drafted",
          detail: {
            chunkId,
            model: planned.plan.model,
            drafted: planned.plan.drafted,
            selected: planned.plan.selection.selected.length,
            written: saved.accepted,
            overCap: saved.dropped,
            groundedAdjustments: planned.plan.groundedAdjustments,
          },
        });
      }

      return {
        ok: true,
        value: {
          chunkId,
          sourceId: chunk.sourceId,
          accepted: saved.accepted,
          note: planned.plan.note,
          model: planned.plan.model,
        },
      };
    },
  };
}

export type DraftService = ReturnType<typeof createDraftService>;
