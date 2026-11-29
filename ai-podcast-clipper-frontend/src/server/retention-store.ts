/**
 * Postgres reads and deletes for the retention sweep (T-028).
 *
 * The planner in `lib/pipeline/retention.ts` decides what is safe to remove; this
 * module is the only place that reads the rows and deletes them. Two properties
 * matter:
 *
 *  - **Ownership is part of every query.** A source or artefact belonging to a
 *    different account is indistinguishable from a missing one, so a mistyped id
 *    cannot delete someone else's object.
 *  - **A source is "unfinished" for a real reason.** A candidate awaiting a
 *    decision, an approval waiting to render, a failed render that can be
 *    re-approved, *and* a live `RenderJob` all mean the stored copy is still
 *    needed. The job check is separate because enqueueing moves the candidate to
 *    `RENDERED` before the clip exists.
 */

import type { PrismaClient } from "@prisma/client";

import type {
  RetentionArtifact,
  RetentionSourceState,
} from "../lib/pipeline/retention.ts";

/** Candidate states that still need the source to render. */
export const UNFINISHED_CANDIDATE_STATUSES = [
  "PROPOSED",
  "APPROVED",
  "RENDER_FAILED",
] as const;

/** A job in one of these states will still read the source. */
export const ACTIVE_RENDER_STATUSES = ["QUEUED", "RENDERING"] as const;

export interface RetentionStore {
  /** `null` when the source does not exist for this account. */
  loadSourceState(input: {
    sourceId: string;
    userId: string;
  }): Promise<RetentionSourceState | null>;
  listArtifacts(input: {
    sourceId: string;
    userId: string;
  }): Promise<RetentionArtifact[]>;
  /** `true` only when exactly one owned row was removed. */
  removeArtifact(input: {
    artifactId: string;
    sourceId: string;
    userId: string;
  }): Promise<boolean>;
}

export function createPrismaRetentionStore(db: PrismaClient): RetentionStore {
  return {
    async loadSourceState({ sourceId, userId }) {
      const source = await db.source.findFirst({
        where: { id: sourceId, userId },
        select: { id: true, status: true },
      });
      if (source === null) return null;

      const [unfinishedCandidates, activeJobs] = await Promise.all([
        db.candidate.count({
          where: {
            sourceId,
            status: { in: [...UNFINISHED_CANDIDATE_STATUSES] },
          },
        }),
        db.renderJob.count({
          where: {
            status: { in: [...ACTIVE_RENDER_STATUSES] },
            candidate: { sourceId },
          },
        }),
      ]);

      return {
        sourceId: source.id,
        status: source.status,
        unfinished: unfinishedCandidates + activeJobs,
      };
    },

    async listArtifacts({ sourceId, userId }) {
      const rows = await db.artifact.findMany({
        where: { sourceId, source: { userId } },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          sourceId: true,
          kind: true,
          s3Key: true,
          bytes: true,
          createdAt: true,
        },
      });

      return rows.map((row) => ({
        id: row.id,
        sourceId: row.sourceId,
        kind: row.kind,
        s3Key: row.s3Key,
        bytes: Number(row.bytes),
        createdAt: row.createdAt.getTime(),
      }));
    },

    async removeArtifact({ artifactId, sourceId, userId }) {
      const result = await db.artifact.deleteMany({
        where: { id: artifactId, sourceId, source: { userId } },
      });
      return result.count === 1;
    },
  };
}
