/**
 * Postgres (Neon) implementation of the scan/reconcile persistence ports.
 *
 * The database is the source of truth for a chunk's state. Every method is a
 * single conditional write, so an event replay, a double-delivered webhook or
 * two reconcilers in the same tick can never move a chunk twice:
 *
 *   - `claim`       WHERE id AND status AND attempts      (exactly one winner)
 *   - `setRun`      WHERE id AND attempts AND not terminal
 *   - `setStage`    WHERE id AND runId AND status not ahead of the target
 *   - `commit`      WHERE id AND runId AND attempts AND not terminal
 *   - `requeue`     WHERE id AND status AND attempts AND startedAt (the snapshot)
 *
 * Dates are stored as DateTime and exposed to the pure state machine as epoch
 * milliseconds, so no caller has to think about `Date` objects.
 */

import type { PrismaClient } from "@prisma/client";
import type { SourceKind } from "@prisma/client";

import {
  DEFAULT_MAX_ATTEMPTS,
  EXHAUSTED_LAST_ERROR,
  canComplete,
  claimForScan,
} from "../lib/pipeline/chunk-state.ts";
import type { ChunkRecord, ChunkStatus } from "../lib/pipeline/chunk-state.ts";
import { statusesUpTo } from "../lib/pipeline/scan-run.ts";
import type {
  ChunkRunStore,
  ClaimScanResult,
  CommitResult,
  ReconcileStore,
  StoredChunk,
} from "../lib/pipeline/scan-run.ts";

/** Keeps a hostile worker message from bloating the row. */
const MAX_ERROR_CHARS = 1_000;

const CHUNK_SELECT = {
  id: true,
  sourceId: true,
  sectionId: true,
  startSec: true,
  endSec: true,
  status: true,
  attempts: true,
  runId: true,
  lastError: true,
  audioKey: true,
  audioDurationSec: true,
  audioBytes: true,
  transcriptKey: true,
  transcriptHash: true,
  wordCount: true,
  sceneCount: true,
  rmsPeak: true,
  startedAt: true,
  verifiedAt: true,
  source: { select: { kind: true, url: true } },
} as const;

interface ChunkRow {
  id: string;
  sourceId: string;
  sectionId: string;
  startSec: number;
  endSec: number;
  status: ChunkStatus;
  attempts: number;
  runId: string | null;
  lastError: string | null;
  audioKey: string | null;
  audioDurationSec: number | null;
  audioBytes: number | null;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  sceneCount: number | null;
  rmsPeak: number | null;
  startedAt: Date | null;
  verifiedAt: Date | null;
  source: { kind: SourceKind; url: string | null };
}

function epoch(value: Date | null): number | null {
  return value === null ? null : value.getTime();
}

function toRecord(row: ChunkRow): ChunkRecord {
  return {
    id: row.id,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    startedAt: epoch(row.startedAt),
    audioKey: row.audioKey,
    transcriptKey: row.transcriptKey,
    transcriptHash: row.transcriptHash,
    wordCount: row.wordCount,
    // `Chunk` has no observationsKey column yet, so the key is carried through
    // the workflow and the wire contract but not persisted. Adding the column
    // is a migration, which is out of scope for this checkpoint.
    observationsKey: null,
    audioDurationSec: row.audioDurationSec,
    expectedDurationSec: Math.max(0, row.endSec - row.startSec),
    verifiedAt: epoch(row.verifiedAt),
    audioBytes: row.audioBytes,
    sceneCount: row.sceneCount,
    rmsPeak: row.rmsPeak,
  };
}

function limitError(message: string): string {
  return message.length > MAX_ERROR_CHARS
    ? `${message.slice(0, MAX_ERROR_CHARS - 1)}…`
    : message;
}

export interface PrismaChunkStore extends ChunkRunStore, ReconcileStore {}

