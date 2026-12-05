/**
 * The dispatch gate around `evaluateModalDispatch` (T-019).
 *
 * The pure rules live in `lib/pipeline/modal-ledger.ts`. This module supplies
 * the two things they cannot: the database's month-to-date figure and the
 * one-shot "I checked the dashboard" confirmation.
 *
 * Known limit, stated rather than hidden: two dispatches that run at the same
 * instant both read month-to-date before either has measured anything, so the
 * cap check is not a reservation. What makes that safe is that each dispatch
 * needs its own approval row, consumed by compare-and-set — and a human records
 * that row after looking at the dashboard. The cap is a wall between periods,
 * not a mutex.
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
  EVIDENCE_OPERATION,
  evaluateModalDispatch,
  measuredCostUsd,
  resolveCapUsd,
  resolveCreditPeriod,
} from "../lib/pipeline/modal-ledger.ts";
import type {
  DispatchRefusal,
  GpuType,
} from "../lib/pipeline/modal-ledger.ts";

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
  record(input: {
    periodStart: Date;
    gpuSeconds: number;
    usdSpent: number;
  }): Promise<void>;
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
    }
  | { ok: false; reason: DispatchRefusal; message: string };

export interface ModalDispatchGate {
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
  recordMeasured(input: {
    periodStart: number;
    gpuSeconds: number;
    gpu?: GpuType;
  }): Promise<{ usdSpent: number }>;
}

export interface ModalDispatchGateDeps {
  ledger: ModalLedgerStore;
  confirmations: ConfirmationStore;
  /** Defaults to 24; values above 24 throw. */
  capUsd?: number;
  /** MODAL_CREDIT_PERIOD_START. Absent means pause at the boundary. */
  anchor?: string | Date | null;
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

export function createModalDispatchGate(
  deps: ModalDispatchGateDeps,
): ModalDispatchGate {
  const capUsd = resolveCapUsd(deps.capUsd);
  const now = deps.now ?? Date.now;

  return {
    async authorize(input) {
      const at = now();
      const period = resolveCreditPeriod({ now: at, anchor: deps.anchor });

      let monthToDateUsd = 0;
      if (period.ok) {
        try {
          monthToDateUsd = await deps.ledger.monthToDateUsd(period.periodStart);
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
        monthToDateUsd,
        estimateUsd: input.estimateUsd,
        capUsd,
        dashboardConfirmed: confirmation !== null,
        period,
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

      let consumed: boolean;
      try {
        consumed = await deps.confirmations.consume(confirmation.id, at);
      } catch (error) {
        // The compare-and-set may have succeeded before the error surfaced.
        // Either way the only safe move is not to dispatch.
        const refusal = storeRefusal(
          "The approval store (Approval)",
          error,
        );
        return {
          ok: false,
          reason: "store-unavailable",
          message:
            `${refusal.message} ` +
            "The approval may already have been consumed; check it before retrying.",
        };
      }
      if (!consumed) {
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
      };
    },

    async recordMeasured(input) {
      const usdSpent = measuredCostUsd(input.gpuSeconds, input.gpu);
      await deps.ledger.record({
        periodStart: new Date(input.periodStart),
        gpuSeconds: input.gpuSeconds,
        usdSpent,
      });
      return { usdSpent };
    },
  };
}
