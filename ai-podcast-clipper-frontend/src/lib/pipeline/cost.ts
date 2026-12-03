/**
 * Cost estimation and the hard spending cap.
 *
 * The measured L40S rate from the successful run is $0.000542/s. Everything
 * here is arithmetic on that rate — no network, no billing API, no surprises.
 *
 * Purpose: make "is this affordable?" a check that runs *before* dispatch, and
 * make the assumption visible when it is wrong.
 */

/** Modal L40S, measured from the invoice-equivalent rate. */
export const L40S_USD_PER_SECOND = 0.000542;

/**
 * Modal T4, published list price. T4 is roughly a third of the L40S rate, but
 * its throughput is also lower — the rate alone does not make it cheaper per
 * source hour (T-020 measures that).
 */
export const T4_USD_PER_SECOND = 0.000164;

/**
 * The rates the ledger may price a measured dispatch at. A GPU that is not in
 * this table cannot be recorded: a typo must not invent a price.
 */
export const GPU_RATES_USD_PER_SECOND = {
  L40S: L40S_USD_PER_SECOND,
  T4: T4_USD_PER_SECOND,
} as const;
export type GpuType = keyof typeof GPU_RATES_USD_PER_SECOND;

export const DEFAULT_GPU: GpuType = "L40S";

/** Money is compared to four decimal places, like the `Decimal(10,4)` column. */
export function roundUsd4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * The measured-seconds path: the ledger stores GPU seconds, and this turns them
 * into dollars at the rate actually used. Never feed it an estimate.
 */
export function measuredCostUsd(
  gpuSeconds: number,
  gpu: GpuType = DEFAULT_GPU,
): number {
  if (!Number.isFinite(gpuSeconds) || gpuSeconds < 0) {
    throw new RangeError(`gpuSeconds must be a finite number >= 0, got ${gpuSeconds}`);
  }
  return roundUsd4(gpuSeconds * GPU_RATES_USD_PER_SECOND[gpu]);
}

export interface AsrEstimateInput {
  /** Length of audio to transcribe, in seconds. */
  audioSec: number;
  /** Measured throughput: audio seconds processed per wall-clock second. */
  realtimeFactor: number;
  /** Container start + model load, per attempt. */
  coldStartSec?: number;
  /** Expected number of container starts, including retries. */
  attempts?: number;
  rateUsdPerSecond?: number;
}

export interface CostEstimate {
  gpuSeconds: number;
  usd: number;
  /** Cost normalised to the length of the source, for cap comparison. */
  usdPerSourceHour: number;
  breakdown: {
    computeSec: number;
    coldStartSec: number;
    attempts: number;
    rateUsdPerSecond: number;
  };
}

export function estimateAsrCost(input: AsrEstimateInput): CostEstimate {
  const {
    audioSec,
    realtimeFactor,
    coldStartSec = 60,
    attempts = 1,
    rateUsdPerSecond = L40S_USD_PER_SECOND,
  } = input;

  if (!Number.isFinite(audioSec) || audioSec <= 0) {
    throw new RangeError(`audioSec must be > 0, got ${audioSec}`);
  }
  if (!Number.isFinite(realtimeFactor) || realtimeFactor <= 0) {
    throw new RangeError(`realtimeFactor must be > 0, got ${realtimeFactor}`);
  }
  if (!Number.isFinite(coldStartSec) || coldStartSec < 0) {
    throw new RangeError(`coldStartSec must be >= 0, got ${coldStartSec}`);
  }
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`attempts must be an integer >= 1, got ${attempts}`);
  }

  const computeSec = audioSec / realtimeFactor;
  const gpuSeconds = (computeSec + coldStartSec) * attempts;
  const usd = gpuSeconds * rateUsdPerSecond;
  const sourceHours = audioSec / 3_600;

  return {
    gpuSeconds,
    usd,
    usdPerSourceHour: usd / sourceHours,
    breakdown: { computeSec, coldStartSec, attempts, rateUsdPerSecond },
  };
}

