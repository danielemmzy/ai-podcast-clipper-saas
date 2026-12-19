/**
 * The Modal budget guard (T-019).
 *
 * The rules, in the order they are checked:
 *
 *  1. **No verified renewal anchor -> pause.** If `MODAL_CREDIT_PERIOD_START`
 *     is unset the ledger cannot know which period it is in, and guessing a
 *     calendar month is exactly the failure that would let the cap reset early.
 *  2. **No dashboard confirmation -> refuse.** A human looks at Modal's own
 *     usage page before each dispatch and records an `Approval`. This module
 *     never assumes a previous confirmation still applies.
 *  3. **Measured spend, not estimates.** Month-to-date is the sum of measured
 *     GPU seconds times the rate actually used. The estimate only has to fit
 *     the remaining headroom; it does not become the ledger entry.
 *  4. **Hard cap.** `cap - monthToDate` is a wall. Equality passes; one cent
 *     over refuses.
 *  5. **Protected reserve.** The dashboard's remaining credit balance is
 *     authoritative, but a fixed reserve is never allowed to be spent. The
 *     effective ceiling is `min(cap, dashboardRemaining - reserve)`, so the
 *     project cannot draw the balance below the reserve even when the cap has
 *     headroom. A missing or invalid balance fails closed.
 *
 * Everything here is pure: no database, no clock of its own, no network.
 */

import { DEFAULT_GPU, measuredCostUsd, roundUsd4 } from "./cost.ts";
import type { GpuType } from "./cost.ts";

/** The application ceiling. Editing an env var cannot raise it. */
export const MODAL_HARD_CAP_USD = 24;

/**
 * The protected safety reserve.
 *
 * This is money the project is not allowed to spend, even when the application
 * cap still has headroom. It is a constant, not a default, so editing an env
 * file cannot lower it; `resolveReserveUsd` rejects any attempt to configure a
 * smaller reserve.
 */
export const MODAL_PROTECTED_RESERVE_USD = 6;

/**
 * The operation string that marks a one-time first-run evidence approval.
 *
 * Normal dispatch must never consume one of these: an evidence approval is a
 * narrower promise (one source, one chunk, one attempt) than a production
 * section approval. `modal-store.ts` therefore excludes this operation from the
 * normal lookup and matches it exactly on the evidence path.
 */
export const EVIDENCE_OPERATION = "modal-evidence-run";

// The rate table and the measured-seconds path live in `cost.ts` so there is
// exactly one price list in the codebase; they are re-exported here because the
// ledger's callers think in ledger terms.
export {
  DEFAULT_GPU,
  GPU_RATES_USD_PER_SECOND,
  measuredCostUsd,
  roundUsd4,
} from "./cost.ts";
export type { GpuType } from "./cost.ts";

export interface DispatchEstimateInput {
  /** Expected GPU seconds for the chunk itself. */
  gpuSeconds: number;
  gpu?: GpuType;
  /** One retry means paying twice; be explicit rather than optimistic. */
  retries?: number;
  /** Cold start is billed time. Include the model load, not just inference. */
  coldStartSec?: number;
}

export function estimateDispatchCost(input: DispatchEstimateInput): number {
  const gpu = input.gpu ?? DEFAULT_GPU;
  const retries = input.retries ?? 0;
  const coldStartSec = input.coldStartSec ?? 0;

  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError(`retries must be an integer >= 0, got ${retries}`);
  }
  if (!Number.isFinite(coldStartSec) || coldStartSec < 0) {
    throw new RangeError(`coldStartSec must be >= 0, got ${coldStartSec}`);
  }

  return measuredCostUsd(
    (input.gpuSeconds + coldStartSec) * (1 + retries),
    gpu,
  );
}

/**
 * The cap can be lowered by configuration and never raised. A value above the
 * hard ceiling is a configuration error, not something to clamp quietly.
 */
export function resolveCapUsd(configured?: number): number {
  if (configured === undefined) return MODAL_HARD_CAP_USD;
  if (!Number.isFinite(configured) || configured <= 0) {
    throw new RangeError(
      `MODAL_MONTHLY_CAP_USD must be a positive number, got ${configured}`,
    );
  }
  if (configured > MODAL_HARD_CAP_USD + 1e-9) {
    throw new RangeError(
      `MODAL_MONTHLY_CAP_USD cannot exceed the $${MODAL_HARD_CAP_USD} application cap ` +
        `(got ${configured}). Lower the value or change the code.`,
    );
  }
  return roundUsd4(configured);
}

/**
 * The reserve can be raised, never lowered. `$6` is the protected floor.
 */
