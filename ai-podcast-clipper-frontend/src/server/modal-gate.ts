/**
 * The dispatch gate around `evaluateModalDispatch` (T-019).
 *
 * The pure rules live in `lib/pipeline/modal-ledger.ts`. This module supplies
 * the things they cannot: the database's measured spend, the in-flight
 * reservations, the one-shot "I checked the dashboard" confirmation, and the
 * cross-process lock that makes "read, decide, reserve, consume" atomic.
 *
 * Reservations close the old race where two dispatches both read month-to-date
 * before either had measured anything. The estimate is written to the ledger as
 * a hold before the approval is consumed; a later dispatch sees it. A completed
 * run releases its hold and records the measured cost. A crash leaves the hold
 * in place, which is deliberately conservative: it reduces headroom rather than
 * allowing an overspend.
 *
 * Two failure modes are deliberately turned into refusals rather than thrown
 * exceptions:
 *
 *  - The Phase 0 tables are missing (the migration has not been applied). An
 *    unreadable ledger is not "zero spent", so the gate refuses with
 *    `store-unavailable`.
 *  - The stored values are corrupt (a non-numeric `usdSpent`, a NaN approval
 *    estimate). The pure evaluator refuses; it never rounds corruption to zero.
 */

import {
  parseDashboardBalance,
  resolveProjectCeilingUsd,
} from "../lib/pipeline/billing.ts";
import {
  EVIDENCE_OPERATION,
  evaluateModalDispatch,
  measuredCostUsd,
  resolveCapUsd,
  resolveCreditPeriod,
  resolveReserveUsd,
} from "../lib/pipeline/modal-ledger.ts";
import type { DispatchRefusal, GpuType } from "../lib/pipeline/modal-ledger.ts";

/**
 * A persistence problem that makes the budget facts unknowable. The store
 * adapters throw this for a missing table/column so the gate can turn it into
 * a refusal instead of an unhandled Prisma error.
 */
export class StoreUnavailableError extends Error {
  readonly store: string;
  readonly code: string | null;

