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
 *
 * Failure policy: a missing table or column is a `StoreUnavailableError`, not
 * a Prisma stack trace leaking out of a dispatch. A corrupt numeric value is
 * passed through as `NaN` so the pure evaluator refuses it; it is never
 * rounded to zero, because "unreadable" and "spent nothing" are different
 * facts.
 */

import type { PrismaClient } from "@prisma/client";

import { roundUsd4 } from "../lib/pipeline/cost.ts";
import { EVIDENCE_OPERATION } from "../lib/pipeline/modal-ledger.ts";
import type {
  ConfirmationLookup,
  ConfirmationStore,
  DashboardConfirmation,
  ModalLedgerStore,
} from "./modal-gate.ts";
import { StoreUnavailableError } from "./modal-gate.ts";

/** The only provider this ledger tracks today. */
export const MODAL_PROVIDER = "modal";

/**
 * Reservations live in the same `QuotaLedger` table under a distinct provider
 * key. They are estimate holds, not spending, so `monthToDateUsd` never reads
 * them; the gate adds them explicitly. This keeps measured spend and in-flight
 * holds separate while using the already-reviewed schema.
 */
export const MODAL_RESERVATION_PROVIDER = "modal-reserved";

/** Prisma codes for "the schema does not have this table/column yet". */
const SCHEMA_ERROR_CODES = new Set(["P2021", "P2022"]);

function prismaCode(error: unknown): string | null {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return null;
}

/**
 * Re-throw a missing-schema failure as a refusal the gate understands. Other
 * errors propagate untouched; the gate converts those to `store-unavailable`
 * as well, but without pretending to know the cause.
 */
function mapSchemaError(store: string, error: unknown): never {
  if (error instanceof StoreUnavailableError) throw error;
  const code = prismaCode(error);
  if (code !== null && SCHEMA_ERROR_CODES.has(code)) {
    throw new StoreUnavailableError(
      store,
      `${store} is missing from the database (Prisma ${code}). ` +
        "The Phase 0 migration has not been applied; refusing rather than " +
        "assuming the table is empty.",
      { code, cause: error },
    );
  }
  throw error;
}

/** Run one store call, translating a missing-schema failure into a refusal. */
async function storeCall<T>(store: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    return mapSchemaError(store, error);
  }
}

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
  updateMany(call: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

/**
 * Convert a stored numeric to a JS number without inventing a value. Anything
 * that is not a real number becomes `NaN`, which the evaluator refuses.
 */
function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    return value.trim() === "" ? Number.NaN : Number(value);
  }
  if (value !== null && typeof value === "object" && "toNumber" in value) {
    const candidate = value as { toNumber: () => number };
    return candidate.toNumber();
  }
  return Number.NaN;
}