export function resolveReserveUsd(configured?: number): number {
  if (configured === undefined) return MODAL_PROTECTED_RESERVE_USD;
  if (
    !Number.isFinite(configured) ||
    configured < MODAL_PROTECTED_RESERVE_USD - 1e-9
  ) {
    throw new RangeError(
      `MODAL_PROTECTED_RESERVE_USD cannot be lower than the protected ` +
        `$${MODAL_PROTECTED_RESERVE_USD} reserve (got ${configured}).`,
    );
  }
  return roundUsd4(configured);
}

/**
 * The ceiling on cumulative project spend for the period.
 *
 * `min(cap, dashboardRemaining - reserve)`: the cap bounds project spend, the
 * dashboard balance bounds the whole workspace, and the reserve must survive.
 * With the confirmed O-01 figures (`$28` remaining, `$6` reserve, `$24` cap)
 * this is `$22`.
 */
export function effectiveProjectCeilingUsd(input: {
  capUsd: number;
  dashboardRemainingUsd: number;
  protectedReserveUsd?: number;
}): number {
  const reserve = resolveReserveUsd(input.protectedReserveUsd);
  if (!Number.isFinite(input.capUsd) || input.capUsd <= 0) {
    throw new RangeError(
      `capUsd must be a positive number, got ${input.capUsd}`,
    );
  }
  if (
    !Number.isFinite(input.dashboardRemainingUsd) ||
    input.dashboardRemainingUsd < 0
  ) {
    throw new RangeError(
      `dashboardRemainingUsd must be a finite number >= 0, got ${input.dashboardRemainingUsd}`,
    );
  }
  return roundUsd4(
    Math.max(0, Math.min(input.capUsd, input.dashboardRemainingUsd - reserve)),
  );
}

export type PeriodFailure =
  | "anchor-unset"
  | "anchor-invalid"
  | "anchor-in-future";

export type CreditPeriod =
  | { ok: true; periodStart: Date; anchor: Date }
  | { ok: false; reason: PeriodFailure; message: string };

function addMonthsUtc(date: Date, months: number): Date {
  const day = date.getUTCDate();
  const shifted = new Date(date.getTime());
  shifted.setUTCDate(1);
  shifted.setUTCMonth(shifted.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0),
  ).getUTCDate();
  shifted.setUTCDate(Math.min(day, lastDay));
  return shifted;
}

/**
 * `anchor` is the start of the current included-credit period as displayed by
 * the dashboard (O-01). The period start used for the ledger is the most recent
 * monthly occurrence of that anchor that is not in the future.
 */
export function resolveCreditPeriod(input: {
  now: number;
  anchor?: string | Date | null;
}): CreditPeriod {
  if (
    input.anchor === undefined ||
    input.anchor === null ||
    input.anchor === ""
  ) {
    return {
      ok: false,
      reason: "anchor-unset",
      message:
        "MODAL_CREDIT_PERIOD_START is not set. The ledger pauses rather than " +
        "guessing which month it is in — set it from the Modal dashboard (O-01).",
    };
  }

  const anchor =
    input.anchor instanceof Date
      ? new Date(input.anchor.getTime())
      : new Date(input.anchor);

  if (Number.isNaN(anchor.getTime())) {
    return {
      ok: false,
      reason: "anchor-invalid",
      message: `MODAL_CREDIT_PERIOD_START is not a valid date: ${String(input.anchor)}`,
    };
  }
  if (anchor.getTime() > input.now) {
    return {
      ok: false,
      reason: "anchor-in-future",
      message:
        `MODAL_CREDIT_PERIOD_START (${anchor.toISOString()}) is in the future. ` +
        "Set it to the start of the current period, not the next renewal date.",
    };
  }

  let periodStart = anchor;
  // 20 years of months is a generous bound; the loop is here to avoid date math
  // that silently skips a month.
  for (let step = 0; step < 240; step += 1) {
    const next = addMonthsUtc(periodStart, 1);
    if (next.getTime() > input.now) break;
    periodStart = next;
  }

  return { ok: true, periodStart, anchor };
}

export type DispatchRefusal =
  | PeriodFailure
  | "cap-invalid"
  | "reserve-invalid"
  | "dashboard-remaining-unset"
  | "dashboard-remaining-invalid"
  /** The balance has no usable observation time, so freshness cannot be proven. */
  | "dashboard-balance-unobserved"
  /** The balance observation is older than the 30-minute freshness window. */
  | "dashboard-balance-stale"
  | "ledger-invalid"
  | "estimate-invalid"
  | "no-dashboard-confirmation"
  | "approval-does-not-cover-estimate"
  | "cap-exceeded"
  /** The dispatch would draw the dashboard balance below the protected reserve. */
  | "reserve-protected"
  /**
   * The ledger or approval table could not be read (most often: the Phase 0
   * migration has not been applied). Refusing is the only safe answer — an
   * unreadable ledger must never be interpreted as "spent nothing".
   */
  | "store-unavailable";

