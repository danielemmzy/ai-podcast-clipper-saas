/**
 * The billing-period and balance gates.
 *
 * The anchor tests exist because `new Date("2026-12-01")` is midnight in the
 * local zone: it parses on every machine and means a different instant on each
 * of them. The balance tests exist because a spend ceiling computed from an
 * unlabelled number is a guess wearing arithmetic.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assessBudget,
  parseDashboardBalance,
  parsePeriodAnchor,
} from "../../src/lib/pipeline/billing.ts";
import { formatMoney } from "../../src/lib/pipeline/money.ts";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0); // 2026-12-08T12:00:00Z

describe("parsePeriodAnchor", () => {
  it("accepts an explicit UTC instant", () => {
    const result = parsePeriodAnchor("2026-12-01T00:00:00Z", { now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.ok === true && result.iso, "2026-12-01T00:00:00.000Z");
  });

  it("accepts milliseconds", () => {
    assert.equal(
      parsePeriodAnchor("2026-12-01T00:00:00.000Z", { now: NOW }).ok,
      true,
    );
  });

  it("refuses an unset anchor", () => {
    for (const value of [undefined, null, "", "   "]) {
      const result = parsePeriodAnchor(value, { now: NOW });
      assert.equal(result.ok === false && result.problem.code, "anchor-unset");
    }
  });

  it("refuses a bare date, which is a local-time guess", () => {
    const result = parsePeriodAnchor("2026-12-01", { now: NOW });
    assert.equal(result.ok === false && result.problem.code, "anchor-not-utc");
    assert.match(
      result.ok === false ? result.problem.message : "",
      /every machine/,
    );
  });

  it("refuses a date-time without a zone", () => {
    const result = parsePeriodAnchor("2026-12-01T00:00:00", { now: NOW });
    assert.equal(result.ok === false && result.problem.code, "anchor-not-utc");
  });

  it("refuses an explicit offset, which is a different instant", () => {
    const result = parsePeriodAnchor("2026-12-01T00:00:00+02:00", { now: NOW });
    assert.equal(result.ok === false && result.problem.code, "anchor-not-utc");
  });

  it("refuses a human-written date string", () => {
    const result = parsePeriodAnchor("December 1, 2026", { now: NOW });
    assert.equal(result.ok === false && result.problem.code, "anchor-not-utc");
  });

  it("refuses a malformed instant that ends in Z", () => {
    const result = parsePeriodAnchor("2026-13-01T00:00:00Z", { now: NOW });
    assert.equal(result.ok, false);
  });

  it("refuses a future anchor", () => {
    const result = parsePeriodAnchor("2027-01-01T00:00:00Z", { now: NOW });
    assert.equal(
      result.ok === false && result.problem.code,
      "anchor-in-future",
    );
  });

  it("refuses an anchor that is not the first instant of a UTC month", () => {
    for (const value of ["2026-12-07T00:00:00Z", "2026-12-01T06:00:00Z"]) {
      const result = parsePeriodAnchor(value, {
        requireMonthStart: true,
        now: NOW,
      });
      assert.equal(
        result.ok === false && result.problem.code,
        "anchor-not-month-start",
        value,
      );
    }
  });

  it("allows a non-month start when the caller does not require one", () => {
    assert.equal(
      parsePeriodAnchor("2026-12-07T00:00:00Z", { now: NOW }).ok,
      true,
    );
  });
});

describe("parseDashboardBalance", () => {
  const fresh = {
    observedAt: new Date(NOW - 5 * 60_000).toISOString(),
    now: NOW,
  };

  it("accepts a fresh balance", () => {
    const result = parseDashboardBalance({ remaining: "29.98", ...fresh });
    assert.equal(result.ok, true);
    assert.equal(result.ok === true && formatMoney(result.remaining), "$29.98");
  });

  it("refuses an unset balance", () => {
    const result = parseDashboardBalance({ remaining: undefined, ...fresh });
    assert.equal(result.ok === false && result.problem.code, "balance-unset");
  });

  it("refuses a negative or unreadable balance", () => {
    assert.equal(
      parseDashboardBalance({ remaining: "-1", ...fresh }).ok === false &&
        parseDashboardBalance({ remaining: "-1", ...fresh }).ok === false,
      true,
    );
    const negative = parseDashboardBalance({ remaining: "-1", ...fresh });
    assert.equal(
      negative.ok === false && negative.problem.code,
      "balance-invalid",
    );
    const junk = parseDashboardBalance({ remaining: "about thirty", ...fresh });
    assert.equal(junk.ok === false && junk.problem.code, "balance-invalid");
  });

  it("refuses a balance with no observation time", () => {
    const result = parseDashboardBalance({ remaining: "29.98", now: NOW });
    assert.equal(result.ok === false && result.problem.code, "balance-stale");
    assert.match(result.ok === false ? result.problem.message : "", /no age/);
  });

  it("refuses a stale balance", () => {
    const result = parseDashboardBalance({
      remaining: "29.98",
      observedAt: new Date(NOW - 90 * 60_000).toISOString(),
      now: NOW,
    });
    assert.equal(result.ok === false && result.problem.code, "balance-stale");
    assert.match(
      result.ok === false ? result.problem.message : "",
      /90 minutes/,
    );
  });

  it("refuses an observation time in the future", () => {
    const result = parseDashboardBalance({
      remaining: "29.98",
      observedAt: new Date(NOW + 10 * 60_000).toISOString(),
      now: NOW,
    });
    assert.equal(result.ok === false && result.problem.code, "balance-stale");
  });
});

describe("assessBudget", () => {
  const ready = {
    anchor: "2026-12-01T00:00:00Z",
    dashboardRemaining: "29.98",
    balanceObservedAt: new Date(NOW - 60_000).toISOString(),
    committed: "0",
    estimate: "0.0342",
    now: NOW,
  };

  it("passes with the confirmed figures and computes the $22 ceiling", () => {
    const report = assessBudget(ready);
    assert.equal(report.ok, true, report.messages.join("\n"));
    assert.equal(formatMoney(report.ceiling!), "$22");
    assert.equal(formatMoney(report.headroom!), "$22");
    assert.equal(report.periodStartIso, "2026-12-01T00:00:00.000Z");
    assert.equal(report.periodEndIso, "2027-01-01T00:00:00.000Z");
  });

  it("keeps the $22 project ceiling even when the balance is higher", () => {
    // $29.98 - $6 happens to be $23.98; the project ceiling is $22 regardless.
    const report = assessBudget({ ...ready, dashboardRemaining: "40.00" });
    assert.equal(formatMoney(report.ceiling!), "$22");
  });

  it("subtracts committed spend exactly", () => {
    const report = assessBudget({ ...ready, committed: "21.9658" });
    assert.equal(report.ok, true, report.messages.join("\n"));
    assert.equal(formatMoney(report.headroom!), "$0.0342");
  });

  it("refuses when the remaining headroom is smaller than the estimate", () => {
    const report = assessBudget({ ...ready, committed: "21.97" });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("budget-insufficient"));
    assert.match(report.messages.join(" "), /only \$0.03/);
  });

  it("refuses a missing anchor", () => {
    const report = assessBudget({ ...ready, anchor: undefined });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("anchor-unset"));
    assert.equal(report.ceiling, null);
  });

  it("refuses a stale balance", () => {
    const report = assessBudget({
      ...ready,
      balanceObservedAt: new Date(NOW - 6 * 3_600_000).toISOString(),
    });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("balance-stale"));
  });

  it("refuses a cap above the hard ceiling", () => {
    const report = assessBudget({ ...ready, capUsd: 30 });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("cap-invalid"));
  });

  it("refuses a project ceiling above the $22 policy ceiling", () => {
    const report = assessBudget({ ...ready, projectCeilingUsd: 23 });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("project-ceiling-invalid"));
  });

  it("refuses a reserve below the protected floor", () => {
    const report = assessBudget({ ...ready, reserveUsd: 2 });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("reserve-invalid"));
  });

  it("keeps the ceiling at zero when the balance is below the reserve", () => {
    const report = assessBudget({ ...ready, dashboardRemaining: "4.00" });
    assert.equal(formatMoney(report.ceiling!), "$0");
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("budget-insufficient"));
  });

  it("is exactly at the boundary for a 0.0342 estimate", () => {
    // 22 - 21.9658 is exactly one dispatch. One micro-dollar less must refuse.
    assert.equal(assessBudget({ ...ready, committed: "21.9658" }).ok, true);
    assert.equal(assessBudget({ ...ready, committed: "21.965801" }).ok, false);
  });

  it("refuses a negative committed figure", () => {
    const report = assessBudget({ ...ready, committed: "-1" });
    assert.equal(report.ok, false);
    assert.ok(report.codes.includes("committed-invalid"));
  });
});
