/**
 * Postgres implementation of the render queue ports (T-027).
 *
 * Enqueueing is the same once-only approval transition as `claimForRender`,
 * but it also creates the durable `RenderJob` in the same transaction. A job is
 * therefore never queued without a consumed approval, and an approval is never
 * consumed without a job that records what happened.
 *
 * `fail` marks the candidate `RENDER_FAILED`; retrying requires a fresh
 * approval, which is the review rule from T-025. The queue never silently
 * retries a failed clip.
 *
 * **The claim is the snapshot.** Bounds are read before the conditional
 * `APPROVED -> RENDERED` update, and that update is what seals them: review
 * writes are compare-and-swap on the status they read, so once a row is
 * `RENDERED` no edit or nudge can change its text or its window. A job is
 * therefore rendered from exactly the candidate the operator approved, never a
 * mixture of the old and the new one.
 */

import type { PrismaClient } from "@prisma/client";

import { effectiveBounds } from "../lib/pipeline/review.ts";
import type { QueueJob, QueueJobStatus } from "../lib/pipeline/render-queue.ts";
import {
  MAX_RENDER_ERROR_CHARS,
  assertCompletionProof,
} from "./render-job-store.ts";
import type { RenderCompletionProof } from "./render-job-store.ts";
import type { QueueRunnerStore } from "./render-queue-runner.ts";

export type EnqueueFailureCode =
  | "CANDIDATE_NOT_FOUND"
  | "NOT_APPROVED"
  | "ALREADY_CONSUMED"
  | "INVALID_BOUNDS";

export type EnqueueResult =
  | {
      ok: true;
      jobId: string;
      candidateId: string;
      startSec: number;
      endSec: number;
    }
  | { ok: false; code: EnqueueFailureCode; message: string };

export interface RenderQueueStore extends QueueRunnerStore {
  enqueueApproved(input: {
    candidateId: string;
    userId: string;
  }): Promise<EnqueueResult>;
}

function truncate(message: string): string {
  return message.length <= MAX_RENDER_ERROR_CHARS
    ? message
    : `${message.slice(0, MAX_RENDER_ERROR_CHARS)}\n…truncated`;
}

/**
 * Queue order without a schema change.
 *
 * `RenderJob` has no `createdAt` column, and adding one would mean pushing a
 * schema change at the shared database for a field the id already carries.
 * Prisma's `cuid()` is cuid v1: the first eight base-36 characters after `c`
 * are the creation time in milliseconds, so the id *is* the enqueue timestamp
 * and `id asc` is FIFO. Non-cuid ids (test fixtures, hand-written rows) read
 * as 0 and fall back to the planner's id tie-break.
 */
