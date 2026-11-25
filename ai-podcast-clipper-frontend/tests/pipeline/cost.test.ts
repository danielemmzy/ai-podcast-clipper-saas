import test from "node:test";
import assert from "node:assert/strict";

import {
  assertWithinCap,
  breakEvenRealtimeFactor,
  CostCapExceededError,
  DEFAULT_GPU,
  estimateAsrCost,
  formatUsd,
  GPU_RATES_USD_PER_SECOND,
  L40S_USD_PER_SECOND,
  measuredCostUsd,
  requiresApproval,
  roundUsd4,
  T4_USD_PER_SECOND,
} from "../../src/lib/pipeline/cost.ts";

const SEVEN_HOURS_SEC = 25_200;
const CAP_PER_SOURCE_HOUR = 0.1;

test("the L40S rate matches the measured run", () => {
  assert.equal(L40S_USD_PER_SECOND, 0.000542);
});

test("the rate table carries the T4 row and the default GPU", () => {
  assert.equal(T4_USD_PER_SECOND, 0.000164);
  assert.deepEqual(GPU_RATES_USD_PER_SECOND, {
    L40S: 0.000542,
    T4: 0.000164,
  });
  assert.equal(DEFAULT_GPU, "L40S");
});

test("measured GPU seconds price exactly, at four decimal places", () => {
  assert.equal(measuredCostUsd(300), 0.1626);
  assert.equal(measuredCostUsd(300, "T4"), 0.0492);
  assert.equal(measuredCostUsd(0), 0);
  assert.equal(roundUsd4(0.123_456), 0.1235);
  assert.throws(() => measuredCostUsd(-1), RangeError);
  assert.throws(() => measuredCostUsd(Number.NaN), RangeError);
});

test("7 hours at 40x realtime stays under the cap", () => {
  const estimate = estimateAsrCost({
    audioSec: SEVEN_HOURS_SEC,
    realtimeFactor: 40,
    coldStartSec: 60,
  });

  assert.ok(estimate.usd < 0.5, `expected under $0.50, got ${estimate.usd}`);
  assert.ok(
    estimate.usdPerSourceHour < CAP_PER_SOURCE_HOUR,
    `expected under $0.10/h, got ${estimate.usdPerSourceHour}`,
  );
});

test("7 hours at 20x realtime breaches the cap", () => {
  const estimate = estimateAsrCost({
    audioSec: SEVEN_HOURS_SEC,
    realtimeFactor: 20,
    coldStartSec: 60,
  });

  assert.ok(
    estimate.usdPerSourceHour > CAP_PER_SOURCE_HOUR,
    `expected a breach at 20x, got $${estimate.usdPerSourceHour.toFixed(3)}/h`,
  );
});

test("the break-even throughput is just above 20x for a 7 hour source", () => {
  const factor = breakEvenRealtimeFactor({
    audioSec: SEVEN_HOURS_SEC,
    capUsd: SEVEN_HOURS_SEC / 3_600 * CAP_PER_SOURCE_HOUR,
    coldStartSec: 60,
  });

  assert.ok(factor !== null);
  assert.ok(factor > 20 && factor < 21, `expected ~20.5x, got ${factor}`);
});

test("cold start is charged on every attempt", () => {
  const once = estimateAsrCost({
    audioSec: 3_600,
    realtimeFactor: 40,
    coldStartSec: 60,
  });
  const twice = estimateAsrCost({
    audioSec: 3_600,
    realtimeFactor: 40,
    coldStartSec: 60,
    attempts: 2,
  });

  assert.ok(Math.abs(twice.gpuSeconds - once.gpuSeconds * 2) < 1e-9);
  assert.ok(Math.abs(twice.usd - once.usd * 2) < 1e-9);
});

test("estimates decompose into compute plus cold start", () => {
  const estimate = estimateAsrCost({
    audioSec: 600,
    realtimeFactor: 30,
    coldStartSec: 60,
  });
  assert.equal(estimate.breakdown.computeSec, 20);
  assert.equal(estimate.gpuSeconds, 80);
});

test("invalid inputs are rejected rather than estimated", () => {
  assert.throws(
    () => estimateAsrCost({ audioSec: 0, realtimeFactor: 40 }),
    RangeError,
  );
  assert.throws(
    () => estimateAsrCost({ audioSec: 100, realtimeFactor: 0 }),
    RangeError,
  );
  assert.throws(
    () => estimateAsrCost({ audioSec: 100, realtimeFactor: 40, attempts: 0 }),
    RangeError,
  );
  assert.throws(
    () => estimateAsrCost({ audioSec: 100, realtimeFactor: 40, coldStartSec: -1 }),
    RangeError,
  );
});

test("the cap throws instead of degrading", () => {
  assert.throws(
    () =>
      assertWithinCap({
        operation: "transcribe section 2",
        spentUsd: 0.06,
        estimatedUsd: 0.05,
        capUsd: 0.1,
      }),
    (error: unknown) =>
      error instanceof CostCapExceededError &&
      error.operation === "transcribe section 2",
  );

  assert.doesNotThrow(() =>
    assertWithinCap({
      operation: "transcribe section 1",
      spentUsd: 0,
      estimatedUsd: 0.04,
      capUsd: 0.1,
    }),
  );
});

test("any paid operation requires an approval row", () => {
  assert.equal(requiresApproval(0), false);
  assert.equal(requiresApproval(0.0001), true);
});

test("money formatting is readable at both scales", () => {
  assert.equal(formatUsd(0.0034), "$0.0034");
  assert.equal(formatUsd(1.234), "$1.23");
});
