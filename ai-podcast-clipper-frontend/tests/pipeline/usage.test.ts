/**
 * The usage snapshot must agree with the gate.
 *
 * The point of the page is that the operator sees the numbers the dispatch gate
 * enforces — not a second, friendlier calculation. These tests pin the parts
 * that could drift: the ceiling arithmetic, the paused ledger, and the age of a
 * hand-entered balance.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BALANCE_MAX_AGE_MS, buildUsageSnapshot } from "../../src/lib/pipeline/usage.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");

function snapshot(overrides: Partial<Parameters<typeof buildUsageSnapshot>[0]> = {}) {
  return buildUsageSnapshot({
    now: NOW,
    anchor: "2026-12-01T00:00:00Z",
    capUsd: 24,
    reserveUsd: 6,
    dashboardRemainingUsd: 29.98,
    balanceObservedAt: new Date(NOW - 5 * 60_000).toISOString(),
    committedUsd: "0.0039",
    ...overrides,
  });
}

describe("buildUsageSnapshot", () => {
  it("uses the most recent monthly anniversary of the anchor", () => {
    const usage = snapshot();
    assert.equal(usage.periodStartIso, "2026-12-01T00:00:00.000Z");
    assert.equal(usage.periodEndIso, "2027-01-01T00:00:00.000Z");
    assert.match(usage.periodLabel ?? "", /1 Dec 2026/);
    assert.equal(usage.paused, null);
  });

  it("computes the ceiling as min(cap, balance − reserve)", () => {
    const usage = snapshot({ dashboardRemainingUsd: 29.98 });
    // 29.98 − 6 = 23.98, which the $24 cap and the $22 project ceiling clamp.
    assert.equal(usage.display.cap, "$24.00");
    assert.equal(usage.display.reserve, "$6.00");
    assert.equal(usage.display.ceiling, "$22.00");
  });

  it("never reports negative headroom", () => {
    const usage = snapshot({ committedUsd: "30" });
    assert.equal(usage.display.headroom, "$0.00");
    assert.equal(usage.overCeiling, true);
  });

  it("subtracts committed spend from the ceiling", () => {
    const usage = snapshot({ committedUsd: "1.5000" });
    assert.equal(usage.display.committed, "$1.50");
    assert.equal(usage.display.headroom, "$20.50");
    assert.equal(usage.overCeiling, false);
  });

  it("pauses without an anchor instead of guessing the month", () => {
    const usage = snapshot({ anchor: null });
    assert.equal(usage.periodStartIso, null);
    assert.equal(usage.periodLabel, null);
    assert.equal(usage.paused?.reason, "anchor-unset");
  });

  it("flags a stale dashboard balance", () => {
    const fresh = snapshot();
    assert.equal(fresh.balanceStale, false);
    assert.equal(fresh.balanceAgeMinutes, 5);

    const stale = snapshot({
      balanceObservedAt: new Date(NOW - BALANCE_MAX_AGE_MS - 60_000).toISOString(),
    });
    assert.equal(stale.balanceStale, true);
    assert.ok((stale.balanceAgeMinutes ?? 0) > 30);
  });

  it("treats a missing balance as stale, not fresh", () => {
    const usage = snapshot({ dashboardRemainingUsd: null, balanceObservedAt: null });
    assert.equal(usage.display.dashboardRemaining, null);
    assert.equal(usage.balanceStale, true);
    // Without a balance the ceiling falls back to the project ceiling.
    assert.equal(usage.display.ceiling, "$22.00");
  });

  it("keeps a small committed amount exact to the micro-dollar", () => {
    const usage = snapshot({ committedUsd: "0.0039" });
    assert.equal(usage.committedUsd, "0.003900");
  });

  it("reports the configured anchor and the balance observation instant", () => {
    const usage = snapshot();
    assert.equal(usage.anchorIso, "2026-12-01T00:00:00Z");
    assert.equal(
      usage.balanceObservedAtIso,
      new Date(NOW - 5 * 60_000).toISOString(),
    );
    assert.deepEqual(usage.blockedReasons, []);
  });

  it("separates measured spend from reserved holds", () => {
    const usage = snapshot({
      measuredUsd: "0.25",
      reservedUsd: "0.05",
      committedUsd: "0.30",
    });
    assert.equal(usage.display.measured, "$0.25");
    assert.equal(usage.display.reserved, "$0.05");
    assert.equal(usage.display.committed, "$0.30");
  });

  it("lists every reason that would block a dispatch", () => {
    const unsetAnchor = snapshot({ anchor: null });
    assert.equal(
      unsetAnchor.blockedReasons.some((r) => r.code === "anchor-unset"),
      true,
    );

    const noBalance = snapshot({
      dashboardRemainingUsd: null,
      balanceObservedAt: null,
    });
    assert.equal(
      noBalance.blockedReasons.some((r) => r.code === "dashboard-balance-unset"),
      true,
    );

    const stale = snapshot({
      balanceObservedAt: new Date(NOW - BALANCE_MAX_AGE_MS - 60_000).toISOString(),
    });
    assert.equal(
      stale.blockedReasons.some((r) => r.code === "dashboard-balance-stale"),
      true,
    );

    const over = snapshot({ committedUsd: "25" });
    assert.equal(
      over.blockedReasons.some((r) => r.code === "over-ceiling"),
      true,
    );
  });
});