  constructor(
    store: string,
    message: string,
    options: { code?: string | null; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "StoreUnavailableError";
    this.store = store;
    this.code = options.code ?? null;
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export interface ModalLedgerStore {
  monthToDateUsd(periodStart: Date): Promise<number>;
  /**
   * Outstanding estimate holds for the period. Optional so a minimal test
   * ledger can omit reservations; the production store implements it.
   */
  reservedUsd?(periodStart: Date): Promise<number>;
  /** Add an estimate hold before dispatch. */
  reserve?(input: { periodStart: Date; usd: number }): Promise<void>;
  /** Remove a hold when a dispatch is refused or its measured cost is recorded. */
  release?(input: { periodStart: Date; usd: number }): Promise<void>;
  record(input: {
    periodStart: Date;
    gpuSeconds: number;
    usdSpent: number;
    /** When set, the write is idempotent for this worker run. */
    idempotencyKey?: string;
  }): Promise<void | { duplicate?: boolean }>;
}

export interface DashboardConfirmation {
  id: string;
  estimatedCostUsd: number;
  estimatedRuntimeSec: number;
}

/**
 * How a confirmation is scoped. Normal dispatch excludes the evidence
 * operation; the evidence path matches it exactly. Both are explicit so a
 * future operation cannot silently inherit either behaviour.
 */
export interface ConfirmationLookup {
  sourceId: string;
  sectionId: string | null;
  /** Exact operation match (the one-time evidence path). */
  operation?: string;
  /** Exclude this operation (normal dispatch must never spend evidence approval). */
  excludeOperation?: string;
  /** Pin one exact approval row (evidence path). */
  approvalId?: string;
}

export interface ConfirmationStore {
  /** Oldest unconsumed MODAL_SECTION approval matching the lookup scope. */
  findUnconsumed(
    input: ConfirmationLookup,
  ): Promise<DashboardConfirmation | null>;
  /** Compare-and-set on `consumedAt === null`. False means someone else won. */
  consume(id: string, now: number): Promise<boolean>;
}

export interface AuthorizeInput {
  sourceId: string;
  sectionId?: string | null;
  estimateUsd: number;
  gpuSeconds: number;
  /**
   * Set only by the separately-approved evidence path. Omitted means normal
   * dispatch, which explicitly excludes `EVIDENCE_OPERATION` approvals.
   */
  operation?: string;
  /**
   * Set only by the evidence path to pin one exact approval row. Omitted means
   * "oldest matching", which is the production behaviour.
   */
  approvalId?: string;
}

export type AuthorizeResult =
  | {
      ok: true;
      approvalId: string;
      /** Epoch ms. Pass this back to `recordMeasured` so the spend lands in the right period. */
      periodStart: number;
      remainingUsd: number;
      /** `min(cap, dashboardRemaining - reserve)` for this period. */
      effectiveCeilingUsd: number;
      protectedReserveUsd: number;
      /** The estimate held in the ledger until `recordMeasured` settles it. */
      reservedUsd: number;
    }
  | { ok: false; reason: DispatchRefusal; message: string };

export interface ModalDispatchGate {
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
  recordMeasured(input: {
    periodStart: number;
    gpuSeconds: number;
    gpu?: GpuType;
    /** The estimate `authorize` reserved; releasing it prevents double-counting. */
    reservedUsd?: number;
    /** Stable per worker run so a replay cannot add the same spend twice. */
    idempotencyKey?: string;
  }): Promise<{ usdSpent: number; duplicate?: boolean }>;
}

export interface ModalDispatchGateDeps {
  ledger: ModalLedgerStore;
  confirmations: ConfirmationStore;
  /** Defaults to 24; values above 24 throw. */
  capUsd?: number;
  /**
   * The dashboard's remaining credit balance (O-01). Required at dispatch:
   * absent or invalid means the reserve cannot be enforced, so the gate
   * refuses. There is deliberately no default.
   */
  dashboardRemainingUsd?: number;
  /**
   * When the operator read the dashboard balance. The gate refuses a missing,
   * unparseable or older-than-30-minute observation so a point-in-time claim
   * cannot authorize a dispatch indefinitely.
   */
  dashboardBalanceObservedAt?: string | number | Date | null;
  /** Freshness window for the balance observation; defaults to 30 minutes. */
  balanceMaxAgeMs?: number;
  /** Defaults to the protected `$6`; values below `$6` throw. */
  protectedReserveUsd?: number;
  /**
   * The project ceiling, so a higher dashboard balance cannot raise what this
   * project is allowed to spend. Defaults to the reviewed $22 ceiling; values
   * above $22 throw.
   */
  projectCeilingUsd?: number;
  /** MODAL_CREDIT_PERIOD_START. Absent means pause at the boundary. */
  anchor?: string | Date | null;
  /**
   * Serializes the read/decide/reserve/consume sequence across processes.
   * The production wiring uses a Postgres advisory lock; tests may inject a
   * simple promise chain. Without it, two processes can still race before
   * either reservation lands, so production must supply it.
   */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  now?: () => number;
}

function errorCode(error: unknown): string | null {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return null;
}

/** Turn any store failure into a refusal. Never assumes an empty table. */
function storeRefusal(
  store: string,
  error: unknown,
): Extract<AuthorizeResult, { ok: false }> {
  if (error instanceof StoreUnavailableError) {
    return { ok: false, reason: "store-unavailable", message: error.message };
  }
  const code = errorCode(error);
  return {
    ok: false,
    reason: "store-unavailable",
    message:
      `${store} could not be read, so the budget cannot be verified. ` +
      `Refusing rather than assuming it is empty${code === null ? "" : ` (${code})`}.`,
  };
}

function hasObservedInstant(value: string | number | Date | null | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "" && !Number.isNaN(Date.parse(value));
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  return Number.isFinite(value);
}

export function createModalDispatchGate(
  deps: ModalDispatchGateDeps,
): ModalDispatchGate {
  const capUsd = resolveCapUsd(deps.capUsd);
  const protectedReserveUsd = resolveReserveUsd(deps.protectedReserveUsd);
  const projectCeilingUsd = resolveProjectCeilingUsd(deps.projectCeilingUsd);
  const now = deps.now ?? Date.now;

  const authorize = async (input: AuthorizeInput): Promise<AuthorizeResult> => {
    const at = now();
    const period = resolveCreditPeriod({ now: at, anchor: deps.anchor });

    // A stale or unlabelled balance cannot authorize a dispatch. Checked before
    // the ledger read and approval lookup so a refusal consumes nothing.
    if (
      period.ok &&
      typeof deps.dashboardRemainingUsd === "number" &&
      Number.isFinite(deps.dashboardRemainingUsd) &&
      deps.dashboardRemainingUsd >= 0
    ) {
      const balance = parseDashboardBalance({
        remaining: deps.dashboardRemainingUsd,
        observedAt: deps.dashboardBalanceObservedAt ?? null,
        now: at,
        ...(deps.balanceMaxAgeMs === undefined
          ? {}
          : { maxAgeMs: deps.balanceMaxAgeMs }),
      });
      if (!balance.ok) {
        const observed = hasObservedInstant(deps.dashboardBalanceObservedAt);
        return {
          ok: false,
          reason: observed
            ? "dashboard-balance-stale"
            : "dashboard-balance-unobserved",
          message: balance.problem.message,
        };
      }
    }

    let measuredUsd = 0;
    let reservedUsd = 0;
    if (period.ok) {
      try {
        measuredUsd = await deps.ledger.monthToDateUsd(period.periodStart);
        reservedUsd =
          deps.ledger.reservedUsd === undefined
            ? 0
            : await deps.ledger.reservedUsd(period.periodStart);
      } catch (error) {
        return storeRefusal("The Modal spend ledger (QuotaLedger)", error);
      }
    }
    const lookup: ConfirmationLookup = {
      sourceId: input.sourceId,
      sectionId: input.sectionId ?? null,
      ...(input.operation === undefined
        ? { excludeOperation: EVIDENCE_OPERATION }
        : { operation: input.operation }),
      ...(input.approvalId === undefined
        ? {}
        : { approvalId: input.approvalId }),
    };

    let confirmation: DashboardConfirmation | null;
    try {
      confirmation = await deps.confirmations.findUnconsumed(lookup);
    } catch (error) {
      return storeRefusal("The approval store (Approval)", error);
    }

    const evaluation = evaluateModalDispatch({
      monthToDateUsd: measuredUsd,
      reservedUsd,
      estimateUsd: input.estimateUsd,
      capUsd,
      dashboardRemainingUsd: deps.dashboardRemainingUsd,
      protectedReserveUsd,
      ...(deps.projectCeilingUsd === undefined
        ? {}
        : { projectCeilingUsd: deps.projectCeilingUsd }),
      dashboardConfirmed: confirmation !== null,
      period,
      projectCeilingUsd,
      ...(confirmation === null
        ? {}
        : { approvalEstimateUsd: confirmation.estimatedCostUsd }),
    });

    if (!evaluation.ok || confirmation === null || !period.ok) {
      return {
        ok: false,
        reason: evaluation.reason ?? "no-dashboard-confirmation",
        message: evaluation.message,
      };
    }

    // Reserve before consuming the one-shot approval. If the reservation
    // cannot be written, the approval is untouched and no dispatch happens.
    if (deps.ledger.reserve !== undefined) {
      try {
        await deps.ledger.reserve({
          periodStart: period.periodStart,
          usd: input.estimateUsd,
        });
      } catch (error) {
        return storeRefusal(
          "The Modal reservation ledger (QuotaLedger)",
          error,
        );
      }
    }

    const releaseReservation = async (): Promise<void> => {
      if (deps.ledger.release === undefined) return;
      try {
        await deps.ledger.release({
          periodStart: period.periodStart,
          usd: input.estimateUsd,
        });
      } catch {
        // A stale hold only reduces future headroom; it cannot overspend.
      }
    };

    let consumed: boolean;
    try {
      consumed = await deps.confirmations.consume(confirmation.id, at);
    } catch (error) {
      // The compare-and-set may have succeeded before the error surfaced.
      // Either way the only safe move is not to dispatch.
      await releaseReservation();
      const refusal = storeRefusal("The approval store (Approval)", error);
      return {
        ok: false,
        reason: "store-unavailable",
        message:
          `${refusal.message} ` +
          "The approval may already have been consumed; check it before retrying.",
      };
    }
    if (!consumed) {
      await releaseReservation();
      return {
        ok: false,
        reason: "no-dashboard-confirmation",
        message:
          "The dashboard confirmation for this dispatch was already used. " +
          "Record a new one; an approval cannot be spent twice.",
      };
    }

    return {
      ok: true,
      approvalId: confirmation.id,
      periodStart: period.periodStart.getTime(),
      remainingUsd: evaluation.remainingUsd,
      effectiveCeilingUsd: evaluation.effectiveCeilingUsd,
      protectedReserveUsd: evaluation.protectedReserveUsd,
      reservedUsd: deps.ledger.reserve === undefined ? 0 : input.estimateUsd,
    };
  };

  return {
    async authorize(input) {
      try {
        return deps.withLock === undefined
          ? await authorize(input)
          : await deps.withLock(() => authorize(input));
      } catch (error) {
        // A lock timeout or a database failure is a refusal, not an exception:
        // no dispatch may happen without the serialized read/decide/reserve
        // sequence. The caller releases its claim on any refusal.
        return storeRefusal("The budget gate lock", error);
      }
    },

    async recordMeasured(input) {
      const usdSpent = measuredCostUsd(input.gpuSeconds, input.gpu);
      const recorded = await deps.ledger.record({
        periodStart: new Date(input.periodStart),
        gpuSeconds: input.gpuSeconds,
        usdSpent,
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey }),
      });
      // A replay of the same worker run must not release another dispatch's
      // reservation, so stop here when the ledger says it was already counted.
      if (recorded !== undefined && recorded.duplicate === true) {
        return { usdSpent, duplicate: true };
      }
      // Settle the hold only after the measured spend is durable. A failure
      // here leaves a conservative over-reservation, never an under-count.
      if (
        input.reservedUsd !== undefined &&
        deps.ledger.release !== undefined
      ) {
        try {
          await deps.ledger.release({
            periodStart: new Date(input.periodStart),
            usd: input.reservedUsd,
          });
        } catch {
          // Keep the hold; the next dispatch sees less headroom, not more.
        }
      }
      return { usdSpent };
    },
  };
}