export function queuedAtFromId(id: string): number {
  if (!/^c[0-9a-z]{8}/.test(id)) return 0;
  const ms = Number.parseInt(id.slice(1, 9), 36);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

function toQueueJob(row: {
  id: string;
  status: string;
  attempts: number;
  startedAt: Date | null;
  candidateId: string;
  candidate: {
    sourceId: string;
    startSec: number;
    endSec: number;
    userStartSec: number | null;
    userEndSec: number | null;
  };
}): QueueJob {
  const bounds = effectiveBounds(row.candidate);
  return {
    id: row.id,
    status: row.status as QueueJobStatus,
    attempts: row.attempts,
    createdAt: queuedAtFromId(row.id),
    startedAt: row.startedAt === null ? null : row.startedAt.getTime(),
    candidateId: row.candidateId,
    sourceId: row.candidate.sourceId,
    startSec: bounds.startSec,
    endSec: bounds.endSec,
  };
}

const JOB_SELECT = {
  id: true,
  status: true,
  attempts: true,
  startedAt: true,
  candidateId: true,
  candidate: {
    select: {
      sourceId: true,
      startSec: true,
      endSec: true,
      userStartSec: true,
      userEndSec: true,
    },
  },
} as const;

export function createPrismaRenderQueueStore(
  db: PrismaClient,
): RenderQueueStore {
  return {
    async enqueueApproved({ candidateId, userId }) {
      return db.$transaction(async (tx) => {
        const candidate = await tx.candidate.findFirst({
          where: { id: candidateId, source: { userId } },
          select: {
            id: true,
            status: true,
            startSec: true,
            endSec: true,
            userStartSec: true,
            userEndSec: true,
          },
        });
        if (candidate === null) {
          return {
            ok: false as const,
            code: "CANDIDATE_NOT_FOUND" as const,
            message: `Candidate ${candidateId} does not exist for this account.`,
          };
        }
        if (candidate.status === "RENDERED") {
          return {
            ok: false as const,
            code: "ALREADY_CONSUMED" as const,
            message: "This candidate's approval has already been consumed.",
          };
        }
        if (candidate.status !== "APPROVED") {
          return {
            ok: false as const,
            code: "NOT_APPROVED" as const,
            message: `Candidate is ${candidate.status}; only an approved candidate may be queued.`,
          };
        }

        const bounds = effectiveBounds(candidate);
        if (
          !Number.isFinite(bounds.startSec) ||
          !Number.isFinite(bounds.endSec) ||
          bounds.durationSec <= 0
        ) {
          return {
            ok: false as const,
            code: "INVALID_BOUNDS" as const,
            message: `Candidate ${candidateId} has invalid render bounds.`,
          };
        }

        const claimed = await tx.candidate.updateMany({
          where: { id: candidateId, status: "APPROVED" },
          data: { status: "RENDERED" },
        });
        if (claimed.count === 0) {
          // The row moved between the read and the claim. Name the real reason:
          // a competing render and an approval invalidated by an edit are
          // different operator mistakes.
          const current = await tx.candidate.findUnique({
            where: { id: candidateId },
            select: { status: true },
          });
          if (current?.status === "RENDERED") {
            return {
              ok: false as const,
              code: "ALREADY_CONSUMED" as const,
              message:
                "Another request consumed this approval first; nothing was queued.",
            };
          }
          return {
            ok: false as const,
            code: "NOT_APPROVED" as const,
            message:
              `The candidate is ${current?.status ?? "no longer approved"}; ` +
              "its approval was invalidated before the queue claimed it. " +
              "Approve it again to queue a render.",
          };
        }

        const job = await tx.renderJob.create({
          data: { candidateId, status: "QUEUED" },
          select: { id: true },
        });

        return {
          ok: true as const,
          jobId: job.id,
          candidateId,
          startSec: bounds.startSec,
          endSec: bounds.endSec,
        };
      });
    },

    async list(limit, userId) {
      // Only active rows matter to the planner. Returning the newest 100 rows
      // instead would hide an old QUEUED job behind a wall of finished ones.
      // A session-scoped drain also filters by owner so one account cannot
      // process or recover another account's queued render.
      const rows = await db.renderJob.findMany({
        where: {
          status: { in: ["QUEUED", "RENDERING"] },
          ...(userId === undefined
            ? {}
            : { candidate: { source: { userId } } }),
        },
        // cuid v1 is time-ordered, so id asc is the enqueue order.
        orderBy: { id: "asc" },
        take: limit,
        select: JOB_SELECT,
      });
      return rows.map((row) => toQueueJob(row));
    },

    async recoverStale(ids, _now) {
      if (ids.length === 0) return 0;
      const result = await db.renderJob.updateMany({
        where: { id: { in: [...ids] }, status: "RENDERING" },
        data: {
          status: "QUEUED",
          error: "Recovered: the previous render process stopped mid-job.",
        },
      });
      return result.count;
    },

    async nextJob() {
      const row = await db.renderJob.findFirst({
        where: { status: "QUEUED" },
        orderBy: { id: "asc" },
        select: JOB_SELECT,
      });
      return row === null ? null : toQueueJob(row);
    },

    async begin(jobId, now) {
      const result = await db.renderJob.updateMany({
        where: { id: jobId, status: "QUEUED" },
        data: {
          status: "RENDERING",
          attempts: { increment: 1 },
          startedAt: new Date(now),
          error: null,
        },
      });
      return result.count === 1;
    },

    async complete(jobId, proof: RenderCompletionProof, now) {
      // Same gate as `render-job-store`: DONE is unreachable without the
      // probed facts, whichever path wrote the row.
      assertCompletionProof(proof);
      const result = await db.renderJob.updateMany({
        where: { id: jobId, status: "RENDERING" },
        data: {
          status: "DONE",
          outputKey: proof.outputKey,
          durationSec: proof.durationSec,
          width: proof.width,
          height: proof.height,
          completedAt: new Date(now),
          error: null,
        },
      });
      return result.count === 1;
    },

    async fail(jobId, error, now) {
      return db.$transaction(async (tx) => {
        const job = await tx.renderJob.updateMany({
          where: { id: jobId, status: { in: ["QUEUED", "RENDERING"] } },
          data: {
            status: "FAILED",
            error: truncate(error),
            completedAt: new Date(now),
          },
        });
        if (job.count === 0) return false;

        const row = await tx.renderJob.findUnique({
          where: { id: jobId },
          select: { candidateId: true },
        });
        if (row !== null) {
          await tx.candidate.updateMany({
            where: { id: row.candidateId, status: "RENDERED" },
            data: { status: "RENDER_FAILED" },
          });
        }
        return true;
      });
    },
  };
}