export interface DispatchEvaluation {
  ok: boolean;
  reason?: DispatchRefusal;
  message: string;
  /** Headroom actually available: `min(cap - mtd, dashboardRemaining - reserve)`. */
  remainingUsd: number;
  /** `min(cap, dashboardRemaining - reserve)`; the cumulative ceiling. */
  effectiveCeilingUsd: number;
  protectedReserveUsd: number;
  estimateUsd: number;
}

export interface DispatchEvaluationInput {
  monthToDateUsd: number;
  /** Outstanding estimate holds; they reduce headroom but are not spend. */
  reservedUsd?: number;
  estimateUsd: number;
  capUsd: number;
  /**
   * The dashboard's remaining credit balance (O-01), authoritative for the
   * workspace. Required: a missing balance fails closed rather than assuming
   * the cap is the only wall.
   */
  dashboardRemainingUsd?: number | null;
  /** Defaults to the protected `$6`; cannot be lower. */
  protectedReserveUsd?: number;
  /**
   * An explicit project ceiling for the period, below the application cap.
   *
   * Without it the ceiling is `min(cap, balance - reserve)`, which rises when the
   * operator's balance rises - a policy change caused by arithmetic. Supplying
   * $22 keeps the reviewed project ceiling fixed regardless of the balance.
   */
  projectCeilingUsd?: number;
  /** Has a human recorded "I checked the Modal dashboard" for this dispatch? */
  dashboardConfirmed: boolean;
  period: CreditPeriod;
  /** The approval's own estimate, when it recorded one. */
  approvalEstimateUsd?: number;
}

