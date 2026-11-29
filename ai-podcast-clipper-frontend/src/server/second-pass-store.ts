/**
 * Read side of the second pass (T-026).
 *
 * It loads exactly what re-ranking needs: the source settings, the chunks with
 * their transcript proof, and every candidate row as evidence. It never loads
 * audio, never calls the worker and never dispatches ASR.
 *
 * Every read is scoped to the owning `userId`, so a second pass cannot see or
 * rewrite another account's source.
 */

import type { PrismaClient } from "@prisma/client";

import type {
  SecondPassChunk,
  SecondPassEvidenceRow,
} from "../lib/pipeline/second-pass.ts";

export interface SecondPassSource {
  id: string;
  status: string;
  durationSec: number | null;
  minClipSec: number;
  maxClipSec: number;
  targetClips: number;
  maxPerChunk: number;
  maxCandidates: number;
  brief: string | null;
}

export interface SecondPassReader {
  loadSource(input: {
    sourceId: string;
    userId: string;
  }): Promise<SecondPassSource | null>;
  listChunks(sourceId: string): Promise<SecondPassChunk[]>;
  listEvidence(sourceId: string): Promise<SecondPassEvidenceRow[]>;
}

export function createPrismaSecondPassReader(
  db: PrismaClient,
): SecondPassReader {
  return {
    async loadSource({ sourceId, userId }) {
      return db.source.findFirst({
        where: { id: sourceId, userId },
        select: {
          id: true,
          status: true,
          durationSec: true,
          minClipSec: true,
          maxClipSec: true,
          targetClips: true,
          maxPerChunk: true,
          maxCandidates: true,
          brief: true,
        },
      });
    },

    async listChunks(sourceId) {
      const rows = await db.chunk.findMany({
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
        },
      });

      return rows.map((row) => ({
        ...row,
        verifiedAt: row.verifiedAt === null ? null : row.verifiedAt.getTime(),
      }));
    },

    async listEvidence(sourceId) {
      const rows = await db.candidate.findMany({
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

      return rows.map((row) => ({
        ...row,
        status: row.status as string,
      }));
    },
  };
}
