/**
 * Prisma adapter for the source producer.
 *
 * Every method is one statement. Idempotency comes from the schema's
 * `@@unique([sourceId, index])` on Section and Chunk, not from a "check first"
 * read: two producer invocations racing on the same source both write, and the
 * unique key makes the second write a no-op (or a P2002 that is swallowed).
 *
 * `update: {}` on upsert is deliberate. Re-running a producer must never move an
 * existing chunk's range: a chunk may already have a run attached, and shifting
 * its boundaries underneath a dispatch would corrupt every downstream timestamp.
 * A layout change is a new source, not an update in place.
 */

import type { PrismaClient } from "@prisma/client";

import type {
  ChunkRef,
  ChunkUpsert,
  ProducerSource,
  ProducerStore,
  SectionUpsert,
  SourceLifecycle,
} from "../lib/pipeline/producer.ts";

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export function createPrismaProducerStore(db: PrismaClient): ProducerStore {
  return {
    async loadSource(sourceId: string): Promise<ProducerSource | null> {
      const row = await db.source.findUnique({
        where: { id: sourceId },
        select: {
          id: true,
          status: true,
          durationSec: true,
          sectionSec: true,
          chunkSec: true,
          overlapSec: true,
        },
      });
      if (row === null) return null;
      return {
        id: row.id,
        status: row.status as SourceLifecycle,
        durationSec: row.durationSec,
        sectionSec: row.sectionSec,
        chunkSec: row.chunkSec,
        overlapSec: row.overlapSec,
      };
    },

    async upsertSection(
      input: SectionUpsert,
    ): Promise<{ id: string; created: boolean }> {
      try {
        const existing = await db.section.findUnique({
          where: {
            sourceId_index: { sourceId: input.sourceId, index: input.index },
          },
          select: { id: true },
        });
        if (existing !== null) return { id: existing.id, created: false };

        const row = await db.section.create({
          data: {
            sourceId: input.sourceId,
            index: input.index,
            startSec: input.startSec,
            endSec: input.endSec,
          },
          select: { id: true },
        });
        return { id: row.id, created: true };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // A concurrent producer won the insert; adopt its row.
        const row = await db.section.findUniqueOrThrow({
          where: {
            sourceId_index: { sourceId: input.sourceId, index: input.index },
          },
          select: { id: true },
        });
        return { id: row.id, created: false };
      }
    },

    async upsertChunk(
      input: ChunkUpsert,
    ): Promise<{ id: string; created: boolean }> {
      try {
        const existing = await db.chunk.findUnique({
          where: {
            sourceId_index: { sourceId: input.sourceId, index: input.index },
          },
          select: { id: true },
        });
        if (existing !== null) return { id: existing.id, created: false };

        const row = await db.chunk.create({
          data: {
            sourceId: input.sourceId,
            sectionId: input.sectionId,
            index: input.index,
            startSec: input.startSec,
            endSec: input.endSec,
          },
          select: { id: true },
        });
        return { id: row.id, created: true };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const row = await db.chunk.findUniqueOrThrow({
          where: {
            sourceId_index: { sourceId: input.sourceId, index: input.index },
          },
          select: { id: true },
        });
        return { id: row.id, created: false };
      }
    },

    async setSourceStatus(
      sourceId: string,
      status: SourceLifecycle,
    ): Promise<void> {
      await db.source.update({
        where: { id: sourceId },
        data: { status },
      });
    },

    async firstUnfinishedChunk(sourceId: string): Promise<ChunkRef | null> {
      const row = await db.chunk.findFirst({
        where: {
          sourceId,
          status: { notIn: ["COMPLETED", "SKIPPED"] },
        },
        orderBy: { index: "asc" },
        select: { id: true, index: true },
      });
      return row === null ? null : { id: row.id, index: row.index };
    },

    async nextChunk(
      sourceId: string,
      afterIndex: number,
    ): Promise<ChunkRef | null> {
      const row = await db.chunk.findFirst({
        where: { sourceId, index: { gt: afterIndex } },
        orderBy: { index: "asc" },
        select: { id: true, index: true },
      });
      return row === null ? null : { id: row.id, index: row.index };
    },

    async loadChunk(
      chunkId: string,
    ): Promise<{ id: string; sourceId: string; index: number } | null> {
      const row = await db.chunk.findUnique({
        where: { id: chunkId },
        select: { id: true, sourceId: true, index: true },
      });
      return row ?? null;
    },
  };
}
