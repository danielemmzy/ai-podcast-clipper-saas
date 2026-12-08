/**
 * The server-to-budget boundary.
 *
 * `readCommittedSpend` sits between the database and the spending gate: its
 * output is parsed by `budgetInputFromEnv`, then by `usd()` inside
 * `assessBudget`. Every test here exercises the whole chain rather than one
 * function, because the defect this suite exists for lived exactly in the seam —
 * each function was correct on its own and the gate still refused every period
 * with `committed-invalid`.
 *
 * The amounts are deliberately passed through the same path the CLI uses
 * (`readCommittedSpend` -> `budgetInputFromEnv` -> `assessBudget`) so a display
 * string can never re-enter the calculation without this suite noticing.
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import type { BudgetEnv } from "../../src/server/evidence-budget.ts";
import {
  assessBudget,
  budgetInputFromEnv,
  formatCommittedSpend,
  readCommittedSpend,
} from "../../src/server/evidence-budget.ts";
import {
  MICROS_PER_USD,
  MoneyError,
  formatDecimal,
  formatMoney,
  usd,
} from "../../src/lib/pipeline/money.ts";
import { MODAL_PROVIDER, MODAL_RESERVATION_PROVIDER } from "../../src/server/modal-store.ts";
import { EVIDENCE_ESTIMATED_COST_USD } from "../../src/lib/pipeline/evidence-approval.ts";

const PERIOD_START = new Date("2026-12-01T00:00:00.000Z");
const NOW = Date.UTC(2026, 11, 8, 10, 56, 0); // 2026-12-08T10:56:00Z

interface LedgerRow {
  provider: string;
  usdSpent: string;
}

interface FindManyCall {
  where: {
    provider: { in: string[] };
    periodStart: Date;
  };
  select: Record<string, boolean>;
}

/** Minimal stand-in for `prisma.quotaLedger`; records the query it was given. */
class FakeLedgerTable {
  rows: LedgerRow[] = [];
  calls: FindManyCall[] = [];

  constructor(rows: LedgerRow[] = []) {
    this.rows = rows;
  }

  async findMany(call: FindManyCall): Promise<LedgerRow[]> {
    this.calls.push(call);
    return this.rows;
  }
}

const fakeDb = (table: FakeLedgerTable): PrismaClient =>
  ({ quotaLedger: table }) as unknown as PrismaClient;

/** The environment a ready period sees, with the real production values. */
function readyEnv(overrides: BudgetEnv = {}): BudgetEnv {
  return {
    MODAL_CREDIT_PERIOD_START: "2026-12-01T00:00:00Z",
    MODAL_DASHBOARD_REMAINING_USD: "29.97",
    MODAL_DASHBOARD_BALANCE_OBSERVED_AT: "2026-12-08T10:54:00Z",
    ...overrides,
  };
}

/** `readCommittedSpend` -> `budgetInputFromEnv` -> `assessBudget`, as the CLI does. */
function assessThroughReadCommitted(
  spend: { committedUsd: string },
  env: BudgetEnv = readyEnv(),
  estimateUsd = EVIDENCE_ESTIMATED_COST_USD,
) {
  return assessBudget(
    budgetInputFromEnv(env, spend.committedUsd, estimateUsd, NOW),
  );
}

// --------------------------------------------------------------------------
// formatDecimal: the machine-readable inverse of usd()
// --------------------------------------------------------------------------

test("formatDecimal emits a bare decimal that usd() reads back exactly", () => {
  for (const micros of [
    0, 1, 10, 9_999, 14_500, 34_146, 219_658, 2_997_000, 22 * MICROS_PER_USD,
  ]) {
    const text = formatDecimal({ micros });
    assert.equal(text.startsWith("$"), false, `${text} must not carry a symbol`);
    assert.match(text, /^\d+\.\d{6}$/);
    assert.equal(usd(text).micros, micros, `round trip lost ${micros}`);
  }
});

test("formatDecimal keeps micro-dollar precision and signs", () => {
  assert.equal(formatDecimal({ micros: 0 }), "0.000000");
  assert.equal(formatDecimal({ micros: 14_500 }), "0.014500");
  assert.equal(formatDecimal({ micros: 2_196_580 }), "2.196580");
  assert.equal(formatDecimal({ micros: -1_000_000 }), "-1.000000");
  assert.equal(usd(formatDecimal({ micros: -14_500 })).micros, -14_500);
});

test("formatMoney and formatDecimal are different renderings of one amount", () => {
  const zero = { micros: 0 };
  assert.equal(formatMoney(zero), "$0");
  assert.equal(formatDecimal(zero), "0.000000");
  // The display form is not readable, which is the whole reason for the split.
  assert.throws(() => usd(formatMoney(zero)), MoneyError);
});

