/**
 * Exact money. Every assertion here is one a float would fail.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MoneyError,
  addMoney,
  compareMoney,
  formatMoney,
  isZero,
  maxMoney,
  minMoney,
  roundToStorage,
  subMoney,
  usd,
  usdFromDatabase,
} from "../../src/lib/pipeline/money.ts";

describe("usd parsing", () => {
  it("parses exact decimals without binary drift", () => {
    assert.equal(usd("0.1").micros + usd("0.2").micros, usd("0.3").micros);
    assert.equal(usd("0.0342").micros, 34_200);
    assert.equal(usd("29.98").micros, 29_980_000);
    assert.equal(usd("24").micros, 24_000_000);
  });

  it("accepts the six decimal places the gate needs", () => {
    assert.equal(usd("0.000001").micros, 1);
  });

  it("refuses more precision than a micro-dollar", () => {
    assert.throws(() => usd("0.0000001"), MoneyError);
  });

  it("refuses junk rather than coercing it to zero", () => {
    for (const bad of ["", " ", "abc", "1,20", "$5", "1e3", "0x10"]) {
      assert.throws(
        () => usd(bad),
        MoneyError,
        `expected ${JSON.stringify(bad)} to be refused`,
      );
    }
  });

  it("refuses non-finite numbers", () => {
    assert.throws(() => usd(Number.NaN), MoneyError);
    assert.throws(() => usd(Number.POSITIVE_INFINITY), MoneyError);
  });

  it("reads a Prisma Decimal-like value", () => {
    assert.equal(usdFromDatabase({ toString: () => "0.0342" }).micros, 34_200);
    assert.equal(usdFromDatabase("1.5").micros, 1_500_000);
    assert.equal(usdFromDatabase(2).micros, 2_000_000);
    assert.throws(() => usdFromDatabase(null), MoneyError);
  });
});

describe("money arithmetic", () => {
  it("adds and subtracts exactly", () => {
    assert.equal(formatMoney(addMoney(usd("0.1"), usd("0.2"))), "$0.3");
    assert.equal(formatMoney(subMoney(usd("22"), usd("0.0342"))), "$21.9658");
  });

  it("compares without floating-point surprises", () => {
    assert.equal(compareMoney(usd("0.3"), addMoney(usd("0.1"), usd("0.2"))), 0);
    assert.equal(compareMoney(usd("1"), usd("1.000001")), -1);
    assert.equal(compareMoney(usd("2"), usd("1")), 1);
  });

  it("clamps with min and max", () => {
    assert.equal(formatMoney(minMoney(usd("22"), usd("24"))), "$22");
    assert.equal(formatMoney(maxMoney(usd("0"), usd("-5"))), "$0");
  });

  it("knows zero", () => {
    assert.equal(isZero(subMoney(usd("1"), usd("1"))), true);
    assert.equal(isZero(usd("0.000001")), false);
  });
});

describe("formatting", () => {
  it("prints dollars without inventing zeros", () => {
    assert.equal(formatMoney(usd("24")), "$24");
    assert.equal(formatMoney(usd("29.98")), "$29.98");
    assert.equal(formatMoney(usd("0.0342")), "$0.0342");
    assert.equal(formatMoney(usd("0")), "$0");
  });

  it("prints negatives", () => {
    assert.equal(formatMoney(usd("-1.5")), "-$1.5");
  });
});

describe("storage rounding", () => {
  it("rounds to the database's four decimals", () => {
    assert.equal(roundToStorage(usd("0.034145")).micros, usd("0.0341").micros);
    assert.equal(roundToStorage(usd("0.03415")).micros, usd("0.0342").micros);
  });

  it("keeps an already-storable value unchanged", () => {
    assert.equal(roundToStorage(usd("0.0342")).micros, usd("0.0342").micros);
  });
});
