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
 */

import {
  evaluateModalDispatch,
  measuredCostUsd,
  resolveCapUsd,
  resolveCreditPeriod,
} from "../lib/pipeline/modal-ledger.ts";
import type {
  DispatchRefusal,
  GpuType,
} from "../lib/pipeline/modal-ledger.ts";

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

export interface ConfirmationStore {
  /** Oldest unconsumed MODAL_SECTION approval for this source/section. */
  findUnconsumed(input: {
    sourceId: string;
    sectionId: string | null;
  }): Promise<DashboardConfirmation | null>;
  /** Compare-and-set on `consumedAt === null`. False means someone else won. */
  consume(id: string, now: number): Promise<boolean>;
}

export interface AuthorizeInput {
  sourceId: string;
  sectionId?: string | null;
  estimateUsd: number;
  gpuSeconds: number;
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

export function createModalDispatchGate(
  deps: ModalDispatchGateDeps,
): ModalDispatchGate {
  const capUsd = resolveCapUsd(deps.capUsd);
  const now = deps.now ?? Date.now;

  return {
    async authorize(input) {
      const at = now();
      const period = resolveCreditPeriod({ now: at, anchor: deps.anchor });

      const monthToDateUsd = period.ok
        ? await deps.ledger.monthToDateUsd(period.periodStart)
        : 0;

      const confirmation = await deps.confirmations.findUnconsumed({
        sourceId: input.sourceId,
        sectionId: input.sectionId ?? null,
      });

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

      const consumed = await deps.confirmations.consume(confirmation.id, at);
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