export function createPrismaChunkStore(db: PrismaClient): PrismaChunkStore {
  return {
    /* ------------------------------------------------------ ChunkRunStore */

    async claim(chunkId: string, now: number): Promise<ClaimScanResult> {
      const row = await db.chunk.findUnique({
        where: { id: chunkId },
        select: CHUNK_SELECT,
      });
      if (row === null) return { ok: false, reason: "missing" };

      const record = toRecord(row);
      const decision = claimForScan(record, now);
      if (!decision.ok) return { ok: false, reason: decision.reason };

      const next = decision.chunk;
      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          status: row.status,
          attempts: row.attempts,
        },
        data: {
          status: next.status,
          attempts: next.attempts,
          startedAt: new Date(now),
          // A new attempt must never inherit the previous run's id.
          runId: null,
          lastError: null,
        },
      });

      // Someone else claimed it between the read and the write.
      if (result.count === 0) return { ok: false, reason: "busy" };

      return {
        ok: true,
        claimed: {
          chunk: next,
          slice: {
            sourceId: row.sourceId,
            sectionId: row.sectionId,
            startSec: row.startSec,
            endSec: row.endSec,
            sourceKind: row.source.kind,
            sourceUrl: row.source.url,
          },
          runId: null,
        },
      };
    },

    async release(
      chunkId: string,
      attempts: number,
      _now: number,
    ): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          attempts,
          // Only an attempt that never recorded a run may be undone: once a
          // runId exists the worker may already be spending money.
          runId: null,
          status: { notIn: ["COMPLETED", "SKIPPED"] },
        },
        data: {
          status: "PENDING",
          // The attempt never reached the worker, so it must not count against
          // maxAttempts. The CAS on `attempts` still makes this a single-winner
          // operation.
          attempts: Math.max(0, attempts - 1),
          startedAt: null,
          lastError: null,
        },
      });
      return result.count > 0;
    },

    async setRun(
      chunkId: string,
      runId: string,
      attempts: number,
    ): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          attempts,
          status: { notIn: ["COMPLETED", "SKIPPED"] },
        },
        data: { runId },
      });
      return result.count > 0;
    },

    async setStage(
      chunkId: string,
      runId: string,
      stage: ChunkStatus,
      _now: number,
    ): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          runId,
          // Forward only: a stale poll cannot walk the chunk backwards.
          status: { in: statusesUpTo(stage) },
        },
        data: { status: stage },
      });
      return result.count > 0;
    },

    async commitCompleted(
      chunkId: string,
      runId: string,
      completed: ChunkRecord,
      now: number,
    ): Promise<CommitResult> {
      // Belt and braces: the caller decided, but the adapter refuses to write
      // a COMPLETED row that is not actually complete.
      const check = canComplete(completed);
      if (!check.ok) {
        return { ok: false, reason: "incomplete", missing: check.missing };
      }

      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          runId,
          attempts: completed.attempts,
          status: { notIn: ["COMPLETED", "SKIPPED"] },
        },
        data: {
          status: "COMPLETED",
          audioKey: completed.audioKey,
          audioDurationSec: completed.audioDurationSec,
          audioBytes: completed.audioBytes ?? null,
          transcriptKey: completed.transcriptKey,
          transcriptHash: completed.transcriptHash,
          wordCount: completed.wordCount,
          sceneCount: completed.sceneCount ?? null,
          rmsPeak: completed.rmsPeak ?? null,
          verifiedAt:
            completed.verifiedAt === null
              ? null
              : new Date(completed.verifiedAt),
          completedAt: new Date(now),
          lastError: null,
        },
      });

      if (result.count === 0) return { ok: false, reason: "superseded" };
      return { ok: true };
    },

    async fail(
      chunkId: string,
      runId: string | null,
      error: string,
      _now: number,
    ): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          status: { notIn: ["COMPLETED", "SKIPPED"] },
          ...(runId === null ? {} : { runId }),
        },
        data: {
          status: "FAILED",
          // `startedAt` is deliberately kept: it is the backoff clock, and the
          // reconciler needs it to decide when the next attempt is due.
          lastError: limitError(error),
        },
      });
      return result.count > 0;
    },

    async skip(
      chunkId: string,
      runId: string | null,
      reason: string,
    ): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: chunkId,
          status: { notIn: ["COMPLETED", "SKIPPED"] },
          ...(runId === null ? {} : { runId }),
        },
        data: { status: "SKIPPED", lastError: limitError(reason) },
      });
      return result.count > 0;
    },

    /* ----------------------------------------------------- ReconcileStore */

    async listNonTerminal(limit: number): Promise<StoredChunk[]> {
      const rows = await db.chunk.findMany({
        where: { status: { notIn: ["COMPLETED", "SKIPPED"] } },
        orderBy: { startedAt: "asc" },
        take: limit,
        select: CHUNK_SELECT,
      });

      return rows.map((row) => ({
        chunk: toRecord(row),
        runId: row.runId,
        lastError: row.lastError,
      }));
    },

    async requeue(
      target: StoredChunk,
      now: number,
      reason: string,
    ): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: target.chunk.id,
          status: target.chunk.status,
          attempts: target.chunk.attempts,
          startedAt:
            target.chunk.startedAt === null
              ? null
              : new Date(target.chunk.startedAt),
        },
        data: {
          status: "PENDING",
          // The retry is a *new* attempt waiting to be claimed, but the
          // timestamp marks it as monitored so a lost event is re-detected.
          startedAt: new Date(now),
          runId: null,
          lastError: limitError(reason),
        },
      });
      return result.count > 0;
    },

    async markExhausted(target: StoredChunk): Promise<boolean> {
      const result = await db.chunk.updateMany({
        where: {
          id: target.chunk.id,
          status: target.chunk.status,
          attempts: target.chunk.attempts,
          // Already reported: keep the write idempotent across ticks.
          NOT: { lastError: EXHAUSTED_LAST_ERROR },
        },
        data: {
          status: "FAILED",
          lastError: EXHAUSTED_LAST_ERROR,
        },
      });
      return result.count > 0;
    },
  };
}
