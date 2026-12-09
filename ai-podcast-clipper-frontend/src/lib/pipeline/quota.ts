/**
 * Quota ledger and the "pause, never upgrade" rule.
 *
 * A free-tier limit being hit is an expected state, not an error: the job
 * pauses, the reason is explainable to the operator, and no paid endpoint is
 * ever substituted. The policy is encoded here rather than left to convention.
 */

export type Provider = "gemini" | "modal";

export type Tier = "free" | "paid";

/** This installation is free-tier only. Changing it is a deliberate edit. */
export const OPERATOR_TIER: Tier = "free";

export class TierViolationError extends Error {
  readonly requested: Tier;
  readonly configured: Tier;

  constructor(requested: Tier, configured: Tier) {
    super(
      `Refusing a "${requested}" operation: this installation is configured as "${configured}". ` +
        "Upgrade is never automatic; change OPERATOR_TIER explicitly if that is intended.",
    );
    this.name = "TierViolationError";
    this.requested = requested;
    this.configured = configured;
  }
}

export function assertAllowedTier(
  requested: Tier,
  configured: Tier = OPERATOR_TIER,
): void {
  if (configured === "free" && requested === "paid") {
    throw new TierViolationError(requested, configured);
  }
}

export interface UsageLedger {
  provider: string;
  /** Requests made in the current period (UTC day). */
  requests: number;
  tokensIn: number;
  tokensOut: number;
  gpuSeconds: number;
  usdSpent: number;
}

export function emptyLedger(provider: string): UsageLedger {
  return {
    provider,
    requests: 0,
    tokensIn: 0,
    tokensOut: 0,
    gpuSeconds: 0,
    usdSpent: 0,
  };
}

export interface SpendLimits {
  /** Free-tier requests per day, when known. */
  requestsPerPeriod?: number;
  /** Hard daily dollars. */
  usdPerPeriod?: number;
  /** Hard dollars for the current source. */
  usdPerSource?: number;
}

export type BlockReason = "requests" | "period-budget" | "source-budget";

export interface SpendDecision {
  ok: boolean;
  blockedBy?: BlockReason;
  remainingRequests?: number;
  remainingUsd?: number;
  message?: string;
}

export interface SpendQuery {
  ledger: UsageLedger;
  limits: SpendLimits;
  /** Dollars this specific call is expected to cost. */
  requestedUsd?: number;
  /** Dollars already spent on the current source. */
  sourceSpentUsd?: number;
}

export function evaluateSpend(query: SpendQuery): SpendDecision {
  const { ledger, limits } = query;
  const requestedUsd = query.requestedUsd ?? 0;
  const sourceSpentUsd = query.sourceSpentUsd ?? 0;

  const remainingRequests =
    limits.requestsPerPeriod === undefined
      ? undefined
      : limits.requestsPerPeriod - ledger.requests;

  if (remainingRequests !== undefined && remainingRequests < 1) {
    return {
      ok: false,
      blockedBy: "requests",
      remainingRequests: 0,
      remainingUsd: remainingUsd(ledger, limits),
      message:
        "Free-tier request limit reached for this period. The job is paused until the limit resets.",
    };
  }

  const usdLeft = remainingUsd(ledger, limits);
  if (usdLeft !== undefined && requestedUsd > usdLeft) {
    return {
      ok: false,
      blockedBy: "period-budget",
      remainingRequests,
      remainingUsd: usdLeft,
      message: `Estimated $${requestedUsd.toFixed(4)} exceeds the remaining daily budget of $${usdLeft.toFixed(4)}.`,
    };
  }

  if (limits.usdPerSource !== undefined) {
    const sourceLeft = limits.usdPerSource - sourceSpentUsd;
    if (requestedUsd > sourceLeft) {
      return {
        ok: false,
        blockedBy: "source-budget",
        remainingRequests,
        remainingUsd: usdLeft,
        message: `Estimated $${requestedUsd.toFixed(4)} exceeds the remaining $${Math.max(0, sourceLeft).toFixed(4)} for this source.`,
      };
    }
  }

  return { ok: true, remainingRequests, remainingUsd: usdLeft };
}

function remainingUsd(
  ledger: UsageLedger,
  limits: SpendLimits,
): number | undefined {
  if (limits.usdPerPeriod === undefined) return undefined;
  return Math.max(0, limits.usdPerPeriod - ledger.usdSpent);
}

export interface UsageDelta {
  requests?: number;
  tokensIn?: number;
  tokensOut?: number;
  gpuSeconds?: number;
  usdSpent?: number;
}

export function recordUsage(
  ledger: UsageLedger,
  delta: UsageDelta,
): UsageLedger {
  const add = (base: number, extra: number | undefined): number =>
    base + Math.max(0, extra ?? 0);

  return {
    provider: ledger.provider,
    requests: add(ledger.requests, delta.requests),
    tokensIn: add(ledger.tokensIn, delta.tokensIn),
    tokensOut: add(ledger.tokensOut, delta.tokensOut),
    gpuSeconds: add(ledger.gpuSeconds, delta.gpuSeconds),
    usdSpent: add(ledger.usdSpent, delta.usdSpent),
  };
}

export interface FailureContext {
  provider: string;
  attempt: number;
  maxAttempts: number;
  /** True when the last failure was a quota/limit response. */
  quotaBlocked: boolean;
}

export type FailureAction =
  | { action: "retry"; delayMs: number }
  | { action: "pause"; reason: string };

/**
 * A quota failure is never retried against a different model, and never
 * retried at all: retrying consumes the same exhausted budget. Transient
 * failures get a bounded backoff.
 */
export function decideAfterFailure(context: FailureContext): FailureAction {
  if (context.quotaBlocked) {
    return {
      action: "pause",
      reason:
        `${context.provider} free-tier quota is exhausted. Processing is paused; ` +
        "no paid fallback will be used. Resume after the quota resets.",
    };
  }

  if (context.attempt >= context.maxAttempts) {
    return {
      action: "pause",
      reason: `${context.provider} failed ${context.attempt} times. The chunk is marked failed; completed work is kept.`,
    };
  }

  return {
    action: "retry",
    delayMs: Math.min(15 * 60 * 1_000, 30_000 * 4 ** (context.attempt - 1)),
  };
}

/**
 * The ledger period for a provider that has no operator-supplied anchor.
 *
 * Modal's period comes from the billing dashboard and is stored in
 * `MODAL_CREDIT_PERIOD_START`; Gemini's free tier has no such dashboard value,
 * so the honest unit is the UTC calendar month. Deriving it the same way
 * everywhere (never `new Date(y, m, 1)`, which is local midnight) keeps a
 * ledger row from drifting with a machine's timezone.
 */
export function utcMonthStart(nowMs: number): Date {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`nowMs must be finite, got ${nowMs}`);
  }
  const now = new Date(nowMs);
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
  );
}
