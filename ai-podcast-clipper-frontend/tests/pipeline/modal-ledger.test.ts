import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_GPU,
  GPU_RATES_USD_PER_SECOND,
  MODAL_HARD_CAP_USD,
  MODAL_PROTECTED_RESERVE_USD,
  effectiveProjectCeilingUsd,
  estimateDispatchCost,
  evaluateModalDispatch,
  measuredCostUsd,
  resolveCapUsd,
  resolveCreditPeriod,
  resolveReserveUsd,
  roundUsd4,
} from "../../src/lib/pipeline/modal-ledger.ts";
import type { CreditPeriod } from "../../src/lib/pipeline/modal-ledger.ts";

const NOW = Date.UTC(2026, 2, 15, 12, 0, 0); // 2026-03-15T12:00:00Z
const ANCHOR = "2026-01-10T00:00:00.000Z";

function okPeriod(): CreditPeriod {
  const period = resolveCreditPeriod({ now: NOW, anchor: ANCHOR });
  assert.equal(period.ok, true);
  return period;
}

/* ------------------------------------------------------------------- rates */

test("the default GPU is L40S and its measured cost is exact to four places", () => {
  assert.equal(DEFAULT_GPU, "L40S");
  assert.equal(GPU_RATES_USD_PER_SECOND.L40S, 0.000542);
  assert.equal(measuredCostUsd(300), 0.1626);
  assert.equal(measuredCostUsd(300, "T4"), 0.0492);
  assert.equal(measuredCostUsd(0), 0);
  assert.equal(roundUsd4(0.123_456), 0.1235);
});

test("a negative or non-finite GPU duration cannot be recorded", () => {
  assert.throws(() => measuredCostUsd(-1), RangeError);
  assert.throws(() => measuredCostUsd(Number.NaN), RangeError);
  assert.throws(() => measuredCostUsd(Number.POSITIVE_INFINITY), RangeError);
});

test("an estimate prices cold start and retries explicitly", () => {
  assert.equal(estimateDispatchCost({ gpuSeconds: 300 }), 0.1626);
  assert.equal(
    estimateDispatchCost({ gpuSeconds: 300, coldStartSec: 60, retries: 1 }),
    0.3902,
  );
  assert.throws(
    () => estimateDispatchCost({ gpuSeconds: 10, retries: -1 }),
    RangeError,
  );
  assert.throws(
    () => estimateDispatchCost({ gpuSeconds: 10, retries: 1.5 }),
    RangeError,
  );
});

/* --------------------------------------------------------------------- cap */

test("the cap defaults to $24, can be lowered, and cannot be raised", () => {
  assert.equal(MODAL_HARD_CAP_USD, 24);
  assert.equal(resolveCapUsd(), 24);
  assert.equal(resolveCapUsd(24), 24);
  assert.equal(resolveCapUsd(10.5), 10.5);

  assert.throws(
    () => resolveCapUsd(24.01),
    (error: unknown) =>
      error instanceof RangeError && /\$24/.test(error.message),
  );
  assert.throws(() => resolveCapUsd(100), RangeError);
  assert.throws(() => resolveCapUsd(0), RangeError);
  assert.throws(() => resolveCapUsd(-5), RangeError);
  assert.throws(() => resolveCapUsd(Number.NaN), RangeError);
});

/* ------------------------------------------------------------------ period */

test("an unset anchor pauses instead of guessing a calendar month", () => {
  for (const anchor of [undefined, null, ""]) {
    const period = resolveCreditPeriod({ now: NOW, anchor });
    assert.equal(period.ok, false);
    if (!period.ok) {
      assert.equal(period.reason, "anchor-unset");
      assert.match(period.message, /O-01/);
    }
  }
});

test("an invalid or future anchor is refused, not clamped", () => {
  const invalid = resolveCreditPeriod({ now: NOW, anchor: "next tuesday" });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.reason, "anchor-invalid");

  const future = resolveCreditPeriod({
    now: NOW,
    anchor: "2026-03-20T00:00:00.000Z",
  });
  assert.equal(future.ok, false);
  if (!future.ok) {
    assert.equal(future.reason, "anchor-in-future");
    assert.match(future.message, /next renewal date/);
  }
});

