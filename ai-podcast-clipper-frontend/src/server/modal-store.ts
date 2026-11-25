/**
 * Prisma adapters for the Modal budget guard (T-019).
 *
 * Two tables, two jobs:
 *
 *  - `QuotaLedger` is keyed by `(provider, periodStart)`. Every write is an
 *    upsert with `increment`, so two concurrent `recordMeasured` calls add to
 *    the same row instead of racing to overwrite each other. `usdSpent` is a
 *    `Decimal(10,4)`; it is converted to a number at the boundary because every
 *    rule in `modal-ledger.ts` is arithmetic, and a float is exactly what the
 *    column already stores.
 *  - `Approval` rows of kind `MODAL_SECTION` are the "I looked at the Modal
 *    dashboard" token. `consume` is a compare-and-set on `consumedAt IS NULL`,
 *    which is what makes a confirmation one-shot even if two dispatches try to
 *    spend it at the same moment.
 *
 * Nothing here decides whether a dispatch is allowed. That is the pure
 * evaluator's job; these adapters only read and write the facts.
 */

import type { PrismaClient } from "@prisma/client";

import type {
  ConfirmationStore,
  DashboardConfirmation,
  ModalLedgerStore,
} from "./modal-gate.ts";

/** The only provider this ledger tracks today. */
export const MODAL_PROVIDER = "modal";

interface QuotaLedgerRow {
  usdSpent: unknown;
}

interface QuotaLedgerTable {
  findUnique(call: {
    where: { provider_periodStart: { provider: string; periodStart: Date } };
    select: { usdSpent: true };
  }): Promise<QuotaLedgerRow | null>;
  upsert(call: {
    where: { provider_periodStart: { provider: string; periodStart: Date } };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  if (value !== null && typeof value === "object" && "toNumber" in value) {
    const candidate = value as { toNumber: () => number };
    return candidate.toNumber();
  }
  return Number(value);
}

export function createPrismaModalLedgerStore(
  db: PrismaClient,
): ModalLedgerStore {
  const table = db.quotaLedger as unknown as QuotaLedgerTable;

  return {
    async monthToDateUsd(periodStart: Date): Promise<number> {
      const row = await table.findUnique({
        where: {
          provider_periodStart: {
            provider: MODAL_PROVIDER,
            periodStart,
          },
        },
        select: { usdSpent: true },
      });
      if (row === null) return 0;
      const value = toNumber(row.usdSpent);
      return Number.isFinite(value) ? value : 0;
    },

    async record(input): Promise<void> {
      if (!Number.isFinite(input.gpuSeconds) || input.gpuSeconds < 0) {
        throw new RangeError(
          `gpuSeconds must be a finite number >= 0, got ${input.gpuSeconds}`,
        );
      }
      if (!Number.isFinite(input.usdSpent) || input.usdSpent < 0) {
        throw new RangeError(
          `usdSpent must be a finite number >= 0, got ${input.usdSpent}`,
        );
      }

      const key = {
        provider: MODAL_PROVIDER,
        periodStart: input.periodStart,
      };

      await table.upsert({
        where: { provider_periodStart: key },
        create: {
          ...key,
          gpuSeconds: input.gpuSeconds,
          usdSpent: input.usdSpent,
          requests: 1,
        },
        update: {
          // Increment, never assign: a second measurement in the same period
          // must add to the total, not overwrite it.
          gpuSeconds: { increment: input.gpuSeconds },
          usdSpent: { increment: input.usdSpent },
          requests: { increment: 1 },
        },
      });
    },
  };
}

interface ApprovalRow {
  id: string;
  estimatedCostUsd: unknown;
  estimatedRuntimeSec: number;
}

interface ApprovalTable {
  findFirst(call: {
    where: Record<string, unknown>;
    orderBy: { approvedAt: "asc" };
    select: {
      id: true;
      estimatedCostUsd: true;
      estimatedRuntimeSec: true;
    };
  }): Promise<ApprovalRow | null>;
  updateMany(call: {
    where: Record<string, unknown>;
    data: { consumedAt: Date };
  }): Promise<{ count: number }>;
}

export function createPrismaConfirmationStore(
  db: PrismaClient,
): ConfirmationStore {
  const table = db.approval as unknown as ApprovalTable;

  return {
    async findUnconsumed(input): Promise<DashboardConfirmation | null> {
      const row = await table.findFirst({
        where: {
          sourceId: input.sourceId,
          // A section-specific approval covers that section; `null` means the
          // whole source, and must not accidentally match any section's row.
          sectionId: input.sectionId,
          kind: "MODAL_SECTION",
          approvedAt: { not: null },
          consumedAt: null,
        },
        orderBy: { approvedAt: "asc" },
        select: {
          id: true,
          estimatedCostUsd: true,
          estimatedRuntimeSec: true,
        },
      });
      if (row === null) return null;

      return {
        id: row.id,
        estimatedCostUsd: toNumber(row.estimatedCostUsd),
        estimatedRuntimeSec: row.estimatedRuntimeSec,
      };
    },

    async consume(id: string, now: number): Promise<boolean> {
      const result = await table.updateMany({
        where: {
          id,
          kind: "MODAL_SECTION",
          approvedAt: { not: null },
          consumedAt: null,
        },
        data: { consumedAt: new Date(now) },
      });
      return result.count === 1;
    },
  };
}
