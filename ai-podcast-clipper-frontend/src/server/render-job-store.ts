/**
 * RenderJob transitions.
 *
 * `DONE` is only reachable through `complete`, and `complete` refuses a record
 * that has not been verified. That is the database half of T-009: the renderer
 * probes the file, and this store will not write a success without the probed
 * facts.
 *
 * Ordering (one clip at a time, resume after restart) belongs to T-027's queue;
 * this module only owns the state transitions.
 */

import type { PrismaClient } from "@prisma/client";

export interface RenderCompletionProof {
  outputKey: string;
  durationSec: number;
  width: number;
  height: number;
}

export class RenderCompletionError extends Error {
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(`refusing to mark a render DONE: ${reasons.join("; ")}`);
    this.name = "RenderCompletionError";
    this.reasons = reasons;
  }
}

export function assertCompletionProof(proof: RenderCompletionProof): void {
  const reasons: string[] = [];

  if (typeof proof.outputKey !== "string" || proof.outputKey.trim() === "") {
    reasons.push("outputKey is empty");
  }
  if (!Number.isFinite(proof.durationSec) || proof.durationSec <= 0) {
    reasons.push(`durationSec is not a positive number (${proof.durationSec})`);
  }
  if (!Number.isInteger(proof.width) || proof.width <= 0) {
    reasons.push(`width is not a positive integer (${proof.width})`);
  }
  if (!Number.isInteger(proof.height) || proof.height <= 0) {
    reasons.push(`height is not a positive integer (${proof.height})`);
  }

  if (reasons.length > 0) throw new RenderCompletionError(reasons);
}

export interface RenderJobStore {
  /** QUEUED or FAILED -> RENDERING. Returns false when another worker won. */
  begin(jobId: string, now: number): Promise<boolean>;
  /** RENDERING -> DONE, with the verified facts. */
  complete(jobId: string, proof: RenderCompletionProof, now: number): Promise<boolean>;
  /** RENDERING or QUEUED -> FAILED. */
  fail(jobId: string, error: string, now: number): Promise<boolean>;
}

export const MAX_RENDER_ERROR_CHARS = 4_000;

function truncate(message: string): string {
  return message.length <= MAX_RENDER_ERROR_CHARS
    ? message
    : `${message.slice(0, MAX_RENDER_ERROR_CHARS)}\n…truncated`;
}

interface RenderJobTable {
  updateMany(call: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

export function createPrismaRenderJobStore(db: PrismaClient): RenderJobStore {
  const table = db.renderJob as unknown as RenderJobTable;

  return {
    async begin(jobId, now) {
      const result = await table.updateMany({
        where: { id: jobId, status: { in: ["QUEUED", "FAILED"] } },
        data: {
          status: "RENDERING",
          attempts: { increment: 1 },
          startedAt: new Date(now),
          error: null,
        },
      });
      return result.count === 1;
    },

    async complete(jobId, proof, now) {
      assertCompletionProof(proof);
      const result = await table.updateMany({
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
      const result = await table.updateMany({
        where: { id: jobId, status: { in: ["QUEUED", "RENDERING"] } },
        data: {
          status: "FAILED",
          error: truncate(error),
          completedAt: new Date(now),
        },
      });
      return result.count === 1;
    },
  };
}
