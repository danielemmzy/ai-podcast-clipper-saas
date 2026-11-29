/**
 * Account storage usage and the sources that own it (T-029).
 *
 * Usage is the sum of the app's own `Artifact.bytes` rows for the account. That
 * is the number the app can prove it wrote; an orphaned object with no row is a
 * bug the upload path prevents by verifying the object before recording it.
 *
 * The source list is only ids, titles and statuses — the guard service runs the
 * T-028 retention planner against each one to say what is actually removable.
 */

import type { PrismaClient } from "@prisma/client";

export interface StorageSource {
  id: string;
  title: string | null;
  status: string;
}

export interface StorageUsageReader {
  totalBytes(userId: string): Promise<number>;
  sources(userId: string): Promise<StorageSource[]>;
}

export function createPrismaStorageUsage(db: PrismaClient): StorageUsageReader {
  return {
    async totalBytes(userId) {
      const result = await db.artifact.aggregate({
        where: { source: { userId } },
        _sum: { bytes: true },
      });
      return Number(result._sum.bytes ?? 0n);
    },

    async sources(userId) {
      return db.source.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        select: { id: true, title: true, status: true },
      });
    },
  };
}