export function createPrismaModalLedgerStore(
  db: PrismaClient,
): ModalLedgerStore {
  const table = db.quotaLedger as unknown as QuotaLedgerTable;

  return {
    async monthToDateUsd(periodStart: Date): Promise<number> {
      const row = await storeCall("QuotaLedger", () =>
        table.findUnique({
          where: {
            provider_periodStart: {
              provider: MODAL_PROVIDER,
              periodStart,
            },
          },
          select: { usdSpent: true },
        }),
      );
      if (row === null) return 0;
      // No finite-value fallback: a corrupt Decimal must reach the evaluator
      // as NaN so it can refuse, not masquerade as $0 spent.
      return toNumber(row.usdSpent);
    },

    async reservedUsd(periodStart: Date): Promise<number> {
      const row = await storeCall("QuotaLedger", () =>
        table.findUnique({
          where: {
            provider_periodStart: {
              provider: MODAL_RESERVATION_PROVIDER,
              periodStart,
            },
          },
          select: { usdSpent: true },
        }),
      );
      if (row === null) return 0;
      return toNumber(row.usdSpent);
    },

    async reserve(input): Promise<void> {
      if (!Number.isFinite(input.usd) || input.usd <= 0) {
        throw new RangeError(
          `reservation usd must be a finite number > 0, got ${input.usd}`,
        );
      }
      // Round to the `Decimal(10,4)` precision of the column here, so the hold
      // stored equals the amount `release` later subtracts. Without this, an
      // estimate like $0.034146 is stored as $0.0341 but released as $0.034146,
      // and the release guard (`usdSpent >= usd`) fails, leaking the hold.
      const usd = roundUsd4(input.usd);
      const key = {
        provider: MODAL_RESERVATION_PROVIDER,
        periodStart: input.periodStart,
      };
      await storeCall("QuotaLedger", () =>
        table.upsert({
          where: { provider_periodStart: key },
          create: {
            ...key,
            gpuSeconds: 0,
            usdSpent: usd,
            requests: 1,
          },
          update: {
            usdSpent: { increment: usd },
            requests: { increment: 1 },
          },
        }),
      );
    },

    async release(input): Promise<void> {
      if (!Number.isFinite(input.usd) || input.usd <= 0) {
        throw new RangeError(
          `reservation usd must be a finite number > 0, got ${input.usd}`,
        );
      }
      // Release the same 4dp amount the column stores (see `reserve`). A guard
      // on the *unrounded* estimate would never match the rounded hold, so the
      // decrement would silently affect zero rows and leak the reservation.
      const usd = roundUsd4(input.usd);
      // Conditional decrement: a double release is a no-op, never a negative
      // hold that would silently create headroom.
      await storeCall("QuotaLedger", () =>
        table.updateMany({
          where: {
            provider: MODAL_RESERVATION_PROVIDER,
            periodStart: input.periodStart,
            usdSpent: { gte: usd },
          },
          data: {
            usdSpent: { decrement: usd },
          },
        }),
      );
    },

    async record(input): Promise<void | { duplicate?: boolean }> {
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
      if (
        input.idempotencyKey !== undefined &&
        input.idempotencyKey.trim() === ""
      ) {
        throw new RangeError("idempotencyKey must not be empty");
      }

      const key = {
        provider: MODAL_PROVIDER,
        periodStart: input.periodStart,
      };
      const write = () =>
        table.upsert({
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

      if (input.idempotencyKey === undefined) {
        await storeCall("QuotaLedger", write);
        return { duplicate: false };
      }

      // The audit row is the idempotency claim. It and the ledger increment
      // commit together, so a crash cannot record spend without a claim or a
      // claim that silently swallowed real spend.
      return storeCall("QuotaLedger", () =>
        db.$transaction(async (tx) => {
          const claimed = await tx.auditEvent.createMany({
            data: [
              {
                id: input.idempotencyKey!,
                actor: "system:modal-gate",
                action: "modal.measured",
                detail: {
                  periodStart: input.periodStart.toISOString(),
                  gpuSeconds: input.gpuSeconds,
                  usdSpent: input.usdSpent,
                },
              },
            ],
            skipDuplicates: true,
          });
          if (claimed.count === 0) return { duplicate: true };
          await tx.quotaLedger.upsert({
            where: { provider_periodStart: key },
            create: {
              ...key,
              gpuSeconds: input.gpuSeconds,
              usdSpent: input.usdSpent,
              requests: 1,
            },
            update: {
              gpuSeconds: { increment: input.gpuSeconds },
              usdSpent: { increment: input.usdSpent },
              requests: { increment: 1 },
            },
          });
          return { duplicate: false };
        }),
      );
    },
  };
}

/**
 * A cross-process mutex for the budget gate.
 *
 * `pg_advisory_xact_lock` is held until the surrounding transaction commits.
 * The gate's read/decide/reserve/consume sequence runs inside it, so two
 * processes cannot both observe the same headroom and both reserve it. The
 * lock is released on success, failure or timeout; a timeout is a refusal,
 * not an unsafe dispatch.
 *
 * The lock function returns SQL `void`, which Prisma cannot deserialize from a
 * raw query (it fails with `P2010: Failed to deserialize column of type 'void'`).
 * The result is therefore cast to `text`; the cast changes only the return type,
 * not the fact that the transaction-scoped lock is taken before `fn` runs.
 */
export function createPrismaBudgetLock(
  db: PrismaClient,
): <T>(fn: () => Promise<T>) => Promise<T> {
  return async <T>(fn: () => Promise<T>): Promise<T> =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          "SELECT pg_advisory_xact_lock(hashtext('modal-budget-gate'))::text AS lock",
        );
        return fn();
      },
      { maxWait: 30_000, timeout: 120_000 },
    );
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

/**
 * Build the operation clause. Normal dispatch passes `excludeOperation` so an
 * evidence approval can never be spent by the production path; the evidence
 * path passes `operation` so it can only spend its own row. Supplying both is
 * a programming error, not a query to guess at.
 */
function operationClause(input: ConfirmationLookup): Record<string, unknown> {
  if (input.operation !== undefined && input.excludeOperation !== undefined) {
    throw new Error(
      "ConfirmationLookup cannot both match and exclude an operation",
    );
  }
  if (input.operation !== undefined) {
    return { operation: input.operation };
  }
  if (input.excludeOperation !== undefined) {
    return { operation: { not: input.excludeOperation } };
  }
  return {};
}

export function createPrismaConfirmationStore(
  db: PrismaClient,
): ConfirmationStore {
  const table = db.approval as unknown as ApprovalTable;

  return {
    async findUnconsumed(input): Promise<DashboardConfirmation | null> {
      const row = await storeCall("Approval", () =>
        table.findFirst({
          where: {
            sourceId: input.sourceId,
            // A section-specific approval covers that section; `null` means the
            // whole source, and must not accidentally match any section's row.
            sectionId: input.sectionId,
            ...(input.approvalId === undefined ? {} : { id: input.approvalId }),
            kind: "MODAL_SECTION",
            approvedAt: { not: null },
            consumedAt: null,
            ...operationClause(input),
          },
          orderBy: { approvedAt: "asc" },
          select: {
            id: true,
            estimatedCostUsd: true,
            estimatedRuntimeSec: true,
          },
        }),
      );
      if (row === null) return null;

      return {
        id: row.id,
        // NaN is intentional: the evaluator refuses a corrupt approval estimate.
        estimatedCostUsd: toNumber(row.estimatedCostUsd),
        estimatedRuntimeSec: row.estimatedRuntimeSec,
      };
    },

    async consume(id: string, now: number): Promise<boolean> {
      const result = await storeCall("Approval", () =>
        table.updateMany({
          where: {
            id,
            kind: "MODAL_SECTION",
            approvedAt: { not: null },
            consumedAt: null,
          },
          data: { consumedAt: new Date(now) },
        }),
      );
      return result.count === 1;
    },
  };
}

// Re-exported so callers that only import the store still get the sentinel.
export { EVIDENCE_OPERATION };