/**
 * Conservative defaults for the pre-dispatch estimate. They are deliberately
 * pessimistic: until T-020 measures a real RTF, an estimate that is too small
 * would let the workflow spend past the cap. The measured value replaces these
 * at runtime, never the other way round.
 */
export const CONSERVATIVE_REALTIME_FACTOR = 20;
export const DEFAULT_COLD_START_SEC = 60;

export interface ChunkDispatchEstimateInput {
  /** Length of the chunk, in source seconds. */
  audioSec: number;
  realtimeFactor?: number;
  coldStartSec?: number;
  /** Retries expected for this dispatch; each one is paid time. */
  retries?: number;
  rateUsdPerSecond?: number;
}

/**
 * Estimate one chunk dispatch. Thin wrapper over `estimateAsrCost` so the
 * workflow and the ledger use the same arithmetic and the same rate table.
 */
export function estimateChunkDispatch(
  input: ChunkDispatchEstimateInput,
): CostEstimate {
  return estimateAsrCost({
    audioSec: input.audioSec,
    realtimeFactor: input.realtimeFactor ?? CONSERVATIVE_REALTIME_FACTOR,
    coldStartSec: input.coldStartSec ?? DEFAULT_COLD_START_SEC,
    attempts: 1 + (input.retries ?? 0),
    ...(input.rateUsdPerSecond === undefined
      ? {}
      : { rateUsdPerSecond: input.rateUsdPerSecond }),
  });
}

/**
 * The throughput at which a source of this length exactly hits the cap.
 * Below this factor the cap is breached. Returned so Phase 3 can compare the
 * measured factor against a number instead of a guess.
 */
export function breakEvenRealtimeFactor(input: {
  audioSec: number;
  capUsd: number;
  coldStartSec?: number;
  rateUsdPerSecond?: number;
}): number | null {
  const {
    audioSec,
    capUsd,
    coldStartSec = 60,
    rateUsdPerSecond = L40S_USD_PER_SECOND,
  } = input;

  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    throw new RangeError(`capUsd must be > 0, got ${capUsd}`);
  }

  const affordableSeconds = capUsd / rateUsdPerSecond - coldStartSec;
  if (affordableSeconds <= 0) return null;

  return audioSec / affordableSeconds;
}

export class CostCapExceededError extends Error {
  readonly operation: string;
  readonly estimatedUsd: number;
  readonly remainingUsd: number;

  constructor(
    operation: string,
    estimatedUsd: number,
    remainingUsd: number,
  ) {
    super(
      `Refusing "${operation}": estimated $${estimatedUsd.toFixed(4)} exceeds the remaining $${remainingUsd.toFixed(4)} of the job cap`,
    );
    this.name = "CostCapExceededError";
    this.operation = operation;
    this.estimatedUsd = estimatedUsd;
    this.remainingUsd = remainingUsd;
  }
}

/**
 * Throws rather than degrading. There is deliberately no "cheaper model"
 * branch: a cap breach is a pause with an explanation, not a silent downgrade.
 */
export function assertWithinCap(input: {
  operation: string;
  spentUsd: number;
  estimatedUsd: number;
  capUsd: number;
}): void {
  const { operation, spentUsd, estimatedUsd, capUsd } = input;

  if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) {
    throw new RangeError(`estimatedUsd must be >= 0, got ${estimatedUsd}`);
  }

  const remainingUsd = capUsd - spentUsd;
  if (estimatedUsd > remainingUsd) {
    throw new CostCapExceededError(operation, estimatedUsd, Math.max(0, remainingUsd));
  }
}

/**
 * Any operation with a non-zero estimate needs an approval row. Free local
 * work passes through untouched.
 */
export function requiresApproval(estimatedUsd: number): boolean {
  return estimatedUsd > 0;
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}