// --------------------------------------------------------------------------
// readCommittedSpend: zero spend
// --------------------------------------------------------------------------

test("readCommittedSpend reports an empty period as readable zeroes", async () => {
  const table = new FakeLedgerTable([]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);

  assert.equal(spend.rows, 0);
  assert.equal(spend.measuredUsd, "0.000000");
  assert.equal(spend.reservedUsd, "0.000000");
  assert.equal(spend.committedUsd, "0.000000");
  assert.equal(spend.periodStartIso, "2026-12-01T00:00:00.000Z");
  for (const amount of [spend.measuredUsd, spend.reservedUsd, spend.committedUsd]) {
    assert.equal(amount.includes("$"), false, "a display string escaped");
    assert.doesNotThrow(() => usd(amount));
  }
});

test("readCommittedSpend asks only for this period and the two Modal providers", async () => {
  const table = new FakeLedgerTable([]);
  await readCommittedSpend(fakeDb(table), PERIOD_START);

  assert.equal(table.calls.length, 1);
  const call = table.calls[0]!;
  assert.deepEqual(call.where.provider.in, [MODAL_PROVIDER, MODAL_RESERVATION_PROVIDER]);
  assert.equal(call.where.periodStart.getTime(), PERIOD_START.getTime());
  assert.deepEqual(Object.keys(call.select).sort(), ["provider", "usdSpent"]);
});

// --------------------------------------------------------------------------
// readCommittedSpend: nonzero spend, exact arithmetic
// --------------------------------------------------------------------------

test("readCommittedSpend sums measured and reserved rows exactly", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "0.0145" },
    { provider: MODAL_PROVIDER, usdSpent: "0.0196" },
    { provider: MODAL_RESERVATION_PROVIDER, usdSpent: "0.2000" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);

  assert.equal(spend.rows, 3);
  assert.equal(spend.measuredUsd, "0.034100");
  assert.equal(spend.reservedUsd, "0.200000");
  // 0.0145 + 0.0196 + 0.2 = 0.2341 — no float drift, no rounding.
  assert.equal(spend.committedUsd, "0.234100");
  assert.equal(usd(spend.committedUsd).micros, 234_100);
});

test("readCommittedSpend preserves the database's four decimals without rounding", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "21.9658" },
    { provider: MODAL_RESERVATION_PROVIDER, usdSpent: "0.0001" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);

  assert.equal(spend.measuredUsd, "21.965800");
  assert.equal(spend.reservedUsd, "0.000100");
  assert.equal(spend.committedUsd, "21.965900");
  assert.equal(usd(spend.committedUsd).micros, 21_965_900);
});

test("a large committed figure stays exact through the read", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "1000000.123456" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);
  assert.equal(spend.committedUsd, "1000000.123456");
  assert.equal(usd(spend.committedUsd).micros, 1_000_000_123_456);
});

// --------------------------------------------------------------------------
// The boundary: display strings must not be able to enter the calculation
// --------------------------------------------------------------------------

test("regression: a formatMoney value passed as committed is refused, not mis-summed", () => {
  // The exact shape of the defect: `$0` reaching `usd()`.
  const report = assessBudget(
    budgetInputFromEnv(readyEnv(), formatMoney({ micros: 0 }), "0.0342", NOW),
  );
  assert.equal(report.ok, false);
  assert.ok(report.codes.includes("committed-invalid"));
  assert.equal(report.committed, null);
  // And the failure is loud: the ceiling survives, the headroom does not pretend.
  assert.equal(report.ceiling?.micros, 22 * MICROS_PER_USD);
  assert.equal(report.headroom, null);
});

test("regression: a $ prefix is rejected at the parse boundary whatever the amount", () => {
  for (const text of ["$0", "$0.0341", "$21.97", "  $1.00  "]) {
    assert.throws(() => usd(text), MoneyError, `${text} should not parse`);
  }
});

test("the real read output never carries a symbol, so the path cannot regress", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "0.0145" },
    { provider: MODAL_RESERVATION_PROVIDER, usdSpent: "0.2000" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);

  for (const amount of [spend.measuredUsd, spend.reservedUsd, spend.committedUsd]) {
    assert.equal(amount.includes("$"), false);
    assert.match(amount, /^-?\d+\.\d{6}$/);
  }
  const report = assessThroughReadCommitted(spend);
  assert.equal(report.codes.includes("committed-invalid"), false);
});

// --------------------------------------------------------------------------
// assessBudget: zero spend reaches a real verdict
// --------------------------------------------------------------------------