test("the period start is the latest monthly anniversary not in the future", () => {
  const march = okPeriod();
  assert.equal(march.ok, true);
  if (march.ok) {
    assert.equal(march.periodStart.toISOString(), "2026-03-10T00:00:00.000Z");
  }

  const february = resolveCreditPeriod({
    now: Date.UTC(2026, 1, 9, 23, 59),
    anchor: ANCHOR,
  });
  assert.equal(february.ok, true);
  if (february.ok) {
    assert.equal(
      february.periodStart.toISOString(),
      "2026-01-10T00:00:00.000Z",
    );
  }

  const exact = resolveCreditPeriod({
    now: Date.UTC(2026, 2, 10),
    anchor: ANCHOR,
  });
  assert.equal(exact.ok, true);
  if (exact.ok) {
    assert.equal(exact.periodStart.toISOString(), "2026-03-10T00:00:00.000Z");
  }
});

test("the anchor itself is the first period, not a skip ahead", () => {
  const first = resolveCreditPeriod({
    now: Date.UTC(2026, 0, 31),
    anchor: ANCHOR,
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.periodStart.toISOString(), "2026-01-10T00:00:00.000Z");
  }
});

/* -------------------------------------------------------------- dispatch */

function evaluate(overrides: Record<string, unknown> = {}) {
  return evaluateModalDispatch({
    monthToDateUsd: 1,
    estimateUsd: 0.2,
    capUsd: 24,
    dashboardRemainingUsd: 100,
    dashboardConfirmed: true,
    period: okPeriod(),
    ...overrides,
  } as Parameters<typeof evaluateModalDispatch>[0]);
}

test("a dispatch that fits the remaining headroom is allowed", () => {
  const verdict = evaluate();
  assert.equal(verdict.ok, true);
  assert.equal(verdict.remainingUsd, 23);
  assert.match(verdict.message, /dispatch allowed/);
});

test("equality is allowed; one cent over is a wall", () => {
  const exact = evaluate({ monthToDateUsd: 23.8, estimateUsd: 0.2 });
  assert.equal(exact.ok, true);

  const over = evaluate({ monthToDateUsd: 23.81, estimateUsd: 0.2 });
  assert.equal(over.ok, false);
  assert.equal(over.reason, "cap-exceeded");
  assert.match(over.message, /wall/);

  const whole = evaluate({ monthToDateUsd: 0.01, estimateUsd: 24 });
  assert.equal(whole.ok, false);
  assert.equal(whole.reason, "cap-exceeded");
});

test("no dashboard confirmation means no dispatch", () => {
  const verdict = evaluate({ dashboardConfirmed: false });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "no-dashboard-confirmation");
  assert.match(verdict.message, /does not carry over/);
});

test("an approval that covers less than the estimate is refused", () => {
  const verdict = evaluate({ approvalEstimateUsd: 0.1 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "approval-does-not-cover-estimate");

  assert.equal(evaluate({ approvalEstimateUsd: 0.2 }).ok, true);
  assert.equal(evaluate({ approvalEstimateUsd: 5 }).ok, true);
});

test("a non-finite approval estimate is refused, never treated as covering", () => {
  for (const value of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
  ]) {
    const verdict = evaluate({ approvalEstimateUsd: value });
    assert.equal(
      verdict.ok,
      false,
      `approval estimate ${String(value)} must refuse`,
    );
    assert.equal(verdict.reason, "approval-does-not-cover-estimate");
  }
});

