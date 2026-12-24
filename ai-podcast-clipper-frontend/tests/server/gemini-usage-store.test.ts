/**
 * Gemini usage accounting: the row that says what a source actually consumed.
 *
 * The fake database records the exact `upsert` arguments, because the two
 * properties that matter are structural: the period is a UTC month start, and
 * every write is an increment rather than a rewrite.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GEMINI_PROVIDER,
  createPrismaGeminiUsageStore,
  geminiUsageRecord,
} from "../../src/server/gemini-usage-store.ts";
import { utcMonthStart } from "../../src/lib/pipeline/quota.ts";

const USAGE = {
  model: "gemini-3-flash-preview",
  chunkId: "chunk-1",
  promptTokens: 1_200,
  candidateTokens: 180,
  totalTokens: 1_380,
};

interface UpsertArgs {
  where: { provider_periodStart: { provider: string; periodStart: Date } };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
}

function fakeDb(): { db: never; calls: UpsertArgs[] } {
  const calls: UpsertArgs[] = [];
  const db = {
    quotaLedger: {
      async upsert(args: UpsertArgs) {
        calls.push(args);
        return args.create;
      },
    },
  };
  return { db: db as never, calls };
}

describe("utcMonthStart", () => {
  it("is the first instant of the UTC month", () => {
    const start = utcMonthStart(Date.parse("2026-12-09T09:13:29Z"));
    assert.equal(start.toISOString(), "2026-12-01T00:00:00.000Z");
  });

  it("does not drift with a late-in-day or late-in-month instant", () => {
    assert.equal(
      utcMonthStart(Date.parse("2026-12-31T23:59:59Z")).toISOString(),
      "2026-12-01T00:00:00.000Z",
    );
    assert.equal(
      utcMonthStart(Date.parse("2027-01-01T00:00:00Z")).toISOString(),
      "2027-01-01T00:00:00.000Z",
    );
  });

  it("refuses a non-finite instant", () => {
    assert.throws(() => utcMonthStart(Number.NaN));
  });
});

describe("geminiUsageRecord", () => {
  it("counts one request and the provider's tokens", () => {
    const record = geminiUsageRecord(USAGE, Date.parse("2026-12-09T09:13:29Z"));
    assert.equal(record.requests, 1);
    assert.equal(record.tokensIn, 1_200);
    assert.equal(record.tokensOut, 180);
    assert.equal(record.usdSpent, 0);
    assert.equal(record.periodStart.toISOString(), "2026-12-01T00:00:00.000Z");
  });

  it("never produces a negative or fractional token count", () => {
    const record = geminiUsageRecord(
      { ...USAGE, promptTokens: -4, candidateTokens: 1.6 },
      0,
    );
    assert.equal(record.tokensIn, 0);
    assert.equal(record.tokensOut, 2);
  });
});

describe("createPrismaGeminiUsageStore", () => {
  it("upserts on the provider and UTC month with increments", async () => {
    const { db, calls } = fakeDb();
    const store = createPrismaGeminiUsageStore(db, {
      now: () => Date.parse("2026-12-09T09:13:29Z"),
    });

    await store.record(USAGE);

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.where.provider_periodStart.provider, GEMINI_PROVIDER);
    assert.equal(
      call.where.provider_periodStart.periodStart.toISOString(),
      "2026-12-01T00:00:00.000Z",
    );
    assert.equal(call.create.requests, 1);
    assert.equal(call.create.tokensIn, 1200n);
    assert.equal(call.create.tokensOut, 180n);
    assert.deepEqual(call.update.requests, { increment: 1 });
    assert.deepEqual(call.update.tokensIn, { increment: 1200n });
    assert.deepEqual(call.update.tokensOut, { increment: 180n });
  });

  it("uses the Modal provider name only for Modal", () => {
    assert.equal(GEMINI_PROVIDER, "gemini");
    assert.notEqual(GEMINI_PROVIDER, "modal");
  });

  it("returns what it wrote so a caller can report it", async () => {
    const { db } = fakeDb();
    const store = createPrismaGeminiUsageStore(db, { now: () => 0 });
    const record = await store.record(USAGE);
    assert.equal(record.tokensIn, 1_200);
    assert.equal(record.requests, 1);
  });
});