test("an empty ledger yields BUDGET READY with the full $22 ceiling as headroom", async () => {
  const spend = await readCommittedSpend(fakeDb(new FakeLedgerTable([])), PERIOD_START);
  const report = assessThroughReadCommitted(spend);

  assert.deepEqual(report.codes, []);
  assert.equal(report.ok, true);
  assert.equal(report.periodStartIso, "2026-12-01T00:00:00.000Z");
  assert.equal(report.periodEndIso, "2027-01-01T00:00:00.000Z");
  assert.equal(report.committed?.micros, 0);
  assert.equal(report.ceiling?.micros, 22 * MICROS_PER_USD);
  assert.equal(report.headroom?.micros, 22 * MICROS_PER_USD);
  assert.equal(report.dashboardRemaining?.micros, 29_970_000);
});

test("the budget report renders the zero-spend verdict for a human", async () => {
  const spend = await readCommittedSpend(fakeDb(new FakeLedgerTable([])), PERIOD_START);
  const report = assessThroughReadCommitted(spend);

  assert.equal(formatMoney(report.committed!), "$0");
  assert.equal(formatMoney(report.headroom!), "$22");
  assert.equal(formatCommittedSpend(spend), "0 ledger row(s): measured $0, reserved $0");
});

// --------------------------------------------------------------------------
// assessBudget: nonzero spend subtracts exactly, and can still refuse
// --------------------------------------------------------------------------

test("nonzero committed spend reduces headroom by exactly that amount", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "1.5" },
    { provider: MODAL_RESERVATION_PROVIDER, usdSpent: "0.25" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);
  const report = assessThroughReadCommitted(spend);

  assert.equal(report.ok, true);
  assert.equal(spend.committedUsd, "1.750000");
  assert.equal(report.committed?.micros, 1_750_000);
  assert.equal(report.headroom?.micros, 22 * MICROS_PER_USD - 1_750_000);
  assert.equal(formatMoney(report.headroom!), "$20.25");
});

test("committed spend that leaves too little headroom refuses with budget-insufficient", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "21.9700" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);
  const report = assessThroughReadCommitted(spend);

  assert.equal(report.ok, false);
  assert.ok(report.codes.includes("budget-insufficient"));
  // The refusal is arithmetic, not a parsing failure: committed was read fine.
  assert.equal(report.committed?.micros, 21_970_000);
  assert.equal(report.headroom?.micros, 30_000);
  assert.equal(report.codes.includes("committed-invalid"), false);
});

test("a committed figure exactly at the ceiling leaves zero headroom and refuses", async () => {
  const table = new FakeLedgerTable([
    { provider: MODAL_PROVIDER, usdSpent: "22.0000" },
  ]);
  const spend = await readCommittedSpend(fakeDb(table), PERIOD_START);
  const report = assessThroughReadCommitted(spend);

  assert.equal(report.committed?.micros, 22 * MICROS_PER_USD);
  assert.equal(report.headroom?.micros, 0);
  assert.ok(report.codes.includes("budget-insufficient"));
});

// --------------------------------------------------------------------------
// The gate still refuses on its other, unrelated grounds
// --------------------------------------------------------------------------

test("an unset anchor still refuses even though committed spend parses", async () => {
  const spend = await readCommittedSpend(fakeDb(new FakeLedgerTable([])), PERIOD_START);
  const report = assessThroughReadCommitted(
    spend,
    readyEnv({ MODAL_CREDIT_PERIOD_START: undefined }),
  );

  assert.equal(report.ok, false);
  assert.ok(report.codes.includes("anchor-unset"));
  assert.equal(report.ceiling, null);
  assert.equal(report.headroom, null);
});

test("a stale balance still refuses even though committed spend parses", async () => {
  const spend = await readCommittedSpend(fakeDb(new FakeLedgerTable([])), PERIOD_START);
  const report = assessThroughReadCommitted(
    spend,
    readyEnv({ MODAL_DASHBOARD_BALANCE_OBSERVED_AT: "2026-12-08T09:00:00Z" }),
  );

  assert.equal(report.ok, false);
  assert.ok(report.codes.includes("balance-stale"));
  assert.equal(report.headroom, null);
});

test("a $-prefixed balance is refused at its own boundary, independently", () => {
  const report = assessBudget(
    budgetInputFromEnv(
      readyEnv({ MODAL_DASHBOARD_REMAINING_USD: "$29.97" }),
      "0.000000",
      "0.0342",
      NOW,
    ),
  );
  assert.equal(report.ok, false);
  assert.ok(report.codes.includes("balance-invalid"));
});