test("a period failure outranks every other check", () => {
  const verdict = evaluate({
    period: { ok: false, reason: "anchor-unset", message: "not set" },
    dashboardConfirmed: false,
    capUsd: 99,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "anchor-unset");
});

test("impossible inputs are refused with a specific reason", () => {
  assert.equal(evaluate({ capUsd: 25 }).reason, "cap-invalid");
  assert.equal(evaluate({ capUsd: 0 }).reason, "cap-invalid");
  assert.equal(evaluate({ monthToDateUsd: -1 }).reason, "ledger-invalid");
  assert.equal(
    evaluate({ monthToDateUsd: Number.NaN }).reason,
    "ledger-invalid",
  );
  assert.equal(evaluate({ estimateUsd: 0 }).reason, "estimate-invalid");
  assert.equal(
    evaluate({ estimateUsd: Number.POSITIVE_INFINITY }).reason,
    "estimate-invalid",
  );
});

/* ------------------------------------------------------------- reserve */

test("the reserve defaults to $6 and cannot be lowered", () => {
  assert.equal(MODAL_PROTECTED_RESERVE_USD, 6);
  assert.equal(resolveReserveUsd(), 6);
  assert.equal(resolveReserveUsd(6), 6);
  assert.equal(resolveReserveUsd(10), 10);
  assert.throws(() => resolveReserveUsd(5.99), RangeError);
  assert.throws(() => resolveReserveUsd(0), RangeError);
  assert.throws(() => resolveReserveUsd(Number.NaN), RangeError);
});

test("the effective ceiling is min(cap, dashboardRemaining - reserve)", () => {
  assert.equal(
    effectiveProjectCeilingUsd({ capUsd: 24, dashboardRemainingUsd: 28 }),
    22,
  );
  assert.equal(
    effectiveProjectCeilingUsd({ capUsd: 24, dashboardRemainingUsd: 100 }),
    24,
  );
  assert.equal(
    effectiveProjectCeilingUsd({
      capUsd: 24,
      dashboardRemainingUsd: 28,
      protectedReserveUsd: 10,
    }),
    18,
  );
  assert.equal(
    effectiveProjectCeilingUsd({ capUsd: 10, dashboardRemainingUsd: 28 }),
    10,
  );
});

test("the confirmed O-01 figures allow $22 and refuse $22.01", () => {
  const allowed = evaluate({
    monthToDateUsd: 0,
    estimateUsd: 22,
    dashboardRemainingUsd: 28,
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.remainingUsd, 22);
  assert.equal(allowed.effectiveCeilingUsd, 22);
  assert.equal(allowed.protectedReserveUsd, 6);

  const refused = evaluate({
    monthToDateUsd: 0,
    estimateUsd: 22.01,
    dashboardRemainingUsd: 28,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "reserve-protected");
  assert.match(refused.message, /reserve/);
});

test("the cap still binds when the dashboard has more headroom than the cap", () => {
  const allowed = evaluate({
    monthToDateUsd: 23.8,
    estimateUsd: 0.2,
    dashboardRemainingUsd: 100,
  });
  assert.equal(allowed.ok, true);

  const refused = evaluate({
    monthToDateUsd: 23.81,
    estimateUsd: 0.2,
    dashboardRemainingUsd: 100,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "cap-exceeded");
});

test("a missing dashboard balance fails closed", () => {
  const verdict = evaluate({ dashboardRemainingUsd: undefined });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "dashboard-remaining-unset");
  assert.match(verdict.message, /MODAL_DASHBOARD_REMAINING_USD/);
});

test("an invalid dashboard balance fails closed", () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const verdict = evaluate({ dashboardRemainingUsd: value });
    assert.equal(
      verdict.ok,
      false,
      `dashboard balance ${String(value)} must refuse`,
    );
    assert.equal(verdict.reason, "dashboard-remaining-invalid");
  }
});

test("a reserve below the protected floor is refused", () => {
  const verdict = evaluate({ protectedReserveUsd: 5 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "reserve-invalid");
});

test("a dashboard balance at or below the reserve blocks every dispatch", () => {
  for (const remaining of [6, 5, 0]) {
    const verdict = evaluate({
      monthToDateUsd: 0,
      estimateUsd: 0.01,
      dashboardRemainingUsd: remaining,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "reserve-protected");
  }
});

test("an explicit project ceiling cannot be raised by a larger balance", () => {
  const withCeiling = evaluate({
    monthToDateUsd: 0,
    estimateUsd: 0.0342,
    dashboardRemainingUsd: 100,
    projectCeilingUsd: 22,
  });
  assert.equal(
    withCeiling.ok && withCeiling.effectiveCeilingUsd,
    22,
    "the project ceiling, not the balance, bounds the spend",
  );

  // Without the parameter the historical derivation is unchanged.
  const without = evaluate({
    monthToDateUsd: 0,
    estimateUsd: 0.0342,
    dashboardRemainingUsd: 100,
  });
  assert.equal(without.ok && without.effectiveCeilingUsd, 24);
});

test("a dispatch above the project ceiling is refused even with balance to spare", () => {
  const result = evaluate({
    monthToDateUsd: 21.99,
    estimateUsd: 0.0342,
    dashboardRemainingUsd: 100,
    projectCeilingUsd: 22,
  });
  assert.equal(result.ok, false);
  // The exact refusal name is the ledger's business; that it refuses is not.
  if (!result.ok) assert.match(result.message, /\$0\.0[01]|headroom|reserve/i);
});