export function evaluateModalDispatch(
  input: DispatchEvaluationInput,
): DispatchEvaluation {
  const protectedReserveUsd =
    input.protectedReserveUsd ?? MODAL_PROTECTED_RESERVE_USD;
  const reservedUsd = input.reservedUsd ?? 0;
  const dashboardKnown = Number.isFinite(input.dashboardRemainingUsd);
  const capHeadroom = Number.isFinite(input.capUsd)
    ? roundUsd4(input.capUsd - input.monthToDateUsd - reservedUsd)
    : 0;
  const dashboardHeadroom = dashboardKnown
    ? roundUsd4(
        input.dashboardRemainingUsd! - protectedReserveUsd - reservedUsd,
      )
    : 0;
  const projectCeiling =
    Number.isFinite(input.projectCeilingUsd) &&
    (input.projectCeilingUsd ?? 0) > 0
      ? Math.min(input.projectCeilingUsd!, input.capUsd)
      : null;
  const effectiveCeilingUsd = dashboardKnown
    ? roundUsd4(
        Math.max(
          0,
          Math.min(
            projectCeiling ?? input.capUsd,
            input.dashboardRemainingUsd! - protectedReserveUsd,
          ),
        ),
      )
    : 0;
  // The project ceiling has to bound the *headroom*, not just the number that
  // gets reported: a ceiling that is printed but not enforced is decoration.
  const ceilingHeadroom =
    projectCeiling === null
      ? Number.POSITIVE_INFINITY
      : roundUsd4(effectiveCeilingUsd - input.monthToDateUsd - reservedUsd);
  const remainingUsd = dashboardKnown
    ? roundUsd4(Math.min(capHeadroom, dashboardHeadroom, ceilingHeadroom))
    : roundUsd4(Math.min(capHeadroom, ceilingHeadroom));
  const base = {
    remainingUsd,
    effectiveCeilingUsd,
    protectedReserveUsd,
    estimateUsd: input.estimateUsd,
  };

  if (!input.period.ok) {
    return {
      ok: false,
      reason: input.period.reason,
      message: input.period.message,
      ...base,
    };
  }
  if (
    !Number.isFinite(input.capUsd) ||
    input.capUsd <= 0 ||
    input.capUsd > MODAL_HARD_CAP_USD + 1e-9
  ) {
    return {
      ok: false,
      reason: "cap-invalid",
      message: `cap $${input.capUsd} is outside (0, ${MODAL_HARD_CAP_USD}]`,
      ...base,
    };
  }
  if (
    !Number.isFinite(protectedReserveUsd) ||
    protectedReserveUsd < MODAL_PROTECTED_RESERVE_USD - 1e-9
  ) {
    return {
      ok: false,
      reason: "reserve-invalid",
      message:
        `protected reserve $${String(protectedReserveUsd)} is below the ` +
        `$${MODAL_PROTECTED_RESERVE_USD} floor`,
      ...base,
    };
  }
  if (!Number.isFinite(input.monthToDateUsd) || input.monthToDateUsd < 0) {
    return {
      ok: false,
      reason: "ledger-invalid",
      message: `month-to-date spend is not usable: ${input.monthToDateUsd}`,
      ...base,
    };
  }
  if (!Number.isFinite(reservedUsd) || reservedUsd < 0) {
    return {
      ok: false,
      reason: "ledger-invalid",
      message: `reserved spend is not usable: ${String(input.reservedUsd)}`,
      ...base,
    };
  }
  if (!Number.isFinite(input.estimateUsd) || input.estimateUsd <= 0) {
    return {
      ok: false,
      reason: "estimate-invalid",
      message: `estimate must be a positive number, got ${input.estimateUsd}`,
      ...base,
    };
  }
  if (
    input.dashboardRemainingUsd === undefined ||
    input.dashboardRemainingUsd === null
  ) {
    return {
      ok: false,
      reason: "dashboard-remaining-unset",
      message:
        "The Modal dashboard remaining balance is not set. The reserve cannot " +
        "be enforced without it; read the balance from the dashboard (O-01) and " +
        "set MODAL_DASHBOARD_REMAINING_USD.",
      ...base,
    };
  }
  if (
    !Number.isFinite(input.dashboardRemainingUsd) ||
    input.dashboardRemainingUsd < 0
  ) {
    return {
      ok: false,
      reason: "dashboard-remaining-invalid",
      message: `dashboard remaining balance is not usable: ${String(input.dashboardRemainingUsd)}`,
      ...base,
    };
  }
  if (!input.dashboardConfirmed) {
    return {
      ok: false,
      reason: "no-dashboard-confirmation",
      message:
        "No unconsumed 'Modal dashboard checked' approval for this dispatch. " +
        "Record one before spending; a previous confirmation does not carry over.",
      ...base,
    };
  }
  if (input.approvalEstimateUsd !== undefined) {
    if (
      !Number.isFinite(input.approvalEstimateUsd) ||
      input.approvalEstimateUsd < 0
    ) {
      return {
        ok: false,
        reason: "approval-does-not-cover-estimate",
        message:
          "The approval's recorded estimate is not a usable number " +
          `(${String(input.approvalEstimateUsd)}). Refusing rather than treating ` +
          "a corrupt approval as covering the dispatch.",
        ...base,
      };
    }
    if (input.approvalEstimateUsd + 1e-9 < input.estimateUsd) {
      return {
        ok: false,
        reason: "approval-does-not-cover-estimate",
        message:
          `The approval covers $${roundUsd4(input.approvalEstimateUsd)} but this dispatch ` +
          `estimates $${input.estimateUsd}. Record a new approval.`,
        ...base,
      };
    }
  }
  if (capHeadroom <= 0) {
    return {
      ok: false,
      reason: "cap-exceeded",
      message:
        `Dispatch refused: estimated $${input.estimateUsd} but the ` +
        `$${input.capUsd} cap is already reached ` +
        `(month-to-date $${roundUsd4(input.monthToDateUsd)}). ` +
        "The cap is a wall, not a warning.",
      ...base,
    };
  }
  if (dashboardHeadroom <= 0) {
    return {
      ok: false,
      reason: "reserve-protected",
      message:
        `Dispatch refused: the dashboard has $${roundUsd4(input.dashboardRemainingUsd)} ` +
        `remaining, which is at or below the $${protectedReserveUsd} protected reserve. ` +
        "No dispatch may draw the balance into the reserve.",
      ...base,
    };
  }
  if (input.estimateUsd > remainingUsd + 1e-9) {
    if (input.estimateUsd > capHeadroom + 1e-9) {
      return {
        ok: false,
        reason: "cap-exceeded",
        message:
          `Dispatch refused: estimated $${input.estimateUsd} but only ` +
          `$${roundUsd4(capHeadroom)} remains of the $${input.capUsd} cap ` +
          `(month-to-date $${roundUsd4(input.monthToDateUsd)}). ` +
          "The cap is a wall, not a warning.",
        ...base,
      };
    }
    return {
      ok: false,
      reason: "reserve-protected",
      message:
        `Dispatch refused: estimated $${input.estimateUsd} but only ` +
        `$${remainingUsd} is available after protecting the ` +
        `$${protectedReserveUsd} reserve ` +
        `(dashboard remaining $${roundUsd4(input.dashboardRemainingUsd)}, ` +
        `effective ceiling $${effectiveCeilingUsd}).`,
      ...base,
    };
  }

  return {
    ok: true,
    message:
      `$${input.estimateUsd} of $${remainingUsd} remaining; dispatch allowed. ` +
      `Protected reserve: $${protectedReserveUsd}.`,
    ...base,
  };
}
